import { formatDateID, formatDateTimeID } from './format-date-id';

describe('formatDateTimeID / formatDateID', () => {
  it('renders Indonesian long date + WIB time from a UTC instant', () => {
    // 02.45 UTC = 09.45 WIB
    expect(formatDateTimeID('2026-12-16T02:45:00.000Z')).toBe('16 Desember 2026, 09.45 WIB');
    expect(formatDateID('2026-12-16T02:45:00.000Z')).toBe('16 Desember 2026');
  });

  it('rolls the calendar day in Asia/Jakarta, not UTC', () => {
    // 17.30 UTC on 15 Dec = 00.30 WIB on 16 Dec
    expect(formatDateTimeID('2026-12-15T17:30:00.000Z')).toBe('16 Desember 2026, 00.30 WIB');
  });

  it('accepts Date objects and renders invalid input as an em dash', () => {
    expect(formatDateID(new Date('2026-01-05T00:00:00.000Z'))).toBe('5 Januari 2026');
    expect(formatDateTimeID('bukan-tanggal')).toBe('—');
    expect(formatDateID(Number.NaN)).toBe('—');
  });
});
