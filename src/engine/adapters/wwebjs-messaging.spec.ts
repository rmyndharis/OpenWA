import { RESOLVED_SEND_IDS_MAX, WwebjsMessaging } from './wwebjs-messaging';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import type { WwebjsEngineHost } from './wwebjs-host';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';

const logger = createLogger('wwebjs-messaging.spec');

describe('WwebjsMessaging resolvedSendIds LRU cap', () => {
  it('caps resolvedSendIds at 5000, refreshes recency on hit, and purges evicted keys from unreportedLids', async () => {
    const lidRemember = jest.fn().mockResolvedValue(false);
    const getNumberId = jest.fn((chatId: string) => {
      const digits = chatId.split('@')[0];
      return Promise.resolve(`9${digits}@lid`);
    });
    const host = {
      config: {
        sessionId: 's1',
        lidMappingStore: { remember: lidRemember },
      },
      getNumberId,
      logger,
    } as unknown as WwebjsEngineHost;
    const messaging = new WwebjsMessaging(host);

    const chat = (n: number) => `${628000000000 + n}@c.us`;

    // Fill cache to RESOLVED_SEND_IDS_MAX entries; each remember() resolves false so every key enters unreportedLids.
    for (let i = 0; i < RESOLVED_SEND_IDS_MAX; i++) {
      await messaging.resolveSendId(chat(i));
    }
    // Let fire-and-forget reportLid failure handlers run.
    await new Promise<void>(resolve => setImmediate(resolve));

    const internal = messaging as unknown as {
      resolvedSendIds: Map<string, unknown>;
      unreportedLids: Set<string>;
    };
    expect(internal.resolvedSendIds.size).toBe(RESOLVED_SEND_IDS_MAX);
    expect(internal.unreportedLids.has(chat(0))).toBe(true);
    expect(internal.unreportedLids.has(chat(1))).toBe(true);

    // Touch chat(0) via a cache hit so it becomes most-recently-used; chat(1) is now the oldest.
    lidRemember.mockResolvedValueOnce(true);
    await messaging.resolveSendId(chat(0));
    expect(getNumberId).toHaveBeenCalledTimes(RESOLVED_SEND_IDS_MAX);

    // Inserting entry past the cap must evict chat(1) (the LRU entry) and also remove chat(1) from unreportedLids.
    await messaging.resolveSendId(chat(RESOLVED_SEND_IDS_MAX));
    expect(internal.resolvedSendIds.size).toBe(RESOLVED_SEND_IDS_MAX);
    expect(internal.resolvedSendIds.has(chat(0))).toBe(true);
    expect(internal.resolvedSendIds.has(chat(1))).toBe(false);
    expect(internal.unreportedLids.has(chat(1))).toBe(false);

    // Resolving chat(1) again must re-probe getNumberId since it was evicted.
    await messaging.resolveSendId(chat(1));
    expect(getNumberId).toHaveBeenCalledTimes(RESOLVED_SEND_IDS_MAX + 2);
  });
});

describe('WwebjsMessaging resolvedSendIds 15-minute TTL', () => {
  const TTL_MS = 15 * 60_000;
  const PHONE = '628123456789@c.us';
  const OLD_LID = '111111111111@lid';
  const NEW_LID = '222222222222@lid';

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeMessaging = (getNumberId: jest.Mock) =>
    new WwebjsMessaging({
      config: { sessionId: 's1' },
      getNumberId,
      logger,
    } as unknown as WwebjsEngineHost);

  it('reuses a fresh cached entry without re-probing and re-probes once 15 minutes pass', async () => {
    const start = 1_700_000_000_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const getNumberId = jest.fn().mockResolvedValueOnce(OLD_LID).mockResolvedValueOnce(NEW_LID);
    const messaging = makeMessaging(getNumberId);

    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(OLD_LID);
    expect(getNumberId).toHaveBeenCalledTimes(1);

    // Still within 15 minutes: cache hit, no lookup, and hitting the cache does not slide the TTL window.
    now.mockReturnValue(start + TTL_MS - 1);
    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(OLD_LID);
    expect(getNumberId).toHaveBeenCalledTimes(1);

    // At 15 minutes from initial resolution: expired, re-probes and stores the new LID.
    now.mockReturnValue(start + TTL_MS);
    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(NEW_LID);
    expect(getNumberId).toHaveBeenCalledTimes(2);

    // Fresh window starts from the re-probe timestamp.
    now.mockReturnValue(start + TTL_MS + TTL_MS - 1);
    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(NEW_LID);
    expect(getNumberId).toHaveBeenCalledTimes(2);
  });

  it('falls back to the previously cached id when re-probing an expired entry fails transiently', async () => {
    const start = 1_700_000_000_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const getNumberId = jest
      .fn()
      .mockResolvedValueOnce(OLD_LID)
      .mockRejectedValueOnce(new Error('page busy'))
      .mockResolvedValueOnce(NEW_LID);
    const messaging = makeMessaging(getNumberId);

    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(OLD_LID);

    // Expired entry whose probe throws transiently falls back to the cached LID.
    now.mockReturnValue(start + TTL_MS);
    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(OLD_LID);
    expect(getNumberId).toHaveBeenCalledTimes(2);

    // Because the transient probe failed, the next call re-probes and picks up the new LID.
    now.mockReturnValue(start + TTL_MS + 1000);
    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(NEW_LID);
    expect(getNumberId).toHaveBeenCalledTimes(3);
  });

  it('drops the expired entry when re-probing returns null', async () => {
    const start = 1_700_000_000_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const getNumberId = jest.fn().mockResolvedValueOnce(OLD_LID).mockResolvedValueOnce(null);
    const messaging = makeMessaging(getNumberId);

    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(OLD_LID);

    now.mockReturnValue(start + TTL_MS);
    await expect(messaging.resolveSendId(PHONE)).resolves.toBe(PHONE);
    expect(getNumberId).toHaveBeenCalledTimes(2);
  });
});

describe('WwebjsMessaging bare message ID parity and history page death', () => {
  const bareIdMsg = () => ({
    id: { _serialized: 'false_628111@c.us_BARE1', id: 'BARE1' },
    reply: jest.fn().mockResolvedValue({ id: { _serialized: 'SENT-REPLY' }, timestamp: 1_700_000_000 }),
    forward: jest.fn().mockResolvedValue(undefined),
    react: jest.fn().mockResolvedValue(undefined),
    hasReaction: true,
    getReactions: jest.fn().mockResolvedValue([]),
  });

  const makeMsgHost = (chat: Record<string, unknown>, extraClient: Record<string, unknown> = {}) => {
    const transportErr = new Error('Protocol error (Runtime.callFunctionOn): Target closed');
    const reportIfPageTransportError = jest.fn();
    const navigations = { stamped: 0 };
    const client = {
      getChatById: jest.fn().mockResolvedValue(chat),
      getNumberId: jest.fn().mockResolvedValue(undefined),
      ...extraClient,
    };
    const host = {
      ensureReady: jest.fn(),
      ensureNotChannelRecipient: jest.fn(),
      getClient: () => client as never,
      getNumberId: jest.fn().mockResolvedValue(undefined),
      isPageTransportError: (err: unknown) => err === transportErr,
      reportIfPageTransportError,
      navigationCount: () => navigations.stamped,
      capInboundMediaFor: jest.fn(),
      config: {},
      logger,
    } as unknown as WwebjsEngineHost;
    return {
      messaging: new WwebjsMessaging(host),
      host,
      client,
      reportIfPageTransportError,
      transportErr,
      navigations,
    };
  };

  it('matches bare message IDs in replyToMessage, forwardMessage, reactToMessage, and getMessageReactions', async () => {
    const targetMsg = bareIdMsg();
    const srcChat = { fetchMessages: jest.fn().mockResolvedValue([targetMsg]) };
    const destChat = {
      fetchMessages: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: { _serialized: 'FWD-1' }, timestamp: 1_700_000_000 }]),
    };
    const { messaging } = makeMsgHost(srcChat, {
      pupPage: { evaluate: jest.fn().mockResolvedValue(true) },
      getChatById: jest.fn((id: string) => Promise.resolve(id === '6281200000002@c.us' ? destChat : srcChat)),
    });

    await expect(messaging.replyToMessage('628111@c.us', 'BARE1', 'reply')).resolves.toMatchObject({
      id: 'SENT-REPLY',
    });
    await expect(messaging.forwardMessage('628111@c.us', '6281200000002@c.us', 'BARE1')).resolves.toMatchObject({
      id: 'FWD-1',
    });
    await expect(messaging.reactToMessage('628111@c.us', 'BARE1', '👍')).resolves.toBeUndefined();
    await expect(messaging.getMessageReactions('628111@c.us', 'BARE1')).resolves.toEqual([]);
  });

  // Each message of a history page costs up to three more page calls: its sender, its quoted message and its
  // media (downloaded through the adapter, see the next describe). Three messages from different senders, read from
  // the newest, and the second one's call fails, so what was read before the failure and what is asked after it are
  // both observable.
  const historyPage = () => {
    const historyMsg = (n: number) => ({
      id: { _serialized: `M${n}` },
      from: `62811${n}@c.us`,
      to: '628999@c.us',
      type: 'chat',
      body: `body ${n}`,
      timestamp: 1_700_000_000 + n,
      hasMedia: true,
      hasQuotedMsg: true,
      getContact: jest.fn().mockResolvedValue(undefined),
      getQuotedMessage: jest.fn().mockResolvedValue({ id: { _serialized: `Q${n}` }, type: 'chat', body: 'quoted' }),
    });
    const [m1, m2, m3] = [historyMsg(1), historyMsg(2), historyMsg(3)];
    const setup = makeMsgHost({
      id: { _serialized: '628111@c.us' },
      fetchMessages: jest.fn().mockResolvedValue([m1, m2, m3]),
    });
    // `navigate` stamps a navigation as the call fails, as a reload landing under it does.
    const failSecond = (site: 'sender' | 'quoted message', error: Error, navigate = false) => {
      const fail = () => {
        if (navigate) setup.navigations.stamped++;
        return Promise.reject(error);
      };
      if (site === 'sender') m2.getContact.mockImplementation(fail);
      else m2.getQuotedMessage.mockImplementation(fail);
    };
    return { ...setup, m1, failSecond };
  };
  const SITES = ['sender', 'quoted message'] as const;

  it.each(SITES)(
    'answers a page that dies reading the %s of a message with the 503, not the messages read before it',
    async site => {
      const { messaging, reportIfPageTransportError, transportErr, m1, failSecond } = historyPage();
      failSecond(site, transportErr);

      await expect(messaging.getChatHistory('628111@c.us', 10, true)).rejects.toThrow(EngineTransportError);
      expect(reportIfPageTransportError).toHaveBeenCalledWith(transportErr, 'getChatHistory');
      expect(m1.getContact).not.toHaveBeenCalled();
    },
  );

  // A reload takes every later lookup with it, so a message left without its sender or quote would pass for one
  // that has none. On the new document, before WhatsApp Web's helpers are back, the lookup fails with a plain error.
  it.each([
    ...SITES.map(site => [site, new Error('Execution context was destroyed, most likely because of a navigation.')]),
    ...SITES.map(site => [site, new TypeError("Cannot read properties of undefined (reading 'getContact')")]),
  ] as Array<[(typeof SITES)[number], Error]>)(
    'answers a reload that cuts the read of the %s of a message with the 409: %s',
    async (site, error) => {
      const { messaging, reportIfPageTransportError, m1, failSecond } = historyPage();
      failSecond(site, error, error instanceof TypeError);

      await expect(messaging.getChatHistory('628111@c.us', 10, true)).rejects.toThrow(EnginePageReloadingError);
      expect(reportIfPageTransportError).not.toHaveBeenCalled();
      expect(m1.getContact).not.toHaveBeenCalled();
    },
  );

  it.each(SITES)('still lists every message when reading the %s of one fails for another reason', async site => {
    const { messaging, reportIfPageTransportError, failSecond } = historyPage();
    failSecond(site, new Error('Evaluation failed: lookup refused'));

    const rows = await messaging.getChatHistory('628111@c.us', 10, true);

    expect(rows.map(row => row.id)).toEqual(['M1', 'M2', 'M3']);
    expect(reportIfPageTransportError).not.toHaveBeenCalled();
  });
});

// History media goes through the adapter's capInboundMediaFor, which answers a failed download with the omitted
// marker, as live delivery needs. A page that dies under one must still end the read, as at the sender or the quote.
describe('getChatHistory on the adapter when a media download fails', () => {
  const dead = new Error('Protocol error (Runtime.callFunctionOn): Target closed.');

  const setup = (failure: unknown, pageGone: boolean) => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 'history-media', sessionDataPath: '/tmp/history-media' });
    const pupPage = { evaluate: jest.fn().mockRejectedValue(failure), isClosed: () => pageGone, on: jest.fn() };
    const client: Record<string, unknown> = { pupPage, pupBrowser: { connected: !pageGone } };
    const msg = (n: number) => ({
      id: { _serialized: `false_628111@c.us_M${n}`, id: `M${n}` },
      from: '628111@c.us',
      to: '628999@c.us',
      type: 'image',
      body: '',
      timestamp: 1_700_000_000 + n,
      fromMe: false,
      hasMedia: true,
      hasQuotedMsg: false,
      _data: { size: 1000, mimetype: 'image/jpeg' },
      client,
      getContact: jest.fn().mockResolvedValue({ id: { _serialized: '628111@c.us' }, pushname: 'A' }),
    });
    client.getChatById = jest.fn().mockResolvedValue({
      id: { _serialized: '628111@c.us' },
      fetchMessages: jest.fn().mockResolvedValue([msg(1), msg(2), msg(3)]),
    });
    const internals = adapter as unknown as {
      lifecycle: { client: unknown; status: EngineStatus; navigationCount: number };
    };
    internals.lifecycle.client = client;
    internals.lifecycle.status = EngineStatus.READY;
    return { adapter, pupPage, message: msg, lifecycle: internals.lifecycle };
  };

  it('answers a page that dies downloading the media of a message with the 503, and asks it for nothing more', async () => {
    const { adapter, pupPage } = setup(dead, true);

    await expect(adapter.getChatHistory('628111@c.us', 10, true)).rejects.toThrow(EngineTransportError);
    expect(pupPage.evaluate).toHaveBeenCalledTimes(1);
    // Reported as the death it is.
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  // A reload cuts a download as it cuts a sender or quote lookup, and is no death.
  it.each([
    ['the navigation error', new Error('Execution context was destroyed, most likely because of a navigation.')],
    [
      'a plain error once a navigation was stamped',
      new TypeError("Cannot read properties of undefined (reading 'Msg')"),
    ],
  ])('answers a reload that cuts a media download with the 409: %s', async (_, error) => {
    const { adapter, pupPage, lifecycle } = setup(error, false);
    pupPage.evaluate.mockImplementation(() => {
      if (error instanceof TypeError) lifecycle.navigationCount++;
      return Promise.reject(error);
    });

    await expect(adapter.getChatHistory('628111@c.us', 10, true)).rejects.toThrow(EnginePageReloadingError);
    expect(pupPage.evaluate).toHaveBeenCalledTimes(1);
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  // Live delivery passes no endsRead: a received message is emitted with the marker whatever the download did.
  it('still answers the live path on a dead page with the omitted marker', async () => {
    const { adapter, message } = setup(dead, true);
    const cap = (adapter as unknown as { capInboundMediaFor: (msg: unknown) => Promise<unknown> }).capInboundMediaFor;

    await expect(cap.call(adapter, message(1))).resolves.toEqual({
      mimetype: 'image/jpeg',
      omitted: true,
      sizeBytes: 1000,
    });
  });

  it('still lists every message, with the omitted marker, when a download fails for another reason', async () => {
    const { adapter, pupPage } = setup(new Error('Evaluation failed: media key expired'), false);

    const rows = await adapter.getChatHistory('628111@c.us', 10, true);

    expect(rows.map(row => [row.id, row.media?.omitted])).toEqual([
      ['false_628111@c.us_M1', true],
      ['false_628111@c.us_M2', true],
      ['false_628111@c.us_M3', true],
    ]);
    expect(pupPage.evaluate).toHaveBeenCalledTimes(3);
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });
});
