import { ConfigService } from '@nestjs/config';
import { MAX_RETENTION_MS, resolvePositiveIntEnv } from '../../common/utils/env-int';
import { parseQuietHours, type QuietHoursWindow } from '../../common/utils/quiet-hours';

/**
 * Pacing policy for outbound sends, resolved from the environment.
 *
 * Kept out of `feature-flags.ts` because it is a policy object rather than a set of independent
 * booleans, and because every numeric field needs the clamping below — a bad value here does not
 * misconfigure a feature, it decides whether messages are refused.
 */
export interface SendPacingConfig {
  /** Opt-in — default OFF, so an upgrade never starts refusing sends on its own. */
  enabled: boolean;
  /**
   * Daily send allowance by session age in days: index 0 is the session's first day, and the last
   * entry applies to every day beyond the schedule's length. A brand-new WhatsApp account that
   * immediately sends at volume is the classic ban pattern, so the allowance starts small and grows.
   */
  warmupSchedule: number[];
  /**
   * Daily allowance for **cold reachouts** — the first message to a chat this account has no history
   * with in either direction, under any form the contact is stored by (its phone, or a lid the gateway
   * holds a reported pairing for; a lid sees its phone but not that phone's other lids). Same by-age
   * shape as `warmupSchedule`, and a single number is a flat cap. `0` or `off` disables the rule (an
   * empty value does too, outside a container env).
   *
   * Separate from the overall cap because the two bound different risks. Answering people who
   * already wrote to you is not what gets numbers banned; starting conversations with strangers is,
   * and WhatsApp's own restriction for it (the reachout timelock) targets exactly that.
   */
  coldSchedule: number[];
  /** Consecutive send failures that trip the breaker. */
  breakerThreshold: number;
  /** How long the breaker stays open before it lets traffic through again. */
  breakerCooldownMs: number;
  /**
   * `SEND_QUIET_HOURS`: local hours during which every send is refused until the window ends, or null
   * for none. Independent of `enabled`: it applies whenever it is set, and a session's own
   * `config.quietHours` overrides it (see SendPacingService.assertOutsideQuietHours). Boot refuses a
   * malformed value (quietHoursEnvError), so null here only ever means unset or `off`.
   */
  quietHours: QuietHoursWindow | null;
  /** `SEND_QUIET_HOURS_TZ`, default UTC: the zone of the window above and of a session window that names none. */
  quietHoursTimeZone: string;
  /**
   * `SEND_PACING_MIN_GAP_MS`: the least time between two sends of one session, or null for none.
   * Independent of `enabled`. A session's own `config.minGapMs` overrides it (see
   * SendPacingService.assertMinGap). Boot refuses a malformed value, so null here only means unset or `off`.
   */
  minGapMs: number | null;
  /**
   * `SEND_PACING_MAX_PER_HOUR`: the most sends of one session in any 60 minutes, or null for no limit. Independent of
   * `enabled`, like the gap above, and a session's own `config.maxPerHour` overrides it (see
   * SendPacingService.assertUnderHourlyCap). A malformed value stops the boot as well.
   */
  maxPerHour: number | null;
}

/** A cautious two-week ramp: ~1 message every 3 minutes on day one, ~2/minute by the second week. */
const DEFAULT_WARMUP_SCHEDULE = [20, 40, 80, 160, 320, 640, 1000];
/** Deliberately far below the overall ramp: a stranger costs more standing than a reply does. */
const DEFAULT_COLD_SCHEDULE = [5, 10, 20, 40, 60, 80, 100];
const DEFAULT_BREAKER_THRESHOLD = 5;
const DEFAULT_BREAKER_COOLDOWN_MS = 15 * 60_000;

// A cap of 0 would refuse every send, which is never what a misconfigured value should mean, so the
// floor is 1. The ceiling is a sanity bound, not a WhatsApp limit — nobody's real allowance is 100k,
// and a fat-fingered value that large would silently disable the whole mechanism.
const MIN_DAILY_CAP = 1;
const MAX_DAILY_CAP = 100_000;
const MIN_BREAKER_THRESHOLD = 1;
const MIN_BREAKER_COOLDOWN_MS = 1000;
/** The longest gap: an hour is the most a caller is asked to wait before it sends again. 0 is "no gap". */
export const MAX_GAP_MS = 60 * 60_000;

/** The largest hourly cap: what a session lets through in an hour is kept in memory. 0 is "no cap". */
export const MAX_HOURLY_CAP = 10_000;

const isOff = (raw: string | undefined): boolean => {
  const value = raw?.trim().toLowerCase();
  return value === undefined || value === '' || value === 'off' || value === '0';
};

/** Why the value of a limit that `0` or `off` turns off cannot be used, or null when it can (or is unset). */
function limitEnvError(name: string, unit: string, raw: string | undefined, max: number): string | null {
  if (isOff(raw)) return null;
  const value = Number(raw!.trim());
  if (!Number.isInteger(value) || value < 0 || value > max) {
    return `${name} must be a whole number of ${unit} from 0 to ${max}, or off (got ${JSON.stringify(raw)})`;
  }
  return null;
}

/**
 * Why `SEND_PACING_MIN_GAP_MS` cannot be used, or null when it can (or is unset). Boot refuses on it:
 * a typo that silently meant "no gap" would send as fast as callers ask, which is what they set it against.
 */
export const minGapEnvError = (raw: string | undefined): string | null =>
  limitEnvError('SEND_PACING_MIN_GAP_MS', 'milliseconds', raw, MAX_GAP_MS);

/** The same for `SEND_PACING_MAX_PER_HOUR`, where a typo would mean "no cap". */
export const maxPerHourEnvError = (raw: string | undefined): string | null =>
  limitEnvError('SEND_PACING_MAX_PER_HOUR', 'sends', raw, MAX_HOURLY_CAP);

/** The environment's minimum gap, or null for none. A value boot would refuse also reads as none. */
export function parseMinGap(raw: string | undefined): number | null {
  return minGapEnvError(raw) || isOff(raw) ? null : Number(raw!.trim());
}

/** The environment's hourly cap, read the same way. */
export function parseMaxPerHour(raw: string | undefined): number | null {
  return maxPerHourEnvError(raw) || isOff(raw) ? null : Number(raw!.trim());
}

/** A limit of a session's stored config: 0 for none, or null when the session follows the environment. */
function sessionLimit(config: unknown, key: 'minGapMs' | 'maxPerHour', max: number): number | null {
  const value = (config as Record<string, unknown> | null | undefined)?.[key];
  if (value === false) return 0;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : null;
}

/**
 * The `minGapMs` of a session's stored config: 0 for no gap, or null when the session follows
 * `SEND_PACING_MIN_GAP_MS`, which a value written around the validator does too.
 */
export const sessionMinGap = (config: unknown): number | null => sessionLimit(config, 'minGapMs', MAX_GAP_MS);

/** The `maxPerHour` of a session's stored config: 0 for no cap, or null when it follows `SEND_PACING_MAX_PER_HOUR`. */
export const sessionMaxPerHour = (config: unknown): number | null => sessionLimit(config, 'maxPerHour', MAX_HOURLY_CAP);

/**
 * Parse a comma-separated warm-up schedule (`"20,40,80"`). Any malformed entry falls the WHOLE
 * schedule back to the default rather than being skipped: a schedule with a hole in it would apply a
 * silently different ramp than the operator wrote, and quietly sending more than intended is the one
 * failure this feature exists to prevent.
 */
function parseSchedule(raw: string | undefined, fallback: number[]): number[] {
  // An explicit off value is a deliberate "no rule", distinct from an unset one. Only the cold cap
  // uses it; the overall cap has no off switch short of disabling pacing. `0` and `off` exist because
  // boot deletes a blank container env var, so the empty value only ever reaches here from a .env file.
  if (raw !== undefined && ['', '0', 'off'].includes(raw.trim().toLowerCase())) {
    return fallback === DEFAULT_COLD_SCHEDULE ? [] : fallback;
  }
  if (!raw) return fallback;
  const parts = raw.split(',').map(part => resolvePositiveIntEnv(part, 0, MAX_DAILY_CAP));
  if (parts.length === 0 || parts.some(n => n < MIN_DAILY_CAP)) {
    return fallback;
  }
  return parts;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = resolvePositiveIntEnv(raw, 0, max);
  return value >= min ? value : fallback;
}

/** Derive the policy from an environment map. Pure and parameterised for testability. */
export function computeSendPacingConfig(env: NodeJS.ProcessEnv = process.env): SendPacingConfig {
  return {
    enabled: env.SEND_PACING_ENABLED === 'true',
    warmupSchedule: parseSchedule(env.SEND_PACING_WARMUP_SCHEDULE, DEFAULT_WARMUP_SCHEDULE),
    coldSchedule: parseSchedule(env.SEND_PACING_COLD_DAILY_CAP, DEFAULT_COLD_SCHEDULE),
    breakerThreshold: parsePositiveInt(
      env.SEND_PACING_BREAKER_THRESHOLD,
      DEFAULT_BREAKER_THRESHOLD,
      MIN_BREAKER_THRESHOLD,
    ),
    breakerCooldownMs: parsePositiveInt(
      env.SEND_PACING_BREAKER_COOLDOWN_MS,
      DEFAULT_BREAKER_COOLDOWN_MS,
      MIN_BREAKER_COOLDOWN_MS,
      MAX_RETENTION_MS,
    ),
    quietHours: parseQuietHours(env.SEND_QUIET_HOURS, env.SEND_QUIET_HOURS_TZ),
    quietHoursTimeZone: env.SEND_QUIET_HOURS_TZ?.trim() || 'UTC',
    minGapMs: parseMinGap(env.SEND_PACING_MIN_GAP_MS),
    maxPerHour: parseMaxPerHour(env.SEND_PACING_MAX_PER_HOUR),
  };
}

/**
 * Resolve the policy, preferring the ConfigService snapshot and falling back to a live `process.env`
 * read when ConfigService is absent — the same arrangement `resolveFeatureFlags` uses, and for the
 * same reason: unit tests construct services without the global ConfigModule and mutate `process.env`.
 */
export function resolveSendPacingConfig(configService?: Pick<ConfigService, 'get'>): SendPacingConfig {
  return configService?.get<SendPacingConfig>('sendPacing') ?? computeSendPacingConfig();
}
