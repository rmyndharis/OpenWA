import { DataSource, IsNull, Repository } from 'typeorm';
import { IngressEvent } from './entities/ingress-event.entity';
import { IntegrationDeliveryFailure } from './entities/integration-delivery-failure.entity';
import { PluginInstance } from './entities/plugin-instance.entity';
import { IngressReconcilerService, IngressReconcilerOptions } from './ingress-reconciler.service';
import { AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000 } from '../../database/migrations/1793000000000-AddOpenIntegrationDeliveryFailureUniqueIndex';
import { IngressEnqueueService, sanitizeIngressJobId, saveOrRefreshOpenDeadLetter } from './ingress-enqueue.service';
import { PluginInstanceService } from './plugin-instance.service';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { RedriveService } from './redrive.service';
import { INGRESS_SHUTDOWN_WAIT_MS } from './integration.constants';
import { IngressJobData } from '../queue/processors/ingress.processor';
import { ConfigService } from '@nestjs/config';
import * as offThreadReads from '../../database/off-thread-reads';

const OPTS: IngressReconcilerOptions = { intervalMs: 60_000, graceMs: 60_000, batchSize: 50, maxAttempts: 5 };

const minutesAgo = (m: number): Date => new Date(Date.now() - m * 60_000);
const secondsAgo = (s: number): Date => new Date(Date.now() - s * 1000);

describe('IngressReconcilerService.sweep', () => {
  let ds: DataSource;
  let events: Repository<IngressEvent>;
  let failures: Repository<IntegrationDeliveryFailure>;
  let enqueue: jest.Mock;
  let getPlugin: jest.Mock;
  let restoring: Set<string>;
  // What the loader reports as still restoring when a batch is selected. The per-row check reads
  // `restoring` directly, so a test can make the two disagree, as they do when a restore begins during a pass.
  let restoringIds: () => string[];
  let resolveInstance: jest.Mock;
  let service: IngressReconcilerService;
  let seq: number;

  const loaderDouble = (): PluginLoaderService =>
    ({
      getPlugin,
      isRestorePending: (id: string) => restoring.has(id),
      restorePendingIds: () => restoringIds(),
    }) as unknown as PluginLoaderService;

  beforeEach(async () => {
    seq = 0;
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [IngressEvent, IntegrationDeliveryFailure, PluginInstance],
      synchronize: true,
    });
    await ds.initialize();
    events = ds.getRepository(IngressEvent);
    failures = ds.getRepository(IntegrationDeliveryFailure);
    await ds
      .getRepository(PluginInstance)
      .save({ id: 'plug:inst', pluginId: 'plug', instanceId: 'inst', secret: 's', enabled: true });
    // A replay dispatched inline (the queue off, or the add fell back to it): the plugin has the delivery. The cases
    // about a queued replay set 'queued' themselves.
    enqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    getPlugin = jest.fn().mockReturnValue(undefined);
    restoring = new Set();
    restoringIds = () => [...restoring];
    resolveInstance = jest.fn().mockResolvedValue({ enabled: true });
    service = new IngressReconcilerService(
      events,
      failures,
      {
        enqueue,
        existingJobState: jest.fn().mockResolvedValue(undefined),
        isQueueActive: jest.fn().mockReturnValue(false),
      } as unknown as IngressEnqueueService,
      loaderDouble(),
      { resolve: resolveInstance } as unknown as PluginInstanceService,
    );
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    if (ds.isInitialized) await ds.destroy();
  });

  // queryBuilder insert (not repo.save) so createdAt is set explicitly and the test controls the
  // grace window rather than the @CreateDateColumn "now" default.
  const insertEvent = async (over: Partial<IngressEvent> = {}): Promise<string> => {
    const n = ++seq;
    await events
      .createQueryBuilder()
      .insert()
      .values({
        id: `ev-${n}`,
        instanceId: 'inst',
        pluginId: 'plug',
        providerDeliveryId: `d-${n}`,
        route: 'chatwoot',
        payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
        sessionId: 'sess-1',
        dispatchState: 'pending',
        dispatchAttempts: 0,
        createdAt: minutesAgo(5),
        ...over,
      })
      .execute();
    return `ev-${n}`;
  };
  const stored = (id: string) => events.findOneByOrFail({ id });
  const enqueuedJobs = () => enqueue.mock.calls as Array<[IngressJobData, string]>;

  it('keeps the provider id through reconciliation, a failed dispatch, and redrive', async () => {
    await insertEvent({
      providerDeliveryId: 'body-specific-key',
      payload: { headers: {}, query: {}, body: '{}', rawBody: '{}', providerDeliveryId: 'provider-17' },
      dispatchAttempts: 4,
    });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'unavailable' });

    await service.sweep(OPTS);
    const [first] = enqueuedJobs()[0];
    expect(first).toMatchObject({ deliveryId: 'body-specific-key', payload: { providerDeliveryId: 'provider-17' } });
    expect((await failures.find())[0]).toMatchObject({
      deliveryId: 'body-specific-key',
      payload: { ingress: { providerDeliveryId: 'provider-17' } },
    });

    enqueue.mockResolvedValue({ outcome: 'queued' });
    const redrive = new RedriveService(failures, events, { enqueue } as unknown as IngressEnqueueService);
    expect((await redrive.redriveInstance('plug', 'inst', 'sess-1')).redriven).toBe(1);
    const [replayed] = enqueuedJobs()[1];
    expect(replayed).toMatchObject({ deliveryId: 'body-specific-key', payload: { providerDeliveryId: 'provider-17' } });
  });

  // SQLite serves every caller on one connection: a write another request makes while an implicit save
  // transaction is open becomes part of it, and the rollback of a failed insert would discard it too.
  it('does not roll back a concurrent write when writing a dead letter fails', async () => {
    await insertEvent({ dispatchAttempts: 4 });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'unavailable' });
    const instances = ds.getRepository(PluginInstance);
    let beside = Promise.resolve();
    ds.subscribers.push({
      listenTo: () => IntegrationDeliveryFailure,
      beforeInsert: () => {
        beside = (async () => {
          await instances.update('plug:inst', { enabled: false });
        })();
        throw new Error('abort dead letter');
      },
    });

    expect(await service.sweep(OPTS)).toMatchObject({ scanned: 1, skipped: 1 });
    await beside;
    expect((await instances.findOneByOrFail({ id: 'plug:inst' })).enabled).toBe(false);
  });

  it('replays a stale pending event with its original deliveryId as jobId, then marks it dispatched', async () => {
    const id = await insertEvent();

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 1, replayed: 1, failed: 0 });
    expect(enqueuedJobs()).toHaveLength(1);
    const [data, jobId] = enqueuedJobs()[0];
    expect(jobId).toBe('d-1'); // idempotent against a job the crashed live path may have enqueued
    expect(data).toMatchObject({
      pluginId: 'plug',
      instanceId: 'inst',
      route: 'chatwoot',
      deliveryId: 'd-1',
      sessionId: 'sess-1',
      payload: { headers: {}, query: {}, body: '{}', rawBody: '{}' },
    });
    const event = await stored(id);
    expect(event.dispatchState).toBe('dispatched');
    expect(event.lastDispatchAt).toBeInstanceOf(Date);
  });

  it('replays the persisted HTTP method, and carries it into the dead-letter row', async () => {
    await insertEvent({
      payload: { headers: {}, query: {}, body: '{}', rawBody: '{}', method: 'PUT' },
      dispatchAttempts: 4,
    });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'sandbox 5xx' });

    await service.sweep(OPTS);

    const [data] = enqueuedJobs()[0];
    expect(data.method).toBe('PUT');
    expect(data.payload).toEqual({ headers: {}, query: {}, body: '{}', rawBody: '{}' });
    const [dlq] = await failures.find({ where: { deliveryId: 'd-1' } });
    expect((dlq.payload as { method?: string }).method).toBe('PUT');
  });

  // With the queue off no job can vanish, so the budget is spent by failed replays alone: a row the live path already
  // failed once, with one replay left in its budget, gets that replay before the failure goes terminal.
  it('gives a row the one replay its budget allows when the queue is off, then dead-letters it', async () => {
    const id = await insertEvent({ dispatchAttempts: 1, lastDispatchAt: minutesAgo(5) });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'sandbox 5xx' });

    const stats = await service.sweep({ ...OPTS, maxAttempts: 1 });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ scanned: 1, replayed: 0, failed: 1 });
    expect(await stored(id)).toMatchObject({ dispatchState: 'failed', payload: null });
    expect(await failures.count({ where: { deliveryId: 'd-1' } })).toBe(1);
  });

  it('retires the row payload once the replay is dispatched (the job data already carried it)', async () => {
    const id = await insertEvent();

    await service.sweep(OPTS);

    // The replay itself was built from the full stored payload…
    expect(enqueuedJobs()[0][0].payload).toEqual({ headers: {}, query: {}, body: '{}', rawBody: '{}' });
    // …and the dedup row then slimmed down — the dispatch tier owns the payload from here.
    expect((await stored(id)).payload).toBeNull();
  });

  it('replays the healthy rows behind one whose stored payload is not JSON', async () => {
    // Only an imported or hand-edited row can hold such text. Read with the batch it failed the whole
    // read, so no row behind it was ever replayed and every sweep failed the same way.
    const unreadable = await insertEvent({ createdAt: minutesAgo(10) });
    const healthy = await insertEvent();
    await ds.query(`UPDATE ingress_events SET payload = '{oops' WHERE id = ?`, [unreadable]);

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ replayed: 1, failed: 0 });
    expect(enqueuedJobs().map(([, jobId]) => jobId)).toEqual(['d-2']);
    expect((await stored(healthy)).dispatchState).toBe('dispatched');
    expect(await ds.query(`SELECT "dispatchState", payload FROM ingress_events WHERE id = ?`, [unreadable])).toEqual([
      { dispatchState: 'pending', payload: '{oops' },
    ]);
  });

  it('replays a healthy row behind a whole batch of rows whose payload cannot be read', async () => {
    // Oldest first, a full batch of them heads every sweep: nothing behind it would ever be replayed.
    const unreadable: string[] = [];
    for (let i = 0; i < OPTS.batchSize; i++) unreadable.push(await insertEvent({ createdAt: minutesAgo(30) }));
    const healthy = await insertEvent();
    for (const id of unreadable) await ds.query(`UPDATE ingress_events SET payload = '{oops' WHERE id = ?`, [id]);

    const first = await service.sweep(OPTS);
    expect(first).toMatchObject({ replayed: 0, skipped: OPTS.batchSize });
    expect((await stored(healthy)).dispatchState).toBe('pending');

    const second = await service.sweep(OPTS);
    expect(second).toMatchObject({ replayed: 1, failed: 0 });
    expect((await stored(healthy)).dispatchState).toBe('dispatched');
    // No budget of the unreadable rows was spent, and they are looked at again once the hour is over.
    expect(await ds.query(`SELECT DISTINCT "dispatchAttempts" FROM ingress_events WHERE payload = '{oops'`)).toEqual([
      { dispatchAttempts: 0 },
    ]);
    const later = new Date(Date.now() + 61 * 60_000);
    const third = await service.sweep(OPTS, later);
    expect(third.skipped).toBe(OPTS.batchSize);
  });

  it('sets aside a row whose payload is text that reads like a connection error', async () => {
    // The SyntaxError of JSON.parse quotes the start of the text, so by its message alone this row would
    // be taken for a database that said "not now" and kept at the head of every sweep.
    const unreadable: string[] = [];
    for (let i = 0; i < OPTS.batchSize; i++) unreadable.push(await insertEvent({ createdAt: minutesAgo(30) }));
    const healthy = await insertEvent();
    for (const id of unreadable) {
      await ds.query(`UPDATE ingress_events SET payload = 'connection reset by peer' WHERE id = ?`, [id]);
    }

    const first = await service.sweep(OPTS);
    expect(first).toMatchObject({ replayed: 0, skipped: OPTS.batchSize });
    const second = await service.sweep(OPTS);

    expect(second).toMatchObject({ replayed: 1, failed: 0 });
    expect((await stored(healthy)).dispatchState).toBe('dispatched');
  });

  it('reads a row again on the next sweep when the read failed because the database was busy', async () => {
    // Not a row that cannot be read: a lock or a dropped connection says nothing about its payload, and the
    // delivery is one the reconciler exists to replay within minutes.
    const id = await insertEvent();
    const real = events.findOneBy.bind(events);
    let failed = false;
    jest.spyOn(events, 'findOneBy').mockImplementation(((where: never) => {
      if (!failed) {
        failed = true;
        return Promise.reject(Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' }));
      }
      return real(where);
    }) as never);

    const first = await service.sweep(OPTS);
    expect(first).toMatchObject({ replayed: 0, skipped: 1 });

    const second = await service.sweep(OPTS);
    expect(second).toMatchObject({ replayed: 1, failed: 0 });
    expect((await stored(id)).dispatchState).toBe('dispatched');
  });

  it('skips a pending row whose payload is gone (nothing to replay from) without burning its budget', async () => {
    const id = await insertEvent({ payload: null });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 0, skipped: 0 }); // filtered out before it can hold a batch slot
    expect(enqueue).not.toHaveBeenCalled();
    const event = await stored(id);
    expect(event.dispatchState).toBe('pending');
    expect(event.dispatchAttempts).toBe(0);
  });

  it('does not let rows it cannot replay starve a later row of an enabled instance', async () => {
    await ds
      .getRepository(PluginInstance)
      .save({ id: 'plug:off', pluginId: 'plug', instanceId: 'off', secret: 's', enabled: false });
    resolveInstance.mockImplementation((_p: string, i: string) =>
      Promise.resolve(i === 'off' ? { enabled: false } : { enabled: true }),
    );
    const disabled = await insertEvent({ instanceId: 'off', createdAt: minutesAgo(10) });
    await insertEvent({ instanceId: 'gone', createdAt: minutesAgo(9) }); // instance deleted
    await insertEvent({ payload: null, createdAt: minutesAgo(8) });
    const live = await insertEvent({ createdAt: minutesAgo(5) });

    const stats = await service.sweep({ ...OPTS, batchSize: 3 });

    expect(stats.replayed).toBe(1);
    expect(enqueuedJobs().map(([d]) => d.instanceId)).toEqual(['inst']);
    expect((await stored(live)).dispatchState).toBe('dispatched');
    expect((await stored(disabled)).dispatchState).toBe('pending'); // replayed once re-enabled
  });

  it('re-derives the conversation lane from the manifest route instead of degrading per-instance', async () => {
    getPlugin.mockReturnValue({
      manifest: { ingress: [{ route: 'chatwoot', conversationId: { jsonPointer: '/conversation/id' } }] },
    });
    await insertEvent({ payload: { headers: {}, query: {}, body: '{}', rawBody: '{"conversation":{"id":"conv-9"}}' } });

    await service.sweep(OPTS);

    expect(enqueuedJobs()[0][0].providerConversationId).toBe('conv-9');
  });

  it('never touches dispatched or failed rows', async () => {
    await insertEvent({ dispatchState: 'dispatched' });
    await insertEvent({ dispatchState: 'failed', dispatchAttempts: 5 });

    const stats = await service.sweep(OPTS);

    expect(stats.scanned).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('does not sweep a pending row younger than the grace period', async () => {
    await insertEvent({ createdAt: secondsAgo(10) });

    const stats = await service.sweep(OPTS);

    expect(stats.scanned).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('cools down a row whose last attempt is still inside the grace window', async () => {
    await insertEvent({ createdAt: minutesAgo(5), lastDispatchAt: secondsAgo(10), dispatchAttempts: 1 });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 0, skipped: 1 });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('bounds the sweep to the batch size, oldest first', async () => {
    for (let i = 0; i < 5; i++) await insertEvent();
    const tight = { ...OPTS, batchSize: 3 };

    const stats = await service.sweep(tight);

    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(stats.replayed).toBe(3);
    expect(await events.count({ where: { dispatchState: 'pending' } })).toBe(2);
  });

  it('keeps a failed replay pending under the attempt budget and writes no DLQ row yet', async () => {
    const id = await insertEvent();
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'sandbox 5xx' });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 1, replayed: 0, failed: 1 });
    const event = await stored(id);
    expect(event.dispatchState).toBe('pending');
    expect(event.dispatchAttempts).toBe(1);
    expect(event.payload).not.toBeNull(); // the next sweep replays from it
    expect(await failures.count()).toBe(0);
  });

  it('marks the row failed (terminal) at the attempt budget, writes exactly one DLQ row, and never re-queues it', async () => {
    const id = await insertEvent({ dispatchAttempts: 4 });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'sandbox 5xx' });

    await service.sweep(OPTS);

    const event = await stored(id);
    expect(event.dispatchState).toBe('failed');
    expect(event.dispatchAttempts).toBe(5);
    expect(event.payload).toBeNull(); // retired — the DLQ row is the payload's new home
    const dlq = await failures.find({ where: { deliveryId: 'd-1' } });
    expect(dlq).toHaveLength(1);
    expect(dlq[0]).toMatchObject({
      direction: 'inbound',
      pluginId: 'plug',
      instanceId: 'inst',
      sessionId: 'sess-1',
      attempts: 5,
      lastError: 'sandbox 5xx',
      redriven: false,
    });
    expect((dlq[0].payload as { route?: string })?.route).toBe('chatwoot');

    // Terminal rows are out of the reconciler's scope for good: the next sweep leaves them alone.
    enqueue.mockClear();
    const stats = await service.sweep(OPTS);
    expect(stats.scanned).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('writes the DLQ row BEFORE retiring the payload on terminal failure (redrive never loses the payload)', async () => {
    await insertEvent({ dispatchAttempts: 4 });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'sandbox 5xx' });
    const saveSpy = jest.spyOn(failures, 'save');
    const updateSpy = jest.spyOn(events, 'update');

    await service.sweep(OPTS);

    expect(saveSpy).toHaveBeenCalledTimes(1);
    const failedUpdateCallIndex = updateSpy.mock.calls.findIndex(
      ([, partial]) => (partial as { dispatchState?: string }).dispatchState === 'failed',
    );
    expect(failedUpdateCallIndex).toBeGreaterThanOrEqual(0);
    expect(saveSpy.mock.invocationCallOrder[0]).toBeLessThan(updateSpy.mock.invocationCallOrder[failedUpdateCallIndex]);
    saveSpy.mockRestore();
    updateSpy.mockRestore();
  });

  it('does not write a second DLQ row when the live path already dead-lettered the delivery', async () => {
    await insertEvent({ dispatchAttempts: 4 });
    await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'inline dispatch failed',
        payload: null,
        redriven: false,
      }),
    );
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'still down' });

    await service.sweep(OPTS);

    expect(await failures.count({ where: { deliveryId: 'd-1' } })).toBe(1);
  });

  it('writes no redrivable DLQ row when the live-path row is redriven during the final replay', async () => {
    const id = await insertEvent({ dispatchAttempts: 4 });
    const live = await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'inline dispatch failed',
        payload: null,
        redriven: false,
      }),
    );
    // An operator redrive delivers the live-path row while this replay is failing: it closes the
    // pending event, then the row (RedriveService's order).
    enqueue.mockImplementation(async () => {
      await events.update({ id, dispatchState: 'pending' }, { dispatchState: 'dispatched', payload: null });
      await failures.update({ id: live.id }, { redriven: true });
      return { outcome: 'failed', error: 'still down' };
    });

    await service.sweep(OPTS);

    expect((await stored(id)).dispatchState).toBe('dispatched');
    expect(await failures.count({ where: { deliveryId: 'd-1', redriven: false } })).toBe(0);
  });

  it('counts the event as replayed when a redrive delivers it between the dead-letter check and the mark', async () => {
    const id = await insertEvent({ dispatchAttempts: 4 });
    const live = await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'inline dispatch failed',
        payload: null,
        redriven: false,
      }),
    );
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'still down' });
    // The check sees the live-path row open, so the sweep writes none; the redrive then lands.
    const count = failures.count.bind(failures);
    jest.spyOn(failures, 'count').mockImplementationOnce(async options => {
      const open = await count(options);
      await events.update({ id, dispatchState: 'pending' }, { dispatchState: 'dispatched', payload: null });
      await failures.update({ id: live.id }, { redriven: true });
      return open;
    });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 1, replayed: 1, failed: 0 });
    expect((await stored(id)).dispatchState).toBe('dispatched');
    expect(await failures.count({ where: { deliveryId: 'd-1', redriven: false } })).toBe(0);
  });

  it('still uses pre-dispatch CAS when queue mode is active so Redis-down inline fallback cannot double-dispatch', async () => {
    const id = await insertEvent();
    const svc = new IngressReconcilerService(
      events,
      failures,
      {
        enqueue,
        existingJobState: jest.fn().mockResolvedValue(null),
        isQueueActive: () => true,
      } as unknown as IngressEnqueueService,
      {
        isRestorePending: () => false,
        restorePendingIds: () => [],
        getPlugin: () => undefined,
      } as unknown as PluginLoaderService,
      {
        resolve: jest.fn().mockResolvedValue({ id: 'plug:inst', enabled: true, sessionScope: 'sess-1' }),
      } as unknown as PluginInstanceService,
    );
    const updateSpy = jest.spyOn(events, 'update');
    // Simulate a peer replica winning the CAS before this replica runs.
    updateSpy.mockResolvedValueOnce({ affected: 0, raw: [], generatedMaps: [] });

    const stats = await svc.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 1, skipped: 1, replayed: 0 });
    expect(enqueue).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledWith(
      { id, dispatchState: 'pending', dispatchAttempts: 0, lastDispatchAt: IsNull() },
      { lastDispatchAt: expect.any(Date) as Date },
    );
    updateSpy.mockRestore();
  });

  // As when shutdown begins while a reader thread reads a row ahead of its read: the row is not read, as one the pass
  // had not reached yet.
  describe('when shutdown begins during the read ahead of a row', () => {
    const shutDownDuringReadAhead = () => {
      let destroyed: Promise<void> | undefined;
      const warm = jest.spyOn(offThreadReads, 'warmFind').mockImplementation(() => {
        destroyed ??= service.onModuleDestroy();
        return Promise.resolve();
      });
      return { warm, destroyed: () => destroyed };
    };

    it('reads no row of the sweep', async () => {
      await insertEvent();
      const read = jest.spyOn(events, 'findOneBy');
      const { warm, destroyed } = shutDownDuringReadAhead();
      try {
        await service.sweep(OPTS);
        await destroyed();
        expect(warm).toHaveBeenCalledTimes(1);
        expect(read).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect((await stored('ev-1')).dispatchState).toBe('pending');
      } finally {
        warm.mockRestore();
        read.mockRestore();
      }
    });

    it('reads no row of the hand-off of aged pending events', async () => {
      await insertEvent();
      const read = jest.spyOn(events, 'findOneBy');
      const { warm, destroyed } = shutDownDuringReadAhead();
      try {
        expect(await service.deadLetterAgedPending(new Date())).toBe(0);
        await destroyed();
        expect(warm).toHaveBeenCalledTimes(1);
        expect(read).not.toHaveBeenCalled();
        expect(await failures.count()).toBe(0);
      } finally {
        warm.mockRestore();
        read.mockRestore();
      }
    });
  });

  describe('when another writer dead-letters the same event concurrently', () => {
    // Below any random UUID, so the sweep's own row always holds the higher id.
    const LOW_ID = '00000000-0000-4000-8000-000000000000';
    const otherDeadLetter = () =>
      failures.insert({
        id: LOW_ID,
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 0,
        lastError: 'not dispatched within the ingress dedup retention window',
        payload: null,
        redriven: false,
      });
    const openIds = async () => (await failures.find({ where: { deliveryId: 'd-1', redriven: false } })).map(f => f.id);

    beforeEach(() => enqueue.mockResolvedValue({ outcome: 'failed', error: 'still down' }));

    it('handles a concurrent dead-letter insert cleanly via the partial unique index and failure mark loss', async () => {
      const id = await insertEvent({ dispatchAttempts: 4 });
      const origSave = failures.save.bind(failures) as (entity: unknown, options?: unknown) => Promise<unknown>;
      jest.spyOn(failures, 'save').mockImplementationOnce((async (entity: unknown, options?: unknown) => {
        // Peer inserts open row between our count() check and save(); unique index rejects duplicate.
        await otherDeadLetter();
        return origSave(entity, options);
      }) as never);
      const origUpdate = events.update.bind(events);
      jest.spyOn(events, 'update').mockImplementation(async (criteria, partial) => {
        if ((partial as { dispatchState?: string }).dispatchState === 'failed') {
          await events.query(`UPDATE ingress_events SET "dispatchState" = 'failed', payload = NULL WHERE id = '${id}'`);
          return { affected: 0, raw: [], generatedMaps: [] };
        }
        return origUpdate(criteria, partial);
      });

      const stats = await service.sweep(OPTS);

      expect(stats).toMatchObject({ replayed: 0, failed: 1 });
      expect(await openIds()).toEqual([LOW_ID]);
      expect(await failures.count()).toBe(1);
    });

    it('preserves the single open dead letter when it wins the failure mark after a concurrent peer DLQ insert', async () => {
      const id = await insertEvent({ dispatchAttempts: 4 });
      const origSave = failures.save.bind(failures) as (entity: unknown, options?: unknown) => Promise<unknown>;
      jest.spyOn(failures, 'save').mockImplementationOnce((async (entity: unknown, options?: unknown) => {
        await otherDeadLetter();
        return origSave(entity, options);
      }) as never);

      await service.sweep(OPTS);

      expect(await openIds()).toEqual([LOW_ID]);
      expect(await stored(id)).toMatchObject({ dispatchState: 'failed', payload: null });
    });
  });

  it('writes a redrivable DLQ row on terminal failure when the only row for the id was already redriven', async () => {
    // An earlier delivery under the same id was dead-lettered and redriven; its event row aged out of
    // the dedup window, so the id was accepted again and this new event exhausted its replay budget.
    const old = await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'inline dispatch failed',
        payload: null,
        redriven: true,
      }),
    );
    const id = await insertEvent({ dispatchAttempts: 4 });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'sandbox 5xx' });

    await service.sweep(OPTS);

    const event = await stored(id);
    expect(event.dispatchState).toBe('failed');
    expect(event.payload).toBeNull();
    const open = await failures.find({ where: { deliveryId: 'd-1', redriven: false } });
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(old.id);
    expect(open[0]).toMatchObject({ attempts: 5, lastError: 'sandbox 5xx' });
    expect(open[0].payload).toMatchObject({ route: 'chatwoot', ingress: { rawBody: '{}' } });
  });

  it('retires the live-path DLQ row when the replay succeeds (no double delivery via redrive)', async () => {
    await insertEvent();
    const dlq = await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'inline dispatch failed',
        payload: null,
        redriven: false,
      }),
    );
    enqueue.mockResolvedValue({ outcome: 'dispatched' });

    await service.sweep(OPTS);

    expect((await failures.findOneByOrFail({ id: dlq.id })).redriven).toBe(true);
  });

  // The live path's add() succeeded but its outcome mark was lost, and the job then failed every
  // attempt: IngressProcessor already dead-lettered it. A replay under the same jobId is swallowed by
  // BullMQ as a duplicate (add() still resolves), so it must not count as delivered.
  describe('when the live path already queued a job for the delivery', () => {
    let queue: { add: jest.Mock; getJobState: jest.Mock; waitUntilReady: jest.Mock };
    let dispatchInline: jest.Mock;

    beforeEach(() => {
      queue = {
        add: jest.fn().mockResolvedValue(undefined),
        getJobState: jest.fn(),
        waitUntilReady: jest.fn().mockResolvedValue(undefined),
      };
      dispatchInline = jest.fn();
      const realEnqueue = new IngressEnqueueService(
        { dispatchWebhookForInstance: dispatchInline } as unknown as PluginLoaderService,
        { get: jest.fn().mockReturnValue(true) } as unknown as ConfigService,
        queue as never,
      );
      service = new IngressReconcilerService(events, failures, realEnqueue, loaderDouble(), {
        resolve: resolveInstance,
      } as unknown as PluginInstanceService);
    });

    const processorDeadLetter = () =>
      failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 3,
          lastError: 'no live sandbox host',
          payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
          redriven: false,
        }),
      );

    it('keeps the dead-letter row of a failed job redrivable and does not re-add the job', async () => {
      const id = await insertEvent();
      const dlq = await processorDeadLetter();
      queue.getJobState.mockResolvedValue('failed');

      const stats = await service.sweep(OPTS);

      expect(queue.getJobState).toHaveBeenCalledWith(sanitizeIngressJobId('d-1', 'plug\u0000inst'));
      expect(queue.add).not.toHaveBeenCalled();
      expect(stats).toMatchObject({ scanned: 1, replayed: 0, failed: 1 });
      expect((await failures.findOneByOrFail({ id: dlq.id })).redriven).toBe(false);
      expect(await failures.count({ where: { deliveryId: 'd-1' } })).toBe(1);
      const event = await stored(id);
      expect(event.dispatchState).toBe('failed');
      expect(event.payload).toBeNull();
    });

    it('writes the dead-letter row itself when the failed job left none, before retiring the payload', async () => {
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('failed');

      await service.sweep(OPTS);

      const [row] = await failures.find({ where: { deliveryId: 'd-1' } });
      expect(row).toMatchObject({ direction: 'inbound', redriven: false });
      expect(row.payload).toMatchObject({ route: 'chatwoot', ingress: { rawBody: '{}' } });
      expect((await stored(id)).dispatchState).toBe('failed');
    });

    it('writes its own dead-letter row when the only row for the id was already redriven', async () => {
      await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 3,
          lastError: 'no live sandbox host',
          payload: null,
          redriven: true,
        }),
      );
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('failed');

      await service.sweep(OPTS);

      const open = await failures.find({ where: { deliveryId: 'd-1', redriven: false } });
      expect(open).toHaveLength(1);
      expect(open[0].payload).toMatchObject({ route: 'chatwoot', ingress: { rawBody: '{}' } });
      expect((await stored(id)).dispatchState).toBe('failed');
    });

    it('retires its dead-letter row when a re-queued copy settles the event during the sweep', async () => {
      const id = await insertEvent();
      // The copy dispatches after the state read, before the dead-letter write, while no row is open.
      queue.getJobState.mockImplementation(async () => {
        await events.update({ id }, { dispatchState: 'dispatched', payload: null });
        return 'failed';
      });

      await service.sweep(OPTS);

      expect((await stored(id)).dispatchState).toBe('dispatched');
      expect(await failures.count({ where: { deliveryId: 'd-1', redriven: false } })).toBe(0);
    });

    it('counts the event as replayed when a redrive delivers it between the dead-letter check and the mark', async () => {
      const id = await insertEvent();
      const dlq = await processorDeadLetter();
      queue.getJobState.mockResolvedValue('failed');
      const count = failures.count.bind(failures);
      jest.spyOn(failures, 'count').mockImplementationOnce(async options => {
        const open = await count(options);
        await events.update({ id, dispatchState: 'pending' }, { dispatchState: 'dispatched', payload: null });
        await failures.update({ id: dlq.id }, { redriven: true });
        return open;
      });

      const stats = await service.sweep(OPTS);

      expect(stats).toMatchObject({ scanned: 1, replayed: 1, failed: 0 });
      expect((await stored(id)).dispatchState).toBe('dispatched');
      expect(await failures.count({ where: { deliveryId: 'd-1', redriven: false } })).toBe(0);
    });

    it('keeps the dead-letter row open when another sweep already marked the event failed', async () => {
      const id = await insertEvent();
      queue.getJobState
        .mockImplementationOnce(async () => {
          await processorDeadLetter();
          await events.update({ id }, { dispatchState: 'failed', payload: null });
          return 'failed';
        })
        .mockResolvedValue('unknown');

      await service.sweep(OPTS);

      expect((await stored(id)).dispatchState).toBe('failed');
      expect(await failures.count({ where: { deliveryId: 'd-1', redriven: false } })).toBe(1);
    });

    // 'dispatched' does not mean delivered: another node can mark it for a job that was still live, and
    // the job can then spend its attempts and be dead-lettered by the processor.
    it('keeps the processor dead-letter row open when the event was marked dispatched for a job that failed', async () => {
      const id = await insertEvent();
      queue.getJobState
        .mockImplementationOnce(async () => {
          await events.update({ id }, { dispatchState: 'dispatched', payload: null });
          await processorDeadLetter();
          return 'failed';
        })
        .mockResolvedValue('unknown');

      const stats = await service.sweep(OPTS);

      expect(stats).toMatchObject({ scanned: 1, replayed: 0, failed: 1 });
      expect(await failures.count({ where: { deliveryId: 'd-1', redriven: false } })).toBe(1);
    });

    it('leaves a delivery to its live re-queued copy instead of writing a dead-letter row', async () => {
      const id = await insertEvent();
      const base = sanitizeIngressJobId('d-1', 'plug\u0000inst');
      queue.getJobState.mockImplementation((jobId: string) =>
        Promise.resolve(jobId === `${base}-requeued-1` ? 'delayed' : 'failed'),
      );

      const stats = await service.sweep(OPTS);

      expect(queue.add).not.toHaveBeenCalled();
      expect(stats).toMatchObject({ replayed: 0, skipped: 1 });
      expect(await failures.count({ where: { deliveryId: 'd-1' } })).toBe(0);
      // The copy settles the row when it finishes; until then the row keeps its payload.
      expect(await stored(id)).toMatchObject({ dispatchState: 'pending', payload: expect.anything() as unknown });
    });

    it('does not re-add a pruned original job while its re-queued copy is live', async () => {
      await insertEvent();
      const base = sanitizeIngressJobId('d-1', 'plug\u0000inst');
      queue.getJobState.mockImplementation((jobId: string) =>
        Promise.resolve(jobId === `${base}-requeued-2` ? 'waiting' : 'unknown'),
      );

      await service.sweep(OPTS);

      expect(queue.add).not.toHaveBeenCalled();
    });

    it.each(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'])(
      'does not re-add a job that is %s, and leaves the event row pending with its payload',
      async state => {
        const id = await insertEvent();
        queue.getJobState.mockResolvedValue(state);

        const stats = await service.sweep(OPTS);

        expect(queue.add).not.toHaveBeenCalled();
        expect(dispatchInline).not.toHaveBeenCalled();
        expect(stats).toMatchObject({ scanned: 1, replayed: 0, failed: 0, skipped: 1 });
        const event = await stored(id);
        expect(event).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 0 });
        expect(event.payload).toEqual({ headers: {}, query: {}, body: '{}', rawBody: '{}' });
      },
    );

    it('closes the open dead letter of a delivery whose job is live, since the job delivers it', async () => {
      await insertEvent();
      const dlq = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 1,
          lastError: 'inline dispatch failed',
          payload: null,
          redriven: false,
        }),
      );
      queue.getJobState.mockResolvedValue('waiting');

      await service.sweep(OPTS);

      expect((await failures.findOneByOrFail({ id: dlq.id })).redriven).toBe(true);
    });

    it('settles the row of a job that already completed and delivers nothing a second time', async () => {
      const id = await insertEvent();
      const dlq = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 1,
          lastError: 'inline dispatch failed',
          payload: null,
          redriven: false,
        }),
      );
      queue.getJobState.mockResolvedValue('completed');

      const stats = await service.sweep(OPTS);

      expect(queue.add).not.toHaveBeenCalled();
      expect(dispatchInline).not.toHaveBeenCalled();
      expect(stats).toMatchObject({ scanned: 1, replayed: 1, failed: 0 });
      const event = await stored(id);
      expect(event).toMatchObject({ dispatchState: 'dispatched', payload: null });
      expect(event.lastDispatchAt).toBeInstanceOf(Date);
      expect((await failures.findOneByOrFail({ id: dlq.id })).redriven).toBe(true);
    });

    it('leaves a completed job alone when another writer already failed the row', async () => {
      const id = await insertEvent();
      queue.getJobState.mockImplementation(async () => {
        await events.update({ id }, { dispatchState: 'failed', payload: null });
        return 'completed';
      });

      await service.sweep(OPTS);

      expect((await stored(id)).dispatchState).toBe('failed');
    });

    it('re-adds the job when the queue holds none for the delivery, and keeps the row pending with its payload', async () => {
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('unknown');

      const stats = await service.sweep(OPTS);

      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(stats).toMatchObject({ scanned: 1, replayed: 1, failed: 0 });
      // The new job is how the delivery reaches the plugin; the row keeps its payload until the worker settles
      // it, and the replay counts against the budget.
      const event = await stored(id);
      expect(event).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 1 });
      expect(event.lastDispatchAt).toBeInstanceOf(Date);
      expect(event.payload).toEqual({ headers: {}, query: {}, body: '{}', rawBody: '{}' });
    });

    it('closes the open dead letter of a delivery it re-adds a job for', async () => {
      await insertEvent();
      const dlq = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 1,
          lastError: 'inline dispatch failed',
          payload: null,
          redriven: false,
        }),
      );
      queue.getJobState.mockResolvedValue('unknown');

      await service.sweep(OPTS);

      expect((await failures.findOneByOrFail({ id: dlq.id })).redriven).toBe(true);
    });

    it('does not mark a row the worker settled while the replay was being added', async () => {
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('unknown');
      queue.add.mockImplementation(async () => {
        await events.update({ id }, { dispatchState: 'dispatched', payload: null });
      });

      await service.sweep(OPTS);

      expect(await stored(id)).toMatchObject({ dispatchState: 'dispatched', dispatchAttempts: 0, payload: null });
    });

    it('does not retire a fresh DLQ row when the worker fails after enqueue before or after the event CAS', async () => {
      await insertEvent();
      queue.getJobState.mockResolvedValue('unknown');
      let freshDlqId = '';
      queue.add.mockImplementation(async () => {
        // Worker picks up the queued job and writes a fresh DLQ row while the event is still pending
        // (before retireDeadLettered marks it failed).
        const saved = await failures.save(
          failures.create({
            direction: 'inbound',
            pluginId: 'plug',
            instanceId: 'inst',
            sessionId: 'sess-1',
            deliveryId: 'd-1',
            attempts: 3,
            lastError: 'worker final failure',
            payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
            redriven: false,
          }),
        );
        freshDlqId = saved.id;
      });

      await service.sweep(OPTS);

      expect((await failures.findOneByOrFail({ id: freshDlqId })).redriven).toBe(false);
    });

    it('does not retire a fresh worker DLQ written right after existingJobState reported a live job', async () => {
      await insertEvent();
      let freshDlqId = '';
      queue.getJobState.mockImplementation(async () => {
        const saved = await failures.save(
          failures.create({
            direction: 'inbound',
            pluginId: 'plug',
            instanceId: 'inst',
            sessionId: 'sess-1',
            deliveryId: 'd-1',
            attempts: 3,
            lastError: 'worker failed right after lookup',
            payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
            redriven: false,
          }),
        );
        freshDlqId = saved.id;
        return 'active';
      });

      await service.sweep(OPTS);

      expect((await failures.findOneByOrFail({ id: freshDlqId })).redriven).toBe(false);
    });

    it('keeps a new session DLQ open when an older session holds a lower-UUID claimed row', async () => {
      await insertEvent({ sessionId: 'sess-new', dispatchAttempts: 4 });
      await failures.insert({
        id: '00000000-0000-4000-8000-000000000001',
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-old',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'old session failure',
        payload: null,
        redriven: false,
        claimedAt: new Date(),
      });
      queue.getJobState.mockResolvedValue('failed');

      await service.sweep(OPTS);

      const newRows = await failures.find({ where: { deliveryId: 'd-1', sessionId: 'sess-new', redriven: false } });
      expect(newRows).toHaveLength(1);
    });

    it('archives a prior concrete-session DLQ when rebound to wildcard and vice versa', async () => {
      const concrete = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-old',
          deliveryId: 'd-rebind',
          attempts: 1,
          lastError: 'old concrete failure',
          payload: { route: 'chatwoot', ingress: { rawBody: '{"old":1}' } },
          redriven: false,
        }),
      );
      await insertEvent({ providerDeliveryId: 'd-rebind', sessionId: null, dispatchAttempts: 4 });
      queue.getJobState.mockResolvedValue('failed');

      await service.sweep(OPTS);

      expect((await failures.findOneByOrFail({ id: concrete.id })).redriven).toBe(true);
      const openWildcard = await failures.find({ where: { deliveryId: 'd-rebind', redriven: false } });
      expect(openWildcard).toHaveLength(1);
      expect(openWildcard[0].sessionId).toBeNull();
    });

    it('settles payload and retires open DLQ on inline dispatch even if RedriveService concurrently held the event', async () => {
      const id = await insertEvent();
      const dlq = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 1,
          lastError: 'prior inline failure',
          payload: null,
          redriven: false,
        }),
      );
      queue.getJobState.mockResolvedValue('unknown');
      queue.add.mockRejectedValue(new Error('redis down'));
      dispatchInline.mockImplementation(async () => {
        // RedriveService.holdEvent moves the event to dispatched while payload is still non-null.
        await events.update({ id }, { dispatchState: 'dispatched' });
      });

      await service.sweep(OPTS);

      expect(await stored(id)).toMatchObject({ dispatchState: 'dispatched', payload: null });
      expect((await failures.findOneByOrFail({ id: dlq.id })).redriven).toBe(true);
    });

    it('does not retire a fresh DLQ row when the worker already settled the event as failed before the CAS update', async () => {
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('unknown');
      let freshDlqId = '';
      queue.add.mockImplementation(async () => {
        // Worker runs the newly added job immediately, exhausts attempts, marks event 'failed',
        // and inserts a fresh open DLQ row before enqueue() returns to the reconciler.
        await events.update({ id }, { dispatchState: 'failed', payload: null });
        const fresh = await processorDeadLetter();
        freshDlqId = fresh.id;
      });

      await service.sweep(OPTS);

      expect(await stored(id)).toMatchObject({ dispatchState: 'failed', dispatchAttempts: 0, payload: null });
      expect((await failures.findOneByOrFail({ id: freshDlqId })).redriven).toBe(false);
    });

    it('advances attempts on saveOrRefreshOpenDeadLetter so a refreshed DLQ with identical lastError is never retired by a stale snapshot', async () => {
      await insertEvent();
      const prior = await failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 3,
          lastError: 'same failure text',
          payload: null,
          redriven: false,
        }),
      );
      queue.getJobState.mockImplementation(async () => {
        // Worker refreshes the same open DLQ row with identical (attempts=3, lastError) after snapshot was taken.
        await saveOrRefreshOpenDeadLetter(failures, {
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId: 'sess-1',
          deliveryId: 'd-1',
          attempts: 3,
          lastError: 'same failure text',
          payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
        });
        return 'active';
      });

      await service.sweep(OPTS);

      const refreshed = await failures.findOneByOrFail({ id: prior.id });
      expect(refreshed.attempts).toBe(4);
      expect(refreshed.redriven).toBe(false);
    });

    it('spends one attempt of the budget per replay of a job that keeps vanishing, then dead-letters it', async () => {
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('unknown');
      const sweepAt = (minutes: number) => service.sweep(OPTS, new Date(Date.now() + minutes * 60_000));

      for (let replay = 1; replay <= OPTS.maxAttempts; replay++) {
        await sweepAt(replay * 3);
        expect(await stored(id)).toMatchObject({ dispatchState: 'pending', dispatchAttempts: replay });
      }
      expect(queue.add).toHaveBeenCalledTimes(OPTS.maxAttempts);

      const last = await sweepAt((OPTS.maxAttempts + 1) * 3);

      expect(queue.add).toHaveBeenCalledTimes(OPTS.maxAttempts);
      expect(last).toMatchObject({ scanned: 1, replayed: 0, failed: 1 });
      const event = await stored(id);
      expect(event).toMatchObject({ dispatchState: 'failed', payload: null });
      const [row] = await failures.find({ where: { deliveryId: 'd-1', redriven: false } });
      expect(row).toMatchObject({
        direction: 'inbound',
        attempts: OPTS.maxAttempts,
        lastError: 'ingress queue job lost',
      });
      expect(row.payload).toMatchObject({ route: 'chatwoot', ingress: { rawBody: '{}' } });
    });

    it('replays a lost job once when the budget is one, and dead-letters it if it vanishes again', async () => {
      const id = await insertEvent();
      queue.getJobState.mockResolvedValue('unknown');
      const single = { ...OPTS, maxAttempts: 1 };

      await service.sweep(single, new Date(Date.now() + 3 * 60_000));
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(await stored(id)).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 1 });

      const last = await service.sweep(single, new Date(Date.now() + 6 * 60_000));

      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(last).toMatchObject({ scanned: 1, replayed: 0, failed: 1 });
      expect(await stored(id)).toMatchObject({ dispatchState: 'failed', payload: null });
    });

    // Redis cannot be asked: the job may be alive, so a replay would dispatch inline beside it and again once Redis
    // is back. The row is left as it is, and the rest of the pass, which cannot be looked up either, waits.
    it('replays nothing while the queue cannot be asked, and stops the pass at the first row', async () => {
      const first = await insertEvent({ createdAt: minutesAgo(10) });
      const second = await insertEvent();
      queue.getJobState.mockRejectedValue(new Error('ECONNREFUSED'));

      const stats = await service.sweep(OPTS);

      expect(queue.getJobState).toHaveBeenCalledTimes(1);
      expect(queue.add).not.toHaveBeenCalled();
      expect(dispatchInline).not.toHaveBeenCalled();
      expect(stats).toMatchObject({ replayed: 0, failed: 0, skipped: 1 });
      for (const id of [first, second]) {
        expect(await stored(id)).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 0, lastDispatchAt: null });
      }

      // Back up: the same rows are replayed from their payload, the job being gone.
      queue.getJobState.mockResolvedValue('unknown');
      const later = await service.sweep(OPTS);
      expect(later).toMatchObject({ replayed: 2, failed: 0 });
    });

    // The batch is the oldest rows first. A backlog of live jobs older than the grace window would otherwise
    // head every sweep, and a stranded row behind them would never be looked at.
    it('does not let rows whose job is live starve a stranded row behind a full batch of them', async () => {
      const waiting = new Set<string>();
      for (let i = 0; i < OPTS.batchSize; i++) {
        const id = await insertEvent({ createdAt: minutesAgo(30) });
        waiting.add(sanitizeIngressJobId((await stored(id)).providerDeliveryId, 'plug\u0000inst'));
      }
      const stranded = await insertEvent();
      queue.getJobState.mockImplementation((jobId: string) =>
        Promise.resolve(waiting.has(jobId) ? 'waiting' : 'unknown'),
      );

      const first = await service.sweep(OPTS);
      expect(first).toMatchObject({ scanned: OPTS.batchSize, replayed: 0, skipped: OPTS.batchSize });
      expect(queue.add).not.toHaveBeenCalled();

      const second = await service.sweep(OPTS);
      expect(second).toMatchObject({ scanned: 1, replayed: 1 });
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect((await stored(stranded)).dispatchAttempts).toBe(1);

      // The waiting rows are left alone for a while, then looked at again, and the job that finished meanwhile settles.
      const firstJob = sanitizeIngressJobId('d-1', 'plug\u0000inst');
      queue.getJobState.mockClear();
      queue.getJobState.mockImplementation((jobId: string) =>
        Promise.resolve(jobId === firstJob ? 'completed' : 'waiting'),
      );
      await service.sweep(OPTS, new Date(Date.now() + 5 * 60_000));
      expect(queue.getJobState).not.toHaveBeenCalledWith(firstJob);

      const late = await service.sweep(OPTS, new Date(Date.now() + 20 * 60_000));
      expect(queue.getJobState).toHaveBeenCalledWith(firstJob);
      expect(late.replayed).toBe(1);
      expect((await events.findOneByOrFail({ providerDeliveryId: 'd-1' })).dispatchState).toBe('dispatched');
    });
  });

  it('does not replay an event a manual redrive already delivered', async () => {
    // Live-path shape after a swallowed inline failure: the event row is still 'pending' and a DLQ
    // row carries the payload. A successful manual redrive must close the event row too, or this
    // sweep replays the same delivery a second time.
    const id = await insertEvent();
    await failures.save(
      failures.create({
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        sessionId: 'sess-1',
        deliveryId: 'd-1',
        attempts: 1,
        lastError: 'inline dispatch failed',
        payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
        redriven: false,
      }),
    );
    const redrive = new RedriveService(failures, events, { enqueue } as unknown as IngressEnqueueService);

    const res = await redrive.redriveInstance('plug', 'inst', 'sess-1');

    expect(res.redriven).toBe(1);
    expect((await stored(id)).dispatchState).toBe('dispatched');
    enqueue.mockClear();
    const stats = await service.sweep(OPTS);
    expect(stats.scanned).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('redrives, on a real database, only the rows written under the current all-sessions binding', async () => {
    const dead = (deliveryId: string, sessionId: string | null) =>
      failures.save(
        failures.create({
          direction: 'inbound',
          pluginId: 'plug',
          instanceId: 'inst',
          sessionId,
          deliveryId,
          attempts: 0,
          lastError: 'failed',
          payload: { route: 'chatwoot', ingress: { headers: {}, query: {}, body: '{}', rawBody: '{}' } },
          redriven: false,
        }),
      );
    await dead('d-none', null);
    await dead('d-star', '*');
    await dead('d-old', 'sess-old');
    const redrive = new RedriveService(failures, events, { enqueue } as unknown as IngressEnqueueService);

    const res = await redrive.redriveInstance('plug', 'inst', null);

    expect(res).toMatchObject({ redriven: 2, remaining: 0 });
    expect((enqueue.mock.calls as Array<[{ deliveryId: string }]>).map(call => call[0].deliveryId).sort()).toEqual([
      'd-none',
      'd-star',
    ]);
    expect(await failures.count({ where: { sessionId: 'sess-old', redriven: false } })).toBe(1);
  });

  it('skips a row whose instance was disabled after persist, and replays it once re-enabled', async () => {
    const id = await insertEvent();
    resolveInstance.mockResolvedValue({ enabled: false });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 0, skipped: 1 });
    expect(enqueue).not.toHaveBeenCalled();
    const event = await stored(id);
    expect(event.dispatchState).toBe('pending');
    expect(event.dispatchAttempts).toBe(0); // an ineligible row does not burn its replay budget

    // The row is not terminal: a re-enabled instance receives the event on a later sweep.
    resolveInstance.mockResolvedValue({ enabled: true });
    const stats2 = await service.sweep(OPTS);
    expect(stats2.replayed).toBe(1);
    expect((await stored(id)).dispatchState).toBe('dispatched');
  });

  // A replay is a delivery arriving later than the live one, and a plugin the boot restore has not reached has no
  // worker to take it: the dispatch would only spend an attempt of the row's budget on a refusal.
  it('leaves a row whose plugin is still being restored untouched, and replays it once that is done', async () => {
    const id = await insertEvent();
    restoring.add('plug');

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 0, replayed: 0 });
    expect(enqueue).not.toHaveBeenCalled();
    const held = await stored(id);
    expect(held.dispatchState).toBe('pending');
    expect(held.dispatchAttempts).toBe(0);
    expect(await failures.count()).toBe(0);

    restoring.delete('plug');
    const stats2 = await service.sweep(OPTS);
    expect(stats2).toMatchObject({ scanned: 1, replayed: 1 });
    expect((await stored(id)).dispatchState).toBe('dispatched');
  });

  // The batch is the oldest rows a pass can act on. Rows of a restoring plugin are skipped, so if they were
  // selected like the rest, a plugin with a batch's worth of stranded rows would hand the same ones back every
  // pass and no other plugin's stranded delivery would ever be replayed until its restore ended.
  it('does not let the stranded rows of a restoring plugin take the whole batch', async () => {
    await ds
      .getRepository(PluginInstance)
      .save({ id: 'other:inst', pluginId: 'other', instanceId: 'inst', secret: 's', enabled: true });
    for (let i = 0; i < OPTS.batchSize + 1; i++) await insertEvent({ createdAt: minutesAgo(20) });
    const other = await insertEvent({ pluginId: 'other', createdAt: minutesAgo(10) });
    restoring.add('plug');

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 1, replayed: 1, skipped: 0 });
    expect(enqueuedJobs().map(([data]) => data.pluginId)).toEqual(['other']);
    expect((await stored(other)).dispatchState).toBe('dispatched');
    expect(await events.countBy({ pluginId: 'plug', dispatchState: 'pending' })).toBe(OPTS.batchSize + 1);
  });

  it('still leaves a row alone whose plugin began restoring after the batch was read', async () => {
    const id = await insertEvent();
    restoringIds = () => []; // the batch is selected before the restore begins...
    restoring.add('plug'); // ...and the per-row check sees it begin

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 0, replayed: 0, skipped: 1 });
    expect(enqueue).not.toHaveBeenCalled();
    expect((await stored(id)).dispatchAttempts).toBe(0);
  });

  it('skips a row whose instance was deleted after persist', async () => {
    await insertEvent();
    resolveInstance.mockResolvedValue(null);

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 0, skipped: 1 });
    expect(enqueue).not.toHaveBeenCalled();
    expect(await failures.count()).toBe(0);
  });

  it('keeps the batch alive when one row throws during bookkeeping', async () => {
    await insertEvent();
    await insertEvent();
    // First row's post-dispatch state update blows up; the second row must still be replayed.
    const origUpdate = events.update.bind(events);
    let failNextDispatched = true;
    const updateSpy = jest.spyOn(events, 'update').mockImplementation(async (criteria, partial) => {
      if (failNextDispatched && (partial as { dispatchState?: string }).dispatchState === 'dispatched') {
        failNextDispatched = false;
        throw new Error('db hiccup');
      }
      return origUpdate(criteria, partial);
    });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ replayed: 1, skipped: 1 });
    expect(enqueue).toHaveBeenCalledTimes(2);
    updateSpy.mockRestore();
  });

  // Plugin sandboxes stop right after this module is torn down: a replay landing later fails,
  // spends an attempt, and dead-letters a row on its last one.
  it('stops a running sweep on destroy and finishes the replay in hand before destroy resolves', async () => {
    const first = await insertEvent({ createdAt: minutesAgo(6) });
    const rest = [await insertEvent(), await insertEvent({ dispatchAttempts: 4 })];
    let dispatching!: () => void;
    const started = new Promise<void>(resolve => (dispatching = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    enqueue.mockImplementationOnce(async () => {
      dispatching();
      await held;
      return { outcome: 'dispatched' };
    });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'no live sandbox host' });

    const sweep = service.sweep(OPTS);
    await started;
    const destroyed = service.onModuleDestroy();
    release();
    await destroyed;
    const firstAtDestroy = (await stored(first)).dispatchState;
    const stats = await sweep;

    expect(firstAtDestroy).toBe('dispatched');
    expect(stats).toMatchObject({ scanned: 1, replayed: 1, failed: 0 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    for (const [i, id] of rest.entries()) {
      const event = await stored(id);
      expect(event.dispatchState).toBe('pending');
      expect(event.dispatchAttempts).toBe([0, 4][i]);
    }
    expect(await failures.count()).toBe(0);
  });

  // The queue add in hand can be refused once teardown closes its connection, and the inline fallback
  // then runs against plugins being stopped: neither failure may spend the row's last attempt.
  it('spends no attempt on a replay that fails after destroy began', async () => {
    const id = await insertEvent({ dispatchAttempts: 4 });
    let dispatching!: () => void;
    const started = new Promise<void>(resolve => (dispatching = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    enqueue.mockImplementationOnce(async () => {
      dispatching();
      await held;
      return { outcome: 'failed', error: 'no live sandbox host' };
    });

    const sweep = service.sweep(OPTS);
    await started;
    const destroyed = service.onModuleDestroy();
    release();
    await destroyed;
    const stats = await sweep;

    expect(stats).toMatchObject({ scanned: 1, replayed: 0, failed: 0, skipped: 1 });
    expect(await stored(id)).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 4 });
    expect((await stored(id)).payload).not.toBeNull();
    expect(await failures.count()).toBe(0);
  });

  // A job-state lookup against a stalled Redis may only return once the queue connection is closed
  // later in shutdown. Waiting for it kept every later destroy hook from running; dispatching
  // once it returns would land after plugin teardown and dead-letter a row on its last attempt.
  it('stops waiting for a job-state lookup that does not return, and leaves its row pending', async () => {
    const id = await insertEvent({ dispatchAttempts: 4 });
    let lookedUp!: () => void;
    const reached = new Promise<void>(resolve => (lookedUp = resolve));
    let closeConnection!: (error: Error) => void;
    const getJobState = jest.fn(() => {
      lookedUp();
      return new Promise<never>((_resolve, reject) => (closeConnection = reject));
    });
    const dispatchWebhookForInstance = jest.fn().mockRejectedValue(new Error('no live sandbox host'));
    service = new IngressReconcilerService(
      events,
      failures,
      new IngressEnqueueService(
        { dispatchWebhookForInstance } as unknown as PluginLoaderService,
        { get: jest.fn().mockReturnValue(true) } as unknown as ConfigService,
        {
          getJobState,
          add: jest.fn().mockRejectedValue(new Error('Connection is closed')),
          waitUntilReady: jest.fn().mockResolvedValue(undefined),
        } as never,
      ),
      loaderDouble(),
      { resolve: resolveInstance } as unknown as PluginInstanceService,
    );

    const sweep = service.sweep(OPTS);
    await reached;
    let destroyed = false;
    let destroyedBeforeDeadline: boolean;
    let destroyedAtDeadline: boolean;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      void service.onModuleDestroy().then(() => (destroyed = true));
      await jest.advanceTimersByTimeAsync(INGRESS_SHUTDOWN_WAIT_MS - 1);
      await new Promise(setImmediate);
      destroyedBeforeDeadline = destroyed;
      await jest.advanceTimersByTimeAsync(1);
      await new Promise(setImmediate);
      destroyedAtDeadline = destroyed;
    } finally {
      jest.useRealTimers();
    }
    closeConnection(new Error('Connection is closed'));
    const stats = await sweep;

    expect(destroyedBeforeDeadline).toBe(false);
    expect(destroyedAtDeadline).toBe(true);
    expect(stats).toMatchObject({ replayed: 0, failed: 0, skipped: 1 });
    expect(dispatchWebhookForInstance).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 4 });
    expect((await stored(id)).payload).not.toBeNull();
    expect(await failures.count()).toBe(0);
  });

  // A queue add held by a stalled Redis can fail after destroy has begun. Its inline fallback would then
  // race plugin teardown and, on the row's last attempt, dead-letter it.
  it('does not dispatch inline when the queue add fails after shutdown began', async () => {
    const id = await insertEvent({ dispatchAttempts: 4 });
    let failAdd!: (error: Error) => void;
    let onAdd!: () => void;
    const adding = new Promise<void>(resolve => (onAdd = resolve));
    const queue = {
      getJobState: jest.fn().mockResolvedValue('unknown'),
      add: jest.fn(() => {
        onAdd();
        return new Promise<never>((_resolve, reject) => (failAdd = reject));
      }),
      waitUntilReady: jest.fn().mockResolvedValue(undefined),
    };
    const dispatchWebhookForInstance = jest.fn().mockRejectedValue(new Error('no live sandbox host'));
    service = new IngressReconcilerService(
      events,
      failures,
      new IngressEnqueueService(
        { dispatchWebhookForInstance } as unknown as PluginLoaderService,
        { get: jest.fn().mockReturnValue(true) } as unknown as ConfigService,
        queue as never,
      ),
      loaderDouble(),
      { resolve: resolveInstance } as unknown as PluginInstanceService,
    );

    const sweep = service.sweep(OPTS);
    await adding;
    const destroyed = service.onModuleDestroy();
    failAdd(new Error('Connection is closed.'));
    const stats = await sweep;
    await destroyed;

    expect(stats).toMatchObject({ replayed: 0, failed: 0, skipped: 1 });
    expect(dispatchWebhookForInstance).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ dispatchState: 'pending', dispatchAttempts: 4 });
    expect((await stored(id)).payload).not.toBeNull();
    expect(await failures.count()).toBe(0);
  });

  it('does not clobber a concurrently settled row when a non-terminal inline replay fails', async () => {
    const id = await insertEvent({ dispatchAttempts: 1 });
    enqueue.mockImplementationOnce(async () => {
      // Simulate another replica or redrive settling the row while this inline replay was in flight.
      await events.update({ id }, { dispatchState: 'dispatched', payload: null, dispatchAttempts: 2 });
      return { outcome: 'failed', error: 'handler failed' };
    });

    const stats = await service.sweep(OPTS);

    expect(stats).toMatchObject({ scanned: 1, failed: 1 });
    expect(await stored(id)).toMatchObject({
      dispatchState: 'dispatched',
      dispatchAttempts: 2,
      payload: null,
    });
  });

  it('prevents concurrent replicas from double-dispatching the same pending row inline via pre-dispatch CAS', async () => {
    const id = await insertEvent();
    const peerEnqueue = jest.fn().mockResolvedValue({ outcome: 'dispatched' });
    const peer = new IngressReconcilerService(
      events,
      failures,
      {
        enqueue: peerEnqueue,
        existingJobState: jest.fn().mockResolvedValue(undefined),
        isQueueActive: jest.fn().mockReturnValue(false),
      } as unknown as IngressEnqueueService,
      loaderDouble(),
      { resolve: resolveInstance } as unknown as PluginInstanceService,
    );

    let pauseBeforeCas!: () => void;
    const atCas = new Promise<void>(resolve => (pauseBeforeCas = resolve));
    let allowPeer!: () => void;
    const peerAllowed = new Promise<void>(resolve => (allowPeer = resolve));
    const now = new Date();

    let swapped = false;
    const origUpdate = events.update.bind(events);
    jest.spyOn(events, 'update').mockImplementation(async (criteria, partial) => {
      if (!swapped && 'lastDispatchAt' in (partial as object) && !('dispatchState' in (partial as object))) {
        swapped = true;
        pauseBeforeCas();
        await peerAllowed;
      }
      return origUpdate(criteria, partial);
    });

    const firstRun = service.sweep(OPTS, now);
    await atCas;
    // Peer sweeps and wins the CAS while firstRun is paused right before its CAS write.
    const secondStats = await peer.sweep(OPTS, now);
    allowPeer();
    const firstStats = await firstRun;
    await peer.onModuleDestroy();

    expect(secondStats).toMatchObject({ scanned: 1, replayed: 1 });
    expect(firstStats).toMatchObject({ scanned: 1, replayed: 0, skipped: 1 });
    expect(peerEnqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect((await stored(id)).dispatchState).toBe('dispatched');
  });

  it('handles unique-violation cleanly on open DLQ insert and enforces partial unique index in migration', async () => {
    const runner = ds.createQueryRunner();
    // Drop synchronize-created index, seed legacy duplicate open rows, then run migration 1793000000000.
    await runner.query('DROP INDEX IF EXISTS "UQ_integration_delivery_failures_open_delivery"');
    await failures.save([
      {
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        deliveryId: 'dup-1',
        attempts: 1,
        lastError: 'err-1',
        redriven: false,
      },
      {
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        deliveryId: 'dup-1',
        attempts: 3,
        lastError: 'err-2',
        payload: { route: 'r', ingress: {} },
        redriven: false,
      },
      {
        direction: 'inbound',
        pluginId: 'plug',
        instanceId: 'inst',
        deliveryId: 'dup-1',
        attempts: 1,
        lastError: 'closed',
        redriven: true,
      },
    ]);
    const migration = new AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000();
    await migration.up(runner);
    await migration.up(runner); // idempotent

    const openRows = await failures.find({ where: { deliveryId: 'dup-1', redriven: false } });
    expect(openRows).toHaveLength(1);
    expect(openRows[0].attempts).toBe(3);

    // Reconciler ignores unique violation when an open row already exists for the delivery.
    await insertEvent({ providerDeliveryId: 'dup-1', dispatchAttempts: 5 });
    enqueue.mockResolvedValue({ outcome: 'failed', error: 'still failing' });
    jest.spyOn(failures, 'count').mockResolvedValueOnce(0);
    await expect(service.sweep(OPTS)).resolves.toMatchObject({ scanned: 1, failed: 1 });

    await migration.down(runner);
    await runner.release();
  });
});

describe('IngressReconcilerService.onModuleInit (scheduling)', () => {
  const original = process.env.INGRESS_RECONCILE_INTERVAL_MS;
  const repos = () =>
    [
      { find: jest.fn(), update: jest.fn() } as unknown as Repository<IngressEvent>,
      { update: jest.fn(), count: jest.fn(), save: jest.fn() } as unknown as Repository<IntegrationDeliveryFailure>,
    ] as const;

  afterEach(() => {
    if (original === undefined) delete process.env.INGRESS_RECONCILE_INTERVAL_MS;
    else process.env.INGRESS_RECONCILE_INTERVAL_MS = original;
  });

  it('does not schedule a timer when INGRESS_RECONCILE_INTERVAL_MS=0', () => {
    process.env.INGRESS_RECONCILE_INTERVAL_MS = '0';
    const [events, failures] = repos();
    const svc = new IngressReconcilerService(
      events,
      failures,
      {} as IngressEnqueueService,
      {} as PluginLoaderService,
      {} as PluginInstanceService,
    );

    jest.useFakeTimers();
    try {
      const sweepSpy = jest.spyOn(svc, 'sweep');
      svc.onModuleInit();
      jest.advanceTimersByTime(10 * 60_000);
      expect(sweepSpy).not.toHaveBeenCalled();
      void svc.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('treats a blank INGRESS_RECONCILE_INTERVAL_MS as unset and sweeps on the default interval', () => {
    process.env.INGRESS_RECONCILE_INTERVAL_MS = '';
    const [events, failures] = repos();
    const svc = new IngressReconcilerService(
      events,
      failures,
      {} as IngressEnqueueService,
      {} as PluginLoaderService,
      {} as PluginInstanceService,
    );

    jest.useFakeTimers();
    try {
      const sweepSpy = jest.spyOn(svc, 'sweep').mockResolvedValue({ scanned: 0, replayed: 0, failed: 0, skipped: 0 });
      svc.onModuleInit();
      jest.advanceTimersByTime(60_000);
      expect(sweepSpy).toHaveBeenCalledTimes(1);
      void svc.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('sweeps on the configured interval and stops after onModuleDestroy', () => {
    delete process.env.INGRESS_RECONCILE_INTERVAL_MS;
    const [events, failures] = repos();
    const svc = new IngressReconcilerService(
      events,
      failures,
      {} as IngressEnqueueService,
      {} as PluginLoaderService,
      {} as PluginInstanceService,
    );

    jest.useFakeTimers();
    try {
      const sweepSpy = jest.spyOn(svc, 'sweep').mockResolvedValue({ scanned: 0, replayed: 0, failed: 0, skipped: 0 });
      svc.onModuleInit();
      jest.advanceTimersByTime(60_000);
      expect(sweepSpy).toHaveBeenCalledTimes(1);
      void svc.onModuleDestroy();
      sweepSpy.mockClear();
      jest.advanceTimersByTime(60_000);
      expect(sweepSpy).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
