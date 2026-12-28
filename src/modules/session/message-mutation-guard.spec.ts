import { MessageDirection } from '../message/entities/message.entity';
import {
  mutationTargetsForeignRow,
  mutationTargetsForeignRowPersisted,
  phoneKey,
  receiptTargetsForeignRow,
  receiptTargetsForeignRowPersisted,
  phoneSpellings,
  storedMessageIds,
  storedSpellings,
} from './message-mutation-guard';

const OUT = MessageDirection.OUTGOING;
const IN = MessageDirection.INCOMING;

describe('mutationTargetsForeignRow', () => {
  const direct = '628111@c.us';
  const group = '120363000000000001@g.us';

  it('lets a change made by the sender of a one-to-one message through', () => {
    expect(
      mutationTargetsForeignRow({ chatId: direct, direction: IN }, { kind: 'edit', chatId: direct, fromMe: false }),
    ).toBeNull();
    expect(
      mutationTargetsForeignRow({ chatId: direct, direction: OUT }, { kind: 'revoke', chatId: direct, fromMe: true }),
    ).toBeNull();
  });

  it('refuses a one-to-one edit or revoke made by the other party', () => {
    for (const kind of ['edit', 'revoke'] as const) {
      expect(
        mutationTargetsForeignRow({ chatId: direct, direction: OUT }, { kind, chatId: direct, fromMe: false }),
      ).toBe('direction');
      expect(mutationTargetsForeignRow({ chatId: direct, direction: IN }, { kind, chatId: direct, fromMe: true })).toBe(
        'direction',
      );
    }
  });

  it('refuses a change that names a message of another chat, whatever the kind', () => {
    for (const kind of ['edit', 'revoke', 'reaction'] as const) {
      expect(mutationTargetsForeignRow({ chatId: group, direction: IN }, { kind, chatId: direct })).toBe('chat');
      expect(mutationTargetsForeignRow({ chatId: direct, direction: IN }, { kind, chatId: group })).toBe('chat');
      expect(
        mutationTargetsForeignRow({ chatId: '120363000000000002@g.us', direction: IN }, { kind, chatId: group }),
      ).toBe('chat');
    }
  });

  // WhatsApp Web reads `<n>.0@c.us` as the account `<n>`, and 0.35.0 could file a send under that spelling.
  it('takes a phone id with the .0 agent suffix as the number it names', () => {
    const row = { chatId: '6281234567890.0@c.us', direction: OUT };

    expect(mutationTargetsForeignRow(row, { kind: 'reaction', chatId: '6281234567890@c.us' })).toBeNull();
    expect(mutationTargetsForeignRow(row, { kind: 'reaction', chatId: '62812345678900@c.us' })).toBe('chat');
  });

  // The account's own message to a broadcast list (or status post) is filed under the list, while each
  // recipient reacts from their own one-to-one chat, as the engine adapters already allow.
  it('lets a recipient react to a message the account sent to a broadcast list', () => {
    for (const list of ['1700000002@broadcast', 'status@broadcast']) {
      expect(
        mutationTargetsForeignRow({ chatId: list, direction: OUT }, { kind: 'reaction', chatId: direct }),
      ).toBeNull();
      // Only a reaction, and only to the account's own message.
      expect(mutationTargetsForeignRow({ chatId: list, direction: OUT }, { kind: 'edit', chatId: direct })).toBe(
        'chat',
      );
      expect(
        mutationTargetsForeignRow(
          { chatId: list, direction: IN, author: '628999@c.us' },
          { kind: 'reaction', chatId: direct },
        ),
      ).toBe('chat');
    }
  });

  // Earlier versions filed a message received through a contact's list under the list id, with its sender as
  // the author, and it is shown in the chat with that sender: the sender's change names that chat.
  it('lets the sender of a received list message change it from their own chat', () => {
    const row = { chatId: '1700000009@broadcast', direction: IN, author: direct };
    for (const kind of ['edit', 'revoke', 'reaction'] as const) {
      expect(mutationTargetsForeignRow(row, { kind, chatId: direct, fromMe: false })).toBeNull();
    }
    // The account's own phone reacting to it names the sender's chat too, and another person's chat is foreign.
    expect(mutationTargetsForeignRow(row, { kind: 'reaction', chatId: direct, fromMe: true })).toBeNull();
    expect(mutationTargetsForeignRow(row, { kind: 'reaction', chatId: '628222@c.us' })).toBe('chat');
    expect(mutationTargetsForeignRow(row, { kind: 'edit', chatId: group, fromMe: false })).toBe('chat');
  });

  // A REST send keeps the number as its caller wrote it ('+', spaces, with or without the mobile marker
  // digit) while the engine reports its own spelling, which can differ either way.
  it('reads the spellings of one phone number as one chat', () => {
    const spellings: Array<[string, string]> = [
      ['+628111@c.us', '628111@c.us'],
      ['62 811 1@c.us', '628111@c.us'],
      ['5511987654321@c.us', '551187654321@c.us'],
      ['5215512345678@c.us', '525512345678@c.us'],
      ['5491123456789@c.us', '541123456789@c.us'],
    ];
    for (const [stored, reported] of spellings) {
      expect(
        mutationTargetsForeignRow({ chatId: stored, direction: OUT }, { kind: 'reaction', chatId: reported }),
      ).toBeNull();
    }
  });

  it('still calls two different phone numbers different chats', () => {
    for (const stored of ['628222@c.us', '+628222@s.whatsapp.net', '628222', '551187654322@c.us']) {
      expect(
        mutationTargetsForeignRow({ chatId: stored, direction: IN }, { kind: 'reaction', chatId: '628111@c.us' }),
      ).toBe('chat');
    }
  });

  it('requires a trusted pairing before a LID can change a phone-keyed row', async () => {
    for (const kind of ['edit', 'revoke', 'reaction'] as const) {
      const row = { chatId: direct, direction: IN };
      const source = { kind, chatId: '111@lid', fromMe: false };
      expect(mutationTargetsForeignRow(row, source)).toBe('chat');
      expect(await mutationTargetsForeignRowPersisted(row, source, () => Promise.resolve(null))).toBe('chat');
      expect(await mutationTargetsForeignRowPersisted(row, source, () => Promise.resolve('628222'))).toBe('chat');
      expect(await mutationTargetsForeignRowPersisted(row, source, () => Promise.resolve('628111'))).toBeNull();
      expect(
        await mutationTargetsForeignRowPersisted(
          { chatId: '111@lid', direction: IN },
          { ...source, chatId: '222@lid' },
          () => Promise.resolve('628111'),
        ),
      ).toBe('chat');
    }
  });

  // A delete or edit through the API names the chat the engine found the message in and the one its caller named.
  it('takes a change through the API when the chat its caller named is the row chat', async () => {
    const row = { chatId: direct, direction: OUT };
    const source = { kind: 'revoke' as const, chatId: '111@lid', callerChatId: direct };
    expect(mutationTargetsForeignRow(row, source)).toBeNull();
    expect(mutationTargetsForeignRow({ chatId: '111@lid', direction: OUT }, source)).toBeNull();
    // Foreign only when both chats say so, and the reason is the first one's.
    expect(mutationTargetsForeignRow({ chatId: '628777@c.us', direction: OUT }, source)).toBe('chat');
    expect(mutationTargetsForeignRow(row, { ...source, kind: 'edit', fromMe: false })).toBe('chat');
    // A lid named by the caller is resolved like the engine's.
    const lidCaller = { kind: 'revoke' as const, chatId: '628777@c.us', callerChatId: '222@lid' };
    expect(await mutationTargetsForeignRowPersisted(row, lidCaller, () => Promise.resolve('628111'))).toBeNull();
    expect(await mutationTargetsForeignRowPersisted(row, lidCaller, () => Promise.resolve(null))).toBe('chat');
  });

  // A row a message hook filed elsewhere keeps what the engine reported, and only that judges a change to it.
  it('judges a row a hook moved by its engine ref alone', async () => {
    const moved = { chatId: '628999@c.us', direction: OUT, engineRef: { chatId: direct, direction: IN } };
    expect(mutationTargetsForeignRow(moved, { kind: 'revoke', chatId: direct, fromMe: false })).toBeNull();
    expect(mutationTargetsForeignRow(moved, { kind: 'revoke', chatId: '628999@c.us', fromMe: true })).toBe('chat');
    // What the engine reported is the caller's chat where the engine found the message under another name of it.
    expect(mutationTargetsForeignRow(moved, { kind: 'revoke', chatId: '111@lid', callerChatId: direct })).toBeNull();
    expect(
      mutationTargetsForeignRow(moved, { kind: 'edit', chatId: '111@lid', callerChatId: direct, fromMe: true }),
    ).toBe('chat');
    // Neither the chat an API caller named nor how a delivery was filed brings the filed columns back.
    const filedChat = { chatId: '628999@c.us', fromMe: true };
    expect(
      mutationTargetsForeignRow(moved, { kind: 'revoke', chatId: '628777@c.us', callerChatId: '628999@c.us' }),
    ).toBe('chat');
    for (const filedAs of [filedChat, { chatId: direct, fromMe: false }]) {
      const change = { kind: 'edit' as const, chatId: '628777@c.us', fromMe: false, filedAs };
      expect(mutationTargetsForeignRow(moved, change)).toBe('chat');
    }
    // A row without one may take a delivery as a hook filed it.
    const legacy = { chatId: '628999@c.us', direction: OUT };
    expect(mutationTargetsForeignRow(legacy, { kind: 'edit', chatId: direct, filedAs: filedChat })).toBeNull();
    expect(
      await mutationTargetsForeignRowPersisted(
        { chatId: '111@lid', direction: IN, engineRef: { chatId: '222@lid', direction: IN } },
        { kind: 'revoke', chatId: direct, fromMe: false },
        jid => Promise.resolve(jid === '222@lid' ? '628111' : null),
      ),
    ).toBeNull();
  });

  // An API send addressed to a phone id that the engine delivered to the contact's lid is filed under the phone id, and
  // keeps the lid it went to: both are the message's chat, and no other chat is.
  it('judges the row of a send delivered to another chat than its caller addressed by both chats', async () => {
    const lid = '111@lid';
    const sent = {
      chatId: direct,
      direction: OUT,
      engineRef: { chatId: lid, direction: OUT, addressed: true as const },
    };
    for (const kind of ['edit', 'revoke', 'reaction'] as const) {
      expect(mutationTargetsForeignRow(sent, { kind, chatId: lid, fromMe: true })).toBeNull();
      expect(mutationTargetsForeignRow(sent, { kind, chatId: direct, fromMe: true })).toBeNull();
      expect(mutationTargetsForeignRow(sent, { kind, chatId: '222@lid', fromMe: true })).toBe('chat');
      expect(mutationTargetsForeignRow(sent, { kind, chatId: '628999@c.us', fromMe: true })).toBe('chat');
    }
    // Each chat still holds its side: the contact cannot edit or take back the account's message from either.
    expect(mutationTargetsForeignRow(sent, { kind: 'edit', chatId: lid, fromMe: false })).toBe('direction');
    // Foreign to both, the reason is the engine ref's.
    expect(mutationTargetsForeignRow(sent, { kind: 'revoke', chatId: direct, fromMe: false })).toBe('chat');
    // A change through the API whose caller named the phone id, which the engine found under a third chat.
    expect(mutationTargetsForeignRow(sent, { kind: 'revoke', chatId: '333@lid', callerChatId: direct })).toBeNull();
    // A third lid takes it only through a reported pairing with the phone id, as for any row filed under it.
    const paired = (jid: string) => Promise.resolve(jid === '222@lid' ? '628111' : null);
    expect(await mutationTargetsForeignRowPersisted(sent, { kind: 'reaction', chatId: '222@lid' }, paired)).toBeNull();
    expect(
      await mutationTargetsForeignRowPersisted(sent, { kind: 'reaction', chatId: '222@lid' }, () =>
        Promise.resolve(null),
      ),
    ).toBe('chat');
    // A ref a hook wrote is not addressed: the columns it chose take nothing.
    const moved = { ...sent, engineRef: { chatId: lid, direction: OUT } };
    expect(mutationTargetsForeignRow(moved, { kind: 'reaction', chatId: direct })).toBe('chat');
  });

  it('takes a receipt from either chat of a send delivered to another chat than its caller addressed', async () => {
    const lid = '111@lid';
    const sent = {
      chatId: direct,
      direction: OUT,
      engineRef: { chatId: lid, direction: OUT, addressed: true as const },
    };
    expect(receiptTargetsForeignRow(sent, lid)).toBe(false);
    expect(receiptTargetsForeignRow(sent, direct)).toBe(false);
    expect(receiptTargetsForeignRow(sent, group)).toBe(true);
    // A third lid the directory pairs with another phone is foreign to both chats; with the row's phone, to neither.
    const elsewhere = (jid: string) => Promise.resolve(jid === '222@lid' ? '628999' : null);
    expect(await receiptTargetsForeignRowPersisted(sent, '222@lid', elsewhere)).toBe(true);
    const here = (jid: string) => Promise.resolve(jid === '222@lid' ? '628111' : null);
    expect(await receiptTargetsForeignRowPersisted(sent, '222@lid', here)).toBe(false);
  });

  it('refuses a receipt of the chat itself for a message the account received', () => {
    const channel = '120363000000000002@newsletter';
    for (const chatId of [direct, group, channel, '222@lid', 'status@broadcast']) {
      expect(receiptTargetsForeignRow({ chatId, direction: IN }, chatId)).toBe(true);
      expect(receiptTargetsForeignRow({ chatId, direction: OUT }, chatId)).toBe(false);
    }
    // The engine's word stands where a hook filed the row the other way.
    const ownFiledAsReceived = { chatId: direct, direction: IN, engineRef: { chatId: direct, direction: OUT } };
    const receivedFiledAsOwn = { chatId: direct, direction: OUT, engineRef: { chatId: direct, direction: IN } };
    expect(receiptTargetsForeignRow(ownFiledAsReceived, direct)).toBe(false);
    expect(receiptTargetsForeignRow(receivedFiledAsOwn, direct)).toBe(true);
  });

  // The send routes store the chat id as the caller wrote it, in either dialect the docs give, while the
  // engines report the neutral one.
  it('reads the id a REST send stored in any dialect of the chat as the same chat', () => {
    for (const stored of ['628111@s.whatsapp.net', '628111', '628111:7@s.whatsapp.net', '628111@C.US']) {
      for (const kind of ['reaction', 'edit', 'revoke'] as const) {
        expect(
          mutationTargetsForeignRow({ chatId: stored, direction: OUT }, { kind, chatId: direct, fromMe: true }),
        ).toBeNull();
      }
    }
    expect(mutationTargetsForeignRow({ chatId: '628111', direction: OUT }, { kind: 'reaction', chatId: group })).toBe(
      'chat',
    );
  });

  // WhatsApp's server alone delivers a change of a channel post, and any admin of the channel may change any post.
  it('lets a channel post be edited or deleted whoever made it, from its own channel only', () => {
    const channel = '120363000000000002@newsletter';
    for (const kind of ['edit', 'revoke'] as const) {
      for (const direction of [IN, OUT]) {
        for (const fromMe of [true, false]) {
          const row = { chatId: channel, direction };
          expect(mutationTargetsForeignRow(row, { kind, chatId: channel, fromMe })).toBeNull();
          for (const chatId of [direct, group, '120363000000000003@newsletter']) {
            expect(mutationTargetsForeignRow(row, { kind, chatId, fromMe })).toBe('chat');
            expect(mutationTargetsForeignRow({ chatId, direction }, { kind, chatId: channel, fromMe })).toBe('chat');
          }
        }
      }
    }
  });

  it('lets any participant react, and an admin delete a message the account sent', () => {
    expect(
      mutationTargetsForeignRow({ chatId: group, direction: OUT }, { kind: 'reaction', chatId: group, fromMe: false }),
    ).toBeNull();
    expect(
      mutationTargetsForeignRow({ chatId: group, direction: OUT }, { kind: 'revoke', chatId: group, fromMe: false }),
    ).toBeNull();
  });

  describe('a group delete by a member the roster shows is no admin', () => {
    const member = { kind: 'revoke', chatId: group, fromMe: false, author: '628333@c.us', admin: false } as const;
    const withAdmin = (admin?: boolean) => ({ ...member, admin });

    it('is refused for a message the account sent or another member wrote, and applied to their own', () => {
      expect(mutationTargetsForeignRow({ chatId: group, direction: OUT }, member)).toBe('author');
      expect(mutationTargetsForeignRow({ chatId: group, direction: IN, author: '628111@c.us' }, member)).toBe('author');
      expect(mutationTargetsForeignRow({ chatId: group, direction: IN, author: '628333@c.us' }, member)).toBeNull();
      expect(mutationTargetsForeignRow({ chatId: group, direction: IN }, member)).toBeNull();
    });

    it('is applied to anyone when the sender is an admin or the roster could not say', () => {
      for (const admin of [true, undefined]) {
        expect(mutationTargetsForeignRow({ chatId: group, direction: OUT }, withAdmin(admin))).toBeNull();
        expect(
          mutationTargetsForeignRow({ chatId: group, direction: IN, author: '628111@c.us' }, withAdmin(admin)),
        ).toBeNull();
      }
    });

    it('compares a lid sender with the author only through a reported pairing', async () => {
      const byLid = { ...member, author: '333@lid' };
      const row = { chatId: group, direction: IN, author: '628333@c.us' };
      expect(mutationTargetsForeignRow(row, byLid)).toBeNull();
      expect(await mutationTargetsForeignRowPersisted(row, byLid, () => Promise.resolve(null))).toBeNull();
      expect(await mutationTargetsForeignRowPersisted(row, byLid, () => Promise.resolve('628333'))).toBeNull();
      expect(await mutationTargetsForeignRowPersisted(row, byLid, () => Promise.resolve('628111'))).toBe('author');
    });
  });

  it('refuses a group edit by somebody other than the author, and one of the account message by a member', () => {
    const row = { chatId: group, direction: IN, author: '628111@c.us' };
    expect(
      mutationTargetsForeignRow(row, { kind: 'edit', chatId: group, fromMe: false, author: '628111@c.us' }),
    ).toBeNull();
    expect(mutationTargetsForeignRow(row, { kind: 'edit', chatId: group, fromMe: false, author: '628222@c.us' })).toBe(
      'author',
    );
    expect(
      mutationTargetsForeignRow({ chatId: group, direction: OUT }, { kind: 'edit', chatId: group, fromMe: false }),
    ).toBe('direction');
  });

  it('says nothing when the engine does not say who made the change', () => {
    expect(
      mutationTargetsForeignRow({ chatId: direct, direction: OUT }, { kind: 'revoke', chatId: direct }),
    ).toBeNull();
  });
});

describe('phoneSpellings', () => {
  it.each([
    ['a Brazilian mobile written with its ninth digit', '5511987654321', ['5511987654321', '551187654321']],
    ['a Brazilian mobile written without it', '551187654321', ['551187654321', '5511987654321']],
    ['a Mexican mobile written with the 1', '5215512345678', ['5215512345678', '525512345678']],
    ['a Mexican mobile written without it', '525512345678', ['525512345678', '5215512345678']],
    ['an Argentine mobile written with the 9', '5491123456789', ['5491123456789', '541123456789']],
    ['an Argentine mobile written without it', '541123456789', ['541123456789', '5491123456789']],
  ])('gives both spellings of %s, and phoneKey folds them into one number', (_case, number, spellings) => {
    expect(phoneSpellings(number)).toEqual(spellings);
    expect(new Set(spellings.map(phoneKey)).size).toBe(1);
  });

  it.each(['6281234567890', '14155550123', '447911123456'])('gives only %s itself, which no rule covers', number => {
    expect(phoneSpellings(number)).toEqual([number]);
  });

  it('reads the number out of the way it is written', () => {
    expect(phoneSpellings('+55 11 98765-4321')).toEqual(['5511987654321', '551187654321']);
    expect(phoneSpellings('not a number')).toEqual([]);
  });

  it('never gives a spelling that phoneKey folds into another number', () => {
    // After its marker this Argentine number goes on with a 9: taking a 9 off twice names somebody else.
    for (const number of ['54991123456', '5499', '549', '55119', '521']) {
      const spellings = phoneSpellings(number);
      expect(spellings).toContain(number);
      expect(new Set(spellings.map(phoneKey))).toEqual(new Set([phoneKey(number)]));
    }
  });
});

describe('storedSpellings', () => {
  // 5511987654321 is reported for lid 999555; the number's other spelling for lid 999556.
  const directory = {
    resolveLid: (lid: string) => ({ '999555': '5511987654321', '999556': '551187654321' })[lid] ?? null,
    lidsForPhone: (phone: string) => ({ '5511987654321': ['999555'], '551187654321': ['999556'] })[phone] ?? [],
  };
  const sameEntity = (a: string, b: string): boolean =>
    mutationTargetsForeignRow({ chatId: a, direction: IN }, { kind: 'reaction', chatId: b }, jid =>
      directory.resolveLid(jid.split('@')[0]),
    ) === null;

  it('gives a phone in every dialect and spelling, with the lids reported for each, all of them the same entity', async () => {
    const ids = await storedSpellings('5511987654321@c.us', directory);

    expect(ids).toEqual(
      expect.arrayContaining([
        '5511987654321@c.us',
        '5511987654321@s.whatsapp.net',
        '5511987654321@hosted',
        '551187654321@c.us',
        '551187654321@s.whatsapp.net',
        '999555@lid',
        '999555@hosted.lid',
        '999556@lid',
      ]),
    );
    for (const id of ids) expect(sameEntity(id, '5511987654321@c.us')).toBe(true);
  });

  it('gives a lid with the phone reported for it, and no other lid of that phone', async () => {
    const ids = await storedSpellings('999555@lid', directory);

    expect(ids).toEqual(
      expect.arrayContaining(['999555@lid', '999555@hosted.lid', '5511987654321@c.us', '551187654321@s.whatsapp.net']),
    );
    expect(ids).not.toContain('999556@lid');
    for (const id of ids) expect(sameEntity(id, '999555@lid')).toBe(true);
  });

  it('gives an unpaired lid, a group and an unknown id only as themselves', async () => {
    expect(await storedSpellings('111@lid', directory)).toEqual(['111@lid', '111@hosted.lid']);
    expect(await storedSpellings('120363000000000001@g.us', directory)).toEqual(['120363000000000001@g.us']);
    expect(await storedSpellings('status@broadcast', directory)).toEqual(['status@broadcast']);
  });

  it('gives a phone id with the .0 agent suffix as the number it names, never the number its digits run into', async () => {
    const ids = await storedSpellings('6281234567890.0@c.us');

    expect(ids).toEqual(expect.arrayContaining(['6281234567890@c.us', '6281234567890@s.whatsapp.net']));
    expect(ids).not.toContain('62812345678900@c.us');
  });
});

describe('storedMessageIds', () => {
  it('asks for the number on file for a lid only when the change names no phone number itself', async () => {
    const id = 'true_999555@lid_3EB0AA';
    const onFile = jest.fn().mockResolvedValue('628111');
    const idsFor = (chats: { chatId: string; callerChatId?: string }): Promise<string[]> =>
      storedMessageIds(id, { kind: 'edit', ...chats }, onFile);

    expect(await idsFor({ chatId: '999555@lid', callerChatId: '628999@c.us' })).toEqual([
      id,
      'true_628999@c.us_3EB0AA',
    ]);
    expect(await idsFor({ chatId: '628999@s.whatsapp.net' })).toEqual([id, 'true_628999@c.us_3EB0AA']);
    expect(onFile).not.toHaveBeenCalled();

    for (const chats of [{ chatId: '999555@lid' }, { chatId: '999555@lid', callerChatId: '999555@lid' }]) {
      expect(await idsFor(chats)).toEqual([id, 'true_628111@c.us_3EB0AA']);
    }
  });
});
