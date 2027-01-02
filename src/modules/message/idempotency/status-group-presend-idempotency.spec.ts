jest.mock('../../../common/media/load-remote-media', () => {
  const actual = jest.requireActual<typeof import('../../../common/media/load-remote-media')>(
    '../../../common/media/load-remote-media',
  );
  return {
    ...actual,
    loadRemoteMediaBuffer: jest.fn(),
  };
});

import { BadRequestException } from '@nestjs/common';
import type { WASocket } from '@whiskeysockets/baileys';
import { type Client } from 'whatsapp-web.js';
import { BaileysStatus, type BaileysStatusHost } from '../../../engine/adapters/baileys-status';
import { WwebjsStatus } from '../../../engine/adapters/wwebjs-status';
import { BaileysGroups, type BaileysGroupsHost } from '../../../engine/adapters/baileys-groups';
import { WwebjsGroups } from '../../../engine/adapters/wwebjs-groups';
import type { WwebjsEngineHost } from '../../../engine/adapters/wwebjs-host';
import { EngineRegistry } from '../../../engine/engine-registry.service';
import type { IWhatsAppEngine } from '../../../engine/interfaces/whatsapp-engine.interface';
import { StatusService } from '../../status/status.service';
import type { StatusStoreService } from '../../status-store/status-store.service';
import type { StorageService } from '../../../common/storage/storage.service';
import type { HookManager } from '../../../core/hooks';
import { GroupService } from '../../group/group.service';
import type { SendPacingService } from '../send-pacing.service';
import { runIdempotentSend } from './run-idempotent-send';
import type { SendIdempotencyService } from './send-idempotency.service';
import { EngineNotReadyError } from '../../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../../common/errors/engine-page-reloading.error';
import { EngineRefusedError } from '../../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../../common/errors/engine-transport.error';
import { provesNothingSent } from '../../../common/errors/engine-not-sent.error';
import { loadRemoteMediaBuffer } from '../../../common/media/load-remote-media';

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const MEMBER = '628111111111@c.us';
const RECIPIENTS = ['628111111111@c.us'];
const GID = '120363000000000003@g.us';
const NEW_GROUP_LOADABLE = 'WAWebNewGroupFlowLoadable';

function makeStatefulIdempotencyStore() {
  const records = new Map<string, { status: 'pending' | 'completed' | 'failed'; body?: unknown }>();
  const mocks = {
    claim: jest.fn(({ sessionId, key }: { sessionId: string; key: string }) => {
      const composite = `${sessionId}:${key}`;
      const existing = records.get(composite);
      if (!existing) {
        records.set(composite, { status: 'pending' });
        return Promise.resolve({ kind: 'claimed' as const, id: composite });
      }
      if (existing.status === 'completed') return Promise.resolve({ kind: 'replay' as const, body: existing.body });
      if (existing.status === 'failed') return Promise.resolve({ kind: 'outcome_unknown' as const });
      return Promise.resolve({ kind: 'in_progress' as const });
    }),
    handOver: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn((id: string, body: unknown) => {
      records.set(id, { status: 'completed', body });
      return Promise.resolve();
    }),
    release: jest.fn((id: string) => {
      records.delete(id);
      return Promise.resolve();
    }),
    markFailed: jest.fn((id: string) => {
      records.set(id, { status: 'failed' });
      return Promise.resolve();
    }),
  };
  return { mocks, store: mocks as unknown as SendIdempotencyService };
}

function makeStatusService(engine: Partial<IWhatsAppEngine>) {
  const engines = new EngineRegistry();
  engines.set('s1', engine as IWhatsAppEngine);
  const hookManager = {
    execute: jest.fn((_event: string, data: unknown) => Promise.resolve({ continue: true, data })),
  };
  const pacing = {
    handOver: (_: string, send: () => unknown) => send(),
    assertSendAllowed: jest.fn().mockResolvedValue(undefined),
    recordSendFailure: jest.fn(),
    recordSendSuccess: jest.fn(),
  };
  const service = new StatusService(
    engines,
    hookManager as unknown as HookManager,
    {} as StatusStoreService,
    {} as StorageService,
    pacing as unknown as SendPacingService,
  );
  return { service, pacing };
}

function makeGroupService(engine: Partial<IWhatsAppEngine>) {
  const engines = new EngineRegistry();
  engines.set('s1', engine as IWhatsAppEngine);
  const reservation = { coldCount: 1, dayStartMs: 0 };
  const pacing = {
    assertReachoutAllowed: jest.fn().mockResolvedValue(reservation),
    refundGroupReachouts: jest.fn(),
  };
  const service = new GroupService(engines, pacing as unknown as SendPacingService);
  return { service, pacing, reservation };
}

function makeWwebjsHost(overrides: Partial<WwebjsEngineHost> = {}): WwebjsEngineHost {
  return {
    config: { sessionId: 's1', sessionDataPath: './data/sessions', puppeteer: {} },
    logger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as WwebjsEngineHost['logger'],
    ensureReady: jest.fn(),
    getClient: jest.fn(),
    isPageTransportError: jest.fn().mockReturnValue(false),
    reportIfPageTransportError: jest.fn(),
    navigationCount: jest.fn().mockReturnValue(0),
    ensureNotChannelRecipient: jest.fn(),
    getNumberId: jest.fn(),
    capInboundMediaFor: jest.fn(),
    getCallbacks: jest.fn().mockReturnValue({}),
    ...overrides,
  };
}

describe('Pre-send rejections on status and group creation release Idempotency-Key', () => {
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
    jest.clearAllMocks();
  });

  describe('BaileysStatus via StatusService', () => {
    function makeBaileysHost(overrides: Partial<BaileysStatusHost> = {}): BaileysStatusHost {
      const socket = {
        sendMessage: jest.fn().mockResolvedValue({ key: { id: 'ST-1' }, messageTimestamp: 1700000000 }),
        waUploadToServer: jest.fn(),
      } as unknown as WASocket;
      return {
        sessionProxyUrl: () => undefined,
        ensureReady: jest.fn(),
        getSocket: jest.fn().mockReturnValue(socket),
        getSocketOrNull: jest.fn().mockReturnValue(socket),
        toEngineJid: (jid: string) => jid.replace('@c.us', '@s.whatsapp.net'),
        normalizedSelfJid: () => '628999999999@s.whatsapp.net',
        toUnixSeconds: (ts: number) => ts,
        rememberOwnSend: jest.fn(),
        newChangeId: jest.fn(),
        ...overrides,
      };
    }

    it('releases the key when ensureReady refuses postTextStatus, and a retry after ready succeeds', async () => {
      let ready = false;
      const host = makeBaileysHost({
        ensureReady: jest.fn(() => {
          if (!ready) throw new EngineNotReadyError();
        }),
      });
      const delegate = new BaileysStatus(host);
      const { service } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-ready', route: 'send-text', body: { text: 'hi' } },
        () => service.postTextStatus('s1', 'hi', { recipients: RECIPIENTS }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-bs-ready');
      expect(mocks.markFailed).not.toHaveBeenCalled();

      ready = true;
      const retry = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-ready', route: 'send-text', body: { text: 'hi' } },
        () => service.postTextStatus('s1', 'hi', { recipients: RECIPIENTS }),
      );
      expect(retry.replayed).toBe(false);
      expect(mocks.complete).toHaveBeenCalledTimes(1);
    });

    it('releases the key when getSocket refuses postImageStatus before send', async () => {
      const host = makeBaileysHost({
        getSocket: jest.fn(() => {
          throw new EngineNotReadyError();
        }),
      });
      const delegate = new BaileysStatus(host);
      const { service } = makeStatusService({
        postImageStatus: (media, opts) => delegate.postImageStatus(media, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-sock', route: 'send-image', body: {} },
        () =>
          service.postImageStatus('s1', { base64: PNG_1X1_BASE64, mimetype: 'image/png' }, { recipients: RECIPIENTS }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-bs-sock');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it.each([
      ['text', (svc: StatusService) => svc.postTextStatus('s1', 'hi', { recipients: [] })],
      [
        'image',
        (svc: StatusService) =>
          svc.postImageStatus('s1', { base64: PNG_1X1_BASE64, mimetype: 'image/png' }, { recipients: [] }),
      ],
    ])('releases the key when recipients is empty on %s status', async (kind, call) => {
      const host = makeBaileysHost();
      const delegate = new BaileysStatus(host);
      const { service } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
        postImageStatus: (media, opts) => delegate.postImageStatus(media, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: `k-bs-empty-${kind}`, route: `send-${kind}`, body: {} },
        () => call(service),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(err)).toBe(true);
      expect(mocks.release).toHaveBeenCalledWith(`s1:k-bs-empty-${kind}`);
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when the socket is replaced while remote media is fetched', async () => {
      const first = { sendMessage: jest.fn(), waUploadToServer: jest.fn() } as unknown as WASocket;
      const later = { sendMessage: jest.fn(), waUploadToServer: jest.fn() } as unknown as WASocket;
      let current = first;
      jest.mocked(loadRemoteMediaBuffer).mockImplementationOnce(() => {
        current = later;
        return Promise.resolve({ data: Buffer.from(PNG_1X1_BASE64, 'base64'), mimetype: 'image/png' });
      });
      const host = makeBaileysHost({
        getSocket: jest.fn(() => current),
        getSocketOrNull: jest.fn(() => current),
      });
      const delegate = new BaileysStatus(host);
      const { service } = makeStatusService({
        postImageStatus: (media, opts) => delegate.postImageStatus(media, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-swap', route: 'send-image', body: {} },
        () =>
          service.postImageStatus(
            's1',
            { url: 'https://cdn.example.com/pic.png', mimetype: 'image/png' },
            { recipients: RECIPIENTS },
          ),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(first.sendMessage).not.toHaveBeenCalled();
      expect(later.sendMessage).not.toHaveBeenCalled();
      expect(mocks.release).toHaveBeenCalledWith('s1:k-bs-swap');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('keeps the key failed when the socket swaps mid-sendMessage after hand-over', async () => {
      let current: WASocket | null = null;
      const first = {
        sendMessage: jest.fn(() => {
          current = null;
          return Promise.reject(new Error('socket closed mid-relay'));
        }),
        waUploadToServer: jest.fn(),
      } as unknown as WASocket;
      current = first;
      const host = makeBaileysHost({
        getSocket: jest.fn(() => first),
        getSocketOrNull: jest.fn(() => current),
      });
      const delegate = new BaileysStatus(host);
      const { service } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-mid', route: 'send-text', body: {} },
        () => service.postTextStatus('s1', 'hi', { recipients: RECIPIENTS }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(false);
      expect(mocks.markFailed).toHaveBeenCalledWith('s1:k-bs-mid');
      expect(mocks.release).not.toHaveBeenCalled();
    });

    it('releases the key and counts toward the breaker when WhatsApp refuses a group status with 403', async () => {
      const settle = jest.fn();
      const waitForMessage = jest
        .fn()
        .mockResolvedValueOnce({ tag: 'ack', attrs: { class: 'message', error: '479' } })
        .mockResolvedValueOnce({ tag: 'ack', attrs: { class: 'message' } });
      const socket = {
        sendMessage: jest.fn().mockResolvedValue({ key: { id: '3EB0GRP' }, messageTimestamp: 1700000000 }),
        waUploadToServer: jest.fn(),
        waitForMessage,
      } as unknown as WASocket;
      const host = makeBaileysHost({
        getSocket: jest.fn().mockReturnValue(socket),
        getSocketOrNull: jest.fn().mockReturnValue(socket),
        newChangeId: jest.fn().mockResolvedValue('3EB0GRP'),
      });
      const delegate = new BaileysStatus(host);
      const { service, pacing } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
      });
      pacing.assertSendAllowed.mockResolvedValue(settle);
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-grp-403', route: 'send-text', body: { text: 'hi', groupId: GID } },
        () => service.postTextStatus('s1', 'hi', { groupId: GID }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineRefusedError);
      expect(provesNothingSent(err)).toBe(true);
      expect(pacing.recordSendFailure).toHaveBeenCalledWith('s1');
      expect(settle).toHaveBeenCalledTimes(1);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-bs-grp-403');
      expect(mocks.markFailed).not.toHaveBeenCalled();

      const retry = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bs-grp-403', route: 'send-text', body: { text: 'hi', groupId: GID } },
        () => service.postTextStatus('s1', 'hi', { groupId: GID }),
      );
      expect(retry.replayed).toBe(false);
      expect(mocks.complete).toHaveBeenCalledTimes(1);
    });
  });

  describe('WwebjsStatus via StatusService', () => {
    it('releases the key when ensureReady throws EnginePageReloadingError on postTextStatus', async () => {
      const host = makeWwebjsHost({
        ensureReady: jest.fn(() => {
          throw new EnginePageReloadingError();
        }),
      });
      const delegate = new WwebjsStatus(host);
      const { service } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-ws-reload', route: 'send-text', body: {} },
        () => service.postTextStatus('s1', 'hi', { recipients: [] }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(err)).toBe(true);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-ws-reload');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when client() throws EngineNotReadyError before postTextStatus sends', async () => {
      const host = makeWwebjsHost({
        getClient: jest.fn(() => {
          throw new EngineNotReadyError();
        }),
      });
      const delegate = new WwebjsStatus(host);
      const { service } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-ws-client', route: 'send-text', body: {} },
        () => service.postTextStatus('s1', 'hi', { recipients: [] }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-ws-client');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when the session disconnects while toMessageMedia is fetching', async () => {
      let stopped = false;
      jest.mocked(loadRemoteMediaBuffer).mockImplementationOnce(() => {
        stopped = true;
        return Promise.resolve({ data: Buffer.from(PNG_1X1_BASE64, 'base64'), mimetype: 'image/png' });
      });
      const sendMessage = jest.fn();
      const host = makeWwebjsHost({
        ensureReady: jest.fn(() => {
          if (stopped) throw new EngineNotReadyError();
        }),
        getClient: jest.fn(() => {
          if (stopped) throw new EngineNotReadyError();
          return { sendMessage } as unknown as Client;
        }),
      });
      const delegate = new WwebjsStatus(host);
      const { service } = makeStatusService({
        postImageStatus: (media, opts) => delegate.postImageStatus(media, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-ws-media-stop', route: 'send-image', body: {} },
        () =>
          service.postImageStatus(
            's1',
            { url: 'https://cdn.example.com/pic.png', mimetype: 'image/png' },
            { recipients: [] },
          ),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(mocks.release).toHaveBeenCalledWith('s1:k-ws-media-stop');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('keeps the key failed when the page reloads during client.sendMessage', async () => {
      let navs = 0;
      const sendMessage = jest.fn(() => {
        navs = 1;
        return Promise.reject(new Error('Execution context was destroyed, most likely because of a navigation.'));
      });
      const host = makeWwebjsHost({
        getClient: jest.fn().mockReturnValue({ sendMessage }),
        navigationCount: jest.fn(() => navs),
      });
      const delegate = new WwebjsStatus(host);
      const { service } = makeStatusService({
        postTextStatus: (text, opts) => delegate.postTextStatus(text, opts),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-ws-mid', route: 'send-text', body: {} },
        () => service.postTextStatus('s1', 'hi', { recipients: [] }),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(false);
      expect(mocks.markFailed).toHaveBeenCalledWith('s1:k-ws-mid');
      expect(mocks.release).not.toHaveBeenCalled();
    });
  });

  describe('BaileysGroups.createGroup via GroupService', () => {
    // WhatsApp's answer to a create.
    const created = {
      tag: 'iq',
      attrs: { type: 'result' },
      content: [
        {
          tag: 'group',
          attrs: { id: GID, subject: 'Team' },
          content: [{ tag: 'participant', attrs: { jid: '628999999999@s.whatsapp.net', type: 'superadmin' } }],
        },
      ],
    };

    function makeBaileysGroupsHost(overrides: Partial<BaileysGroupsHost> = {}): BaileysGroupsHost {
      const socket = { query: jest.fn().mockResolvedValue(created) } as unknown as WASocket;
      return {
        sessionProxyUrl: () => undefined,
        ensureReady: jest.fn(),
        getSocket: jest.fn().mockReturnValue(socket),
        logger: {
          debug: jest.fn(),
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        } as unknown as BaileysGroupsHost['logger'],
        toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
        toEngineJid: (jid: string) => jid.replace('@c.us', '@s.whatsapp.net'),
        normalizedSelfJid: () => '628999999999@s.whatsapp.net',
        phoneOfLid: jest.fn().mockResolvedValue(null),
        lidOfPhone: jest.fn().mockResolvedValue(null),
        addLidMappings: jest.fn(),
        loadLib: jest.fn(),
        newChangeId: jest.fn(),
        ...overrides,
      };
    }

    it('releases the key and refunds pacing when a step ahead of the create fails', async () => {
      for (const [label, override] of [
        [
          'ensureReady',
          {
            ensureReady: jest.fn(() => {
              throw new EngineNotReadyError();
            }),
          },
        ],
        [
          'getSocket',
          {
            getSocket: jest.fn(() => {
              throw new EngineNotReadyError();
            }),
          },
        ],
        ['phoneOfLid', { phoneOfLid: jest.fn().mockRejectedValue(new EngineNotReadyError()) }],
      ] as const) {
        const host = makeBaileysGroupsHost(override);
        const delegate = new BaileysGroups(host);
        const { service, pacing, reservation } = makeGroupService({
          createGroup: (name, participants) => delegate.createGroup(name, participants),
        });
        const { mocks, store } = makeStatefulIdempotencyStore();

        const err = await runIdempotentSend(
          store,
          { sessionId: 's1', key: `k-bg-${label}`, route: 'create', body: {} },
          () => service.createGroup('s1', 'Team', [MEMBER, '111111111111111@lid']),
        ).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(EngineNotReadyError);
        expect(provesNothingSent(err)).toBe(true);
        expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
        expect(mocks.release).toHaveBeenCalledWith(`s1:k-bg-${label}`);
        expect(mocks.markFailed).not.toHaveBeenCalled();
      }
    });

    it('releases the key and refunds pacing when WhatsApp refuses the create with 403, and a retry succeeds', async () => {
      const query = jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('not-authorized'), { isBoom: true, data: 403 }))
        .mockResolvedValueOnce(created);
      const host = makeBaileysGroupsHost({
        getSocket: jest.fn().mockReturnValue({ query }),
      });
      const delegate = new BaileysGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(store, { sessionId: 's1', key: 'k-bg-403', route: 'create', body: {} }, () =>
        service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineRefusedError);
      expect(provesNothingSent(err)).toBe(true);
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-bg-403');
      expect(mocks.markFailed).not.toHaveBeenCalled();

      const retry = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-bg-403', route: 'create', body: {} },
        () => service.createGroup('s1', 'Team', [MEMBER]),
      );
      expect(retry.replayed).toBe(false);
      expect(retry.body).toMatchObject({ id: GID, name: 'Team' });
      expect(mocks.complete).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['WA 408 timeout', Object.assign(new Error('timed out'), { isBoom: true, data: 408 })],
      [
        '428 connection closed',
        Object.assign(new Error('Connection Closed'), { isBoom: true, data: null, output: { statusCode: 428 } }),
      ],
    ])('keeps the key failed and keeps pacing charged on %s during the create', async (label, boom) => {
      const query = jest.fn().mockRejectedValueOnce(boom);
      const host = makeBaileysGroupsHost({
        getSocket: jest.fn().mockReturnValue({ query }),
      });
      const delegate = new BaileysGroups(host);
      const { service, pacing } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      await expect(
        runIdempotentSend(store, { sessionId: 's1', key: `k-bg-${label}`, route: 'create', body: {} }, () =>
          service.createGroup('s1', 'Team', [MEMBER]),
        ),
      ).rejects.toBe(boom);

      expect(pacing.refundGroupReachouts).not.toHaveBeenCalled();
      expect(mocks.markFailed).toHaveBeenCalledWith(`s1:k-bg-${label}`);
      expect(mocks.release).not.toHaveBeenCalled();
    });
  });

  describe('WwebjsGroups.createGroup via GroupService', () => {
    it('releases the key and refunds pacing when ensureReady throws EnginePageReloadingError at entry', async () => {
      const host = makeWwebjsHost({
        ensureReady: jest.fn(() => {
          throw new EnginePageReloadingError();
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-wg-entry', route: 'create', body: {} },
        () => service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(err)).toBe(true);
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-wg-entry');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when page() throws EngineNotReadyError inside the check for the create job', async () => {
      const host = makeWwebjsHost({
        getClient: jest.fn(() => {
          throw new EngineNotReadyError();
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(store, { sessionId: 's1', key: 'k-wg-page', route: 'create', body: {} }, () =>
        service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-wg-page');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when a navigation interrupts the check for the create job', async () => {
      const createGroup = jest.fn();
      const host = makeWwebjsHost({
        getClient: jest.fn().mockReturnValue({
          createGroup,
          pupPage: {
            evaluate: jest
              .fn()
              .mockRejectedValue(new Error('Execution context was destroyed, most likely because of a navigation.')),
          },
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(store, { sessionId: 's1', key: 'k-wg-nav', route: 'create', body: {} }, () =>
        service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(err)).toBe(true);
      expect(createGroup).not.toHaveBeenCalled();
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-wg-nav');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when bundleNotLoaded throws EnginePageReloadingError after a navigation', async () => {
      let navs = 0;
      g.window = {
        require: (name: string) => {
          if (name === NEW_GROUP_LOADABLE) {
            return {
              requireBundle: () => {
                navs = 1;
                return Promise.reject(new Error('chunk failed during reload'));
              },
            };
          }
          throw new Error(`Requiring unknown module "${name}"`);
        },
      };
      const createGroup = jest.fn();
      const host = makeWwebjsHost({
        navigationCount: jest.fn(() => navs),
        getClient: jest.fn().mockReturnValue({
          createGroup,
          pupPage: {
            evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
          },
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-wg-bundle-nav', route: 'create', body: {} },
        () => service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(err)).toBe(true);
      expect(createGroup).not.toHaveBeenCalled();
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-wg-bundle-nav');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when throwIfNavigatedSince throws EnginePageReloadingError after missing bundle', async () => {
      let navs = 0;
      g.window = {
        require: (name: string) => {
          if (name === NEW_GROUP_LOADABLE) {
            navs = 1;
          }
          throw new Error(`Requiring unknown module "${name}"`);
        },
      };
      const createGroup = jest.fn();
      const host = makeWwebjsHost({
        navigationCount: jest.fn(() => navs),
        getClient: jest.fn().mockReturnValue({
          createGroup,
          pupPage: {
            evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
          },
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(
        store,
        { sessionId: 's1', key: 'k-wg-nav-since', route: 'create', body: {} },
        () => service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(err)).toBe(true);
      expect(createGroup).not.toHaveBeenCalled();
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-wg-nav-since');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('releases the key when the session stops between the check for the create job and client.createGroup', async () => {
      g.window = {
        require: (name: string) => {
          if (name === 'WAWebGroupCreateJob') return { createGroup: jest.fn() };
          throw new Error(`Requiring unknown module "${name}"`);
        },
      };
      const createGroup = jest.fn();
      let clientCalls = 0;
      const host = makeWwebjsHost({
        getClient: jest.fn(() => {
          clientCalls += 1;
          if (clientCalls === 1) {
            return {
              createGroup,
              pupPage: {
                evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
              },
            } as unknown as Client;
          }
          throw new EngineNotReadyError();
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      const err = await runIdempotentSend(store, { sessionId: 's1', key: 'k-wg-gap', route: 'create', body: {} }, () =>
        service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EngineNotReadyError);
      expect(provesNothingSent(err)).toBe(true);
      expect(createGroup).not.toHaveBeenCalled();
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith('s1:k-wg-gap');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it('keeps the key failed when the create itself fails without saying why', async () => {
      const wid = { server: 'c.us' };
      const modules: Record<string, unknown> = {
        WAWebGroupCreateJob: { createGroup: () => Promise.reject(new Error('unknown failure')) },
        WAWebWidFactory: { createWid: () => wid },
        WAWebQueryExistsJob: { queryWidExists: () => Promise.resolve({ wid }) },
      };
      g.window = {
        WWebJS: { getChat: jest.fn(), enforceLidAndPnRetrieval: jest.fn() },
        require: (name: string) => {
          if (modules[name]) return modules[name];
          throw new Error(`Requiring unknown module "${name}"`);
        },
      };
      const host = makeWwebjsHost({
        getClient: jest.fn().mockReturnValue({
          pupPage: {
            evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
          },
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();

      await expect(
        runIdempotentSend(store, { sessionId: 's1', key: 'k-wg-post', route: 'create', body: {} }, () =>
          service.createGroup('s1', 'Team', [MEMBER]),
        ),
      ).rejects.toThrow(/unknown failure/);

      expect(pacing.refundGroupReachouts).not.toHaveBeenCalled();
      expect(mocks.markFailed).toHaveBeenCalledWith('s1:k-wg-post');
      expect(mocks.release).not.toHaveBeenCalled();
    });

    it.each([403, 423])('releases the key and refunds pacing when WhatsApp answers %s', async status => {
      const wid = { server: 'c.us' };
      const refusal = Object.assign(new Error('refused'), { name: 'ServerStatusCodeError', status });
      const modules: Record<string, unknown> = {
        WAWebGroupCreateJob: { createGroup: () => Promise.reject(refusal) },
        WAWebWidFactory: { createWid: () => wid },
        WAWebQueryExistsJob: { queryWidExists: () => Promise.resolve({ wid }) },
      };
      g.window = {
        WWebJS: { getChat: jest.fn(), enforceLidAndPnRetrieval: jest.fn() },
        require: (name: string) => {
          if (modules[name]) return modules[name];
          throw new Error(`Requiring unknown module "${name}"`);
        },
      };
      const host = makeWwebjsHost({
        getClient: jest.fn().mockReturnValue({
          pupPage: {
            evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
          },
        }),
      });
      const delegate = new WwebjsGroups(host);
      const { service, pacing, reservation } = makeGroupService({
        createGroup: (name, participants) => delegate.createGroup(name, participants),
      });
      const { mocks, store } = makeStatefulIdempotencyStore();
      const key = `k-wg-${status}`;

      const err = await runIdempotentSend(store, { sessionId: 's1', key, route: 'create', body: {} }, () =>
        service.createGroup('s1', 'Team', [MEMBER]),
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(status === 403 ? EngineRefusedError : EngineTransportError);
      expect(provesNothingSent(err)).toBe(true);
      expect(pacing.refundGroupReachouts).toHaveBeenCalledWith('s1', reservation);
      expect(mocks.release).toHaveBeenCalledWith(`s1:${key}`);
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });
  });
});
