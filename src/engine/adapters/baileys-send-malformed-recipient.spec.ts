import { BadRequestException } from '@nestjs/common';
import type { WASocket } from '@whiskeysockets/baileys';
import { BaileysMessaging, type BaileysMessagingHost } from './baileys-messaging';
import * as loadRemoteMedia from '../../common/media/load-remote-media';
import type { AlbumProgress, Product } from '../interfaces/whatsapp-engine.interface';
import { markEngineSendFailure } from '../../common/errors/engine-send-failure';
import { sendFailureProvesNothingSent } from '../../modules/message/idempotency/send-idempotency.interceptor';

describe('Baileys refuses a malformed recipient id before anything reaches the socket', () => {
  let sock: {
    onWhatsApp: jest.Mock;
    sendMessage: jest.Mock;
    sendPresenceUpdate: jest.Mock;
    presenceSubscribe: jest.Mock;
  };
  let messaging: BaileysMessaging;

  beforeEach(() => {
    // Nobody is registered behind these ids, but the send must stop before the socket is asked anything.
    sock = {
      onWhatsApp: jest.fn().mockResolvedValue([]),
      sendMessage: jest.fn().mockResolvedValue({ key: { id: 'M1' }, messageTimestamp: 1 }),
      sendPresenceUpdate: jest.fn().mockResolvedValue(undefined),
      presenceSubscribe: jest.fn().mockResolvedValue(undefined),
    };
    const host = {
      ensureReady: () => undefined,
      sessionProxyUrl: () => undefined,
      getSocket: () => sock as unknown as WASocket,
      getSocketOrNull: () => sock as unknown as WASocket,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      toNeutralJid: (j: string) => j.replace('@s.whatsapp.net', '@c.us'),
      toEngineJid: (j: string) => j.replace('@c.us', '@s.whatsapp.net'),
      normalizedSelfJid: () => '628177@s.whatsapp.net',
      getEphemeralExpiration: () => undefined,
      toUnixSeconds: () => 1,
      loadLib: () =>
        Promise.resolve({ normalizeMessageContent: (m: unknown) => m, getContentType: () => 'conversation' } as never),
      getStoredMessage: () => Promise.resolve(undefined),
      wasDeletedForEveryone: () => false,
      pendingEditOf: () => undefined,
      putStoredMessage: () => undefined,
      recordMessage: () => undefined,
      rememberOwnSend: () => undefined,
      recordLidMapping: () => undefined,
      getOnMessageCreate: () => undefined,
    } as unknown as BaileysMessagingHost;
    messaging = new BaileysMessaging(host);
  });

  // An id of any kind but a phone number went to WhatsApp as written. WhatsApp Web builds nothing from these: a privacy
  // id with a leading 0 or more than 15 digits, a channel or a broadcast list that is no number, a server nobody knows,
  // an id with no server at all.
  const MALFORMED = [
    '0@lid',
    '0123456@lid',
    '1234567890123456@lid',
    '0@newsletter',
    'abc@newsletter',
    '0@broadcast',
    '123@foo.bar',
    '628123456789',
  ];
  const WELL_FORMED = [
    '123456789012345@lid',
    '120363000000000000@newsletter',
    '1234567890@broadcast',
    '13135550002@bot',
  ];

  it.each([':5@c.us', ':0@s.whatsapp.net', '@c.us', '123@456@c.us', '@g.us', ...MALFORMED])(
    'answers 400, proves nothing was sent, and writes nothing to %s',
    async chatId => {
      const error = await messaging.sendTextMessage(chatId, 'hi').then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(BadRequestException);
      expect(sock.sendMessage).not.toHaveBeenCalled();
      expect(sendFailureProvesNothingSent(markEngineSendFailure(error))).toBe(true);
    },
  );

  it.each(WELL_FORMED)('still sends to %s, as written', async chatId => {
    await messaging.sendTextMessage(chatId, 'hi');

    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    const [jid] = sock.sendMessage.mock.calls[0] as [string];
    expect(jid).toBe(chatId);
  });

  it.each(MALFORMED)('answers 400 for a typing state to %s and shows none', async chatId => {
    await expect(messaging.sendChatState(chatId, 'typing')).rejects.toBeInstanceOf(BadRequestException);

    expect(sock.sendPresenceUpdate).not.toHaveBeenCalled();
  });

  it.each(MALFORMED)('answers 400 for a presence subscription to %s and subscribes to none', async chatId => {
    await expect(messaging.subscribeToPresence(chatId)).rejects.toBeInstanceOf(BadRequestException);

    expect(sock.presenceSubscribe).not.toHaveBeenCalled();
  });

  it('still shows typing to, and subscribes to the presence of, a well-formed privacy id', async () => {
    await messaging.sendChatState('123456789012345@lid', 'typing');
    await messaging.subscribeToPresence('123456789012345@lid');

    expect(sock.sendPresenceUpdate).toHaveBeenCalledWith('composing', '123456789012345@lid');
    expect(sock.presenceSubscribe).toHaveBeenCalledWith('123456789012345@lid');
  });

  // The id is checked as a send files it, and that is the id WhatsApp is handed.
  it.each([
    ['120363000000000000:5@newsletter', '120363000000000000@newsletter'],
    ['1234567890:5@broadcast', '1234567890@broadcast'],
    [' 1234567890@BROADCAST ', '1234567890@broadcast'],
  ])('shows typing to, and subscribes to the presence of, %j as the chat it names', async (chatId, jid) => {
    await messaging.sendChatState(chatId, 'typing');
    await messaging.subscribeToPresence(chatId);

    expect(sock.sendPresenceUpdate).toHaveBeenCalledWith('composing', jid);
    expect(sock.presenceSubscribe).toHaveBeenCalledWith(jid);
  });

  it('still shows typing to, and subscribes to the presence of, a group named with a device suffix', async () => {
    await messaging.sendChatState('120363000000000000:3@g.us', 'typing');
    await messaging.subscribeToPresence('120363000000000000:3@g.us');

    expect(sock.sendPresenceUpdate).toHaveBeenCalledWith('composing', '120363000000000000@g.us');
    expect(sock.presenceSubscribe).toHaveBeenCalledWith('120363000000000000@g.us');
  });

  // The message a send names in `quotedMessageId` is looked up before the send is built. For a recipient the send then
  // refused, the request answered for a quoted message that was not found.
  it.each([
    [
      'sendLocationMessage',
      (m: BaileysMessaging, chatId: string) =>
        m.sendLocationMessage(chatId, { latitude: 1, longitude: 2, quotedMessageId: 'GONE' }),
    ],
    [
      'sendContactMessage',
      (m: BaileysMessaging, chatId: string) =>
        m.sendContactMessage(chatId, { name: 'Ann', number: '628111', quotedMessageId: 'GONE' }),
    ],
    [
      'sendPollMessage',
      (m: BaileysMessaging, chatId: string) =>
        m.sendPollMessage(chatId, { name: 'Tea?', options: ['yes', 'no'], quotedMessageId: 'GONE' }),
    ],
  ])('%s refuses a malformed recipient before it looks up its quotedMessageId', async (_name, send) => {
    for (const chatId of ['0@lid', '0@g.us', '+628123456789@c.us', 'abc@c.us']) {
      const error: unknown = await send(messaging, chatId).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(sendFailureProvesNothingSent(markEngineSendFailure(error))).toBe(true);
    }
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  // A send that carries media fetched it first and refused the recipient after: a request that could not go out cost a
  // download, and was answered for the link where that could not be read.
  describe('a send that carries media', () => {
    const media = { data: 'https://media.example/file', mimetype: 'application/octet-stream' };
    const product: Product = {
      id: 'P1',
      name: 'Tea',
      imageUrl: 'https://media.example/tea.jpg',
      url: 'https://shop.example/tea',
      isAvailable: true,
    };
    const progress: AlbumProgress = { beforeTile: () => Promise.resolve(), tileSent: () => Promise.resolve() };
    const sends: [string, (m: BaileysMessaging, chatId: string) => Promise<unknown>][] = [
      ['sendImageMessage', (m, chatId) => m.sendImageMessage(chatId, media)],
      ['sendVideoMessage', (m, chatId) => m.sendVideoMessage(chatId, media)],
      ['sendAudioMessage', (m, chatId) => m.sendAudioMessage(chatId, media)],
      ['sendDocumentMessage', (m, chatId) => m.sendDocumentMessage(chatId, media)],
      ['sendStickerMessage', (m, chatId) => m.sendStickerMessage(chatId, media)],
      ['sendAlbumMessage', (m, chatId) => m.sendAlbumMessage(chatId, [media, media], progress)],
      ['sendProductMessage', (m, chatId) => m.sendProductMessage(chatId, product)],
    ];
    let loader: jest.SpyInstance;

    beforeEach(() => {
      loader = jest.spyOn(loadRemoteMedia, 'loadRemoteMediaBuffer').mockRejectedValue(new Error('unreachable'));
    });
    afterEach(() => jest.restoreAllMocks());

    it.each(sends)('%s refuses a malformed recipient before it fetches anything', async (_name, send) => {
      for (const chatId of ['0@lid', '0@g.us', '123@foo.bar', '+628123456789@c.us', 'abc@c.us']) {
        const error: unknown = await send(messaging, chatId).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestException);
        expect(sendFailureProvesNothingSent(markEngineSendFailure(error))).toBe(true);
      }
      expect(loader).not.toHaveBeenCalled();
      expect(sock.sendMessage).not.toHaveBeenCalled();
    });

    it('still fetches the media of a send to a well-formed recipient', async () => {
      loader.mockResolvedValue({ data: Buffer.from('%PDF'), mimetype: 'application/pdf' });

      await messaging.sendDocumentMessage('123456789012345@lid', media);

      expect(loader).toHaveBeenCalledTimes(1);
      expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    });
  });
});
