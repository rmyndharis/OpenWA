import {
  chatKind,
  isAddressableParticipant,
  isChannelJid,
  isGroupId,
  authorOfMessageId,
  canBePhoneNumber,
  chatOfPage,
  isIndividualWid,
  messageIdByAuthor,
  earlierChatOf,
  messageIdInChat,
  messageIdWithoutChat,
  parseWaId,
  phoneDigits,
  rememberChatOfPage,
  sendChatId,
  toNeutralJid,
  toParticipantWid,
  userPart,
  whatsappWebBuildsWid,
} from './wa-id';

describe('wa-id', () => {
  describe('userPart', () => {
    it('strips the domain and the device suffix', () => {
      expect(userPart('628111@c.us')).toBe('628111');
      expect(userPart('628111:12@s.whatsapp.net')).toBe('628111');
      expect(userPart('120363-456@g.us')).toBe('120363-456');
    });

    // As parseWaId reads it: a lookup keyed by `<n>.0` found no row of the account `<n>`, and wrote one for no account.
    it('reads the `.0` agent suffix of a phone or privacy id as the account itself', () => {
      expect(userPart('628111.0@c.us')).toBe('628111');
      expect(userPart('628111.0:3@S.WHATSAPP.NET')).toBe('628111');
      expect(userPart('484848.0@lid')).toBe('484848');
      expect(userPart('120363.0@g.us')).toBe('120363.0');
      expect(userPart('.0@c.us')).toBe('.0');
      expect(userPart('628111.0')).toBe('628111.0');
    });
  });

  describe('parseWaId', () => {
    it('classifies each dialect, folding @s.whatsapp.net and @c.us into one user kind', () => {
      expect(parseWaId('628111@c.us')).toMatchObject({ kind: 'user', userPart: '628111' });
      expect(parseWaId('628111@s.whatsapp.net')).toMatchObject({ kind: 'user', userPart: '628111' });
      expect(parseWaId('628111:3@s.whatsapp.net')).toMatchObject({ kind: 'user', userPart: '628111', device: '3' });
      expect(parseWaId('120-456@g.us')).toMatchObject({ kind: 'group' });
      expect(parseWaId('111@lid')).toMatchObject({ kind: 'lid', userPart: '111' });
      expect(parseWaId('status@broadcast')).toMatchObject({ kind: 'status' });
      expect(parseWaId('abc@newsletter')).toMatchObject({ kind: 'newsletter' });
      expect(parseWaId('not-a-jid')).toMatchObject({ kind: 'unknown' });
    });

    it('classifies broadcast and lowercases the parsed parts', () => {
      expect(parseWaId('123@broadcast')).toMatchObject({ kind: 'broadcast', userPart: '123' });
      expect(parseWaId('ABC@NEWSLETTER')).toMatchObject({ kind: 'newsletter', userPart: 'abc' });
      expect(parseWaId('AbCd@LID')).toMatchObject({ kind: 'lid', userPart: 'abcd' });
    });

    // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`: the `.0` names its agent, as `:5` names a device.
    it('reads the .0 agent suffix of a phone or privacy id as the account it names', () => {
      expect(parseWaId('6281234567890.0@c.us')).toMatchObject({ kind: 'user', userPart: '6281234567890' });
      expect(parseWaId('6281234567890.0:5@S.WHATSAPP.NET')).toMatchObject({ userPart: '6281234567890', device: '5' });
      expect(parseWaId('484848484848.0@lid')).toMatchObject({ kind: 'lid', userPart: '484848484848' });
      // Nothing is left to name an account, and a group id has no agent.
      expect(parseWaId('.0@c.us')).toMatchObject({ kind: 'user', userPart: '.0' });
      expect(parseWaId('120363401234567890.0@g.us')).toMatchObject({ userPart: '120363401234567890.0' });
    });
  });

  // The suffix written again still names the one account: a path that read one `.0` less named another number, or
  // filed a send under an id the engines never delivered to.
  describe('a repeated .0 agent suffix', () => {
    it.each([
      ['6281234567890.0@c.us', '6281234567890', '6281234567890@c.us'],
      ['6281234567890.0.0@c.us', '6281234567890', '6281234567890@c.us'],
      ['6281234567890.0.0.0:5@C.US', '6281234567890', '6281234567890@c.us'],
      ['484848484848.0.0@lid', '484848484848', '484848484848@lid'],
      ['484848484848.0.0.0@LID', '484848484848', '484848484848@lid'],
    ])('%s names the account %s on every path', (id, account, neutral) => {
      expect({
        userPart: userPart(id),
        parsed: parseWaId(id).userPart,
        digits: phoneDigits(id),
        individual: isIndividualWid(id),
        participant: toParticipantWid(id),
        neutral: toNeutralJid(id),
        filed: sendChatId(id),
        filedAgain: sendChatId(sendChatId(id)),
      }).toEqual({
        userPart: account,
        parsed: account,
        digits: account,
        individual: true,
        participant: neutral,
        neutral,
        filed: neutral,
        filedAgain: neutral,
      });
    });

    it('keeps a character in front of the suffix, and leaves a group id as it is', () => {
      expect(userPart('.0.0@c.us')).toBe('.0');
      expect(parseWaId('.0.0@lid').userPart).toBe('.0');
      expect(userPart('120363.0.0@g.us')).toBe('120363.0.0');
    });
  });

  describe('isChannelJid', () => {
    it('is true only for a @newsletter (channel) JID', () => {
      expect(isChannelJid('120363401234567890@newsletter')).toBe(true);
      expect(isChannelJid('ABC@NEWSLETTER')).toBe(true); // case-insensitive
    });

    it('is false for user, group, lid, broadcast and status JIDs (they resolve to a real Chat)', () => {
      expect(isChannelJid('628111@c.us')).toBe(false);
      expect(isChannelJid('628111@s.whatsapp.net')).toBe(false);
      expect(isChannelJid('120-456@g.us')).toBe(false);
      expect(isChannelJid('111@lid')).toBe(false);
      expect(isChannelJid('123@broadcast')).toBe(false);
      expect(isChannelJid('status@broadcast')).toBe(false);
      expect(isChannelJid('not-a-jid')).toBe(false);
    });
  });

  describe('toNeutralJid', () => {
    it('maps @s.whatsapp.net (and device suffixes) to @c.us, idempotent on @c.us', () => {
      expect(toNeutralJid('628111@s.whatsapp.net')).toBe('628111@c.us');
      expect(toNeutralJid('628111:12@s.whatsapp.net')).toBe('628111@c.us');
      expect(toNeutralJid('628111@c.us')).toBe('628111@c.us');
    });

    // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`: the `.0` names its agent, as `:12` names a device.
    it('drops the .0 agent suffix of a phone id', () => {
      expect(toNeutralJid('6281234567890.0@c.us')).toBe('6281234567890@c.us');
      expect(toNeutralJid('6281234567890.0:5@S.WHATSAPP.NET')).toBe('6281234567890@c.us');
    });

    it('keeps groups as @g.us and passes status / empty through', () => {
      expect(toNeutralJid('120-456@g.us')).toBe('120-456@g.us');
      expect(toNeutralJid('status@broadcast')).toBe('status@broadcast');
      expect(toNeutralJid('')).toBe('');
    });

    it('resolves a lid to <phone>@c.us when the resolver knows it, else keeps the raw lid', () => {
      const resolve = (jid: string) => (jid === '111@lid' ? '628999' : null);
      expect(toNeutralJid('111@lid', resolve)).toBe('628999@c.us');
      expect(toNeutralJid('222@lid', resolve)).toBe('222@lid'); // unresolved: kept as a privacy id
      expect(toNeutralJid('111@lid')).toBe('111@lid'); // no resolver supplied
    });

    it('keeps newsletter and broadcast channels in their own dialect', () => {
      expect(toNeutralJid('120363-abc@newsletter')).toBe('120363-abc@newsletter');
      expect(toNeutralJid('120363-def@broadcast')).toBe('120363-def@broadcast');
    });

    it('passes an unrecognized format through unchanged', () => {
      expect(toNeutralJid('weird-thing')).toBe('weird-thing');
    });
  });

  describe('chatKind', () => {
    it.each([
      ['628111@c.us', 'individual'],
      ['628111@s.whatsapp.net', 'individual'],
      ['628111:12@s.whatsapp.net', 'individual'],
      ['4707@lid', 'individual'],
      ['12036@g.us', 'group'],
      ['abc@newsletter', 'channel'],
      ['status@broadcast', 'status'],
      ['12036@broadcast', 'broadcast'],
      ['not-a-jid', 'unknown'],
      ['', 'unknown'],
    ])('classifies %s as %s', (jid, expected) => {
      expect(chatKind(jid)).toBe(expected);
    });
  });

  describe('isAddressableParticipant', () => {
    it.each([
      ['628123456789', true],
      ['628123456789@c.us', true],
      ['628123456789@s.whatsapp.net', true],
      ['12345678901234567890@lid', true],
      ['628123456789:12@c.us', true],
      ['  628123456789@c.us  ', true],
      ['NOT A USER', false],
      ['', false],
      ['1234', false],
      ['12036@g.us', false],
      ['status@broadcast', false],
      ['abc@newsletter', false],
      ['abc@weird', false],
      // A recognised domain is not enough: the user-part has to look like a WhatsApp id, or the
      // string still reaches the page-side createWid and throws there — the very failure the guard
      // exists to prevent. Reproduced against a live session before this row was added.
      ['NOT A USER@c.us', false],
      ['abc@c.us', false],
      ['abc@s.whatsapp.net', false],
      ['abc@lid', false],
      ['@c.us', false],
      ['x y@c.us', false],
      ['0@c.us', false],
      ['-1@c.us', false],
      ['+628123456789@c.us', false],
      // Digits that can be no phone number with its country code: WhatsApp Web builds no id from them.
      ['08123456789', false],
      ['08123456789@c.us', false],
      ['08123456789@s.whatsapp.net', false],
      ['1'.repeat(21), false],
      [`${'1'.repeat(21)}@c.us`, false],
      // A privacy id is not a phone number, and the phone rule is not applied to it.
      ['0123456789@lid', true],
    ])('classifies %s as %s', (value, expected) => {
      expect(isAddressableParticipant(value)).toBe(expected);
    });
  });

  describe('isIndividualWid', () => {
    it.each([
      ['628123456789@c.us', true],
      ['628123456789:3@s.whatsapp.net', true],
      ['12345678901234567890@lid', true],
      ['628123456789.0@c.us', true],
      ['12345678901234567890.0@lid', true],
      ['08123456789@c.us', false],
      [`${'1'.repeat(21)}@s.whatsapp.net`, false],
      ['628123456789', false],
    ])('classifies %s as %s', (value, expected) => {
      expect(isIndividualWid(value)).toBe(expected);
    });
  });

  describe('toParticipantWid', () => {
    it('qualifies a bare number to the c.us dialect', () => {
      expect(toParticipantWid('628123456789')).toBe('628123456789@c.us');
    });

    it('leaves an already-neutral id untouched', () => {
      expect(toParticipantWid('628123456789@c.us')).toBe('628123456789@c.us');
      expect(toParticipantWid('12345678901234567890@lid')).toBe('12345678901234567890@lid');
    });

    it.each([
      [' 628123456789:3@C.US ', '628123456789@c.us'],
      ['628123456789@s.whatsapp.net', '628123456789@c.us'],
      ['628123456789@hosted', '628123456789@c.us'],
      ['12345678901234567890:5@LID', '12345678901234567890@lid'],
      ['12345678901234567890@hosted.lid', '12345678901234567890@lid'],
      ['628123456789.0@c.us', '628123456789@c.us'],
      ['12345678901234567890.0:5@LID', '12345678901234567890@lid'],
    ])('reduces the accepted variant %s to the neutral id %s, keeping a lid a lid', (value, expected) => {
      // isIndividualWid accepts every one of these, so forwarding the raw string would hand the
      // engine an id the group's participant list is not keyed by.
      expect(isIndividualWid(value)).toBe(true);
      expect(toParticipantWid(value)).toBe(expected);
    });

    it.each([['abc@weird'], ['abc'], ['NOT A USER'], ['']])(
      'leaves %s alone rather than minting a nonsense id from it',
      value => {
        // The old rule was `p.includes('@') ? p : p + '@c.us'`, which turned every un-domained
        // string into one — `abc` became `abc@c.us`, a well-formed id naming nobody. Keying on the
        // bare-number shape instead means only a number is ever qualified. (`abc@weird` alone would
        // NOT show this: the old rule passed it through too, so it discriminates nothing.)
        expect(toParticipantWid(value)).toBe(value);
      },
    );
  });

  /**
   * WhatsApp issues Meta-hosted dialects of a phone id and a lid, and Baileys decodes them off the
   * wire (`WAJIDDomains.HOSTED` = 128, `HOSTED_LID` = 129). They used to parse as `unknown` here, so
   * an id we had emitted on GET /chats was refused with a 400 when it was handed back to us.
   *
   * They fold into `user` and `lid` rather than becoming kinds of their own, because the user-part
   * names the SAME account: Baileys rewrites `<n>@hosted` to `<n>@s.whatsapp.net` on every inbound
   * message (`cleanMessage`). A separate kind would split one person's history in two.
   */
  describe('Meta-hosted dialects', () => {
    it('folds each hosted dialect into the entity it names', () => {
      expect(parseWaId('628111@hosted')).toMatchObject({ kind: 'user', userPart: '628111' });
      expect(parseWaId('4707@hosted.lid')).toMatchObject({ kind: 'lid', userPart: '4707' });
      expect(parseWaId('628111:3@hosted')).toMatchObject({ kind: 'user', userPart: '628111', device: '3' });
      expect(parseWaId('ABC@HOSTED.LID')).toMatchObject({ kind: 'lid', userPart: 'abc' });
    });

    it('does not confuse @hosted.lid with @hosted: the domain is the whole suffix', () => {
      // Same user-part, different entity: one is a phone number, the other a privacy id.
      expect(parseWaId('4707@hosted.lid').kind).toBe('lid');
      expect(parseWaId('4707@hosted').kind).toBe('user');
    });

    it('accepts them as individuals, which is what the guards refused before', () => {
      expect(isIndividualWid('628123456789@hosted')).toBe(true);
      expect(isIndividualWid('12345678901234567890@hosted.lid')).toBe(true);
      expect(isAddressableParticipant('628123456789@hosted')).toBe(true);
      // The user-part still has to look like an id: the domain alone was never enough.
      expect(isIndividualWid('NOT A USER@hosted')).toBe(false);
      expect(isIndividualWid('1234@hosted.lid')).toBe(false);
    });

    it('normalizes to the neutral dialect of the same account, so history stays in one place', () => {
      expect(toNeutralJid('628111@hosted')).toBe('628111@c.us');
      expect(toNeutralJid('628111:3@hosted')).toBe('628111@c.us');
      // An unresolved hosted lid keeps the lid dialect, exactly like a plain @lid.
      expect(toNeutralJid('4707@hosted.lid')).toBe('4707@lid');
      expect(toNeutralJid('4707@hosted.lid', () => '628111')).toBe('628111@c.us');
    });

    it('surfaces as an individual chat, not unknown', () => {
      expect(chatKind('628111@hosted')).toBe('individual');
      expect(chatKind('4707@hosted.lid')).toBe('individual');
    });
  });

  describe('earlierChatOf', () => {
    const ME = '628000@c.us';
    const PHONE = '628111@c.us';

    it('is the phone number at the end of a message whose id names the lid', () => {
      expect(earlierChatOf('true_148000111@lid_3EB0AA', ME, PHONE)).toBe(PHONE);
      expect(earlierChatOf('false_148000111@lid_3EB0AA', PHONE, ME)).toBe(PHONE);
      expect(earlierChatOf('false_148000111@lid_3EB0AA', '628111:3@s.whatsapp.net', ME)).toBe(PHONE);
    });

    it('is none for a message whose id and end name one chat, that names no person, or whose end is unknown', () => {
      for (const [id, from, to] of [
        ['true_148000111@lid_3EB0AA', ME, '148000111@lid'],
        ['false_628111@c.us_3EB0AA', PHONE, ME],
        ['false_120363000111@g.us_3EB0AA_148000111@lid', '120363000111@g.us', ME],
        ['true_120363111222@newsletter_3EB0AA', '120363111222@newsletter', ME],
        ['3EB0AA', PHONE, ME],
        ['true_148000111@lid_3EB0AA', ME, undefined],
        ['true_628999@c.us_3EB0AA', ME, PHONE],
      ]) {
        expect(earlierChatOf(id!, from, to)).toBeUndefined();
      }
    });
  });

  describe('messageIdInChat', () => {
    it('leaves an id as it is for the chat of another person, whose name is of the same kind', () => {
      for (const [id, chat] of [
        ['true_148000111@lid_3EB0AA', '148000222@lid'],
        ['true_628111222@c.us_3EB0AA', '628111333@c.us'],
        ['false_628111222@c.us_3EB0AA', '628111333@s.whatsapp.net'],
      ]) {
        expect(messageIdInChat(id, chat)).toBe(id);
      }
    });

    it("rewrites a person's chat to the form given, whichever way round", () => {
      expect(messageIdInChat('false_628111222@c.us_3EB0AA', '148000111@lid')).toBe('false_148000111@lid_3EB0AA');
      expect(messageIdInChat('true_148000111@lid_3EB0AA', '628111222@c.us')).toBe('true_628111222@c.us_3EB0AA');
      expect(messageIdInChat('true_628111222@c.us_3EB0AA_out', '148000111@lid')).toBe('true_148000111@lid_3EB0AA_out');
      expect(messageIdInChat('false_628111222@c.us_3EB0AA', ' 148000111@lid\n')).toBe('false_148000111@lid_3EB0AA');
    });

    it('leaves an id that names a group, a channel, a broadcast list, the status feed or no person at all', () => {
      for (const id of [
        'false_120363000111@g.us_3EB0AA_628111222@c.us',
        'false_120363111222@newsletter_3EB0AA',
        'false_1700000000@broadcast_3EB0AA_628111222@c.us',
        'false_status@broadcast_3EB0AA_628111222@c.us',
        'false_not a user@c.us_3EB0AA',
      ]) {
        expect(messageIdInChat(id, '148000111@lid')).toBe(id);
      }
    });

    it("leaves every id when the chat given is not a person's, or would not leave a serialized id", () => {
      const id = 'false_628111222@c.us_3EB0AA';
      for (const chat of ['120363000111@g.us', 'status@broadcast', 'foo_bar@c.us', '628111222333:1_2@c.us', '']) {
        expect(messageIdInChat(id, chat)).toBe(id);
      }
    });

    it('leaves an id that is not a full serialized one', () => {
      for (const id of [
        '3EB0AA',
        'false_3EB0AA',
        'false_ORIG_3',
        'maybe_628111222@c.us_3EB0AA',
        'false_628111222@c.us_A_B_C',
      ]) {
        expect(messageIdInChat(id, '148000111@lid')).toBe(id);
      }
    });
  });

  describe('messageIdWithoutChat', () => {
    it('is the same for the id that names the phone number of a chat and the one that names its lid', () => {
      const id = messageIdWithoutChat('true_628111222@c.us_3EB0AA');
      expect(messageIdWithoutChat('true_148000111@lid_3EB0AA')).toBe(id);
      for (const other of [
        'false_148000111@lid_3EB0AA',
        'true_148000111@lid_3EB0AB',
        'true_148000111@lid_3EB0AA_out',
        '3EB0AA',
      ]) {
        expect(messageIdWithoutChat(other)).not.toBe(id);
      }
    });

    it('leaves an id that names no chat of a person as it is', () => {
      for (const id of [
        '3EB0AA',
        'true_120363000111@g.us_3EB0AA_628111222@c.us',
        'true_120363111222@newsletter_3EB0AA',
        'true_status@broadcast_3EB0AA',
        '',
      ]) {
        expect(messageIdWithoutChat(id)).toBe(id);
      }
    });
  });

  describe('messageIdByAuthor', () => {
    const GROUP = 'false_120363000111@g.us_3EB0AA';

    it("rewrites a group message's author to the form given, whichever way round", () => {
      expect(messageIdByAuthor(`${GROUP}_628111222@c.us`, '148000111@lid')).toBe(`${GROUP}_148000111@lid`);
      expect(messageIdByAuthor(`${GROUP}_148000111@lid`, '628111222@c.us')).toBe(`${GROUP}_628111222@c.us`);
      expect(messageIdByAuthor(`${GROUP}_148000111@lid`, '628111222:2@s.whatsapp.net')).toBe(
        `${GROUP}_628111222:2@s.whatsapp.net`,
      );
      expect(authorOfMessageId(`${GROUP}_628111222@c.us`)).toBe('628111222@c.us');
      // The hosted dialects name a person too, as an author read and as one written.
      for (const hosted of ['628111222@hosted', '148000111@hosted.lid']) {
        expect(authorOfMessageId(`${GROUP}_${hosted}`)).toBe(hosted);
        expect(messageIdByAuthor(`${GROUP}_628111222@c.us`, hosted)).toBe(`${GROUP}_${hosted}`);
      }
    });

    it('leaves an id that names no author of a group', () => {
      for (const id of [
        GROUP,
        'true_628111222@c.us_3EB0AA_out',
        'false_628999111@c.us_3EB0AA_628111222@c.us',
        'false_status@broadcast_3EB0AA_628111222@c.us',
        `${GROUP}_120363000222@g.us`,
        `${GROUP}_ 628111222@c.us `,
        `${GROUP}_628111222:1 2@c.us`,
        `${GROUP}_628111222@C.US`,
        `${GROUP}_1234@c.us`,
        '3EB0AA',
        `${GROUP}_x_y`,
      ]) {
        expect(messageIdByAuthor(id, '148000111@lid')).toBe(id);
        expect(authorOfMessageId(id)).toBeUndefined();
      }
    });

    it("leaves every id when the author given is not a person's id as an engine writes it", () => {
      const id = `${GROUP}_628111222@c.us`;
      for (const author of [
        '120363000111@g.us',
        'out',
        'foo_bar@c.us',
        '628111222:1_2@c.us',
        '628111222:1 2@c.us',
        '628111222:1:bad@c.us',
        ' 148000111@lid',
        '148000111@lid\n',
        '148000111@LID',
        '',
      ]) {
        expect(messageIdByAuthor(id, author)).toBe(id);
      }
    });
  });

  describe('canBePhoneNumber', () => {
    it.each(['628123456789', '14155552671', '85291234567', '12345', '1'.repeat(20), '1100000000'])(
      'accepts %s',
      digits => {
        expect(canBePhoneNumber(digits)).toBe(true);
      },
    );

    // A leading 0 is a national prefix: no country code starts with one. Nor does a number start with 10: country
    // code 1 has no area code starting with 0, and WhatsApp Web builds no id from such digits.
    it.each([
      '08123456789',
      '0',
      '00628123456789',
      '1234',
      '1'.repeat(21),
      '',
      '+628123456789',
      '628123@c.us',
      '1012345678',
      '1000000000',
      `10${'1'.repeat(18)}`,
    ])('refuses %j', digits => {
      expect(canBePhoneNumber(digits)).toBe(false);
    });
  });

  // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`: the digits of the whole user part named another number.
  describe('phoneDigits', () => {
    it.each([
      ['628123456789@c.us', '628123456789'],
      ['628123456789.0@c.us', '628123456789'],
      ['628123456789.0:12@s.whatsapp.net', '628123456789'],
      ['628123456789:12@c.us', '628123456789'],
      ['+62 812-3456-789@c.us', '628123456789'],
      ['628123456789.0.0@c.us ', '628123456789'],
      ['+62 812-3456-789', '628123456789'],
      ['628123456789.0', '6281234567890'],
      ['628123456789.1', '6281234567891'],
      ['@c.us', ''],
    ])('reads %j as %j', (value, digits) => {
      expect(phoneDigits(value)).toBe(digits);
    });

    // An agent other than `.0`, written WhatsApp Web's way (`.1`) or Baileys' way (`_1`), is not the account, and the
    // digits of the whole user part are another number. Digits grouped with dots cannot be told from an agent.
    it.each([
      '628123456789_1@c.us',
      '628123456789_0@c.us',
      '628123456789_1:5@s.whatsapp.net',
      '484848484848_1@lid',
      '62.812.3456.789@c.us',
      '628123456789.1@c.us',
      '628123456789.01@c.us',
      '628123456789.10@c.us',
      '628123456789.1:5@c.us',
      '628123456789.1@s.whatsapp.net',
      '628123456789.1.0@c.us',
      '628123456789.0.1@c.us',
      '484848484848.1@lid',
    ])('reads no number from %j', id => {
      expect(phoneDigits(id)).toBe('');
    });
  });

  describe('sendChatId', () => {
    it.each([
      ['120363401234567890@G.US', '120363401234567890@g.us'],
      [' 120363401234567890@g.us ', '120363401234567890@g.us'],
      ['484848484848@LID', '484848484848@lid'],
      ['484848484848:5@lid', '484848484848@lid'],
      ['484848484848.0@LID', '484848484848@lid'],
      ['6281234567890.0@c.us', '6281234567890@c.us'],
      ['6281234567890.0@s.whatsapp.net', '6281234567890@s.whatsapp.net'],
      ['6281234567890.0:5@S.WHATSAPP.NET', '6281234567890@s.whatsapp.net'],
      ['6281234567890@C.US', '6281234567890@c.us'],
      ['6281234567890:5@S.WHATSAPP.NET', '6281234567890@s.whatsapp.net'],
      ['6281234567890:5@c.us', '6281234567890@c.us'],
      ['6281234567890:99@HOSTED', '6281234567890@c.us'],
      ['484848484848:99@hosted.lid', '484848484848@lid'],
      ['6281234567890@s.whatsapp.net', '6281234567890@s.whatsapp.net'],
      ['120363401234567890@NEWSLETTER', '120363401234567890@newsletter'],
      ['1700000000@BROADCAST', '1700000000@broadcast'],
      ['STATUS@BROADCAST', 'status@broadcast'],
      ['123456789@BOT', '123456789@bot'],
      ['6281234567890', '6281234567890'],
    ])('files a send to %j under %j', (chatId, filed) => {
      expect(sendChatId(chatId)).toBe(filed);
    });

    // Baileys sends each to the chat its account or group names, whatever follows the `:`, so the send is filed there.
    // One whose account WhatsApp Web refuses keeps that account, and whatsapp-web.js refuses the send with a 400.
    it.each([
      ['6281234567890:abc@c.us', '6281234567890@c.us'],
      ['6281234567890:@C.US', '6281234567890@c.us'],
      ['6281234567890:123@c.us', '6281234567890@c.us'],
      ['6281234567890:5:7@c.us', '6281234567890@c.us'],
      ['6281234567890.0:abc@s.whatsapp.net', '6281234567890@s.whatsapp.net'],
      ['120363401234567890:5@G.US', '120363401234567890@g.us'],
      ['484848484848:abc@lid', '484848484848@lid'],
      ['120363401234567890:abc@newsletter', '120363401234567890@newsletter'],
      ['1700000000:5@broadcast', '1700000000@broadcast'],
      ['6281234567890@hosted', '6281234567890@c.us'],
      ['484848484848@HOSTED.LID', '484848484848@lid'],
      ['0812345678:5@c.us', '0812345678@c.us'],
    ])('files a send to %j, which WhatsApp Web refuses as written, under %j', (chatId, filed) => {
      expect(sendChatId(chatId)).toBe(filed);
    });

    // whatsapp-web.js files the chat once more before the page gets it, so the id a send was filed under stays as it is.
    it.each([
      '120363401234567890:5@G.US',
      '484848484848.0:5@LID',
      '6281234567890.0.0@c.us',
      '6281234567890.0:5@S.WHATSAPP.NET',
      '6281234567890:99@HOSTED',
      '484848484848@HOSTED.LID',
      '6281234567890:abc@c.us',
      '6281234567890.1@c.us',
      '120363401234567890:abc@NEWSLETTER',
      '1700000000:5@broadcast',
      'STATUS@BROADCAST',
      '123456789:5@BOT',
      '6281234567890-1600000000@g.us',
      '6281234567890',
    ])('files %j where it already filed it', chatId => {
      expect(sendChatId(sendChatId(chatId))).toBe(sendChatId(chatId));
    });
  });

  /**
   * What WhatsApp Web's `createWid` answered for each id on a linked session's page (build 2.3000.1057109637, synthetic
   * ids only): whether it built a wid, or threw the error that reached a caller as a bare 500.
   */
  describe('whatsappWebBuildsWid', () => {
    const PAGE: Array<[string, boolean]> = [
      ['6281234567890@c.us', true],
      ['6281234567890@s.whatsapp.net', true],
      ['6281234567890:5@c.us', true],
      ['6281234567890:05@c.us', true],
      ['6281234567890:12@c.us', true],
      ['6281234567890.0@c.us', true],
      ['0@c.us', true],
      ['12345@c.us', true],
      [`1${'2'.repeat(19)}@c.us`, true],
      ['11000000000@c.us', true],
      ['6281234567890@C.US', false],
      ['6281234567890@S.WHATSAPP.NET', false],
      [' 6281234567890@c.us', false],
      ['6281234567890@c.us ', false],
      ['6281234567890:123@c.us', false],
      ['6281234567890:@c.us', false],
      ['6281234567890::5@c.us', false],
      ['6281234567890@c.us:5', false],
      ['1234@c.us', false],
      [`1${'2'.repeat(20)}@c.us`, false],
      ['1000000000@c.us', false],
      ['1012345678@c.us', false],
      ['1012345678@s.whatsapp.net', false],
      ['+6281234567890@c.us', false],
      ['62-812-3456-7890@c.us', false],
      ['abc@c.us', false],
      ['a@b@c.us', false],
      ['6281234567890@@c.us', false],
      ['1@lid', true],
      ['1234@lid', true],
      ['1000000000@lid', true],
      ['123456789012345@lid', true],
      ['123456789012345:5@lid', true],
      ['1234567890123456@lid', false],
      ['0123456789@lid', false],
      ['0@lid', false],
      ['123456789012345@LID', false],
      ['abc@lid', false],
      ['120363000000000000@g.us', true],
      ['6281234567890-1600000000@g.us', true],
      ['120363000000000000@G.US', false],
      ['120363000000000000:5@g.us', false],
      ['0120363000000000000@g.us', false],
      ['0@g.us', false],
      [`1${'2'.repeat(20)}@g.us`, false],
      ['abc@g.us', false],
      ['120363000000000000@newsletter', true],
      ['0@newsletter', false],
      ['abc@newsletter', false],
      ['status@broadcast', true],
      ['STATUS@broadcast', true],
      ['location@broadcast', true],
      ['1600000000@broadcast', true],
      ['abc@broadcast', false],
      ['6281234567890:99@hosted', true],
      ['6281234567890@hosted', false],
      ['6281234567890:98@hosted', false],
      ['123456789012345:99@hosted.lid', true],
      ['13135550002@bot', true],
      ['13135550002:0@bot', true],
      ['13135550002:1@bot', false],
      ['abcdef0123456789abcdef@call', true],
      ['123@msgr', true],
      ['123:5@msgr', true],
      ['x@nohost', false],
      ['6281234567890', false],
      ['@c.us', false],
      ['6281234567890@', false],
    ];

    it.each(PAGE)('%j: built %s', (id, built) => {
      expect(whatsappWebBuildsWid(id)).toBe(built);
    });

    // The page builds a server wid and a call wid from these bare words; neither names a chat.
    it.each(['s.whatsapp.net', 'call'])('refuses the bare %j, which the page builds but which names no chat', id => {
      expect(whatsappWebBuildsWid(id)).toBe(false);
    });
  });

  describe('isGroupId', () => {
    it.each(['120363401234567890@g.us', '628123456789-1600000000@g.us', ' 120363401234567890@G.US ', '1@g.us'])(
      'reads a group from %s',
      id => expect(isGroupId(id)).toBe(true),
    );

    // WhatsApp left a group query for the first four unanswered; the rest name something else, or two things.
    it.each([
      '0@g.us',
      'abc@g.us',
      '0123456789@g.us',
      '628123456789-160000000@g.us',
      '1234567890-123@g.us',
      '-@g.us',
      '@g.us',
      '628123456789@c.us',
      '123456789012345@lid',
      '120363401234567890@newsletter',
      '628123456789@c.us@g.us',
      '120363401234567890',
      '',
    ])('reads no group from %s', id => expect(isGroupId(id)).toBe(false));
  });

  describe('chatOfPage', () => {
    it('gives back the chat kept for that very page, and nothing for another', () => {
      const page: unknown[] = [];
      rememberChatOfPage(page, '148000111@lid');
      expect(chatOfPage(page)).toBe('148000111@lid');
      expect(chatOfPage([])).toBeUndefined();
    });
  });
});
