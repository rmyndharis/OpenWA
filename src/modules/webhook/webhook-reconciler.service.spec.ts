import { ConfigService } from '@nestjs/config';
import { WebhookReconcilerService, resolveWebhookReconcilerOptions } from './webhook-reconciler.service';
import { ReplayableDelivery } from './webhook-outbox.service';
import { MAX_TIMER_MS } from '../../config/configuration';
import { LoggerService } from '../../common/services/logger.service';

const OPTS = { intervalMs: 60_000, graceMs: 60_000, batchSize: 50, maxAttempts: 3 };

const row = (over: Partial<ReplayableDelivery> = {}): ReplayableDelivery => ({
  id: 'row-1',
  webhookId: 'wh-1',
  sessionId: 'sess-1',
  event: 'message.received',
  idempotencyKey: 'stored-key_wh-1',
  payload: { from: '628123456789@c.us' },
  attempts: 0,
  ...over,
});

describe('resolveWebhookReconcilerOptions', () => {
  it('defaults, and treats a non-positive interval as disabled', () => {
    expect(resolveWebhookReconcilerOptions({})).toEqual({
      intervalMs: 60_000,
      graceMs: 60_000,
      batchSize: 50,
      maxAttempts: 5,
    });
    expect(resolveWebhookReconcilerOptions({ WEBHOOK_RECONCILE_INTERVAL_MS: '0' }).intervalMs).toBe(0);
  });

  it('rejects a batch size or attempt budget that is not a positive integer', () => {
    const opts = resolveWebhookReconcilerOptions({
      WEBHOOK_RECONCILE_BATCH_SIZE: '0',
      WEBHOOK_RECONCILE_MAX_ATTEMPTS: 'abc',
    });
    expect(opts.batchSize).toBe(50);
    expect(opts.maxAttempts).toBe(5);
  });

  it('clamps oversized WEBHOOK_RECONCILE_GRACE_MS to 36500 days', () => {
    expect(
      resolveWebhookReconcilerOptions({
        WEBHOOK_RECONCILE_GRACE_MS: String(36500 * 86_400_000 + 1000),
      }).graceMs,
    ).toBe(36500 * 86_400_000);
  });
});

describe('WebhookReconcilerService', () => {
  let outbox: { findStale: jest.Mock; close: jest.Mock; countAttempt: jest.Mock };
  let delivery: {
    redeliver: jest.Mock;
    isLocallyPending: jest.Mock;
    recordReplayExhaustion: jest.Mock;
    isQueueJobPending: jest.Mock;
    hasQueueJobCompleted: jest.Mock;
    isMessageHeld: jest.Mock;
  };
  let webhooks: { findOne: jest.Mock };
  let service: WebhookReconcilerService;

  beforeEach(() => {
    outbox = {
      findStale: jest.fn().mockResolvedValue([]),
      close: jest.fn(),
      countAttempt: jest.fn().mockResolvedValue(true),
    };
    delivery = {
      redeliver: jest.fn().mockResolvedValue('delivered'),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
    };
    webhooks = {
      findOne: jest.fn().mockResolvedValue({ id: 'wh-1', sessionId: 'sess-1', active: true, events: ['*'] }),
    };
    service = new WebhookReconcilerService(webhooks as never, outbox as never, delivery as never, new ConfigService());
  });

  it('leaves the deliveries of a message alone while a change of it is kept on this node', async () => {
    outbox.findStale.mockResolvedValue([
      row({ id: 'r1', idempotencyKey: 'msg_sess-1_HELD_wh-1' }),
      row({ id: 'r2', idempotencyKey: 'msg_sess-1_FREE_wh-1' }),
    ]);
    delivery.isMessageHeld.mockImplementation((key: string) => key === 'msg_sess-1_HELD_wh-1');

    const stats = await service.sweep(OPTS);

    expect(delivery.isMessageHeld).toHaveBeenCalledWith('msg_sess-1_HELD_wh-1', 'wh-1', expect.anything());
    expect(delivery.redeliver.mock.calls.map(([, , , key]: unknown[]) => key)).toEqual(['msg_sess-1_FREE_wh-1']);
    expect(outbox.countAttempt).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ scanned: 2, skipped: 1, replayed: 1 });
  });

  describe('a pass the database failed', () => {
    const t0 = new Date('2026-11-27T10:00:00Z');
    const at = (ms: number): Date => new Date(t0.getTime() + ms);
    const failOnce = async (): Promise<void> => {
      outbox.findStale.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
      await expect(service.sweep(OPTS, t0)).rejects.toThrow('Connection terminated unexpectedly');
    };

    it('replays nothing for one grace period from the first pass that reads again', async () => {
      await failOnce();
      outbox.findStale.mockResolvedValue([row()]);

      await service.sweep(OPTS, at(5_000));
      await service.sweep(OPTS, at(5_000 + OPTS.graceMs - 1));
      expect(delivery.redeliver).not.toHaveBeenCalled();
      await service.sweep(OPTS, at(5_000 + OPTS.graceMs));

      expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    });

    // A page the stop of its pass cut short read nothing, so it does not say the database answers again.
    it('holds nothing back and logs no hold for a page the stop of its pass cut short', async () => {
      await failOnce();
      const warn = jest.spyOn(LoggerService.prototype, 'warn');
      let destroyed: Promise<void> | undefined;
      outbox.findStale.mockImplementationOnce(() => {
        destroyed = service.onModuleDestroy();
        return Promise.resolve([]);
      });
      try {
        await service.sweep(OPTS, at(5_000));
        await destroyed;

        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('holds nothing back with no grace period, nor after a pass that read', async () => {
      await failOnce();
      outbox.findStale.mockResolvedValue([row()]);
      await service.sweep({ ...OPTS, graceMs: 0 }, at(1));
      expect(delivery.redeliver).toHaveBeenCalledTimes(1);

      await service.sweep(OPTS, at(2));
      expect(delivery.redeliver).toHaveBeenCalledTimes(2);
    });
  });

  it('replays a stranded delivery with the STORED idempotency key', async () => {
    outbox.findStale.mockResolvedValue([row()]);

    const stats = await service.sweep(OPTS);

    // Deriving a fresh key would make the replay read as a second event at the receiver rather than
    // a retry of the first, which is the whole reason the key is stored rather than recomputed.
    expect(delivery.redeliver).toHaveBeenCalledWith(
      { id: 'wh-1', sessionId: 'sess-1', active: true, events: ['*'] },
      'sess-1',
      'message.received',
      'stored-key_wh-1',
      { from: '628123456789@c.us' },
      { signal: expect.any(AbortSignal) as AbortSignal, oneDirectAttempt: false },
    );
    // redeliver retires a delivered event's row itself; a second close here only repeats the write.
    expect(outbox.close).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ scanned: 1, replayed: 1 });
  });

  // The REAL shape of a delivery failure. redeliver resolves 'failed' rather than rejecting, because
  // every failing path inside it already dead-letters and logs; an earlier version of this test
  // mocked a rejection instead, which the collaborator cannot produce, so the budget it claimed to
  // guard was never exercised and a dead-lettered event was retired as 'dispatched' on sweep one.
  it('leaves a row pending when the replay did not deliver, so the budget is actually spent', async () => {
    outbox.findStale.mockResolvedValue([row({ attempts: 1 })]);
    delivery.redeliver.mockResolvedValue('failed');

    const stats = await service.sweep(OPTS);

    expect(outbox.countAttempt).toHaveBeenCalledWith('row-1', 1);
    expect(outbox.countAttempt.mock.invocationCallOrder[0]).toBeLessThan(
      delivery.redeliver.mock.invocationCallOrder[0],
    );
    // Left pending on purpose: the next sweep picks it up again until the budget runs out.
    expect(outbox.close).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ replayed: 0, failed: 1 });
  });

  // Direct mode replays one row at a time with the full retry schedule. A receiver that never answers
  // would cost that schedule per stranded row and hold every webhook queued behind it.
  describe('a receiver that already failed in this pass', () => {
    const replayedWith = (): Array<[string, boolean]> =>
      delivery.redeliver.mock.calls.map(
        ([wh, , , key, , options]: [
          { id: string },
          string,
          string,
          string,
          unknown,
          { oneDirectAttempt: boolean },
        ]) => [`${wh.id}/${key}`, options.oneDirectAttempt],
      );

    beforeEach(() => {
      webhooks.findOne.mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve({ id: where.id, sessionId: 'sess-1', active: true, events: ['*'] }),
      );
      outbox.findStale.mockResolvedValue([
        row({ id: 'r1', webhookId: 'wh-down', idempotencyKey: 'k1' }),
        row({ id: 'r2', webhookId: 'wh-down', idempotencyKey: 'k2' }),
        row({ id: 'r3', webhookId: 'wh-up', idempotencyKey: 'k3' }),
        row({ id: 'r4', webhookId: 'wh-down', idempotencyKey: 'k4' }),
      ]);
    });

    it('gets one attempt per further row, while other webhooks keep the full schedule', async () => {
      delivery.redeliver.mockImplementation((wh: { id: string }) =>
        Promise.resolve(wh.id === 'wh-down' ? 'failed' : 'delivered'),
      );

      const stats = await service.sweep(OPTS);

      expect(replayedWith()).toEqual([
        ['wh-down/k1', false],
        ['wh-down/k2', true],
        ['wh-up/k3', false],
        ['wh-down/k4', true],
      ]);
      expect(stats).toMatchObject({ replayed: 1, failed: 3 });
    });

    it('is forgotten by the next sweep, which gives the receiver its full schedule again', async () => {
      delivery.redeliver.mockResolvedValue('failed');
      await service.sweep(OPTS);
      delivery.redeliver.mockClear();

      await service.sweep(OPTS);

      expect(replayedWith()[0]).toEqual(['wh-down/k1', false]);
    });

    it('does not count an unexpected fault as the receiver being down', async () => {
      delivery.redeliver.mockRejectedValue(new Error('boom'));

      await service.sweep(OPTS);

      expect(replayedWith().every(([, once]) => !once)).toBe(true);
    });
  });

  it('leaves retirement of an enqueued replay to the worker', async () => {
    outbox.findStale.mockResolvedValue([row({ attempts: 1 })]);
    delivery.redeliver.mockResolvedValue('enqueued');

    const stats = await service.sweep(OPTS);

    expect(outbox.close).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ replayed: 1, failed: 0 });
  });

  it('retires the row when a plugin cancelled the dispatch, instead of replaying it to death', async () => {
    // A cancelled dispatch is a deliberate drop, not a loss. Reported as 'failed' it was replayed
    // once per sweep until the budget ran out and then marked terminally lost, pointing operators
    // at a delivery-failure row that was never written.
    outbox.findStale.mockResolvedValue([row({ attempts: 1 })]);
    delivery.redeliver.mockResolvedValue('cancelled');

    const stats = await service.sweep(OPTS);

    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'dispatched', 'message.received');
    expect(stats).toMatchObject({ replayed: 1, failed: 0 });
  });

  it('keeps a row pending when the replay throws an unexpected fault', async () => {
    outbox.findStale.mockResolvedValue([row({ attempts: 1 })]);
    delivery.redeliver.mockRejectedValue(new Error('boom'));

    const stats = await service.sweep(OPTS);

    expect(outbox.close).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ replayed: 0, failed: 1 });
  });

  it('stops replaying once the budget is spent instead of looping forever', async () => {
    outbox.findStale.mockResolvedValue([row({ attempts: 3 })]);

    const stats = await service.sweep(OPTS);

    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'failed', 'message.received');
    expect(stats).toMatchObject({ failed: 1, replayed: 0 });
  });

  it('keeps its durable payload when recording a spent budget fails, without another POST', async () => {
    outbox.findStale.mockResolvedValue([row({ attempts: 3 })]);
    delivery.recordReplayExhaustion.mockResolvedValue(false);
    await service.sweep(OPTS);
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
    expect(delivery.recordReplayExhaustion).toHaveBeenCalledTimes(1);
  });

  it('keeps a queued row while BullMQ still owns an active job', async () => {
    outbox.findStale.mockResolvedValue([row({ state: 'queued', deliveryId: 'job' })]);
    delivery.isQueueJobPending.mockResolvedValue(true);
    await service.sweep(OPTS);
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it('closes a queued row whose job already completed instead of replaying it', async () => {
    // A worker settled the job but its outbox row was left behind (a worker that never closes the outbox, or a
    // failed close). A replay would POST an event the receiver already has, up to the budget, and then record
    // a failure for a delivery that succeeded.
    outbox.findStale.mockResolvedValue([row({ state: 'queued', deliveryId: 'job' })]);
    delivery.hasQueueJobCompleted.mockResolvedValue(true);

    const stats = await service.sweep(OPTS);

    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'dispatched', 'message.received');
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.countAttempt).not.toHaveBeenCalled();
    expect(delivery.recordReplayExhaustion).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ skipped: 1, replayed: 0, failed: 0 });
  });

  it('does not replay to a subscription that is gone or switched off', async () => {
    outbox.findStale.mockResolvedValue([row()]);
    webhooks.findOne.mockResolvedValue({ id: 'wh-1', active: false });

    const stats = await service.sweep(OPTS);

    // Replaying here would deliver an event the operator has already unsubscribed from.
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'failed', 'message.received');
    expect(stats).toMatchObject({ skipped: 1 });
  });

  it('does not replay an event the webhook has since unsubscribed from', async () => {
    outbox.findStale.mockResolvedValue([row({ event: 'message.received' })]);
    webhooks.findOne.mockResolvedValue({ id: 'wh-1', active: true, events: ['session.status'] });

    const stats = await service.sweep(OPTS);

    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'failed', 'message.received');
    expect(stats).toMatchObject({ skipped: 1, replayed: 0 });
  });

  it('leaves a row alone while this node is still dispatching it', async () => {
    // A direct delivery with retries, or one parked behind slow receivers, can stay pending past the
    // grace window. Replaying it would POST alongside the original and spend its budget mid-flight.
    outbox.findStale.mockResolvedValue([row({ attempts: 3 })]);
    delivery.isLocallyPending.mockImplementation((key: string) => key === 'stored-key_wh-1');

    const stats = await service.sweep(OPTS);

    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.countAttempt).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ scanned: 1, skipped: 1, replayed: 0, failed: 0 });
  });

  it('does not replay a row that settled after the batch was read', async () => {
    // The original dispatch finished while an earlier row in the pass was replaying: no longer
    // locally pending, but no longer pending in the database either.
    outbox.findStale.mockResolvedValue([row({ attempts: 1 })]);
    outbox.countAttempt.mockResolvedValue(false);

    const stats = await service.sweep(OPTS);

    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ scanned: 1, skipped: 1, replayed: 0, failed: 0 });
  });

  it('moves its cursor past rows a page read could not return, instead of reading them again', async () => {
    // A page made only of rows whose stored payload is unreadable returns nothing, but it was scanned, and it filled
    // its batch: more rows may lie behind it.
    outbox.findStale.mockImplementationOnce(
      (_cutoff, _limit, _after, onScanned?: (lastId: string, covered: number) => void) => {
        onScanned?.('row-9', OPTS.batchSize);
        return Promise.resolve([]);
      },
    );

    await service.sweep(OPTS);
    expect(outbox.findStale).toHaveBeenCalledTimes(1);

    await service.sweep(OPTS);
    expect((outbox.findStale.mock.calls as unknown[][])[1][2]).toBe('row-9');
  });

  // A page at the cursor that its stop cut short is not the end of the stale rows: no page from the oldest follows it.
  it('reads no second page once the stop cut the first short', async () => {
    outbox.findStale.mockImplementationOnce(
      (_cutoff, _limit, _after, onScanned?: (lastId: string, covered: number) => void) => {
        onScanned?.('row-9', OPTS.batchSize);
        return Promise.resolve([]);
      },
    );
    await service.sweep(OPTS);
    let destroyed: Promise<void> | undefined;
    outbox.findStale.mockImplementationOnce(() => {
      destroyed = service.onModuleDestroy();
      return Promise.resolve([]);
    });
    await service.sweep(OPTS);
    await destroyed;

    expect((outbox.findStale.mock.calls as unknown[][]).map(call => call[2])).toStrictEqual([undefined, 'row-9']);
  });

  // Both page reads of a pass, the one at its cursor and the one from the oldest row after it, end once it is stopped.
  it('hands each page read the stop of its pass', async () => {
    outbox.findStale.mockImplementationOnce(
      (_cutoff, _limit, _after, onScanned?: (lastId: string, covered: number) => void) => {
        onScanned?.('row-9', OPTS.batchSize);
        return Promise.resolve([]);
      },
    );
    await service.sweep(OPTS);
    await service.sweep(OPTS);

    const calls = outbox.findStale.mock.calls as unknown[][];
    expect(calls.map(call => call[2])).toStrictEqual([undefined, 'row-9', undefined]);
    const stops = calls.map(call => call[4] as () => boolean);
    expect(stops.map(stopped => stopped())).toEqual([false, false, false]);
    await service.onModuleDestroy();
    expect(stops.map(stopped => stopped())).toEqual([true, true, true]);
  });

  it('starts the next pass at the oldest row when a page did not fill its batch', async () => {
    outbox.findStale.mockImplementationOnce(
      (_cutoff, _limit, _after, onScanned?: (lastId: string, covered: number) => void) => {
        onScanned?.('row-3', 3); // three unreadable rows and the end of the stale rows
        return Promise.resolve([]);
      },
    );

    await service.sweep(OPTS);
    await service.sweep(OPTS);

    expect((outbox.findStale.mock.calls as unknown[][])[1][2]).toBeUndefined();
  });

  it('keeps its cursor behind a page of readable rows that filled the batch, and drops it behind one that did not', async () => {
    const page = (size: number) => Array.from({ length: size }, (_, index) => row({ id: `row-${index}` }));
    outbox.findStale.mockResolvedValueOnce(page(OPTS.batchSize)).mockResolvedValueOnce(page(OPTS.batchSize - 1));

    await service.sweep(OPTS);
    await service.sweep(OPTS);
    await service.sweep(OPTS);

    const afters = (outbox.findStale.mock.calls as unknown[][]).map(call => call[2]);
    expect(afters).toEqual([undefined, `row-${OPTS.batchSize - 1}`, undefined]);
  });

  it('never stacks a second pass on top of a slow one', async () => {
    let release: () => void = () => {};
    outbox.findStale.mockImplementation(
      () => new Promise<ReplayableDelivery[]>(resolve => (release = () => resolve([]))),
    );

    const first = service.sweep(OPTS);
    const second = await service.sweep(OPTS);
    release();
    await first;

    expect(second).toEqual({ scanned: 0, replayed: 0, failed: 0, skipped: 0 });
    expect(outbox.findStale).toHaveBeenCalledTimes(1);
  });

  // A queue lookup against a stalled Redis may not return, and the destroy hooks after this one
  // (engines, session leases, plugins) must not wait on it for ever.
  it('stops waiting on destroy after WEBHOOK_SHUTDOWN_DRAIN_MS and replays nothing once the lookup returns', async () => {
    outbox.findStale.mockResolvedValue([row({ deliveryId: 'job-1' })]);
    let reached!: () => void;
    const lookedUp = new Promise<void>(resolve => (reached = resolve));
    let answer!: (pending: boolean) => void;
    delivery.isQueueJobPending.mockImplementation(() => {
      reached();
      return new Promise<boolean>(resolve => (answer = resolve));
    });
    service = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService({ webhook: { shutdownDrainMs: 2000 } }),
    );

    const sweep = service.sweep(OPTS);
    await lookedUp;
    let destroyed = false;
    let destroyedBeforeDeadline: boolean;
    let destroyedAtDeadline: boolean;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      void service.onModuleDestroy().then(() => (destroyed = true));
      await jest.advanceTimersByTimeAsync(1999);
      await new Promise(setImmediate);
      destroyedBeforeDeadline = destroyed;
      await jest.advanceTimersByTimeAsync(1);
      await new Promise(setImmediate);
      destroyedAtDeadline = destroyed;
    } finally {
      jest.useRealTimers();
    }
    answer(false);
    const stats = await sweep;

    expect(destroyedBeforeDeadline).toBe(false);
    expect(destroyedAtDeadline).toBe(true);
    expect(stats).toMatchObject({ replayed: 0, failed: 0 });
    expect(outbox.countAttempt).not.toHaveBeenCalled();
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it('keeps waiting on destroy when WEBHOOK_SHUTDOWN_DRAIN_MS is above the Node timer ceiling', async () => {
    outbox.findStale.mockResolvedValue([row({ deliveryId: 'job-1' })]);
    let reached!: () => void;
    const lookedUp = new Promise<void>(resolve => (reached = resolve));
    let answer!: (pending: boolean) => void;
    delivery.isQueueJobPending.mockImplementation(() => {
      reached();
      return new Promise<boolean>(resolve => (answer = resolve));
    });
    service = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService({ webhook: { shutdownDrainMs: MAX_TIMER_MS + 1 } }),
    );

    const sweep = service.sweep(OPTS);
    await lookedUp;
    let destroyed = false;
    let destroyedEarly: boolean;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      void service.onModuleDestroy().then(() => (destroyed = true));
      await jest.advanceTimersByTimeAsync(60_000);
      await new Promise(setImmediate);
      destroyedEarly = destroyed;
    } finally {
      jest.useRealTimers();
    }
    answer(false);
    await sweep;
    await new Promise(setImmediate);

    expect(destroyedEarly).toBe(false);
    expect(destroyed).toBe(true);
  });

  it('does not start a timer when the interval disables it', () => {
    const prev = process.env.WEBHOOK_RECONCILE_INTERVAL_MS;
    process.env.WEBHOOK_RECONCILE_INTERVAL_MS = '0';
    const spy = jest.spyOn(global, 'setInterval');
    try {
      service.onModuleInit();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env.WEBHOOK_RECONCILE_INTERVAL_MS;
      else process.env.WEBHOOK_RECONCILE_INTERVAL_MS = prev;
    }
  });

  it('closes a queued outbox row when a terminal WebhookDeliveryFailure (attempts > 0) already exists instead of re-enqueuing', async () => {
    const failureRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'fail-1' }),
    };
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        active: true,
        events: ['message.received'],
        url: 'https://example.com/hook',
      }),
    };
    const outbox = {
      findStale: jest
        .fn()
        .mockResolvedValue([row({ state: 'queued', deliveryId: 'dlv-failed-1', attempts: 0 } as never)]),
      close: jest.fn().mockResolvedValue(undefined),
      countAttempt: jest.fn().mockResolvedValue(true),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn().mockResolvedValue(undefined),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
      failureRepo as never,
    );

    const stats = await svc.sweep(OPTS);

    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'failed', 'message.received');
    expect(outbox.countAttempt).not.toHaveBeenCalled();
    expect(delivery.redeliver).not.toHaveBeenCalled();
    expect(stats.replayed).toBe(0);
    expect(stats.skipped).toBe(1);
  });

  it('preserves crash-recovery re-enqueue for a queued outbox row when no terminal WebhookDeliveryFailure exists', async () => {
    const failureRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        active: true,
        events: ['message.received'],
        url: 'https://example.com/hook',
      }),
    };
    const outbox = {
      findStale: jest
        .fn()
        .mockResolvedValue([row({ state: 'queued', deliveryId: 'dlv-crashed-1', attempts: 0 } as never)]),
      close: jest.fn().mockResolvedValue(undefined),
      countAttempt: jest.fn().mockResolvedValue(true),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn().mockResolvedValue(undefined),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
      failureRepo as never,
    );

    const stats = await svc.sweep(OPTS);

    expect(outbox.close).not.toHaveBeenCalled();
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(stats.replayed).toBe(1);
  });

  it('scopes isLocallyPending and queued terminal failure checks by event for Note-to-Self deliveries sharing an idempotencyKey', async () => {
    const failureRepo = {
      findOne: jest.fn(({ where }: { where: { event?: string } }) =>
        Promise.resolve(where.event === 'message.sent' ? { id: 'fail-sent' } : null),
      ),
    };
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        active: true,
        events: ['*'],
        url: 'https://example.com/hook',
      }),
    };
    const sentRow = row({
      id: 'ob-sent',
      event: 'message.sent',
      state: 'queued',
      deliveryId: 'dlv-sent',
      idempotencyKey: 'note-to-self-key',
      attempts: 0,
    } as never);
    const recvRow = row({
      id: 'ob-recv',
      event: 'message.received',
      state: 'queued',
      deliveryId: 'dlv-recv',
      idempotencyKey: 'note-to-self-key',
      attempts: 0,
    } as never);
    const outbox = {
      findStale: jest.fn().mockResolvedValue([sentRow, recvRow]),
      close: jest.fn().mockResolvedValue(undefined),
      countAttempt: jest.fn().mockResolvedValue(true),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn((key: string, event?: string) => key === 'note-to-self-key' && event === 'other.event'),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn().mockResolvedValue(undefined),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
      failureRepo as never,
    );

    const stats = await svc.sweep(OPTS);

    expect(delivery.isLocallyPending).toHaveBeenCalledWith('note-to-self-key', 'message.sent');
    expect(delivery.isLocallyPending).toHaveBeenCalledWith('note-to-self-key', 'message.received');
    expect(
      (failureRepo.findOne.mock.calls as Array<[{ where: Record<string, unknown> }]>).map(([arg]) => arg.where),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          webhookId: 'wh-1',
          idempotencyKey: 'note-to-self-key',
          event: 'message.received',
        }),
      ]),
    );
    expect(outbox.close).toHaveBeenCalledTimes(1);
    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'note-to-self-key', 'failed', 'message.sent');
    expect(delivery.redeliver).toHaveBeenCalledTimes(1);
    expect(delivery.redeliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'wh-1' }),
      'sess-1',
      'message.received',
      'note-to-self-key',
      expect.anything(),
      expect.anything(),
    );
    expect(stats.replayed).toBe(1);
    expect(stats.skipped).toBe(1);
  });

  it('restores cursor and engages outage recovery grace when countAttempt throws a DB error', async () => {
    const t1 = new Date('2026-01-01T00:00:01.000Z');
    const t2 = new Date('2026-01-01T00:00:02.000Z');
    const row1 = { ...row({ id: 'ob-1', idempotencyKey: 'k1', attempts: 0 }), createdAt: t1 };
    const row2 = { ...row({ id: 'ob-2', idempotencyKey: 'k2', attempts: 0 }), createdAt: t2 };
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        active: true,
        events: ['*'],
        url: 'https://example.com/hook',
      }),
    };
    const outbox = {
      findStale: jest
        .fn()
        .mockResolvedValueOnce([row1, row2])
        .mockResolvedValueOnce([row1, row2])
        .mockResolvedValueOnce([row1, row2]),
      close: jest.fn().mockResolvedValue(undefined),
      countAttempt: jest.fn().mockRejectedValueOnce(new Error('SQLITE_BUSY')).mockResolvedValue(true),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn().mockResolvedValue('delivered'),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
    );

    const t0 = new Date('2026-01-01T01:00:00.000Z');
    // First sweep hits DB error during countAttempt: rethrows, does not replay, and restores cursor.
    await expect(svc.sweep({ ...OPTS, batchSize: 2 }, t0)).rejects.toThrow('SQLITE_BUSY');
    expect(delivery.redeliver).not.toHaveBeenCalled();

    // Next sweep verifies DB answers from restored cursor (undefined) and engages post-outage grace hold.
    const tRecover = new Date(t0.getTime() + 1_000);
    const held = await svc.sweep({ ...OPTS, batchSize: 2 }, tRecover);
    expect(held.replayed).toBe(0);
    expect(outbox.findStale).toHaveBeenNthCalledWith(
      2,
      expect.any(Date),
      2,
      undefined,
      expect.any(Function),
      expect.any(Function),
    );
    expect(delivery.redeliver).not.toHaveBeenCalled();

    // Once the recovery grace elapses, sweep replays both rows from the restored cursor.
    const tAfterHold = new Date(tRecover.getTime() + OPTS.graceMs);
    const resumed = await svc.sweep({ ...OPTS, batchSize: 2 }, tAfterHold);
    expect(resumed.replayed).toBe(2);
    expect(outbox.findStale).toHaveBeenNthCalledWith(
      3,
      expect.any(Date),
      2,
      undefined,
      expect.any(Function),
      expect.any(Function),
    );
    expect(delivery.redeliver).toHaveBeenCalledTimes(2);
  });

  it('skips exhaustion recording when an exhausted non-message outbox row was concurrently settled', async () => {
    const settledRow = row({ id: 'row-settled', event: 'session.status', attempts: OPTS.maxAttempts });
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        url: 'https://example.test/wh',
        active: true,
        events: ['session.status'],
      }),
    };
    const outbox = {
      findStale: jest.fn().mockResolvedValue([settledRow]),
      isOpen: jest.fn().mockResolvedValue(false),
      close: jest.fn(),
      closeIfOpen: jest.fn().mockResolvedValue(false),
      countAttempt: jest.fn(),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn(),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
      clearExhaustionIfSettled: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
    );

    const stats = await svc.sweep(OPTS);
    expect(stats).toEqual({ scanned: 1, replayed: 0, failed: 0, skipped: 1 });
    expect(delivery.recordReplayExhaustion).not.toHaveBeenCalled();
    expect(outbox.closeIfOpen).not.toHaveBeenCalled();
  });

  it('clears a freshly written exhaustion failure when closeIfOpen loses a race to concurrent dispatch', async () => {
    const racedRow = row({ id: 'row-raced', event: 'session.status', attempts: OPTS.maxAttempts });
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        url: 'https://example.test/wh',
        active: true,
        events: ['session.status'],
      }),
    };
    const outbox = {
      findStale: jest.fn().mockResolvedValue([racedRow]),
      isOpen: jest.fn().mockResolvedValue(true),
      close: jest.fn(),
      closeIfOpen: jest.fn().mockResolvedValue(false),
      countAttempt: jest.fn(),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(false),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn(),
      recordReplayExhaustion: jest.fn().mockResolvedValue(true),
      clearExhaustionIfSettled: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
    );

    const stats = await svc.sweep(OPTS);
    expect(stats).toEqual({ scanned: 1, replayed: 0, failed: 0, skipped: 1 });
    expect(delivery.recordReplayExhaustion).toHaveBeenCalledTimes(1);
    expect(outbox.closeIfOpen).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'failed', 'session.status');
    expect(delivery.clearExhaustionIfSettled).toHaveBeenCalledWith(racedRow);
  });

  it('closes a queued row as failed when completedQueueJobOutcome reports a completed terminal failure job', async () => {
    const queuedRow = row({ state: 'queued', deliveryId: 'job-failed-complete' });
    const webhooks = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        url: 'https://example.test/wh',
        active: true,
        events: ['message.received'],
      }),
    };
    const outbox = {
      findStale: jest.fn().mockResolvedValue([queuedRow]),
      close: jest.fn().mockResolvedValue(undefined),
      countAttempt: jest.fn(),
    };
    const delivery = {
      isQueueJobPending: jest.fn().mockResolvedValue(false),
      hasQueueJobCompleted: jest.fn().mockResolvedValue(true),
      completedQueueJobOutcome: jest.fn().mockResolvedValue('failed'),
      isLocallyPending: jest.fn().mockReturnValue(false),
      isMessageHeld: jest.fn().mockReturnValue(false),
      redeliver: jest.fn(),
      recordReplayExhaustion: jest.fn(),
    };
    const svc = new WebhookReconcilerService(
      webhooks as never,
      outbox as never,
      delivery as never,
      new ConfigService(),
    );

    const stats = await svc.sweep(OPTS);
    expect(stats).toEqual({ scanned: 1, replayed: 0, failed: 0, skipped: 1 });
    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'stored-key_wh-1', 'failed', 'message.received');
    expect(delivery.redeliver).not.toHaveBeenCalled();
  });
});
