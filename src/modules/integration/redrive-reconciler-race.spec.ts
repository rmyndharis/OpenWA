import { DataSource, Repository } from 'typeorm';
import { IngressEvent } from './entities/ingress-event.entity';
import { IntegrationDeliveryFailure } from './entities/integration-delivery-failure.entity';
import { PluginInstance } from './entities/plugin-instance.entity';
import { IngressReconcilerService, IngressReconcilerOptions } from './ingress-reconciler.service';
import { EnqueueOutcome, IngressEnqueueService } from './ingress-enqueue.service';
import { PluginInstanceService } from './plugin-instance.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { RedriveService } from './redrive.service';
import { IngressProcessor } from '../queue/processors/ingress.processor';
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

  it('skips redrive enqueue and retires the dead letter when the reconciler already dispatched the event before retiring it', async () => {
    // Reconciler delivers inline and marks ingress_events dispatched (payload: null), pausing right before
    // retireOpenDeadLetters; Redrive claims the still-open DLQ row in that window.
    const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    const redriveSvc = new RedriveService(failures, events, {
      enqueue: redriveEnqueue,
    } as unknown as IngressEnqueueService);

    let pauseBeforeRetire!: () => void;
    const atRetire = new Promise<void>(resolve => (pauseBeforeRetire = resolve));
    let allowRetire!: () => void;
    const retireAllowed = new Promise<void>(resolve => (allowRetire = resolve));

    const origFailuresUpdate = failures.update.bind(failures) as (
      criteria: object,
      partial: object,
    ) => Promise<unknown>;
    const gatedFailures = Object.create(failures) as Repository<IntegrationDeliveryFailure>;
    gatedFailures.update = (async (criteria: object, partial: object) => {
      if ((partial as { redriven?: boolean }).redriven === true) {
        pauseBeforeRetire();
        await retireAllowed;
      }
      return origFailuresUpdate(criteria, partial);
    }) as never;

    const replayEnqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    const rec = new IngressReconcilerService(
      events,
      gatedFailures,
      {
        enqueue: replayEnqueue,
        existingJobState: jest.fn().mockResolvedValue(undefined),
        isQueueActive: () => false,
      } as unknown as IngressEnqueueService,
      {
        getPlugin: () => undefined,
        isRestorePending: () => false,
        restorePendingIds: () => [],
      } as unknown as PluginLoaderService,
      { resolve: jest.fn().mockResolvedValue({ enabled: true }) } as unknown as PluginInstanceService,
    );
    reconcilers.push(rec);

    const sweepRun = rec.sweep(OPTS);
    await atRetire;

    // Event is already dispatched + payload cleared, while DLQ row is still open (retire paused).
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({ dispatchState: 'dispatched', payload: null });
    const redriveResult = await redriveSvc.redriveInstance('plug', 'inst', 'sess-1');
    allowRetire();
    await sweepRun;

    expect(replayEnqueue).toHaveBeenCalledTimes(1);
    expect(redriveEnqueue).not.toHaveBeenCalled();
    expect(redriveResult).toEqual({ redriven: 0, remaining: 0, batchSize: 100 });
    expect(await failures.findOneByOrFail({ deliveryId: 'd-1' })).toMatchObject({ redriven: true, claimedAt: null });
  });

  it('prevents reconciler from replaying or retiring a dead letter that redrive already claimed', async () => {
    // Redrive has claimed the DLQ row (active claimedAt) and has not yet flipped ingress_events from 'pending'.
    const claimTime = new Date();
    await failures.update({ deliveryId: 'd-1', redriven: false }, { claimedAt: claimTime });

    const replayEnqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    const stats = await reconciler(replayEnqueue, false).sweep(OPTS);

    expect(replayEnqueue).not.toHaveBeenCalled();
    expect(stats.replayed).toBe(0);
    expect(stats.skipped).toBeGreaterThanOrEqual(1);
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({ dispatchState: 'pending' });
    const dlqAfterPendingSkip = await failures.findOneByOrFail({ deliveryId: 'd-1' });
    expect(dlqAfterPendingSkip.redriven).toBe(false);
    expect(dlqAfterPendingSkip.claimedAt).not.toBeNull();

    // Even when a live queue job is found, reconciler must not retire a DLQ row carrying an active claim.
    const liveQueueRec = new IngressReconcilerService(
      events,
      failures,
      {
        enqueue: replayEnqueue,
        existingJobState: jest.fn().mockResolvedValue('active'),
        isQueueActive: () => true,
      } as unknown as IngressEnqueueService,
      {
        getPlugin: () => undefined,
        isRestorePending: () => false,
        restorePendingIds: () => [],
      } as unknown as PluginLoaderService,
      { resolve: jest.fn().mockResolvedValue({ enabled: true }) } as unknown as PluginInstanceService,
    );
    reconcilers.push(liveQueueRec);
    await liveQueueRec.sweep(OPTS);

    const dlqAfterLiveJob = await failures.findOneByOrFail({ deliveryId: 'd-1' });
    expect(dlqAfterLiveJob.redriven).toBe(false);
    expect(dlqAfterLiveJob.claimedAt).not.toBeNull();
  });

  it('still redrives a dead letter whose ingress_events row is terminally failed', async () => {
    await events.update({ id: 'ev-1' }, { dispatchState: 'failed', payload: null });
    const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    const redriveSvc = new RedriveService(failures, events, {
      enqueue: redriveEnqueue,
    } as unknown as IngressEnqueueService);

    const res = await redriveSvc.redriveInstance('plug', 'inst', 'sess-1');
    expect(res).toEqual({ redriven: 1, remaining: 0, batchSize: 100 });
    expect(redriveEnqueue).toHaveBeenCalledTimes(1);
    expect(await failures.findOneByOrFail({ deliveryId: 'd-1' })).toMatchObject({ redriven: true, claimedAt: null });
  });

  it('terminates deadLetterAgedPending without looping when a full batch of aged pending events have active redrive claims', async () => {
    // Seed a second aged pending event + actively claimed DLQ row so claimed count === batchSize (2).
    await events
      .createQueryBuilder()
      .insert()
      .values({
        id: 'ev-2',
        instanceId: 'inst',
        pluginId: 'plug',
        providerDeliveryId: 'd-2',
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
      deliveryId: 'd-2',
      attempts: 1,
      lastError: 'inline ingress dispatch failed',
      payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
      claimedAt: new Date(),
    });
    await failures.update({ deliveryId: 'd-1', redriven: false }, { claimedAt: new Date() });

    const rec = reconciler(jest.fn().mockResolvedValue({ outcome: 'dispatched' }), false);
    const retired = await rec.deadLetterAgedPending(new Date(Date.now() + 60_000), 2);

    expect(retired).toBe(0);
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({ dispatchState: 'pending' });
    expect(await events.findOneByOrFail({ id: 'ev-2' })).toMatchObject({ dispatchState: 'pending' });
    expect(await failures.count({ where: { redriven: false } })).toBe(2);
  });

  it('redrives a dead letter written by the BullMQ worker after exhausting attempts', async () => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    await failures.clear();
    const processor = new IngressProcessor(
      {
        isRestorePending: () => false,
        dispatchWebhookForInstance: jest.fn().mockRejectedValue(new Error('plugin down')),
      } as never,
      failures,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
      events,
    );
    await expect(
      processor.process({
        id: 'ing-d-1',
        name: 'ingress',
        attemptsMade: 2,
        opts: { attempts: 3 },
        data: {
          pluginId: 'plug',
          instanceId: 'inst',
          route: 'chatwoot',
          deliveryId: 'd-1',
          sessionId: 'sess-1',
          payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        },
      } as never),
    ).rejects.toThrow('plugin down');

    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({ dispatchState: 'failed', payload: null });

    const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const svc = new RedriveService(failures, events, {
      enqueue: redriveEnqueue,
      existingJobState: jest.fn().mockResolvedValue('failed'),
    } as unknown as IngressEnqueueService);
    const res = await svc.redriveInstance('plug', 'inst', 'sess-1');

    expect(res).toEqual({ redriven: 1, remaining: 0, batchSize: 100 });
    expect(redriveEnqueue).toHaveBeenCalledTimes(1);
    expect(await failures.findOneByOrFail({ deliveryId: 'd-1' })).toMatchObject({ redriven: true, claimedAt: null });
  });

  it('redrives again when a previously queued redrive job fails in the BullMQ worker', async () => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    const firstEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const firstSvc = new RedriveService(failures, events, {
      enqueue: firstEnqueue,
      existingJobState: jest.fn().mockResolvedValue(undefined),
    } as unknown as IngressEnqueueService);

    expect(await firstSvc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({
      redriven: 1,
      remaining: 0,
      batchSize: 100,
    });
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({
      dispatchState: 'failed',
      payload: null,
      lastDispatchAt: null,
    });

    // The queued redrive job fails its final attempt in the worker, creating a new DLQ row.
    const processor = new IngressProcessor(
      {
        isRestorePending: () => false,
        dispatchWebhookForInstance: jest.fn().mockRejectedValue(new Error('still failing')),
      } as never,
      failures,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
      events,
    );
    await expect(
      processor.process({
        id: 'redrive:f1:0:uuid',
        name: 'ingress',
        attemptsMade: 2,
        opts: { attempts: 3 },
        data: {
          pluginId: 'plug',
          instanceId: 'inst',
          route: 'chatwoot',
          deliveryId: 'd-1',
          sessionId: 'sess-1',
          payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        },
      } as never),
    ).rejects.toThrow('still failing');

    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({ dispatchState: 'failed', payload: null });

    const secondEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const secondSvc = new RedriveService(failures, events, {
      enqueue: secondEnqueue,
      existingJobState: jest.fn().mockResolvedValue('failed'),
    } as unknown as IngressEnqueueService);

    expect(await secondSvc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({
      redriven: 1,
      remaining: 0,
      batchSize: 100,
    });
    expect(secondEnqueue).toHaveBeenCalledTimes(1);
  });

  it('redrives a pre-upgrade legacy queue-failed row where dispatchState is dispatched with null lastDispatchAt', async () => {
    await events.update({ id: 'ev-1' }, { dispatchState: 'dispatched', payload: null, lastDispatchAt: null });

    const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const svc = new RedriveService(failures, events, {
      enqueue: redriveEnqueue,
      existingJobState: jest.fn().mockResolvedValue('failed'),
    } as unknown as IngressEnqueueService);

    expect(await svc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({ redriven: 1, remaining: 0, batchSize: 100 });
    expect(redriveEnqueue).toHaveBeenCalledTimes(1);
    expect(await failures.findOneByOrFail({ deliveryId: 'd-1' })).toMatchObject({ redriven: true, claimedAt: null });
  });

  it('does not enqueue a duplicate redrive job when the reconciler already queued a live or completed BullMQ job', async () => {
    for (const state of ['waiting', 'completed'] as const) {
      await events.update(
        { id: 'ev-1' },
        {
          dispatchState: 'pending',
          payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
          lastDispatchAt: null,
        },
      );
      await failures.update({ deliveryId: 'd-1' }, { redriven: false, claimedAt: null });

      const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
      const svc = new RedriveService(failures, events, {
        enqueue: redriveEnqueue,
        existingJobState: jest.fn().mockResolvedValue(state),
      } as unknown as IngressEnqueueService);

      const res = await svc.redriveInstance('plug', 'inst', 'sess-1');
      expect(res).toEqual({ redriven: 0, remaining: 0, batchSize: 100 });
      expect(redriveEnqueue).not.toHaveBeenCalled();
      expect(await failures.findOneByOrFail({ deliveryId: 'd-1' })).toMatchObject({ redriven: true, claimedAt: null });

      const ev = await events.findOneByOrFail({ id: 'ev-1' });
      if (state === 'waiting') {
        expect(ev.dispatchState).toBe('pending');
        expect(ev.payload).not.toBeNull();
      } else {
        expect(ev.dispatchState).toBe('dispatched');
        expect(ev.payload).toBeNull();
        expect(ev.lastDispatchAt).toBeInstanceOf(Date);
      }
    }
  });

  it('does not flip a worker-settled event back to pending when holdEvent, retireSettled, and restoreEvent interleave', async () => {
    const processor = new IngressProcessor(
      {
        isRestorePending: () => false,
        dispatchWebhookForInstance: jest.fn().mockResolvedValue(undefined),
      } as never,
      failures,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
      events,
    );

    const redriveEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const svc = new RedriveService(failures, events, {
      enqueue: redriveEnqueue,
      // While redrive inspects the live job after holding the event, the worker finishes and settles the row.
      existingJobState: jest.fn(async () => {
        await processor.process({
          id: 'ing-d-1',
          name: 'ingress',
          attemptsMade: 0,
          opts: { attempts: 3 },
          data: {
            pluginId: 'plug',
            instanceId: 'inst',
            route: 'chatwoot',
            deliveryId: 'd-1',
            sessionId: 'sess-1',
            payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
          },
        } as never);
        return 'active';
      }),
    } as unknown as IngressEnqueueService);

    expect(await svc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({ redriven: 0, remaining: 0, batchSize: 100 });
    expect(redriveEnqueue).not.toHaveBeenCalled();
    const settled = await events.findOneByOrFail({ id: 'ev-1' });
    expect(settled.dispatchState).toBe('dispatched');
    expect(settled.payload).toBeNull();
    expect(settled.lastDispatchAt).toBeInstanceOf(Date);
  });

  it('settles a queued redrive to dispatched when the worker succeeds, and still redrives if a re-failed redrive misses retireDeadLettered', async () => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    const firstEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const firstSvc = new RedriveService(failures, events, {
      enqueue: firstEnqueue,
      existingJobState: jest.fn().mockResolvedValue(undefined),
    } as unknown as IngressEnqueueService);

    expect(await firstSvc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({
      redriven: 1,
      remaining: 0,
      batchSize: 100,
    });
    expect(await events.findOneByOrFail({ id: 'ev-1' })).toMatchObject({
      dispatchState: 'failed',
      payload: null,
      lastDispatchAt: null,
    });

    // Simulate the queued redrive failing its final attempt while retireDeadLettered hits a transient DB error.
    const failingEvents = Object.create(events) as Repository<IngressEvent>;
    failingEvents.update = jest.fn().mockRejectedValue(new Error('db busy')) as never;
    const failingProcessor = new IngressProcessor(
      {
        isRestorePending: () => false,
        dispatchWebhookForInstance: jest.fn().mockRejectedValue(new Error('still failing')),
      } as never,
      failures,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
      failingEvents,
    );
    await expect(
      failingProcessor.process({
        id: 'redrive:f1:0:uuid',
        name: 'ingress',
        attemptsMade: 2,
        opts: { attempts: 3 },
        data: {
          pluginId: 'plug',
          instanceId: 'inst',
          route: 'chatwoot',
          deliveryId: 'd-1',
          sessionId: 'sess-1',
          payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        },
      } as never),
    ).rejects.toThrow('still failing');

    // A second redrive must still replay the new DLQ row rather than mistaking it for already dispatched.
    const secondEnqueue = jest.fn().mockResolvedValue({ outcome: 'queued' });
    const secondSvc = new RedriveService(failures, events, {
      enqueue: secondEnqueue,
      existingJobState: jest.fn().mockResolvedValue('failed'),
    } as unknown as IngressEnqueueService);
    expect(await secondSvc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({
      redriven: 1,
      remaining: 0,
      batchSize: 100,
    });
    expect(secondEnqueue).toHaveBeenCalledTimes(1);

    // Once the redrive job succeeds in the worker, retireSettled transitions 'failed' -> 'dispatched' with lastDispatchAt.
    const succeedingProcessor = new IngressProcessor(
      {
        isRestorePending: () => false,
        dispatchWebhookForInstance: jest.fn().mockResolvedValue(undefined),
      } as never,
      failures,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
      events,
    );
    await succeedingProcessor.process({
      id: 'redrive:f2:0:uuid',
      name: 'ingress',
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: {
        pluginId: 'plug',
        instanceId: 'inst',
        route: 'chatwoot',
        deliveryId: 'd-1',
        sessionId: 'sess-1',
        payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
      },
    } as never);

    const finalEvent = await events.findOneByOrFail({ id: 'ev-1' });
    expect(finalEvent.dispatchState).toBe('dispatched');
    expect(finalEvent.payload).toBeNull();
    expect(finalEvent.lastDispatchAt).toBeInstanceOf(Date);
  });

  it('preserves worker settlement when a queued redrive finishes before RedriveService retires its held payload', async () => {
    const processor = new IngressProcessor(
      {
        isRestorePending: () => false,
        dispatchWebhookForInstance: jest.fn().mockResolvedValue(undefined),
      } as never,
      failures,
      { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
      {} as never,
      events,
    );
    const fastEnqueue = jest.fn(async () => {
      await processor.process({
        id: 'redrive:fast:0:uuid',
        name: 'ingress',
        attemptsMade: 0,
        opts: { attempts: 3 },
        data: {
          pluginId: 'plug',
          instanceId: 'inst',
          route: 'chatwoot',
          deliveryId: 'd-1',
          sessionId: 'sess-1',
          payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        },
      } as never);
      return { outcome: 'queued' as const };
    });

    const svc = new RedriveService(failures, events, {
      enqueue: fastEnqueue,
      existingJobState: jest.fn().mockResolvedValue(undefined),
    } as unknown as IngressEnqueueService);
    expect(await svc.redriveInstance('plug', 'inst', 'sess-1')).toEqual({ redriven: 1, remaining: 0, batchSize: 100 });

    const settled = await events.findOneByOrFail({ id: 'ev-1' });
    expect(settled.dispatchState).toBe('dispatched');
    expect(settled.payload).toBeNull();
    expect(settled.lastDispatchAt).toBeInstanceOf(Date);
  });

  it('writes a replacement unclaimed DLQ row in ensureDeadLetterRow when the only existing open row is actively claimed by redrive', async () => {
    // Mark the existing DLQ row actively claimed by RedriveService while the queue job has already failed.
    await failures.update({ deliveryId: 'd-1', redriven: false }, { claimedAt: new Date() });
    await events.update({ id: 'ev-1' }, { dispatchState: 'pending' });

    const rec = new IngressReconcilerService(
      events,
      failures,
      {
        enqueue: jest.fn(),
        existingJobState: jest.fn().mockResolvedValue('failed'),
        isQueueActive: () => true,
      } as unknown as IngressEnqueueService,
      {
        getPlugin: () => undefined,
        isRestorePending: () => false,
        restorePendingIds: () => [],
      } as unknown as PluginLoaderService,
      { resolve: jest.fn().mockResolvedValue({ enabled: true }) } as unknown as PluginInstanceService,
    );
    reconcilers.push(rec);

    await rec.sweep(OPTS);

    const openRows = await failures.find({ where: { deliveryId: 'd-1', redriven: false } });
    expect(openRows).toHaveLength(2);
    expect(openRows.some(r => r.claimedAt === null)).toBe(true);
    expect(openRows.some(r => r.claimedAt !== null)).toBe(true);
    expect((await events.findOneByOrFail({ id: 'ev-1' })).dispatchState).toBe('failed');
  });
});
