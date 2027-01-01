import { AntibanEngineService } from './antiban-engine.service';

/**
 * These tests exercise the adapter against the real `baileys-antiban` package when it resolves, and
 * assert the fail-safe contract regardless: nothing here may throw, and a disabled/absent engine must
 * degrade to "no opinion" rather than blocking sends.
 */
describe('AntibanEngineService', () => {
  const ORIGINAL_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  function build(env: Record<string, string> = {}): AntibanEngineService {
    Object.assign(process.env, env);
    return new AntibanEngineService();
  }

  it('reports unavailable and gives no advice when protection is switched off', async () => {
    const engine = build({ ANTIBAN_ENABLED: 'false' });
    expect(engine.available).toBe(false);
    expect(engine.variationEnabled).toBe(false);
    await expect(engine.advise('919999999999', '919111111111@c.us', 'hi')).resolves.toBeNull();
    expect(engine.stats('919999999999')).toBeNull();
  });

  it('never throws from the bookkeeping calls, even for an unknown account', () => {
    const engine = build({ ANTIBAN_ENABLED: 'false' });
    expect(() => engine.recordSent('919999999999', '919111111111@c.us', 'hi')).not.toThrow();
    expect(() => engine.recordFailed('919999999999', 'boom')).not.toThrow();
    expect(() => engine.recordDisconnect('919999999999', 428)).not.toThrow();
    expect(() => engine.recordReconnect('919999999999')).not.toThrow();
    expect(() => engine.release('919999999999')).not.toThrow();
    expect(() => engine.onApplicationShutdown()).not.toThrow();
  });

  it('returns text unchanged when variation is disabled', () => {
    const engine = build({ ANTIBAN_CONTENT_VARIATION: 'false' });
    expect(engine.variationEnabled).toBe(false);
    expect(engine.vary('919999999999', 'hello world')).toBe('hello world');
  });

  it('places today’s count at the current warm-up day index', () => {
    const engine = build();
    const startedAt = Date.now() - 3 * 86_400_000 - 1000;
    const state = (engine as unknown as {
      toWarmUpState: (seed: { startedAt: number; lastActiveAt: number; dailySentToday: number; graduated: boolean }) => {
        startedAt: number; lastActiveAt: number; dailyCounts: number[]; graduated: boolean;
      };
    }).toWarmUpState({ startedAt, lastActiveAt: Date.now(), dailySentToday: 17, graduated: false });
    // day = floor(elapsed / 86400000) = 3, so index 3 holds today's count and the array covers days 0..3.
    expect(state.dailyCounts).toHaveLength(4);
    expect(state.dailyCounts[3]).toBe(17);
    expect(state.dailyCounts.slice(0, 3)).toEqual([0, 0, 0]);
    expect(state.startedAt).toBe(startedAt);
    expect(state.graduated).toBe(false);
  });

  it('clamps the engine daily cap down to DAILY_SENT_LIMIT and never above it', () => {
    const engine = build({ DAILY_SENT_LIMIT: '50', ANTIBAN_PRESET: 'conservative' });
    if (!engine.available) return; // package not installed in this environment — nothing to assert
    const config = (engine as unknown as { resolveConfig: () => Record<string, unknown> }).resolveConfig();
    expect(Number(config.maxPerDay)).toBeLessThanOrEqual(50);
  });

  describe('with the real package available', () => {
    it('advises on a send, then records it, without throwing', async () => {
      const engine = build({ ANTIBAN_PRESET: 'conservative' });
      if (!engine.available) return;
      const advice = await engine.advise('919999999999', '919111111111@c.us', 'hello there');
      expect(advice).not.toBeNull();
      expect(advice!.delayMs).toBeGreaterThanOrEqual(0);
      expect(['low', 'medium', 'high', 'critical']).toContain(advice!.risk);
      engine.recordSent('919999999999', '919111111111@c.us', 'hello there', 'msg-1');
      expect(engine.stats('919999999999')).toMatchObject({ preset: 'conservative' });
      engine.onApplicationShutdown();
    });

    it('varies text into something different but non-empty', () => {
      const engine = build({ ANTIBAN_CONTENT_VARIATION: 'true' });
      if (!engine.variationEnabled) return;
      const varied = engine.vary('919999999999', 'Hello, this is a test message.');
      expect(varied.length).toBeGreaterThan(0);
      expect(varied).toContain('Hello');
      engine.onApplicationShutdown();
    });
  });
});
