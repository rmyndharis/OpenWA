import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SendingRiskState } from './entities/sending-risk-state.entity';
import { Message, MessageDirection } from '../message/entities/message.entity';
import { AntibanEngineService } from './antiban-engine.service';

export type RiskAction = 'ALLOW' | 'PAUSE' | 'BLOCK';
export interface RiskDecision {
  allowed: boolean;
  action: RiskAction;
  reasonCode?: string;
  message?: string;
  retryAfterMs?: number;
  current?: number;
  limit?: number;
  accountIdentity: string;
  isNewContact: boolean;
  /**
   * Recommended pause BEFORE this send, in ms, from the adaptive engine. Callers that already
   * pace themselves (bulk batches) should wait the LARGER of this and their configured delay.
   */
  recommendedDelayMs?: number;
  /** Engine-assessed connection ban-risk at decision time. */
  riskLevel?: 'low' | 'medium' | 'high' | 'critical';
  /** Echo of the send this decision was made for, so `afterSend` can feed the engine without re-plumbing. */
  recipient?: string;
  content?: string;
  /**
   * A transient pacing refusal ("you are sending too fast right now"), as opposed to a real risk
   * signal. Soft refusals still pause the send, but deliberately do NOT write a durable cooldown or
   * flip `riskState` — the correct response is to wait `retryAfterMs` and carry on, and persisting an
   * hour-shaped cooldown for a seconds-shaped problem would strangle the account and misreport it as
   * at-risk on the status endpoint.
   */
  soft?: boolean;
}

export class SendingProtectionError extends ServiceUnavailableException {
  readonly protection = true;
  constructor(public readonly decision: RiskDecision) {
    super({ success: false, type: 'PROTECTION', code: decision.reasonCode, message: decision.message, retryAfterMs: decision.retryAfterMs, current: decision.current, limit: decision.limit });
  }
}

function numberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
function normalizedPhone(value: string | null | undefined): string {
  return String(value ?? '').replace(/\D/g, '');
}

@Injectable()
export class SendingRiskService {
  private readonly enabled = process.env.ANTIBAN_ENABLED !== 'false';
  private readonly warmupEnabled = process.env.WARMUP_ENABLED !== 'false';
  private readonly warmupDays = numberEnv('WARMUP_DAYS', 7);
  private readonly hourlyNewContactLimit = numberEnv('HOURLY_NEW_CONTACT_LIMIT', 8);
  private readonly dailyNewContactLimit = numberEnv('DAILY_NEW_CONTACT_LIMIT', 30);
  private readonly dailySentLimit = numberEnv('DAILY_SENT_LIMIT', 200);
  private readonly cooldownMs = numberEnv('COOLDOWN_MS', 60 * 60 * 1000);

  constructor(
    @InjectRepository(SendingRiskState, 'data') private readonly states: Repository<SendingRiskState>,
    @InjectRepository(Message, 'data') private readonly messages: Repository<Message>,
    @Optional() private readonly antibanEngine?: AntibanEngineService,
  ) {}

  private async getState(accountIdentity: string): Promise<SendingRiskState> {
    let state = await this.states.findOne({ where: { accountIdentity } });
    if (!state) state = await this.states.save(this.states.create({ accountIdentity, warmupStartedAt: new Date() }));
    return state;
  }

  private rollWindows(state: SendingRiskState, now: Date): boolean {
    let changed = false;
    if (!state.hourlyWindowStartedAt || now.getTime() - state.hourlyWindowStartedAt.getTime() >= 3600000) {
      state.hourlyWindowStartedAt = now; state.hourlyNewContactCount = 0; changed = true;
    }
    if (!state.dailyWindowStartedAt || state.dailyWindowStartedAt.toDateString() !== now.toDateString()) {
      state.dailyWindowStartedAt = now; state.dailyNewContactCount = 0; state.dailySentCount = 0; changed = true;
    }
    if (state.warmupStartedAt) {
      const day = Math.min(this.warmupDays, Math.floor((now.getTime() - state.warmupStartedAt.getTime()) / 86400000) + 1);
      if (day !== state.warmupDay) { state.warmupDay = day; changed = true; }
      if (day >= this.warmupDays && !state.graduated) { state.graduated = true; changed = true; }
    }
    if (state.cooldownUntil && state.cooldownUntil <= now) { state.cooldownUntil = null; state.riskState = 'normal'; changed = true; }
    return changed;
  }

  async beforeSend(accountPhone: string | null, recipient: string, context: { batchId?: string; messageType?: string; content?: string } = {}): Promise<RiskDecision> {
    const accountIdentity = normalizedPhone(accountPhone);
    if (!accountIdentity) throw new SendingProtectionError({ allowed: false, action: 'BLOCK', reasonCode: 'ACCOUNT_IDENTITY_UNAVAILABLE', message: 'WhatsApp account identity is unavailable; sending is blocked.', accountIdentity: 'unknown', isNewContact: true });
    const now = new Date();
    const state = await this.getState(accountIdentity);
    const changed = this.rollWindows(state, now);
    const target = normalizedPhone(recipient);
    const existing = target ? await this.messages.findOne({ where: [{ from: `${target}@c.us`, direction: MessageDirection.OUTGOING }, { to: `${target}@c.us`, direction: MessageDirection.OUTGOING }] }) : null;
    const isNewContact = !existing;
    let decision: RiskDecision = { allowed: true, action: 'ALLOW', accountIdentity, isNewContact, recipient, content: context.content };
    if (!this.enabled) return decision;
    if (state.cooldownUntil && state.cooldownUntil > now) decision = { ...decision, allowed: false, action: 'PAUSE', reasonCode: 'TOPOLOGY_COOLDOWN', message: 'Sending paused — local protection cooldown is active.', retryAfterMs: state.cooldownUntil.getTime() - now.getTime() };
    else if (state.dailySentCount >= this.dailySentLimit) decision = { ...decision, allowed: false, action: 'PAUSE', reasonCode: 'DAILY_SENT_LIMIT', message: 'Sending paused — daily protection limit reached.', current: state.dailySentCount, limit: this.dailySentLimit, retryAfterMs: Math.max(0, new Date(state.dailyWindowStartedAt!.getTime() + 86400000).getTime() - now.getTime()) };
    else if (isNewContact && state.hourlyNewContactCount >= this.hourlyNewContactLimit) decision = { ...decision, allowed: false, action: 'PAUSE', reasonCode: 'HOURLY_NEW_CONTACT_LIMIT', message: 'Sending paused — hourly new-contact protection reached.', current: state.hourlyNewContactCount, limit: this.hourlyNewContactLimit, retryAfterMs: Math.max(0, state.hourlyWindowStartedAt!.getTime() + 3600000 - now.getTime()) };
    else if (isNewContact && state.dailyNewContactCount >= this.dailyNewContactLimit) decision = { ...decision, allowed: false, action: 'PAUSE', reasonCode: 'DAILY_NEW_CONTACT_LIMIT', message: 'Sending paused — daily new-contact protection reached.', current: state.dailyNewContactCount, limit: this.dailyNewContactLimit, retryAfterMs: Math.max(0, state.dailyWindowStartedAt!.getTime() + 86400000 - now.getTime()) };
    // Consult the adaptive engine ONLY once the durable gate above has allowed the send. Asking it
    // earlier would record this recipient/content into its rate-limiter and identical-message history
    // for a send we are about to refuse anyway, inflating both windows.
    if (decision.allowed && this.antibanEngine?.available) {
      const advice = await this.antibanEngine.advise(accountIdentity, recipient, context.content ?? '', {
        // Seed warm-up from the durable row. Only used the first time this account's engine is built,
        // and it matters: without it a restart would put a graduated number back on day-1 caps.
        startedAt: (state.warmupStartedAt ?? now).getTime(),
        lastActiveAt: (state.lastSendAt ?? now).getTime(),
        dailySentToday: state.dailySentCount,
        graduated: !!state.graduated,
      });
      if (advice) {
        decision = { ...decision, recommendedDelayMs: advice.delayMs, riskLevel: advice.risk };
        if (!advice.allowed) {
          // The engine refuses for reasons the counter-based gate cannot see: identical-message
          // fingerprinting, per-minute burst, or health-based auto-pause. Surface it through the
          // same PAUSE path so a batch pauses and resumes instead of failing message-by-message.
          const healthRisk = advice.risk === 'high' || advice.risk === 'critical';
          decision = {
            ...decision,
            allowed: false,
            action: 'PAUSE',
            reasonCode: healthRisk ? 'CONNECTION_HEALTH_RISK' : 'ANTIBAN_PACING',
            message: advice.reason || 'Sending paused — adaptive anti-ban protection engaged.',
            // `advice.delayMs` is pacing guidance for ALLOWED sends; on a refusal the engine reports 0
            // for almost every path, so it is not a usable retry hint. Fall back to a minute — the
            // tightest window a refusal can be waiting on (per-minute burst). Identical-message
            // refusals hold for up to an hour, but the honest response there is different copy, not a
            // longer sleep, and a caller that retries too early is simply refused again.
            retryAfterMs: Math.max(advice.delayMs, 60_000),
            // Durability is the real distinction: a health refusal is evidence the account is at risk
            // and earns a persisted cooldown; a pacing refusal is a transient in-memory condition and
            // must not leave the account flagged as at-risk after the burst passes.
            soft: !healthRisk,
          };
        }
      }
    }
    if (decision.allowed && changed) await this.states.save(state);
    if (!decision.allowed) {
      if (!decision.soft) {
        // Durable refusals (limits hit, health risk) persist a cooldown and mark the account so the
        // status endpoint and any auto-resume logic can see it. Soft pacing refusals skip all of this.
        state.riskState = decision.action === 'BLOCK' ? 'blocked' : 'cooldown';
        state.cooldownUntil = new Date(now.getTime() + (decision.retryAfterMs || this.cooldownMs));
        state.recentEvents = [...(state.recentEvents || []).slice(-49), { event: 'SEND_BLOCKED', reasonCode: decision.reasonCode, recipient: target, batchId: context.batchId, at: now.toISOString() }];
        await this.states.save(state);
      }
      throw new SendingProtectionError(decision);
    }
    return decision;
  }

  /**
   * Record a completed send.
   *
   * `outcome` accepts either the bare `isNewContact` boolean (legacy call style) or the whole
   * `RiskDecision` returned by `beforeSend`. Prefer passing the decision: it carries the recipient
   * and the exact copy that went out, which the adaptive engine needs to advance its rate-limiter
   * windows and identical-message history. Passing only the boolean leaves the engine unfed — its
   * `beforeSend` is a pure check, so without this call it can never actually enforce anything.
   */
  async afterSend(accountPhone: string | null, outcome: boolean | RiskDecision, context: { recipient?: string; content?: string; messageId?: string } = {}): Promise<void> {
    const isNewContact = typeof outcome === 'boolean' ? outcome : outcome.isNewContact;
    const recipient = context.recipient ?? (typeof outcome === 'boolean' ? undefined : outcome.recipient);
    const content = context.content ?? (typeof outcome === 'boolean' ? undefined : outcome.content);
    const identity = normalizedPhone(accountPhone);
    if (!identity) return;
    const state = await this.getState(identity);
    const now = new Date();
    this.rollWindows(state, now);
    state.dailySentCount += 1;
    if (isNewContact) { state.hourlyNewContactCount += 1; state.dailyNewContactCount += 1; }
    state.lastSendAt = now;
    await this.states.save(state);
    // Record into the adaptive engine so its rate-limiter windows and identical-message history
    // advance in lockstep with the durable counters above.
    if (recipient && this.antibanEngine?.available) {
      this.antibanEngine.recordSent(identity, recipient, content ?? '', context.messageId);
    }
  }

  /**
   * Record a send that failed at the transport level. WhatsApp silently dropping sends is one of the
   * earliest ban warning signs, so it feeds the engine's health score. Deliberately does NOT touch
   * the durable counters — nothing went out, so no quota was consumed.
   */
  afterSendFailed(accountPhone: string | null, error?: string): void {
    const identity = normalizedPhone(accountPhone);
    if (!identity || !this.antibanEngine?.available) return;
    this.antibanEngine.recordFailed(identity, error);
  }

  /**
   * Feed connection lifecycle into the engine's health monitor. Called by the engine adapter so
   * repeated disconnects escalate ban-risk and back sending off before WhatsApp acts.
   */
  recordConnectionEvent(accountPhone: string | null, event: 'disconnect' | 'reconnect', reason?: string | number): void {
    const identity = normalizedPhone(accountPhone);
    if (!identity || !this.antibanEngine?.available) return;
    if (event === 'disconnect') this.antibanEngine.recordDisconnect(identity, reason ?? 'unknown');
    else this.antibanEngine.recordReconnect(identity);
  }

  async status(accountPhone: string | null) {
    const identity = normalizedPhone(accountPhone);
    if (!identity) return null;
    const state = await this.getState(identity);
    this.rollWindows(state, new Date());
    await this.states.save(state);
    return { accountIdentity: identity, warmupDay: state.warmupDay, warmupDays: this.warmupDays, graduated: state.graduated, dailySentCount: state.dailySentCount, hourlyNewContactCount: state.hourlyNewContactCount, dailyNewContactCount: state.dailyNewContactCount, hourlyNewContactLimit: this.hourlyNewContactLimit, dailyNewContactLimit: this.dailyNewContactLimit, cooldownUntil: state.cooldownUntil, riskState: state.riskState, enabled: this.enabled, engine: this.antibanEngine?.stats(identity) ?? null };
  }

  /**
   * Produce a technically-unique variant of `text` for identical-message evasion, via the adaptive
   * engine. Returns the text unchanged when the engine is unavailable or variation is disabled.
   * Used by bulk sends only — single/API sends go out byte-for-byte as authored.
   */
  varyContent(accountPhone: string | null, text: string): string {
    const identity = normalizedPhone(accountPhone);
    if (!identity || !text || !this.antibanEngine?.variationEnabled) return text;
    return this.antibanEngine.vary(identity, text);
  }

  /** True when adaptive content variation is active — lets callers skip work when it is off. */
  get contentVariationEnabled(): boolean {
    return this.antibanEngine?.variationEnabled ?? false;
  }
}
