import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { In, IsNull, Not, Raw, Repository } from 'typeorm';
import { warmFind } from '../../database/off-thread-reads';
import { IntegrationDeliveryFailure } from './entities/integration-delivery-failure.entity';
import { IngressEvent } from './entities/ingress-event.entity';
import { IngressEnqueueService } from './ingress-enqueue.service';
import { IngressJobData } from '../queue/processors/ingress.processor';
import { KeyedAsyncLock } from './ordering-lock';
import { INGRESS_SHUTDOWN_WAIT_MS, REDRIVE_CLAIM_EXPIRY_MS } from './integration.constants';
import { createLogger } from '../../common/services/logger.service';
import { DateTransformer } from '../../common/transformers/date.transformer';
import { markAfterEffect } from '../../common/filters/database-unavailable.filter';
import { isUniqueViolation } from '../../common/utils/db-errors';
import { isAllSessionsScope } from '../../core/plugins/plugin-activation';

const REDRIVE_BATCH_SIZE = 100;
const CLOCK_SKEW_TOLERANCE_MS = 1000;

// The ingress processor persists the full ingress payload on the DLQ row as
// { route, providerConversationId?, ingress: <headers/query/body/rawBody> }, so redrive is
// self-contained: it reads stored.ingress back out and re-enqueues without re-reading ingress_events.
interface StoredDlqPayload {
  route?: string;
  method?: string;
  providerConversationId?: string;
  ingress?: IngressJobData['payload'];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const LIVE_JOB_STATES = new Set<string>(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children']);

function toEpochMs(value: Date | string | null | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function isValidStoredIngress(value: unknown): value is IngressJobData['payload'] {
  if (!isPlainObject(value)) return false;
  return typeof value.rawBody === 'string' && isPlainObject(value.headers) && isPlainObject(value.query);
}

@Injectable()
export class RedriveService implements OnModuleDestroy {
  private readonly logger = createLogger('IntegrationRedrive');
  private readonly lock = new KeyedAsyncLock();
  // Aborted on destroy: a batch in progress takes no further row.
  private readonly stop = new AbortController();
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    @InjectRepository(IntegrationDeliveryFailure, 'data') private readonly repo: Repository<IntegrationDeliveryFailure>,
    @InjectRepository(IngressEvent, 'data') private readonly events: Repository<IngressEvent>,
    private readonly ingressEnqueue: IngressEnqueueService,
  ) {}

  /**
   * A redrive runs inside an admitted HTTP request, which shutdown lets finish, and nothing else waits
   * for it: left alone it would go on replaying while the plugins are disabled and the database closes,
   * raising the attempts of rows no live plugin ever saw. Stop at the next row and wait for the replay
   * in hand, as the webhook redrive and the ingress reconciler do. Rows not reached stay open and are
   * counted in `remaining`.
   */
  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      Promise.allSettled([...this.inFlight]).then(() => true),
      new Promise<false>(resolve => (timer = setTimeout(resolve, INGRESS_SHUTDOWN_WAIT_MS, false))),
    ]);
    clearTimeout(timer);
    if (!settled) {
      this.logger.warn('Ingress redrive still running at shutdown; continuing without it', {
        waitMs: INGRESS_SHUTDOWN_WAIT_MS,
        action: 'ingress_redrive_shutdown_timeout',
      });
    }
  }

  /**
   * `sessionScope` is the instance's CURRENT binding (null or '*' for all sessions). Only rows written under
   * that binding are replayed or counted: dispatch refuses a delivery whose instance was bound to another
   * session since, so a row of an earlier binding would be retired here and dead-lettered again by its job.
   * `progress` counts the deliveries that went out as they go, for a caller to tell them when a later write fails.
   */
  redriveInstance(
    pluginId: string,
    instanceId: string,
    sessionScope: string | null,
    progress = { redriven: 0 },
  ): Promise<{ redriven: number; remaining: number; batchSize: number }> {
    const run = this.lock.run(`redrive:${pluginId}:${instanceId}`, () =>
      this.redriveBatch(pluginId, instanceId, sessionScope, progress),
    );
    this.inFlight.add(run);
    const forget = () => void this.inFlight.delete(run);
    run.then(forget, forget);
    return run;
  }

  private async redriveBatch(
    pluginId: string,
    instanceId: string,
    sessionScope: string | null,
    progress: { redriven: number },
  ): Promise<{ redriven: number; remaining: number; batchSize: number }> {
    const base = { pluginId, instanceId, direction: 'inbound' as const, redriven: false };
    // A job of the all-sessions scope carries no session or '*', whichever way it was stored.
    const where = isAllSessionsScope(sessionScope)
      ? [
          { ...base, sessionId: IsNull() },
          { ...base, sessionId: '*' },
        ]
      : { ...base, sessionId: sessionScope as string };
    // Failed replays increment attempts and move behind never-retried rows, preventing one permanent
    // failure from livelocking the bounded window while keeping it redrivable.
    const order = { attempts: 'ASC', createdAt: 'ASC' } as const;
    // Only rows no other redrive holds: one taken by a redrive still running is left to it.
    const free = () => {
      const claimedAt = this.unclaimed();
      return Array.isArray(where) ? where.map(scope => ({ ...scope, claimedAt })) : { ...where, claimedAt };
    };
    // Read one body as its replay starts, so the window holds only ids and malformed payloads stay isolated.
    const rows = this.stop.signal.aborted
      ? []
      : await this.repo.find({ select: { id: true }, where: free(), order, take: REDRIVE_BATCH_SIZE });

    for (const { id } of rows) {
      if (this.stop.signal.aborted) break;
      let row: IntegrationDeliveryFailure | null;
      try {
        const scopes = free();
        const target = Array.isArray(scopes) ? scopes.map(scope => ({ ...scope, id })) : { ...scopes, id };
        // A dead letter keeps the payload of its delivery inline, ahead of its state, and is days old: read first on a
        // reader thread (see warmFind), not for the first time on the event loop.
        await warmFind(this.repo, { where: target });
        if (this.stop.signal.aborted) break;
        row = await this.repo.findOneBy(target);
      } catch (rowError) {
        this.logger.error(
          'A dead letter could not be read and is skipped',
          rowError instanceof Error ? rowError.message : String(rowError),
          { id, action: 'ingress_redrive_row_unreadable' },
        );
        // Move an unreadable row behind the others so it cannot occupy every later window.
        await this.repo.increment({ id }, 'attempts', 1).catch(() => undefined);
        continue;
      }
      if (!row) continue;
      if (this.stop.signal.aborted) break;
      const stored = isPlainObject(row.payload) ? (row.payload as StoredDlqPayload) : undefined;
      if (!stored || !isValidStoredIngress(stored.ingress)) {
        this.logger.error('Retiring a dead letter with missing or malformed ingress payload', undefined, {
          id: row.id,
          deliveryId: row.deliveryId,
          action: 'ingress_redrive_malformed_payload',
        });
        await this.repo
          .update(
            { id: row.id, redriven: false },
            { redriven: true, claimedAt: null, lastError: 'malformed stored ingress payload' },
          )
          .catch(() => undefined);
        continue;
      }
      // The delivery is taken before it goes out. The row first, taken only while no other redrive holds it, so a
      // redrive running on another node leaves it alone. A take never settled (the node stopped, or the database refused
      // the write that retires or puts back the row) is taken again once it is five minutes old: the handler may then
      // receive the delivery twice, under the delivery id it keys its side effects on, rather than never. A take that
      // loses, to another redrive or to the reconciler retiring the row as it replays the delivery itself, touches
      // nothing else, so the event stays with whoever replays it.
      const claimStamp = new Date();
      const { affected } = await this.repo.update(
        { id: row.id, redriven: false, claimedAt: this.unclaimed() },
        { claimedAt: claimStamp },
      );
      if (!affected) continue;
      // Then its event, so the reconciler does not replay it: a live-path inline failure leaves it 'pending' beside this
      // row, with the payload the reconciler replays, which stays until the dispatch went out. Refused, nothing went out:
      // the row is put back (a put back refused too leaves the take to expire). A legacy row (deliveryId null) predates
      // persist-before-ack and has no event.
      const heldEvent = row.deliveryId
        ? await this.holdEvent(pluginId, instanceId, row.deliveryId).catch(async (error: unknown) => {
            await this.putBack(row, false, claimStamp).catch(() => undefined);
            throw error;
          })
        : false;
      const jobData: IngressJobData = {
        pluginId,
        instanceId,
        route: stored.route ?? '',
        method: stored.method ?? 'POST',
        deliveryId: row.deliveryId ?? row.id,
        sessionId: row.sessionId ?? undefined,
        providerConversationId: stored.providerConversationId,
        payload: stored.ingress,
      };
      // If the reconciler just queued a job under the original deliveryId before this redrive held the
      // event, avoid enqueueing a duplicate redrive job alongside it.
      if (heldEvent && row.deliveryId) {
        let existing: Awaited<ReturnType<IngressEnqueueService['existingJobState']>>;
        try {
          existing = await this.ingressEnqueue.existingJobState?.(jobData, row.deliveryId);
        } catch (error: unknown) {
          await this.putBack(row, heldEvent, claimStamp).catch(() => undefined);
          throw error;
        }
        if (existing === 'unreachable') {
          this.logger.warn('Ingress queue unreachable; leaving dead letter for a later redrive', {
            id: row.id,
            deliveryId: row.deliveryId,
            action: 'ingress_redrive_queue_unreachable',
          });
          await this.putBack(row, heldEvent, claimStamp);
          continue;
        }
        if (existing === 'completed') {
          await this.repo.update({ id: row.id }, { redriven: true, claimedAt: null }).catch(() => undefined);
          await this.events
            .update(
              {
                pluginId,
                instanceId,
                providerDeliveryId: row.deliveryId,
                dispatchState: 'dispatched',
                payload: Not(IsNull()),
              },
              { payload: null, lastDispatchAt: new Date() },
            )
            .catch(() => undefined);
          continue;
        }
        if (existing && LIVE_JOB_STATES.has(existing)) {
          await this.restoreEvent(row);
          await this.repo.update({ id: row.id }, { redriven: true, claimedAt: null }).catch(() => undefined);
          continue;
        }
      }
      // When holding the event found no matching 'pending' row on a fresh claim, check whether another
      // delivery path (reconciler or queue worker) already dispatched and retired the event at or after
      // this dead letter was created. If so, retire the dead letter now and skip enqueue to avoid duplicate delivery.
      if (row.deliveryId && !heldEvent && !row.claimedAt) {
        const alreadyDispatched = await this.isEventAlreadyDispatched(
          pluginId,
          instanceId,
          row.deliveryId,
          row.createdAt,
        ).catch(async (error: unknown) => {
          await this.putBack(row, false, claimStamp).catch(() => undefined);
          throw error;
        });
        if (alreadyDispatched) {
          await this.repo.update({ id: row.id }, { redriven: true, claimedAt: null }).catch(() => undefined);
          continue;
        }
      }
      if (row.claimedAt) {
        this.logger.warn(
          'A delivery an earlier redrive took and never settled is taken again; its handler may get it twice',
          {
            id: row.id,
            deliveryId: row.deliveryId,
            claimedAt: row.claimedAt.toISOString(),
            action: 'ingress_redrive_claim_expired',
          },
        );
      }
      // A jobId of its own for each dispatch, so a row put back after one that did not go out is never taken for it.
      const jobId = `redrive:${row.id}:${Math.max(0, row.attempts ?? 0)}:${randomUUID()}`;
      // Given the stop signal, enqueue() throws instead of dispatching inline once it has aborted, since the plugin may
      // already be torn down: nothing went out, so what this redrive took is put back.
      const result = await this.ingressEnqueue.enqueue(jobData, jobId, this.stop.signal).catch(async (err: unknown) => {
        if (this.stop.signal.aborted) return undefined;
        await this.putBack(row, heldEvent, claimStamp).catch(() => undefined);
        throw err;
      });
      if (!result) {
        await this.putBack(row, heldEvent, claimStamp);
        break;
      }
      const { outcome, error } = result;
      // Queued or delivered: the row is retired. A swallowed inline-dispatch failure ('failed') sent nothing, so the row
      // is redrivable again with one more attempt, rather than retired and the event lost for good.
      if (outcome !== 'failed') {
        progress.redriven++;
        await this.repo.update({ id: row.id }, { redriven: true, claimedAt: null }).catch((error: unknown) =>
          this.logger.warn('A redriven delivery went out but could not be retired; a redrive takes it again later', {
            id: row.id,
            deliveryId: row.deliveryId,
            error: error instanceof Error ? error.message : String(error),
            action: 'ingress_redrive_retire_failed',
          }),
        );
        // The reconciler's replay source is not needed any more, held by this redrive or by one that never settled; a
        // row left with it is pruned with the others. Only an inline 'dispatched' outcome confirms delivery here; a
        // 'queued' redrive moves the held event to 'failed' (without lastDispatchAt) so IngressProcessor.retireSettled
        // marks it 'dispatched' only on worker success, and a re-failed queued redrive is never mistaken for dispatched.
        if (row.deliveryId) {
          if (outcome === 'dispatched') {
            await this.events
              .update(
                {
                  pluginId,
                  instanceId,
                  providerDeliveryId: row.deliveryId,
                  dispatchState: In(['pending', 'dispatched', 'failed']),
                },
                { dispatchState: 'dispatched', lastDispatchAt: new Date(), payload: null },
              )
              .catch(() => undefined);
          } else {
            await this.events
              .update(
                {
                  pluginId,
                  instanceId,
                  providerDeliveryId: row.deliveryId,
                  dispatchState: 'dispatched',
                  payload: Not(IsNull()),
                },
                { dispatchState: 'failed', payload: null },
              )
              .catch(() => undefined);
          }
        }
      } else {
        await this.putBack(row, heldEvent, claimStamp, error ?? 'redrive dispatch failed');
      }
    }
    const remaining = await this.repo.count({ where });
    return { redriven: progress.redriven, remaining, batchSize: REDRIVE_BATCH_SIZE };
  }

  /** Holds a delivery's event while still 'pending', so the reconciler does not replay it; whether it did. */
  private async holdEvent(pluginId: string, instanceId: string, providerDeliveryId: string): Promise<boolean> {
    const { affected } = await this.events.update(
      { pluginId, instanceId, providerDeliveryId, dispatchState: 'pending' },
      { dispatchState: 'dispatched' },
    );
    return Boolean(affected);
  }

  /** Whether another delivery path already dispatched and retired the payload at or after this dead letter was created. */
  private async isEventAlreadyDispatched(
    pluginId: string,
    instanceId: string,
    providerDeliveryId: string,
    dlqCreatedAt: Date | string | null | undefined,
  ): Promise<boolean> {
    const createdMs = toEpochMs(dlqCreatedAt);
    if (createdMs === null) return false;
    const event = await this.events.findOne({
      where: {
        pluginId,
        instanceId,
        providerDeliveryId,
        dispatchState: 'dispatched',
        payload: IsNull(),
      },
      select: { lastDispatchAt: true },
    });
    const dispatchedMs = toEpochMs(event?.lastDispatchAt);
    return dispatchedMs !== null && dispatchedMs >= createdMs - CLOCK_SKEW_TOLERANCE_MS;
  }

  /** A row free to take: no redrive holds it, or the one that took it never settled it. */
  private unclaimed() {
    const expired = DateTransformer.to(new Date(Date.now() - REDRIVE_CLAIM_EXPIRY_MS)) as Date | string;
    return Raw(column => `(${column} IS NULL OR ${column} <= :claimExpired)`, { claimExpired: expired });
  }

  /**
   * Puts back what a redrive took for a dispatch that did not go out: the row redrivable again (one more attempt when
   * the dispatch failed) and its event 'pending'. A database that refuses the row leaves it taken until a redrive takes
   * it again; that is logged with both ids and never answered as a success.
   */
  private async putBack(
    row: IntegrationDeliveryFailure,
    heldEvent: boolean,
    claimStamp: Date,
    failure?: string,
  ): Promise<void> {
    const ownerWhere = { id: row.id, redriven: false, claimedAt: claimStamp };
    let owned: boolean;
    try {
      const updated = await this.repo.update(
        ownerWhere,
        failure === undefined
          ? { claimedAt: null }
          : { claimedAt: null, attempts: Math.max(0, row.attempts ?? 0) + 1, lastError: failure },
      );
      owned = updated?.affected !== 0;
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Another open unclaimed DLQ row already covers this delivery; retire only if we still own the claim
        // so a stale caller never overwrites a successor replica's claim.
        const retired = await this.repo
          .update(ownerWhere, { redriven: true, claimedAt: null })
          .catch(() => ({ affected: 0 }));
        owned = retired?.affected !== 0;
      } else {
        this.logger.error(
          'A redrive that did not go out could not be put back; a redrive takes it again five minutes after it was taken',
          error instanceof Error ? error.message : String(error),
          { id: row.id, deliveryId: row.deliveryId, action: 'ingress_redrive_put_back_failed' },
        );
        throw markAfterEffect(error);
      }
    }
    if (heldEvent && owned) await this.restoreEvent(row);
  }

  /** Hands a held event back to the reconciler. Refused, it stays held, and the dead letter still redrives it. */
  private async restoreEvent(row: IntegrationDeliveryFailure): Promise<void> {
    await this.events
      .update(
        {
          pluginId: row.pluginId,
          instanceId: row.instanceId,
          providerDeliveryId: row.deliveryId!,
          dispatchState: 'dispatched',
          payload: Not(IsNull()),
        },
        { dispatchState: 'pending' },
      )
      .catch((error: unknown) =>
        this.logger.warn(
          'A held ingress event could not be handed back to the reconciler; its dead letter redrives it',
          {
            id: row.id,
            deliveryId: row.deliveryId,
            error: error instanceof Error ? error.message : String(error),
            action: 'ingress_redrive_event_restore_failed',
          },
        ),
      );
  }
}
