import { DataSource, Repository } from 'typeorm';
import { IngressEvent } from './entities/ingress-event.entity';
import { IntegrationDeliveryFailure } from './entities/integration-delivery-failure.entity';
import { PluginInstance } from './entities/plugin-instance.entity';
import { IngressReconcilerService, IngressReconcilerOptions } from './ingress-reconciler.service';
import { EnqueueOutcome, IngressEnqueueService } from './ingress-enqueue.service';
import { PluginInstanceService } from './plugin-instance.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { RedriveService } from './redrive.service';
import { LoggerService } from '../../common/services/logger.service';

const OPTS: IngressReconcilerOptions = { intervalMs: 60_000, graceMs: 60_000, batchSize: 50, maxAttempts: 5 };
const LATER = () => new Date(Date.now() + 10 * 60_000);

/**
 * A redrive takes a dead letter before it holds the delivery's event and dispatches it. A take can lose: to the
 * reconciler, which retires the dead letter as it replays the event itself, or to another redrive. The event must then
 * stay where it was, so the reconciler replays it again if the replay it queued is lost. Real SQLite.
 */
describe('RedriveService and a take it loses', () => {
  let ds: DataSource;
  let events: Repository<IngressEvent>;
  let failures: Repository<IntegrationDeliveryFailure>;
  const reconcilers: IngressReconcilerService[] = [];

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [IngressEvent, IntegrationDeliveryFailure, PluginInstance],
      synchronize: true,
    }).initialize();
    events = ds.getRepository(IngressEvent);
    failures = ds.getRepository(IntegrationDeliveryFailure);
    await ds
      .getRepository(PluginInstance)
      .save({ id: 'plug:inst', pluginId: 'plug', instanceId: 'inst', secret: 's', enabled: true });
    // A live-path inline failure: the event stays 'pending' with its payload, beside an open dead letter.
    await events
      .createQueryBuilder()
      .insert()
      .values({
        id: 'ev-1',
        instanceId: 'inst',
        pluginId: 'plug',
        providerDeliveryId: 'd-1',
        route: 'chatwoot',
        payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        sessionId: 'sess-1',
        dispatchState: 'pending',
        dispatchAttempts: 1,
        createdAt: new Date(Date.now() - 5 * 60_000),
      })
      .execute();
    await failures.save({
      direction: 'inbound',
      pluginId: 'plug',
      instanceId: 'inst',
      sessionId: 'sess-1',
      deliveryId: 'd-1',
      attempts: 1,
      lastError: 'inline ingress dispatch failed',
      payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
    });
    jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    for (const reconciler of reconcilers.splice(0)) await reconciler.onModuleDestroy();
    jest.restoreAllMocks();
    await ds.destroy();
  });

  /** A reconciler over the same tables; no job is ever found in the queue, as after Redis lost it. */
  const reconciler = (enqueue: jest.Mock, queueActive: boolean) => {
    const created = new IngressReconcilerService(
      events,
      failures,
      {
        enqueue,
        existingJobState: jest.fn().mockResolvedValue(undefined),
        isQueueActive: () => queueActive,
      } as unknown as IngressEnqueueService,
      {
        getPlugin: () => undefined,
        isRestorePending: () => false,
        restorePendingIds: () => [],
      } as unknown as PluginLoaderService,
      { resolve: jest.fn().mockResolvedValue({ enabled: true }) } as unknown as PluginInstanceService,
    );
    reconcilers.push(created);
    return created;
  };

  /** A redrive whose take of the dead letter waits until `release`; `reached` resolves once it is there. */
  const redriveHeldAtTake = (enqueue: jest.Mock) => {
    let atTake!: () => void;
    const reached = new Promise<void>(resolve => (atTake = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    const update = failures.update.bind(failures) as (criteria: object, partial: object) => Promise<unknown>;
    const held = Object.create(failures) as Repository<IntegrationDeliveryFailure>;
    held.update = (async (criteria: object, partial: object) => {
      if ('claimedAt' in criteria) {
        atTake();
        await released;
      }
      return update(criteria, partial);
    }) as never;
    return {
      service: new RedriveService(held, events, { enqueue } as unknown as IngressEnqueueService),
      reached,
      release,
    };
  };

  it('leaves the event pending when its take loses to the reconciler, which replays it again once its job is lost', async () => {
    const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const redrive = redriveHeldAtTake(redriveEnqueue);
    let redriveRun!: Promise<{ redriven: number; remaining: number; batchSize: number }>;
    // The reconciler finds no job and queues a replay under the delivery id; the redrive reads the dead letter meanwhile.
    const replay = jest.fn(async (): Promise<EnqueueOutcome> => {
      redriveRun = redrive.service.redriveInstance('plug', 'inst', 'sess-1');
      await redrive.reached;
      return { outcome: 'queued' };
    });
    // Counts the replay against the event's budget, then retires the dead letter before the redrive takes it.
    await reconciler(replay, true).sweep(OPTS);
    redrive.release();

    await expect(redriveRun).resolves.toEqual({ redriven: 0, remaining: 0, batchSize: 100 });
    expect(redriveEnqueue).not.toHaveBeenCalled();
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({
      dispatchState: 'pending',
      dispatchAttempts: 2,
      payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
    });
    // Redis then loses that replay, the case the reconciler exists for: the next sweep queues it again.
    const again = jest.fn().mockResolvedValue({ outcome: 'queued' });
    await reconciler(again, true).sweep(OPTS, LATER());
    expect(again).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: 'd-1' }), 'd-1', expect.any(AbortSignal));
  });

  it('leaves the event to the redrive that took the row, which hands it back when its dispatch fails', async () => {
    const lateEnqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    const late = redriveHeldAtTake(lateEnqueue);
    let inDispatch!: () => void;
    const dispatching = new Promise<void>(resolve => (inDispatch = resolve));
    let finish!: (outcome: EnqueueOutcome) => void;
    const first = new RedriveService(failures, events, {
      enqueue: jest.fn(() => {
        inDispatch();
        return new Promise<EnqueueOutcome>(resolve => (finish = resolve));
      }),
    } as unknown as IngressEnqueueService);

    const lateRun = late.service.redriveInstance('plug', 'inst', 'sess-1');
    await late.reached;
    const firstRun = first.redriveInstance('plug', 'inst', 'sess-1');
    await dispatching;
    late.release();
    // Its take meets the first redrive's: it leaves the row and the event alone.
    await expect(lateRun).resolves.toEqual({ redriven: 0, remaining: 1, batchSize: 100 });
    finish({ outcome: 'failed', error: 'plugin unavailable' });
    await expect(firstRun).resolves.toEqual({ redriven: 0, remaining: 1, batchSize: 100 });

    expect(lateEnqueue).not.toHaveBeenCalled();
    expect(await failures.findOneByOrFail({ deliveryId: 'd-1' })).toMatchObject({ redriven: false, claimedAt: null });
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({ dispatchState: 'pending' });
    // Replayed by the reconciler as well as redrivable, as before either redrive ran.
    const replay = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    await reconciler(replay, false).sweep(OPTS, LATER());
    expect(replay).toHaveBeenCalledTimes(1);
  });
});
