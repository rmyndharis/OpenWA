import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import type { Socket } from 'net';
import * as path from 'path';
import { Readable, PassThrough, Transform, finished, pipeline } from 'stream';
import {
  S3Client,
  S3ClientConfig,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { createLogger } from '../services/logger.service';
import { MAX_TIMER_MS, STORAGE_FALLBACK_SHUTDOWN_WAIT_MS } from '../services/shutdown-budget';
import { positiveIntFromEnv } from '../utils/env-int';
import { ensurePrivateDir } from '../utils/private-dir.util';
import { isSafeObjectStorageKey } from '../utils/path-safety';
import { DEFAULT_S3_KEY_PREFIX, normalizeS3KeyPrefix } from './s3-key-prefix';
import {
  createExportStream,
  DownloadsBusyException,
  ExportFileSource,
  importFromStream,
  isMissingObjectError,
} from './storage-transfer';
import {
  DEFAULT_LOCAL_TEMP_SWEEP_MAX_AGE_MS,
  FALLBACK_SYNC_MARKER,
  isReservedFallbackMarkerKey,
  isReservedTempFileKey,
  iterateLocalFiles,
  getLocalFile,
  openLocalFile,
  putLocalFile,
  putLocalStream,
  deleteLocalFile,
  sweepStaleLocalTempFiles,
} from './storage-local-files';

// Re-exported so feature modules keep importing it next to StorageService.
export { isMissingObjectError } from './storage-transfer';

interface S3Config {
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
  bucket?: string;
  keyPrefix?: string;
}

/** How often an S3-configured service re-probes a bucket that was unreachable at boot. */
export const DEFAULT_S3_REPROBE_INTERVAL_MS = 60_000;

/**
 * Cap on one S3 DeleteObject. The retention purges delete row by row behind a single-flight guard,
 * so a delete that never settles would hold that guard and stop every later purge until a restart.
 */
export const S3_DELETE_TIMEOUT_MS = 30_000;

/**
 * Cap on one bucket probe request. The status endpoint and the storage migration routes await the
 * probe, and every later re-probe waits on one already in flight, so it gets a tighter bound than
 * the idle-socket timeout below, and one that also stops the SDK's retries.
 */
export const S3_PROBE_TIMEOUT_MS = 10_000;

/**
 * Connect and idle-socket bounds for every S3 request. Without them a store that accepts the
 * connection and never answers (a paused container, a stuck proxy) leaves the request pending
 * forever, holding its media buffer and the caller. The socket bound is an idle timeout, so a long
 * upload or download that keeps moving bytes is not cut off. A bare requestTimeout would not do:
 * the HTTP handler only logs a warning when it expires. The HTTP handler stops applying the socket
 * bound when the response headers arrive within 3 s and keeps it on the body otherwise, so openS3File
 * turns it off and gives an object body the same idle bound, and a listing page has S3_LIST_TIMEOUT_MS.
 */
export const S3_CONNECT_TIMEOUT_MS = 5_000;
export const S3_SOCKET_TIMEOUT_MS = 30_000;

/**
 * Cap on one ListObjectsV2 page, the whole request. A page holds at most 1000 keys, a few hundred kilobytes,
 * so a page that is moving has ample time, while one whose body stalls would hang an orphan sweep for good:
 * its guarded interval skips every later tick while that run is pending.
 */
export const S3_LIST_TIMEOUT_MS = 30_000;

/**
 * Downloads open at once on the stream client, the SDK's pool size. Each holds a pooled socket until its
 * stream finishes; one more would wait for a socket until three connect timeouts failed it, about 15 s.
 */
export const S3_MAX_OPEN_DOWNLOADS = 50;

/**
 * How long an S3 download may wait on its reader, from the last chunk that reader let through. An HTTP reader
 * takes from the body only once the response socket and the kernel buffers on the way to the client have room
 * again: on Linux, once the client has read about 1.1 MiB (after about 2.7 MiB filled them; about 250 KiB on
 * macOS), so a client reading 3 to 8 KiB/s pulls every 2 to 6 minutes, and with no Range to resume from a cut
 * there means a large file never arrives. Ten minutes keeps a client reading about 2 KiB/s or more going; a
 * reader that stopped holds its download place that long.
 */
export const S3_READER_IDLE_MS = 600_000;

/**
 * Pass an object body on, failing it with a TimeoutError once nothing has come through it for idleMs while it
 * waits on the store, or for readerIdleMs while its reader holds it back. The reader is behind while the guard's
 * readable side is full, which also covers the tail once the store has sent the last byte. The timer is cleared
 * once the whole body has come through, so it only fires while the pipeline still listens for the guard's error.
 */
function withIdleBound(body: Readable, idleMs: number, readerIdleMs: number): Readable {
  // A full readable side can only refill through transform, so this counts from the reader's last take.
  let heldBackMs = 0;
  const timer = setTimeout(() => {
    const readerBehind = guard.readableLength >= guard.readableHighWaterMark;
    if (readerBehind && (heldBackMs += idleMs) < readerIdleMs) {
      timer.refresh();
      return;
    }
    const idle = readerBehind ? `reader took nothing for ${heldBackMs} ms` : `body sent nothing for ${idleMs} ms`;
    guard.destroy(Object.assign(new Error(`S3 object ${idle}`), { name: 'TimeoutError' }));
  }, idleMs);
  timer.unref();
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      heldBackMs = 0;
      timer.refresh();
      callback(null, chunk);
    },
    flush(callback) {
      clearTimeout(timer);
      callback();
    },
    destroy(error, callback) {
      clearTimeout(timer);
      callback(error);
    },
  });
  // pipeline, not pipe: destroying the guard (a client that went away, or the timer) must destroy the body too.
  pipeline(body, guard, () => undefined);
  return guard;
}

const nonBlank = (value?: string): string | undefined => (value?.trim() ? value : undefined);

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('StorageService');
  private readonly storageType: string;
  private readonly localPath: string;
  private s3Client: S3Client | null = null;
  /**
   * Serves openFile. A stream holds its pooled socket until its reader has taken the whole object, so a slow
   * HTTP client holds it for its whole download, a stalled store for S3_SOCKET_TIMEOUT_MS and a stopped reader
   * for S3_READER_IDLE_MS. On a pool of their own, a burst of downloads cannot leave the writes, deletes and
   * listings on s3Client waiting for a socket.
   */
  private s3StreamClient: S3Client | null = null;
  private s3OpenDownloads = 0;
  private s3Bucket = 'openwa';
  private s3KeyRoot = DEFAULT_S3_KEY_PREFIX;
  private s3Available = false;
  private s3InitPromise: Promise<void> | null = null;
  private s3ReprobeTimer: NodeJS.Timeout | null = null;
  private readonly s3ReprobeIntervalMs = positiveIntFromEnv(
    'S3_REPROBE_INTERVAL_MS',
    DEFAULT_S3_REPROBE_INTERVAL_MS,
    MAX_TIMER_MS,
  );

  constructor(private readonly configService: ConfigService) {
    this.storageType = this.configService.get<string>('storage.type') || 'local';
    this.localPath = this.configService.get<string>('storage.localPath') || './data/media';

    // Initialize S3 client if storage type is s3
    if (this.storageType === 's3') {
      const s3Config = this.configService.get<S3Config>('storage.s3') || {};
      const endpoint = process.env.S3_ENDPOINT?.trim() || s3Config.endpoint?.trim() || undefined;
      // Canonical names are S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY (what configuration.ts
      // and the dashboard write). The legacy S3_ACCESS_KEY / S3_SECRET_KEY are still read as
      // a fallback so existing .env files keep working.
      const accessKeyId =
        nonBlank(process.env.S3_ACCESS_KEY_ID) || nonBlank(process.env.S3_ACCESS_KEY) || nonBlank(s3Config.accessKeyId);
      const secretAccessKey =
        nonBlank(process.env.S3_SECRET_ACCESS_KEY) ||
        nonBlank(process.env.S3_SECRET_KEY) ||
        nonBlank(s3Config.secretAccessKey);
      const region = process.env.S3_REGION?.trim() || s3Config.region?.trim() || 'us-east-1';

      // Standard AWS S3 needs only credentials + region — the SDK derives the regional endpoint, and
      // an `endpoint` is only required for S3-compatible stores (MinIO, R2, …). Requiring it dropped
      // valid AWS configs to a silent local fallback (#735). forcePathStyle is likewise a path-style
      // concern (MinIO/etc.); AWS S3 uses virtual-hosted addressing — so tie both to the endpoint.
      if (accessKeyId && secretAccessKey) {
        const clientConfig: S3ClientConfig = {
          ...(endpoint ? { endpoint } : {}),
          region,
          credentials: {
            accessKeyId,
            secretAccessKey,
          },
          ...(endpoint ? { forcePathStyle: true } : {}), // Required for path-style stores (MinIO)
          requestHandler: { connectionTimeout: S3_CONNECT_TIMEOUT_MS, socketTimeout: S3_SOCKET_TIMEOUT_MS },
        };
        // Each client builds its own HTTP handler, and with it its own socket pool.
        this.s3Client = new S3Client(clientConfig);
        this.s3StreamClient = new S3Client(clientConfig);
        this.s3Bucket = process.env.S3_BUCKET?.trim() || s3Config.bucket?.trim() || 'openwa';
        const keyRoot = normalizeS3KeyPrefix(process.env.S3_KEY_PREFIX?.trim() || s3Config.keyPrefix);
        if (!keyRoot) throw new Error('S3_KEY_PREFIX is not a safe relative key prefix');
        this.s3KeyRoot = keyRoot;
        this.s3InitPromise = this.initializeS3Bucket();
        this.startS3Reprobe();
      } else {
        // Every other degradation in this service announces itself, but this one could not: the
        // logging all lives past the client construction above, so an s3 deployment missing its
        // credentials built no client, wrote every file to local disk, and said nothing at all.
        // The operator's first symptom was an empty bucket with no failure to point at.
        //
        // Name the variables actually missing rather than declaring all of them absent: reaching
        // here with one of the pair set is a plain typo in the other, and "no credentials found"
        // would send that operator looking at the one they got right.
        const missing = [
          accessKeyId ? null : 'S3_ACCESS_KEY_ID',
          secretAccessKey ? null : 'S3_SECRET_ACCESS_KEY',
        ].filter((name): name is string => name !== null);
        this.logger.warn(
          `STORAGE_TYPE=s3 but ${missing.join(' and ')} is not set; media is being written to the ` +
            `local dir '${this.localPath}' instead of the bucket. The built-in MinIO uses ` +
            `minioadmin/minioadmin.`,
        );
      }
    }

    // Ensure the local directory exists and is owner-only: it holds message content as plain files, like the
    // databases and the engine auth directories, which are already 0600 and 0700. Files written earlier keep
    // their mode but sit under the 0700 root.
    if (!fs.existsSync(this.localPath)) {
      fs.mkdirSync(this.localPath, { recursive: true, mode: 0o700 });
    }
    ensurePrivateDir(this.localPath);
    this.warnWhenLocalRootIsOpen();
  }

  /**
   * ensurePrivateDir is best effort, so a root the gateway does not own (a volume or bind mount owned by another
   * user) keeps its mode without a word, and files written earlier with a loose mode stay reachable through it. Say
   * so once at boot, with what to do. Windows reports no POSIX modes, so there is nothing to read there.
   */
  private warnWhenLocalRootIsOpen(): void {
    if (process.platform === 'win32') return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.localPath);
    } catch {
      // A diagnostic never stops the boot: what is wrong with the directory shows at its first use.
      return;
    }
    const { mode, uid } = stat;
    if ((mode & 0o077) === 0) return;
    this.logger.warn(
      `The local media directory '${path.resolve(this.localPath)}' has mode ` +
        `${(mode & 0o7777).toString(8).padStart(4, '0')} and could not be made owner-only (0700): other users can ` +
        `list it and read any file in it written with a loose mode. It is owned by uid ${uid} and the gateway runs ` +
        `as uid ${process.getuid?.()}. Own the directory as the gateway's user (chown it, then restart), or restrict ` +
        `it from outside: a stricter mode or ACL on the mount, or a parent directory only that user can enter.`,
    );
  }

  async onModuleInit(): Promise<void> {
    await this.s3InitPromise;
    if (this.stopped) return;
    await sweepStaleLocalTempFiles(this.localPath, DEFAULT_LOCAL_TEMP_SWEEP_MAX_AGE_MS, this.logger, {
      shouldStop: () => this.stopped,
    }).catch((error: unknown) => {
      this.logger.warn('Failed to sweep stale local storage temp files', { error: String(error) });
    });
  }

  private stopped = false;
  private mayHaveLocalFallback = false;
  private inFlightLocalFallbackWrites = 0;
  private localFallbackWriteEpoch = 0;
  private localFallbackSyncPending = false;
  private fallbackSyncInFlight: Promise<void> | null = null;
  private fallbackSyncRetryTimer: NodeJS.Timeout | null = null;
  private readonly fallbackKeyLocks = new Map<string, Promise<void>>();

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.localFallbackSyncPending = false;
    this.clearS3Reprobe();
    this.clearFallbackSyncRetry();
    let timer: NodeJS.Timeout | undefined;
    try {
      if (this.fallbackSyncInFlight) {
        await Promise.race([
          this.fallbackSyncInFlight,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, STORAGE_FALLBACK_SHUTDOWN_WAIT_MS);
            timer.unref();
          }),
        ]);
      }
    } finally {
      clearTimeout(timer);
      (this.s3Client as { destroy?: () => void } | null)?.destroy?.();
      (this.s3StreamClient as { destroy?: () => void } | null)?.destroy?.();
    }
  }

  private async initializeS3Bucket(): Promise<void> {
    if (!this.s3Client) return;

    try {
      await this.ensureS3Bucket();
      this.s3Available = true;
      this.logger.log(`S3 bucket '${this.s3Bucket}' is available`);
      if (this.hasLocalFallbackMarker()) {
        this.mayHaveLocalFallback = true;
        this.logger.warn(
          `Found pending local fallback files in '${this.localPath}' from a previous S3 outage; syncing to S3.`,
        );
        this.scheduleLocalFallbackSync();
      }
    } catch (error: unknown) {
      this.mayHaveLocalFallback = true;
      this.logger.error('S3 bucket check failed', String(error));
      this.lastS3Error = String(error);
      this.warnLocalFallback();
    }
  }

  /**
   * HeadBucket, and create the bucket when the store answers that it does not exist. Throws when the
   * store is unreachable or the create fails. The boot probe and every re-probe share it: a store that
   * was down at boot and comes back empty (a fresh MinIO volume) must still get its bucket, or the
   * re-probe would see NotFound forever and S3 would never become available without a restart.
   */
  private async ensureS3Bucket(): Promise<void> {
    try {
      await this.s3Client!.send(new HeadBucketCommand({ Bucket: this.s3Bucket }), {
        abortSignal: AbortSignal.timeout(S3_PROBE_TIMEOUT_MS),
      });
      return;
    } catch (error: unknown) {
      const name = (error as { name?: string }).name;
      if (name !== 'NotFound' && name !== 'NoSuchBucket') throw error;
    }
    try {
      await this.s3Client!.send(new CreateBucketCommand({ Bucket: this.s3Bucket }), {
        abortSignal: AbortSignal.timeout(S3_PROBE_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      // Another replica (or an overlapping probe) created it first, and this deployment owns it.
      // BucketAlreadyExists means another account owns the name, so that one still throws.
      if ((error as { name?: string }).name !== 'BucketAlreadyOwnedByYou') throw error;
      return;
    }
    this.logger.log(`Created S3 bucket '${this.s3Bucket}'`);
  }

  private warnLocalFallback(): void {
    this.logger.warn(
      `S3 bucket '${this.s3Bucket}' is unavailable (${this.lastS3Error}); media storage degraded, using the ` +
        `local fallback dir '${this.localPath}'. Re-probing every ${this.s3ReprobeIntervalMs}ms; writes return ` +
        'to S3 once it recovers.',
    );
  }

  /**
   * Periodically re-probe S3 while the effective backend is the local fallback (S3 was unreachable at
   * boot). Recovery is one-way: availability only ever transitions false→true here, and once S3 is
   * back the timer stops — a session already on S3 is never dropped to local by a transient error
   * without an explicit re-evaluation.
   */
  private startS3Reprobe(): void {
    this.s3ReprobeTimer = setInterval(() => {
      if (this.s3Available) {
        this.clearS3Reprobe();
        return;
      }
      void this.refreshS3Availability().then(available => {
        if (!available) this.warnLocalFallback();
      });
    }, this.s3ReprobeIntervalMs);
    // Don't keep the process alive for a probe; shutdown clears it via onModuleDestroy.
    this.s3ReprobeTimer.unref();
  }

  private clearS3Reprobe(): void {
    if (this.s3ReprobeTimer) {
      clearInterval(this.s3ReprobeTimer);
      this.s3ReprobeTimer = null;
    }
  }

  // ============================================================================
  // Current Storage Operations
  // ============================================================================

  getCurrentStorageType(): string {
    return this.storageType;
  }

  private lastS3Check = 0;
  /** Why the last probe failed. The fallback warning names it: a store refusing the create is not an outage. */
  private lastS3Error = '';
  private s3CheckInFlight: Promise<void> | null = null;
  private lastS3LiveCheck = 0;
  private lastS3LiveHealthy = true;
  private s3LiveCheckInFlight: Promise<boolean> | null = null;

  /**
   * Re-probe S3/MinIO reachability for status/readiness callers and boot-time recovery.
   *
   * While `s3Available` is false, probes `ensureS3Bucket()` (throttled 10s, deduped) and flips the
   * one-way `s3Available` write latch to true once the bucket becomes reachable.
   *
   * Once `s3Available` is true, the write latch stays permanently true (so runtime outages never fall
   * back to local disk and cause multi-pod media split-brain), while this method still runs a
   * separate throttled (10s) live `HeadBucket` probe so `/api/infra/status` and
   * `assertStorageBackendReady()` report current bucket reachability truthfully.
   */
  async refreshS3Availability(): Promise<boolean> {
    if (this.storageType !== 's3' || !this.s3Client) return false;
    if (this.s3InitPromise) await this.s3InitPromise;
    if (!this.s3Available) {
      if (this.s3CheckInFlight) {
        await this.s3CheckInFlight;
        return this.s3Available;
      }
      const now = Date.now();
      if (now - this.lastS3Check < 10_000) return this.s3Available;
      this.lastS3Check = now;
      this.s3CheckInFlight = (async () => {
        try {
          await this.ensureS3Bucket();
          this.s3Available = true;
          this.lastS3LiveHealthy = true;
          this.lastS3LiveCheck = Date.now();
          this.mayHaveLocalFallback = true;
          this.logger.warn(
            `S3 bucket '${this.s3Bucket}' recovered: media storage is back on S3; syncing any files ` +
              `written to local fallback dir '${this.localPath}' during the outage.`,
          );
          this.scheduleLocalFallbackSync();
        } catch (error: unknown) {
          // still unavailable: leave s3Available false; a later poll retries after the throttle window
          this.lastS3Error = String(error);
        } finally {
          this.lastS3Check = Date.now();
          this.s3CheckInFlight = null;
        }
      })();
      await this.s3CheckInFlight;
      return this.s3Available;
    }

    if (this.s3LiveCheckInFlight) {
      return this.s3LiveCheckInFlight;
    }
    const now = Date.now();
    if (now - this.lastS3LiveCheck < 10_000) {
      return this.lastS3LiveHealthy;
    }
    this.lastS3LiveCheck = now;
    this.s3LiveCheckInFlight = (async () => {
      try {
        await this.s3Client!.send(new HeadBucketCommand({ Bucket: this.s3Bucket }), {
          abortSignal: AbortSignal.timeout(S3_PROBE_TIMEOUT_MS),
        });
        this.lastS3LiveHealthy = true;
        return true;
      } catch (error: unknown) {
        this.lastS3LiveHealthy = false;
        this.lastS3Error = String(error);
        return false;
      } finally {
        this.lastS3LiveCheck = Date.now();
        this.s3LiveCheckInFlight = null;
      }
    })();
    return this.s3LiveCheckInFlight;
  }

  /**
   * Enumerate every file in the store (all S3 pages unioned with the local fallback dir, each key
   * once) as a stream. The union matters: media written locally while S3 was down is otherwise
   * invisible to enumeration, although getFile reads through to it, and a sweep reconciling against
   * the listing could never reclaim it. Callers that must reconcile against the full store (e.g.
   * the status-media orphan sweep) iterate this.
   *
   * `prefix` narrows the walk at the source (the S3 ListObjectsV2 prefix and the local traversal
   * root), so a caller reconciling one subtree neither pages the whole store nor walks the rest.
   *
   * The local dir is walked first and its keys remembered, so a key in both is listed once: on an
   * S3 deployment it holds what was written during an outage (and, after a move from local storage, the old
   * local media until it is cleaned up), while the bucket can hold an
   * archive of millions of files that the S3 pages then stream past without being kept.
   *
   * A local directory the walk cannot read fails it, so no caller is handed a short listing without
   * knowing. `skipUnreadable` is for a caller that only acts on the files it was shown (an orphan
   * sweep): the directory is named in a warning and left alone.
   */
  async *iterateFiles(prefix = '', options: { skipUnreadable?: boolean } = {}): AsyncGenerator<string> {
    if (this.s3InitPromise) await this.s3InitPromise;
    if (this.storageType === 's3' && this.s3Client && this.s3Available) {
      const local = new Set<string>();
      for await (const file of this.iterateLocalFiles(prefix, options.skipUnreadable)) {
        local.add(file);
        yield file;
      }
      for await (const file of this.iterateS3Files(prefix)) {
        if (!local.has(file)) yield file;
      }
      return;
    }
    yield* this.iterateLocalFiles(prefix, options.skipUnreadable);
  }

  private isAllowedKey(filePath: string): boolean {
    return (
      isSafeObjectStorageKey(filePath) && !isReservedFallbackMarkerKey(filePath) && !isReservedTempFileKey(filePath)
    );
  }

  async getFile(filePath: string): Promise<Buffer> {
    if (this.s3InitPromise) await this.s3InitPromise;
    // Mirror putFile: getLocalFile has its own isPathWithin guard, but getS3File builds
    // `${s3KeyRoot}${filePath}` with none, so contain both read backends at this boundary.
    if (!this.isAllowedKey(filePath)) {
      throw new Error(`Refusing to read an unsafe storage key: ${filePath}`);
    }
    if (this.storageType === 's3' && this.s3Client && this.s3Available) {
      return this.getS3File(filePath);
    }
    return this.getLocalFile(filePath);
  }

  /**
   * Open a file as a stream instead of reading it into memory, with the same key guard and S3
   * read-through as getFile. A missing or unreadable file rejects here rather than on the stream.
   * On S3 a download past S3_MAX_OPEN_DOWNLOADS is refused at once with a 503.
   */
  async openFile(filePath: string): Promise<ExportFileSource> {
    if (this.s3InitPromise) await this.s3InitPromise;
    return this.openStoredFile(filePath, this.s3StreamClient);
  }

  private async openStoredFile(filePath: string, client: S3Client | null): Promise<ExportFileSource> {
    if (!this.isAllowedKey(filePath)) {
      throw new Error(`Refusing to read an unsafe storage key: ${filePath}`);
    }
    if (this.storageType === 's3' && this.s3Client && this.s3Available) {
      return this.openS3File(filePath, client);
    }
    return openLocalFile(this.localPath, filePath);
  }

  async putFile(filePath: string, data: Buffer): Promise<void> {
    if (this.s3InitPromise) await this.s3InitPromise;
    // Centralized containment so BOTH backends inherit it: putLocalFile has its own isPathWithin
    // guard, but putS3File builds `${s3KeyRoot}${filePath}` with none, so reject a traversing key here.
    if (!this.isAllowedKey(filePath)) {
      throw new Error(`Refusing to store an unsafe storage key: ${filePath}`);
    }
    if (this.storageType === 's3' && this.s3Client) {
      return this.runWithFallbackKeyLock(filePath, async () => {
        if (this.s3Available) {
          await this.putS3File(filePath, data);
          if (this.mayHaveLocalFallback) {
            await this.deleteLocalFile(filePath);
          }
          return;
        }
        return this.writeLocalFallback(() => this.putLocalFile(filePath, data));
      });
    }
    return this.putLocalFile(filePath, data);
  }

  async putStream(filePath: string, stream: Readable, sizeBytes: number): Promise<void> {
    try {
      if (this.s3InitPromise) await this.s3InitPromise;
      if (!this.isAllowedKey(filePath)) {
        throw new Error(`Refusing to store an unsafe storage key: ${filePath}`);
      }
      if (this.storageType === 's3' && this.s3Client) {
        return await this.runWithFallbackKeyLock(filePath, async () => {
          if (this.s3Available) {
            await this.putS3Stream(filePath, stream, sizeBytes);
            if (this.mayHaveLocalFallback) {
              await this.deleteLocalFile(filePath);
            }
            return;
          }
          return this.writeLocalFallback(() => this.putLocalStream(filePath, stream));
        });
      }
      return await this.putLocalStream(filePath, stream);
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  /**
   * Delete a file previously written via `putFile`. Same unsafe-key guard as `getFile`/`putFile` (both
   * backends key off it, S3's has no host filesystem to check `isPathWithin` against). When S3 is
   * active the key is deleted from BOTH backends — delete-through, symmetric with getFile's
   * read-through: the key may exist only in the local fallback dir (written during an S3 outage),
   * and deleting just the S3 object would orphan those bytes permanently once the caller drops its
   * DB reference. Missing-file is treated as success on both backends (local: ENOENT is swallowed;
   * S3 DeleteObject is idempotent by design) so a caller doesn't have to special-case "already gone".
   */
  async deleteFile(filePath: string): Promise<void> {
    if (this.s3InitPromise) await this.s3InitPromise;
    if (!this.isAllowedKey(filePath)) {
      throw new Error(`Refusing to delete an unsafe storage key: ${filePath}`);
    }
    if (this.storageType === 's3' && this.s3Client) {
      return this.runWithFallbackKeyLock(filePath, async () => {
        if (!this.s3Available) {
          throw new Error(`S3 storage is currently unavailable; refusing local-only delete for ${filePath}`);
        }
        await this.deleteS3File(filePath);
        return this.deleteLocalFile(filePath);
      });
    }
    return this.deleteLocalFile(filePath);
  }

  async getFileCount(): Promise<{ count: number; sizeBytes: number }> {
    if (this.s3InitPromise) await this.s3InitPromise;
    if (this.storageType === 's3' && this.s3Client && this.s3Available) {
      // Union with the local fallback dir (media written locally while S3 was down is not in the
      // bucket listing): a local-only file counts with its real on-disk size; for a key present in
      // both, the S3 copy is authoritative. As in iterateFiles, the local keys are the ones remembered,
      // so the bucket's pages, which can list millions of keys, stream past without being kept.
      const local = new Set<string>();
      for await (const file of this.iterateLocalFiles()) {
        if (this.isExportableKey(file)) local.add(file);
      }
      // ListObjectsV2 already returns each object's Size, so report the real total instead of a
      // 100KB-per-file estimate — no extra API calls beyond the listing we'd do anyway.
      let { count, sizeBytes } = await this.getS3CountAndSize(local);
      for (const file of local) {
        count += 1;
        try {
          // Same reason as the local branch below: the walk covers the whole store, so the stat must yield.
          sizeBytes += (await fs.promises.stat(path.join(this.localPath, file))).size;
        } catch (error) {
          this.logger.debug(`Failed to stat file: ${file}`, { error: String(error) });
        }
      }
      return { count, sizeBytes };
    }

    // The whole store is walked, for the same reason createExportStream does: this is the pre-check an
    // operator runs BEFORE the export/import migration, so it has to see every file the export will carry.
    const files = await this.listExportableFiles();
    let sizeBytes = 0;
    for (const file of files) {
      try {
        const fullPath = path.join(this.localPath, file);
        // Awaited, not statSync: a synchronous stat per file holds the event loop for the whole store,
        // so health checks, webhooks and every in-flight request wait behind a count. Measured at one
        // event-loop tick for 2000 files.
        const stats = await fs.promises.stat(fullPath);
        sizeBytes += stats.size;
      } catch (error) {
        this.logger.debug(`Failed to stat file: ${file}`, { error: String(error) });
      }
    }

    return { count: files.length, sizeBytes };
  }

  /** Counts and sizes the bucket's exportable objects, dropping from `local` every key the bucket also holds. */
  private async getS3CountAndSize(local: Set<string>): Promise<{ count: number; sizeBytes: number }> {
    let count = 0;
    let sizeBytes = 0;
    let continuationToken: string | undefined;

    do {
      const response = await this.s3Client!.send(
        new ListObjectsV2Command({
          Bucket: this.s3Bucket,
          Prefix: this.s3KeyRoot,
          ContinuationToken: continuationToken,
        }),
        { abortSignal: AbortSignal.timeout(S3_LIST_TIMEOUT_MS) },
      );

      for (const obj of response.Contents ?? []) {
        const key = this.stripS3KeyRoot(obj.Key);
        if (key === null || !this.isExportableKey(key)) continue;
        count += 1;
        sizeBytes += obj.Size ?? 0;
        local.delete(key);
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return { count, sizeBytes };
  }

  // ============================================================================
  // Export/Import - tar.gz streams (implemented in storage-transfer.ts)
  // ============================================================================

  getTransferTmpRoot(): string {
    return path.join(path.dirname(path.resolve(this.localPath)), '.openwa-transfer-tmp');
  }

  createExportStream(): Promise<PassThrough> {
    // The whole store is enumerated (iterateFiles): an export exists to be complete, and a short one
    // would leave media behind on the old backend silently after the documented local->S3 migration
    // (export, repoint STORAGE_TYPE, import).
    // A listed key openFile would refuse (an S3 object named `..`, or one sitting exactly at the key
    // root) is left out here: the export fails on any open error other than a missing object, and a
    // key that can never be opened must not fail every export.
    // Entries are read on s3Client, one at a time: the downloads' pool can be full, and the export must not
    // fail behind it.
    return createExportStream(
      () => this.listExportableFiles(),
      filePath => this.openStoredFile(filePath, this.s3Client),
      this.logger,
      { tmpRoot: this.getTransferTmpRoot() },
    );
  }

  /**
   * Whether the export carries a listed key. The file count applies the same rule, so the pre-check never
   * promises a file the archive will not hold.
   */
  private isExportableKey(file: string): boolean {
    // A key ending in "/" is a folder placeholder an S3 console leaves behind: it holds no file, and written to
    // the archive as one it would fail the import that restores it onto a local store.
    if (file.endsWith('/')) return false;
    if (this.isAllowedKey(file)) return true;
    this.logger.warn(`Leaving an unsafe storage key out of the export and the file count: ${JSON.stringify(file)}`);
    return false;
  }

  /** Every key in the store that the export carries. */
  private async listExportableFiles(): Promise<string[]> {
    const files: string[] = [];
    for await (const file of this.iterateFiles()) {
      if (this.isExportableKey(file)) files.push(file);
    }
    return files;
  }

  // Best-effort, NOT atomic: see the implementation in storage-transfer.ts for the full contract.
  importFromStream(inputStream: Readable): Promise<{ imported: number; failed: number }> {
    return importFromStream(inputStream, (filePath, data) => this.putFile(filePath, data), this.logger, {
      putStream: (filePath, stream, sizeBytes) => this.putStream(filePath, stream, sizeBytes),
      tmpRoot: this.getTransferTmpRoot(),
    });
  }

  // ============================================================================
  // Local Storage Operations (implemented in storage-local-files.ts)
  // ============================================================================

  /**
   * Local enumeration as a stream. Async + iterative (a work queue, not recursion) so a deep/wide
   * media tree can't block the event loop or stack-overflow; still bounded by the max directory
   * depth so a pathological tree can't descend unbounded.
   */
  private iterateLocalFiles(prefix = '', skipUnreadable = false): AsyncGenerator<string> {
    return iterateLocalFiles(this.localPath, prefix, { skipUnreadable, logger: this.logger });
  }

  private getLocalFile(filePath: string): Promise<Buffer> {
    return getLocalFile(this.localPath, filePath);
  }

  private putLocalFile(filePath: string, data: Buffer): Promise<void> {
    return putLocalFile(this.localPath, filePath, data);
  }

  private putLocalStream(filePath: string, stream: Readable): Promise<void> {
    return putLocalStream(this.localPath, filePath, stream);
  }

  private async runWithFallbackKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (!this.mayHaveLocalFallback && this.s3Available && !this.fallbackKeyLocks.has(key)) {
      return fn();
    }
    const prev = this.fallbackKeyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.fallbackKeyLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.fallbackKeyLocks.get(key) === tail) {
        this.fallbackKeyLocks.delete(key);
      }
    }
  }

  private fallbackMarkerPath(): string {
    return path.join(this.localPath, FALLBACK_SYNC_MARKER);
  }

  private async markLocalFallbackPending(): Promise<void> {
    await this.runWithFallbackKeyLock(FALLBACK_SYNC_MARKER, async () => {
      try {
        await fs.promises.writeFile(this.fallbackMarkerPath(), '', { mode: 0o600 });
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          try {
            await fs.promises.mkdir(this.localPath, { recursive: true, mode: 0o700 });
            await fs.promises.writeFile(this.fallbackMarkerPath(), '', { mode: 0o600 });
            return;
          } catch (retryError: unknown) {
            this.logger.warn('Failed to write local fallback sync marker', { error: String(retryError) });
            return;
          }
        }
        this.logger.warn('Failed to write local fallback sync marker', { error: String(error) });
      }
    });
  }

  private hasLocalFallbackMarker(): boolean {
    try {
      return fs.existsSync(this.fallbackMarkerPath());
    } catch {
      return false;
    }
  }

  private async clearLocalFallbackMarkerIfUnchanged(startEpoch: number): Promise<boolean> {
    return this.runWithFallbackKeyLock(FALLBACK_SYNC_MARKER, async () => {
      if (
        this.inFlightLocalFallbackWrites !== 0 ||
        this.localFallbackSyncPending ||
        this.localFallbackWriteEpoch !== startEpoch
      ) {
        return false;
      }
      try {
        await fs.promises.unlink(this.fallbackMarkerPath());
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.logger.warn('Failed to remove local fallback sync marker', { error: String(error) });
        }
      }
      return (
        this.inFlightLocalFallbackWrites === 0 &&
        !this.localFallbackSyncPending &&
        this.localFallbackWriteEpoch === startEpoch
      );
    });
  }

  private async writeLocalFallback(write: () => Promise<void>): Promise<void> {
    this.mayHaveLocalFallback = true;
    this.localFallbackWriteEpoch++;
    this.inFlightLocalFallbackWrites++;
    try {
      await this.markLocalFallbackPending();
      await write();
    } finally {
      this.inFlightLocalFallbackWrites--;
      if (this.s3Available && !this.stopped) {
        this.localFallbackSyncPending = true;
        this.scheduleLocalFallbackSync();
      }
    }
  }

  private clearFallbackSyncRetry(): void {
    if (this.fallbackSyncRetryTimer) {
      clearTimeout(this.fallbackSyncRetryTimer);
      this.fallbackSyncRetryTimer = null;
    }
  }

  private scheduleFallbackSyncRetry(): void {
    if (this.stopped || !this.s3Available || this.fallbackSyncRetryTimer) return;
    this.fallbackSyncRetryTimer = setTimeout(() => {
      this.fallbackSyncRetryTimer = null;
      this.scheduleLocalFallbackSync();
    }, this.s3ReprobeIntervalMs);
    this.fallbackSyncRetryTimer.unref();
  }

  private scheduleLocalFallbackSync(): void {
    if (this.stopped || !this.s3Available) return;
    if (this.fallbackSyncInFlight) {
      this.localFallbackSyncPending = true;
      return;
    }
    this.localFallbackSyncPending = false;
    this.clearFallbackSyncRetry();
    this.fallbackSyncInFlight = this.syncLocalFallbackToS3().finally(() => {
      this.fallbackSyncInFlight = null;
      if (this.localFallbackSyncPending && !this.stopped && this.s3Available) {
        this.localFallbackSyncPending = false;
        this.scheduleLocalFallbackSync();
      }
    });
  }

  private async syncLocalFallbackToS3(): Promise<void> {
    if (!this.s3Client || !this.s3Available || this.stopped) return;
    const startEpoch = this.localFallbackWriteEpoch;
    let synced = 0;
    let failed = 0;
    let stoppedEarly = false;
    let enumerationFailed = false;
    try {
      for await (const file of this.iterateLocalFiles('', true)) {
        if (this.stopped || !this.s3Available) {
          stoppedEarly = true;
          break;
        }
        if (!this.isAllowedKey(file)) continue;
        try {
          await this.runWithFallbackKeyLock(file, async () => {
            if (this.stopped || !this.s3Available) {
              stoppedEarly = true;
              return;
            }
            let source: ExportFileSource;
            try {
              source = await openLocalFile(this.localPath, file);
            } catch (error: unknown) {
              if (isMissingObjectError(error)) return;
              throw error;
            }
            try {
              if (source.size !== undefined) {
                await this.putS3Stream(file, source.stream, source.size);
              } else {
                source.stream.destroy();
                const buf = await this.getLocalFile(file);
                await this.putS3File(file, buf);
              }
            } finally {
              source.stream.destroy();
            }
            await this.deleteLocalFile(file);
            synced++;
          });
        } catch (error: unknown) {
          failed++;
          this.logger.warn(`Failed to sync local fallback file '${file}' to S3`, { error: String(error) });
        }
      }
    } catch (error: unknown) {
      enumerationFailed = true;
      this.logger.warn('Failed to enumerate local fallback dir after S3 recovery', { error: String(error) });
    }
    if (synced > 0) {
      this.logger.log(`Synced ${synced} local fallback file(s) to S3 after recovery`);
    }
    if (this.stopped || !this.s3Available) return;
    if (failed === 0 && !stoppedEarly && !enumerationFailed) {
      let anyRemaining = false;
      try {
        for await (const file of this.iterateLocalFiles('', true)) {
          if (this.isAllowedKey(file)) {
            anyRemaining = true;
            break;
          }
        }
      } catch {
        anyRemaining = true;
      }
      if (
        !anyRemaining &&
        this.inFlightLocalFallbackWrites === 0 &&
        !this.localFallbackSyncPending &&
        this.localFallbackWriteEpoch === startEpoch
      ) {
        const cleared = await this.clearLocalFallbackMarkerIfUnchanged(startEpoch);
        if (cleared) {
          this.mayHaveLocalFallback = false;
          return;
        }
        // A concurrent fallback write raced with marker removal; re-assert the marker and retry sync.
        await this.markLocalFallbackPending();
      }
    }
    this.scheduleFallbackSyncRetry();
  }

  private deleteLocalFile(filePath: string): Promise<void> {
    return deleteLocalFile(this.localPath, filePath);
  }

  // ============================================================================
  // S3 Storage Operations
  // ============================================================================

  /** Stream every S3 object key (prefix-stripped), following the ListObjectsV2 pagination token. */
  private async *iterateS3Files(prefix = ''): AsyncGenerator<string> {
    if (!this.s3Client) return;

    let continuationToken: string | undefined;

    do {
      const response = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: this.s3Bucket,
          Prefix: `${this.s3KeyRoot}${prefix}`,
          ContinuationToken: continuationToken,
        }),
        { abortSignal: AbortSignal.timeout(S3_LIST_TIMEOUT_MS) },
      );

      for (const obj of response.Contents ?? []) {
        const key = this.stripS3KeyRoot(obj.Key);
        if (key !== null) yield key;
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);
  }

  /** The store-relative key for a listed object, or null for one outside this deployment's key root. */
  private stripS3KeyRoot(key: string | undefined): string | null {
    return key?.startsWith(this.s3KeyRoot) ? key.slice(this.s3KeyRoot.length) : null;
  }

  private async getS3File(filePath: string): Promise<Buffer> {
    const { stream } = await this.openS3File(filePath, this.s3Client);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as ArrayBuffer));
    }
    return Buffer.concat(chunks);
  }

  private async openS3File(filePath: string, client: S3Client | null): Promise<ExportFileSource> {
    if (!client) throw new Error('S3 client not initialized');
    // Only the stream client, whose pool serves the downloads, is bounded. Checked and taken before any await.
    let held = client === this.s3StreamClient;
    if (held && this.s3OpenDownloads >= S3_MAX_OPEN_DOWNLOADS) {
      throw new DownloadsBusyException();
    }
    if (held) this.s3OpenDownloads++;
    const release = (): void => {
      if (held) this.s3OpenDownloads--;
      held = false;
    };

    let response;
    try {
      response = await client.send(
        new GetObjectCommand({
          Bucket: this.s3Bucket,
          Key: `${this.s3KeyRoot}${filePath}`,
        }),
      );
    } catch (error: unknown) {
      release();
      // Read-through: media written while S3 was down lives only in the local fallback dir, so after
      // recovery a plain S3 read would split-brain (NoSuchKey even though the app served the file
      // fine during the outage). Fall through to the local copy; if there is none, surface the
      // original S3 error so "not found" semantics are unchanged. A local copy that exists but cannot
      // be opened surfaces its own error, so it is never mistaken for a missing file.
      if ((error as { name?: string }).name !== 'NoSuchKey') throw error;
      let local: ExportFileSource;
      try {
        local = await openLocalFile(this.localPath, filePath);
      } catch (localError: unknown) {
        throw isMissingObjectError(localError) ? error : localError;
      }
      this.logger.debug(`Served '${filePath}' from the local fallback dir (not yet in S3)`);
      return local;
    }

    if (!response.Body) {
      release();
      throw new Error('Empty response body');
    }
    const body = response.Body as Readable;
    // Headers that took over 3 s leave the SDK's socket timer armed for the body, cutting a reader held back for 27 s;
    // withIdleBound bounds the body instead. A checksummed body (the SDK sends a checksum with every upload) wraps the
    // response as its internal `source`, which storage.service.s3-late-headers.spec.ts pins.
    const raw = body as Readable & { socket?: Socket | null; source?: { socket?: Socket | null } };
    (raw.socket ?? raw.source?.socket)?.setTimeout(0);
    // Released on the SDK body, which holds the socket: it goes back once the body is read to the end, fails, or
    // is destroyed (a client that went away, or the idle bound). Released on the guard instead, a reader that
    // stopped with the last chunks in the guard's buffer would hold the place after the socket went back.
    finished(body, release);
    return { stream: withIdleBound(body, S3_SOCKET_TIMEOUT_MS, S3_READER_IDLE_MS), size: response.ContentLength };
  }

  private async putS3File(filePath: string, data: Buffer): Promise<void> {
    if (!this.s3Client) throw new Error('S3 client not initialized');

    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.s3Bucket,
        Key: `${this.s3KeyRoot}${filePath}`,
        Body: data,
      }),
    );
  }

  private async putS3Stream(filePath: string, stream: Readable, sizeBytes: number): Promise<void> {
    if (!this.s3Client) {
      stream.destroy();
      throw new Error('S3 client not initialized');
    }

    // The SDK reads a body through a stream of its own, which re-emits a body error with no listener, ending the
    // process, and the request then waits out the socket timeout for bytes that never come. It gets a body that never
    // errors instead: a read error aborts the request and is what the upload fails with.
    // One that failed before it got here, such as a file that could not be opened, would leave the request waiting.
    if (stream.errored) throw stream.errored;
    const abort = new AbortController();
    const body = new PassThrough();
    stream.on('error', error => {
      abort.abort(error);
      body.destroy();
    });
    stream.pipe(body);
    try {
      await this.s3Client.send(
        new PutObjectCommand({
          Bucket: this.s3Bucket,
          Key: `${this.s3KeyRoot}${filePath}`,
          Body: body,
          ContentLength: sizeBytes,
        }),
        { abortSignal: abort.signal },
      );
    } catch (error) {
      throw abort.signal.aborted ? abort.signal.reason : error;
    }
  }

  private async deleteS3File(filePath: string): Promise<void> {
    if (!this.s3Client) throw new Error('S3 client not initialized');

    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.s3Bucket,
        Key: `${this.s3KeyRoot}${filePath}`,
      }),
      { abortSignal: AbortSignal.timeout(S3_DELETE_TIMEOUT_MS) },
    );
  }
}
