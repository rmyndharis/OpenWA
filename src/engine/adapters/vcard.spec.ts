import { buildVCard } from './vcard';

describe('buildVCard', () => {
  it('strips CR/LF from name and number so extra vCard lines cannot be injected', () => {
    const vcard = buildVCard({ name: 'Alice\r\nEMAIL:attacker@evil.com', number: '+1 234\r\nNOTE:x' });
    // A bare CR left behind would still read as a line break to some vCard consumers.
    expect(vcard).not.toMatch(/\r/);
    const lines = vcard.split('\n');
    // No injected lines — exactly the five canonical vCard lines. The crafted text is folded into the
    // FN/TEL values as inline text rather than becoming a standalone EMAIL/NOTE property line.
    expect(lines).toHaveLength(5);
    expect(lines.some(l => l.startsWith('EMAIL:') || l.startsWith('NOTE:'))).toBe(false);
    expect(lines[0]).toBe('BEGIN:VCARD');
    expect(lines[4]).toBe('END:VCARD');
  });

  it('reduces the waid to digits only', () => {
    const vcard = buildVCard({ name: 'Bob', number: '+1 (234) 567-8900' });
    expect(vcard).toContain('waid=12345678900:');
  });

  // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`, and a device suffix names one of its devices.
  it.each(['628123456789.0@c.us', '628123456789:12@s.whatsapp.net'])('takes the waid of %s from its number', number => {
    expect(buildVCard({ name: 'Dan', number })).toContain('waid=628123456789:');
  });

  // Another agent is not the account, and the digits of the whole user part are some stranger's number.
  it('gives no waid for a phone id naming an agent other than .0', () => {
    expect(buildVCard({ name: 'Dan', number: '628123456789.1@c.us' })).toContain('waid=:628123456789.1@c.us');
  });

  it('produces a VERSION:3.0 vCard with FN and TEL', () => {
    const vcard = buildVCard({ name: 'Carol', number: '628123' });
    expect(vcard.split('\n')).toEqual([
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Carol',
      'TEL;type=CELL;type=VOICE;waid=628123:628123',
      'END:VCARD',
    ]);
  });

  it('escapes vCard structural characters (backslash, semicolon, comma) in FN', () => {
    // name = Acme;Corp,Ltd\X (one literal backslash before X)
    const vcard = buildVCard({ name: 'Acme;Corp,Ltd\\X', number: '628123' });
    const fnLine = vcard.split('\n').find(l => l.startsWith('FN:'));
    // backslash escaped first, then ; and , — so the value carries a literal backslash before each.
    expect(fnLine).toBe('FN:Acme\\;Corp\\,Ltd\\\\X');
    // the bare (unescaped) structural sequence must not survive — proves the escape isn't a JS no-op.
    expect(fnLine?.includes('Acme;Corp')).toBe(false);
  });
});
