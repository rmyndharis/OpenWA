import type { ValueTransformer } from 'typeorm';

/** Column length of `sessions.pushName` (`varchar(100)` in Unicode code points on PostgreSQL). */
export const SESSION_PUSH_NAME_MAX_LENGTH = 100;

/**
 * Strip U+0000 and clamp `value` to at most `maxCodePoints` Unicode code points without splitting
 * UTF-16 surrogate pairs, matching PostgreSQL's `varchar(N)` character-length limit.
 */
export function clampCodePoints(value: string, maxCodePoints: number): string {
  const clean = value.replaceAll('\u0000', '');
  if (clean.length <= maxCodePoints) return clean;
  const points = Array.from(clean);
  return points.length <= maxCodePoints ? clean : points.slice(0, maxCodePoints).join('');
}

/** Sanitize a session `pushName` value (NUL-stripped and clamped to 100 Unicode code points). */
export function sanitizeSessionPushName(value: unknown): unknown {
  return typeof value === 'string' ? clampCodePoints(value, SESSION_PUSH_NAME_MAX_LENGTH) : value;
}

/**
 * TypeORM column transformer for `sessions.pushName`: drops U+0000 and clamps to 100 Unicode code
 * points so long WhatsApp display names (including multi-code-point emoji sequences) never fail
 * PostgreSQL's `varchar(100)` constraint (SQLSTATE 22001).
 */
export const SessionPushNameTransformer: ValueTransformer = {
  to: (value: unknown) => sanitizeSessionPushName(value),
  from: (value: unknown) => value,
};
