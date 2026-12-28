import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { In, IsNull, Not, Raw, Repository } from 'typeorm';
import { payloadRuns } from '../../common/utils/batched-prune';
import { warmFind, warmQuery } from '../../database/off-thread-reads';
import { writeUnlessRestoring } from '../../database/postgres-restore-lock';
import { createHash, randomUUID } from 'crypto';
import { Message } from '../message/entities/message.entity';
import { StorageService } from '../../common/storage/storage.service';
import { sweepOrphanedFiles } from '../../common/storage/orphan-sweep';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { startGuardedInterval } from '../../common/utils/guarded-interval';
import { extFromMimetype } from '../../common/media/mime-ext';
import { createLogger } from '../../common/services/logger.service';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';

const ARCHIVE_CONCURRENCY = 4;
const ARCHIVE_MAX_QUEUE = 16;
const MAX_SQLITE_INLINE_CAS_CHARS = 65_536;
const SQLITE_DATA_SLICE_LEN = 128;
const ARCHIVE_CAS_MAX_ATTEMPTS = 3;

function countCodePoints(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length;) {
    const point = str.codePointAt(i);
    i += point !== undefined && point > 0xffff ? 2 : 1;
    count++;
  }
  return count;
}

function sliceCodePoints(str: string, startCp: number, maxCp: number): string {
  let cp = 0;
  let i = 0;
  while (i < str.length && cp < startCp) {
    const point = str.codePointAt(i);
    i += point !== undefined && point > 0xffff ? 2 : 1;
    cp++;
  }
  const startIdx = i;
  let taken = 0;
  while (i < str.length && taken < maxCp) {
    const point = str.codePointAt(i);
    i += point !== undefined && point > 0xffff ? 2 : 1;
    taken++;
  }
  return str.slice(startIdx, i);
}

/** Storage key prefix owned by the chat-media archive; the media bucket is shared with statuses. */
export const CHAT_MEDIA_PREFIX = 'chat-media/';

/** Default per-file cap on archived chat media. */
export const DEFAULT_ARCHIVE_MAX_BYTES = 25 * 1024 * 1024;
/** Default cadence of the orphaned-file reconciliation sweep. */
const DEFAULT_ORPHAN_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Default grace window before an unreferenced archive file is deleted. */
const DEFAULT_ORPHAN_GRACE_MS = 60 * 60 * 1000;
/** How often the retention purge sweeps archived files past their TTL. */
const PURGE_INTERVAL_MS = 15 * 60 * 1000;
/** Rows cleared per purge statement. Keeps the id list far below the drivers' bind-parameter
 *  ceilings (SQLite 32766, Postgres 65535) and bounds how much work one failure can undo. */
const PURGE_BATCH_SIZE = 500;
/** Cap on batches per run, so one tick cannot monopolise the process draining a huge backlog;
 *  whatever is left is picked up by the next scheduled run. */
const PURGE_MAX_BATCHES_PER_RUN = 200;
/** Archive keys reconciled per orphan-sweep query — bounds peak memory independently of store size. */
const SWEEP_CHUNK_SIZE = 500;

/** `metadata.media.data` holding a remote URL (a URL-based send) rather than base64 bytes. */
const MEDIA_URL_POINTER = /^https?:\/\//i;
/** Largest stored metadata the purge checks for an archived marker in bulk; a larger one is checked on its own. */
const ARCHIVED_MARKER_MAX_METADATA_BYTES = 64 * 1024;
/** Upper bound on waiting for in-flight maintenance passes during shutdown. */
const MAINTENANCE_SHUTDOWN_WAIT_MS = SHUTDOWN_MAINTENANCE_WAIT_MS;

/** The inline media shape carried on a persisted row's `metadata.media`. */
interface InlineMedia {
  mimetype?: string;
  data?: string;
  omitted?: boolean;
  sizeBytes?: number;
}

/**
 * Archives chat-message media to the file store so it stays retrievable after delivery, independent
 * of the inline base64 copy the message row already carries.
 *
 * Opt-in (`CHAT_MEDIA_ARCHIVE_ENABLED`, default off) because, by default, it doubles storage for
 * media under the cap: the inline copy is left in place, since the dashboard renders from it.
 * `MESSAGE_INLINE_MEDIA=archive` changes that: once a file is stored, read back intact and the row
 * points at it, the row's inline copy is replaced with the omitted marker (`omitted: true`,
 * `archived: true`), so the bytes are kept once and served by the media route. Any failure along
 * the way leaves the inline copy, so the mode can lose a saving but never the media.
 *
 * Two recurring sweeps run regardless of that flag, which gates the writer rather than the store: a
 * retention purge (when `CHAT_MEDIA_ARCHIVE_TTL_DAYS` is non-zero) that clears files past their TTL
 * along with the columns pointing at them, and an hourly reconciliation sweep that reaps files no
 * row references — the crash leftovers of the narrow window between a file write and its row
 * update. Files and pointers written while the flag was on outlive it being turned off, so the
 * maintenance they need does not stop with the writer.
 */
@Injectable()
export class ChatMediaArchiveService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('ChatMediaArchiveService');
  /** Stops the retention purge and the orphan sweep; set while the service is running. */
  private stopMaintenance: Array<() => void> = [];
  /** First sweep sighting (epoch ms) of each unreferenced archive file, for the grace window. */
  private readonly orphanFirstSeenAt = new Map<string, number>();
  /** Last row id the retention purge walked past; the next run resumes after it. */
  private purgeCursor?: string;
  /** Set on module destroy: the schedule stops, and a purge already running stops at its next check. */
  private stopping = false;
  /** Active purge, orphan sweep, and archive runs, awaited (bounded) by onModuleDestroy. */
  private readonly inFlightMaintenance = new Set<Promise<unknown>>();
  /** Bounds simultaneous base64 decodes, uploads, and readback checks. */
  private readonly archiveLimiter = new ConcurrencyLimiter(ARCHIVE_CONCURRENCY, ARCHIVE_MAX_QUEUE);

  constructor(
    @InjectRepository(Message, 'data')
    private readonly repository: Repository<Message>,
    private readonly storageService: StorageService,
    private readonly configService: ConfigService,
  ) {}

  get enabled(): boolean {
    return this.configService.get<boolean>('chatMedia.archiveEnabled', false);
  }

  /** MESSAGE_INLINE_MEDIA=archive: an archived file replaces the row's inline copy. */
  get replacesInline(): boolean {
    return this.configService.get<'inline' | 'archive'>('chatMedia.inlineMode', 'inline') === 'archive';
  }

  /**
   * What would become of the file of a message this old, stored only now: a copy in the archive, the inline copy alone,
   * or, `expired`, nothing. The purge goes by the age of the message, so an archived copy of one past the TTL would be
   * gone at its next pass. The inline copy outlasts it, except under MESSAGE_INLINE_MEDIA=archive, which would have
   * replaced it: the TTL there says how long the file of a message is kept at all.
   */
  placeOf(createdAt: Date, fromMe: boolean): 'archive' | 'inline' | 'expired' {
    const archives = this.enabled && (!fromMe || this.configService.get<boolean>('chatMedia.archiveOutbound', false));
    if (!archives) return 'inline';
    const cutoff = this.purgeCutoff(Date.now());
    if (!cutoff || createdAt >= cutoff) return 'archive';
    return this.replacesInline ? 'expired' : 'inline';
  }

  /** The time before which the archived file of a message is purged, or undefined while files are kept forever. */
  private purgeCutoff(now: number): Date | undefined {
    const ttlDays = this.configService.get<number>('chatMedia.ttlDays', 0);
    return ttlDays > 0 ? new Date(now - ttlDays * 24 * 60 * 60 * 1000) : undefined; // 0 = keep forever
  }

  onModuleInit(): void {
    const failed = (what: string) => (err: unknown) =>
      this.logger.error(`${what} failed`, err instanceof Error ? err.stack : String(err));
    const sweepIntervalMs = this.configService.get<number>(
      'chatMedia.orphanSweepIntervalMs',
      DEFAULT_ORPHAN_SWEEP_INTERVAL_MS,
    );
    this.stopMaintenance = [
      // Once at startup, then on a timer; a pass that outlasts its interval is not stacked on.
      startGuardedInterval(() => this.purgeExpired(Date.now()), PURGE_INTERVAL_MS, failed('Chat media purge')),
      // The first pass only records first-seen; nothing is deleted before the grace window.
      startGuardedInterval(
        () => this.sweepOrphanedMedia(Date.now()),
        sweepIntervalMs,
        failed('Chat media orphan sweep'),
      ),
    ];
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.archiveLimiter.close();
    for (const stop of this.stopMaintenance) stop();
    this.stopMaintenance = [];
    if (this.inFlightMaintenance.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all([...this.inFlightMaintenance]),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, MAINTENANCE_SHUTDOWN_WAIT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private trackMaintenance<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightMaintenance.add(settled);
    void settled.finally(() => this.inFlightMaintenance.delete(settled));
    return promise;
  }

  /** The data source has already closed; no further repository queries or updates may run. */
  private get dbClosed(): boolean {
    return this.repository.manager?.connection?.isInitialized === false;
  }

  /** The gateway is stopping or the data source has closed: a purge in flight keeps its remaining rows. */
  private get closed(): boolean {
    return this.stopping || this.dbClosed;
  }

  /**
   * Archive the media of an already-persisted message row, then point the row at the stored file.
   *
   * Row-first by construction — the caller persists before calling this — so a crash mid-archive
   * leaves a consistent row whose media is simply not archived, never a row pointing at a file that
   * does not exist. The reverse window (file written, row update failed) leaves an unreferenced
   * file, which is the reconciliation sweep's job.
   *
   * Never throws: archiving is a side benefit of receiving a message, and a storage hiccup must not
   * surface on the receive path. Returns the storage key when a file was written.
   */
  async archive(row: Pick<Message, 'id' | 'sessionId' | 'metadata' | 'mediaPath'>): Promise<string | null> {
    if (!this.enabled || this.closed) return null;
    // Outbound rows have two possible writers (the REST/bulk persist and the engine echo), so the
    // same row can reach here twice. A second write would leave the first file referenced by
    // nothing but still inside the grace window — work and storage for no gain.
    if (row.mediaPath) return null;

    const media = (row.metadata as { media?: InlineMedia } | null | undefined)?.media;
    if (!media?.data || media.omitted || !media.mimetype) return null;
    // A URL-based send stores the URL STRING as `data`, not bytes. `Buffer.from(url, 'base64')`
    // does not throw — it yields ~18 bytes of noise — and the read endpoint consults the archive
    // BEFORE the inline copy, so archiving one would serve garbage in place of the correct 404.
    // Same discriminator the send path and the export controller already apply to this value.
    if (MEDIA_URL_POINTER.test(media.data)) return null;

    const maxBytes = this.configService.get<number>('chatMedia.maxBytes', DEFAULT_ARCHIVE_MAX_BYTES);
    // Measure decoded bytes; a plugin or imported row may supply an incorrect sizeBytes.
    const sizeBytes = Buffer.byteLength(media.data, 'base64');
    if (sizeBytes > maxBytes) return null;

    const admittedMedia = { ...media, data: media.data, mimetype: media.mimetype };
    return this.trackMaintenance(
      (async () => {
        try {
          return await this.archiveLimiter.run(() => this.archiveAdmitted(row, admittedMedia));
        } catch (error) {
          if (error instanceof Error && error.message === 'ConcurrencyLimiter closed') return null;
          if (error instanceof Error && error.message === 'ConcurrencyLimiter queue full') {
            this.logger.warn(
              `Chat media archive queue full; keeping media inline for session ${row.sessionId}, message ${row.id}`,
            );
            return null;
          }
          throw error;
        }
      })(),
    );
  }

  private async archiveAdmitted(
    row: Pick<Message, 'id' | 'sessionId' | 'metadata' | 'mediaPath'>,
    media: InlineMedia & { data: string; mimetype: string },
  ): Promise<string | null> {
    if (this.closed) return null;

    // A random key rather than the WhatsApp message id: message ids are engine-controlled strings
    // that can carry '/' (base64 id segments), which would silently nest the object and leak the
    // id into S3 keys. The row is read on the way out anyway, so nothing is gained by a derivable
    // key. Mirrors the status store.
    const key = `${CHAT_MEDIA_PREFIX}${row.sessionId}/${randomUUID()}.${extFromMimetype(media.mimetype)}`;
    const bytes = Buffer.from(media.data, 'base64');
    const expectedHash = createHash('sha256').update(bytes).digest();
    try {
      await this.storageService.putFile(key, bytes);
    } catch (error) {
      this.logger.error(
        `Failed to archive chat media for session ${row.sessionId}, message ${row.id}`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }

    try {
      if (this.replacesInline) {
        await this.verifyStoredReadback(key, bytes.length, expectedHash);
        const isPostgres = this.repository.manager?.connection?.options?.type === 'postgres';
        for (let attempt = 0; attempt < ARCHIVE_CAS_MAX_ATTEMPTS; attempt++) {
          if (this.closed) {
            await this.storageService.deleteFile(key).catch(() => undefined);
            return null;
          }
          const current = await this.repository.findOne({
            where: { id: row.id, mediaPath: IsNull(), type: Not('revoked') },
            select: { id: true, metadata: true, waMessageId: true },
          });
          const metadata = current?.metadata;
          const currentMedia = (metadata as { media?: InlineMedia } | null | undefined)?.media;
          // The media route needs a WhatsApp id. An id-less send must keep its inline bytes.
          if (!current?.waMessageId || !currentMedia?.data || currentMedia.data !== media.data) {
            await this.storageService.deleteFile(key).catch(() => undefined);
            return null;
          }
          const { data: _data, ...rest } = currentMedia;
          void _data;
          // Publish the verified pointer using compact metadata fingerprints in WHERE (never binding up to
          // 33 MiB of raw base64 in SQL) so concurrent reactions, edits, or revokes win instead of being overwritten.
          const qb = this.repository
            .createQueryBuilder()
            .update()
            .set({
              mediaPath: key,
              mediaMimetype: media.mimetype,
              metadata: {
                ...metadata,
                media: { ...rest, omitted: true, sizeBytes: bytes.length, archived: true },
              },
            })
            .where({ id: row.id, type: Not('revoked'), mediaPath: IsNull() });

          if (isPostgres) {
            const nonMediaObj = { ...(metadata as Record<string, unknown>) };
            delete nonMediaObj.media;
            const mediaMetaObj = { ...(currentMedia as Record<string, unknown>) };
            delete mediaMetaObj.data;
            const nonMediaJson = JSON.stringify(nonMediaObj);
            const mediaMetaJson = JSON.stringify(mediaMetaObj);
            // PostgreSQL jsonb rejects \u0000 escapes (SQLSTATE 22P05) that are valid in text simple-json columns.
            // Fall back to a compact full-column md5 check when metadata contains an escaped NUL.
            if (
              nonMediaJson.includes('\\u0000') ||
              mediaMetaJson.includes('\\u0000') ||
              currentMedia.data.includes('\u0000')
            ) {
              const metadataMd5 = createHash('md5').update(JSON.stringify(metadata)).digest('hex');
              qb.andWhere(`md5("metadata") = :metadataMd5`, { metadataMd5 });
            } else {
              const dataMd5 = createHash('md5').update(currentMedia.data).digest('hex');
              qb.andWhere(`("metadata"::jsonb - 'media') = CAST(:nonMedia AS jsonb)`, {
                nonMedia: nonMediaJson,
              })
                .andWhere(`(("metadata"::jsonb -> 'media') - 'data') = CAST(:mediaMeta AS jsonb)`, {
                  mediaMeta: mediaMetaJson,
                })
                .andWhere(`md5("metadata"::jsonb -> 'media' ->> 'data') = :dataMd5`, { dataMd5 });
            }
          } else {
            const rawSnapshot = JSON.stringify(metadata);
            const dataLiteral = JSON.stringify(currentMedia.data);
            const firstIdx = rawSnapshot.indexOf(dataLiteral);
            const isUniqueData = firstIdx !== -1 && rawSnapshot.indexOf(dataLiteral, firstIdx + 1) === -1;
            const prefix = isUniqueData ? rawSnapshot.slice(0, firstIdx) : '';
            const suffix = isUniqueData ? rawSnapshot.slice(firstIdx + dataLiteral.length) : '';
            if (
              rawSnapshot.length <= MAX_SQLITE_INLINE_CAS_CHARS ||
              !isUniqueData ||
              prefix.length + suffix.length > MAX_SQLITE_INLINE_CAS_CHARS
            ) {
              qb.andWhere('"metadata" = :rawSnapshot', { rawSnapshot });
            } else {
              const byteLen = Buffer.byteLength(rawSnapshot, 'utf8');
              const cpLen = countCodePoints(rawSnapshot);
              const prefixCpLen = countCodePoints(prefix);
              const dataLiteralCpLen = countCodePoints(dataLiteral);
              const suffixStartCp = prefixCpLen + dataLiteralCpLen + 1;
              const sliceLen = Math.min(SQLITE_DATA_SLICE_LEN, dataLiteralCpLen);
              const midOffset = Math.floor(Math.max(0, dataLiteralCpLen - sliceLen) / 2);
              const tailOffset = Math.max(0, dataLiteralCpLen - sliceLen);
              qb.andWhere(
                'OCTET_LENGTH("metadata") = :byteLen AND LENGTH("metadata") = :cpLen ' +
                  'AND SUBSTR("metadata", 1, :prefixCpLen) = :prefix ' +
                  'AND SUBSTR("metadata", :suffixStartCp) = :suffix ' +
                  'AND SUBSTR("metadata", :dataStartCp, :sliceLen) = :dataStartSlice ' +
                  'AND SUBSTR("metadata", :dataMidCp, :sliceLen) = :dataMidSlice ' +
                  'AND SUBSTR("metadata", :dataTailCp, :sliceLen) = :dataTailSlice',
                {
                  byteLen,
                  cpLen,
                  prefixCpLen,
                  prefix,
                  suffixStartCp,
                  suffix,
                  dataStartCp: prefixCpLen + 1,
                  dataMidCp: prefixCpLen + 1 + midOffset,
                  dataTailCp: prefixCpLen + 1 + tailOffset,
                  sliceLen,
                  dataStartSlice: sliceCodePoints(dataLiteral, 0, sliceLen),
                  dataMidSlice: sliceCodePoints(dataLiteral, midOffset, sliceLen),
                  dataTailSlice: sliceCodePoints(dataLiteral, tailOffset, sliceLen),
                },
              );
            }
          }
          const result = await qb.execute();
          if (result.affected !== 0) {
            return key;
          }
        }
        await this.storageService.deleteFile(key).catch(() => undefined);
        return null;
      }
      // Conditional on the row not being revoked: a revoke that landed while the file was written
      // cleared the row, and pointing it at the file would bring the deleted media back. And on no
      // pointer yet: the other writer may have passed the snapshot guard above while this file was
      // being written, and the first pointer wins so the losing file is deleted, not stranded.
      const result = await this.repository.update(
        { id: row.id, type: Not('revoked'), mediaPath: IsNull() },
        { mediaPath: key, mediaMimetype: media.mimetype },
      );
      if (result.affected === 0) {
        await this.storageService.deleteFile(key).catch(() => undefined); // else the orphan sweep reaps it
        return null;
      }
    } catch (error) {
      // The file exists but no row references it — an orphan the sweep reaps after its grace
      // window. The row itself stays consistent (mediaPath still null), so nothing else to undo.
      this.logger.warn(
        `Chat media ${key} written but not published; keeping inline media and leaving the file for the orphan sweep`,
        {
          error: String(error),
        },
      );
      return null;
    }
    return key;
  }

  private async verifyStoredReadback(key: string, expectedLength: number, expectedHash: Buffer): Promise<void> {
    if (typeof this.storageService.openFile === 'function') {
      const source = await this.storageService.openFile(key);
      const hash = createHash('sha256');
      let actualLength = 0;
      try {
        for await (const chunk of source.stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          actualLength += buf.length;
          hash.update(buf);
        }
      } finally {
        source.stream.destroy();
      }
      if (actualLength !== expectedLength || !hash.digest().equals(expectedHash)) {
        throw new Error('Archived media did not read back intact');
      }
      return;
    }
    const stored = await this.storageService.getFile(key);
    const actualHash = createHash('sha256').update(stored).digest();
    if (stored.length !== expectedLength || !actualHash.equals(expectedHash)) {
      throw new Error('Archived media did not read back intact');
    }
  }

  /**
   * Resolve the archived media of one message, addressed the way the REST layer addresses messages
   * (session + chat + WhatsApp message id). Returns null when nothing is archived for it.
   */
  async getMedia(
    sessionId: string,
    chatIds: string[],
    waMessageId: string,
  ): Promise<{ path: string; mimetype: string; filename?: string } | null> {
    // Candidates rather than one id: an outbound row stores the caller's literal chatId or the
    // engine-neutral form depending on which writer won the persist race. The caller owns the
    // dialect resolution (it holds the lid table), so this only has to match any of them.
    const row = await this.repository.findOne({ where: { sessionId, chatId: In(chatIds), waMessageId } });
    // A revoked row serves nothing, whatever pointer it still holds.
    if (!row?.mediaPath || !row.mediaMimetype || row.type === 'revoked') return null;
    const filename = (row.metadata as { media?: { filename?: string } } | null | undefined)?.media?.filename;
    return { path: row.mediaPath, mimetype: row.mediaMimetype, filename };
  }

  /**
   * Delete archived files older than the configured retention, clearing the columns that point at
   * them. The message ROW survives — retention here governs the archived blob, not the message
   * history, which has its own lifecycle.
   *
   * A row whose file delete fails keeps its columns so the next sweep retries; clearing them would
   * strand the file until the orphan sweep's grace window. A missing file counts as deleted (see
   * StorageService), so an already-gone file never wedges its row. Returns the count cleared.
   */
  async purgeExpired(now: number): Promise<number> {
    return this.trackMaintenance(this.runPurgeExpired(now));
  }

  private async runPurgeExpired(now: number): Promise<number> {
    const cutoff = this.purgeCutoff(now);
    if (!cutoff || this.closed) return 0;

    let cleared = 0;

    // Batched, not one pass. The archive's default TTL is 0 (keep forever), so the first run after
    // an operator sets a retention can face an arbitrarily large backlog. Unbatched that backlog
    // broke three ways at once: tens of thousands of concurrent deletes, and a single
    // `UPDATE ... WHERE id IN (...)` past the driver's bind-parameter ceiling (SQLite 32766, Postgres
    // 65535) that throws AFTER the files are already gone, leaving rows pointing at deleted files and
    // every later tick repeating the same failure. Draining in bounded batches keeps each statement
    // small and makes partial progress durable. The batches walk the rows by id, resuming across runs,
    // so rows whose delete keeps failing are stepped over instead of being re-selected ahead of every
    // newer row. A batch in which every delete fails ends the run: a missing file already counts as
    // deleted, so that means the store is down, and walking on would only repeat the failure.
    //
    // On SQLite the walk orders by `+id`: a bare `id` lets the planner satisfy ORDER BY from the
    // primary-key autoindex and visit every row of the table, even with nothing to purge, and
    // better-sqlite3 runs that scan on the event loop. The unary plus starts the plan from the
    // createdAt range instead. Postgres rejects unary plus on a uuid and plans this well as it is.
    const isSqlite = ['sqlite', 'better-sqlite3'].includes(this.repository.manager.connection.options.type);
    let after = this.purgeCursor;
    this.purgeCursor = undefined;
    for (let batch = 0; batch < PURGE_MAX_BATCHES_PER_RUN; batch++) {
      if (this.closed) break;
      const qb = this.repository
        .createQueryBuilder('m')
        .select(['m.id', 'm.mediaPath'])
        .where('m.mediaPath IS NOT NULL')
        .andWhere('m.createdAt < :cutoff', { cutoff });
      if (after) qb.andWhere('m.id > :after', { after });
      const walk = qb.orderBy(isSqlite ? '+m.id' : 'm.id', 'ASC').limit(PURGE_BATCH_SIZE);
      // A row keeps its media inline ahead of its archive pointer, so the pointer is read past all of it: from a reader
      // thread first, as are the clearing statements below.
      await warmQuery(walk);
      if (this.closed) break;
      const expired = await walk.getMany();
      if (expired.length === 0) break;
      after = expired[expired.length - 1].id;

      const clearableIds: string[] = [];
      let stoppedMidBatch = false;
      for (const row of expired) {
        if (this.closed) {
          stoppedMidBatch = true;
          break;
        }
        try {
          await this.storageService.deleteFile(row.mediaPath!);
          clearableIds.push(row.id);
        } catch (err) {
          this.logger.warn(`Failed to delete expired chat media ${row.mediaPath}; keeping the row for the next sweep`, {
            error: String(err),
          });
        }
      }

      if (clearableIds.length === 0) {
        if (!stoppedMidBatch) this.purgeCursor = after;
        break;
      }
      if (this.dbClosed) break;
      // Rows whose delete failed keep their columns; they are retried once the walk wraps around. So does a row
      // whose archived marker could not be dropped, which the next run then retries with the file already gone.
      const markerKept = await this.dropArchivedMarkers(clearableIds);
      const clearedIds = clearableIds.filter(id => !markerKept.has(id));
      if (clearedIds.length > 0 && !this.dbClosed) {
        // In statements bounded by the bytes the rows hold on SQLite, which rewrites every page of each of them.
        for (const run of await payloadRuns(this.repository, 'metadata', clearedIds)) {
          if (this.dbClosed) break;
          await warmFind(this.repository, { where: { id: In(run) } });
          if (this.dbClosed) break;
          const result = await writeUnlessRestoring(this.repository, target =>
            target.update(run, {
              mediaPath: null as unknown as undefined,
              mediaMimetype: null as unknown as undefined,
            }),
          );
          if (!result) {
            // The next run finds their files gone, which it takes as deleted.
            stoppedMidBatch = true;
            break;
          }
          cleared += run.length;
        }
      }
      if (stoppedMidBatch || this.closed) break;

      // A short batch means the backlog is drained and the next run starts over from the lowest id;
      // a run that hits the batch cap resumes where it stopped.
      if (expired.length < PURGE_BATCH_SIZE) break;
      if (batch === PURGE_MAX_BATCHES_PER_RUN - 1) this.purgeCursor = after;
    }

    if (cleared > 0) this.logger.log(`Chat media retention purge cleared ${cleared} file(s)`);
    return cleared;
  }

  /**
   * Under MESSAGE_INLINE_MEDIA=archive a row also points at its file through `metadata.media.archived`, which a
   * client reads as "the bytes are behind the media route". Drop it once the file is gone, through the same
   * compare-and-set every metadata writer uses, so a reaction written meanwhile survives. An archive-only row holds
   * no base64, but a long quoted text or many reactions can still take its metadata past the size checked in bulk,
   * and nothing caps it: reactions accumulate per sender and a quoted body is whatever the sender sent. A row over
   * that size is usually an inline copy of the default mode, which never carries the marker. The bulk statement
   * reads only its size, through OCTET_LENGTH, which SQLite answers from the record header (testing the value
   * itself there made SQLite load it whole). It is then looked up on its own in the database instead of being read
   * and rewritten by the compare-and-set. That lookup scans the row's whole metadata, once per expired row, and
   * better-sqlite3 answers it without a turn of the event loop, so the loop gets one before each lookup rather than
   * being held for the batch. A shutdown that lands in one of those turns, or while a large row is read ahead, leaves
   * that row and the large rows after it for the next run. Returns the ids whose marker is still there.
   */
  private async dropArchivedMarkers(ids: string[]): Promise<Set<string>> {
    if (this.dbClosed) return new Set(ids);
    const marker = '%"archived":true%';
    const find = this.repository
      .createQueryBuilder('m')
      .select('m.id', 'id')
      .addSelect('OCTET_LENGTH(m.metadata)', 'bytes')
      .where('m.id IN (:...ids)', { ids })
      .andWhere(
        'CASE WHEN OCTET_LENGTH(m.metadata) <= :maxBytes THEN m.metadata LIKE :marker ' +
          'ELSE OCTET_LENGTH(m.metadata) IS NOT NULL END',
        { maxBytes: ARCHIVED_MARKER_MAX_METADATA_BYTES, marker },
      );
    await warmQuery(find);
    if (this.dbClosed) return new Set(ids);
    const candidates = await find.getRawMany<{ id: string; bytes: number | string }>();
    const kept = new Set<string>();
    for (const [index, { id, bytes }] of candidates.entries()) {
      if (this.dbClosed) {
        for (const rest of candidates.slice(index)) kept.add(rest.id);
        break;
      }
      const large = Number(bytes) > ARCHIVED_MARKER_MAX_METADATA_BYTES;
      if (large) {
        if (this.stopping) {
          kept.add(id);
          continue;
        }
        await yieldToEventLoop();
        if (this.dbClosed) {
          for (const rest of candidates.slice(index)) kept.add(rest.id);
          break;
        }
        if (this.stopping) {
          kept.add(id);
          continue;
        }
      }
      // The checks above, read again after each read ahead below: the row is kept, and the next turn of the loop
      // applies them to the rows after it.
      const stop = (): boolean => this.dbClosed || (large && this.stopping);
      try {
        if (large) {
          const lookup = this.repository
            .createQueryBuilder('m')
            .where('m.id = :id', { id })
            .andWhere('m.metadata LIKE :marker', { marker });
          await warmQuery(lookup);
          if (stop()) {
            kept.add(id);
            continue;
          }
          if (!(await lookup.getExists())) continue;
        }
        await this.dropArchivedMarkerForRow(id, stop);
        if (stop()) kept.add(id);
      } catch (error) {
        kept.add(id);
        this.logger.warn(`Failed to drop the archived marker of message ${id}; keeping its row for the next sweep`, {
          error: String(error),
        });
      }
    }
    return kept;
  }

  private async dropArchivedMarkerForRow(id: string, stop: () => boolean): Promise<void> {
    const target = { id, type: Not('revoked') };
    for (let attempt = 0; attempt < ARCHIVE_CAS_MAX_ATTEMPTS; attempt++) {
      await warmFind(this.repository, { where: target });
      if (stop()) return;
      const row = await this.repository.findOne({ where: target });
      if (!row) return;
      const snapshot = row.metadata;
      const media = (snapshot as { media?: Record<string, unknown> } | null | undefined)?.media;
      if (!media || !('archived' in media)) return;
      const { archived: _archived, ...rest } = media;
      void _archived;
      const metadata = { ...snapshot, media: rest };
      const result = await this.repository.update(
        {
          ...target,
          metadata:
            snapshot == null
              ? IsNull()
              : Raw(column => `${column} = :snapshot`, { snapshot: JSON.stringify(snapshot) }),
        },
        { metadata },
      );
      if (result.affected) return;
    }
    throw new Error('Message metadata changed repeatedly during update');
  }

  /**
   * Reconcile the media store with the message rows: delete `chat-media/` files no row references.
   * Scoped to that prefix — the store is shared with status media, which this sweep must never
   * touch, and the status sweep must never touch these.
   *
   * A file is deleted only after the sweep has seen it unreferenced for at least the grace window;
   * first-seen is tracked in memory, so a restart simply restarts the grace clock (fails safe) and
   * a file mid-write is never reaped. Returns the count removed.
   */
  async sweepOrphanedMedia(now: number = Date.now()): Promise<number> {
    return this.trackMaintenance(this.runSweepOrphanedMedia(now));
  }

  private async runSweepOrphanedMedia(now: number): Promise<number> {
    if (this.closed) return 0;
    const graceMs = this.configService.get<number>('chatMedia.orphanGraceMs', DEFAULT_ORPHAN_GRACE_MS);
    // Reconciled in chunks rather than as two whole-store sets: with the default TTL of 0 the
    // archive grows without bound, so collecting every key AND every archived row into memory would
    // turn the hourly sweep into a memory spike. Each chunk asks the DB only which of ITS keys are
    // referenced (an indexed lookup over a bounded key list).
    const removed = await sweepOrphanedFiles({
      storage: this.storageService,
      prefix: CHAT_MEDIA_PREFIX,
      graceMs,
      now,
      firstSeenAt: this.orphanFirstSeenAt,
      chunkSize: SWEEP_CHUNK_SIZE,
      referencedAmong: async keys => {
        const rows = await this.repository.find({ where: { mediaPath: In(keys) }, select: { mediaPath: true } });
        return new Set(rows.map(row => row.mediaPath));
      },
      onDeleteFailed: (file, err) =>
        this.logger.warn(`Failed to delete orphaned chat media ${file}`, { error: String(err) }),
      stopped: () => this.closed,
    });
    if (removed > 0) this.logger.log(`Chat media orphan sweep removed ${removed} file(s)`);
    return removed;
  }
}
