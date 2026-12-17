import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { Client } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { OPENWA_WWEBJS_PAIRED_MARKER, OPENWA_WWEBJS_UNPAIRED_MARKER, wwjsAuthDir } from '../auth-dir-paths';
import { __resetWebVersionCache } from '../wa-web-version';
import type { WwebjsLifecycle } from './wwebjs-lifecycle';

describe('whatsapp-web.js pairing markers', () => {
  const SESSION_ID = 'sess-markers';
  let dataDir: string;
  let profileDir: string;
  let initSpy: jest.SpyInstance;

  beforeEach(() => {
    __resetWebVersionCache();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-markers-'));
    profileDir = wwjsAuthDir(dataDir, SESSION_ID);
    initSpy = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    initSpy.mockRestore();
    jest.restoreAllMocks();
    __resetWebVersionCache();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const createAdapter = () =>
    new WhatsAppWebJsAdapter({
      sessionId: SESSION_ID,
      sessionDataPath: dataDir,
      puppeteer: {},
    });

  const attachFakeClient = (adapter: WhatsAppWebJsAdapter, extra: Record<string, unknown> = {}) => {
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: '628111@c.us', user: '628111', server: 'c.us' }, pushname: 'Alice' },
      destroy: jest.fn().mockResolvedValue(undefined),
      logout: jest.fn().mockResolvedValue(undefined),
      ...extra,
    });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.setupEventHandlers();
    return client;
  };

  it('writes .openwa-unpaired before Chromium launches on a fresh or empty profile dir', async () => {
    const adapter = createAdapter();
    await adapter.initialize({});

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
  });

  it('writes .openwa-unpaired when the profile dir already exists but is empty', async () => {
    fs.mkdirSync(profileDir, { recursive: true });
    const adapter = createAdapter();
    await adapter.initialize({});

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
  });

  it('does not overwrite an existing legacy non-empty profile dir or an already paired profile', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    const legacyAdapter = createAdapter();
    await legacyAdapter.initialize({});

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);

    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const pairedAdapter = createAdapter();
    await pairedAdapter.initialize({});

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(false);
  });

  it('writes .openwa-paired and removes .openwa-unpaired on authenticated', async () => {
    const adapter = createAdapter();
    await adapter.initialize({});
    const client = (adapter as unknown as { client: EventEmitter }).client;

    client.emit('authenticated');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(false);
    await adapter.destroy();
  });

  it('writes .openwa-paired and removes .openwa-unpaired on ready even without an earlier authenticated event', async () => {
    const adapter = createAdapter();
    await adapter.initialize({});
    const client = (adapter as unknown as { client: EventEmitter & { info?: unknown; eventsAttached?: boolean } })
      .client;
    client.eventsAttached = true;
    client.info = { wid: { _serialized: '628111@c.us', user: '628111', server: 'c.us' }, pushname: 'Alice' };

    client.emit('ready');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(false);
    await adapter.destroy();
  });

  it('removes .openwa-paired and writes .openwa-unpaired on auth_failure while the profile dir exists', () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();
    const client = attachFakeClient(adapter);

    client.emit('auth_failure', 'session invalid');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
  });

  it('removes .openwa-paired and writes .openwa-unpaired on remote disconnected LOGOUT before async rm completes', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const adapter = createAdapter();
    const client = attachFakeClient(adapter);

    client.emit('disconnected', 'LOGOUT');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
    await Promise.resolve();
  });

  it('removes .openwa-paired and writes .openwa-unpaired after logout() if the profile dir still exists', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();
    attachFakeClient(adapter);

    await adapter.logout();

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
  });

  it('does not recreate the profile dir after logout() already removed it', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();
    attachFakeClient(adapter, {
      logout: jest.fn(() => {
        fs.rmSync(profileDir, { recursive: true, force: true });
        return Promise.resolve();
      }),
    });

    await adapter.logout();

    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it('flips .openwa-paired to .openwa-unpaired when a qr event fires', () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();
    const client = attachFakeClient(adapter);

    client.emit('qr', 'qr-payload');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
  });

  it('writes .openwa-unpaired on a legacy pre-marker profile dir when a qr event fires', () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    const adapter = createAdapter();
    const client = attachFakeClient(adapter);

    client.emit('qr', 'qr-payload');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
  });

  it.each(['UNPAIRED', 'UNPAIRED_IDLE'] as const)(
    'removes .openwa-paired and writes .openwa-unpaired on disconnected %s without clearing LocalAuth',
    reason => {
      fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
      fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const adapter = createAdapter();
      const client = attachFakeClient(adapter);

      client.emit('disconnected', reason);

      expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
      expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
      expect(rmSpy).not.toHaveBeenCalled();
    },
  );

  it('writes .openwa-unpaired and removes .openwa-paired when clearLocalAuth fails leaving the profile dir behind', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EBUSY: resource busy or locked'));
    const adapter = createAdapter();

    await (adapter as unknown as { stuckAuth: { clearLocalAuth: () => Promise<void> } }).stuckAuth.clearLocalAuth();

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
  });

  it('does not recreate the profile dir when clearLocalAuth rejects after the dir is already absent', async () => {
    jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EIO: i/o error'));
    const adapter = createAdapter();

    await (adapter as unknown as { stuckAuth: { clearLocalAuth: () => Promise<void> } }).stuckAuth.clearLocalAuth();

    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it('clears local auth and marks unpaired on logout({ refusedLink: true }) when no live client exists', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();

    await expect(adapter.logout({ refusedLink: true })).rejects.toThrow('No live WhatsApp Web client');

    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it('keeps local auth intact on ordinary logout() when no live client exists', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();

    await expect(adapter.logout()).rejects.toThrow('No live WhatsApp Web client');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(false);
  });

  it('destroys the client then clears local auth on logout({ refusedLink: true }) failure', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const order: string[] = [];
    const adapter = createAdapter();
    const stuckAuth = (adapter as unknown as { stuckAuth: { clearLocalAuth: () => Promise<void> } }).stuckAuth;
    const origClear = stuckAuth.clearLocalAuth.bind(stuckAuth);
    jest.spyOn(stuckAuth, 'clearLocalAuth').mockImplementation(async () => {
      order.push('clearLocalAuth');
      await origClear();
    });
    attachFakeClient(adapter, {
      logout: jest.fn().mockRejectedValue(new Error('Evaluation failed')),
      destroy: jest.fn(() => {
        order.push('destroy');
        return Promise.resolve();
      }),
    });

    await expect(adapter.logout({ refusedLink: true })).rejects.toThrow('Evaluation failed');

    expect(order).toEqual(['destroy', 'clearLocalAuth']);
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it('marks unpaired and preserves the logout error when clearLocalAuth fails on refusedLink', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();
    const stuckAuth = (adapter as unknown as { stuckAuth: { clearLocalAuth: () => Promise<void> } }).stuckAuth;
    jest.spyOn(stuckAuth, 'clearLocalAuth').mockRejectedValueOnce(new Error('EBUSY'));
    attachFakeClient(adapter, {
      logout: jest.fn().mockRejectedValue(new Error('Target closed')),
    });

    await expect(adapter.logout({ refusedLink: true })).rejects.toThrow('Target closed');

    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(true);
  });

  it('leaves local auth and paired marker intact on ordinary logout() failure so the operator can retry', async () => {
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
    const adapter = createAdapter();
    const stuckAuth = (adapter as unknown as { stuckAuth: { clearLocalAuth: () => Promise<void> } }).stuckAuth;
    const clearSpy = jest.spyOn(stuckAuth, 'clearLocalAuth');
    attachFakeClient(adapter, {
      logout: jest.fn().mockRejectedValue(new Error('Network down')),
    });

    await expect(adapter.logout()).rejects.toThrow('Network down');

    expect(clearSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, OPENWA_WWEBJS_UNPAIRED_MARKER))).toBe(false);
  });

  it('mints a non-empty token in .openwa-paired, keeps it across repeated authenticated/ready events, and mints a new token after unlink', async () => {
    const adapter = createAdapter();
    await adapter.initialize({});
    const client = (adapter as unknown as { client: EventEmitter & { info?: unknown; eventsAttached?: boolean } })
      .client;
    client.eventsAttached = true;
    client.info = { wid: { _serialized: '628111@c.us', user: '628111', server: 'c.us' }, pushname: 'Alice' };

    client.emit('authenticated');
    const markerPath = path.join(profileDir, OPENWA_WWEBJS_PAIRED_MARKER);
    const token1 = fs.readFileSync(markerPath, 'utf8').trim();
    expect(token1.length).toBeGreaterThan(0);

    client.emit('ready');
    expect(fs.readFileSync(markerPath, 'utf8').trim()).toBe(token1);

    client.emit('disconnected', 'UNPAIRED');
    expect(fs.existsSync(markerPath)).toBe(false);
    await adapter.destroy();

    const relinkAdapter = createAdapter();
    await relinkAdapter.initialize({});
    const relinkClient = (relinkAdapter as unknown as { client: EventEmitter }).client;
    relinkClient.emit('authenticated');
    const token2 = fs.readFileSync(markerPath, 'utf8').trim();
    expect(token2.length).toBeGreaterThan(0);
    expect(token2).not.toBe(token1);

    await relinkAdapter.destroy();
  });
});
