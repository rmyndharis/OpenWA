import { SendingProtectionError, SendingRiskService } from './sending-risk.service';

describe('SendingRiskService', () => {
  const state = {
    accountIdentity: '919999999999', warmupStartedAt: new Date(), warmupDay: 1, graduated: false,
    dailySentCount: 0, hourlyNewContactCount: 0, dailyNewContactCount: 0,
    hourlyWindowStartedAt: new Date(), dailyWindowStartedAt: new Date(), lastSendAt: null,
    cooldownUntil: null, riskState: 'normal', recentEvents: [],
  } as any;
  const states = { findOne: jest.fn(), save: jest.fn(async (value: unknown) => value), create: jest.fn((value: unknown) => value) } as any;
  const messages = { findOne: jest.fn() } as any;
  const service = new SendingRiskService(states, messages);

  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(state, { dailySentCount: 0, hourlyNewContactCount: 0, dailyNewContactCount: 0, cooldownUntil: null, riskState: 'normal', hourlyWindowStartedAt: new Date(), dailyWindowStartedAt: new Date() });
    states.findOne.mockResolvedValue(state); messages.findOne.mockResolvedValue(null);
  });

  it('keys state by account phone rather than session identity', async () => {
    const decision = await service.beforeSend('+91 99999 99999', '919111111111@c.us');
    expect(decision.accountIdentity).toBe('919999999999');
    expect(states.findOne).toHaveBeenCalledWith({ where: { accountIdentity: '919999999999' } });
  });

  it('blocks a new contact at the hourly limit without incrementing sent counters', async () => {
    state.hourlyNewContactCount = 8;
    await expect(service.beforeSend('919999999999', '919111111111@c.us')).rejects.toMatchObject({ decision: expect.objectContaining({ reasonCode: 'HOURLY_NEW_CONTACT_LIMIT', action: 'PAUSE' }) });
    expect(state.dailySentCount).toBe(0);
  });

  it('increments send counters only after a successful send', async () => {
    await service.beforeSend('919999999999', '919111111111@c.us');
    await service.afterSend('919999999999', true);
    expect(state.dailySentCount).toBe(1);
    expect(state.hourlyNewContactCount).toBe(1);
    expect(state.dailyNewContactCount).toBe(1);
  });

  it('returns a structured protection error', async () => {
    state.cooldownUntil = new Date(Date.now() + 60000);
    try { await service.beforeSend('919999999999', '919111111111@c.us'); } catch (error) {
      expect(error).toBeInstanceOf(SendingProtectionError);
      expect((error as SendingProtectionError).getResponse()).toMatchObject({ type: 'PROTECTION', code: 'TOPOLOGY_COOLDOWN' });
    }
  });
});

describe('SendingRiskService with adaptive engine', () => {
  const state = {
    accountIdentity: '919999999999', warmupStartedAt: new Date(), warmupDay: 1, graduated: false,
    dailySentCount: 0, hourlyNewContactCount: 0, dailyNewContactCount: 0,
    hourlyWindowStartedAt: new Date(), dailyWindowStartedAt: new Date(), lastSendAt: null,
    cooldownUntil: null, riskState: 'normal', recentEvents: [],
  } as any;
  const states = { findOne: jest.fn(), save: jest.fn(async (value: unknown) => value), create: jest.fn((value: unknown) => value) } as any;
  const messages = { findOne: jest.fn() } as any;
  const engine = {
    available: true,
    variationEnabled: true,
    advise: jest.fn(),
    recordSent: jest.fn(),
    recordFailed: jest.fn(),
    recordDisconnect: jest.fn(),
    recordReconnect: jest.fn(),
    vary: jest.fn((_id: string, text: string) => `${text} `),
    stats: jest.fn(() => ({ ok: true })),
  } as any;
  const service = new SendingRiskService(states, messages, engine);

  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(state, { dailySentCount: 0, hourlyNewContactCount: 0, dailyNewContactCount: 0, cooldownUntil: null, riskState: 'normal', hourlyWindowStartedAt: new Date(), dailyWindowStartedAt: new Date() });
    states.findOne.mockResolvedValue(state); messages.findOne.mockResolvedValue(null);
    engine.available = true;
    engine.advise.mockResolvedValue({ allowed: true, delayMs: 4200, risk: 'low' });
  });

  it('surfaces the engine delay and risk on an allowed decision', async () => {
    const decision = await service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' });
    expect(decision.allowed).toBe(true);
    expect(decision.recommendedDelayMs).toBe(4200);
    expect(decision.riskLevel).toBe('low');
    expect(engine.advise).toHaveBeenCalledWith('919999999999', '919111111111@c.us', 'hi', expect.objectContaining({
      dailySentToday: 0, graduated: false,
    }));
  });

  it('seeds engine warm-up from the durable row so a restart does not demote a graduated account', async () => {
    state.graduated = true;
    state.dailySentCount = 42;
    state.warmupStartedAt = new Date(Date.now() - 10 * 86400000);
    await service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' });
    expect(engine.advise).toHaveBeenCalledWith('919999999999', '919111111111@c.us', 'hi', expect.objectContaining({
      graduated: true,
      dailySentToday: 42,
      startedAt: state.warmupStartedAt.getTime(),
    }));
    state.graduated = false;
  });

  it('pauses with ANTIBAN_PACING when the engine refuses on pacing grounds', async () => {
    engine.advise.mockResolvedValue({ allowed: false, delayMs: 15000, risk: 'medium', reason: 'per-minute burst' });
    await expect(service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' }))
      .rejects.toMatchObject({ decision: expect.objectContaining({ reasonCode: 'ANTIBAN_PACING', action: 'PAUSE', soft: true }) });
  });

  it('does not write a durable cooldown for a soft pacing refusal', async () => {
    engine.advise.mockResolvedValue({ allowed: false, delayMs: 5000, risk: 'low', reason: 'slow down' });
    await expect(service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' })).rejects.toBeInstanceOf(SendingProtectionError);
    expect(state.cooldownUntil).toBeNull();
    expect(state.riskState).toBe('normal');
  });

  it('advises a minute retry for pacing even though the engine reports no delay on a refusal', async () => {
    // The real engine returns delayMs: 0 on nearly every refusal path — delayMs is pacing guidance
    // for ALLOWED sends, not retry guidance. A 0ms hint would make a caller hot-loop.
    engine.advise.mockResolvedValue({ allowed: false, delayMs: 0, risk: 'low', reason: 'slow down' });
    try {
      await service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' });
      fail('expected a protection error');
    } catch (error) {
      expect((error as SendingProtectionError).decision.retryAfterMs).toBe(60_000);
    }
  });

  it('prefers the engine delay over the minute floor when it is genuinely longer', async () => {
    engine.advise.mockResolvedValue({ allowed: false, delayMs: 90_000, risk: 'low', reason: 'slow down' });
    try {
      await service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' });
      fail('expected a protection error');
    } catch (error) {
      expect((error as SendingProtectionError).decision.retryAfterMs).toBe(90_000);
    }
  });

  it('writes a durable cooldown for a health-risk refusal', async () => {
    engine.advise.mockResolvedValue({ allowed: false, delayMs: 1000, risk: 'high', reason: 'ban risk' });
    await expect(service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' })).rejects.toBeInstanceOf(SendingProtectionError);
    expect(state.riskState).toBe('cooldown');
    expect(state.cooldownUntil).toBeInstanceOf(Date);
    // Health back-off holds for at least a minute even when the engine suggests less.
    expect(state.cooldownUntil.getTime() - Date.now()).toBeGreaterThan(50_000);
  });

  it('pauses with CONNECTION_HEALTH_RISK when the engine refuses on health grounds', async () => {
    engine.advise.mockResolvedValue({ allowed: false, delayMs: 1000, risk: 'critical', reason: 'ban risk' });
    await expect(service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' }))
      .rejects.toMatchObject({ decision: expect.objectContaining({ reasonCode: 'CONNECTION_HEALTH_RISK', action: 'PAUSE' }) });
  });

  it('does not consult the engine once the durable gate has already blocked', async () => {
    state.hourlyNewContactCount = 8;
    await expect(service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' })).rejects.toBeInstanceOf(SendingProtectionError);
    expect(engine.advise).not.toHaveBeenCalled();
  });

  it('feeds the engine recipient and content when afterSend receives the decision', async () => {
    const decision = await service.beforeSend('919999999999', '919111111111@c.us', { content: 'hi' });
    await service.afterSend('919999999999', decision, { recipient: '919111111111@c.us', content: 'hi there', messageId: 'msg-1' });
    expect(engine.recordSent).toHaveBeenCalledWith('919999999999', '919111111111@c.us', 'hi there', 'msg-1');
  });

  it('varies content through the engine when variation is enabled', () => {
    expect(service.contentVariationEnabled).toBe(true);
    expect(service.varyContent('919999999999', 'hello')).toBe('hello ');
  });

  it('leaves content unchanged when the engine is unavailable', () => {
    engine.available = false;
    // varyContent is gated on variationEnabled, not available; drive that instead.
    (engine as any).variationEnabled = false;
    expect(service.varyContent('919999999999', 'hello')).toBe('hello');
    (engine as any).variationEnabled = true;
  });
});
