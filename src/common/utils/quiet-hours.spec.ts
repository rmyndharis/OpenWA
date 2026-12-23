import {
  notifySessionQuietHoursChanged,
  onSessionQuietHoursChanged,
  parseQuietHours,
  quietHoursEnvError,
  secondsUntilQuietHoursEnd,
  sessionQuietHours,
  sessionQuietHoursError,
  type QuietHoursWindow,
} from './quiet-hours';

const at = (iso: string) => new Date(iso);

describe('SEND_QUIET_HOURS', () => {
  it('reads a range that wraps midnight, in UTC by default', () => {
    expect(parseQuietHours('22-7', undefined)).toEqual({ startHour: 22, endHour: 7, timeZone: 'UTC' });
  });

  it('keeps a named zone and tolerates spaces', () => {
    expect(parseQuietHours(' 1 - 6 ', 'Asia/Riyadh')).toEqual({ startHour: 1, endHour: 6, timeZone: 'Asia/Riyadh' });
  });

  it.each([[undefined], [''], ['off'], ['OFF'], ['0']])('treats %p as no quiet hours, and boot accepts it', raw => {
    expect(parseQuietHours(raw, 'UTC')).toBeNull();
    expect(quietHoursEnvError(raw, 'UTC')).toBeNull();
  });

  // A typo must not silently mean "send all night": boot refuses it.
  it.each([['22'], ['22-'], ['24-6'], ['5-5'], ['a-b'], ['22-7-1'], ['-1-6']])('refuses %p at boot', raw => {
    expect(quietHoursEnvError(raw, 'UTC')).toMatch(/SEND_QUIET_HOURS must be/);
    expect(parseQuietHours(raw, 'UTC')).toBeNull();
  });

  it('refuses an unknown time zone at boot, even with the window off', () => {
    expect(quietHoursEnvError('22-7', 'Mars/Olympus')).toMatch(/SEND_QUIET_HOURS_TZ/);
    expect(quietHoursEnvError(undefined, 'Mars/Olympus')).toMatch(/SEND_QUIET_HOURS_TZ/);
  });
});

describe('config.quietHours', () => {
  it.each([[false], [{ start: 22, end: 7 }], [{ start: 0, end: 23, timeZone: 'Asia/Riyadh' }]])('accepts %p', value => {
    expect(sessionQuietHoursError(value)).toBeNull();
  });

  it.each([
    [true, /false or an object/],
    ['22-7', /false or an object/],
    [[22, 7], /false or an object/],
    [{ start: 22 }, /end/],
    [{ start: 24, end: 7 }, /start/],
    [{ start: 1.5, end: 7 }, /start/],
    [{ start: '22', end: 7 }, /start/],
    [{ start: 5, end: 5 }, /differ/],
    [{ start: 22, end: 7, timeZone: 'Mars/Olympus' }, /timeZone/],
    [{ start: 22, end: 7, timeZone: 3 }, /timeZone/],
    [{ start: 22, end: 7, tz: 'UTC' }, /unknown key/],
  ])('refuses %p', (value, message) => {
    expect(sessionQuietHoursError(value)).toMatch(message);
  });

  it('reads a window, false, or nothing to inherit', () => {
    expect(sessionQuietHours({ quietHours: { start: 22, end: 7 } }, 'Asia/Riyadh')).toEqual({
      startHour: 22,
      endHour: 7,
      timeZone: 'Asia/Riyadh',
    });
    expect(sessionQuietHours({ quietHours: { start: 1, end: 5, timeZone: 'UTC' } }, 'Asia/Riyadh')).toEqual({
      startHour: 1,
      endHour: 5,
      timeZone: 'UTC',
    });
    expect(sessionQuietHours({ quietHours: false }, 'UTC')).toBe(false);
    expect(sessionQuietHours({}, 'UTC')).toBeUndefined();
    expect(sessionQuietHours(null, 'UTC')).toBeUndefined();
  });

  // A row written around the validator (a restore) neither refuses sends nor lifts the environment's window.
  it('inherits the environment for a stored value it would not accept', () => {
    expect(sessionQuietHours({ quietHours: { start: 5, end: 5 } }, 'UTC')).toBeUndefined();
    expect(sessionQuietHours({ quietHours: 'yes' }, 'UTC')).toBeUndefined();
  });

  it('tells subscribers a session changed until they unsubscribe', () => {
    const seen: unknown[] = [];
    const off = onSessionQuietHoursChanged((id, config) => seen.push([id, config]));
    notifySessionQuietHoursChanged('s1', { quietHours: false });
    off();
    notifySessionQuietHoursChanged('s2', {});
    expect(seen).toEqual([['s1', { quietHours: false }]]);
  });
});

describe('secondsUntilQuietHoursEnd', () => {
  const overnight: QuietHoursWindow = { startHour: 22, endHour: 7, timeZone: 'UTC' };
  const daytime: QuietHoursWindow = { startHour: 9, endHour: 17, timeZone: 'UTC' };

  it('is 0 outside the window', () => {
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T12:00:00Z'), overnight)).toBe(0);
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T21:59:59Z'), overnight)).toBe(0);
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T07:00:00Z'), overnight)).toBe(0);
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T17:00:00Z'), daytime)).toBe(0);
  });

  it('counts to the end of a window that wraps midnight, from either side of it', () => {
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T22:00:00Z'), overnight)).toBe(9 * 3600);
    expect(secondsUntilQuietHoursEnd(at('2026-03-11T06:30:15Z'), overnight)).toBe(29 * 60 + 45);
  });

  it('counts across the end of the year', () => {
    expect(secondsUntilQuietHoursEnd(at('2026-12-31T23:30:00Z'), overnight)).toBe(7.5 * 3600);
  });

  it('counts to the end of a window inside one day', () => {
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T16:59:30Z'), daytime)).toBe(30);
  });

  it('reads the hour in the configured zone', () => {
    // 20:00 UTC is 23:00 in Riyadh (UTC+3), so eight hours remain until 07:00 there.
    const riyadh = { ...overnight, timeZone: 'Asia/Riyadh' };
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T20:00:00Z'), riyadh)).toBe(8 * 3600);
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T04:00:00Z'), riyadh)).toBe(0);
  });

  it('works in a zone with a half-hour offset', () => {
    // 17:00 UTC is 22:30 in Kolkata (UTC+5:30): 8.5 hours until 07:00.
    const kolkata = { ...overnight, timeZone: 'Asia/Kolkata' };
    expect(secondsUntilQuietHoursEnd(at('2026-03-10T17:00:00Z'), kolkata)).toBe(8.5 * 3600);
  });

  it('follows the wall clock across a spring-forward change', () => {
    // New York springs forward on 2026-03-08 at 02:00, so the night from 22:00 to 07:00 lasts 8 real hours.
    const ny = { ...overnight, timeZone: 'America/New_York' };
    expect(secondsUntilQuietHoursEnd(at('2026-03-08T03:00:00Z'), ny)).toBe(8 * 3600);
  });

  it('follows the wall clock across a fall-back change', () => {
    // New York falls back on 2026-11-01 at 02:00, so the night from 22:00 to 07:00 lasts 10 real hours.
    const ny = { ...overnight, timeZone: 'America/New_York' };
    expect(secondsUntilQuietHoursEnd(at('2026-11-01T02:00:00Z'), ny)).toBe(10 * 3600);
  });

  it('covers both occurrences of an hour the fall-back change repeats', () => {
    // On the fall-back night 01:00-01:59 happens twice in New York, so a 1-2 window lasts two real hours.
    const ny = { startHour: 1, endHour: 2, timeZone: 'America/New_York' };
    // 05:00 UTC is the first 01:00 (EDT).
    expect(secondsUntilQuietHoursEnd(at('2026-11-01T05:00:00Z'), ny)).toBe(2 * 3600);
  });

  it.each([
    // Lord Howe goes back half an hour, from 02:00 to 01:30, and forward from 02:00 to 02:30.
    ['a half-hour fall back', 'Australia/Lord_Howe', [22, 2], '2026-04-04T11:00:00Z', 4.5],
    ['a half-hour spring forward', 'Australia/Lord_Howe', [22, 3], '2026-10-03T11:30:00Z', 4.5],
    // Chatham springs forward from 02:45 to 03:45, past the end of the window.
    ['a shift inside an hour', 'Pacific/Chatham', [22, 3], '2026-09-26T09:15:00Z', 4.75],
    // Nuuk skips 23:00 to 24:00, the only hour this window leaves open.
    ['a shift over the open hour', 'America/Nuuk', [0, 23], '2026-03-28T02:00:00Z', 46],
  ])('counts to the minute across %s', (_name, timeZone, [startHour, endHour], from, hours) => {
    expect(secondsUntilQuietHoursEnd(at(from), { startHour, endHour, timeZone })).toBe(hours * 3600);
  });
});

describe('time zone formatters', () => {
  it('builds one formatter per zone, not one per check', () => {
    const spy = jest.spyOn(Intl, 'DateTimeFormat');
    // A zone no other test uses, so the module-level cache starts empty for it.
    const window = { startHour: 0, endHour: 23, timeZone: 'Pacific/Apia' };

    secondsUntilQuietHoursEnd(new Date('2026-03-10T12:00:00Z'), window);
    secondsUntilQuietHoursEnd(new Date('2026-03-10T13:00:00Z'), window);

    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
