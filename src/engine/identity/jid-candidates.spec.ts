import { resolveJidCandidates } from './jid-candidates';
import { sendChatId } from './wa-id';

const PHONE = '919999999999';
const LID = '555000111';
const directory = {
  resolveLid: (lid: string) => (lid === LID ? PHONE : null),
  lidsForPhone: (phone: string) => (phone === PHONE ? [LID] : []),
};

describe('resolveJidCandidates', () => {
  it('expands a phone into both user dialects and every lid mapped to it', async () => {
    const out = await resolveJidCandidates(`${PHONE}@c.us`, directory);
    expect(out).toEqual(expect.arrayContaining([`${PHONE}@c.us`, `${PHONE}@s.whatsapp.net`, `${LID}@lid`]));
  });

  it('expands a lid into its phone and never into the same-digits @c.us', async () => {
    const out = await resolveJidCandidates(`${LID}@lid`, directory);
    expect(out).toContain(`${LID}@lid`);
    expect(out).toContain(`${PHONE}@c.us`);
    expect(out).not.toContain(`${LID}@c.us`);
  });

  it('normalizes lid and group spellings so the guard and the list filter agree', async () => {
    // A `:device` suffix and an upper-case domain must still match the stored neutral form.
    expect(await resolveJidCandidates('777000111:5@lid', directory)).toEqual(['777000111@lid']);
    expect(await resolveJidCandidates('555000111@LID', directory)).toContain('555000111@lid');
    expect(await resolveJidCandidates('123@G.US', directory)).toEqual(['123@g.us']);
  });

  // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`, and a send to it is filed under `<n>`; `<n>0` is someone else.
  it('reads the .0 agent suffix as the account it names', async () => {
    const phone = await resolveJidCandidates(`${PHONE}.0@c.us`, directory);
    expect(phone).toEqual(expect.arrayContaining([`${PHONE}@c.us`, `${PHONE}@s.whatsapp.net`, `${LID}@lid`]));
    expect(phone).not.toContain(`${PHONE}0@c.us`);
    expect(await resolveJidCandidates(`${LID}.0@lid`, directory)).toEqual([
      `${LID}@lid`,
      `${PHONE}@c.us`,
      `${PHONE}@s.whatsapp.net`,
    ]);
  });

  it('fails closed on a group, status or channel id (literal only)', async () => {
    expect(await resolveJidCandidates('123@g.us', directory)).toEqual(['123@g.us']);
    expect(await resolveJidCandidates('status@broadcast', directory)).toEqual(['status@broadcast']);
    expect(await resolveJidCandidates('123@newsletter', directory)).toEqual(['123@newsletter']);
  });

  // A send files its row under `sendChatId`, so reading the id as written must reach that row.
  it.each([
    '120363401234567890@NEWSLETTER',
    '1700000000@BROADCAST',
    'STATUS@BROADCAST',
    `${PHONE}:5@C.US`,
    `${PHONE}@HOSTED`,
    `${PHONE}@C.US`,
    `${PHONE}.0@c.us`,
    `${LID}:5@LID`,
    '123@G.US',
    `${PHONE}@bot`,
    PHONE,
    // Ids WhatsApp Web refuses as written, which a send files under the account or group they name.
    `${PHONE}:abc@c.us`,
    `${PHONE}.0:abc@s.whatsapp.net`,
    `${LID}:ABC@LID`,
    '120363401234567890:5@G.US',
    '120363401234567890:abc@newsletter',
  ])('yields the id a send to %s is filed under', async written => {
    expect(await resolveJidCandidates(written, directory)).toContain(sendChatId(written));
  });

  // An unrecognised domain (a Baileys `@bot` chat, say) is not a phone: minting `@c.us` from its digits
  // would let the chat-scope guard admit an id the list filter refuses, and widen the chat filter.
  it('keeps an id with an unrecognised domain literal', async () => {
    expect(await resolveJidCandidates(`${PHONE}@bot`, directory)).toEqual([`${PHONE}@bot`]);
  });

  it('qualifies a bare number', async () => {
    const out = await resolveJidCandidates(PHONE, directory);
    expect(out).toContain(`${PHONE}@c.us`);
    expect(out).toContain(`${LID}@lid`);
  });

  it('works without a directory (dialects only)', async () => {
    expect(await resolveJidCandidates(`${PHONE}@c.us`)).toEqual([`${PHONE}@c.us`, `${PHONE}@s.whatsapp.net`]);
    expect(await resolveJidCandidates(`${LID}@lid`)).toEqual([`${LID}@lid`]);
  });
});
