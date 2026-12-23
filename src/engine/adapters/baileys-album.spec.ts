import type { WASocket } from '@whiskeysockets/baileys';
import { BadRequestException } from '@nestjs/common';
import { waitUntil } from '../../../test/helpers/wait-until';
import * as loadRemoteMedia from '../../common/media/load-remote-media';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { createLogger } from '../../common/services/logger.service';
import type { AlbumProgress, MediaInput, MessageResult } from '../interfaces/whatsapp-engine.interface';
import { BaileysMessaging, type BaileysMessagingHost } from './baileys-messaging';

/**
 * A photo album is a header announcing how many photos follow, then each photo carrying the header's key as its
 * parent. Every photo is fetched and checked before the header goes out, so a bad item sends nothing, and each
 * send takes the same path as any other, so ephemeral timers, the resolved recipient, the retry store and the
 * own-send echo hold for every photo. The header carries no content, so it is neither announced nor previewed,
 * as a received one is not.
 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** A readable PNG padded to `size` bytes: the image decoder reads only the header. */
const pngOfSize = (size: number): string => Buffer.concat([PNG, Buffer.alloc(size - PNG.length)]).toString('base64');

const CHAT = '628111@c.us';
const photo = (over: Partial<MediaInput> = {}): MediaInput => ({ data: PNG, mimetype: 'image/png', ...over });

class User {
  id = '';
  withId(id: string): this {
    this.id = id;
    return this;
  }
}
class Query {
  users: User[] = [];
  withLIDProtocol(): this {
    return this;
  }
  withContext(): this {
    return this;
  }
  withUser(user: User): this {
    this.users.push(user);
    return this;
  }
}

/** The few library functions the send path reads, on messages shaped as the fake socket builds them. */
const lib = {
  normalizeMessageContent: (message: unknown) => message,
  getContentType: (message: Record<string, unknown> | undefined) =>
    Object.keys(message ?? {}).find(key => key !== 'messageContextInfo'),
  USyncQuery: Query,
  USyncUser: User,
};

type Content = { album?: unknown; image?: Buffer; caption?: string; mentions?: string[]; albumParentKey?: unknown };

function setup(over: { ephemeral?: number; registeredAs?: string; lid?: string } = {}) {
  const log: string[] = [];
  let photos = 0;
  const sendOptions: Array<Record<string, unknown> | undefined> = [];
  const sock = {
    onWhatsApp: jest.fn((jid: string) => Promise.resolve([{ jid: over.registeredAs ?? jid, exists: true }])),
    sendMessage: jest.fn((jid: string, content: Content, options?: Record<string, unknown>) => {
      sendOptions.push(options);
      const header = content.album !== undefined;
      const id = header ? 'HEADER' : `PHOTO-${++photos}`;
      log.push(header ? 'send:header' : `send:${id}`);
      const message = header
        ? { albumMessage: content.album }
        : { imageMessage: { caption: content.caption }, messageContextInfo: {} };
      return Promise.resolve({ key: { id, remoteJid: jid, fromMe: true }, message, messageTimestamp: 1_700_000_000 });
    }),
    waUploadToServer: jest.fn(),
    // Like Baileys' own mapping, it knows a LID only for the number WhatsApp holds the contact under.
    signalRepository: {
      lidMapping: {
        getLIDForPN: jest.fn((pn: string) =>
          Promise.resolve(pn === (over.registeredAs ?? pn) ? (over.lid ?? null) : null),
        ),
      },
    },
    executeUSyncQuery: jest.fn((query: Query) =>
      Promise.resolve({ list: query.users.map(({ id }) => ({ id, lid: over.lid })) }),
    ),
  };
  const echo = jest.fn();
  const host = {
    ensureReady: jest.fn(),
    sessionProxyUrl: () => undefined,
    getSocket: () => sock as unknown as WASocket,
    getSocketOrNull: () => sock as unknown as WASocket,
    logger: createLogger('baileys-album.spec'),
    toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
    toEngineJid: (jid: string) => jid.replace('@c.us', '@s.whatsapp.net'),
    normalizedSelfJid: () => '628177@s.whatsapp.net',
    getEphemeralExpiration: () => over.ephemeral,
    toUnixSeconds: () => 1_700_000_000,
    loadLib: () => Promise.resolve(lib as never),
    putStoredMessage: jest.fn(() => undefined),
    recordMessage: jest.fn(),
    rememberOwnSend: jest.fn(),
    recordLidMapping: jest.fn(),
    findPersistedLidPhone: jest.fn(() => Promise.resolve(null)),
    getOnMessageCreate: () => echo,
    mapMessage: jest.fn((message: { key: { id: string } }) => Promise.resolve({ id: message.key.id, type: 'image' })),
  };
  const sent: Array<{ index: number; result: MessageResult }> = [];
  const progress: AlbumProgress & { beforeTile: jest.Mock; tileSent: jest.Mock } = {
    beforeTile: jest.fn((index: number, albumId: string) => {
      log.push(`before:${index}:${albumId}`);
      return Promise.resolve();
    }),
    tileSent: jest.fn((index: number, result: MessageResult) => {
      log.push(`sent:${index}:${result.id}`);
      sent.push({ index, result });
      return Promise.resolve();
    }),
  };
  const messaging = new BaileysMessaging(host as unknown as BaileysMessagingHost);
  return { messaging, sock, sendOptions, host, echo, progress, log, sent };
}

const settled = () => new Promise<void>(resolve => setImmediate(resolve));

describe('BaileysMessaging.sendAlbumMessage', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
  });

  it('sends the header, then each photo tied to it, in order', async () => {
    const { messaging, sock, progress, log, sent } = setup();

    await expect(messaging.sendAlbumMessage(CHAT, [photo({ caption: 'first' }), photo()], progress)).resolves.toEqual({
      albumId: 'HEADER',
    });

    const headerKey = { id: 'HEADER', remoteJid: '628111@s.whatsapp.net', fromMe: true };
    expect(sock.sendMessage.mock.calls[0][1]).toEqual({ album: { expectedImageCount: 2, expectedVideoCount: 0 } });
    expect(sock.sendMessage.mock.calls[1][1]).toMatchObject({
      image: PNG,
      mimetype: 'image/png',
      caption: 'first',
      albumParentKey: headerKey,
    });
    expect(sock.sendMessage.mock.calls[2][1]).toMatchObject({ image: PNG, albumParentKey: headerKey });
    expect(log).toEqual([
      'send:header',
      'before:0:HEADER',
      'send:PHOTO-1',
      'sent:0:PHOTO-1',
      'before:1:HEADER',
      'send:PHOTO-2',
      'sent:1:PHOTO-2',
    ]);
    expect(sent.map(({ result }) => result.timestamp)).toEqual([1_700_000_000, 1_700_000_000]);
  });

  it('fetches every photo before the header, so one bad item sends nothing', async () => {
    const { messaging, sock, progress } = setup();
    jest
      .spyOn(loadRemoteMedia, 'loadRemoteMediaBuffer')
      .mockResolvedValueOnce({ data: PNG, mimetype: 'image/png' })
      .mockRejectedValueOnce(new BadRequestException('Media fetch failed with status 404'));

    await expect(
      messaging.sendAlbumMessage(
        CHAT,
        [photo({ data: 'https://example.com/1.png' }), photo({ data: 'https://example.com/2.png' })],
        progress,
      ),
    ).rejects.toThrow('Media fetch failed with status 404');
    expect(sock.sendMessage).not.toHaveBeenCalled();
    expect(progress.beforeTile).not.toHaveBeenCalled();
  });

  it('refuses a file that is not an image type before anything goes out', async () => {
    const { messaging, sock, progress } = setup();

    await expect(
      messaging.sendAlbumMessage(CHAT, [photo(), photo({ mimetype: 'application/pdf' })], progress),
    ).rejects.toMatchObject({ status: 400 });
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses a picture the image decoder cannot read before anything goes out', async () => {
    const { messaging, sock, progress } = setup();

    await expect(
      messaging.sendAlbumMessage(CHAT, [photo(), photo({ data: Buffer.from('not a picture') })], progress),
    ).rejects.toMatchObject({ status: 400 });
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });

  it('holds each photo to the media cap and all of them to twice it', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1000';
    const base64 = (size: number) => photo({ data: pngOfSize(size) });

    const over = setup();
    await expect(
      over.messaging.sendAlbumMessage(CHAT, [base64(700), base64(700), base64(700)], over.progress),
    ).rejects.toMatchObject({ status: 413, message: expect.stringContaining('2000') as string });
    expect(over.sock.sendMessage).not.toHaveBeenCalled();

    const single = setup();
    await expect(
      single.messaging.sendAlbumMessage(CHAT, [base64(100), base64(1001)], single.progress),
    ).rejects.toMatchObject({ status: 413 });
    expect(single.sock.sendMessage).not.toHaveBeenCalled();

    const fits = setup();
    await fits.messaging.sendAlbumMessage(CHAT, [base64(1000), base64(1000)], fits.progress);
    expect(fits.sock.sendMessage).toHaveBeenCalledTimes(3);
  });

  it('asks each fetch for no more than what the album has left', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1000';
    const { messaging, progress } = setup();
    const fetch = jest
      .spyOn(loadRemoteMedia, 'loadRemoteMediaBuffer')
      .mockImplementation(() =>
        Promise.resolve({ data: Buffer.from(pngOfSize(800), 'base64'), mimetype: 'image/png' }),
      );

    await expect(
      messaging.sendAlbumMessage(
        CHAT,
        [1, 2, 3].map(n => photo({ data: `https://example.com/${n}.png` })),
        progress,
      ),
    ).rejects.toMatchObject({ status: 413 });
    expect(fetch.mock.calls.map(call => call[2]?.maxBytes)).toEqual([1000, 1000, 400]);
  });

  it('announces each photo with its album id and index, and neither announces nor previews the header', async () => {
    const { messaging, host, echo, progress } = setup();

    await messaging.sendAlbumMessage(CHAT, [photo(), photo()], progress);
    await settled();

    expect(echo.mock.calls.map(call => (call as [{ id: string; album?: unknown }])[0])).toEqual([
      { id: 'PHOTO-1', type: 'image', album: { id: 'HEADER', index: 0 } },
      { id: 'PHOTO-2', type: 'image', album: { id: 'HEADER', index: 1 } },
    ]);
    expect(host.recordMessage.mock.calls.map(call => (call as [{ key: { id: string } }])[0].key.id)).toEqual([
      'PHOTO-1',
      'PHOTO-2',
    ]);
  });

  it('stores the header and every photo for retries, and remembers each as its own send', async () => {
    const { messaging, host, progress } = setup();

    await messaging.sendAlbumMessage(CHAT, [photo(), photo()], progress);

    const stored = host.putStoredMessage.mock.calls.map(call => (call as unknown as [{ key: { id: string } }])[0]);
    expect(stored.map(message => message.key.id)).toEqual(['HEADER', 'PHOTO-1', 'PHOTO-2']);
    expect(host.rememberOwnSend.mock.calls.map(call => (call as [string])[0])).toEqual([
      'HEADER',
      'PHOTO-1',
      'PHOTO-2',
    ]);
  });

  it("gives a disappearing chat's timer to the header and every photo", async () => {
    const { messaging, sendOptions, progress } = setup({ ephemeral: 86400 });

    await messaging.sendAlbumMessage(CHAT, [photo(), photo()], progress);

    expect(sendOptions.map(options => options?.ephemeralExpiration)).toEqual([86400, 86400, 86400]);
  });

  it('reports a renamed recipient on every photo, and asks about its LID once', async () => {
    const { messaging, sock, progress, sent } = setup({
      registeredAs: '5511999@s.whatsapp.net',
      lid: '999000@lid',
    });

    await messaging.sendAlbumMessage('551199@c.us', [photo(), photo()], progress);

    expect(sent.map(({ result }) => result.resolvedChatId)).toEqual(['5511999@c.us', '5511999@c.us']);
    await waitUntil(() => sock.executeUSyncQuery.mock.calls.length > 0, 1000);
    await settled();
    expect(sock.executeUSyncQuery).toHaveBeenCalledTimes(1);
  });

  // The album key names the header's chat, so a photo sent to another form of it would not join the album.
  it.each([
    ['learns the LID', null, '999000@lid', '628111@s.whatsapp.net'],
    ['forgets the LID', '999000@lid', null, '999000@lid'],
  ])(
    'sends every photo where the header went, even when the mapping %s mid-album',
    async (_label, atHeader, afterwards, destination) => {
      const { messaging, sock, progress } = setup();
      sock.signalRepository.lidMapping.getLIDForPN.mockResolvedValueOnce(atHeader).mockResolvedValue(afterwards);

      await messaging.sendAlbumMessage(CHAT, [photo(), photo()], progress);

      expect(sock.sendMessage.mock.calls.map(call => call[0])).toEqual([destination, destination, destination]);
    },
  );

  it("keeps a photo's mentions, as a single image send does", async () => {
    const { messaging, sock, progress } = setup();

    await messaging.sendAlbumMessage(
      CHAT,
      [photo({ caption: '@628222', mentions: ['628222@c.us'] }), photo()],
      progress,
    );

    expect(sock.sendMessage.mock.calls[1][1]).toMatchObject({ mentions: ['628222@s.whatsapp.net'] });
    expect(sock.sendMessage.mock.calls[2][1]).not.toHaveProperty('mentions');
  });

  it('stops at the first photo that fails to go out', async () => {
    const { messaging, sock, progress } = setup();
    const send = sock.sendMessage.getMockImplementation()!;
    sock.sendMessage.mockImplementation((jid, content, options) =>
      content.image !== undefined && sock.sendMessage.mock.calls.length === 3
        ? Promise.reject(new Error('socket write failed'))
        : send(jid, content, options),
    );

    await expect(messaging.sendAlbumMessage(CHAT, [photo(), photo(), photo()], progress)).rejects.toThrow(
      'socket write failed',
    );
    expect(progress.tileSent.mock.calls.map(call => (call as [number])[0])).toEqual([0]);
    expect(progress.beforeTile).toHaveBeenCalledTimes(2);
    expect(sock.sendMessage).toHaveBeenCalledTimes(3);
  });

  it('sends no photo that beforeTile refuses', async () => {
    const { messaging, sock, progress } = setup();
    progress.beforeTile.mockRejectedValueOnce(new Error('row not written'));

    await expect(messaging.sendAlbumMessage(CHAT, [photo(), photo()], progress)).rejects.toThrow('row not written');
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('fails without sending a photo when WhatsApp returns no header to tie it to', async () => {
    const { messaging, sock, progress } = setup();
    sock.sendMessage.mockResolvedValueOnce(undefined as never);

    await expect(messaging.sendAlbumMessage(CHAT, [photo(), photo()], progress)).rejects.toThrow(/album header/);
    expect(sock.sendMessage).toHaveBeenCalledTimes(1);
    expect(progress.beforeTile).not.toHaveBeenCalled();
  });
});

describe('BaileysMessaging album destinations', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['120363000000000000@newsletter', 'status@broadcast', '628111-1500000000@broadcast'])(
    'refuses %s before anything is fetched or sent',
    async chatId => {
      const loader = jest.spyOn(loadRemoteMedia, 'loadRemoteMediaBuffer');
      const { messaging, sock, progress } = setup();

      const error: unknown = await messaging
        .sendAlbumMessage(chatId, [photo({ data: 'https://example.com/a.jpg' }), photo()], progress)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(error)).toBe(true);
      expect(loader).not.toHaveBeenCalled();
      expect(sock.sendMessage).not.toHaveBeenCalled();
    },
  );

  it.each([CHAT, '120363000000000000@g.us', '999000@lid'])('sends an album to %s', async chatId => {
    const { messaging, sock, progress } = setup();

    await expect(messaging.sendAlbumMessage(chatId, [photo(), photo()], progress)).resolves.toEqual({
      albumId: 'HEADER',
    });

    expect(sock.sendMessage).toHaveBeenCalledTimes(3);
  });
});

// The sent header is stored so that a recipient that could not decrypt it can ask for it again. It holds no content,
// so, as for a received header, which is never stored, it is no message the API can act on.
describe('BaileysMessaging acting on a stored album header', () => {
  const header = {
    key: { id: 'HEADER', remoteJid: '628111@s.whatsapp.net', fromMe: true },
    message: { albumMessage: { expectedImageCount: 2, expectedVideoCount: 0 } },
  };
  const withStoredHeader = () => {
    const rig = setup();
    Object.assign(rig.host, {
      getStoredMessage: jest.fn(() => Promise.resolve(structuredClone(header))),
      wasDeletedForEveryone: () => false,
      pendingEditOf: () => undefined,
      recordMessageEdit: jest.fn(),
      markDeletedForEveryone: jest.fn(),
      updateStoredMessage: jest.fn(() => Promise.resolve()),
      loadLib: () => Promise.resolve({ ...lib, proto: { PinInChat: { Type: { PIN_FOR_ALL: 1 } } } } as never),
    });
    Object.assign(rig.sock, { star: jest.fn(() => Promise.resolve()), chatModify: jest.fn(() => Promise.resolve()) });
    return rig;
  };

  it.each<[string, (messaging: BaileysMessaging) => Promise<unknown>]>([
    ['forward', messaging => messaging.forwardMessage(CHAT, '628222@c.us', 'HEADER')],
    ['delete', messaging => messaging.deleteMessage(CHAT, 'HEADER')],
    ['reaction', messaging => messaging.reactToMessage(CHAT, 'HEADER', '+1')],
    ['pin', messaging => messaging.pinMessage(CHAT, 'HEADER', 86400)],
    ['star', messaging => messaging.starMessage(CHAT, 'HEADER', true)],
    ['quoted photo', messaging => messaging.sendImageMessage(CHAT, photo({ quotedMessageId: 'HEADER' }))],
  ])('answers a %s of the header not found, and sends nothing', async (_label, act) => {
    const { messaging, sock } = withStoredHeader();

    const error: unknown = await act(messaging).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MessageNotFoundError);
    expect(provesNothingSent(error)).toBe(true);
    expect(sock.sendMessage).not.toHaveBeenCalled();
  });
});
