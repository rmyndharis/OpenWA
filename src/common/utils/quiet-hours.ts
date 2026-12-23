/**
 * Quiet hours: a daily window, in a named time zone, during which the send pacing governor refuses
 * outbound sends.
 *
 * Sending at 3 a.m. local time is both a poor experience for the recipient and a pattern WhatsApp
 * associates with automation, so an operator can declare the hours their audience is asleep, for every
 * session (`SEND_QUIET_HOURS`) or for one session (`config.quietHours`). The window is in whole hours:
 * `startHour` inclusive, `endHour` exclusive, and it wraps midnight when `startHour > endHour` (`22-7` is
 * 22:00 to 06:59).
 *
 * Kept in common/ because both the session module (validating `config.quietHours`) and the message
 * module (enforcing it) read it, and the message module already depends on the session module.
 */
export interface QuietHoursWindow {
  startHour: number;
  endHour: number;
  /** An IANA zone such as `Asia/Riyadh`. */
  timeZone: string;
}

/**
 * What a session's `config.quietHours` says: a window of its own, `false` for none even when
 * `SEND_QUIET_HOURS` sets one, or `undefined` to inherit the environment's.
 */
export type SessionQuietHours = QuietHoursWindow | false | undefined;

const QUARTER_HOUR_MS = 900_000;
const RANGE = /^(\d{1,2})\s*-\s*(\d{1,2})$/;

// One formatter per zone. Building one is costly and the quiet-hours check runs on every send, and a refused
// send reads the clock once per quarter hour left, so it would otherwise build up to two hundred. Only zones that construct are cached,
// and those are the finite IANA set, so the map cannot grow without bound.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

const isHour = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23;

const isOff = (raw: string | undefined): boolean => {
  const value = raw?.trim().toLowerCase();
  return !value || value === 'off' || value === '0';
};

/**
 * Why `SEND_QUIET_HOURS` / `SEND_QUIET_HOURS_TZ` cannot be used, or null when they can (or are unset).
 * Boot refuses on it: a typo that silently meant "no quiet hours" would send at night, which is the
 * one thing the operator set it to prevent.
 */
export function quietHoursEnvError(raw: string | undefined, rawTimeZone: string | undefined): string | null {
  const timeZone = rawTimeZone?.trim();
  if (timeZone && !isValidTimeZone(timeZone)) {
    return `SEND_QUIET_HOURS_TZ must be an IANA time zone such as Asia/Riyadh (got ${JSON.stringify(rawTimeZone)})`;
  }
  if (isOff(raw)) return null;
  const match = RANGE.exec(raw!.trim());
  const startHour = Number(match?.[1]);
  const endHour = Number(match?.[2]);
  if (!match || !isHour(startHour) || !isHour(endHour) || startHour === endHour) {
    return `SEND_QUIET_HOURS must be START-END in whole hours 0-23 with START != END, such as 22-7, or off (got ${JSON.stringify(raw)})`;
  }
  return null;
}

/** The environment's window, or null for none. A value boot would refuse also reads as none. */
export function parseQuietHours(raw: string | undefined, rawTimeZone: string | undefined): QuietHoursWindow | null {
  if (isOff(raw) || quietHoursEnvError(raw, rawTimeZone)) return null;
  const match = RANGE.exec(raw!.trim())!;
  return { startHour: Number(match[1]), endHour: Number(match[2]), timeZone: rawTimeZone?.trim() || 'UTC' };
}

/**
 * Why a value cannot be stored as `config.quietHours`, or null when it can. Accepts `false` or
 * `{ start, end, timeZone? }` with whole hours 0-23, `start !== end` and a known IANA zone, and no
 * other keys. `null` and `undefined` are the caller's business (clear / leave alone).
 */
export function sessionQuietHoursError(value: unknown): string | null {
  if (value === false) return null;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'quietHours must be false or an object { start, end, timeZone? }';
  }
  const { start, end, timeZone, ...rest } = value as Record<string, unknown>;
  const extra = Object.keys(rest);
  if (extra.length > 0) return `quietHours has unknown key(s): ${extra.join(', ')}`;
  if (!isHour(start)) return 'quietHours.start must be a whole hour from 0 to 23';
  if (!isHour(end)) return 'quietHours.end must be a whole hour from 0 to 23';
  if (start === end) return 'quietHours.start and quietHours.end must differ';
  if (timeZone !== undefined && (typeof timeZone !== 'string' || !isValidTimeZone(timeZone))) {
    return 'quietHours.timeZone must be an IANA time zone such as Asia/Riyadh';
  }
  return null;
}

/**
 * Read a session's stored `config.quietHours`. A value that would not pass sessionQuietHoursError (a
 * row restored from elsewhere, say) inherits the environment's window rather than refusing sends or
 * silently lifting quiet hours. A window with no `timeZone` is read in `defaultTimeZone`, the
 * environment's zone, so a deployment that set one zone need not repeat it per session.
 */
export function sessionQuietHours(config: unknown, defaultTimeZone: string): SessionQuietHours {
  const value = (config as Record<string, unknown> | null | undefined)?.quietHours;
  if (value === undefined || value === null || sessionQuietHoursError(value)) return undefined;
  if (value === false) return false;
  const { start, end, timeZone } = value as { start: number; end: number; timeZone?: string };
  return { startHour: start, endHour: end, timeZone: timeZone ?? defaultTimeZone };
}

/** The wall-clock time of `now` in `timeZone`. */
function localTime(now: Date, timeZone: string): { hour: number; minute: number; second: number } {
  const parts = formatterFor(timeZone).formatToParts(now);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  return { hour: get('hour'), minute: get('minute'), second: get('second') };
}

function insideWindow(hour: number, window: QuietHoursWindow): boolean {
  return window.startHour < window.endHour
    ? hour >= window.startHour && hour < window.endHour
    : hour >= window.startHour || hour < window.endHour;
}

/**
 * Seconds until sends are allowed again, or 0 when `now` is outside the window.
 *
 * Counted forward on the local wall clock, not by arithmetic on hours, so a daylight-saving shift inside the
 * window lengthens or shortens the wait by what the clock actually does. A quarter of an hour at a time: every
 * zone's offset is a multiple of one, and so is every shift (half an hour on Lord Howe Island).
 */
export function secondsUntilQuietHoursEnd(now: Date, window: QuietHoursWindow): number {
  const { hour, minute, second } = localTime(now, window.timeZone);
  if (!insideWindow(hour, window)) return 0;
  // Bounded by two days: a shift can skip the one hour a 23-hour window leaves open.
  let probe = now.getTime() - ((minute % 15) * 60 + second) * 1000 - now.getMilliseconds();
  for (let i = 0; i < 2 * 24 * 4; i++) {
    probe += QUARTER_HOUR_MS;
    if (!insideWindow(localTime(new Date(probe), window.timeZone).hour, window)) break;
  }
  return Math.max(1, Math.ceil((probe - now.getTime()) / 1000));
}

const listeners = new Set<(sessionId: string, config: unknown) => void>();

/**
 * Called with a session's whole stored `config` when its `quietHours` may have changed (create, PATCH),
 * so the pacing governor's in-memory index follows at once instead of at its next reload. Returns the
 * unsubscribe.
 */
export function onSessionQuietHoursChanged(listener: (sessionId: string, config: unknown) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifySessionQuietHoursChanged(sessionId: string, config: unknown): void {
  for (const listener of listeners) listener(sessionId, config);
}
