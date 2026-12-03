import { ContactCard } from '../interfaces/whatsapp-engine.interface';
import { phoneDigits } from '../identity/wa-id';

/** A value with each run of CR and LF read as one space: the way a contact card shows a name with a line break. */
export const stripLineBreaks = (s: string): string => s.replace(/[\r\n]+/g, ' ');

/**
 * Build a VERSION:3.0 vCard for a contact-card send, shared by both engine adapters.
 *
 * CR/LF are stripped from the name and number so a crafted value (e.g. `name = "Alice\r\nEMAIL:..."`)
 * cannot inject extra vCard lines/fields, and the `waid` is reduced to digits. The number is used once
 * in the TEL value as-is (after the CR/LF strip) rather than being unconditionally `+`-prefixed.
 */
export function buildVCard(contact: ContactCard): string {
  // Escape the vCard structural characters in a text value (RFC 6350 §3.4). Backslash MUST be escaped
  // first so the backslashes we add for ; and , are not themselves doubled. NOTE: the source literals
  // are double-backslashed on purpose — `'\\;'` is a literal backslash+semicolon, whereas `'\;'` would
  // be a JS no-op (the unknown escape collapses to just `;`).
  const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,');
  const name = stripLineBreaks(contact.name);
  const number = stripLineBreaks(contact.number);
  const waid = phoneDigits(number);
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `FN:${esc(name)}`,
    `TEL;type=CELL;type=VOICE;waid=${waid}:${number}`,
    'END:VCARD',
  ].join('\n');
}
