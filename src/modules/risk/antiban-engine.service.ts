import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { createLogger } from '../../common/services/logger.service';

/**
 * Adapter around the optional `baileys-antiban` package.
 *
 * WHY A GUARDED LAZY `require` INSTEAD OF A STATIC IMPORT
 * ------------------------------------------------------
 * `baileys-antiban` is declared `"type": "module"` but ships a CommonJS build under its
 * `require` export condition, which is what this (CommonJS) build resolves. It is loaded
 * through a guarded `require` — mirroring how the Baileys adapter lazy-loads its own ESM
 * dependency — so that a missing, partially-installed or ABI-incompatible copy degrades to
 * a no-op instead of taking the whole gateway down at boot. Sending protection must never
 * be the reason the API fails to start; losing the *extra* protection is recoverable,
 * failing to boot is not.
 *
 * DIVISION OF RESPONSIBILITY WITH SendingRiskService
 * -------------------------------------------------
 * `SendingRiskService` stays the authoritative, DB-backed outer gate: warm-up day, daily
 * sent cap, hourly/daily new-contact caps and cooldown all live in `sending_risk_states`
 * and survive restarts. This engine is a *complementary in-memory advisor* that adds the
 * things a row of counters cannot express:
 *
 *   - adaptive inter-message delay (jittered, new-chat aware, group-aware, circadian)
 *   - identical-message fingerprint detection (the single biggest bulk ban trigger)
 *   - connection-health scoring, so repeated disconnects back sending off automatically
 *
 * Because the package's own `persist` option is a no-op in 4.10.0, nothing here is treated
 * as durable. Everything that must survive a restart is already in the database.
 */

/** Only the module surface actually used here, so the rest of the package stays untyped-but-unused. */
type AntibanModule = typeof import('baileys-antiban');
type AntiBanInstance = InstanceType<AntibanModule['AntiBan']>;
type ContentVariatorInstance = InstanceType<AntibanModule['ContentVariator']>;
type HealthMonitorInstance = InstanceType<AntibanModule['HealthMonitor']>;
type BanRiskLevel = 'low' | 'medium' | 'high' | 'critical';

/** Advice returned for a single prospective send. `null` when the engine is unavailable/disabled. */
export interface AntibanAdvice {
  allowed: boolean;
  /** Recommended pause BEFORE the next send, in ms. Callers treat this as a floor, never a ceiling. */
  delayMs: number;
  reason?: string;
  risk: BanRiskLevel;
  warmUpDay?: number;
}

/**
 * Durable warm-up facts read out of `sending_risk_states`, used to seed a freshly-built engine.
 *
 * Without this the engine's warm-up would restart at day 0 on every process start and impose day-1
 * caps on an account the database already considers graduated — protection turning into an outage.
 * The database row is the single source of truth for warm-up progress; this just replays it.
 */
export interface WarmUpSeed {
  /** `warmupStartedAt` as epoch ms. */
  startedAt: number;
  /** `lastSendAt` as epoch ms. Drives the package's own "dormant account re-enters warm-up" rule. */
  lastActiveAt: number;
  /** `dailySentCount` for the current window, so today's remaining allowance is accurate. */
  dailySentToday: number;
  graduated: boolean;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw !== 'false' && raw !== '0';
}

function numberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

let cachedModule: AntibanModule | null | undefined;

/** Load the package once. Returns null (and stays null) when it cannot be resolved. */
function loadAntibanModule(): AntibanModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    cachedModule = require('baileys-antiban') as AntibanModule;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

@Injectable()
export class AntibanEngineService implements OnApplicationShutdown {
  private readonly logger = createLogger('AntibanEngine');
  private readonly instances = new Map<string, AntiBanInstance>();
  private readonly variators = new Map<string, ContentVariatorInstance>();
  private readonly healthMonitors = new Map<string, HealthMonitorInstance>();
  private configLogged = false;

  private readonly masterEnabled = boolEnv('ANTIBAN_ENABLED', true);
  private readonly adaptiveDelayEnabled = boolEnv('ANTIBAN_ADAPTIVE_DELAY', true);
  private readonly contentVariationEnabled = boolEnv('ANTIBAN_CONTENT_VARIATION', true);
  private readonly preset = (process.env.ANTIBAN_PRESET || 'conservative') as 'conservative' | 'moderate' | 'aggressive' | 'high-volume';

  /** True when the package resolved AND protection is switched on. */
  get available(): boolean {
    return this.masterEnabled && loadAntibanModule() !== null;
  }

  get variationEnabled(): boolean {
    return this.available && this.contentVariationEnabled;
  }

  get adaptiveDelay(): boolean {
    return this.available && this.adaptiveDelayEnabled;
  }

  /**
   * Build the package config from the chosen preset, then clamp the volume ceilings down to the
   * operator's existing `.env` limits. Clamping is deliberately one-directional: the preset may
   * only ever be made *stricter* here, never looser, so enabling this engine can't silently raise
   * a cap the operator tuned down. The outer DB gate still enforces its own limits independently.
   */
  private resolveConfig(): Record<string, unknown> {
    const mod = loadAntibanModule();
    const base = mod ? { ...mod.PRESETS[this.preset] } : ({} as Record<string, unknown>);
    const dailySentLimit = numberEnv('DAILY_SENT_LIMIT', 200);

    const config: Record<string, unknown> = {
      ...base,
      // Clamp to the operator's daily cap so the limiter never budgets for sends the outer gate refuses.
      maxPerDay: Math.min(Number(base.maxPerDay ?? dailySentLimit), dailySentLimit),
      logging: false,
      // The package's persist implementation is inert in 4.10.0; durable state lives in SQLite.
      persist: undefined,
    };

    if (process.env.ANTIBAN_MAX_PER_MINUTE) config.maxPerMinute = numberEnv('ANTIBAN_MAX_PER_MINUTE', 5);
    if (process.env.ANTIBAN_MAX_PER_HOUR) config.maxPerHour = numberEnv('ANTIBAN_MAX_PER_HOUR', 100);

    if (!this.configLogged) {
      this.configLogged = true;
      this.logger.log('Anti-ban engine active', {
        action: 'antiban_config',
        preset: this.preset,
        maxPerMinute: config.maxPerMinute,
        maxPerHour: config.maxPerHour,
        maxPerDay: config.maxPerDay,
        warmupDays: config.warmupDays,
        autoPauseAt: config.autoPauseAt,
        maxIdenticalMessages: config.maxIdenticalMessages,
        contentVariation: this.contentVariationEnabled,
        adaptiveDelay: this.adaptiveDelayEnabled,
      });
    }
    return config;
  }

  /**
   * Translate a durable warm-up seed into the package's `WarmUpState`.
   *
   * `dailyCounts` is indexed by warm-up day, and the package computes the current day as
   * `floor((now - startedAt) / 86400000)`, so today's count must land at exactly that index —
   * anything earlier and the engine reads today's allowance as untouched.
   */
  private toWarmUpState(seed: WarmUpSeed): { startedAt: number; lastActiveAt: number; dailyCounts: number[]; graduated: boolean } {
    const day = Math.max(0, Math.floor((Date.now() - seed.startedAt) / 86_400_000));
    const dailyCounts = new Array<number>(day + 1).fill(0);
    dailyCounts[day] = Math.max(0, seed.dailySentToday);
    return { startedAt: seed.startedAt, lastActiveAt: seed.lastActiveAt, dailyCounts, graduated: seed.graduated };
  }

  private instanceFor(accountIdentity: string, seed?: WarmUpSeed): AntiBanInstance | null {
    if (!this.masterEnabled) return null;
    const mod = loadAntibanModule();
    if (!mod) return null;

    let instance = this.instances.get(accountIdentity);
    if (!instance) {
      try {
        // Seed warm-up from the database so a restart resumes the account's real warm-up day
        // instead of demoting a graduated number back to day-1 limits.
        instance = new mod.AntiBan(
          this.resolveConfig() as never,
          seed ? (this.toWarmUpState(seed) as never) : undefined,
        );
      } catch (error) {
        this.logger.warn('Anti-ban engine unavailable for account', {
          action: 'antiban_init_failed',
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      this.instances.set(accountIdentity, instance);
    }
    return instance;
  }

  private variatorFor(accountIdentity: string): ContentVariatorInstance | null {
    const mod = loadAntibanModule();
    if (!mod || !this.variationEnabled) return null;
    let variator = this.variators.get(accountIdentity);
    if (!variator) {
      variator = new mod.ContentVariator({
        zeroWidthChars: true,
        punctuationVariation: true,
        // Emoji padding and synonym swapping visibly rewrite the operator's copy — opt-in only.
        emojiPadding: boolEnv('ANTIBAN_VARY_EMOJI', false),
        synonyms: boolEnv('ANTIBAN_VARY_SYNONYMS', false),
      });
      this.variators.set(accountIdentity, variator);
    }
    return variator;
  }

  /** Health monitor for an account's *connection* (fed by the engine adapter, read by the status API). */
  healthFor(accountIdentity: string): HealthMonitorInstance | null {
    if (!this.masterEnabled) return null;
    const mod = loadAntibanModule();
    if (!mod) return null;
    let monitor = this.healthMonitors.get(accountIdentity);
    if (!monitor) {
      monitor = new mod.HealthMonitor({ autoPauseAt: 'high' });
      this.healthMonitors.set(accountIdentity, monitor);
    }
    return monitor;
  }

  /**
   * Ask the engine whether this send may proceed and how long to wait first.
   * Returns null when the engine is unavailable, so callers fall back to existing behaviour.
   *
   * `seed` (from the durable risk row) is used only when this account's engine is built for the
   * first time this process; subsequent calls reuse the live in-memory instance and ignore it.
   */
  async advise(accountIdentity: string, recipientJid: string, content: string, seed?: WarmUpSeed): Promise<AntibanAdvice | null> {
    const instance = this.instanceFor(accountIdentity, seed);
    if (!instance) return null;
    try {
      const decision = await instance.beforeSend(recipientJid, content);
      return {
        allowed: decision.allowed,
        delayMs: Math.max(0, Math.round(decision.delayMs ?? 0)),
        reason: decision.reason,
        risk: decision.health?.risk ?? 'low',
        warmUpDay: decision.warmUpDay,
      };
    } catch (error) {
      // An advisory layer must never be able to block a send by throwing.
      this.logger.warn('Anti-ban advice failed; allowing send', {
        action: 'antiban_advise_failed',
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  recordSent(accountIdentity: string, recipientJid: string, content: string, messageId?: string): void {
    try {
      this.instanceFor(accountIdentity)?.afterSend(recipientJid, content, messageId);
    } catch {
      // Bookkeeping only — never surface.
    }
  }

  recordFailed(accountIdentity: string, error?: string): void {
    try {
      this.instanceFor(accountIdentity)?.afterSendFailed(error);
    } catch {
      /* bookkeeping only */
    }
  }

  recordDisconnect(accountIdentity: string, reason: string | number): void {
    try {
      this.instanceFor(accountIdentity)?.onDisconnect(reason);
      this.healthFor(accountIdentity)?.recordDisconnect(reason);
    } catch {
      /* bookkeeping only */
    }
  }

  recordReconnect(accountIdentity: string): void {
    try {
      this.instanceFor(accountIdentity)?.onReconnect();
      this.healthFor(accountIdentity)?.recordReconnect();
    } catch {
      /* bookkeeping only */
    }
  }

  /**
   * Produce a technically-unique variant of `text`.
   * Returns the input unchanged when variation is off or the text is empty.
   */
  vary(accountIdentity: string, text: string): string {
    if (!text) return text;
    try {
      return this.variatorFor(accountIdentity)?.vary(text) ?? text;
    } catch {
      return text;
    }
  }

  /** Engine-side counters for the status endpoint. Null when unavailable. */
  stats(accountIdentity: string): Record<string, unknown> | null {
    const instance = this.instances.get(accountIdentity);
    if (!instance) return null;
    try {
      const stats = instance.getStats();
      return {
        preset: this.preset,
        messagesAllowed: stats.messagesAllowed,
        messagesBlocked: stats.messagesBlocked,
        health: { risk: stats.health?.risk, score: stats.health?.score, reasons: stats.health?.reasons },
        warmUp: stats.warmUp,
        rateLimiter: stats.rateLimiter,
        contentVariation: this.contentVariationEnabled,
        adaptiveDelay: this.adaptiveDelayEnabled,
      };
    } catch {
      return null;
    }
  }

  /** Release an account's engine (e.g. session logged out) so its timers stop. */
  release(accountIdentity: string): void {
    try {
      this.instances.get(accountIdentity)?.destroy();
    } catch {
      /* best effort */
    }
    this.instances.delete(accountIdentity);
    this.variators.delete(accountIdentity);
    this.healthMonitors.delete(accountIdentity);
  }

  /** AntiBan owns interval timers; without this the process will not exit cleanly. */
  onApplicationShutdown(): void {
    for (const identity of [...this.instances.keys()]) this.release(identity);
  }
}
