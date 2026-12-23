import { Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, MoreThan, Not, Repository } from 'typeorm';
import { Webhook } from './entities/webhook.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS, WebhookDeliveryService } from './webhook-delivery.service';
import { isDeliverableWebhook } from './utils/deliver-once';
import { MAX_TIMER_MS } from '../../config/configuration';
import { resolveSessionScope } from '../../common/security/session-scope';
import { createLogger } from '../../common/services/logger.service';
import { WILDCARD_EXCLUDED_EVENTS } from '../../common/utils/wildcard-events';
import { warmQuery } from '../../database/off-thread-reads';

/** Rows replayed per call when the caller names no limit, and the most one call will take. */
export const DEFAULT_WEBHOOK_REDRIVE_LIMIT = 100;
export const MAX_WEBHOOK_REDRIVE_LIMIT = 500;

/**
 * Replays run this many at a time. Each direct replay is one POST bounded by WEBHOOK_TIMEOUT, so a
 * full batch against a receiver that times out finishes in about limit / 4 timeouts rather than
 * limit of them, without opening a socket per row.
 */
const REDRIVE_CONCURRENCY = 4;
const MAX_HELD_SKIPS = MAX_WEBHOOK_REDRIVE_LIMIT;
export const MAX_CONCURRENT_WEBHOOK_REDRIVES = 4;
export const MAX_QUEUED_WEBHOOK_REDRIVES = 16;

/**
 * PostgreSQL 12-18 portable POSIX ARE matching a JSON array of plain event-name strings with exact
 * RFC 8259 whitespace (space, tab, CR, LF only; PostgreSQL `\s` also matches `\x0b`, `\x0c`, and
 * U+00A0 which `::json` rejects with 22P02). Bound as a query parameter so
 * `standard_conforming_strings = off` cannot alter its backslashes.
 */
const PG_JSON_STRING_ARRAY_PATTERN = String.raw`^[ \t\r\n]*\[([ \t\r\n]*"[^"\\[:cntrl:]]*"([ \t\r\n]*,[ \t\r\n]*"[^"\\[:cntrl:]]*")*)?[ \t\r\n]*\][ \t\r\n]*$`;

export interface WebhookRedriveRequest {
  sessionId?: string;
  webhookId?: string;
  ids?: string[];
  limit?: number;
}

export interface WebhookRedriveResult {
  /** Rows delivered by this call. */
  redriven: number;
  /** Delivered by a direct POST; their failure rows are gone. */
  delivered: number;
  /** Reserved for compatibility; operator redrive always uses a direct POST and returns zero. */
  enqueued: number;
  /** The replay failed again; the row stays, with its attempt count raised. */
  failed: number;
  /**
   * Selected rows not replayed: a hook cancelled the replay, or the row or its webhook changed during the call. Also a
   * row whose message has a delete or an edit still waiting to be stored: left as it is and not counted in `remaining`.
   * Rows of a removed, disabled or unsubscribed webhook are left out before the batch and not counted.
   */
  skipped: number;
  /**
   * Rows the redrive would still take after this call: replayable, in scope, with an active subscribed webhook. Not
   * counting rows skipped because their message has a change still waiting to be stored; once it is stored, an
   * announced revoke (`message.revoked`) leaves such a row with no event data, while a delete through the API or an
   * edit may keep a changed copy (`replayable: true`).
   */
  remaining: number;
}

/** The counts of a redrive that has replayed nothing yet. */
export const emptyWebhookRedriveResult = (): WebhookRedriveResult => ({
  redriven: 0,
  delivered: 0,
  enqueued: 0,
  failed: 0,
  skipped: 0,
  remaining: 0,
});

/**
 * Operator redrive of lost outbound webhook deliveries: the outbound twin of the integration
 * RedriveService. A terminal row of webhook_delivery_failures keeps the pre-hook event data while
 * WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS > 0; this replays those rows through
 * WebhookDeliveryService.redeliver with the STORED idempotency key, so a receiver that already
 * processed the event (the POST timed out after it was handled) dedups the replay instead of
 * acting twice. `webhook:before` hooks run again, as on a reconciler replay.
 *
 * A replay that succeeds removes its own row (the delivery path clears every failure row of the
 * key). One that fails again keeps the row: the recorder files one row per lost delivery, so the
 * replay only raises its attempt count.
 */
@Injectable()
export class WebhookRedriveService implements OnModuleDestroy {
  private readonly logger = createLogger('WebhookRedrive');
  /**
   * Overlapping calls on disjoint sessions run concurrently up to MAX_CONCURRENT_WEBHOOK_REDRIVES,
   * while overlapping session scopes serialize via per-session locks and unscoped calls
   * (sessionScope === null) act as an exclusive barrier across all sessions. Across nodes a
   * duplicate replay carries the same idempotency key, which the receiver dedups on.
   */
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly sessionTails = new Map<string, Promise<unknown>>();
  private barrierTail: Promise<unknown> | null = null;
  private activeCount = 0;
  private waitingCount = 0;
  private readonly slotWaiters: Array<() => void> = [];
  // Aborted on destroy: a batch in progress takes no further row.
  private readonly stop = new AbortController();

  constructor(
    @InjectRepository(Webhook, 'data')
    private readonly webhookRepository: Repository<Webhook>,
    @InjectRepository(WebhookDeliveryFailure, 'data')
    private readonly failureRepository: Repository<WebhookDeliveryFailure>,
    private readonly delivery: WebhookDeliveryService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * A redrive runs inside an admitted HTTP request, which shutdown lets finish, and its replays hold
   * no dispatch slot, so the delivery drain neither waits for nor stops them. Left alone it would go
   * on POSTing after PluginLoaderService has unregistered the `webhook:before` hooks, sending the
   * stored pre-hook data. Stop at the next row and wait for the replays in hand: this module is
   * destroyed before the global plugin module, so those still run with their hooks. Rows not reached
   * stay for a later call and are counted in `remaining`. The wait is at most WEBHOOK_SHUTDOWN_DRAIN_MS,
   * like the delivery drain and the reconciler beside it: a replay in hand is one POST plus hooks and
   * database writes that carry no cap of their own.
   */
  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    if (this.inFlight.size === 0) return;
    // Above MAX_TIMER_MS a Node timer fires after 1 ms; the delivery drain honours such a value in full.
    const waitMs = Math.min(
      this.configService.get<number>('webhook.shutdownDrainMs', DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS),
      MAX_TIMER_MS,
    );
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      Promise.allSettled([...this.inFlight]).then(() => true),
      new Promise<false>(resolve => (timer = setTimeout(resolve, waitMs, false))),
    ]);
    clearTimeout(timer);
    if (!settled) {
      this.logger.warn('Webhook redrive still running at shutdown; continuing without it', {
        waitMs,
        action: 'webhook_redrive_shutdown_timeout',
      });
    }
  }

  /** `result` is counted into as the replays go, for a caller to tell what went out when a later read fails. */
  redrive(
    request: WebhookRedriveRequest,
    allowedSessions?: string[] | null,
    result: WebhookRedriveResult = emptyWebhookRedriveResult(),
  ): Promise<WebhookRedriveResult> {
    // The calling key's allowedSessions is authoritative; the body's sessionId may only narrow it.
    const sessionScope = resolveSessionScope(allowedSessions, request.sessionId);
    if (sessionScope !== null && sessionScope.length === 0) {
      return Promise.resolve(result);
    }

    const sessions = sessionScope === null ? null : [...new Set(sessionScope)].sort();
    const deps: Promise<unknown>[] = [];
    if (this.barrierTail) deps.push(this.barrierTail);
    if (sessions === null) {
      for (const tail of this.sessionTails.values()) deps.push(tail);
    } else {
      for (const sessionId of sessions) {
        const tail = this.sessionTails.get(sessionId);
        if (tail) deps.push(tail);
      }
    }

    const mustWait = deps.length > 0 || this.activeCount >= MAX_CONCURRENT_WEBHOOK_REDRIVES;
    if (mustWait && this.waitingCount >= MAX_QUEUED_WEBHOOK_REDRIVES) {
      return Promise.reject(new ServiceUnavailableException('Webhook redrive queue is saturated; try again later'));
    }

    let releaseLock!: () => void;
    const lockDone = new Promise<void>(resolve => {
      releaseLock = resolve;
    });
    if (sessions === null) {
      this.barrierTail = lockDone;
    } else {
      for (const sessionId of sessions) {
        this.sessionTails.set(sessionId, lockDone);
      }
    }

    let waiting = mustWait;
    if (waiting) {
      this.waitingCount++;
    } else {
      this.activeCount++;
    }

    const run = (async () => {
      let holdsSlot = !mustWait;
      try {
        if (deps.length > 0) {
          await Promise.allSettled(deps);
        }
        if (!holdsSlot) {
          while (this.activeCount >= MAX_CONCURRENT_WEBHOOK_REDRIVES) {
            await new Promise<void>(resolve => this.slotWaiters.push(resolve));
          }
          this.waitingCount--;
          waiting = false;
          this.activeCount++;
          holdsSlot = true;
        }
        return await this.redriveBatch(request, sessionScope, result);
      } finally {
        if (waiting) {
          this.waitingCount--;
        }
        if (holdsSlot) {
          this.activeCount--;
          this.slotWaiters.shift()?.();
        }
        if (sessions === null) {
          if (this.barrierTail === lockDone) this.barrierTail = null;
        } else {
          for (const sessionId of sessions) {
            if (this.sessionTails.get(sessionId) === lockDone) {
              this.sessionTails.delete(sessionId);
            }
          }
        }
        releaseLock();
      }
    })();

    this.inFlight.add(run);
    const forget = () => void this.inFlight.delete(run);
    run.then(forget, forget);
    return run;
  }

  private async redriveBatch(
    request: WebhookRedriveRequest,
    sessionScope: string[] | null,
    result: WebhookRedriveResult,
  ): Promise<WebhookRedriveResult> {
    if (sessionScope !== null && sessionScope.length === 0) return result;
    const retentionHours = this.configService.get<number>('webhook.failurePayloadRetentionHours', 0);
    if (retentionHours <= 0 || request.ids?.length === 0) return result;

    const cutoff = new Date(Date.now() - retentionHours * 60 * 60 * 1000);
    // Join eligible subscriptions before taking a batch. A single membership predicate also avoids
    // an OR expression and repeated ids parameters for every active webhook across all sessions.
    const isPostgres = this.failureRepository.manager.connection.options.type === 'postgres';
    const subscriptions = isPostgres
      ? "json_array_elements_text(CASE WHEN webhook.events ~ :eventsPattern THEN webhook.events::json ELSE '[]'::json END) AS subscribed(event)"
      : "json_each(CASE WHEN json_valid(webhook.events) AND json_type(webhook.events) = 'array' THEN webhook.events ELSE '[]' END) AS subscribed";
    const subscribedEvent = isPostgres ? 'subscribed.event' : 'subscribed.value';
    const query = this.failureRepository
      .createQueryBuilder('failure')
      .innerJoin(
        Webhook,
        'webhook',
        'CAST(webhook.id AS text) = failure.webhookId AND CAST(webhook.sessionId AS text) = failure.sessionId',
      )
      .where({
        attempts: MoreThan(0),
        payload: Not(IsNull()),
        idempotencyKey: Not(IsNull()),
        createdAt: MoreThan(cutoff),
        ...(request.ids ? { id: In(request.ids) } : {}),
        ...(sessionScope ? { sessionId: In(sessionScope) } : {}),
        ...(request.webhookId ? { webhookId: request.webhookId } : {}),
      })
      .andWhere('webhook.active = :active', { active: true })
      // The same rule as subscriptionCoversEvent: '*' covers every event except the opt-in ones, which a
      // webhook must name. Selecting them for a '*'-only webhook would put rows at the head of every batch
      // that the replay then skips without raising their attempts, so they would never leave it.
      .andWhere(
        `EXISTS (SELECT 1 FROM ${subscriptions} WHERE ${subscribedEvent} = failure.event` +
          ` OR (${subscribedEvent} = '*' AND failure.event NOT IN (:...wildcardExcluded)))`,
        {
          wildcardExcluded: [...WILDCARD_EXCLUDED_EVENTS],
          ...(isPostgres ? { eventsPattern: PG_JSON_STRING_ARRAY_PATTERN } : {}),
        },
      );
    const limit = Math.min(Math.max(1, request.limit ?? DEFAULT_WEBHOOK_REDRIVE_LIMIT), MAX_WEBHOOK_REDRIVE_LIMIT);
    let budget = limit;
    const skippedHeldIds = new Set<string>();
    const nonHeldVisitedIds = new Set<string>();

    // Walk past held rows: every row a page read is excluded from the next one, held or not, so a page never repeats a
    // row and the walk ends. A call still queued when shutdown starts reads no rows.
    while (!this.stop.signal.aborted && budget > 0 && skippedHeldIds.size < MAX_HELD_SKIPS) {
      const pageTake = budget;
      const pageQuery = query.clone();
      const excludedIds = [...skippedHeldIds, ...nonHeldVisitedIds];
      if (excludedIds.length > 0) {
        pageQuery.andWhere('failure.id NOT IN (:...excludedIds)', { excludedIds });
      }
      const orderedQuery = pageQuery
        // The payload is not selected here: a batch holds up to MAX_WEBHOOK_REDRIVE_LIMIT rows but runs
        // REDRIVE_CONCURRENCY replays at a time, so each body is read as its own replay starts.
        // Failed replays move behind rows with fewer attempts, so a bad receiver cannot pin a batch.
        .orderBy('failure.attempts', 'ASC')
        .addOrderBy('failure.createdAt', 'ASC')
        .addOrderBy('failure.id', 'ASC')
        .take(pageTake);
      const rows = await orderedQuery.getMany();
      if (rows.length === 0) break;

      const webhookIds = [...new Set(rows.map(r => r.webhookId))];
      const webhooks = new Map(
        (await this.webhookRepository.find({ where: { id: In(webhookIds) } })).map(w => [w.id, w] as const),
      );
      const pageHeldIds = new Set<string>();
      const queue = [...rows];
      const worker = async (): Promise<void> => {
        for (let row = queue.shift(); row && !this.stop.signal.aborted; row = queue.shift()) {
          const outcome = await this.redriveRow(row, webhooks.get(row.webhookId) ?? null, result);
          if (outcome === 'held') {
            pageHeldIds.add(row.id);
            skippedHeldIds.add(row.id);
          } else if (outcome === 'processed') {
            budget--;
            nonHeldVisitedIds.add(row.id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(REDRIVE_CONCURRENCY, rows.length) }, worker));

      if (pageHeldIds.size === 0 || rows.length < pageTake || budget <= 0) break;
    }

    result.redriven = result.delivered + result.enqueued;
    const remainingQuery = query.clone();
    if (skippedHeldIds.size > 0) {
      remainingQuery.andWhere('failure.id NOT IN (:...skippedHeldIds)', { skippedHeldIds: [...skippedHeldIds] });
    }
    result.remaining = await remainingQuery.getCount();
    return result;
  }

  private async redriveRow(
    row: WebhookDeliveryFailure,
    webhook: Webhook | null,
    result: WebhookRedriveResult,
  ): Promise<'held' | 'aborted' | 'processed'> {
    // The row's own session must still own the webhook: a row is never replayed into another session.
    if (!webhook || webhook.sessionId !== row.sessionId || !isDeliverableWebhook(webhook, row.event)) {
      result.skipped++;
      return 'processed';
    }
    try {
      const payload = await this.readPayload(row.id);
      if (payload === undefined) return 'aborted';
      if (payload === null) {
        // The row was removed, or lost its copy, between the batch and this replay.
        result.skipped++;
        return 'processed';
      }
      if (
        row.idempotencyKey &&
        this.delivery.isMessageHeld?.(row.idempotencyKey, row.webhookId, {
          sessionId: row.sessionId,
          event: row.event,
          data: payload,
        })
      ) {
        result.skipped++;
        return 'held';
      }
      const outcome = await this.delivery.redeliver(webhook, row.sessionId, row.event, row.idempotencyKey, payload, {
        singleAttempt: true,
        fromKeptCopy: true,
      });
      if (outcome === 'delivered') result.delivered++;
      else if (outcome === 'enqueued') result.enqueued++;
      else if (outcome === 'cancelled') {
        result.skipped++;
        await this.bumpAttempts(row);
      } else {
        result.failed++;
        // A failure the delivery path records raises this row's attempts itself. One it refuses before
        // sending (a body over the payload cap after the hooks) leaves the row as it was, so the attempt is
        // counted here; otherwise that row would head every batch.
        if (outcome !== 'failed' || (await this.attemptsUnchanged(row))) await this.bumpAttempts(row);
      }
    } catch (error) {
      result.failed++;
      this.logger.error('Webhook redrive failed', error instanceof Error ? error.message : String(error), {
        webhookId: row.webhookId,
        failureId: row.id,
        action: 'webhook_redrive_error',
      });
      await this.bumpAttempts(row);
    }
    return 'processed';
  }

  /**
   * The stored event data of one row, or null when the row or its copy is gone, or undefined once shutdown began while it
   * was read ahead: the row is then left as one the batch had not reached. `payload` is select: false.
   */
  private async readPayload(id: string): Promise<Record<string, unknown> | null | undefined> {
    const query = this.failureRepository
      .createQueryBuilder('failure')
      .select('failure.id')
      .addSelect('failure.payload')
      .where('failure.id = :id', { id });
    // A kept copy can be hours old and carry media inline: on a reader thread first (see warmQuery).
    await warmQuery(query);
    if (this.stop.signal.aborted) return undefined;
    const row = await query.getOne();
    return row?.payload ?? null;
  }

  /** Whether the row still carries the attempt count the batch read, that is, nothing recorded the failure. */
  private async attemptsUnchanged(row: WebhookDeliveryFailure): Promise<boolean> {
    const current = await this.failureRepository.findOne({
      where: { id: row.id },
      select: { id: true, attempts: true },
    });
    return current !== null && current.attempts === row.attempts;
  }

  /** Count a replay on its retained row so failed or cancelled rows cannot pin the next batch. */
  private async bumpAttempts(row: WebhookDeliveryFailure): Promise<void> {
    try {
      await this.failureRepository.increment({ id: row.id }, 'attempts', 1);
    } catch (error) {
      this.logger.warn('Could not record a failed webhook redrive on its row', {
        failureId: row.id,
        error: error instanceof Error ? error.message : String(error),
        action: 'webhook_redrive_bookkeeping_failed',
      });
    }
  }
}
