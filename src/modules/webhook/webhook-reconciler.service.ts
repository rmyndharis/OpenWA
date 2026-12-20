import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import { Webhook } from './entities/webhook.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { WebhookOutboxService } from './webhook-outbox.service';
import {
  DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS,
  isAbortedBackoff,
  WebhookDeliveryService,
} from './webhook-delivery.service';
import { isDeliverableWebhook } from './utils/deliver-once';
import { createLogger } from '../../common/services/logger.service';
import {
  MAX_RETENTION_MS,
  MAX_TIMER_MS,
  resolveNonNegativeIntEnv,
  resolvePositiveIntEnv,
} from '../../config/configuration';

export interface WebhookReconcilerOptions {
  /** 0 disables the sweep entirely. */
  intervalMs: number;
  /** How long a row may sit 'pending' before it counts as stranded rather than in flight. */
  graceMs: number;
  batchSize: number;
  /**
   * Replay budget per row. Past it the row is marked 'failed' and left alone: a stuck delivery must
   * not become an infinite replay loop, and the failure row is where recovery continues.
   */
  maxAttempts: number;
}

export function resolveWebhookReconcilerOptions(env: NodeJS.ProcessEnv = process.env): WebhookReconcilerOptions {
  return {
    intervalMs: resolveNonNegativeIntEnv(env.WEBHOOK_RECONCILE_INTERVAL_MS, 60_000, MAX_TIMER_MS),
    graceMs: Math.min(resolveNonNegativeIntEnv(env.WEBHOOK_RECONCILE_GRACE_MS, 60_000), MAX_RETENTION_MS),
    batchSize: resolvePositiveIntEnv(env.WEBHOOK_RECONCILE_BATCH_SIZE, 50),
    maxAttempts: resolvePositiveIntEnv(env.WEBHOOK_RECONCILE_MAX_ATTEMPTS, 5),
  };
}

export interface WebhookReconcileStats {
  scanned: number;
  replayed: number;
  failed: number;
  skipped: number;
}

/**
 * Closes the crash window on outbound webhook delivery.
 *
 * Fan-out is fire-and-forget from the projector, so before the outbox row existed a hard crash
 * between persisting a message and completing its POST lost the delivery with nothing left behind
 * in either mode, while the documented contract promises at-least-once. The row makes the intent
 * durable; this sweep is what turns durability into delivery.
 *
 * Mirrors IngressReconcilerService on the inbound side: an unref'd interval started on module init,
 * an overlap guard so a slow pass never stacks, a bounded batch, and a per-row replay budget.
 *
 * The sweep does NOT claim a row, so two nodes running against one database can both replay the
 * same delivery. That is deliberate and matches the inbound reconciler: the replay carries the
 * stored idempotency key, which is exactly the header a receiver dedups on, so the cost of the
 * race is a duplicate the contract already tells consumers to expect. Claiming would trade that
 * for a lock whose holder can die mid-flight.
 */
@Injectable()
export class WebhookReconcilerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('WebhookReconcilerService');
  private timer?: ReturnType<typeof setInterval>;
  // The pass in flight, settled when it ends; doubles as the overlap guard.
  private inFlight?: Promise<void>;
  // Aborted on destroy: stops the pass at the next row and the replay in hand before its next retry.
  // A row already past its last check, or a retry POST already started, still sends that one POST.
  private readonly stop = new AbortController();
  private cursor?: string;
  // A pass failed (the database went away, for every node sharing it): the first pass that reads again starts a hold.
  private failedPass = false;
  // Until then the sweep replays nothing: a node that kept changes while the database was away withdraws or rewrites
  // the deliveries they touch first, its tries coming at most a quarter of the grace apart.
  private holdUntil = 0;

  constructor(
    @InjectRepository(Webhook, 'data') private readonly webhooks: Repository<Webhook>,
    private readonly outbox: WebhookOutboxService,
    private readonly delivery: WebhookDeliveryService,
    private readonly configService: ConfigService,
    @Optional()
    @InjectRepository(WebhookDeliveryFailure, 'data')
    private readonly deliveryFailures?: Repository<WebhookDeliveryFailure>,
  ) {}

  onModuleInit(): void {
    const opts = resolveWebhookReconcilerOptions();
    if (opts.intervalMs <= 0) {
      this.logger.log('Webhook delivery reconciler disabled (WEBHOOK_RECONCILE_INTERVAL_MS=0)');
      return;
    }
    this.timer = setInterval(() => {
      this.sweep(opts).catch(err =>
        this.logger.error('Webhook reconcile sweep failed', err instanceof Error ? err.stack : String(err)),
      );
    }, opts.intervalMs);
    this.timer.unref?.();
  }

  /**
   * Clearing the interval only stops the NEXT pass. A replay holds no dispatch slot, so the delivery
   * drain neither waits for nor stops a pass already running: it would go on POSTing after the drain,
   * and after PluginLoaderService has unregistered the `webhook:before` hooks. Stop it at the next row,
   * stop the replay in hand without a further retry, and wait for it, at most WEBHOOK_SHUTDOWN_DRAIN_MS
   * like the delivery drain beside it: the replay's hooks are not capped, and a queue lookup or add made
   * before Redis has ever connected waits up to REDIS_CONNECT_TIMEOUT_MS. A row given up on stays
   * 'pending' unless the replay in hand completes before the process exits.
   */
  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    if (this.timer) clearInterval(this.timer);
    if (!this.inFlight) return;
    // Above MAX_TIMER_MS a Node timer fires after 1 ms; the delivery drain honours such a value in full.
    const waitMs = Math.min(
      this.configService.get<number>('webhook.shutdownDrainMs', DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS),
      MAX_TIMER_MS,
    );
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      this.inFlight.then(() => true),
      new Promise<false>(resolve => (timer = setTimeout(resolve, waitMs, false))),
    ]);
    clearTimeout(timer);
    if (!settled) {
      this.logger.warn('Webhook reconcile pass still running at shutdown; continuing without it', {
        waitMs,
        action: 'webhook_reconcile_shutdown_timeout',
      });
    }
  }

  /** One bounded pass over the stranded backlog. Overlap-guarded. */
  async sweep(opts: WebhookReconcilerOptions, now: Date = new Date()): Promise<WebhookReconcileStats> {
    const stats: WebhookReconcileStats = { scanned: 0, replayed: 0, failed: 0, skipped: 0 };
    if (this.inFlight || this.stop.signal.aborted || now.getTime() < this.holdUntil) return stats;
    let settle!: () => void;
    this.inFlight = new Promise(resolve => (settle = resolve));
    try {
      const cutoff = new Date(now.getTime() - opts.graceMs);
      // The last id the page covered, which can lie beyond its last readable row: a row whose stored
      // payload is unreadable is skipped, and the cursor must pass it or a page of them is read forever.
      let scannedThrough: string | undefined;
      let covered = 0;
      const onScanned = (id: string, count: number): void => {
        scannedThrough = id;
        covered = count;
      };
      const stopped = (): boolean => this.stop.signal.aborted;
      let rows = await this.outbox.findStale(cutoff, opts.batchSize, this.cursor, onScanned, stopped);
      // A page its stop cut short read nothing: it says neither that the database answers again nor where the rows end.
      if (stopped()) return stats;
      if (this.failedPass) {
        this.failedPass = false;
        if (opts.graceMs > 0) {
          this.holdUntil = now.getTime() + opts.graceMs;
          this.logger.warn('Webhook replays held for one grace period: the database answers again', {
            graceMs: opts.graceMs,
            action: 'webhook_reconcile_recovery_hold',
          });
          return stats;
        }
      }
      if (rows.length === 0 && !scannedThrough && this.cursor) {
        this.cursor = undefined;
        rows = await this.outbox.findStale(cutoff, opts.batchSize, undefined, onScanned, stopped);
      }
      const prevCursor = this.cursor;
      // Live jobs may occupy a whole page. Advance past them without spending their replay budget. A page that did not
      // fill its batch has reached the end of the stale rows, so the next pass starts at the oldest again: a row left
      // behind the cursor, whose job was live when it was read and is lost since, would otherwise wait for as long as
      // newer stale rows keep arriving.
      const pageFull = Math.max(covered, rows.length) >= opts.batchSize;
      this.cursor = pageFull ? (scannedThrough ?? rows.at(-1)?.id) : undefined;
      stats.scanned = rows.length;
      // Webhooks whose replay did not deliver in this pass. Direct mode replays one row at a time with
      // the full retry schedule, so a receiver that never answers would cost that schedule per stranded
      // row and hold every webhook behind it. The first failure has shown it is down: its further rows
      // make one attempt each, and the next sweep is their retry.
      const failedWebhooks = new Set<string>();
      try {
        for (const row of rows) {
          if (this.stop.signal.aborted) break;
          if (this.delivery.isLocallyPending(row.idempotencyKey, row.event)) {
            // Still owned by a dispatch on this node (parked in the limiter or mid retry loop), so it
            // is slow rather than stranded. Replaying it would POST alongside the original and outside
            // the dispatch concurrency bound, and would spend its budget while it is still running.
            stats.skipped++;
            continue;
          }
          if (
            this.delivery.isMessageHeld(row.idempotencyKey, row.webhookId, {
              sessionId: row.sessionId,
              event: row.event,
              data: row.payload,
            })
          ) {
            // A change of the message is kept on this node until the database answers, and may still withdraw or
            // rewrite this copy.
            stats.skipped++;
            continue;
          }
          const webhook = await this.webhooks.findOne({ where: { id: row.webhookId } });
          if (!isDeliverableWebhook(webhook, row.event, row.sessionId)) {
            // The subscription is gone, switched off or no longer lists this event; replaying it would
            // deliver an event the operator has already unsubscribed from. Same test as the queue
            // processor applies before every attempt.
            await this.outbox.close(row.webhookId, row.idempotencyKey, 'failed', row.event);
            stats.skipped++;
            continue;
          }
          if (row.deliveryId && (await this.delivery.isQueueJobPending(row.deliveryId))) {
            stats.skipped++;
            continue;
          }
          const completedOutcome = row.deliveryId
            ? typeof this.delivery.completedQueueJobOutcome === 'function'
              ? await this.delivery.completedQueueJobOutcome(row.deliveryId)
              : (await this.delivery.hasQueueJobCompleted(row.deliveryId))
                ? 'dispatched'
                : null
            : null;
          if (completedOutcome) {
            // A worker settled this job and its outbox row was left behind (a worker that never closes the
            // outbox, or a close that failed). Preserve 'failed' for jobs that completed after filing a
            // durable failure row (lost copy or rebuilt preflight refusal) so clearExhaustionIfSettled
            // never deletes their failure record.
            await this.outbox.close(row.webhookId, row.idempotencyKey, completedOutcome, row.event);
            stats.skipped++;
            continue;
          }
          if (row.state === 'queued' && this.deliveryFailures) {
            const terminalFailure = await this.deliveryFailures.findOne({
              select: { id: true },
              where: {
                webhookId: row.webhookId,
                idempotencyKey: row.idempotencyKey,
                event: row.event,
                attempts: MoreThan(0),
              },
            });
            if (terminalFailure) {
              await this.outbox.close(row.webhookId, row.idempotencyKey, 'failed', row.event);
              stats.skipped++;
              continue;
            }
          }
          if (row.attempts >= opts.maxAttempts) {
            // Re-check that the outbox row is still open before recording exhaustion: a concurrent
            // replica, worker, or redrive may have delivered and closed it while earlier rows in
            // this batch were replaying.
            if (typeof this.outbox.isOpen === 'function' && !(await this.outbox.isOpen(row.id))) {
              stats.skipped++;
              continue;
            }
            // A database fault may have prevented every terminal failure write. Keep the outbox
            // payload until this handoff succeeds, without sending beyond the replay budget.
            if (await this.delivery.recordReplayExhaustion(row, webhook.url)) {
              const closed =
                typeof this.outbox.closeIfOpen === 'function'
                  ? await this.outbox.closeIfOpen(row.webhookId, row.idempotencyKey, 'failed', row.event)
                  : (await this.outbox.close(row.webhookId, row.idempotencyKey, 'failed', row.event), true);
              if (!closed) {
                await this.delivery.clearExhaustionIfSettled?.(row);
                stats.skipped++;
                continue;
              }
            }
            stats.failed++;
            continue;
          }
          // Shutdown may have begun during the lookups above; stop before spending budget or POSTing.
          if (this.stop.signal.aborted) break;
          if (!(await this.outbox.countAttempt(row.id, row.attempts))) {
            // Settled since the batch was read, typically a local dispatch that finished while an
            // earlier row in this pass was replaying. The copy in hand is stale; replaying it duplicates.
            stats.skipped++;
            continue;
          }
          try {
            // The outcome is a RETURN VALUE, not an exception. Every delivery failure is handled in
            // place (dead-letter row, hook, log), so redeliver resolves either way and a catch here
            // would see nothing: retiring on resolve alone marked dead-lettered events 'dispatched'
            // and nulled their payload, spending the whole budget on one sweep.
            const outcome = await this.delivery.redeliver(
              webhook,
              row.sessionId,
              row.event,
              row.idempotencyKey,
              row.payload,
              { signal: this.stop.signal, oneDirectAttempt: failedWebhooks.has(row.webhookId) },
            );
            if (outcome === 'failed' || outcome === 'unrecorded') {
              // Left 'pending' on purpose: the next sweep retries it until the budget is spent.
              this.logger.warn(`Replay of ${row.event} to webhook ${row.webhookId} did not deliver`);
              failedWebhooks.add(row.webhookId);
              stats.failed++;
              continue;
            }
            // Enqueued rows retain their copy until the worker settles them, and redeliver has already
            // retired a delivered one. A deliberate cancellation retires here.
            if (outcome === 'cancelled')
              await this.outbox.close(row.webhookId, row.idempotencyKey, 'dispatched', row.event);
            stats.replayed++;
          } catch (error) {
            // A replay cut short in its retry backoff by shutdown was interrupted, not failed. Any other
            // exception is an unexpected fault rather than a delivery failure. The row stays pending.
            if (isAbortedBackoff(error, this.stop.signal)) {
              this.logger.log(`Replay of ${row.event} to webhook ${row.webhookId} interrupted by shutdown`);
              stats.skipped++;
              continue;
            }
            this.logger.warn(`Replay of ${row.event} to webhook ${row.webhookId} failed: ${String(error)}`);
            stats.failed++;
          }
        }
      } catch (rowLoopError) {
        // Restore the pre-page cursor so unretried rows on this page are revisited once the DB recovers.
        this.cursor = prevCursor;
        throw rowLoopError;
      }
    } catch (error) {
      this.failedPass = true;
      throw error;
    } finally {
      this.inFlight = undefined;
      settle();
    }
    return stats;
  }
}
