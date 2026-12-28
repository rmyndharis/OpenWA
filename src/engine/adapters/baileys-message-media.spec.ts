import { Boom } from '@hapi/boom';
import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysEvents, type BaileysEventsHost } from './baileys-events';
import { BaileysMessaging, type BaileysMessagingHost } from './baileys-messaging';
import { __resetGlobalInboundMediaGate } from './inbound-media-cap';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { createLogger } from '../../common/services/logger.service';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { MessageMediaGoneError } from '../../common/errors/message-media-gone.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';

/**
 * One message, asked for by its id, for its file. Baileys has no lookup at WhatsApp, so it is found among the messages
 * the session keeps. The real events and messaging delegates run over a stand-in for the library's download.
 */
const CHAT = '628111111111@s.whatsapp.net';
const OLD = 'https://mmg.whatsapp.net/v/t62/old.enc';
const NEW = 'https://mmg.whatsapp.net/v/t62/new.enc';
const image = (url = OLD) => ({
  imageMessage: { mimetype: 'image/jpeg', caption: 'a caption', fileLength: 3, url, directPath: new URL(url).pathname },
});
const stored = (id: string, message: unknown = image(), key: Record<string, unknown> = {}): WAMessage =>
  ({ key: { id, remoteJid: CHAT, fromMe: false, ...key }, messageTimestamp: 1_700_000_000, message }) as WAMessage;
const hostAnswered = (statusCode: number) => new Boom('Failed to fetch stream', { statusCode });

/** A stream of the given chunks, as downloadMediaMessage(msg, 'stream') resolves it. */
const streamOf = (...chunks: string[]) => ({
  // eslint-disable-next-line @typescript-eslint/require-await
  async *[Symbol.asyncIterator]() {
    for (const chunk of chunks) yield Buffer.from(chunk);
  },
  destroy: jest.fn(),
});

function wire(messages: WAMessage[], slots = 4) {
  const downloadMediaMessage = jest.fn();
  const updateMediaMessage = jest.fn((m: WAMessage) => Promise.resolve({ ...m, message: image(NEW) }));
  let sock: unknown = { updateMediaMessage };
  let ready = true;
  const ensureReady = (): void => {
    if (!ready) throw new EngineNotReadyError();
  };
  const host = {
    ensureReady,
    getSocket: () => sock as WASocket,
    getSocketOrNull: () => sock as WASocket,
    logger: createLogger('baileys-message-media.spec'),
    toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
    normalizedSelfJid: () => '628000000001@s.whatsapp.net',
    loadLib: () =>
      Promise.resolve({
        normalizeMessageContent: (c: unknown) => c,
        extractMessageContent: (c: unknown) => c,
        getContentType: (c: Record<string, unknown> | undefined) => Object.keys(c ?? {})[0],
        proto: { Message: { fromObject: (content: object) => content } },
        downloadMediaMessage,
      } as never),
    getFetchDispatcher: () => undefined,
    inboundLimiter: new ConcurrencyLimiter(slots),
    getStoredMessage: (id: string) => Promise.resolve(messages.find(m => m.key.id === id) ?? null),
    wasDeletedForEveryone: () => false,
    pendingEditOf: () => undefined,
  };
  const events = new BaileysEvents(host as unknown as BaileysEventsHost);
  const messaging = new BaileysMessaging({
    ...host,
    mapMessage: (...a: Parameters<BaileysEvents['mapMessage']>) => events.mapMessage(...a),
    downloadFile: (...a: Parameters<BaileysEvents['downloadFile']>) => events.downloadFile(...a),
  } as unknown as BaileysMessagingHost);
  return {
    messaging,
    events,
    downloadMediaMessage,
    updateMediaMessage,
    stop: () => void (ready = false),
    reconnect: () => void (sock = { updateMediaMessage }),
  };
}

const failureOf = async (asked: Promise<unknown>): Promise<HttpException> => {
  const error = await asked.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HttpException);
  return error as HttpException;
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
  delete process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
  delete process.env.INBOUND_MEDIA_GLOBAL_CONCURRENCY;
  __resetGlobalInboundMediaGate();
});

describe('finding one message for its file on Baileys', () => {
  it('finds it among the messages the session keeps, with nothing downloaded', async () => {
    const { messaging, downloadMediaMessage } = wire([stored('PHOTO')]);

    const { message } = await messaging.findMessageMedia(CHAT, 'PHOTO');

    expect(message).toMatchObject({
      id: 'PHOTO',
      chatId: '628111111111@c.us',
      type: 'image',
      body: 'a caption',
      fromMe: false,
      media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 3 },
    });
    expect(message.deliveryStatus).toBeUndefined();
    expect(downloadMediaMessage).not.toHaveBeenCalled();
  });

  it('says how far an own message got', async () => {
    const { messaging } = wire([{ ...stored('OWN', image(), { fromMe: true }), status: 4 }]);

    const { message } = await messaging.findMessageMedia(CHAT, 'OWN');

    expect(message).toMatchObject({ fromMe: true, deliveryStatus: 'read' });
  });

  it.each([
    // A message of the history WhatsApp sends after linking is never kept, so it is this one.
    ['a message the session does not keep', 'NONE', CHAT, MessageNotFoundError],
    ['a message of another chat', 'PHOTO', '628222222222@s.whatsapp.net', MessageNotFoundError],
    ['a message with no file', 'TEXT', CHAT, BadRequestException],
  ])('refuses %s', async (_what, id, chat, refusal) => {
    const { messaging, downloadMediaMessage } = wire([stored('PHOTO'), stored('TEXT', { conversation: 'hi' })]);

    await expect(messaging.findMessageMedia(chat, id)).rejects.toBeInstanceOf(refusal);
    expect(downloadMediaMessage).not.toHaveBeenCalled();
  });

  it('gives the refusal of a message with no file a code of its own', async () => {
    const { messaging } = wire([stored('TEXT', { conversation: 'hi' })]);

    expect((await failureOf(messaging.findMessageMedia(CHAT, 'TEXT'))).getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Message TEXT has no file',
      code: 'NO_MEDIA',
    });
  });
});

describe('downloading the file of a message found on Baileys', () => {
  const found = async (message: unknown = image()) => {
    const w = wire([stored('PHOTO', message)]);
    const media = await w.messaging.findMessageMedia(CHAT, 'PHOTO');
    return { ...w, download: () => media.download() };
  };

  it('hands over the file', async () => {
    const { download, downloadMediaMessage } = await found();
    downloadMediaMessage.mockResolvedValue(streamOf('IM', 'G'));

    await expect(download()).resolves.toEqual({
      mimetype: 'image/jpeg',
      filename: undefined,
      data: Buffer.from('IMG').toString('base64'),
    });
  });

  // WhatsApp keeps the file of its own announcements there, and Baileys reads the other two addresses alone.
  it('fetches a file kept at a static address, for a request and as the message arrives', async () => {
    const staticUrl = 'https://static.whatsapp.net/media/file.enc';
    const announcement = {
      imageMessage: { mimetype: 'image/jpeg', fileLength: 3, url: '', directPath: '', staticUrl },
    };
    const { events, download, downloadMediaMessage } = await found(announcement);
    downloadMediaMessage.mockResolvedValueOnce(streamOf('IMG')).mockResolvedValueOnce(streamOf('IMG'));

    await expect(download()).resolves.toMatchObject({ data: Buffer.from('IMG').toString('base64') });
    const arrived = await events.mapMessage(stored('NEWS', announcement), 'imageMessage');

    expect(arrived.media).toMatchObject({ data: Buffer.from('IMG').toString('base64') });
    const handed = downloadMediaMessage.mock.calls.map(([m]: [WAMessage]) => m.message?.imageMessage?.url);
    expect(handed).toEqual([staticUrl, staticUrl]);
  });

  const invoice = { mimetype: 'application/pdf', fileName: 'invoice.pdf', fileLength: 3, url: OLD, mediaKey: 'KEY' };
  it.each<[string, (header: object) => Record<string, unknown>]>([
    ['buttons', header => ({ buttonsMessage: { contentText: 'Your invoice', ...header } })],
    [
      'a template',
      header => ({ templateMessage: { hydratedTemplate: { hydratedContentText: 'Your invoice', ...header } } }),
    ],
    [
      'a four-row template',
      header => ({ templateMessage: { hydratedFourRowTemplate: { hydratedContentText: 'Your invoice', ...header } } }),
    ],
    ['a native flow', header => ({ interactiveMessage: { header, body: { text: 'Your invoice' } } })],
    [
      'a template that holds one',
      header => ({ templateMessage: { interactiveMessageTemplate: { header, body: { text: 'Your invoice' } } } }),
    ],
  ])('hands over the file in the header of a business message with %s, as it arrives and later', async (_, prompt) => {
    const kinds = {
      documentMessage: invoice,
      imageMessage: image().imageMessage,
      videoMessage: { mimetype: 'video/mp4', url: OLD },
    };
    for (const [kind, node] of Object.entries(kinds)) {
      const message = prompt({ [kind]: node });
      const { events, download, downloadMediaMessage } = await found(message);
      downloadMediaMessage.mockResolvedValueOnce(streamOf('IMG')).mockResolvedValueOnce(streamOf('IMG'));

      const file = { mimetype: node.mimetype, data: Buffer.from('IMG').toString('base64') };
      await expect(download()).resolves.toMatchObject(file);
      const arrived = await events.mapMessage(stored('BILL', message), Object.keys(message)[0]);

      expect(arrived).toMatchObject({ type: 'text', body: 'Your invoice', media: file });
      expect(arrived.media?.filename).toBe(kind === 'documentMessage' ? 'invoice.pdf' : undefined);
      // The library does not look into every one of these headers, so it is handed the file on its own.
      const handed = downloadMediaMessage.mock.calls.map(([m]: [WAMessage]) => m.message);
      expect(handed).toEqual([{ [kind]: node }, { [kind]: node }]);
    }
  });

  it('reports the place above the text of a business message, which has no file', async () => {
    const header = { locationMessage: { degreesLatitude: 1.1, degreesLongitude: 104.2, name: 'Shop' } };
    const message = { templateMessage: { hydratedTemplate: { hydratedContentText: 'Come by', ...header } } };
    const { events, messaging } = wire([stored('SHOP', message)]);

    const arrived = await events.mapMessage(stored('SHOP', message), 'templateMessage');

    expect(arrived).toMatchObject({ type: 'text', body: 'Come by' });
    expect(arrived.location).toEqual({ latitude: 1.1, longitude: 104.2, description: 'Shop', address: undefined });
    expect(arrived.media).toBeUndefined();
    expect((await failureOf(messaging.findMessageMedia(CHAT, 'SHOP'))).getResponse()).toMatchObject({
      code: 'NO_MEDIA',
    });
  });

  it.each<[string, string, object]>([
    ['a product', 'product', {}],
    ['a business message with a product above its text', 'text', { interactiveMessage: { body: { text: 'New' } } }],
    [
      'a template that holds one',
      'text',
      { templateMessage: { interactiveMessageTemplate: { body: { text: 'New' } } } },
    ],
  ])('hands over the picture of %s, as it arrives and later', async (_what, type, prompt) => {
    const picture = image().imageMessage;
    const productMessage = { product: { productId: 'P1', title: 'Shoe', productImage: picture } };
    const message = JSON.parse(JSON.stringify(prompt)) as {
      interactiveMessage?: object;
      templateMessage?: { interactiveMessageTemplate: object };
    };
    const holder = message.interactiveMessage ?? message.templateMessage?.interactiveMessageTemplate;
    Object.assign(holder ?? message, holder ? { header: { productMessage } } : { productMessage });
    const { events, download, downloadMediaMessage } = await found(message);
    downloadMediaMessage.mockResolvedValueOnce(streamOf('IMG')).mockResolvedValueOnce(streamOf('IMG'));

    const file = { mimetype: 'image/jpeg', data: Buffer.from('IMG').toString('base64') };
    await expect(download()).resolves.toMatchObject(file);
    const arrived = await events.mapMessage(stored('SHOE', message), Object.keys(message)[0]);

    expect(arrived).toMatchObject({ type, media: file });
    const handed = downloadMediaMessage.mock.calls.map(([m]: [WAMessage]) => m.message);
    expect(handed).toEqual([{ imageMessage: picture }, { imageMessage: picture }]);
  });

  it('reports no place for a message whose place has no coordinates', async () => {
    const { events } = wire([]);
    const nowhere = { locationMessage: { jpegThumbnail: 'AAAA' } };

    const plain = await events.mapMessage(stored('PLAIN', nowhere), 'locationMessage');
    const header = { buttonsMessage: { contentText: 'Pick one', ...nowhere } };
    const above = await events.mapMessage(stored('ABOVE', header), 'buttonsMessage');

    expect(plain).toMatchObject({ type: 'location' });
    expect(plain.location).toBeUndefined();
    expect(above).toMatchObject({ type: 'text', body: 'Pick one' });
    expect(above.location).toBeUndefined();
  });

  // The library would open the prompt first, and fetch what stands in its header or nothing at all.
  it.each<[string, object]>([
    ['a place', { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }],
    ['another file', { documentMessage: invoice }],
    ['a text', { contentText: 'Pick one' }],
  ])('keeps the file of a message that a prompt with %s came with', async (_what, prompt) => {
    const { events, downloadMediaMessage } = wire([]);
    downloadMediaMessage.mockResolvedValue(streamOf('IMG'));

    const arrived = await events.mapMessage(stored('BOTH', { ...image(), buttonsMessage: prompt }), 'imageMessage');

    expect(arrived).toMatchObject({ type: 'image', media: { mimetype: 'image/jpeg' } });
    expect(arrived.media?.data).toBe(Buffer.from('IMG').toString('base64'));
    expect(arrived.location).toBeUndefined();
    expect(downloadMediaMessage.mock.calls.map(([m]: [WAMessage]) => m.message)).toEqual([image()]);
  });

  it('reports a place at 0, 0 that is one', async () => {
    const { events } = wire([]);
    const origin = { locationMessage: { degreesLatitude: 0, degreesLongitude: 0 } };

    const arrived = await events.mapMessage(stored('ORIGIN', origin), 'locationMessage');

    expect(arrived.location).toMatchObject({ latitude: 0, longitude: 0 });
  });

  it('refuses a static address on a host that is not of WhatsApp, and fetches nothing', async () => {
    const { download, downloadMediaMessage } = await found({
      imageMessage: { mimetype: 'image/jpeg', fileLength: 3, staticUrl: 'https://example.com/file.enc' },
    });

    expect(await failureOf(download())).toBeInstanceOf(EngineTransportError);
    expect(downloadMediaMessage).not.toHaveBeenCalled();
  });

  it('has the phone upload a file whose address expired again, and hands that over', async () => {
    const { download, downloadMediaMessage, updateMediaMessage } = await found();
    downloadMediaMessage.mockRejectedValueOnce(hostAnswered(410)).mockResolvedValueOnce(streamOf('IMG'));

    await expect(download()).resolves.toMatchObject({ data: Buffer.from('IMG').toString('base64') });
    expect(updateMediaMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses a file over the cap, by the size its sender declared or by the bytes that came', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '4';
    const declared = await found({ imageMessage: { ...image().imageMessage, fileLength: 5 } });
    const refusal = await failureOf(declared.download());
    expect(refusal).toBeInstanceOf(PayloadTooLargeException);
    expect(refusal.message).toContain('MEDIA_DOWNLOAD_MAX_BYTES (4 bytes)');
    expect(declared.downloadMediaMessage).not.toHaveBeenCalled();

    const measured = await found();
    measured.downloadMediaMessage.mockResolvedValue(streamOf('IMG', 'MORE'));
    expect(await failureOf(measured.download())).toBeInstanceOf(PayloadTooLargeException);
  });

  it('says the file is gone once the phone answered that it has no copy', async () => {
    const { download, downloadMediaMessage, updateMediaMessage } = await found();
    downloadMediaMessage.mockRejectedValue(hostAnswered(410));
    updateMediaMessage.mockRejectedValue(hostAnswered(404));

    const error = await failureOf(download());

    expect(error).toBeInstanceOf(MessageMediaGoneError);
    expect(error.getResponse()).toMatchObject({ statusCode: 404, code: 'MEDIA_GONE' });
  });

  it('asks the phone each time while it answers, though it has no copy', async () => {
    const { download, downloadMediaMessage, updateMediaMessage } = await found();
    downloadMediaMessage.mockRejectedValue(hostAnswered(410));
    updateMediaMessage.mockRejectedValue(hostAnswered(404));

    for (let i = 0; i < 6; i++) expect(await failureOf(download())).toBeInstanceOf(MessageMediaGoneError);
    expect(updateMediaMessage).toHaveBeenCalledTimes(6);
  });

  it.each([
    ['the phone could not upload it', hostAnswered(418)],
    ['its server fails', hostAnswered(500)],
    ['the network fails', new TypeError('fetch failed')],
  ])('answers 503 when %s', async (_when, failure) => {
    const { download, downloadMediaMessage } = await found();
    downloadMediaMessage.mockRejectedValue(failure);

    expect(await failureOf(download())).toBeInstanceOf(EngineTransportError);
  });

  it('answers 503 for an empty file', async () => {
    const { download, downloadMediaMessage } = await found();
    downloadMediaMessage.mockResolvedValue(streamOf());

    expect(await failureOf(download())).toBeInstanceOf(EngineTransportError);
  });

  it('leaves two of its requests to the phone unanswered, and then says that the phone was not asked', async () => {
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '30';
    const { download, events, downloadMediaMessage, updateMediaMessage } = await found();
    const receive = async (...ids: string[]) => {
      for (const id of ids) await events.mapMessage(stored(id), 'imageMessage');
    };
    const waiting: Array<(m: WAMessage) => void> = [];
    const answer = (count: number): void => waiting.splice(0, count).forEach(done => done(stored('PHOTO', image(NEW))));
    updateMediaMessage.mockImplementation(() => new Promise(resolve => waiting.push(resolve as never)));
    downloadMediaMessage.mockImplementation(({ message }: WAMessage) =>
      message?.imageMessage?.url === NEW ? Promise.resolve(streamOf('IMG')) : Promise.reject(hostAnswered(410)),
    );

    for (let i = 0; i < 2; i++) {
      expect((await failureOf(download())).message).toContain('MEDIA_DOWNLOAD_TIMEOUT_MS');
    }
    const refused = await failureOf(download());
    expect(refused).toBeInstanceOf(EngineTransportError);
    expect(refused.message).toContain('has not answered earlier requests');
    expect(updateMediaMessage).toHaveBeenCalledTimes(2);

    // Three of the five are left to the messages that arrive.
    await receive('LIVE1', 'LIVE2', 'LIVE3', 'LIVE4');
    expect(updateMediaMessage).toHaveBeenCalledTimes(5);

    // Those can take all five, and then a file asked for gets none.
    answer(2);
    await receive('LIVE5', 'LIVE6');
    expect(updateMediaMessage).toHaveBeenCalledTimes(7);
    expect((await failureOf(download())).message).toContain('has not answered earlier requests');

    answer(1);
    updateMediaMessage.mockImplementation(m => Promise.resolve({ ...m, message: image(NEW) }));
    await expect(download()).resolves.toMatchObject({ data: Buffer.from('IMG').toString('base64') });
  });

  // A live message waits for a slot, so requests in the slots would hold it up.
  it.each([
    ['the session', '0', 1],
    ['the process', '1', 4],
  ])(
    'leaves the live messages every slot of %s, and waits for its own turn within its deadline',
    async (_whose, ceiling, slots) => {
      process.env.INBOUND_MEDIA_GLOBAL_CONCURRENCY = ceiling;
      process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '100';
      jest.useFakeTimers();
      const { messaging, events, downloadMediaMessage } = wire([stored('PHOTO'), stored('OLDER')], slots);
      const asked: unknown[] = [];
      downloadMediaMessage.mockImplementation(({ key }: WAMessage) => {
        asked.push(key.id);
        return key.id === 'LIVE' ? Promise.resolve(streamOf('IMG')) : new Promise(() => undefined);
      });
      const refused: HttpException[] = [];
      for (const id of ['PHOTO', 'OLDER']) {
        const media = await messaging.findMessageMedia(CHAT, id);
        void failureOf(media.download()).then(error => refused.push(error));
      }

      const { media } = await events.mapMessage(stored('LIVE'), 'imageMessage');
      expect(media).toMatchObject({ data: Buffer.from('IMG').toString('base64') });
      expect(refused).toEqual([]);

      await jest.advanceTimersByTimeAsync(100);
      expect(refused.map(error => error.message)).toEqual([
        expect.stringContaining('MEDIA_DOWNLOAD_TIMEOUT_MS'),
        expect.stringContaining('MEDIA_DOWNLOAD_TIMEOUT_MS'),
      ]);
      expect(asked).toEqual(['PHOTO', 'LIVE']);
    },
  );

  it.each([
    ['stops before the download', 'before', 'stop'],
    ['stops during the download', 'during', 'stop'],
    ['reconnects during the download', 'during', 'reconnect'],
  ] as const)('answers 409 when the session %s', async (_when, moment, what) => {
    const w = await found();
    w.downloadMediaMessage.mockImplementation(() => {
      w[what]();
      return Promise.reject(new Error('Connection Closed'));
    });
    if (moment === 'before') w[what]();

    expect(await failureOf(w.download())).toBeInstanceOf(EngineNotReadyError);
    expect(w.downloadMediaMessage).toHaveBeenCalledTimes(moment === 'before' ? 0 : 1);
  });
});
