// A plain-object copy of fs, so a test can spy on existsSync (the real module's exports are not configurable).
jest.mock('fs', () => ({ __esModule: true, ...jest.requireActual<typeof import('fs')>('fs') }));
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EngineFactory } from './engine.factory';
import { ConfigService } from '@nestjs/config';
import { PluginLoaderService, PluginType } from '../core/plugins';
import { BaileysMessageStoreService } from './adapters/baileys-message-store.service';
import { LidMappingStoreService } from './identity/lid-mapping-store.service';
import { ChatStateStoreService } from './adapters/baileys-chat-state-store.service';
import type { StoredChatPreviewService } from './adapters/baileys-stored-chat-previews.service';
import type { BaileysPlugin } from './builtin/baileys';
import {
  baileysAuthDir,
  OPENWA_WWEBJS_PAIRED_MARKER,
  OPENWA_WWEBJS_UNPAIRED_MARKER,
  wwjsAuthDir,
} from './auth-dir-paths';

describe('EngineFactory', () => {
  // The auth-dir key is Session.id (#1597), so the on-disk assertions below use a UUID and build the
  // expected paths with the same helpers the adapters use.
  const SESSION_ID = '8f5b1d9e-0c4a-4e21-9d6b-2a7c3f0e1b44';
  const engineBlob = {
    type: 'whatsapp-web.js',
    sessionDataPath: '/var/data/sessions',
    puppeteer: { headless: true, args: ['--no-sandbox'], executablePath: '/usr/bin/chromium-browser' },
  };
  const buildConfigService = (overrides: Record<string, unknown> = {}): ConfigService => {
    const values: Record<string, unknown> = {
      'engine.type': 'whatsapp-web.js',
      'engine.sessionDataPath': '/var/data/sessions',
      'engine.puppeteer.headless': true,
      'engine.puppeteer.args': ['--no-sandbox'],
      'engine.puppeteer.executablePath': '/usr/bin/chromium-browser',
      engine: engineBlob,
      ...overrides,
    };
    return { get: jest.fn((key: string) => values[key]) } as unknown as ConfigService;
  };

  const buildMessageStore = (): BaileysMessageStoreService =>
    ({ put: jest.fn(), getMessage: jest.fn(), clearSession: jest.fn() }) as unknown as BaileysMessageStoreService;

  const buildLidStore = (): LidMappingStoreService =>
    ({
      getCached: jest.fn(),
      lidsForPhone: jest.fn().mockReturnValue([]),
      remember: jest.fn().mockResolvedValue(undefined),
      releaseSession: jest.fn().mockResolvedValue(undefined),
    }) as unknown as LidMappingStoreService;

  const buildChatStateStore = (): ChatStateStoreService =>
    ({
      get: jest.fn(),
      remember: jest.fn().mockResolvedValue(undefined),
      reload: jest.fn().mockResolvedValue(undefined),
    }) as unknown as ChatStateStoreService;

  it('refuses to create an engine for an unsafe session key (path-traversal into the auth dir)', () => {
    const createEngine = jest.fn().mockReturnValue({});
    const pluginLoader = {
      getPlugin: jest.fn().mockReturnValue({ instance: { type: PluginType.ENGINE, createEngine } }),
    } as unknown as PluginLoaderService;
    const factory = new EngineFactory(
      buildConfigService(),
      pluginLoader,
      buildMessageStore(),
      buildLidStore(),
      buildChatStateStore(),
    );

    expect(() => factory.create({ sessionId: '../../etc', dbSessionId: 'db-1' })).toThrow(/unsafe session key/i);
    expect(() => factory.create({ sessionId: 'a/b', dbSessionId: 'db-1' })).toThrow(/unsafe session key/i);
    expect(createEngine).not.toHaveBeenCalled();
  });

  it('passes ONLY engine-neutral fields to createEngine (no Puppeteer leak)', () => {
    const createEngine = jest.fn().mockReturnValue({});
    const pluginInstance = { type: PluginType.ENGINE, createEngine };
    const pluginLoader = {
      getPlugin: jest.fn().mockReturnValue({ instance: pluginInstance }),
    } as unknown as PluginLoaderService;
    // create() makes both auth dirs, so the bases live under a temp root rather than the default
    // ./data/baileys of the checkout and a /var/data the suite may be able to write as root.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-factory-neutral-'));
    try {
      const factory = new EngineFactory(
        buildConfigService({
          'engine.sessionDataPath': path.join(tmp, 'sessions'),
          'engine.baileys.authDir': path.join(tmp, 'baileys'),
        }),
        pluginLoader,
        buildMessageStore(),
        buildLidStore(),
        buildChatStateStore(),
      );
      factory.create({ sessionId: 'sess-1', dbSessionId: 'db-1', proxyUrl: 'http://p', proxyType: 'http' });

      // Plain-object (not objectContaining) assertion: any browser key (headless/puppeteerArgs/
      // executablePath) leaking into the per-call config would fail this exact match. The auth-dir
      // bases are the deliberate exception, pinned below.
      expect(createEngine).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        dbSessionId: 'db-1',
        proxyUrl: 'http://p',
        proxyType: 'http',
        sessionDataPath: path.join(tmp, 'sessions'),
        authDir: path.join(tmp, 'baileys'),
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // The adapters used to read these bases from the plugin config, which a PUT /api/plugins/:id/config
  // override can move, while this factory hardens and purges the dirs under the env-derived bases.
  // Credentials then landed in a directory never made owner-only and never removed on delete.
  it('hands the engine the same auth-dir bases it hardens and purges', () => {
    const createEngine = jest.fn().mockReturnValue({});
    const pluginLoader = {
      getPlugin: jest.fn().mockReturnValue({
        instance: { type: PluginType.ENGINE, createEngine },
        config: { sessionDataPath: '/data/other', baileys: { authDir: '/data/other' } },
      }),
    } as unknown as PluginLoaderService;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-factory-bases-'));
    try {
      const factory = new EngineFactory(
        buildConfigService({
          'engine.sessionDataPath': path.join(tmp, 'sessions'),
          'engine.baileys.authDir': path.join(tmp, 'baileys'),
        }),
        pluginLoader,
        buildMessageStore(),
        buildLidStore(),
        buildChatStateStore(),
      );

      factory.create({ sessionId: SESSION_ID, dbSessionId: SESSION_ID });

      const passed = (createEngine.mock.calls[0] as [{ sessionDataPath: string; authDir: string }])[0];
      expect(wwjsAuthDir(passed.sessionDataPath, SESSION_ID)).toBe(wwjsAuthDir(path.join(tmp, 'sessions'), SESSION_ID));
      expect(baileysAuthDir(passed.authDir, SESSION_ID)).toBe(baileysAuthDir(path.join(tmp, 'baileys'), SESSION_ID));
      expect(fs.existsSync(wwjsAuthDir(passed.sessionDataPath, SESSION_ID))).toBe(true);
      expect(fs.existsSync(baileysAuthDir(passed.authDir, SESSION_ID))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('registers the built-in engine with the opaque engine config blob (#219 guarantee moves to context.config)', async () => {
    const registerBuiltInPlugin = jest.fn();
    const pluginLoader = {
      registerBuiltInPlugin,
      enablePlugin: jest.fn().mockResolvedValue(undefined),
      getPlugin: jest.fn(),
    } as unknown as PluginLoaderService;

    const factory = new EngineFactory(
      buildConfigService(),
      pluginLoader,
      buildMessageStore(),
      buildLidStore(),
      buildChatStateStore(),
    );
    await factory.onModuleInit();

    expect(registerBuiltInPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'whatsapp-web.js', type: PluginType.ENGINE }),
      expect.anything(),
      engineBlob,
    );
  });

  it('registers the built-in baileys engine alongside whatsapp-web.js with the opaque config blob', async () => {
    const registerBuiltInPlugin = jest.fn();
    const pluginLoader = {
      registerBuiltInPlugin,
      enablePlugin: jest.fn().mockResolvedValue(undefined),
      getPlugin: jest.fn(),
    } as unknown as PluginLoaderService;

    const factory = new EngineFactory(
      buildConfigService(),
      pluginLoader,
      buildMessageStore(),
      buildLidStore(),
      buildChatStateStore(),
    );
    await factory.onModuleInit();

    const registeredIds = registerBuiltInPlugin.mock.calls.map(call => (call as [{ id: string }])[0].id);
    expect(registeredIds).toContain('whatsapp-web.js');
    expect(registeredIds).toContain('baileys');
  });

  it('gives the baileys engine the stored chat previews it lists after a restart', async () => {
    const registerBuiltInPlugin = jest.fn();
    const pluginLoader = {
      registerBuiltInPlugin,
      enablePlugin: jest.fn().mockResolvedValue(undefined),
      getPlugin: jest.fn(),
    } as unknown as PluginLoaderService;
    const storedChatPreviews = { latestPerChat: jest.fn() } as unknown as StoredChatPreviewService;

    await new EngineFactory(
      buildConfigService(),
      pluginLoader,
      buildMessageStore(),
      buildLidStore(),
      buildChatStateStore(),
      storedChatPreviews,
    ).onModuleInit();

    const [, plugin] = registerBuiltInPlugin.mock.calls.find(
      call => (call as [{ id: string }])[0].id === 'baileys',
    ) as [unknown, BaileysPlugin];
    const engine = plugin.createEngine({ sessionId: SESSION_ID, dbSessionId: SESSION_ID, authDir: '/nonexistent' });
    expect((engine as unknown as { config: { storedChatPreviews: unknown } }).config.storedChatPreviews).toBe(
      storedChatPreviews,
    );
  });

  describe('create() with no usable engine plugin', () => {
    let tmpRoot: string;
    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-missing-'));
    });
    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const missing: Array<[string, unknown]> = [
      ['no plugin', undefined],
      ['a plugin without an instance', { instance: undefined }],
      ['a non-engine plugin', { instance: { type: PluginType.EXTENSION } }],
    ];

    describe.each(['whatsapp-web.js', 'baileys'])('ENGINE_TYPE=%s', engineType => {
      it.each(missing)('throws for %s instead of building another engine', (_label, entry) => {
        const pluginLoader = {
          getPlugin: jest.fn().mockReturnValue(entry),
        } as unknown as PluginLoaderService;
        const factory = new EngineFactory(
          buildConfigService({
            'engine.type': engineType,
            'engine.sessionDataPath': path.join(tmpRoot, 'sessions'),
            'engine.baileys.authDir': path.join(tmpRoot, 'baileys'),
          }),
          pluginLoader,
          buildMessageStore(),
          buildLidStore(),
          buildChatStateStore(),
        );
        const create = () => factory.create({ sessionId: SESSION_ID, dbSessionId: SESSION_ID });
        expect(create).toThrow(`Engine '${engineType}' is not registered; cannot start the session.`);
      });
    });
  });

  describe('create() makes the session credential directories owner-only', () => {
    let tmpRoot: string;

    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-create-'));
    });
    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const buildTmpFactory = (preLoosen?: boolean) => {
      const sessionDataPath = path.join(tmpRoot, 'sessions');
      const authDir = path.join(tmpRoot, 'baileys');
      // An upgrade reuses the dirs a previous install left world-readable (default umask); fresh
      // installs have no dirs at all. Both must end at 0o700 after create().
      if (preLoosen) {
        fs.mkdirSync(wwjsAuthDir(sessionDataPath, SESSION_ID), { recursive: true, mode: 0o755 });
        fs.mkdirSync(baileysAuthDir(authDir, SESSION_ID), { recursive: true, mode: 0o755 });
      }
      const createEngine = jest.fn().mockReturnValue({});
      const pluginLoader = {
        getPlugin: jest.fn().mockReturnValue({ instance: { type: PluginType.ENGINE, createEngine } }),
      } as unknown as PluginLoaderService;
      const factory = new EngineFactory(
        buildConfigService({
          'engine.sessionDataPath': sessionDataPath,
          'engine.baileys.authDir': authDir,
        }),
        pluginLoader,
        buildMessageStore(),
        buildLidStore(),
        buildChatStateStore(),
      );
      return {
        factory,
        wwjsDir: wwjsAuthDir(sessionDataPath, SESSION_ID),
        baileysDir: baileysAuthDir(authDir, SESSION_ID),
      };
    };

    it.each([false, true])('hardens both engine shapes on a %s install', preLoosen => {
      const { factory, wwjsDir, baileysDir } = buildTmpFactory(preLoosen);

      factory.create({ sessionId: SESSION_ID, dbSessionId: SESSION_ID });

      expect(fs.statSync(wwjsDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(baileysDir).mode & 0o777).toBe(0o700);
    });
  });

  describe('purgeSessionData (delete fully removes on-disk auth, keyed by session id)', () => {
    const noPluginLoader = () => ({ getPlugin: jest.fn() }) as unknown as PluginLoaderService;
    let tmpRoot: string;

    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-purge-'));
    });
    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // Both auth-dir shapes live under tmpRoot so the tests are hermetic regardless of CWD.
    const buildBothDirFactory = (engineType: string) => {
      const sessionDataPath = path.join(tmpRoot, 'sessions');
      const authDir = path.join(tmpRoot, 'baileys');
      const lidStore = buildLidStore();
      const factory = new EngineFactory(
        buildConfigService({
          'engine.type': engineType,
          'engine.sessionDataPath': sessionDataPath,
          'engine.baileys.authDir': authDir,
        }),
        noPluginLoader(),
        buildMessageStore(),
        lidStore,
        buildChatStateStore(),
      );
      return {
        factory,
        lidStore,
        wwjsDir: wwjsAuthDir(sessionDataPath, SESSION_ID),
        baileysDir: baileysAuthDir(authDir, SESSION_ID),
      };
    };

    it.each(['whatsapp-web.js', 'baileys'])(
      "removes BOTH engines' auth dirs when the active engine is %s (engine-switch residue)",
      async engineType => {
        const { factory, wwjsDir, baileysDir } = buildBothDirFactory(engineType);
        fs.mkdirSync(wwjsDir, { recursive: true });
        fs.mkdirSync(baileysDir, { recursive: true });
        fs.writeFileSync(path.join(wwjsDir, 'creds.json'), '{}');
        fs.writeFileSync(path.join(baileysDir, 'creds.json'), '{}');

        await factory.purgeSessionData(SESSION_ID);

        expect(fs.existsSync(wwjsDir)).toBe(false);
        expect(fs.existsSync(baileysDir)).toBe(false);
      },
    );

    it('still purges the other engine dir (and resolves) when one rm fails', async () => {
      const { factory, wwjsDir, baileysDir } = buildBothDirFactory('baileys');
      fs.mkdirSync(wwjsDir, { recursive: true });
      fs.mkdirSync(baileysDir, { recursive: true });

      const realRm = fs.promises.rm.bind(fs.promises);
      const spy = jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (...args: Parameters<typeof fs.promises.rm>) => {
          if (String(args[0]) === baileysDir) throw new Error('EIO: simulated disk failure');
          return realRm(...args);
        });
      try {
        await expect(factory.purgeSessionData(SESSION_ID)).resolves.toBeUndefined();
      } finally {
        spy.mockRestore();
      }

      // The healthy engine's purge still ran; the failed one is left behind (logged, never thrown).
      expect(fs.existsSync(wwjsDir)).toBe(false);
      expect(fs.existsSync(baileysDir)).toBe(true);
    });

    it("hands the deleted session's lid mappings to no session, and not for an unsafe key", async () => {
      const { factory, lidStore } = buildBothDirFactory('baileys');
      const { releaseSession } = lidStore as unknown as { releaseSession: jest.Mock };

      await factory.purgeSessionData(SESSION_ID);
      await factory.purgeSessionData('../baileys-evil');

      expect(releaseSession).toHaveBeenCalledTimes(1);
      expect(releaseSession).toHaveBeenCalledWith(SESSION_ID);
    });

    it('is a no-op (no throw) when neither auth dir exists', async () => {
      const { factory } = buildBothDirFactory('baileys');
      await expect(factory.purgeSessionData('never-linked')).resolves.toBeUndefined();
    });

    // A profile relocated onto another volume is a symlink. The purge removes the link and never follows it,
    // so the WhatsApp login stays at the target, and the operator has to be told that instead of "purged".
    describe('with an auth directory that is a symlink', () => {
      type Logged = Record<'log' | 'warn', (message: string, meta?: Record<string, unknown>) => void>;
      const spiesOn = (factory: EngineFactory) => {
        const logger = (factory as unknown as { logger: Logged }).logger;
        return { log: jest.spyOn(logger, 'log'), warn: jest.spyOn(logger, 'warn') };
      };
      const purged = (log: ReturnType<typeof spiesOn>['log']): unknown[] =>
        log.mock.calls.filter(([message]) => message === 'Purged session auth directory').map(([, meta]) => meta?.dir);
      const volume = () => path.join(tmpRoot, 'other-volume', SESSION_ID);
      const withLogin = (target: string): void => {
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'creds.json'), '{}');
      };
      const linkWarning = (dir: string, target: string): unknown =>
        expect.objectContaining({ action: 'engine_purge_link', sessionId: SESSION_ID, dir, target });

      it('removes the link, keeps the login at its target and says so, while a real directory is purged as before', async () => {
        const { factory, wwjsDir, baileysDir } = buildBothDirFactory('baileys');
        withLogin(volume());
        fs.mkdirSync(path.dirname(baileysDir), { recursive: true });
        fs.symlinkSync(volume(), baileysDir);
        fs.mkdirSync(wwjsDir, { recursive: true });
        const { log, warn } = spiesOn(factory);

        await factory.purgeSessionData(SESSION_ID);

        expect(() => fs.lstatSync(baileysDir)).toThrow(/ENOENT/);
        expect(fs.existsSync(path.join(volume(), 'creds.json'))).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.any(String), linkWarning(baileysDir, volume()));
        expect(purged(log)).toEqual([wwjsDir]);
        expect(fs.existsSync(wwjsDir)).toBe(false);
      });

      it('names the absolute target of a link written relative to its own directory', async () => {
        const { factory, baileysDir } = buildBothDirFactory('baileys');
        withLogin(volume());
        fs.mkdirSync(path.dirname(baileysDir), { recursive: true });
        fs.symlinkSync(path.join('..', 'other-volume', SESSION_ID), baileysDir);
        const { warn } = spiesOn(factory);

        await factory.purgeSessionData(SESSION_ID);

        expect(warn).toHaveBeenCalledWith(expect.any(String), linkWarning(baileysDir, volume()));
        expect(fs.existsSync(path.join(volume(), 'creds.json'))).toBe(true);
      });

      it('removes a link whose target is gone, without failing', async () => {
        const { factory, wwjsDir } = buildBothDirFactory('baileys');
        fs.mkdirSync(path.dirname(wwjsDir), { recursive: true });
        fs.symlinkSync(volume(), wwjsDir);
        const { warn } = spiesOn(factory);

        await expect(factory.purgeSessionData(SESSION_ID)).resolves.toBeUndefined();

        expect(() => fs.lstatSync(wwjsDir)).toThrow(/ENOENT/);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.any(String), linkWarning(wwjsDir, volume()));
      });

      it('says so for a legacy name-keyed directory that is a link', async () => {
        const { factory } = buildBothDirFactory('baileys');
        const legacy = baileysAuthDir(path.join(tmpRoot, 'baileys'), 'alice');
        withLogin(volume());
        fs.mkdirSync(path.dirname(legacy), { recursive: true });
        fs.symlinkSync(volume(), legacy);
        const { warn } = spiesOn(factory);

        await factory.purgeSessionData(SESSION_ID, 'alice');

        expect(() => fs.lstatSync(legacy)).toThrow(/ENOENT/);
        expect(warn).toHaveBeenCalledWith(expect.any(String), linkWarning(legacy, volume()));
        expect(fs.existsSync(path.join(volume(), 'creds.json'))).toBe(true);
      });

      it('logs no warning when only one engine has a directory, and none when neither does', async () => {
        const { factory, baileysDir } = buildBothDirFactory('baileys');
        const { warn } = spiesOn(factory);
        await factory.purgeSessionData('never-linked');
        fs.mkdirSync(baileysDir, { recursive: true });

        await factory.purgeSessionData(SESSION_ID);

        expect(warn).not.toHaveBeenCalled();
        expect(fs.existsSync(baileysDir)).toBe(false);
      });
    });

    // The boot migration keeps a legacy name-keyed directory it could not rename (an open profile, or
    // a conflict with an id-keyed one). Delete has to take it too, or a complete WhatsApp login stays
    // on the volume, and in every backup, after the session is gone.
    it('removes the legacy name-keyed directories of the deleted session as well', async () => {
      const { factory, wwjsDir, baileysDir } = buildBothDirFactory('baileys');
      fs.mkdirSync(wwjsDir, { recursive: true });
      fs.mkdirSync(baileysDir, { recursive: true });
      const legacyWwjs = wwjsAuthDir(path.join(tmpRoot, 'sessions'), 'alice');
      const legacyBaileys = baileysAuthDir(path.join(tmpRoot, 'baileys'), 'alice');
      fs.mkdirSync(legacyWwjs, { recursive: true });
      fs.mkdirSync(legacyBaileys, { recursive: true });

      await factory.purgeSessionData(SESSION_ID, 'alice');

      expect(fs.existsSync(legacyWwjs)).toBe(false);
      expect(fs.existsSync(legacyBaileys)).toBe(false);
    });

    // Why the legacy purge matches a directory listing instead of asking existsSync: there, deleting
    // `Alice` would remove the directory holding `alice`'s login, which is #1597 through the delete
    // path. The two only diverge on a case-insensitive filesystem, which is where the bug lives, so
    // existsSync is made to answer as one does: CI runs on a case-sensitive one, where it never would.
    it('leaves a legacy directory whose stored name differs only in case alone', async () => {
      const { factory } = buildBothDirFactory('baileys');
      const otherSession = wwjsAuthDir(path.join(tmpRoot, 'sessions'), 'alice');
      fs.mkdirSync(otherSession, { recursive: true });

      const exists = jest.spyOn(fs, 'existsSync').mockReturnValue(true);
      const rm = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        await factory.purgeSessionData(SESSION_ID, 'Alice');
        expect(rm).not.toHaveBeenCalledWith(wwjsAuthDir(path.join(tmpRoot, 'sessions'), 'Alice'), expect.anything());
        expect(rm).not.toHaveBeenCalledWith(baileysAuthDir(path.join(tmpRoot, 'baileys'), 'Alice'), expect.anything());
      } finally {
        exists.mockRestore();
        rm.mockRestore();
      }

      await factory.purgeSessionData(SESSION_ID, 'Alice');
      expect(fs.existsSync(otherSession)).toBe(true);
    });

    // The shape of a name says nothing about whose login its directory holds: a session named after a
    // tenant UUID owns it. Whether the name is another session's live id is the caller's to decide
    // (SessionEngineControls.delete asks the table and withholds such a name).
    it('removes the legacy directories of a UUID-shaped name as well', async () => {
      const { factory } = buildBothDirFactory('baileys');
      const uuidName = '0b5c3a52-6d1e-4c1a-9f0e-2a7b8c9d0e1f';
      const legacyWwjs = wwjsAuthDir(path.join(tmpRoot, 'sessions'), uuidName);
      const legacyBaileys = baileysAuthDir(path.join(tmpRoot, 'baileys'), uuidName);
      fs.mkdirSync(legacyWwjs, { recursive: true });
      fs.mkdirSync(legacyBaileys, { recursive: true });

      await factory.purgeSessionData(SESSION_ID, uuidName);

      expect(fs.existsSync(legacyWwjs)).toBe(false);
      expect(fs.existsSync(legacyBaileys)).toBe(false);
    });

    it('refuses to purge an unsafe session key (no rm on a traversal path)', async () => {
      // A sibling that a '../' name would resolve to — it must survive the refused purge.
      const sibling = path.join(tmpRoot, 'baileys-evil');
      fs.mkdirSync(sibling, { recursive: true });

      const { factory } = buildBothDirFactory('baileys');
      await factory.purgeSessionData('../baileys-evil');
      // Same guard on the legacy name, which an imported row can carry raw.
      await factory.purgeSessionData(SESSION_ID, '../baileys-evil');

      expect(fs.existsSync(sibling)).toBe(true);
    });

    it('drains in-flight Baileys auth-store writes before removing the auth directory', async () => {
      const { useAtomicMultiFileAuthState } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./adapters/baileys-auth-store') as typeof import('./adapters/baileys-auth-store');
      const realBaileys = jest.requireActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
      const { factory } = buildBothDirFactory('baileys');
      const baileysDir = baileysAuthDir(path.join(tmpRoot, 'baileys'), SESSION_ID);
      const auth = await useAtomicMultiFileAuthState(
        baileysDir,
        {
          initAuthCreds: () => ({ me: { id: '628999:1@s.whatsapp.net' } }) as never,
          BufferJSON: realBaileys.BufferJSON,
          proto: realBaileys.proto,
        },
        { warn: jest.fn(), error: jest.fn() },
      );

      const realRename = fs.promises.rename.bind(fs.promises);
      let releaseRename!: () => void;
      let renameReached!: () => void;
      const atRename = new Promise<void>(resolve => {
        renameReached = resolve;
      });
      const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
        renameReached();
        await new Promise<void>(resolve => {
          releaseRename = resolve;
        });
        return realRename(from, to);
      });
      const rmSpy = jest.spyOn(fs.promises, 'rm');

      try {
        const savePromise = auth.saveCreds();
        await atRename;

        const purgePromise = factory.purgeSessionData(SESSION_ID);
        await new Promise(resolve => setImmediate(resolve));
        expect(rmSpy).not.toHaveBeenCalledWith(baileysDir, expect.anything());

        releaseRename();
        await Promise.all([savePromise, purgePromise]);
        expect(rmSpy).toHaveBeenCalledWith(baileysDir, {
          recursive: true,
          force: true,
          maxRetries: 4,
          retryDelay: 50,
        });
        expect(fs.existsSync(baileysDir)).toBe(false);
      } finally {
        renameSpy.mockRestore();
        rmSpy.mockRestore();
      }
    });
  });

  describe('hasAuthCredentials', () => {
    const noPluginLoader = () => ({ getPlugin: jest.fn() }) as unknown as PluginLoaderService;
    let tmpRoot: string;

    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-has-creds-'));
    });

    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const buildCredsFactory = (engineType: string) => {
      const sessionDataPath = path.join(tmpRoot, 'sessions');
      const authDir = path.join(tmpRoot, 'baileys');
      const factory = new EngineFactory(
        buildConfigService({
          'engine.type': engineType,
          'engine.sessionDataPath': sessionDataPath,
          'engine.baileys.authDir': authDir,
        }),
        noPluginLoader(),
        buildMessageStore(),
        buildLidStore(),
        buildChatStateStore(),
      );
      return {
        factory,
        wwjsDir: wwjsAuthDir(sessionDataPath, SESSION_ID),
        baileysDir: baileysAuthDir(authDir, SESSION_ID),
      };
    };

    it('returns false for an unsafe session key', () => {
      const { factory } = buildCredsFactory('baileys');
      expect(factory.hasAuthCredentials('../escape')).toBe(false);
      expect(factory.hasAuthCredentials('a/b')).toBe(false);
    });

    it('baileys: returns false when the directory is absent, empty, or creds.json is empty/non-file', () => {
      const { factory, baileysDir } = buildCredsFactory('baileys');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);

      fs.mkdirSync(baileysDir, { recursive: true });
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);

      fs.writeFileSync(path.join(baileysDir, 'creds.json'), '');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);

      fs.rmSync(path.join(baileysDir, 'creds.json'));
      fs.mkdirSync(path.join(baileysDir, 'creds.json'));
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);
    });

    it('baileys: returns true only when creds.json holds linked me.id and account (including via symlink)', () => {
      const { factory, baileysDir } = buildCredsFactory('baileys');
      fs.mkdirSync(baileysDir, { recursive: true });
      fs.writeFileSync(path.join(baileysDir, 'creds.json'), '{"me":{"id":"628111"},"account":{}}');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(true);

      const linkedTarget = path.join(tmpRoot, 'linked-volume', 'sess-link');
      fs.mkdirSync(linkedTarget, { recursive: true });
      fs.writeFileSync(path.join(linkedTarget, 'creds.json'), '{"me":{"id":"628222"},"account":{}}');
      fs.symlinkSync(linkedTarget, baileysAuthDir(path.join(tmpRoot, 'baileys'), 'sess-link'));
      expect(factory.hasAuthCredentials('sess-link')).toBe(true);
    });

    it.each<[string, string]>([
      ['unpaired creds without me/account', '{"noiseKey":{},"registered":false}'],
      ['pairing-code-only creds with me but no account', '{"me":{"id":"628111"}}'],
      ['creds with null account', '{"me":{"id":"628111"},"account":null}'],
      ['creds with blank me.id', '{"me":{"id":"   "},"account":{}}'],
      ['JSON array', '[]'],
      ['JSON null', 'null'],
      ['corrupt JSON', '{corrupt'],
    ])('baileys: returns false for %s', (_label, content) => {
      const { factory, baileysDir } = buildCredsFactory('baileys');
      fs.mkdirSync(baileysDir, { recursive: true });
      fs.writeFileSync(path.join(baileysDir, 'creds.json'), content);
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);
    });

    it('baileys: returns false when creds.json exceeds the safe read size cap', () => {
      const { factory, baileysDir } = buildCredsFactory('baileys');
      fs.mkdirSync(baileysDir, { recursive: true });
      const credsPath = path.join(baileysDir, 'creds.json');
      const prefix = '{"me":{"id":"628111"},"account":{},"pad":"';
      const suffix = '"}';
      const padLen = 2 * 1024 * 1024 + 16;
      fs.writeFileSync(credsPath, prefix + 'a'.repeat(padLen) + suffix);
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);
    });

    it('whatsapp-web.js: distinguishes fresh/unpaired, paired, and legacy pre-marker profiles', () => {
      const { factory, wwjsDir } = buildCredsFactory('whatsapp-web.js');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);

      fs.mkdirSync(wwjsDir, { recursive: true });
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);

      // Legacy pre-marker directory populated by Chromium without either marker stays true.
      fs.mkdirSync(path.join(wwjsDir, 'Default'), { recursive: true });
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(true);

      // An unpaired marker alongside Chromium's Default/ profile returns false.
      fs.writeFileSync(path.join(wwjsDir, OPENWA_WWEBJS_UNPAIRED_MARKER), '');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(false);

      // Once paired marker is present, returns true.
      fs.writeFileSync(path.join(wwjsDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(true);

      // Removing unpaired marker while paired marker remains still returns true.
      fs.rmSync(path.join(wwjsDir, OPENWA_WWEBJS_UNPAIRED_MARKER));
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(true);
    });

    it('does not cross-match auth dirs differing only in case', () => {
      const { factory } = buildCredsFactory('baileys');
      const lower = baileysAuthDir(path.join(tmpRoot, 'baileys'), 'alice');
      fs.mkdirSync(lower, { recursive: true });
      fs.writeFileSync(path.join(lower, 'creds.json'), '{"me":{"id":"628111"},"account":{}}');

      expect(factory.hasAuthCredentials('alice')).toBe(true);
      expect(factory.hasAuthCredentials('Alice')).toBe(false);
    });

    it('returns true for custom out-of-tree engine plugins whose credential layout is plugin-managed', () => {
      const { factory } = buildCredsFactory('custom-cloud-engine');
      expect(factory.hasAuthCredentials(SESSION_ID)).toBe(true);
    });
  });

  describe('credentialFingerprint', () => {
    const buildCredsFactory = (engineType: string) => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-fp-'));
      const sessionDataPath = path.join(tmpRoot, 'sessions');
      const authDir = path.join(tmpRoot, 'baileys');
      const config = buildConfigService({
        'engine.type': engineType,
        'engine.sessionDataPath': sessionDataPath,
        'engine.baileys.authDir': authDir,
      });
      const pluginLoader = {
        getPlugin: jest.fn(),
        getPluginsByType: jest.fn().mockReturnValue([]),
      } as unknown as PluginLoaderService;
      const factory = new EngineFactory(
        config,
        pluginLoader,
        buildMessageStore(),
        buildLidStore(),
        buildChatStateStore(),
      );
      return {
        tmpRoot,
        factory,
        wwjsDir: wwjsAuthDir(sessionDataPath, SESSION_ID),
        baileysDir: baileysAuthDir(authDir, SESSION_ID),
      };
    };

    it('baileys: derives a stable 64-hex SHA-256 fingerprint from signedIdentityKey.public and differs across key pairs', () => {
      const { tmpRoot, factory, baileysDir } = buildCredsFactory('baileys');
      try {
        fs.mkdirSync(baileysDir, { recursive: true });
        const key1 = Buffer.alloc(32, 1).toString('base64');
        const key2 = Buffer.alloc(32, 2).toString('base64');
        fs.writeFileSync(
          path.join(baileysDir, 'creds.json'),
          JSON.stringify({
            me: { id: '628111:1@s.whatsapp.net' },
            account: {},
            signedIdentityKey: { public: { type: 'Buffer', data: key1 } },
          }),
        );
        const fp1 = (factory as unknown as { credentialFingerprint(id: string): string | null }).credentialFingerprint(
          SESSION_ID,
        );
        expect(fp1).toMatch(/^[0-9a-f]{64}$/);

        // Rewriting the same key produces the exact same fingerprint.
        fs.writeFileSync(
          path.join(baileysDir, 'creds.json'),
          JSON.stringify({
            me: { id: '628111:1@s.whatsapp.net' },
            account: {},
            signedIdentityKey: { public: { type: 'Buffer', data: key1 } },
            extra: 1,
          }),
        );
        expect(
          (factory as unknown as { credentialFingerprint(id: string): string | null }).credentialFingerprint(
            SESSION_ID,
          ),
        ).toBe(fp1);

        // A distinct key produces a distinct fingerprint.
        fs.writeFileSync(
          path.join(baileysDir, 'creds.json'),
          JSON.stringify({
            me: { id: '628111:2@s.whatsapp.net' },
            account: {},
            signedIdentityKey: { public: { type: 'Buffer', data: key2 } },
          }),
        );
        const fp2 = (factory as unknown as { credentialFingerprint(id: string): string | null }).credentialFingerprint(
          SESSION_ID,
        );
        expect(fp2).toMatch(/^[0-9a-f]{64}$/);
        expect(fp2).not.toBe(fp1);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('whatsapp-web.js: hashes a token in .openwa-paired, returns empty string for empty or absent marker, and returns null on read error', () => {
      const { tmpRoot, factory, wwjsDir } = buildCredsFactory('whatsapp-web.js');
      try {
        fs.mkdirSync(path.join(wwjsDir, 'Default'), { recursive: true });
        const readFp = () =>
          (factory as unknown as { credentialFingerprint(id: string): string | null }).credentialFingerprint(
            SESSION_ID,
          );

        // Absent marker (legacy profile): empty string.
        expect(readFp()).toBe('');

        // Empty marker: empty string.
        fs.writeFileSync(path.join(wwjsDir, OPENWA_WWEBJS_PAIRED_MARKER), '');
        expect(readFp()).toBe('');

        // Token marker: 64-hex SHA-256 hash.
        fs.writeFileSync(path.join(wwjsDir, OPENWA_WWEBJS_PAIRED_MARKER), 'tok-123\n');
        const fp = readFp();
        expect(fp).toMatch(/^[0-9a-f]{64}$/);

        // Read error on marker: null.
        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        });
        expect(readFp()).toBeNull();
        readSpy.mockRestore();
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('whatsapp-web.js: derives distinct fingerprints for two distinct pairing tokens across credential dirs', () => {
      const { tmpRoot, factory } = buildCredsFactory('whatsapp-web.js');
      try {
        const sessionDataPath = (factory as unknown as { sessionDataPath(): string }).sessionDataPath();
        const sessA = '00000000-0000-4000-8000-0000000000a1';
        const sessB = '00000000-0000-4000-8000-0000000000b2';
        const dirA = wwjsAuthDir(sessionDataPath, sessA);
        const dirB = wwjsAuthDir(sessionDataPath, sessB);
        fs.mkdirSync(dirA, { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });
        fs.writeFileSync(path.join(dirA, OPENWA_WWEBJS_PAIRED_MARKER), 'token-alpha\n');
        fs.writeFileSync(path.join(dirB, OPENWA_WWEBJS_PAIRED_MARKER), 'token-beta\n');

        const readFp = (id: string) =>
          (factory as unknown as { credentialFingerprint(id: string): string | null }).credentialFingerprint(id);
        const fpA = readFp(sessA);
        const fpB = readFp(sessB);
        expect(fpA).toMatch(/^[0-9a-f]{64}$/);
        expect(fpB).toMatch(/^[0-9a-f]{64}$/);
        expect(fpA).not.toBe(fpB);
        expect(readFp(sessA)).toBe(fpA);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('returns null for custom engines or unsafe session keys', () => {
      const { tmpRoot, factory } = buildCredsFactory('custom-cloud-engine');
      try {
        const readFp = (id: string) =>
          (factory as unknown as { credentialFingerprint(id: string): string | null }).credentialFingerprint(id);
        expect(readFp(SESSION_ID)).toBeNull();
        expect(readFp('../escape')).toBeNull();
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
