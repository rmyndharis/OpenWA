jest.mock('qrcode', () => ({ toDataURL: jest.fn() }));
jest.mock('@whiskeysockets/baileys', () => ({
  __esModule: true,
  default: jest.fn(),
  DisconnectReason: { loggedOut: 401, forbidden: 403, restartRequired: 515, connectionReplaced: 440 },
  initAuthCreds: jest.fn(),
  makeCacheableSignalKeyStore: jest.fn((keys: unknown) => keys),
}));
jest.mock('./baileys-auth-store', () => {
  const actual = jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store');
  return {
    ...actual,
    useAtomicMultiFileAuthState: jest.fn().mockRejectedValue(new Error('stop after auth load')),
    drainAuthFolder: jest.fn((folder: string) => actual.drainAuthFolder(folder)),
  };
});

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as qrcode from 'qrcode';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import * as BaileysLib from '@whiskeysockets/baileys';
import { useAtomicMultiFileAuthState } from './baileys-auth-store';
import { BaileysLifecycle, type BaileysLifecycleHost } from './baileys-lifecycle';
import type { BaileysVersionResolver, ResolveOptions } from './baileys-version-resolver';

describe('BaileysLifecycle.connect', () => {
  it('loads the auth state through the atomic store with the session auth dir, library and logger', async () => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const noCallback = (): undefined => undefined;
    const lidMappingStore = {
      readPhonesForLids: jest.fn(() => Promise.reject(new Error('no such table'))),
      phonesForLidsPersisted: jest.fn().mockResolvedValue({}),
    };
    const host = {
      authPath: '/data/baileys/session-sess-1',
      logger,
      config: { sessionId: 'sess-1', lidMappingStore },
      getOnStateChanged: noCallback,
      getOnError: noCallback,
    } as unknown as BaileysLifecycleHost;

    await expect(new BaileysLifecycle(host).initialize()).rejects.toThrow('stop after auth load');

    expect(useAtomicMultiFileAuthState).toHaveBeenCalledTimes(1);
    const [folder, lib, authLogger, , phonesForLids] = jest.mocked(useAtomicMultiFileAuthState).mock.calls[0];
    expect(folder).toBe(host.authPath);
    expect(lib.initAuthCreds).toBe(BaileysLib.initAuthCreds);
    expect(authLogger).toBe(logger);
    // Stored pairs the read does not name are deleted, so a table that cannot be read must reject.
    await expect(phonesForLids?.(['111'])).rejects.toThrow('no such table');
  });
});

describe('BaileysLifecycle unlink cleanup', () => {
  function lifecycle() {
    const noCallback = (): undefined => undefined;
    const fenceStoredWrites = jest.fn();
    const messageStore = { clearSession: jest.fn().mockResolvedValue(undefined), hideUpTo: jest.fn() };
    const chatStateStore = { clearSession: jest.fn().mockResolvedValue(undefined), hideUpTo: jest.fn() };
    const onStoredAccountWipeRefused = jest.fn();
    const host = {
      authPath: '/nonexistent/openwa-lifecycle-spec/session-sess-1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: { sessionId: 'sess-1', dbSessionId: 'db-1', messageStore, chatStateStore },
      liveCalls: new Map(),
      fenceStoredWrites,
      onStoredAccountWipeRefused,
      getOnStateChanged: noCallback,
      getOnDisconnected: noCallback,
      getOnError: noCallback,
      getOnCredentialTeardownStarted: noCallback,
    } as unknown as BaileysLifecycleHost;
    const sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
      query: jest.fn().mockResolvedValue({ tag: 'iq' }),
      generateMessageTag: () => 'tag-1',
      end: jest.fn(),
    };
    const engine = new BaileysLifecycle(host);
    engine.sock = sock as unknown as BaileysLifecycle['sock'];
    return {
      engine,
      fenceStoredWrites,
      clearSession: messageStore.clearSession,
      messageStore,
      chatStateStore,
      onStoredAccountWipeRefused,
    };
  }

  it('hides the rows of both stores up to the time of a clear the database refused, and keeps the clear', async () => {
    const { engine, messageStore, chatStateStore, onStoredAccountWipeRefused } = lifecycle();
    chatStateStore.clearSession.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );

    await engine.logout();

    expect(onStoredAccountWipeRefused).toHaveBeenCalledTimes(1);
    const [[cutoff]] = onStoredAccountWipeRefused.mock.calls as Array<[Date]>;
    expect(messageStore.hideUpTo).toHaveBeenCalledWith('db-1', cutoff);
    expect(chatStateStore.hideUpTo).toHaveBeenCalledWith('sess-1', cutoff);
  });

  // A message still being processed must not recreate a row of the unlinked account after its store
  // is wiped, so the store writes are fenced first.
  it('fences stored writes before wiping the message store on an API logout', async () => {
    const { engine, fenceStoredWrites, clearSession } = lifecycle();
    await engine.logout();
    expect(clearSession).toHaveBeenCalledWith('db-1');
    expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
    expect(fenceStoredWrites.mock.invocationCallOrder[0]).toBeLessThan(clearSession.mock.invocationCallOrder[0]);
  });

  it('fences stored writes before wiping the message store on a WhatsApp-side logout', async () => {
    const { engine, fenceStoredWrites, clearSession } = lifecycle();
    await (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut();
    expect(clearSession).toHaveBeenCalledWith('db-1');
    expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
    expect(fenceStoredWrites.mock.invocationCallOrder[0]).toBeLessThan(clearSession.mock.invocationCallOrder[0]);
  });
});

describe('BaileysLifecycle QR refresh', () => {
  // Exercise the promise overload used by the adapter, rather than qrcode's
  // callback overload (whose return type is void).
  const renderQr = jest.mocked(qrcode.toDataURL as (qr: string) => Promise<string>);
  type Renderer = {
    handleQrCode: (qr: string) => Promise<void>;
    qrCode: string | null;
    sock: unknown;
    status: EngineStatus;
  };
  function fixture() {
    const onQRCode = jest.fn(),
      noCallback = () => undefined;
    const host = {
      authPath: '/fixture',
      config: { sessionId: 'fixture' },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      getOnQRCode: () => onQRCode,
      getOnStateChanged: noCallback,
      getOnError: noCallback,
    } as unknown as BaileysLifecycleHost;
    const lifecycle = new BaileysLifecycle(host);
    const renderer = lifecycle as unknown as Renderer;
    renderer.sock = { ws: { isOpen: true } };
    renderer.status = EngineStatus.QR_READY;
    renderer.qrCode = 'retired-image';
    return { renderer, onQRCode };
  }
  it('clears a retired image immediately and ignores a slow older render', async () => {
    const { renderer, onQRCode } = fixture();
    let finishOld!: (image: string) => void, finishNew!: (image: string) => void;
    renderQr
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            finishOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            finishNew = resolve;
          }),
      );
    const old = renderer.handleQrCode('retired-secret');
    expect(renderer.qrCode).toBeNull();
    const fresh = renderer.handleQrCode('current-secret');
    expect(renderer.qrCode).toBeNull();
    finishNew('current-image');
    await fresh;
    finishOld('retired-image');
    await old;
    expect(renderer.qrCode).toBe('current-image');
    expect(onQRCode).toHaveBeenCalledTimes(1);
    expect(onQRCode).toHaveBeenCalledWith('current-image');
  });
  it.each([EngineStatus.AUTHENTICATING, EngineStatus.READY])(
    'does not publish a pending render after linking enters %s',
    async status => {
      const { renderer, onQRCode } = fixture();
      let finish!: (image: string) => void;
      renderQr.mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            finish = resolve;
          }),
      );
      const pending = renderer.handleQrCode('pending');
      renderer.status = status;
      finish('expired-image');
      await pending;
      expect(renderer.qrCode).toBeNull();
      expect(onQRCode).not.toHaveBeenCalled();
    },
  );
  it('discards a pending render after the socket acquires a pairing-code identity', async () => {
    const { renderer, onQRCode } = fixture();
    let finish!: (image: string) => void;
    renderQr.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          finish = resolve;
        }),
    );
    const pending = renderer.handleQrCode('pending');
    (renderer.sock as { user?: { id: string } }).user = { id: 'fixture@s.whatsapp.net' };
    finish('expired-image');
    await pending;
    expect(renderer.qrCode).toBeNull();
    expect(onQRCode).not.toHaveBeenCalled();
  });
});

describe('BaileysLifecycle proxy fetch dispatcher', () => {
  function lifecycle() {
    const noCallback = (): undefined => undefined;
    const host = {
      authPath: '/nonexistent/openwa-lifecycle-spec/session-sess-1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: {
        sessionId: 'sess-1',
        dbSessionId: 'db-1',
        proxyUrl: 'http://user:pass@proxy.example:8080',
        messageStore: { clearSession: jest.fn().mockResolvedValue(undefined) },
      },
      liveCalls: new Map(),
      fenceStoredWrites: jest.fn(),
      getOnStateChanged: noCallback,
      getOnDisconnected: noCallback,
      getOnError: noCallback,
      getOnCredentialTeardownStarted: noCallback,
    } as unknown as BaileysLifecycleHost;
    const engine = new BaileysLifecycle(host);
    engine.sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
      query: jest.fn().mockResolvedValue({ tag: 'iq' }),
      generateMessageTag: () => 'tag-1',
      end: jest.fn(),
    } as unknown as BaileysLifecycle['sock'];
    return engine;
  }

  // The pooled proxy tunnels must not outlive the session: teardown closes the dispatcher (gracefully,
  // so a request already in progress still finishes) and forgets it, so a later fetch gets a fresh one.
  it.each([
    ['disconnect', (engine: BaileysLifecycle) => engine.disconnect()],
    ['destroy', (engine: BaileysLifecycle) => engine.destroy()],
    ['logout', (engine: BaileysLifecycle) => engine.logout()],
    [
      'a failed logout',
      async (engine: BaileysLifecycle) => {
        jest.mocked(engine.sock!.query).mockRejectedValue(new Error('timed out'));
        await expect(engine.logout()).rejects.toThrow('timed out');
      },
    ],
    [
      'a WhatsApp-side logout',
      (engine: BaileysLifecycle) =>
        (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut(),
    ],
  ])('closes the dispatcher on %s and builds a fresh one afterwards', async (_name, teardown) => {
    const engine = lifecycle();
    const dispatcher = engine.fetchDispatcher();
    if (!dispatcher) throw new Error('Expected a proxy dispatcher');
    const close = jest.spyOn(dispatcher, 'close');
    const destroy = jest.spyOn(dispatcher, 'destroy');

    await teardown(engine);

    expect(close).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
    const fresh = engine.fetchDispatcher();
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(dispatcher);
    await fresh?.close();
  });

  describe('teardown while connecting', () => {
    const settle = () => new Promise(resolve => setImmediate(resolve));
    function connecting() {
      const engine = lifecycle();
      engine.sock = null;
      type AuthState = Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>;
      let releaseAuth: ((value: AuthState) => void) | undefined;
      jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(
        () =>
          new Promise<AuthState>(resolve => {
            releaseAuth = resolve;
          }),
      );
      const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
      const resolve = jest.spyOn(resolver, 'resolve');
      const authRequested = async () => {
        while (!releaseAuth) await settle();
      };
      const loadAuth = () =>
        releaseAuth?.({ state: { creds: {}, keys: {} }, saveCreds: jest.fn() } as unknown as AuthState);
      return { engine, resolve, authRequested, loadAuth };
    }

    // Opening the auth state creates the session's directory, which a deleted session no longer has.
    it('does not open the auth state when the session stops while the library loads', async () => {
      const engine = lifecycle();
      engine.sock = null;
      let finishLibrary: (lib: typeof BaileysLib) => void = () => undefined;
      jest.spyOn(engine, 'loadLib').mockReturnValueOnce(
        new Promise<typeof BaileysLib>(resolve => {
          finishLibrary = resolve;
        }),
      );
      jest.mocked(useAtomicMultiFileAuthState).mockClear();
      const init = engine.initialize();
      await engine.destroy();
      finishLibrary(BaileysLib);
      await init;

      expect(useAtomicMultiFileAuthState).not.toHaveBeenCalled();
      expect(engine.sock).toBeNull();
    });

    // The teardown closed the only dispatcher there was; a lookup after it would build one nothing
    // closes and send a stopped session's requests through its proxy.
    it('skips the version lookup when the session stops while its auth state loads', async () => {
      const { engine, resolve, authRequested, loadAuth } = connecting();
      const init = engine.initialize();
      await authRequested();
      await engine.disconnect();
      loadAuth();
      await init;

      expect(resolve).not.toHaveBeenCalled();
      expect((engine as unknown as { dispatcher?: unknown }).dispatcher).toBeUndefined();
      expect(engine.sock).toBeNull();
    });

    it('aborts the version lookup when the session stops during it', async () => {
      const { engine, resolve, authRequested, loadAuth } = connecting();
      let signal: AbortSignal | undefined;
      let finish: ((version: [number, number, number]) => void) | undefined;
      resolve.mockImplementationOnce(
        (_lib, options?: ResolveOptions) =>
          new Promise(done => {
            signal = options?.signal;
            finish = done;
          }),
      );
      const init = engine.initialize();
      await authRequested();
      loadAuth();
      while (!finish) await settle();
      expect(signal?.aborted).toBe(false);

      await engine.destroy();

      expect(signal?.aborted).toBe(true);
      finish([2, 3000, 1]);
      await init;
      expect(engine.sock).toBeNull();
    });
  });
});

describe('BaileysLifecycle socket fencing, one-shot remote logout, held chats, and proxy agent cleanup', () => {
  const makeFakeSock = () => {
    const ev = new EventEmitter();
    const ws = Object.assign(new EventEmitter(), { isOpen: true, isConnecting: false });
    const removeAllListenersSpy = jest.spyOn(ev, 'removeAllListeners');
    const offSpy = jest.spyOn(ev, 'off');
    const end = jest.fn();
    return {
      ev,
      ws,
      removeAllListenersSpy,
      offSpy,
      end,
      user: { id: '628999:1@s.whatsapp.net', name: 'Tester' },
      authState: { creds: { me: { id: '628999:1@s.whatsapp.net', name: 'Tester' }, account: {} } },
      query: jest.fn().mockResolvedValue({ tag: 'iq' }),
      generateMessageTag: () => 'tag-1',
      fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
      requestPairingCode: jest.fn().mockResolvedValue('ABCD1234'),
    };
  };

  function makeConnectedHost(overrides: Partial<BaileysLifecycleHost> = {}) {
    const noCallback = (): undefined => undefined;
    const upsertChats = jest.fn();
    const onReady = jest.fn();
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    const onAccountRestriction = jest.fn();
    const onCredentialTeardownStarted = jest.fn();
    const fenceStoredWrites = jest.fn();
    const clearSession = jest.fn().mockResolvedValue(undefined);
    const host = {
      authPath: '/nonexistent/openwa-lifecycle-fence-spec/session-1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: {
        sessionId: 'sess-fence',
        dbSessionId: 'db-fence',
        proxyUrl: 'http://user:pass@proxy.example:8080',
        messageStore: { clearSession },
      },
      liveCalls: new Map(),
      extractPhone: (id?: string) => (id ? id.split(':')[0].split('@')[0] : null),
      toNeutralJid: (jid: string) => jid,
      upsertContacts: jest.fn(),
      upsertChats,
      removeChats: jest.fn(),
      seedStoredPreviews: jest.fn(),
      addLidMappings: jest.fn(),
      handleMessagesUpsert: jest.fn(),
      handleMessagesUpdate: jest.fn(),
      handleMessageReceiptUpdate: jest.fn(),
      logContactEvent: jest.fn(),
      handleGroupParticipantsUpdate: jest.fn(),
      handleGroupsUpdate: jest.fn(),
      handleGroupsUpsert: jest.fn(),
      handleGroupJoinRequest: jest.fn(),
      handleCallEvents: jest.fn(),
      handlePresenceUpdate: jest.fn(),
      fenceStoredWrites,
      captureHistoryMessages: jest.fn().mockResolvedValue(undefined),
      hydrateNames: jest.fn().mockResolvedValue(undefined),
      restoreAddressbookSnapshot: jest.fn().mockResolvedValue(undefined),
      getOnQRCode: noCallback,
      getOnReady: () => onReady,
      getOnPushNameChanged: noCallback,
      getOnDisconnected: () => onDisconnected,
      getOnReconnecting: noCallback,
      getOnError: () => onError,
      getOnStateChanged: noCallback,
      getOnCredentialTeardownStarted: () => onCredentialTeardownStarted,
      getOnAccountRestriction: () => onAccountRestriction,
      ...overrides,
    } as unknown as BaileysLifecycleHost;
    return {
      host,
      upsertChats,
      onReady,
      onDisconnected,
      onError,
      onAccountRestriction,
      onCredentialTeardownStarted,
      fenceStoredWrites,
      clearSession,
    };
  }

  async function initLifecycleWithSocks(
    socks: ReturnType<typeof makeFakeSock>[],
    hostOverrides: Partial<BaileysLifecycleHost> = {},
  ) {
    const mocks = makeConnectedHost(hostOverrides);
    const engine = new BaileysLifecycle(mocks.host);
    const createdAgents: Array<{ destroy: jest.Mock }> = [];
    let sockIdx = 0;
    jest.mocked(BaileysLib.default).mockImplementation((opts: { agent?: { destroy: () => void } }) => {
      if (opts.agent) {
        const destroySpy = jest.spyOn(opts.agent, 'destroy') as unknown as jest.Mock;
        createdAgents.push({ destroy: destroySpy });
      }
      return socks[sockIdx++] as unknown as ReturnType<typeof BaileysLib.default>;
    });
    jest.mocked(useAtomicMultiFileAuthState).mockResolvedValue({
      state: { creds: { me: { id: '628999:1@s.whatsapp.net', name: 'Tester' }, account: {} }, keys: {} },
      saveCreds: jest.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>);
    const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
    jest.spyOn(resolver, 'resolve').mockResolvedValue([2, 3000, 1]);

    await engine.initialize();
    return { engine, createdAgents, ...mocks };
  }

  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(useAtomicMultiFileAuthState).mockRejectedValue(new Error('stop after auth load'));
  });

  it.each([
    ['disconnect', (engine: BaileysLifecycle) => engine.disconnect()],
    ['destroy', (engine: BaileysLifecycle) => engine.destroy()],
    ['logout', (engine: BaileysLifecycle) => engine.logout()],
    [
      'handleRemoteLoggedOut',
      (engine: BaileysLifecycle) =>
        (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut(),
    ],
  ])('detaches all 20 socket event listeners before end() and destroys the proxy agent on %s', async (_name, stop) => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const sock = makeFakeSock();
    const { engine, createdAgents } = await initLifecycleWithSocks([sock]);
    sock.offSpy.mockClear();
    sock.removeAllListenersSpy.mockClear();

    await stop(engine);

    expect(sock.offSpy).toHaveBeenCalledTimes(20);
    expect(sock.removeAllListenersSpy).not.toHaveBeenCalled();
    expect(sock.end).toHaveBeenCalledWith(undefined);
    const lastDetachOrder = Math.max(...sock.offSpy.mock.invocationCallOrder);
    expect(lastDetachOrder).toBeLessThan(sock.end.mock.invocationCallOrder[0]);
    expect(createdAgents[0].destroy).toHaveBeenCalledTimes(1);
    rmSpy.mockRestore();
  });

  it.each([
    ['disconnect', (engine: BaileysLifecycle) => engine.disconnect()],
    ['destroy', (engine: BaileysLifecycle) => engine.destroy()],
  ])(
    'preserves independent Baileys internal connection.update listeners across %s while detaching OpenWA listeners',
    async (_name, stop) => {
      const sock = makeFakeSock();
      const internalConnectionListener = jest.fn();
      sock.ev.on('connection.update', internalConnectionListener);
      const handleMessagesUpsert = jest.fn();
      const onError = jest.fn();
      const { engine } = await initLifecycleWithSocks([sock], {
        handleMessagesUpsert,
        getOnError: () => onError,
      });
      sock.end.mockImplementation(() => {
        sock.ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 440 } } },
        });
      });

      await stop(engine);

      expect(internalConnectionListener).toHaveBeenCalledTimes(1);
      expect(internalConnectionListener).toHaveBeenCalledWith(expect.objectContaining({ connection: 'close' }));
      expect(sock.ev.listenerCount('connection.update')).toBe(1);
      expect(sock.ev.listenerCount('messages.upsert')).toBe(0);
      expect(onError).not.toHaveBeenCalled();

      sock.ev.emit('messages.upsert', { type: 'notify', messages: [] });
      expect(handleMessagesUpsert).not.toHaveBeenCalled();
    },
  );

  it('hands the first-sync chat states the buffer still holds to the store before it detaches', async () => {
    const sock = makeFakeSock();
    const { engine, upsertChats } = await initLifecycleWithSocks([sock]);
    const update = { id: '628111@s.whatsapp.net', archived: true, conditional: () => undefined };
    const release = jest.fn(() => sock.ev.emit('chats.update', [update]));
    Object.assign(sock.ev, { releaseFirstSyncChatUpdates: release });
    sock.offSpy.mockClear();

    await engine.disconnect();

    expect(release).toHaveBeenCalledTimes(1);
    expect(upsertChats).toHaveBeenCalledWith([update]);
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...sock.offSpy.mock.invocationCallOrder));
  });

  it('still detaches every listener when the buffer cannot release them, and says so', async () => {
    const sock = makeFakeSock();
    const warn = jest.fn();
    const logger = { log: jest.fn(), warn, error: jest.fn(), debug: jest.fn() };
    const { engine } = await initLifecycleWithSocks([sock], { logger } as unknown as Partial<BaileysLifecycleHost>);
    Object.assign(sock.ev, {
      releaseFirstSyncChatUpdates: () => {
        throw new Error('buffer gone');
      },
    });
    sock.offSpy.mockClear();

    await engine.disconnect();

    expect(sock.offSpy).toHaveBeenCalledTimes(20);
    expect(warn).toHaveBeenCalledWith('Could not keep the chat states of the first sync', {
      error: 'buffer gone',
    });
  });

  it('hands the dated app-state actions to the store, and settles the deletions of a sync whose end goes unheard', async () => {
    const noteSyncAction = jest.fn();
    const settleSyncedDeletions = jest.fn();
    const endSyncActions = jest.fn();
    const sock = makeFakeSock();
    const { engine } = await initLifecycleWithSocks([sock], { noteSyncAction, settleSyncedDeletions, endSyncActions });
    const action = { type: 'deleteChat', id: '628111@s.whatsapp.net', at: 1_765_000_000_123, initial: true };

    sock.ev.emit('openwa.sync-action', action);
    // Another resync, which runs beside the sync after a link (a server_sync, the adapter's own on open), ends first.
    sock.ev.emit('openwa.sync-actions.done', { initial: false });
    expect(settleSyncedDeletions).not.toHaveBeenCalled();
    sock.ev.emit('openwa.sync-actions.done', { initial: true });

    expect(noteSyncAction).toHaveBeenCalledWith(action);
    expect(settleSyncedDeletions).toHaveBeenCalledTimes(1);
    expect(endSyncActions).not.toHaveBeenCalled();
    // A stop ends the socket before the resync that is still running reports its end.
    await engine.disconnect();
    expect(endSyncActions).toHaveBeenCalledWith(true);
    expect(sock.offSpy).toHaveBeenCalledWith('openwa.sync-action', expect.any(Function));
    expect(sock.offSpy).toHaveBeenCalledWith('openwa.sync-actions.done', expect.any(Function));
  });

  it("drops what a refused link's app-state sync left pending, settling none of it", async () => {
    const endSyncActions = jest.fn();
    const sock = makeFakeSock();
    const { engine } = await initLifecycleWithSocks([sock], { endSyncActions });

    await engine.logout({ refusedLink: true });

    expect(endSyncActions).toHaveBeenCalledWith(false);
  });

  it("keeps nothing of a refused link's first sync: none of its account's chat states reaches the store", async () => {
    const sock = makeFakeSock();
    const { engine, upsertChats } = await initLifecycleWithSocks([sock]);
    const update = { id: '628111@s.whatsapp.net', archived: true, conditional: () => undefined };
    Object.assign(sock.ev, { releaseFirstSyncChatUpdates: jest.fn(() => sock.ev.emit('chats.update', [update])) });

    await engine.logout({ refusedLink: true });

    expect(upsertChats).not.toHaveBeenCalledWith([update]);
  });

  it('does not settle first-sync updates or pending sync actions on acknowledged logout()', async () => {
    const endSyncActions = jest.fn();
    const sock = makeFakeSock();
    const { engine, upsertChats } = await initLifecycleWithSocks([sock], { endSyncActions });
    const update = { id: '628111@s.whatsapp.net', archived: true, conditional: () => undefined };
    const release = jest.fn(() => sock.ev.emit('chats.update', [update]));
    Object.assign(sock.ev, { releaseFirstSyncChatUpdates: release });

    await engine.logout();

    expect(release).not.toHaveBeenCalled();
    expect(upsertChats).not.toHaveBeenCalledWith([update]);
    expect(endSyncActions).toHaveBeenCalledWith(false);
    expect(endSyncActions).not.toHaveBeenCalledWith(true);
  });

  it('does not settle first-sync updates or pending sync actions on remote 401 loggedOut close', async () => {
    const endSyncActions = jest.fn();
    const onDisconnected = jest.fn();
    const sock = makeFakeSock();
    const { upsertChats } = await initLifecycleWithSocks([sock], {
      endSyncActions,
      getOnDisconnected: () => onDisconnected,
    });
    const update = { id: '628111@s.whatsapp.net', archived: true, conditional: () => undefined };
    const release = jest.fn(() => sock.ev.emit('chats.update', [update]));
    Object.assign(sock.ev, { releaseFirstSyncChatUpdates: release });

    sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(release).not.toHaveBeenCalled();
    expect(upsertChats).not.toHaveBeenCalledWith([update]);
    expect(endSyncActions).toHaveBeenCalledWith(false);
    expect(endSyncActions).not.toHaveBeenCalledWith(true);
  });

  it('flushes buffered events on a transient close before leaving READY', async () => {
    jest.useFakeTimers();
    try {
      const sock = makeFakeSock();
      const handleMessagesUpsert = jest.fn();
      const statusDuringUpsert: EngineStatus[] = [];
      const { engine } = await initLifecycleWithSocks([sock], {
        handleMessagesUpsert: event => {
          statusDuringUpsert.push(engine.getStatus());
          handleMessagesUpsert(event);
        },
      });
      sock.ev.emit('connection.update', { connection: 'open' });
      expect(engine.getStatus()).toBe(EngineStatus.READY);

      const bufferedEvent = {
        type: 'append',
        messages: [{ key: { id: 'OFFLINE-1', remoteJid: '628111@s.whatsapp.net', fromMe: false } }],
      };
      let buffering = true;
      const isBuffering = jest.fn(() => buffering);
      const flush = jest.fn(() => {
        buffering = false;
        sock.ev.emit('messages.upsert', bufferedEvent);
        return true;
      });
      Object.assign(sock.ev, { isBuffering, flush });

      sock.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 428 }, message: 'Connection Closed' } },
      });

      expect(isBuffering).toHaveBeenCalledTimes(1);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(handleMessagesUpsert).toHaveBeenCalledWith(bufferedEvent);
      expect(statusDuringUpsert).toEqual([EngineStatus.READY]);
      expect(engine.getStatus()).toBe(EngineStatus.INITIALIZING);

      await engine.disconnect();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['intentionalClose', 'intentional'],
    ['401 loggedOut', 401],
    ['acknowledged logout()', 'logout'],
    ['logout({ refusedLink: true })', 'refusedLink'],
  ] as const)('does not flush buffered events on %s', async (_label, cause) => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const sock = makeFakeSock();
      const handleMessagesUpsert = jest.fn();
      const { engine } = await initLifecycleWithSocks([sock], { handleMessagesUpsert });
      sock.ev.emit('connection.update', { connection: 'open' });

      const flush = jest.fn(() => {
        sock.ev.emit('messages.upsert', {
          type: 'append',
          messages: [{ key: { id: 'SHOULD-NOT-FLUSH', remoteJid: '628111@s.whatsapp.net', fromMe: false } }],
        });
        return true;
      });
      Object.assign(sock.ev, { isBuffering: jest.fn(() => true), flush });

      if (cause === 'intentional') {
        (engine as unknown as { teardown: AbortController }).teardown.abort();
        sock.ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 428 } } },
        });
      } else if (cause === 'logout' || cause === 'refusedLink') {
        Object.assign(sock, {
          authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
          query: jest.fn().mockResolvedValue({ tag: 'iq' }),
          generateMessageTag: () => 'tag-1',
        });
        await engine.logout(cause === 'refusedLink' ? { refusedLink: true } : {});
      } else {
        sock.ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: cause } } },
        });
      }

      expect(flush).not.toHaveBeenCalled();
      expect(handleMessagesUpsert).not.toHaveBeenCalled();
      await engine.destroy();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it.each([
    ['440 connectionReplaced', 440],
    ['403 forbidden', 403],
  ] as const)('flushes buffered events before tearing down on terminal %s', async (_label, statusCode) => {
    const sock = makeFakeSock();
    const calls: string[] = [];
    const onError = jest.fn();
    const bufferedEvent = {
      type: 'append',
      messages: [{ key: { id: `TERM-${statusCode}`, remoteJid: '628111@s.whatsapp.net', fromMe: false } }],
    };
    const handleMessagesUpsert = jest.fn(() => calls.push('upsert'));
    const { engine, fenceStoredWrites } = await initLifecycleWithSocks([sock], {
      handleMessagesUpsert,
      getOnError: () => onError,
    });
    fenceStoredWrites.mockImplementation(() => calls.push('fence'));
    sock.ev.emit('connection.update', { connection: 'open' });

    const flush = jest.fn(() => {
      sock.ev.emit('messages.upsert', bufferedEvent);
      return true;
    });
    Object.assign(sock.ev, { isBuffering: jest.fn(() => true), flush });

    sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode } } },
    });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(handleMessagesUpsert).toHaveBeenCalledWith(bufferedEvent);
    expect(calls).toEqual(['upsert', 'fence']);
    expect(engine.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledTimes(1);
    await engine.destroy();
  });

  it.each([
    ['disconnect()', (engine: BaileysLifecycle) => engine.disconnect()],
    ['destroy()', (engine: BaileysLifecycle) => engine.destroy()],
  ] as const)('%s hands the buffered batch on before it fences stored writes', async (_label, teardown) => {
    const sock = makeFakeSock();
    const calls: string[] = [];
    const bufferedEvent = {
      type: 'append',
      messages: [{ key: { id: 'TEARDOWN-1', remoteJid: '628111@s.whatsapp.net', fromMe: false } }],
    };
    const { engine, fenceStoredWrites } = await initLifecycleWithSocks([sock], {
      handleMessagesUpsert: () => calls.push('upsert'),
    });
    fenceStoredWrites.mockImplementation(() => calls.push('fence'));
    sock.ev.emit('connection.update', { connection: 'open' });
    Object.assign(sock.ev, {
      isBuffering: jest.fn(() => true),
      flush: jest.fn(() => {
        sock.ev.emit('messages.upsert', bufferedEvent);
        return true;
      }),
    });

    await teardown(engine);

    expect(calls).toEqual(['upsert', 'fence']);
  });

  it('logs with teardown context and continues if flushing buffered events throws on disconnect()', async () => {
    const sock = makeFakeSock();
    const warn = jest.fn();
    const logger = { log: jest.fn(), warn, error: jest.fn(), debug: jest.fn() };
    const { engine, fenceStoredWrites } = await initLifecycleWithSocks([sock], {
      logger,
    } as unknown as Partial<BaileysLifecycleHost>);
    sock.ev.emit('connection.update', { connection: 'open' });
    Object.assign(sock.ev, {
      isBuffering: jest.fn(() => true),
      flush: jest.fn(() => {
        throw new Error('flush exploded');
      }),
    });

    await engine.disconnect();

    expect(warn).toHaveBeenCalledWith(
      'Failed to flush buffered Baileys events on teardown',
      expect.objectContaining({ error: 'flush exploded' }),
    );
    expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
    expect(engine.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('a logout WhatsApp does not acknowledge hands the buffered batch on before it fences', async () => {
    const sock = makeFakeSock();
    Object.assign(sock, {
      authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
      query: jest.fn().mockRejectedValue(new Error('unlink timed out')),
      generateMessageTag: () => 'tag-1',
    });
    const calls: string[] = [];
    const { engine, fenceStoredWrites } = await initLifecycleWithSocks([sock], {
      handleMessagesUpsert: () => calls.push('upsert'),
    });
    fenceStoredWrites.mockImplementation(() => calls.push('fence'));
    sock.ev.emit('connection.update', { connection: 'open' });
    Object.assign(sock.ev, {
      isBuffering: jest.fn(() => true),
      flush: jest.fn(() => {
        sock.ev.emit('messages.upsert', {
          type: 'append',
          messages: [{ key: { id: 'LOGOUT-FAIL-1', remoteJid: '628111@s.whatsapp.net', fromMe: false } }],
        });
        return true;
      }),
    });

    await expect(engine.logout()).rejects.toThrow('unlink timed out');

    expect(calls).toEqual(['upsert', 'fence']);
  });

  it('an acknowledged unlink whose cleanup fails does not flush', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EACCES'));
    try {
      const sock = makeFakeSock();
      Object.assign(sock, {
        authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
        query: jest.fn().mockResolvedValue({ tag: 'iq' }),
        generateMessageTag: () => 'tag-1',
      });
      const flush = jest.fn();
      const { engine } = await initLifecycleWithSocks([sock]);
      sock.ev.emit('connection.update', { connection: 'open' });
      Object.assign(sock.ev, { isBuffering: jest.fn(() => true), flush });

      await expect(engine.logout()).rejects.toThrow('EACCES');

      expect(flush).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('logs and still reconnects if flushing buffered events throws on a transient close', async () => {
    jest.useFakeTimers();
    try {
      const sock = makeFakeSock();
      const warn = jest.fn();
      const logger = { log: jest.fn(), warn, error: jest.fn(), debug: jest.fn() };
      const { engine } = await initLifecycleWithSocks([sock], { logger } as unknown as Partial<BaileysLifecycleHost>);
      sock.ev.emit('connection.update', { connection: 'open' });
      Object.assign(sock.ev, {
        isBuffering: jest.fn(() => true),
        flush: jest.fn(() => {
          throw new Error('flush exploded');
        }),
      });

      sock.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 503 }, message: 'Service Unavailable' } },
      });

      expect(warn).toHaveBeenCalledWith(
        'Failed to flush buffered Baileys events on transient close',
        expect.objectContaining({ error: 'flush exploded' }),
      );
      expect(engine.getStatus()).toBe(EngineStatus.INITIALIZING);
      await engine.disconnect();
    } finally {
      jest.useRealTimers();
    }
  });

  it('tells the store when WhatsApp linked this device, from the identity the pairing stored in the credentials', async () => {
    const setLinkedAt = jest.fn();
    const sock = makeFakeSock();
    const details = Uint8Array.of(1, 2, 3);
    const account = { details };
    sock.authState.creds.account = account;
    const { engine } = await initLifecycleWithSocks([sock], { setLinkedAt });
    const decode = jest.fn(() => ({ timestamp: 1_765_180_000 }));
    (engine as unknown as { lib: unknown }).lib = { ...BaileysLib, proto: { ADVDeviceIdentity: { decode } } };

    sock.ev.emit('connection.update', { connection: 'open' });

    expect(decode).toHaveBeenCalledWith(details);
    expect(setLinkedAt).toHaveBeenLastCalledWith(1_765_180_000_000);
    // Credentials that hold no device identity name no link time.
    sock.authState.creds.account = {};
    sock.ev.emit('connection.update', { connection: 'open' });
    expect(setLinkedAt).toHaveBeenLastCalledWith(undefined);
  });

  it('ignores stale socket connection.update and ws events, and ignores non-close updates during intentionalClose', async () => {
    const sock1 = makeFakeSock();
    const sock2 = makeFakeSock();
    const { engine, onReady, onAccountRestriction, createdAgents } = await initLifecycleWithSocks([sock1, sock2]);

    // Trigger reconnect by invoking connect() directly to swap sock1 -> sock2.
    await (engine as unknown as { connect(): Promise<void> }).connect();
    expect(engine.sock).toBe(sock2);
    // Previous socket's proxy agent is destroyed when replaced.
    expect(createdAgents[0].destroy).toHaveBeenCalledTimes(1);

    // Late ws events on stale sock1 must be ignored.
    sock1.ws.emit('CB:notification,type:passkey_prologue_request');
    expect(onAccountRestriction).not.toHaveBeenCalled();

    // Direct connection.update for stale sock1 must be ignored.
    (
      engine as unknown as {
        handleConnectionUpdate: (update: { connection?: string }, sock?: unknown) => void;
      }
    ).handleConnectionUpdate({ connection: 'open' }, sock1);
    expect(onReady).not.toHaveBeenCalled();

    // During intentionalClose (e.g. while logout() awaits IQ response), non-close updates are ignored
    // while connection === 'close' transitions to DISCONNECTED.
    let resolveLogout!: (v: unknown) => void;
    sock2.query.mockReturnValueOnce(new Promise(r => (resolveLogout = r)));
    const logoutPromise = engine.logout();
    sock2.ev.emit('connection.update', { connection: 'open' });
    expect(onReady).not.toHaveBeenCalled();
    expect(engine.getStatus()).not.toBe(EngineStatus.READY);

    sock2.ev.emit('connection.update', { connection: 'close' });
    expect(engine.getStatus()).toBe(EngineStatus.DISCONNECTED);

    resolveLogout({ tag: 'iq' });
    await logoutPromise;
    expect(createdAgents[1].destroy).toHaveBeenCalledTimes(1);
  });

  it('makes handleRemoteLoggedOut one-shot and clears pending timers', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const sock = makeFakeSock();
      const { engine, onDisconnected, onCredentialTeardownStarted, fenceStoredWrites } = await initLifecycleWithSocks(
        [sock],
        {
          config: {
            sessionId: 'sess-fence',
            dbSessionId: 'db-fence',
            messageStore: { clearSession: jest.fn().mockResolvedValue(undefined) },
          } as unknown as BaileysLifecycleHost['config'],
        },
      );

      // Arm pairing window (2 timers), addressbook restore (1 timer), and reconnect timer (1 timer),
      // in addition to connectingTimer (1 timer) armed by connectInner.
      (engine as unknown as { status: EngineStatus }).status = EngineStatus.QR_READY;
      await engine.requestPairingCode('628123456789');
      (engine as unknown as { scheduleAddressbookRestore(s: unknown): void }).scheduleAddressbookRestore(sock);
      (engine as unknown as { scheduleReconnect(): void }).scheduleReconnect();
      expect(jest.getTimerCount()).toBe(5);

      const handleRemote = (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut.bind(
        engine,
      );
      await Promise.all([handleRemote(), handleRemote()]);

      expect(jest.getTimerCount()).toBe(0);
      expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
      expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
      expect(onDisconnected).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('drops queued held-chat microtasks when torn down before the microtask runs', async () => {
    const sock = makeFakeSock();
    const { engine, upsertChats } = await initLifecycleWithSocks([sock]);

    (engine as unknown as { hold(chat: { id: string }, merged: boolean): void }).hold(
      { id: '628111@s.whatsapp.net' },
      false,
    );
    await engine.disconnect();
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));

    expect(upsertChats).not.toHaveBeenCalled();
  });

  describe('the unread counts of the chats', () => {
    type Held = { hold(chat: { id: string; unreadCount: number }, merged: boolean): void };
    const LINKED = { me: { id: '628999:1@s.whatsapp.net' }, account: {} };
    /** A started engine over a chat state store that says when it is asked what, in `calls`. */
    const startCounting = async (store: Record<string, unknown> = {}, creds: Record<string, unknown> = LINKED) => {
      const calls: string[] = [];
      const sock = makeFakeSock();
      Object.assign(sock.authState, { creds: LINKED });
      const told = (what: string, answer?: unknown) => () => (calls.push(what), Promise.resolve(answer));
      const chatStateStore = {
        refreshSession: told('refresh'),
        unreadCounts: told('read', [{ chatId: '1@g.us', unreadCount: 3 }]),
        // Written for the last time: a later try could land on the counts of another node.
        flushUnread: (_sessionId: string, last?: boolean) => told(last ? 'flush' : 'flush, not the last')(),
        forgetUnread: told('forget'),
        clearSession: told('clear'),
        ...store,
      };
      const seedUnread = jest.fn(() => calls.push('seed'));
      const closeUnread = jest.fn();
      const warn = jest.fn();
      const { host, upsertChats } = makeConnectedHost({
        config: { sessionId: 's1', dbSessionId: 'db1', chatStateStore } as never,
        logger: { log: jest.fn(), warn, error: jest.fn(), debug: jest.fn() } as never,
        seedUnread,
        closeUnread,
      });
      const engine = new BaileysLifecycle(host);
      jest.mocked(BaileysLib.default).mockImplementation(() => {
        calls.push('socket');
        return sock as unknown as ReturnType<typeof BaileysLib.default>;
      });
      jest.mocked(useAtomicMultiFileAuthState).mockResolvedValue({
        state: { creds, keys: {} },
        saveCreds: jest.fn().mockResolvedValue(undefined),
      } as unknown as Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>);
      const { versionResolver } = engine as unknown as { versionResolver: BaileysVersionResolver };
      jest.spyOn(versionResolver, 'resolve').mockResolvedValue([2, 3000, 1]);
      await engine.initialize();
      return { engine, sock, calls, seedUnread, closeUnread, upsertChats, warn };
    };

    it('are taken up before the socket of an account linked at the start', async () => {
      const { engine, calls, seedUnread } = await startCounting();
      expect(calls).toEqual(['refresh', 'read', 'seed', 'socket']);
      expect(seedUnread).toHaveBeenCalledWith([{ chatId: '1@g.us', unreadCount: 3 }]);
      // Once: a later socket of the engine finds its own counts.
      await (engine as unknown as { connect(): Promise<void> }).connect();
      expect(calls.filter(call => call === 'read')).toHaveLength(1);
    });

    it('are read for no session without a linked account, and dropped once it is linked anew', async () => {
      const { sock, calls } = await startCounting({}, {});
      expect(calls).toEqual(['refresh', 'socket']);
      sock.ev.emit('connection.update', { isNewLogin: true });
      expect(calls).toEqual(['refresh', 'socket', 'forget']);
    });

    it('that cannot be read, or dropped, stop neither a start nor a link', async () => {
      const refused = () => Promise.reject(new Error('SQLITE_BUSY'));
      const { sock, warn, calls, seedUnread } = await startCounting({ unreadCounts: refused, forgetUnread: refused });
      expect(calls).toEqual(['refresh', 'socket']);
      expect(seedUnread).not.toHaveBeenCalled();
      sock.ev.emit('connection.update', { isNewLogin: true });
      await new Promise(resolve => setImmediate(resolve));
      expect(warn.mock.calls).toEqual([
        [expect.stringMatching(/Could not read the unread counts/), { sessionId: 's1', error: 'SQLITE_BUSY' }],
        [expect.stringMatching(/Could not drop the unread counts/), { sessionId: 's1', error: 'SQLITE_BUSY' }],
      ]);
    });

    it.each(['disconnect', 'destroy', 'forceDestroy'] as const)(
      'are written before %s ends, with what the buffer still held of them',
      async stop => {
        let written!: () => void;
        let handedOn: string[] = [];
        const { engine, sock, upsertChats, closeUnread } = await startCounting({
          flushUnread: () => {
            expect(closeUnread).not.toHaveBeenCalled();
            handedOn = upsertChats.mock.calls.flatMap(([chats]: [{ id: string }[]]) => chats.map(chat => chat.id));
            return new Promise<void>(resolve => (written = resolve));
          },
        });
        Object.assign(sock.ev, {
          isBuffering: () => true,
          flush: () => {
            // One chat is told at once; the other waits for the messages of its flush, which a microtask looks at.
            sock.ev.emit('chats.update', [{ id: '1@g.us', unreadCount: 1 }]);
            (engine as unknown as Held).hold({ id: '2@g.us', unreadCount: 2 }, false);
          },
        });

        let ended = false;
        const stopping = engine[stop]().then(() => (ended = true));
        await new Promise(resolve => setImmediate(resolve));
        expect(handedOn).toEqual(['1@g.us', '2@g.us']);
        // What is read from now on may already be another node's to count.
        expect(closeUnread).toHaveBeenCalledTimes(1);
        expect(ended).toBe(false);
        written();
        await stopping;
      },
    );

    it('hold no stop up for longer than a stop may take, where the database does not answer', async () => {
      const { engine, warn } = await startCounting({ flushUnread: () => new Promise<void>(() => undefined) });
      jest.useFakeTimers();
      try {
        let ended = false;
        const stopping = engine.disconnect().then(() => (ended = true));
        await jest.advanceTimersByTimeAsync(5_000); // half of what a teardown gets before it counts as failed
        expect(ended).toBe(true);
        await stopping;
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/unread counts were not written/),
          expect.objectContaining({ sessionId: 's1' }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('are written when WhatsApp does not acknowledge an unlink, and go with the account when it does', async () => {
      const refused = await startCounting();
      refused.calls.length = 0;
      refused.sock.query.mockRejectedValue(new Error('unlink timed out'));
      await expect(refused.engine.logout()).rejects.toThrow('unlink timed out');
      expect(refused.calls).toEqual(['flush']);

      const done = await startCounting();
      done.calls.length = 0;
      await done.engine.logout();
      expect(done.calls).toEqual(['clear']);

      // The account is gone all the same when its credentials cannot be removed.
      const left = await startCounting();
      left.calls.length = 0;
      jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EACCES'));
      await expect(left.engine.logout()).rejects.toThrow('EACCES');
      expect(left.calls).toEqual(['clear']);
    });

    it("of an account the session's binding refused are dropped, however its unlink ends", async () => {
      for (const answer of [Promise.resolve({ tag: 'iq' }), Promise.reject(new Error('unlink timed out'))]) {
        const { engine, sock, calls } = await startCounting();
        calls.length = 0;
        sock.query.mockReturnValue(answer);
        await engine.logout({ refusedLink: true }).catch(() => undefined);
        expect(calls).toEqual(['forget']);
      }
    });
  });

  it('drops stale held-chat microtasks across a real reconnect swap while allowing the new socket to flush', async () => {
    const sock1 = makeFakeSock();
    const sock2 = makeFakeSock();
    const { engine, upsertChats } = await initLifecycleWithSocks([sock1, sock2]);
    const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
    let releaseVersion!: (v: [number, number, number]) => void;
    jest.spyOn(resolver, 'resolve').mockImplementationOnce(
      () =>
        new Promise<[number, number, number]>(resolve => {
          releaseVersion = resolve;
        }),
    );

    const reconnect = (engine as unknown as { connect(): Promise<void> }).connect();
    while (!releaseVersion) await new Promise(resolve => setImmediate(resolve));

    // Resolve version first (queues connectInner continuation to swap sock1 -> sock2 and call resetHeldChats),
    // then synchronously queue a held chat from sock1 in the same turn so its microtask runs AFTER the swap.
    releaseVersion([2, 3000, 1]);
    (engine as unknown as { hold(chat: { id: string }, merged: boolean): void }).hold(
      { id: '628111@s.whatsapp.net' },
      false,
    );
    await reconnect;
    expect(engine.sock).toBe(sock2);
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));

    expect(upsertChats).not.toHaveBeenCalled();

    // A held chat queued on the new socket still flushes normally.
    (engine as unknown as { hold(chat: { id: string }, merged: boolean): void }).hold(
      { id: '628222@s.whatsapp.net' },
      false,
    );
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));

    const flattened = upsertChats.mock.calls.flatMap(([batch]) => batch as Array<{ id?: string }>);
    expect(flattened.map(c => c.id)).toEqual(['628222@s.whatsapp.net']);
  });

  it('destroys a newly created proxy agent if connectInner fails before adopting it', async () => {
    const { host } = makeConnectedHost();
    const engine = new BaileysLifecycle(host);
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    const destroySpy = jest.spyOn(HttpsProxyAgent.prototype, 'destroy');
    jest.mocked(useAtomicMultiFileAuthState).mockRejectedValueOnce(new Error('auth failed'));

    await expect(engine.initialize()).rejects.toThrow('auth failed');

    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it('destroys the proxy agent and cleans up socket if listener wiring throws during connectInner', async () => {
    const { host } = makeConnectedHost();
    const engine = new BaileysLifecycle(host);
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    const destroySpy = jest.spyOn(HttpsProxyAgent.prototype, 'destroy');
    const brokenSock = makeFakeSock();
    jest.spyOn(brokenSock.ev, 'on').mockImplementationOnce(() => {
      throw new Error('ev wire failure');
    });
    jest.mocked(BaileysLib.default).mockReturnValueOnce(brokenSock as unknown as ReturnType<typeof BaileysLib.default>);
    jest.mocked(useAtomicMultiFileAuthState).mockResolvedValueOnce({
      state: { creds: {}, keys: {} },
      saveCreds: jest.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>);
    const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
    jest.spyOn(resolver, 'resolve').mockResolvedValueOnce([2, 3000, 1]);

    await expect(engine.initialize()).rejects.toThrow('ev wire failure');

    expect(engine.sock).toBeNull();
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(brokenSock.end).toHaveBeenCalledWith(undefined);
  });

  it('destroys a newly created proxy agent if teardown occurs before connectInner adopts it', async () => {
    const { host } = makeConnectedHost();
    const engine = new BaileysLifecycle(host);
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    const destroySpy = jest.spyOn(HttpsProxyAgent.prototype, 'destroy');
    let releaseAuth!: () => void;
    jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseAuth = () =>
            resolve({
              state: { creds: {}, keys: {} },
              saveCreds: jest.fn(),
            } as unknown as Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>);
        }),
    );

    const init = engine.initialize();
    while (!releaseAuth) await new Promise(resolve => setImmediate(resolve));
    await engine.disconnect();
    releaseAuth();
    await init;

    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it.each([440, 403])(
    'detaches listeners, nulls sock, closes dispatcher, destroys proxy agent, and blocks follow-up close on terminal %i',
    async statusCode => {
      const sock = makeFakeSock();
      const { engine, createdAgents, onError } = await initLifecycleWithSocks([sock]);
      const dispatcher = engine.fetchDispatcher();
      if (!dispatcher) throw new Error('Expected proxy dispatcher');
      const closeDispatcher = jest.spyOn(dispatcher, 'close');
      sock.offSpy.mockClear();
      sock.removeAllListenersSpy.mockClear();

      sock.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode } } },
      });

      expect(engine.getStatus()).toBe(EngineStatus.FAILED);
      expect(engine.sock).toBeNull();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(sock.offSpy).toHaveBeenCalledTimes(20);
      expect(sock.removeAllListenersSpy).not.toHaveBeenCalled();
      expect(sock.end).toHaveBeenCalledWith(undefined);
      const lastDetachOrder = Math.max(...sock.offSpy.mock.invocationCallOrder);
      expect(lastDetachOrder).toBeLessThan(sock.end.mock.invocationCallOrder[0]);
      expect(createdAgents[0].destroy).toHaveBeenCalledTimes(1);
      expect(closeDispatcher).toHaveBeenCalledTimes(1);

      // Duplicate terminal close or a subsequent plain close must neither re-emit onError nor schedule reconnect.
      sock.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode } } },
      });
      sock.ev.emit('connection.update', { connection: 'close' });
      (engine as unknown as { handleConnectionUpdate(update: { connection?: string }): void }).handleConnectionUpdate({
        connection: 'close',
      });

      expect(engine.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalledTimes(1);
      expect((engine as unknown as { reconnectTimer?: unknown }).reconnectTimer).toBeUndefined();
    },
  );

  it.each([440, 403])(
    'aborts an in-flight connectInner and blocks subsequent initialize on terminal %i close',
    async statusCode => {
      const sock1 = makeFakeSock();
      const sock2 = makeFakeSock();
      const inboundLimiter = new ConcurrencyLimiter(1);
      const { engine, onError } = await initLifecycleWithSocks([sock1, sock2], { inboundLimiter });
      jest.mocked(BaileysLib.default).mockClear();

      let resolveSignal: AbortSignal | undefined;
      let releaseVersion!: (v: [number, number, number]) => void;
      const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
      jest.spyOn(resolver, 'resolve').mockImplementationOnce(
        (_lib, options?: ResolveOptions) =>
          new Promise<[number, number, number]>(resolve => {
            resolveSignal = options?.signal;
            releaseVersion = resolve;
          }),
      );

      const reconnect = (engine as unknown as { connect(): Promise<void> }).connect();
      while (!releaseVersion) await new Promise(resolve => setImmediate(resolve));
      expect(resolveSignal?.aborted).toBe(false);

      sock1.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode } } },
      });

      expect(resolveSignal?.aborted).toBe(true);
      expect(engine.getStatus()).toBe(EngineStatus.FAILED);
      expect(engine.sock).toBeNull();
      expect(onError).toHaveBeenCalledTimes(1);
      await expect(inboundLimiter.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);

      releaseVersion([2, 3000, 1]);
      await reconnect;

      expect(BaileysLib.default).not.toHaveBeenCalled();
      expect(engine.sock).toBeNull();
      expect(engine.getStatus()).toBe(EngineStatus.FAILED);

      // Re-initializing a terminally closed adapter must remain a no-op (never reopen on a closed limiter).
      await engine.initialize();
      expect(BaileysLib.default).not.toHaveBeenCalled();
      expect(engine.sock).toBeNull();
      expect(engine.getStatus()).toBe(EngineStatus.FAILED);
    },
  );

  it('aborts teardown on handleRemoteLoggedOut so concurrent connect and re-initialize cannot open a new socket', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const sock1 = makeFakeSock();
      const sock2 = makeFakeSock();
      const { engine } = await initLifecycleWithSocks([sock1, sock2]);
      jest.mocked(BaileysLib.default).mockClear();

      await (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut();

      // Re-initializing a single-use logged-out adapter must be a no-op.
      await engine.initialize();
      expect(engine.sock).toBeNull();
      expect(BaileysLib.default).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('discards an in-flight QR render if intentionalClose latches or status becomes FAILED or DISCONNECTED', async () => {
    const renderQr = jest.mocked(qrcode.toDataURL as (qr: string) => Promise<string>);
    const onQRCode = jest.fn();
    const sock = makeFakeSock();
    (sock as { user?: unknown }).user = undefined;
    const { engine } = await initLifecycleWithSocks([sock], { getOnQRCode: () => onQRCode });

    let finishRender!: (img: string) => void;
    renderQr.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          finishRender = resolve;
        }),
    );

    const pending = (engine as unknown as { handleQrCode(qr: string): Promise<void> }).handleQrCode('raw-qr');
    // Abort teardown while sock is still assigned and open (as during logout()).
    (engine as unknown as { teardown: AbortController }).teardown.abort();
    finishRender('data:image/png;base64,LATE');
    await pending;

    expect(engine.getQRCode()).toBeNull();
    expect(onQRCode).not.toHaveBeenCalled();

    // Also guard against terminal FAILED / DISCONNECTED even if teardown has not aborted.
    const sock2 = makeFakeSock();
    (sock2 as { user?: unknown }).user = undefined;
    const { engine: engine2 } = await initLifecycleWithSocks([sock2], { getOnQRCode: () => onQRCode });
    let finishRender2!: (img: string) => void;
    renderQr.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          finishRender2 = resolve;
        }),
    );
    const pending2 = (engine2 as unknown as { handleQrCode(qr: string): Promise<void> }).handleQrCode('raw-qr-2');
    (engine2 as unknown as { status: EngineStatus }).status = EngineStatus.FAILED;
    finishRender2('data:image/png;base64,LATE2');
    await pending2;

    expect(engine2.getQRCode()).toBeNull();
    expect(onQRCode).not.toHaveBeenCalled();
  });

  it('clears connecting before publishing this.sock so a microtask close during socket setup schedules reconnect', async () => {
    const sock = makeFakeSock();
    const onReconnecting = jest.fn();
    const mocks = makeConnectedHost({ getOnReconnecting: () => onReconnecting });
    const engine = new BaileysLifecycle(mocks.host);

    jest.mocked(BaileysLib.default).mockImplementation(() => {
      // Queued before connectInner() returns, so this microtask runs before connect()'s finally block.
      queueMicrotask(() => {
        sock.ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 515 } } },
        });
      });
      return sock as unknown as ReturnType<typeof BaileysLib.default>;
    });
    jest.mocked(useAtomicMultiFileAuthState).mockResolvedValue({
      state: { creds: { me: { id: '628999:1@s.whatsapp.net', name: 'Tester' }, account: {} }, keys: {} },
      saveCreds: jest.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof useAtomicMultiFileAuthState>>);
    const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
    jest.spyOn(resolver, 'resolve').mockResolvedValue([2, 3000, 1]);

    try {
      await engine.initialize();
      expect(onReconnecting).toHaveBeenCalledTimes(1);
      expect((engine as unknown as { reconnectTimer?: unknown }).reconnectTimer).toBeDefined();
    } finally {
      await engine.disconnect();
    }
  });
});

describe('BaileysLifecycle teardown fencing and dispatcher cleanup', () => {
  const makeHost = (inboundLimiter: ConcurrencyLimiter) => {
    const noCallback = (): undefined => undefined;
    const fenceStoredWrites = jest.fn();
    const dispatcher = {
      destroy: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const host = {
      authPath: '/nonexistent/openwa-lifecycle-teardown/session-s1',
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      config: { sessionId: 'sess-fence', dbSessionId: 'db-fence' },
      liveCalls: new Map(),
      inboundLimiter,
      fenceStoredWrites,
      getOnStateChanged: noCallback,
      getOnDisconnected: noCallback,
      getOnError: noCallback,
      getOnCredentialTeardownStarted: noCallback,
    } as unknown as BaileysLifecycleHost;
    return { host, fenceStoredWrites, dispatcher };
  };

  it('calls fenceStoredWrites and inboundLimiter.close on disconnect, destroy, and teardownTerminalClose', async () => {
    const limiter1 = new ConcurrencyLimiter(1);
    const h1 = makeHost(limiter1);
    const l1 = new BaileysLifecycle(h1.host);
    await l1.disconnect();
    expect(h1.fenceStoredWrites).toHaveBeenCalledTimes(1);
    await expect(limiter1.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);

    const limiter2 = new ConcurrencyLimiter(1);
    const h2 = makeHost(limiter2);
    const l2 = new BaileysLifecycle(h2.host);
    await l2.destroy();
    expect(h2.fenceStoredWrites).toHaveBeenCalledTimes(1);
    await expect(limiter2.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);

    const limiter3 = new ConcurrencyLimiter(1);
    const h3 = makeHost(limiter3);
    const l3 = new BaileysLifecycle(h3.host);
    const priv3 = l3 as unknown as {
      teardownTerminalClose(): void;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      connectingTimer?: ReturnType<typeof setTimeout>;
      addressbookTimer?: ReturnType<typeof setTimeout>;
      pairingTimers: ReturnType<typeof setTimeout>[];
    };
    const arm = () => {
      const t = setTimeout(() => undefined, 60_000);
      t.unref();
      return t;
    };
    priv3.reconnectTimer = arm();
    priv3.connectingTimer = arm();
    priv3.addressbookTimer = arm();
    priv3.pairingTimers = [arm()];
    priv3.teardownTerminalClose();
    expect(h3.fenceStoredWrites).toHaveBeenCalledTimes(1);
    expect(priv3.reconnectTimer).toBeUndefined();
    expect(priv3.connectingTimer).toBeUndefined();
    expect(priv3.addressbookTimer).toBeUndefined();
    expect(priv3.pairingTimers).toEqual([]);
    await expect(limiter3.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);
  });

  it('closes inboundLimiter on localSocketShutdown (logout) and handleRemoteLoggedOut', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const makeSock = () =>
      ({
        user: { id: '628999:1@s.whatsapp.net' },
        authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
        query: jest.fn().mockResolvedValue({ tag: 'iq' }),
        generateMessageTag: () => 'tag-1',
        end: jest.fn(),
        ev: { removeAllListeners: jest.fn() },
      }) as unknown as BaileysLifecycle['sock'];
    try {
      const limiterLocal = new ConcurrencyLimiter(1);
      const localHost = makeHost(limiterLocal);
      const localEngine = new BaileysLifecycle(localHost.host);
      localEngine.sock = makeSock();
      await localEngine.logout();
      expect(localHost.fenceStoredWrites).toHaveBeenCalledTimes(1);
      await expect(limiterLocal.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);

      const limiterFailedLogout = new ConcurrencyLimiter(1);
      const failedHost = makeHost(limiterFailedLogout);
      const failedEngine = new BaileysLifecycle(failedHost.host);
      const failingSock = makeSock();
      jest.mocked(failingSock!.query).mockRejectedValueOnce(new Error('iq timeout'));
      failedEngine.sock = failingSock;
      const closeSpy = jest.spyOn(limiterFailedLogout, 'close');
      await expect(failedEngine.logout()).rejects.toThrow('iq timeout');
      expect(failedHost.fenceStoredWrites).toHaveBeenCalledTimes(1);
      expect(failedHost.fenceStoredWrites.mock.invocationCallOrder[0]).toBeLessThan(
        closeSpy.mock.invocationCallOrder[0],
      );
      await expect(limiterFailedLogout.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);

      const limiterRemote = new ConcurrencyLimiter(1);
      const remoteHost = makeHost(limiterRemote);
      const remoteEngine = new BaileysLifecycle(remoteHost.host);
      remoteEngine.sock = makeSock();
      await (remoteEngine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut();
      expect(remoteHost.fenceStoredWrites).toHaveBeenCalledTimes(1);
      await expect(limiterRemote.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('ignores a duplicate close emitted while a reconnect is already connecting and clears any pending timer on open', () => {
    const limiter = new ConcurrencyLimiter(1);
    const { host } = makeHost(limiter);
    Object.assign(host, {
      extractPhone: () => '628999',
      getOnReady: () => undefined,
      getOnReconnecting: () => undefined,
      hydrateNames: jest.fn().mockResolvedValue(undefined),
      addLidMappings: jest.fn(),
    });
    const lifecycle = new BaileysLifecycle(host);
    const sock = {
      user: { id: '628999:1@s.whatsapp.net' },
      authState: { creds: { me: { name: 'Bot' } } },
      fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
      end: jest.fn(),
      ev: { removeAllListeners: jest.fn() },
    } as unknown as BaileysLifecycle['sock'];
    lifecycle.sock = sock;
    const priv = lifecycle as unknown as {
      connecting: boolean;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      handleConnectionUpdate(update: { connection?: string; lastDisconnect?: { error?: unknown } }, s?: unknown): void;
    };

    // Duplicate close arriving while connectInner() is awaiting auth/version must not arm a timer.
    priv.connecting = true;
    priv.handleConnectionUpdate({ connection: 'close', lastDisconnect: { error: new Error('drop') } }, sock);
    expect(priv.reconnectTimer).toBeUndefined();

    // Even if a reconnect timer somehow existed before open, connection 'open' clears it.
    priv.connecting = false;
    const staleTimer = setTimeout(() => undefined, 60_000);
    staleTimer.unref();
    priv.reconnectTimer = staleTimer;
    priv.handleConnectionUpdate({ connection: 'open' }, sock);
    expect(priv.reconnectTimer).toBeUndefined();
  });

  it('closes any pre-socket fetchDispatcher before throwing in pre-socket logout', async () => {
    const limiter = new ConcurrencyLimiter(1);
    const { host, dispatcher } = makeHost(limiter);
    const lifecycle = new BaileysLifecycle(host);
    (lifecycle as unknown as { dispatcher: unknown }).dispatcher = dispatcher;

    await expect(lifecycle.logout()).rejects.toThrow(/No live WhatsApp socket/);
    expect(dispatcher.close).toHaveBeenCalledTimes(1);
    expect((lifecycle as unknown as { dispatcher: unknown }).dispatcher).toBeUndefined();
  });

  it('runs localSocketShutdown on logout when sock is null before throwing, keeping auth state untouched', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const limiter = new ConcurrencyLimiter(1);
    const { host, fenceStoredWrites, dispatcher } = makeHost(limiter);
    const onStateChanged = jest.fn();
    const clearNumberIdCache = jest.fn();
    Object.assign(host, {
      getOnStateChanged: () => onStateChanged,
      clearNumberIdCache,
    });
    host.liveCalls.set('call-1', { callFrom: '628111@s.whatsapp.net', expiresAt: Date.now() + 60_000 });

    const lifecycle = new BaileysLifecycle(host);
    const proxyAgent = { destroy: jest.fn() };
    const priv = lifecycle as unknown as {
      status: EngineStatus;
      dispatcher: unknown;
      proxyAgent: unknown;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      connectingTimer?: ReturnType<typeof setTimeout>;
      addressbookTimer?: ReturnType<typeof setTimeout>;
      pairingTimers: ReturnType<typeof setTimeout>[];
    };
    priv.status = EngineStatus.INITIALIZING;
    priv.dispatcher = dispatcher;
    priv.proxyAgent = proxyAgent;
    let timerFired = false;
    const arm = () => {
      const t = setTimeout(() => {
        timerFired = true;
      }, 60_000);
      t.unref();
      return t;
    };
    priv.reconnectTimer = arm();
    priv.connectingTimer = arm();
    priv.addressbookTimer = arm();
    priv.pairingTimers = [arm()];

    try {
      expect(lifecycle.sock).toBeNull();
      await expect(lifecycle.logout()).rejects.toThrow(/No live WhatsApp socket/);

      expect(fenceStoredWrites).toHaveBeenCalledTimes(1);
      await expect(limiter.run(() => Promise.resolve('x'))).rejects.toThrow(/closed/i);
      expect(priv.reconnectTimer).toBeUndefined();
      expect(priv.connectingTimer).toBeUndefined();
      expect(priv.addressbookTimer).toBeUndefined();
      expect(priv.pairingTimers).toEqual([]);
      expect(timerFired).toBe(false);
      expect(proxyAgent.destroy).toHaveBeenCalledTimes(1);
      expect(priv.proxyAgent).toBeUndefined();
      expect(dispatcher.close).toHaveBeenCalledTimes(1);
      expect(priv.dispatcher).toBeUndefined();
      expect(host.liveCalls.size).toBe(0);
      expect(clearNumberIdCache).toHaveBeenCalledTimes(1);
      expect(lifecycle.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(onStateChanged).toHaveBeenCalledWith(EngineStatus.DISCONNECTED);
      expect(rmSpy).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('clearAuthState passes maxRetries/retryDelay to fs.promises.rm and fences + drains queued saveCreds before wiping', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-lifecycle-auth-'));
    const authPath = path.join(tmpRoot, 'session-1');
    const actualAuthStore = jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store');
    const realBaileys = jest.requireActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');

    try {
      const sock = {
        ev: new EventEmitter(),
        ws: Object.assign(new EventEmitter(), { isOpen: true, isConnecting: false }),
        user: { id: '628999:1@s.whatsapp.net' },
        authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
        query: jest.fn().mockResolvedValue({ tag: 'iq' }),
        generateMessageTag: () => 'tag-1',
        end: jest.fn(),
        fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
      };
      jest.mocked(BaileysLib.default).mockReturnValueOnce(sock as unknown as ReturnType<typeof BaileysLib.default>);

      let capturedSaveCreds!: () => Promise<void>;
      jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(async (folder, _lib, logger) => {
        const auth = await actualAuthStore.useAtomicMultiFileAuthState(
          folder,
          {
            initAuthCreds: () => ({ me: { id: '628999:1@s.whatsapp.net' }, account: {}, tag: 'old' }) as never,
            BufferJSON: realBaileys.BufferJSON,
            proto: realBaileys.proto,
          },
          logger,
        );
        capturedSaveCreds = auth.saveCreds;
        return auth;
      });

      const noCallback = (): undefined => undefined;
      const host = {
        authPath,
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
        config: { sessionId: 'sess-drain', dbSessionId: 'db-drain' },
        liveCalls: new Map(),
        fenceStoredWrites: jest.fn(),
        extractPhone: () => '628999',
        toNeutralJid: (j: string) => j,
        upsertContacts: jest.fn(),
        upsertChats: jest.fn(),
        removeChats: jest.fn(),
        seedStoredPreviews: jest.fn(),
        addLidMappings: jest.fn(),
        handleMessagesUpsert: jest.fn(),
        handleMessagesUpdate: jest.fn(),
        handleMessageReceiptUpdate: jest.fn(),
        logContactEvent: jest.fn(),
        handleGroupParticipantsUpdate: jest.fn(),
        handleGroupsUpdate: jest.fn(),
        handleGroupsUpsert: jest.fn(),
        handleGroupJoinRequest: jest.fn(),
        handleCallEvents: jest.fn(),
        handlePresenceUpdate: jest.fn(),
        captureHistoryMessages: jest.fn().mockResolvedValue(undefined),
        hydrateNames: jest.fn().mockResolvedValue(undefined),
        restoreAddressbookSnapshot: jest.fn().mockResolvedValue(undefined),
        getOnQRCode: noCallback,
        getOnReady: noCallback,
        getOnPushNameChanged: noCallback,
        getOnDisconnected: noCallback,
        getOnReconnecting: noCallback,
        getOnError: noCallback,
        getOnStateChanged: noCallback,
        getOnCredentialTeardownStarted: noCallback,
        getOnAccountRestriction: noCallback,
      } as unknown as BaileysLifecycleHost;

      const engine = new BaileysLifecycle(host);
      const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
      jest.spyOn(resolver, 'resolve').mockResolvedValueOnce([2, 3000, 1]);
      await engine.initialize();

      // Hold the first atomic rename in flight, then queue a second creds.update write behind it.
      const realRename = fs.promises.rename.bind(fs.promises);
      let releaseRename!: () => void;
      let renameReached!: () => void;
      const atRename = new Promise<void>(resolve => {
        renameReached = resolve;
      });
      jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
        renameReached();
        await new Promise<void>(resolve => {
          releaseRename = resolve;
        });
        return realRename(from, to);
      });
      const rmSpy = jest.spyOn(fs.promises, 'rm');

      const staleWrite1 = capturedSaveCreds();
      await atRename;
      const staleWrite2 = capturedSaveCreds();

      // Trigger remote 401 loggedOut while staleWrite1 is mid-rename and staleWrite2 is queued.
      const loggedOut = (engine as unknown as { handleRemoteLoggedOut(): Promise<void> }).handleRemoteLoggedOut();
      await new Promise(resolve => setImmediate(resolve));

      // rm must not race the in-flight rename.
      expect(rmSpy).not.toHaveBeenCalledWith(authPath, expect.anything());

      releaseRename();
      await Promise.all([staleWrite1, staleWrite2, loggedOut]);

      expect(rmSpy).toHaveBeenCalledWith(authPath, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 50,
      });
      expect(fs.existsSync(authPath)).toBe(false);

      // Immediate restart in the same folder: stale saveCreds from the unlinked socket cannot resurrect creds.json.
      const fresh = await actualAuthStore.useAtomicMultiFileAuthState(
        authPath,
        {
          initAuthCreds: () => ({ fresh: true }) as never,
          BufferJSON: realBaileys.BufferJSON,
          proto: realBaileys.proto,
        },
        host.logger,
      );
      await capturedSaveCreds();
      expect(fresh.state.creds).toEqual({ fresh: true });
      expect(fs.existsSync(path.join(authPath, 'creds.json'))).toBe(false);
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each(['disconnect', 'destroy', 'forceDestroy'] as const)(
    '%s fences queued auth writes and waits for in-flight saves to drain before resolving',
    async method => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `baileys-lifecycle-${method}-`));
      const authPath = path.join(tmpRoot, 'session-1');
      const actualAuthStore = jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store');
      const realBaileys = jest.requireActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');

      try {
        const sock = {
          ev: new EventEmitter(),
          ws: Object.assign(new EventEmitter(), { isOpen: true, isConnecting: false }),
          user: { id: '628999:1@s.whatsapp.net' },
          authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
          query: jest.fn().mockResolvedValue({ tag: 'iq' }),
          generateMessageTag: () => 'tag-1',
          end: jest.fn(),
          fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
        };
        jest.mocked(BaileysLib.default).mockReturnValueOnce(sock as unknown as ReturnType<typeof BaileysLib.default>);

        let capturedSaveCreds!: () => Promise<void>;
        jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(async (folder, _lib, logger) => {
          const auth = await actualAuthStore.useAtomicMultiFileAuthState(
            folder,
            {
              initAuthCreds: () => ({ me: { id: '628999:1@s.whatsapp.net' }, account: {}, tag: 'old' }) as never,
              BufferJSON: realBaileys.BufferJSON,
              proto: realBaileys.proto,
            },
            logger,
          );
          capturedSaveCreds = auth.saveCreds;
          return auth;
        });

        const noCallback = (): undefined => undefined;
        const host = {
          authPath,
          logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
          config: { sessionId: 'sess-teardown-drain', dbSessionId: 'db-teardown-drain' },
          liveCalls: new Map(),
          fenceStoredWrites: jest.fn(),
          extractPhone: () => '628999',
          toNeutralJid: (j: string) => j,
          upsertContacts: jest.fn(),
          upsertChats: jest.fn(),
          removeChats: jest.fn(),
          seedStoredPreviews: jest.fn(),
          addLidMappings: jest.fn(),
          handleMessagesUpsert: jest.fn(),
          handleMessagesUpdate: jest.fn(),
          handleMessageReceiptUpdate: jest.fn(),
          logContactEvent: jest.fn(),
          handleGroupParticipantsUpdate: jest.fn(),
          handleGroupsUpdate: jest.fn(),
          handleGroupsUpsert: jest.fn(),
          handleGroupJoinRequest: jest.fn(),
          handleCallEvents: jest.fn(),
          handlePresenceUpdate: jest.fn(),
          captureHistoryMessages: jest.fn().mockResolvedValue(undefined),
          hydrateNames: jest.fn().mockResolvedValue(undefined),
          restoreAddressbookSnapshot: jest.fn().mockResolvedValue(undefined),
          getOnQRCode: noCallback,
          getOnReady: noCallback,
          getOnPushNameChanged: noCallback,
          getOnDisconnected: noCallback,
          getOnReconnecting: noCallback,
          getOnError: noCallback,
          getOnStateChanged: noCallback,
          getOnCredentialTeardownStarted: noCallback,
          getOnAccountRestriction: noCallback,
        } as unknown as BaileysLifecycleHost;

        const engine = new BaileysLifecycle(host);
        const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
        jest.spyOn(resolver, 'resolve').mockResolvedValueOnce([2, 3000, 1]);
        await engine.initialize();

        const realRename = fs.promises.rename.bind(fs.promises);
        let releaseRename!: () => void;
        let renameReached!: () => void;
        const atRename = new Promise<void>(resolve => {
          renameReached = resolve;
        });
        jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
          renameReached();
          await new Promise<void>(resolve => {
            releaseRename = resolve;
          });
          return realRename(from, to);
        });

        const inFlightSave = capturedSaveCreds();
        await atRename;

        let teardownResolved = false;
        const tearingDown = engine[method]().then(() => {
          teardownResolved = true;
        });
        await new Promise(resolve => setImmediate(resolve));
        expect(teardownResolved).toBe(false);

        releaseRename();
        await Promise.all([inFlightSave, tearingDown]);
        expect(teardownResolved).toBe(true);

        // Removing the directory after teardown must leave no files recreated by late writes.
        fs.rmSync(authPath, { recursive: true, force: true });
        await capturedSaveCreds();
        expect(fs.existsSync(authPath)).toBe(false);
      } finally {
        jest.restoreAllMocks();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it('fences auth writes on terminal 440/403 close and failed logout', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-lifecycle-terminal-fence-'));
    const actualAuthStore = jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store');
    const realBaileys = jest.requireActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');

    try {
      for (const scenario of ['terminal-440', 'failed-logout'] as const) {
        const authPath = path.join(tmpRoot, scenario);
        const sock = {
          ev: new EventEmitter(),
          ws: Object.assign(new EventEmitter(), { isOpen: true, isConnecting: false }),
          user: { id: '628999:1@s.whatsapp.net' },
          authState: { creds: { me: { id: '628999:1@s.whatsapp.net' }, account: {} } },
          query: jest.fn().mockRejectedValue(new Error('timeout')),
          generateMessageTag: () => 'tag-1',
          end: jest.fn(),
          fetchAccountReachoutTimelock: jest.fn().mockResolvedValue(undefined),
        };
        jest.mocked(BaileysLib.default).mockReturnValueOnce(sock as unknown as ReturnType<typeof BaileysLib.default>);

        let capturedSaveCreds!: () => Promise<void>;
        jest.mocked(useAtomicMultiFileAuthState).mockImplementationOnce(async (folder, _lib, logger) => {
          const auth = await actualAuthStore.useAtomicMultiFileAuthState(
            folder,
            {
              initAuthCreds: () => ({ me: { id: '628999:1@s.whatsapp.net' }, account: {} }) as never,
              BufferJSON: realBaileys.BufferJSON,
              proto: realBaileys.proto,
            },
            logger,
          );
          capturedSaveCreds = auth.saveCreds;
          return auth;
        });

        const noCallback = (): undefined => undefined;
        const host = {
          authPath,
          logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
          config: { sessionId: `sess-${scenario}`, dbSessionId: `db-${scenario}` },
          liveCalls: new Map(),
          fenceStoredWrites: jest.fn(),
          extractPhone: () => '628999',
          toNeutralJid: (j: string) => j,
          upsertContacts: jest.fn(),
          upsertChats: jest.fn(),
          removeChats: jest.fn(),
          seedStoredPreviews: jest.fn(),
          addLidMappings: jest.fn(),
          handleMessagesUpsert: jest.fn(),
          handleMessagesUpdate: jest.fn(),
          handleMessageReceiptUpdate: jest.fn(),
          logContactEvent: jest.fn(),
          handleGroupParticipantsUpdate: jest.fn(),
          handleGroupsUpdate: jest.fn(),
          handleGroupsUpsert: jest.fn(),
          handleGroupJoinRequest: jest.fn(),
          handleCallEvents: jest.fn(),
          handlePresenceUpdate: jest.fn(),
          captureHistoryMessages: jest.fn().mockResolvedValue(undefined),
          hydrateNames: jest.fn().mockResolvedValue(undefined),
          restoreAddressbookSnapshot: jest.fn().mockResolvedValue(undefined),
          getOnQRCode: noCallback,
          getOnReady: noCallback,
          getOnPushNameChanged: noCallback,
          getOnDisconnected: noCallback,
          getOnReconnecting: noCallback,
          getOnError: noCallback,
          getOnStateChanged: noCallback,
          getOnCredentialTeardownStarted: noCallback,
          getOnAccountRestriction: noCallback,
        } as unknown as BaileysLifecycleHost;

        const engine = new BaileysLifecycle(host);
        const resolver = (engine as unknown as { versionResolver: BaileysVersionResolver }).versionResolver;
        jest.spyOn(resolver, 'resolve').mockResolvedValueOnce([2, 3000, 1]);
        await engine.initialize();

        if (scenario === 'terminal-440') {
          sock.ev.emit('connection.update', {
            connection: 'close',
            lastDisconnect: { error: { output: { statusCode: 440 } } },
          });
        } else {
          await expect(engine.logout()).rejects.toThrow('timeout');
        }

        fs.rmSync(authPath, { recursive: true, force: true });
        await capturedSaveCreds();
        expect(fs.existsSync(authPath)).toBe(false);
      }
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
