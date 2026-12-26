import { BadRequestException } from '@nestjs/common';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import { BaileysChannels, type BaileysChannelsHost } from './baileys-channels';
import { BaileysContacts, type BaileysContactsHost } from './baileys-contacts';
import { BaileysGroups, type BaileysGroupsHost } from './baileys-groups';
import { assertBuildableId, queryLidPhone } from './baileys-identity-query';
import { BaileysStatus, type BaileysStatusHost } from './baileys-status';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { toParticipantWid } from '../identity/wa-id';

/**
 * Baileys hands WhatsApp whatever id it is given, and WhatsApp can leave a request about a malformed one unanswered.
 * These requests took such an id to the socket; whatsapp-web.js refuses the same ids, by the rule WhatsApp Web holds
 * an id to. Each refusal stands beside a request for a well-formed id that still reaches the socket.
 */

const LID = '123456789012345@lid';
const LONG_LID = '1234567890123456@lid';
const PHONE = '628123456789@c.us';
const GROUP = '120363000000000000@g.us';
const CHANNEL = '120363000000000000@newsletter';

/** A chat id WhatsApp Web builds nothing from, of every kind. */
const MALFORMED_CHATS = [
  '0@lid',
  LONG_LID,
  '0123456@lid',
  '0@newsletter',
  'abc@newsletter',
  '0@broadcast',
  '123@foo.bar',
  '0@g.us',
  '08123456789@c.us',
  '+628123456789@c.us',
  '628123456789',
];

const toEngineJid = (jid: string): string => jid.replace('@c.us', '@s.whatsapp.net');

const refusal = async (work: () => Promise<unknown>): Promise<unknown> =>
  work().then(
    () => undefined,
    (e: unknown) => e,
  );

function contacts(sock: Record<string, jest.Mock>, over: Partial<BaileysContactsHost> = {}): BaileysContacts {
  const host = {
    ensureReady: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    logger: { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() },
    normalizedSelfJid: () => '628177@s.whatsapp.net',
    findPersistedLidPhone: () => Promise.resolve(null),
    getStoredMessages: () => Promise.resolve([]),
    lastInboundMessage: () => null,
    isMarkedUnread: () => false,
    clearUnread: () => undefined,
    chatDeletedAt: () => null,
    toEngineJid,
    toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
    chatJid: toEngineJid,
    ...over,
  } as unknown as BaileysContactsHost;
  return new BaileysContacts(host, 500);
}

describe('Baileys chat writes for a malformed chat id', () => {
  const writes: [string, string, (c: BaileysContacts, chatId: string) => Promise<unknown>][] = [
    ['muteChat', 'chatModify', (c, chatId) => c.muteChat(chatId, null)],
    ['pinChat', 'chatModify', (c, chatId) => c.pinChat(chatId, true)],
    ['the jid of a label change', 'chatModify', (c, chatId) => c.confirmedChatJid(chatId)],
    ['sendSeen', 'readMessages', (c, chatId) => c.sendSeen(chatId, ['M1'])],
  ];

  describe.each(writes)('%s', (_name, sockMethod, call) => {
    it.each(MALFORMED_CHATS)('answers 400 for %s and writes nothing', async chatId => {
      const sock = { [sockMethod]: jest.fn().mockResolvedValue(undefined) };

      const error = await refusal(() => call(contacts(sock), chatId));

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain(`${chatId} is not an id WhatsApp accepts`);
      expect(sock[sockMethod]).not.toHaveBeenCalled();
    });
  });

  it.each([PHONE, LID, GROUP])('still mutes and pins %s', async chatId => {
    const chatModify = jest.fn().mockResolvedValue(undefined);
    const chats = contacts({ chatModify });

    await chats.muteChat(chatId, null);
    await chats.pinChat(chatId, true);

    expect(chatModify.mock.calls.map(([, jid]: [unknown, string]) => jid)).toEqual([
      toEngineJid(chatId),
      toEngineJid(chatId),
    ]);
  });

  it('still sends the receipt of a message named by id', async () => {
    const readMessages = jest.fn().mockResolvedValue(undefined);

    await expect(contacts({ readMessages }).sendSeen(PHONE, ['M1'])).resolves.toBe(true);

    expect(readMessages).toHaveBeenCalledWith([{ remoteJid: toEngineJid(PHONE), id: 'M1', fromMe: false }]);
  });

  // The guard reads an id as a send files it, so the write has to name that chat too: for a group or a privacy id,
  // what follows a `:`, a server in upper case and space around the id pass the rule and were handed to WhatsApp as
  // written.
  it.each([
    ['120363000000000000:3@g.us', GROUP],
    [' 120363000000000000@G.US ', GROUP],
    ['123456789012345:5@lid', LID],
  ])('mutes, pins and labels %j as the chat it names', async (chatId, jid) => {
    const chatModify = jest.fn().mockResolvedValue(undefined);
    const chats = contacts({ chatModify });

    await chats.muteChat(chatId, null);
    await chats.pinChat(chatId, true);

    expect(chatModify.mock.calls.map(([, to]: [unknown, string]) => to)).toEqual([jid, jid]);
    await expect(chats.confirmedChatJid(chatId)).resolves.toBe(jid);
  });

  it('sends the receipt of a message named by id for a privacy id with a device to the chat it names', async () => {
    const readMessages = jest.fn().mockResolvedValue(undefined);

    await expect(contacts({ readMessages }).sendSeen('123456789012345:5@lid', ['M1'])).resolves.toBe(true);

    expect(readMessages).toHaveBeenCalledWith([{ remoteJid: LID, id: 'M1', fromMe: false }]);
  });

  // The receipt reached the chat and its unread count stayed: the count was looked up under the id as written.
  it.each(['120363000000000000:3@g.us', ' 120363000000000000@G.US '])(
    'resets the unread count of the chat a receipt for %j reached',
    async chatId => {
      const readMessages = jest.fn().mockResolvedValue(undefined);
      const clearUnread = jest.fn();
      const isMarkedUnread = jest.fn().mockReturnValue(false);
      const authors = new Map([['M1', '628111@c.us']]);

      await expect(
        contacts({ readMessages }, { clearUnread, isMarkedUnread }).sendSeen(chatId, ['M1'], authors),
      ).resolves.toBe(true);

      expect(readMessages).toHaveBeenCalledWith([
        { remoteJid: GROUP, id: 'M1', fromMe: false, participant: '628111@s.whatsapp.net' },
      ]);
      expect(isMarkedUnread).toHaveBeenCalledWith(GROUP);
      expect(clearUnread).toHaveBeenCalledWith(GROUP, false);
    },
  );

  // The session files the chat, its newest message and a mark set by hand under the group's own id.
  it('undoes the unread mark of the chat a receipt for a suffixed id reached', async () => {
    const readMessages = jest.fn().mockResolvedValue(undefined);
    const chatModify = jest.fn().mockResolvedValue(undefined);
    const clearUnread = jest.fn();
    const key = { remoteJid: GROUP, id: 'M1', fromMe: false, participant: '628111@s.whatsapp.net' };
    const newest = (chatId: string) => (chatId === GROUP ? { key, timestamp: 1700000000, jid: GROUP } : null);

    await expect(
      contacts(
        { readMessages, chatModify },
        {
          clearUnread,
          isMarkedUnread: chatId => chatId === GROUP,
          lastMessage: newest,
          lastInboundMessage: newest,
        },
      ).sendSeen('120363000000000000:3@g.us', ['M1'], new Map([['M1', '628111@c.us']])),
    ).resolves.toBe(true);

    expect(chatModify).toHaveBeenCalledWith(expect.objectContaining({ markRead: true }), GROUP);
    expect(clearUnread).toHaveBeenCalledWith(GROUP, true);
  });

  it('names the phone id form only for a phone id', async () => {
    const hint = 'a phone id is the number with its country code in digits';

    expect(((await refusal(() => contacts({}).muteChat('08123456789@c.us', null))) as Error).message).toContain(hint);
    expect(((await refusal(() => contacts({}).muteChat('0@lid', null))) as Error).message).not.toContain(hint);
  });
});

describe('Baileys block and unblock for a malformed contact id', () => {
  const calls: [string, (c: BaileysContacts, id: string) => Promise<void>][] = [
    ['blockContact', (c, id) => c.blockContact(id)],
    ['unblockContact', (c, id) => c.unblockContact(id)],
  ];

  describe.each(calls)('%s', (_name, call) => {
    it.each([LONG_LID, '0@lid', '0123456@lid', '08123456789@c.us', '0@newsletter'])(
      'answers 400 for %s and asks WhatsApp nothing',
      async contactId => {
        const updateBlockStatus = jest.fn().mockResolvedValue(undefined);

        await expect(call(contacts({ updateBlockStatus }), contactId)).rejects.toBeInstanceOf(BadRequestException);

        expect(updateBlockStatus).not.toHaveBeenCalled();
      },
    );

    it.each([LID, '628123456789@s.whatsapp.net'])('still asks WhatsApp about %s', async contactId => {
      const updateBlockStatus = jest.fn().mockResolvedValue(undefined);

      await call(contacts({ updateBlockStatus }), contactId);

      expect(updateBlockStatus).toHaveBeenCalledTimes(1);
    });
  });
});

function channels(sock: Record<string, jest.Mock>): BaileysChannels {
  const host = {
    ensureReady: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    toEngineJid,
  } as unknown as BaileysChannelsHost;
  return new BaileysChannels(host, 500);
}

describe('Baileys channel requests for a malformed id', () => {
  const requests: [string, string, (c: BaileysChannels, channelId: string, userId: string) => Promise<unknown>][] = [
    ['getChannelById', 'newsletterMetadata', (c, channelId) => c.getChannelById(channelId)],
    ['deleteChannel', 'newsletterDelete', (c, channelId) => c.deleteChannel(channelId)],
    ['muteChannel', 'newsletterMute', (c, channelId) => c.muteChannel(channelId, true)],
    ['unsubscribeFromChannel', 'newsletterUnfollow', (c, channelId) => c.unsubscribeFromChannel(channelId)],
    ['demoteChannelAdmin', 'newsletterDemote', (c, channelId, userId) => c.demoteChannelAdmin(channelId, userId)],
    [
      'transferChannelOwnership',
      'newsletterChangeOwner',
      (c, channelId, userId) => c.transferChannelOwnership(channelId, userId),
    ],
  ];

  describe.each(requests)('%s', (name, sockMethod, call) => {
    it.each(['0@newsletter', 'abc@newsletter', '123@foo.bar'])('answers 400 for the channel %s', async channelId => {
      const sock = { [sockMethod]: jest.fn().mockResolvedValue(undefined) };

      await expect(call(channels(sock), channelId, PHONE)).rejects.toBeInstanceOf(BadRequestException);

      expect(sock[sockMethod]).not.toHaveBeenCalled();
    });

    it('still asks WhatsApp about a well-formed channel', async () => {
      const sock = { [sockMethod]: jest.fn().mockResolvedValue(undefined) };

      await call(channels(sock), CHANNEL, LID);

      expect(sock[sockMethod]).toHaveBeenCalledTimes(1);
    });

    if (name === 'demoteChannelAdmin' || name === 'transferChannelOwnership') {
      it.each([LONG_LID, '0@lid', '08123456789@c.us'])('answers 400 for the user %s', async userId => {
        const sock = { [sockMethod]: jest.fn().mockResolvedValue(undefined) };

        await expect(call(channels(sock), CHANNEL, userId)).rejects.toBeInstanceOf(BadRequestException);

        expect(sock[sockMethod]).not.toHaveBeenCalled();
      });
    }
  });
});

function status(sendMessage: jest.Mock): BaileysStatus {
  const socket = { sendMessage } as unknown as WASocket;
  const host = {
    sessionProxyUrl: () => undefined,
    ensureReady: () => undefined,
    getSocket: () => socket,
    getSocketOrNull: () => socket,
    toEngineJid,
    normalizedSelfJid: () => '628999@s.whatsapp.net',
    toUnixSeconds: () => 1700000000,
    rememberOwnSend: jest.fn(),
  } as unknown as BaileysStatusHost;
  return new BaileysStatus(host);
}

describe('a Baileys status for a malformed recipient', () => {
  it.each([LONG_LID, '0@lid', '0123456@lid', '08123456789@c.us', '628123456789'])(
    'answers 400 for %s, proves nothing was sent, and posts nothing',
    async recipient => {
      const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'S1' }, messageTimestamp: 1 });

      const error = await refusal(() => status(sendMessage).postTextStatus('hi', { recipients: [PHONE, recipient] }));

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain(`${recipient} is not an id WhatsApp accepts`);
      expect(provesNothingSent(error)).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  it('refuses a media status before its media is read', async () => {
    const sendMessage = jest.fn();

    // The media is no image: reading it would fail with another message.
    const error = await refusal(() =>
      status(sendMessage).postImageStatus(
        { data: Buffer.from('x'), mimetype: 'image/png' },
        { recipients: [LONG_LID] },
      ),
    );

    expect((error as Error).message).toContain(`${LONG_LID} is not an id WhatsApp accepts`);
  });

  it('still posts to a phone id and a privacy id', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ key: { id: 'S1' }, messageTimestamp: 1 });

    await status(sendMessage).postTextStatus('hi', { recipients: [PHONE, LID] });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [, , options] = sendMessage.mock.calls[0] as [string, unknown, { statusJidList: string[] }];
    expect(options.statusJidList).toEqual([toEngineJid(PHONE), LID]);
  });
});

function groups(sock: Record<string, jest.Mock>): BaileysGroups {
  const host = {
    ensureReady: () => undefined,
    sessionProxyUrl: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    logger: { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() },
    toNeutralJid: (jid: string) => jid,
    toEngineJid,
    normalizedSelfJid: () => '628177@s.whatsapp.net',
    phoneOfLid: () => Promise.resolve(null),
  } as unknown as BaileysGroupsHost;
  return new BaileysGroups(host, 500);
}

describe('Baileys group changes for a malformed participant', () => {
  const changes: [string, (g: BaileysGroups, participants: string[]) => Promise<unknown>][] = [
    ['addParticipants', (g, participants) => g.addParticipants(GROUP, participants)],
    ['removeParticipants', (g, participants) => g.removeParticipants(GROUP, participants)],
    ['promoteParticipants', (g, participants) => g.promoteParticipants(GROUP, participants)],
    ['demoteParticipants', (g, participants) => g.demoteParticipants(GROUP, participants)],
    ['createGroup', (g, participants) => g.createGroup('Team', participants)],
    ['approveGroupMembershipRequests', (g, participants) => g.approveGroupMembershipRequests(GROUP, participants)],
    ['rejectGroupMembershipRequests', (g, participants) => g.rejectGroupMembershipRequests(GROUP, participants)],
  ];

  describe.each(changes)('%s', (_name, call) => {
    it.each([LONG_LID, '0123456@lid'])('answers 400 for %s and asks WhatsApp nothing', async participant => {
      const sock = { groupParticipantsUpdate: jest.fn(), groupRequestParticipantsList: jest.fn(), query: jest.fn() };

      const error = await refusal(() => call(groups(sock), [PHONE, participant]));

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain(`${participant} is not an id WhatsApp accepts`);
      expect(provesNothingSent(error)).toBe(true);
      expect(sock.groupParticipantsUpdate).not.toHaveBeenCalled();
      expect(sock.groupRequestParticipantsList).not.toHaveBeenCalled();
      expect(sock.query).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['a privacy id', LID, LID],
    ['a bare number', '628123456789', '628123456789@s.whatsapp.net'],
    ['a phone id', PHONE, '628123456789@s.whatsapp.net'],
  ])('still removes %s', async (_name, participant, asked) => {
    const groupParticipantsUpdate = jest.fn().mockResolvedValue([{ jid: asked, status: '200' }]);

    const results = await groups({ groupParticipantsUpdate }).removeParticipants(GROUP, [participant]);

    expect(groupParticipantsUpdate).toHaveBeenCalledWith(GROUP, [asked], 'remove');
    expect(results).toEqual([expect.objectContaining({ success: true })]);
  });
});

describe('the LID lookup behind a chat id that is no phone number', () => {
  const library = {
    USyncQuery: class {
      withLIDProtocol = () => this;
      withContext = () => this;
      withUser = () => this;
    },
    USyncUser: class {
      withId = () => this;
    },
  } as unknown as typeof BaileysLib;

  it.each(['08123456789', '+628123456789', '1', '0', ''])('asks WhatsApp nothing about %s', async phone => {
    const executeUSyncQuery = jest.fn();

    await expect(
      queryLidPhone({ executeUSyncQuery } as unknown as WASocket, library, phone, '123456789012345', 500),
    ).resolves.toBe(false);

    expect(executeUSyncQuery).not.toHaveBeenCalled();
  });

  it('still asks WhatsApp about a number with its country code', async () => {
    const executeUSyncQuery = jest
      .fn()
      .mockResolvedValue({ list: [{ id: '628123456789@s.whatsapp.net', lid: '123456789012345@lid' }] });

    await expect(
      queryLidPhone({ executeUSyncQuery } as unknown as WASocket, library, '628123456789', '123456789012345', 500),
    ).resolves.toBe(true);

    expect(executeUSyncQuery).toHaveBeenCalledTimes(1);
  });
});

describe('the id rule Baileys holds a request to', () => {
  it.each([
    'status@broadcast',
    '1234567890@broadcast',
    CHANNEL,
    LID,
    '123456789012345:12@lid',
    '123456789012345.0@lid',
    '123456789012345:99@hosted.lid',
    '120363000000000000@G.US',
    '628123456789-1234567890@g.us',
    ' 120363000000000000@g.us ',
    PHONE,
    '628123456789:5@s.whatsapp.net',
    '628123456789:99@hosted',
    '0@c.us',
    '13135550002@bot',
  ])('accepts the chat %s', id => {
    expect(() => assertBuildableId(id)).not.toThrow();
  });

  it.each(['628123456789', ' 628123456789 ', PHONE, '628123456789@s.whatsapp.net', LID, '123456789012345:3@lid'])(
    'accepts %s as a person of a list',
    id => {
      expect(() => assertBuildableId(id, toParticipantWid(id))).not.toThrow();
    },
  );

  it.each([LONG_LID, '0@lid', '08123456789', '08123456789@c.us', 'abc', '123@foo.bar', ''])(
    'refuses %s as a person of a list',
    id => {
      expect(() => assertBuildableId(id, toParticipantWid(id))).toThrow(BadRequestException);
    },
  );
});
