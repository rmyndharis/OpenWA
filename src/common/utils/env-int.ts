/**
 * Conservative upper bound for date-cutoff windows (about a century). TypeORM binds Dates on
 * SQLite with 4-digit years, so cutoffs far in the past wrap past year -2000 and sort after today,
 * while future expiries past year 9999 format as `+010000-...` and sort before `2026-...`. Larger
 * offsets also overflow JS Date (`+-8.64e15` ms) to `Invalid Date`.
 */
export const MAX_RETENTION_DAYS = 36500;
export const MAX_RETENTION_HOURS = MAX_RETENTION_DAYS * 24;
export const MAX_RETENTION_MS = MAX_RETENTION_DAYS * 86_400_000;

/**
 * Read a strictly positive decimal-integer knob from the environment. Blank, whitespace-only,
 * zero, negative, unit-suffixed (e.g. `50mb`, `30s`), fractional, non-decimal, unsafe-integer, or
 * out-of-range values fall back to `fallback`.
 */
export function positiveIntFromEnv(name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  return resolvePositiveIntEnv(process.env[name], fallback, max);
}

/**
 * A positive integer from a raw environment value, for the limiters that read their budget leniently:
 * blank, non-numeric, non-positive, and unsafe-integer values fall back, and a fraction is floored
 * (`2.9` reads as 2).
 */
export function positiveIntOrDefault(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  return Number.isSafeInteger(i) && i >= 1 ? i : fallback;
}

/**
 * Shared parser for numeric env knobs whose 0 is a documented opt-out (unlimited / disabled).
 * `Number('')` is 0, so a blank or whitespace-only value (such as a compose `${KEY:-}` forward)
 * falls back to `fallback` instead of landing on 0 or `NaN`. Requires plain decimal digits and an
 * exact safe integer (optionally capped at `max`) to match `env.validation.ts`.
 */
export function resolveNonNegativeIntEnv(
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n <= max ? n : fallback;
}

/**
 * Shared parser for strictly positive decimal-integer env knobs. Blank, whitespace-only, zero,
 * negative, non-decimal, unsafe-integer, or `> max` values fall back to `fallback` instead of
 * producing `NaN`, 0, or leading-digit truncations.
 */
export function resolvePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const n = resolveNonNegativeIntEnv(raw, -1, max);
  return n > 0 ? n : fallback;
}

/**
 * Shared parser for signed decimal-integer env knobs (such as retention windows where `<= 0`
 * disables or triggers a documented fallback). Blank, whitespace-only, unit-suffixed, fractional,
 * non-decimal, or unsafe-integer values fall back to `fallback`.
 */
export function resolveSignedIntEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return fallback;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) return fallback;
  return n === 0 ? 0 : n;
}
