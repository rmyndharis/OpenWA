import { EventEmitter } from 'events';
import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';
import { __resetGlobalInboundMediaGate } from './inbound-media-cap';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { WwebjsLifecycle } from './wwebjs-lifecycle';
import { downloadMediaInPage, type PageMediaUnavailable } from './wwebjs-messaging';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import type { LidMappingStore } from '../identity/lid-mapping-store.service';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { MessageMediaGoneError } from '../../common/errors/message-media-gone.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';

/**
 * One message, asked for by its id, for its file. The lookup reads everything WhatsApp Web holds (Client.getMessageById),
 * not the window the writes search, as older messages are the point of it. Runs over the real adapter: only the client
 * and the page's answer to the download are stood in for.
 */
const OWN = '628000000001@c.us';
const CHAT = '628111111111@c.us';
const LID = '99887766554433@lid';
const GROUP = '120363000000000001@g.us';
const CHANNEL = '120363000000000009@newsletter';
const IN = `false_${CHAT}_3EB0OLD`;
const FILE = { mimetype: 'image/jpeg', filename: 'a.jpg', data: 'QUJD', sizeBytes: 3 };

type Page = { evaluate: jest.Mock } & EventEmitter;

function photo(id: string, page: Page, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: { _serialized: id },
    client: { pupPage: page },
    type: 'image',
    hasMedia: true,
    fromMe: false,
    from: CHAT,
    to: OWN,
    body: 'a caption',
    timestamp: 1_700_000_000,
    ack: 1,
    getContact: jest.fn().mockResolvedValue({ name: 'Ann', pushname: 'Ann' }),
    _data: { mimetype: 'image/jpeg', size: 3 },
    ...fields,
  };
}

function wire(lidMappingStore?: Partial<LidMappingStore>) {
  const adapter = new WhatsAppWebJsAdapter({
    sessionId: 's1',
    sessionDataPath: './data/sessions',
    ...(lidMappingStore ? { lidMappingStore: lidMappingStore as LidMappingStore } : {}),
  });
  const page: Page = Object.assign(new EventEmitter(), { evaluate: jest.fn().mockResolvedValue(FILE) });
  const held: Record<string, unknown> = {};
  const client = Object.assign(new EventEmitter(), {
    info: { wid: { _serialized: OWN, user: '628000000001' } },
    pupBrowser: new EventEmitter(),
    pupPage: page,
    getMessageById: jest.fn((id: string) => Promise.resolve(held[id])),
    getChatById: jest.fn((id: string) => Promise.resolve({ id: { _serialized: id }, fetchMessages: jest.fn() })),
  });
  (adapter as unknown as { client: unknown }).client = client;
  (adapter as unknown as { callbacks: unknown }).callbacks = {};
  const setStatus = (status: EngineStatus): void => {
    (adapter as unknown as { status: EngineStatus }).status = status;
  };
  setStatus(EngineStatus.READY);
  const lifecycle = (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle;
  lifecycle.attachPuppeteerLifecycleListeners();
  const navigate = (): void => void page.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
  const hold = (id: string, fields?: Record<string, unknown>) => (held[id] = photo(id, page, fields));
  return { adapter, client, page, held, hold, setStatus, navigate, lifecycle };
}

/**
 * The modules of WhatsApp Web that the download reads in the page, and a page that runs it. `served`: what the server
 * has, by address, or how a download from there fails. `inMemory`: what the page still holds, by hash. Answers the
 * addresses asked for, in their order.
 */
function inPage(
  w: ReturnType<typeof wire>,
  messages: Record<string, object>,
  served: Record<string, string | Error>,
  inMemory: Record<string, Blob> = {},
): string[] {
  const asked: string[] = [];
  // It asks for a static address alone where it is given one.
  const downloadAndMaybeDecrypt = ({ directPath, staticUrl }: { directPath: string; staticUrl?: string }) => {
    asked.push(staticUrl ?? directPath);
    const file = served[staticUrl ?? directPath] ?? Object.assign(new Error('gone'), { status: 404 });
    return file instanceof Error ? Promise.reject(file) : Promise.resolve(Uint8Array.from(Buffer.from(file)).buffer);
  };
  const modules: Record<string, unknown> = {
    WAWebCollections: { Msg: { get: (id: string) => messages[id], getMessagesById: () => Promise.resolve({}) } },
    WAWebDownloadManager: { downloadManager: { downloadAndMaybeDecrypt } },
    WAWebMediaInMemoryBlobCache: { InMemoryMediaBlobCache: { get: (hash: string) => inMemory[hash] } },
  };
  (globalThis as { window?: unknown }).window = {
    require: (name: string) => modules[name],
    WWebJS: {
      arrayBufferToBase64Async: (bytes: ArrayBuffer) => Promise.resolve(Buffer.from(bytes).toString('base64')),
    },
  };
  w.page.evaluate.mockImplementation((run: (args: unknown) => unknown, args: unknown) => run(args));
  return asked;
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
  jest.restoreAllMocks();
  delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
  delete process.env.MEDIA_DOWNLOAD_TIMEOUT_MS;
  delete process.env.INBOUND_MEDIA_CONCURRENCY;
  delete process.env.INBOUND_MEDIA_GLOBAL_CONCURRENCY;
  __resetGlobalInboundMediaGate();
  delete (globalThis as { window?: unknown }).window;
});

describe('finding one message for its file on whatsapp-web.js', () => {
  it('finds it by its id alone, described as a live message and with nothing downloaded', async () => {
    const { adapter, client, page, hold } = wire();
    hold(IN);

    const { message } = await adapter.findMessageMedia(CHAT, IN);

    expect(message).toMatchObject({
      id: IN,
      chatId: CHAT,
      from: CHAT,
      to: OWN,
      fromMe: false,
      type: 'image',
      body: 'a caption',
      timestamp: 1_700_000_000,
      contact: { name: 'Ann' },
      media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 3 },
    });
    expect(message.media).not.toHaveProperty('data');
    expect(message.deliveryStatus).toBeUndefined();
    expect(client.getChatById).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it('files an own message in the chat it went to, with how far it got', async () => {
    const { adapter, hold } = wire();
    const id = `true_${GROUP}_3EB0OWN_${OWN}`;
    hold(id, { fromMe: true, from: OWN, to: GROUP, author: OWN, ack: 3 });

    const { message } = await adapter.findMessageMedia(GROUP, id);

    expect(message).toMatchObject({ chatId: GROUP, isGroup: true, fromMe: true, deliveryStatus: 'read' });
  });

  it('flags an own message the AI agent of the account wrote, by the contact it went to', async () => {
    const { adapter, client, hold } = wire();
    const id = `true_${CHAT}_3EB0OWN`;
    hold(id, { fromMe: true, from: OWN, to: CHAT, _data: { mimetype: 'image/jpeg', size: 3, bizBotType: 'biz_1p' } });
    const getContactById = jest.fn().mockResolvedValue({ isBusiness: false });
    Object.assign(client, { getContactById });

    expect((await adapter.findMessageMedia(CHAT, id)).message.isAiGenerated).toBe(true);
    expect(getContactById.mock.calls).toEqual([[CHAT]]);

    getContactById.mockResolvedValue({ isBusiness: true, businessProfile: { automatedType: '1p_partial' } });
    expect((await adapter.findMessageMedia(CHAT, id)).message).not.toHaveProperty('isAiGenerated');
  });

  it.each([
    ['one deleted for everyone', { type: 'revoked', hasMedia: false }, MessageNotFoundError],
    ['one of another chat', { from: GROUP }, MessageNotFoundError],
    ['one with no file', { type: 'chat', hasMedia: false }, BadRequestException],
  ])('refuses %s', async (_what, fields, refusal) => {
    const { adapter, page, hold } = wire();
    hold(IN, fields);

    await expect(adapter.findMessageMedia(CHAT, IN)).rejects.toBeInstanceOf(refusal);
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it('answers 404 with no page call for an id no message has', async () => {
    const { adapter, client } = wire();

    await expect(adapter.findMessageMedia(CHAT, '3EB0OLD')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(client.getMessageById).not.toHaveBeenCalled();
  });

  it('answers the retryable 409, not a 404, for a message a page that just reloaded does not hold', async () => {
    const { adapter, client, navigate } = wire();
    client.getMessageById.mockImplementation(() => {
      navigate();
      return Promise.resolve(undefined);
    });

    await expect(adapter.findMessageMedia(CHAT, IN)).rejects.toBeInstanceOf(EnginePageReloadingError);
  });

  // WhatsApp moves a person's chat to the lid, and a message stored before that is named by the phone number.
  it('finds a message by the id its chat gives it now, when its own names the chat as it was', async () => {
    const { adapter, client, hold } = wire();
    client.getChatById.mockResolvedValue({ id: { _serialized: LID }, fetchMessages: jest.fn() });
    hold(`false_${LID}_3EB0OLD`, { from: LID });

    const { message } = await adapter.findMessageMedia(CHAT, IN);

    expect(message).toMatchObject({ id: `false_${LID}_3EB0OLD`, chatId: LID });
  });

  // The move renames the key of every message the chat holds, and leaves `from` and `to` as they were.
  describe('sent before WhatsApp moved the chat to the lid', () => {
    const OTHER_LID = '11223344556677@lid';
    const received = (lid: string) => ({ id: `false_${lid}_3EB0OLD`, fields: { from: CHAT, to: OWN } });
    const own = (lid: string) => ({ id: `true_${lid}_3EB0OLD`, fields: { fromMe: true, from: OWN, to: CHAT } });
    const holding = (message: { id: string; fields: Record<string, unknown> }, lid: string) => {
      const w = wire();
      w.client.getChatById.mockResolvedValue({ id: { _serialized: LID }, fetchMessages: jest.fn() });
      w.hold(message.id, { ...message.fields, id: { _serialized: message.id, remote: lid } });
      return w;
    };

    it.each([
      ['a received one by the lid', received, LID],
      ['a received one by the phone number', received, CHAT],
      ['an own one by the lid', own, LID],
      ['an own one by the phone number', own, CHAT],
    ])('finds %s, in the chat its key names', async (_what, sent, asked) => {
      const message = sent(LID);
      const { adapter } = holding(message, LID);

      const found = await adapter.findMessageMedia(asked, message.id);

      expect(found.message).toMatchObject({ id: message.id, chatId: LID, kind: 'individual', ...message.fields });
    });

    it('refuses one asked for by the lid of another chat', async () => {
      const message = received(OTHER_LID);
      const { adapter } = holding(message, OTHER_LID);

      await expect(adapter.findMessageMedia(LID, message.id)).rejects.toBeInstanceOf(MessageNotFoundError);
    });

    // Where earlier versions stored it. The number can be another contact's by now, so nothing is learned from it.
    it.each<[string, { id: { _serialized: string } } | undefined]>([
      ['no chat', undefined],
      ['the chat of another contact', { id: { _serialized: LID } }],
    ])('finds one by the number it came from when WhatsApp Web opens %s for that', async (_what, opened) => {
      const remember = jest.fn().mockResolvedValue(true);
      const w = wire({ findPhoneForLid: () => Promise.resolve(null), remember });
      w.client.getChatById.mockResolvedValue(opened as never);
      const { id, fields } = received(OTHER_LID);
      w.hold(id, { ...fields, id: { _serialized: id, remote: OTHER_LID } });

      expect((await w.adapter.findMessageMedia(CHAT, id)).message).toMatchObject({ id, chatId: OTHER_LID });
      expect(remember).not.toHaveBeenCalled();
    });

    // The row is read by the number only once that is known for the lid, and WhatsApp can refuse to open the chat.
    describe('while WhatsApp refuses to open the chat', () => {
      const refusal = new Error('rate-overlimit 429');
      const refused = (reported: string | null) => {
        const w = wire({ findPhoneForLid: () => Promise.resolve(reported), remember: jest.fn() });
        w.client.getChatById.mockRejectedValue(refusal);
        const { id, fields } = received(LID);
        w.hold(id, { ...fields, id: { _serialized: id, remote: LID } });
        return w.adapter.findMessageMedia(CHAT, id);
      };

      it('finds one by the number it came from, when that is known for the lid', async () => {
        expect((await refused('628111111111')).message).toMatchObject({ chatId: LID });
      });

      it('passes the refusal on when no number is known for the lid', async () => {
        await expect(refused(null)).rejects.toBe(refusal);
      });
    });
  });

  it('finds a post the account made in a channel on its phone in the chat with itself, where it was stored', async () => {
    const { adapter, hold } = wire();
    const id = `true_${CHANNEL}_3EB0POST`;
    hold(id, { fromMe: true, from: CHANNEL, to: OWN, id: { _serialized: id, remote: CHANNEL } });

    expect((await adapter.findMessageMedia(OWN, id)).message).toMatchObject({ id, chatId: CHANNEL });
  });

  // The status feed is the end of a status, whoever posted it.
  it('refuses a status asked for by the chat of its author, or by the chat of the account with itself', async () => {
    const { adapter, hold } = wire();
    const seen = `false_status@broadcast_3EB0SEEN_${CHAT}`;
    const posted = `true_status@broadcast_3EB0POSTED_${OWN}`;
    hold(seen, { from: 'status@broadcast', author: CHAT, id: { _serialized: seen, remote: 'status@broadcast' } });
    hold(posted, {
      fromMe: true,
      from: OWN,
      to: 'status@broadcast',
      id: { _serialized: posted, remote: 'status@broadcast' },
    });

    await expect(adapter.findMessageMedia(CHAT, seen)).rejects.toBeInstanceOf(MessageNotFoundError);
    await expect(adapter.findMessageMedia(OWN, posted)).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  describe('in a chat named by phone number that WhatsApp Web keeps under the lid', () => {
    const asked = async (reported: string | null) => {
      const order: string[] = [];
      const remember = jest.fn<Promise<boolean>, Parameters<LidMappingStore['remember']>>(() => {
        order.push('stored');
        return Promise.resolve(true);
      });
      const w = wire({ findPhoneForLid: () => Promise.resolve(reported), remember });
      w.client.getChatById.mockResolvedValue({ id: { _serialized: LID }, fetchMessages: jest.fn() });
      w.hold(`false_${LID}_3EB0A`, { from: LID });
      const { message } = await w.adapter.findMessageMedia(CHAT, `false_${LID}_3EB0A`);
      order.push('answered');
      return { message, remember, order };
    };

    it('keeps the pair before it answers, so that a row under the lid is read by the number', async () => {
      const { message, remember, order } = await asked(null);

      expect(message.chatId).toBe(LID);
      expect(remember).toHaveBeenCalledWith('99887766554433', '628111111111', 's1');
      expect(order).toEqual(['stored', 'answered']);
    });

    it('leaves a pair WhatsApp reported with another number as it is', async () => {
      const { remember } = await asked('628999999999');

      expect(remember).not.toHaveBeenCalled();
    });
  });
});

describe('downloading the file of a message found on whatsapp-web.js', () => {
  const found = async (fields?: Record<string, unknown>, id = IN, chat = CHAT) => {
    const w = wire();
    w.hold(id, fields);
    const media = await w.adapter.findMessageMedia(chat, id);
    return { ...w, download: () => media.download() };
  };
  const gaveUp = (exit: Partial<PageMediaUnavailable>) => ({ unavailable: 'not_found', elapsedMs: 5, ...exit });

  it('hands over the file the page downloaded', async () => {
    const { download, page } = await found();

    await expect(download()).resolves.toEqual({ mimetype: 'image/jpeg', filename: 'a.jpg', data: 'QUJD' });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it('refuses a file over the cap, by the size its sender declared or by the one the page measured', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '10';
    const declared = await found({ _data: { mimetype: 'image/jpeg', size: 11 } });
    const refusal = await failureOf(declared.download());
    expect(refusal).toBeInstanceOf(PayloadTooLargeException);
    expect(refusal.message).toContain('MEDIA_DOWNLOAD_MAX_BYTES (10 bytes)');
    expect(declared.page.evaluate).not.toHaveBeenCalled();

    const measured = await found();
    measured.page.evaluate.mockResolvedValue({ ...FILE, data: '', sizeBytes: 11 });
    expect(await failureOf(measured.download())).toBeInstanceOf(PayloadTooLargeException);
  });

  it.each([
    ['the phone answered that it has no copy', { stageAtEntry: 'NEED_POKE', stageAfterResolve: 'ERROR_MISSING' }],
    ['it had answered so before', { stageAtEntry: 'ERROR_MISSING', resolveSkipped: 'busy' as const }],
  ])('says the file is gone when %s', async (_when, exit) => {
    const { download, page } = await found();
    page.evaluate.mockResolvedValue(gaveUp(exit));

    const error = await failureOf(download());

    expect(error).toBeInstanceOf(MessageMediaGoneError);
    expect(error.getResponse()).toMatchObject({ statusCode: 404, code: 'MEDIA_GONE' });
  });

  // The server's 404 says only that the address expired, and the phone may still have the file.
  it.each([
    ['nobody was asked, as the page was busy', gaveUp({ stageAtEntry: 'NEED_POKE', resolveSkipped: 'busy' })],
    ['the phone did not answer', gaveUp({ stageAtEntry: 'INIT', stageAfterResolve: 'NEED_POKE' })],
    ['the phone is still uploading it', gaveUp({ unavailable: 'reuploading', stageAtEntry: 'REUPLOADING' })],
  ])('asks for another try when %s', async (_when, exit) => {
    const { download, page } = await found();
    page.evaluate.mockResolvedValue(exit);

    const error = await failureOf(download());

    expect(error).toBeInstanceOf(EngineTransportError);
    expect(error.message).toContain('has not uploaded the file');
  });

  // WhatsApp Web leaves the stage at `RESOLVED` when it drops the file from its memory.
  describe('whose address expired while WhatsApp Web took it for resolved', () => {
    type InPage = { directPath: string; mediaData: { mediaStage: string }; downloadMedia: jest.Mock };
    const resolved = (step: (message: InPage) => void, fields: object = {}): InPage => {
      const message: InPage & Record<string, unknown> = {
        type: 'image',
        mimetype: 'image/jpeg',
        directPath: '/expired',
        mediaData: { mediaStage: 'RESOLVED' },
        mediaObject: { filehash: 'HASH' },
        downloadMedia: jest.fn(() => Promise.resolve(step(message))),
        ...fields,
      };
      return message;
    };

    it('is uploaded again by the phone', async () => {
      const { download, ...w } = await found();
      const message = resolved(m => (m.directPath = '/again'));
      inPage(w, { [IN]: message }, { '/again': 'ABC' });

      await expect(download()).resolves.toMatchObject({ data: FILE.data });
      expect(message.downloadMedia.mock.calls).toEqual([[{ downloadEvenIfExpensive: true, rmrReason: 1 }]]);
    });

    it('is gone once the phone answered that it has no copy', async () => {
      const { download, ...w } = await found();
      inPage(w, { [IN]: resolved(m => (m.mediaData.mediaStage = 'ERROR_MISSING')) }, {});

      expect(await failureOf(download())).toBeInstanceOf(MessageMediaGoneError);
    });

    // It then asks no phone: the file is in its memory, by its hash or on the message itself.
    it.each<[string, object, Record<string, Blob>]>([
      ['by its hash', {}, { HASH: new Blob(['ABC']) }],
      ['on the message', { mediaObject: { mediaBlob: { forceToBlob: () => new Blob(['ABC']) } } }, {}],
    ])('comes from WhatsApp Web when that still holds it %s', async (_where, fields, inMemory) => {
      const { download, ...w } = await found();
      inPage(w, { [IN]: resolved(() => undefined, fields) }, {}, inMemory);

      await expect(download()).resolves.toMatchObject({ mimetype: 'image/jpeg', data: FILE.data });

      process.env.MEDIA_DOWNLOAD_MAX_BYTES = '2';
      w.hold(IN, { _data: { mimetype: 'image/jpeg', size: 1 } });
      const over = await w.adapter.findMessageMedia(CHAT, IN);
      expect(await failureOf(over.download())).toBeInstanceOf(PayloadTooLargeException);
    });

    it('is not asked for after a failure that says nothing of its address', async () => {
      const { download, ...w } = await found();
      const message = resolved(m => (m.directPath = '/again'));
      inPage(w, { [IN]: message }, { '/expired': new Error('Failed to fetch'), '/again': 'ABC' });

      expect(await failureOf(download())).toBeInstanceOf(EngineTransportError);
      expect(message.downloadMedia).not.toHaveBeenCalled();
    });

    it('is not asked for when it belongs to a message that just arrived', async () => {
      const w = wire();
      const message = resolved(m => (m.directPath = '/again'));
      inPage(w, { [IN]: message }, { '/again': 'ABC' });

      const media = await (
        w.adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<unknown> }
      ).capInboundMediaFor(photo(IN, w.page));

      expect(media).toMatchObject({ omitted: true });
      expect(message.downloadMedia).not.toHaveBeenCalled();
    });
  });

  // WhatsApp Web asks for a static address alone where there is one, also once the phone has uploaded the file again. It
  // files the address of that upload beside the message, whose own fields stay as they were.
  describe('with an address the page filed beside it', () => {
    const FILED = '/filed';
    const having = async (
      fields: { staticUrl?: string; directPath?: string },
      served: Record<string, string | Error>,
    ) => {
      const { download, ...w } = await found();
      const filed: { directPath?: string } = { directPath: FILED };
      const message = {
        type: 'image',
        mimetype: 'image/jpeg',
        encFilehash: 'SEALED',
        mediaData: { mediaStage: 'NEED_POKE' },
        mediaObject: {
          entries: {
            getEntryByEncFilehash: (key: { encFilehash: string }) => (key.encFilehash === 'SEALED' ? filed : undefined),
          },
        },
        downloadMedia: jest.fn(() => Promise.resolve(void (filed.directPath = '/again'))),
        ...fields,
      };
      const asked = inPage(w, { [IN]: message }, served);
      return { download, message, asked };
    };

    // The same file sent twice shares what the page filed, which can be the address of the older message.
    it('is fetched from its own address, whatever the page filed', async () => {
      const { download, asked } = await having({ directPath: '/own' }, { '/own': 'ABC' });

      await expect(download()).resolves.toMatchObject({ data: FILE.data });
      expect(asked).toEqual(['/own']);
    });

    it('is fetched from its own address when its static one is gone, without asking the phone', async () => {
      const { download, message, asked } = await having(
        { staticUrl: '/static', directPath: '/own' },
        { '/own': 'ABC' },
      );

      await expect(download()).resolves.toMatchObject({ data: FILE.data });
      expect(asked).toEqual(['/static', '/own']);
      expect(message.downloadMedia).not.toHaveBeenCalled();
    });

    it('is fetched from where the phone uploaded it when its static address, the only one, is gone', async () => {
      const { download, message, asked } = await having({ staticUrl: '/static' }, { '/again': 'ABC' });

      await expect(download()).resolves.toMatchObject({ data: FILE.data });
      expect(asked).toEqual(['/static', FILED, '/static', '/again']);
      expect(message.downloadMedia).toHaveBeenCalledTimes(1);
    });

    it('is not looked for elsewhere when its static address failed without being gone', async () => {
      const served = { '/static': new Error('Failed to fetch'), '/own': 'ABC' };
      const { download, asked } = await having({ staticUrl: '/static', directPath: '/own' }, served);

      expect(await failureOf(download())).toBeInstanceOf(EngineTransportError);
      expect(new Set(asked)).toEqual(new Set(['/static']));
    });
  });

  it('says the file of a channel post is gone at its first expired address, as no phone can upload it again', async () => {
    const id = `false_${CHANNEL}_3EB0POST`;
    const { download, page } = await found({ from: CHANNEL }, id, CHANNEL);
    page.evaluate.mockResolvedValue(gaveUp({ stageAtEntry: 'NEED_POKE', stageAfterResolve: 'NEED_POKE' }));

    expect(await failureOf(download())).toBeInstanceOf(MessageMediaGoneError);
  });

  it.each([
    ['a message the page no longer holds', 'no_message' as const, MessageNotFoundError],
    ['a message whose file is no file any more', 'no_media_data' as const, BadRequestException],
  ])('keeps the answer of the lookup for %s', async (_what, unavailable, refusal) => {
    const { download, page } = await found();
    page.evaluate.mockResolvedValue(gaveUp({ unavailable }));

    expect(await failureOf(download())).toBeInstanceOf(refusal);
  });

  it('gives the refusal of a message with no file a code of its own, at the lookup and at the download', async () => {
    const refusal = {
      statusCode: 400,
      error: 'Bad Request',
      message: `Message ${IN} has no file`,
      code: 'NO_MEDIA',
    };
    const { adapter, hold } = wire();
    hold(IN, { type: 'chat', hasMedia: false });
    expect((await failureOf(adapter.findMessageMedia(CHAT, IN))).getResponse()).toEqual(refusal);

    const { download, page } = await found();
    page.evaluate.mockResolvedValue(gaveUp({ unavailable: 'no_media_data' }));
    expect((await failureOf(download())).getResponse()).toEqual(refusal);
  });

  it.each([
    ['the page fails to decrypt it', () => Promise.reject(new Error('hmac mismatch (WhatsApp Web 2.3000)'))],
    ['the page answers an empty file', () => Promise.resolve({ ...FILE, data: '', sizeBytes: 0 })],
    ['the page never answers', () => new Promise(() => undefined)],
  ])('answers 503 when %s', async (_when, answer) => {
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '30';
    const { download, page } = await found();
    page.evaluate.mockImplementation(answer);

    const error = await failureOf(download());

    expect(error).toBeInstanceOf(EngineTransportError);
    expect(error.message).toContain('MEDIA_DOWNLOAD_TIMEOUT_MS');
  });

  it.each([
    ['cuts the download short', () => Promise.reject(new Error('Execution context was destroyed'))],
    ['answers that it holds no such message', () => Promise.resolve(gaveUp({ unavailable: 'no_message' }))],
    ['answers that the file is gone', () => Promise.resolve(gaveUp({ stageAfterResolve: 'ERROR_MISSING' }))],
  ])('answers the retryable 409 when the page reloads and %s', async (_what, answer) => {
    const { download, page, navigate, lifecycle } = await found();
    page.evaluate.mockImplementation((asked: unknown) => {
      // The adapter asks the new document for its helpers as the navigation lands.
      if (asked !== downloadMediaInPage) return Promise.resolve(false);
      navigate();
      return answer();
    });

    expect(await failureOf(download())).toBeInstanceOf(EnginePageReloadingError);
    expect(lifecycle.stampedNavigations()).toBe(1);
  });

  it('answers 503 for a page that died, and reports the death', async () => {
    const { adapter, download, page } = await found();
    const reported = jest.spyOn(
      (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle,
      'reportIfPageTransportError',
    );
    const dead = new Error('Protocol error (Runtime.callFunctionOn): Target closed');
    page.evaluate.mockRejectedValue(dead);

    expect(await failureOf(download())).toBeInstanceOf(EngineTransportError);
    expect(reported).toHaveBeenCalledWith(dead, 'findMessageMedia');
  });

  // A live message waits for a slot within its deadline, and goes out without its file when none comes free.
  describe('while live messages arrive', () => {
    const OLDER = `false_${CHAT}_3EB0OLDER`;
    const LIVE = `false_${CHAT}_3EB0LIVE`;
    const live = ({ adapter, page }: ReturnType<typeof wire>): Promise<unknown> =>
      (adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<unknown> }).capInboundMediaFor(
        photo(LIVE, page),
      );
    const request = async ({ adapter, hold }: ReturnType<typeof wire>, id: string) => {
      hold(id);
      return (await adapter.findMessageMedia(CHAT, id)).download();
    };
    const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it.each(['INBOUND_MEDIA_CONCURRENCY', 'INBOUND_MEDIA_GLOBAL_CONCURRENCY'])(
      'leaves them every slot of %s, and waits for its own turn within its deadline',
      async setting => {
        process.env[setting] = '1';
        process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '100';
        const w = wire();
        const asked: string[] = [];
        w.page.evaluate.mockImplementation((_run: unknown, { msgId }: { msgId: string }) => {
          asked.push(msgId);
          return msgId === LIVE ? Promise.resolve(FILE) : new Promise(() => undefined);
        });
        const refused: HttpException[] = [];
        const requests = [IN, OLDER].map(async id => void refused.push(await failureOf(request(w, id))));
        await turn();

        await expect(live(w)).resolves.toMatchObject({ data: FILE.data });
        expect(refused).toEqual([]);

        await Promise.all(requests);
        expect(refused.map(error => error.message)).toEqual([
          expect.stringContaining('MEDIA_DOWNLOAD_TIMEOUT_MS'),
          expect.stringContaining('MEDIA_DOWNLOAD_TIMEOUT_MS'),
        ]);
        expect(asked).toEqual([IN, LIVE]);
      },
    );

    it.each([
      ['after the others of its session', '0', 1, 1],
      ['after those of every session while INBOUND_MEDIA_GLOBAL_CONCURRENCY is set', '4', 2, 1],
      ['beside those of another session while it is not', '0', 2, 2],
    ])('is fetched %s', async (_which, ceiling, count, atOnce) => {
      process.env.INBOUND_MEDIA_GLOBAL_CONCURRENCY = ceiling;
      const sessions = Array.from({ length: count }, () => wire());
      const answers: Array<(file: unknown) => void> = [];
      for (const { page } of sessions) {
        page.evaluate.mockImplementation(() => new Promise(resolve => answers.push(resolve)));
      }
      const requests = [IN, OLDER].map((id, i) => request(sessions[i % count], id));

      for (const started of [1, 2]) {
        await turn();
        expect(answers).toHaveLength(Math.max(started, atOnce));
        answers[started - 1](FILE);
      }
      await expect(Promise.all(requests)).resolves.toHaveLength(2);
    });

    it('keeps only its own session waiting when its page never answers', async () => {
      process.env.INBOUND_MEDIA_GLOBAL_CONCURRENCY = '4';
      process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '100';
      const frozen = wire();
      let thaw!: (file: unknown) => void;
      frozen.page.evaluate.mockImplementationOnce(() => new Promise(resolve => (thaw = resolve)));

      await failureOf(request(frozen, IN));
      await expect(request(wire(), IN)).resolves.toMatchObject({ data: FILE.data });
      await failureOf(request(frozen, OLDER));
      expect(frozen.page.evaluate).toHaveBeenCalledTimes(1);

      thaw(FILE);
      await expect(request(frozen, OLDER)).resolves.toMatchObject({ data: FILE.data });
    });

    it('leaves one whose file expired its turn to have the phone upload it again', async () => {
      process.env.INBOUND_MEDIA_CONCURRENCY = '1';
      process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '100';
      const w = wire();
      const expired = (downloadMedia: () => Promise<void>) => ({
        type: 'image',
        mimetype: 'image/jpeg',
        directPath: '/expired',
        mediaData: { mediaStage: 'INIT' },
        downloadMedia,
      });
      const received = expired(() => {
        Object.assign(received, { directPath: '/again', mediaData: { mediaStage: 'RESOLVED' } });
        return Promise.resolve();
      });
      inPage(w, { [IN]: expired(() => new Promise(() => undefined)), [LIVE]: received }, { '/again': 'ABC' });
      const asked = failureOf(request(w, IN));
      await turn();

      await expect(live(w)).resolves.toMatchObject({ data: FILE.data });
      expect((await asked).message).toContain('MEDIA_DOWNLOAD_TIMEOUT_MS');
    });
  });

  it.each([
    ['before the download', false],
    ['during the download', true],
  ])('answers 409 when the session stops %s', async (_when, during) => {
    const { download, page, setStatus } = await found();
    if (during) {
      page.evaluate.mockImplementation(() => {
        setStatus(EngineStatus.DISCONNECTED);
        return Promise.resolve(gaveUp({ unavailable: 'no_message' }));
      });
    } else setStatus(EngineStatus.DISCONNECTED);

    expect(await failureOf(download())).toBeInstanceOf(EngineNotReadyError);
    expect(page.evaluate).toHaveBeenCalledTimes(during ? 1 : 0);
  });
});
