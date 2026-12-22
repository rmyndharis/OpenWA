jest.mock('@whiskeysockets/baileys', () => ({
  __esModule: true,
  default: jest.fn(),
  initAuthCreds: jest.fn(),
  makeCacheableSignalKeyStore: jest.fn((keys: unknown) => keys),
  DisconnectReason: { loggedOut: 401, forbidden: 403, connectionReplaced: 440 },
}));
jest.mock('./baileys-auth-store', () => ({
  ...jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store'),
  useAtomicMultiFileAuthState: jest.fn(),
}));

import * as BaileysLib from '@whiskeysockets/baileys';
import { useAtomicMultiFileAuthState } from './baileys-auth-store';
import { BaileysLifecycle, type BaileysLifecycleHost } from './baileys-lifecycle';
import { BaileysAdapter } from './baileys.adapter';
import type { StoredChatPreview, StoredChatPreviewSource } from './baileys-stored-chat-previews.service';

/**
 * A new Baileys engine lists the chats the gateway stored messages of, read on its first connect while no
 * socket exists, for the account its credentials name (#1978).
 */
describe('Baileys listing seeded from the stored messages', () => {
  const linked = { me: { id: '628999:7@s.whatsapp.net', name: 'Desk' }, account: { details: 'signed' } };
  const rows: StoredChatPreview[] = [{ chatId: '628111@c.us', id: 'M1', fromMe: false, timestamp: 1_762_000_000 }];

  function engine(creds: Record<string, unknown>, source?: StoredChatPreviewSource) {
    const noCallback = (): undefined => undefined;
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const seedStoredPreviews = jest.fn();
    let unlinks = 0;
    const host = {
      authPath: '/nonexistent/openwa-stored-previews-spec/session-1',
      logger,
      config: {
        sessionId: 'session-1',
        dbSessionId: 'session-1',
        authDir: '/nonexistent/openwa-stored-previews-spec',
        storedChatPreviews: source,
      },
      liveCalls: new Map(),
      seedStoredPreviews,
      accountClears: () => unlinks,
      getOnStateChanged: noCallback,
      getOnError: noCallback,
    } as unknown as BaileysLifecycleHost;
    jest
      .mocked(useAtomicMultiFileAuthState)
      .mockResolvedValue({ state: { creds, keys: {} }, saveCreds: jest.fn().mockResolvedValue(undefined) } as never);
    const makeWASocket = jest.mocked(BaileysLib.default as unknown as jest.Mock);
    makeWASocket.mockReset().mockReturnValue({
      ws: { isOpen: false, isConnecting: false, on: jest.fn() },
      ev: { on: jest.fn(), removeAllListeners: jest.fn() },
      end: jest.fn(),
    });
    const lifecycle = new BaileysLifecycle(host);
    const resolver = (lifecycle as unknown as { versionResolver: { resolve: () => Promise<number[]> } })
      .versionResolver;
    const resolveVersion = jest.spyOn(resolver, 'resolve').mockResolvedValue([2, 3000, 1]);
    /** A connect after the first, as the reconnect after a QR scan or a dropped socket runs it. */
    const reconnect = (): Promise<void> => (lifecycle as unknown as { connectInner(): Promise<void> }).connectInner();
    const unlink = (): void => {
      unlinks++;
    };
    return { lifecycle, logger, seedStoredPreviews, makeWASocket, resolveVersion, reconnect, unlink };
  }

  afterEach(() => {
    delete process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES;
  });

  it('seeds the rows of the linked account, every spelling of it, before the socket is built', async () => {
    process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES = '300';
    const latestPerChat = jest.fn().mockResolvedValue(rows);
    const { lifecycle, seedStoredPreviews, makeWASocket } = engine(linked, { latestPerChat });

    await lifecycle.initialize();

    expect(latestPerChat).toHaveBeenCalledWith('session-1', ['628999@c.us', '628999@s.whatsapp.net', '628999'], 300);
    expect(seedStoredPreviews).toHaveBeenCalledWith(rows);
    expect(seedStoredPreviews.mock.invocationCallOrder[0]).toBeLessThan(makeWASocket.mock.invocationCallOrder[0]);
    await lifecycle.destroy();
  });

  it('reads once per engine, not on a later connect', async () => {
    const latestPerChat = jest.fn().mockResolvedValue(rows);
    const { lifecycle, reconnect } = engine(linked, { latestPerChat });

    await lifecycle.initialize();
    await reconnect();

    expect(latestPerChat).toHaveBeenCalledTimes(1);
    await lifecycle.destroy();
  });

  it('leaves a first link to history sync, also on the connect after the scan', async () => {
    const latestPerChat = jest.fn().mockResolvedValue(rows);
    const creds: Record<string, unknown> = {};
    const { lifecycle, reconnect, makeWASocket } = engine(creds, { latestPerChat });

    await lifecycle.initialize();
    Object.assign(creds, linked); // the scan wrote the account
    await reconnect();

    expect(makeWASocket).toHaveBeenCalledTimes(2);
    expect(latestPerChat).not.toHaveBeenCalled();
    await lifecycle.destroy();
  });

  it('reads nothing for a pairing code that was never entered', async () => {
    const latestPerChat = jest.fn().mockResolvedValue(rows);
    const { lifecycle } = engine({ me: linked.me }, { latestPerChat });

    await lifecycle.initialize();

    expect(latestPerChat).not.toHaveBeenCalled();
    await lifecycle.destroy();
  });

  it('opens the socket all the same when the read fails, or when no reader is wired', async () => {
    const failing = engine(linked, { latestPerChat: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')) });
    await failing.lifecycle.initialize();
    expect(failing.makeWASocket).toHaveBeenCalledTimes(1);
    expect(failing.seedStoredPreviews).not.toHaveBeenCalled();
    expect(failing.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Could not read the stored chats/), {
      sessionId: 'session-1',
      error: 'SQLITE_BUSY',
    });
    await failing.lifecycle.destroy();

    const unwired = engine(linked);
    await unwired.lifecycle.initialize();
    expect(unwired.makeWASocket).toHaveBeenCalledTimes(1);
    await unwired.lifecycle.destroy();
  });

  it('builds no socket for an engine torn down while the read was out', async () => {
    let answer!: (value: StoredChatPreview[]) => void;
    const latestPerChat = jest.fn(() => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
    const { lifecycle, makeWASocket, resolveVersion } = engine(linked, { latestPerChat });

    const started = lifecycle.initialize();
    await new Promise(resolve => setImmediate(resolve));
    expect(latestPerChat).toHaveBeenCalledTimes(1);
    await lifecycle.destroy();
    answer(rows);
    await started;

    // Resolving the version builds a fetch dispatcher that nothing would close.
    expect(resolveVersion).not.toHaveBeenCalled();
    expect(makeWASocket).not.toHaveBeenCalled();
  });

  it('gives up a read that takes over ten seconds, opens the socket without it, and drops a late answer', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      let answer!: (value: StoredChatPreview[]) => void;
      const latestPerChat = jest.fn(() => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      const { lifecycle, logger, seedStoredPreviews, makeWASocket } = engine(linked, { latestPerChat });

      const started = lifecycle.initialize();
      await new Promise(resolve => setImmediate(resolve));
      expect(latestPerChat).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(9_999);
      expect(makeWASocket).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await started;

      expect(makeWASocket).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Could not read the stored chats/), {
        sessionId: 'session-1',
        error: 'no answer within 10000 ms',
      });
      answer(rows);
      await new Promise(resolve => setImmediate(resolve));
      expect(seedStoredPreviews).not.toHaveBeenCalled();
      await lifecycle.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  /**
   * A deletion of a chat is weighed against the newest message the gateway stored of it, which a session that started
   * with no chat does not hold: the lifecycle reads it for the account the credentials name, as the seed does.
   */
  describe('the stored messages a chat deletion is dated by', () => {
    const asked = ['628111@c.us', '9001@lid'];
    const own = ['628999@c.us', '628999@s.whatsapp.net', '628999'];

    it('reads the rows of the chats asked for, for the account the credentials name', async () => {
      const latestOf = jest.fn().mockResolvedValue(rows);
      const { lifecycle } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
      await lifecycle.initialize();

      await expect(lifecycle.readStoredRows(asked)).resolves.toEqual(rows);

      expect(latestOf).toHaveBeenCalledWith('session-1', own, asked, expect.any(Function));
      await lifecycle.destroy();
    });

    it('reads them after a first link too, which seeded nothing', async () => {
      const latestPerChat = jest.fn().mockResolvedValue(rows);
      const latestOf = jest.fn().mockResolvedValue(rows);
      const creds: Record<string, unknown> = {};
      const { lifecycle, reconnect } = engine(creds, { latestPerChat, latestOf });
      await lifecycle.initialize();
      await expect(lifecycle.readStoredRows(asked)).resolves.toEqual([]);
      Object.assign(creds, linked); // the scan wrote the account
      await reconnect();

      await expect(lifecycle.readStoredRows(asked)).resolves.toEqual(rows);

      expect(latestPerChat).not.toHaveBeenCalled();
      expect(latestOf).toHaveBeenCalledTimes(1);
      expect(latestOf).toHaveBeenCalledWith('session-1', own, asked, expect.any(Function));
      await lifecycle.destroy();
    });

    it('answers none for an account not known yet, a source that cannot look chats up, and no chat', async () => {
      const latestOf = jest.fn().mockResolvedValue(rows);
      const unlinked = engine({ me: linked.me }, { latestPerChat: jest.fn(), latestOf });
      await unlinked.lifecycle.initialize();
      await expect(unlinked.lifecycle.readStoredRows(asked)).resolves.toEqual([]);
      await unlinked.lifecycle.destroy();

      const plain = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]) });
      await plain.lifecycle.initialize();
      await expect(plain.lifecycle.readStoredRows(asked)).resolves.toEqual([]);
      await plain.lifecycle.destroy();

      const empty = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
      await empty.lifecycle.initialize();
      await expect(empty.lifecycle.readStoredRows([])).resolves.toEqual([]);
      expect(latestOf).not.toHaveBeenCalled();
      await empty.lifecycle.destroy();
    });

    it('answers none, and says so, when the read fails', async () => {
      const latestOf = jest.fn().mockRejectedValue(new Error('SQLITE_BUSY'));
      const { lifecycle, logger } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
      await lifecycle.initialize();

      await expect(lifecycle.readStoredRows(asked)).resolves.toEqual([]);

      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Could not read the stored messages/), {
        sessionId: 'session-1',
        error: 'SQLITE_BUSY',
      });
      await lifecycle.destroy();
    });

    it('drops the rows of a read an unlink overtook, which belong to the account it was made for', async () => {
      let answer!: (value: StoredChatPreview[]) => void;
      const latestOf = jest.fn(() => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      const { lifecycle, unlink } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
      await lifecycle.initialize();

      const read = lifecycle.readStoredRows(asked);
      unlink();
      answer(rows);

      await expect(read).resolves.toEqual([]);
      await lifecycle.destroy();
    });

    it('answers none, and says nothing, for an engine stopped while the read was out, however it ended', async () => {
      let answer!: (value: StoredChatPreview[]) => void;
      const answered = jest.fn(() => new Promise<StoredChatPreview[]>(resolve => (answer = resolve)));
      const stopped = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf: answered });
      await stopped.lifecycle.initialize();
      const read = stopped.lifecycle.readStoredRows(asked);
      await stopped.lifecycle.destroy();
      answer(rows);
      await expect(read).resolves.toEqual([]);

      let refuse!: (error: Error) => void;
      const refused = jest.fn(() => new Promise<StoredChatPreview[]>((_, reject) => (refuse = reject)));
      const failing = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf: refused });
      await failing.lifecycle.initialize();
      const failed = failing.lifecycle.readStoredRows(asked);
      await failing.lifecycle.destroy();
      refuse(new Error('SQLITE_BUSY'));
      await expect(failed).resolves.toEqual([]);

      expect(stopped.logger.warn).not.toHaveBeenCalled();
      expect(failing.logger.warn).not.toHaveBeenCalled();
    });

    it('does not read at all once the engine is stopped', async () => {
      const latestOf = jest.fn().mockResolvedValue(rows);
      const { lifecycle } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
      await lifecycle.initialize();
      await lifecycle.destroy();

      await expect(lifecycle.readStoredRows(asked)).resolves.toEqual([]);

      expect(latestOf).not.toHaveBeenCalled();
    });

    it('leaves no timer of its own running once the source has answered', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      try {
        const latestOf = jest.fn().mockResolvedValue(rows);
        const { lifecycle } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
        await lifecycle.initialize();
        const before = jest.getTimerCount();

        await lifecycle.readStoredRows(asked);

        expect(jest.getTimerCount()).toBe(before);
        await lifecycle.destroy();
      } finally {
        jest.useRealTimers();
      }
    });

    it('lets the source stop between statements once the read has ended or outlasted its budget', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      try {
        const stops: Array<() => boolean> = [];
        const latestOf = jest.fn((...args: unknown[]) => {
          stops.push(args[3] as () => boolean);
          return stops.length === 1 ? Promise.resolve(rows) : new Promise<StoredChatPreview[]>(() => undefined);
        });
        const { lifecycle } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
        await lifecycle.initialize();

        await lifecycle.readStoredRows(asked);
        expect(stops[0]()).toBe(true);

        const slow = lifecycle.readStoredRows(asked);
        expect(stops[1]()).toBe(false);
        await jest.advanceTimersByTimeAsync(9_999);
        expect(stops[1]()).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        await slow;
        expect(stops[1]()).toBe(true);

        const stopping = lifecycle.readStoredRows(asked);
        expect(stops[2]()).toBe(false);
        await lifecycle.destroy();
        expect(stops[2]()).toBe(true);
        await jest.advanceTimersByTimeAsync(10_000);
        await expect(stopping).resolves.toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('gives up a read that takes over ten seconds', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      try {
        const latestOf = jest.fn(() => new Promise<StoredChatPreview[]>(() => undefined));
        const { lifecycle, logger } = engine(linked, { latestPerChat: jest.fn().mockResolvedValue([]), latestOf });
        await lifecycle.initialize();

        const read = lifecycle.readStoredRows(asked);
        await jest.advanceTimersByTimeAsync(10_000);

        await expect(read).resolves.toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Could not read the stored messages/), {
          sessionId: 'session-1',
          error: 'no answer within 10000 ms',
        });
        await lifecycle.destroy();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('hands the rows to the session store the adapter lists from', () => {
    const adapter = new BaileysAdapter({ sessionId: 'session-1', dbSessionId: 'session-1', authDir: '/nonexistent' });
    const host = (adapter as unknown as { lifecycle: { host: BaileysLifecycleHost } }).lifecycle.host;

    host.seedStoredPreviews(rows);

    const store = (adapter as unknown as { sessionStore: { listChats(): { id: string }[] } }).sessionStore;
    expect(store.listChats().map(chat => chat.id)).toEqual(['628111@c.us']);
  });
  it('lets the session store the adapter lists from read the rows of the stored messages', async () => {
    const latestOf = jest.fn().mockResolvedValue(rows);
    const adapter = new BaileysAdapter({
      sessionId: 'session-1',
      dbSessionId: 'session-1',
      authDir: '/nonexistent',
      storedChatPreviews: { latestPerChat: jest.fn().mockResolvedValue([]), latestOf },
    });
    const lifecycle = (adapter as unknown as { lifecycle: { accountPhone?: string } }).lifecycle;
    lifecycle.accountPhone = '628999';
    const store = (adapter as unknown as { sessionStore: { readStored?: (ids: string[]) => Promise<unknown> } })
      .sessionStore;

    await expect(store.readStored?.(['628111@c.us'])).resolves.toEqual(rows);

    expect(latestOf).toHaveBeenCalledWith(
      'session-1',
      ['628999@c.us', '628999@s.whatsapp.net', '628999'],
      ['628111@c.us'],
      expect.any(Function),
    );
  });
});
