import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { Response } from 'undici';
import { HookManager } from '../../core/hooks';
import * as ssrf from '../../common/security/ssrf-guard';
import { Session } from '../session/entities/session.entity';
import { Webhook } from './entities/webhook.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { WebhookOutboxEvent } from './entities/webhook-outbox-event.entity';
import { WebhookOutboxService } from './webhook-outbox.service';
import { WebhookReconcilerService } from './webhook-reconciler.service';
import { WebhookRedriveService } from './webhook-redrive.service';
import { WebhookDeliveryService } from './webhook-delivery.service';
import { producerConnectWaitMs } from '../queue/redis-connection';

describe('webhook recovery across live ownership and configuration changes', () => {
  let ds: DataSource;
  let webhooks: Repository<Webhook>;
  let failures: Repository<WebhookDeliveryFailure>;
  let primary: Webhook;
  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Webhook, WebhookDeliveryFailure, WebhookOutboxEvent],
      synchronize: true,
    }).initialize();
    for (const id of ['s1', 's2']) await ds.getRepository(Session).save({ id, name: id });
    webhooks = ds.getRepository(Webhook);
    failures = ds.getRepository(WebhookDeliveryFailure);
    primary = await webhooks.save({
      sessionId: 's1',
      url: 'https://old.example',
      events: ['message.received'],
      active: true,
      retryCount: 1,
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await ds.destroy();
  });

  it('walks past live jobs, handles equal timestamps, and wraps after a deleted cursor row', async () => {
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    for (let i = 0; i < 5; i++) {
      await outbox.open({
        webhookId: primary.id,
        sessionId: primary.sessionId,
        event: 'message.received',
        idempotencyKey: `key${i}`,
        deliveryId: `job${i}`,
        payload: { id: i },
      });
      await repository.update({ idempotencyKey: `key${i}` }, { id: `row${i}`, createdAt: new Date('2026-10-01') });
      if (i !== 4) await outbox.markQueued(primary.id, `key${i}`, `job${i}`);
    }
    const delivery = {
      isLocallyPending: jest.fn((key: string) => key === 'key0'),
      isMessageHeld: jest.fn().mockReturnValue(false),
      isQueueJobPending: jest.fn((id: string) => Promise.resolve(id === 'job1' || id === 'job2')),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      // Like the real redeliver, a delivered replay retires its own outbox row.
      redeliver: jest.fn(async (webhook: Webhook, _sessionId: string, event: string, key: string) => {
        await outbox.close(webhook.id, key, 'dispatched', event);
        return 'delivered';
      }),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
    };
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery as never, new ConfigService());
    const options = { intervalMs: 1000, graceMs: 0, batchSize: 2, maxAttempts: 5 };
    for (let i = 0; i < 3; i++) expect((await reconciler.sweep(options)).scanned).toBeLessThanOrEqual(2);
    expect(delivery.redeliver.mock.calls.map((call: unknown[]) => call[3])).toEqual(['key3', 'key4']);
    await repository.delete('row4');
    // A newly stranded row earlier than the cursor becomes reachable on the next cycle.
    delivery.isLocallyPending.mockReturnValue(false);
    await reconciler.sweep(options);
    expect(delivery.redeliver.mock.calls.map((call: unknown[]) => call[3])).toContain('key0');
    expect((await repository.findOneByOrFail({ id: 'row3' })).state).toBe('dispatched');
  });

  it.each(['disable', 'delete', 'unsubscribe', 'move-session', 'rotate'] as const)(
    'uses the current receiver for each redrive after a %s',
    async change => {
      for (let i = 0; i < 5; i++)
        await failures.save({
          webhookId: primary.id,
          sessionId: primary.sessionId,
          event: 'message.received',
          url: primary.url,
          idempotencyKey: `key${i}`,
          deliveryId: randomUUID(),
          attempts: 1,
          lastError: 'HTTP 503',
          payload: { id: i },
          createdAt: new Date(Date.now() - 10000 + i),
        });
      const config = new ConfigService({ webhook: { failurePayloadRetentionHours: 24, timeout: 1000 } });
      const delivery = new WebhookDeliveryService(
        webhooks,
        failures,
        config,
        new HookManager(),
        new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent)),
      );
      const redrive = new WebhookRedriveService(webhooks, failures, delivery, config);
      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      let called = 0;
      const post = jest.spyOn(ssrf, 'withSafeFetch').mockImplementation(async (_url, _init, use) => {
        called++;
        if (called <= 4) await held;
        return use(new Response(null, { status: 200 }));
      });
      const running = redrive.redrive({});
      for (let i = 0; i < 100 && called < 4; i++) await new Promise(resolve => setImmediate(resolve));
      expect(called).toBe(4);
      if (change === 'delete') await webhooks.delete(primary.id);
      else
        await webhooks.update(
          primary.id,
          change === 'disable'
            ? { active: false }
            : change === 'unsubscribe'
              ? { events: ['message.ack'] }
              : change === 'move-session'
                ? { sessionId: 's2' }
                : { url: 'https://new.example', secret: 'new-secret', headers: { Authorization: 'new-token' } },
        );
      release();
      expect(await running).toMatchObject(
        change === 'rotate' ? { delivered: 5, skipped: 0 } : { delivered: 4, skipped: 1 },
      );
      if (change === 'rotate') {
        const [url, init] = post.mock.calls[4];
        expect(typeof init.body).toBe('string');
        expect(url).toBe('https://new.example');
        expect(init.headers).toMatchObject({
          Authorization: 'new-token',
          'X-OpenWA-Signature': `sha256=${createHmac('sha256', 'new-secret')
            .update(init.body as string)
            .digest('hex')}`,
        });
      } else {
        expect(post).toHaveBeenCalledTimes(4);
        expect(await failures.count()).toBe(1);
      }
    },
  );

  it('retires the outbox copy when a redrive delivers, so the next sweep sends nothing', async () => {
    const config = new ConfigService({ webhook: { failurePayloadRetentionHours: 24, timeout: 1000, retryDelay: 1 } });
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    const delivery = new WebhookDeliveryService(webhooks, failures, config, new HookManager(), outbox);
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    const redrive = new WebhookRedriveService(webhooks, failures, delivery, config);
    const options = { intervalMs: 1000, graceMs: 0, batchSize: 50, maxAttempts: 5 };
    // A dispatch interrupted before it settled leaves its row pending for the sweep.
    await outbox.open({
      webhookId: primary.id,
      sessionId: primary.sessionId,
      event: 'message.received',
      idempotencyKey: 'stranded-key',
      deliveryId: 'job0',
      payload: { id: 'MSG1' },
    });
    await repository.update({ idempotencyKey: 'stranded-key' }, { createdAt: new Date(Date.now() - 60_000) });
    let status = 503;
    const post = jest
      .spyOn(ssrf, 'withSafeFetch')
      .mockImplementation((_url, _init, use) => Promise.resolve(use(new Response(null, { status }))));

    // The sweep's replay fails: the row stays pending and a redrivable failure row is filed.
    expect(await reconciler.sweep(options)).toMatchObject({ scanned: 1, failed: 1 });
    expect(await failures.count({ where: { idempotencyKey: 'stranded-key' } })).toBe(1);

    status = 200;
    expect(await redrive.redrive({})).toMatchObject({ delivered: 1, failed: 0 });
    expect(await failures.count()).toBe(0);
    const row = await repository.findOneByOrFail({ idempotencyKey: 'stranded-key' });
    expect(row.state).toBe('dispatched');
    expect(row.payload).toBeNull();

    expect(await reconciler.sweep(options)).toMatchObject({ scanned: 0 });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('points a replayed row at its new queue job, so the next sweep enqueues nothing', async () => {
    const config = new ConfigService({ queue: { enabled: true }, webhook: { timeout: 1000 } });
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    const live = new Set<string>();
    const queue = {
      add: jest.fn((_name: string, _data: unknown, options: { jobId: string }) => {
        live.add(options.jobId);
        return Promise.resolve({});
      }),
      getJob: jest.fn((id: string) =>
        Promise.resolve(live.has(id) ? { getState: () => Promise.resolve('waiting') } : undefined),
      ),
      waitUntilReady: jest.fn().mockResolvedValue(undefined),
    };
    const delivery = new WebhookDeliveryService(
      webhooks,
      failures,
      config,
      new HookManager(),
      outbox,
      undefined,
      queue as never,
    );
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    const options = { intervalMs: 1000, graceMs: 0, batchSize: 10, maxAttempts: 5 };
    // A crash before the add left a row that names a job which was never created.
    await outbox.open({
      webhookId: primary.id,
      sessionId: primary.sessionId,
      event: 'message.received',
      idempotencyKey: 'key-a',
      deliveryId: 'job-never-added',
      payload: { id: 1 },
    });
    await repository.update({ idempotencyKey: 'key-a' }, { createdAt: new Date(Date.now() - 600_000) });

    expect(await reconciler.sweep(options)).toMatchObject({ replayed: 1, skipped: 0 });
    const [[, , added]] = queue.add.mock.calls;
    expect(await repository.findOneByOrFail({ idempotencyKey: 'key-a' })).toMatchObject({
      state: 'queued',
      deliveryId: added.jobId,
    });

    // The replacement job is alive: with the row pointing at it, the sweep leaves the row alone.
    expect(await reconciler.sweep(options)).toMatchObject({ replayed: 0, skipped: 1 });
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('rechecks the receiver after a held webhook hook before the first POST', async () => {
    const config = new ConfigService({ webhook: { failurePayloadRetentionHours: 24 } });
    const hooks = new HookManager();
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    jest.spyOn(hooks, 'execute').mockImplementation(async (_event, data) => {
      await held;
      return { continue: true, data };
    });
    const delivery = new WebhookDeliveryService(
      webhooks,
      failures,
      config,
      hooks,
      new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent)),
    );
    const post = jest
      .spyOn(ssrf, 'withSafeFetch')
      .mockImplementation((_url, _init, use) => Promise.resolve(use(new Response(null, { status: 200 }))));
    const running = delivery.redeliver(
      primary,
      primary.sessionId,
      'message.received',
      'held-key',
      {},
      { singleAttempt: true },
    );
    await webhooks.update(primary.id, { active: false });
    release();
    expect(await running).toBe('cancelled');
    expect(post).not.toHaveBeenCalled();
    expect(await failures.count()).toBe(0);
  });

  // A replay holds no dispatch slot, so the delivery drain neither waits for nor stops it. Destroying
  // the reconciler must, or the pass goes on POSTing after the drain and after plugin teardown.
  it('stops a running sweep on destroy without POSTing a retry or another row after it', async () => {
    await webhooks.update(primary.id, { retryCount: 3 });
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    for (const [i, key] of ['key-a', 'key-b'].entries()) {
      await outbox.open({
        webhookId: primary.id,
        sessionId: primary.sessionId,
        event: 'message.received',
        idempotencyKey: key,
        deliveryId: randomUUID(),
        payload: { id: i },
      });
      await repository.update({ idempotencyKey: key }, { createdAt: new Date(Date.now() - 600_000 + i) });
    }
    // key-b is over budget: a pass that went on past the stop would write its terminal failure row.
    await repository.update({ idempotencyKey: 'key-b' }, { attempts: 5 });
    // A backoff far beyond the test timeout: destroy only resolves if the stop cuts the running backoff short.
    const config = new ConfigService({ webhook: { retryDelay: 600_000, timeout: 1000 } });
    const hooks = new HookManager();
    const execute = jest.spyOn(hooks, 'execute');
    const delivery = new WebhookDeliveryService(webhooks, failures, config, hooks, outbox);
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    let posted!: () => void;
    const firstPost = new Promise<void>(resolve => (posted = resolve));
    const post = jest.spyOn(ssrf, 'withSafeFetch').mockImplementation((_url, _init, use) => {
      posted();
      return Promise.resolve(use(new Response(null, { status: 503 })));
    });

    const sweep = reconciler.sweep({ intervalMs: 1000, graceMs: 0, batchSize: 10, maxAttempts: 5 });
    await firstPost;
    // Let the 503 settle so the retry backoff timer is already running when the stop lands.
    await new Promise(resolve => setImmediate(resolve));
    await reconciler.onModuleDestroy();
    const postsAtDestroy = post.mock.calls.length;
    const stats = await sweep;

    expect(postsAtDestroy).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
    // An interruption, not a delivery fault: counted as skipped, not failed.
    expect(stats).toMatchObject({ replayed: 0, failed: 0, skipped: 1 });
    const rows = await repository.find({ order: { idempotencyKey: 'ASC' } });
    expect(rows.map(row => [row.idempotencyKey, row.state, row.attempts])).toEqual([
      ['key-a', 'pending', 1],
      ['key-b', 'pending', 5],
    ]);
    // Interrupted, not given up: no terminal failure row or error hook, and both stay pending for the next start.
    expect(await failures.count()).toBe(0);
    expect(execute.mock.calls.filter(([name]) => name === 'webhook:error')).toHaveLength(0);
  });

  it('stops the direct fallback of a replay the queue refused in its backoff on destroy', async () => {
    await webhooks.update(primary.id, { retryCount: 3 });
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    await outbox.open({
      webhookId: primary.id,
      sessionId: primary.sessionId,
      event: 'message.received',
      idempotencyKey: 'key-a',
      deliveryId: randomUUID(),
      payload: { id: 1 },
    });
    await repository.update({ idempotencyKey: 'key-a' }, { createdAt: new Date(Date.now() - 600_000) });
    const config = new ConfigService({ queue: { enabled: true }, webhook: { retryDelay: 600_000, timeout: 1000 } });
    const hooks = new HookManager();
    const execute = jest.spyOn(hooks, 'execute');
    const queue = {
      add: jest.fn().mockRejectedValue(new Error('Connection is closed')),
      getJob: jest.fn().mockResolvedValue(undefined),
      waitUntilReady: jest.fn().mockResolvedValue(undefined),
    };
    const delivery = new WebhookDeliveryService(webhooks, failures, config, hooks, outbox, undefined, queue as never);
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    let posted!: () => void;
    const firstPost = new Promise<void>(resolve => (posted = resolve));
    const post = jest.spyOn(ssrf, 'withSafeFetch').mockImplementation((_url, _init, use) => {
      posted();
      return Promise.resolve(use(new Response(null, { status: 503 })));
    });

    const sweep = reconciler.sweep({ intervalMs: 1000, graceMs: 0, batchSize: 10, maxAttempts: 5 });
    await firstPost;
    // Let the 503 settle so the retry backoff timer is already running when the stop lands.
    await new Promise(resolve => setImmediate(resolve));
    await reconciler.onModuleDestroy();
    const stats = await sweep;

    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ replayed: 0, failed: 0, skipped: 1 });
    expect(await failures.count()).toBe(0);
    const errors = execute.mock.calls.filter(([name]) => name === 'webhook:error');
    expect(errors).toHaveLength(1);
    expect(errors[0][1]).toMatchObject({ error: expect.stringContaining('Queue failed') as string });
    expect(await repository.findOneByOrFail({ idempotencyKey: 'key-a' })).toMatchObject({
      state: 'pending',
      attempts: 1,
    });
  });

  // Before Redis has ever connected, the queue add waits up to the connect timeout and then falls back
  // to a direct POST. A replay whose owner stopped during that wait must send nothing and run no hooks.
  it('sends nothing for a replay stopped while its queue add waited for a first connect', async () => {
    const config = new ConfigService({ queue: { enabled: true }, webhook: { timeout: 1000 } });
    const hooks = new HookManager();
    const execute = jest.spyOn(hooks, 'execute');
    let onWait!: () => void;
    const waiting = new Promise<void>(resolve => (onWait = resolve));
    const never = () => new Promise<never>(() => {});
    const queue = {
      add: jest.fn(never),
      waitUntilReady: jest.fn(() => {
        onWait();
        return never();
      }),
    };
    const outbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
    const delivery = new WebhookDeliveryService(webhooks, failures, config, hooks, outbox, undefined, queue as never);
    const post = jest
      .spyOn(ssrf, 'withSafeFetch')
      .mockImplementation((_url, _init, use) => Promise.resolve(use(new Response(null, { status: 200 }))));
    const stop = new AbortController();

    let result: unknown;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const running = delivery
        .redeliver(primary, primary.sessionId, 'message.received', 'key-a', {}, { signal: stop.signal })
        .then(
          outcome => outcome,
          (error: Error) => error.name,
        );
      await waiting;
      stop.abort();
      await jest.advanceTimersByTimeAsync(producerConnectWaitMs());
      result = await running;
    } finally {
      jest.useRealTimers();
    }

    expect(result).toBe('AbortError');
    expect(queue.add).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(execute.mock.calls.map(([name]) => name).filter(name => name !== 'webhook:before')).toEqual([]);
    expect(await failures.count()).toBe(0);
  });

  describe('a spent replay budget', () => {
    const spent = (idempotencyKey: string) => ({
      id: 'outbox-row',
      webhookId: primary.id,
      sessionId: primary.sessionId,
      event: 'message.received',
      idempotencyKey,
      payload: { id: 1 },
      attempts: 5,
    });
    const build = (webhook: Record<string, unknown> = {}) =>
      new WebhookDeliveryService(
        webhooks,
        failures,
        new ConfigService({ webhook }),
        new HookManager(),
        new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent)),
      );

    it('keeps the reason a shed delivery was recorded with, which the generic row would replace', async () => {
      await failures.save(
        failures.create({
          webhookId: primary.id,
          sessionId: primary.sessionId,
          event: 'message.received',
          url: primary.url,
          idempotencyKey: 'key-shed',
          attempts: 0,
          lastError: 'Webhook payload is 210 bytes after webhook:before hooks, exceeds 50',
        }),
      );

      expect(await build().recordReplayExhaustion(spent('key-shed'), primary.url)).toBe(true);

      const rows = await failures.find();
      expect(rows).toHaveLength(1);
      expect(rows[0].attempts).toBe(5);
      expect(rows[0].lastError).toBe(
        'Webhook replay budget exhausted; last error: Webhook payload is 210 bytes after webhook:before hooks, exceeds 50',
      );
    });

    it('records the plain exhaustion reason when nothing was recorded before', async () => {
      expect(await build().recordReplayExhaustion(spent('key-plain'), primary.url)).toBe(true);
      expect((await failures.find()).map(row => row.lastError)).toEqual(['Webhook replay budget exhausted']);
    });

    it('leaves a terminal failure that is already on record as it is', async () => {
      await failures.save(
        failures.create({
          webhookId: primary.id,
          sessionId: primary.sessionId,
          event: 'message.received',
          url: primary.url,
          idempotencyKey: 'key-failed',
          attempts: 3,
          lastStatusCode: 503,
          lastError: 'HTTP 503: Service Unavailable',
        }),
      );

      expect(await build().recordReplayExhaustion(spent('key-failed'), primary.url)).toBe(true);

      // The receiver's own answer is what the operator has to act on; the generic reason would replace it.
      const rows = await failures.find();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ attempts: 3, lastStatusCode: 503, lastError: 'HTTP 503: Service Unavailable' });
    });

    it('stores no event body on the exhaustion row while payload retention is off', async () => {
      await build().recordReplayExhaustion(spent('key-private'), primary.url);

      const [row] = await failures.find({ select: { id: true, payload: true } });
      expect(row.payload).toBeNull();
    });

    it('hands the replay payload to a recent terminal row recorded before retention was enabled', async () => {
      await build().recordReplayExhaustion(spent('key-retention-enabled'), primary.url);

      expect(
        await build({ failurePayloadRetentionHours: 24 }).recordReplayExhaustion(
          spent('key-retention-enabled'),
          primary.url,
        ),
      ).toBe(true);

      const [row] = await failures.find({ select: { id: true, payload: true, attempts: true, lastError: true } });
      expect(row.payload).toEqual({ id: 1 });
      expect(row.attempts).toBe(5);
      expect(row.lastError).toBe('Webhook replay budget exhausted');
    });

    it.each(['expired', 'retained', 'disabled'] as const)('preserves %s terminal payload state', async state => {
      const key = `key-${state}`;
      await build().recordReplayExhaustion(spent(key), primary.url);
      if (state === 'expired') {
        await failures.update({ idempotencyKey: key }, { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
      }
      if (state === 'retained') {
        await failures.update({ idempotencyKey: key }, { payload: { original: true } });
      }

      expect(
        await build({ failurePayloadRetentionHours: state === 'disabled' ? 0 : 24 }).recordReplayExhaustion(
          spent(key),
          primary.url,
        ),
      ).toBe(true);

      const [row] = await failures.find({ select: { id: true, payload: true, attempts: true } });
      expect(row.payload).toEqual(state === 'retained' ? { original: true } : null);
      expect(row.attempts).toBe(5);
    });

    it('keeps the replay copy when attaching its payload to an existing terminal row fails', async () => {
      await build().recordReplayExhaustion(spent('key-write-failed'), primary.url);
      jest.spyOn(failures, 'update').mockRejectedValueOnce(new Error('database unavailable'));

      expect(
        await build({ failurePayloadRetentionHours: 24 }).recordReplayExhaustion(
          spent('key-write-failed'),
          primary.url,
        ),
      ).toBe(false);
    });

    it('keeps the event body on the exhaustion row for a redrive while payload retention is on', async () => {
      await build({ failurePayloadRetentionHours: 24 }).recordReplayExhaustion(spent('key-kept'), primary.url);

      const [row] = await failures.find({ select: { id: true, payload: true } });
      expect(row.payload).toEqual({ id: 1 });
    });
  });

  it('does not replay a row whose pre-checks were under way when destroy began', async () => {
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    for (const [i, key] of ['key-a', 'key-b'].entries()) {
      await outbox.open({
        webhookId: primary.id,
        sessionId: primary.sessionId,
        event: 'message.received',
        idempotencyKey: key,
        deliveryId: randomUUID(),
        payload: { id: i },
      });
      await repository.update({ idempotencyKey: key }, { createdAt: new Date(Date.now() - 600_000 + i) });
    }
    const config = new ConfigService({ webhook: { retryDelay: 300, timeout: 1000 } });
    const delivery = new WebhookDeliveryService(webhooks, failures, config, new HookManager(), outbox);
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    const post = jest
      .spyOn(ssrf, 'withSafeFetch')
      .mockImplementation((_url, _init, use) => Promise.resolve(use(new Response(null, { status: 200 }))));
    let reached!: () => void;
    const secondCheck = new Promise<void>(resolve => (reached = resolve));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    jest
      .spyOn(delivery, 'isQueueJobPending')
      .mockImplementationOnce(() => Promise.resolve(false))
      .mockImplementationOnce(async () => {
        reached();
        await held;
        return false;
      });

    const sweep = reconciler.sweep({ intervalMs: 1000, graceMs: 0, batchSize: 10, maxAttempts: 5 });
    await secondCheck;
    const destroyed = reconciler.onModuleDestroy();
    release();
    await destroyed;
    await sweep;

    expect(post).toHaveBeenCalledTimes(1);
    expect(await repository.findOneByOrFail({ idempotencyKey: 'key-b' })).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
  });

  it('does not POST a retry whose backoff ended before the stop', async () => {
    await webhooks.update(primary.id, { retryCount: 2 });
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    await outbox.open({
      webhookId: primary.id,
      sessionId: primary.sessionId,
      event: 'message.received',
      idempotencyKey: 'key-a',
      deliveryId: randomUUID(),
      payload: { id: 1 },
    });
    await repository.update({ idempotencyKey: 'key-a' }, { createdAt: new Date(Date.now() - 600_000) });
    const hooks = new HookManager();
    const execute = jest.spyOn(hooks, 'execute');
    const config = new ConfigService({ webhook: { retryDelay: 1, timeout: 1000 } });
    const delivery = new WebhookDeliveryService(webhooks, failures, config, hooks, outbox);
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    const post = jest
      .spyOn(ssrf, 'withSafeFetch')
      .mockImplementation((_url, _init, use) => Promise.resolve(use(new Response(null, { status: 503 }))));
    // The stop lands while the retry re-reads its webhook, after the backoff has already ended.
    const findOne = webhooks.findOne.bind(webhooks);
    let destroyed: Promise<void> | undefined;
    jest.spyOn(webhooks, 'findOne').mockImplementation(options => {
      if (post.mock.calls.length === 1) destroyed ??= reconciler.onModuleDestroy();
      return findOne(options);
    });

    const stats = await reconciler.sweep({ intervalMs: 1000, graceMs: 0, batchSize: 10, maxAttempts: 5 });
    await destroyed;

    expect(destroyed).toBeDefined();
    expect(post).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ replayed: 0, failed: 0, skipped: 1 });
    expect(await failures.count()).toBe(0);
    expect(execute.mock.calls.filter(([name]) => name === 'webhook:error')).toHaveLength(0);
    expect(await repository.findOneByOrFail({ idempotencyKey: 'key-a' })).toMatchObject({
      state: 'pending',
      attempts: 1,
    });
  });

  it('reports a last-attempt replay failure that lands after the stop as a terminal failure', async () => {
    const repository = ds.getRepository(WebhookOutboxEvent);
    const outbox = new WebhookOutboxService(repository);
    await outbox.open({
      webhookId: primary.id,
      sessionId: primary.sessionId,
      event: 'message.received',
      idempotencyKey: 'key-a',
      deliveryId: randomUUID(),
      payload: { id: 1 },
    });
    await repository.update({ idempotencyKey: 'key-a' }, { createdAt: new Date(Date.now() - 600_000) });
    const hooks = new HookManager();
    const execute = jest.spyOn(hooks, 'execute');
    const config = new ConfigService({ webhook: { retryDelay: 300, timeout: 1000 } });
    const delivery = new WebhookDeliveryService(webhooks, failures, config, hooks, outbox);
    const reconciler = new WebhookReconcilerService(webhooks, outbox, delivery, config);
    let posted!: () => void;
    const firstPost = new Promise<void>(resolve => (posted = resolve));
    let fail!: () => void;
    const held = new Promise<void>(resolve => (fail = resolve));
    jest.spyOn(ssrf, 'withSafeFetch').mockImplementation(async (_url, _init, use) => {
      posted();
      await held;
      return use(new Response(null, { status: 503 }));
    });

    const sweep = reconciler.sweep({ intervalMs: 1000, graceMs: 0, batchSize: 10, maxAttempts: 5 });
    await firstPost;
    const destroyed = reconciler.onModuleDestroy();
    fail();
    await destroyed;

    // retryCount 1: the POST in flight at the stop was the only attempt, so its failure is final, and
    // destroy waits for it to be recorded rather than leaving it to land after teardown.
    expect(await failures.count()).toBe(1);
    expect(execute.mock.calls.filter(([name]) => name === 'webhook:error')).toHaveLength(1);
    expect(await sweep).toMatchObject({ replayed: 0, failed: 1 });
    expect(await repository.findOneByOrFail({ idempotencyKey: 'key-a' })).toMatchObject({
      state: 'pending',
      attempts: 1,
    });
  });
});
