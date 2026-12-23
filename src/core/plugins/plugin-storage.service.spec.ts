// Spread the real fs so every method passes through, but as configurable props the test can spy on
// (the bare `import * as fs` namespace is non-configurable, so jest.spyOn can't redefine its methods).
jest.mock('fs', () => ({ __esModule: true, ...jest.requireActual<typeof import('fs')>('fs') }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { LoggerService } from '../../common/services/logger.service';
import { HookManager } from '../hooks';
import { PluginLoaderService } from './plugin-loader.service';
import { PluginStorageService } from './plugin-storage.service';
import { PluginStatus, PluginType } from './plugin.interfaces';

describe('PluginStorageService sandboxed per-plugin storage containment', () => {
  let dataDir: string;
  let service: PluginStorageService;
  let storage: ReturnType<PluginStorageService['createPluginStorage']>;
  const pluginId = 'demo-plugin';

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-plugindata-'));
    const configService = {
      get: (k: string) => (k === 'dataDir' ? dataDir : undefined),
    } as unknown as ConfigService;
    service = new PluginStorageService(configService);
    storage = service.createPluginStorage(pluginId);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const expectOwnerOnly = (p: string, expected: number): void => {
    expect(fs.existsSync(p)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(p).mode & 0o777).toBe(expected);
    }
  };

  // A temp name built by appending to the key's file name ran past the 255-byte name limit first, so a key near the
  // limit failed, and one a little shorter started failing once the process-wide write counter grew a digit.
  it('writes and rewrites a key whose file name is at the 255-byte limit', async () => {
    const key = 'k'.repeat(184); // key- + 246 base64url characters + .json
    await storage.set(key, { v: 1 });
    await storage.set(key, { v: 2 });
    expect(await storage.get(key)).toEqual({ v: 2 });
  });

  it('round-trips a normal key', async () => {
    await storage.set('state', { a: 1 });
    expect(await storage.get('state')).toEqual({ a: 1 });
    await storage.delete('state');
    expect(await storage.get('state')).toBeNull();
  });

  it('creates the per-plugin dir 0o700 and data files 0o600 (persisted secrets not world-readable)', async () => {
    await storage.set('secret', { token: 'shh' });
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    const secretFile = fs.readdirSync(pluginDataDir).find(f => f.endsWith('.json'));
    expect(secretFile).toBeDefined();
    expectOwnerOnly(pluginDataDir, 0o700);
    expectOwnerOnly(path.join(pluginDataDir, secretFile as string), 0o600);
  });

  it('is atomic: a write that fails mid-way leaves the previous file intact (no partial overwrite)', async () => {
    await storage.set('state', { good: true });
    // Simulate a crash after the temp file is written but before the rename; the target must keep its
    // old value, never a truncated/partial one.
    const spy = jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('simulated crash before rename'));
    try {
      await expect(storage.set('state', { bad: true })).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(await storage.get('state')).toEqual({ good: true });
    // And no temp file is left behind.
    const tmps: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.includes('.tmp')) tmps.push(p);
      }
    };
    walk(dataDir);
    expect(tmps).toEqual([]);
  });

  it('preserves JID-style keys containing : @ . -', async () => {
    await storage.set('group:sess-1:12345@g.us', { announced: true });
    expect(await storage.get('group:sess-1:12345@g.us')).toEqual({ announced: true });
    expect(await storage.list()).toContain('group:sess-1:12345@g.us');

    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    const files = fs.readdirSync(pluginDataDir).filter(f => f.endsWith('.json'));
    expect(files.some(f => f.includes(':'))).toBe(false);
  });

  it('reads legacy plain-key files for backwards compatibility', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    fs.writeFileSync(path.join(pluginDataDir, 'legacy.json'), JSON.stringify({ old: true }));

    expect(await storage.get('legacy')).toEqual({ old: true });
    expect(await storage.list()).toContain('legacy');
  });

  it('keeps a legacy plain-key file on set but reads the encoded value first', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    const legacyFile = path.join(pluginDataDir, 'legacy.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ old: true }));

    await storage.set('legacy', { fresh: true });

    expect(fs.existsSync(legacyFile)).toBe(true); // never unlink outside the service-owned key-* namespace
    expect(await storage.get('legacy')).toEqual({ fresh: true });
    const jsonFiles = fs.readdirSync(pluginDataDir).filter(f => f.endsWith('.json'));
    expect(jsonFiles).toHaveLength(2);
  });

  it("does not let a key spelled like another key's encoded filename read or delete that key", async () => {
    // 'foo' is stored as key-Zm9v.json. The literal key 'key-Zm9v' has its own encoded file; its legacy
    // fallback (<key>.json) is that same path, which belongs to 'foo'.
    await storage.set('foo', { kept: true });

    expect(await storage.get('key-Zm9v')).toBeNull();
    await storage.delete('key-Zm9v');

    expect(await storage.get('foo')).toEqual({ kept: true });
    expect(await storage.list()).toEqual(['foo']);
  });

  it('does not list a canonical encoded filename whose key get and set would refuse', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    await storage.set('real', { ok: true });
    const encoded = (key: string): string => `key-${Buffer.from(key).toString('base64url')}.json`;
    for (const key of ['', '../escape']) fs.writeFileSync(path.join(pluginDataDir, encoded(key)), '{}');

    expect(await storage.list()).toEqual(['real']);
  });

  it('deletes a legacy plain-key file', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    fs.writeFileSync(path.join(pluginDataDir, 'legacy.json'), JSON.stringify({ old: true }));

    await storage.delete('legacy');

    expect(fs.existsSync(path.join(pluginDataDir, 'legacy.json'))).toBe(false);
    expect(await storage.get('legacy')).toBeNull();
  });

  it('never treats manifest.json or package.json as legacy storage files', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    const manifestPath = path.join(pluginDataDir, 'manifest.json');
    const packagePath = path.join(pluginDataDir, 'package.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ id: pluginId }));
    fs.writeFileSync(packagePath, JSON.stringify({ name: pluginId }));

    expect(await storage.list()).toEqual([]); // a listed key must be one get()/delete() will act on
    expect(await storage.get('manifest')).toBeNull();
    await storage.set('manifest', { pluginState: true });
    await storage.delete('manifest');

    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))).toEqual({ id: pluginId });
    expect(JSON.parse(fs.readFileSync(packagePath, 'utf8'))).toEqual({ name: pluginId });
  });

  // The legacy file is the key plus ".json" resolved as a path, so the guard asks whether that path names the package
  // file itself and not how the key is spelled. "./manifest" always does. A case-insensitive filesystem also reaches it
  // as "Manifest", and APFS as a spelling with a long s (U+017F) or, for package.json, a Kelvin sign (U+212A); on a
  // case-sensitive one those are files of their own, and legacy keys that read and delete as before. The test asks the
  // filesystem which it is, so each run covers the branch its filesystem takes.
  it.each([
    ['manifest', './manifest'],
    ['manifest', './/manifest'],
    ['manifest', 'Manifest'],
    ['manifest', 'MANIFEST'],
    ['manifest', 'manife\u017Ft'],
    ['package', './package'],
    ['package', './/package'],
    ['package', 'Package'],
    ['package', 'pac\u212Aage'],
  ])('keeps %s.json out of reach of the key %p where the key names that file', async (name, key) => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    const own = path.join(pluginDataDir, `${name}.json`);
    fs.writeFileSync(own, JSON.stringify({ code: name }));
    const target = path.join(pluginDataDir, `${key}.json`);
    const sameName = fs.existsSync(target) && fs.statSync(target).ino === fs.statSync(own).ino;

    if (sameName) {
      // The key reaches the package file: it is never a legacy key.
      expect(await storage.get(key)).toBeNull();
      await storage.delete(key);
      expect(JSON.parse(fs.readFileSync(own, 'utf8'))).toEqual({ code: name });
      // It is still an ordinary storage key: it stores and reads back through its encoded file.
      await storage.set(key, { state: true });
      expect(await storage.get(key)).toEqual({ state: true });
      expect(JSON.parse(fs.readFileSync(own, 'utf8'))).toEqual({ code: name });
    } else {
      // A file of its own: a legacy key, read and deleted as before, and the package file is not touched.
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify({ old: key }));
      expect(await storage.get(key)).toEqual({ old: key });
      await storage.delete(key);
      expect(fs.existsSync(target)).toBe(false);
      expect(JSON.parse(fs.readFileSync(own, 'utf8'))).toEqual({ code: name });
    }
  });

  // A filesystem may report no file id (a zero, as some network and FUSE mounts do), which leaves nothing to compare:
  // the keys that name the package files exactly are still never legacy keys.
  it('keeps manifest.json and package.json out of reach of their exact names on a filesystem that reports no file id', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    const own = {
      manifest: path.join(pluginDataDir, 'manifest.json'),
      package: path.join(pluginDataDir, 'package.json'),
    };
    fs.writeFileSync(own.manifest, JSON.stringify({ id: pluginId }));
    fs.writeFileSync(own.package, JSON.stringify({ name: pluginId }));
    const real = fs.promises.stat.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'stat').mockImplementation(async (target, options) => {
      const stat = (await real(target, options)) as unknown as fs.BigIntStats;
      return options && 'bigint' in options && options.bigint ? Object.assign(stat, { ino: 0n }) : stat;
    });

    try {
      for (const key of ['manifest', 'package', './manifest', './/package']) {
        expect(await storage.get(key)).toBeNull();
        await storage.delete(key);
      }
    } finally {
      spy.mockRestore();
    }

    expect(JSON.parse(fs.readFileSync(own.manifest, 'utf8'))).toEqual({ id: pluginId });
    expect(JSON.parse(fs.readFileSync(own.package, 'utf8'))).toEqual({ name: pluginId });
  });

  it('still reads and deletes a legacy key that only resembles a package file', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    for (const key of ['manifests', 'manifest-old', 'package-lock']) {
      fs.writeFileSync(path.join(pluginDataDir, `${key}.json`), JSON.stringify({ old: key }));
      expect(await storage.get(key)).toEqual({ old: key });
      await storage.delete(key);
      expect(fs.existsSync(path.join(pluginDataDir, `${key}.json`))).toBe(false);
    }
  });

  it('lists no package file as a key when storage shares the package directory', async () => {
    // By default <dataDir>/plugins/<id> is both the installed package and ctx.storage, so a
    // clear-all loop over list() must not reach the package's own root JSON files.
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    fs.writeFileSync(path.join(pluginDataDir, 'manifest.json'), JSON.stringify({ id: pluginId }));
    for (const name of ['tsconfig.json', 'package-lock.json', 'defaults.json']) {
      fs.writeFileSync(path.join(pluginDataDir, name), '{}');
    }
    await storage.set('real', 1);

    expect(await storage.list()).toEqual(['real']);
    for (const key of await storage.list()) await storage.delete(key);
    expect(fs.readdirSync(pluginDataDir).sort()).toEqual([
      'defaults.json',
      'manifest.json',
      'package-lock.json',
      'tsconfig.json',
    ]);
    // A legacy key the plugin names explicitly stays readable.
    expect(await storage.get('defaults')).toEqual({});
  });

  it('does not mangle a literal legacy filename that happens to start with "key-"', async () => {
    const pluginDataDir = path.join(dataDir, 'plugins', pluginId);
    // A pre-encoding plugin could have stored a key literally named "key-zzz" -> key-zzz.json.
    fs.writeFileSync(path.join(pluginDataDir, 'key-zzz.json'), JSON.stringify({ v: 1 }));

    expect(await storage.list()).toContain('key-zzz'); // returned verbatim, not base64-decoded into garbage
    expect(await storage.get('key-zzz')).toEqual({ v: 1 });
  });

  it('rejects a key containing a control character (NUL) on set', async () => {
    await expect(storage.set('a\u0000b', { x: 1 })).rejects.toThrow(/Unsafe plugin storage key/);
  });

  it('rejects a traversing set and writes nothing outside the plugin dir', async () => {
    await expect(storage.set('../../escape', { x: 1 })).rejects.toThrow();
    expect(fs.existsSync(path.join(dataDir, 'escape.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'escape.json'))).toBe(false);
  });

  it('refuses a traversing get WITHOUT reading the real outside file it targets', async () => {
    // Place a real JSON file at the location the malicious key would resolve to
    // (pluginDir/../../secret.json -> dataDir/secret.json). Containment must return null, not its content.
    fs.writeFileSync(path.join(dataDir, 'secret.json'), JSON.stringify({ topsecret: true }));
    expect(await storage.get('../../secret')).toBeNull();
  });

  it('rejects a traversing delete', async () => {
    await expect(storage.delete('../../escape')).rejects.toThrow();
  });
});

describe('PluginStorageService.deletePluginData (uninstall storage cleanup)', () => {
  let dataDir: string;
  let service: PluginStorageService;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-plugindata-rm-'));
    const configService = {
      get: (k: string) => (k === 'dataDir' ? dataDir : undefined),
    } as unknown as ConfigService;
    service = new PluginStorageService(configService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('removes the named plugin’s storage dir, leaving other plugins untouched', async () => {
    await service.createPluginStorage('gone-plg').set('token', { secret: 'abc' });
    await service.createPluginStorage('keep-plg').set('token', { secret: 'xyz' });

    await service.deletePluginData('gone-plg');

    expect(fs.existsSync(path.join(dataDir, 'plugins', 'gone-plg'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'keep-plg'))).toBe(true);
    expect(await service.createPluginStorage('keep-plg').get('token')).toEqual({ secret: 'xyz' });
  });

  it('is a no-op for a plugin with no storage dir', async () => {
    await expect(service.deletePluginData('never-stored')).resolves.toBeUndefined();
  });

  it('throws when the storage dir cannot be removed, so the caller does not report it gone', async () => {
    await service.createPluginStorage('stuck-plg').set('token', { secret: 'abc' });
    const rm = jest
      .spyOn(fs.promises, 'rm')
      .mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));

    try {
      await expect(service.deletePluginData('stuck-plg')).rejects.toThrow('EBUSY');
    } finally {
      rm.mockRestore();
    }
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'stuck-plg'))).toBe(true);
  });

  it('refuses a traversal id that resolves outside the storage root', async () => {
    // A real directory the escaping id would resolve to; it must survive the call.
    const outside = path.join(dataDir, 'not-plugin-storage');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');

    await service.deletePluginData('../not-plugin-storage');

    expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);
  });
});

describe('PluginStorageService per-plugin storage quota', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-pluginquota-'));
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const makeStorage = (maxBytes: number, pluginId = 'quota-plugin') => {
    const configService = {
      get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.storageMaxBytes' ? maxBytes : undefined),
    } as unknown as ConfigService;
    return new PluginStorageService(configService).createPluginStorage(pluginId);
  };

  it('rejects a single write larger than the quota and writes nothing', async () => {
    const storage = makeStorage(1024);
    await expect(storage.set('big', 'x'.repeat(2000))).rejects.toThrow(/storage quota exceeded/);
    expect(await storage.list()).toEqual([]);
  });

  it('bounds the SUM of a plugin’s keys, not just each write', async () => {
    const storage = makeStorage(1024);
    await storage.set('a', 'x'.repeat(500)); // 502 bytes on disk (quoted JSON string)
    await expect(storage.set('b', 'y'.repeat(800))).rejects.toThrow(/storage quota exceeded/);
    // A smaller second key that still fits under the quota is fine.
    await expect(storage.set('b', 'y'.repeat(300))).resolves.toBeUndefined();
  });

  it('does not double-count the key being overwritten', async () => {
    const storage = makeStorage(1024);
    await storage.set('a', 'x'.repeat(900)); // 902 bytes
    // Replacing 'a' must not count its old bytes against the new write.
    await expect(storage.set('a', 'z'.repeat(800))).resolves.toBeUndefined();
    expect(await storage.get('a')).toBe('z'.repeat(800));
  });

  it('counts only the plugin’s own keys — a second plugin has its own quota', async () => {
    const a = makeStorage(1024, 'plugin-a');
    const b = makeStorage(1024, 'plugin-b');
    await a.set('state', 'x'.repeat(900));
    await expect(b.set('state', 'y'.repeat(900))).resolves.toBeUndefined();
  });

  it('applies the 50 MiB default when no quota is configured', async () => {
    const configService = { get: (k: string) => (k === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const storage = new PluginStorageService(configService).createPluginStorage('default-quota');
    await expect(storage.set('state', 'x'.repeat(1000))).resolves.toBeUndefined();
    // One byte over 50 MiB once JSON-quoted; refused before anything is written.
    await expect(storage.set('big', 'x'.repeat(50 * 1024 * 1024 - 1))).rejects.toThrow(
      /storage quota exceeded.*max 52428800\)/,
    );
  });

  describe('running total', () => {
    const pluginDir = (id = 'quota-plugin'): string => path.join(dataDir, 'plugins', id);

    it('reads the directory once, not on every write', async () => {
      const storage = makeStorage(10 * 1024 * 1024);
      const readdir = jest.spyOn(fs.promises, 'readdir');
      try {
        for (let i = 0; i < 50; i++) await storage.set(`key-${i}`, 'x'.repeat(100));
        expect(readdir.mock.calls.filter(([dir]) => String(dir) === pluginDir())).toHaveLength(1);
      } finally {
        readdir.mockRestore();
      }
    });

    it('frees a deleted key and counts a replaced key at its new size', async () => {
      const storage = makeStorage(1024);
      await storage.set('a', 'x'.repeat(500)); // 502 bytes
      await storage.set('b', 'y'.repeat(400)); // 402 bytes
      await expect(storage.set('c', 'z'.repeat(300))).rejects.toThrow(/storage quota exceeded/);

      await storage.delete('a');
      await expect(storage.set('c', 'z'.repeat(300))).resolves.toBeUndefined(); // 402 + 302

      await storage.set('b', 'y'.repeat(10)); // 402 -> 12 bytes
      await expect(storage.set('d', 'w'.repeat(600))).resolves.toBeUndefined(); // 302 + 12 + 602
      await expect(storage.set('e', 'v'.repeat(300))).rejects.toThrow(/storage quota exceeded/);
    });

    it('recounts from the directory before refusing, so files removed behind its back do not block writes', async () => {
      const storage = makeStorage(1024);
      await storage.set('a', 'x'.repeat(900)); // 902 bytes

      for (const file of fs.readdirSync(pluginDir())) fs.unlinkSync(path.join(pluginDir(), file));

      await expect(storage.set('b', 'y'.repeat(900))).resolves.toBeUndefined();
      // The recount did not forget the new key: a third write that cannot fit is still refused.
      await expect(storage.set('c', 'z'.repeat(300))).rejects.toThrow(/storage quota exceeded/);
    });

    it('starts again from zero once the plugin data is deleted', async () => {
      const configService = {
        get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.storageMaxBytes' ? 1024 : undefined),
      } as unknown as ConfigService;
      const service = new PluginStorageService(configService);
      const first = service.createPluginStorage('reinstalled');
      await first.set('state', 'x'.repeat(900));

      await service.deletePluginData('reinstalled');
      const second = service.createPluginStorage('reinstalled');

      await expect(second.set('state', 'y'.repeat(900))).resolves.toBeUndefined();
    });

    // The recount before a refusal puts a stale total right, so a write that ends up accepted cannot tell
    // one from a correct total. What a stale total costs is an extra directory read.
    it('takes a deleted key out of the total, so a write that then fits does not read the directory', async () => {
      const storage = makeStorage(1024);
      await storage.set('a', 'x'.repeat(500)); // 502 bytes
      await storage.set('b', 'y'.repeat(400)); // 402 bytes
      await storage.delete('a');

      const readdir = jest.spyOn(fs.promises, 'readdir');
      try {
        // 402 + 302 fits the quota only once the 502 bytes of 'a' are out of the total.
        await storage.set('c', 'z'.repeat(300));
        expect(readdir.mock.calls.filter(([dir]) => String(dir) === pluginDir())).toHaveLength(0);
      } finally {
        readdir.mockRestore();
      }
    });

    it('seeds the total again, once, after the plugin data is deleted', async () => {
      const configService = {
        get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.storageMaxBytes' ? 1024 : undefined),
      } as unknown as ConfigService;
      const service = new PluginStorageService(configService);
      await service.createPluginStorage('reinstalled').set('state', 'x'.repeat(100));

      await service.deletePluginData('reinstalled');
      const second = service.createPluginStorage('reinstalled');

      const readdir = jest.spyOn(fs.promises, 'readdir');
      try {
        // Small writes, so a total carried over from before the delete would still look right.
        await second.set('a', 'y'.repeat(100));
        await second.set('b', 'z'.repeat(100));
        expect(readdir.mock.calls.filter(([dir]) => String(dir) === pluginDir('reinstalled'))).toHaveLength(1);
      } finally {
        readdir.mockRestore();
      }
    });
  });
});

describe('PluginStorageService unreadable registry', () => {
  let dataDir: string;
  let configService: ConfigService;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-pluginreg-'));
    fs.mkdirSync(path.join(dataDir, 'plugins'));
    configService = { get: (k: string) => (k === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const writeEntry = (service: PluginStorageService): void =>
    service.setPluginEntry({
      id: 'other',
      type: PluginType.EXTENSION,
      name: 'Other',
      version: '1.0.0',
      status: PluginStatus.INSTALLED,
      config: {},
      builtIn: false,
      installedAt: new Date(),
      updatedAt: new Date(),
    });

  it.each([
    ['fails to parse', '[{"id":"p","config":{"apiKey":"SECRET"},"enabledByOperator":true},]'],
    ['is not an array', '{"id":"p","config":{"apiKey":"SECRET"}}'],
  ])('moves a registry that %s aside instead of overwriting it on the next save', (_label, content) => {
    fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), content);

    writeEntry(new PluginStorageService(configService));

    const aside = fs.readdirSync(path.join(dataDir, 'plugins')).filter(f => f.startsWith('registry.json.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dataDir, 'plugins', aside[0]), 'utf-8')).toBe(content);
  });

  it('rejects undefined values cleanly instead of throwing a TypeError in Buffer.byteLength', async () => {
    const svc = new PluginStorageService(configService);
    const kv = svc.createPluginStorage('p-undef');
    await expect(kv.set('bad', undefined)).rejects.toThrow('Plugin storage value is not JSON-serializable');
  });
});

describe('PluginStorageService async concurrency, serialization, and flush', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-pluginasync-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const makeService = (maxBytes?: number): PluginStorageService =>
    new PluginStorageService({
      get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.storageMaxBytes' ? maxBytes : undefined),
    } as unknown as ConfigService);

  it('prevents concurrent set() calls from bypassing maxPluginStorageBytes or drifting storageUsage', async () => {
    const service = makeService(1024);
    const pluginId = 'quota-race';
    const storage = service.createPluginStorage(pluginId);
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return realRename(oldPath, newPath);
    });

    try {
      const results = await Promise.allSettled([
        storage.set('k1', 'a'.repeat(400)),
        storage.set('k2', 'b'.repeat(400)),
        storage.set('k3', 'c'.repeat(400)),
        storage.set('k4', 'd'.repeat(400)),
        storage.set('k5', 'e'.repeat(400)),
      ]);

      const fulfilled = results.filter(r => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(2);
      expect(rejected).toHaveLength(3);
      for (const failure of rejected) {
        expect(String(failure.reason)).toMatch(/storage quota exceeded/);
      }
    } finally {
      renameSpy.mockRestore();
    }

    const pluginDir = path.join(dataDir, 'plugins', pluginId);
    const diskBytes = fs
      .readdirSync(pluginDir)
      .filter(f => f.startsWith('key-') && f.endsWith('.json'))
      .reduce((sum, f) => sum + fs.statSync(path.join(pluginDir, f)).size, 0);
    expect(diskBytes).toBe(804);

    // Running total stayed exact: a write that fits needs no directory recount, and one over quota fails.
    const readdirSpy = jest.spyOn(fs.promises, 'readdir');
    try {
      await expect(storage.set('small', 's'.repeat(150))).resolves.toBeUndefined(); // 804 + 152 = 956
      expect(readdirSpy.mock.calls.filter(([dir]) => String(dir) === pluginDir)).toHaveLength(0);
      await expect(storage.set('overflow', 'o'.repeat(100))).rejects.toThrow(/storage quota exceeded/);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('serializes concurrent set() and delete() on the same key deterministically', async () => {
    const service = makeService(1024);
    const pluginId = 'set-delete-race';
    const storage = service.createPluginStorage(pluginId);

    // Case 1: set() in flight followed by delete() must leave the key deleted.
    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameReady = new Promise<void>(resolve => (renameEntered = resolve));
    const renameGate = new Promise<void>(resolve => (releaseRename = resolve));
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (oldPath, newPath) => {
      renameEntered();
      await renameGate;
      return realRename(oldPath, newPath);
    });

    const pSet1 = storage.set('shared', { version: 1 });
    await renameReady;
    const pDel1 = storage.delete('shared');
    releaseRename();
    await Promise.all([pSet1, pDel1]);
    renameSpy.mockRestore();

    expect(await storage.get('shared')).toBeNull();
    expect(await storage.list()).toEqual([]);

    // Case 2: delete() in flight followed by set() must preserve the new value.
    await storage.set('shared', { version: 2 });
    let releaseUnlink!: () => void;
    let unlinkEntered!: () => void;
    const unlinkReady = new Promise<void>(resolve => (unlinkEntered = resolve));
    const unlinkGate = new Promise<void>(resolve => (releaseUnlink = resolve));
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    const unlinkSpy = jest.spyOn(fs.promises, 'unlink').mockImplementationOnce(async target => {
      unlinkEntered();
      await unlinkGate;
      return realUnlink(target);
    });

    const pDel2 = storage.delete('shared');
    await unlinkReady;
    const pSet2 = storage.set('shared', { version: 3 });
    releaseUnlink();
    await Promise.all([pDel2, pSet2]);
    unlinkSpy.mockRestore();

    expect(await storage.get('shared')).toEqual({ version: 3 });
  });

  it('flushPluginStorage waits for in-flight and chained async writes before resolving', async () => {
    const service = makeService();
    const pluginId = 'flush-plg';
    const storage = service.createPluginStorage(pluginId);

    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameReady = new Promise<void>(resolve => (renameEntered = resolve));
    const renameGate = new Promise<void>(resolve => (releaseRename = resolve));
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (oldPath, newPath) => {
      renameEntered();
      await renameGate;
      return realRename(oldPath, newPath);
    });

    const write1 = storage.set('first', { ok: 1 });
    await renameReady;

    let flushed = false;
    const flushPromise = service.flushPluginStorage(pluginId).then(() => {
      flushed = true;
    });
    // Queue a second write while flush is already waiting on the first.
    const write2 = storage.set('second', { ok: 2 });

    await new Promise(resolve => setImmediate(resolve));
    expect(flushed).toBe(false);

    releaseRename();
    await Promise.all([flushPromise, write1, write2]);
    renameSpy.mockRestore();

    expect(flushed).toBe(true);
    expect(await storage.get('first')).toEqual({ ok: 1 });
    expect(await storage.get('second')).toEqual({ ok: 2 });
    const files = fs.readdirSync(path.join(dataDir, 'plugins', pluginId));
    expect(files.filter(f => f.includes('.tmp'))).toEqual([]);
    const queues = (service as unknown as { storageQueues: Map<string, Promise<void>> }).storageQueues;
    expect(queues.size).toBe(0);
  });

  it('deletePluginData waits for in-flight writes before removing storage files', async () => {
    const service = makeService();
    const pluginId = 'delete-waits-plg';
    const storage = service.createPluginStorage(pluginId);

    const events: string[] = [];
    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameReady = new Promise<void>(resolve => (renameEntered = resolve));
    const renameGate = new Promise<void>(resolve => (releaseRename = resolve));
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (oldPath, newPath) => {
      renameEntered();
      await renameGate;
      await realRename(oldPath, newPath);
      events.push('rename_done');
    });
    const realRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
      events.push('rm_start');
      return realRm(target, opts);
    });

    const writePromise = storage.set('token', { secret: 'pending' });
    await renameReady;

    const deletePromise = service.deletePluginData(pluginId);
    await new Promise(resolve => setImmediate(resolve));
    expect(rmSpy).not.toHaveBeenCalled();

    releaseRename();
    await Promise.all([writePromise, deletePromise]);
    renameSpy.mockRestore();
    rmSpy.mockRestore();

    expect(events).toEqual(['rename_done', 'rm_start']);
    expect(fs.existsSync(path.join(dataDir, 'plugins', pluginId))).toBe(false);
  });

  it('cleans up per-plugin queue state on idle even after a rejected write', async () => {
    const service = makeService(64);
    const pluginId = 'cleanup-plg';
    const storage = service.createPluginStorage(pluginId);

    await expect(storage.set('too-big', 'x'.repeat(200))).rejects.toThrow(/storage quota exceeded/);
    await new Promise(resolve => setImmediate(resolve));

    const queues = (service as unknown as { storageQueues: Map<string, Promise<void>> }).storageQueues;
    expect(queues.size).toBe(0);

    await expect(storage.set('fits', 'ok')).resolves.toBeUndefined();
    expect(await storage.get('fits')).toBe('ok');
    await new Promise(resolve => setImmediate(resolve));
    expect(queues.size).toBe(0);
  });

  it('ignores temp files in list() and handles concurrent ENOENT cleanly on get()', async () => {
    const service = makeService();
    const pluginId = 'concurrent-read';
    const storage = service.createPluginStorage(pluginId);
    const pluginDir = path.join(dataDir, 'plugins', pluginId);

    await storage.set('live', { v: 1 });
    fs.writeFileSync(path.join(pluginDir, '.deadbeef.123.tmp'), 'partial');
    fs.writeFileSync(path.join(pluginDir, 'key-abc.json.tmp.123'), 'partial');

    expect(await storage.list()).toEqual(['live']);

    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const readSpy = jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(enoent);
    try {
      expect(await storage.get('live')).toBeNull();
    } finally {
      readSpy.mockRestore();
    }
  });

  // Answered as "no value", a failed read had a plugin write a fresh value over the one it could not read.
  it('rejects a get and a list the filesystem fails, and answers null for a value that does not parse', async () => {
    const service = makeService();
    const storage = service.createPluginStorage('failed-read');
    await storage.set('live', { v: 1 });

    const emfile = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    const readSpy = jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(emfile);
    const listSpy = jest.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(emfile);
    try {
      await expect(storage.get('live')).rejects.toThrow('EMFILE');
      await expect(storage.list()).rejects.toThrow('EMFILE');
    } finally {
      readSpy.mockRestore();
      listSpy.mockRestore();
    }
    expect(await storage.get('live')).toEqual({ v: 1 });

    const file = fs.readdirSync(path.join(dataDir, 'plugins', 'failed-read')).find(f => f.startsWith('key-'));
    fs.writeFileSync(path.join(dataDir, 'plugins', 'failed-read', String(file)), '{"v":');
    expect(await storage.get('live')).toBeNull();
  });

  it('handles ENOENT per entry in scanStorageBytes when a file vanishes between readdir and stat', async () => {
    const service = makeService(1024);
    const pluginId = 'vanish-scan';
    const storage = service.createPluginStorage(pluginId);
    const pluginDir = path.join(dataDir, 'plugins', pluginId);
    const ghostFile = `key-${Buffer.from('ghost').toString('base64url')}.json`;

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = jest.spyOn(fs.promises, 'readdir').mockImplementationOnce((async (
      target: fs.PathLike,
      options?: unknown,
    ) => {
      const entries = await realReaddir(target, options as never);
      if (String(target) === pluginDir) {
        return [...entries, ghostFile];
      }
      return entries;
    }) as typeof fs.promises.readdir);

    try {
      await expect(storage.set('real', { ok: true })).resolves.toBeUndefined();
      expect(await storage.get('real')).toEqual({ ok: true });
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('PluginLoaderService.disablePlugin awaits flushPluginStorage before resolving', async () => {
    const config = {
      get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined),
    } as unknown as ConfigService;
    const service = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(), service, {} as unknown as ModuleRef);

    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameReady = new Promise<void>(resolve => (renameEntered = resolve));
    const renameGate = new Promise<void>(resolve => (releaseRename = resolve));
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (oldPath, newPath) => {
      renameEntered();
      await renameGate;
      return realRename(oldPath, newPath);
    });

    let disableWrite: Promise<void> | undefined;
    loader.registerBuiltInPlugin(
      {
        id: 'flush-on-disable',
        name: 'Flush On Disable',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: ['storage:use'],
      },
      {
        onDisable: ctx => {
          // Deliberately kick off a storage write without awaiting it in onDisable.
          disableWrite = ctx.storage.set('disabled-state', { clean: true });
          return Promise.resolve();
        },
      },
    );
    await loader.enablePlugin('flush-on-disable');

    let disabled = false;
    const disablePromise = loader.disablePlugin('flush-on-disable').then(() => {
      disabled = true;
    });
    await renameReady;
    await new Promise(resolve => setImmediate(resolve));
    expect(disabled).toBe(false);

    releaseRename();
    await disablePromise;
    await disableWrite;
    renameSpy.mockRestore();

    expect(disabled).toBe(true);
    expect(await service.createPluginStorage('flush-on-disable').get('disabled-state')).toEqual({ clean: true });
  });

  it('PluginLoaderService.unloadPlugin awaits flushPluginStorage before resolving', async () => {
    const config = {
      get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined),
    } as unknown as ConfigService;
    const service = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(), service, {} as unknown as ModuleRef);

    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameReady = new Promise<void>(resolve => (renameEntered = resolve));
    const renameGate = new Promise<void>(resolve => (releaseRename = resolve));
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (oldPath, newPath) => {
      renameEntered();
      await renameGate;
      return realRename(oldPath, newPath);
    });

    let unloadWrite: Promise<void> | undefined;
    loader.registerBuiltInPlugin(
      {
        id: 'flush-on-unload',
        name: 'Flush On Unload',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: ['storage:use'],
      },
      {
        onUnload: ctx => {
          // Deliberately kick off a storage write without awaiting it in onUnload.
          unloadWrite = ctx.storage.set('final', { saved: true });
          return Promise.resolve();
        },
      },
    );

    let unloaded = false;
    const unloadPromise = loader.unloadPlugin('flush-on-unload').then(() => {
      unloaded = true;
    });
    await renameReady;
    await new Promise(resolve => setImmediate(resolve));
    expect(unloaded).toBe(false);

    releaseRename();
    await unloadPromise;
    await unloadWrite;
    renameSpy.mockRestore();

    expect(unloaded).toBe(true);
    expect(await service.createPluginStorage('flush-on-unload').get('final')).toEqual({ saved: true });
  });
});

describe('PluginStorageService filesystem symlink containment', () => {
  let dataDir: string;
  let service: PluginStorageService;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-plg-symlink-'));
    const config = {
      get: (k: string) => (k === 'dataDir' ? dataDir : undefined),
    } as unknown as ConfigService;
    service = new PluginStorageService(config);
    service.setPluginEntry({
      id: 'escape-test',
      type: PluginType.EXTENSION,
      name: 'Escape Test',
      version: '1.0.0',
      status: PluginStatus.INSTALLED,
      config: { secret: 'do-not-leak' },
      builtIn: false,
      installedAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses a symlinked pluginDataDir root before chmodSync', () => {
    const outsideDir = path.join(dataDir, 'outside-target');
    fs.mkdirSync(outsideDir, { mode: 0o755 });
    const symlinkRoot = path.join(dataDir, 'plugins', 'symlinked-plugin');
    fs.symlinkSync(outsideDir, symlinkRoot);

    expect(() => service.createPluginStorage('symlinked-plugin')).toThrow(/symlink/i);
    // Outside target permissions must stay untouched.
    expect(fs.statSync(outsideDir).mode & 0o777).toBe(0o755);
  });

  it('rejects symlinks planted inside pluginDataDir pointing to ../registry.json on get, set, delete, and list', async () => {
    const storage = service.createPluginStorage('escape-test');
    const pluginDataDir = path.join(dataDir, 'plugins', 'escape-test');
    const registryFile = path.join(dataDir, 'plugins', 'registry.json');
    expect(fs.existsSync(registryFile)).toBe(true);

    // Plant both a legacy-named symlink and an encoded-key symlink pointing to ../registry.json.
    const legacyLink = path.join(pluginDataDir, 'leak.json');
    const encodedName = `key-${Buffer.from('encoded-leak', 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}.json`;
    const encodedLink = path.join(pluginDataDir, encodedName);
    fs.symlinkSync(registryFile, legacyLink);
    fs.symlinkSync(registryFile, encodedLink);

    expect(await storage.get('leak')).toBeNull();
    expect(await storage.get('encoded-leak')).toBeNull();
    await expect(storage.set('encoded-leak', { overwrite: true })).rejects.toThrow(/unsafe/i);
    await expect(storage.delete('leak')).rejects.toThrow(/unsafe/i);
    await expect(storage.delete('encoded-leak')).rejects.toThrow(/unsafe/i);
    expect(await storage.list()).toEqual([]);

    // registry.json must remain completely intact.
    expect(fs.existsSync(registryFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(registryFile, 'utf8'))).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'escape-test' })]),
    );
  });
});

describe('PluginStorageService pre-stringify size and binary guards', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-pluginguard-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const makeStorage = (maxBytes?: number) => {
    const configService = {
      get: (k: string) => (k === 'dataDir' ? dataDir : k === 'plugins.storageMaxBytes' ? maxBytes : undefined),
    } as unknown as ConfigService;
    return new PluginStorageService(configService).createPluginStorage('guard-plugin');
  };

  it('rejects a 20 MB Uint8Array in under 50 ms without blocking the event loop', async () => {
    const storage = makeStorage();
    const bigBytes = new Uint8Array(20_000_000);
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    const start = performance.now();
    await expect(storage.set('k', bigBytes)).rejects.toThrow(/binary|typed array|not supported/i);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(50);
    expect(stringifySpy).not.toHaveBeenCalled();
  });

  it('rejects a 20M-element sparse array quickly with bounded stack memory and permits exact-quota custom toJSON items', async () => {
    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    try {
      const storage = makeStorage();
      const sparse = new Array(20_000_000);
      const stringifySpy = jest.spyOn(JSON, 'stringify');

      const start = performance.now();
      await expect(storage.set('sparse', sparse)).rejects.toThrow(/storage quota exceeded/);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(500);
      expect(stringifySpy).not.toHaveBeenCalled();
      stringifySpy.mockRestore();

      // Exact 3-byte boundary: [{ toJSON: () => 0 }] serializes to "[0]" (3 bytes).
      const tight = makeStorage(3);
      await expect(tight.set('exact', [{ toJSON: () => 0 }])).resolves.toBeUndefined();
      expect(await tight.get('exact')).toEqual([0]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects nested typed arrays, Buffer, ArrayBuffer, and DataView before JSON.stringify', async () => {
    const storage = makeStorage();
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    await expect(storage.set('nested', { buf: new Uint8Array(1024) })).rejects.toThrow(/binary|typed array/i);
    await expect(storage.set('node-buf', Buffer.alloc(64))).rejects.toThrow(/binary|typed array/i);
    await expect(storage.set('ab', new ArrayBuffer(64))).rejects.toThrow(/binary|typed array/i);
    await expect(storage.set('dv', new DataView(new ArrayBuffer(64)))).rejects.toThrow(/binary|typed array/i);
    expect(stringifySpy).not.toHaveBeenCalled();
  });

  it('rejects oversized strings and arrays before JSON.stringify and writes compact JSON for valid objects', async () => {
    const storage = makeStorage(1024);
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    await expect(storage.set('big-str', 'x'.repeat(2000))).rejects.toThrow(/storage quota exceeded/);
    await expect(storage.set('big-arr', new Array(1000).fill(1))).rejects.toThrow(/storage quota exceeded/);
    expect(stringifySpy).not.toHaveBeenCalled();

    stringifySpy.mockRestore();
    await storage.set('compact', { a: 1, b: [2, 3] });
    const dir = path.join(dataDir, 'plugins', 'guard-plugin');
    const files = fs.readdirSync(dir).filter(f => f.startsWith('key-') && f.endsWith('.json'));
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, files[0]), 'utf8')).toBe('{"a":1,"b":[2,3]}');
  });

  it('rejects undefined-key and nested array DAG bombs under default quota quickly without calling JSON.stringify', async () => {
    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    try {
      const storage = makeStorage();
      const stringifySpy = jest.spyOn(JSON, 'stringify');

      const undefinedObj: Record<string, unknown> = {};
      for (let i = 0; i < 1000; i++) undefinedObj[`k${i}`] = undefined;
      const undefinedBomb = new Array(55_000).fill(undefinedObj);

      let arrDag: unknown[] = [1];
      for (let i = 0; i < 25; i++) arrDag = [arrDag, arrDag];

      const start = performance.now();
      await expect(storage.set('undef-bomb', undefinedBomb)).rejects.toThrow(/storage quota exceeded/);
      await expect(storage.set('arr-dag', arrDag)).rejects.toThrow(/storage quota exceeded/);
      expect(performance.now() - start).toBeLessThan(2000);
      expect(stringifySpy).not.toHaveBeenCalled();

      // storage.list rejects non-string prefixes without coercing them via startsWith.
      let prefixDag: unknown[] = ['a'];
      for (let i = 0; i < 29; i++) prefixDag = [prefixDag, prefixDag];
      const prefixStart = performance.now();
      await expect(storage.list(prefixDag as unknown as string)).rejects.toThrow(/prefix must be a string/i);
      expect(performance.now() - prefixStart).toBeLessThan(2000);

      // A single flat object with >200,000 undefined-valued keys also fails fast without calling JSON.stringify.
      const flatUndefinedObj: Record<string, unknown> = {};
      for (let i = 0; i < 210_000; i++) flatUndefinedObj[`u${i}`] = undefined;
      const flatStart = performance.now();
      await expect(storage.set('flat-undef', flatUndefinedObj)).rejects.toThrow(/storage quota exceeded/);
      expect(performance.now() - flatStart).toBeLessThan(2000);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('permits a valid ~1.4 MiB JSON dataset with more than 200,000 real keys and objects under default 50 MiB quota', async () => {
    const storage = makeStorage();
    // 55,000 objects * 4 real keys = 220,000 real keys + 55,000 objects (~1.4 MiB compact JSON).
    const rows = Array.from({ length: 55_000 }, (_, i) => ({ a: i, b: 1, c: 'x', d: true }));
    await expect(storage.set('many-real-keys', rows)).resolves.toBeUndefined();

    const loaded = await storage.get<typeof rows>('many-real-keys');
    expect(loaded).toHaveLength(55_000);
    expect(loaded?.[0]).toEqual({ a: 0, b: 1, c: 'x', d: true });
    expect(loaded?.[54_999]).toEqual({ a: 54_999, b: 1, c: 'x', d: true });
  });

  it('estimates boxed primitives like JSON.stringify without per-character key traversal', async () => {
    const storage = makeStorage(16);
    // "hello" is 7 bytes in JSON; iterating index keys '0'..'4' would falsely estimate 39 bytes and reject under a 16-byte quota.
    await expect(storage.set('boxed-str', new String('hello'))).resolves.toBeUndefined();
    expect(await storage.get('boxed-str')).toBe('hello');
    await expect(storage.set('boxed-num', new Number(42))).resolves.toBeUndefined();
    expect(await storage.get('boxed-num')).toBe(42);
    await expect(storage.set('boxed-bool', new Boolean(false))).resolves.toBeUndefined();
    expect(await storage.get('boxed-bool')).toBe(false);

    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const start = performance.now();
    await expect(storage.set('boxed-big', new String('x'.repeat(2_000_000)))).rejects.toThrow(/storage quota exceeded/);
    expect(performance.now() - start).toBeLessThan(500);
    await expect(storage.set('boxed-bigint', Object(1n))).rejects.toThrow(/BigInt/i);
    expect(stringifySpy).not.toHaveBeenCalled();
  });

  it('throws when commitEntryChange is called with mustPersist=true in PostgreSQL mode', () => {
    const config = { get: (k: string) => (k === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const pgService = new PluginStorageService(config);
    jest.spyOn(pgService as unknown as { isPostgresBacked: () => boolean }, 'isPostgresBacked').mockReturnValue(true);

    const commit = (
      pgService as unknown as {
        commitEntryChange: (id: string, change: Record<string, unknown>, opts: { mustPersist?: boolean }) => void;
      }
    ).commitEntryChange.bind(pgService);
    expect(() => commit('pg-plugin', { status: PluginStatus.DISABLED }, { mustPersist: true })).toThrow(
      /commitEntryChangeDurable/,
    );
  });

  it('schema-qualifies plugin_registry, plugin_kv, and advisory lock keys under a custom PostgreSQL schema', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const txQuery = jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('SUM("byteSize")')) return Promise.resolve([{ total: '0' }]);
      return Promise.resolve([]);
    });
    const fakeMainDs = {
      isInitialized: true,
      options: { type: 'postgres', schema: 'tenant_main' },
      query: txQuery,
      transaction: jest.fn((fn: (manager: { query: typeof txQuery }) => Promise<unknown>) => fn({ query: txQuery })),
    };
    const config = { get: (k: string) => (k === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const pgService = new PluginStorageService(config, fakeMainDs as never);

    const storage = pgService.createPluginStorage('plug-1');
    await storage.get('k1');
    await storage.set('k1', { ok: true });

    expect(queries.some(q => q.sql.includes('"tenant_main"."plugin_kv"'))).toBe(true);
    expect(
      queries.some(
        q => q.sql.includes('pg_advisory_xact_lock') && Array.isArray(q.params) && q.params[1] === 'tenant_main:plug-1',
      ),
    ).toBe(true);
  });
});
