import {
  Injectable,
  BadRequestException,
  HttpException,
  HttpStatus,
  NotFoundException,
  Optional,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createLogger } from '../../common/services/logger.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { ConfigService } from '@nestjs/config';
import { captureSessionWrites, SessionWriteScope } from '../../common/utils/session-write-scope';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, QueryDeepPartialEntity, Repository, EntityManager } from 'typeorm';
import { warmFind } from '../../database/off-thread-reads';
import { createHash, randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  MessageBatch,
  BatchStatus,
  BatchMessageError,
  BatchMessageStatus,
  BatchProgress,
  BatchMessageResult,
} from './entities/message-batch.entity';
import { MessageBatchResult } from './entities/message-batch-result.entity';
import { SendBulkMessageDto } from './dto/bulk-message.dto';
import { MENTIONS_MAX, MENTION_WID_MAX_LENGTH } from './dto/send-message.dto';
import { isMentionWid } from './dto/is-mention-wid.validator';
import { isMediaUrl } from '../../common/media/media-url';
import { MessageStatus } from './entities/message.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { MessageService, DEFAULT_TEMPLATE_RENDER_MAX_CHARS } from './message.service';
import { isSpacingRefusal } from '../../common/errors/send-pacing-limited';
import {
  SendPacingService,
  isPacingLimitedError,
  countsTowardSendBreaker,
  sentNothing,
  SEND_PACING_LIMITED,
  type SettleAdmission,
} from './send-pacing.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { SessionService, linkPreviewDefault } from '../session/session.service';
import { MessageProjector } from '../session/message-projector.service';
import { isDatabaseUnavailable, type RecoveryLoss, type RecoveryRecord } from '../../common/utils/recovery-queue';
import { sharedConnectionHeld } from '../../common/utils/shared-connection';
import {
  HookExecutionError,
  HookManager,
  applyPinnedRouting,
  buildSendingExecuteOptions,
  capturePinnedRouting,
  cloneGateInput,
} from '../../core/hooks';
import {
  assertBase64LengthWithinMediaCap,
  assertBase64WithinMediaCap,
  extractDataUriMimetype,
  stripBase64DataUri,
} from './media-cap.util';
import { stripBatchMediaPayloads } from './batch-media.util';
import { logSsrfRefusal } from '../../common/media/client-facing-ssrf-error';
import { SsrfBlockedError, SSRF_BLOCKED_CLIENT_MESSAGE, urlCarriesCredentials } from '../../common/security/ssrf-guard';
import { renderedLength, renderTemplate, TemplateRenderError } from '../../common/utils/template-render';
import { IWhatsAppEngine, MessageResult } from '../../engine/interfaces/whatsapp-engine.interface';
import { sendChatId } from '../../engine/identity/wa-id';
import { resolveNonNegativeIntEnv } from '../../config/configuration';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { markNothingSent, wasNeverWritten } from '../../common/errors/engine-not-sent.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import { isUniqueViolation } from '../../common/utils/db-errors';

// Type definitions for bulk message content
interface BulkMessageContent {
  text?: string;
  caption?: string;
  mentions?: string[];
  image?: { url?: string; base64?: string; mimetype?: string; filename?: string };
  video?: { url?: string; base64?: string; mimetype?: string; filename?: string };
  audio?: { url?: string; base64?: string; mimetype?: string; filename?: string; ptt?: boolean };
  document?: { url?: string; base64?: string; mimetype?: string; filename?: string };
}

/**
 * The type a bulk item is reported and stored as: an audio item flagged ptt is a voice note, so the send
 * hooks and the stored row say 'voice', as they do for a single voice send.
 */
function messageTypeOf(type: string, content: BulkMessageContent): string {
  return type === 'audio' && content.audio?.ptt ? 'voice' : type;
}

/**
 * Resolve a batch's terminal status, in precedence order:
 *  - cancelled (cancelBatch flipped the flag) → CANCELLED. Must win over the in-memory PROCESSING
 *    status set at the start of processBatch, which would otherwise be saved back over the cancellation.
 *  - stopped on the first error (stopOnError) → FAILED, even if some messages were already sent.
 *  - otherwise → COMPLETED, or FAILED only when every attempt failed.
 */
export function resolveFinalBatchStatus(
  cancelled: boolean,
  stoppedOnError: boolean,
  progress: Pick<BatchProgress, 'sent' | 'failed'>,
): BatchStatus {
  if (cancelled) return BatchStatus.CANCELLED;
  if (stoppedOnError) return BatchStatus.FAILED;
  return progress.failed > 0 && progress.sent === 0 ? BatchStatus.FAILED : BatchStatus.COMPLETED;
}

/**
 * Build the error stored on a batch result. An SSRF block names the internal host/IP it refused, so
 * it must never be persisted/returned verbatim — it would be readable via GET batch status. Map it to
 * a generic, code-tagged message; a pacing refusal keeps its own code so batch results distinguish
 * policy 429s from engine refusals, with the rule and the wait its 429 names, since a batch has no other
 * answer to read them from; ordinary errors keep their (non-sensitive) message.
 */
export function sanitizeBatchError(error: unknown): BatchMessageError {
  if (error instanceof SsrfBlockedError) {
    return { code: 'SEND_BLOCKED', message: SSRF_BLOCKED_CLIENT_MESSAGE };
  }
  if (isPacingLimitedError(error)) {
    return {
      code: SEND_PACING_LIMITED,
      message: error instanceof Error ? error.message : String(error),
      ...pacingRefusalDetail(error instanceof HttpException ? error.getResponse() : undefined),
    };
  }
  return { code: 'SEND_FAILED', message: error instanceof Error ? error.message : String(error) };
}

/**
 * The `reason` and `retryAfterSeconds` of a pacing refusal, read from its 429 body or from a stored batch
 * result. Each is left out when absent: a result stored before they existed has neither.
 */
function pacingRefusalDetail(body: unknown): Pick<BatchMessageError, 'reason' | 'retryAfterSeconds'> {
  const { reason, retryAfterSeconds } = (body ?? {}) as Record<string, unknown>;
  return {
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(typeof retryAfterSeconds === 'number' ? { retryAfterSeconds } : {}),
  };
}

/**
 * How often a batch that waits for the session's minimum gap or hourly cap looks again. The wait can end early: the
 * setting is changed, or the send it waits behind is given up.
 */
const GAP_RECHECK_MS = 1_000;
/** After how many of those looks it reads its row again. A cancel made on another node is in the row alone. */
const ROW_RECHECK_LOOKS = 30;

/** The most `randomizeDelay` adds to the time between two items. */
const MAX_JITTER_MS = 2_000;

/**
 * Per-process cap on concurrently-processing bulk batches. Each in-flight batch holds its full message
 * set (with base64 media) in memory and is dispatched fire-and-forget, so without a ceiling a burst of
 * batches can exhaust host memory. Env-overridable; 0 disables the cap. Default is generous — it only
 * trips a genuine runaway, not normal use. Per-process (not cluster-wide).
 */
const DEFAULT_MAX_CONCURRENT_BATCHES = 50;
export function resolveMaxConcurrentBatches(): number {
  return resolveNonNegativeIntEnv(process.env.BULK_MAX_CONCURRENT_BATCHES, DEFAULT_MAX_CONCURRENT_BATCHES); // 0 = unlimited
}

/** Maximum time onModuleDestroy waits for active batches to finish finalizing before continuing teardown. */
export const BULK_SHUTDOWN_DRAIN_MS = 5_000;

/** Per-run state threaded through the executeBatch pipeline stages (was local/closure state). */
interface BatchExecutionState {
  results: BatchMessageResult[];
  unpersistedResults: Array<{ index: number; result: BatchMessageResult }>;
  stoppedOnError: boolean;
  abortedByShutdown: boolean;
  cancelledByDb: boolean;
  /**
   * Another writer ended the row (a reap after the session was taken over): keep its status and
   * record only what this run sent.
   */
  endedElsewhere: boolean;
  abortSignal: AbortSignal;
  linkPreview?: boolean;
  initiatedDuringMessageSent: boolean;
  /** The random part of the delay before the current item, which the wait for a minimum gap takes on (batchWaitMs). */
  jitterMs: number;
}

/** A terminal status only another writer can have put on a row this run still holds as PROCESSING. */
const ENDED_ELSEWHERE = new Set<BatchStatus>([BatchStatus.FAILED, BatchStatus.COMPLETED]);

/** Cross-dialect check for an FK constraint failure (parent message_batches row deleted with its session). */
function isForeignKeyViolation(error: unknown): boolean {
  if (error == null || typeof error !== 'object') return false;
  const e = error as { code?: string; message?: string; driverError?: { code?: string; message?: string } };
  const code = e.driverError?.code ?? e.code;
  if (code === '23503' || code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return true;
  const message = `${e.driverError?.message ?? ''} ${e.message ?? ''}`;
  return /FOREIGN KEY constraint failed/i.test(message);
}

/** Maximum code points stored in `message_batch_results.messageId` (`varchar(255)` on PostgreSQL). */
const BATCH_RESULT_MESSAGE_ID_MAX_CHARS = 255;

function clampResultMessageId(messageId: string | undefined): string | null {
  if (messageId == null) return null;
  const cleaned = messageId.includes('\u0000') ? messageId.replaceAll('\u0000', '') : messageId;
  if (cleaned.length <= BATCH_RESULT_MESSAGE_ID_MAX_CHARS) return cleaned;
  const codePoints = Array.from(cleaned);
  return codePoints.length <= BATCH_RESULT_MESSAGE_ID_MAX_CHARS
    ? cleaned
    : codePoints.slice(0, BATCH_RESULT_MESSAGE_ID_MAX_CHARS).join('');
}

const TAKEOVER_REASON = 'session taken from a lapsed node';

/** The reap of a takeover the database refused, kept in the session lane to run once it answers (see keepReap). */
class KeptReap implements RecoveryRecord {
  readonly lane = 'session' as const;

  constructor(
    readonly key: string,
    readonly sessionId: string,
    readonly since: number,
    private readonly steps: { reap(): Promise<void>; lost(reason: RecoveryLoss): void },
  ) {}

  bytes(): number {
    return this.key.length;
  }

  /** It fails only what the vanished node left, under the claim that took its session over: right whatever its age. */
  ageCapped(): boolean {
    return false;
  }

  async retry(): Promise<boolean> {
    // Not while a restore holds the connection: it would run on the batches the restore puts back.
    if (sharedConnectionHeld()) return false;
    await this.steps.reap();
    return true;
  }

  lost(reason: RecoveryLoss): void {
    this.steps.lost(reason);
  }
}

@Injectable()
export class BulkMessageService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger(BulkMessageService.name);
  private readonly processingBatches = new Map<string, boolean>(); // Track active batches for cancellation
  private readonly batchAborts = new Map<string, AbortController>();
  private readonly runningBatches = new Map<string, Promise<void>>();
  private readonly activeBatchContext = new AsyncLocalStorage<string>();
  private readonly activeResults = new Map<string, { results: BatchMessageResult[]; committedLength: number }>();
  private inFlightBatches = 0; // count of batches currently in processBatch (memory bound, see cap above)
  /** Set at the top of onModuleDestroy: no batch may start sending once the shutdown fail has run. */
  private shuttingDown = false;

  constructor(
    @InjectRepository(MessageBatch, 'data')
    private readonly batchRepository: Repository<MessageBatch>,
    private readonly engines: EngineRegistry,
    private readonly messageService: MessageService,
    private readonly hookManager: HookManager,
    private readonly pacing: SendPacingService,
    // Trailing @Optional, matching the convention used elsewhere here: the running app always
    // provides it, while direct-construction unit tests omit it and every batch then reads as this
    // node's — which is exactly a single-process deployment.
    @Optional()
    private readonly ownership?: SessionOwnershipService,
    // Same trailing-@Optional convention: supplies template.renderMaxChars for the substitution cap
    // below. Absent in direct-construction unit tests, which then fall back to the shared default.
    @Optional()
    private readonly configService?: ConfigService,
    // The drain signal, set when shutdown begins and SHUTDOWN_DELAY_MS before onModuleDestroy. Only
    // new batches are refused on it: one accepted before the drain runs until the teardown fails it.
    @Optional()
    private readonly shutdownService?: ShutdownService,
    // Optional trailing session lookup so bulk text sends honor the session's linkPreview default.
    @Optional()
    private readonly sessionService?: SessionService,
    // Optional for the same reason: its queue keeps the reap of a takeover the database refused.
    @Optional()
    private readonly messageProjector?: MessageProjector,
    // Trailing @Optional so direct-construction unit tests without a child repository keep their legacy fallback.
    @Optional()
    @InjectRepository(MessageBatchResult, 'data')
    private readonly batchResultRepository?: Repository<MessageBatchResult>,
  ) {}

  /**
   * A session this process takes over from a node whose lease lapsed leaves that node's unfinished
   * batches behind, whichever path took it: an explicit start or stop as much as the takeover sweep.
   * Registered here, before any bootstrap hook can start a session.
   */
  onModuleInit(): void {
    this.ownership?.onAdoption((sessionId, manager) => this.reapAdopted(sessionId, manager), true);
  }

  /**
   * The reap of a takeover, in the transaction of its claim. On SQLite a statement the database refuses leaves that
   * transaction to commit the claim without the reap, so a reap refused because the database cannot answer is kept
   * and run again once it answers (on PostgreSQL the claim fails with it, and the kept reap finds its claim gone).
   */
  private async reapAdopted(sessionId: string, manager?: EntityManager): Promise<number> {
    try {
      return await this.reapProcessingBatches(sessionId, TAKEOVER_REASON, manager);
    } catch (error) {
      this.keepReap(sessionId, error);
      throw error;
    }
  }

  /**
   * Keep a refused reap of a takeover. It runs only while the claim that took the session over stands, in memory and
   * on the row: under another claim, of this node or a peer, a batch left unfinished is that claim's own.
   */
  private keepReap(sessionId: string, error: unknown): void {
    const queue = this.messageProjector?.recoveryQueue?.();
    const ownership = this.ownership;
    if (!queue || !ownership || !isDatabaseUnavailable(error)) return;
    const claim = ownership.captureClaim(sessionId);
    const key = `${sessionId}:batches`;
    this.logger.warn(
      'Keeping the reap of the batches a vanished node left, refused by the database, until it answers',
      {
        sessionId,
        action: 'batch_reap_kept',
      },
    );
    queue.park(
      key,
      new KeptReap(key, sessionId, Date.now(), {
        reap: async () => {
          if (claim() && (await ownership.hasLiveOwnClaim(sessionId))) {
            await this.reapProcessingBatches(sessionId, TAKEOVER_REASON);
          }
        },
        lost: reason =>
          this.logger.error('A kept reap of the batches a vanished node left was given up', undefined, {
            sessionId,
            reason,
            action: 'batch_reap_lost',
          }),
      }),
    );
  }

  /**
   * Transition orphaned batches on startup. A batch still in PENDING or PROCESSING belongs to a
   * previous (crashed/restarted) process — this fresh process is not driving it, so it would
   * otherwise be stuck there forever. Mark it FAILED. Auto-resume is intentionally NOT
   * done here: resuming risks re-sending messages already delivered before the crash.
   *
   * "A previous process" is not the same as "any process". A batch is only ever driven by whichever
   * process holds its session's engine, so a batch belongs to a peer exactly when its session does.
   * Without that distinction a booting replica declares a live peer's in-flight batches FAILED
   * while they are still sending — the caller is told the send failed, and the messages go out
   * anyway. Batch ownership follows session ownership rather than being tracked separately,
   * because the two cannot diverge: only the engine holder can send.
   */
  async onApplicationBootstrap(): Promise<void> {
    // Ids first, then one whole row at a time: an unfinished row still holds its media payloads, and a run that
    // crashed with many of them must not need room for all at once, nor for a live peer's.
    const unfinished = await this.batchRepository.find({
      select: { id: true, sessionId: true },
      where: { status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
    });
    const orphaned = await this.ownedByThisNode(unfinished);
    let failed = 0;
    for (const { id } of orphaned) {
      await warmFind(this.batchRepository, { where: { id } });
      const batch = await this.batchRepository.findOne({ where: { id } });
      if (await this.failOrphanedBatch(batch ?? { id })) failed++;
    }
    if (failed > 0) {
      this.logger.warn(`Marked ${failed} orphaned unfinished batch(es) FAILED on startup (interrupted by a restart)`);
    }
    const skipped = unfinished.length - orphaned.length;
    if (skipped > 0) {
      this.logger.log(`Left ${skipped} unfinished batch(es) alone: their sessions are held by another node`);
    }
  }

  /**
   * Fail the batches this process holds on shutdown. Shutdown releases its sessions, and a node that
   * starts a released session is not adopting it from a lapsed lease, so it never reaps a batch left
   * PENDING or PROCESSING here: the row would stay unfinished until that node restarts. Runs before
   * TypeORM closes the database (onApplicationShutdown). The row is read first so the FAILED write strips
   * its stored media payloads, as every other terminal path does. The marker is cleared only once the
   * row is FAILED, so a run stops at its next item and records what it sent under that status.
   * A batch whose row is still being written here is not found; the flag makes its pickup fail it.
   */
  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    for (const id of [...this.processingBatches.keys()]) {
      try {
        // Read on the event loop, not ahead on the reader thread: there it would wait behind any read under way.
        const row = await this.batchRepository.findOne({ where: { id } });
        if (await this.failOrphanedBatch(row ?? { id })) this.processingBatches.set(id, false);
      } catch (error) {
        this.logger.error(`Could not mark batch ${id} FAILED on shutdown: ${String(error)}`);
      } finally {
        this.batchAborts.get(id)?.abort();
      }
    }
    for (const controller of this.batchAborts.values()) {
      controller.abort();
    }

    // Drain active batch runs (excluding the current batch if shutdown is invoked re-entrantly
    // from inside an active batch execution) so terminal DB writes settle before teardown closes
    // the connection pool.
    const currentBatchId = this.activeBatchContext.getStore();
    const pending = [...this.runningBatches.entries()].filter(([id]) => id !== currentBatchId).map(([, run]) => run);
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, BULK_SHUTDOWN_DRAIN_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  }

  private toResultRow(
    batchDbId: string,
    itemIndex: number,
    result: BatchMessageResult,
  ): QueryDeepPartialEntity<MessageBatchResult> {
    return {
      batchDbId,
      itemIndex,
      chatId: result.chatId,
      status: result.status,
      messageId: clampResultMessageId(result.messageId),
      error: result.error ? JSON.stringify(result.error) : null,
      sentAt: result.sentAt
        ? result.sentAt instanceof Date
          ? result.sentAt.toISOString()
          : String(result.sentAt)
        : null,
    };
  }

  private fromResultRow(row: MessageBatchResult): BatchMessageResult {
    const item: BatchMessageResult = {
      chatId: row.chatId,
      status: row.status,
    };
    if (row.messageId != null) item.messageId = row.messageId;
    if (row.error != null) {
      try {
        const parsed: unknown = JSON.parse(row.error);
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof (parsed as { code?: unknown }).code === 'string' &&
          typeof (parsed as { message?: unknown }).message === 'string'
        ) {
          item.error = {
            code: (parsed as { code: string }).code,
            message: (parsed as { message: string }).message,
            ...pacingRefusalDetail(parsed),
          };
          if ((parsed as { outcomeUnknown?: unknown }).outcomeUnknown === true) item.error.outcomeUnknown = true;
        } else {
          item.error = { code: 'SEND_FAILED', message: row.error };
        }
      } catch {
        item.error = { code: 'SEND_FAILED', message: row.error };
      }
    }
    if (row.sentAt != null) item.sentAt = new Date(row.sentAt);
    return item;
  }

  private async loadBatchResults(batch: Pick<MessageBatch, 'id' | 'results'>): Promise<BatchMessageResult[]> {
    if (this.batchResultRepository) {
      const rows = await this.batchResultRepository.find({
        where: { batchDbId: batch.id },
        order: { itemIndex: 'ASC' },
      });
      if (rows.length > 0) {
        return rows.map(row => this.fromResultRow(row));
      }
    }
    return batch.results ?? [];
  }

  private async loadMergedBatchResults(batch: Pick<MessageBatch, 'id' | 'results'>): Promise<BatchMessageResult[]> {
    const persisted = await this.loadBatchResults(batch);
    const live = this.activeResults.get(batch.id);
    if (live && live.committedLength > persisted.length) {
      return live.results.slice(0, live.committedLength);
    }
    return persisted;
  }

  private async persistBatchResult(batchDbId: string, itemIndex: number, result: BatchMessageResult): Promise<void> {
    if (!this.batchResultRepository) return;
    await this.batchResultRepository.upsert(this.toResultRow(batchDbId, itemIndex, result), ['batchDbId', 'itemIndex']);
  }

  private async flushUnpersistedResults(
    batchDbId: string,
    unpersisted: Array<{ index: number; result: BatchMessageResult }>,
    ignoreParentGone = false,
  ): Promise<void> {
    if (!this.batchResultRepository || unpersisted.length === 0) return;
    while (unpersisted.length > 0) {
      const next = unpersisted[0];
      try {
        await this.persistBatchResult(batchDbId, next.index, next.result);
      } catch (error) {
        if (ignoreParentGone && isForeignKeyViolation(error)) {
          unpersisted.length = 0;
          return;
        }
        throw error;
      }
      unpersisted.shift();
    }
  }

  /**
   * Guarded on the unfinished statuses in the UPDATE itself: the row was read before this write, and
   * a batch that finalized in between must keep its real status, progress and results. Returns
   * whether the row was still unfinished and is now FAILED. Without `messages` (the row could not
   * be read) the stored payloads are left as they are.
   *
   * `withRunState` is for the run's own failure path only: that run holds the progress, results and
   * currentIndex of what it sent, newer than the row. A reap must not write them back, since what it
   * read can be older than a progress write the batch's still-running node made since.
   */
  private async failOrphanedBatch(
    batch: Pick<MessageBatch, 'id'> & Partial<MessageBatch>,
    withRunState = false,
    repository = this.batchRepository,
    unpersistedResults?: Array<{ index: number; result: BatchMessageResult }>,
  ): Promise<boolean> {
    let flushed = true;
    if (unpersistedResults?.length) {
      try {
        await this.flushUnpersistedResults(batch.id, unpersistedResults, true);
      } catch (error) {
        flushed = false;
        this.logger.warn(
          `Could not flush ${unpersistedResults.length} unpersisted result(s) for batch ${batch.id} before failing it: ${String(error)}`,
        );
      }
    }
    const set: QueryDeepPartialEntity<MessageBatch> = { status: BatchStatus.FAILED, completedAt: new Date() };
    if (batch.messages) {
      stripBatchMediaPayloads(batch.messages);
      set.messages = batch.messages as QueryDeepPartialEntity<MessageBatch>['messages'];
    }
    if (withRunState && flushed) {
      if (batch.progress) set.progress = batch.progress;
      if (batch.results && !this.batchResultRepository) set.results = batch.results;
      if (batch.currentIndex !== undefined) set.currentIndex = batch.currentIndex;
    }
    const failed = await repository.update(
      { id: batch.id, status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) },
      set,
    );
    return Boolean(failed.affected);
  }

  /**
   * Fail a session's unfinished (PENDING or PROCESSING) batches after the session was taken over from a
   * node whose lease lapsed: a batch that node saved but never picked up is as orphaned as one it was
   * running. Same policy as the boot reaper and for the same reason: the dead node's already-sent
   * messages are unknowable, so resuming risks double-sends: FAILED with the payloads stripped is the
   * honest terminal state, and the caller can re-issue the batch knowingly.
   *
   * Runs after this process claims the session from, or releases the claim of, such a node (see
   * onModuleInit). A batch this process created or is still running is not orphaned, as when it held
   * the session before or still runs a stale engine for it: createBatch registers every batch before
   * its row is written, so only the lapsed node's batches go.
   */
  async reapProcessingBatches(sessionId: string, reason: string, manager?: EntityManager): Promise<number> {
    const repository = manager?.getRepository(MessageBatch) ?? this.batchRepository;
    // Ids first, as at boot: the payloads are read one row at a time, and never for a batch left alone.
    const unfinished = (
      await repository.find({
        select: { id: true },
        where: { status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]), sessionId },
      })
    ).filter(batch => !this.processingBatches.has(batch.id));
    let failed = 0;
    for (const { id } of unfinished) {
      // Inside the transaction of a takeover this reads on the connection that holds it, as it did.
      await warmFind(repository, { where: { id } });
      const batch = await repository.findOne({ where: { id } });
      if (await this.failOrphanedBatch(batch ?? { id }, false, repository)) failed++;
    }
    if (failed > 0) {
      this.logger.warn(`Marked ${failed} unfinished batch(es) FAILED for session ${sessionId} (${reason})`);
    }
    return failed;
  }

  /**
   * Narrow to the batches this process may act on. With no ownership service — a single-process
   * deployment, or a directly-constructed unit test — every batch qualifies, which is the behaviour
   * that existed before ownership was recorded at all.
   */
  private async ownedByThisNode(batches: MessageBatch[]): Promise<MessageBatch[]> {
    if (!this.ownership || batches.length === 0) return batches;
    const claimable = new Set(await this.ownership.claimable([...new Set(batches.map(b => b.sessionId))]));
    return batches.filter(batch => claimable.has(batch.sessionId));
  }

  async createBatch(sessionId: string, dto: SendBulkMessageDto): Promise<MessageBatch> {
    // Capture synchronously before the first await so batches started from inside a `message:sent`
    // hook suppress echo re-triggering for all items even after the hook's ALS scope settles.
    const initiatedDuringMessageSent = this.hookManager?.isEventInFlight?.('message:sent') === true;
    // Validate the session is started (guard only — the batch is sent later, by drainBatch).
    this.engines.require(sessionId, () => new BadRequestException(`Session '${sessionId}' is not active`));

    // Collapse exact duplicate entries — same chatId, type, content, and variables; first
    // occurrence wins, order preserved. A true repeat would only re-run the engine (and the
    // moderation gate) for an entry already covered, but distinct messages to the same chatId
    // (a text followed by an image, say) must all be sent.
    const seenEntries = new Set<string>();
    const messages: SendBulkMessageDto['messages'] = [];
    for (const entry of dto.messages) {
      const chatId = sendChatId(entry.chatId);
      const message = chatId === entry.chatId ? entry : { ...entry, chatId, writtenAs: entry.chatId };
      // Hashed, not retained verbatim: the raw JSON of a 100-item media batch is a second copy of
      // the whole payload (up to the body limit) held for the length of the loop.
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([message.chatId, message.type, message.content, message.variables]))
        .digest('base64');
      if (seenEntries.has(fingerprint)) continue;
      seenEntries.add(fingerprint);
      messages.push(message);
    }

    // Bound every outbound base64 blob to the media byte cap before the whole messages array (with
    // its base64 payloads) is persisted into the batch row. Mirrors the single-send cap in
    // MessageService.buildMediaInput. The same check runs again per item after variables and the
    // message:sending gate are applied (see executeBatch).
    for (const { type, content } of messages) {
      this.assertContentMediaWithinCap(content);
      this.assertItemContent(type, content, true);
    }

    const batchId = dto.batchId || `batch_${randomUUID().split('-')[0]}`;
    // '.' and '..' are dot segments: URL clients collapse them, so the statusUrl and the status and
    // cancel routes for such a batch would resolve to a different path and it could never be reached.
    if (batchId === '.' || batchId === '..') {
      throw new BadRequestException(`Batch ID '${batchId}' is not allowed`);
    }

    // Check if this batchId already exists FOR THIS SESSION. Scoping by sessionId (matching how
    // getBatchStatus/cancelBatch already query) makes (sessionId, batchId) the namespace: one session
    // can't deny another a batchId, and the 400-vs-202 difference can't probe another session's ids.
    const lifetime = captureSessionWrites(this.batchRepository.manager?.connection ?? this.batchRepository, sessionId);
    let handedOff = false;
    try {
      // Only whether it exists: an old batch keeps its media ahead of most of its columns, which this does not read.
      const existing = await this.batchRepository.findOne({ where: { batchId, sessionId }, select: { id: true } });
      if (existing) {
        throw new BadRequestException(`Batch ID '${batchId}' already exists`);
      }

      // A batch started inside quiet hours is refused whole, with the wait until they end: accepting it
      // would only fail every item. One that runs into them fails its items one by one (see executeBatch),
      // honouring stopOnError, like every other pacing refusal. After the lookup, so a caller retrying a
      // batch that was accepted learns that it exists.
      this.pacing.assertOutsideQuietHours(sessionId);

      // Refused from the start of the drain: a batch accepted then would be failed part-sent when the
      // teardown runs. Checked in the same turn as the registration below: a create that passes here is
      // either seen by the shutdown fail or failed at its pickup in processBatch.
      if (this.shuttingDown || this.shutdownService?.isShuttingDown() === true) {
        throw new ServiceUnavailableException('The server is shutting down; retry the batch shortly');
      }

      // Reject before persisting a row when too many batches are already processing, so a burst can't
      // hold an unbounded number of full message sets (base64 media included) in memory at once.
      const maxConcurrentBatches = resolveMaxConcurrentBatches();
      if (maxConcurrentBatches > 0 && this.inFlightBatches >= maxConcurrentBatches) {
        throw new HttpException(
          `Too many bulk batches in progress (max ${maxConcurrentBatches}); retry shortly`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const options = {
        delayBetweenMessages: dto.options?.delayBetweenMessages ?? 3000,
        randomizeDelay: dto.options?.randomizeDelay ?? true,
        stopOnError: dto.options?.stopOnError ?? false,
      };

      const progress: BatchProgress = {
        total: messages.length,
        sent: 0,
        failed: 0,
        pending: messages.length,
        cancelled: 0,
      };

      const batch = this.batchRepository.create({
        // Assigned here rather than by the database, so the batch is registered below before its row
        // exists anywhere.
        id: randomUUID(),
        batchId,
        sessionId,
        status: BatchStatus.PENDING,
        messages: messages as MessageBatch['messages'],
        options,
        progress,
        results: [],
        currentIndex: 0,
      });

      // Registered before the row exists, so a reap for this session (a claim that took the session
      // from another holder) can never read this process's own batch unregistered. A cancel can only
      // find the row once it is committed, and the false it sets then stands for the pickup check.
      this.processingBatches.set(batch.id, true);
      // Reserve synchronously in the same turn as the cap check. There is deliberately no await between
      // them, so a burst cannot all observe the same stale count and overshoot the ceiling.
      this.inFlightBatches++;
      try {
        // No transaction of its own: on SQLite's single shared connection the rollback of the unique
        // violation handled below would also discard what other callers wrote while it was open.
        await lifetime.write(() => this.batchRepository.save(batch, { transaction: false }));
      } catch (error) {
        this.inFlightBatches--;
        this.processingBatches.delete(batch.id);
        // Two concurrent creates with the same caller-supplied batchId both pass the read above; the
        // unique index decides, and the loser gets the same 400 as the sequential case.
        if (isUniqueViolation(error)) {
          throw new BadRequestException(`Batch ID '${batchId}' already exists`);
        }
        throw error;
      }
      this.logger.log(
        `Created batch ${batchId} with ${messages.length} messages` +
          (messages.length === dto.messages.length
            ? ''
            : ` (${dto.messages.length - messages.length} exact duplicate entr${dto.messages.length - messages.length === 1 ? 'y' : 'ies'} dropped)`),
      );

      // Start processing asynchronously
      const pickup = this.processBatch(batch.id, true, lifetime, initiatedDuringMessageSent).catch(err => {
        this.logger.error(`Batch ${batchId} processing error: ${String(err)}`);
      });
      handedOff = true;
      // Teardown began during the save, so the pickup only fails the row. Awaited here, because the
      // HTTP server's close waits for this request and the database closes after it; a detached write
      // could find the connection gone and leave the row PENDING. Nothing was sent, so the row is then
      // deleted and the answer is a 503: a retry of the same batchId (an SDK replaying the 503) is not
      // refused as a duplicate of a batch that never ran. Only this process drives the batch, and the
      // guard on startedAt keeps any row that began sending.
      if (this.shuttingDown) {
        await pickup;
        const freed = await this.batchRepository.delete({ id: batch.id, startedAt: IsNull() }).then(
          result => Boolean(result.affected),
          (error: unknown) => {
            this.logger.error(`Could not delete unsent batch ${batchId} on shutdown: ${String(error)}`);
            return false;
          },
        );
        throw new ServiceUnavailableException(
          freed
            ? 'The server is shutting down; retry the batch shortly'
            : `The server is shutting down; batch '${batchId}' was not sent. Retry it shortly under a new batch ID`,
        );
      }

      return batch;
    } finally {
      if (!handedOff) lifetime.close();
    }
  }

  async getBatchStatus(sessionId: string, batchId: string): Promise<MessageBatch> {
    // A batch keeps the media of its messages ahead of its progress, so an old one is read from a reader thread first.
    await warmFind(this.batchRepository, { where: { batchId, sessionId } });
    const batch = await this.batchRepository.findOne({
      where: { batchId, sessionId },
      select: {
        id: true,
        batchId: true,
        sessionId: true,
        status: true,
        options: true,
        progress: true,
        results: true,
        currentIndex: true,
        createdAt: true,
        updatedAt: true,
        startedAt: true,
        completedAt: true,
      },
    });

    if (!batch) {
      throw new NotFoundException(`Batch '${batchId}' not found`);
    }

    batch.results = await this.loadMergedBatchResults(batch);

    return batch;
  }

  async cancelBatch(sessionId: string, batchId: string): Promise<MessageBatch> {
    await warmFind(this.batchRepository, { where: { batchId, sessionId } });
    const batch = await this.batchRepository.findOne({
      where: { batchId, sessionId },
    });

    if (!batch) {
      throw new NotFoundException(`Batch '${batchId}' not found`);
    }

    // A terminal batch (COMPLETED, CANCELLED, or FAILED) cannot be cancelled — cancelling a FAILED
    // batch would overwrite the failure outcome to CANCELLED, masking the real delivery failures and
    // the `message:failed` events that already fired. Each terminal status is exclusive.
    if (
      batch.status === BatchStatus.COMPLETED ||
      batch.status === BatchStatus.CANCELLED ||
      batch.status === BatchStatus.FAILED
    ) {
      throw new BadRequestException(`Batch '${batchId}' is already ${batch.status}`);
    }

    // Update status — guarded to the non-terminal statuses IN the UPDATE, so a batch that reached a
    // terminal state between the read above and this write is not relabelled CANCELLED after the
    // fact (same exclusivity the upfront check enforces, but race-safe).
    batch.status = BatchStatus.CANCELLED;
    batch.progress.cancelled = batch.progress.pending;
    batch.progress.pending = 0;
    stripBatchMediaPayloads(batch.messages);

    const unfinished = { id: batch.id, status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]) };
    const cancelled = {
      status: batch.status,
      progress: batch.progress,
      messages: batch.messages,
    } as QueryDeepPartialEntity<MessageBatch>;
    // A batch that never started sends nothing, so it ends with this write. The run of one that did writes the end
    // itself, once the message on its way has its result. Either write is complete: no second one can be missing.
    const cancelledRows = await this.batchRepository.update(
      { ...unfinished, startedAt: IsNull() },
      { ...cancelled, completedAt: new Date() },
    );
    if (!cancelledRows.affected && !(await this.batchRepository.update(unfinished, cancelled)).affected) {
      const fresh = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
      throw new BadRequestException(`Batch '${batchId}' is already ${fresh?.status ?? 'gone'}`);
    }
    // Signal cancellation to this process's run of the batch only after the DB transition commits,
    // so a transient DB write failure does not cancel a running batch in memory after returning an
    // error. Only that run removes the marker, so a batch run elsewhere (or already finished here)
    // must not get one: it would leak, and it would make a later takeover reap skip the batch.
    if (this.processingBatches.has(batch.id)) this.processingBatches.set(batch.id, false);
    this.batchAborts.get(batch.id)?.abort();
    batch.results = await this.loadMergedBatchResults(batch);
    this.logger.log(`Cancelled batch ${batchId}`);

    return batch;
  }

  private processBatch(
    batchDbId: string,
    reserved: boolean,
    lifetime: SessionWriteScope,
    initiatedDuringMessageSent = false,
  ): Promise<void> {
    const controller = new AbortController();
    if (this.processingBatches.get(batchDbId) === false || this.shuttingDown) {
      controller.abort();
    }
    this.batchAborts.set(batchDbId, controller);
    const run = this.activeBatchContext.run(batchDbId, () =>
      this.runBatch(batchDbId, reserved, lifetime, controller, initiatedDuringMessageSent),
    );
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.runningBatches.set(batchDbId, settled);
    return run.finally(() => {
      if (this.runningBatches.get(batchDbId) === settled) this.runningBatches.delete(batchDbId);
      if (this.batchAborts.get(batchDbId) === controller) this.batchAborts.delete(batchDbId);
    });
  }

  private async runBatch(
    batchDbId: string,
    reserved: boolean,
    lifetime: SessionWriteScope,
    controller: AbortController,
    initiatedDuringMessageSent: boolean,
  ): Promise<void> {
    let batch: MessageBatch | null = null;
    const unpersistedResults: Array<{ index: number; result: BatchMessageResult }> = [];
    // Always release the in-flight marker on every exit path (engine-not-found early return, a thrown
    // save/send, or normal completion), otherwise the map leaks an entry per such batch.
    try {
      batch = await this.batchRepository.findOne({ where: { id: batchDbId } });
      if (!batch) return;
      lifetime.assertCurrent();
      // A cancel that landed before this run picked the batch up must not be revived: neither the
      // in-memory flag nor a persisted CANCELLED may be flipped back. The guarded status UPDATE in
      // executeBatch closes the remaining race (a cancel committing after this read).
      if (this.processingBatches.get(batch.id) === false || batch.status === BatchStatus.CANCELLED) {
        this.logger.log(`Batch ${batch.batchId} was cancelled before processing started; nothing was sent`);
        return;
      }
      // Saved while the shutdown fail ran, which could not see the row yet: fail it unsent rather
      // than start a run after this process began tearing down.
      if (this.shuttingDown) {
        await lifetime.write(() => this.failOrphanedBatch(batch as MessageBatch));
        this.logger.warn(`Batch ${batch.batchId} was failed before processing started: shutting down`);
        return;
      }
      this.processingBatches.set(batch.id, true);
      await this.executeBatch(batch, lifetime, controller.signal, initiatedDuringMessageSent, unpersistedResults);
    } catch (error) {
      lifetime.assertCurrent();
      // A throw here (a DB error on the pickup read, the start transition or a progress write) would
      // leave the row PENDING or PROCESSING, and nothing else moves it on while this process lives:
      // the reapers run only at boot and on a session takeover. Best effort, since the database that
      // just failed may fail again. The row gets what this run sent, so delivered items are not
      // reported as pending.
      await lifetime
        .write(async () => {
          if (batch) await this.failOwnBatch(batch, unpersistedResults);
          else await this.failOrphanedBatch({ id: batchDbId });
        })
        .catch((failError: unknown) => {
          this.logger.error(`Could not mark batch ${batchDbId} FAILED after its run threw: ${String(failError)}`);
        });
      throw error;
    } finally {
      if (reserved) this.inFlightBatches--;
      this.processingBatches.delete(batchDbId);
      this.activeResults.delete(batchDbId);
      lifetime.close();
    }
  }

  private async executeBatch(
    batch: MessageBatch,
    lifetime: SessionWriteScope,
    abortSignal: AbortSignal,
    initiatedDuringMessageSent = false,
    unpersistedResults: Array<{ index: number; result: BatchMessageResult }> = [],
  ): Promise<void> {
    if (!(await lifetime.write(() => this.markBatchProcessing(batch)))) return;
    lifetime.assertCurrent();

    if (!this.engines.get(batch.sessionId)) {
      await lifetime.write(() => this.failOwnBatch(batch));
      return;
    }

    const linkPreview =
      linkPreviewDefault((await this.sessionService?.findOne(batch.sessionId).catch(() => null))?.config) ?? undefined;
    const results: BatchMessageResult[] = batch.results || [];
    const state: BatchExecutionState = {
      results,
      unpersistedResults,
      stoppedOnError: false,
      abortedByShutdown: false,
      cancelledByDb: false,
      endedElsewhere: false,
      abortSignal,
      linkPreview,
      initiatedDuringMessageSent,
      jitterMs: 0,
    };
    await this.processBatchMessages(batch, state, lifetime);
    await lifetime.write(() => this.finalizeBatch(batch, state));
  }

  /** Returns false when the batch left PENDING before this start UPDATE, so nothing is sent. */
  private async markBatchProcessing(batch: MessageBatch): Promise<boolean> {
    // Transition to PROCESSING with the guard IN the UPDATE: it only lands while the stored status is
    // still PENDING, the one status a run starts from. A cancel that already committed (any process)
    // or a reap that failed the batch after another node adopted its session can never be overwritten
    // back to PROCESSING. Zero affected rows means send nothing.
    batch.status = BatchStatus.PROCESSING;
    batch.startedAt = new Date();
    const started = await this.batchRepository.update(
      { id: batch.id, status: BatchStatus.PENDING },
      { status: BatchStatus.PROCESSING, startedAt: batch.startedAt },
    );
    if (!started.affected) {
      this.logger.log(`Batch ${batch.batchId} was cancelled or failed before processing started; nothing was sent`);
      return false;
    }
    return true;
  }

  /**
   * Fail the batch of a run that cannot go on. One cancelled meanwhile stays cancelled and gets its end, which a cancel
   * leaves to the run, unless a result could not be saved: that recipient would then read as one nobody tried.
   */
  private async failOwnBatch(
    batch: MessageBatch,
    unpersistedResults: Array<{ index: number; result: BatchMessageResult }> = [],
  ): Promise<void> {
    if (await this.failOrphanedBatch(batch, true, this.batchRepository, unpersistedResults)) return;
    if (unpersistedResults.length > 0) return;
    batch.completedAt = new Date();
    const progress = { ...batch.progress, cancelled: batch.progress.pending, pending: 0 };
    await this.keepResultsOnEndedRow(batch, batch.results ?? [], BatchStatus.CANCELLED, progress);
  }

  private async processBatchMessages(
    batch: MessageBatch,
    state: BatchExecutionState,
    lifetime: SessionWriteScope,
  ): Promise<void> {
    for (let i = batch.currentIndex; i < batch.messages.length; i++) {
      lifetime.assertCurrent();
      if (!(await this.processBatchMessage(batch, i, state, lifetime))) break;
    }
  }

  /**
   * Send one batch message through the moderation gate, record the outcome, and persist progress.
   * Returns false when the batch loop must stop (cancellation or stopOnError).
   */
  private async processBatchMessage(
    batch: MessageBatch,
    i: number,
    state: BatchExecutionState,
    lifetime: SessionWriteScope,
  ): Promise<boolean> {
    const { results } = state;
    // Check for cancellation or shutdown
    if (!this.processingBatches.get(batch.id)) {
      this.logger.log(`Batch ${batch.batchId} cancelled at index ${i}`);
      return false;
    }
    if (this.shuttingDown) {
      state.abortedByShutdown = true;
      this.logger.log(`Batch ${batch.batchId} interrupted by shutdown at index ${i}`);
      return false;
    }

    const msg = batch.messages[i];
    const { chatId, writtenAs } = msg;
    const result: BatchMessageResult = {
      chatId,
      status: BatchMessageStatus.PENDING,
    };

    // Hoisted so the failure hook below can report the exact (variable-applied / plugin-modified)
    // content that was attempted, even when applyVariables or the send throws.
    let content: BulkMessageContent = msg.content;
    // Set when the message:sending gate blocked this item, so the catch treats it as a moderation
    // decision (not a delivery failure) and skips message:failed — matching the single-send path,
    // where a block is a 400 with no failure hook.
    let blockedByPlugin = false;
    // The pacing admission's settle. Bulk writes an item's row only after the engine accepts it, so the
    // admission is held until the engine answers, and an item that fails first gives it back, or it
    // would refuse the next item for the hold.
    let settleAdmission: SettleAdmission | undefined;
    let engineAsked = false;
    let outcomeUnknown = false;
    try {
      // Apply template variables
      content = this.applyVariables(msg.content, msg.variables);

      // Pacing runs BEFORE the moderation gate, matching MessageService: a send policy forbids is not
      // offered to plugins at all. A refusal is a 429 that fails THIS item (honouring stopOnError),
      // not the batch — the allowance may free up, and a batch killed outright could not resume.
      const admission = await this.admitItem(batch, chatId, writtenAs, state, lifetime);
      if (!admission) {
        if (this.shuttingDown) state.abortedByShutdown = true;
        this.logger.log(`Batch ${batch.batchId} stopped at index ${i} while it waited for its turn`);
        return false;
      }
      settleAdmission = admission.settle;

      // Per-message moderation gate — the SAME message:sending hook single sends use, so a
      // compliance/moderation plugin sees bulk traffic too (bulk previously bypassed it entirely).
      // A block fails just THIS message (honouring stopOnError below); a plugin may also rewrite it.
      // `input` carries the recipient like a single send's DTO does, so a recipient-based plugin can
      // decide; a rewritten chatId is ignored, the item always goes to its own chatId.
      const gateInput = { ...content, chatId };
      const pinnedRouting = capturePinnedRouting(gateInput);
      let gate: { continue: boolean; data: { sessionId: string; input: typeof gateInput; type: string } };
      try {
        gate = await this.hookManager.execute(
          'message:sending',
          {
            sessionId: batch.sessionId,
            input: cloneGateInput(gateInput),
            type: messageTypeOf(msg.type, content),
          },
          buildSendingExecuteOptions(batch.sessionId, 'BulkMessageService', pinnedRouting),
        );
      } catch (error) {
        if (error instanceof HookExecutionError) {
          blockedByPlugin = true;
          this.logger.warn('Bulk outbound send blocked: pre-egress message:sending hook failed in fail-closed mode', {
            pluginId: error.pluginId,
            event: error.event,
            sessionId: batch.sessionId,
            batchId: batch.batchId,
            source: 'BulkMessageService',
            error: error.message,
          });
          throw markNothingSent(
            new ServiceUnavailableException(
              'Message sending temporarily blocked: a required pre-send plugin hook failed',
            ),
          );
        }
        throw error;
      }
      if (!gate.continue) {
        blockedByPlugin = true;
        throw new BadRequestException('Message sending blocked by plugin');
      }
      // Same envelope check as applySendingGate, which this is the second copy of (see its doc).
      // Reading `.input` unchecked handed `undefined` to every send below, or threw on a null — one
      // plugin authoring mistake turning a whole batch into an opaque failure. Fails CLOSED: a
      // moderation handler whose reply cannot be read may have been redacting something.
      const envelope = gate.data as { input?: unknown } | null | undefined;
      if (envelope === undefined) {
        // Nothing changed: keep the content we already had.
      } else if (
        typeof envelope !== 'object' ||
        envelope === null ||
        Array.isArray(envelope) ||
        typeof envelope.input !== 'object' ||
        envelope.input === null ||
        Array.isArray(envelope.input)
      ) {
        blockedByPlugin = true;
        throw new BadRequestException(
          'A message:sending handler returned a payload without a usable `input`; the send was refused rather than sent unmoderated',
        );
      } else {
        content = applyPinnedRouting(envelope.input as Record<string, unknown>, pinnedRouting);
      }

      // Re-validate the ACTUAL outbound payload against the media cap: template variables and a
      // gate rewrite can grow base64 media past the limit createBatch verified on the raw input.
      // A violation fails just this item (honouring stopOnError) instead of sending it.
      this.assertContentMediaWithinCap(content);
      this.assertItemContent(msg.type, content);

      // Resolved per item, not once per batch: a session restart or reconnect registers a fresh
      // adapter, and a batch still holding the retired one would fail every remaining item.
      lifetime.assertCurrent();
      this.assertOwned(batch.sessionId);
      const engine = this.engines.get(batch.sessionId);
      if (!engine) throw new EngineNotReadyError();

      // Send message based on type. The engine call is bracketed on its own so the pacing breaker
      // hears exactly what the single-send path feeds it (message.service failSend/persistSentState):
      // recordSendFailure only when the ENGINE was asked and refused — never for the pre-engine
      // pacing/plugin/media-cap throws above — and recordSendSuccess the moment it accepts. Without
      // this the breaker was blind to bulk, the highest-volume path it exists to protect.
      let messageResult;
      engineAsked = true;
      const releaseEchoOrigin = state.initiatedDuringMessageSent
        ? this.hookManager?.beginEchoOriginSend?.(batch.sessionId)
        : undefined;
      try {
        messageResult = await this.pacing.handOver(
          batch.sessionId,
          () => this.sendMessage(engine, chatId, msg.type, content, state.linkPreview),
          'batch',
        );
        if (state.initiatedDuringMessageSent && messageResult.id) {
          this.hookManager?.markEchoOrigin?.(batch.sessionId, messageResult.id);
        }
      } catch (engineError) {
        // Same filter the single-send path applies: adapters also raise client-fault and
        // engine-state errors from inside this call, and those say nothing about the account.
        if (countsTowardSendBreaker(engineError)) {
          this.pacing.recordSendFailure(batch.sessionId);
        }
        const mayHaveSent = !sentNothing(engineError);
        // A recipient whatsapp-web.js cannot resolve keeps its admission as well, but it is a plain failure to the
        // client, as the 400 of a single send is: a number that is not on WhatsApp has no chat to check. So is a send
        // that failed before the message was written, such as one to a group the account has left.
        outcomeUnknown =
          mayHaveSent && !(engineError instanceof RecipientUnreachableError) && !wasNeverWritten(engineError);
        // A failure that may still have sent the message keeps its admission for a window from now, while
        // the echo row lands.
        settleAdmission?.(mayHaveSent);
        // Its place in the hour is free, for no message was on its way.
        if (wasNeverWritten(engineError)) settleAdmission?.();
        throw engineError;
      } finally {
        releaseEchoOrigin?.();
      }
      settleAdmission?.(true);
      this.pacing.recordSendSuccess(batch.sessionId);

      result.status = BatchMessageStatus.SENT;
      result.messageId = messageResult.id;
      result.sentAt = new Date();
      batch.progress.sent++;
      batch.progress.pending--;

      // Persist like a single send so the row carries the media payload and the batch's type
      // mapping — the engine echo (onMessageCreate) writes its own OUTGOING row, but only with what
      // the engine reported, and a Baileys API send echoes a media-less marker. The two writers
      // dedup on UNIQUE(sessionId, waMessageId).
      await this.persistSentMessage(batch.sessionId, chatId, msg.type, content, messageResult, lifetime);

      this.logger.debug(`Batch ${batch.batchId}: Sent message ${i + 1}/${batch.messages.length} to ${chatId}`);
    } catch (error) {
      if (!engineAsked) {
        settleAdmission?.();
        // A session deleted under an item the engine was never asked to send is no delivery failure to
        // count or report; the run stops here and the batch goes with the session (or is failed by the
        // delete that did not complete).
        lifetime.assertCurrent();
      }
      result.status = BatchMessageStatus.FAILED;
      // Sanitize: an SSRF block names an internal address, so the stored result and the hook get the generic
      // text; the detail goes to the log only, as on every other route.
      const sanitized = sanitizeBatchError(error);
      if (outcomeUnknown) sanitized.outcomeUnknown = true;
      if (error instanceof SsrfBlockedError) logSsrfRefusal(error);
      result.error = sanitized;
      batch.progress.failed++;
      batch.progress.pending--;

      // Fire message:failed so alerting/analytics plugins observe bulk failures too (previously
      // none) — but NOT for a plugin gate-block (a moderation decision) nor a pacing refusal (a
      // policy 429, thrown before the engine was asked): neither is a delivery failure, matching
      // single send where a block is a 400 and a pacing refusal is a 429, neither firing the hook.
      if (!blockedByPlugin && !isPacingLimitedError(error)) {
        await this.hookManager.execute(
          'message:failed',
          {
            sessionId: batch.sessionId,
            error: sanitized.message,
            input: { ...content, chatId },
            type: messageTypeOf(msg.type, content),
          },
          { sessionId: batch.sessionId, source: 'BulkMessageService' },
        );
      }

      // The log alone carries the cause: an EnginePageError keeps the full in-page summary (stack,
      // own properties) there, and this batch runs in the background, so no other log sees it.
      const cause =
        !(error instanceof SsrfBlockedError) && error instanceof Error && error.cause instanceof Error
          ? ` (cause: ${error.cause.message})`
          : '';
      this.logger.warn(`Batch ${batch.batchId}: Failed message ${i + 1} to ${chatId}: ${sanitized.message}${cause}`);

      if (batch.options.stopOnError) {
        stripBatchMediaPayloads([msg]);
        batch.status = BatchStatus.FAILED;
        state.stoppedOnError = true;
        results.push(result);
        if (this.batchResultRepository) {
          state.unpersistedResults.push({ index: i, result });
        }
        return false;
      }
    }

    // Release this item's base64 media payload immediately once sent/failed instead of pinning
    // every completed item's payload on the heap across the remaining batch items and sleeps.
    stripBatchMediaPayloads([msg]);
    lifetime.assertCurrent();
    results.push(result);
    batch.currentIndex = i + 1;
    batch.results = results;

    // Persist the normalized child row before updating message_batches progress and currentIndex
    // (avoiding O(N^2) JSON rewrites of message_batches.results) so a crash between the two writes
    // never leaves progress.sent ahead of message_batch_results. Honor a cancellation issued by any
    // process or a reap that failed the batch after another node took the session over.
    if (this.batchResultRepository) {
      state.unpersistedResults.push({ index: i, result });
      await lifetime.write(() => this.flushUnpersistedResults(batch.id, state.unpersistedResults, true));
    }
    const progressSaved = await lifetime.write(() =>
      this.batchRepository.update(
        { id: batch.id, status: BatchStatus.PROCESSING },
        this.batchResultRepository
          ? { progress: batch.progress, currentIndex: batch.currentIndex }
          : { progress: batch.progress, results: [...results], currentIndex: batch.currentIndex },
      ),
    );
    if (!progressSaved.affected) {
      await this.noteRowLeftProcessing(batch, state, `at index ${i}`);
      return false;
    }
    this.activeResults.set(batch.id, { results, committedLength: results.length });

    // Delay before next message (except for last)
    if (i < batch.messages.length - 1 && this.processingBatches.get(batch.id)) {
      state.jitterMs = batch.options.randomizeDelay ? Math.round(Math.random() * MAX_JITTER_MS) : 0;
      const delay = batch.options.delayBetweenMessages + state.jitterMs;
      try {
        await sleep(delay, undefined, { signal: state.abortSignal });
      } catch (error) {
        if ((error as { name?: string })?.name === 'AbortError' || state.abortSignal.aborted) {
          if (this.shuttingDown) state.abortedByShutdown = true;
          this.logger.log(`Batch ${batch.batchId} delay aborted at index ${i}`);
          return false;
        }
        throw error;
      }
    }
    return true;
  }

  /** Refuse to go on once another node has taken the session over. */
  private assertOwned(sessionId: string): void {
    if (typeof this.ownership?.owns === 'function' && !this.ownership.owns(sessionId)) throw new EngineNotReadyError();
  }

  /**
   * Pass one item by the pacing governor. A batch runs in the background, so it waits out the session's minimum gap and
   * hourly cap, where a single send is refused: failing the item would lose its recipient. Undefined once the run was
   * stopped, or the batch ended elsewhere, while it waited.
   */
  private async admitItem(
    batch: MessageBatch,
    chatId: string,
    writtenAs: string | undefined,
    { abortSignal, jitterMs }: BatchExecutionState,
    lifetime: SessionWriteScope,
  ): Promise<{ settle: SettleAdmission | undefined } | undefined> {
    const { sessionId } = batch;
    let looks = 0;
    for (;;) {
      const wait = this.pacing.batchWaitMs(sessionId, jitterMs);
      if (looks >= (wait > 0 ? ROW_RECHECK_LOOKS : 1)) {
        if ((await this.leftProcessing(batch)) || abortSignal.aborted || this.shuttingDown) return undefined;
        looks = 0;
      }
      if (wait > 0) {
        try {
          await sleep(Math.min(wait, GAP_RECHECK_MS), undefined, { signal: abortSignal });
        } catch (error) {
          if (abortSignal.aborted) return undefined;
          throw error;
        }
        lifetime.assertCurrent();
        this.assertOwned(sessionId);
        looks++;
        continue;
      }
      try {
        const opts = writtenAs ? { untilSettled: true, writtenAs } : { untilSettled: true };
        return { settle: await this.pacing.assertSendAllowed(sessionId, chatId, opts) };
      } catch (error) {
        // Another send took the turn while the other rules were read.
        if (!isSpacingRefusal(error)) throw error;
      }
    }
  }

  /** Whether the row stopped being PROCESSING under this run. One that cannot be read says nothing: the run goes on. */
  private async leftProcessing(batch: MessageBatch): Promise<boolean> {
    try {
      const row = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
      return row?.status !== BatchStatus.PROCESSING;
    } catch (error) {
      this.logger.warn(`Batch ${batch.batchId}: its row could not be read while it waited: ${String(error)}`);
      return false;
    }
  }

  /**
   * The row stopped being PROCESSING under this run. CANCELLED, or a row deleted with its session, is
   * a cancel, reconciled by finalizeBatch. FAILED was written by another node's reap after it took the
   * session over (COMPLETED is matched too, though only this run writes it); that status is the
   * batch's outcome now, and this run only records what it sent.
   */
  private async noteRowLeftProcessing(batch: MessageBatch, state: BatchExecutionState, where: string): Promise<void> {
    const fresh = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
    if (fresh && ENDED_ELSEWHERE.has(fresh.status)) {
      state.endedElsewhere = true;
      this.logger.warn(`Batch ${batch.batchId} was ended elsewhere (${fresh.status}) ${where}; keeping that status`);
      return;
    }
    state.cancelledByDb = true;
    this.logger.log(`Batch ${batch.batchId} cancelled (DB) ${where}`);
  }

  /**
   * Another writer set this row's status (a reap's FAILED, or a cancel that won the final write), but
   * only this run knows which items it sent: record them, so the batch status reports the delivered
   * items and a re-issue can leave them out. Guarded on that status; status and the stripped payloads
   * stay as the other writer left them, and so does completedAt, which a cancel leaves to this run.
   */
  private async keepResultsOnEndedRow(
    batch: MessageBatch,
    results: BatchMessageResult[],
    status: BatchStatus = BatchStatus.FAILED,
    progress: BatchProgress = batch.progress,
    unpersistedResults: Array<{ index: number; result: BatchMessageResult }> = [],
  ): Promise<void> {
    if (this.batchResultRepository && unpersistedResults.length > 0) {
      await this.flushUnpersistedResults(batch.id, unpersistedResults, true);
    }
    await this.batchRepository.update(
      { id: batch.id, status },
      {
        progress,
        currentIndex: batch.currentIndex,
        ...(this.batchResultRepository ? {} : { results }),
        ...(status === BatchStatus.CANCELLED ? { completedAt: batch.completedAt } : {}),
      },
    );
  }

  private async finalizeBatch(batch: MessageBatch, state: BatchExecutionState): Promise<void> {
    const { results, unpersistedResults } = state;
    if (state.endedElsewhere) {
      return this.keepResultsOnEndedRow(batch, results, BatchStatus.FAILED, batch.progress, unpersistedResults);
    }
    // Final update. `batch` still holds the in-memory PROCESSING status from the start, so the
    // terminal status is re-derived from the cancellation signals (DB + in-memory flag) rather than
    // saved blindly. The re-read below narrows the race window so the reconciled counters stay
    // consistent in the common case; the guarded write after it closes what remains.
    if (!state.cancelledByDb) {
      const fresh = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
      if (fresh?.status === BatchStatus.CANCELLED) {
        state.cancelledByDb = true;
      } else if (fresh && ENDED_ELSEWHERE.has(fresh.status)) {
        this.logger.warn(`Batch ${batch.batchId} was ended elsewhere (${fresh.status}); keeping that status`);
        return this.keepResultsOnEndedRow(batch, results, BatchStatus.FAILED, batch.progress, unpersistedResults);
      }
    }
    const cancelled = state.cancelledByDb || !this.processingBatches.get(batch.id);
    batch.status = resolveFinalBatchStatus(cancelled, state.stoppedOnError || state.abortedByShutdown, batch.progress);
    // Counters reconciled the same way cancelBatch does, for a CANCELLED row only. A copy: a write that
    // loses to a reap records the unreconciled counters, since that cancel never took effect.
    const cancelledProgress: BatchProgress = { ...batch.progress, cancelled: batch.progress.pending, pending: 0 };
    batch.completedAt = new Date();
    batch.results = results;
    // The batch is terminal now (never resumed), so drop the base64 media payloads before persisting,
    // otherwise the message_batches row retains multi-MB media forever.
    stripBatchMediaPayloads(batch.messages);
    // Flush any remaining item results before marking the parent row terminal so a transient child
    // write failure leaves the parent PROCESSING for failOrphanedBatch to retry rather than
    // committing a terminal status with missing item results.
    if (this.batchResultRepository && unpersistedResults.length > 0) {
      await this.flushUnpersistedResults(batch.id, unpersistedResults, true);
    }
    const terminal = {
      status: batch.status,
      progress: cancelled ? cancelledProgress : batch.progress,
      ...(this.batchResultRepository ? {} : { results }),
      currentIndex: batch.currentIndex,
      completedAt: batch.completedAt,
      messages: batch.messages,
    } as QueryDeepPartialEntity<MessageBatch>;
    if (batch.status === BatchStatus.CANCELLED) {
      // Write the reconciled counters over cancelBatch's own (possibly earlier, staler) write, but
      // never over a batch another node's reap failed meanwhile. An UPDATE, not a save: a row deleted
      // with its session also reads as a cancel, and save() would INSERT it back.
      const reconciled = await this.batchRepository.update(
        { id: batch.id, status: In([BatchStatus.PROCESSING, BatchStatus.CANCELLED]) },
        terminal,
      );
      if (!reconciled.affected) {
        // A reap that failed the batch after the re-read above keeps its status; the items this run sent
        // still go on the row (a no-op for a row deleted with its session).
        await this.keepResultsOnEndedRow(batch, results, BatchStatus.FAILED, batch.progress, unpersistedResults);
      }
    } else {
      // A cancel or a reap may have committed after the re-read above; the guard IN the UPDATE makes
      // this terminal write unable to replace either. Zero affected rows means one of them won the
      // final race: its status stands, and this run still records what it sent, with the counters
      // reconciled for a cancel.
      const finalized = await this.batchRepository.update({ id: batch.id, status: BatchStatus.PROCESSING }, terminal);
      if (!finalized.affected) {
        const stored = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
        batch.status = stored?.status ?? BatchStatus.CANCELLED;
        if (batch.status === BatchStatus.FAILED) {
          await this.keepResultsOnEndedRow(batch, results, BatchStatus.FAILED, batch.progress, unpersistedResults);
        } else if (batch.status === BatchStatus.CANCELLED && stored) {
          await this.keepResultsOnEndedRow(
            batch,
            results,
            BatchStatus.CANCELLED,
            cancelledProgress,
            unpersistedResults,
          );
        }
        this.logger.log(`Batch ${batch.batchId} left PROCESSING just before completion; keeping ${batch.status}`);
      }
    }

    this.logger.log(`Batch ${batch.batchId} completed: ${batch.progress.sent} sent, ${batch.progress.failed} failed`);
  }

  /**
   * Require the field the item's type sends: a non-empty text for a text item, a url or base64 under
   * the matching media key otherwise. The DTO cannot express this per type, so it runs at batch
   * creation (a 400) and again per item after variables and the message:sending gate.
   */
  private assertItemContent(type: string, content: BulkMessageContent, beforeRender = false): void {
    // A mention may be a placeholder until it is rendered, so the DTO accepts it unchecked. What is sent is
    // held to the single-send rule: a malformed WID reaches the engine as an opaque failure otherwise.
    const mentions = content?.mentions;
    if (
      !beforeRender &&
      mentions != null &&
      (!Array.isArray(mentions) ||
        mentions.length > MENTIONS_MAX ||
        Array.from(mentions).some(
          wid => typeof wid !== 'string' || wid.length > MENTION_WID_MAX_LENGTH || !isMentionWid(wid),
        ))
    ) {
      throw new BadRequestException('content.mentions must contain bounded individual WIDs');
    }
    if (type === 'text') {
      if (typeof content?.text !== 'string' || !content.text) {
        throw new BadRequestException('A text item requires a non-empty content.text');
      }
      return;
    }
    const media = content?.[type as 'image' | 'video' | 'audio' | 'document'];
    if (stripBase64DataUri(media?.base64)) return;
    if (!media?.url) {
      throw new BadRequestException(`A ${type} item requires content.${type}.url or content.${type}.base64`);
    }
    // Checked here rather than on the DTO because `variables` may supply the whole URL: before
    // rendering, a value holding a placeholder is left to the per-item check, which sees the rendered
    // (and plugin-rewritten) URL.
    if (!(beforeRender && typeof media.url === 'string' && media.url.includes('{'))) {
      if (!isMediaUrl(media.url)) {
        throw new BadRequestException(`content.${type}.url must be an absolute http(s) URL`);
      }
      // The loader refuses it as well, but only item by item once the batch is accepted.
      if (urlCarriesCredentials(media.url)) {
        throw new BadRequestException(`content.${type}.url must not contain credentials (userinfo)`);
      }
    }
  }

  /**
   * Bound one content payload's base64 media to the shared media byte cap. Runs at batch creation
   * and again per item after template variables and the message:sending gate are applied — both
   * can grow (or empty out) a payload relative to what was verified at create time.
   */
  private assertContentMediaWithinCap(content: BulkMessageContent): void {
    for (const media of [content?.image, content?.video, content?.audio, content?.document]) {
      const base64 = stripBase64DataUri(media?.base64);
      if (media?.base64 !== undefined && !base64 && !media.url) {
        throw new BadRequestException('Either url or base64 must be provided for bulk media');
      }
      assertBase64WithinMediaCap(base64);
    }
  }

  private applyVariables(content: BulkMessageContent, variables?: Record<string, string>): BulkMessageContent {
    if (!variables) return content;

    // Cap the RENDERED result, mirroring the single-send template path. `content.text` is
    // @MaxLength(4096)-validated on the way in, but that runs BEFORE substitution, so a caller-supplied
    // variable inflates a small item without bound: the request body stays far under the in-flight body
    // budget while each rendered item does not. Rejected (never truncated), which fails this item the
    // way a pacing refusal does rather than handing the engine and the messages.body column a string
    // of arbitrary size.
    const maxChars =
      this.configService?.get<number>('template.renderMaxChars', DEFAULT_TEMPLATE_RENDER_MAX_CHARS) ??
      DEFAULT_TEMPLATE_RENDER_MAX_CHARS;

    // Delegate to the shared renderer so the gateway exposes one templating syntax (#69). It
    // substitutes canonical `{{name}}` placeholders and still honors the legacy single-brace
    // `{name}` this endpoint historically used (deprecated — prefer `{{name}}`).
    const replaceVars = (str: string): string => renderTemplate(str, variables);

    const processValue = (value: unknown): unknown => {
      if (typeof value === 'string') {
        return replaceVars(value);
      }
      if (Array.isArray(value)) {
        return value.map(processValue);
      }
      if (typeof value === 'object' && value !== null) {
        const result: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          result[k] = processValue(v);
        }
        return result;
      }
      return value;
    };

    // Sizes are measured before anything is rendered. One placeholder repeated through a small string
    // multiplies a large variable (see renderedLength), so checking the finished text would mean
    // allocating it first, for every string of the item at once.
    const lengthOf = (str: string): number => {
      try {
        return renderedLength(str, variables);
      } catch (error) {
        throw error instanceof TemplateRenderError ? new BadRequestException(error.message) : error;
      }
    };
    // The strings with a cap of their own, which the growth total below leaves out.
    const hasOwnCap = /^(text|caption|(image|video|audio|document)\.base64)$/;
    const forEachOtherString = (value: unknown, visit: (str: string) => void, path = ''): void => {
      if (typeof value === 'string') {
        if (!hasOwnCap.test(path)) visit(value);
      } else if (Array.isArray(value)) {
        value.forEach(item => forEachOtherString(item, visit, path));
      } else if (typeof value === 'object' && value !== null) {
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
          forEachOtherString(item, visit, path ? `${path}.${key}` : key);
        }
      }
    };

    // Cap the MESSAGE, not the payload. Substitution runs over the whole content tree (a URL or a
    // filename may carry a placeholder too), but this cap bounds the text-bearing fields: `base64` holds
    // media, which has the media byte cap (MEDIA_DOWNLOAD_MAX_BYTES), three orders of magnitude above this
    // one. Capping every string rejected the most natural bulk request there is, a personalised media send,
    // because a 100 KB image is ~137,000 base64 characters.
    for (const field of ['text', 'caption'] as const) {
      const value = content[field];
      const length = typeof value === 'string' ? lengthOf(value) : 0;
      if (length > maxChars) {
        throw new BadRequestException(
          `Rendered ${field} is ${length} characters, over the ${maxChars}-character limit`,
        );
      }
    }
    // Media is held to its own cap on the length it will render to: the exact check on the finished string
    // (assertContentMediaWithinCap) runs after the render, which would already have built it.
    for (const kind of ['image', 'video', 'audio', 'document'] as const) {
      const base64 = content[kind]?.base64;
      if (typeof base64 === 'string') assertBase64LengthWithinMediaCap(lengthOf(base64));
    }
    // The remaining strings (a URL, a filename) are not bounded one by one, but together they may not grow the
    // item by more than the text cap.
    let added = 0;
    forEachOtherString(content, str => {
      added += Math.max(0, lengthOf(str) - str.length);
    });
    if (added > maxChars) {
      throw new BadRequestException(
        `Rendered content grows by ${added} characters, over the ${maxChars}-character limit`,
      );
    }
    return processValue(content) as BulkMessageContent;
  }

  /**
   * Persist a successfully-sent batch message via the shared single-send persistence path, so it
   * shows up in chat history and stats like any other outgoing message. Best-effort: a persistence
   * failure must never flip a message that actually went out to FAILED.
   */
  private async persistSentMessage(
    sessionId: string,
    chatId: string,
    type: string,
    content: BulkMessageContent,
    result: MessageResult,
    lifetime: SessionWriteScope,
  ): Promise<void> {
    // Store what sendMessage sent: the media under the item's own type key, and the caption for a
    // media item (audio carries none; captionless documents fall back to their filename). Other
    // keys on the item were never delivered.
    const media = type === 'text' ? undefined : content[type as 'image' | 'video' | 'audio' | 'document'];
    const body =
      type === 'text'
        ? content.text
        : type === 'audio'
          ? undefined
          : type === 'document'
            ? content.caption || media?.filename
            : content.caption;
    try {
      await this.messageService.saveOutgoingMessage(
        sessionId,
        {
          waMessageId: result.id,
          chatId,
          resolvedChatId: result.resolvedChatId,
          engineChatId: result.engineChatId,
          body: body ?? '',
          type: messageTypeOf(type, content),
          timestamp: result.timestamp,
          status: MessageStatus.SENT,
          metadata: media
            ? {
                media: {
                  mimetype: this.mediaMimetype(type, content),
                  data: stripBase64DataUri(media.base64) || media.url,
                  filename: media.filename,
                },
              }
            : undefined,
        },
        lifetime,
      );
    } catch (error) {
      // Losing the dedup race to the own-send echo is no longer an error here — saveOutgoingMessage
      // merges onto the echo's row. Anything reaching this point is a real persistence fault.
      this.logger.warn(`Batch message persisted-after-send failed: ${String(error)}`);
    }
  }

  /**
   * The mimetype a media item is sent with, and so the one its row must record: a stored row with no
   * mimetype cannot be served back from the media endpoint. An undeclared URL item gets the
   * 'application/octet-stream' placeholder buildMediaInput uses, which both engines read as "unknown",
   * so the fetched Content-Type wins. A voice note keeps ogg/opus either way, as on the single send.
   */
  private mediaMimetype(type: string, content: BulkMessageContent): string {
    const media = content[type as 'image' | 'video' | 'audio' | 'document'];
    if (media?.mimetype) return media.mimetype;
    const hasBase64 = Boolean(stripBase64DataUri(media?.base64));
    const dataUriMimetype = hasBase64 ? extractDataUriMimetype(media?.base64) : undefined;
    if (dataUriMimetype) return dataUriMimetype;
    if (type === 'audio' && content.audio?.ptt) return 'audio/ogg; codecs=opus';
    if (!hasBase64) return 'application/octet-stream';
    if (type === 'image') return 'image/jpeg';
    if (type === 'video') return 'video/mp4';
    if (type === 'audio') return 'audio/mpeg';
    return 'application/octet-stream';
  }

  private sendMessage(
    engine: IWhatsAppEngine,
    chatId: string,
    type: string,
    content: BulkMessageContent,
    linkPreview?: boolean,
  ): Promise<MessageResult> {
    switch (type) {
      case 'text':
        if (linkPreview !== undefined) {
          return engine.sendTextMessage(
            chatId,
            content.text || '',
            content.mentions?.length ? content.mentions : undefined,
            { linkPreview },
          );
        }
        return content.mentions?.length
          ? engine.sendTextMessage(chatId, content.text || '', content.mentions)
          : engine.sendTextMessage(chatId, content.text || '');
      case 'image':
        return engine.sendImageMessage(chatId, {
          mimetype: this.mediaMimetype(type, content),
          data: stripBase64DataUri(content.image?.base64) || content.image?.url || '',
          filename: content.image?.filename,
          caption: content.caption,
          mentions: content.mentions,
        });
      case 'video':
        return engine.sendVideoMessage(chatId, {
          mimetype: this.mediaMimetype(type, content),
          data: stripBase64DataUri(content.video?.base64) || content.video?.url || '',
          filename: content.video?.filename,
          caption: content.caption,
          mentions: content.mentions,
        });
      case 'audio':
        // Forwarded even though audio carries no caption: a mention tags the recipient through
        // contextInfo without visible @text, which is why the single-send audio route accepts it too
        // (see sendAudioMessage in baileys-messaging.ts). Dropping it here would accept the field and
        // then deliver an untagged voice note with nothing to say so.
        return engine.sendAudioMessage(chatId, {
          mimetype: this.mediaMimetype(type, content),
          data: stripBase64DataUri(content.audio?.base64) || content.audio?.url || '',
          filename: content.audio?.filename,
          ptt: content.audio?.ptt,
          mentions: content.mentions,
        });
      case 'document':
        return engine.sendDocumentMessage(chatId, {
          mimetype: this.mediaMimetype(type, content),
          data: stripBase64DataUri(content.document?.base64) || content.document?.url || '',
          filename: content.document?.filename,
          caption: content.caption,
          mentions: content.mentions,
        });
      default:
        return Promise.reject(new Error(`Unsupported message type: ${type}`));
    }
  }

  /** How long the batch takes at least, with its own delay and what the session's minimum gap and hourly cap add. */
  leastDurationMs({ sessionId, options, messages }: Pick<MessageBatch, 'sessionId' | 'options' | 'messages'>): number {
    return this.pacing.batchDurationMs(sessionId, messages.length, options?.delayBetweenMessages || 3000);
  }
}
