import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Optional,
  OnApplicationBootstrap,
  OnModuleDestroy,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, LessThanOrEqual, Not, QueryDeepPartialEntity, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import {
  MessageBatch,
  BatchStatus,
  BatchMessageStatus,
  BatchProgress,
  BatchMessageResult,
} from './entities/message-batch.entity';
import { SendBulkMessageDto } from './dto/bulk-message.dto';
import { Message, MessageStatus } from './entities/message.entity';
import { classifySendError, isRetryableStoredFailure } from './send-error-classifier';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { MessageService } from './message.service';
import {
  SendPacingService,
  isPacingLimitedError,
  countsTowardSendBreaker,
  SEND_PACING_LIMITED,
} from './send-pacing.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { HookManager } from '../../core/hooks';
import { EventsGateway } from '../events/events.gateway';
import { assertBase64WithinMediaCap, stripBase64DataUri } from './media-cap.util';
import { SsrfBlockedError, SSRF_BLOCKED_CLIENT_MESSAGE } from '../../common/security/ssrf-guard';
import { renderTemplate } from '../../common/utils/template-render';
import { IWhatsAppEngine, MessageResult } from '../../engine/interfaces/whatsapp-engine.interface';
import { resolveNonNegativeIntEnv } from '../../config/configuration';
import {
  BatchDelayOptions,
  clampToMinDelayMs,
  computeMessageDelay,
  DEFAULT_JITTER_MAX_MS,
  resolveJitterMaxMs,
  resolveMinDelayMs,
  splitWindowExtraDelayMs,
  typingDurationMs,
} from './batch-delay';
import { renderTextPdf } from './pdf-render.util';
import { Session } from '../session/entities/session.entity';
import {
  SessionBatchQueue,
  pickGapMs,
  resolveMaxQueuedPerSession,
  resolveSessionBatchGapRange,
} from './session-batch-queue';

/**
 * Jeda antar pesan BAWAAN (ms) bila pemanggil tidak mengirim delayBetweenMessages dan tidak
 * mengirim pasangan minDelay/maxDelay. Dibaca dari env supaya operator bisa menetapkan laju
 * aman per instance tanpa mengubah kode: BULK_DEFAULT_DELAY_MS (bawaan kode tetap 3000).
 */
export const DEFAULT_DELAY_BETWEEN_MESSAGES = 3000;
export const MAX_DEFAULT_DELAY_MS = 600_000;

export function resolveDefaultDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const nilai = resolveNonNegativeIntEnv(env.BULK_DEFAULT_DELAY_MS, DEFAULT_DELAY_BETWEEN_MESSAGES);
  return Math.min(nilai, MAX_DEFAULT_DELAY_MS);
}

// Type definitions for bulk message content
interface BulkMessageContent {
  text?: string;
  caption?: string;
  image?: { url?: string; base64?: string; mimetype?: string; filename?: string };
  video?: { url?: string; base64?: string; mimetype?: string; filename?: string };
  audio?: { url?: string; base64?: string; mimetype?: string; filename?: string; ptt?: boolean };
  document?: { url?: string; base64?: string; mimetype?: string; filename?: string };
  poll?: { name: string; choices: string[]; multipleSelect?: boolean };
  buttons?: { body: string; footer?: string; buttons: { id: string; text: string }[] };
  pdf?: { text: string; filename?: string };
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
 * policy 429s from engine refusals; ordinary errors keep their (non-sensitive) message.
 */
export function sanitizeBatchError(error: unknown): { code: string; message: string } {
  if (error instanceof SsrfBlockedError) {
    return { code: 'SEND_BLOCKED', message: SSRF_BLOCKED_CLIENT_MESSAGE };
  }
  if (isPacingLimitedError(error)) {
    return { code: SEND_PACING_LIMITED, message: error instanceof Error ? error.message : String(error) };
  }
  // The classifier's stable code (ENGINE_TIMEOUT, NOT_REGISTERED, …) is what the retry
  // decision and the failure breakdown key on; unknown faults keep the historical SEND_FAILED.
  return { code: classifySendError(error).code, message: error instanceof Error ? error.message : String(error) };
}

/** Max engine attempts per recipient (1 = no retry). Env: BULK_SEND_MAX_ATTEMPTS, default 3. */
export const DEFAULT_MAX_SEND_ATTEMPTS = 3;
export function resolveMaxSendAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const value = resolveNonNegativeIntEnv(env.BULK_SEND_MAX_ATTEMPTS, DEFAULT_MAX_SEND_ATTEMPTS);
  return Math.min(Math.max(value, 1), 10);
}

/** Base retry backoff (ms); attempt n waits base * 2^(n-1), capped. Env: BULK_RETRY_BASE_MS. */
export const DEFAULT_RETRY_BASE_MS = 1000;
export const MAX_RETRY_BACKOFF_MS = 30_000;
export function resolveRetryBaseMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(resolveNonNegativeIntEnv(env.BULK_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS), MAX_RETRY_BACKOFF_MS);
}

export function retryBackoffMs(attempt: number, baseMs: number = resolveRetryBaseMs()): number {
  return Math.min(baseMs * 2 ** Math.max(attempt - 1, 0), MAX_RETRY_BACKOFF_MS);
}

/**
 * How long a batch/recipient claim stays honoured before another driver may take it over.
 * A live driver refreshes its claim on every progress save (per recipient), so this only
 * bites a driver that died mid-send. Env: BULK_CLAIM_STALE_MS, default 5 minutes.
 */
export const DEFAULT_CLAIM_STALE_MS = 5 * 60_000;
export function resolveClaimStaleMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = resolveNonNegativeIntEnv(env.BULK_CLAIM_STALE_MS, DEFAULT_CLAIM_STALE_MS);
  return Math.max(value, 1000);
}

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

/** Per-run state threaded through the executeBatch pipeline stages (was local/closure state). */
interface BatchExecutionState {
  results: BatchMessageResult[];
  stoppedOnError: boolean;
  cancelledByDb: boolean;
  /** A recipient is freshly claimed by another driver: park the batch for a later resume. */
  deferredToOtherDriver: boolean;
  /** This run's driver claim token (guards every progress/terminal write). */
  claimToken: string;
}

@Injectable()
export class BulkMessageService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BulkMessageService.name);
  private readonly processingBatches = new Map<string, boolean>(); // Track active batches for cancellation
  /** Batch ids this process has queued or is driving — the resume scan must not double-enqueue them. */
  private readonly queuedBatchIds = new Set<string>();
  private inFlightBatches = 0; // count of batches currently in processBatch (memory bound, see cap above)
  private shuttingDown = false;
  private readonly sessionQueue = new SessionBatchQueue({
    isShuttingDown: () => this.shuttingDown,
    defaultGapMs: () => pickGapMs(resolveSessionBatchGapRange()),
  });

  constructor(
    @InjectRepository(MessageBatch, 'data')
    private readonly batchRepository: Repository<MessageBatch>,
    private readonly engines: EngineRegistry,
    private readonly messageService: MessageService,
    private readonly hookManager: HookManager,
    private readonly pacing: SendPacingService,
    private readonly events: EventsGateway,
    // Trailing @Optional, matching the convention used elsewhere here: the running app always
    // provides it, while direct-construction unit tests omit it and every batch then reads as this
    // node's — which is exactly a single-process deployment.
    @Optional()
    private readonly ownership?: SessionOwnershipService,
    // Same trailing-@Optional shape: only the scheduled-create path needs to prove the session
    // row exists without requiring a live engine; unit tests omit it and skip that proof.
    @Optional()
    @InjectRepository(Session, 'data')
    private readonly sessionRepository?: Repository<Session>,
    // Same trailing-@Optional shape: the durable queue reads/claims the per-recipient
    // Message rows through it. Direct-construction tests that omit it get batch-level
    // resume only (results/currentIndex), which is the pre-queue behaviour.
    @Optional()
    @InjectRepository(Message, 'data')
    private readonly messageRepository?: Repository<Message>,
  ) {}

  /**
   * Resume orphaned batches on startup (durable send queue). A batch still PROCESSING or
   * PENDING at boot belongs to a previous (crashed/restarted) process — the in-memory
   * per-session queue is gone, so without this nothing would ever drive it again. Instead
   * of failing it, the batch is re-queued: recipients already recorded as sent (batch
   * result SENT, or their Message row SENT/DELIVERED/READ) are skipped, transient
   * failures with attempts left are retried, and the rest continue with the batch's own
   * pacing. The one honest at-least-once window: a recipient whose engine call succeeded
   * in the previous process but whose SENT write never landed (crash between the engine
   * accepting and persistSentState) can be sent once more — the window is a single
   * in-flight recipient, because progress is now persisted after EVERY recipient.
   *
   * "A previous process" is not the same as "any process". A batch is only ever driven by
   * whichever process holds its session's engine, so a batch belongs to a peer exactly
   * when its session does; peer batches are left alone (batch ownership follows session
   * ownership, as before). A batch whose session row no longer exists can never resume:
   * it is FAILED with the reason recorded in failureReason.
   *
   * Engines may not be up yet at bootstrap, so a batch that cannot start now stays
   * PENDING and the batch scheduler's resume scan (resumePendingBatches) picks it up on
   * a later tick once its engine exists.
   */
  async onApplicationBootstrap(): Promise<void> {
    const orphans = await this.batchRepository.find({
      where: [{ status: BatchStatus.PROCESSING }, { status: BatchStatus.PENDING }],
      order: { createdAt: 'ASC' },
    });
    const mine = await this.ownedByThisNode(orphans);
    let resumed = 0;
    let failed = 0;
    for (const batch of mine) {
      const outcome = await this.resumeOrphanedBatch(batch);
      if (outcome === 'resumed') resumed++;
      else if (outcome === 'failed') failed++;
    }
    if (resumed > 0) {
      this.logger.warn(`Resumed ${resumed} orphaned batch(es) on startup (interrupted by a restart)`);
    }
    if (failed > 0) {
      this.logger.warn(`Failed ${failed} orphaned batch(es) on startup that could not be resumed`);
    }
    const skipped = orphans.length - mine.length;
    if (skipped > 0) {
      this.logger.log(`Left ${skipped} orphaned batch(es) alone: their sessions are held by another node`);
    }
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
  }

  /**
   * Resume scan for the scheduler tick: PENDING batches this process is not already
   * driving whose engine is available get (re-)queued. This is what eventually starts a
   * batch that was orphaned while its session was still reconnecting, and what re-drives
   * a batch parked because its engine vanished mid-run. Returns how many were queued.
   */
  async resumePendingBatches(): Promise<number> {
    if (this.shuttingDown) return 0;
    const pending = await this.batchRepository.find({
      where: { status: BatchStatus.PENDING },
      order: { createdAt: 'ASC' },
      take: 50,
    });
    const mine = await this.ownedByThisNode(pending);
    let queued = 0;
    for (const batch of mine) {
      if (this.queuedBatchIds.has(batch.id) || this.processingBatches.has(batch.id)) continue;
      if (!this.engines.get(batch.sessionId)) continue;
      if (this.tryQueueResumedBatch(batch)) queued++;
    }
    if (queued > 0) {
      this.logger.log(`Resume scan queued ${queued} pending batch(es)`);
    }
    return queued;
  }

  /**
   * Prepare one orphaned batch for resume: fail it (with a recorded reason) only when it
   * truly cannot continue — its session row is gone. Otherwise flip PROCESSING back to
   * PENDING (guarded, so a cancel that committed first wins) and queue it if possible.
   */
  private async resumeOrphanedBatch(batch: MessageBatch): Promise<'resumed' | 'failed' | 'parked'> {
    if (this.sessionRepository) {
      const session = await this.sessionRepository.findOne({ where: { id: batch.sessionId }, select: { id: true } });
      if (!session) {
        await this.failOrphanedBatch(batch, `Session '${batch.sessionId}' no longer exists; batch cannot resume`);
        return 'failed';
      }
    }
    if (batch.status === BatchStatus.PROCESSING) {
      const flipped = await this.batchRepository.update(
        { id: batch.id, status: BatchStatus.PROCESSING },
        { status: BatchStatus.PENDING, claimToken: null, claimedAt: null },
      );
      if (!flipped.affected) return 'parked'; // cancelled (or claimed) first — not ours
      batch.status = BatchStatus.PENDING;
      batch.claimToken = null;
      batch.claimedAt = null;
    }
    return this.tryQueueResumedBatch(batch) ? 'resumed' : 'parked';
  }

  /**
   * Reserve a queue slot + in-flight count and enqueue a resumed batch. Returns false
   * (leaving the batch PENDING for a later scan) when the engine is down or the caps
   * are full. Mirrors startScheduledBatch's reservation discipline.
   */
  private tryQueueResumedBatch(batch: MessageBatch): boolean {
    if (this.queuedBatchIds.has(batch.id)) return false;
    if (!this.engines.get(batch.sessionId)) return false;
    const maxConcurrentBatches = resolveMaxConcurrentBatches();
    if (maxConcurrentBatches > 0 && this.inFlightBatches >= maxConcurrentBatches) return false;
    if (!this.sessionQueue.tryReserve(batch.sessionId, resolveMaxQueuedPerSession())) return false;
    this.inFlightBatches++;
    this.logger.log(
      `Resuming batch ${batch.batchId} from index ${batch.currentIndex} (${batch.progress?.sent ?? 0} already sent)`,
    );
    this.enqueueReservedBatch(batch);
    return true;
  }

  private async failOrphanedBatch(batch: MessageBatch, reason: string): Promise<void> {
    batch.status = BatchStatus.FAILED;
    batch.failureReason = reason;
    batch.completedAt = new Date();
    batch.claimToken = null;
    batch.claimedAt = null;
    this.stripBatchMediaPayloads(batch.messages);
    await this.batchRepository.save(batch);
    // Land the batch's still-pending history rows on FAILED so they do not sit pending
    // until the reaper's grace period expires.
    if (this.messageRepository) {
      await this.messageRepository
        .update({ batchId: batch.id, status: MessageStatus.PENDING }, { status: MessageStatus.FAILED })
        .catch(() => undefined);
    }
  }

  /**
   * Resume a session's stuck PROCESSING batches after the session was adopted from a
   * lapsed node. Same durable-queue policy as the boot resume: already-sent recipients
   * are skipped from their persisted results/rows, the rest continue. Returns how many
   * batches were re-queued or parked for the resume scan.
   */
  async reapProcessingBatches(sessionId: string, reason: string): Promise<number> {
    const processing = await this.batchRepository.find({ where: { status: BatchStatus.PROCESSING, sessionId } });
    let resumed = 0;
    for (const batch of processing) {
      const outcome = await this.resumeOrphanedBatch(batch);
      if (outcome !== 'failed') resumed++;
    }
    if (processing.length > 0) {
      this.logger.warn(
        `Resumed ${resumed}/${processing.length} PROCESSING batch(es) for session ${sessionId} (${reason})`,
      );
    }
    return resumed;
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
    // Fonnte-style schedule: a future scheduleAt parks the batch as SCHEDULED until the batch
    // scheduler starts it; a past or omitted scheduleAt keeps the immediate behaviour below.
    const scheduleAt = this.parseScheduleAt(dto.options?.scheduleAt);
    const scheduled = scheduleAt !== null && scheduleAt.getTime() > Date.now();

    if (scheduled) {
      // A scheduled batch must be accepted while the session is disconnected (it may reconnect
      // before the due time), so prove the session ROW exists instead of requiring a live
      // engine. Sending still fails per item at run time if the engine is down then.
      if (this.sessionRepository) {
        const session = await this.sessionRepository.findOne({ where: { id: sessionId } });
        if (!session) {
          throw new BadRequestException(`Session '${sessionId}' not found`);
        }
      }
    } else {
      // Validate the session is started (guard only — the batch is sent later, by drainBatch).
      this.engines.require(sessionId, () => new BadRequestException(`Session '${sessionId}' is not active`));
    }

    // Every entry is its own send, order preserved — including exact repeats and
    // the same chatId on several rows (Fonnte Excel: one row = one message, even
    // when number, name, and variables happen to be identical).
    const messages: SendBulkMessageDto['messages'] = [...dto.messages];

    // Bound every outbound base64 blob to the media byte cap before the whole messages array (with
    // its base64 payloads) is persisted into the batch row. Mirrors the single-send cap in
    // MessageService.buildMediaInput. The same check runs again per item after variables and the
    // message:sending gate are applied (see executeBatch).
    for (const { content } of messages) {
      this.assertContentMediaWithinCap(content);
    }

    const batchId = dto.batchId || `batch_${randomUUID().split('-')[0]}`;

    // Check if this batchId already exists FOR THIS SESSION. Scoping by sessionId (matching how
    // getBatchStatus/cancelBatch already query) makes (sessionId, batchId) the namespace: one session
    // can't deny another a batchId, and the 400-vs-202 difference can't probe another session's ids.
    const existing = await this.batchRepository.findOne({ where: { batchId, sessionId } });
    if (existing) {
      throw new BadRequestException(`Batch ID '${batchId}' already exists`);
    }

    // Reject before persisting a row when too many batches are already processing, so a burst can't
    // hold an unbounded number of full message sets (base64 media included) in memory at once.
    // Scheduled batches hold nothing in memory while parked, so they skip the cap (the scheduler
    // re-checks it when the batch becomes due).
    const maxConcurrentBatches = resolveMaxConcurrentBatches();
    if (!scheduled && maxConcurrentBatches > 0 && this.inFlightBatches >= maxConcurrentBatches) {
      throw new BadRequestException(`Too many bulk batches in progress (max ${maxConcurrentBatches}); retry shortly`);
    }
    const { minDelay, maxDelay } = dto.options ?? {};
    if ((minDelay == null) !== (maxDelay == null) || (minDelay != null && maxDelay != null && maxDelay < minDelay)) {
      throw new BadRequestException(
        'minDelay dan maxDelay harus dikirim berpasangan dan maxDelay tidak boleh lebih kecil dari minDelay',
      );
    }
    // "Bawaan" harus dinilai dari APAKAH pemanggil mengirim delayBetweenMessages, karena
    // lebar acak pun ikut keputusan itu: pemanggil yang menentukan jedanya sendiri tetap
    // memakai acak lama 0-2000 ms (9000 -> 9-11 detik), sedangkan bawaan server memakai
    // BULK_DEFAULT_DELAY_MS + BULK_JITTER_MAX_MS (30 detik + acak 0-15 detik). Disimpan
    // per batch supaya batch yang sudah masuk tidak berubah perilaku saat operator mengubah env.
    const pakaiBawaan = dto.options?.delayBetweenMessages == null;
    const scheduleWindowMinutes = dto.options?.scheduleWindowMinutes ?? 0;
    // Lantai anti-ban: jeda di bawah minimum (10 detik, atau lebih tinggi bila operator
    // menaikkan BULK_MIN_DELAY_MS) dinaikkan diam-diam ke lantai, bukan ditolak — batch
    // tetap jalan, hanya tidak lebih cepat dari batas aman. Berlaku juga ujung bawah
    // rentang acak minDelay/maxDelay.
    const floorMs = resolveMinDelayMs();
    const options = {
      delayBetweenMessages: clampToMinDelayMs(
        pakaiBawaan ? resolveDefaultDelayMs() : dto.options!.delayBetweenMessages!,
        floorMs,
      ),
      randomizeDelay: dto.options?.randomizeDelay ?? true,
      stopOnError: dto.options?.stopOnError ?? false,
      minDelay: dto.options?.minDelay == null ? undefined : clampToMinDelayMs(dto.options.minDelay, floorMs),
      maxDelay: dto.options?.maxDelay == null ? undefined : clampToMinDelayMs(dto.options.maxDelay, floorMs),
      batchGapMs: dto.options?.batchGapMs,
      jitterMaxMs: pakaiBawaan ? resolveJitterMaxMs() : DEFAULT_JITTER_MAX_MS,
      // Typing is ALWAYS on (anti-ban): a caller-supplied simulateTyping:false is ignored.
      simulateTyping: true,
      scheduleWindowMinutes,
    };

    const progress: BatchProgress = {
      total: messages.length,
      sent: 0,
      failed: 0,
      pending: messages.length,
      cancelled: 0,
      attempts: 0,
    };

    const batch = this.batchRepository.create({
      batchId,
      sessionId,
      status: scheduled ? BatchStatus.SCHEDULED : BatchStatus.PENDING,
      messages: messages as MessageBatch['messages'],
      options,
      progress,
      results: [],
      currentIndex: 0,
      scheduleAt: scheduled ? scheduleAt : null,
      scheduleWindowMinutes,
    });

    if (scheduled) {
      // Parked: no queue slot or in-flight count is held while waiting — the batch scheduler
      // reserves both when the batch becomes due, so a far-future batch never blocks the
      // session queue behind it.
      await this.batchRepository.save(batch);
      this.logger.log(
        `Scheduled batch ${batchId} with ${messages.length} messages for ${scheduleAt.toISOString()}` +
          (scheduleWindowMinutes > 0 ? ` (split across ${scheduleWindowMinutes} minutes)` : ''),
      );
      return batch;
    }

    // Reserve synchronously in the same turn as the cap check. There is deliberately no await between
    // them, so a burst cannot all observe the same stale count and overshoot the ceiling.
    // The per-session queue slot is reserved in the same turn: batches on one session run one at a
    // time while different sessions stay parallel. Like inFlightBatches, the slot is held from here
    // (including any queue wait/gap) until the queued job finishes — the global cap therefore also
    // bounds waiting batches.
    if (!this.sessionQueue.tryReserve(sessionId, resolveMaxQueuedPerSession())) {
      throw new HttpException('Antrian batch untuk session ini penuh, coba lagi nanti', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.inFlightBatches++;
    try {
      await this.batchRepository.save(batch);
    } catch (error) {
      this.inFlightBatches--;
      this.sessionQueue.release(sessionId);
      throw error;
    }
    this.logger.log(
      `Created batch ${batchId} with ${messages.length} messages` +
        (messages.length === dto.messages.length
          ? ''
          : ` (${dto.messages.length - messages.length} exact duplicate entr${dto.messages.length - messages.length === 1 ? 'y' : 'ies'} dropped)`),
    );

    // Queue behind earlier batches of the same session (other sessions run in parallel). A batch
    // that actually waited gets the inter-batch gap before starting; a lone batch starts at once.
    this.enqueueReservedBatch(batch);

    return batch;
  }

  /**
   * Hand a batch whose session-queue slot and in-flight count are already reserved to the
   * per-session queue. enqueue() releases the session reservation when the job settles — never
   * release it here too. Shared by createBatch (immediate) and the scheduler (due batches).
   */
  private enqueueReservedBatch(batch: MessageBatch): void {
    this.queuedBatchIds.add(batch.id);
    this.sessionQueue
      .enqueue(batch.sessionId, () => this.processBatch(batch.id, true), {
        gapMs: batch.options?.batchGapMs,
        skipGap: () => this.processingBatches.get(batch.id) === false,
      })
      .catch(err => {
        this.logger.error(`Batch ${batch.batchId} processing error: ${String(err)}`);
      });
  }

  /** Parse an optional scheduleAt option; an unparseable value is a client error, never "now". */
  private parseScheduleAt(raw: string | undefined): Date | null {
    if (raw == null || raw === '') return null;
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`scheduleAt '${raw}' is not a valid ISO 8601 datetime`);
    }
    return parsed;
  }

  /**
   * Move a SCHEDULED batch to a new due time (Fonnte's Reschedule action). Any other status is
   * a 409: a batch already running or finished has no schedule left to move. The guard lives IN
   * the UPDATE so a batch the scheduler just claimed cannot be rescheduled under it.
   */
  async rescheduleBatch(sessionId: string, batchId: string, scheduleAtRaw: string): Promise<MessageBatch> {
    const scheduleAt = this.parseScheduleAt(scheduleAtRaw);
    if (!scheduleAt) {
      throw new BadRequestException('scheduleAt is required');
    }
    const batch = await this.getBatchStatus(sessionId, batchId);
    if (batch.status !== BatchStatus.SCHEDULED) {
      throw new ConflictException(`Batch '${batchId}' is ${batch.status}; only a scheduled batch can be rescheduled`);
    }
    const updated = await this.batchRepository.update({ id: batch.id, status: BatchStatus.SCHEDULED }, { scheduleAt });
    if (!updated.affected) {
      const fresh = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
      throw new ConflictException(
        `Batch '${batchId}' is ${fresh?.status ?? 'gone'}; only a scheduled batch can be rescheduled`,
      );
    }
    batch.scheduleAt = scheduleAt;
    this.logger.log(`Rescheduled batch ${batchId} to ${scheduleAt.toISOString()}`);
    return batch;
  }

  /** List a session's batches, newest first, optionally filtered by status. */
  async listBatches(
    sessionId: string,
    filter: { status?: BatchStatus; limit?: number; offset?: number } = {},
  ): Promise<MessageBatch[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);
    return this.batchRepository.find({
      where: filter.status ? { sessionId, status: filter.status } : { sessionId },
      order: { createdAt: 'DESC' },
      take: limit,
      skip: offset,
    });
  }

  /**
   * Start every SCHEDULED batch whose due time has passed. Called on the batch scheduler's
   * tick. The SCHEDULED → PENDING transition is guarded IN the UPDATE (status still SCHEDULED
   * and still due), so a cancel or reschedule that committed first always wins and the batch
   * is never double-started. A batch that cannot reserve a queue slot right now is flipped
   * back to SCHEDULED and retried on the next tick.
   */
  async startDueScheduledBatches(now: Date = new Date()): Promise<number> {
    const due = await this.batchRepository.find({
      where: { status: BatchStatus.SCHEDULED, scheduleAt: LessThanOrEqual(now) },
      order: { scheduleAt: 'ASC' },
      take: 50,
    });
    const mine = await this.ownedByThisNode(due);
    let started = 0;
    for (const batch of mine) {
      if (await this.startScheduledBatch(batch, now)) started++;
    }
    return started;
  }

  private async startScheduledBatch(batch: MessageBatch, now: Date): Promise<boolean> {
    const claimed = await this.batchRepository.update(
      { id: batch.id, status: BatchStatus.SCHEDULED, scheduleAt: LessThanOrEqual(now) },
      { status: BatchStatus.PENDING },
    );
    if (!claimed.affected) return false; // cancelled or rescheduled first — not ours to start

    const maxConcurrentBatches = resolveMaxConcurrentBatches();
    const overCap = maxConcurrentBatches > 0 && this.inFlightBatches >= maxConcurrentBatches;
    if (overCap || !this.sessionQueue.tryReserve(batch.sessionId, resolveMaxQueuedPerSession())) {
      // No room right now: park it again (guarded, so a cancel that landed meanwhile wins) and
      // let the next tick retry.
      await this.batchRepository.update(
        { id: batch.id, status: BatchStatus.PENDING },
        { status: BatchStatus.SCHEDULED },
      );
      this.logger.warn(`Scheduled batch ${batch.batchId} is due but the session queue is full; will retry`);
      return false;
    }
    this.inFlightBatches++;
    batch.status = BatchStatus.PENDING;
    this.logger.log(`Starting scheduled batch ${batch.batchId} (due ${batch.scheduleAt?.toISOString()})`);
    this.enqueueReservedBatch(batch);
    return true;
  }

  async getBatchStatus(sessionId: string, batchId: string): Promise<MessageBatch> {
    const batch = await this.batchRepository.findOne({
      where: { batchId, sessionId },
    });

    if (!batch) {
      throw new NotFoundException(`Batch '${batchId}' not found`);
    }

    return batch;
  }

  async cancelBatch(sessionId: string, batchId: string): Promise<MessageBatch> {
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

    // Signal cancellation
    this.processingBatches.set(batch.id, false);

    // Update status — guarded to the non-terminal statuses IN the UPDATE, so a batch that reached a
    // terminal state between the read above and this write is not relabelled CANCELLED after the
    // fact (same exclusivity the upfront check enforces, but race-safe).
    batch.status = BatchStatus.CANCELLED;
    batch.progress.cancelled = batch.progress.pending;
    batch.progress.pending = 0;
    batch.completedAt = new Date();
    this.stripBatchMediaPayloads(batch.messages);

    const cancelledRows = await this.batchRepository.update(
      { id: batch.id, status: In([BatchStatus.PENDING, BatchStatus.PROCESSING, BatchStatus.SCHEDULED]) },
      {
        status: batch.status,
        progress: batch.progress,
        completedAt: batch.completedAt,
        messages: batch.messages,
      } as QueryDeepPartialEntity<MessageBatch>,
    );
    if (!cancelledRows.affected) {
      const fresh = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
      throw new BadRequestException(`Batch '${batchId}' is already ${fresh?.status ?? 'gone'}`);
    }
    this.logger.log(`Cancelled batch ${batchId}`);

    return batch;
  }

  private async processBatch(batchDbId: string, reserved = false): Promise<void> {
    let batch: MessageBatch | null = null;
    // Always release the in-flight marker on every exit path (engine-not-found early return, a thrown
    // save/send, or normal completion) — otherwise the map leaks an entry per such batch.
    try {
      batch = await this.batchRepository.findOne({ where: { id: batchDbId } });
      if (!batch) return;
      // A cancel that landed before this run picked the batch up must not be revived — neither the
      // in-memory flag nor a persisted CANCELLED may be flipped back. The guarded status UPDATE in
      // executeBatch closes the remaining race (a cancel committing after this read).
      if (this.processingBatches.get(batch.id) === false || batch.status === BatchStatus.CANCELLED) {
        this.logger.log(`Batch ${batch.batchId} was cancelled before processing started; nothing was sent`);
        return;
      }
      this.processingBatches.set(batch.id, true);
      await this.executeBatch(batch);
    } finally {
      if (reserved) this.inFlightBatches--;
      if (batch) this.processingBatches.delete(batch.id);
      this.queuedBatchIds.delete(batchDbId);
    }
  }

  private async executeBatch(batch: MessageBatch): Promise<void> {
    const claimToken = await this.claimBatch(batch);
    if (!claimToken) return;

    const engine = this.engines.get(batch.sessionId);
    if (!engine) {
      await this.deferBatchWithoutEngine(batch, claimToken);
      return;
    }

    const results: BatchMessageResult[] = batch.results || [];
    const state: BatchExecutionState = {
      results,
      stoppedOnError: false,
      cancelledByDb: false,
      deferredToOtherDriver: false,
      claimToken,
    };
    await this.processBatchMessages(batch, engine, state);
    if (state.deferredToOtherDriver) {
      // Another driver holds a fresh per-recipient claim (split-brain takeover): park the
      // batch back to PENDING so the resume scan re-drives it once that claim goes stale
      // or the recipient lands. Finalizing here would misreport in-flight sends.
      await this.batchRepository.update(
        { id: batch.id, claimToken },
        { status: BatchStatus.PENDING, claimToken: null, claimedAt: null },
      );
      this.logger.log(`Batch ${batch.batchId} deferred: a recipient is claimed by another driver`);
      return;
    }
    await this.finalizeBatch(batch, state);
  }

  /**
   * Atomically claim the driver seat for this batch. The UPDATE only lands from PENDING,
   * or from PROCESSING whose claim is absent/stale (its driver died), and never over a
   * CANCELLED batch — so two processes/ticks cannot drive the same batch at once, and a
   * cancel that committed first always wins. Returns the claim token, or null when the
   * seat is taken / the batch is cancelled.
   */
  private async claimBatch(batch: MessageBatch): Promise<string | null> {
    const claimToken = randomUUID();
    const now = new Date();
    const staleBefore = new Date(now.getTime() - resolveClaimStaleMs());
    const startedAt = batch.startedAt ?? now;
    const claimed = await this.batchRepository.update(
      [
        { id: batch.id, status: BatchStatus.PENDING },
        { id: batch.id, status: BatchStatus.PROCESSING, claimToken: IsNull() },
        { id: batch.id, status: BatchStatus.PROCESSING, claimedAt: IsNull() },
        { id: batch.id, status: BatchStatus.PROCESSING, claimedAt: LessThan(staleBefore) },
      ],
      { status: BatchStatus.PROCESSING, startedAt, claimToken, claimedAt: now },
    );
    if (!claimed.affected) {
      this.logger.log(`Batch ${batch.batchId} not claimed (cancelled, terminal, or driven elsewhere); sending nothing`);
      return null;
    }
    batch.status = BatchStatus.PROCESSING;
    batch.startedAt = startedAt;
    batch.claimToken = claimToken;
    batch.claimedAt = now;
    return claimToken;
  }

  /**
   * The engine vanished between queueing and driving (session stopped/disconnected). The
   * batch is NOT failed: it returns to PENDING and the resume scan re-drives it when the
   * session's engine is back. Only a deleted session fails a batch (see resumeOrphanedBatch).
   */
  private async deferBatchWithoutEngine(batch: MessageBatch, claimToken: string): Promise<void> {
    await this.batchRepository.update(
      { id: batch.id, claimToken },
      { status: BatchStatus.PENDING, claimToken: null, claimedAt: null },
    );
    this.logger.warn(`Batch ${batch.batchId} deferred: no engine for session ${batch.sessionId} right now`);
  }

  private async processBatchMessages(
    batch: MessageBatch,
    engine: IWhatsAppEngine,
    state: BatchExecutionState,
  ): Promise<void> {
    // Durable-queue reconciliation, run on every (re)drive: recipients already recorded
    // as sent — a SENT batch result OR a Message row in sent/delivered/read — are final
    // and never re-sent; final failures (permanent, or attempts exhausted) stay final;
    // transient failures with attempts left become pending again. Progress counters are
    // recomputed from that truth, so a resumed batch reports honestly even if the last
    // pre-crash progress save was lost.
    const maxAttempts = resolveMaxSendAttempts();
    const existingRows = await this.loadBatchRows(batch);
    this.reconcileBatchState(batch, state, existingRows, maxAttempts);
    await this.resetRetryableRows(state, existingRows);

    // Pre-pass: persist every not-yet-final message PENDING before the first send, so the
    // batch appears in chat history at once. Rows from a previous drive are REUSED (the
    // batchId+batchIndex link finds them) — re-persisting would duplicate history and
    // break the per-recipient claim. Best-effort per row, as before.
    const pendingRows = await this.persistBatchPendingRows(batch, state, existingRows, maxAttempts);
    for (let i = 0; i < batch.messages.length; i++) {
      if (this.isRecipientFinal(batch, state, pendingRows, i, maxAttempts)) continue;
      const more = await this.processBatchMessage(batch, engine, i, pendingRows[i], state);
      if (!more) {
        if (!state.deferredToOtherDriver) {
          // The loop stopped early (cancel or stopOnError): land the pending rows of
          // recipients that never ran on FAILED instead of leaving them pending for the
          // reaper's grace period. Recipients already final keep their state.
          await this.failUnattemptedPendingRows(batch, state, pendingRows, maxAttempts);
        }
        break;
      }
    }
  }

  /** Load this batch's persisted Message rows by batchIndex (empty without a message repo). */
  private async loadBatchRows(batch: MessageBatch): Promise<Map<number, Message>> {
    const byIndex = new Map<number, Message>();
    if (!this.messageRepository) return byIndex;
    const rows = await this.messageRepository
      .find({ where: { batchId: batch.id }, order: { batchIndex: 'ASC' } })
      .catch(() => [] as Message[]);
    for (const row of rows) {
      if (row.batchIndex != null && !byIndex.has(row.batchIndex)) byIndex.set(row.batchIndex, row);
    }
    return byIndex;
  }

  private static isSentRowStatus(status: MessageStatus): boolean {
    return status === MessageStatus.SENT || status === MessageStatus.DELIVERED || status === MessageStatus.READ;
  }

  /**
   * Fold persisted truth into the in-memory run state: a recipient is SENT when its
   * result says so or its row does; FAILED-final when its result is a permanent/exhausted
   * failure or its row FAILED with no retry left; otherwise it (re)enters as pending.
   */
  private reconcileBatchState(
    batch: MessageBatch,
    state: BatchExecutionState,
    rows: Map<number, Message>,
    maxAttempts: number,
  ): void {
    const results: BatchMessageResult[] = [];
    let sent = 0;
    let failed = 0;
    let attempts = 0;
    for (let i = 0; i < batch.messages.length; i++) {
      const prior = state.results[i];
      const row = rows.get(i);
      const rowAttempts = row?.sendAttempts ?? 0;
      const priorAttempts = prior?.attempts ?? (prior && prior.status !== BatchMessageStatus.PENDING ? 1 : 0);
      const spent = Math.max(rowAttempts, priorAttempts);
      attempts += spent;
      const result: BatchMessageResult = {
        chatId: batch.messages[i].chatId,
        status: BatchMessageStatus.PENDING,
        attempts: spent,
      };
      if (prior?.status === BatchMessageStatus.SENT || (row && BulkMessageService.isSentRowStatus(row.status))) {
        result.status = BatchMessageStatus.SENT;
        result.messageId = prior?.messageId ?? row?.waMessageId ?? undefined;
        result.sentAt = prior?.sentAt ?? row?.sentAt ?? undefined;
        result.durationMs = prior?.durationMs ?? row?.sendDurationMs ?? undefined;
        sent++;
      } else if (
        prior?.status === BatchMessageStatus.FAILED ||
        (row && row.status === MessageStatus.FAILED && spent > 0)
      ) {
        const code = prior?.error?.code ?? row?.errorCode ?? undefined;
        const message = prior?.error?.message ?? row?.lastError ?? undefined;
        if (isRetryableStoredFailure(code, message, spent, maxAttempts)) {
          // Transient failure with attempts left: pending again for this drive.
        } else {
          result.status = BatchMessageStatus.FAILED;
          result.error = { code: code ?? 'SEND_FAILED', message: message ?? 'Send failed' };
          failed++;
        }
      } else if (prior?.status === BatchMessageStatus.CANCELLED) {
        result.status = BatchMessageStatus.CANCELLED;
      }
      results.push(result);
    }
    state.results = results;
    batch.results = results;
    batch.progress = {
      total: batch.messages.length,
      sent,
      failed,
      pending: batch.messages.length - sent - failed,
      cancelled: batch.progress?.cancelled ?? 0,
      attempts,
    };
    batch.currentIndex = results.findIndex(r => r.status === BatchMessageStatus.PENDING);
    if (batch.currentIndex < 0) batch.currentIndex = batch.messages.length;
  }

  /**
   * Flip FAILED rows whose failure is retryable (transient, attempts left) back to
   * PENDING so the per-recipient claim (which only lands on PENDING rows) can take them.
   * Guarded on status='failed' so a row another driver already reset is untouched.
   */
  private async resetRetryableRows(state: BatchExecutionState, rows: Map<number, Message>): Promise<void> {
    if (!this.messageRepository) return;
    for (const [i, row] of rows) {
      if (row.status !== MessageStatus.FAILED) continue;
      if (state.results[i]?.status !== BatchMessageStatus.PENDING) continue;
      const reset = await this.messageRepository
        .update({ id: row.id, status: MessageStatus.FAILED }, { status: MessageStatus.PENDING, claimedAt: null })
        .catch(() => ({ affected: 0 }));
      if (reset.affected) {
        row.status = MessageStatus.PENDING;
        row.claimedAt = null;
      }
    }
  }

  /** Final = sent, cancelled, or failed with no retry left. Final recipients are never re-sent. */
  private isRecipientFinal(
    batch: MessageBatch,
    state: BatchExecutionState,
    rows: (Message | undefined)[],
    i: number,
    maxAttempts: number,
  ): boolean {
    const result = state.results[i];
    if (result?.status === BatchMessageStatus.SENT || result?.status === BatchMessageStatus.CANCELLED) return true;
    const row = rows[i];
    if (row && BulkMessageService.isSentRowStatus(row.status)) return true;
    if (result?.status === BatchMessageStatus.FAILED) {
      return !isRetryableStoredFailure(result.error?.code, result.error?.message, result.attempts ?? 0, maxAttempts);
    }
    return false;
  }

  /**
   * Persist PENDING rows for recipients that still need one (best-effort per row) and
   * push each newly stored row over the socket. Existing rows are reused untouched.
   * Template variables are resolved here so the stored body is the real text, but the
   * per-item message:sending gate and media-cap re-check stay in the send loop.
   */
  private async persistBatchPendingRows(
    batch: MessageBatch,
    state: BatchExecutionState,
    existingRows: Map<number, Message>,
    maxAttempts: number,
  ): Promise<(Message | undefined)[]> {
    const rows: (Message | undefined)[] = [];
    for (let i = 0; i < batch.messages.length; i++) {
      const existing = existingRows.get(i);
      if (existing) {
        rows.push(existing);
        continue;
      }
      if (this.isRecipientFinal(batch, state, rows, i, maxAttempts)) {
        rows.push(undefined);
        continue;
      }
      const msg = batch.messages[i];
      let content: BulkMessageContent = msg.content;
      try {
        content = this.applyVariables(msg.content, msg.variables);
      } catch {
        // Fall back to the raw content for the stored row; the send loop re-applies variables and
        // reports an applyVariables failure there as that item's own failure.
      }
      const pending = await this.persistPendingMessage(batch.sessionId, msg.chatId, msg.type, content, batch.id, i);
      rows.push(pending);
      if (pending) {
        this.events.emitMessagePersisted(batch.sessionId, { ...(pending as unknown as Record<string, unknown>) });
      }
    }
    return rows;
  }

  /**
   * Land the pending rows of recipients the loop never got to (cancel or stopOnError) on
   * FAILED. These were never attempted, so no message:failed fires — history simply shows
   * them as failed-and-unattempted instead of pending-forever.
   */
  private async failUnattemptedPendingRows(
    batch: MessageBatch,
    state: BatchExecutionState,
    pendingRows: (Message | undefined)[],
    maxAttempts: number,
  ): Promise<void> {
    for (let i = 0; i < pendingRows.length; i++) {
      const pending = pendingRows[i];
      if (!pending || pending.status !== MessageStatus.PENDING) continue;
      if (this.isRecipientFinal(batch, state, pendingRows, i, maxAttempts)) continue;
      await this.failPendingRow(batch.sessionId, pending);
    }
  }

  /**
   * Atomically claim one recipient row for this driver: the UPDATE only lands while the
   * row is still PENDING with a null/stale claim. False means another driver owns (or
   * finished) this recipient — the caller re-reads the row and either reconciles a SENT
   * or defers the batch. Without a message repo there is no row to claim and the batch
   * claim alone serializes drivers.
   */
  private async claimRecipientRow(row: Message | undefined): Promise<'claimed' | 'sent' | 'deferred'> {
    if (!row || !this.messageRepository) return 'claimed';
    const now = new Date();
    const staleBefore = new Date(now.getTime() - resolveClaimStaleMs());
    const claimed = await this.messageRepository.update(
      [
        { id: row.id, status: MessageStatus.PENDING, claimedAt: IsNull() },
        { id: row.id, status: MessageStatus.PENDING, claimedAt: LessThan(staleBefore) },
      ],
      { claimedAt: now },
    );
    if (claimed.affected) {
      row.claimedAt = now;
      return 'claimed';
    }
    const fresh = await this.messageRepository.findOne({ where: { id: row.id } }).catch(() => null);
    if (fresh && BulkMessageService.isSentRowStatus(fresh.status)) {
      Object.assign(row, fresh);
      return 'sent';
    }
    if (fresh && fresh.status === MessageStatus.FAILED) {
      Object.assign(row, fresh);
      return 'sent'; // terminal elsewhere; reconcile as final below via row state
    }
    return 'deferred';
  }

  /**
   * Mark one already-persisted PENDING row FAILED (media payload dropped) and push the change over
   * the socket so the dashboard flips it live. Best-effort: the send outcome is reported to hooks
   * and callers regardless of whether this write lands. Never fires message:failed itself — rows
   * are failed here for engine refusals (reported by the caller) AND for pre-engine policy refusals
   * (a gate block or pacing 429 is a decision, not a delivery failure).
   */
  private async failPendingRow(
    sessionId: string,
    pendingRow: Message,
    failure?: { code: string; message: string },
  ): Promise<void> {
    await this.messageService.saveFailedMessage(pendingRow, failure).catch(() => undefined);
    this.events.emitMessagePersisted(sessionId, { ...(pendingRow as unknown as Record<string, unknown>) });
  }

  /**
   * Send one batch message through the moderation gate, record the outcome, and persist
   * progress. Returns false when the batch loop must stop (cancellation, stopOnError, or
   * deferral to another driver).
   *
   * Durable-queue semantics per recipient:
   * - the recipient's Message row is claimed atomically before any engine call, so a
   *   second driver cannot send the same recipient twice;
   * - transient engine failures (timeout, connection drop, engine 5xx) retry with
   *   bounded backoff up to BULK_SEND_MAX_ATTEMPTS total attempts; permanent failures
   *   (unregistered number, invalid chatId, forbidden session, policy refusals) are
   *   final immediately. Attempt count + last error persist on both the batch result
   *   and the Message row;
   * - progress/results/currentIndex persist after EVERY recipient (guarded by the
   *   driver claim token), narrowing the crash-duplicate window to the single
   *   in-flight recipient whose engine call succeeded but whose SENT write did not land.
   */
  private async processBatchMessage(
    batch: MessageBatch,
    engine: IWhatsAppEngine,
    i: number,
    pendingRow: Message | undefined,
    state: BatchExecutionState,
  ): Promise<boolean> {
    const { results } = state;
    if (!this.processingBatches.get(batch.id)) {
      this.logger.log(`Batch ${batch.batchId} cancelled at index ${i}`);
      return false;
    }

    const msg = batch.messages[i];
    const result: BatchMessageResult = results[i] ?? {
      chatId: msg.chatId,
      status: BatchMessageStatus.PENDING,
      attempts: 0,
    };
    result.chatId = msg.chatId;
    result.status = BatchMessageStatus.PENDING;
    delete result.error;
    results[i] = result;

    // Claim this recipient before touching the engine. 'sent' means another driver
    // already finished it (reconcile, never re-send); 'deferred' parks the whole batch.
    const claim = await this.claimRecipientRow(pendingRow);
    if (claim === 'sent' && pendingRow) {
      if (BulkMessageService.isSentRowStatus(pendingRow.status)) {
        result.status = BatchMessageStatus.SENT;
        result.messageId = pendingRow.waMessageId ?? undefined;
        result.sentAt = pendingRow.sentAt ?? undefined;
        result.durationMs = pendingRow.sendDurationMs ?? undefined;
        result.attempts = Math.max(result.attempts ?? 0, pendingRow.sendAttempts ?? 0);
        batch.progress.sent++;
        batch.progress.pending--;
      } else {
        result.status = BatchMessageStatus.FAILED;
        result.error = { code: pendingRow.errorCode ?? 'SEND_FAILED', message: pendingRow.lastError ?? 'Send failed' };
        result.attempts = Math.max(result.attempts ?? 0, pendingRow.sendAttempts ?? 0);
        batch.progress.failed++;
        batch.progress.pending--;
      }
      return this.persistRecipientProgress(batch, state, i);
    }
    if (claim === 'deferred') {
      state.deferredToOtherDriver = true;
      return false;
    }

    // Hoisted so the failure hook below can report the exact (variable-applied / plugin-modified)
    // content that was attempted, even when applyVariables or the send throws.
    let content: BulkMessageContent = msg.content;
    // Set when the message:sending gate blocked this item, so the catch treats it as a moderation
    // decision (not a delivery failure) and skips message:failed — matching the single-send path,
    // where a block is a 400 with no failure hook.
    let blockedByPlugin = false;
    const maxAttempts = resolveMaxSendAttempts();
    try {
      // Apply template variables
      content = this.applyVariables(msg.content, msg.variables);

      // Pacing runs BEFORE the moderation gate, matching MessageService: a send policy forbids is not
      // offered to plugins at all. A refusal is a 429 that fails THIS item (honouring stopOnError),
      // not the batch — the allowance may free up, and a batch killed outright could not resume.
      await this.pacing.assertSendAllowed(batch.sessionId, msg.chatId);

      // Per-message moderation gate — the SAME message:sending hook single sends use, so a
      // compliance/moderation plugin sees bulk traffic too (bulk previously bypassed it entirely).
      // A block fails just THIS message (honouring stopOnError below); a plugin may also rewrite it.
      // The gate runs ONCE per recipient per drive (not per retry attempt): it is
      // stateful/side-effecting, and retries re-ask only the engine.
      const gate = await this.hookManager.execute(
        'message:sending',
        { sessionId: batch.sessionId, input: content, type: msg.type },
        { sessionId: batch.sessionId, source: 'BulkMessageService' },
      );
      if (!gate.continue) {
        blockedByPlugin = true;
        throw new BadRequestException('Message sending blocked by plugin');
      }
      content = (gate.data as { input: BulkMessageContent }).input;

      // Re-validate the ACTUAL outbound payload against the media cap: template variables and a
      // gate rewrite can grow base64 media past the cap createBatch verified on the raw input.
      this.assertContentMediaWithinCap(content);

      // Fonnte-style "Typing": ALWAYS show the indicator before each send (anti-ban — no off
      // switch; a stored simulateTyping:false on an older batch is ignored). Never for polls —
      // a poll has no typing affordance. Media without a caption still types briefly (500ms
      // floor). The 0.5–3s pause sits inside the >=10s inter-message delay, so it does not
      // materially slow the batch. Best-effort via MessageService, the single-send path.
      if (msg.type !== 'poll') {
        const typingText =
          msg.type === 'text' ? content.text : msg.type === 'buttons' ? content.buttons?.body : content.caption;
        await this.messageService.emitTypingPresence(engine, msg.chatId, typingDurationMs(typingText?.length ?? 0));
      }

      // Engine attempts with bounded retry. The engine call is bracketed on its own so the
      // pacing breaker hears exactly what the single-send path feeds it: recordSendFailure
      // only when the ENGINE was asked and refused, recordSendSuccess the moment it accepts.
      let messageResult: MessageResult | undefined;
      let lastEngineError: unknown;
      while ((result.attempts ?? 0) < maxAttempts) {
        result.attempts = (result.attempts ?? 0) + 1;
        batch.progress.attempts = (batch.progress.attempts ?? 0) + 1;
        if (pendingRow) pendingRow.sendAttempts = result.attempts;
        const attemptStartedAt = Date.now();
        try {
          messageResult = await this.sendMessage(engine, msg.chatId, msg.type, content);
          result.durationMs = Date.now() - attemptStartedAt;
          break;
        } catch (engineError) {
          lastEngineError = engineError;
          if (countsTowardSendBreaker(engineError)) {
            this.pacing.recordSendFailure(batch.sessionId);
          }
          const classification = classifySendError(engineError);
          if (!classification.transient || (result.attempts ?? 0) >= maxAttempts) break;
          const backoff = retryBackoffMs(result.attempts ?? 1);
          this.logger.debug(
            `Batch ${batch.batchId}: transient failure for ${msg.chatId} (attempt ${result.attempts}/${maxAttempts}, ${classification.code}); retrying in ${backoff}ms`,
          );
          if (backoff > 0) await this.sleep(backoff);
          if (!this.processingBatches.get(batch.id)) break;
        }
      }
      if (!messageResult) {
        throw lastEngineError instanceof Error ? lastEngineError : new Error('Send failed');
      }
      this.pacing.recordSendSuccess(batch.sessionId);

      result.status = BatchMessageStatus.SENT;
      result.messageId = messageResult.id;
      result.sentAt = new Date();
      batch.progress.sent++;
      batch.progress.pending--;

      // Transition the pending row to SENT (waMessageId + timestamp + latency). Reuses the
      // single-send funnel, so the index/emission reconcile and the own-send-echo merge
      // apply to bulk rows too. Best-effort: a persist fault must never flip a message
      // that actually went out to FAILED.
      if (pendingRow) {
        pendingRow.sendDurationMs = result.durationMs ?? null;
        await this.messageService.persistSentState(pendingRow, messageResult).catch(() => undefined);
      }

      this.logger.debug(`Batch ${batch.batchId}: Sent message ${i + 1}/${batch.messages.length} to ${msg.chatId}`);
    } catch (error) {
      result.status = BatchMessageStatus.FAILED;
      // Sanitize: an SSRF block names an internal address — never store/return/log it verbatim.
      const sanitized = sanitizeBatchError(error);
      result.error = sanitized;
      batch.progress.failed++;
      batch.progress.pending--;

      // Land the pre-persisted pending row on FAILED with the failure code/text recorded
      // (the observability breakdown and a later resume both read it). Best-effort: a
      // failed row write must never mask the failure already reported to hooks below.
      if (pendingRow) {
        await this.failPendingRow(batch.sessionId, pendingRow, sanitized);
      }

      // Fire message:failed so alerting/analytics plugins observe bulk failures too — but
      // NOT for a plugin gate-block (a moderation decision) nor a pacing refusal (a policy
      // 429, thrown before the engine was asked): neither is a delivery failure.
      if (!blockedByPlugin && !isPacingLimitedError(error)) {
        await this.hookManager.execute(
          'message:failed',
          { sessionId: batch.sessionId, error: sanitized.message, input: content, type: msg.type },
          { sessionId: batch.sessionId, source: 'BulkMessageService' },
        );
      }

      this.logger.warn(`Batch ${batch.batchId}: Failed message ${i + 1} to ${msg.chatId}: ${sanitized.message}`);

      if (batch.options.stopOnError) {
        batch.status = BatchStatus.FAILED;
        state.stoppedOnError = true;
        await this.persistRecipientProgress(batch, state, i);
        return false;
      }
    }

    const more = await this.persistRecipientProgress(batch, state, i);
    if (!more) return false;

    // Delay before the next not-yet-final message. The split-window extra spreads the batch
    // across its schedule window on top of the normal pacing delay.
    const hasRemaining = results.some((r, idx) => idx > i && r.status === BatchMessageStatus.PENDING);
    if (hasRemaining && this.processingBatches.get(batch.id)) {
      const windowMs = (batch.scheduleWindowMinutes ?? batch.options?.scheduleWindowMinutes ?? 0) * 60_000;
      const delay =
        this.calculateDelay(batch.options) + splitWindowExtraDelayMs(i + 1, batch.messages.length, windowMs);
      await this.sleep(delay);
    }
    return true;
  }

  /**
   * Persist progress after ONE recipient (the durable-queue checkpoint), guarded by the
   * driver claim token + not-CANCELLED so a cancel or a takeover that committed first is
   * never clobbered. Also refreshes the claim heartbeat. False = stop the loop.
   */
  private async persistRecipientProgress(batch: MessageBatch, state: BatchExecutionState, i: number): Promise<boolean> {
    batch.currentIndex = i + 1;
    batch.results = state.results;
    const saved = await this.batchRepository.update(
      { id: batch.id, status: Not(BatchStatus.CANCELLED), claimToken: state.claimToken },
      {
        progress: batch.progress,
        results: state.results,
        currentIndex: batch.currentIndex,
        claimedAt: new Date(),
      },
    );
    if (!saved.affected) {
      // Either a cancel won, or another driver took the seat over after our claim went
      // stale. Distinguish by re-reading: CANCELLED stops as cancelled; anything else
      // defers to the new driver.
      const fresh = await this.batchRepository
        .findOne({ where: { id: batch.id }, select: { status: true } })
        .catch(() => null);
      if (fresh?.status === BatchStatus.CANCELLED) {
        state.cancelledByDb = true;
        this.logger.log(`Batch ${batch.batchId} cancelled (DB) at index ${i}`);
      } else {
        state.deferredToOtherDriver = true;
        this.logger.log(`Batch ${batch.batchId} lost its driver claim at index ${i}; deferring`);
      }
      return false;
    }
    return true;
  }

  private async finalizeBatch(batch: MessageBatch, state: BatchExecutionState): Promise<void> {
    const { results } = state;
    // Final update. `batch` still holds the in-memory PROCESSING status from the start, so the
    // terminal status is re-derived from the cancellation signals (DB + in-memory flag) rather than
    // saved blindly. The re-read below narrows the race window so the reconciled counters stay
    // consistent in the common case; the guarded write after it closes what remains.
    if (!state.cancelledByDb) {
      const fresh = await this.batchRepository.findOne({ where: { id: batch.id }, select: { status: true } });
      if (fresh?.status === BatchStatus.CANCELLED) {
        state.cancelledByDb = true;
      }
    }
    const cancelled = state.cancelledByDb || !this.processingBatches.get(batch.id);
    batch.status = resolveFinalBatchStatus(cancelled, state.stoppedOnError, batch.progress);
    if (cancelled) {
      // Reconcile the counters the same way cancelBatch does, so the persisted state is consistent.
      batch.progress.cancelled = batch.progress.pending;
      batch.progress.pending = 0;
    }
    batch.completedAt = new Date();
    batch.results = results;
    batch.claimToken = null;
    batch.claimedAt = null;
    // The batch is terminal now (never resumed), so drop the base64 media payloads before persisting —
    // otherwise the message_batches row retains multi-MB media forever. Intermediate (cadence) saves
    // above keep the payload so a batch interrupted mid-run can still resume from currentIndex.
    this.stripBatchMediaPayloads(batch.messages);
    if (batch.status === BatchStatus.CANCELLED) {
      // Persisting CANCELLED can never resurrect a finished batch — save the reconciled counters
      // over cancelBatch's own (possibly earlier, staler) write.
      await this.batchRepository.save(batch);
    } else {
      // A cancel may have committed after the re-read above; the guard IN the UPDATE makes this
      // terminal write unable to flip a CANCELLED batch back to COMPLETED/FAILED. Zero affected
      // rows means the cancel won the final race — the batch stays exactly as cancelBatch left it.
      const finalized = await this.batchRepository.update({ id: batch.id, status: Not(BatchStatus.CANCELLED) }, {
        status: batch.status,
        progress: batch.progress,
        results,
        currentIndex: batch.currentIndex,
        completedAt: batch.completedAt,
        messages: batch.messages,
        claimToken: null,
        claimedAt: null,
      } as QueryDeepPartialEntity<MessageBatch>);
      if (!finalized.affected) {
        batch.status = BatchStatus.CANCELLED;
        this.logger.log(`Batch ${batch.batchId} was cancelled just before completion; keeping CANCELLED`);
      }
    }

    this.logger.log(`Batch ${batch.batchId} completed: ${batch.progress.sent} sent, ${batch.progress.failed} failed`);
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

  /**
   * Drop base64 payloads from a finished batch's stored message list. A completed/cancelled batch is
   * terminal (never resumed), so the (often multi-MB) base64 in `message_batches.messages` is dead
   * weight; the descriptive fields (mimetype/filename/caption/url) are kept.
   */
  private stripBatchMediaPayloads(messages: MessageBatch['messages']): void {
    for (const m of messages ?? []) {
      for (const key of ['image', 'video', 'audio', 'document']) {
        const media = m.content[key] as { base64?: unknown } | undefined;
        if (media && typeof media === 'object' && 'base64' in media) {
          delete media.base64;
        }
      }
    }
  }

  private applyVariables(content: BulkMessageContent, variables?: Record<string, string>): BulkMessageContent {
    if (!variables) return content;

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

    return processValue(content) as BulkMessageContent;
  }

  /**
   * Persist one batch message as PENDING before the engine is asked, mirroring the single-send flow so
   * it is visible in chat history ("pending → sent → delivered/read") while the batch runs. Best-effort:
   * a persistence fault must never block the send that follows — on failure the message still goes out
   * and is simply absent from history, exactly the old persist-after-send fallback. Returns the stored
   * row, which the post-send path transitions to SENT/FAILED, or undefined when it was not stored.
   */
  private async persistPendingMessage(
    sessionId: string,
    chatId: string,
    type: string,
    content: BulkMessageContent,
    batchId?: string,
    batchIndex?: number,
  ): Promise<Message | undefined> {
    try {
      return await this.messageService.saveOutgoingMessage(sessionId, {
        chatId,
        body: this.pendingBodyOf(type, content),
        type: this.persistTypeOf(type, content),
        metadata: this.bulkMessageMetadata(content),
        batchId,
        batchIndex,
      });
    } catch (error) {
      this.logger.warn(`Batch message persisted-as-pending failed: ${String(error)}`);
      return undefined;
    }
  }

  /** Stored history body: a poll keeps its question (like the single-send poll path). */
  private pendingBodyOf(type: string, content: BulkMessageContent): string {
    if (type === 'poll' && content.poll) return `📊 ${content.poll.name}`;
    if (type === 'buttons' && content.buttons) return content.buttons.body;
    return content.text ?? content.caption ?? '';
  }

  /** A bulk audio item flagged ptt is a voice note; store it in the 'voice' bucket like inbound PTT. */
  private persistTypeOf(type: string, content: BulkMessageContent): string {
    return type === 'audio' && content.audio?.ptt ? 'voice' : type;
  }

  private bulkMessageMetadata(content: BulkMessageContent): Record<string, unknown> | undefined {
    // A generated PDF has no payload until send time; record its identity without the bytes.
    if (content.pdf) {
      return {
        media: {
          mimetype: 'application/pdf',
          filename: content.pdf.filename || content.document?.filename || 'document.pdf',
        },
      };
    }
    const media = content.image ?? content.video ?? content.audio ?? content.document;
    if (!media) return undefined;
    return {
      media: {
        mimetype: media.mimetype,
        data: stripBase64DataUri(media.base64) || media.url,
        filename: media.filename,
      },
    };
  }

  private async sendMessage(
    engine: IWhatsAppEngine,
    chatId: string,
    type: string,
    content: BulkMessageContent,
  ): Promise<MessageResult> {
    switch (type) {
      case 'text':
        return engine.sendTextMessage(chatId, content.text || '');
      case 'poll': {
        if (!content.poll) {
          throw new Error('Poll content (content.poll) is required for poll messages');
        }
        return engine.sendPollMessage(chatId, {
          name: content.poll.name,
          options: content.poll.choices,
          allowMultipleAnswers: content.poll.multipleSelect === true,
        });
      }
      case 'buttons': {
        if (!content.buttons) {
          throw new Error('Buttons content (content.buttons) is required for buttons messages');
        }
        if (!engine.sendButtonsMessage) {
          throw new Error('Buttons messages are only supported on the Baileys engine');
        }
        return engine.sendButtonsMessage(chatId, {
          body: content.buttons.body,
          footer: content.buttons.footer,
          buttons: content.buttons.buttons,
        });
      }
      case 'image':
        return engine.sendImageMessage(chatId, {
          mimetype: content.image?.mimetype || 'image/jpeg',
          data: stripBase64DataUri(content.image?.base64) || content.image?.url || '',
          caption: content.caption,
        });
      case 'video':
        return engine.sendVideoMessage(chatId, {
          mimetype: content.video?.mimetype || 'video/mp4',
          data: stripBase64DataUri(content.video?.base64) || content.video?.url || '',
          caption: content.caption,
        });
      case 'audio':
        return engine.sendAudioMessage(chatId, {
          mimetype: content.audio?.mimetype || (content.audio?.ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg'),
          data: stripBase64DataUri(content.audio?.base64) || content.audio?.url || '',
          ptt: content.audio?.ptt,
        });
      case 'document': {
        // Fonnte ImakePDF: render the (already variable-substituted) text into a PDF in
        // memory and send it as the document payload.
        if (content.pdf) {
          const pdf = await renderTextPdf(content.pdf.text ?? '');
          return engine.sendDocumentMessage(chatId, {
            mimetype: 'application/pdf',
            data: pdf.toString('base64'),
            filename: content.pdf.filename || content.document?.filename || 'document.pdf',
            caption: content.caption,
          });
        }
        return engine.sendDocumentMessage(chatId, {
          mimetype: content.document?.mimetype || 'application/octet-stream',
          data: stripBase64DataUri(content.document?.base64) || content.document?.url || '',
          filename: content.document?.filename,
          caption: content.caption,
        });
      }
      default:
        return Promise.reject(new Error(`Unsupported message type: ${type}`));
    }
  }

  private calculateDelay(options: BatchDelayOptions): number {
    return computeMessageDelay(options);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
