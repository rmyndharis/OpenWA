import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDateID, formatDateTimeID } from './formatDateId.ts';

test('formatDateTimeID renders Indonesian long date + WIB time', () => {
  assert.equal(formatDateTimeID('2026-12-16T02:45:00.000Z'), '16 Desember 2026, 09.45 WIB');
  assert.equal(formatDateID('2026-12-16T02:45:00.000Z'), '16 Desember 2026');
});

test('formatDateTimeID rolls the day in Asia/Jakarta', () => {
  assert.equal(formatDateTimeID('2026-12-15T17:30:00.000Z'), '16 Desember 2026, 00.30 WIB');
});

test('invalid input renders as an em dash', () => {
  assert.equal(formatDateTimeID('bukan-tanggal'), '—');
  assert.equal(formatDateID(Number.NaN), '—');
});
