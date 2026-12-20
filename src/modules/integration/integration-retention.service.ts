import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Not, Repository } from 'typeorm';
import { IngressEvent } from './entities/ingress-event.entity';
import { IntegrationDeliveryFailure } from './entities/integration-delivery-failure.entity';
import { IngressReconcilerService } from './ingress-reconciler.service';
import { ConversationMappingService } from './conversation-mapping.service';
import { createLogger } from '../../common/services/logger.service';
import { SHUTDOWN_MAINTENANCE_WAIT_MS } from '../../common/services/shutdown-budget';
import { pruneInBatches } from '../../common/utils/batched-prune';
import { MAX_RETENTION_DAYS, resolveSignedIntEnv } from '../../common/utils/env-int';

// Dedup rows are a delivery-id oracle, not an audit log: provider retries arrive within minutes, so
// a short window (default 7 days) bounds the table without weakening dedup. Failure rows carry the
// redrive payload and have audit value, so they keep the longer INGRESS_RETENTION_DAYS window.
const DEFAULT_DEDUP_RETENTION_DAYS = 7;
const DEFAULT_FAILURE_RETENTION_DAYS = 90;
export const DAILY_INGRESS_RETENTION_JITTER_MS = 60 * 60 * 1000;

/**
 * Bounds the growth of two append-only integration-fabric tables that otherwise grow without bound:
 * `ingress_events` (the inbound dedup/event log) and `integration_delivery_failures` (the DLQ).
 *
 * Mirrors the AuditService / WebhookService retention: runs once at startup then daily via a raw
 * `setInterval` (unref'd). Both tables carry a `createdAt` column (ingress_events is indexed on it).
 * Each prune removes its backlog in statements of a bounded number of rows that give up the event loop
 * between them (see `pruneInBatches`), like the sibling prunes: one statement over a backlog held the
 * process for as long as it ran on SQLite.
 *
 * Two independent windows:
 * - `INGRESS_DEDUP_RETENTION_DAYS` (default 7) prunes `ingress_events`. <= 0 does NOT disable it —
 *   an unpruned dedup table grows without bound for zero functional gain (its payloads are retired
 *   on dispatch and its audit value is nil), so a non-positive value falls back to the default with
 *   a warning instead of silently opting into unbounded growth. A 'pending' row that still carries
 *   its payload is only deleted after deadLetterAgedPending has settled it.
 * - `INGRESS_RETENTION_DAYS` (default 90) prunes `integration_delivery_failures` — the redrive
 *   payload store, where long retention can be a deliberate operator choice. <= 0 disables that
 *   prune (and only that prune).
 */
@Injectable()
export class IntegrationRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('IntegrationRetentionService');
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    @InjectRepository(IngressEvent, 'data') private readonly eventRepository: Repository<IngressEvent>,
    @InjectRepository(IntegrationDeliveryFailure, 'data')
    private readonly failureRepository: Repository<IntegrationDeliveryFailure>,
    private readonly reconciler: IngressReconcilerService,
    @Optional() private readonly conversationMapping?: ConversationMappingService,
  ) {}

  onModuleInit(): void {
    const retentionDays = Math.min(
      MAX_RETENTION_DAYS,
      Math.max(0, resolveSignedIntEnv(process.env.INGRESS_RETENTION_DAYS, DEFAULT_FAILURE_RETENTION_DAYS)),
    );

    let dedupDays = resolveSignedIntEnv(process.env.INGRESS_DEDUP_RETENTION_DAYS, DEFAULT_DEDUP_RETENTION_DAYS);
    if (dedupDays <= 0) {
      this.logger.warn(
        `INGRESS_DEDUP_RETENTION_DAYS <= 0 does not disable dedup pruning (an unpruned ingress_events ` +
          `table grows without bound); falling back to the ${DEFAULT_DEDUP_RETENTION_DAYS}-day default`,
        { action: 'ingress_dedup_retention_clamped' },
      );
      dedupDays = DEFAULT_DEDUP_RETENTION_DAYS;
    } else if (dedupDays > MAX_RETENTION_DAYS) {
      dedupDays = MAX_RETENTION_DAYS;
    }
    if (retentionDays <= 0) {
      this.logger.log(
        'Integration delivery-failure retention disabled (INGRESS_RETENTION_DAYS <= 0); dedup retention still applies',
      );
    }
    const runPrune = (): void => {
      const run = this.pruneOlderThan(dedupDays, retentionDays > 0 ? retentionDays : null)
        .then(({ events, failures }) => {
          if (events > 0) this.logger.log(`Pruned ${events} ingress event(s) older than ${dedupDays} day(s)`);
          if (failures > 0) {
            this.logger.log(`Pruned ${failures} integration delivery-failure(s) older than ${retentionDays} day(s)`);
          }
        })
        .catch(err =>
          this.logger.error('Integration ingress retention failed', err instanceof Error ? err.stack : String(err)),
        );
      this.inFlight.add(run);
      void run.finally(() => this.inFlight.delete(run));
    };
    runPrune(); // prune once at startup
    const jitterMs = Math.floor(Math.random() * DAILY_INGRESS_RETENTION_JITTER_MS);
    this.cleanupTimer = setInterval(runPrune, 24 * 60 * 60 * 1000 + jitterMs);
    this.cleanupTimer.unref?.();
  }

  /**
   * The data source closes once the destroy hooks are done: a statement of a run still under way would be cut there, and
   * the run would log after the gateway stopped. The run ends at its next statement (see `stopped`).
   */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all([...this.inFlight]),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, SHUTDOWN_MAINTENANCE_WAIT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Delete ingress_events rows older than `eventsDays` and integration_delivery_failures rows older
   * than `failuresDays` (null skips the failures prune; omitted = same window as events). Returns
   * the number removed from each table. Aged 'pending' events that still carry a payload are kept and
   * settled by deadLetterAgedPending, so the next run deletes them; one whose hand-off fails stays.
   */
  async pruneOlderThan(
    eventsDays: number,
    failuresDays: number | null = eventsDays,
  ): Promise<{ events: number; failures: number }> {
    const eventsCutoff = new Date();
    eventsCutoff.setDate(eventsCutoff.getDate() - eventsDays);
    const failuresCutoff = new Date();
    if (failuresDays !== null) failuresCutoff.setDate(failuresCutoff.getDate() - failuresDays);
    // DLQ first, so an undispatched event whose only dead letter just aged out is handed a fresh one.
    // The dedup delete keeps every 'pending' row that still carries its payload, so it runs before the
    // hand-off, which can wait on a running sweep or on an unreachable queue for its job-state lookup;
    // the rows the hand-off settles go on the next run. A failed step is logged and never blocks the
    // next one.
    const logFailure = (step: string) => (err: unknown) => {
      this.logger.error(
        `Integration ingress retention: ${step} failed`,
        err instanceof Error ? err.stack : String(err),
      );
      return 0;
    };
    const failures =
      failuresDays === null
        ? 0
        : await pruneInBatches({
            repository: this.failureRepository,
            where: { createdAt: LessThan(failuresCutoff) },
            payload: 'payload',
            stopped: () => this.stopped,
          }).catch(logFailure('delivery-failure prune'));
    const aged = LessThan(eventsCutoff);
    const events = await pruneInBatches({
      repository: this.eventRepository,
      where: [
        { createdAt: aged, dispatchState: Not('pending') },
        { createdAt: aged, dispatchState: IsNull() },
        { createdAt: aged, payload: IsNull() },
      ],
      payload: 'payload',
      stopped: () => this.stopped,
    }).catch(logFailure('dedup prune'));
    await this.reconciler.deadLetterAgedPending(eventsCutoff).catch(logFailure('undispatched event hand-off'));
    if (!this.stopped && failuresDays !== null && this.conversationMapping) {
      await this.conversationMapping
        .cleanupDeletedTargets({ olderThan: failuresCutoff })
        .catch(logFailure('conversation-mapping cleanup'));
    }
    return { events, failures };
  }
}
