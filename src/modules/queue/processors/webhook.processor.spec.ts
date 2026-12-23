import { DelayedError, Job } from 'bullmq';
import { DataSource, FindOperator, Repository } from 'typeorm';
import { WebhookOutboxEvent } from '../../webhook/entities/webhook-outbox-event.entity';
import { ConfigService } from '@nestjs/config';
import { WebhookOutboxService } from '../../webhook/webhook-outbox.service';
import { WebhookDeliveryService } from '../../webhook/webhook-delivery.service';
import { Message } from '../../message/entities/message.entity';
import { LidMappingStoreService } from '../../../engine/identity/lid-mapping-store.service';
import { dataHash } from '../../webhook/utils/deliver-once';
import { FAILING_WEBHOOKS_MAX, WebhookProcessor } from './webhook.processor';
import { MAX_WORKER_CLOSE_WAIT_MS } from './close-worker';
import { Webhook } from '../../webhook/entities/webhook.entity';
import { WebhookDeliveryFailure } from '../../webhook/entities/webhook-delivery-failure.entity';
import { HookManager } from '../../../core/hooks';
import { WebhookJobData } from '../../webhook/webhook.service';
import { getWebhookDeliveryFailuresTotal } from '../../../common/metrics/webhook-delivery-metrics';
import { fetch as undiciFetch } from 'undici';
import { createHmac } from 'crypto';
import { LoggerService } from '../../../common/services/logger.service';
import { ShutdownService } from '../../../common/services/shutdown.service';

// Delivery goes through undici's fetch (via the SSRF-pinning helper), so mock that, not global fetch.
jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

/**
 * Regression coverage for the production (QUEUE_ENABLED) webhook delivery path, which was
 * previously untested. Covers the success path, the off-by-one final-attempt gate, the
 * retry-count header, and the redirect refusal when SSRF protection is on.
 */
describe('WebhookProcessor', () => {
  let processor: WebhookProcessor;
  let repo: { update: jest.Mock; findOne: jest.Mock };
  let failureRepo: { insert: jest.Mock; count: jest.Mock; delete: jest.Mock; update: jest.Mock };
  let outbox: {
    close: jest.Mock;
    currentMessagePayload: jest.Mock;
    isMessageHeld: jest.Mock;
    forgetUnwritten: jest.Mock;
  };
  let failureRows: Array<{ webhookId?: string; idempotencyKey?: string | null; event?: string; attempts?: number }>;
  let hookManager: { execute: jest.Mock };
  let configService: { get: jest.Mock };
  let mockFetch: jest.Mock;
  const origProtect = process.env.WEBHOOK_SSRF_PROTECT;

  const makeJob = (overrides: Partial<WebhookJobData> = {}, attemptsMade = 0): Job<WebhookJobData> =>
    ({
      id: 'job-1',
      attemptsMade,
      // BullMQ counts the activation running the job, so a job in process() has started one more.
      attemptsStarted: attemptsMade + 1,
      data: {
        webhookId: 'wh-1',
        url: 'https://8.8.8.8/hook', // IP literal → SSRF guard needs no DNS lookup
        event: 'message.received',
        payload: {
          event: 'message.received',
          timestamp: '',
          sessionId: 'sess-1',
          idempotencyKey: 'k',
          deliveryId: 'd',
          data: {},
        },
        attempt: 1,
        maxRetries: 3,
        ...overrides,
      },
    }) as unknown as Job<WebhookJobData>;

  // What BullMQ hands the 'failed' listener for a job it failed for stalling: the reason is its deferred failure.
  const makeStalledJob = (overrides: Partial<WebhookJobData> = {}, attemptsMade = 1): Job<WebhookJobData> =>
    Object.assign(makeJob(overrides, attemptsMade), { deferredFailure: 'job stalled more than allowable limit' });

  beforeEach(() => {
    repo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // The live row matches makeJob()'s snapshot unless a test says otherwise.
      findOne: jest.fn().mockResolvedValue({
        id: 'wh-1',
        active: true,
        sessionId: 'sess-1',
        url: 'https://8.8.8.8/hook',
        events: ['*'],
      }),
    };
    // Stateful like the real table: the recorder counts existing rows for the delivery before it
    // inserts, so a constant would leave that guard unexercised here and let a duplicated row pass.
    failureRows = [];
    const insertedFailures = failureRows;
    // No outbox row of a message delivery unless a test says otherwise: the job's own payload is posted.
    outbox = {
      close: jest.fn().mockResolvedValue(undefined),
      currentMessagePayload: jest.fn().mockResolvedValue(undefined),
      isMessageHeld: jest.fn().mockReturnValue(false),
      forgetUnwritten: jest.fn(),
    };
    failureRepo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      insert: jest
        .fn()
        .mockImplementation((rowToInsert: { webhookId?: string; idempotencyKey?: string | null; event?: string }) => {
          insertedFailures.push(rowToInsert);
          return Promise.resolve({});
        }),
      delete: jest
        .fn()
        .mockImplementation(
          (where: { webhookId?: string; idempotencyKey?: string; event?: string; attempts?: number }) => {
            const keep = failureRows.filter(
              r =>
                r.webhookId !== where.webhookId ||
                r.idempotencyKey !== where.idempotencyKey ||
                (where.event !== undefined && r.event !== where.event) ||
                (where.attempts !== undefined && r.attempts !== where.attempts),
            );
            const affected = failureRows.length - keep.length;
            failureRows.splice(0, failureRows.length, ...keep);
            return Promise.resolve({ affected });
          },
        ),
      count: jest
        .fn()
        .mockImplementation(
          (opts: { where: { webhookId?: string; idempotencyKey?: string; event?: string; attempts?: unknown } }) =>
            Promise.resolve(
              insertedFailures.filter(
                r =>
                  r.webhookId === opts.where.webhookId &&
                  r.idempotencyKey === opts.where.idempotencyKey &&
                  (opts.where.event === undefined || r.event === opts.where.event) &&
                  (opts.where.attempts === undefined ||
                    (opts.where.attempts instanceof FindOperator && opts.where.attempts.type === 'moreThan'
                      ? ((r as { attempts?: number }).attempts ?? 0) > (opts.where.attempts.value as number)
                      : (r as { attempts?: number }).attempts === opts.where.attempts)),
              ).length,
            ),
        ),
    };
    hookManager = { execute: jest.fn().mockResolvedValue({ continue: true, data: {} }) };
    configService = { get: jest.fn((key: string, def?: unknown) => (key === 'webhook.timeout' ? 25000 : def)) };
    processor = new WebhookProcessor(
      repo as unknown as Repository<Webhook>,
      failureRepo as unknown as Repository<WebhookDeliveryFailure>,
      hookManager as unknown as HookManager,
      configService as unknown as ConfigService,
      outbox as unknown as WebhookOutboxService,
    );
    // The merged delivery path uses withSafeFetch (undici), so mock undici's fetch, not global.fetch.
    mockFetch = undiciFetch as jest.Mock;
    process.env.WEBHOOK_SSRF_PROTECT = 'false'; // delivery-logic tests; redirect test flips it on
  });

  afterEach(() => {
    mockFetch.mockReset();
    if (origProtect === undefined) delete process.env.WEBHOOK_SSRF_PROTECT;
    else process.env.WEBHOOK_SSRF_PROTECT = origProtect;
  });

  it('uses the configured WEBHOOK_TIMEOUT for the request abort signal (not a hardcoded 10s)', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await processor.process(makeJob());

    expect(configService.get).toHaveBeenCalledWith('webhook.timeout', 10000);
    expect(timeoutSpy).toHaveBeenCalledWith(25000);
    timeoutSpy.mockRestore();
  });

  it('on success updates lastTriggeredAt and fires webhook:delivered', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    const result = await processor.process(makeJob());

    expect(result.success).toBe(true);
    expect(repo.update).toHaveBeenCalledTimes(1);
    const updateArgs = repo.update.mock.calls[0] as unknown as [string, { lastTriggeredAt: Date }];
    expect(updateArgs[0]).toBe('wh-1');
    expect(updateArgs[1].lastTriggeredAt).toBeInstanceOf(Date);
    expect(hookManager.execute).toHaveBeenCalledWith('webhook:delivered', expect.anything(), expect.anything());
  });

  // With the queue on, the worker is the only party that retires a queued outbox row: left open, the
  // reconciler replays every queued delivery to the receiver again.
  it('retires the outbox row once the receiver answers 2xx', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await processor.process(makeJob());

    expect(outbox.close).toHaveBeenCalledTimes(1);
    expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'dispatched', 'message.received');
  });

  it('keeps the outbox row when an attempt fails with retries left', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 0))).rejects.toThrow();

    expect(outbox.close).not.toHaveBeenCalled();
  });

  it('sets X-OpenWA-Retry-Count to the attempt number', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await processor.process(makeJob({}, 2));

    const call = mockFetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(call[1].headers['X-OpenWA-Retry-Count']).toBe('2');
  });

  it('throws on a non-ok response WITHOUT firing webhook:error before the final attempt', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 0))).rejects.toThrow();
    expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
  });

  it('fires webhook:error only on the final attempt', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

    // attemptsMade=2, maxRetries=3 -> attemptsMade+1 >= maxRetries -> final
    await expect(processor.process(makeJob({ maxRetries: 3 }, 2))).rejects.toThrow();
    expect(hookManager.execute).toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
  });

  it('persists a durable delivery-failure record on the final attempt (with parsed HTTP status)', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });
    repo.findOne.mockResolvedValue({
      id: 'wh-x',
      active: true,
      sessionId: 'sess-1',
      url: 'https://8.8.8.8/h',
      events: ['*'],
    });

    await expect(
      processor.process(makeJob({ maxRetries: 3, webhookId: 'wh-x', url: 'https://8.8.8.8/h' }, 2)),
    ).rejects.toThrow();

    expect(failureRepo.insert).toHaveBeenCalledTimes(1);
    expect(failureRepo.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookId: 'wh-x',
        url: 'https://8.8.8.8/h',
        sessionId: 'sess-1',
        attempts: 3,
        lastStatusCode: 503,
        lastError: 'HTTP 503: Service Unavailable',
      }),
    );
  });

  it('keeps queue ownership in the outbox when the terminal database write fails', async () => {
    failureRepo.insert.mockRejectedValue(new Error('disk unavailable'));
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Unavailable' });
    await expect(processor.process(makeJob({}, 2))).rejects.toThrow('HTTP 503');
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it('keeps the job replay copy (pre-hook data) on the final-attempt row, never the sent body', async () => {
    configService.get.mockImplementation((key: string, def?: unknown) =>
      key === 'webhook.failurePayloadRetentionHours' ? 24 : def,
    );
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });
    const job = makeJob({ maxRetries: 3, replayData: { from: 'x@c.us', body: 'hi' } }, 2);
    job.data.payload.data = { redacted: true };

    await expect(processor.process(job)).rejects.toThrow();

    expect(failureRepo.insert).toHaveBeenCalledWith(
      expect.objectContaining({ attempts: 3, payload: { from: 'x@c.us', body: 'hi' } }),
    );
  });

  // The outbox copy is closed after this record, so a row recorded while retention was off has to take the copy now.
  it('hands the replay copy to a terminal row of the same delivery recorded without one', async () => {
    configService.get.mockImplementation((key: string, def?: unknown) =>
      key === 'webhook.failurePayloadRetentionHours' ? 24 : def,
    );
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });
    failureRows.push({ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 3 });

    await expect(processor.process(makeJob({ maxRetries: 3, replayData: { body: 'hi' } }, 2))).rejects.toThrow();

    expect(failureRepo.insert).not.toHaveBeenCalled();
    expect(failureRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ webhookId: 'wh-1', idempotencyKey: 'k' }),
      { payload: { body: 'hi' } },
    );
    expect(outbox.close).toHaveBeenCalled();
  });

  it.each(['terminal', 'stalled'])('drops an old queued replay copy after retention is disabled (%s)', async mode => {
    const job = makeJob({ replayData: { body: 'private' } }, 2);
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Unavailable' });
    if (mode === 'terminal') await expect(processor.process(job)).rejects.toThrow();
    else
      await processor.onWorkerFailed(
        Object.assign(job, { deferredFailure: 'job stalled more than allowable limit' }),
        new Error('job stalled more than allowable limit'),
      );
    expect(failureRepo.insert).toHaveBeenCalledTimes(1);
    expect((failureRepo.insert.mock.calls as unknown[][])[0][0]).not.toHaveProperty('payload');
  });

  it('writes no payload for a job enqueued with payload retention off', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 2))).rejects.toThrow();

    expect((failureRepo.insert.mock.calls as unknown[][])[0][0]).not.toHaveProperty('payload');
  });

  it("replaces a replayed delivery's attempts-0 shed row with its own final-attempt row", async () => {
    // The shed row's dedup entry would otherwise suppress this row and keep only the capacity reason.
    failureRows.push({ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 0 });
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 2))).rejects.toThrow();

    expect(failureRepo.delete).toHaveBeenCalledWith({
      webhookId: 'wh-1',
      idempotencyKey: 'k',
      event: 'message.received',
      attempts: 0,
    });
    expect(failureRows).toEqual([expect.objectContaining({ idempotencyKey: 'k', attempts: 3, lastStatusCode: 503 })]);
  });

  it('keeps the delivery error and both rows when the shed-row delete fails', async () => {
    // The final-attempt row is written before the shed row is removed, so a failed delete leaves
    // the event recorded twice rather than not at all. It is logged, not thrown: process() still
    // rejects with the HTTP error.
    failureRows.push({ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 0 });
    failureRepo.delete.mockRejectedValueOnce(new Error('db down'));
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 2))).rejects.toThrow('HTTP 503');

    expect(failureRows).toEqual([
      expect.objectContaining({ idempotencyKey: 'k', attempts: 0 }),
      expect.objectContaining({ idempotencyKey: 'k', attempts: 3, lastStatusCode: 503 }),
    ]);
  });

  it('deletes nothing for a job whose payload carries no idempotency key', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });
    const job = makeJob({ maxRetries: 3 }, 2);
    (job.data.payload as { idempotencyKey?: string }).idempotencyKey = undefined;

    await expect(processor.process(job)).rejects.toThrow();

    expect(failureRepo.delete).not.toHaveBeenCalled();
    expect(failureRepo.insert).toHaveBeenCalledTimes(1);
  });

  it('leaves the shed row alone on an attempt that is not final', async () => {
    failureRows.push({ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 0 });
    mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 0))).rejects.toThrow();

    expect(failureRepo.delete).not.toHaveBeenCalled();
    expect(failureRows).toEqual([expect.objectContaining({ idempotencyKey: 'k', attempts: 0 })]);
  });

  it('does NOT persist a delivery-failure record before the final attempt', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 0))).rejects.toThrow();
    expect(failureRepo.insert).not.toHaveBeenCalled();
  });

  it('refuses to follow a redirect when SSRF protection is on', async () => {
    process.env.WEBHOOK_SSRF_PROTECT = 'true';
    mockFetch.mockResolvedValue({ ok: false, status: 0, type: 'opaqueredirect' });

    await expect(processor.process(makeJob({ maxRetries: 1 }, 0))).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledWith('https://8.8.8.8/hook', expect.objectContaining({ redirect: 'manual' }));
    expect(repo.update).not.toHaveBeenCalled(); // never treated as delivered
  });

  // A literal link-local IP triggers the SSRF guard synchronously before any fetch/DNS, so this is
  // fully offline. The webhook:error hook payload and the durable DLQ row must both carry the generic
  // message — the resolved internal IP is a recon oracle. The server-side logger.error keeps full detail.
  it('redacts the resolved internal IP from the webhook:error payload and DLQ row on an SSRF block', async () => {
    process.env.WEBHOOK_SSRF_PROTECT = 'true';
    repo.findOne.mockResolvedValue({
      id: 'wh-1',
      active: true,
      sessionId: 'sess-1',
      url: 'https://169.254.169.254/h',
      events: ['*'],
    });
    // final attempt (attemptsMade=0, maxRetries=1 → 1 >= 1) so the hook + DLQ fire
    await expect(processor.process(makeJob({ url: 'https://169.254.169.254/h', maxRetries: 1 }, 0))).rejects.toThrow();

    expect(mockFetch).not.toHaveBeenCalled(); // blocked before any network

    const hookCalls = hookManager.execute.mock.calls as unknown as Array<[string, { error: string }, unknown]>;
    const errorHookCall = hookCalls.find(c => c[0] === 'webhook:error');
    expect(errorHookCall).toBeDefined();
    expect(errorHookCall![1].error).toBe('Destination address is not allowed');
    expect(errorHookCall![1].error).not.toMatch(/169\.254\.169\.254/);

    expect(failureRepo.insert).toHaveBeenCalledTimes(1);
    const inserted = (failureRepo.insert.mock.calls[0] as unknown[])[0] as { lastError: string };
    expect(inserted.lastError).toBe('Destination address is not allowed');
    expect(inserted.lastError).not.toMatch(/169\.254\.169\.254/);
  });

  it('clears every failure row of the delivery once the job delivers it', async () => {
    // An earlier inline replay failed (attempts > 0) after a shed (attempts 0); this queued replay
    // then delivered. Both rows would list a delivered event as lost. Another delivery's row stays.
    failureRows.push(
      { webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 0 },
      { webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 3 },
      { webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.sent', attempts: 3 },
      { webhookId: 'wh-1', idempotencyKey: 'other', event: 'message.received', attempts: 3 },
    );
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await expect(processor.process(makeJob())).resolves.toMatchObject({ success: true });

    expect(failureRows).toEqual([
      expect.objectContaining({ idempotencyKey: 'k', event: 'message.sent' }),
      expect.objectContaining({ idempotencyKey: 'other' }),
    ]);
  });

  it('keeps the success outcome when clearing the failure rows fails', async () => {
    failureRepo.delete.mockRejectedValueOnce(new Error('db down'));
    mockFetch.mockResolvedValue({ ok: true, status: 200 });

    await expect(processor.process(makeJob({ maxRetries: 3 }, 2))).resolves.toMatchObject({ success: true });

    expect(failureRepo.delete).toHaveBeenCalledTimes(1);
    expect(failureRepo.insert).not.toHaveBeenCalled();
  });

  it('keeps the success outcome when post-delivery bookkeeping fails after a 2xx (no retry, no DLQ row)', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
    repo.update.mockRejectedValue(new Error('db down'));
    const failuresBefore = getWebhookDeliveryFailuresTotal();

    // Final attempt (attemptsMade=2, maxRetries=3): a bookkeeping throw reaching the catch would
    // file a dead-letter row AND rethrow for a retry — over an already-delivered event.
    const result = await processor.process(makeJob({ maxRetries: 3 }, 2));

    expect(result.success).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(failureRepo.insert).not.toHaveBeenCalled();
    expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore);
    expect(hookManager.execute).toHaveBeenCalledWith('webhook:delivered', expect.anything(), expect.anything());
    expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
  });

  // The job is a snapshot from enqueue time; the operator may have changed the webhook since.
  describe('stale snapshot', () => {
    const live = { id: 'wh-1', active: true, sessionId: 'sess-1', url: 'https://8.8.8.8/hook', events: ['*'] };

    it.each([
      ['deleted', null],
      ['disabled', { ...live, active: false }],
      ['unsubscribed', { ...live, events: ['message.sent'] }],
      ['reassigned', { ...live, sessionId: 'sess-2' }],
    ])('does not POST, retry or dead-letter a job for a %s webhook', async (_label, row) => {
      repo.findOne.mockResolvedValue(row);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      // Final attempt, so a failure path would file a dead-letter row.
      const result = await processor.process(makeJob({ maxRetries: 3 }, 2));

      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
    });

    it('retires the outbox row of a job whose webhook is gone, so the sweep does not replay it', async () => {
      repo.findOne.mockResolvedValue(null);

      await processor.process(makeJob());

      expect(outbox.close).toHaveBeenCalledTimes(1);
      expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'dispatched', 'message.received');
    });

    it('delays a job whose webhook row cannot be read, spending no attempt and filing no dead-letter row', async () => {
      repo.findOne.mockRejectedValue(new Error('db down'));
      const job = makeJob({ maxRetries: 3 }, 2);
      const move = jest.fn().mockResolvedValue(undefined);
      (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = move;

      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

      expect(move).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
    });

    it('counts a webhook row that does not parse as a failed attempt, as it will not parse later either', async () => {
      repo.findOne.mockRejectedValue(new SyntaxError('Unexpected token } in JSON'));

      await expect(processor.process(makeJob({ maxRetries: 3 }, 2))).rejects.toThrow('Unexpected token');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).toHaveBeenCalledTimes(1);
    });

    it('delivers to the current URL with the current headers and secret, not the enqueue-time ones', async () => {
      repo.findOne.mockResolvedValue({
        ...live,
        url: 'https://8.8.4.4/new',
        events: ['message.received'],
        headers: { Authorization: 'Bearer new' },
        secret: 'rotated',
      });
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      // Jobs no longer carry headers, but one enqueued by an earlier release still holds a snapshot
      // in Redis; it must be ignored in favour of the current row.
      const job = makeJob({
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer old',
          'X-OpenWA-Signature': 'sha256=old',
        },
      } as Partial<WebhookJobData>);

      const result = await processor.process(job);

      expect(result.success).toBe(true);
      const [url, init] = mockFetch.mock.calls[0] as unknown as [
        string,
        { headers: Record<string, string>; body: string },
      ];
      expect(url).toBe('https://8.8.4.4/new');
      expect(init.headers.Authorization).toBe('Bearer new');
      const expected = `sha256=${createHmac('sha256', 'rotated').update(init.body).digest('hex')}`;
      expect(init.headers['X-OpenWA-Signature']).toBe(expected);
      expect(init.body).toBe(JSON.stringify(job.data.payload));
    });
  });

  // BullMQ fails a job that stalls more than maxStalledCount (default 1) WITHOUT calling process():
  // the worker emits 'failed' with "job stalled more than allowable limit". Those failures must land
  // in the same dead-letter/metric/hook channels as an ordinary final-attempt failure.
  describe('stall exhaustion (worker failed event)', () => {
    it('records a dead-letter row, metric, and webhook:error for a job failed by a double stall', async () => {
      const failuresBefore = getWebhookDeliveryFailuresTotal();
      // Re-pointed since enqueue: the row names the URL a retry would have used, not the snapshot's.
      repo.findOne.mockResolvedValue({
        id: 'wh-stall',
        active: true,
        sessionId: 'sess-1',
        url: 'https://8.8.8.8/s',
        events: ['*'],
      });

      await processor.onWorkerFailed(
        makeStalledJob({ webhookId: 'wh-stall', url: 'https://8.8.8.8/old' }),
        new Error('job stalled more than allowable limit'),
      );

      expect(failureRepo.insert).toHaveBeenCalledTimes(1);
      expect(failureRepo.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          webhookId: 'wh-stall',
          url: 'https://8.8.8.8/s',
          sessionId: 'sess-1',
          attempts: 1,
          lastStatusCode: null, // no HTTP exchange completed on the stalled attempts
          lastError: 'job stalled more than allowable limit',
        }),
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'webhook:error',
        expect.objectContaining({ webhookId: 'wh-stall', error: 'job stalled more than allowable limit' }),
        expect.anything(),
      );
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore + 1);
    });

    it.each([
      ['deleted', null],
      ['disabled', { id: 'wh-1', active: false, url: 'https://8.8.8.8/hook', events: ['*'] }],
      ['reassigned', { id: 'wh-1', active: true, sessionId: 'sess-2', url: 'https://8.8.8.8/hook', events: ['*'] }],
    ])('files nothing for a job whose webhook was %s', async (_label, row) => {
      repo.findOne.mockResolvedValue(row);

      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
      expect(outbox.close).toHaveBeenCalledTimes(1);
      expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'dispatched', 'message.received');
    });

    it('clears the failing-receiver gate when a stalled job finds its webhook gone', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(processor.process(makeJob())).rejects.toThrow('HTTP 500');
      expect((processor as unknown as { failingWebhooks: Set<string> }).failingWebhooks.has('wh-1')).toBe(true);

      repo.findOne.mockResolvedValueOnce(null);
      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect((processor as unknown as { failingWebhooks: Set<string> }).failingWebhooks.has('wh-1')).toBe(false);
      expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'dispatched', 'message.received');
    });

    it("replaces a replayed delivery's attempts-0 shed row with the stall row", async () => {
      failureRows.push({ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 0 });

      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect(failureRows).toEqual([
        expect.objectContaining({
          idempotencyKey: 'k',
          attempts: 1,
          lastError: 'job stalled more than allowable limit',
        }),
      ]);
    });

    it('still files the stall row when the shed-row delete fails', async () => {
      failureRepo.delete.mockRejectedValueOnce(new Error('db down'));

      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'k', attempts: 1 }));
    });

    // A failed job leaves its outbox row as the only replay copy, so it is retired once a failure row owns
    // the event, whether that row is new or was already on record, and not before.
    it.each<[string, typeof failureRows]>([
      ['a new row', []],
      ['a row already on record', [{ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', attempts: 3 }]],
    ])('retires the outbox row once the stall is recorded in %s', async (_label, existing) => {
      failureRows.push(...existing);

      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect(outbox.close).toHaveBeenCalledTimes(1);
      expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'failed', 'message.received');
    });

    it('keeps the outbox row when the stall row cannot be written', async () => {
      failureRepo.insert.mockRejectedValue(new Error('disk unavailable'));

      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect(failureRepo.insert).toHaveBeenCalledTimes(1);
      expect(outbox.close).not.toHaveBeenCalled();
    });

    it('still records the stall against the enqueue-time URL when the webhook row cannot be read', async () => {
      repo.findOne.mockRejectedValue(new Error('db down'));

      await processor.onWorkerFailed(makeStalledJob(), new Error('job stalled more than allowable limit'));

      expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://8.8.8.8/hook' }));
    });

    it('ignores ordinary delivery failures — process() already records those on the final attempt', async () => {
      await processor.onWorkerFailed(makeJob(), new Error('HTTP 500: Server Error'));

      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
    });

    it('does not dead-letter an ordinary error with the stall message before a successful retry', async () => {
      const error = new Error('job stalled more than allowable limit');
      mockFetch.mockRejectedValueOnce(error);
      await expect(processor.process(makeJob())).rejects.toBe(error);
      await processor.onWorkerFailed(makeJob({}, 1), error);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await expect(processor.process(makeJob({}, 1))).resolves.toMatchObject({ success: true });

      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(failureRows).toEqual([]);
      expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
    });

    it('ignores an undefined job (BullMQ may pass none when removeOnFail deleted it first)', async () => {
      await processor.onWorkerFailed(undefined, new Error('job stalled more than allowable limit'));

      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
    });
  });

  describe('failing-receiver gate', () => {
    // One slot per session for failing receivers, so the arithmetic below stays small.
    const gatedProcessor = (retryDelay = 1000): WebhookProcessor => {
      configService.get.mockImplementation((key: string, def?: unknown) => {
        if (key === 'webhook.degradedSessionConcurrency') return 1;
        if (key === 'webhook.retryDelay') return retryDelay;
        return key === 'webhook.timeout' ? 25000 : def;
      });
      return new WebhookProcessor(
        repo as unknown as Repository<Webhook>,
        failureRepo as unknown as Repository<WebhookDeliveryFailure>,
        hookManager as unknown as HookManager,
        configService as unknown as ConfigService,
        outbox as unknown as WebhookOutboxService,
      );
    };
    const withMoveToDelayed = (job: Job<WebhookJobData>): jest.Mock => {
      const move = jest.fn().mockResolvedValue(undefined);
      (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = move;
      return move;
    };
    const hang = (): { release: () => void } => {
      const handle = { release: () => undefined as void };
      mockFetch.mockImplementationOnce(
        () => new Promise(resolve => (handle.release = () => resolve({ ok: true, status: 200 }))),
      );
      return handle;
    };

    it('delays a job for a failing webhook past the session cap without spending an attempt or failing it', async () => {
      const gp = gatedProcessor();
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(gp.process(makeJob())).rejects.toThrow('HTTP 500');
      const first = hang();
      mockFetch.mockClear();
      const inFlight = gp.process(makeJob(), 'tok-1');
      await new Promise(resolve => setImmediate(resolve));
      repo.findOne.mockClear();
      failureRepo.insert.mockClear();

      // The last attempt of its job: a gate bounce must still not dead-letter it.
      const job = makeJob({}, 2);
      const move = withMoveToDelayed(job);
      const before = Date.now();
      await expect(gp.process(job, 'tok-2')).rejects.toBeInstanceOf(DelayedError);

      expect(move).toHaveBeenCalledWith(expect.any(Number), 'tok-2');
      expect((move.mock.calls[0] as [number])[0]).toBeGreaterThanOrEqual(before + 1000);
      expect(repo.findOne).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledTimes(1); // only the in-flight job's POST
      expect(failureRepo.insert).not.toHaveBeenCalled();

      first.release();
      await inFlight;
    });

    // BullMQ promotes a job delayed to "now" straight back to wait, so a zero delay would spin it.
    it('waits at least a second before a bounced job returns, even with WEBHOOK_RETRY_DELAY=0', async () => {
      const gp = gatedProcessor(0);
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(gp.process(makeJob())).rejects.toThrow('HTTP 500');
      const first = hang();
      const inFlight = gp.process(makeJob(), 'tok-1');
      await new Promise(resolve => setImmediate(resolve));

      const job = makeJob();
      const move = withMoveToDelayed(job);
      const before = Date.now();
      await expect(gp.process(job, 'tok-2')).rejects.toBeInstanceOf(DelayedError);

      expect((move.mock.calls[0] as [number])[0]).toBeGreaterThanOrEqual(before + 1000);
      first.release();
      await inFlight;
    });

    // Every backlogged job of a dead receiver is otherwise promoted and bounced again each 1-2x the
    // retry delay, so the churn grows with the backlog. Each bounce doubles the job's wait, up to 64x.
    it('backs a repeatedly bounced job off exponentially, up to 64 times the retry delay', async () => {
      const gp = gatedProcessor(1000);
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(gp.process(makeJob())).rejects.toThrow('HTTP 500');
      const first = hang();
      const inFlight = gp.process(makeJob(), 'tok-1');
      await new Promise(resolve => setImmediate(resolve));

      // attemptsStarted counts every activation, attemptsMade only real attempts: the gap, less the
      // current activation, is how many times the job has already been bounced.
      const waitAfter = async (bounces: number): Promise<number> => {
        const job = makeJob({}, 1);
        (job as unknown as { attemptsStarted: number }).attemptsStarted = 1 + bounces + 1;
        const move = withMoveToDelayed(job);
        const before = Date.now();
        await expect(gp.process(job, 'tok-2')).rejects.toBeInstanceOf(DelayedError);
        return (move.mock.calls[0] as [number])[0] - before;
      };
      const fresh = await waitAfter(0);
      expect(fresh).toBeGreaterThanOrEqual(1000);
      expect(fresh).toBeLessThan(2000 + 50);
      const third = await waitAfter(3);
      expect(third).toBeGreaterThanOrEqual(8000);
      expect(third).toBeLessThan(16000 + 50);
      const capped = await waitAfter(40);
      expect(capped).toBeGreaterThanOrEqual(64000);
      expect(capped).toBeLessThan(128000 + 50);

      first.release();
      await inFlight;
    });

    it('never holds back a healthy webhook, however many of its jobs run at once', async () => {
      const gp = gatedProcessor();
      const a = hang();
      const b = hang();
      const jobs = [gp.process(makeJob()), gp.process(makeJob())];
      await new Promise(resolve => setImmediate(resolve));

      expect(mockFetch).toHaveBeenCalledTimes(2);
      a.release();
      b.release();
      await Promise.all(jobs);
    });

    it('lifts the gate when a job finds its failing webhook gone', async () => {
      const gp = gatedProcessor();
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(gp.process(makeJob())).rejects.toThrow('HTTP 500');
      repo.findOne.mockResolvedValueOnce(null);
      await expect(gp.process(makeJob())).resolves.toMatchObject({ success: false });

      // Re-created or re-enabled under the same id: its jobs are no longer held to one slot.
      const a = hang();
      const b = hang();
      const jobs = [gp.process(makeJob()), gp.process(makeJob())];
      await new Promise(resolve => setImmediate(resolve));
      expect(mockFetch).toHaveBeenCalledTimes(3);
      a.release();
      b.release();
      await Promise.all(jobs);
    });

    it('lifts the gate once the webhook answers 2xx again, and frees the slot on success and on failure', async () => {
      const gp = gatedProcessor();
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(gp.process(makeJob())).rejects.toThrow('HTTP 500');
      // Gated now, with a free slot: a failing job takes it and gives it back when it throws.
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await expect(gp.process(makeJob())).rejects.toThrow('HTTP 500');
      // ...and a succeeding job takes it, gives it back, and clears the failing mark.
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
      await expect(gp.process(makeJob())).resolves.toMatchObject({ success: true });

      const a = hang();
      const b = hang();
      const jobs = [gp.process(makeJob()), gp.process(makeJob())];
      await new Promise(resolve => setImmediate(resolve));
      expect(mockFetch).toHaveBeenCalledTimes(5);
      a.release();
      b.release();
      await Promise.all(jobs);
    });
  });

  describe('onModuleDestroy', () => {
    // The wait for running jobs is the delivery timeout plus 5 s of bookkeeping, capped at the worker close cap.
    const settleAfter = async (timeoutMs: number): Promise<number> => {
      jest.useFakeTimers();
      try {
        configService.get.mockImplementation((key: string, def?: unknown) =>
          key === 'webhook.timeout' ? timeoutMs : def,
        );
        (processor as unknown as { _worker: unknown })._worker = {
          name: 'webhook',
          close: () => new Promise<void>(() => undefined),
        };
        let doneAt = -1;
        const started = Date.now();
        void processor.onModuleDestroy().then(() => (doneAt = Date.now() - started));
        await jest.advanceTimersByTimeAsync(MAX_WORKER_CLOSE_WAIT_MS + 1);
        return doneAt;
      } finally {
        jest.useRealTimers();
      }
    };

    it('waits for the delivery timeout plus 5 s when that is under the close cap', async () => {
      expect(await settleAfter(2_000)).toBe(7_000);
    });

    it('waits no longer than the close cap for a long delivery timeout', async () => {
      expect(await settleAfter(25_000)).toBe(MAX_WORKER_CLOSE_WAIT_MS);
    });
  });

  describe('a queued message delivery against the outbox row as SQLite stores it', () => {
    let ds: DataSource;
    let realOutbox: WebhookOutboxService;
    const queued = { id: 'M-1', chatId: '628111@c.us', fromMe: false, body: 'first text' };

    beforeEach(async () => {
      ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [WebhookOutboxEvent],
        synchronize: true,
      }).initialize();
      realOutbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
      processor = new WebhookProcessor(
        repo as unknown as Repository<Webhook>,
        failureRepo as unknown as Repository<WebhookDeliveryFailure>,
        hookManager as unknown as HookManager,
        configService as unknown as ConfigService,
        realOutbox,
      );
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
    });
    afterEach(() => ds.destroy());

    const row = (state: string | null, payload: Record<string, unknown> | null): Promise<unknown> =>
      ds.getRepository(WebhookOutboxEvent).insert({
        webhookId: 'wh-1',
        sessionId: 'sess-1',
        event: 'message.received',
        idempotencyKey: 'k',
        deliveryId: 'd',
        payload,
        state,
      } as never);
    const job = (): Job<WebhookJobData> => {
      const queuedJob = makeJob({ baseHash: dataHash(queued) });
      queuedJob.data.payload.data = { ...queued };
      return queuedJob;
    };

    it.each([
      ['a row left from before rows had a state', null, queued],
      ['an open row without a payload', 'queued', null],
    ] as const)('posts what it holds for %s, which says nothing of a change', async (_label, state, payload) => {
      await row(state, payload);

      await processor.process(job());

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each(['dispatched', 'failed'])('posts nothing for a row closed as %s', async state => {
      await row(state, null);

      await processor.process(job());

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('the outbox row of a message delivery, read before the POST', () => {
    const rowData = { id: 'M-1', chatId: '628111@c.us', fromMe: false, body: 'edited text', edited: true };
    const queuedData = { id: 'M-1', chatId: '628111@c.us', fromMe: false, body: 'first text' };
    const sentBody = (): { data: Record<string, unknown>; idempotencyKey: string; deliveryId: string } =>
      JSON.parse((mockFetch.mock.calls[0] as [string, { body: string }])[1].body) as {
        data: Record<string, unknown>;
        idempotencyKey: string;
        deliveryId: string;
      };
    const queuedJob = (attemptsMade = 0): Job<WebhookJobData> => {
      const job = makeJob({ baseHash: dataHash(queuedData), replayData: queuedData }, attemptsMade);
      job.data.payload.data = { ...queuedData };
      return job;
    };

    // Queued where its outbox row could not be written, and run where no copy of it is kept: the message row says.
    describe('of a job queued with no outbox row, run where no copy of it is kept', () => {
      let messages: { find: jest.Mock };
      const stored = (row: Record<string, unknown>) => ({
        id: 'r1',
        chatId: '628111@c.us',
        type: 'text',
        body: 'first text',
        metadata: {},
        ...row,
      });
      const marked = (event = 'message.received', data: Record<string, unknown> = queuedData): Job<WebhookJobData> => {
        const job = makeJob({ event, baseHash: dataHash(data), unwritten: data });
        job.data.payload = { ...job.data.payload, event, data: { ...data } };
        (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = jest.fn().mockResolvedValue(undefined);
        return job;
      };

      beforeEach(() => {
        mockFetch.mockResolvedValue({ ok: true, status: 200 });
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        messages = { find: jest.fn() };
        processor = new WebhookProcessor(
          repo as unknown as Repository<Webhook>,
          failureRepo as unknown as Repository<WebhookDeliveryFailure>,
          hookManager as unknown as HookManager,
          configService as unknown as ConfigService,
          outbox as unknown as WebhookOutboxService,
          messages as unknown as Repository<Message>,
        );
      });

      it.each([
        ['a message delivery', 'message.received', queuedData],
        ['an edit event', 'message.edited', { messageId: 'M-1', chatId: '628111@c.us', body: 'edited text' }],
      ] as const)('withholds %s once the message row was taken back', async (_label, event, data) => {
        messages.find.mockResolvedValue([stored({ type: 'revoked', body: '' })]);

        const result = await processor.process(marked(event, data));

        expect(messages.find).toHaveBeenCalledWith(
          expect.objectContaining({ where: { sessionId: 'sess-1', waMessageId: 'M-1' } }),
        );
        expect(result.success).toBe(false);
        expect(mockFetch).not.toHaveBeenCalled();
        expect(failureRepo.insert).not.toHaveBeenCalled();
      });

      it('sends the stored text once an edit marked the message row', async () => {
        messages.find.mockResolvedValue([stored({ body: 'edited text', metadata: { edited: true } })]);

        await processor.process(marked());

        expect(sentBody().data).toMatchObject({ id: 'M-1', body: 'edited text' });
      });

      it.each([
        ['no row of the message', []],
        [
          'only an edited row of another chat',
          [stored({ chatId: '628999@c.us', body: 'x', metadata: { edited: true } })],
        ],
        ['a row no change reached', [stored({})]],
        ['a row an edit marked with the text it holds', [stored({ metadata: { edited: true } })]],
      ] as const)('sends what it holds with %s', async (_label, rows) => {
        messages.find.mockResolvedValue(rows);

        await processor.process(marked());

        expect(sentBody().data).toMatchObject({ body: 'first text' });
      });

      // An own send to a contact named by lid is filed under the phone, while its message.sent names the lid.
      describe('of an own send whose row is filed under the phone while the delivery names the lid', () => {
        const LID = '999555@lid';
        const PHONE = '628111@s.whatsapp.net';
        const sent = {
          id: 'M-1',
          chatId: LID,
          from: '628000@s.whatsapp.net',
          to: LID,
          fromMe: true,
          body: 'first text',
        };
        const own = (row: Record<string, unknown>) =>
          stored({ chatId: PHONE, from: '628000@s.whatsapp.net', to: PHONE, direction: 'outgoing', ...row });
        const paired = (pair: boolean): void => {
          processor = new WebhookProcessor(
            repo as unknown as Repository<Webhook>,
            failureRepo as unknown as Repository<WebhookDeliveryFailure>,
            hookManager as unknown as HookManager,
            configService as unknown as ConfigService,
            outbox as unknown as WebhookOutboxService,
            messages as unknown as Repository<Message>,
            {
              findPhoneForLid: (jid: string) => Promise.resolve(pair && jid === LID ? '628111' : null),
            } as unknown as LidMappingStoreService,
          );
        };

        it.each([true, false])('withholds it once that row was taken back (pair reported: %s)', async pair => {
          paired(pair);
          messages.find.mockResolvedValue([own({ type: 'revoked', body: '' })]);

          await processor.process(marked('message.sent', sent));

          expect(mockFetch).not.toHaveBeenCalled();
        });

        it('sends the stored text of an edit when the pair is reported', async () => {
          paired(true);
          messages.find.mockResolvedValue([own({ body: 'edited text', metadata: { edited: true } })]);

          await processor.process(marked('message.sent', sent));

          expect(sentBody().data).toMatchObject({ id: 'M-1', body: 'edited text' });
        });

        it('sends what it holds of an edit while no pair is reported, as for any row not judged its own', async () => {
          paired(false);
          messages.find.mockResolvedValue([own({ body: 'edited text', metadata: { edited: true } })]);

          await processor.process(marked('message.sent', sent));

          expect(sentBody().data).toMatchObject({ body: 'first text' });
        });
      });

      it('judges by the chat the engine reported of a row a handler moved', async () => {
        messages.find.mockResolvedValue([
          stored({ chatId: '628777@c.us', engineRef: { chatId: '628111@c.us' }, type: 'revoked' }),
        ]);

        await processor.process(marked());

        expect(mockFetch).not.toHaveBeenCalled();
      });

      it('waits, spending no attempt, while the message row cannot be read', async () => {
        messages.find.mockRejectedValue(new Error('connection terminated'));
        const job = marked();

        await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

        expect(mockFetch).not.toHaveBeenCalled();
      });

      // The hold is a lease the queuing node renews: its age must be told by one clock, never one node's against another's.
      describe("a hold the node that queued it keeps, read by a worker whose clock is not the writer's", () => {
        const T = 1_800_000_000_000;
        // Redis's own clock, and the leases it keeps by key, each until the time it says.
        let redisNow: number;
        let leases: Map<string, number>;
        let job: Job<WebhookJobData>;
        let queue: Record<string, unknown>;
        let writer: WebhookDeliveryService;
        const redis = {
          set: jest.fn((key: string, _value: string, options: { PX: number }) => {
            leases.set(key, redisNow + options.PX);
            return Promise.resolve('OK');
          }),
          del: jest.fn((key: string) => Promise.resolve(Number(leases.delete(key)))),
          get: jest.fn((key: string) => Promise.resolve((leases.get(key) ?? -Infinity) > redisNow ? '1' : null)),
        };
        const clock = (ms: number) => jest.spyOn(Date, 'now').mockReturnValue(ms);
        const settle = async (): Promise<void> => {
          for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
        };

        beforeEach(async () => {
          redisNow = 5_000_000;
          leases = new Map();
          // No row says anything of the message: a worker that does not honour the lease sends what the job holds.
          messages.find.mockResolvedValue([]);
          job = marked();
          (job as unknown as { getState: () => Promise<string> }).getState = () => Promise.resolve('delayed');
          (job as unknown as { updateData: (data: WebhookJobData) => Promise<void> }).updateData = data => {
            job.data = data;
            return Promise.resolve();
          };
          queue = {
            toKey: (type: string) => `bull:webhook:${type}`,
            getBackend: () => ({ client: Promise.resolve(redis) }),
            waitUntilReady: () => Promise.resolve(),
            getJob: () => Promise.resolve(job),
          };
          writer = new WebhookDeliveryService(
            {} as never,
            {} as never,
            { get: (key: string, def?: unknown) => (key === 'queue.enabled' ? true : def) } as unknown as ConfigService,
            new HookManager(),
            {
              onQueuedCopyChanged: jest.fn(),
              queuedCopiesOf: () => [['d', false]],
              holdMessage: jest.fn(),
            } as unknown as WebhookOutboxService,
            undefined,
            queue as never,
          );
          processor = new WebhookProcessor(
            repo as unknown as Repository<Webhook>,
            failureRepo as unknown as Repository<WebhookDeliveryFailure>,
            hookManager as unknown as HookManager,
            configService as unknown as ConfigService,
            outbox as unknown as WebhookOutboxService,
            messages as unknown as Repository<Message>,
            undefined,
            queue as never,
          );
          clock(T);
          writer.holdMessage('sess-1', 'M-1', 'revoke');
          await settle();
        });

        afterEach(async () => {
          jest.restoreAllMocks();
          await writer.onModuleDestroy();
        });

        it("honours a live lease while the worker's clock runs 120 s ahead of the writer's", async () => {
          redisNow += 1_000;
          clock(T + 120_000);

          await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

          expect(mockFetch).not.toHaveBeenCalled();
        });

        it("does not honour a lease that ran out while the worker's clock runs 120 s behind the writer's", async () => {
          redisNow += 61_000;
          clock(T - 120_000);
          messages.find.mockResolvedValue([stored({ type: 'revoked', body: '' })]);

          await processor.process(job, 'tok');

          expect(messages.find).toHaveBeenCalled();
          expect(mockFetch).not.toHaveBeenCalled();
        });
      });

      describe('with what the node that queued it wrote into the job', () => {
        const withMark = (mark: Partial<WebhookJobData>): Job<WebhookJobData> => {
          const job = marked();
          Object.assign(job.data, mark);
          return job;
        };

        it('sends nothing once that node wrote the copy withdrawn, reading no row', async () => {
          const result = await processor.process(withMark({ unwrittenChange: null }));

          expect(result.success).toBe(false);
          expect(mockFetch).not.toHaveBeenCalled();
          expect(messages.find).not.toHaveBeenCalled();
        });

        it('sends the copy as that node wrote it, the placeholder of a delete through the API included', async () => {
          await processor.process(withMark({ unwrittenChange: { ...queuedData, type: 'revoked', body: '' } }));

          expect(sentBody().data).toMatchObject({ id: 'M-1', type: 'revoked', body: '' });
          expect(messages.find).not.toHaveBeenCalled();
        });

        it('withholds delivery when a later DB revoke overrides a stale unwrittenChange edit', async () => {
          messages.find.mockResolvedValue([stored({ type: 'revoked', body: '' })]);

          const result = await processor.process(
            withMark({ unwrittenChange: { ...queuedData, body: 'older edit', edited: true } }),
          );

          expect(result.success).toBe(false);
          expect(messages.find).toHaveBeenCalledTimes(1);
          expect(mockFetch).not.toHaveBeenCalled();
        });

        it('delivers a newer DB edit over a stale unwrittenChange edit', async () => {
          messages.find.mockResolvedValue([stored({ body: 'newer db edit', metadata: { edited: true } })]);

          await processor.process(withMark({ unwrittenChange: { ...queuedData, body: 'older edit', edited: true } }));

          expect(messages.find).toHaveBeenCalledTimes(1);
          expect(sentBody().data).toMatchObject({ id: 'M-1', body: 'newer db edit', edited: true });
        });

        it('falls back to unwrittenChange edit when the stored row has no newer change', async () => {
          messages.find.mockResolvedValue([]);

          await processor.process(withMark({ unwrittenChange: { ...queuedData, body: 'queued edit', edited: true } }));

          expect(messages.find).toHaveBeenCalledTimes(1);
          expect(sentBody().data).toMatchObject({ id: 'M-1', body: 'queued edit', edited: true });
        });

        describe('and the lease it keeps in Redis', () => {
          let lease: jest.Mock;
          beforeEach(() => {
            lease = jest.fn().mockResolvedValue(null);
            processor = new WebhookProcessor(
              repo as unknown as Repository<Webhook>,
              failureRepo as unknown as Repository<WebhookDeliveryFailure>,
              hookManager as unknown as HookManager,
              configService as unknown as ConfigService,
              outbox as unknown as WebhookOutboxService,
              messages as unknown as Repository<Message>,
              undefined,
              {
                toKey: (type: string) => `bull:webhook:${type}`,
                getBackend: () => ({ client: Promise.resolve({ get: lease }) }),
              } as never,
            );
          });

          it('waits, spending no attempt, while that node keeps a change of the message', async () => {
            lease.mockResolvedValue('1');

            await expect(processor.process(marked(), 'tok')).rejects.toBeInstanceOf(DelayedError);

            expect(lease).toHaveBeenCalledWith('bull:webhook:held:d');
            expect(mockFetch).not.toHaveBeenCalled();
            expect(messages.find).not.toHaveBeenCalled();
          });

          it('waits while that node keeps a change, though it wrote what an earlier change left of the copy', async () => {
            lease.mockResolvedValue('1');

            await expect(
              processor.process(withMark({ unwrittenChange: { ...queuedData, type: 'revoked', body: '' } }), 'tok'),
            ).rejects.toBeInstanceOf(DelayedError);

            expect(mockFetch).not.toHaveBeenCalled();
          });

          it('sends nothing of a withdrawn copy, held or not, reading no lease', async () => {
            lease.mockResolvedValue('1');

            await processor.process(withMark({ unwrittenChange: null }));

            expect(mockFetch).not.toHaveBeenCalled();
            expect(lease).not.toHaveBeenCalled();
          });

          it('reads the message row once no lease is kept (a node that stopped renewing it)', async () => {
            messages.find.mockResolvedValue([stored({ type: 'revoked', body: '' })]);

            await processor.process(marked());

            expect(messages.find).toHaveBeenCalled();
            expect(mockFetch).not.toHaveBeenCalled();
          });

          it('waits, spending no attempt and sending nothing, while Redis cannot tell whether a lease is kept', async () => {
            lease.mockRejectedValue(new Error('Connection is closed.'));
            // A row no change reached: a worker that went past the lease would read it and send the job.
            messages.find.mockResolvedValue([stored({})]);

            await expect(processor.process(marked(), 'tok')).rejects.toBeInstanceOf(DelayedError);

            expect(mockFetch).not.toHaveBeenCalled();
            expect(messages.find).not.toHaveBeenCalled();
            expect(failureRepo.insert).not.toHaveBeenCalled();
          });
        });
      });

      it('reads no message row for a job that carries no mark', async () => {
        await processor.process(queuedJob());

        expect(messages.find).not.toHaveBeenCalled();
      });
    });

    it('completes a job whose message was taken back without posting or filing a dead-letter row', async () => {
      outbox.currentMessagePayload.mockResolvedValue(null);

      const result = await processor.process(queuedJob(2));

      expect(outbox.currentMessagePayload).toHaveBeenCalledWith('wh-1', 'k', 'message.received');
      expect(outbox.forgetUnwritten).toHaveBeenCalledWith('wh-1', 'k', 'message.received');
      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).not.toHaveBeenCalled();
      expect(hookManager.execute).not.toHaveBeenCalled();
    });

    it("rebuilds the body from the row's current data, signed over its own bytes under the job's key", async () => {
      repo.findOne.mockResolvedValue({
        id: 'wh-1',
        active: true,
        sessionId: 'sess-1',
        url: 'https://8.8.8.8/hook',
        events: ['*'],
        secret: 'current-secret',
      });
      outbox.currentMessagePayload.mockResolvedValue(rowData);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await processor.process(queuedJob());

      const before = (hookManager.execute.mock.calls as Array<[string, { payload: { data: unknown } }]>).find(
        ([hook]) => hook === 'webhook:before',
      );
      expect(before?.[1].payload.data).toEqual(rowData);
      expect(sentBody()).toMatchObject({ data: rowData, idempotencyKey: 'k', deliveryId: 'd' });
      const [, init] = mockFetch.mock.calls[0] as [string, { body: string; headers: Record<string, string> }];
      expect(init.headers['X-OpenWA-Signature']).toBe(
        `sha256=${createHmac('sha256', 'current-secret').update(init.body).digest('hex')}`,
      );
    });

    it('posts the queued body as it is when the row still holds the data it was queued with', async () => {
      outbox.currentMessagePayload.mockResolvedValue({ ...queuedData });
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await processor.process(queuedJob());

      expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:before', expect.anything(), expect.anything());
      expect(sentBody().data).toEqual(queuedData);
    });

    it('posts a job queued without a hash as it is, unless its message was taken back', async () => {
      outbox.currentMessagePayload.mockResolvedValue(rowData);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      const job = makeJob();
      job.data.payload.data = { ...queuedData };

      await processor.process(job);
      expect(sentBody().data).toEqual(queuedData);

      mockFetch.mockClear();
      outbox.currentMessagePayload.mockResolvedValue(null);
      await processor.process(makeJob());
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('delays a job whose outbox row cannot be read, spending no attempt', async () => {
      outbox.currentMessagePayload.mockRejectedValue(new Error('connection terminated'));
      const job = queuedJob(2);
      const move = jest.fn().mockResolvedValue(undefined);
      (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = move;

      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

      expect(move).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).not.toHaveBeenCalled();
    });

    it('delays a job, spending no attempt, while a change of its message is kept on this node', async () => {
      outbox.currentMessagePayload.mockResolvedValue(rowData);
      outbox.isMessageHeld.mockImplementation((key: string, webhookId: string) => key === 'k' && webhookId === 'wh-1');
      const job = queuedJob(2);
      const move = jest.fn().mockResolvedValue(undefined);
      (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = move;

      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

      expect(move).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).not.toHaveBeenCalled();
    });

    it.each([
      ['the message the job carries', { messageId: 'M-1' }, undefined, undefined],
      ['the message its outbox row names, for a job queued without it', {}, { messageId: 'M-1' }, undefined],
      ['the message its kept copy names, for a job queued without it', {}, undefined, { messageId: 'M-1' }],
    ] as const)(
      'matches the hold of an edit event by %s, never by the body a hook rewrote',
      async (_label, carried, row, replayData) => {
        outbox.currentMessagePayload.mockResolvedValue(row);
        const job = makeJob({ event: 'message.edited', ...carried, ...(replayData ? { replayData } : {}) }, 2);
        job.data.payload = { ...job.data.payload, event: 'message.edited', data: { messageId: 'renamed' } };
        (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = jest.fn().mockResolvedValue(undefined);
        outbox.isMessageHeld.mockImplementation(
          (_key: string, _webhookId: string, delivery: { data?: { messageId?: string } }) =>
            delivery.data?.messageId === 'M-1',
        );

        await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    it('closes the row and posts nothing when a plugin cancels the rebuilt delivery', async () => {
      outbox.currentMessagePayload.mockResolvedValue(rowData);
      hookManager.execute.mockResolvedValue({ continue: false, data: {} });

      await processor.process(queuedJob());

      expect(mockFetch).not.toHaveBeenCalled();
      expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'dispatched', 'message.received');
    });

    it('records a rebuilt body over the size cap as undelivered and closes the row', async () => {
      configService.get.mockImplementation((key: string, def?: unknown) =>
        key === 'webhook.maxPayloadBytes' ? 10 : key === 'webhook.timeout' ? 25000 : def,
      );
      outbox.currentMessagePayload.mockResolvedValue(rowData);

      await processor.process(queuedJob());

      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ attempts: 0 }));
      expect(outbox.close).toHaveBeenCalledWith('wh-1', 'k', 'failed', 'message.received');
    });

    it('delays the job when the rebuilt body is refused and the refusal cannot be recorded', async () => {
      configService.get.mockImplementation((key: string, def?: unknown) =>
        key === 'webhook.maxPayloadBytes' ? 10 : key === 'webhook.timeout' ? 25000 : def,
      );
      outbox.currentMessagePayload.mockResolvedValue(rowData);
      failureRepo.insert.mockRejectedValue(new Error('disk unavailable'));
      const job = queuedJob();
      const move = jest.fn().mockResolvedValue(undefined);
      (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = move;

      await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

      expect(outbox.close).not.toHaveBeenCalled();
    });

    // Queued where its outbox row could not be written, its copy then dropped by the bound of the copies with no content.
    describe('of a job queued with no outbox row whose kept copy a bound dropped', () => {
      let kept: WebhookOutboxService;
      const queued = (): Job<WebhookJobData> => {
        const job = makeJob({ baseHash: dataHash(queuedData), replayData: queuedData, unwritten: queuedData });
        job.data.payload = { ...job.data.payload, data: { ...queuedData } };
        (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = jest.fn().mockResolvedValue(undefined);
        return job;
      };
      /** The copy is kept and queued as job `d`, then newer copies whose identity alone is 1 MiB push it out. */
      const dropCopy = (): void => {
        kept.holdUnwritten([
          {
            webhookId: 'wh-1',
            sessionId: 'sess-1',
            event: 'message.received',
            idempotencyKey: 'k',
            deliveryId: 'd',
            payload: { ...queuedData },
          },
        ]);
        kept.queuedUnwritten('wh-1', 'k', 'd', 'message.received');
        kept.holdUnwritten(
          Array.from({ length: 90 }, (_, i) => ({
            webhookId: 'other',
            sessionId: 'other',
            event: 'message.received',
            idempotencyKey: `msg_other_P-${i}_other`,
            deliveryId: `p${i}`,
            payload: { id: `P-${i}`, author: `${'a'.repeat(1024 * 1024)}${i}` },
          })),
        );
      };
      const recorded = (): Record<string, unknown> =>
        (failureRepo.insert.mock.calls as Array<[Record<string, unknown>]>)[0]?.[0];

      beforeEach(() => {
        jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
        jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
        mockFetch.mockResolvedValue({ ok: true, status: 200 });
        configService.get.mockImplementation((key: string, def?: unknown) =>
          key === 'webhook.failurePayloadRetentionHours' ? 24 : def,
        );
        kept = new WebhookOutboxService({ findOne: () => Promise.resolve(null) } as never);
        processor = new WebhookProcessor(
          repo as unknown as Repository<Webhook>,
          failureRepo as unknown as Repository<WebhookDeliveryFailure>,
          hookManager as unknown as HookManager,
          configService as unknown as ConfigService,
          kept,
        );
      });

      it.each([
        ['no change came', (): Promise<void> => Promise.resolve(), queuedData],
        [
          'a revoke came after',
          (): Promise<void> => kept.changeUnwrittenForMessage('sess-1', 'M-1', { kind: 'close' }),
          undefined,
        ],
      ] as const)('sends nothing and records it as failed when %s', async (_label, change, payload) => {
        dropCopy();
        await change();

        const result = await processor.process(queued());

        expect(mockFetch).not.toHaveBeenCalled();
        expect(result.success).toBe(false);
        expect(recorded()).toMatchObject({ webhookId: 'wh-1', idempotencyKey: 'k', deliveryId: 'd', attempts: 1 });
        if (payload) expect(recorded()).toMatchObject({ payload });
        else expect(recorded()).not.toHaveProperty('payload');
        expect(kept.hasUnwritten('wh-1', 'k', 'message.received')).toBe(false);
      });

      it('keeps none of its data on the failure row while payload retention is off here', async () => {
        // Queued by a node with retention on, so the job carries its data.
        configService.get.mockImplementation((key: string, def?: unknown) =>
          key === 'webhook.failurePayloadRetentionHours' ? 0 : def,
        );
        dropCopy();

        await processor.process(queued());

        expect(mockFetch).not.toHaveBeenCalled();
        expect(recorded()).toMatchObject({ webhookId: 'wh-1', idempotencyKey: 'k' });
        expect(recorded()).not.toHaveProperty('payload');
      });

      it('waits without spending an attempt while the failure cannot be recorded', async () => {
        dropCopy();
        failureRepo.count.mockRejectedValueOnce(new Error('SQLITE_IOERR: disk I/O error'));
        const job = queued();

        await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

        expect(mockFetch).not.toHaveBeenCalled();
        expect(kept.hasUnwritten('wh-1', 'k', 'message.received')).toBe(true);
      });

      it.each([
        ['with its data', 'kept', queuedData],
        ['with none of it once a change of its message came after', 'taken', undefined],
      ] as const)(
        'sends nothing and records it as failed %s, run where the node that queued it wrote the copy dropped',
        async (_label, lost, payload) => {
          const job = queued();
          Object.assign(job.data, { unwrittenLost: lost });

          const result = await processor.process(job);

          expect(mockFetch).not.toHaveBeenCalled();
          expect(result.success).toBe(false);
          if (payload) expect(recorded()).toMatchObject({ payload });
          else expect(recorded()).not.toHaveProperty('payload');
        },
      );
    });

    describe('the copy a terminal failure keeps for a redrive', () => {
      beforeEach(() => {
        configService.get.mockImplementation((key: string, def?: unknown) =>
          key === 'webhook.failurePayloadRetentionHours' ? 24 : key === 'webhook.timeout' ? 25000 : def,
        );
        mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Unavailable' });
      });

      it('is what the row holds when the attempt fails, not what the job was queued with', async () => {
        // Unchanged before the POST, edited while it was out.
        outbox.currentMessagePayload.mockResolvedValueOnce({ ...queuedData }).mockResolvedValueOnce(rowData);

        await expect(processor.process(queuedJob(2))).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ attempts: 3, payload: rowData }));
      });

      it('withholds the DLQ payload on final failure when a cross-node unwritten job was revoked in Redis while the attempt ran', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenChange: null },
          }),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = undefined;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('stores the edited copy from Redis on final failure for a cross-node unwritten job', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenChange: rowData },
          }),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = undefined;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ attempts: 3, payload: rowData }));
      });

      it('withholds replay copy when queuing node holds a lease even if unwrittenLost is kept', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = {
          get: jest
            .fn()
            .mockResolvedValueOnce(null) // deliver() check before POST
            .mockResolvedValueOnce('1'), // replayCopy() check after POST fails: queuing node now holds a revoke
        };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenLost: 'kept' as const },
          }),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = undefined;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('prefers unwrittenChange over stale replayData when unwrittenLost is kept after an edit', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenChange: rowData, unwrittenLost: 'kept' as const },
          }),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = undefined;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ attempts: 3, payload: rowData }));
      });

      it('withholds DLQ payload on final failure when unwrittenLost is kept but the stored message was revoked', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenLost: 'kept' as const },
          }),
        };
        const msgRepo = {
          find: jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
              {
                id: 'row-1',
                chatId: queuedData.chatId,
                from: queuedData.chatId,
                to: 'me',
                direction: 'incoming',
                type: 'revoked',
                body: '',
                metadata: null,
                engineRef: null,
              },
            ]),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('withholds DLQ payload in stopLostCopy when unwrittenLost is kept and the stored message was revoked', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const job = queuedJob(0);
        Object.assign(job.data, { unwritten: queuedData, unwrittenLost: 'kept' as const });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue(job),
        };
        const msgRepo = {
          find: jest.fn().mockResolvedValue([
            {
              id: 'row-1',
              chatId: queuedData.chatId,
              from: queuedData.chatId,
              to: 'me',
              direction: 'incoming',
              type: 'revoked',
              body: '',
              metadata: null,
              engineRef: null,
            },
          ]),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        expect(result.outboxState).toBe('failed');
        expect(mockFetch).not.toHaveBeenCalled();
        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('fails closed and withholds replay copy when Redis getJob throws on an unwritten job', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockRejectedValue(new Error('redis down')),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = undefined;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('is none once the message was taken back while the POST was out', async () => {
        outbox.currentMessagePayload.mockResolvedValueOnce({ ...queuedData }).mockResolvedValueOnce(null);

        await expect(processor.process(queuedJob(2))).rejects.toThrow('HTTP 503');

        expect((failureRepo.insert.mock.calls as unknown[][])[0][0]).not.toHaveProperty('payload');
      });

      it('is none when the row cannot be read then', async () => {
        outbox.currentMessagePayload
          .mockResolvedValueOnce({ ...queuedData })
          .mockRejectedValueOnce(new Error('connection terminated'));

        await expect(processor.process(queuedJob(2))).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        expect((failureRepo.insert.mock.calls as unknown[][])[0][0]).not.toHaveProperty('payload');
      });

      it('is what the row holds for a job that stalled past the limit', async () => {
        outbox.currentMessagePayload.mockResolvedValue(rowData);

        await processor.onWorkerFailed(
          Object.assign(queuedJob(1), { deferredFailure: 'job stalled more than allowable limit' }),
          new Error('job stalled more than allowable limit'),
        );

        expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ payload: rowData }));
      });

      it('is none for a stalled job when the row cannot be read', async () => {
        outbox.currentMessagePayload.mockRejectedValue(new Error('connection terminated'));

        await processor.onWorkerFailed(
          Object.assign(queuedJob(1), { deferredFailure: 'job stalled more than allowable limit' }),
          new Error('job stalled more than allowable limit'),
        );

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        expect((failureRepo.insert.mock.calls as unknown[][])[0][0]).not.toHaveProperty('payload');
      });

      it('withholds DLQ payload in stopLostCopy when currentMessagePayload fails with a non-transient SyntaxError', async () => {
        outbox.currentMessagePayload
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new SyntaxError('Unexpected token'));
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const job = queuedJob(0);
        Object.assign(job.data, { unwritten: queuedData, unwrittenLost: 'kept' as const });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue(job),
        };

        const result = await processor.process(job);

        expect(result.success).toBe(false);
        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        expect((failureRepo.insert.mock.calls as unknown[][])[0][0]).not.toHaveProperty('payload');
      });

      it('withholds DLQ payload on final failure when a change of the message is locally held on this node', async () => {
        outbox.currentMessagePayload.mockResolvedValue({ ...queuedData });
        outbox.isMessageHeld
          .mockReturnValueOnce(false) // deliver() check before POST
          .mockReturnValueOnce(true); // replayCopy() check after POST fails: local revoke hold active

        await expect(processor.process(queuedJob(2))).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('withholds DLQ payload for an unwritten job when a later DB revoke overrides stale unwrittenChange', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenChange: rowData },
          }),
        };
        const msgRepo = {
          find: jest
            .fn()
            .mockResolvedValueOnce([]) // deliver() check before POST
            .mockResolvedValueOnce([
              {
                id: 'row-1',
                chatId: queuedData.chatId,
                from: queuedData.chatId,
                to: 'me',
                direction: 'incoming',
                type: 'revoked',
                body: '',
                metadata: null,
                engineRef: null,
              },
            ]),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('prefers a later DB edit over stale unwrittenChange on final failure for an unwritten job', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue({
            ...job,
            data: { ...job.data, unwrittenChange: { ...queuedData, body: 'older edit' } },
          }),
        };
        const msgRepo = {
          find: jest
            .fn()
            .mockResolvedValueOnce([]) // deliver() check before POST
            .mockResolvedValueOnce([
              {
                id: 'row-1',
                chatId: queuedData.chatId,
                from: queuedData.chatId,
                to: 'me',
                direction: 'incoming',
                type: 'text',
                body: 'newer db edit',
                metadata: { edited: true },
                engineRef: null,
              },
            ]),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(failureRepo.insert).toHaveBeenCalledWith(
          expect.objectContaining({
            attempts: 3,
            payload: expect.objectContaining({ id: 'M-1', body: 'newer db edit' }) as Record<string, unknown>,
          }),
        );
      });

      it('withholds DLQ payload in replayCopy when local copy is lost and fresh Redis unwrittenChange is null', async () => {
        outbox.currentMessagePayload.mockResolvedValue('lost');
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const jobRevoked = queuedJob(0);
        Object.assign(jobRevoked.data, { unwritten: queuedData });
        (jobRevoked as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = jest.fn().mockResolvedValue(undefined);
        const msgRepo = { find: jest.fn().mockResolvedValue([]) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve({ get: jest.fn().mockResolvedValue(null) }) }),
          getJob: jest.fn().mockResolvedValue({
            ...jobRevoked,
            data: { ...jobRevoked.data, unwrittenChange: null },
          }),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        await processor.process(jobRevoked);

        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        expect((failureRepo.insert.mock.calls[0] as [Record<string, unknown>])[0]).not.toHaveProperty('payload');
      });

      it('stores fresh Redis unwrittenChange edit in replayCopy when local copy is lost', async () => {
        outbox.currentMessagePayload.mockResolvedValue('lost');
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const jobEdited = queuedJob(0);
        Object.assign(jobEdited.data, { unwritten: queuedData });
        (jobEdited as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = jest.fn().mockResolvedValue(undefined);
        const msgRepo = { find: jest.fn().mockResolvedValue([]) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve({ get: jest.fn().mockResolvedValue(null) }) }),
          getJob: jest.fn().mockResolvedValue({
            ...jobEdited,
            data: { ...jobEdited.data, unwrittenChange: rowData },
          }),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        await processor.process(jobEdited);

        expect(failureRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ payload: rowData }));
      });

      it.each([
        ['webhookQueue.getJob', 'getJob'],
        ['heldByQueuingNode', 'redis'],
        ['storedChange', 'db'],
      ] as const)(
        'delays without attempt in stopLostCopy on transient %s error instead of recording a payload-less DLQ row',
        async (_label, failureSource) => {
          outbox.currentMessagePayload.mockResolvedValue(undefined);
          (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
          const job = queuedJob(0);
          Object.assign(job.data, { unwritten: queuedData, unwrittenLost: 'kept' as const });
          const move = jest.fn().mockResolvedValue(undefined);
          (job as unknown as { moveToDelayed: jest.Mock }).moveToDelayed = move;

          const redisGet =
            failureSource === 'redis'
              ? jest.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('redis blip'))
              : jest.fn().mockResolvedValue(null);
          const getJob =
            failureSource === 'getJob'
              ? jest.fn().mockRejectedValue(new Error('redis down'))
              : jest.fn().mockResolvedValue(job);
          const msgFind =
            failureSource === 'db'
              ? jest.fn().mockRejectedValue(new Error('db connection reset'))
              : jest.fn().mockResolvedValue([]);

          (processor as unknown as { webhookQueue: unknown }).webhookQueue = {
            toKey: (type: string) => `bull:webhook:${type}`,
            getBackend: () => ({ client: Promise.resolve({ get: redisGet }) }),
            getJob,
          };
          (processor as unknown as { messages: unknown }).messages = { find: msgFind };

          await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);

          expect(move).toHaveBeenCalledWith(expect.any(Number), 'tok');
          expect(failureRepo.insert).not.toHaveBeenCalled();
          expect(outbox.close).not.toHaveBeenCalled();
        },
      );

      it('withholds replay copy when held is lost and fresh Redis job has revoke mark even if DB has an earlier edit', async () => {
        outbox.currentMessagePayload.mockResolvedValue('lost');
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const job = queuedJob(0);
        Object.assign(job.data, { unwritten: queuedData });
        const freshRevoked = {
          ...job,
          data: { ...job.data, unwrittenChange: null },
        };
        const msgFind = jest.fn().mockResolvedValue([
          {
            waMessageId: 'wa-1',
            chatId: 'c@c.us',
            body: 'earlier edit',
            caption: null,
            type: 'text',
            deleted: false,
            editedAt: new Date(),
            metadata: {},
          },
        ]);
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve({ get: jest.fn().mockResolvedValue(null) }) }),
          getJob: jest.fn().mockResolvedValue(freshRevoked),
        };
        (processor as unknown as { messages: unknown }).messages = { find: msgFind };

        await processor.process(job);

        expect(msgFind).not.toHaveBeenCalled();
        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls as Array<[Record<string, unknown>]>)[0][0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('withholds replay copy when held is lost and queuing node holds a lease', async () => {
        outbox.currentMessagePayload.mockResolvedValue('lost');
        (outbox as unknown as { unwrittenCopy: jest.Mock }).unwrittenCopy = jest.fn().mockReturnValue(undefined);
        const job = queuedJob(0);
        Object.assign(job.data, { unwritten: queuedData });
        const msgFind = jest.fn().mockResolvedValue([]);
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve({ get: jest.fn().mockResolvedValue('1') }) }),
          getJob: jest.fn().mockResolvedValue(job),
        };
        (processor as unknown as { messages: unknown }).messages = { find: msgFind };

        await processor.process(job);

        expect(msgFind).not.toHaveBeenCalled();
        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls as Array<[Record<string, unknown>]>)[0][0];
        expect(inserted).not.toHaveProperty('payload');
      });

      it('posts an unwritten API-delete placeholder but keeps no DLQ payload when the stored row is revoked', async () => {
        outbox.currentMessagePayload.mockResolvedValue(undefined);
        const placeholder = { ...queuedData, type: 'revoked', body: '' };
        const job = queuedJob(2);
        Object.assign(job.data, { unwritten: queuedData, unwrittenChange: placeholder });
        const redisClient = { get: jest.fn().mockResolvedValue(null) };
        const queueStub = {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redisClient) }),
          getJob: jest.fn().mockResolvedValue(job),
        };
        const msgRepo = {
          find: jest.fn().mockResolvedValue([
            {
              id: 'row-1',
              chatId: queuedData.chatId,
              from: queuedData.chatId,
              to: 'me',
              direction: 'incoming',
              type: 'revoked',
              body: '',
              metadata: null,
              engineRef: null,
            },
          ]),
        };
        (processor as unknown as { webhookQueue: unknown }).webhookQueue = queueStub;
        (processor as unknown as { messages: unknown }).messages = msgRepo;

        await expect(processor.process(job)).rejects.toThrow('HTTP 503');

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const posted = JSON.parse((mockFetch.mock.calls[0] as [string, { body: string }])[1].body) as {
          data: Record<string, unknown>;
        };
        expect(posted.data).toMatchObject({ id: 'M-1', type: 'revoked', body: '' });
        expect(failureRepo.insert).toHaveBeenCalledTimes(1);
        const inserted = (failureRepo.insert.mock.calls as Array<[Record<string, unknown>]>)[0][0];
        expect(inserted).not.toHaveProperty('payload');
      });
    });
  });

  describe('failingWebhooks cap', () => {
    it('caps failingWebhooks at 10_000, refreshing recency on repeat failure and evicting oldest past cap', async () => {
      const internal = processor as unknown as { failingWebhooks: Set<string> };
      for (let i = 0; i < FAILING_WEBHOOKS_MAX; i++) {
        internal.failingWebhooks.add(`wh-${i}`);
      }
      expect(internal.failingWebhooks.size).toBe(FAILING_WEBHOOKS_MAX);

      // Repeat failure on wh-0 refreshes its recency so wh-1 becomes the oldest entry.
      repo.findOne.mockResolvedValue({
        id: 'wh-0',
        sessionId: 'sess-1',
        url: 'https://8.8.8.8/hook',
        events: ['message.received'],
        active: true,
        secret: null,
        headers: {},
      });
      mockFetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(processor.process(makeJob({ webhookId: 'wh-0', maxRetries: 3 }, 0))).rejects.toThrow();

      // Failing a new webhook wh-10000 must evict wh-1 (oldest) and retain wh-0 and wh-10000.
      repo.findOne.mockResolvedValue({
        id: 'wh-10000',
        sessionId: 'sess-1',
        url: 'https://8.8.8.8/hook',
        events: ['message.received'],
        active: true,
        secret: null,
        headers: {},
      });
      mockFetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(processor.process(makeJob({ webhookId: 'wh-10000', maxRetries: 3 }, 0))).rejects.toThrow();

      expect(internal.failingWebhooks.size).toBe(FAILING_WEBHOOKS_MAX);
      expect(internal.failingWebhooks.has('wh-0')).toBe(true);
      expect(internal.failingWebhooks.has('wh-1')).toBe(false);
      expect(internal.failingWebhooks.has('wh-10000')).toBe(true);
    });
  });

  describe('shutdown coordinator wiring', () => {
    it('closes a started worker immediately when ShutdownService fires onShutdown()', () => {
      const shutdown = new ShutdownService();
      const proc = new WebhookProcessor(
        repo as unknown as Repository<Webhook>,
        failureRepo as unknown as Repository<WebhookDeliveryFailure>,
        hookManager as unknown as HookManager,
        configService as unknown as ConfigService,
        outbox as unknown as WebhookOutboxService,
        undefined,
        undefined,
        undefined,
        shutdown,
      );
      const close = jest.fn().mockResolvedValue(undefined);
      (proc as unknown as { _worker: unknown })._worker = { name: 'webhook', close };

      shutdown.markShuttingDown();
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('marks outboxState failed on rebuilt preflight refusal and dispatched on plugin cancellation', async () => {
      repo.findOne.mockResolvedValue({
        id: 'wh-1',
        sessionId: 'sess-1',
        url: 'https://8.8.8.8/hook',
        events: ['message.received'],
        active: true,
        secret: null,
        headers: {},
      });
      outbox.currentMessagePayload.mockResolvedValue({ id: 'm-1', body: 'edited body' });
      const job = makeJob({
        webhookId: 'wh-1',
        baseHash: 'different-hash',
      });

      // Case 1: rebuilt preflight refused (e.g. plugin hook throws -> null after recording attempts:0 failure).
      jest
        .spyOn((processor as unknown as { preflight: { preflightDelivery: jest.Mock } }).preflight, 'preflightDelivery')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('cancelled');

      const refused = await processor.process(job);
      expect(refused).toMatchObject({ success: false, error: 'not dispatched', outboxState: 'failed' });
      expect(outbox.close).toHaveBeenLastCalledWith(
        'wh-1',
        job.data.payload.idempotencyKey,
        'failed',
        'message.received',
      );

      const cancelled = await processor.process(job);
      expect(cancelled).toMatchObject({ success: false, error: 'not dispatched', outboxState: 'dispatched' });
      expect(outbox.close).toHaveBeenLastCalledWith(
        'wh-1',
        job.data.payload.idempotencyKey,
        'dispatched',
        'message.received',
      );
    });
  });
});
