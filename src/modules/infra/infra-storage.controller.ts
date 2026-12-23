import {
  Controller,
  Get,
  Post,
  Body,
  BadRequestException,
  ConflictException,
  HttpCode,
  HttpStatus,
  OnApplicationBootstrap,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import {
  StorageExportResponseDto,
  StorageFileCountResponseDto,
  StorageImportResponseDto,
} from './dto/infra-response.dto';
import {
  Capability,
  RequireRole,
  RequireUnscopedKey,
  RequireUnrestrictedKey,
} from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { ensurePrivateDir } from '../../common/utils/private-dir.util';
import { resolvePositiveIntEnv } from '../../common/utils/env-int';
import { MAX_TIMER_MS } from '../../common/services/shutdown-budget';
import { StorageService } from '../../common/storage/storage.service';
import { StorageWalkRefusedError } from '../../common/storage/storage-local-files';
import { sweepStaleImportTempDirs } from '../../common/storage/storage-transfer';
import { createLogger } from '../../common/services/logger.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { ImportStorageDto } from './dto/import-storage.dto';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

const S3_UNAVAILABLE_DESCRIPTION =
  'STORAGE_TYPE is s3 but the bucket is unreachable or its credentials are missing; nothing was read or written.';

const WALK_REFUSED_DESCRIPTION =
  'The local storage directory cannot be enumerated completely, so the answer would silently leave files out: ' +
  'it holds a symbolic link, a directory the app cannot read, or one nested too deep. `message` names the path ' +
  'relative to the storage root and the cause. Replace a link with a bind mount or fix the permissions, then ' +
  'retry; nothing was written.';

@ApiTags('infrastructure')
@Controller('infra')
// Every route here is deployment-global. Read-only inventory rejects session-scoped keys; storage
// export/import use the stronger unrestricted-key fence because they move all stored media.
export class InfraStorageController implements OnApplicationBootstrap {
  private readonly logger = createLogger('InfraStorageController');
  private exportInFlight = false;
  private importInFlight = false;

  constructor(
    private readonly storageService: StorageService,
    // Best-effort audit emission for the sensitive infra operations below. Injected @Optional and
    // appended last so it never shifts the existing positional args: the running app always provides
    // the @Global AuditService, while the direct-construction unit tests omit it — the `?.` at each
    // call site then makes emission a no-op there instead of forcing every test to wire a mock.
    @Optional()
    private readonly auditService?: AuditService,
  ) {}

  // Matches exactly the filename exportStorage writes: storage-export-<Date.now()>-<randomUUID()>.tar.gz.
  // The captured group is the creation epoch-ms, so the sweep reads the age from the name — anything
  // not in this exact shape (an operator's import candidate, any other file) is never touched.
  private static readonly EXPORT_ARCHIVE_PATTERN =
    /^storage-export-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tar\.gz$/;

  /**
   * Boot sweep for orphaned storage-export archives. exportStorage deletes each archive on a TTL
   * timer, but that timer dies with the process — an archive whose process restarted or crashed
   * before the timer fired would accumulate on the data volume forever. At bootstrap, delete the
   * archives WE created whose embedded creation timestamp is older than
   * STORAGE_EXPORT_SWEEP_MAX_AGE_MS (default 24h; kept generous so the documented
   * export→restart→import migration flow still finds its file). Young archives and any
   * non-export file in data/exports/ are left untouched.
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.sweepStaleExportArchives();
    const transferTmpRoot = this.storageService?.getTransferTmpRoot?.();
    if (transferTmpRoot) {
      await sweepStaleImportTempDirs(transferTmpRoot, undefined, this.logger);
    }
    await sweepStaleImportTempDirs(undefined, undefined, this.logger);
  }

  /**
   * Delete export archives older than STORAGE_EXPORT_SWEEP_MAX_AGE_MS from exportDir. Sweep
   * failures are logged, never thrown: a leftover archive must not block boot.
   */
  async sweepStaleExportArchives(exportDir = path.join(process.cwd(), 'data', 'exports')): Promise<void> {
    const maxAgeMs = resolvePositiveIntEnv(process.env.STORAGE_EXPORT_SWEEP_MAX_AGE_MS, 24 * 60 * 60 * 1000); // default 24h

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(exportDir, { withFileTypes: true });
    } catch (error) {
      // ENOENT just means no export has ever run on this deployment — nothing to sweep.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn('Storage export sweep could not read the exports directory', {
          exportDir,
          error: String(error),
        });
      }
      return;
    }

    // An archive an earlier version wrote sits in a directory it left 0755, and the migration flow keeps it across
    // this restart: close the directory, as the media root is at every boot. Only once it was read, so a
    // deployment that never exported gets no directory made.
    ensurePrivateDir(exportDir);

    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = InfraStorageController.EXPORT_ARCHIVE_PATTERN.exec(entry.name);
      if (!match) continue;
      if (now - Number(match[1]) < maxAgeMs) continue;
      try {
        await fs.promises.unlink(path.join(exportDir, entry.name));
        this.logger.log('Swept stale storage export archive', { file: entry.name });
      } catch (error) {
        this.logger.warn('Failed to sweep stale storage export archive', { file: entry.name, error: String(error) });
      }
    }
  }

  // ============================================================================
  // STORAGE MIGRATION API
  // ============================================================================

  /**
   * A store the walk refuses to enumerate completely is a state the operator can fix, so the caller is told what and
   * where instead of a bare 500. Any other failure stays an internal error.
   */
  private static refusalAsConflict(error: unknown): never {
    if (error instanceof StorageWalkRefusedError) throw new ConflictException(error.message);
    throw error;
  }

  /**
   * With STORAGE_TYPE=s3 and the bucket unusable (credentials missing, or unreachable since boot),
   * every StorageService operation quietly uses the local fallback directory. A count, export or
   * import run in that state reports on the wrong store: an import lands on local disk while answering
   * storageType 's3', and an export archives only the fallback files. Refuse instead, so the operator
   * retries once the bucket is back rather than trusting a migration that did not reach it.
   */
  private async assertStorageBackendReady(): Promise<void> {
    if (this.storageService.getCurrentStorageType() !== 's3') return;
    if (await this.storageService.refreshS3Availability()) return;
    throw new ServiceUnavailableException(
      'S3 storage is not available (bucket unreachable or credentials missing); retry once GET /api/infra/status reports s3Available: true',
    );
  }

  @Capability(ApiKeyCapability.INFRA_READ)
  @Get('storage/files/count')
  @RequireRole(ApiKeyRole.ADMIN)
  @RequireUnscopedKey()
  @ApiOperation({ summary: 'Get file count in current storage' })
  @ApiResponse({ status: 200, description: 'File count and size', type: StorageFileCountResponseDto })
  @ApiResponse({ status: 409, description: WALK_REFUSED_DESCRIPTION })
  @ApiResponse({ status: 503, description: S3_UNAVAILABLE_DESCRIPTION })
  async getStorageFileCount(): Promise<{
    storageType: string;
    count: number;
    sizeBytes: number;
    sizeMB: string;
  }> {
    await this.assertStorageBackendReady();
    const { count, sizeBytes } = await this.storageService
      .getFileCount()
      .catch((error: unknown) => InfraStorageController.refusalAsConflict(error));
    return {
      storageType: this.storageService.getCurrentStorageType(),
      count,
      sizeBytes,
      sizeMB: (sizeBytes / 1024 / 1024).toFixed(2),
    };
  }

  @Capability(ApiKeyCapability.INFRA_WRITE)
  @RequireUnrestrictedKey()
  @Get('storage/export')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Export all storage files as tar.gz' })
  @ApiResponse({
    status: 200,
    description:
      'JSON pointing at the archive that was written under data/exports/. This route does NOT stream ' +
      'the tar.gz, and no route serves it: `download` is a server-side path to pass as `filePath` to ' +
      'POST /api/infra/storage/import.',
    type: StorageExportResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: `${WALK_REFUSED_DESCRIPTION} Also returned when another storage export or import is already in progress.`,
  })
  @ApiResponse({ status: 503, description: S3_UNAVAILABLE_DESCRIPTION })
  async exportStorage(): Promise<{ message: string; download: string }> {
    if (this.exportInFlight) {
      throw new ConflictException(
        'A storage export is already in progress; wait for it to finish before starting another.',
      );
    }
    if (this.importInFlight) {
      throw new ConflictException(
        'A storage import is already in progress; wait for it to finish before starting an export.',
      );
    }
    this.exportInFlight = true;
    try {
      return await this.runExportStorage();
    } finally {
      this.exportInFlight = false;
    }
  }

  private async runExportStorage(): Promise<{ message: string; download: string }> {
    await this.assertStorageBackendReady();
    // Note: In production, this would return a StreamableFile
    // For simplicity, we'll save to a temp file and return the path
    // Keep the export INSIDE data/ (under data/exports/): the import handler only accepts paths under
    // data/, and the documented backend-migration flow re-imports this file AFTER a container restart,
    // so it must live on the persistent volume — the OS temp dir is wiped on restart. The original
    // unbounded-accumulation leak is addressed by the TTL sweep below + a collision-proof filename
    // (a per-call UUID), not by relocating off the volume.
    const exportDir = path.join(process.cwd(), 'data', 'exports');
    // The archive is a copy of every stored file, so it is as private as the store: an owner-only directory and
    // file. mkdir's mode applies only to a directory it creates, so one an earlier version left 0755 is tightened
    // too (best effort: a directory this process does not own keeps its mode).
    if (!fs.existsSync(exportDir)) {
      fs.mkdirSync(exportDir, { recursive: true, mode: 0o700 });
    }
    ensurePrivateDir(exportDir);
    const exportPath = path.join(exportDir, `storage-export-${Date.now()}-${randomUUID()}.tar.gz`);

    // Created only once the destination can be prepared: the archive starts reading files at once, and one
    // nothing consumes would hold its open file and buffered bytes until the process exits.
    const stream = await this.storageService
      .createExportStream()
      .catch((error: unknown) => InfraStorageController.refusalAsConflict(error));
    let writeStream: fs.WriteStream | undefined;
    try {
      const sink = (writeStream = fs.createWriteStream(exportPath, { mode: 0o600 }));
      await new Promise<void>((resolve, reject) => {
        sink.on('finish', resolve);
        // The archive is filled while it is written: destroying the source stops the export from
        // opening further files once the sink has failed.
        sink.on('error', (err: Error) => {
          stream.destroy();
          reject(err);
        });
        // pipe() does NOT forward source errors: a tar/gzip failure surfaces as an 'error' event on
        // the source stream, which without a listener crashes the process. Fail the request instead and
        // tear down the sink so its fd isn't held open waiting for a 'finish' that never comes.
        stream.on('error', (err: Error) => {
          sink.destroy();
          reject(err);
        });
        stream.pipe(sink);
      });
    } catch (error) {
      // The TTL sweep below only covers a finished archive; a failed one would otherwise stay on the
      // data volume until a restart a day later. Wait for the sink to close so the unlink cannot race
      // an open that is still pending.
      stream.destroy();
      if (writeStream) {
        const sink = writeStream;
        sink.destroy();
        if (!sink.closed) await new Promise<void>(resolve => sink.once('close', () => resolve()));
      }
      await fs.promises.unlink(exportPath).catch(() => undefined);
      throw error;
    }

    // Sweep the throwaway archive so repeated exports don't accumulate on the data volume.
    const ttlMs = resolvePositiveIntEnv(process.env.STORAGE_EXPORT_TTL_MS, 60 * 60 * 1000, MAX_TIMER_MS); // default 1h
    setTimeout(() => {
      fs.promises.unlink(exportPath).catch(() => undefined);
    }, ttlMs).unref();

    // cwd-relative rather than an absolute host path: doesn't leak the filesystem layout, and the
    // import round-trip still works because importStorage's existsSync/createReadStream resolve a
    // relative filePath against the same cwd this was made relative to.
    const download = path.relative(process.cwd(), exportPath);

    // Audit the bulk media-export (all stored files leave the box as one archive).
    await this.auditService?.logInfo(AuditAction.INFRA_STORAGE_EXPORTED, { metadata: { download } });

    return {
      message: 'Storage export completed',
      download,
    };
  }

  @Capability(ApiKeyCapability.INFRA_WRITE)
  @RequireUnrestrictedKey()
  @Post('storage/import')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Import storage files from tar.gz' })
  // `type:` is required, not decoration: a description-only @ApiBody has nothing to infer the DTO
  // from and publishes `{"type":"string"}`, telling every generated client the body is a bare
  // string while the handler takes an object.
  @ApiBody({ type: ImportStorageDto, description: 'Path to tar.gz file to import' })
  @ApiResponse({ status: 200, description: 'Import result', type: StorageImportResponseDto })
  @ApiResponse({
    status: 400,
    description:
      '`filePath` is outside the data directory or does not exist, or the archive could not be read or ' +
      'broke a resource cap. Entries written before an abort are kept.',
  })
  @ApiResponse({
    status: 409,
    description: 'Another storage import or export is already in progress.',
  })
  @ApiResponse({ status: 503, description: S3_UNAVAILABLE_DESCRIPTION })
  async importStorage(
    @Body() body: ImportStorageDto,
  ): Promise<{ imported: boolean; count: number; failed: number; storageType: string }> {
    if (this.importInFlight) {
      throw new ConflictException(
        'A storage import is already in progress; wait for it to finish before starting another.',
      );
    }
    if (this.exportInFlight) {
      throw new ConflictException(
        'A storage export is already in progress; wait for it to finish before starting an import.',
      );
    }
    this.importInFlight = true;
    let pendingCleanup: Promise<void> | undefined;
    try {
      return await this.runImportStorage(body, cleanup => {
        pendingCleanup = cleanup;
      });
    } finally {
      if (pendingCleanup) {
        void pendingCleanup.finally(() => {
          this.importInFlight = false;
        });
      } else {
        this.importInFlight = false;
      }
    }
  }

  private async runImportStorage(
    body: ImportStorageDto,
    onCleanup?: (cleanup: Promise<void>) => void,
  ): Promise<{ imported: boolean; count: number; failed: number; storageType: string }> {
    await this.assertStorageBackendReady();
    const { filePath } = body;

    // `filePath` is fully caller-controlled. Restrict it to the app's data
    // directory so it cannot point at arbitrary files on the host. Resolve once against the
    // same cwd-relative base used by exportStorage, then use that exact path for both the guard
    // and the file sink.
    const dataDir = path.resolve(process.cwd(), 'data');
    const resolved = path.resolve(process.cwd(), filePath || '');
    if (!filePath || !resolved.startsWith(dataDir + path.sep)) {
      throw new BadRequestException('filePath must reference a file inside the data directory');
    }

    if (!fs.existsSync(resolved)) {
      throw new BadRequestException(`File not found: ${filePath}`);
    }

    let realDataDir: string;
    let realTarget: string;
    try {
      realDataDir = fs.realpathSync(dataDir);
      realTarget = fs.realpathSync(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new BadRequestException('Import file not found');
      }
      throw error;
    }

    if (!realTarget.startsWith(realDataDir + path.sep)) {
      throw new BadRequestException('filePath must reference a file inside the data directory');
    }

    const readStream = fs.createReadStream(realTarget);
    // importFromStream rejects on archive/gzip/read failures (its streams carry error listeners, so a
    // bad file fails the request instead of crashing the process on an unhandled 'error' event). The
    // failures that reach here are almost always a problem with the caller-supplied file (not a gzip,
    // not a tar, unreadable, over the resource caps), so surface them as a 400 with the real reason
    // rather than an opaque 500.
    let count: number;
    let failed: number;
    try {
      ({ imported: count, failed } = await this.storageService.importFromStream(readStream));
    } catch (error) {
      const cleanup = (error as { cleanupPromise?: Promise<void> } | null | undefined)?.cleanupPromise;
      if (cleanup) onCleanup?.(cleanup);
      readStream.destroy();
      const message = error instanceof Error ? error.message : String(error);
      // An abort keeps the entries written before it (there is no rollback), so it is audited too,
      // with the partial counts when the import attaches them to its rejection, so the row says how much changed.
      const partial = error as { imported?: number; failed?: number } | null | undefined;
      await this.auditService?.logWarn(AuditAction.INFRA_STORAGE_IMPORTED, {
        metadata: {
          aborted: true,
          error: message,
          storageType: this.storageService.getCurrentStorageType(),
          count: partial?.imported,
          failed: partial?.failed,
        },
      });
      throw new BadRequestException(`Storage import failed: ${message}`);
    }
    const storageType = this.storageService.getCurrentStorageType();

    // A bad or traversing entry is skipped by design, so one refusal does not fail the import. An
    // archive whose every entry was refused (the store rejects writes) wrote nothing and says so.
    const imported = !(failed > 0 && count === 0);

    // Audit the bulk media-import (files written into the active storage backend); one whose every
    // entry was refused is recorded as a warning.
    const audit = { metadata: { count, failed, storageType } };
    if (imported) {
      await this.auditService?.logInfo(AuditAction.INFRA_STORAGE_IMPORTED, audit);
    } else {
      await this.auditService?.logWarn(AuditAction.INFRA_STORAGE_IMPORTED, audit);
    }

    return {
      imported,
      count,
      failed,
      storageType,
    };
  }
}
