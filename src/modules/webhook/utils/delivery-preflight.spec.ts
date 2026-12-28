import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { DeliveryPreflight } from './delivery-preflight';
import { Webhook } from '../entities/webhook.entity';
import { WebhookDeliveryFailure } from '../entities/webhook-delivery-failure.entity';
import { HookManager } from '../../../core/hooks';
import type { LoggerService } from '../../../common/services/logger.service';

function buildBinaryDag(levels: number, leaf: unknown = { x: 'a' }): Record<string, unknown> {
  let node: unknown = leaf;
  for (let i = 0; i < levels; i++) {
    node = { a: node, b: node };
  }
  return node as Record<string, unknown>;
}

describe('DeliveryPreflight', () => {
  const makeWebhook = (): Webhook =>
    ({
      id: 'wh-1',
      url: 'https://receiver.example/hook',
      events: ['message.received'],
      active: true,
    }) as unknown as Webhook;

  const makeHarness = (maxPayloadBytes = 1024 * 1024, hooks = false) => {
    const insertFailure = jest.fn().mockResolvedValue({});
    const failureRepository = {
      count: jest.fn().mockResolvedValue(0),
      insert: insertFailure,
      save: jest.fn().mockResolvedValue({}),
      create: jest.fn((v: unknown) => v),
    } as unknown as Repository<WebhookDeliveryFailure>;
    const configService = {
      get: jest.fn(<T>(key: string, def?: T): T | number => {
        if (key === 'webhook.maxPayloadBytes') return maxPayloadBytes;
        return def as T;
      }),
    } as unknown as ConfigService;
    const executeHook = jest.fn().mockResolvedValue({ continue: true, data: {} });
    const hookManager = {
      execute: executeHook,
      hasHooks: () => hooks,
      isPreEgressFailClosed: jest.fn().mockReturnValue(false),
    } as unknown as HookManager;
    const logError = jest.fn();
    const logger = {
      log: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: logError,
    } as unknown as LoggerService;
    const preflight = new DeliveryPreflight(failureRepository, configService, hookManager, logger);
    return { preflight, insertFailure, executeHook, logError };
  };

  it.each([
    { hooks: false, extra: {}, expected: true },
    { hooks: false, extra: { edited: true }, expected: undefined },
    { hooks: false, extra: { ephemeralDuration: 60 }, expected: undefined },
    { hooks: true, extra: {}, expected: undefined },
  ])('serializes the ordinary image hint with hooks=$hooks, extra=$extra', async ({ hooks, extra, expected }) => {
    const { preflight } = makeHarness(undefined, hooks);
    const baseData = { type: 'image', ordinaryImageEligible: true, ...extra };
    const result = await preflight.preflightDelivery(makeWebhook(), 'del', 'key', {
      sessionId: 'session',
      event: 'message.received',
      baseData,
    });
    if (!result || typeof result === 'string') throw new Error('Expected a delivery');
    const payload = JSON.parse(result.body) as { data: Record<string, unknown> };
    expect(payload.data.ordinaryImageEligible).toBe(expected);
    expect(baseData.ordinaryImageEligible).toBe(true);
  });

  it.each([
    ['30-level DAG', 30],
    ['20-level DAG under depth limit', 20],
  ])('rejects a %s in hookResult.payload before JSON.stringify quickly', async (_label, levels) => {
    const { preflight, executeHook, logError, insertFailure } = makeHarness(1024 * 1024);
    const dag = buildBinaryDag(levels);
    executeHook.mockImplementation((event: string) =>
      event === 'webhook:before'
        ? Promise.resolve({ continue: true, data: { payload: { data: { bomb: dag } } } })
        : Promise.resolve({ continue: true, data: {} }),
    );

    const start = performance.now();
    const result = await preflight.preflightDelivery(makeWebhook(), 'del-dag', 'idem-dag', {
      sessionId: 'sess-1',
      event: 'message.received',
      baseData: { ok: true },
    });
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(2000);
    expect(result).toBeNull();
    expect(insertFailure).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      'Webhook wh-1 was not dispatched',
      expect.stringMatching(/exceeding the 1048576-byte cap/i),
      expect.objectContaining({ action: 'webhook_payload_oversize' }),
    );
  });

  it('still sheds inline media to fit maxPayloadBytes before failing as oversize', async () => {
    const { preflight, insertFailure } = makeHarness(1024);
    const base64 = Buffer.alloc(2048, 7).toString('base64');

    const result = await preflight.preflightDelivery(makeWebhook(), 'del-media', 'idem-media', {
      sessionId: 'sess-1',
      event: 'message.received',
      baseData: {
        from: 'user@c.us',
        media: { mimetype: 'image/png', filename: 'pic.png', data: base64 },
      },
    });

    expect(result).not.toBeNull();
    expect(result).not.toBe('cancelled');
    expect(result).not.toBe('unrecorded');
    const built = result as unknown as { finalPayload: { data: { media: Record<string, unknown> } }; body: string };
    expect(built.finalPayload.data.media).toEqual({
      mimetype: 'image/png',
      filename: 'pic.png',
      omitted: true,
      sizeBytes: 2048,
    });
    expect(Buffer.byteLength(built.body, 'utf8')).toBeLessThanOrEqual(1024);
    expect(insertFailure).not.toHaveBeenCalled();
  });

  it('records circular and BigInt hook payloads as preflight failures without throwing', async () => {
    const { preflight, executeHook, logError } = makeHarness(1024 * 1024);
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;

    for (const badPayload of [{ data: cyclic }, { data: { n: 1n } }]) {
      executeHook.mockImplementation((event: string) =>
        event === 'webhook:before'
          ? Promise.resolve({ continue: true, data: { payload: badPayload } })
          : Promise.resolve({ continue: true, data: {} }),
      );
      const res = await preflight.preflightDelivery(makeWebhook(), 'del-bad', 'idem-bad', {
        sessionId: 'sess-1',
        event: 'message.received',
        baseData: {},
      });
      expect(res).toBeNull();
    }
    expect(logError).toHaveBeenCalledWith(
      'Webhook wh-1 was not dispatched',
      expect.any(String),
      expect.objectContaining({ action: 'webhook_dispatch_preflight_failed' }),
    );
  });

  it('passes normal bounded payloads through with server identity fields re-asserted', async () => {
    const { preflight } = makeHarness(1024 * 1024);
    const res = await preflight.preflightDelivery(makeWebhook(), 'del-ok', 'idem-ok', {
      sessionId: 'sess-1',
      event: 'message.received',
      baseData: { body: 'hello' },
    });

    expect(res).not.toBeNull();
    expect(res).not.toBe('cancelled');
    expect(res).not.toBe('unrecorded');
    if (typeof res !== 'object' || res === null) throw new Error('expected preflight payload');
    expect(res.finalPayload).toMatchObject({
      event: 'message.received',
      sessionId: 'sess-1',
      deliveryId: 'del-ok',
      idempotencyKey: 'idem-ok',
      data: { body: 'hello' },
    });
    expect(typeof res.body).toBe('string');
  });
});
