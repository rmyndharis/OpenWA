// SSRF protection is now ON by default; resolve any host to a public IP so existing
// dispatch/create tests stay offline. Literal-IP tests (8.8.8.8 / 127.0.0.1) bypass lookup.
jest.mock('dns/promises', () => ({
  lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

// Webhook delivery goes through undici's fetch (via the SSRF-pinning helper); mock it, not global fetch.
jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

// A pass-through spy, so a test can read the backoff the retry loop asked for without faking time
// (jest's fake timers do not cover node:timers/promises).
jest.mock('node:timers/promises', () => {
  const actual = jest.requireActual<typeof import('node:timers/promises')>('node:timers/promises');
  return { ...actual, setTimeout: jest.fn(actual.setTimeout) };
});

import { setTimeout as sleep } from 'node:timers/promises';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { DataSource, FindOperator, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { fetch as undiciFetch } from 'undici';
import { WebhookDeliveryService, WebhookPayload, WebhookJobData } from './webhook-delivery.service';
import { LOST_COPY_ERROR, WebhookOutboxService } from './webhook-outbox.service';
import { dataHash } from './utils/deliver-once';
import { Webhook } from './entities/webhook.entity';
import { WebhookOutboxEvent } from './entities/webhook-outbox-event.entity';
import { WebhookDeliveryFailure } from './entities/webhook-delivery-failure.entity';
import { Session } from '../session/entities/session.entity';
import { WebhookFilters } from './filters/filter-types';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { userPart } from '../../engine/identity/wa-id';
import { HookExecutionError, HookManager } from '../../core/hooks';
import { QUEUE_NAMES } from '../queue/queue-names';
import { producerConnectWaitMs } from '../queue/redis-connection';
import { getWebhookDeliveryFailuresTotal } from '../../common/metrics/webhook-delivery-metrics';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { stopRecovery } from '../../../test/helpers/recovery-queue';

const storedWebhooks = new Map<string, Webhook>();
function createMockWebhook(overrides: Partial<Webhook> = {}): Webhook {
  const row = {
    id: 'wh-uuid-1',
    sessionId: 'sess-1',
    url: 'https://example.com/webhook',
    events: ['message.received'],
    secret: null,
    headers: {},
    filters: null,
    active: true,
    retryCount: 3,
    lastTriggeredAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    session: undefined as unknown as Session,
    ...overrides,
  };
  storedWebhooks.set(row.id, row);
  return row;
}

// The recorder counts terminal rows with `attempts: MoreThan(0)`; honour that operator like the
// real table so the fake cannot count an attempts-0 row as a terminal duplicate.
function attemptsMatch(actual: number | undefined, filter: unknown): boolean {
  if (filter === undefined) return true;
  if (filter instanceof FindOperator) {
    return filter.type === 'moreThan' ? (actual ?? 0) > (filter.value as number) : false;
  }
  return actual === filter;
}

describe('WebhookDeliveryService', () => {
  let service: WebhookDeliveryService;
  let repository: jest.Mocked<Partial<Repository<Webhook>>>;
  let failureRepository: jest.Mocked<Partial<Repository<WebhookDeliveryFailure>>>;
  let configService: jest.Mocked<Partial<ConfigService>>;
  let hookManager: jest.Mocked<Partial<HookManager>>;
  let webhookQueue: jest.Mocked<Record<string, jest.Mock>>;
  let lidStore: { getCached: jest.Mock; resolveLid: jest.Mock; phonesForLidsPersisted: jest.Mock };
  let outboxService: {
    open: jest.MockedFunction<WebhookOutboxService['open']>;
    close: jest.Mock;
    markQueued: jest.Mock;
    markPending: jest.Mock;
    currentMessagePayload: jest.Mock;
    isMessageHeld: jest.Mock;
    queuedUnwritten: jest.Mock;
    hasUnwritten: jest.Mock;
    onQueuedCopyChanged: jest.Mock;
    queuedCopiesOf: jest.Mock;
    holdMessage: jest.Mock;
    messageHold: jest.Mock;
  };
  let insertedFailures: Array<Partial<WebhookDeliveryFailure>>;

  beforeEach(async () => {
    storedWebhooks.clear();
    repository = {
      find: jest.fn(),
      // Read the seeded row independently of the dispatch subscription query.
      findOne: jest
        .fn()
        .mockImplementation((opts: { where: { id: string } }) =>
          Promise.resolve(storedWebhooks.get(opts.where.id) ?? null),
        ),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    // Backed by the rows it accepts, not a constant: the dedupe guard reads count() before every
    // insert, and a jest.fn() returning undefined would make the guard silently inert here while
    // still passing every assertion.
    insertedFailures = [];
    failureRepository = {
      insert: jest.fn().mockImplementation((rowToInsert: Partial<WebhookDeliveryFailure>) => {
        insertedFailures.push(rowToInsert);
        return Promise.resolve({});
      }),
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
                  attemptsMatch(r.attempts, opts.where.attempts),
              ).length,
            ),
        ),
      find: jest.fn().mockResolvedValue([]),
      // Also backed by the rows, so a delete that runs too late (after the dedupe guard) shows up.
      delete: jest.fn().mockImplementation((where: Partial<WebhookDeliveryFailure>) => {
        const before = insertedFailures.length;
        insertedFailures = insertedFailures.filter(r =>
          Object.entries(where).some(([k, v]) => r[k as keyof WebhookDeliveryFailure] !== v),
        );
        return Promise.resolve({ affected: before - insertedFailures.length });
      }),
      update: jest
        .fn()
        .mockImplementation((where: Partial<WebhookDeliveryFailure>, set: Partial<WebhookDeliveryFailure>) => {
          let affected = 0;
          insertedFailures = insertedFailures.map(r => {
            if (
              Object.entries(where).some(([k, v]) =>
                k === 'attempts' ? !attemptsMatch(r.attempts, v) : r[k as keyof WebhookDeliveryFailure] !== v,
              )
            )
              return r;
            affected++;
            return {
              ...r,
              ...set,
              ...(typeof set.attempts === 'function'
                ? { attempts: (r.attempts ?? 0) + Number((set.attempts as () => string)().split('+')[1]) }
                : {}),
            };
          });
          return Promise.resolve({ affected });
        }),
    };

    configService = {
      get: jest.fn().mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.retryDelay') return 100;
        // Distinct from the hardcoded 10000 fallback so a regression to a literal timeout is caught.
        if (key === 'webhook.timeout') return 25000;
        // A small, non-default cap so the fan-out-bound test (5 webhooks) can assert the limiter holds.
        if (key === 'webhook.dispatchConcurrency') return 2;
        return def as T;
      }),
    };

    hookManager = {
      execute: jest.fn().mockResolvedValue({
        continue: true,
        data: { sessionId: 'sess-1', event: 'message.received', payload: {} },
      }),
    };

    webhookQueue = {
      add: jest.fn().mockResolvedValue(undefined),
      waitUntilReady: jest.fn().mockResolvedValue(undefined),
    };

    lidStore = {
      getCached: jest.fn().mockReturnValue(null),
      // Mirrors the real implementation so tests keep driving resolution through getCached mocks.
      resolveLid: jest.fn((jid: string) => (lidStore.getCached(userPart(jid)) as string | null | undefined) ?? null),
      phonesForLidsPersisted: jest.fn((lids: string[]) =>
        Promise.resolve(Object.fromEntries(lids.map(lid => [lid, lidStore.getCached(lid) ?? null]))),
      ),
    };

    outboxService = {
      open: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      markQueued: jest.fn().mockResolvedValue(undefined),
      markPending: jest.fn().mockResolvedValue(undefined),
      // No outbox row of a message delivery unless a test says otherwise: a delivery sends what it holds.
      currentMessagePayload: jest.fn().mockResolvedValue(undefined),
      isMessageHeld: jest.fn().mockReturnValue(false),
      queuedUnwritten: jest.fn(),
      hasUnwritten: jest.fn().mockReturnValue(false),
      onQueuedCopyChanged: jest.fn(),
      queuedCopiesOf: jest.fn().mockReturnValue([]),
      holdMessage: jest.fn(),
      messageHold: jest.fn().mockReturnValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookDeliveryService,
        { provide: getRepositoryToken(Webhook, 'data'), useValue: repository },
        { provide: getRepositoryToken(WebhookDeliveryFailure, 'data'), useValue: failureRepository },
        { provide: WebhookOutboxService, useValue: outboxService },
        { provide: ConfigService, useValue: configService },
        { provide: HookManager, useValue: hookManager },
        { provide: LidMappingStoreService, useValue: lidStore },
        { provide: getQueueToken(QUEUE_NAMES.WEBHOOK), useValue: webhookQueue },
      ],
    }).compile();

    service = module.get<WebhookDeliveryService>(WebhookDeliveryService);
  });

  afterEach(() => stopRecovery(service.recoveryQueue()));

  it.each(['message.edited', 'message.reaction', 'session.status'])(
    'keeps separate %s occurrences distinct within one clock millisecond',
    async event => {
      const clock = jest.spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-10-25T12:00:00.000Z');
      (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: [event] })]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      (undiciFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200 });
      const data = { messageId: 'same-message', senderId: '628111@c.us', status: 'ready' };
      try {
        await service.dispatch('sess-1', event, { ...data, body: 'first', reaction: 'a' });
        await service.dispatch('sess-1', event, { ...data, body: 'second', reaction: 'b' });
        const keys = outboxService.open.mock.calls.map(([row]) => row.idempotencyKey);
        expect(keys).toHaveLength(2);
        expect(new Set(keys).size).toBe(2);
      } finally {
        clock.mockRestore();
        (undiciFetch as jest.Mock).mockReset();
      }
    },
  );

  it('retains a stable key for duplicate message deliveries in one clock millisecond', async () => {
    (repository.find as jest.Mock).mockResolvedValue([createMockWebhook()]);
    (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
    (undiciFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200 });
    try {
      for (let i = 0; i < 2; i++) await service.dispatch('sess-1', 'message.received', { id: 'same-message' });
      const keys = outboxService.open.mock.calls.map(([row]) => row.idempotencyKey);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(1);
    } finally {
      (undiciFetch as jest.Mock).mockReset();
    }
  });

  // The drain bound at shutdown must cover the per-delivery timeout, or a delivery that takes nearly
  // the full timeout is abandoned at shutdown. The defaults cross (drain 5s < timeout 10s), which a
  // default install is not warned about; a changed value that leaves them crossed is.
  describe('onModuleInit drain-vs-timeout warning', () => {
    const drainSpy = () =>
      jest.spyOn((service as unknown as { logger: { warn: jest.Mock; error: jest.Mock } }).logger, 'warn');

    const withConfig = (drainMs: number, timeoutMs: number, fn: () => void): void => {
      const orig = configService.get as jest.Mock;
      const impl = orig.getMockImplementation() as ((key: string, def?: unknown) => unknown) | undefined;
      orig.mockImplementation((key: string, def?: unknown) => {
        if (key === 'webhook.shutdownDrainMs') return drainMs;
        if (key === 'webhook.timeout') return timeoutMs;
        // Preserve the other keys the service reads at startup (queue.enabled etc.) by delegating
        // to the original implementation for anything we did not override.
        if (impl) return impl(key, def);
        return def;
      });
      try {
        fn();
      } finally {
        if (impl) orig.mockImplementation(impl);
      }
    };

    it.each([
      ['a raised WEBHOOK_TIMEOUT', 5000, 30000],
      ['a lowered WEBHOOK_SHUTDOWN_DRAIN_MS', 2000, 10000],
    ])('warns when %s leaves the drain shorter than the timeout', (_label, drainMs, timeoutMs) => {
      const warn = drainSpy();
      withConfig(drainMs, timeoutMs, () => service.onModuleInit());
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('WEBHOOK_SHUTDOWN_DRAIN_MS');
      expect(warn.mock.calls[0][0]).toContain('WEBHOOK_TIMEOUT');
    });

    it('does not warn at the defaults, which cross by design', () => {
      const warn = drainSpy();
      withConfig(5000, 10000, () => service.onModuleInit());
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not warn when WEBHOOK_SHUTDOWN_DRAIN_MS >= WEBHOOK_TIMEOUT (drain covers the delivery)', () => {
      const warn = drainSpy();
      withConfig(15000, 10000, () => service.onModuleInit());
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not warn when either value is non-finite (let the per-call site handle a bad config)', () => {
      const warn = drainSpy();
      withConfig(Number.NaN, 10000, () => service.onModuleInit());
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('dispatch (direct mode)', () => {
    const mockFetch = undiciFetch as jest.Mock;

    beforeEach(() => {
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
    });

    afterEach(() => {
      mockFetch.mockReset();
    });

    it('resolves (never rejects) when the webhook lookup fails — callers fire-and-forget it', async () => {
      (repository.find as jest.Mock).mockRejectedValue(new Error('db down'));
      await expect(service.dispatch('sess-1', 'message.received', { x: 1 })).resolves.toBeUndefined();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('records the delivery before attempting it, and retires the record once it lands', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      // Durability is only worth anything if the row exists BEFORE the attempt: a crash during the
      // POST is exactly the window this closes.
      expect(outboxService.open).toHaveBeenCalledTimes(1);
      const opened = (outboxService.open.mock.calls as unknown as Record<string, unknown>[][])[0][0];
      expect(opened).toMatchObject({ webhookId: webhook.id, sessionId: 'sess-1', event: 'message.received' });
      expect(opened.idempotencyKey).toEqual(expect.stringContaining(webhook.id));
      expect(outboxService.open.mock.invocationCallOrder[0]).toBeLessThan(mockFetch.mock.invocationCallOrder[0]);

      // Retired once a durable owner has it, so the reconciler never replays a delivered event.
      expect(outboxService.close).toHaveBeenCalledWith(
        webhook.id,
        opened.idempotencyKey,
        'dispatched',
        'message.received',
      );
    });

    it('should dispatch to webhooks matching the event', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // Mock hook to return the payload properly
      const mockPayload: WebhookPayload = {
        event: 'message.received',
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        idempotencyKey: 'test-key',
        deliveryId: 'test-delivery',
        data: { from: '628123456789@c.us' },
      };
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: {
          sessionId: 'sess-1',
          event: 'message.received',
          payload: mockPayload,
        },
      });

      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/webhook',
        expect.objectContaining({ method: 'POST' }),
      );
      // Direct delivery path honors the configured WEBHOOK_TIMEOUT, not a literal 10s.
      expect(timeoutSpy).toHaveBeenCalledWith(25000);
      timeoutSpy.mockRestore();
    });

    it('dispatches to sibling webhooks concurrently — a slow receiver does not block the others', async () => {
      const wA = createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] });
      const wB = createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([wA, wB]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      let resolveSlow: (v: unknown) => void = () => undefined;
      const slow = new Promise(r => (resolveSlow = r));
      const calledUrls: string[] = [];
      mockFetch.mockImplementation((url: string) => {
        calledUrls.push(url);
        return url.includes('a.example') ? slow : Promise.resolve({ ok: true, status: 200 });
      });

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      // Flush until both fetches fire (or give up): with the old sequential loop, only A ever fires while
      // it hangs, so this exhausts and the assertion below fails — exactly the regression we guard.
      for (let i = 0; i < 20 && calledUrls.length < 2; i++) {
        await new Promise(r => setImmediate(r));
      }

      // B is delivered even though A is still hanging — sequential code would not have reached B yet.
      expect(calledUrls).toEqual(expect.arrayContaining(['https://a.example/hook', 'https://b.example/hook']));

      resolveSlow({ ok: true, status: 200 });
      await dispatchP;
    });

    it('bounds concurrent delivery to WEBHOOK_DISPATCH_CONCURRENCY (cap=2, 5 webhooks → peak ≤ 2)', async () => {
      const hooks = Array.from({ length: 5 }, (_, i) =>
        createMockWebhook({ id: `wh-${i}`, url: `https://h${i}.example/hook`, events: ['message.received'] }),
      );
      (repository.find as jest.Mock).mockResolvedValue(hooks);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      let inFlight = 0;
      let peak = 0;
      let resolved = 0;
      const releasers: Array<() => void> = [];
      mockFetch.mockImplementation(
        () =>
          new Promise(resolve => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            releasers.push(() => {
              inFlight -= 1;
              resolved += 1;
              resolve({ ok: true, status: 200 });
            });
          }),
      );

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      // Let the limiter admit up to the cap (2) and each reach fetch. The other 3 stay parked.
      for (let i = 0; i < 20 && releasers.length < 2; i++) {
        await new Promise(r => setImmediate(r));
      }
      expect(inFlight).toBeLessThanOrEqual(2);
      // Release in a macrotask loop: freeing a slot lets the limiter admit the next webhook, whose fetch
      // pushes a fresh releaser on the NEXT tick — a single synchronous drain would miss it and hang.
      for (let i = 0; i < 50 && resolved < 5; i++) {
        while (releasers.length) (releasers.shift() as () => void)();
        await new Promise(r => setImmediate(r));
      }
      await dispatchP;
      // Peak across the whole run never exceeded the cap. (An unbounded fan-out would reach 5.)
      expect(peak).toBeLessThanOrEqual(2);
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it('records a durable failure when the bounded dispatch queue is full', async () => {
      const wA = createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] });
      const wB = createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([wA, wB]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
      (service as unknown as { dispatchLimiter: ConcurrencyLimiter }).dispatchLimiter = new ConcurrencyLimiter(1, 0);

      let release: (value: unknown) => void = () => undefined;
      mockFetch.mockImplementation(() => new Promise(resolve => (release = resolve)));

      const pending = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));
      release({ ok: true, status: 200 });
      await pending;

      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          webhookId: 'wh-b',
          attempts: 0,
          lastError: 'ConcurrencyLimiter queue full',
        }),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      // The shed delivery was rejected before its POST, so only the delivered one is retired: wh-b's
      // row stays pending and the reconciler is what still gets that event to the receiver.
      expect(outboxService.close).toHaveBeenCalledWith(
        'wh-a',
        expect.stringMatching(/_wh-a$/),
        'dispatched',
        'message.received',
      );
      expect((outboxService.close.mock.calls as string[][]).map(c => c[0])).toEqual(['wh-a']);
      // Both keys, the shed one included, are released: the reconciler only replays a pending row
      // once no dispatch on this node still owns it, so a leaked key would strand wh-b for good.
      for (const c of outboxService.open.mock.calls as Array<[{ idempotencyKey: string }]>) {
        expect(service.isLocallyPending(c[0].idempotencyKey)).toBe(false);
      }
    });

    it('reports a delivery as locally pending while it is parked or in flight, and releases it once settled', async () => {
      const wA = createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] });
      const wB = createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([wA, wB]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
      // One slot: A holds it, B parks behind it.
      (service as unknown as { dispatchLimiter: ConcurrencyLimiter }).dispatchLimiter = new ConcurrencyLimiter(1, 10);

      let release: (value: unknown) => void = () => undefined;
      mockFetch.mockImplementation(() => new Promise(resolve => (release = resolve)));

      const pending = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));

      const keys = (outboxService.open.mock.calls as Array<[{ idempotencyKey: string }]>).map(c => c[0].idempotencyKey);
      expect(keys).toHaveLength(2);
      for (const key of keys) expect(service.isLocallyPending(key)).toBe(true);

      release({ ok: true, status: 200 });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length < 2; i++) await new Promise(r => setImmediate(r));
      release({ ok: true, status: 200 });
      await pending;

      for (const key of keys) expect(service.isLocallyPending(key)).toBe(false);
    });

    it('salts each sibling webhook with a distinct idempotency key so one receiver cannot dedupe out another', async () => {
      const wA = createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] });
      const wB = createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([wA, wB]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });

      const keyByUrl = new Map<string, string>();
      for (const call of mockFetch.mock.calls as [string, { headers: Record<string, string> }][]) {
        keyByUrl.set(call[0], call[1].headers['X-OpenWA-Idempotency-Key']);
      }
      const keyA = keyByUrl.get('https://a.example/hook');
      const keyB = keyByUrl.get('https://b.example/hook');
      // Same event + payload, but two distinct endpoints must not collide on the dedupe header.
      expect(keyA).toBeTruthy();
      expect(keyB).toBeTruthy();
      expect(keyA).not.toBe(keyB);
    });

    it('falls back to the original payload when a before-hook omits payload (no undefined body)', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // A misbehaving plugin returns continue:true but no `payload` key on the result.
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: { sessionId: 'sess-1', event: 'message.received' },
      });

      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      expect(mockFetch).toHaveBeenCalled();
      const callArgs = mockFetch.mock.calls[0] as [unknown, { body: string }];
      const body = JSON.parse(callArgs[1].body) as WebhookPayload;
      expect(body).not.toBeUndefined();
      expect(body.event).toBe('message.received');
      expect(body.data).toEqual({ from: '628123456789@c.us' });
    });

    it('falls back to the original payload when a before-hook returns null data', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: null });

      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      const callArgs = mockFetch.mock.calls[0] as [unknown, { body: string }];
      const body = JSON.parse(callArgs[1].body) as WebhookPayload;
      expect(body.event).toBe('message.received');
      expect(body.data).toEqual({ from: '628123456789@c.us' });
    });

    it('keeps the server-canonical idempotency/delivery ids on the signed body, overriding a tampering plugin', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // A webhook:before plugin returns a payload with forged identifiers (other hook events pass through).
      (hookManager.execute as jest.Mock).mockImplementation((event: string, ctx: { payload?: WebhookPayload }) =>
        event === 'webhook:before' && ctx.payload
          ? Promise.resolve({
              continue: true,
              data: { payload: { ...ctx.payload, idempotencyKey: 'PLUGIN-FORGED', deliveryId: 'PLUGIN-FORGED' } },
            })
          : Promise.resolve({ continue: true, data: {} }),
      );

      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      const call = mockFetch.mock.calls[0] as [unknown, { headers: Record<string, string>; body: string }];
      const headers = call[1].headers;
      const body = JSON.parse(call[1].body) as WebhookPayload;
      // Receivers dedupe on the header, so the signed body field must equal the header — and both must
      // be the server's value, not the plugin's forgery.
      expect(body.idempotencyKey).toBe(headers['X-OpenWA-Idempotency-Key']);
      expect(body.deliveryId).toBe(headers['X-OpenWA-Delivery-Id']);
      expect(body.idempotencyKey).not.toBe('PLUGIN-FORGED');
      expect(body.deliveryId).not.toBe('PLUGIN-FORGED');
    });

    it('re-asserts event/sessionId/timestamp on the signed body after a tampering webhook:before hook', async () => {
      const webhook = createMockWebhook({ events: ['message.received'], secret: 'sek' });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // The plugin rewrites every remaining identity field; other hook events pass through. The
      // canonical timestamp is captured from the payload the hook was given.
      let canonicalTimestamp = '';
      (hookManager.execute as jest.Mock).mockImplementation((event: string, ctx: { payload?: WebhookPayload }) => {
        if (event === 'webhook:before' && ctx.payload) {
          canonicalTimestamp = ctx.payload.timestamp;
          return Promise.resolve({
            continue: true,
            data: {
              payload: {
                ...ctx.payload,
                event: 'forged.event',
                sessionId: 'other-session',
                timestamp: '1999-01-01T00:00:00.000Z',
              },
            },
          });
        }
        return Promise.resolve({ continue: true, data: {} });
      });

      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      const call = mockFetch.mock.calls[0] as [unknown, { headers: Record<string, string>; body: string }];
      const headers = call[1].headers;
      const body = JSON.parse(call[1].body) as WebhookPayload;
      expect(body.event).toBe('message.received');
      expect(body.sessionId).toBe('sess-1');
      expect(body.timestamp).toBe(canonicalTimestamp);
      // Body and headers tell the same story, and the signature covers the exact bytes sent — a
      // forged identity field would have diverged body from header/signature.
      expect(headers['X-OpenWA-Event']).toBe(body.event);
      const expected = `sha256=${crypto.createHmac('sha256', 'sek').update(call[1].body).digest('hex')}`;
      expect(headers['X-OpenWA-Signature']).toBe(expected);
    });

    it.each([
      ['a string', 'rewritten'],
      ['a number', 42],
      ['an array', [1, 2]],
    ])(
      'sends the original payload when a webhook:before hook returns %s as the payload',
      async (_label, hookPayload) => {
        const webhook = createMockWebhook({ events: ['message.received'] });
        (repository.find as jest.Mock).mockResolvedValue([webhook]);
        (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
        (hookManager.execute as jest.Mock).mockImplementation((event: string) =>
          Promise.resolve({ continue: true, data: event === 'webhook:before' ? { payload: hookPayload } : {} }),
        );

        await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const call = mockFetch.mock.calls[0] as [unknown, { headers: Record<string, string>; body: string }];
        const body = JSON.parse(call[1].body) as WebhookPayload;
        expect(body.event).toBe('message.received');
        expect(body.sessionId).toBe('sess-1');
        expect(body.data).toEqual({ from: '628123456789@c.us' });
        expect(body.idempotencyKey).toBe(call[1].headers['X-OpenWA-Idempotency-Key']);
        expect(failureRepository.insert).not.toHaveBeenCalled();
      },
    );

    it('lets HookManager skip a webhook:before result without a plain-object payload', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );

      await service.dispatch('sess-1', 'message.received', { from: '628123456789@c.us' });

      const call = (hookManager.execute as jest.Mock).mock.calls.find(([event]) => event === 'webhook:before') as [
        string,
        unknown,
        { accept: (d: unknown) => boolean },
      ];
      const { accept } = call[2];
      expect(accept(null)).toBe(false);
      expect(accept({})).toBe(false);
      expect(accept({ payload: 'rewritten' })).toBe(false);
      expect(accept({ payload: [1] })).toBe(false);
      expect(accept({ payload: { event: 'message.received' } })).toBe(true);
    });

    it('records (never sends) a hook-mutated payload that exceeds the payload size cap', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.maxPayloadBytes') return 1024;
        return def as T;
      });
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockImplementation((event: string, ctx: { payload?: WebhookPayload }) =>
        event === 'webhook:before' && ctx.payload
          ? Promise.resolve({
              continue: true,
              data: { payload: { ...ctx.payload, data: { big: 'x'.repeat(64 * 1024) } } },
            })
          : Promise.resolve({ continue: true, data: {} }),
      );

      await service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });

      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledTimes(1);
      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          webhookId: webhook.id,
          attempts: 0,
          lastStatusCode: null,
        }),
      );
      const oversizeInsert = (failureRepository.insert as jest.Mock).mock.calls as Array<[{ lastError: string }]>;
      expect(oversizeInsert[0][0].lastError).toContain('exceeding the 1024-byte cap');
      expect(hookManager.execute).toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
    });

    it('records undelivered failure (never cancelled, never POSTed) when webhook:before throws HookExecutionError', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockImplementation((event: string) => {
        if (event === 'webhook:before') {
          return Promise.reject(new HookExecutionError('redactor', 'webhook:before', new Error('redaction crashed')));
        }
        return Promise.resolve({ continue: true, data: {} });
      });

      const outcome = await (
        service as unknown as {
          deliverOne: (
            w: Webhook,
            deliveryId: string,
            idempotencyKey: string,
            ctx: { sessionId: string; event: string; baseData: Record<string, unknown> },
          ) => Promise<string>;
        }
      ).deliverOne(webhook, 'del-fail-closed', 'idem-fail-closed', {
        sessionId: 'sess-1',
        event: 'message.received',
        baseData: { from: 'x@c.us' },
      });

      expect(outcome).toBe('failed');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          webhookId: webhook.id,
          deliveryId: 'del-fail-closed',
          attempts: 0,
          lastStatusCode: null,
        }),
      );
      const insertCalls = (failureRepository.insert as jest.Mock).mock.calls as Array<[{ lastError: string }]>;
      expect(insertCalls[0][0].lastError).toContain("Hook 'webhook:before' failed in plugin 'redactor'");
      expect(hookManager.execute).toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
    });

    it.each([
      ['null hookResult', null],
      ['string primitive hookResult', 'corrupted-string'],
      ['numeric primitive hookResult', 42],
      ['empty object without payload', {}],
      ['object with null payload', { payload: null }],
      ['object with array payload', { payload: [] }],
      ['object with Date payload', { payload: new Date('2026-01-01T00:00:00Z') }],
      ['object with Map payload', { payload: new Map() }],
      ['object with Set payload', { payload: new Set() }],
      ['object with RegExp payload', { payload: /re/ }],
      ['object with inherited payload', Object.create({ payload: { ok: true } }) as unknown],
      ['object with corrupted string payload', { payload: 'corrupted-string' }],
    ])(
      'records undelivered failure (never posts original) when webhook:before returns %s in fail-closed mode',
      async (_label, badHookResult) => {
        const prevEnv = process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
        process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = 'true';
        try {
          const webhook = createMockWebhook({ events: ['message.received'] });
          (repository.find as jest.Mock).mockResolvedValue([webhook]);
          (hookManager.execute as jest.Mock).mockImplementation((event: string) =>
            Promise.resolve({ continue: true, data: event === 'webhook:before' ? badHookResult : {} }),
          );

          const outcome = await (
            service as unknown as {
              deliverOne: (
                w: Webhook,
                deliveryId: string,
                idempotencyKey: string,
                ctx: { sessionId: string; event: string; baseData: Record<string, unknown> },
              ) => Promise<string>;
            }
          ).deliverOne(webhook, 'del-bad-shape', 'idem-bad-shape', {
            sessionId: 'sess-1',
            event: 'message.received',
            baseData: { from: 'x@c.us' },
          });

          expect(outcome).toBe('failed');
          expect(mockFetch).not.toHaveBeenCalled();
          expect(failureRepository.insert).toHaveBeenCalledWith(
            expect.objectContaining({
              webhookId: webhook.id,
              deliveryId: 'del-bad-shape',
              attempts: 0,
              lastStatusCode: null,
            }),
          );
          expect(hookManager.execute).toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
        } finally {
          if (prevEnv === undefined) delete process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
          else process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = prevEnv;
        }
      },
    );

    it('with a real HookManager in fail-closed mode, records undelivered failure on webhook:before throw and emits webhook:error', async () => {
      const prevEnv = process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
      process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = 'true';
      try {
        const realHooks = new HookManager();
        const errorEvents: unknown[] = [];
        realHooks.register('pii-redactor', 'webhook:before', () => {
          throw new Error('redaction engine unavailable');
        });
        realHooks.register('error-observer', 'webhook:error', ctx => {
          errorEvents.push(ctx.data);
          return Promise.resolve({ continue: true });
        });
        const realService = new WebhookDeliveryService(
          repository as Repository<Webhook>,
          failureRepository as Repository<WebhookDeliveryFailure>,
          configService as ConfigService,
          realHooks,
          outboxService as unknown as WebhookOutboxService,
        );
        const webhook = createMockWebhook({ events: ['message.received'] });
        const outcome = await (
          realService as unknown as {
            deliverOne: (
              w: Webhook,
              deliveryId: string,
              idempotencyKey: string,
              ctx: { sessionId: string; event: string; baseData: Record<string, unknown> },
            ) => Promise<string>;
          }
        ).deliverOne(webhook, 'del-real-hm', 'idem-real-hm', {
          sessionId: 'sess-1',
          event: 'message.received',
          baseData: { from: 'x@c.us' },
        });

        expect(outcome).toBe('failed');
        expect(mockFetch).not.toHaveBeenCalled();
        expect(failureRepository.insert).toHaveBeenCalledWith(
          expect.objectContaining({
            webhookId: webhook.id,
            deliveryId: 'del-real-hm',
            attempts: 0,
            lastStatusCode: null,
          }),
        );
        const insertCalls = (failureRepository.insert as jest.Mock).mock.calls as Array<[{ lastError: string }]>;
        expect(insertCalls[0][0].lastError).toContain("Hook 'webhook:before' failed in plugin 'pii-redactor'");
        expect(errorEvents).toHaveLength(1);
      } finally {
        if (prevEnv === undefined) delete process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
        else process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = prevEnv;
      }
    });

    it.each<[string, unknown]>([
      ['Date payload', { continue: true, data: { payload: new Date('2026-01-01T00:00:00Z') } }],
      ['Map payload', { continue: true, data: { payload: new Map() } }],
      ['Set payload', { continue: true, data: { payload: new Set() } }],
      ['RegExp payload', { continue: true, data: { payload: /re/ } }],
      ['empty hook result missing continue', {}],
      ['string primitive hook result', 'ok'],
      ['string continue hook result', { continue: 'false' }],
    ])(
      'with a real HookManager in fail-closed mode, records undelivered failure (never cancelled or posted) when webhook:before returns %s',
      async (_label, hookReturn) => {
        const prevEnv = process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
        process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = 'true';
        try {
          const realHooks = new HookManager();
          const errorEvents: unknown[] = [];
          realHooks.register('mutator', 'webhook:before', (() => Promise.resolve(hookReturn)) as never);
          realHooks.register('error-observer', 'webhook:error', ctx => {
            errorEvents.push(ctx.data);
            return Promise.resolve({ continue: true });
          });
          const realService = new WebhookDeliveryService(
            repository as Repository<Webhook>,
            failureRepository as Repository<WebhookDeliveryFailure>,
            configService as ConfigService,
            realHooks,
            outboxService as unknown as WebhookOutboxService,
          );
          const webhook = createMockWebhook({ events: ['message.received'] });
          const outcome = await (
            realService as unknown as {
              deliverOne: (
                w: Webhook,
                deliveryId: string,
                idempotencyKey: string,
                ctx: { sessionId: string; event: string; baseData: Record<string, unknown> },
              ) => Promise<string>;
            }
          ).deliverOne(webhook, 'del-real-bad', 'idem-real-bad', {
            sessionId: 'sess-1',
            event: 'message.received',
            baseData: { from: 'x@c.us' },
          });

          expect(outcome).toBe('failed');
          expect(mockFetch).not.toHaveBeenCalled();
          expect(failureRepository.insert).toHaveBeenCalledWith(
            expect.objectContaining({
              webhookId: webhook.id,
              deliveryId: 'del-real-bad',
              attempts: 0,
              lastStatusCode: null,
            }),
          );
          expect(errorEvents).toHaveLength(1);
        } finally {
          if (prevEnv === undefined) delete process.env.HOOK_PRE_EGRESS_FAIL_CLOSED;
          else process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = prevEnv;
        }
      },
    );

    it('replaces over-threshold inline media with the omitted marker before fan-out (input not mutated)', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.mediaInlineMaxBytes') return 1024;
        return def as T;
      });
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      const base64 = Buffer.alloc(2048, 7).toString('base64'); // 2048 decoded bytes > 1024 cap
      const data: Record<string, unknown> = {
        from: 'x@c.us',
        media: { mimetype: 'image/jpeg', data: base64 },
      };
      await service.dispatch('sess-1', 'message.received', data);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const body = JSON.parse((mockFetch.mock.calls[0] as [unknown, { body: string }])[1].body) as {
        data: { media: Record<string, unknown> };
      };
      // The documented marker shape — the blob itself never reaches the wire.
      expect(body.data.media).toEqual({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 2048 });
      // The caller's event data keeps its media — shedding works on a copy.
      expect((data.media as { data?: string }).data).toBe(base64);
      expect(failureRepository.insert).not.toHaveBeenCalled();
    });

    it('keeps under-threshold media inline, unchanged', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      const base64 = Buffer.alloc(512, 3).toString('base64'); // default inline cap is 1 MiB
      await service.dispatch('sess-1', 'message.received', {
        from: 'x@c.us',
        media: { mimetype: 'image/jpeg', data: base64 },
      });

      const body = JSON.parse((mockFetch.mock.calls[0] as [unknown, { body: string }])[1].body) as {
        data: { media: { data?: string; omitted?: boolean } };
      };
      expect(body.data.media.data).toBe(base64);
      expect(body.data.media.omitted).toBeUndefined();
    });

    it('sheds inline media to fit the payload budget instead of recording the event undelivered', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.maxPayloadBytes') return 1024;
        if (key === 'webhook.mediaInlineMaxBytes') return 50 * 1024 * 1024; // pre-fan-out shed stays out of the way
        return def as T;
      });
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      // 2048 decoded bytes → ~2.7 KB base64 → serialized payload over the 1024-byte budget.
      const base64 = Buffer.alloc(2048, 9).toString('base64');
      await service.dispatch('sess-1', 'message.received', {
        from: 'x@c.us',
        media: { mimetype: 'image/jpeg', filename: 'photo.jpg', data: base64 },
      });

      // Delivered with the marker (filename preserved) — NOT dropped as undelivered.
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const body = JSON.parse((mockFetch.mock.calls[0] as [unknown, { body: string }])[1].body) as {
        data: { media: Record<string, unknown> };
      };
      expect(body.data.media).toEqual({
        mimetype: 'image/jpeg',
        filename: 'photo.jpg',
        omitted: true,
        sizeBytes: 2048,
      });
      expect(failureRepository.insert).not.toHaveBeenCalled();
    });

    it('still records undelivered when an over-budget payload has no inline media to shed', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.maxPayloadBytes') return 1024;
        return def as T;
      });
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await service.dispatch('sess-1', 'message.received', { from: 'x@c.us', body: 'y'.repeat(4096) });

      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledTimes(1);
    });

    it('does not retry or record a failure when lastTriggeredAt bookkeeping fails after a 2xx', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockRejectedValue(new Error('db down'));
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const failuresBefore = getWebhookDeliveryFailuresTotal();

      await service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });

      // The receiver answered 2xx: no redelivery, no dead-letter row, delivered-hooks still fire.
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(failureRepository.insert).not.toHaveBeenCalled();
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore);
      expect(hookManager.execute).toHaveBeenCalledWith('webhook:delivered', expect.anything(), expect.anything());
      expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
    });

    // The reconciler branches on this VALUE, never on a throw: every failing path inside redeliver
    // dead-letters in place, so nothing reaches the caller as an exception. When this reported
    // nothing, a replay that never delivered was retired 'dispatched' on the first sweep and the
    // documented WEBHOOK_RECONCILE_MAX_ATTEMPTS budget was unreachable.
    it('keeps the outbox payload when recording an oversize preflight refusal fails', async () => {
      const webhook = createMockWebhook();
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (configService.get as jest.Mock).mockImplementation((key: string, def?: unknown) =>
        key === 'webhook.maxPayloadBytes' ? 1 : def,
      );
      (failureRepository.insert as jest.Mock).mockRejectedValue(new Error('disk unavailable'));
      (undiciFetch as unknown as jest.Mock).mockClear();
      await service.dispatch('sess-1', 'message.received', { body: 'retained' });
      expect(outboxService.close).not.toHaveBeenCalled();
      expect(undiciFetch).not.toHaveBeenCalled();
    });

    it('keeps the outbox pending when a terminal failure cannot be persisted', async () => {
      const webhook = createMockWebhook({ retryCount: 1 });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (undiciFetch as unknown as jest.Mock).mockRejectedValue(new Error('receiver down'));
      (failureRepository.insert as jest.Mock).mockRejectedValue(new Error('disk unavailable'));
      await service.dispatch('sess-1', 'message.received', { body: 'retained by outbox' });
      expect(outboxService.open).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { body: 'retained by outbox' } }),
      );
      expect(outboxService.close).not.toHaveBeenCalled();
      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'stored', {}, { singleAttempt: true }),
      ).resolves.toBe('unrecorded');
    });

    it('redeliver reports failed when the receiver never accepts, and delivered when it does', async () => {
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      mockFetch.mockReset();
      mockFetch.mockRejectedValue(new Error('receiver down'));
      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'stored-key-1', { from: 'x@c.us' }),
      ).resolves.toBe('failed');

      // Control: the same call on a receiver that answers 2xx must NOT report 'failed', otherwise
      // the assertion above is satisfied by a method that reports failure unconditionally.
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'stored-key-2', { from: 'x@c.us' }),
      ).resolves.toBe('delivered');
      // The reconciler leaves a delivered replay's outbox row to this close.
      expect(outboxService.close).toHaveBeenCalledWith(webhook.id, 'stored-key-2', 'dispatched', 'message.received');
    });

    it('reports a plugin-cancelled dispatch as cancelled, recording no failure and sending nothing', async () => {
      // A before-hook that stops the dispatch is a deliberate drop. Reported as 'failed' it looked
      // identical to a lost delivery, so the reconciler replayed it once per sweep until the budget
      // ran out and then marked it terminally lost against a failure row nothing ever wrote.
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: false, data: {} });
      const failuresBefore = getWebhookDeliveryFailuresTotal();
      mockFetch.mockReset();

      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'cancelled-key', { from: 'x@c.us' }),
      ).resolves.toBe('cancelled');

      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepository.insert).not.toHaveBeenCalled();
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore);
    });

    it('records one failure row per lost delivery however many times the reconciler replays it', async () => {
      // The reconciler leaves a failed row pending and sweeps it again until the attempt budget is
      // spent. Every replay reaching the dead-letter table turned one lost event into as many rows
      // and as many increments of the loss metric as the budget allowed.
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      mockFetch.mockReset();
      mockFetch.mockRejectedValue(new Error('receiver down'));
      const failuresBefore = getWebhookDeliveryFailuresTotal();

      for (let sweep = 0; sweep < 3; sweep++) {
        await expect(
          service.redeliver(webhook, 'sess-1', 'message.received', 'stranded-key', { from: 'x@c.us' }),
        ).resolves.toBe('failed');
      }

      expect(failureRepository.insert).toHaveBeenCalledTimes(1);
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore + 1);

      // Control: a genuinely different delivery must still be recorded, or the assertion above is
      // satisfied by a guard that suppresses every row after the first.
      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'other-key', { from: 'x@c.us' }),
      ).resolves.toBe('failed');
      expect(failureRepository.insert).toHaveBeenCalledTimes(2);
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore + 2);
    });

    it('replaces the attempts-0 shed row with the real error when a direct replay fails', async () => {
      // The shed row's dedup entry used to block the replay's own row, so the only record of a
      // lost event said "queue full" with no attempts, never the receiver's actual answer.
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'], retryCount: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 0,
        lastError: 'ConcurrencyLimiter queue full',
      });
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'shed-key', { from: 'x@c.us' }),
      ).resolves.toBe('failed');

      expect(insertedFailures).toEqual([
        expect.objectContaining({
          webhookId: 'wh-1',
          idempotencyKey: 'shed-key',
          attempts: 1,
          lastStatusCode: 500,
          lastError: 'HTTP 500: Server Error',
        }),
      ]);
    });

    it('keeps the shed row while a direct replay is still in flight, so a restart then cannot lose it', async () => {
      // Replays are not drained at shutdown. Deleting the shed row before the POST left an event
      // whose final replay was cut short with no failure record at all.
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'], retryCount: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 0,
      });
      mockFetch.mockReset();
      let release!: (v: unknown) => void;
      mockFetch.mockImplementation(() => new Promise(resolve => (release = resolve)));

      const replay = service.redeliver(webhook, 'sess-1', 'message.received', 'shed-key', { from: 'x@c.us' });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'shed-key', attempts: 0 })]);

      release({ ok: false, status: 503, statusText: 'Unavailable' });
      await expect(replay).resolves.toBe('failed');
      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'shed-key', attempts: 1 })]);
    });

    it('keeps one row for a replay that preflight rejects, carrying the preflight reason', async () => {
      // Every sweep replays it again, so a second row would list one lost event several times. The
      // shed reason is stale, though: the operator has to fix the payload size, not the capacity.
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.maxPayloadBytes') return 1024;
        return def as T;
      });
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'], retryCount: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 0,
        lastError: 'ConcurrencyLimiter queue full',
      });
      mockFetch.mockReset();
      const failuresBefore = getWebhookDeliveryFailuresTotal();

      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'shed-key', { big: 'x'.repeat(64 * 1024) }),
      ).resolves.toBe('failed');

      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepository.delete).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledTimes(1);
      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'shed-key', attempts: 0 })]);
      expect(insertedFailures[0].lastError).toContain('exceeding the 1024-byte cap');
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore);
    });

    it("isolates each webhook's data so an in-place before-hook mutation cannot bleed across webhooks", async () => {
      const a = createMockWebhook({ id: 'wh-a', events: ['message.received'] });
      const b = createMockWebhook({ id: 'wh-b', events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([a, b]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      // The hook mutates payload.data in place every time it runs (returns no payload key → finalPayload
      // is the mutated input). With a shared data object the second webhook would see the first's tag.
      (hookManager.execute as jest.Mock).mockImplementation((event: string, ctx: { payload?: WebhookPayload }) => {
        if (event === 'webhook:before' && ctx.payload) {
          const d = ctx.payload.data as { tag?: number };
          d.tag = (d.tag ?? 0) + 1;
          return Promise.resolve({ continue: true, data: { payload: ctx.payload } });
        }
        return Promise.resolve({ continue: true, data: {} });
      });

      await service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });

      const bodyA = JSON.parse((mockFetch.mock.calls[0] as [unknown, { body: string }])[1].body) as {
        data: { tag: number };
      };
      const bodyB = JSON.parse((mockFetch.mock.calls[1] as [unknown, { body: string }])[1].body) as {
        data: { tag: number };
      };
      // Each webhook starts from its own clone of the original data, so both see exactly one increment.
      expect(bodyA.data.tag).toBe(1);
      expect(bodyB.data.tag).toBe(1);
    });

    it('should NOT dispatch to webhooks that do not match the event', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);

      await service.dispatch('sess-1', 'session.ready', { phone: '628123456789' });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should dispatch to webhooks with wildcard (*) event filter', async () => {
      const webhook = createMockWebhook({ events: ['*'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      const wildcardPayload: WebhookPayload = {
        event: 'anything.goes',
        timestamp: '',
        sessionId: 'sess-1',
        idempotencyKey: '',
        deliveryId: '',
        data: {},
      };
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: {
          sessionId: 'sess-1',
          event: 'anything.goes',
          payload: wildcardPayload,
        },
      });

      await service.dispatch('sess-1', 'anything.goes', {});

      expect(mockFetch).toHaveBeenCalled();
    });

    it('should NOT dispatch message.receipt to a wildcard (*) webhook, which must name it', async () => {
      const webhook = createMockWebhook({ events: ['*'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);

      await service.dispatch('sess-1', 'message.receipt', { id: 'OUT1', participant: '628222@c.us', status: 'read' });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    describe('opt-in event gate (message.receipt)', () => {
      const receipt = { id: 'OUT1', participant: '628222@c.us', status: 'read' };
      // The gate's lookup selects the events column only; dispatch's own lookup reads whole rows.
      const fullRowLookups = (): unknown[][] =>
        ((repository.find as jest.Mock).mock.calls as unknown[][]).filter(
          ([opts]) => !(opts as { select?: unknown } | undefined)?.select,
        );

      it('never reaches the dispatch lookup when no active webhook names it, and reads once per burst', async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received', '*'] })]);

        await Promise.all(Array.from({ length: 2000 }, () => service.dispatch('sess-1', 'message.receipt', receipt)));

        expect(repository.find).toHaveBeenCalledTimes(1);
        expect(fullRowLookups()).toHaveLength(0);
        expect(mockFetch).not.toHaveBeenCalled();
      });

      it('delivers when an active webhook names it', async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.receipt'] })]);

        await service.dispatch('sess-1', 'message.receipt', receipt);

        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      // With another webhook naming the event the gate lets it through, so only the per-webhook match
      // keeps a catch-all subscriber out of it. The later deliverability re-check would stop the POST,
      // but not the outbox row opened for it first.
      it('leaves a catch-all webhook out when another webhook of the session names it', async () => {
        const catchAll = createMockWebhook({ id: 'wh-all', url: 'https://all.example/hook', events: ['*'] });
        const named = createMockWebhook({
          id: 'wh-named',
          url: 'https://named.example/hook',
          events: ['message.receipt'],
        });
        (repository.find as jest.Mock).mockResolvedValue([catchAll, named]);

        await service.dispatch('sess-1', 'message.receipt', receipt);

        expect(outboxService.open).toHaveBeenCalledTimes(1);
        expect(outboxService.open).toHaveBeenCalledWith(expect.objectContaining({ webhookId: 'wh-named' }));
        expect((mockFetch.mock.calls as Array<[string]>).map(([url]) => url)).toEqual(['https://named.example/hook']);
      });

      it('does not gate events a wildcard covers', async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);

        await service.dispatch('sess-1', 'message.received', {});

        expect(repository.find).toHaveBeenCalledTimes(1);
        expect(fullRowLookups()).toHaveLength(1);
      });

      it('reads again after an invalidation', async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
        await service.dispatch('sess-1', 'message.receipt', receipt);
        expect(mockFetch).not.toHaveBeenCalled();

        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.receipt'] })]);
        service.invalidateOptInSubscriptions('sess-1');
        await service.dispatch('sess-1', 'message.receipt', receipt);

        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('reads again once the cached answer expires (a change made on another instance)', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
          (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
          await service.dispatch('sess-1', 'message.receipt', receipt);

          (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.receipt'] })]);
          now.mockReturnValue(1_000_000 + 4_999);
          await service.dispatch('sess-1', 'message.receipt', receipt);
          expect(mockFetch).not.toHaveBeenCalled();

          now.mockReturnValue(1_000_000 + 5_000);
          await service.dispatch('sess-1', 'message.receipt', receipt);
          expect(mockFetch).toHaveBeenCalledTimes(1);
        } finally {
          now.mockRestore();
        }
      });

      it('lets the event through on a failed lookup, without caching the failure', async () => {
        (repository.find as jest.Mock).mockRejectedValueOnce(new Error('db down'));
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.receipt'] })]);

        await service.dispatch('sess-1', 'message.receipt', receipt);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        await service.dispatch('sess-1', 'message.receipt', receipt);

        const gateLookups = (repository.find as jest.Mock).mock.calls.length - fullRowLookups().length;
        expect(gateLookups).toBe(2);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });
    });

    it('should skip dispatch when plugin cancels via hook', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);

      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: false, data: {} });

      await service.dispatch('sess-1', 'message.received', {});

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('dispatch (queued mode) — serialization safety', () => {
    it('catches an unserializable webhook:before payload instead of aborting the loop / rejecting', async () => {
      (service as unknown as { queueEnabled: boolean }).queueEnabled = true;
      // A plugin's webhook:before returns a payload JSON.stringify cannot serialize (BigInt). The
      // preflight size check serializes the hook result, so the throw lands in the preflight catch
      // and the payload is recorded as undelivered.
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: { payload: { x: 1n } } });
      const webhook = createMockWebhook({ secret: 'sek', events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);

      // Must NOT reject (the loop/dispatch promise stays settled); the throw is caught + logged.
      await expect(service.dispatch('sess-1', 'message.received', { ok: true })).resolves.toBeUndefined();

      expect(webhookQueue.add).not.toHaveBeenCalled(); // never enqueued the un-signable job
      expect(hookManager.execute).toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
    });
  });

  // ── shutdown drain ────────────────────────────────────────────────

  describe('shutdown drain', () => {
    const mockFetch = undiciFetch as jest.Mock;

    afterEach(() => mockFetch.mockReset());

    it('records parked deliveries on close and abandons a hung in-flight delivery within the drain bound', async () => {
      const hooks = [
        createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] }),
        createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] }),
        createMockWebhook({ id: 'wh-c', url: 'https://c.example/hook', events: ['message.received'] }),
      ];
      (repository.find as jest.Mock).mockResolvedValue(hooks);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.shutdownDrainMs') return 150;
        return def as T;
      });
      // One active slot, generous parked bound: B and C park behind the hanging A.
      (service as unknown as { dispatchLimiter: ConcurrencyLimiter }).dispatchLimiter = new ConcurrencyLimiter(1, 1000);

      let releaseActive: (value: unknown) => void = () => undefined;
      mockFetch.mockImplementation(() => new Promise(resolve => (releaseActive = resolve)));
      const loggerSpy = jest.spyOn((service as unknown as { logger: { error: jest.Mock } }).logger, 'error');

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));

      const start = Date.now();
      await service.onModuleDestroy();
      const elapsed = Date.now() - start;

      // Bounded: the hanging in-flight delivery did not stall teardown past the drain window.
      expect(elapsed).toBeLessThan(2000);
      // The two parked deliveries were rejected by the closing limiter and recorded as undelivered —
      // they never reached the receiver, so a dead-letter row is the honest record.
      expect(failureRepository.insert).toHaveBeenCalledTimes(2);
      const shutdownInserts = (failureRepository.insert as jest.Mock).mock.calls as Array<
        [{ webhookId: string; lastError: string }]
      >;
      const recorded = shutdownInserts.map(c => c[0]);
      expect(recorded.map(r => r.webhookId)).toEqual(expect.arrayContaining(['wh-b', 'wh-c']));
      for (const r of recorded) expect(r.lastError).toBe('ConcurrencyLimiter closed');
      // Their outbox rows are left pending: the POST never happened, so the next start's sweep is
      // the only thing that can still deliver those two events.
      expect(outboxService.close).not.toHaveBeenCalled();
      // The in-flight delivery was NOT falsely dead-lettered (the receiver may have it); it is
      // logged as abandoned so the loss is still operator-visible.
      expect(
        loggerSpy.mock.calls.some(c => {
          const meta = c[2] as { action?: string; webhookId?: string } | undefined;
          return meta?.action === 'webhook_delivery_abandoned_shutdown' && meta.webhookId === 'wh-a';
        }),
      ).toBe(true);

      releaseActive({ ok: true, status: 200 });
      await dispatchP;
      loggerSpy.mockRestore();
    });

    it('waits for the failure record of a delivery refused during shutdown before returning', async () => {
      const hooks = [
        createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] }),
        createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] }),
      ];
      (repository.find as jest.Mock).mockResolvedValue(hooks);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.shutdownDrainMs') return 2000;
        return def as T;
      });
      (service as unknown as { dispatchLimiter: ConcurrencyLimiter }).dispatchLimiter = new ConcurrencyLimiter(1, 1000);

      let releaseActive: (value: unknown) => void = () => undefined;
      mockFetch.mockImplementation(() => new Promise(resolve => (releaseActive = resolve)));
      // The failure record of the refused delivery stays open until the test releases it.
      let releaseInsert: () => void = () => undefined;
      (failureRepository.insert as jest.Mock).mockImplementation(
        () => new Promise<void>(resolve => (releaseInsert = resolve)),
      );

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));

      let destroyed = false;
      const destroyP = service.onModuleDestroy().then(() => (destroyed = true));
      // The in-flight delivery finishes, so only the refused delivery's bookkeeping keeps the drain open.
      releaseActive({ ok: true, status: 200 });
      const recording = (): boolean => (failureRepository.insert as jest.Mock).mock.calls.length > 0;
      for (let i = 0; i < 40 && !destroyed && !recording(); i++) await new Promise(r => setTimeout(r, 10));
      await new Promise(r => setTimeout(r, 120));

      // A write outside the tracked bookkeeping would let teardown finish first, closing the database
      // under the failure record of a delivery the receiver never got.
      expect(recording()).toBe(true);
      expect(destroyed).toBe(false);

      releaseInsert();
      await destroyP;
      await dispatchP;
      expect(destroyed).toBe(true);
      // The refused delivery keeps its pending outbox row, so the next start's sweep replays it.
      expect(outboxService.close).not.toHaveBeenCalledWith('wh-b', expect.anything(), expect.anything());
    });

    it('queued mode: parked enqueues drain to the queue on shutdown instead of dead-lettering', async () => {
      (service as unknown as { queueEnabled: boolean }).queueEnabled = true;
      const hooks = [
        createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', events: ['message.received'] }),
        createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', events: ['message.received'] }),
        createMockWebhook({ id: 'wh-c', url: 'https://c.example/hook', events: ['message.received'] }),
      ];
      (repository.find as jest.Mock).mockResolvedValue(hooks);
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.shutdownDrainMs') return 1000;
        return def as T;
      });
      // One active slot, generous parked bound: B and C park behind A, whose enqueue hangs.
      (service as unknown as { dispatchLimiter: ConcurrencyLimiter }).dispatchLimiter = new ConcurrencyLimiter(1, 1000);

      let releaseActive: (value: unknown) => void = () => undefined;
      let firstAdd = true;
      (webhookQueue.add as jest.Mock).mockImplementation(
        () =>
          new Promise(resolve => {
            if (firstAdd) {
              firstAdd = false;
              releaseActive = resolve;
            } else {
              resolve(undefined);
            }
          }),
      );

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      for (let i = 0; i < 20 && webhookQueue.add.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));

      // Shutdown starts while A holds the slot and B/C are parked. Queued mode must not close the
      // limiter: a parked task is just webhookQueue.add() — durable in Redis once it runs — and it
      // holds an activeCount slot via handoff, so the drain loop waits for the whole chain.
      const destroyP = service.onModuleDestroy();
      releaseActive(undefined);
      await destroyP;
      await dispatchP;

      // All three reached the queue; none was dead-lettered as webhook_dispatch_shutdown.
      expect(webhookQueue.add).toHaveBeenCalledTimes(3);
      expect(failureRepository.insert).not.toHaveBeenCalled();
    });

    it('skips direct HTTP fallback when queued enqueue fails after shutdown starts', async () => {
      (service as unknown as { queueEnabled: boolean }).queueEnabled = true;
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.shutdownDrainMs') return 1000;
        return def as T;
      });
      const errorSpy = jest.spyOn(
        (service as unknown as { logger: { error: (...args: unknown[]) => void } }).logger,
        'error',
      );
      let rejectAdd!: (err: Error) => void;
      webhookQueue.add.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectAdd = reject;
          }),
      );

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      for (let i = 0; i < 20 && webhookQueue.add.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));
      expect(outboxService.markQueued).toHaveBeenCalledTimes(1);

      const destroyP = service.onModuleDestroy();
      rejectAdd(new Error('Redis disconnected'));
      await destroyP;
      await dispatchP;

      const [, , opts] = webhookQueue.add.mock.calls[0] as [string, WebhookJobData, { jobId: string }];
      expect(mockFetch).not.toHaveBeenCalled();
      expect(outboxService.markPending).toHaveBeenCalledTimes(1);
      expect(outboxService.markPending).toHaveBeenCalledWith(
        webhook.id,
        expect.any(String),
        opts.jobId,
        'message.received',
      );
      expect(outboxService.close).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({ webhookId: webhook.id, attempts: 0 }),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ action: 'webhook_dispatch_shutdown', webhookId: webhook.id }),
      );
    });

    it('skips direct HTTP fallback if shutdown begins while the webhook:error hook runs', async () => {
      (service as unknown as { queueEnabled: boolean }).queueEnabled = true;
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.shutdownDrainMs') return 1000;
        return def as T;
      });
      webhookQueue.add.mockRejectedValueOnce(new Error('Redis disconnected'));

      let releaseErrorHook!: () => void;
      const errorHookGate = new Promise<void>(resolve => (releaseErrorHook = resolve));
      let enteredErrorHook!: () => void;
      const onErrorHook = new Promise<void>(resolve => (enteredErrorHook = resolve));
      (hookManager.execute as jest.Mock).mockImplementation(async (eventName: string, data: unknown) => {
        if (eventName === 'webhook:error') {
          enteredErrorHook();
          await errorHookGate;
        }
        return { continue: true, data };
      });

      const dispatchP = service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });
      await onErrorHook;

      const destroyP = service.onModuleDestroy();
      releaseErrorHook();
      await destroyP;
      await dispatchP;

      expect(mockFetch).not.toHaveBeenCalled();
      expect(outboxService.markPending).toHaveBeenCalledTimes(1);
      expect(outboxService.close).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({ webhookId: webhook.id, attempts: 0 }),
      );
    });

    it('records a dispatch that arrives after the limiter closed (no fetch, dead-letter row)', async () => {
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockImplementation((_event: string, data: unknown) =>
        Promise.resolve({ continue: true, data }),
      );

      await service.onModuleDestroy(); // nothing in flight → returns immediately
      await service.dispatch('sess-1', 'message.received', { from: 'x@c.us' });

      expect(mockFetch).not.toHaveBeenCalled();
      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({ webhookId: webhook.id, attempts: 0, lastError: 'ConcurrencyLimiter closed' }),
      );
    });
  });

  // ── dispatch (smart filters) ──────────────────────────────────────
  // The event still has to match `events[]`; filters then refine WHETHER it fires based
  // on the payload. A webhook with no filters behaves exactly as before (fires on match).

  describe('dispatch (smart filters)', () => {
    const mockFetch = undiciFetch as jest.Mock;

    beforeEach(() => {
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
    });

    afterEach(() => mockFetch.mockReset());

    const conds = (...conditions: WebhookFilters['conditions']): WebhookFilters => ({ conditions });

    // events:['*'] isolates the filter logic from event-name matching. Returns the number
    // of outbound HTTP deliveries the dispatch performed (1 = fired, 0 = filtered out).
    async function deliveries(
      filters: WebhookFilters | null,
      event: string,
      data: Record<string, unknown>,
    ): Promise<number> {
      mockFetch.mockClear();
      const webhook = createMockWebhook({ events: ['*'], filters });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      await service.dispatch('sess-1', event, data);
      return mockFetch.mock.calls.length;
    }

    // A condition names a field the event's payload does not carry — `sender` resolves from
    // author/from, and message.ack dispatches { id, messageId, status, ack }. The condition cannot
    // match, so the delivery is dropped. That is the filter working as specified; what was missing
    // was any way to find out it had happened.
    it('logs when a filter suppresses a subscribed webhook', async () => {
      const logger = (service as unknown as { logger: { debug: jest.Mock } }).logger;
      const spy = jest.spyOn(logger, 'debug');

      expect(
        await deliveries(conds({ field: 'sender', operator: 'is', value: ['111@c.us'] }), 'message.ack', {
          messageId: 'm1',
          status: 'read',
        }),
      ).toBe(0);

      const suppressed = spy.mock.calls.filter(c => String(c[0]).includes('suppressed a delivery'));
      expect(suppressed).toHaveLength(1);
      expect(suppressed[0][1]).toMatchObject({ event: 'message.ack', subscribed: 1, suppressed: 1 });
      // The payload's own fields are recorded, because the usual cause is a condition on a field
      // this event does not have — that list is the answer to "why did nothing fire?".
      expect((suppressed[0][1] as { payloadFields: string }).payloadFields).toBe('messageId,status');
      spy.mockRestore();
    });

    it('stays quiet when nothing is suppressed', async () => {
      const logger = (service as unknown as { logger: { debug: jest.Mock } }).logger;
      const spy = jest.spyOn(logger, 'debug');

      expect(
        await deliveries(conds({ field: 'sender', operator: 'is', value: ['111@c.us'] }), 'message.received', {
          from: '111@c.us',
        }),
      ).toBe(1);

      expect(spy.mock.calls.filter(c => String(c[0]).includes('suppressed a delivery'))).toHaveLength(0);
      spy.mockRestore();
    });

    it('fires with no filters (additive: zero-config behaviour is unchanged)', async () => {
      expect(await deliveries(null, 'message.received', { from: '111@c.us' })).toBe(1);
      expect(await deliveries(conds(), 'message.received', { from: '111@c.us' })).toBe(1);
    });

    it('sender "is": fires on a match, filters out a mismatch', async () => {
      const f = conds({ field: 'sender', operator: 'is', value: ['111@c.us'] });
      expect(await deliveries(f, 'message.received', { from: '111@c.us' })).toBe(1);
      expect(await deliveries(f, 'message.received', { from: '222@c.us' })).toBe(0);
    });

    it('sender "isNot": filters out the named sender, fires for everyone else', async () => {
      const f = conds({ field: 'sender', operator: 'isNot', value: ['spammer@c.us'] });
      expect(await deliveries(f, 'message.received', { from: 'spammer@c.us' })).toBe(0);
      expect(await deliveries(f, 'message.received', { from: 'friend@c.us' })).toBe(1);
    });

    it('resolves sender to the group participant (author), not the group JID', async () => {
      const f = conds({ field: 'sender', operator: 'is', value: ['part@c.us'] });
      const data = { from: '120@g.us', author: 'part@c.us', isGroup: true };
      expect(await deliveries(f, 'message.received', data)).toBe(1);
    });

    it('ANDs multiple conditions (all must match)', async () => {
      const f = conds(
        { field: 'sender', operator: 'is', value: ['boss@c.us'] },
        { field: 'body', operator: 'contains', value: 'invoice' },
      );
      expect(await deliveries(f, 'message.received', { from: 'boss@c.us', body: 'the invoice is ready' })).toBe(1);
      expect(await deliveries(f, 'message.received', { from: 'boss@c.us', body: 'lunch?' })).toBe(0);
      expect(await deliveries(f, 'message.received', { from: 'other@c.us', body: 'invoice' })).toBe(0);
    });

    it('body "contains" is case-insensitive by default and respects caseSensitive', async () => {
      const ci = conds({ field: 'body', operator: 'contains', value: 'ping' });
      expect(await deliveries(ci, 'message.received', { body: 'PING me' })).toBe(1);
      const cs = conds({ field: 'body', operator: 'contains', value: 'ping', caseSensitive: true });
      expect(await deliveries(cs, 'message.received', { body: 'PING me' })).toBe(0);
    });

    it('body "equals" fires only on an exact match', async () => {
      const f = conds({ field: 'body', operator: 'equals', value: 'order 42' });
      expect(await deliveries(f, 'message.received', { body: 'order 42' })).toBe(1);
      expect(await deliveries(f, 'message.received', { body: 'order 4242' })).toBe(0);
    });

    it('type "is" matches one of the listed message types', async () => {
      const f = conds({ field: 'type', operator: 'is', value: ['image', 'video'] });
      expect(await deliveries(f, 'message.received', { type: 'image' })).toBe(1);
      expect(await deliveries(f, 'message.received', { type: 'text' })).toBe(0);
    });

    it('boolean fields: fromMe and hasMedia', async () => {
      const fromMe = conds({ field: 'fromMe', operator: 'is', value: true });
      expect(await deliveries(fromMe, 'message.received', { fromMe: true })).toBe(1);
      expect(await deliveries(fromMe, 'message.received', { fromMe: false })).toBe(0);

      const hasMedia = conds({ field: 'hasMedia', operator: 'is', value: true });
      expect(await deliveries(hasMedia, 'message.received', { media: { mimetype: 'image/png' } })).toBe(1);
      expect(await deliveries(hasMedia, 'message.received', { body: 'just text' })).toBe(0);
    });

    it('filters message.edited through a wildcard subscription using its normalized message fields', async () => {
      const f = conds(
        { field: 'sender', operator: 'is', value: ['part@c.us'] },
        { field: 'body', operator: 'contains', value: 'invoice' },
        { field: 'type', operator: 'is', value: ['image'] },
        { field: 'hasMedia', operator: 'is', value: true },
      );
      const data = {
        from: '120@g.us',
        author: 'part@c.us',
        body: 'Updated invoice',
        type: 'image',
        hasMedia: true,
      };

      expect(await deliveries(f, 'message.edited', data)).toBe(1);
      expect(await deliveries(f, 'message.edited', { ...data, body: 'lunch?', hasMedia: false })).toBe(0);
    });

    it('mentions: fires when the message mentions one of the listed JIDs', async () => {
      const f = conds({ field: 'mentions', operator: 'is', value: ['boss@c.us'] });
      expect(await deliveries(f, 'message.received', { mentionedIds: ['boss@c.us', 'x@c.us'] })).toBe(1);
      expect(await deliveries(f, 'message.received', { mentionedIds: ['x@c.us'] })).toBe(0);
    });

    it('skips message-only conditions on a non-message event (so it still fires)', async () => {
      // A webhook subscribed to '*' with message filters must not suppress non-message events.
      const f = conds({ field: 'sender', operator: 'is', value: ['nobody@c.us'] });
      expect(await deliveries(f, 'session.status', { status: 'connected' })).toBe(1);
      expect(await deliveries(f, 'message.received', { from: 'someone@c.us' })).toBe(0);
    });

    it('resolves a lid sender to its phone via the table, so a phone filter fires (else a silent miss)', async () => {
      const f = conds({ field: 'sender', operator: 'is', value: ['628999'] });
      const data = { from: '120@g.us', author: '111@lid', isGroup: true };

      // No mapping yet -> the lid author never matches the phone filter.
      lidStore.getCached.mockReturnValue(null);
      expect(await deliveries(f, 'message.received', data)).toBe(0);

      // Table maps lid 111 -> 628999 -> the same message now fires.
      lidStore.getCached.mockImplementation((lid: string) => (lid === '111' ? '628999' : null));
      expect(await deliveries(f, 'message.received', data)).toBe(1);
    });

    it('skips only the webhook whose stored events or filters are malformed', async () => {
      mockFetch.mockClear();
      const healthy = createMockWebhook({ id: 'wh-ok', events: ['*'] });
      const badEvents = createMockWebhook({ id: 'wh-bad-events', events: {} as unknown as string[] });
      const badFilters = createMockWebhook({
        id: 'wh-bad-filters',
        events: ['*'],
        filters: { conditions: [null] } as unknown as WebhookFilters,
      });
      (repository.find as jest.Mock).mockResolvedValue([badEvents, badFilters, healthy]);

      await expect(service.dispatch('sess-1', 'message.received', { from: '111@c.us' })).resolves.toBeUndefined();

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['conditions is a string', { conditions: 'x' }],
      ['conditions is an object', { conditions: {} }],
      ['filters is an array', [{ field: 'from', operator: 'is', value: ['x'] }]],
      ['filters is a string', 'x'],
    ])('skips a webhook whose stored %s instead of delivering unfiltered', async (_label, filters) => {
      mockFetch.mockClear();
      const healthy = createMockWebhook({ id: 'wh-ok', events: ['*'] });
      const badFilters = createMockWebhook({
        id: 'wh-bad-conditions',
        events: ['*'],
        filters: filters as unknown as WebhookFilters,
      });
      (repository.find as jest.Mock).mockResolvedValue([badFilters, healthy]);

      await service.dispatch('sess-1', 'message.received', { from: '111@c.us' });

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an empty object', {}],
      ['an empty conditions array', { conditions: [] }],
    ])('still delivers to a webhook whose stored filters is %s', async (_label, filters) => {
      mockFetch.mockClear();
      const webhook = createMockWebhook({ id: 'wh-empty', events: ['*'], filters: filters as WebhookFilters });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);

      await service.dispatch('sess-1', 'message.received', { from: '111@c.us' });

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  // ── custom-header sanitization ───────────────────────────────

  describe('custom header merge', () => {
    it('drops reserved custom headers so the system headers always win', async () => {
      const webhook = createMockWebhook({
        events: ['message.received'],
        headers: { 'X-OpenWA-Event': 'forged', 'Content-Type': 'text/plain', 'X-Custom': 'ok' },
      });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      const captured: Record<string, string> = {};
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockImplementation((_url: string, opts: RequestInit) => {
        Object.assign(captured, opts.headers as Record<string, string>);
        return Promise.resolve({ ok: true, status: 200 });
      });

      const payload: WebhookPayload = {
        event: 'message.received',
        data: {},
        timestamp: '',
        sessionId: 'sess-1',
        idempotencyKey: 'k',
        deliveryId: 'd',
      };
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: { sessionId: 'sess-1', event: 'message.received', payload },
      });

      await service.dispatch('sess-1', 'message.received', {});

      expect(captured['X-OpenWA-Event']).toBe('message.received'); // system value, not 'forged'
      expect(captured['Content-Type']).toBe('application/json');
      expect(captured['X-Custom']).toBe('ok'); // legitimate custom header preserved
      mockFetch.mockReset();
    });
  });

  // ── redirect refusal ─────────────────────────────────────────

  describe('dispatch — redirect refusal', () => {
    const mockFetch = undiciFetch as jest.Mock;
    const origProtect = process.env.WEBHOOK_SSRF_PROTECT;

    beforeEach(() => {
      process.env.WEBHOOK_SSRF_PROTECT = 'true';
    });

    afterEach(() => {
      mockFetch.mockReset();
      if (origProtect === undefined) delete process.env.WEBHOOK_SSRF_PROTECT;
      else process.env.WEBHOOK_SSRF_PROTECT = origProtect;
    });

    it('does NOT follow a redirect and treats it as a delivery failure when protection is on', async () => {
      // Public literal IP → assertSafeFetchUrl passes with no DNS lookup; retryCount:1 → no retry loop.
      const webhook = createMockWebhook({
        url: 'https://8.8.8.8/webhook',
        events: ['message.received'],
        retryCount: 1,
      });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      // Simulate undici's redirect:'manual' result — an opaque redirect, never followed.
      mockFetch.mockResolvedValue({ ok: false, status: 0, type: 'opaqueredirect' });

      const payload: WebhookPayload = {
        event: 'message.received',
        timestamp: '',
        sessionId: 'sess-1',
        idempotencyKey: 'k',
        deliveryId: 'd',
        data: {},
      };
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: { sessionId: 'sess-1', event: 'message.received', payload },
      });

      await service.dispatch('sess-1', 'message.received', {});

      // fetch was issued with redirect:'manual' and the redirect was NOT followed (no success path)
      expect(mockFetch).toHaveBeenCalledWith(
        'https://8.8.8.8/webhook',
        expect.objectContaining({ redirect: 'manual' }),
      );
      expect(repository.update).not.toHaveBeenCalled(); // lastTriggeredAt never set → delivery failed
      expect(hookManager.execute).toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
    });
  });

  // ── generateSignature (via dispatch) ──────────────────────────────

  describe('generateSignature', () => {
    it('should produce valid HMAC-SHA256 signature', async () => {
      const webhook = createMockWebhook({
        events: ['message.received'],
        secret: 'test-secret-123',
      });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      const capturedHeaders: Record<string, string> = {};
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockImplementation((_url: string, opts: RequestInit) => {
        Object.assign(capturedHeaders, opts.headers as Record<string, string>);
        return Promise.resolve({ ok: true, status: 200 });
      });

      const sigPayload: WebhookPayload = {
        event: 'message.received',
        data: {},
        timestamp: '',
        sessionId: 'sess-1',
        idempotencyKey: 'k',
        deliveryId: 'd',
      };
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: {
          sessionId: 'sess-1',
          event: 'message.received',
          payload: sigPayload,
        },
      });

      await service.dispatch('sess-1', 'message.received', {});

      // Verify signature format
      expect(capturedHeaders['X-OpenWA-Signature']).toMatch(/^sha256=[a-f0-9]{64}$/);

      // Verify signature correctness against the ACTUAL delivered body. The body now carries the
      // server-canonical idempotency/delivery ids (re-asserted over the plugin's 'k'/'d'), so the
      // signature is checked against what the receiver actually gets — the real verification contract.
      const sentBody = (mockFetch.mock.calls[0] as [unknown, { body: string }])[1].body;
      const expected = `sha256=${crypto.createHmac('sha256', 'test-secret-123').update(sentBody).digest('hex')}`;
      expect(capturedHeaders['X-OpenWA-Signature']).toBe(expected);

      mockFetch.mockReset();
    });
  });

  // ── dispatch (queue mode) ─────────────────────────────────────────

  describe('dispatch (queue mode)', () => {
    afterEach(() => (undiciFetch as jest.Mock).mockReset());

    const buildQueueService = async (
      configGet: (key: string, def?: unknown) => unknown,
    ): Promise<WebhookDeliveryService> => {
      const queueModule: TestingModule = await Test.createTestingModule({
        providers: [
          WebhookDeliveryService,
          { provide: getRepositoryToken(Webhook, 'data'), useValue: repository },
          { provide: getRepositoryToken(WebhookDeliveryFailure, 'data'), useValue: failureRepository },
          { provide: WebhookOutboxService, useValue: outboxService },
          { provide: WebhookOutboxService, useValue: outboxService },
          { provide: ConfigService, useValue: { get: jest.fn().mockImplementation(configGet) } },
          { provide: HookManager, useValue: hookManager },
          { provide: getQueueToken(QUEUE_NAMES.WEBHOOK), useValue: webhookQueue },
        ],
      }).compile();
      return queueModule.get<WebhookDeliveryService>(WebhookDeliveryService);
    };

    // A copy the journal restored for a queued delivery is read by that job only: once the job is gone, nothing will.
    it.each([
      ['no longer in Redis', () => Promise.resolve(null), true],
      ['finished', () => Promise.resolve({ getState: () => Promise.resolve('completed') }), true],
      ['given up on', () => Promise.resolve({ getState: () => Promise.resolve('failed') }), true],
      ['still waiting', () => Promise.resolve({ getState: () => Promise.resolve('delayed') }), false],
      ['unknown while Redis cannot answer', () => Promise.reject(new Error('connection is closed')), false],
    ] as const)('drops at start a restored copy whose job is %s: %s', async (_label, getJob, dropped) => {
      const restored = jest
        .fn()
        .mockReturnValue([{ webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', deliveryId: 'd' }]);
      const forget = jest.fn();
      Object.assign(outboxService, { queuedCopies: restored, forgetUnwritten: forget });
      webhookQueue.getJob = jest.fn(getJob as () => Promise<unknown>);
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );

      queueService.onApplicationBootstrap();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));

      expect(webhookQueue.getJob).toHaveBeenCalledWith('d');
      expect(forget.mock.calls).toStrictEqual(dropped ? [['wh-1', 'k', 'message.received']] : []);
      // The start set the timer that drops such copies every ten minutes, which would outlive the file.
      await queueService.onModuleDestroy();
    });

    // A worker of another node has no copy of a job this node queued with no outbox row: the job tells it instead.
    describe('what a job queued with no outbox row is told by the node that queued it', () => {
      let job: { data: Record<string, unknown>; getState: jest.Mock; updateData: jest.Mock };
      // The lease keys the node writes in Redis, which Redis expires itself.
      let redis: { set: jest.Mock; del: jest.Mock };
      const queueOn = (key: string, def?: unknown) => (key === 'queue.enabled' ? true : def);
      const leased = (): unknown[] => redis.set.mock.calls.map(([key, , options]) => [key, options] as unknown);
      const lease = ['bull:webhook:held:d', { PX: 60_000 }];
      const written = (): Array<Record<string, unknown>> =>
        job.updateData.mock.calls.map(([data]) => data as Record<string, unknown>);
      const listener = (): ((id: string, data: unknown, lost?: 'kept' | 'taken') => void) =>
        (
          outboxService.onQueuedCopyChanged.mock.calls as Array<
            [(id: string, data: unknown, lost?: 'kept' | 'taken') => void]
          >
        )[0][0];

      beforeEach(() => {
        job = {
          data: { webhookId: 'wh-1', unwritten: { id: 'M-1' } },
          getState: jest.fn().mockResolvedValue('delayed'),
          updateData: jest.fn().mockImplementation((data: Record<string, unknown>) => {
            job.data = data;
            return Promise.resolve();
          }),
        };
        webhookQueue.getJob = jest.fn().mockResolvedValue(job);
        redis = { set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
        Object.assign(webhookQueue, {
          toKey: (type: string) => `bull:webhook:${type}`,
          getBackend: () => ({ client: Promise.resolve(redis) }),
        });
        outboxService.queuedCopiesOf.mockReturnValue([['d', false]]);
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      });

      afterEach(() => jest.useRealTimers());

      it('writes the copy as a change left it, and again at the next renewal when Redis did not answer', async () => {
        const service = await buildQueueService(queueOn);
        const changed = listener();
        webhookQueue.getJob.mockRejectedValueOnce(new Error('connection is closed'));

        changed('d', null);
        await jest.advanceTimersByTimeAsync(0);
        expect(job.updateData).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(20_000);

        expect(written()).toEqual([expect.objectContaining({ unwritten: { id: 'M-1' }, unwrittenChange: null })]);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(job.updateData).toHaveBeenCalledTimes(1);
        await service.onModuleDestroy();
      });

      it('writes that a bound dropped the copy, then that a change of its message came after', async () => {
        const service = await buildQueueService(queueOn);
        const changed = listener();

        changed('d', null, 'kept');
        await jest.advanceTimersByTimeAsync(0);
        changed('d', null, 'taken');
        await jest.advanceTimersByTimeAsync(0);

        expect(written()).toEqual([
          expect.objectContaining({ unwritten: { id: 'M-1' }, unwrittenLost: 'kept' }),
          expect.objectContaining({ unwrittenLost: 'taken' }),
        ]);
        expect(written()[1]).not.toHaveProperty('unwrittenChange');
        await service.onModuleDestroy();
      });

      it('does not lose a concurrent revoke that arrives while an earlier updateData is in flight', async () => {
        const service = await buildQueueService(queueOn);
        const changed = listener();
        let resolveFirst!: () => void;
        job.updateData.mockImplementationOnce((next: Record<string, unknown>) => {
          job.data = next;
          return new Promise<void>(resolve => {
            resolveFirst = resolve;
          });
        });

        changed('d', { id: 'M-1', body: 'edited-1' });
        await jest.advanceTimersByTimeAsync(0);
        // Revoke arrives while the first updateData call is still pending in Redis.
        changed('d', null);
        resolveFirst();
        await jest.advanceTimersByTimeAsync(0);

        expect(written()).toEqual([
          expect.objectContaining({ unwrittenChange: { id: 'M-1', body: 'edited-1' } }),
          expect.objectContaining({ unwrittenChange: null }),
        ]);
        await service.onModuleDestroy();
      });

      it('does not drop a mark scheduled in the microtask immediately after writeJobMarks finishes a pass', async () => {
        const service = await buildQueueService(queueOn);
        const changed = listener();
        const internals = service as unknown as {
          writeJobMarks: () => Promise<void>;
          markingJobs?: Promise<void>;
        };

        // First mark completes a write pass; immediately in its .then() microtask, schedule a second mark.
        // Without clearing markingJobs inside the async IIFE finally block, this microtask would see
        // markingJobs still defined and set markJobsAgain on a loop that already exited.
        changed('d', { id: 'M-1', body: 'first' });
        const firstPass = internals.markingJobs;
        expect(firstPass).toBeDefined();
        let secondScheduled = false;
        void firstPass!.then(() => {
          secondScheduled = true;
          changed('d', null);
        });
        await jest.advanceTimersByTimeAsync(0);

        expect(secondScheduled).toBe(true);
        expect(written()).toEqual([
          expect.objectContaining({ unwrittenChange: { id: 'M-1', body: 'first' } }),
          expect.objectContaining({ unwrittenChange: null }),
        ]);

        // Synchronous exit on an empty map leaves markingJobs cleared so later passes still start.
        await expect(internals.writeJobMarks()).resolves.toBeUndefined();
        expect(internals.markingJobs).toBeUndefined();
        await service.onModuleDestroy();
      });

      it('holds the job while a change of the message is kept, renewing the lease, and lets it go after', async () => {
        const service = await buildQueueService(queueOn);

        service.holdMessage('sess-1', 'M-1', 'revoke');
        await jest.advanceTimersByTimeAsync(0);
        expect(leased()).toEqual([lease]);
        await jest.advanceTimersByTimeAsync(20_000);
        expect(leased()).toEqual([lease, lease]);
        // The job's own data holds no hold: a worker asks Redis for the lease.
        expect(job.updateData).not.toHaveBeenCalled();

        service.holdMessage('sess-1', 'M-1', false);
        await jest.advanceTimersByTimeAsync(0);
        expect(redis.del).toHaveBeenCalledWith('bull:webhook:held:d');
        await jest.advanceTimersByTimeAsync(60_000);
        expect(leased()).toHaveLength(2);
        expect(redis.del).toHaveBeenCalledTimes(1);
        await service.onModuleDestroy();
      });

      it('writes nothing into a job that is gone or already settled', async () => {
        const service = await buildQueueService(queueOn);
        const changed = listener();

        job.getState.mockResolvedValueOnce('completed');
        changed('d', null);
        await jest.advanceTimersByTimeAsync(0);
        webhookQueue.getJob.mockResolvedValueOnce(null);
        service.holdMessage('sess-1', 'M-1', 'revoke');
        await jest.advanceTimersByTimeAsync(40_000);

        expect(job.updateData).not.toHaveBeenCalled();
        expect(redis.set).not.toHaveBeenCalled();
        expect(redis.del).toHaveBeenCalledWith('bull:webhook:held:d');
        await service.onModuleDestroy();
      });

      it('lets the hold go by the message, though this node dropped the copy since', async () => {
        const service = await buildQueueService(queueOn);
        service.holdMessage('sess-1', 'M-1', 'revoke');
        await jest.advanceTimersByTimeAsync(0);
        outboxService.queuedCopiesOf.mockReturnValue([]);

        service.holdMessage('sess-1', 'M-1', false);
        await jest.advanceTimersByTimeAsync(0);

        expect(redis.del).toHaveBeenCalledWith('bull:webhook:held:d');
        await jest.advanceTimersByTimeAsync(60_000);
        expect(leased()).toEqual([lease]);
        await service.onModuleDestroy();
      });

      it('lets the hold go by the other id of a message whose chat moved to the lid', async () => {
        const service = await buildQueueService(queueOn);
        service.holdMessage('sess-1', 'true_628111@c.us_3EB0', 'revoke');
        await jest.advanceTimersByTimeAsync(0);
        expect(leased()).toEqual([lease]);
        outboxService.queuedCopiesOf.mockReturnValue([]);

        service.holdMessage('sess-1', 'true_999555@lid_3EB0', false);
        await jest.advanceTimersByTimeAsync(0);

        expect(redis.del).toHaveBeenCalledWith('bull:webhook:held:d');
        await service.onModuleDestroy();
      });

      it("holds an edit event's job only while a revoke of the message is kept, as this node's own hold does", async () => {
        outboxService.queuedCopiesOf.mockReturnValue([['e', true]]);
        const service = await buildQueueService(queueOn);

        service.holdMessage('sess-1', 'M-1', 'copies');
        await jest.advanceTimersByTimeAsync(0);
        expect(redis.set).not.toHaveBeenCalled();
        service.holdMessage('sess-1', 'M-1', 'revoke');
        await jest.advanceTimersByTimeAsync(0);

        expect(leased()).toEqual([['bull:webhook:held:e', { PX: 60_000 }]]);
        await service.onModuleDestroy();
      });

      it('writes nothing more for a hold that did not change, until its renewal', async () => {
        const service = await buildQueueService(queueOn);

        service.holdMessage('sess-1', 'M-1', 'revoke');
        service.holdMessage('sess-1', 'M-1', 'revoke');
        service.holdMessage('sess-1', 'M-1', 'copies');
        await jest.advanceTimersByTimeAsync(0);

        expect(leased()).toEqual([lease]);
        await service.onModuleDestroy();
      });

      it('holds a job at once when it is queued while a change of its message is kept', async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
        (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
        outboxService.hasUnwritten.mockReturnValue(true);
        outboxService.queuedUnwritten.mockReturnValue({ sessionId: 'sess-1', messageId: 'M-1' });
        outboxService.messageHold.mockReturnValue('copies');
        const service = await buildQueueService(queueOn);

        await service.dispatch('sess-1', 'message.received', { id: 'M-1', chatId: '628111@c.us', body: 'hi' });
        await jest.advanceTimersByTimeAsync(0);

        expect(outboxService.messageHold).toHaveBeenCalledWith('sess-1', 'M-1');
        expect(leased()).toEqual([lease]);
        await service.onModuleDestroy();
      });

      it('writes again at start what a change left of a copy the journal restored', async () => {
        Object.assign(outboxService, {
          queuedCopies: jest.fn().mockReturnValue([
            { webhookId: 'wh-1', idempotencyKey: 'k', deliveryId: 'd', change: null },
            { webhookId: 'wh-1', idempotencyKey: 'k2', deliveryId: 'untouched' },
            { webhookId: 'wh-1', idempotencyKey: 'k3', deliveryId: 'dropped', lost: 'kept' },
          ]),
        });
        const service = await buildQueueService(queueOn);

        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(0);

        // One write for the copy a change reached, one for the copy a bound dropped; the other job is only checked.
        expect(written()).toEqual([
          expect.objectContaining({ unwrittenChange: null }),
          expect.objectContaining({ unwrittenLost: 'kept' }),
        ]);
        expect(webhookQueue.getJob).toHaveBeenCalledWith('dropped');
        await service.onModuleDestroy();
      });

      it('lets go of a job that failed for good, or that went between its read and its write', async () => {
        const service = await buildQueueService(queueOn);
        const changed = listener();
        job.getState.mockResolvedValueOnce('failed');
        changed('d', null);
        await jest.advanceTimersByTimeAsync(0);
        job.updateData.mockRejectedValueOnce(new Error('Missing key for job d. updateData'));
        changed('d', null);
        await jest.advanceTimersByTimeAsync(0);

        expect(job.updateData).toHaveBeenCalledTimes(1);
        await service.onModuleDestroy();
      });

      it('logs the writes Redis keeps refusing at most once a minute, with their count', async () => {
        const service = await buildQueueService(queueOn);
        const warn = jest
          .spyOn((service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn')
          .mockImplementation(() => undefined);
        webhookQueue.getJob.mockRejectedValue(new Error('connection is closed'));

        listener()('d', null);
        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(20_000);
        await jest.advanceTimersByTimeAsync(40_000);

        const logged = warn.mock.calls.filter(
          call => (call[1] as { action?: string } | undefined)?.action === 'webhook_job_mark_failed',
        );
        // The first, then the three since, a minute on.
        expect(logged.map(call => (call[1] as { failures: number }).failures)).toEqual([1, 3]);
        warn.mockRestore();
        await service.onModuleDestroy();
      });

      it('leaves the jobs alone with the queue off', async () => {
        const service = await buildQueueService(() => undefined);

        service.holdMessage('sess-1', 'M-1', 'revoke');
        await jest.advanceTimersByTimeAsync(20_000);

        expect(outboxService.onQueuedCopyChanged).not.toHaveBeenCalled();
        expect(webhookQueue.getJob).not.toHaveBeenCalled();
        await service.onModuleDestroy();
      });
    });

    it('drops, at a later check, a copy whose queued job Redis lost while the process runs', async () => {
      const queued = jest.fn().mockReturnValue([]);
      const forget = jest.fn();
      Object.assign(outboxService, { queuedCopies: queued, forgetUnwritten: forget });
      webhookQueue.getJob = jest.fn(() => Promise.resolve(null));
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      jest.useFakeTimers();
      try {
        queueService.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(0);
        expect(forget).not.toHaveBeenCalled();
        queued.mockReturnValue([
          { webhookId: 'wh-1', idempotencyKey: 'k', event: 'message.received', deliveryId: 'd' },
        ]);

        await jest.advanceTimersByTimeAsync(10 * 60 * 1000);

        expect(forget).toHaveBeenCalledWith('wh-1', 'k', 'message.received');
        await queueService.onModuleDestroy();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('enqueues a small, media-shed job when the event carries over-threshold media', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        if (key === 'webhook.mediaInlineMaxBytes') return 1024;
        return def;
      });
      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      const base64 = Buffer.alloc(2048, 5).toString('base64'); // 2048 decoded bytes > 1024 cap
      await queueService.dispatch('sess-1', 'message.received', {
        from: 'x@c.us',
        media: { mimetype: 'image/jpeg', data: base64 },
      });

      expect(webhookQueue.add).toHaveBeenCalledTimes(1);
      const addCalls = (webhookQueue.add as jest.Mock).mock.calls as Array<[string, WebhookJobData]>;
      const jobData = addCalls[0][1];
      // The blob is shed BEFORE enqueue: a failed job retains only the marker in Redis, and the
      // bounded removeOnFail window (WEBHOOK_QUEUE_JOB_OPTIONS) keeps count × bytes bounded.
      expect((jobData.payload.data as { media: Record<string, unknown> }).media).toEqual({
        mimetype: 'image/jpeg',
        omitted: true,
        sizeBytes: 2048,
      });
      expect(JSON.stringify(jobData).length).toBeLessThan(2048);
    });

    it('enqueues an opt-in event only for the webhook that names it, not for a catch-all one', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      const catchAll = createMockWebhook({ id: 'wh-all', events: ['*'] });
      const named = createMockWebhook({ id: 'wh-named', events: ['message.receipt'] });
      (repository.find as jest.Mock).mockResolvedValue([catchAll, named]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await queueService.dispatch('sess-1', 'message.receipt', { id: 'OUT1', participant: '628222@c.us' });

      expect(outboxService.open).toHaveBeenCalledTimes(1);
      expect(outboxService.open).toHaveBeenCalledWith(expect.objectContaining({ webhookId: 'wh-named' }));
      expect(webhookQueue.add).toHaveBeenCalledTimes(1);
      expect(webhookQueue.add).toHaveBeenCalledWith('webhook-wh-named', expect.anything(), expect.anything());
    });

    // One flush of receipts from a session, with the default dispatch settings: 500 are all enqueued, and of 2000
    // the 4 that run and the 750 that wait are, the others being dropped and counted.
    it.each([
      [500, 500],
      [2000, 754],
    ])(
      'enqueues %i receipts of one session in a tick as %i jobs, and counts the rest as dropped',
      async (size, queued) => {
        const queueService = await buildQueueService((key: string, def?: unknown) =>
          key === 'queue.enabled' ? true : def,
        );
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.receipt'] })]);
        (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
        const dropsBefore = getWebhookDeliveryFailuresTotal();

        await Promise.all(
          Array.from({ length: size }, (_, i) =>
            queueService.dispatch('sess-1', 'message.receipt', {
              id: 'OUT1',
              participant: `${i}@c.us`,
              status: 'read',
            }),
          ),
        );

        expect(webhookQueue.add).toHaveBeenCalledTimes(queued);
        expect(outboxService.open).toHaveBeenCalledTimes(queued);
        expect(insertedFailures).toEqual([]);
        expect(getWebhookDeliveryFailuresTotal() - dropsBefore).toBe(size - queued);
      },
    );

    it('uses one direct POST for operator redrive even with the queue enabled', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      const webhook = createMockWebhook({ retryCount: 4 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      (undiciFetch as unknown as jest.Mock).mockRejectedValue(new Error('receiver down'));
      for (let i = 0; i < 2; i++) {
        await expect(
          queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {}, { singleAttempt: true }),
        ).resolves.toBe('failed');
      }
      expect(webhookQueue.add).not.toHaveBeenCalled();
      expect(undiciFetch as unknown as jest.Mock).toHaveBeenCalledTimes(2);
    });

    describe("the hash of what a message delivery's outbox row holds", () => {
      const message = { id: 'M-1', chatId: '628111@c.us', fromMe: false, type: 'text', body: 'first text' };
      const edited = { ...message, body: 'edited text', edited: true };
      const queuedJob = (): WebhookJobData =>
        ((webhookQueue.add as jest.Mock).mock.calls as Array<[string, WebhookJobData]>)[0][1];
      const queueService = (): Promise<WebhookDeliveryService> =>
        buildQueueService((key: string, def?: unknown) => (key === 'queue.enabled' ? true : def));
      const outbox = (): Record<string, jest.Mock> => outboxService as unknown as Record<string, jest.Mock>;

      beforeEach(() => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
        (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      });

      it('goes with the job, taken from the data the dispatch wrote to the row', async () => {
        await (await queueService()).dispatch('sess-1', 'message.received', message);

        expect(queuedJob().baseHash).toBe(dataHash(message));
      });

      it("carries the message an edit event names before a hook rewrites the body's messageId", async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.edited'] })]);
        (hookManager.execute as jest.Mock).mockImplementation((name: string, data: { payload: WebhookPayload }) =>
          Promise.resolve(
            name === 'webhook:before'
              ? { continue: true, data: { ...data, payload: { ...data.payload, data: { messageId: 'renamed' } } } }
              : { continue: true, data: {} },
          ),
        );

        await (await queueService()).dispatch('sess-1', 'message.edited', { messageId: 'M-1', body: 'edited text' });

        expect(queuedJob().payload.data).toEqual({ messageId: 'renamed' });
        expect(queuedJob().messageId).toBe('M-1');
      });

      it.each([
        ['a message delivery', 'message.received', message, true],
        ['an edit event', 'message.edited', { messageId: 'M-1', chatId: '628111@c.us', body: 'edited text' }, true],
        ['another event', 'group.join', { groupId: '1203@g.us' }, false],
      ] as const)(
        'carries the pre-hook data of %s whose outbox row could not be written: %s',
        async (_label, event, data, carried) => {
          (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: [event] })]);
          outboxService.hasUnwritten.mockReturnValue(true);

          await (await queueService()).dispatch('sess-1', event, data);

          expect(queuedJob().unwritten).toEqual(carried ? expect.objectContaining(data) : undefined);
        },
      );

      it('carries no pre-hook data when the outbox row was written', async () => {
        await (await queueService()).dispatch('sess-1', 'message.received', message);

        expect(queuedJob().unwritten).toBeUndefined();
      });

      it('is left out when the row under the key was opened by another dispatch', async () => {
        outbox().openBatch = jest.fn().mockResolvedValue([]);

        await (await queueService()).dispatch('sess-1', 'message.received', message);

        expect(queuedJob().baseHash).toBeUndefined();
      });

      it.each([
        ['the older data when the rewrite of the committed row fails', false, message],
        ['the new data once the rewrite of the committed row lands', true, edited],
      ])('names %s', async (_label, rewritten, held) => {
        outbox().updatePendingPayload = jest.fn().mockResolvedValue(rewritten);
        const service = await queueService();
        const committed = await service.prepareDeliveries('sess-1', 'message.received', message);

        await service.dispatchPrepared(
          await service.reconcilePrepared(committed, 'sess-1', 'message.received', edited),
        );

        expect(queuedJob().payload.data).toMatchObject({ body: 'edited text' });
        expect(queuedJob().baseHash).toBe(dataHash(held));
      });

      it('is left out for a committed row this commit did not open, which the reconcile leaves as it was', async () => {
        outbox().updatePendingPayload = jest.fn().mockResolvedValue(true);
        const service = await queueService();
        const committed = await service.prepareDeliveries('sess-1', 'message.received', message);

        await service.dispatchPrepared(
          await service.reconcilePrepared(committed, 'sess-1', 'message.received', edited, []),
        );

        expect(outbox().updatePendingPayload).not.toHaveBeenCalled();
        expect(queuedJob().baseHash).toBeUndefined();
      });
    });

    it('still enqueues a reconciler replay when the queue is enabled', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 4 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await expect(
        queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {}, { oneDirectAttempt: true }),
      ).resolves.toBe('enqueued');

      expect(webhookQueue.add).toHaveBeenCalledTimes(1);
      expect(undiciFetch as unknown as jest.Mock).not.toHaveBeenCalled();
    });

    it('limits the direct fallback of a reconciler replay to one attempt when the enqueue fails', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 1;
        return def;
      });
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 4 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      (webhookQueue.add as jest.Mock).mockRejectedValueOnce(new Error('Redis unreachable'));
      (undiciFetch as unknown as jest.Mock).mockRejectedValue(new Error('receiver down'));

      await expect(
        queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {}, { oneDirectAttempt: true }),
      ).resolves.toBe('failed');

      expect(undiciFetch as unknown as jest.Mock).toHaveBeenCalledTimes(1);
    });

    it('keys the queue job by the delivery id, so a retried enqueue cannot double-deliver', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        return def;
      });
      (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await queueService.dispatch('sess-1', 'message.received', {});

      const [, jobData, opts] = (webhookQueue.add as jest.Mock).mock.calls[0] as [
        string,
        WebhookJobData,
        { jobId?: string },
      ];
      // BullMQ's dedupe boundary and the receiver's must key off the SAME identifier, or a job
      // that BullMQ accepts twice still looks like one delivery to the receiver (and vice versa).
      expect(opts.jobId).toBe(jobData.payload.deliveryId);
      // Custom headers may carry receiver credentials and the processor rebuilds every header from
      // the current row, so the job must not copy them into Redis.
      expect(jobData).not.toHaveProperty('headers');
      // Payload retention is off by default, so the job carries no second copy of the event.
      expect(jobData).not.toHaveProperty('replayData');
    });

    it('points the outbox row of a replay at the job it queued', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const webhook = createMockWebhook({ events: ['message.received'] });

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {})).resolves.toBe(
        'enqueued',
      );

      // A replay is queued under a new delivery id, and the sweep looks a queued row's job up by the id the
      // row holds: left on the old one it finds no job and enqueues the event again.
      const [, , opts] = (webhookQueue.add as jest.Mock).mock.calls[0] as [string, WebhookJobData, { jobId: string }];
      expect(outboxService.markQueued).toHaveBeenCalledTimes(1);
      expect(outboxService.markQueued).toHaveBeenCalledWith(webhook.id, 'stored-key', opts.jobId, 'message.received');
    });

    it('marks the outbox row queued after producerReady and before webhookQueue.add', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const webhook = createMockWebhook({ events: ['message.received'] });
      const steps: string[] = [];
      webhookQueue.waitUntilReady.mockImplementation(() => {
        steps.push('waitUntilReady');
        return Promise.resolve(undefined);
      });
      outboxService.markQueued.mockImplementation(() => {
        steps.push('markQueued');
        return Promise.resolve(undefined);
      });
      webhookQueue.add.mockImplementation(() => {
        steps.push('add');
        return Promise.resolve({});
      });

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {})).resolves.toBe(
        'enqueued',
      );

      expect(steps).toEqual(['waitUntilReady', 'markQueued', 'add']);
    });

    it('reverts the outbox row to pending via markPending when webhookQueue.add rejects after markQueued', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const webhook = createMockWebhook({ events: ['message.received'] });
      webhookQueue.add.mockRejectedValueOnce(new Error('Redis down'));
      (undiciFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200 });

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {})).resolves.toBe(
        'delivered',
      );

      const [, , opts] = webhookQueue.add.mock.calls[0] as [string, WebhookJobData, { jobId: string }];
      expect(outboxService.markQueued).toHaveBeenCalledTimes(1);
      expect(outboxService.markQueued).toHaveBeenCalledWith(webhook.id, 'stored-key', opts.jobId, 'message.received');
      expect(outboxService.markPending).toHaveBeenCalledTimes(1);
      expect(outboxService.markPending).toHaveBeenCalledWith(webhook.id, 'stored-key', opts.jobId, 'message.received');
    });

    it('does not call markQueued or markPending when producerReady rejects', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) =>
        key === 'queue.enabled' ? true : def,
      );
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const webhook = createMockWebhook({ events: ['message.received'] });
      webhookQueue.waitUntilReady.mockRejectedValueOnce(new Error('Redis connect failed'));
      (undiciFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200 });

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {})).resolves.toBe(
        'delivered',
      );

      expect(webhookQueue.add).not.toHaveBeenCalled();
      expect(outboxService.markQueued).not.toHaveBeenCalled();
      expect(outboxService.markPending).not.toHaveBeenCalled();
    });

    it('carries the pre-hook event data in the job only while payload retention is on', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.failurePayloadRetentionHours') return 72;
        return def;
      });
      (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await queueService.dispatch('sess-1', 'message.received', { from: 'x@c.us' });

      const [, jobData] = (webhookQueue.add as jest.Mock).mock.calls[0] as [string, WebhookJobData];
      expect(jobData.replayData).toEqual({ from: 'x@c.us' });
    });

    it('leaves the shed row of a replay in place when its job is queued', async () => {
      // The job resolves it: a delivery clears it and a terminal failure replaces it. Deleting it
      // here would leave no record if the job is then lost, or the add fails and falls back.
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        return def;
      });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({ webhookId: 'wh-1', idempotencyKey: 'stored-key', attempts: 0 });
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'] });

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'stored-key', {})).resolves.toBe(
        'enqueued',
      );

      expect(failureRepository.delete).not.toHaveBeenCalled();
      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'stored-key', attempts: 0 })]);
    });

    it('keeps the shed row while a replay whose queue add failed is still retrying directly', async () => {
      // The fallback runs the direct retry loop, which nothing drains at shutdown. The shed row is
      // replaced only when that loop files its own row, so a restart during it cannot lose the event.
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 1;
        return def;
      });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 0,
      });
      (webhookQueue.add as jest.Mock).mockRejectedValueOnce(new Error('Redis unreachable'));
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockReset();
      let release!: (v: unknown) => void;
      mockFetch.mockImplementation(() => new Promise(resolve => (release = resolve)));
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'], retryCount: 1 });

      const replay = queueService.redeliver(webhook, 'sess-1', 'message.received', 'shed-key', { from: 'x@c.us' });
      for (let i = 0; i < 20 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'shed-key', attempts: 0 })]);

      release({ ok: false, status: 503, statusText: 'Unavailable' });
      await replay;
      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'shed-key', attempts: 1 })]);
    });

    it('clears the failure rows of a replay that the fallback POST delivers after a failed queue add', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 1;
        return def;
      });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 0,
      });
      (webhookQueue.add as jest.Mock).mockRejectedValueOnce(new Error('Redis unreachable'));
      (undiciFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200 });
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'] });

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'shed-key', {})).resolves.toBe(
        'delivered',
      );

      expect(insertedFailures).toEqual([]);
    });

    it('does not touch failure rows when queueing a first dispatch', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        return def;
      });
      (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ events: ['message.received'] })]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await queueService.dispatch('sess-1', 'message.received', {});

      expect(webhookQueue.add).toHaveBeenCalledTimes(1);
      expect(failureRepository.delete).not.toHaveBeenCalled();
    });

    it('gives sibling webhooks distinct job ids, so one event fanning out is not collapsed into one job', async () => {
      const queueService = await buildQueueService((key: string, def?: unknown) => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        return def;
      });
      (repository.find as jest.Mock).mockResolvedValue([
        createMockWebhook({ id: 'wh-uuid-1', events: ['message.received'] }),
        createMockWebhook({ id: 'wh-uuid-2', events: ['message.received'], url: 'https://example.com/other' }),
      ]);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });

      await queueService.dispatch('sess-1', 'message.received', {});

      // Guards the invariant that makes jobId = deliveryId safe: deliveryId is minted per webhook
      // per dispatch. Were it ever hoisted to per-event, BullMQ would silently drop every
      // subscription after the first — a data-loss bug with no error anywhere.
      expect(webhookQueue.add).toHaveBeenCalledTimes(2);
      const jobIds = (webhookQueue.add as jest.Mock).mock.calls.map(
        (call: [string, WebhookJobData, { jobId?: string }]) => call[2].jobId,
      );
      expect(new Set(jobIds).size).toBe(2);
    });

    it('should add job to queue when queue is enabled', async () => {
      const queueService = await buildQueueService(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        return def as T;
      });

      const webhook = createMockWebhook({ events: ['message.received'] });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);

      const queuePayload: WebhookPayload = {
        event: 'message.received',
        data: {},
        timestamp: '',
        sessionId: 'sess-1',
        idempotencyKey: 'k',
        deliveryId: 'd',
      };
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: {
          sessionId: 'sess-1',
          event: 'message.received',
          payload: queuePayload,
        },
      });

      await queueService.dispatch('sess-1', 'message.received', {});

      expect(webhookQueue.add).toHaveBeenCalledWith(
        expect.stringContaining('webhook-'),
        expect.objectContaining({
          webhookId: 'wh-uuid-1',
          url: 'https://example.com/webhook',
          event: 'message.received',
        }),
        expect.objectContaining({
          attempts: 3,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          backoff: expect.objectContaining({ type: 'exponential' }),
        }),
      );
    });

    it('reports cancelled when the queue fallback finds the webhook gone before a retry', async () => {
      const queueService = await buildQueueService(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 10;
        return def as T;
      });
      const webhook = createMockWebhook({ retryCount: 2 });
      (repository.findOne as jest.Mock).mockResolvedValueOnce(webhook).mockResolvedValue(null);
      webhookQueue.add.mockRejectedValueOnce(new Error('redis down'));
      const mockFetch = undiciFetch as jest.Mock;
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      mockFetch.mockRejectedValue(new Error('receiver down'));

      await expect(queueService.redeliver(webhook, 'sess-1', 'message.received', 'k', {})).resolves.toBe('cancelled');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(failureRepository.insert).not.toHaveBeenCalled();
    });

    it('frees the dispatch slot while a queue-fallback delivery waits to retry', async () => {
      const queueService = await buildQueueService(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 50;
        return def as T;
      });
      (queueService as unknown as { dispatchLimiter: ConcurrencyLimiter }).dispatchLimiter = new ConcurrencyLimiter(
        1,
        10,
      );
      const wA = createMockWebhook({ id: 'wh-a', sessionId: 'sess-a', url: 'https://a.example/hook', retryCount: 2 });
      const wB = createMockWebhook({ id: 'wh-b', sessionId: 'sess-b', url: 'https://b.example/hook' });
      (repository.find as jest.Mock).mockImplementation((opts: { where: { sessionId: string } }) =>
        Promise.resolve(opts.where.sessionId === 'sess-a' ? [wA] : [wB]),
      );
      (repository.findOne as jest.Mock).mockResolvedValue(wA);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const order: string[] = [];
      webhookQueue.add.mockImplementation((name: string) => {
        order.push(`add:${name}`);
        return name === 'webhook-wh-a' ? Promise.reject(new Error('redis down')) : Promise.resolve(undefined);
      });
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockImplementation((url: string) => {
        order.push(`post:${url}`);
        return Promise.reject(new Error('receiver down'));
      });

      const a = queueService.dispatch('sess-a', 'message.received', {});
      for (let i = 0; i < 50 && mockFetch.mock.calls.length === 0; i++) await new Promise(r => setImmediate(r));
      await queueService.dispatch('sess-b', 'message.received', {});
      await a;

      expect(order).toEqual([
        'add:webhook-wh-a',
        'post:https://a.example/hook',
        'add:webhook-wh-b',
        'post:https://a.example/hook',
      ]);
    });

    it('falls back to direct delivery when queue add fails', async () => {
      const queueService = await buildQueueService(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 5000;
        if (key === 'webhook.timeout') return 25000;
        return def as T;
      });
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 1 });
      const queuePayload: WebhookPayload = {
        event: 'message.received',
        data: {},
        timestamp: '',
        sessionId: 'sess-1',
        idempotencyKey: 'k',
        deliveryId: 'd',
      };
      const mockFetch = undiciFetch as jest.Mock;
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: { sessionId: 'sess-1', event: 'message.received', payload: queuePayload },
      });
      webhookQueue.add.mockRejectedValueOnce(new Error('redis down'));
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await queueService.dispatch('sess-1', 'message.received', {});

      expect(webhookQueue.add).toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/webhook',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'webhook:delivered',
        expect.objectContaining({ webhookId: webhook.id, fallback: 'queue_failed' }),
        expect.anything(),
      );
    });

    // Until the first connect BullMQ holds every queue call without sending a command and retries the
    // connection for ever, so enableOfflineQueue:false never rejects: with Redis unreachable since boot,
    // each dispatch held its slot indefinitely and the reconciler's job lookup never answered.
    it('delivers directly, and reads the job as pending, when Redis has not connected within the connect timeout', async () => {
      const queueService = await buildQueueService(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        return def as T;
      });
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 1 });
      const mockFetch = undiciFetch as jest.Mock;
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });
      const pending = () => new Promise<never>(() => {});
      webhookQueue.waitUntilReady.mockImplementation(pending);
      webhookQueue.add.mockImplementation(pending);
      webhookQueue.getJob = jest.fn(pending);
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      let settled: unknown;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        void Promise.all([
          queueService.dispatch('sess-1', 'message.received', {}),
          queueService.isQueueJobPending('job-1'),
        ]).then(r => (settled = r));
        await jest.advanceTimersByTimeAsync(producerConnectWaitMs());
      } finally {
        jest.useRealTimers();
      }

      expect(settled).toEqual([undefined, true]);
      expect(webhookQueue.add).not.toHaveBeenCalled();
      expect(webhookQueue.getJob).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/webhook',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // The reconciler replays a queued outbox row only when the queue no longer owns it. A live job owns it
    // (and so does a queue that cannot be read: a replay beside it would POST twice), a completed job means
    // a worker already settled it, and only a failed, unknown or missing job leaves a replay to do.
    describe('queued job state', () => {
      const states: Array<[string, boolean, boolean]> = [
        ['waiting', true, false],
        ['active', true, false],
        ['delayed', true, false],
        ['prioritized', true, false],
        ['waiting-children', true, false],
        ['completed', false, true],
        ['failed', false, false],
        ['unknown', false, false],
      ];
      const queueOn = (key: string, def?: unknown) => (key === 'queue.enabled' ? true : def);

      it.each(states)('reads a %s job as pending=%s, completed=%s', async (state, pending, completed) => {
        const queueService = await buildQueueService(queueOn);
        webhookQueue.getJob = jest.fn().mockResolvedValue({ getState: jest.fn().mockResolvedValue(state) });
        expect(await queueService.isQueueJobPending('job-1')).toBe(pending);
        expect(await queueService.hasQueueJobCompleted('job-1')).toBe(completed);
      });

      it('reads a missing job as neither pending nor completed', async () => {
        const queueService = await buildQueueService(queueOn);
        webhookQueue.getJob = jest.fn().mockResolvedValue(undefined);
        expect(await queueService.isQueueJobPending('job-1')).toBe(false);
        expect(await queueService.hasQueueJobCompleted('job-1')).toBe(false);
        expect(await queueService.completedQueueJobOutcome('job-1')).toBeNull();
      });

      it('reports completed jobs that recorded a durable failure row as failed instead of dispatched', async () => {
        const queueService = await buildQueueService(queueOn);
        webhookQueue.getJob = jest.fn().mockResolvedValue({
          getState: jest.fn().mockResolvedValue('completed'),
          returnvalue: {
            statusCode: 0,
            success: false,
            error: 'not dispatched',
            responseTime: 0,
            outboxState: 'failed',
          },
        });
        expect(await queueService.completedQueueJobOutcome('job-preflight-refused')).toBe('failed');

        webhookQueue.getJob = jest.fn().mockResolvedValue({
          getState: jest.fn().mockResolvedValue('completed'),
          returnvalue: {
            statusCode: 0,
            success: false,
            error: LOST_COPY_ERROR,
            responseTime: 0,
          },
        });
        expect(await queueService.completedQueueJobOutcome('job-lost-copy')).toBe('failed');

        webhookQueue.getJob = jest.fn().mockResolvedValue({
          getState: jest.fn().mockResolvedValue('completed'),
          returnvalue: { statusCode: 200, success: true, responseTime: 10, outboxState: 'dispatched' },
        });
        expect(await queueService.completedQueueJobOutcome('job-ok')).toBe('dispatched');
      });

      it('reads an unreadable queue as pending, and never as completed', async () => {
        const queueService = await buildQueueService(queueOn);
        webhookQueue.getJob = jest.fn().mockRejectedValue(new Error('redis down'));
        expect(await queueService.isQueueJobPending('job-1')).toBe(true);
        expect(await queueService.hasQueueJobCompleted('job-1')).toBe(false);
      });

      it('has no job to inspect without a queue', async () => {
        const withoutQueue = new WebhookDeliveryService(
          repository as never,
          failureRepository as never,
          { get: jest.fn((_key: string, def?: unknown) => def) } as never,
          hookManager as never,
          outboxService as never,
        );
        expect(await withoutQueue.isQueueJobPending('job-1')).toBe(false);
        expect(await withoutQueue.hasQueueJobCompleted('job-1')).toBe(false);
      });
    });
  });

  describe('direct retries', () => {
    const mockFetch = undiciFetch as jest.Mock;
    type SentInit = { headers: Record<string, string>; body: string };

    beforeEach(() => {
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      mockFetch.mockReset();
    });

    afterEach(() => mockFetch.mockReset());

    // A queued job re-reads its webhook before every attempt; the direct loop kept POSTing the
    // snapshot taken at dispatch, then filed a dead-letter row for a webhook the operator removed.
    it.each([
      ['deleted', null],
      ['disabled', { active: false }],
      ['unsubscribed from the event', { events: ['message.ack'] }],
    ])('stops retrying, files nothing and reports cancelled when the webhook was %s', async (_label, change) => {
      const webhook = createMockWebhook({ retryCount: 3 });
      (repository.findOne as jest.Mock)
        .mockResolvedValueOnce(webhook)
        .mockResolvedValue(change && { ...webhook, ...change });
      mockFetch.mockRejectedValue(new Error('receiver down'));
      const failuresBefore = getWebhookDeliveryFailuresTotal();

      await expect(service.redeliver(webhook, 'sess-1', 'message.received', 'k', {})).resolves.toBe('cancelled');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(failureRepository.insert).not.toHaveBeenCalled();
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore);
      const hooks = (hookManager.execute as jest.Mock).mock.calls.map(([name]) => name as string);
      expect(hooks).not.toContain('webhook:delivered');
      expect(hooks).not.toContain('webhook:after');
      // The failed first attempt marked it failing; a webhook that is gone must not stay gated.
      expect((service as unknown as { failingWebhooks: Map<string, string> }).failingWebhooks.has(webhook.id)).toBe(
        false,
      );
    });

    it('sends a retry to the current url, signed with the current secret', async () => {
      const webhook = createMockWebhook({ retryCount: 2, secret: 'old-secret-0123456789' });
      const moved = { ...webhook, url: 'https://moved.example/hook', secret: 'new-secret-0123456789' };
      (repository.findOne as jest.Mock).mockResolvedValueOnce(webhook).mockResolvedValue(moved);
      mockFetch.mockRejectedValueOnce(new Error('receiver down')).mockResolvedValueOnce({ ok: true, status: 200 });

      await expect(service.redeliver(webhook, 'sess-1', 'message.received', 'k', {})).resolves.toBe('delivered');

      const calls = mockFetch.mock.calls as Array<[string, SentInit]>;
      expect(calls.map(([url]) => url)).toEqual(['https://example.com/webhook', 'https://moved.example/hook']);
      const [, retry] = calls[1];
      const expected = `sha256=${crypto.createHmac('sha256', 'new-secret-0123456789').update(retry.body).digest('hex')}`;
      expect(retry.headers['X-OpenWA-Signature']).toBe(expected);
      expect(retry.headers['X-OpenWA-Retry-Count']).toBe('1');
    });

    it('drops the signature from a retry once the secret is cleared', async () => {
      const webhook = createMockWebhook({ retryCount: 2, secret: 'old-secret-0123456789' });
      (repository.findOne as jest.Mock).mockResolvedValueOnce(webhook).mockResolvedValue({ ...webhook, secret: null });
      mockFetch.mockRejectedValueOnce(new Error('receiver down')).mockResolvedValueOnce({ ok: true, status: 200 });

      await service.redeliver(webhook, 'sess-1', 'message.received', 'k', {});

      const calls = mockFetch.mock.calls as Array<[string, SentInit]>;
      expect(calls[0][1].headers).toHaveProperty('X-OpenWA-Signature');
      expect(calls[1][1].headers).not.toHaveProperty('X-OpenWA-Signature');
    });

    it('retries with the webhook row it read last when the re-read fails, spending no attempt on the read', async () => {
      const webhook = createMockWebhook({ retryCount: 2 });
      (repository.findOne as jest.Mock).mockResolvedValueOnce(webhook).mockRejectedValue(new Error('db down'));
      mockFetch.mockRejectedValueOnce(new Error('receiver down')).mockResolvedValueOnce({ ok: true, status: 200 });

      await expect(service.redeliver(webhook, 'sess-1', 'message.received', 'k', {})).resolves.toBe('delivered');

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(insertedFailures).toEqual([]);
    });

    describe('a message whose outbox row changed while its delivery waited to retry', () => {
      const message = { id: 'M-1', chatId: '628111@c.us', fromMe: false, type: 'text', body: 'first text' };
      const rewritten = { ...message, body: 'edited text', edited: true };
      const held = (): jest.Mock =>
        (outboxService as unknown as { currentMessagePayload: jest.Mock }).currentMessagePayload;
      const sentData = (): unknown[] =>
        (mockFetch.mock.calls as Array<[string, SentInit]>).map(
          ([, init]) => (JSON.parse(init.body) as { data: unknown }).data,
        );

      it('stops with nothing recorded once the message was taken back', async () => {
        mockFetch.mockRejectedValue(new Error('receiver down'));
        held().mockResolvedValue(null);

        await expect(
          service.redeliver(createMockWebhook({ retryCount: 3 }), 'sess-1', 'message.received', 'k', message),
        ).resolves.toBe('cancelled');

        expect(held()).toHaveBeenCalledWith('wh-uuid-1', 'k', 'message.received');
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(insertedFailures).toEqual([]);
      });

      it('rebuilds the next attempt from the data an edit or a delete through the API wrote', async () => {
        mockFetch.mockRejectedValueOnce(new Error('receiver down')).mockResolvedValueOnce({ ok: true, status: 200 });
        held().mockResolvedValue(rewritten);

        await expect(
          service.redeliver(createMockWebhook({ retryCount: 3 }), 'sess-1', 'message.received', 'k', message),
        ).resolves.toBe('delivered');

        expect(sentData()).toEqual([message, rewritten]);
      });

      it('goes on with the data it holds when the row cannot be read', async () => {
        mockFetch.mockRejectedValueOnce(new Error('receiver down')).mockResolvedValueOnce({ ok: true, status: 200 });
        held().mockRejectedValue(new Error('connection terminated'));

        await service.redeliver(createMockWebhook({ retryCount: 3 }), 'sess-1', 'message.received', 'k', message);

        expect(sentData()).toEqual([message, message]);
      });

      it('posts what it holds for a row its dispatch did not write, which tells nothing of a change', async () => {
        (repository.find as jest.Mock).mockResolvedValue([createMockWebhook({ retryCount: 3 })]);
        mockFetch.mockRejectedValueOnce(new Error('receiver down')).mockResolvedValueOnce({ ok: true, status: 200 });
        held().mockResolvedValue(rewritten);
        const [item] = await service.prepareDeliveries('sess-1', 'message.received', message);

        await service.dispatchPrepared([{ ...item, storedHash: null }]);

        expect(sentData()).toEqual([message, message]);
      });

      describe('while a change of the message is kept on this node', () => {
        const key = 'msg_sess-1_M-1_wh-uuid-1';
        let holding: boolean;
        let waits: number;
        let realSleep: ((...args: unknown[]) => unknown) | undefined;
        const postedWhileHeld: boolean[] = [];
        beforeEach(() => {
          holding = true;
          waits = 0;
          postedWhileHeld.length = 0;
          outboxService.isMessageHeld.mockImplementation((k: string, webhookId: string) =>
            Boolean(holding && k === key && webhookId === 'wh-uuid-1'),
          );
          mockFetch.mockImplementation(() => {
            postedWhileHeld.push(holding);
            return postedWhileHeld.length === 1
              ? Promise.reject(new Error('receiver down'))
              : Promise.resolve({ ok: true, status: 200 });
          });
          realSleep = (sleep as unknown as jest.Mock).getMockImplementation();
          (sleep as unknown as jest.Mock).mockImplementation(() => {
            // The kept change settles after the third wait.
            if (++waits === 3) holding = false;
            return Promise.resolve();
          });
        });
        afterEach(() => (sleep as unknown as jest.Mock).mockImplementation(realSleep));
        const retried = (): Promise<string> =>
          service.redeliver(createMockWebhook({ retryCount: 2 }), 'sess-1', 'message.received', key, message);

        it('waits, spending no attempt, when its row cannot be read', async () => {
          held().mockRejectedValue(new Error('connection terminated'));

          await expect(retried()).resolves.toBe('delivered');

          expect(postedWhileHeld).toEqual([true, false]);
          expect(sentData()).toEqual([message, message]);
          expect(waits).toBe(3);
        });

        it('waits for it even when its row reads the copy from before the change, then sends what the row holds', async () => {
          held().mockImplementation(() => Promise.resolve(holding ? undefined : rewritten));

          await expect(retried()).resolves.toBe('delivered');

          expect(postedWhileHeld).toEqual([true, false]);
          expect(sentData()).toEqual([message, rewritten]);
        });

        it('stops without waiting once the row is closed', async () => {
          held().mockResolvedValue(null);

          await expect(retried()).resolves.toBe('cancelled');

          expect(postedWhileHeld).toEqual([true]);
          expect(waits).toBe(1);
        });

        it('withholds the payload on the terminal failure row while the message is held', async () => {
          (configService.get as jest.Mock).mockImplementation(<T>(k: string, def?: T) =>
            k === 'webhook.failurePayloadRetentionHours' ? 24 : k === 'webhook.retryDelay' ? 100 : def,
          );
          mockFetch.mockRejectedValue(new Error('receiver down'));
          held().mockResolvedValue(rewritten);

          await service.redeliver(createMockWebhook({ retryCount: 1 }), 'sess-1', 'message.received', key, message);

          expect(insertedFailures).toHaveLength(1);
          expect(insertedFailures[0].payload).toBeUndefined();
        });
      });

      it.each([
        ['what the row holds', rewritten, rewritten],
        ['none once the message was taken back', null, undefined],
        ['none when the row cannot be read', new Error('connection terminated'), undefined],
      ])('keeps %s on the terminal failure row', async (_label, row, kept) => {
        (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T) =>
          key === 'webhook.failurePayloadRetentionHours' ? 24 : key === 'webhook.retryDelay' ? 100 : def,
        );
        mockFetch.mockRejectedValue(new Error('receiver down'));
        if (row instanceof Error) held().mockRejectedValue(row);
        else held().mockResolvedValue(row);

        await service.redeliver(createMockWebhook({ retryCount: 1 }), 'sess-1', 'message.received', 'k', message);

        expect(insertedFailures).toHaveLength(1);
        expect(insertedFailures[0].payload).toEqual(kept);
      });
    });

    it('backs off exponentially between attempts, as the queue does', async () => {
      const webhook = createMockWebhook({ retryCount: 4 });
      (repository.findOne as jest.Mock).mockResolvedValue(webhook);
      mockFetch.mockRejectedValue(new Error('receiver down'));
      (sleep as unknown as jest.Mock).mockClear();

      await expect(service.redeliver(webhook, 'sess-1', 'message.received', 'k', {})).resolves.toBe('failed');

      // retryDelay is 100 here: 100, then 200, then 400.
      expect((sleep as unknown as jest.Mock).mock.calls.map(([ms]) => ms as number)).toEqual([100, 200, 400]);
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('makes exactly one attempt for an operator redrive (singleAttempt), with no backoff', async () => {
      const webhook = createMockWebhook({ retryCount: 4 });
      mockFetch.mockRejectedValue(new Error('receiver down'));
      (sleep as unknown as jest.Mock).mockClear();

      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'k', {}, { singleAttempt: true }),
      ).resolves.toBe('failed');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(insertedFailures).toEqual([expect.objectContaining({ attempts: 1, idempotencyKey: 'k' })]);
    });

    it('makes one direct attempt per reconciler replay (oneDirectAttempt), with no backoff', async () => {
      const webhook = createMockWebhook({ retryCount: 4 });
      mockFetch.mockRejectedValue(new Error('receiver down'));
      (sleep as unknown as jest.Mock).mockClear();

      await expect(
        service.redeliver(webhook, 'sess-1', 'message.received', 'k', {}, { oneDirectAttempt: true }),
      ).resolves.toBe('failed');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(insertedFailures).toEqual([expect.objectContaining({ attempts: 1, idempotencyKey: 'k' })]);
    });

    it('keeps no replay payload on the terminal row while payload retention is off (the default)', async () => {
      const webhook = createMockWebhook({ retryCount: 1 });
      mockFetch.mockRejectedValue(new Error('receiver down'));

      await service.redeliver(webhook, 'sess-1', 'message.received', 'k', { from: 'x@c.us' });

      expect(insertedFailures).toHaveLength(1);
      expect(insertedFailures[0]).not.toHaveProperty('payload');
    });

    it('keeps the PRE-hook event data on the terminal row while payload retention is on', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T) => {
        if (key === 'webhook.failurePayloadRetentionHours') return 24;
        if (key === 'webhook.retryDelay') return 100;
        return def;
      });
      // A hook that rewrites the body: the stored copy must be the data before it, since a redrive
      // runs the hooks again.
      (hookManager.execute as jest.Mock).mockImplementation((name: string, ctx: { payload?: WebhookPayload }) =>
        Promise.resolve(
          name === 'webhook:before' && ctx.payload
            ? { continue: true, data: { payload: { ...ctx.payload, data: { redacted: true } } } }
            : { continue: true, data: {} },
        ),
      );
      const webhook = createMockWebhook({ retryCount: 1 });
      mockFetch.mockRejectedValue(new Error('receiver down'));

      await service.redeliver(webhook, 'sess-1', 'message.received', 'k', { from: 'x@c.us', body: 'hi' });

      expect(JSON.parse((mockFetch.mock.calls[0] as [string, SentInit])[1].body)).toMatchObject({
        data: { redacted: true },
      });
      expect(insertedFailures).toEqual([
        expect.objectContaining({ attempts: 1, payload: { from: 'x@c.us', body: 'hi' } }),
      ]);
    });

    // A terminal row recorded while retention was off holds no event data; the outbox copy goes after this record.
    it('hands the event data to a terminal row of the same delivery recorded without it', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T) => {
        if (key === 'webhook.failurePayloadRetentionHours') return 24;
        if (key === 'webhook.retryDelay') return 100;
        return def;
      });
      insertedFailures.push({ webhookId: 'wh-uuid-1', event: 'message.received', idempotencyKey: 'k', attempts: 3 });
      mockFetch.mockRejectedValue(new Error('receiver down'));

      await service.redeliver(createMockWebhook({ retryCount: 1 }), 'sess-1', 'message.received', 'k', { body: 'hi' });

      expect(failureRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ webhookId: 'wh-uuid-1', idempotencyKey: 'k' }),
        { payload: { body: 'hi' } },
      );
    });
  });

  describe('dispatch slot isolation (direct mode)', () => {
    const mockFetch = undiciFetch as jest.Mock;
    type Internals = {
      dispatchLimiter: ConcurrencyLimiter;
      dispatchMaxQueued: number;
      degradedSessionConcurrency: number;
      degradedSessionGates: Map<string, ConcurrencyLimiter>;
      failingWebhooks: Map<string, string>;
    };
    const internals = (): Internals => service as unknown as Internals;
    const hooksBySession: Record<string, Webhook[]> = {};
    const urlsCalled = (): string[] => (mockFetch.mock.calls as Array<[string]>).map(([url]) => url);
    const settle = async (until: () => boolean): Promise<void> => {
      for (let i = 0; i < 50 && !until(); i++) await new Promise(r => setImmediate(r));
    };

    beforeEach(() => {
      for (const key of Object.keys(hooksBySession)) delete hooksBySession[key];
      (repository.find as jest.Mock).mockImplementation((opts: { where: { sessionId: string } }) =>
        Promise.resolve(
          (hooksBySession[opts.where.sessionId] ?? []).map(row => ({ ...row, sessionId: opts.where.sessionId })),
        ),
      );
      (repository.findOne as jest.Mock).mockImplementation((opts: { where: { id: string } }) =>
        Promise.resolve(
          Object.entries(hooksBySession)
            .flatMap(([sessionId, rows]) => rows.map(row => ({ ...row, sessionId })))
            .find(w => w.id === opts.where.id) ?? null,
        ),
      );
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      mockFetch.mockReset();
    });

    afterEach(() => mockFetch.mockReset());

    // A failing receiver's backoff held its slot for the whole retry loop, so a few of them stalled
    // every other webhook of every session on the node.
    it('frees the dispatch slot while a failed delivery waits to retry', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 2 })];
      hooksBySession['sess-b'] = [createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', retryCount: 1 })];
      mockFetch.mockImplementation((url: string) =>
        url.startsWith('https://a.')
          ? Promise.reject(new Error('receiver down'))
          : Promise.resolve({ ok: true, status: 200 }),
      );

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 0);
      await service.dispatch('sess-b', 'message.received', {});
      await a;

      expect(urlsCalled()).toEqual(['https://a.example/hook', 'https://b.example/hook', 'https://a.example/hook']);
      expect(internals().dispatchLimiter.activeCount).toBe(0);
    });

    describe('a message delivery that waited for a slot', () => {
      const message = (id: string): Record<string, unknown> => ({
        id,
        chatId: '628111@c.us',
        fromMe: false,
        type: 'text',
        body: 'first text',
      });
      const held = (): jest.Mock =>
        (outboxService as unknown as { currentMessagePayload: jest.Mock }).currentMessagePayload;

      it.each([
        ['is not sent once its message was taken back', null, []],
        ['is sent as the change left its row', { ...message('M-2'), body: 'edited text' }, ['edited text']],
      ])('%s', async (_label, row, laterBodies) => {
        internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
        hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 1 })];
        let release: () => void = () => undefined;
        mockFetch
          .mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ ok: true, status: 200 }))))
          .mockResolvedValue({ ok: true, status: 200 });
        held().mockImplementation((_webhookId: string, key: string) =>
          Promise.resolve(key.includes('_M-2_') ? row : undefined),
        );

        const first = service.dispatch('sess-a', 'message.received', message('M-1'));
        await settle(() => mockFetch.mock.calls.length > 0);
        const second = service.dispatch('sess-a', 'message.received', message('M-2'));
        await settle(() => internals().dispatchLimiter.queuedCount > 0);
        release();
        await Promise.all([first, second]);

        const bodies = (mockFetch.mock.calls as Array<[string, { body: string }]>).map(
          ([, init]) => (JSON.parse(init.body) as { data: { body: string } }).data.body,
        );
        expect(bodies).toEqual(['first text', ...laterBodies]);
      });

      it.each([
        ['cannot be read', () => Promise.reject(new Error('connection terminated'))],
        ['reads the copy from before the change', () => Promise.resolve(undefined)],
      ])(
        'waits without its slot while a change of its message is kept on this node and its row %s',
        async (_label, read) => {
          internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
          hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 1 })];
          let release: () => void = () => undefined;
          let holding = true;
          const postedWhileHeld: boolean[] = [];
          mockFetch
            .mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ ok: true, status: 200 }))))
            .mockImplementation(() => (postedWhileHeld.push(holding), Promise.resolve({ ok: true, status: 200 })));
          held().mockImplementation(read);
          outboxService.isMessageHeld.mockImplementation((k: string) => holding && k.includes('_M-2_'));
          const backoff = sleep as unknown as jest.Mock;
          const realSleep = backoff.getMockImplementation();
          const slotsInUse: number[] = [];
          backoff.mockImplementation(() => {
            slotsInUse.push(internals().dispatchLimiter.activeCount);
            if (slotsInUse.length === 2) holding = false;
            return Promise.resolve();
          });

          try {
            const first = service.dispatch('sess-a', 'message.received', message('M-1'));
            await settle(() => mockFetch.mock.calls.length > 0);
            const second = service.dispatch('sess-a', 'message.received', message('M-2'));
            await settle(() => internals().dispatchLimiter.queuedCount > 0);
            release();
            await Promise.all([first, second]);
          } finally {
            backoff.mockImplementation(realSleep);
          }

          expect(postedWhileHeld).toEqual([false]);
          expect(slotsInUse).toEqual([0, 0]);
        },
      );
    });

    it('records a delivery woken from its backoff by shutdown as unsent and keeps its outbox row', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 3 })];
      mockFetch.mockRejectedValue(new Error('receiver down'));

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 0);
      await service.onModuleDestroy();
      await a;

      // Not a terminal failure: the retry budget was not spent, so the next start replays it.
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-a', attempts: 0, lastError: 'ConcurrencyLimiter closed' }),
      ]);
      expect(outboxService.close).not.toHaveBeenCalled();
    });

    // Asleep in its backoff a delivery holds no slot, so only the in-flight count keeps shutdown
    // from returning before it wakes and records itself.
    it('waits on shutdown for a delivery asleep in its retry backoff', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 3 })];
      mockFetch.mockRejectedValue(new Error('receiver down'));
      const backoff = sleep as unknown as jest.Mock;
      backoff.mockClear();
      let wake: () => void = () => undefined;
      backoff.mockImplementationOnce(() => new Promise<void>(r => (wake = r)));
      const order: string[] = [];
      (failureRepository.insert as jest.Mock).mockImplementation((row: Partial<WebhookDeliveryFailure>) => {
        insertedFailures.push(row);
        order.push('insert');
        return Promise.resolve({});
      });

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => backoff.mock.calls.length > 0);
      expect(internals().dispatchLimiter.activeCount).toBe(0);
      const destroyed = service.onModuleDestroy().then(() => order.push('destroyed'));
      await settle(() => order.length > 0);
      expect(order).toEqual([]);

      wake();
      await destroyed;
      await a;
      expect(order).toEqual(['insert', 'destroyed']);
    });

    it('aborts a long direct-mode retry backoff immediately on shutdown instead of waiting out the drain window', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.retryDelay') return 30_000;
        if (key === 'webhook.shutdownDrainMs') return 2_000;
        return def as T;
      });
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 3 })];
      mockFetch.mockRejectedValue(new Error('receiver down'));
      const backoff = sleep as unknown as jest.Mock;
      backoff.mockClear();
      const errorLog = jest.spyOn((service as unknown as { logger: { error: jest.Mock } }).logger, 'error');

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => backoff.mock.calls.length > 0);

      const started = Date.now();
      await service.onModuleDestroy();
      const elapsed = Date.now() - started;
      await a;

      expect(elapsed).toBeLessThan(1_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(outboxService.close).not.toHaveBeenCalled();
      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-a', attempts: 0, lastError: 'ConcurrencyLimiter closed' }),
      ]);
      expect(
        errorLog.mock.calls.some(
          c => (c[2] as { action?: string } | undefined)?.action === 'webhook_delivery_abandoned_shutdown',
        ),
      ).toBe(false);
      errorLog.mockRestore();
    });

    it('aborts a queued-mode direct fallback retry backoff on shutdown without sending another attempt', async () => {
      (service as unknown as { queueEnabled: boolean }).queueEnabled = true;
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return true;
        if (key === 'webhook.retryDelay') return 30_000;
        if (key === 'webhook.shutdownDrainMs') return 2_000;
        return def as T;
      });
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 3 })];
      webhookQueue.add.mockRejectedValueOnce(new Error('redis down'));
      mockFetch.mockRejectedValue(new Error('receiver down'));
      const backoff = sleep as unknown as jest.Mock;
      backoff.mockClear();
      const errorLog = jest.spyOn((service as unknown as { logger: { error: jest.Mock } }).logger, 'error');

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => backoff.mock.calls.length > 0);

      const started = Date.now();
      await service.onModuleDestroy();
      const elapsed = Date.now() - started;
      await a;

      expect(elapsed).toBeLessThan(1_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(outboxService.close).not.toHaveBeenCalled();
      expect(insertedFailures).toEqual([expect.objectContaining({ webhookId: 'wh-a', attempts: 0 })]);
      expect(
        errorLog.mock.calls.some(
          c => (c[2] as { action?: string } | undefined)?.action === 'webhook_delivery_abandoned_shutdown',
        ),
      ).toBe(false);
      errorLog.mockRestore();
    });

    it('returns unrecorded when shutdown aborts an un-signaled redeliver retry backoff', async () => {
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number => {
        if (key === 'queue.enabled') return false;
        if (key === 'webhook.retryDelay') return 30_000;
        return def as T;
      });
      const webhook = createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 3 });
      hooksBySession['sess-a'] = [webhook];
      mockFetch.mockRejectedValue(new Error('receiver down'));
      const backoff = sleep as unknown as jest.Mock;
      backoff.mockClear();

      const replay = service.redeliver(webhook, 'sess-a', 'message.received', 'stored-key', {});
      await settle(() => backoff.mock.calls.length > 0);

      await service.onModuleDestroy();

      await expect(replay).resolves.toBe('unrecorded');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(insertedFailures).toEqual([]);
      expect(outboxService.close).not.toHaveBeenCalled();
    });

    it("holds one session's failing receivers to their share of the pool", async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(2, 1000);
      internals().degradedSessionConcurrency = 1;
      internals().failingWebhooks.set('wh-a1', 'sess-a').set('wh-a2', 'sess-a');
      hooksBySession['sess-a'] = [
        createMockWebhook({ id: 'wh-a1', url: 'https://a1.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1 }),
      ];
      hooksBySession['sess-b'] = [createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', retryCount: 1 })];
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation((url: string) =>
        url.startsWith('https://b.')
          ? Promise.resolve({ ok: true, status: 200 })
          : new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 0);
      await service.dispatch('sess-b', 'message.received', {});

      expect(urlsCalled().filter(u => !u.startsWith('https://b.'))).toHaveLength(1);
      expect(urlsCalled()).toContain('https://b.example/hook');

      hanging.shift()!();
      await settle(() => hanging.length > 0);
      hanging.shift()!();
      await a;
      // A 2xx lifts the gate for the webhook that answered, and the idle session gate is dropped.
      expect(internals().failingWebhooks.size).toBe(0);
      expect(internals().degradedSessionGates.size).toBe(0);
    });

    // A parked delivery can wait behind the gate for minutes, so the row it was dispatched with is
    // stale by the time the gate admits it: the operator may have disabled or re-pointed the webhook.
    it('re-reads the webhook when the session gate admits a parked delivery', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(2, 1000);
      internals().degradedSessionConcurrency = 1;
      internals().failingWebhooks.set('wh-a1', 'sess-a').set('wh-a2', 'sess-a').set('wh-a3', 'sess-a');
      hooksBySession['sess-a'] = [
        createMockWebhook({ id: 'wh-a1', url: 'https://a1.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a3', url: 'https://a3.example/hook', retryCount: 1 }),
      ];
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation(
        () => new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 0);
      expect(urlsCalled()).toEqual(['https://a1.example/hook']);
      // While wh-a2 and wh-a3 are parked, one is disabled and the other re-pointed.
      hooksBySession['sess-a'] = [
        hooksBySession['sess-a'][0],
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1, active: false }),
        createMockWebhook({ id: 'wh-a3', url: 'https://a3-new.example/hook', retryCount: 1 }),
      ];
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      hanging.shift()!();
      await a;

      expect(urlsCalled()).toEqual(['https://a1.example/hook', 'https://a3-new.example/hook']);
      expect(insertedFailures).toEqual([]);
      expect((outboxService.close.mock.calls as string[][]).map(c => c[0]).sort()).toEqual(['wh-a1', 'wh-a2', 'wh-a3']);
      expect(internals().failingWebhooks.size).toBe(0);
      expect(internals().degradedSessionGates.size).toBe(0);
    });

    it('delivers with the dispatch-time row when the parked re-read fails', async () => {
      internals().failingWebhooks.set('wh-a', 'sess-a');
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 1 })];
      (repository.findOne as jest.Mock).mockRejectedValueOnce(new Error('db busy'));
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      const warn = jest.spyOn((service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn');

      await service.dispatch('sess-a', 'message.received', {});

      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ webhookId: 'wh-a', error: 'db busy', action: 'webhook_stale_check_failed' }),
      );
      expect(urlsCalled()).toEqual(['https://a.example/hook']);
      expect((outboxService.close.mock.calls as string[][]).map(c => c[0])).toEqual(['wh-a']);
      expect(internals().failingWebhooks.size).toBe(0);
    });

    it('gives healthy receivers the whole pool', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(2, 1000);
      internals().degradedSessionConcurrency = 1;
      hooksBySession['sess-a'] = [
        createMockWebhook({ id: 'wh-a1', url: 'https://a1.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1 }),
      ];
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation(
        () => new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 1);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      hanging.forEach(release => release());
      await a;
    });

    it('marks a webhook failing on a failed attempt', async () => {
      const webhook = createMockWebhook({ id: 'wh-a', retryCount: 1 });
      hooksBySession['sess-1'] = [webhook];
      mockFetch.mockRejectedValue(new Error('receiver down'));

      await service.redeliver(webhook, 'sess-1', 'message.received', 'k', {});

      expect(internals().failingWebhooks.has('wh-a')).toBe(true);
    });

    it('sheds a delivery that would park past the dispatch queue bound behind the session gate', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(2, 0);
      internals().dispatchMaxQueued = 0;
      internals().degradedSessionConcurrency = 1;
      internals().failingWebhooks.set('wh-a1', 'sess-a').set('wh-a2', 'sess-a');
      hooksBySession['sess-a'] = [
        createMockWebhook({ id: 'wh-a1', url: 'https://a1.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1 }),
      ];
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation(
        () => new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => insertedFailures.length > 0);

      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-a2', attempts: 0, lastError: 'ConcurrencyLimiter queue full' }),
      ]);
      hanging.forEach(release => release());
      await a;
      expect((outboxService.close.mock.calls as string[][]).map(c => c[0])).toEqual(['wh-a1']);
      expect(internals().degradedSessionGates.size).toBe(0);
      for (const [row] of outboxService.open.mock.calls as Array<[{ idempotencyKey: string }]>) {
        expect(service.isLocallyPending(row.idempotencyKey)).toBe(false);
      }
    });

    it('sheds a healthy delivery once parked deliveries reach the dispatch queue bound', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      internals().dispatchMaxQueued = 1;
      internals().degradedSessionConcurrency = 1;
      internals().failingWebhooks.set('wh-a1', 'sess-a').set('wh-a2', 'sess-a');
      hooksBySession['sess-a'] = [
        createMockWebhook({ id: 'wh-a1', url: 'https://a1.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1 }),
      ];
      hooksBySession['sess-b'] = [createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', retryCount: 1 })];
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation(
        () => new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      // wh-a1 holds the only slot and wh-a2 parks behind the session gate: the queue bound is spent.
      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 0);
      const b = service.dispatch('sess-b', 'message.received', {});
      await settle(() => insertedFailures.length > 0);

      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-b', attempts: 0, lastError: 'ConcurrencyLimiter queue full' }),
      ]);
      await b;
      expect(outboxService.close).not.toHaveBeenCalled();
      while (hanging.length) {
        hanging.shift()!();
        await settle(() => hanging.length > 0 || outboxService.close.mock.calls.length > 1);
      }
      await a;
    });

    // Without a park cap of its own, one failing session could park up to the whole shared bound and
    // push every other session's deliveries to the shed path as soon as they needed to wait.
    it("sheds a failing session's own excess before it spends the shared park budget", async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(2, 4);
      internals().dispatchMaxQueued = 4;
      internals().degradedSessionConcurrency = 1;
      internals().failingWebhooks.set('wh-a1', 'sess-a').set('wh-a2', 'sess-a').set('wh-a3', 'sess-a');
      hooksBySession['sess-a'] = ['a1', 'a2', 'a3'].map(n =>
        createMockWebhook({ id: `wh-${n}`, url: `https://${n}.example/hook`, retryCount: 1 }),
      );
      hooksBySession['sess-b'] = ['b1', 'b2'].map(n =>
        createMockWebhook({ id: `wh-${n}`, url: `https://${n}.example/hook`, retryCount: 1 }),
      );
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation(
        () => new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      // wh-a1 runs, wh-a2 parks behind the session gate, and wh-a3 is past that gate's own cap.
      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => insertedFailures.length > 0);
      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-a3', attempts: 0, lastError: 'ConcurrencyLimiter queue full' }),
      ]);

      // The healthy session still finds room to park.
      const b = service.dispatch('sess-b', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 1);
      expect(internals().dispatchLimiter.queuedCount).toBe(1);
      while (hanging.length) {
        hanging.shift()!();
        await settle(() => hanging.length > 0);
      }
      await Promise.all([a, b]);

      expect(insertedFailures).toHaveLength(1);
      expect(urlsCalled()).toEqual(expect.arrayContaining(['https://b1.example/hook', 'https://b2.example/hook']));
    });

    // A retry backoff gives its slot up, so without a count of the sleepers every failed attempt let
    // another delivery in, and the number held in heap grew with the event rate.
    it('counts deliveries waiting out a backoff against the dispatch bound', async () => {
      // Earlier tests leave calls on the shared spy; the first wait below must see this test's backoff.
      (sleep as unknown as jest.Mock).mockClear();
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      internals().dispatchMaxQueued = 1;
      hooksBySession['sess-a'] = [createMockWebhook({ id: 'wh-a', url: 'https://a.example/hook', retryCount: 2 })];
      hooksBySession['sess-b'] = [createMockWebhook({ id: 'wh-b', url: 'https://b.example/hook', retryCount: 1 })];
      hooksBySession['sess-c'] = [createMockWebhook({ id: 'wh-c', url: 'https://c.example/hook', retryCount: 1 })];
      let wake: () => void = () => undefined;
      (sleep as unknown as jest.Mock).mockImplementationOnce(() => new Promise<void>(r => (wake = r)));
      let releaseB: () => void = () => undefined;
      mockFetch.mockImplementation((url: string) =>
        url.startsWith('https://a.')
          ? Promise.reject(new Error('receiver down'))
          : url.startsWith('https://b.')
            ? new Promise(resolve => (releaseB = () => resolve({ ok: true, status: 200 })))
            : Promise.resolve({ ok: true, status: 200 }),
      );

      // wh-a sleeps in its backoff without a slot, wh-b holds the slot: one running, one waiting.
      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => (sleep as unknown as jest.Mock).mock.calls.length > 0);
      const b = service.dispatch('sess-b', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 1);
      const c = service.dispatch('sess-c', 'message.received', {});
      await settle(() => insertedFailures.length > 0);

      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-c', attempts: 0, lastError: 'ConcurrencyLimiter queue full' }),
      ]);
      await c;
      releaseB();
      await b;
      wake();
      await a;
      expect(urlsCalled()).not.toContain('https://c.example/hook');
      expect((outboxService.close.mock.calls as string[][]).map(call => call[0]).sort()).toEqual(['wh-a', 'wh-b']);
    });

    // A delivery woken from its backoff parks to take its slot back while it is still counted as
    // admitted, so counting the parked tasks as well shed deliveries below the bound.
    it('counts a delivery waiting to take its slot back once against the dispatch bound', async () => {
      (sleep as unknown as jest.Mock).mockClear();
      internals().dispatchLimiter = new ConcurrencyLimiter(1, 1000);
      internals().dispatchMaxQueued = 2;
      for (const s of ['a', 'b', 'c', 'd']) {
        hooksBySession[`sess-${s}`] = [
          createMockWebhook({ id: `wh-${s}`, url: `https://${s}.example/hook`, retryCount: 2 }),
        ];
      }
      let wake: () => void = () => undefined;
      (sleep as unknown as jest.Mock).mockImplementationOnce(() => new Promise<void>(r => (wake = r)));
      let releaseB: () => void = () => undefined;
      let aCalls = 0;
      mockFetch.mockImplementation((url: string) =>
        url.startsWith('https://a.') && aCalls++ === 0
          ? Promise.reject(new Error('receiver down'))
          : url.startsWith('https://b.')
            ? new Promise(resolve => (releaseB = () => resolve({ ok: true, status: 200 })))
            : Promise.resolve({ ok: true, status: 200 }),
      );

      // wh-a sleeps without a slot, wh-b takes it, then wh-a wakes and parks to take it back.
      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => (sleep as unknown as jest.Mock).mock.calls.length > 0);
      const b = service.dispatch('sess-b', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 1);
      wake();
      await settle(() => internals().dispatchLimiter.queuedCount > 0);
      // Two deliveries are held against a bound of three: wh-c fits, wh-d does not.
      const c = service.dispatch('sess-c', 'message.received', {});
      await settle(() => internals().dispatchLimiter.queuedCount > 1 || insertedFailures.length > 0);
      const d = service.dispatch('sess-d', 'message.received', {});
      await settle(() => insertedFailures.length > 0);

      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-d', attempts: 0, lastError: 'ConcurrencyLimiter queue full' }),
      ]);
      await d;
      releaseB();
      await Promise.all([a, b, c]);
      expect(urlsCalled()).toContain('https://c.example/hook');
      expect((outboxService.close.mock.calls as string[][]).map(call => call[0]).sort()).toEqual([
        'wh-a',
        'wh-b',
        'wh-c',
      ]);
    });

    it('records a delivery parked behind the session gate as unsent at shutdown', async () => {
      internals().dispatchLimiter = new ConcurrencyLimiter(2, 1000);
      internals().degradedSessionConcurrency = 1;
      internals().failingWebhooks.set('wh-a1', 'sess-a').set('wh-a2', 'sess-a');
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number =>
        key === 'webhook.shutdownDrainMs' ? 100 : key === 'queue.enabled' ? false : (def as T),
      );
      hooksBySession['sess-a'] = [
        createMockWebhook({ id: 'wh-a1', url: 'https://a1.example/hook', retryCount: 1 }),
        createMockWebhook({ id: 'wh-a2', url: 'https://a2.example/hook', retryCount: 1 }),
      ];
      const hanging: Array<() => void> = [];
      mockFetch.mockImplementation(
        () => new Promise(resolve => hanging.push(() => resolve({ ok: true, status: 200 }))),
      );

      const a = service.dispatch('sess-a', 'message.received', {});
      await settle(() => mockFetch.mock.calls.length > 0);
      await service.onModuleDestroy();

      expect(insertedFailures).toEqual([
        expect.objectContaining({ webhookId: 'wh-a2', attempts: 0, lastError: 'ConcurrencyLimiter closed' }),
      ]);
      hanging.forEach(release => release());
      await a;
    });

    // An opt-in event fires once per recipient and status, so one flush of buffered receipts can be thousands of
    // dispatches in a tick. Each session passes a stage of its own before the shared pool: a quarter of the
    // dispatch concurrency of its events run at once, three quarters of WEBHOOK_DISPATCH_MAX_QUEUED more wait their
    // turn, and the rest are dropped. The pool therefore never holds more than a session's running ones, which keeps
    // a flood or a dead receiver of one session from shedding or holding back what another session sends.
    describe('a burst of opt-in events', () => {
      type StageInternals = { optInStages: Map<string, unknown>; optInSessionStages: Map<string, unknown> };
      const receipt = (i: number) => ({ id: 'OUT1', participant: `${i}@c.us`, status: 'read' });
      const hangingReceipts: Array<() => void> = [];
      const warnSpy = () =>
        jest.spyOn((service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn');
      const burst = (size: number, sessionId = 'sess-r') =>
        Array.from({ length: size }, (_, i) => service.dispatch(sessionId, 'message.receipt', receipt(i)));
      // Answers the receipts' receiver until every dispatch has settled, parked ones included.
      const drain = async (dispatches: Array<Promise<void>>): Promise<void> => {
        let settled = false;
        void Promise.all(dispatches).then(() => (settled = true));
        while (!settled) {
          hangingReceipts.splice(0).forEach(release => release());
          await new Promise(resolve => setImmediate(resolve));
        }
      };

      beforeEach(() => {
        hangingReceipts.length = 0;
        // 8 slots and a park bound of 8: a session's receipts run 2 at a time (a quarter of 8) and 6 more wait
        // (three quarters of 8), so 8 of a burst are admitted.
        internals().dispatchLimiter = new ConcurrencyLimiter(8, 8);
        internals().dispatchMaxQueued = 8;
        hooksBySession['sess-r'] = [
          createMockWebhook({ id: 'wh-r', url: 'https://receipt.example/hook', events: ['message.receipt'] }),
        ];
        hooksBySession['sess-q'] = [
          createMockWebhook({ id: 'wh-q', url: 'https://quiet.example/hook', events: ['message.receipt'] }),
        ];
        hooksBySession['sess-f'] = [
          createMockWebhook({
            id: 'wh-f',
            url: 'https://failing.example/hook',
            events: ['message.receipt'],
            retryCount: 2,
          }),
        ];
        hooksBySession['sess-o'] = [
          createMockWebhook({ id: 'wh-o', url: 'https://other.example/hook', events: ['message.received'] }),
        ];
        mockFetch.mockImplementation((url: string) => {
          if (url.startsWith('https://receipt.')) {
            return new Promise(resolve => hangingReceipts.push(() => resolve({ ok: true, status: 200 })));
          }
          if (url.startsWith('https://failing.')) return Promise.reject(new Error('ECONNREFUSED'));
          return Promise.resolve({ ok: true, status: 200 });
        });
      });

      it('runs a quarter of the dispatch concurrency at once, queues three quarters of the park bound behind it, and drops the rest', async () => {
        const dropsBefore = getWebhookDeliveryFailuresTotal();
        const receipts = burst(14);
        await settle(() => hangingReceipts.length > 2);

        // Only the running ones have read the webhooks and opened an outbox row; the queued ones cost nothing yet.
        expect(hangingReceipts).toHaveLength(2);
        expect(outboxService.open).toHaveBeenCalledTimes(2);

        await drain(receipts);

        expect(urlsCalled()).toHaveLength(8);
        expect(outboxService.open).toHaveBeenCalledTimes(8);
        expect(outboxService.close).toHaveBeenCalledTimes(8);
        // A dropped event leaves no failure row, outbox row or hook call: it is only counted, and logged.
        expect(insertedFailures).toEqual([]);
        expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
        expect(getWebhookDeliveryFailuresTotal() - dropsBefore).toBe(6);
      });

      it('warns when a session starts dropping, and again with the count once its events are done', async () => {
        const warn = warnSpy();
        const receipts = burst(14);
        await settle(() => hangingReceipts.length > 2);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'webhook_opt_in_dropping', sessionId: 'sess-r' }),
        );

        await drain(receipts);

        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'webhook_opt_in_dropped', sessionId: 'sess-r', dropped: 6 }),
        );
      });

      it('drops and logs nothing for a burst its stage holds', async () => {
        const warn = warnSpy();
        const dropsBefore = getWebhookDeliveryFailuresTotal();

        await drain(burst(8));

        expect(urlsCalled()).toHaveLength(8);
        expect(warn).not.toHaveBeenCalled();
        expect(getWebhookDeliveryFailuresTotal()).toBe(dropsBefore);
      });

      it("leaves another session's ordinary events and receipts alone while one session holds its stage", async () => {
        const receipts = burst(14);
        await settle(() => hangingReceipts.length > 2);

        // The receiver of sess-r never answers, and its stage is full.
        await service.dispatch('sess-o', 'message.received', {});
        await service.dispatch('sess-q', 'message.receipt', receipt(1));

        expect(urlsCalled()).toEqual(
          expect.arrayContaining(['https://other.example/hook', 'https://quiet.example/hook']),
        );
        expect(insertedFailures).toEqual([]);
        expect(hookManager.execute).not.toHaveBeenCalledWith('webhook:error', expect.anything(), expect.anything());
        await drain(receipts);
      });

      it("delivers another session's receipt while one session holds its stage with a receiver that keeps failing", async () => {
        const failing = burst(14, 'sess-f');
        let failingSettled = false;
        void Promise.all(failing).then(() => (failingSettled = true));
        await settle(() => urlsCalled().length > 0);

        await service.dispatch('sess-q', 'message.receipt', receipt(1));

        // It went out while the failing session was still working through its retries.
        expect(urlsCalled()).toContain('https://quiet.example/hook');
        expect(failingSettled).toBe(false);
        await Promise.all(failing);
      });

      // One event is a delivery to each webhook that names it, so the stage's share of the pool is divided among them:
      // otherwise a session with several receipt webhooks, all with receivers that never answer, would hold a
      // multiple of its share.
      it("shares a session's quarter of the pool among the webhooks that name the event", async () => {
        internals().dispatchLimiter = new ConcurrencyLimiter(16, 8); // a quarter of 16 slots is 4 deliveries
        hooksBySession['sess-m'] = [
          // The API does not refuse a repeated event name, and a webhook that lists it twice is still one delivery.
          createMockWebhook({
            id: 'wh-m1',
            url: 'https://receipt.one.example/hook',
            events: ['message.receipt', 'message.receipt'],
          }),
          createMockWebhook({ id: 'wh-m2', url: 'https://receipt.two.example/hook', events: ['message.receipt'] }),
          // These two do not receive receipts: one names another event, the other is a catch-all.
          createMockWebhook({ id: 'wh-m3', url: 'https://other.example/hook', events: ['message.received'] }),
          createMockWebhook({ id: 'wh-m4', url: 'https://other.example/all', events: ['*'] }),
        ];
        const receipts = burst(10, 'sess-m');
        await settle(() => hangingReceipts.length > 4);

        // Two events at a time, each to its two receipt webhooks: 4 deliveries, not 8 and not 2.
        expect(hangingReceipts).toHaveLength(4);
        expect(outboxService.open).toHaveBeenCalledTimes(4);

        await drain(receipts);

        // Two running and six waiting events were admitted, each delivered to both webhooks; two were dropped.
        expect(urlsCalled()).toHaveLength(16);
      });

      // The stage bounds the deliveries of one webhook, not of the event: a sibling whose receiver never answers
      // holds only its own places, so the healthy webhook of the same session keeps its pace.
      it("does not slow a session's healthy receipt webhook to the pace of a sibling that never answers", async () => {
        internals().dispatchLimiter = new ConcurrencyLimiter(16, 8); // two places per webhook
        hooksBySession['sess-m'] = [
          createMockWebhook({ id: 'wh-ok', url: 'https://ok.example/hook', events: ['message.receipt'] }),
          createMockWebhook({ id: 'wh-dead', url: 'https://receipt.dead.example/hook', events: ['message.receipt'] }),
        ];
        const receipts = burst(8, 'sess-m');
        await settle(() => urlsCalled().filter(url => url === 'https://ok.example/hook').length === 8);

        expect(urlsCalled().filter(url => url === 'https://ok.example/hook')).toHaveLength(8);
        // The dead one has its two places held and nothing more.
        expect(hangingReceipts).toHaveLength(2);

        await drain(receipts);

        expect(urlsCalled().filter(url => url.startsWith('https://receipt.'))).toHaveLength(8);
      });

      it.each([5, 16])('caps the shared receipt slots across %i subscriptions', async count => {
        internals().dispatchLimiter = new ConcurrencyLimiter(16, 1000);
        internals().dispatchMaxQueued = 1000;
        hooksBySession['sess-m'] = Array.from({ length: count }, (_, i) =>
          createMockWebhook({
            id: `wh-many-${i}`,
            url: `https://receipt.${i}.example/hook`,
            events: ['message.receipt'],
          }),
        );
        const receipts = burst(1, 'sess-m');
        await settle(() => hangingReceipts.length >= 4);
        const other = service.dispatch('sess-o', 'message.received', {});
        await settle(() => urlsCalled().some(url => url === 'https://other.example/hook'));
        try {
          expect(hangingReceipts).toHaveLength(4);
          expect(urlsCalled()).toContain('https://other.example/hook');
        } finally {
          await drain([...receipts, other]);
        }
        expect(urlsCalled().filter(url => url.startsWith('https://receipt.'))).toHaveLength(count);
      });

      it('keeps the receipt share when subscriptions change while earlier stages are active', async () => {
        internals().dispatchLimiter = new ConcurrencyLimiter(16, 1000);
        internals().dispatchMaxQueued = 1000;
        const first = burst(1);
        await settle(() => hangingReceipts.length === 1);
        hooksBySession['sess-r'].push(
          ...Array.from({ length: 4 }, (_, i) =>
            createMockWebhook({
              id: `wh-added-${i}`,
              url: `https://receipt.added-${i}.example/hook`,
              events: ['message.receipt'],
            }),
          ),
        );
        service.invalidateOptInSubscriptions('sess-r');
        const second = burst(1);
        await settle(() => hangingReceipts.length >= 4);
        try {
          expect(hangingReceipts).toHaveLength(4);
        } finally {
          await drain([...first, ...second]);
        }
        expect(urlsCalled()).toHaveLength(6);
      });

      it('drops receipt waiters at the shared session gate during shutdown', async () => {
        internals().dispatchLimiter = new ConcurrencyLimiter(16, 1000);
        internals().dispatchMaxQueued = 1000;
        (configService.get as jest.Mock).mockImplementation((key: string, def?: unknown) =>
          key === 'webhook.shutdownDrainMs' ? 0 : key === 'queue.enabled' ? false : def,
        );
        hooksBySession['sess-m'] = Array.from({ length: 16 }, (_, i) =>
          createMockWebhook({
            id: `wh-shutdown-${i}`,
            url: `https://receipt.${i}.example/hook`,
            events: ['message.receipt'],
          }),
        );
        const receipts = burst(1, 'sess-m');
        await settle(() => hangingReceipts.length === 4);
        await service.onModuleDestroy();
        await drain(receipts);

        expect(urlsCalled()).toHaveLength(4);
        expect(outboxService.open).toHaveBeenCalledTimes(4);
        expect((service as unknown as StageInternals).optInStages.size).toBe(0);
        expect((service as unknown as StageInternals).optInSessionStages.size).toBe(0);
      });

      // The same with a sibling that refuses the connection: its retries, not its places, are what take time, and
      // the healthy webhook has everything before the first of them is sent.
      it("delivers a session's receipts to a healthy webhook before a refusing sibling retries", async () => {
        const original = (configService.get as jest.Mock).getMockImplementation() as (key: string) => unknown;
        (configService.get as jest.Mock).mockImplementation((key: string, def?: unknown) =>
          key === 'webhook.retryDelay' ? 400 : (original(key) ?? def),
        );
        try {
          internals().dispatchLimiter = new ConcurrencyLimiter(16, 8); // two places per webhook
          hooksBySession['sess-m'] = [
            createMockWebhook({ id: 'wh-ok', url: 'https://ok.example/hook', events: ['message.receipt'] }),
            createMockWebhook({
              id: 'wh-refusing',
              url: 'https://failing.example/hook',
              events: ['message.receipt'],
              retryCount: 2,
            }),
          ];
          const ok = () => urlsCalled().filter(url => url === 'https://ok.example/hook').length;
          const refusing = () => urlsCalled().filter(url => url === 'https://failing.example/hook').length;

          const receipts = burst(8, 'sess-m');
          await settle(() => ok() === 8);

          expect(ok()).toBe(8);
          // Two places for the refusing webhook, each used for a first attempt that was refused; no retry yet.
          expect(refusing()).toBe(2);

          await Promise.all(receipts);
          expect(refusing()).toBe(16);
        } finally {
          (configService.get as jest.Mock).mockImplementation(original);
        }
      });

      it("drops a webhook's excess receipts without touching its sibling's", async () => {
        internals().dispatchLimiter = new ConcurrencyLimiter(16, 8); // two places to run and six to wait per webhook
        hooksBySession['sess-m'] = [
          createMockWebhook({ id: 'wh-ok', url: 'https://ok.example/hook', events: ['message.receipt'] }),
          createMockWebhook({ id: 'wh-dead', url: 'https://receipt.dead.example/hook', events: ['message.receipt'] }),
        ];
        const warn = warnSpy();
        const dropsBefore = getWebhookDeliveryFailuresTotal();

        const receipts = burst(10, 'sess-m');
        await settle(() => warn.mock.calls.length > 0);
        await drain(receipts);

        // Eight of the ten are admitted to each webhook; the two over the bound are dropped for each.
        expect(urlsCalled().filter(url => url === 'https://ok.example/hook')).toHaveLength(8);
        expect(urlsCalled().filter(url => url.startsWith('https://receipt.'))).toHaveLength(8);
        expect(getWebhookDeliveryFailuresTotal() - dropsBefore).toBe(4);
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            action: 'webhook_opt_in_dropped',
            sessionId: 'sess-m',
            webhookId: 'wh-ok',
            dropped: 2,
          }),
        );
      });

      it('forgets a session once its events have settled, and counts the next burst afresh', async () => {
        const warn = warnSpy();
        for (let round = 0; round < 2; round++) {
          const receipts = burst(10);
          await settle(() => hangingReceipts.length > 2);
          await drain(receipts);
          expect((service as unknown as StageInternals).optInStages.size).toBe(0);
          expect((service as unknown as StageInternals).optInSessionStages.size).toBe(0);
        }

        expect(urlsCalled()).toHaveLength(16);
        expect(warn.mock.calls.filter(([, meta]) => (meta as { dropped?: number }).dropped === 2)).toHaveLength(2);
      });

      it('keeps at least one place to run and one to wait however small the pool', async () => {
        internals().dispatchLimiter = new ConcurrencyLimiter(1, 0);
        internals().dispatchMaxQueued = 0;
        const dropsBefore = getWebhookDeliveryFailuresTotal();

        await drain(burst(3));

        expect(urlsCalled()).toHaveLength(2);
        expect(getWebhookDeliveryFailuresTotal() - dropsBefore).toBe(1);
      });

      it('drops the events still waiting at shutdown without counting or recording them', async () => {
        (configService.get as jest.Mock).mockImplementation(<T>(key: string, def?: T): T | boolean | number =>
          key === 'webhook.shutdownDrainMs' ? 100 : key === 'queue.enabled' ? false : (def as T),
        );
        const warn = warnSpy();
        const dropsBefore = getWebhookDeliveryFailuresTotal();
        const receipts = burst(14);
        await settle(() => hangingReceipts.length > 2);

        await service.onModuleDestroy();
        await drain(receipts);

        // The two that were running finish; the six that waited are gone, and only the six over the bound were
        // counted and reported.
        expect(urlsCalled()).toHaveLength(2);
        expect(getWebhookDeliveryFailuresTotal() - dropsBefore).toBe(6);
        expect(insertedFailures).toEqual([]);
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ action: 'webhook_opt_in_dropped', dropped: 6 }),
        );
      });

      it('gives its place back when a dispatch throws', async () => {
        const original = (configService.get as jest.Mock).getMockImplementation() as (key: string) => unknown;
        (configService.get as jest.Mock).mockImplementation((key: string, def?: unknown) => {
          if (key === 'webhook.mediaInlineMaxBytes') throw new Error('config unavailable');
          return original(key) ?? def;
        });
        const thrown = await Promise.allSettled(burst(8));
        (configService.get as jest.Mock).mockImplementation(original);

        // It is not the stage's to hide: every dispatch reports it.
        expect(thrown.map(result => result.status)).toEqual(Array(8).fill('rejected'));

        const receipts = burst(2);
        await settle(() => hangingReceipts.length > 1);

        expect(hangingReceipts).toHaveLength(2);
        await drain(receipts);
      });

      it("reports the failure of both of a session's webhooks to the caller", async () => {
        const original = (configService.get as jest.Mock).getMockImplementation() as (key: string) => unknown;
        (configService.get as jest.Mock).mockImplementation((key: string, def?: unknown) => {
          if (key === 'webhook.mediaInlineMaxBytes') throw new Error('config unavailable');
          return original(key) ?? def;
        });
        hooksBySession['sess-m'] = [
          createMockWebhook({ id: 'wh-m1', url: 'https://one.example/hook', events: ['message.receipt'] }),
          createMockWebhook({ id: 'wh-m2', url: 'https://two.example/hook', events: ['message.receipt'] }),
        ];
        try {
          const thrown = await Promise.allSettled(burst(4, 'sess-m'));

          expect(thrown.map(result => result.status)).toEqual(Array(4).fill('rejected'));
          expect(thrown.map(result => (result as PromiseRejectedResult).reason as Error)).toEqual(
            Array(4).fill(expect.objectContaining({ message: 'config unavailable' })),
          );
        } finally {
          (configService.get as jest.Mock).mockImplementation(original);
        }
      });

      // Only one of the two deliveries fails, once as the first webhook and once as the second: a dispatch that looked
      // at the first result only would hide the second. The webhooks' fan-outs start in the order they are listed,
      // and each reads the inline media cap once, so the nth read stands for the nth webhook.
      it.each([1, 2])(
        "reports the failure of only webhook number %i of a session's two to the caller",
        async failing => {
          const original = (configService.get as jest.Mock).getMockImplementation() as (key: string) => unknown;
          let reads = 0;
          (configService.get as jest.Mock).mockImplementation((key: string, def?: unknown) => {
            if (key === 'webhook.mediaInlineMaxBytes' && ++reads === failing) throw new Error('config unavailable');
            return original(key) ?? def;
          });
          hooksBySession['sess-m'] = [
            createMockWebhook({ id: 'wh-m1', url: 'https://one.example/hook', events: ['message.receipt'] }),
            createMockWebhook({ id: 'wh-m2', url: 'https://two.example/hook', events: ['message.receipt'] }),
          ];
          mockFetch.mockResolvedValue({ ok: true, status: 200 });
          try {
            await expect(service.dispatch('sess-m', 'message.receipt', receipt(1))).rejects.toThrow(
              'config unavailable',
            );

            // The other webhook's delivery was not held back by it.
            expect(urlsCalled()).toEqual([failing === 1 ? 'https://two.example/hook' : 'https://one.example/hook']);
          } finally {
            (configService.get as jest.Mock).mockImplementation(original);
          }
        },
      );

      // fanOut waits on its own deliveries with Promise.allSettled; a session with several receipt webhooks waits
      // on the deliveries of its stages with one more. A single webhook has nothing to collect: it is passed
      // straight through, which keeps what waits in a stage to a closure instead of a closure and a suspended frame.
      it('passes a single webhook straight through its stage, and collects only when there are several', async () => {
        hooksBySession['sess-m'] = [
          createMockWebhook({ id: 'wh-m1', url: 'https://one.example/hook', events: ['message.receipt'] }),
          createMockWebhook({ id: 'wh-m2', url: 'https://two.example/hook', events: ['message.receipt'] }),
        ];
        const allSettled = jest.spyOn(Promise, 'allSettled');
        try {
          await service.dispatch('sess-q', 'message.receipt', receipt(1));
          const forOne = allSettled.mock.calls.length;
          allSettled.mockClear();
          await service.dispatch('sess-m', 'message.receipt', receipt(1));
          const forTwo = allSettled.mock.calls.length;

          // One call per fanOut, plus the one that collects the stages of a session with several webhooks.
          expect(forOne).toBe(1);
          expect(forTwo).toBe(3);
        } finally {
          allSettled.mockRestore();
        }
      });

      it('never holds back an event that is not opt-in', async () => {
        await Promise.all(Array.from({ length: 6 }, () => service.dispatch('sess-o', 'message.received', {})));

        expect(urlsCalled()).toHaveLength(6);
        expect(insertedFailures).toEqual([]);
      });

      // The sizes an operator gets by default: a flush of 500 receipts is delivered in full, and a flush of 2000
      // delivers the 4 that run and the 750 that wait.
      describe('with the default dispatch settings', () => {
        beforeEach(() => {
          internals().dispatchLimiter = new ConcurrencyLimiter(16, 1000);
          internals().dispatchMaxQueued = 1000;
          mockFetch.mockResolvedValue({ ok: true, status: 200 });
        });

        it('delivers a flush of 500 receipts from one session in full', async () => {
          const dropsBefore = getWebhookDeliveryFailuresTotal();

          await Promise.all(burst(500));

          expect(urlsCalled()).toHaveLength(500);
          expect(insertedFailures).toEqual([]);
          expect(getWebhookDeliveryFailuresTotal()).toBe(dropsBefore);
        });

        it('delivers at least 750 of a flush of 2000 and counts every other one as dropped', async () => {
          const dropsBefore = getWebhookDeliveryFailuresTotal();

          await Promise.all(burst(2000));

          expect(urlsCalled()).toHaveLength(754);
          expect(outboxService.open).toHaveBeenCalledTimes(754);
          expect(insertedFailures).toEqual([]);
          expect(getWebhookDeliveryFailuresTotal() - dropsBefore).toBe(2000 - 754);
        });
      });
    });
  });

  describe('delivery-failure dead-letter', () => {
    it('records a durable failure when a direct delivery exhausts its retries', async () => {
      const webhook = createMockWebhook({ events: ['message.received'], retryCount: 1 });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (hookManager.execute as jest.Mock).mockResolvedValue({
        continue: true,
        data: {
          payload: {
            event: 'message.received',
            timestamp: '',
            sessionId: 'sess-1',
            idempotencyKey: 'k',
            deliveryId: 'd',
            data: {},
          },
        },
      });
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

      const failuresBefore = getWebhookDeliveryFailuresTotal();
      await service.dispatch('sess-1', 'message.received', {});

      expect(failureRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          webhookId: webhook.id,
          attempts: 1,
          lastStatusCode: 500,
          lastError: 'HTTP 500: Server Error',
        }),
      );
      // The terminal failure also bumps the Prometheus counter exactly once.
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore + 1);
      mockFetch.mockReset();
    });

    it('clears every failure row of a delivery once a direct replay delivers it', async () => {
      // The shed row and an earlier failed replay's row both list the event as lost, and the
      // receiver now has it. A row of another delivery of the same webhook stays.
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'] });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 0,
      });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'shed-key',
        attempts: 3,
      });
      await failureRepository.insert!({
        webhookId: 'wh-1',
        event: 'message.received',
        idempotencyKey: 'other-key',
        attempts: 3,
      });
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await expect(service.redeliver(webhook, 'sess-1', 'message.received', 'shed-key', {})).resolves.toBe('delivered');

      expect(insertedFailures).toEqual([expect.objectContaining({ idempotencyKey: 'other-key' })]);
      mockFetch.mockReset();
    });

    it('keeps a delivered outcome when clearing its failure rows fails', async () => {
      const webhook = createMockWebhook({ id: 'wh-1', events: ['message.received'], retryCount: 3 });
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      (failureRepository.delete as jest.Mock).mockRejectedValueOnce(new Error('db down'));
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      await expect(service.redeliver(webhook, 'sess-1', 'message.received', 'k', {})).resolves.toBe('delivered');

      // One POST, no retry, and no dead-letter row for an event the receiver accepted.
      expect(failureRepository.delete).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(failureRepository.insert).not.toHaveBeenCalled();
      mockFetch.mockReset();
    });
  });

  describe('failingWebhooks cap and forgetWebhook', () => {
    it('caps failingWebhooks at 10_000 with LRU recency refresh and removes entries via forgetWebhook()', async () => {
      const internal = service as unknown as { failingWebhooks: Map<string, string> };
      for (let i = 0; i < 10_000; i++) {
        internal.failingWebhooks.set(`wh-${i}`, 'sess-1');
      }
      expect(internal.failingWebhooks.size).toBe(10_000);

      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });

      // Repeat failure on wh-0 refreshes its recency so wh-1 becomes oldest.
      const wh0 = createMockWebhook({ id: 'wh-0', retryCount: 1 });
      await service.redeliver(wh0, 'sess-1', 'message.received', 'k0', {});

      // New failing webhook wh-10000 evicts wh-1 while keeping wh-0 and wh-10000.
      const whNew = createMockWebhook({ id: 'wh-10000', retryCount: 1 });
      await service.redeliver(whNew, 'sess-1', 'message.received', 'knew', {});

      expect(internal.failingWebhooks.size).toBe(10_000);
      expect(internal.failingWebhooks.has('wh-0')).toBe(true);
      expect(internal.failingWebhooks.has('wh-1')).toBe(false);
      expect(internal.failingWebhooks.has('wh-10000')).toBe(true);

      // forgetWebhook immediately drops a deleted webhook from failingWebhooks.
      service.forgetWebhook('wh-10000');
      expect(internal.failingWebhooks.has('wh-10000')).toBe(false);
      mockFetch.mockReset();
    });
  });

  describe('hold-wait delay floor and finiteness guard', () => {
    it.each([
      [0, 1000],
      [-100, 1000],
      [Number.NaN, 1000],
      [Number.POSITIVE_INFINITY, 1000],
      [10, 1000],
      [3_000_000_000, 2_147_483_647],
    ])('clamps hold-wait delay to %i ms when webhook.retryDelay is %s', async (configuredDelay, expectedDelay) => {
      const webhook = createMockWebhook({ id: 'wh-hold', events: ['message.received'], retryCount: 2 });
      (repository.find as jest.Mock).mockResolvedValue([webhook]);
      (repository.findOne as jest.Mock).mockResolvedValue(webhook);
      (hookManager.execute as jest.Mock).mockResolvedValue({ continue: true, data: {} });
      (configService.get as jest.Mock).mockImplementation(<T>(key: string, defaultValue?: T) => {
        if (key === 'webhook.retryDelay') return configuredDelay;
        if (key === 'webhook.timeout') return 5000;
        if (key === 'queue.enabled') return false;
        return defaultValue;
      });

      let holding = true;
      outboxService.isMessageHeld.mockImplementation(() => holding);
      outboxService.currentMessagePayload.mockResolvedValue(undefined);

      const observedDelays: number[] = [];
      const backoff = sleep as unknown as jest.Mock;
      const realSleep = backoff.getMockImplementation();
      backoff.mockImplementation((ms: number) => {
        observedDelays.push(ms);
        holding = false;
        return Promise.resolve();
      });
      const mockFetch = undiciFetch as jest.Mock;
      mockFetch.mockReset();
      mockFetch.mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce({ ok: true, status: 200 });

      try {
        // Exercise initial hold-wait path (deliverToWebhook)
        await service.dispatch('sess-1', 'message.received', { id: 'M-hold-1', body: 'hi' });
        expect(observedDelays[0]).toBe(expectedDelay);

        // Exercise retry hold-wait path (deliverWebhook)
        observedDelays.length = 0;
        holding = false;
        let attempts = 0;
        mockFetch.mockReset();
        mockFetch.mockImplementation(() => {
          attempts++;
          if (attempts === 1) {
            holding = true;
            return Promise.reject(new Error('receiver down'));
          }
          return Promise.resolve({ ok: true, status: 200 });
        });
        backoff.mockImplementation((ms: number) => {
          observedDelays.push(ms);
          // First backoff is the retry delay between attempt 1 and attempt 2; second is the hold-wait.
          if (observedDelays.length >= 2) holding = false;
          return Promise.resolve();
        });

        await expect(
          service.redeliver(webhook, 'sess-1', 'message.received', 'msg_sess-1_M-hold-2_wh-hold', {
            id: 'M-hold-2',
            body: 'hi',
          }),
        ).resolves.toBe('delivered');
        expect(observedDelays.length).toBeGreaterThanOrEqual(2);
        expect(observedDelays[1]).toBe(expectedDelay);
      } finally {
        backoff.mockImplementation(realSleep);
        mockFetch.mockReset();
      }
    });
  });

  describe('Note-to-Self cross-event outbox collision (SQLite)', () => {
    let ds: DataSource;
    let realOutbox: WebhookOutboxService;
    let delivery: WebhookDeliveryService;
    let queueStub: {
      add: jest.Mock;
      waitUntilReady: jest.Mock;
      getJob: jest.Mock;
      toKey: (t: string) => string;
      getBackend: () => { client: Promise<Record<string, jest.Mock>> };
    };
    let queuedJobData: Map<string, WebhookJobData>;
    let wh: Webhook;

    beforeEach(async () => {
      ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session, Webhook, WebhookOutboxEvent, WebhookDeliveryFailure],
        synchronize: true,
      }).initialize();
      const session = await ds.getRepository(Session).save({ name: 'self-sess' });
      wh = await ds.getRepository(Webhook).save({
        sessionId: session.id,
        url: 'https://example.com/hook',
        events: ['message.received', 'message.sent'],
        active: true,
        retryCount: 3,
      });
      realOutbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));
      queuedJobData = new Map();
      const redisClient = { set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
      queueStub = {
        add: jest.fn((_name: string, data: WebhookJobData, opts: { jobId: string }) => {
          queuedJobData.set(opts.jobId, data);
          return Promise.resolve({ id: opts.jobId, data });
        }),
        waitUntilReady: jest.fn().mockResolvedValue(undefined),
        getJob: jest.fn((id: string) => {
          const data = queuedJobData.get(id);
          if (!data) return Promise.resolve(null);
          return Promise.resolve({
            id,
            data,
            getState: jest.fn().mockResolvedValue('waiting'),
            updateData: jest.fn((next: WebhookJobData) => {
              queuedJobData.set(id, next);
              return Promise.resolve();
            }),
          });
        }),
        toKey: (type: string) => `bull:webhook:${type}`,
        getBackend: () => ({ client: Promise.resolve(redisClient) }),
      };

      const cfg = {
        get: jest.fn(<T>(key: string, def?: T): T => {
          if (key === 'queue.enabled') return true as unknown as T;
          if (key === 'webhook.timeout') return 5000 as unknown as T;
          if (key === 'webhook.retryDelay') return 5000 as unknown as T;
          if (key === 'webhook.maxConcurrent') return 10 as unknown as T;
          if (key === 'webhook.maxPending') return 100 as unknown as T;
          if (key === 'webhook.maxPayloadBytes') return (1024 * 1024) as unknown as T;
          if (key === 'webhook.mediaInlineMaxBytes') return (256 * 1024) as unknown as T;
          if (key === 'webhook.failurePayloadRetentionHours') return 0 as unknown as T;
          return def as T;
        }),
      };

      const mod = await Test.createTestingModule({
        providers: [
          WebhookDeliveryService,
          { provide: getRepositoryToken(Webhook, 'data'), useValue: ds.getRepository(Webhook) },
          {
            provide: getRepositoryToken(WebhookDeliveryFailure, 'data'),
            useValue: ds.getRepository(WebhookDeliveryFailure),
          },
          { provide: WebhookOutboxService, useValue: realOutbox },
          { provide: ConfigService, useValue: cfg },
          { provide: HookManager, useValue: hookManager },
          { provide: LidMappingStoreService, useValue: lidStore },
          { provide: getQueueToken(QUEUE_NAMES.WEBHOOK), useValue: queueStub },
        ],
      }).compile();
      delivery = mod.get<WebhookDeliveryService>(WebhookDeliveryService);
    });

    afterEach(async () => {
      stopRecovery(delivery.recoveryQueue());
      await delivery.onModuleDestroy();
      await realOutbox.onModuleDestroy();
      await ds.destroy();
    });

    it('holds secondary Note-to-Self event in unwritten, populates job.data.unwritten, and revokes both without corrupting primary outbox row', async () => {
      const note = {
        id: 'NOTE-SELF-1',
        chatId: '628111@c.us',
        from: '628111@c.us',
        to: '628111@c.us',
        fromMe: true,
        type: 'text',
        body: 'secret note',
      };

      await delivery.dispatch(wh.sessionId, 'message.received', note);
      await delivery.dispatch(wh.sessionId, 'message.sent', note);

      expect(queueStub.add).toHaveBeenCalledTimes(2);
      const recvCall = queueStub.add.mock.calls[0] as [string, WebhookJobData, { jobId: string }];
      const sentCall = queueStub.add.mock.calls[1] as [string, WebhookJobData, { jobId: string }];
      const key = recvCall[1].payload.idempotencyKey;
      expect(sentCall[1].payload.idempotencyKey).toBe(key);

      // message.received owns the DB outbox row and keeps its own deliveryId; message.sent did not overwrite it.
      const row = await ds.getRepository(WebhookOutboxEvent).findOneByOrFail({
        webhookId: wh.id,
        idempotencyKey: key,
      });
      expect(row.event).toBe('message.received');
      expect(row.state).toBe('queued');
      expect(row.deliveryId).toBe(recvCall[2].jobId);

      // message.sent is held in unwritten and its BullMQ job carries both unwritten and baseHash.
      expect(recvCall[1].unwritten).toBeUndefined();
      expect(sentCall[1].unwritten).toMatchObject({ id: 'NOTE-SELF-1', body: 'secret note' });
      expect(sentCall[1].baseHash).toBe(dataHash(sentCall[1].unwritten!));
      expect(realOutbox.hasUnwritten(wh.id, key, 'message.sent')).toBe(true);

      // Revoking retracts BOTH message.received (DB row) and message.sent (unwritten copy + Redis job mark).
      await delivery.changeMessageCopies(wh.sessionId, 'NOTE-SELF-1', { kind: 'close' });
      expect(await realOutbox.currentMessagePayload(wh.id, key, 'message.received')).toBeNull();
      expect(await realOutbox.currentMessagePayload(wh.id, key, 'message.sent')).toBeNull();
      // Let queuedCopyChanged's async job.updateData settle.
      await new Promise(resolve => setImmediate(resolve));
      expect(queuedJobData.get(sentCall[2].jobId)?.unwrittenChange).toBeNull();
    });

    it('rewrites both message.received and message.sent when a Note-to-Self message is edited', async () => {
      const note = {
        id: 'NOTE-SELF-2',
        chatId: '628111@c.us',
        from: '628111@c.us',
        to: '628111@c.us',
        fromMe: true,
        type: 'text',
        body: 'initial note',
      };

      await delivery.dispatch(wh.sessionId, 'message.received', note);
      await delivery.dispatch(wh.sessionId, 'message.sent', note);

      const recvCall = queueStub.add.mock.calls[0] as [string, WebhookJobData, { jobId: string }];
      const sentCall = queueStub.add.mock.calls[1] as [string, WebhookJobData, { jobId: string }];
      const key = recvCall[1].payload.idempotencyKey;

      await delivery.changeMessageCopies(wh.sessionId, 'NOTE-SELF-2', { kind: 'rewrite', body: 'edited note' });

      expect(await realOutbox.currentMessagePayload(wh.id, key, 'message.received')).toMatchObject({
        id: 'NOTE-SELF-2',
        body: 'edited note',
        edited: true,
      });
      expect(await realOutbox.currentMessagePayload(wh.id, key, 'message.sent')).toMatchObject({
        id: 'NOTE-SELF-2',
        body: 'edited note',
        edited: true,
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(queuedJobData.get(sentCall[2].jobId)?.unwrittenChange).toMatchObject({
        id: 'NOTE-SELF-2',
        body: 'edited note',
        edited: true,
      });
    });
  });

  describe('revoke-suppression parity on direct failure, lost copy, redrive, and replay exhaustion', () => {
    const mockFetch = undiciFetch as jest.Mock;
    let ds: DataSource;
    let realOutbox: WebhookOutboxService;
    let delivery: WebhookDeliveryService;
    let wh: Webhook;
    let failuresRepo: Repository<WebhookDeliveryFailure>;

    let failurePayloadRetentionHours: number;

    beforeEach(async () => {
      mockFetch.mockReset();
      failurePayloadRetentionHours = 24;
      ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session, Webhook, WebhookOutboxEvent, WebhookDeliveryFailure],
        synchronize: true,
      }).initialize();
      const session = await ds.getRepository(Session).save({ name: 'revoke-parity-sess' });
      wh = await ds.getRepository(Webhook).save({
        sessionId: session.id,
        url: 'https://example.com/hook',
        events: ['message.received', 'message.sent'],
        active: true,
        retryCount: 1,
      });
      failuresRepo = ds.getRepository(WebhookDeliveryFailure);
      realOutbox = new WebhookOutboxService(ds.getRepository(WebhookOutboxEvent));

      const cfg = {
        get: jest.fn(<T>(key: string, def?: T): T => {
          if (key === 'queue.enabled') return false as unknown as T;
          if (key === 'webhook.timeout') return 5000 as unknown as T;
          if (key === 'webhook.retryDelay') return 50 as unknown as T;
          if (key === 'webhook.maxConcurrent') return 10 as unknown as T;
          if (key === 'webhook.maxPending') return 100 as unknown as T;
          if (key === 'webhook.maxPayloadBytes') return (1024 * 1024) as unknown as T;
          if (key === 'webhook.mediaInlineMaxBytes') return (256 * 1024) as unknown as T;
          if (key === 'webhook.failurePayloadRetentionHours') return failurePayloadRetentionHours as unknown as T;
          return def as T;
        }),
      };

      const mod = await Test.createTestingModule({
        providers: [
          WebhookDeliveryService,
          { provide: getRepositoryToken(Webhook, 'data'), useValue: ds.getRepository(Webhook) },
          { provide: getRepositoryToken(WebhookDeliveryFailure, 'data'), useValue: failuresRepo },
          { provide: WebhookOutboxService, useValue: realOutbox },
          { provide: ConfigService, useValue: cfg },
          {
            provide: HookManager,
            useValue: {
              execute: jest.fn((_event: string, data: unknown) => Promise.resolve({ continue: true, data })),
            },
          },
          { provide: LidMappingStoreService, useValue: lidStore },
        ],
      }).compile();
      delivery = mod.get<WebhookDeliveryService>(WebhookDeliveryService);
    });

    afterEach(async () => {
      mockFetch.mockReset();
      stopRecovery(delivery.recoveryQueue());
      await delivery.onModuleDestroy();
      await realOutbox.onModuleDestroy();
      await ds.destroy();
    });

    it('does not re-persist a cleared failure payload when a fromKeptCopy redeliver fails', async () => {
      const key = `msg_${wh.sessionId}_m-redrive_${wh.id}`;
      const existing = await failuresRepo.save(
        failuresRepo.create({
          webhookId: wh.id,
          sessionId: wh.sessionId,
          event: 'message.received',
          url: wh.url,
          idempotencyKey: key,
          attempts: 2,
          lastError: 'HTTP 503: down',
          payload: null,
        }),
      );
      mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });

      const outcome = await delivery.redeliver(
        wh,
        wh.sessionId,
        'message.received',
        key,
        { id: 'm-redrive', body: 'secret revoked text' },
        { singleAttempt: true, fromKeptCopy: true },
      );

      expect(outcome).toBe('failed');
      const reloaded = await failuresRepo
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.id = :id', { id: existing.id })
        .getOneOrFail();
      expect(reloaded.attempts).toBe(3);
      expect(reloaded.payload).toBeNull();
    });

    it.each(['normal', 'unread'] as const)(
      'withholds failure payload in deliverWebhook when the message is held (%s outbox read)',
      async mode => {
        const msgId = `m-held-${mode}`;
        const key = `msg_${wh.sessionId}_${msgId}_${wh.id}`;
        await realOutbox.open({
          webhookId: wh.id,
          sessionId: wh.sessionId,
          event: 'message.received',
          idempotencyKey: key,
          deliveryId: `del-${mode}`,
          payload: { id: msgId, body: 'sensitive body' },
        });
        if (mode === 'unread') {
          jest.spyOn(realOutbox, 'currentMessagePayload').mockRejectedValue(new Error('db busy'));
        }
        mockFetch.mockImplementation(() => {
          realOutbox.holdMessage(wh.sessionId, msgId, 'revoke');
          return Promise.resolve({ ok: false, status: 503, statusText: 'Service Unavailable' });
        });

        const outcome = await delivery.redeliver(
          wh,
          wh.sessionId,
          'message.received',
          key,
          { id: msgId, body: 'sensitive body' },
          { singleAttempt: true },
        );

        expect(outcome).toBe('failed');
        const row = await failuresRepo
          .createQueryBuilder('f')
          .addSelect('f.payload')
          .where('f.idempotencyKey = :key', { key })
          .getOneOrFail();
        expect(row.payload).toBeNull();
      },
    );

    it('withholds failure payload in lostCopyFailure when the message is held', async () => {
      const msgId = 'm-lost-held';
      const key = `msg_${wh.sessionId}_${msgId}_${wh.id}`;
      jest.spyOn(realOutbox, 'unwrittenCopy').mockReturnValue({ id: msgId, body: 'secret' });
      realOutbox.holdMessage(wh.sessionId, msgId, 'revoke');

      const lostCopyFailure = (
        delivery as unknown as {
          lostCopyFailure: (
            webhook: Webhook,
            payload: WebhookPayload,
            attempts: number,
            replayData?: Record<string, unknown>,
          ) => Promise<Error>;
        }
      ).lostCopyFailure.bind(delivery);

      const err = await lostCopyFailure(
        wh,
        {
          event: 'message.received',
          data: { id: msgId, body: 'secret' },
          timestamp: new Date().toISOString(),
          sessionId: wh.sessionId,
          idempotencyKey: key,
          deliveryId: 'del-lost-held',
        },
        1,
        { id: msgId, body: 'secret' },
      );

      expect(err).toBeInstanceOf(Error);
      const row = await failuresRepo
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key })
        .getOneOrFail();
      expect(row.payload).toBeNull();
    });

    it('withholds failure payload in deliverWebhook when outbox read is unread even without a local hold', async () => {
      const msgId = 'm-unread-no-hold';
      const key = `msg_${wh.sessionId}_${msgId}_${wh.id}`;
      await realOutbox.open({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: key,
        deliveryId: 'del-unread-no-hold',
        payload: { id: msgId, body: 'sensitive body' },
      });
      jest.spyOn(realOutbox, 'currentMessagePayload').mockRejectedValue(new Error('db busy'));
      mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });

      const outcome = await delivery.redeliver(
        wh,
        wh.sessionId,
        'message.received',
        key,
        { id: msgId, body: 'sensitive body' },
        { singleAttempt: true },
      );

      expect(outcome).toBe('failed');
      const row = await failuresRepo
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key })
        .getOneOrFail();
      expect(row.payload).toBeNull();
    });

    it('defers exhaustion on held or unread messages, skips closed rows without metrics, and preserves lost/edited payload semantics', async () => {
      const makeRow = (msgId: string, body: string) => ({
        id: `ob-${msgId}`,
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: `msg_${wh.sessionId}_${msgId}_${wh.id}`,
        payload: { id: msgId, body },
        attempts: 5,
      });

      // 1. Held message: returns false so reconciler keeps the outbox row open until the hold clears.
      const heldRow = makeRow('m-exh-held', 'secret held');
      await realOutbox.open({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: heldRow.idempotencyKey,
        deliveryId: 'del-exh-held',
        payload: heldRow.payload,
      });
      realOutbox.holdMessage(wh.sessionId, 'm-exh-held', 'revoke');
      expect(await delivery.recordReplayExhaustion(heldRow, wh.url)).toBe(false);
      expect(await failuresRepo.count({ where: { idempotencyKey: heldRow.idempotencyKey } })).toBe(0);
      // Once the hold clears with the row still open, exhaustion records the failure with payload intact.
      realOutbox.holdMessage(wh.sessionId, 'm-exh-held', false);
      expect(await delivery.recordReplayExhaustion(heldRow, wh.url)).toBe(true);
      const unheldFailure = await failuresRepo
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key: heldRow.idempotencyKey })
        .getOneOrFail();
      expect(unheldFailure.payload).toEqual(heldRow.payload);

      // 2. Closed (delivered or revoked) outbox row: returns true with no failure row and no metric increment.
      const closedRow = makeRow('m-exh-closed', 'secret revoked');
      await realOutbox.open({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: closedRow.idempotencyKey,
        deliveryId: 'del-exh-closed',
        payload: closedRow.payload,
      });
      await realOutbox.close(wh.id, closedRow.idempotencyKey, 'dispatched', 'message.received');
      const failuresBeforeClosed = getWebhookDeliveryFailuresTotal();
      expect(await delivery.recordReplayExhaustion(closedRow, wh.url)).toBe(true);
      expect(await failuresRepo.count({ where: { idempotencyKey: closedRow.idempotencyKey } })).toBe(0);
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBeforeClosed);

      // 3. Unread outbox row (DB error): returns false without writing a payload-less failure row.
      const unreadRow = makeRow('m-exh-unread', 'secret unread');
      jest.spyOn(realOutbox, 'currentMessagePayload').mockRejectedValueOnce(new Error('db busy'));
      expect(await delivery.recordReplayExhaustion(unreadRow, wh.url)).toBe(false);
      expect(await failuresRepo.count({ where: { idempotencyKey: unreadRow.idempotencyKey } })).toBe(0);

      // 4. Lost copy with unwrittenCopy === null: records failure row with null payload.
      const lostRow = makeRow('m-exh-lost', 'secret lost');
      jest.spyOn(realOutbox, 'currentMessagePayload').mockResolvedValueOnce('lost');
      jest.spyOn(realOutbox, 'unwrittenCopy').mockReturnValueOnce(null);
      expect(await delivery.recordReplayExhaustion(lostRow, wh.url)).toBe(true);
      const lostFailure = await failuresRepo
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key: lostRow.idempotencyKey })
        .getOneOrFail();
      expect(lostFailure.payload).toBeNull();

      // 5. Rewritten (edited) outbox row: persists the rewritten payload.
      const editedRow = makeRow('m-exh-edited', 'original text');
      await realOutbox.open({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: editedRow.idempotencyKey,
        deliveryId: 'del-exh-edited',
        payload: { id: 'm-exh-edited', body: 'edited text', edited: true },
      });
      expect(await delivery.recordReplayExhaustion(editedRow, wh.url)).toBe(true);
      const editedFailure = await failuresRepo
        .createQueryBuilder('f')
        .addSelect('f.payload')
        .where('f.idempotencyKey = :key', { key: editedRow.idempotencyKey })
        .getOneOrFail();
      expect(editedFailure.payload).toEqual({ id: 'm-exh-edited', body: 'edited text', edited: true });
    });

    it('inspects held, unread, and closed outbox state on recordReplayExhaustion even when payload retention is off', async () => {
      failurePayloadRetentionHours = 0;
      const makeRow = (msgId: string, body: string) => ({
        id: `ob-${msgId}`,
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: `msg_${wh.sessionId}_${msgId}_${wh.id}`,
        payload: { id: msgId, body },
        attempts: 5,
      });

      const heldRow = makeRow('m-noret-held', 'held');
      realOutbox.holdMessage(wh.sessionId, 'm-noret-held', 'revoke');
      expect(await delivery.recordReplayExhaustion(heldRow, wh.url)).toBe(false);
      expect(await failuresRepo.count({ where: { idempotencyKey: heldRow.idempotencyKey } })).toBe(0);

      const unreadRow = makeRow('m-noret-unread', 'unread');
      jest.spyOn(realOutbox, 'currentMessagePayload').mockRejectedValueOnce(new Error('db busy'));
      expect(await delivery.recordReplayExhaustion(unreadRow, wh.url)).toBe(false);
      expect(await failuresRepo.count({ where: { idempotencyKey: unreadRow.idempotencyKey } })).toBe(0);

      const closedRow = makeRow('m-noret-closed', 'closed');
      await realOutbox.open({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: closedRow.idempotencyKey,
        deliveryId: 'del-noret-closed',
        payload: closedRow.payload,
      });
      await realOutbox.close(wh.id, closedRow.idempotencyKey, 'dispatched', 'message.received');
      const failuresBefore = getWebhookDeliveryFailuresTotal();
      expect(await delivery.recordReplayExhaustion(closedRow, wh.url)).toBe(true);
      expect(await failuresRepo.count({ where: { idempotencyKey: closedRow.idempotencyKey } })).toBe(0);
      expect(getWebhookDeliveryFailuresTotal()).toBe(failuresBefore);
    });

    it('isolates isLocallyPending and recordReplayExhaustion by event when two events share an idempotencyKey', async () => {
      const pendingMap = (delivery as unknown as { locallyPending: Map<string, Map<string, number>> }).locallyPending;
      pendingMap.set('nts-key', new Map([['message.sent', 1]]));
      try {
        expect(delivery.isLocallyPending('nts-key')).toBe(true);
        expect(delivery.isLocallyPending('nts-key', 'message.sent')).toBe(true);
        expect(delivery.isLocallyPending('nts-key', 'message.received')).toBe(false);
      } finally {
        pendingMap.delete('nts-key');
      }

      // Existing terminal failure and unsent row for message.sent must not suppress or bleed into message.received.
      const sharedKey = `msg_${wh.sessionId}_m-nts-1_${wh.id}`;
      await failuresRepo.insert({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.sent',
        url: wh.url,
        idempotencyKey: sharedKey,
        attempts: 3,
        lastStatusCode: 503,
        lastError: 'HTTP 503: sent failed',
      });
      await failuresRepo.insert({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.sent',
        url: wh.url,
        idempotencyKey: sharedKey,
        attempts: 0,
        lastStatusCode: null,
        lastError: 'sent shed reason',
      });

      const recvRow = {
        id: 'ob-nts-recv',
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: sharedKey,
        payload: { id: 'm-nts-1', body: 'note to self' },
        attempts: 5,
      };
      await realOutbox.open({
        webhookId: wh.id,
        sessionId: wh.sessionId,
        event: 'message.received',
        idempotencyKey: sharedKey,
        deliveryId: 'del-nts-recv',
        payload: recvRow.payload,
      });

      expect(await delivery.recordReplayExhaustion(recvRow, wh.url)).toBe(true);
      const recvFailure = await failuresRepo.findOneOrFail({
        where: { webhookId: wh.id, idempotencyKey: sharedKey, event: 'message.received' },
      });
      expect(recvFailure.attempts).toBe(5);
      expect(recvFailure.lastError).toBe('Webhook replay budget exhausted');

      // When the outbox row closes as 'failed' (terminal delivery failure), clearExhaustionIfSettled must keep the failure row.
      await realOutbox.close(wh.id, sharedKey, 'failed', 'message.received');
      await delivery.clearExhaustionIfSettled(recvRow);
      expect(
        await failuresRepo.count({ where: { webhookId: wh.id, idempotencyKey: sharedKey, event: 'message.received' } }),
      ).toBe(1);
    });

    it('settles direct retry rebuilt preflight refusal as failed instead of cancelled', async () => {
      const ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session, Webhook, WebhookOutboxEvent, WebhookDeliveryFailure],
        synchronize: true,
      }).initialize();
      const sessionsRepo = ds.getRepository(Session);
      const webhooksRepo = ds.getRepository(Webhook);
      const outboxRepo = ds.getRepository(WebhookOutboxEvent);
      const failuresRepo = ds.getRepository(WebhookDeliveryFailure);
      const realOutbox = new WebhookOutboxService(outboxRepo);
      const cfg = {
        get: (key: string, def?: unknown) =>
          key === 'webhook.retryDelay' ? 1 : key === 'webhook.timeout' ? 1000 : def,
      };
      const hooks = { execute: jest.fn().mockResolvedValue({ continue: true, data: {} }) };
      const delivery = new WebhookDeliveryService(webhooksRepo, failuresRepo, cfg as never, hooks as never, realOutbox);
      try {
        const session = await sessionsRepo.save({
          id: 'sess-rebuild',
          name: 'sess-rebuild',
          config: {},
        });
        const wh = await webhooksRepo.save({
          sessionId: session.id,
          url: 'https://8.8.8.8/hook',
          events: ['message.received'],
          active: true,
          retryCount: 2,
          headers: {},
        });
        const key = `msg_${wh.sessionId}_m-rb-1_${wh.id}`;
        await realOutbox.open({
          webhookId: wh.id,
          sessionId: wh.sessionId,
          event: 'message.received',
          idempotencyKey: key,
          deliveryId: 'del-rb-1',
          payload: { id: 'm-rb-1', body: 'v1' },
        });
        const fetchMock = undiciFetch as jest.Mock;
        fetchMock.mockImplementationOnce(async () => {
          // Mutate the outbox payload before attempt 2 triggers rebuild.
          await realOutbox.updatePendingPayload(wh.id, key, { id: 'm-rb-1', body: 'v2' }, 'message.received');
          return new Response('err', { status: 503 });
        });
        const preflight = (
          delivery as unknown as { preflight: { preflightDelivery: (...a: unknown[]) => Promise<unknown> } }
        ).preflight;
        const origPreflight = preflight.preflightDelivery.bind(preflight);
        let calls = 0;
        jest.spyOn(preflight, 'preflightDelivery').mockImplementation(async (...args: unknown[]) => {
          calls += 1;
          if (calls === 1) return origPreflight(...args);
          // Rebuilt preflight refusal (returns null after recording undelivered failure).
          return null;
        });

        const outcome = await delivery.redeliver(wh, wh.sessionId, 'message.received', key, {
          id: 'm-rb-1',
          body: 'v1',
        });
        expect(outcome).toBe('failed');
      } finally {
        await delivery.onModuleDestroy();
        await ds.destroy();
      }
    });
  });
});
