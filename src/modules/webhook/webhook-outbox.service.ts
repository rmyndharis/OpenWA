import { writeAfterRestore } from '../../database/postgres-restore-lock';
import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { And, EntityManager, In, IsNull, LessThan, Not, QueryDeepPartialEntity, Raw, Repository } from 'typeorm';
import { WebhookOutboxEvent, WebhookOutboxState } from './entities/webhook-outbox-event.entity';
import type { MessageEngineRef } from '../message/entities/message.entity';
import { messageIdWithoutChat } from '../../engine/identity/wa-id';
import { createLogger } from '../../common/services/logger.service';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';
import { pruneInBatches } from '../../common/utils/batched-prune';
import { MAX_RETENTION_DAYS, resolveSignedIntEnv } from '../../common/utils/env-int';
import { RECOVERY_MAX_BYTES } from '../../common/utils/recovery-queue';
import { RecoveryJournal } from '../../common/utils/recovery-journal';
import { startGuardedInterval } from '../../common/utils/guarded-interval';
import { isTransientDbError, isUniqueViolation } from '../../common/utils/db-errors';
import { warmFind, warmQuery } from '../../database/off-thread-reads';

const DEFAULT_OUTBOX_RETENTION_DAYS = 7;
const DEFAULT_OUTBOX_PRUNE_MAX_ROWS = 100_000;
/**
 * Delay before the next prune pass when one stopped at its cap. Without it an installation that settles more
 * than one pass's worth of rows a day never catches up, and the table grows without bound.
 */
const CAPPED_PRUNE_FOLLOW_UP_MS = 60_000;
/** Upper bound on waiting for an active outbox prune pass during shutdown. */
const OUTBOX_PRUNE_SHUTDOWN_WAIT_MS = SHUTDOWN_MAINTENANCE_WAIT_MS;
export const DAILY_OUTBOX_PRUNE_JITTER_MS = 60 * 60 * 1000;
/**
 * Maximum outbox rows inserted per statement: 10 bound parameters per row yields at most 900
 * variables per query, safely below SQLite's 999 bind limit and PostgreSQL's 65535 limit.
 */
export const OUTBOX_OPEN_BATCH_CHUNK_SIZE = 90;

/** Delivery keys per engine-report lookup: each adds a term to one condition, which SQLite nests at most 1000 deep. */
const ENGINE_REF_LOOKUP_CHUNK = 400;

/**
 * How long a stranded delivery whose stored payload cannot be read is left out of the page reads, as the ingress sweep
 * does with its own. Held in memory: the row is not touched, and it is read again after the wait or a restart.
 */
export const OUTBOX_UNREADABLE_RETRY_MS = 60 * 60 * 1000;
const UNREADABLE_MAX = 1000;

/** What a replay needs to redispatch one delivery without deriving a new idempotency key. */
export interface ReplayableDelivery {
  id: string;
  webhookId: string;
  sessionId: string;
  event: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  attempts: number;
  deliveryId?: string;
  state?: WebhookOutboxState | null;
}

/** Input shape for opening a pending outbox row before delivery starts. */
export type OutboxOpenRow = Omit<ReplayableDelivery, 'id' | 'attempts'> & {
  deliveryId: string;
  /** What the engine reported of the message a delivery carries, when a handler filed it elsewhere (see the entity). */
  engineRef?: MessageEngineRef | null;
};

/** Whether the webhook of a delivery still takes a copy of the message once a change rewrote it (its filters). */
export type MessageCopyFilter = (
  delivery: { webhookId: string; event: string },
  payload: Record<string, unknown>,
) => boolean | Promise<boolean>;

/**
 * Whether a copy of a message (an outbox payload, a kept failure payload) takes a change: judged by its payload, or by
 * `engineRef`, what the engine reported of the message, when a handler filed it elsewhere.
 */
export type MessageCopyPredicate = (
  payload: Record<string, unknown>,
  engineRef?: MessageEngineRef | null,
) => boolean | Promise<boolean>;

/** States in which a row still holds a copy that can be delivered: before dispatch, or owned by a queued job. */
const OPEN_STATES: WebhookOutboxState[] = ['pending', 'queued'];

/** The events whose deliveries carry a message, keyed `msg_<session>_<message id>_<webhook>`. */
export const MESSAGE_DELIVERY_EVENTS = ['message.received', 'message.sent'];

/**
 * The delivery keys of one message: a LIKE pattern (escaped, used with `ESCAPE '\'`) and the exact key of each
 * webhook's delivery, which the pattern alone cannot give, as another message id may start with this one.
 */
export function messageDeliveryKeys(
  sessionId: string,
  waMessageId: string,
): { pattern: string; keyFor: (webhookId: string) => string } {
  const prefix = `msg_${sessionId}_${waMessageId}_`;
  return { pattern: `${prefix.replace(/[\\%_]/g, ch => `\\${ch}`)}%`, keyFor: webhookId => `${prefix}${webhookId}` };
}

/**
 * The delivery key of a message less its webhook (see messageDeliveryKeys) as a change holds it: without the person's
 * chat its id names, which moves from the phone number to the lid, so a change finds the deliveries under either id.
 * The copies of a list message share it and wait together.
 */
const heldKey = (key: string): string =>
  key.replace(/^(msg_[^_]*_)(.*)_$/, (_key, head: string, id: string) => `${head}${messageIdWithoutChat(id)}_`);

/**
 * The keys of a message's message.edited deliveries, one per edit occurrence (`edit_<session>_<id><occurrence>` per
 * webhook): a LIKE pattern (escaped, used with `ESCAPE '\'`). Another message's id can start with this one, so a copy
 * is the message's only where its payload names it in `messageId`.
 */
export function messageEditKeys(sessionId: string, waMessageId: string): string {
  return `${`edit_${sessionId}_${waMessageId}`.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
}

/** What a kept change of a message holds of its deliveries: all of them once a revoke is kept, else its own copies. */
export type MessageHold = 'revoke' | 'copies';

/**
 * Copies with content this node keeps of deliveries whose outbox rows could not be written, and the bytes they may hold
 * in all; past either, the oldest let their content go and keep what names their message, those no change landed on
 * first. A bound never undoes a change that landed: a withdrawn copy is outside every bound and stays until its
 * delivery ends, a redacted one goes to withdrawn, and a rewritten one is a logged lost rewrite.
 */
const UNWRITTEN_COPIES_MAX = 10_000;
const UNWRITTEN_COPIES_MAX_BYTES = RECOVERY_MAX_BYTES;
/**
 * The bytes the copies that let their content go, with no change landed on them, may hold: about 35,000 to 70,000 of
 * typical messages. Past it the oldest is dropped: a message's or an edit event's to a mark of its message (see
 * UnwrittenCopy.lost), as a change of the message can no longer reach its content, so its delivery is stopped and
 * recorded as failed rather than sent; another event's entirely, its delivery sending what it holds.
 */
const UNWRITTEN_SHED_MAX_BYTES = 16 * 1024 * 1024;
/** Why a delivery whose copy a bound dropped (see UnwrittenCopy.lost) was stopped, as its failure row records it. */
export const LOST_COPY_ERROR =
  'Not sent: its kept copy was dropped while the database could not answer, so a change of its message could not reach it';

/** The fields of a delivery's data that name its message: all a copy keeps once its content is let go. */
const MESSAGE_IDENTITY_FIELDS = ['id', 'messageId', 'chatId', 'fromMe', 'author', 'sender'];

/** What a delivery whose outbox row could not be written holds now, kept in memory for its later steps. */
interface UnwrittenCopy {
  sessionId: string;
  event: string;
  /** Null once the message was taken back or the webhook's filters no longer take it. */
  data: Record<string, unknown> | null;
  engineRef: MessageEngineRef | null;
  bytes: number;
  /**
   * Set once a bound let the content go: `data` keeps only what names the message. The delivery then sends what it
   * holds, unless a revoke or a delete reaches it and withdraws it; an edit that reaches it is a lost rewrite.
   */
  shed?: true;
  /** The change that landed on the content: a delete through the API (kept once it landed), else an edit. */
  changed?: 'redact' | 'rewrite';
  /** The job its delivery was queued as: the copy is journaled while it is, as the job outlives the process. */
  queued?: string;
  /** The message it carries, kept from the start: a withdrawn copy names none any more. */
  messageId?: string;
  /**
   * Set once the bound of the copies with no content dropped the copy of a message or an edit event (`data` is then
   * null): its delivery is stopped and recorded as failed, never sent with content no change can reach. `taken` once a
   * change of its message came after: the failure row keeps none of the delivery's data.
   */
  lost?: 'kept' | 'taken';
}

/** What the journal keeps of a copy of a queued delivery. */
interface JournaledCopy {
  s: string;
  e: string;
  d: Record<string, unknown> | null;
  r: MessageEngineRef | null;
  h?: true;
  c?: 'redact' | 'rewrite';
  q: string;
  m?: string;
  l?: 'kept' | 'taken';
}

/** The message a delivery's data carries: an edit event names it in `messageId`, a message delivery in `id`. */
const messageIdOf = (event: string, data: Record<string, unknown> | null | undefined): string | undefined => {
  const id = MESSAGE_CHANGE_EVENTS.includes(event) ? data?.messageId : data?.id;
  return typeof id === 'string' && id ? id : undefined;
};

/** Told what a copy kept for a queued delivery holds after a change, or that a bound dropped it (see UnwrittenCopy.lost). */
export type QueuedCopyListener = (
  deliveryId: string,
  data: Record<string, unknown> | null,
  lost?: 'kept' | 'taken',
) => void;

/** The key of a copy: its webhook, its delivery key and its event (Note-to-Self announces two events under one key). */
const unwrittenKey = (webhookId: string, idempotencyKey: string, event: string): string =>
  `${webhookId}\u0000${idempotencyKey}\u0000${event}`;

const splitUnwrittenKey = (key: string): [string, string, string] => {
  const [webhookId, idempotencyKey, event] = key.split('\u0000');
  return [webhookId, idempotencyKey, event];
};

const copyBytes = (key: string, copy: UnwrittenCopy): number =>
  key.length + copy.event.length + JSON.stringify(copy.data).length + JSON.stringify(copy.engineRef).length;

/** Events that carry a change of a message (an edit), which name it in `messageId` and are withdrawn with it. */
export const MESSAGE_CHANGE_EVENTS = ['message.edited'];

/** A message's delivery data once it was deleted through the API: the placeholder, without its content. */
export function redactedMessagePayload(payload: Record<string, unknown>): Record<string, unknown> {
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const {
    media,
    quotedMessage,
    call,
    buttons,
    button,
    location,
    order,
    product,
    poll,
    mentionedIds,
    isForwarded,
    forwardingScore,
    adReferral,
    isAiGenerated,
    ordinaryImageEligible,
    edited,
    ...kept
  } = payload;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  return { ...kept, body: '', type: 'revoked' };
}

/** A message's delivery data once its sender edited it; a deleted message's placeholder takes no edit. */
export function editedMessagePayload(payload: Record<string, unknown>, body: string): Record<string, unknown> {
  if (payload.type === 'revoked') return payload;
  const result: Record<string, unknown> = { ...payload, body, edited: true };
  delete result.ordinaryImageEligible;
  return result;
}

/** What a change of a message does to a copy of it: an engine revoke drops it, a delete redacts it, an edit rewrites it. */
export type MessageCopyChange = { kind: 'close' } | { kind: 'redact' } | { kind: 'rewrite'; body: string };

/** A copy of a message's delivery data as `change` leaves it; null once it is dropped. */
export function changedMessagePayload(
  payload: Record<string, unknown>,
  change: MessageCopyChange,
): Record<string, unknown> | null {
  if (change.kind === 'close') return null;
  return change.kind === 'redact' ? redactedMessagePayload(payload) : editedMessagePayload(payload, change.body);
}

/**
 * Row lifecycle for the outbound delivery record.
 *
 * Every write here is best-effort and swallowed: fan-out is fire-and-forget from the projector, so
 * a repository failure must not turn into an unhandled rejection or stop a delivery that would
 * otherwise succeed. Losing the record degrades to the behaviour that existed before it.
 */
@Injectable()
export class WebhookOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('WebhookOutboxService');
  private stopPruneInterval?: () => void;
  private pruneFollowUp?: ReturnType<typeof setTimeout>;
  private readonly pruneMaxRows = DEFAULT_OUTBOX_PRUNE_MAX_ROWS;
  private readonly inFlightPrunes = new Set<Promise<unknown>>();
  private stopped = false;
  // Row id to the time it may be read again, for rows whose stored payload could not be read.
  private readonly unreadableUntil = new Map<string, number>();

  // The delivery key (see heldKey) of each message with a change kept on this node that touches its copies, and whether
  // a revoke is among them.
  private readonly heldMessages = new Map<string, MessageHold>();
  // By webhook, key and event, the deliveries whose outbox rows could not be written: their copy, which a change of the
  // message reaches as it reaches a row, read by their later attempts (direct or queued) and their failure record.
  private readonly unwritten = new Map<string, UnwrittenCopy>();
  // The keys of those copies, each in the order it came to its state: with content no change landed on, with content a
  // change rewrote or redacted, and let go to what names the message; the bytes of the first two, and of the third.
  // A withdrawn copy is in none.
  private readonly unwrittenFresh = new Set<string>();
  private readonly unwrittenChanged = new Set<string>();
  private contentBytes = 0;
  private readonly unwrittenShed = new Set<string>();
  private shedBytes = 0;
  // The jobs of the queued copies by session and message, each with whether it is an edit event's.
  private readonly queuedByMessage = new Map<string, Map<string, boolean>>();

  constructor(
    @InjectRepository(WebhookOutboxEvent, 'data')
    private readonly outbox: Repository<WebhookOutboxEvent>,
    @Optional()
    private readonly journal?: RecoveryJournal,
  ) {
    // The copies of queued deliveries the last process kept come back before any worker reads one.
    if (!journal) return;
    journal.snapshot('copy', () => this.journaledCopies());
    for (const [key, value] of journal.take('copy')) if (!this.restoreCopy(key, value)) journal.del('copy', key);
    this.boundUnwritten();
  }

  private restoreCopy(journaled: string, value: unknown): boolean {
    const v = value as Partial<JournaledCopy> | null;
    if (typeof v?.s !== 'string' || typeof v.e !== 'string' || typeof v.q !== 'string' || typeof v.d !== 'object') {
      return false;
    }
    // Keyed by its event too: one an earlier build journaled under its webhook and key alone is journaled again.
    const [webhookId, idempotencyKey] = splitUnwrittenKey(journaled);
    const key = unwrittenKey(webhookId, idempotencyKey, v.e);
    const copy: UnwrittenCopy = {
      sessionId: v.s,
      event: v.e,
      data: v.d,
      engineRef: v.r ?? null,
      bytes: 0,
      ...(v.h ? { shed: true as const } : {}),
      ...(v.c === 'redact' || v.c === 'rewrite' ? { changed: v.c } : {}),
      queued: v.q,
      messageId: typeof v.m === 'string' ? v.m : messageIdOf(v.e, v.d),
      ...(v.l === 'kept' || v.l === 'taken' ? { lost: v.l } : {}),
    };
    copy.bytes = copyBytes(key, copy);
    this.unwritten.set(key, copy);
    this.unwrittenSet(copy)?.add(key);
    this.countUnwritten(copy, copy.bytes);
    this.indexQueued(copy, true);
    if (key !== journaled) {
      this.journal?.del('copy', journaled);
      this.journalCopy(key, copy);
    }
    return true;
  }

  /** Keep the index of queued copies by message (see queuedCopiesOf) as a copy is queued or let go. */
  private indexQueued(copy: UnwrittenCopy, add: boolean): void {
    if (copy.queued === undefined || copy.messageId === undefined) return;
    const message = `${copy.sessionId}\u0000${messageIdWithoutChat(copy.messageId)}`;
    const jobs = this.queuedByMessage.get(message) ?? new Map<string, boolean>();
    if (add) jobs.set(copy.queued, MESSAGE_CHANGE_EVENTS.includes(copy.event));
    else jobs.delete(copy.queued);
    if (jobs.size) this.queuedByMessage.set(message, jobs);
    else this.queuedByMessage.delete(message);
  }

  private *journaledCopies(): Iterable<[string, JournaledCopy]> {
    for (const [key, copy] of this.unwritten) if (copy.queued !== undefined) yield [key, this.journalEntry(copy)];
  }

  private journalEntry(copy: UnwrittenCopy): JournaledCopy {
    const { sessionId: s, event: e, data: d, engineRef: r, shed: h, changed: c, queued, messageId: m, lost: l } = copy;
    return { s, e, d, r, h, c, q: queued!, m, l };
  }

  /** Keep what a copy of a queued delivery holds now in the journal. */
  private journalCopy(key: string, copy: UnwrittenCopy): void {
    if (this.journal && copy.queued !== undefined) this.journal.put('copy', key, this.journalEntry(copy));
  }

  /**
   * A change that withdraws or rewrites the message's copies is kept on this node until the database answers (`held`),
   * or no longer is. Until it is written, none of the message's deliveries goes out from this node with the copy its
   * outbox row holds: the sweep replays none, a first attempt or a direct retry waits, and so does a queued job, spending
   * no attempt.
   */
  holdMessage(sessionId: string, waMessageId: string, held: MessageHold | false): void {
    const key = heldKey(messageDeliveryKeys(sessionId, waMessageId).keyFor(''));
    if (held) this.heldMessages.set(key, held);
    else this.heldMessages.delete(key);
  }

  /**
   * True while a change kept on this node may still withdraw or rewrite this delivery (holdMessage): a delivery of the
   * message its key names, or, while a revoke of it is kept, an edit event of it, named by the payload's messageId. An
   * edit kept leaves the edit events alone: each is its own occurrence.
   */
  isMessageHeld(
    idempotencyKey: string,
    webhookId: string,
    delivery?: { sessionId: string; event: string; data?: Record<string, unknown> | null },
  ): boolean {
    if (this.heldMessages.size === 0) return false;
    if (
      idempotencyKey.endsWith(`_${webhookId}`) &&
      this.heldMessages.has(heldKey(idempotencyKey.slice(0, -webhookId.length)))
    ) {
      return true;
    }
    const messageId = delivery && MESSAGE_CHANGE_EVENTS.includes(delivery.event) ? delivery.data?.messageId : undefined;
    return typeof messageId === 'string' && this.messageHold(delivery!.sessionId, messageId) === 'revoke';
  }

  /**
   * Prune settled rows daily, so the record of every delivery this gateway ever made does not
   * become the largest table in the database.
   *
   * Deliberately NOT tied to the delivery-failure retention switch: a settled row carries no
   * payload and no audit value (the failure table is the record that matters), so letting an
   * operator opt into unbounded growth here buys nothing. A non-positive value falls back to the
   * default with a warning, the same call the ingress dedup log makes.
   *
   * Only SETTLED rows are pruned. A 'pending' row is a delivery that can still be replayed, and
   * deleting one on age would discard the very thing this table exists to protect.
   */
  onModuleInit(): void {
    let days = resolveSignedIntEnv(process.env.WEBHOOK_OUTBOX_RETENTION_DAYS, DEFAULT_OUTBOX_RETENTION_DAYS);
    if (days <= 0) {
      this.logger.warn(
        `WEBHOOK_OUTBOX_RETENTION_DAYS=${String(process.env.WEBHOOK_OUTBOX_RETENTION_DAYS)} would let the ` +
          `outbound delivery record grow without bound; falling back to ${DEFAULT_OUTBOX_RETENTION_DAYS} days`,
      );
      days = DEFAULT_OUTBOX_RETENTION_DAYS;
    } else if (days > MAX_RETENTION_DAYS) {
      days = MAX_RETENTION_DAYS;
    }
    const onError = (err: unknown): void => this.logger.error('Outbound delivery record prune failed', String(err));
    const run = async (): Promise<void> => {
      const n = await this.pruneSettled(days);
      if (n > 0) this.logger.log(`Pruned ${n} settled outbound delivery record(s) older than ${days} day(s)`);
      if (n >= this.pruneMaxRows && !this.stopped) {
        this.logger.warn('Outbound delivery record prune hit its cap; expired rows remain, running again shortly', {
          action: 'webhook_outbox_prune_capped',
        });
        clearTimeout(this.pruneFollowUp);
        this.pruneFollowUp = setTimeout(() => void run().catch(onError), CAPPED_PRUNE_FOLLOW_UP_MS);
        this.pruneFollowUp.unref?.();
      }
    };
    const jitterMs = Math.floor(Math.random() * DAILY_OUTBOX_PRUNE_JITTER_MS);
    this.stopPruneInterval = startGuardedInterval(run, 24 * 60 * 60 * 1000 + jitterMs, onError);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.stopPruneInterval?.();
    this.stopPruneInterval = undefined;
    clearTimeout(this.pruneFollowUp);
    if (this.inFlightPrunes.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all([...this.inFlightPrunes]),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, OUTBOX_PRUNE_SHUTDOWN_WAIT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Delete settled rows (indexed) and bounded legacy null-state rows older than the window. Returns the number removed.
   * A call while a pass is running returns 0: the follow-up of a capped pass and the daily one never run at once.
   */
  async pruneSettled(olderThanDays: number, maxRows = this.pruneMaxRows): Promise<number> {
    if (this.stopped || maxRows <= 0 || this.inFlightPrunes.size > 0) return 0;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - olderThanDays);
    const task = (async (): Promise<number> => {
      const settled = { state: In(['dispatched', 'delivered', 'failed']), createdAt: LessThan(cutoff) };
      const settledDeleted = await pruneInBatches({
        repository: this.outbox,
        where: { ...settled, engineRef: IsNull() },
        payload: 'payload',
        maxRows,
        stopped: () => this.stopped,
      });
      let remaining = Math.max(0, maxRows - settledDeleted);
      if (remaining <= 0 || this.stopped) return settledDeleted;
      // The row of a message a handler filed elsewhere stays while a failed delivery keeps a copy of it: a change of the
      // message reaches that copy by what the row says the engine reported. Few rows have one, so only looked for then.
      const moved = { ...settled, engineRef: Not(IsNull()) };
      const hasMoved = typeof this.outbox.exists === 'function' && (await this.outbox.exists({ where: moved }));
      const failuresTable = this.qualifyTable('webhook_delivery_failures');
      const movedDeleted = hasMoved
        ? await pruneInBatches({
            repository: this.outbox,
            where: {
              ...moved,
              idempotencyKey: Raw(
                key =>
                  `NOT EXISTS (SELECT 1 FROM ${failuresTable} "kept" WHERE "kept"."idempotencyKey" = ${key} AND "kept"."payload" IS NOT NULL)`,
              ),
            },
            payload: 'payload',
            maxRows: remaining,
            stopped: () => this.stopped,
          })
        : 0;
      remaining -= movedDeleted;
      if (remaining <= 0 || this.stopped) return settledDeleted + movedDeleted;
      // Avoid a full empty-result find() pass on Postgres/SQLite when no legacy NULL-state rows exist.
      const hasLegacyNulls =
        typeof this.outbox.exists === 'function'
          ? await this.outbox.exists({ where: { state: IsNull(), createdAt: LessThan(cutoff) } })
          : true;
      if (!hasLegacyNulls || this.stopped) return settledDeleted + movedDeleted;
      const legacyDeleted = await pruneInBatches({
        repository: this.outbox,
        where: { state: IsNull(), createdAt: LessThan(cutoff) },
        payload: 'payload',
        maxRows: remaining,
        stopped: () => this.stopped,
      });
      return settledDeleted + movedDeleted + legacyDeleted;
    })();
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightPrunes.add(settled);
    void settled.finally(() => this.inFlightPrunes.delete(settled));
    return task;
  }

  /**
   * Record the delivery as pending, before anything durable owns it.
   *
   * A conflict on (webhookId, idempotencyKey) means this exact delivery is being replayed, so the
   * existing row is kept rather than duplicated: the stored key is what makes the retry
   * deduplicable at the receiver.
   */
  async open(row: OutboxOpenRow): Promise<void> {
    try {
      // A bare INSERT, not save(): save() wraps it in a transaction, and on SQLite's single shared
      // connection the rollback of the unique violation expected here would also discard any other
      // write made while it was open.
      await this.outbox.insert({
        webhookId: row.webhookId,
        sessionId: row.sessionId,
        event: row.event,
        idempotencyKey: row.idempotencyKey,
        deliveryId: row.deliveryId,
        payload: row.payload,
        engineRef: row.engineRef ?? null,
        state: 'pending',
        attempts: 0,
      } as QueryDeepPartialEntity<WebhookOutboxEvent>);
    } catch (error) {
      // A conflict means this exact delivery is already recorded, which is what a replay looks
      // like: keep the existing row rather than duplicating it.
      if (isUniqueViolation(error)) return;
      this.logger.warn(`Could not record outbound delivery ${row.deliveryId}: ${String(error)}`);
    }
  }

  /**
   * Record a batch of outbound deliveries as pending using conflict-ignoring inserts
   * (`ON CONFLICT DO NOTHING` / `INSERT OR IGNORE`) chunked to {@link OUTBOX_OPEN_BATCH_CHUNK_SIZE}
   * rows so duplicate `(webhookId, idempotencyKey)` entries never abort an enclosing PostgreSQL
   * transaction or trigger a SQLite shared-connection rollback, and large fan-out batches never
   * exceed SQL bind-parameter limits.
   *
   * When `manager` is provided, writes participate in the caller's transaction and non-conflict
   * errors propagate so the transaction rolls back atomically. Without `manager`, non-conflict
   * errors are logged and swallowed like `open()`, returning `null` so callers can distinguish
   * "standalone DB write failed (fail open)" from "all rows already existed (`[]`)".
   *
   * Returns the subset of input rows that were newly inserted, or `null` on a swallowed standalone
   * DB error.
   */
  async openBatch(rows: readonly OutboxOpenRow[], manager?: EntityManager): Promise<OutboxOpenRow[] | null> {
    if (rows.length === 0) return [];
    const execute = async (): Promise<OutboxOpenRow[]> => {
      const targetRepo = manager ? manager.getRepository(WebhookOutboxEvent) : this.outbox;
      if (!manager && typeof targetRepo.createQueryBuilder !== 'function') {
        await Promise.all(rows.map(row => this.open(row)));
        return [...rows];
      }
      const connection = manager?.connection ?? this.outbox.manager?.connection;
      const supportsReturning = connection?.driver?.isReturningSqlSupported?.('insert') === true;
      const inserted: OutboxOpenRow[] = [];

      for (let offset = 0; offset < rows.length; offset += OUTBOX_OPEN_BATCH_CHUNK_SIZE) {
        const chunk = rows.slice(offset, offset + OUTBOX_OPEN_BATCH_CHUNK_SIZE);
        const qb = manager ? manager.createQueryBuilder() : targetRepo.createQueryBuilder();
        if (supportsReturning) {
          const result = await qb
            .insert()
            .into(WebhookOutboxEvent)
            .values(
              chunk.map(row => ({
                webhookId: row.webhookId,
                sessionId: row.sessionId,
                event: row.event,
                idempotencyKey: row.idempotencyKey,
                deliveryId: row.deliveryId,
                payload: row.payload,
                engineRef: row.engineRef ?? null,
                state: 'pending' as const,
                attempts: 0,
              })) as QueryDeepPartialEntity<WebhookOutboxEvent>[],
            )
            .orIgnore()
            .returning(['webhookId', 'idempotencyKey'])
            .updateEntity(false)
            .execute();
          const insertedKeys = new Set(
            (Array.isArray(result.raw)
              ? (result.raw as Array<{ webhookId?: string; idempotencyKey?: string }>)
              : []
            ).map(r => `${r.webhookId ?? ''}\u0000${r.idempotencyKey ?? ''}`),
          );
          for (const row of chunk) {
            const key = `${row.webhookId}\u0000${row.idempotencyKey}`;
            if (!insertedKeys.has(key)) continue;
            insertedKeys.delete(key);
            inserted.push(row);
          }
          continue;
        }
        const tagged = chunk.map(row => ({ id: randomUUID(), row }));
        await qb
          .insert()
          .into(WebhookOutboxEvent)
          .values(
            tagged.map(({ id, row }) => ({
              id,
              webhookId: row.webhookId,
              sessionId: row.sessionId,
              event: row.event,
              idempotencyKey: row.idempotencyKey,
              deliveryId: row.deliveryId,
              payload: row.payload,
              engineRef: row.engineRef ?? null,
              state: 'pending' as const,
              attempts: 0,
            })) as QueryDeepPartialEntity<WebhookOutboxEvent>[],
          )
          .orIgnore()
          .updateEntity(false)
          .execute();
        if (typeof targetRepo.find !== 'function') {
          inserted.push(...chunk);
          continue;
        }
        const present = await targetRepo.find({
          select: { id: true },
          where: { id: In(tagged.map(t => t.id)) },
        });
        const insertedIds = new Set(present.map(r => r.id));
        for (const entry of tagged) {
          if (insertedIds.has(entry.id)) inserted.push(entry.row);
        }
      }
      return inserted;
    };

    if (manager) {
      return execute();
    }
    try {
      return await execute();
    } catch (error) {
      this.logger.warn(`Could not record ${rows.length} outbound delivery record(s): ${String(error)}`);
      return null;
    }
  }

  /**
   * Return the subset of `rows` (message-delivery events only) whose `(webhookId, idempotencyKey)`
   * is already held in the outbox by a different event (for example, `message.received` already owns
   * the row when `message.sent` arrives for a Note-to-Self message).
   *
   * When `manager` is provided, lookup errors propagate inside the caller's transaction; standalone
   * lookups log and return `[]` so fail-open dispatch continues.
   */
  async findCrossEventConflicts(rows: readonly OutboxOpenRow[], manager?: EntityManager): Promise<OutboxOpenRow[]> {
    const candidates = rows.filter(row => MESSAGE_DELIVERY_EVENTS.includes(row.event));
    if (candidates.length === 0) return [];
    const targetRepo = manager ? manager.getRepository(WebhookOutboxEvent) : this.outbox;
    if (typeof targetRepo.find !== 'function') return [];

    const lookup = async (): Promise<OutboxOpenRow[]> => {
      const uniquePairs: Array<{ webhookId: string; idempotencyKey: string }> = [];
      const seen = new Set<string>();
      for (const { webhookId, idempotencyKey } of candidates) {
        const pairKey = `${webhookId}\u0000${idempotencyKey}`;
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);
        uniquePairs.push({ webhookId, idempotencyKey });
      }
      const existingEventByKey = new Map<string, string>();
      for (let offset = 0; offset < uniquePairs.length; offset += ENGINE_REF_LOOKUP_CHUNK) {
        const existing = await targetRepo.find({
          select: { webhookId: true, idempotencyKey: true, event: true },
          where: uniquePairs.slice(offset, offset + ENGINE_REF_LOOKUP_CHUNK),
        });
        for (const row of existing) {
          existingEventByKey.set(`${row.webhookId}\u0000${row.idempotencyKey}`, row.event);
        }
      }
      return candidates.filter(row => {
        const ownerEvent = existingEventByKey.get(`${row.webhookId}\u0000${row.idempotencyKey}`);
        return ownerEvent !== undefined && ownerEvent !== row.event;
      });
    };

    if (manager) return lookup();
    try {
      return await lookup();
    } catch (error) {
      this.logger.warn(`Could not inspect conflicting outbound delivery events: ${String(error)}`);
      return [];
    }
  }

  /**
   * Update the stored payload of an already-committed outbox row, pending or queued (for example, when an
   * edit or REST revoke changes a message between DB commit and live dispatch). Best-effort.
   */
  async updatePendingPayload(
    webhookId: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
    event?: string,
  ): Promise<boolean> {
    try {
      const result = await this.outbox.update(
        {
          webhookId,
          idempotencyKey,
          ...(event !== undefined ? { event } : {}),
          state: In(OPEN_STATES),
          payload: Not(IsNull()),
        },
        { payload } as QueryDeepPartialEntity<WebhookOutboxEvent>,
      );
      return (result.affected ?? 0) > 0;
    } catch (error) {
      this.logger.warn(`Could not update pending outbound delivery payload: ${String(error)}`);
      return false;
    }
  }

  /**
   * Close all still-open outbox rows for one message (`message.received` / `message.sent`) when
   * an engine revoke arrives, even if the engine retired or crashed before live dispatch, so the
   * reconciler can never replay unredacted revoked content. A queued row is closed too: its job reads
   * the row before posting and finds nothing to send. Matches exact `msg_<session>_<id>_<wh>`
   * keys so LIKE wildcards or prefix-sharing message ids cannot match unrelated rows. When
   * `shouldApply` is supplied, only rows whose stored payload satisfies the predicate are closed.
   */
  async closePendingForMessage(
    sessionId: string,
    waMessageId: string,
    shouldApply?: MessageCopyPredicate,
  ): Promise<void> {
    await this.changeOpenForMessage(sessionId, waMessageId, { kind: 'close' }, shouldApply).catch((error: unknown) =>
      this.logger.warn(`Could not close pending outbound deliveries for message ${waMessageId}: ${String(error)}`),
    );
  }

  /**
   * Apply a change of a message to its still-open outbox rows (see closePendingForMessage, redactPendingForMessage,
   * rewritePendingForMessage), each judged by `shouldApply` on its payload. Throws when the database fails, for a
   * caller that keeps the change to try again.
   */
  async changeOpenForMessage(
    sessionId: string,
    waMessageId: string,
    change: MessageCopyChange,
    shouldApply?: MessageCopyPredicate,
    passes?: MessageCopyFilter,
  ): Promise<void> {
    if (!waMessageId) return;
    // A message taken back (by an engine revoke or a delete through the API) takes its edit events with it: each is an
    // occurrence of its own, so an edit rewrites none of them, and a redacted one would read as an edit to empty.
    if (change.kind !== 'rewrite') await this.closeOpenEditsForMessage(sessionId, waMessageId, shouldApply);
    const rows = await this.findPendingForMessage(sessionId, waMessageId);
    const matching: WebhookOutboxEvent[] = [];
    for (const row of rows) {
      if (!row.payload || (shouldApply && !(await shouldApply(row.payload, row.engineRef)))) continue;
      matching.push(row);
    }
    if (matching.length === 0) return;
    if (change.kind === 'close') {
      await writeAfterRestore(this.outbox, target =>
        target.update(
          { id: In(matching.map(row => row.id)), state: In(OPEN_STATES) },
          { state: 'dispatched', payload: null, lastAttemptAt: new Date() },
        ),
      );
      return;
    }
    for (const row of matching) {
      const payload = changedMessagePayload(row.payload!, change);
      // A copy its webhook's filters no longer take is closed, as a delivery they refuse is never opened.
      const closed = payload && passes && !(await passes(row, payload));
      await this.outbox.update(
        { id: row.id, state: In(OPEN_STATES), payload: Not(IsNull()) },
        (closed
          ? { state: 'dispatched', payload: null, lastAttemptAt: new Date() }
          : { payload }) as QueryDeepPartialEntity<WebhookOutboxEvent>,
      );
    }
  }

  /** Close the still-open message.edited rows of a message (see {@link messageEditKeys}) its copies would take. */
  private async closeOpenEditsForMessage(
    sessionId: string,
    waMessageId: string,
    shouldApply?: MessageCopyPredicate,
  ): Promise<void> {
    if (typeof this.outbox.createQueryBuilder !== 'function') return;
    const query = this.outbox
      .createQueryBuilder('o')
      .where('o.sessionId = :sessionId', { sessionId })
      .andWhere('o.event IN (:...events)', { events: MESSAGE_CHANGE_EVENTS })
      // Before the state, as findPendingForMessage tests it.
      .andWhere("o.idempotencyKey LIKE :pattern ESCAPE '\\'", { pattern: messageEditKeys(sessionId, waMessageId) })
      .andWhere('o.state IN (:...states)', { states: OPEN_STATES })
      .andWhere('o.payload IS NOT NULL')
      .addSelect('o.engineRef');
    // The session's rows are walked through its index: on a reader thread first (see warmQuery).
    await warmQuery(query);
    const rows = await query.getMany();
    const matching: string[] = [];
    for (const row of rows) {
      if (row.payload?.messageId !== waMessageId) continue;
      if (shouldApply && !(await shouldApply(row.payload, row.engineRef))) continue;
      matching.push(row.id);
    }
    if (matching.length === 0) return;
    await writeAfterRestore(this.outbox, target =>
      target.update(
        { id: In(matching), state: In(OPEN_STATES) },
        { state: 'dispatched', payload: null, lastAttemptAt: new Date() },
      ),
    );
  }

  /**
   * Redact stored payloads on any still-open outbox rows for one message when a REST delete
   * clears the message without suppressing announcement (`announced=false`), so a crash or engine
   * retire before live dispatch can never replay the deleted content. A queued row keeps its state: its
   * job reads the row before posting and sends what the redaction left. When `shouldApply` is
   * supplied, only rows whose stored payload satisfies the predicate are redacted.
   */
  redactPendingForMessage(sessionId: string, waMessageId: string, shouldApply?: MessageCopyPredicate): Promise<void> {
    return this.changeOpenForMessage(sessionId, waMessageId, { kind: 'redact' }, shouldApply).catch((error: unknown) =>
      this.logger.warn(`Could not redact pending outbound deliveries for message ${waMessageId}: ${String(error)}`),
    );
  }

  /**
   * Write an edit of a stored message into the payloads of its still-open outbox rows, so the sweep, or the queued job
   * that reads its row before posting, delivers the edited text. Judged per payload like the redaction above.
   */
  rewritePendingForMessage(
    sessionId: string,
    waMessageId: string,
    body: string,
    shouldApply?: MessageCopyPredicate,
  ): Promise<void> {
    return this.changeOpenForMessage(sessionId, waMessageId, { kind: 'rewrite', body }, shouldApply).catch(
      (error: unknown) =>
        this.logger.warn(`Could not rewrite pending outbound deliveries for message ${waMessageId}: ${String(error)}`),
    );
  }

  /**
   * What the engine reported of the message each delivery key carries, where a handler filed it elsewhere, for the
   * copies a failed delivery keeps. The outbox row stays while such a copy does (see pruneSettled).
   */
  async engineRefsFor(
    webhookKeys: ReadonlyArray<{ webhookId: string; idempotencyKey: string }>,
  ): Promise<Map<string, MessageEngineRef>> {
    const refs = new Map<string, MessageEngineRef>();
    for (let offset = 0; offset < webhookKeys.length; offset += ENGINE_REF_LOOKUP_CHUNK) {
      const rows = await this.outbox.find({
        select: { webhookId: true, idempotencyKey: true, engineRef: true },
        // By the pair its unique index leads with: by the key alone, every row of the outbox is read.
        where: webhookKeys.slice(offset, offset + ENGINE_REF_LOOKUP_CHUNK).map(({ webhookId, idempotencyKey }) => ({
          webhookId,
          idempotencyKey,
          engineRef: Not(IsNull()),
        })),
      });
      for (const row of rows) if (row.engineRef) refs.set(`${row.webhookId}\u0000${row.idempotencyKey}`, row.engineRef);
    }
    return refs;
  }

  /** Find still-open message outbox rows whose idempotencyKey matches `msg_<session>_<waId>_<webhookId>`. */
  private async findPendingForMessage(sessionId: string, waMessageId: string): Promise<WebhookOutboxEvent[]> {
    const { pattern, keyFor } = messageDeliveryKeys(sessionId, waMessageId);
    let candidates: WebhookOutboxEvent[];
    if (typeof this.outbox.createQueryBuilder === 'function') {
      const query = this.outbox
        .createQueryBuilder('o')
        .where('o.sessionId = :sessionId', { sessionId })
        .andWhere('o.event IN (:...events)', { events: MESSAGE_DELIVERY_EVENTS })
        // Before the state, which is stored after the payload: tested first, it would read the payload of every other
        // message's open delivery on SQLite.
        .andWhere("o.idempotencyKey LIKE :pattern ESCAPE '\\'", { pattern })
        .andWhere('o.state IN (:...states)', { states: OPEN_STATES })
        .andWhere('o.payload IS NOT NULL')
        .addSelect('o.engineRef');
      // The session's rows are walked through its index, and the message's read whole: on a reader thread first.
      await warmQuery(query);
      candidates = await query.getMany();
    } else {
      candidates = await this.outbox.find({
        where: { sessionId, event: In(MESSAGE_DELIVERY_EVENTS), state: In(OPEN_STATES), payload: Not(IsNull()) },
      });
    }
    return candidates.filter(row => row.idempotencyKey === keyFor(row.webhookId));
  }

  /** Keep a copy of deliveries whose outbox rows could not be written, until they settle (see `unwritten`). */
  holdUnwritten(rows: readonly OutboxOpenRow[]): void {
    for (const row of rows) {
      this.forgetUnwritten(row.webhookId, row.idempotencyKey, row.event);
      const key = unwrittenKey(row.webhookId, row.idempotencyKey, row.event);
      const copy: UnwrittenCopy = {
        sessionId: row.sessionId,
        event: row.event,
        data: row.payload,
        engineRef: row.engineRef ?? null,
        bytes: 0,
        messageId: messageIdOf(row.event, row.payload),
      };
      copy.bytes = copyBytes(key, copy);
      this.unwritten.set(key, copy);
      this.unwrittenSet(copy)?.add(key);
      this.countUnwritten(copy, copy.bytes);
    }
    this.boundUnwritten();
  }

  /**
   * The copy a delivery whose outbox row could not be written holds now: null once withdrawn, undefined when none is
   * kept for it or its content was let go (the delivery sends what it holds). A copy a bound dropped answers as one
   * whose content was let go, and null once a change of its message came after.
   */
  unwrittenCopy(webhookId: string, idempotencyKey: string, event: string): Record<string, unknown> | null | undefined {
    const copy = this.unwritten.get(unwrittenKey(webhookId, idempotencyKey, event));
    if (copy?.lost) return copy.lost === 'taken' ? null : undefined;
    return copy?.shed && copy.data ? undefined : copy?.data;
  }

  /** Let a copy go once its delivery ended on this node, unless a queued job still reads it. */
  forgetUnqueued(webhookId: string, idempotencyKey: string, event: string): void {
    if (this.unwritten.get(unwrittenKey(webhookId, idempotencyKey, event))?.queued === undefined) {
      this.forgetUnwritten(webhookId, idempotencyKey, event);
    }
  }

  forgetUnwritten(webhookId: string, idempotencyKey: string, event: string): void {
    const key = unwrittenKey(webhookId, idempotencyKey, event);
    const copy = this.unwritten.get(key);
    if (!copy) return;
    this.unwrittenSet(copy)?.delete(key);
    this.countUnwritten(copy, -copy.bytes);
    this.unwritten.delete(key);
    this.indexQueued(copy, false);
    if (copy.queued !== undefined) this.journal?.del('copy', key);
  }

  // Told of each change a copy of a queued delivery takes (see onQueuedCopyChanged).
  private queuedCopyChanged?: QueuedCopyListener;

  /**
   * Be told when a change of its message reaches a copy kept for a queued delivery: withdrawn (null), or its new data;
   * and when a bound drops it (`lost`, see UnwrittenCopy.lost).
   */
  onQueuedCopyChanged(listener: QueuedCopyListener): void {
    this.queuedCopyChanged = listener;
  }

  /**
   * The jobs of the queued deliveries this node keeps a copy for that carry the message under either of its ids (see
   * heldKey), each with whether it is an edit event's.
   */
  queuedCopiesOf(sessionId: string, waMessageId: string): Array<[string, boolean]> {
    return [...(this.queuedByMessage.get(`${sessionId}\u0000${messageIdWithoutChat(waMessageId)}`) ?? [])];
  }

  /** What a change kept on this node holds of the message's deliveries (see holdMessage), if any. */
  messageHold(sessionId: string, waMessageId: string): MessageHold | undefined {
    return this.heldMessages.get(heldKey(messageDeliveryKeys(sessionId, waMessageId).keyFor('')));
  }

  /** Whether this node keeps a copy for a delivery whose outbox row could not be written. */
  hasUnwritten(webhookId: string, idempotencyKey: string, event: string): boolean {
    return this.unwritten.has(unwrittenKey(webhookId, idempotencyKey, event));
  }

  /**
   * The delivery a copy is kept for was queued as `deliveryId`: from now on the copy is journaled with its job, and a
   * change that reached it already is told as one reaching it later would be. Answers the message it carries.
   */
  queuedUnwritten(
    webhookId: string,
    idempotencyKey: string,
    deliveryId: string,
    event: string,
  ): { sessionId: string; messageId?: string } | undefined {
    const key = unwrittenKey(webhookId, idempotencyKey, event);
    const copy = this.unwritten.get(key);
    if (!copy) return undefined;
    copy.queued = deliveryId;
    this.indexQueued(copy, true);
    this.journalCopy(key, copy);
    if (copy.lost) this.queuedCopyChanged?.(deliveryId, null, copy.lost);
    else if (copy.data === null || copy.changed) this.queuedCopyChanged?.(deliveryId, copy.data);
    return { sessionId: copy.sessionId, messageId: copy.messageId };
  }

  /**
   * The copies kept for queued deliveries, restored ones included, with the job each was kept for and, for one a change
   * reached, what it left (null once withdrawn).
   */
  queuedCopies(): Array<{
    webhookId: string;
    idempotencyKey: string;
    event: string;
    deliveryId: string;
    change?: Record<string, unknown> | null;
    lost?: 'kept' | 'taken';
  }> {
    return [...this.unwritten]
      .filter(([, copy]) => copy.queued !== undefined)
      .map(([key, copy]) => {
        const [webhookId, idempotencyKey, event] = splitUnwrittenKey(key);
        const deliveryId = copy.queued!;
        if (copy.lost) return { webhookId, idempotencyKey, event, deliveryId, lost: copy.lost };
        const changed = copy.data === null || copy.changed !== undefined;
        return { webhookId, idempotencyKey, event, deliveryId, ...(changed ? { change: copy.data } : {}) };
      });
  }

  /** The bound a copy is under, by what it holds: none once withdrawn. */
  private unwrittenSet(copy: UnwrittenCopy): Set<string> | undefined {
    if (!copy.data) return undefined;
    if (copy.shed) return this.unwrittenShed;
    return copy.changed ? this.unwrittenChanged : this.unwrittenFresh;
  }

  private countUnwritten(copy: UnwrittenCopy, bytes: number): void {
    const set = this.unwrittenSet(copy);
    if (set === this.unwrittenShed) this.shedBytes += bytes;
    else if (set) this.contentBytes += bytes;
  }

  /** Set what a copy holds now and what came to it, keeping the totals (the caller applies the bounds). */
  private setUnwrittenData(
    key: string,
    copy: UnwrittenCopy,
    data: Record<string, unknown> | null,
    came: { shed?: true; changed?: 'redact' | 'rewrite' } = {},
  ): void {
    const before = this.unwrittenSet(copy);
    this.countUnwritten(copy, -copy.bytes);
    copy.data = data;
    if (came.shed) copy.shed = true;
    if (came.changed && copy.changed !== 'redact') copy.changed = came.changed;
    copy.bytes = copyBytes(key, copy);
    const after = this.unwrittenSet(copy);
    if (before !== after) {
      before?.delete(key);
      after?.add(key);
    }
    this.countUnwritten(copy, copy.bytes);
    this.journalCopy(key, copy);
  }

  /**
   * Past the count or the bytes of copies with content, the oldest let it go, those no change landed on first: such a
   * copy, or a rewritten one (a logged lost rewrite), keeps what names its message, and a redacted one is withdrawn.
   * Past the bytes of copies that let their content go, the oldest is dropped.
   */
  private boundUnwritten(): void {
    const over = (): 'count' | 'bytes' | undefined =>
      this.unwrittenFresh.size + this.unwrittenChanged.size > UNWRITTEN_COPIES_MAX
        ? 'count'
        : this.contentBytes > UNWRITTEN_COPIES_MAX_BYTES
          ? 'bytes'
          : undefined;
    for (const set of [this.unwrittenFresh, this.unwrittenChanged]) {
      for (const key of set) {
        const reason = over();
        if (!reason) return this.boundShed();
        const copy = this.unwritten.get(key)!;
        const data = copy.data!;
        if (copy.changed === 'redact') {
          this.logLostCopy(key, copy, reason, 'The placeholder of the deleted message is let go: nothing is sent');
          this.setUnwrittenData(key, copy, null);
          if (copy.queued !== undefined) this.queuedCopyChanged?.(copy.queued, null);
          continue;
        }
        if (copy.changed === 'rewrite') this.logLostCopy(key, copy, 'rewrite');
        else this.logLostCopy(key, copy, reason);
        const identity = Object.fromEntries(MESSAGE_IDENTITY_FIELDS.filter(f => f in data).map(f => [f, data[f]]));
        this.setUnwrittenData(key, copy, identity, { shed: true });
      }
    }
    this.boundShed();
  }

  private boundShed(): void {
    for (const key of this.unwrittenShed) {
      if (this.shedBytes <= UNWRITTEN_SHED_MAX_BYTES) break;
      const copy = this.unwritten.get(key)!;
      // No change of a message reaches the copy of another event: nothing guards it, and it goes as it always did.
      if (!MESSAGE_DELIVERY_EVENTS.includes(copy.event) && !MESSAGE_CHANGE_EVENTS.includes(copy.event)) {
        this.forgetUnwritten(...splitUnwrittenKey(key));
        this.logLostCopy(key, copy, 'dropped', 'Nothing of it is kept; its delivery sends what it holds');
        continue;
      }
      copy.lost = 'kept';
      copy.engineRef = null;
      this.setUnwrittenData(key, copy, null);
      if (copy.queued !== undefined) this.queuedCopyChanged?.(copy.queued, null, 'kept');
      this.logLostCopy(key, copy, 'dropped');
    }
  }

  private logLostCopy(
    key: string,
    copy: UnwrittenCopy,
    reason: 'count' | 'bytes' | 'dropped' | 'rewrite',
    what?: string,
  ): void {
    const [webhookId, idempotencyKey] = splitUnwrittenKey(key);
    const shed = 'A revoke or a delete still withdraws it; an edit no longer rewrites it';
    const lost =
      what ??
      {
        count: shed,
        bytes: shed,
        dropped: 'Only what names its message is kept: its delivery is stopped and recorded as failed, not sent',
        rewrite: 'The edit is not applied: its content was let go',
      }[reason];
    this.logger.error(`A kept copy of a delivery with no outbox row lost what it held. ${lost}`, undefined, {
      sessionId: copy.sessionId,
      webhookId,
      idempotencyKey,
      event: copy.event,
      reason,
      action: 'webhook_copy_lost',
    });
  }

  private markLostCopyTaken(key: string, copy: UnwrittenCopy, change: MessageCopyChange): void {
    if (copy.lost !== 'kept') return;
    // Its content is gone, so the change cannot be judged on it: whatever names the message keeps the delivery's
    // data off its failure row, as withholding is the safe side.
    if (MESSAGE_CHANGE_EVENTS.includes(copy.event) && change.kind === 'rewrite') return;
    copy.lost = 'taken';
    this.journalCopy(key, copy);
    if (copy.queued !== undefined) this.queuedCopyChanged?.(copy.queued, null, 'taken');
  }

  /**
   * A change of a message reaches the copies kept for its deliveries whose outbox rows could not be written, as it
   * reaches their rows: a close withdraws them, a redaction leaves the placeholder, a rewrite the edited text unless the
   * webhook's filters no longer take it (filters that cannot be read leave the edit). Edit events go with the message.
   */
  async changeUnwrittenForMessage(
    sessionId: string,
    waMessageId: string,
    change: MessageCopyChange,
    shouldApply?: MessageCopyPredicate,
    passes?: MessageCopyFilter,
  ): Promise<void> {
    for (const [key, copy] of this.unwritten) {
      if (copy.lost === 'kept' && copy.sessionId === sessionId && copy.messageId === waMessageId) {
        this.markLostCopyTaken(key, copy, change);
        continue;
      }
      if (copy.sessionId !== sessionId || !copy.data) continue;
      const edit = MESSAGE_CHANGE_EVENTS.includes(copy.event) && copy.data.messageId === waMessageId;
      const message = MESSAGE_DELIVERY_EVENTS.includes(copy.event) && copy.data.id === waMessageId;
      if (!(message || (edit && change.kind !== 'rewrite'))) continue;
      if (copy.changed === 'redact' && change.kind === 'rewrite') continue;
      if (shouldApply && !(await shouldApply(copy.data, copy.engineRef))) continue;
      // Re-check copy state after awaiting shouldApply: concurrent close, redact, or boundShed may have mutated it.
      if (this.unwritten.get(key) !== copy) continue;
      if (copy.lost) {
        this.markLostCopyTaken(key, copy, change);
        continue;
      }
      if (!copy.data || (copy.changed === 'redact' && change.kind === 'rewrite')) continue;
      const data = copy.shed || edit ? null : changedMessagePayload(copy.data, change);
      const taken =
        !data ||
        !passes ||
        (await Promise.resolve(passes({ webhookId: splitUnwrittenKey(key)[0], event: copy.event }, data)).catch(
          () => true,
        ));
      // Re-check copy state after awaiting passes: a settled, dropped, withdrawn, or redacted copy must not be revived.
      if (this.unwritten.get(key) !== copy) continue;
      if (copy.lost) {
        this.markLostCopyTaken(key, copy, change);
        continue;
      }
      if (!copy.data || (copy.changed === 'redact' && change.kind === 'rewrite')) continue;
      // A copy whose content was let go is withdrawn by a revoke or a delete, never sent with a placeholder of it.
      if (copy.shed && change.kind === 'rewrite') this.logLostCopy(key, copy, 'rewrite');
      else {
        const changed = change.kind === 'close' ? undefined : change.kind;
        this.setUnwrittenData(key, copy, copy.shed || !taken ? null : data, { changed });
        if (copy.queued !== undefined) this.queuedCopyChanged?.(copy.queued, copy.data);
      }
      this.boundUnwritten();
    }
  }

  /**
   * The event data the outbox row of a message delivery holds now: null once the row was closed (dispatched or failed:
   * the message was taken back, or the delivery settled elsewhere), undefined when the row says nothing either way
   * (another event's delivery, a row of another event under the same key, no row, a legacy row without a state, an
   * open row without a payload, or a payload that does not parse), and 'lost' for a delivery whose kept copy a bound
   * dropped (see UnwrittenCopy.lost), which is not sent. Throws when the database cannot be read: a caller that cannot
   * tell whether the message was taken back must not send it on a guess.
   */
  async currentMessagePayload(
    webhookId: string,
    idempotencyKey: string,
    event: string,
  ): Promise<Record<string, unknown> | null | undefined | 'lost'> {
    // A delivery whose row could not be written: its copy, as the changes of the message left it.
    const copy = this.unwritten.get(unwrittenKey(webhookId, idempotencyKey, event));
    if (copy) {
      if (copy.lost) return 'lost';
      return copy.shed && copy.data ? undefined : copy.data;
    }
    // An edit event is checked against its own row as a message's delivery is: closed once the message was taken back.
    if (!MESSAGE_DELIVERY_EVENTS.includes(event) && !MESSAGE_CHANGE_EVENTS.includes(event)) return undefined;
    const read = { where: { webhookId, idempotencyKey }, select: { event: true, state: true, payload: true } };
    // A retried delivery's row can be hours old and keep its media inline: on a reader thread first (see warmFind).
    await warmFind(this.outbox, read);
    let row: Pick<WebhookOutboxEvent, 'event' | 'state' | 'payload'> | null;
    try {
      row = await this.outbox.findOne(read);
    } catch (error) {
      if (error instanceof Error && error.name === 'SyntaxError') return undefined;
      throw error;
    }
    if (!row || row.event !== event) return undefined;
    if (row.state === 'dispatched' || row.state === 'failed') return null;
    return row.state && OPEN_STATES.includes(row.state) && row.payload ? row.payload : undefined;
  }

  private qualifyTable(name: string): string {
    const opts = this.outbox.manager?.connection?.options as { type?: string; schema?: string } | undefined;
    const pgSchema = opts?.type === 'postgres' ? opts.schema : undefined;
    return pgSchema ? `"${pgSchema.replace(/"/g, '""')}"."${name}"` : `"${name}"`;
  }

  /** Whether an outbox row is still in an open (unsettled) state. */
  async isOpen(id: string): Promise<boolean> {
    if (typeof this.outbox.existsBy === 'function') {
      return this.outbox.existsBy({ id, state: In(OPEN_STATES) });
    }
    const row = await this.outbox.findOne({ where: { id }, select: { state: true } });
    return Boolean(row?.state && OPEN_STATES.includes(row.state));
  }

  /** Whether an outbox row has already settled as 'dispatched'. */
  async isDispatched(id: string): Promise<boolean> {
    if (typeof this.outbox.existsBy === 'function') {
      return this.outbox.existsBy({ id, state: 'dispatched' });
    }
    const row = await this.outbox.findOne({ where: { id }, select: { state: true } });
    return row?.state === 'dispatched';
  }

  /**
   * Retire replay data after successful delivery, cancellation or durable failure handoff: the row under the key and
   * event, and the copy kept for the delivery of `event`.
   */
  async close(
    webhookId: string,
    idempotencyKey: string,
    state: Exclude<WebhookOutboxState, 'pending' | 'queued'>,
    event: string,
  ): Promise<void> {
    await this.closeIfOpen(webhookId, idempotencyKey, state, event);
  }

  /**
   * Like {@link close}, returning whether a row was updated. When transitioning to 'failed', only
   * open rows are updated so a concurrent delivery that already marked the row 'dispatched' is
   * never overwritten with 'failed'.
   */
  async closeIfOpen(
    webhookId: string,
    idempotencyKey: string,
    state: Exclude<WebhookOutboxState, 'pending' | 'queued'>,
    event: string,
  ): Promise<boolean> {
    this.forgetUnwritten(webhookId, idempotencyKey, event);
    try {
      const where =
        state === 'failed'
          ? { webhookId, idempotencyKey, event, state: In(OPEN_STATES) }
          : { webhookId, idempotencyKey, event };
      const result = await this.outbox.update(where, { state, payload: null, lastAttemptAt: new Date() });
      return result?.affected !== 0;
    } catch (error) {
      this.logger.warn(`Could not close outbound delivery record: ${String(error)}`);
      return false;
    }
  }

  /** Keep the queue's replay copy until the worker has settled the delivery. */
  async markQueued(webhookId: string, idempotencyKey: string, deliveryId: string, event?: string): Promise<void> {
    try {
      await this.outbox.update(
        {
          webhookId,
          idempotencyKey,
          ...(event !== undefined ? { event } : {}),
          state: In(['pending', 'queued']),
          payload: Not(IsNull()),
        },
        { state: 'queued', deliveryId, lastAttemptAt: new Date() },
      );
    } catch (error) {
      this.logger.warn(`Could not record queued outbound delivery: ${String(error)}`);
    }
  }

  /** Revert a pre-enqueue 'queued' mark back to 'pending' when queue.add rejects, keeping deliveryId intact. */
  async markPending(webhookId: string, idempotencyKey: string, deliveryId: string, event?: string): Promise<void> {
    try {
      await this.outbox.update(
        {
          webhookId,
          idempotencyKey,
          ...(event !== undefined ? { event } : {}),
          state: 'queued',
          deliveryId,
          payload: Not(IsNull()),
        },
        { state: 'pending' },
      );
    } catch (error) {
      this.logger.warn(`Could not revert queued outbound delivery: ${String(error)}`);
    }
  }

  /**
   * Unsettled rows older than the staleness window; queued jobs are checked before replay.
   *
   * A stored payload that does not parse (an imported or hand-edited row on SQLite, where it is text)
   * fails the read of every page it sits in, so no row behind it would ever be replayed. When the page
   * read fails it is read again row by row, an unreadable row is logged and skipped, and `onScanned`
   * receives the last id the page covered and how many ids it covered, so a caller's cursor passes the unreadable
   * rows too, and can tell a page that filled its batch from one that reached the end. A row whose payload cannot be
   * read stays out of the pages for {@link OUTBOX_UNREADABLE_RETRY_MS}, so it costs one read and one log line per wait
   * and not one per pass. `stopped` is read after the page is read ahead: once the caller has stopped, no page is read.
   */
  async findStale(
    olderThan: Date,
    limit: number,
    afterId?: string,
    onScanned?: (lastId: string, covered: number) => void,
    stopped?: () => boolean,
  ): Promise<ReplayableDelivery[]> {
    const dbType = String(this.outbox.manager?.connection?.options?.type ?? '');
    const cooldownCutoff = dbType === 'postgres' ? olderThan : olderThan.toISOString();
    const pending = {
      state: In(['pending', 'queued']),
      payload: Not(IsNull()),
      createdAt: LessThan(olderThan),
      // Skip rows already attempted within the cooldown window so parallel replicas do not burn maxAttempts together.
      lastAttemptAt: Raw(alias => `(${alias} IS NULL OR ${alias} <= :cooldownCutoff)`, { cooldownCutoff }),
    };
    const outboxTable = this.qualifyTable('webhook_outbox_events');
    const stale = afterId
      ? {
          ...pending,
          // Compare in SQL so PostgreSQL's sub-millisecond timestamps are never rounded through Date.
          createdAt: And(
            LessThan(olderThan),
            Raw(alias => `(${alias}, "id") > (SELECT "createdAt", "id" FROM ${outboxTable} WHERE "id" = :afterId)`, {
              afterId,
            }),
          ),
        }
      : pending;
    const unreadable = this.unreadableIds(Date.now());
    const where = unreadable.length ? { ...stale, id: Not(In(unreadable)) } : stale;
    const order = { createdAt: 'ASC', id: 'ASC' } as const;
    // Stranded rows are old and keep their payloads: on a reader thread first (see warmFind), for the reads below.
    await warmFind(this.outbox, { where, order, take: limit });
    if (stopped?.()) return [];
    let rows: WebhookOutboxEvent[];
    try {
      rows = await this.outbox.find({ where, order, take: limit });
    } catch (error) {
      this.logger.warn('Reading a page of stranded deliveries failed; reading it row by row', {
        error: error instanceof Error ? error.message : String(error),
        action: 'webhook_outbox_page_unreadable',
      });
      const ids = await this.outbox.find({ select: { id: true }, where, order, take: limit });
      rows = [];
      for (const { id } of ids) {
        try {
          const row = await this.outbox.findOneBy({ id });
          if (row) rows.push(row);
        } catch (rowError) {
          this.logger.error(
            'A stranded delivery could not be read and is skipped',
            rowError instanceof Error ? rowError.message : String(rowError),
            { id, action: 'webhook_outbox_row_unreadable' },
          );
          // Only a payload that does not parse is left out. A read that failed because the database said "not now" is
          // read again by the next pass. A SyntaxError is told by its class: its text quotes the start of the payload.
          if ((rowError instanceof Error && rowError.name === 'SyntaxError') || !isTransientDbError(rowError)) {
            this.leaveOut(id, Date.now());
          }
        }
      }
      const last = ids.at(-1);
      if (last) onScanned?.(last.id, ids.length);
    }
    // A pending row always carries its payload; the guard is for a row whose payload was retired by
    // a concurrent close between the query and this read.
    return rows
      .filter((r): r is WebhookOutboxEvent & { payload: Record<string, unknown> } => r.payload !== null)
      .map(r => ({
        id: r.id,
        webhookId: r.webhookId,
        sessionId: r.sessionId,
        event: r.event,
        idempotencyKey: r.idempotencyKey,
        payload: r.payload,
        attempts: r.attempts,
        deliveryId: r.deliveryId,
        state: r.state,
      }));
  }

  /** Ids of the rows to leave out of a page; forgets those whose time to be read again came. */
  private unreadableIds(now: number): string[] {
    for (const [id, until] of this.unreadableUntil) {
      if (until <= now) this.unreadableUntil.delete(id);
    }
    return [...this.unreadableUntil.keys()];
  }

  private leaveOut(id: string, now: number): void {
    this.unreadableUntil.delete(id);
    this.unreadableUntil.set(id, now + OUTBOX_UNREADABLE_RETRY_MS);
    // Oldest first, as the map keeps insertion order; a store with more of them than this is not one to leave alone,
    // and the oldest are read again.
    while (this.unreadableUntil.size > UNREADABLE_MAX) {
      this.unreadableUntil.delete(this.unreadableUntil.keys().next().value as string);
    }
  }

  /**
   * Count one replay attempt against the row's budget.
   *
   * Returns false when the row is no longer pending (settled after the batch read) and rethrows on
   * database failure so the reconciler fails closed (no parallel redelivery on disconnected or
   * read-only replicas), preserves its cursor, and enters post-outage recovery hold once healthy.
   */
  async countAttempt(id: string, attempts: number): Promise<boolean> {
    try {
      const result = await this.outbox.update(
        { id, state: In(['pending', 'queued']), attempts },
        { attempts: attempts + 1, lastAttemptAt: new Date() },
      );
      return (result.affected ?? 0) > 0;
    } catch (error) {
      this.logger.warn(`Could not count a replay attempt: ${String(error)}`);
      throw error;
    }
  }
}
