/**
 * Indonesian display dates (locale id-ID, Asia/Jakarta) for user-facing
 * surfaces: alert emails and any API text meant to be read by a person.
 * Raw ISO timestamps in API payloads / the database stay untouched — this
 * is display formatting only.
 *
 * Style (one consistent shape everywhere):
 *   formatDateTimeID -> "16 Desember 2026, 09.45 WIB"
 *   formatDateID     -> "16 Desember 2026"
 */
const DATE_TIME = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const DATE_ONLY = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

/** "16 Desember 2026, 09.45 WIB" — invalid input renders as an em dash. */
export function formatDateTimeID(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = Object.fromEntries(DATE_TIME.formatToParts(date).map(p => [p.type, p.value]));
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}.${parts.minute} WIB`;
}

/** "16 Desember 2026" — invalid input renders as an em dash. */
export function formatDateID(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return DATE_ONLY.format(date);
}
