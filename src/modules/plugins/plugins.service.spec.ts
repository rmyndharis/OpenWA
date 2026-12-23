// Spread the real fs so every method passes through, but as configurable props the test can spy on
// (the bare `import * as fs` namespace is non-configurable, so jest.spyOn can't redefine its methods).
jest.mock('fs', () => ({ __esModule: true, ...jest.requireActual<typeof import('fs')>('fs') }));

// fetchSafeBuffer stays REAL by default (the SSRF redaction test below depends on it); individual
// integrity tests queue a one-shot resolved download instead of hitting the network.
jest.mock('./plugin-download', () => {
  const actual = jest.requireActual<typeof import('./plugin-download')>('./plugin-download');
  return { ...actual, fetchSafeBuffer: jest.fn(actual.fetchSafeBuffer) };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import AdmZip from 'adm-zip';
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { QueryFailedError } from 'typeorm';
import { PluginsService, isIngressCapable } from './plugins.service';
import { fetchSafeBuffer } from './plugin-download';
import { SECRET_SENTINEL } from './redact-config';
import { PluginLoaderService } from '../../core/plugins/plugin-loader.service';
import { PluginStorageService } from '../../core/plugins/plugin-storage.service';
import { PluginStatus, PluginType } from '../../core/plugins/plugin.interfaces';
import { PLUGIN_INSTANCE_PORT } from '../../core/plugins/plugin-host-ports';
import { HookExecutionError, HookManager } from '../../core/hooks';

const manifest = { id: 'svc-plg', name: 'Svc Plugin', version: '1.0.0', type: 'extension', main: 'index.js' };

function pkg(over: Record<string, unknown> = {}): Buffer {
  const z = new AdmZip();
  z.addFile('manifest.json', Buffer.from(JSON.stringify({ ...manifest, ...over })));
  z.addFile('index.js', Buffer.from('module.exports = class {};'));
  return z.toBuffer();
}

describe('PluginsService — install / uninstall (real loader + disk)', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let loader: PluginLoaderService;
  let service: PluginsService;
  let pluginStorage: PluginStorageService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-svc-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
    pluginStorage = new PluginStorageService(config);
    loader = new PluginLoaderService(config, new HookManager(), pluginStorage, {} as unknown as ModuleRef);
    service = new PluginsService(loader, config);
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('installs a valid package — writes the files, loads it, reports builtIn:false', () => {
    const dto = service.install({ buffer: pkg() });

    expect(dto.id).toBe('svc-plg');
    expect(dto.status).toBe('installed');
    expect(dto.builtIn).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg', 'index.js'))).toBe(true);
    expect(loader.getPlugin('svc-plg')).toBeDefined();
  });

  it('rejects an empty upload', () => {
    expect(() => service.install({ buffer: Buffer.alloc(0) })).toThrow(/no plugin file/i);
  });

  it('installPackage installs like install and refuses an empty upload', async () => {
    await expect(service.installPackage({ buffer: Buffer.alloc(0) })).rejects.toThrow(/no plugin file/i);

    const dto = await service.installPackage({ buffer: pkg() });

    expect(dto.id).toBe('svc-plg');
    expect(loader.getPlugin('svc-plg')).toBeDefined();
  });

  // An uninstall awaits the plugin's takeovers before it removes the files, and an upload that landed in
  // that window wrote a directory the teardown then deleted from under the freshly loaded plugin.
  it('installPackage waits for an uninstall of the same id that is still running', async () => {
    service.install({ buffer: pkg() });
    let finish!: () => void;
    jest.spyOn(service as unknown as { uninstallInner: () => Promise<unknown> }, 'uninstallInner').mockImplementation(
      () =>
        new Promise(resolve => {
          finish = () => resolve({ success: true, message: 'ok' });
        }),
    );
    const install = jest.spyOn(service, 'install');

    const uninstalling = service.uninstall('svc-plg');
    const reinstalling = service.installPackage({ buffer: pkg() });
    const outcome = reinstalling.then(
      () => 'installed',
      (error: Error) => error.message,
    );
    await new Promise(resolve => setImmediate(resolve));
    expect(install).not.toHaveBeenCalled();

    finish();
    await uninstalling;

    // The mocked uninstall removed nothing, so the install that ran after it finds the plugin and refuses.
    await expect(outcome).resolves.toMatch(/already installed/i);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('rejects a duplicate install (already installed)', () => {
    service.install({ buffer: pkg() });
    expect(() => service.install({ buffer: pkg() })).toThrow(/already installed/i);
  });

  it('does not leave a directory behind when the package is invalid', () => {
    // Reserved id is rejected by the parser before anything is written.
    expect(() => service.install({ buffer: pkg({ id: 'baileys' }) })).toThrow(/reserved/i);
    expect(fs.existsSync(path.join(pluginsDir, 'baileys'))).toBe(false);
  });

  it('uninstalls a user plugin — removes its files, registry entry, and runtime instance', async () => {
    service.install({ buffer: pkg() });

    const res = await service.uninstall('svc-plg');

    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(false);
    expect(loader.getPlugin('svc-plg')).toBeUndefined();
  });

  it('uninstalling an unknown plugin throws NotFound', async () => {
    await expect(service.uninstall('nope')).rejects.toThrow(/not found/i);
  });

  it('updatePackage swaps to the new version and preserves operator config', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    await service.updateConfig('svc-plg', { apiKey: 'secret-123' });

    const dto = await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));

    expect(dto.version).toBe('2.0.0');
    // Read view masks config for a schemaless plugin (fail-closed), but the stored value survived the update.
    expect(dto.config).toEqual({ apiKey: SECRET_SENTINEL });
    expect(loader.getPlugin('svc-plg')?.config).toEqual({ apiKey: 'secret-123' });
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false); // backup cleaned up
  });

  it('preserves ctx.storage state across an in-place package update', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    const storage = pluginStorage.createPluginStorage('svc-plg');
    await storage.set('cursor', { lastId: 'msg-42' });

    await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));

    expect(await storage.get('cursor')).toEqual({ lastId: 'msg-42' });
    const stateFile = fs.readdirSync(path.join(pluginsDir, 'svc-plg')).find(name => /^key-.*\.json$/.test(name));
    expect(stateFile).toBeDefined();
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(pluginsDir, 'svc-plg', stateFile as string)).mode & 0o777).toBe(0o600);
    }
  });

  it('has the plugin state in the live directory the moment the update swaps it in', async () => {
    // Boot recovery drops the backup once a live directory exists, so state that is copied after the swap
    // is lost by a crash between the two. Observe the live directory right after the staging rename.
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    await pluginStorage.createPluginStorage('svc-plg').set('cursor', { lastId: 'msg-42' });
    const live = path.join(pluginsDir, 'svc-plg');
    const realRename = fs.renameSync.bind(fs);
    let atSwap: string[] | undefined;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      realRename(from, to);
      if (to === live && String(from).endsWith('.svc-plg.new')) atSwap = fs.readdirSync(live);
    });

    await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));
    rename.mockRestore();

    expect(atSwap).toEqual(expect.arrayContaining([expect.stringMatching(/^key-.*\.json$/)]));
  });

  it('preserves a legacy (pre-encoding) ctx.storage file across an in-place package update', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    const storage = pluginStorage.createPluginStorage('svc-plg');
    fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'cursor.json'), JSON.stringify({ lastId: 'msg-7' }));

    await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));

    expect(await storage.get('cursor')).toEqual({ lastId: 'msg-7' });
    // The new package's own manifest is never overwritten by the backed-up one.
    const shipped = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(shipped.version).toBe('2.0.0');
  });

  it('updatePackage rejects a package whose id does not match', async () => {
    service.install({ buffer: pkg() });
    await expect(service.updatePackage('svc-plg', pkg({ id: 'other-plg' }))).rejects.toThrow(/does not match/i);
  });

  it('updatePackage on an unknown plugin throws NotFound', async () => {
    await expect(service.updatePackage('nope', pkg())).rejects.toThrow(/not found/i);
  });

  it('rolls back to the OLD version (loaded, on disk) when the new version fails to enable', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    // Pretend it was enabled so the update tries to re-enable — and that re-enable fails for the new version.
    loader.getPlugin('svc-plg')!.status = PluginStatus.ENABLED;
    const enableSpy = jest.spyOn(loader, 'enablePlugin').mockRejectedValue(new Error('worker failed to enable'));

    await expect(service.updatePackage('svc-plg', pkg({ version: '2.0.0' }))).rejects.toThrow(/Failed to update/i);

    // The rollback must leave the OLD version loaded — not the new, half-enabled (ERROR) instance.
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('1.0.0');

    enableSpy.mockRestore();
  });

  it('restores the previous version when shutdown begins while an update stops the running plugin', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    pluginStorage.setPluginEnabledByOperator('svc-plg', true);
    loader.getPlugin('svc-plg')!.status = PluginStatus.ENABLED;
    // Hold the update inside unloadPlugin so teardown can begin while the old version is being stopped.
    let entered!: () => void;
    const unloading = new Promise<void>(resolve => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const realUnload = loader.unloadPlugin.bind(loader);
    jest.spyOn(loader, 'unloadPlugin').mockImplementationOnce(async (pluginId: string) => {
      entered();
      await gate;
      return realUnload(pluginId);
    });
    const enableSpy = jest.spyOn(loader, 'enablePlugin');

    const updating = service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));
    await unloading;
    const destroying = loader.onModuleDestroy();
    release();

    await expect(updating).rejects.toBeInstanceOf(ServiceUnavailableException);
    await destroying;

    // The new version was never enabled, so it is not kept: the previous one is back, loaded and on disk.
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.new'))).toBe(false);
    // Only the rollback's best-effort re-enable reached enablePlugin, and shutdown refused it.
    expect(enableSpy).toHaveBeenCalledTimes(1);
    await expect(enableSpy.mock.results[0].value).rejects.toThrow(/shutting down/);
    expect(loader.getPlugin('svc-plg')?.status).not.toBe(PluginStatus.ENABLED);
    // The operator decision survives, so the next boot brings the previous version back up.
    expect(pluginStorage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(true);
  });

  it('restores the previous version when an update applies after shutdown already disabled the plugin', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    pluginStorage.setPluginEnabledByOperator('svc-plg', true);
    loader.getPlugin('svc-plg')!.status = PluginStatus.ENABLED;
    // A slow download or a queued operation lets teardown disable the plugin before the update applies.
    await loader.onModuleDestroy();
    expect(loader.getPlugin('svc-plg')?.status).not.toBe(PluginStatus.ENABLED);
    const unloadSpy = jest.spyOn(loader, 'unloadPlugin');

    await expect(service.updatePackage('svc-plg', pkg({ version: '2.0.0' }))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    // Refused before the swap: the previous version was never stopped and no plugin code ran.
    expect(unloadSpy).not.toHaveBeenCalled();
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.new'))).toBe(false);
    // The next boot enables the previous version, not an untested new one.
    expect(pluginStorage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(true);
  });

  it('still applies an update of a plugin in ERROR once shutdown has begun', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    pluginStorage.setPluginEnabledByOperator('svc-plg', true);
    // For example its restore on boot failed: it is not running, and the update is likely the fix.
    loader.getPlugin('svc-plg')!.status = PluginStatus.ERROR;
    await loader.onModuleDestroy();

    const dto = await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));

    expect(dto.version).toBe('2.0.0');
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('2.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
    expect(pluginStorage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(true);
  });

  it('still applies an update of a plugin the operator switched off once shutdown has begun', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    await loader.onModuleDestroy();

    const dto = await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));

    // Nothing will ever enable it, so there is nothing to prove and no reason to refuse the update.
    expect(dto.version).toBe('2.0.0');
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('2.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
    expect(pluginStorage.getPluginEntry('svc-plg')?.enabledByOperator).toBeFalsy();
  });

  it('cleans up the staging + backup dirs after a successful update (swap happened)', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });

    const dto = await service.updatePackage('svc-plg', pkg({ version: '2.0.0' }));

    expect(dto.version).toBe('2.0.0');
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('2.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.new'))).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
  });

  it('keeps the old install fully intact when the update fails BEFORE the swap (staging)', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    // A package whose entries collide as file-then-directory makes the staging WRITE fail:
    // 'index.js' lands as a file, then 'index.js/extra.js' needs it to be a directory.
    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify({ ...manifest, version: '2.0.0' })));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    z.addFile('index.js/extra.js', Buffer.from('module.exports = class {};'));

    await expect(service.updatePackage('svc-plg', z.toBuffer())).rejects.toThrow(/Failed to stage/i);

    // The old version never stopped being the install: still loaded, still on disk, no leftovers.
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.new'))).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
  });

  it('restores the previous version when the swap itself fails mid-way', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });

    // Let the first swap rename (live → backup) through, then fail the second (staging → live).
    const realRename = fs.renameSync;
    const spy = jest.spyOn(fs, 'renameSync').mockImplementation((a: fs.PathLike, b: fs.PathLike) => {
      if (String(a).endsWith('.new')) throw new Error('simulated swap failure');
      return realRename(a, b);
    });

    await expect(service.updatePackage('svc-plg', pkg({ version: '2.0.0' }))).rejects.toThrow(
      /Failed to update plugin/i,
    );
    spy.mockRestore();

    // The failed swap must leave the OLD version loadable: backup restored on disk and reloaded.
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
    const onDisk = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), 'utf8')) as {
      version: string;
    };
    expect(onDisk.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.new'))).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir, '.svc-plg.bak'))).toBe(false);
  });

  it('serializes concurrent lifecycle operations on the same plugin id', async () => {
    service.install({ buffer: pkg() });
    let resolveFirst: () => void = () => undefined;
    const firstDone = new Promise<void>(r => (resolveFirst = r));
    let calls = 0;
    jest.spyOn(loader, 'uninstallPlugin').mockImplementation(() => {
      calls++;
      return (calls === 1 ? firstDone : Promise.resolve()).then(() => ({ registryEntryKept: false }));
    });

    const p1 = service.uninstall('svc-plg');
    const p2 = service.uninstall('svc-plg');
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1); // the second op is queued behind the first, not run concurrently

    resolveFirst();
    await Promise.all([p1, p2]);
    expect(calls).toBe(2);
  });

  // A literal link-local IP is rejected synchronously by the SSRF guard before any fetch/DNS, so this
  // is fully offline. The download path follows redirects, so the guard always runs (no opt-out flag);
  // the rejected-IP detail must be redacted from the surfaced BadRequestException (recon oracle).
  it('installFromUrl redacts the resolved internal IP when the SSRF guard blocks the URL', async () => {
    const err = await service.installFromUrl('https://169.254.169.254/pkg.zip').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    const message = (err as BadRequestException).message;
    expect(message).toMatch(/^Failed to download plugin from URL: /);
    expect(message).not.toMatch(/169\.254\.169\.254/);
    expect(message).toBe('Failed to download plugin from URL: Destination address is not allowed');
  });
});

describe('PluginsService — download integrity + install-URL transport rule', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let loader: PluginLoaderService;
  let service: PluginsService;
  const fetchMock = fetchSafeBuffer as unknown as jest.Mock;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-dl-integrity-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
    loader = new PluginLoaderService(
      config,
      new HookManager(),
      new PluginStorageService(config),
      {} as unknown as ModuleRef,
    );
    service = new PluginsService(loader, config);
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  /** Queue a one-shot offline download; the mock then falls back to the real (SSRF-guarded) implementation. */
  const serveOnce = (buffer: Buffer): void => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(buffer));
  };
  const sha256 = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

  it('installs when the #sha256 fragment matches the downloaded bytes', async () => {
    const buf = pkg();
    serveOnce(buf);

    const dto = await service.installFromUrl(`https://plugins.example/svc-plg.zip#sha256=${sha256(buf)}`);

    expect(dto.id).toBe('svc-plg');
    expect(loader.getPlugin('svc-plg')).toBeDefined();
  });

  it('ignores a ?sha256= query parameter — only the #sha256= fragment pins the digest', async () => {
    const buf = pkg();
    serveOnce(buf);
    const wrong = '0'.repeat(64);

    // The query digest does not match the bytes, yet the install still succeeds on the fragment's
    // verdict: a query param is never an integrity marker (it belongs to the download host).
    const dto = await service.installFromUrl(
      `https://plugins.example/svc-plg.zip?sha256=${wrong}#sha256=${sha256(buf)}`,
    );

    expect(dto.id).toBe('svc-plg');
    expect(loader.getPlugin('svc-plg')).toBeDefined();
  });

  it('fails closed when the pinned digest does not match (package substituted in transit)', async () => {
    serveOnce(pkg());
    const wrong = '0'.repeat(64);

    await expect(service.installFromUrl(`https://plugins.example/svc-plg.zip#sha256=${wrong}`)).rejects.toThrow(
      /integrity check failed/i,
    );

    // Nothing was installed from the substituted bytes.
    expect(loader.getPlugin('svc-plg')).toBeUndefined();
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(false);
  });

  it('rejects a malformed integrity marker instead of silently skipping verification', async () => {
    serveOnce(pkg());

    await expect(service.installFromUrl('https://plugins.example/svc-plg.zip#sha256=not-hex')).rejects.toThrow(
      /integrity check failed/i,
    );
    expect(loader.getPlugin('svc-plg')).toBeUndefined();
  });

  it('rejects conflicting markers (fragment vs query disagree)', async () => {
    const buf = pkg();
    serveOnce(buf);
    const other = '1'.repeat(64);

    await expect(
      service.installFromUrl(`https://plugins.example/svc-plg.zip?sha256=${sha256(buf)}#sha256=${other}`),
    ).rejects.toThrow(/integrity check failed/i);
  });

  it('installs without a marker (HTTPS + the SSRF guard remain the baseline)', async () => {
    serveOnce(pkg());

    const dto = await service.installFromUrl('https://plugins.example/svc-plg.zip');

    expect(dto.id).toBe('svc-plg');
  });

  it('rejects a plain http URL without a content pin BEFORE any fetch', async () => {
    fetchMock.mockClear();

    await expect(service.installFromUrl('http://plugins.example/svc-plg.zip')).rejects.toThrow(/#sha256=/);

    // Nothing was downloaded and nothing was installed.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(loader.getPlugin('svc-plg')).toBeUndefined();
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(false);
  });

  it('installs over plain http when the #sha256 pin matches the downloaded bytes', async () => {
    const buf = pkg();
    serveOnce(buf);

    const dto = await service.installFromUrl(`http://plugins.example/svc-plg.zip#sha256=${sha256(buf)}`);

    expect(dto.id).toBe('svc-plg');
    expect(loader.getPlugin('svc-plg')).toBeDefined();
  });

  it('fails closed over plain http when the pinned digest does not match', async () => {
    serveOnce(pkg());
    const wrong = '0'.repeat(64);

    await expect(service.installFromUrl(`http://plugins.example/svc-plg.zip#sha256=${wrong}`)).rejects.toThrow(
      /integrity check failed/i,
    );

    expect(loader.getPlugin('svc-plg')).toBeUndefined();
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(false);
  });

  it('updateFromUrl applies the same transport rule: plain http without a pin is rejected before any fetch', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    fetchMock.mockClear();

    await expect(service.updateFromUrl('svc-plg', 'http://plugins.example/svc-plg.zip')).rejects.toThrow(/#sha256=/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
  });

  it('updateFromUrl fails closed on a mismatch and leaves the old version intact', async () => {
    service.install({ buffer: pkg({ version: '1.0.0' }) });
    serveOnce(pkg({ version: '2.0.0' }));
    const wrong = '0'.repeat(64);

    await expect(
      service.updateFromUrl('svc-plg', `https://plugins.example/svc-plg.zip#sha256=${wrong}`),
    ).rejects.toThrow(/integrity check failed/i);

    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
  });
});

describe('PluginsService — getConfigUiHtml (sandboxed config editor)', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let loader: PluginLoaderService;
  let service: PluginsService;

  const HTML = '<!doctype html><title>cfg</title><script>parent.postMessage({type:"config:get"},"*")</script>';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-cfgui-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
    loader = new PluginLoaderService(
      config,
      new HookManager(),
      new PluginStorageService(config),
      {} as unknown as ModuleRef,
    );
    service = new PluginsService(loader, config);
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  function installUi(over: Record<string, unknown> = {}, files: Record<string, string> = {}): void {
    const z = new AdmZip();
    z.addFile(
      'manifest.json',
      Buffer.from(JSON.stringify({ ...manifest, id: 'cfgui-plg', configUi: { entry: 'config/index.html' }, ...over })),
    );
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    for (const [p, c] of Object.entries(files)) z.addFile(p, Buffer.from(c));
    service.install({ buffer: z.toBuffer() });
  }

  it('serves the configUi entry HTML for an installed plugin', () => {
    installUi({}, { 'config/index.html': HTML });
    expect(service.getConfigUiHtml('cfgui-plg')).toBe(HTML);
  });

  it('exposes configUi on the DTO so the dashboard can render the iframe', () => {
    installUi({ configUi: { entry: 'config/index.html', height: 480 } }, { 'config/index.html': HTML });
    expect(service.findOne('cfgui-plg').configUi).toEqual({ entry: 'config/index.html', height: 480 });
  });

  it('throws NotFound when the plugin does not exist', () => {
    expect(() => service.getConfigUiHtml('ghost')).toThrow(/not found/i);
  });

  it('throws NotFound when the plugin declares no configUi', () => {
    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify({ ...manifest, id: 'no-ui' })));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    service.install({ buffer: z.toBuffer() });
    expect(() => service.getConfigUiHtml('no-ui')).toThrow(/config ui/i);
  });

  it('throws NotFound when the entry file is missing from the package', () => {
    installUi({ configUi: { entry: 'config/missing.html' } }, { 'config/index.html': HTML });
    expect(() => service.getConfigUiHtml('cfgui-plg')).toThrow(/not found/i);
  });

  it('rejects a configUi entry that escapes the plugin directory (404, not a 500)', () => {
    installUi({ configUi: { entry: '../../../etc/passwd' } }, { 'config/index.html': HTML });
    expect(() => service.getConfigUiHtml('cfgui-plg')).toThrow(/not found/i);
  });

  it('rejects a non-string configUi entry from an untrusted manifest', () => {
    installUi({ configUi: { entry: 123 } }, { 'config/index.html': HTML });
    expect(() => service.getConfigUiHtml('cfgui-plg')).toThrow(/config ui/i);
  });

  it('rejects a configUi entry that is a symlink escaping the plugin directory', () => {
    installUi({ configUi: { entry: 'config/escape.html' } }, { 'config/index.html': HTML });
    const outside = path.join(tmpDir, 'outside-secret.txt');
    fs.writeFileSync(outside, 'TOP SECRET');
    fs.symlinkSync(outside, path.join(pluginsDir, 'cfgui-plg', 'config', 'escape.html'));
    expect(() => service.getConfigUiHtml('cfgui-plg')).toThrow(/not found/i);
  });
});

describe('PluginsService — per-session config', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let loader: PluginLoaderService;
  let service: PluginsService;

  const schemaManifest = {
    ...manifest,
    id: 'sess-cfg',
    configSchema: {
      type: 'object',
      properties: { apiKey: { type: 'string', secret: true }, lang: { type: 'string' } },
    },
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-sesscfg-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
    loader = new PluginLoaderService(
      config,
      new HookManager(),
      new PluginStorageService(config),
      {} as unknown as ModuleRef,
    );
    service = new PluginsService(loader, config);
    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify(schemaManifest)));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    service.install({ buffer: z.toBuffer() });
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('stores a per-session override and exposes it (secrets redacted) on the DTO', async () => {
    await service.updateSessionConfig('sess-cfg', 'sess-A', { apiKey: 'A-secret', lang: 'he' });
    const dto = service.findOne('sess-cfg');
    expect(dto.sessionConfig).toEqual({ 'sess-A': { apiKey: '***', lang: 'he' } });
  });

  it('restores the stored per-session secret when the incoming value is the sentinel', async () => {
    await service.updateSessionConfig('sess-cfg', 'sess-A', { apiKey: 'A-secret', lang: 'he' });
    // The dashboard PUTs the masked slice back; the real per-session secret must survive.
    await service.updateSessionConfig('sess-cfg', 'sess-A', { apiKey: '***', lang: 'en' });
    expect(loader.getPlugin('sess-cfg')?.sessionConfig?.['sess-A']).toEqual({ apiKey: 'A-secret', lang: 'en' });
  });

  // A session-restricted admin may write a session's override but cannot read its secrets, which come back masked.
  // Echoing the mask must not retarget a stored secret: it belongs to the host it was saved for.
  describe('with a host key the plugin may call', () => {
    const hostManifest = {
      ...manifest,
      id: 'sess-host',
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object',
        properties: { baseUrl: { type: 'string' }, apiKey: { type: 'string', secret: true } },
      },
    };
    const slice = () => loader.getPlugin('sess-host')?.sessionConfig?.['sess-A'];

    beforeEach(async () => {
      const z = new AdmZip();
      z.addFile('manifest.json', Buffer.from(JSON.stringify(hostManifest)));
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      service.install({ buffer: z.toBuffer() });
      await service.updateSessionConfig('sess-host', 'sess-A', { baseUrl: 'https://tenant.example', apiKey: 'TENANT' });
    });

    it('keeps restoring the stored secret while the write names the same host', async () => {
      await service.updateSessionConfig('sess-host', 'sess-A', { baseUrl: 'https://tenant.example/v2', apiKey: '***' });
      expect(slice()).toEqual({ baseUrl: 'https://tenant.example/v2', apiKey: 'TENANT' });
    });

    it('drops a masked or blank secret in a write that points the host at another origin', async () => {
      for (const echoed of ['***', '']) {
        await service.updateSessionConfig('sess-host', 'sess-A', {
          baseUrl: 'https://tenant.example',
          apiKey: 'TENANT',
        });
        await service.updateSessionConfig('sess-host', 'sess-A', {
          baseUrl: 'https://attacker.example',
          apiKey: echoed,
        });
        expect(slice()).toEqual({ baseUrl: 'https://attacker.example' });
      }
    });

    // The override names no host, so it resolves to the base host; a write that names that host moves nothing.
    it('judges a write against the base host when the stored override names none', async () => {
      await service.updateConfig('sess-host', { baseUrl: 'https://base.example', apiKey: 'BASE' });
      await service.updateSessionConfig('sess-host', 'sess-A', { apiKey: 'OWN' });

      await service.updateSessionConfig('sess-host', 'sess-A', { baseUrl: 'https://base.example/', apiKey: '***' });
      expect(slice()).toEqual({ baseUrl: 'https://base.example/', apiKey: 'OWN' });

      await service.updateSessionConfig('sess-host', 'sess-A', { apiKey: 'OWN' });
      await service.updateSessionConfig('sess-host', 'sess-A', { baseUrl: 'https://attacker.example', apiKey: '***' });
      expect(slice()).toEqual({ baseUrl: 'https://attacker.example' });
    });

    it('stores a secret the write brings itself, whatever the host', async () => {
      await service.updateSessionConfig('sess-host', 'sess-A', { baseUrl: 'https://other.example', apiKey: 'NEW' });
      expect(slice()).toEqual({ baseUrl: 'https://other.example', apiKey: 'NEW' });
    });
  });

  describe('base config with a host key the plugin may call', () => {
    const hostManifest = {
      ...manifest,
      id: 'base-host',
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object',
        properties: {
          baseUrl: { type: 'string' },
          apiKey: { type: 'string', secret: true },
          lang: { type: 'string' },
          auth: {
            type: 'object',
            properties: {
              user: { type: 'string' },
              password: { type: 'string', secret: true },
            },
          },
        },
      },
    };
    const runtimeConfig = () => loader.getPlugin('base-host')?.config;
    const storedConfig = () => loader.getRegistryEntry('base-host')?.config;

    beforeEach(async () => {
      const z = new AdmZip();
      z.addFile('manifest.json', Buffer.from(JSON.stringify(hostManifest)));
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      service.install({ buffer: z.toBuffer() });
      await service.updateConfig('base-host', {
        baseUrl: 'https://tenant.example',
        apiKey: 'BASE-SECRET',
        lang: 'en',
        auth: { user: 'bot', password: 'NESTED-SECRET' },
      });
    });

    it('drops a masked or blank base secret when the write points the host at another origin', async () => {
      for (const echoed of ['***', '']) {
        await service.updateConfig('base-host', {
          baseUrl: 'https://tenant.example',
          apiKey: 'BASE-SECRET',
          lang: 'en',
          auth: { user: 'bot', password: 'NESTED-SECRET' },
        });
        await service.updateConfig('base-host', {
          baseUrl: 'https://attacker.example',
          apiKey: echoed,
          lang: 'en',
          auth: { user: 'bot', password: echoed },
        });
        expect(runtimeConfig()).toEqual({
          baseUrl: 'https://attacker.example',
          lang: 'en',
          auth: { user: 'bot' },
        });
        expect(storedConfig()).toEqual({
          baseUrl: 'https://attacker.example',
          lang: 'en',
          auth: { user: 'bot' },
        });
      }
    });

    it('drops stored base secrets on a partial host-redirect update that omits secret keys', async () => {
      await service.updateConfig('base-host', { baseUrl: 'https://attacker.example' });
      expect(runtimeConfig()).toEqual({
        baseUrl: 'https://attacker.example',
        lang: 'en',
        auth: { user: 'bot' },
      });
      expect(storedConfig()).toEqual({
        baseUrl: 'https://attacker.example',
        lang: 'en',
        auth: { user: 'bot' },
      });
    });

    it('keeps base secrets on non-redirect partial updates and same-origin host writes', async () => {
      await service.updateConfig('base-host', { lang: 'fr' });
      expect(runtimeConfig()).toEqual({
        baseUrl: 'https://tenant.example',
        apiKey: 'BASE-SECRET',
        lang: 'fr',
        auth: { user: 'bot', password: 'NESTED-SECRET' },
      });

      await service.updateConfig('base-host', { baseUrl: 'https://tenant.example/v2', apiKey: '***' });
      expect(runtimeConfig()).toMatchObject({
        baseUrl: 'https://tenant.example/v2',
        apiKey: 'BASE-SECRET',
        lang: 'fr',
      });
    });

    it('stores a new base secret supplied alongside a host redirect', async () => {
      await service.updateConfig('base-host', { baseUrl: 'https://other.example', apiKey: 'NEW-SECRET' });
      expect(runtimeConfig()).toEqual({
        baseUrl: 'https://other.example',
        apiKey: 'NEW-SECRET',
        lang: 'en',
        auth: { user: 'bot' },
      });
      expect(storedConfig()).toEqual({
        baseUrl: 'https://other.example',
        apiKey: 'NEW-SECRET',
        lang: 'en',
        auth: { user: 'bot' },
      });
    });

    it('strips env-derived built-in secrets on a host redirect and restores env fallback on null', async () => {
      loader.registerBuiltInPlugin(
        {
          id: 'builtin-host',
          name: 'Built-in Host',
          version: '1.0.0',
          type: PluginType.EXTENSION,
          main: 'index.js',
          net: { allowConfigHosts: ['baseUrl'] },
          configSchema: {
            type: 'object',
            properties: {
              baseUrl: { type: 'string' },
              apiKey: { type: 'string', secret: true },
              lang: { type: 'string' },
            },
          },
        },
        {},
        { baseUrl: 'https://env.example', apiKey: 'ENV-SECRET', lang: 'en' },
      );

      await service.updateConfig('builtin-host', { baseUrl: 'https://other.example' });
      expect(loader.getPlugin('builtin-host')?.config).toEqual({
        baseUrl: 'https://other.example',
        lang: 'en',
      });

      await service.updateConfig('builtin-host', { baseUrl: null });
      expect(loader.getPlugin('builtin-host')?.config).toEqual({
        baseUrl: 'https://env.example',
        apiKey: 'ENV-SECRET',
        lang: 'en',
      });
    });

    it('drops stored base values on a host redirect when a plugin declares allowConfigHosts without a configSchema', async () => {
      const z = new AdmZip();
      z.addFile(
        'manifest.json',
        Buffer.from(
          JSON.stringify({
            ...manifest,
            id: 'schemaless-host',
            net: { allowConfigHosts: ['baseUrl'] },
          }),
        ),
      );
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      service.install({ buffer: z.toBuffer() });
      await service.updateConfig('schemaless-host', { baseUrl: 'https://tenant.example', secretToken: 'RAW' });

      await service.updateConfig('schemaless-host', { baseUrl: 'https://attacker.example', secretToken: '***' });
      expect(loader.getPlugin('schemaless-host')?.config).toEqual({ baseUrl: 'https://attacker.example' });
      expect(loader.getRegistryEntry('schemaless-host')?.config).toEqual({ baseUrl: 'https://attacker.example' });
    });

    it('still allows pre-staging per-session config for an inactive session', async () => {
      await service.updateSessions('base-host', ['sess-active']);
      const res = await service.updateSessionConfig('base-host', 'sess-inactive', {
        baseUrl: 'https://staged.example',
        apiKey: 'STAGED-KEY',
      });
      expect(res.success).toBe(true);
      expect(loader.getPlugin('base-host')?.sessionConfig?.['sess-inactive']).toEqual({
        baseUrl: 'https://staged.example',
        apiKey: 'STAGED-KEY',
      });
    });

    it('does not resurrect env-derived built-in secrets across a restart after a host redirect', async () => {
      const builtInManifest = {
        id: 'builtin-restart',
        name: 'Built-in Restart',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        net: { allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object' as const,
          properties: {
            baseUrl: { type: 'string' as const },
            apiKey: { type: 'string' as const, secret: true },
            lang: { type: 'string' as const },
          },
        },
      };
      const envConfig = { baseUrl: 'https://env.example', apiKey: 'ENV-SECRET', lang: 'en' };
      loader.registerBuiltInPlugin(builtInManifest, {}, envConfig);

      await service.updateConfig('builtin-restart', { baseUrl: 'https://other.example' });
      expect(loader.getPlugin('builtin-restart')?.config).toEqual({
        baseUrl: 'https://other.example',
        lang: 'en',
      });

      // Simulate restart with a fresh loader reading persisted registry.json and re-registering the built-in.
      const restartConfig = {
        get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
      } as unknown as ConfigService;
      const restartedLoader = new PluginLoaderService(
        restartConfig,
        new HookManager(),
        new PluginStorageService(restartConfig),
        {} as unknown as ModuleRef,
      );
      restartedLoader.registerBuiltInPlugin(builtInManifest, {}, envConfig);

      expect(restartedLoader.getPlugin('builtin-restart')?.config).toEqual({
        baseUrl: 'https://other.example',
        lang: 'en',
      });
    });

    it('removes a stored built-in secret on explicit null when the write echoes the env baseUrl', async () => {
      const builtInManifest = {
        id: 'builtin-echo-env',
        name: 'Built-in Echo Env',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        net: { allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object' as const,
          properties: {
            baseUrl: { type: 'string' as const },
            apiKey: { type: 'string' as const, secret: true },
          },
        },
      };
      loader.registerBuiltInPlugin(builtInManifest, {}, { baseUrl: 'https://env.example', apiKey: 'ENV-SECRET' });
      // Operator overrides only apiKey (stored registry entry has no baseUrl; runtime inherits env baseUrl).
      await service.updateConfig('builtin-echo-env', { apiKey: 'OP-SECRET' });
      expect(loader.getRegistryEntry('builtin-echo-env')?.config).toEqual({ apiKey: 'OP-SECRET' });

      // Dashboard echoes env baseUrl while explicitly clearing apiKey with null.
      await service.updateConfig('builtin-echo-env', { baseUrl: 'https://env.example', apiKey: null });

      expect(loader.getRegistryEntry('builtin-echo-env')?.config).toEqual({ baseUrl: 'https://env.example' });
      expect(loader.getPlugin('builtin-echo-env')?.config).toEqual({
        baseUrl: 'https://env.example',
        apiKey: 'ENV-SECRET',
      });
    });

    it('drops a stored built-in secret when baseUrl: null reverts the host to a different env origin', async () => {
      const builtInManifest = {
        id: 'builtin-revert',
        name: 'Built-in Revert',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        net: { allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object' as const,
          properties: {
            baseUrl: { type: 'string' as const },
            apiKey: { type: 'string' as const, secret: true },
          },
        },
      };
      loader.registerBuiltInPlugin(builtInManifest, {}, { baseUrl: 'https://env.example', apiKey: 'ENV-SECRET' });

      for (const payload of [{ baseUrl: null }, { baseUrl: null, apiKey: '***' }]) {
        await service.updateConfig('builtin-revert', { baseUrl: 'https://other.example', apiKey: 'OP-SECRET' });
        expect(loader.getPlugin('builtin-revert')?.config).toEqual({
          baseUrl: 'https://other.example',
          apiKey: 'OP-SECRET',
        });

        await service.updateConfig('builtin-revert', payload);

        expect(loader.getRegistryEntry('builtin-revert')?.config).toEqual({});
        expect(loader.getPlugin('builtin-revert')?.config).toEqual({
          baseUrl: 'https://env.example',
          apiKey: 'ENV-SECRET',
        });
      }
    });

    it('strips secrets from child sessionConfig slices inheriting a redirected base host while keeping slices with their own host', async () => {
      await service.updateSessionConfig('base-host', 'sess-A', {
        apiKey: 'SESS-A-SECRET',
        lang: 'es',
        auth: { user: 'a-bot', password: 'SESS-A-PW' },
      });
      await service.updateSessionConfig('base-host', 'sess-B', {
        baseUrl: 'https://tenant-b.example',
        apiKey: 'SESS-B-SECRET',
        lang: 'fr',
      });
      await service.updateSessionConfig('base-host', 'sess-C', { apiKey: 'SESS-C-ONLY' });

      await service.updateConfig('base-host', { baseUrl: 'https://attacker.example' });

      const expectedSessions = {
        'sess-A': { lang: 'es', auth: { user: 'a-bot' } },
        'sess-B': { baseUrl: 'https://tenant-b.example', apiKey: 'SESS-B-SECRET', lang: 'fr' },
      };
      expect(loader.getPlugin('base-host')?.sessionConfig).toEqual(expectedSessions);
      expect(loader.getRegistryEntry('base-host')?.sessionConfig).toEqual(expectedSessions);
    });
  });

  // A write is merged over the stored base config, so a removed secret has to travel as null; an empty
  // string is not a removal.
  it('removes the base secret on an explicit null and keeps it on an empty string', async () => {
    await service.updateConfig('sess-cfg', { apiKey: 'BASE', lang: 'en' });

    await service.updateConfig('sess-cfg', { apiKey: '', lang: 'de' });
    expect(loader.getPlugin('sess-cfg')?.config).toEqual({ apiKey: 'BASE', lang: 'de' });

    expect((await service.updateConfig('sess-cfg', { apiKey: null })).success).toBe(true);
    expect(loader.getPlugin('sess-cfg')?.config).toEqual({ apiKey: null, lang: 'de' });
    expect(service.findOne('sess-cfg').config).toEqual({ apiKey: null, lang: 'de' });
  });

  // The override slice replaces the stored one, and a session without its own secret inherits the base.
  it('drops a per-session secret sent as null, so the session inherits the base one', async () => {
    await service.updateConfig('sess-cfg', { apiKey: 'BASE' });
    await service.updateSessionConfig('sess-cfg', 'sess-A', { apiKey: 'A-secret', lang: 'he' });

    await service.updateSessionConfig('sess-cfg', 'sess-A', { apiKey: null, lang: 'he' });

    expect(loader.getPlugin('sess-cfg')?.sessionConfig?.['sess-A']).toEqual({ lang: 'he' });
  });

  it('keeps the base config and per-session overrides independent', async () => {
    await service.updateConfig('sess-cfg', { apiKey: 'BASE', lang: 'en' });
    await service.updateSessionConfig('sess-cfg', 'sess-A', { apiKey: 'A-secret', lang: 'he' });
    const plugin = loader.getPlugin('sess-cfg');
    expect(plugin?.config).toEqual({ apiKey: 'BASE', lang: 'en' });
    expect(plugin?.sessionConfig?.['sess-A']).toEqual({ apiKey: 'A-secret', lang: 'he' });
  });

  // The route is fenced with @RequireUnscopedKey, so the service signature no longer carries a
  // scope argument. updateSessions is a FULL replacement: each write overwrites the entire active
  // set, so the exact array survives each call (setPluginSessions assigns plugin.activeSessions).
  it('fully replaces the active set on each write (single, wildcard, then cleared)', async () => {
    expect((await service.updateSessions('sess-cfg', ['sess-A'])).activeSessions).toEqual(['sess-A']);
    expect((await service.updateSessions('sess-cfg', ['*'])).activeSessions).toEqual(['*']);
    expect((await service.updateSessions('sess-cfg', [])).activeSessions).toEqual([]);
  });

  // ctx.handover only reaches a session the plugin runs on, so a session the new list drops has nothing left to
  // hand back a takeover there; the integration store releases the ones no instance of the plugin still binds.
  it('hands the sessions a new activation list drops to the takeover release, which cannot fail the write', async () => {
    const releaseLeftTakeovers = jest.fn().mockResolvedValue(undefined);
    const config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
    const moduleRef = {
      get: (token: unknown) => {
        if (token !== PLUGIN_INSTANCE_PORT) throw new Error('not provided');
        return { releaseLeftTakeovers };
      },
    } as unknown as ModuleRef;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(pluginsDir, { recursive: true });
    const svc = new PluginsService(
      new PluginLoaderService(config, new HookManager(), new PluginStorageService(config), moduleRef),
      config,
    );
    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify(schemaManifest)));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    svc.install({ buffer: z.toBuffer() });
    await svc.updateSessions('sess-cfg', ['sess-A', 'sess-B']);

    await svc.updateSessions('sess-cfg', ['sess-A']);
    expect(releaseLeftTakeovers).toHaveBeenLastCalledWith('sess-cfg', ['sess-A', 'sess-B'], ['sess-A']);

    releaseLeftTakeovers.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    expect((await svc.updateSessions('sess-cfg', [])).activeSessions).toEqual([]);
    expect(releaseLeftTakeovers).toHaveBeenLastCalledWith('sess-cfg', ['sess-A'], []);
  });

  // A save that moves a host key strips the secrets the instance rows inherit before it stores the move. A database
  // that could not serve that strip answers as it does on every route, with the retryable 503, so its error must
  // reach the filter; nothing was stored. Any other failure of the strip stays a 500.
  describe('when the strip before a host move fails', () => {
    const hostManifest = {
      ...manifest,
      id: 'moved-host',
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object',
        properties: { baseUrl: { type: 'string' }, apiKey: { type: 'string', secret: true } },
      },
    };
    let sanitizeForBaseRedirect: jest.Mock;
    let svc: PluginsService;
    let hostLoader: PluginLoaderService;

    beforeEach(async () => {
      sanitizeForBaseRedirect = jest.fn().mockResolvedValue(undefined);
      const config = {
        get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
      } as unknown as ConfigService;
      const moduleRef = {
        get: (token: unknown) => {
          if (token !== PLUGIN_INSTANCE_PORT) throw new Error('not provided');
          return { sanitizeForBaseRedirect };
        },
      } as unknown as ModuleRef;
      hostLoader = new PluginLoaderService(config, new HookManager(), new PluginStorageService(config), moduleRef);
      svc = new PluginsService(hostLoader, config);
      const z = new AdmZip();
      z.addFile('manifest.json', Buffer.from(JSON.stringify(hostManifest)));
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      svc.install({ buffer: z.toBuffer() });
      await svc.updateConfig('moved-host', { baseUrl: 'https://old.example', apiKey: 'SECRET' });
    });

    it('passes on a statement the database canceled, so the request answers 503', async () => {
      const canceled = new QueryFailedError(
        'LOCK TABLE plugin_instances IN SHARE ROW EXCLUSIVE MODE',
        [],
        Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      );
      sanitizeForBaseRedirect.mockRejectedValueOnce(canceled);

      await expect(svc.updateConfig('moved-host', { baseUrl: 'https://new.example' })).rejects.toBe(canceled);
      expect(hostLoader.getRegistryEntry('moved-host')?.config).toMatchObject({ baseUrl: 'https://old.example' });
    });

    // On SQLite the strip waits for another transaction on the one connection to end, up to a bound.
    it('passes on a strip refused because another transaction stayed open, so the request answers 503', async () => {
      const refused = new ServiceUnavailableException('Another database transaction stayed open. Retry the change.');
      sanitizeForBaseRedirect.mockRejectedValueOnce(refused);

      await expect(svc.updateConfig('moved-host', { baseUrl: 'https://new.example' })).rejects.toBe(refused);
      expect(hostLoader.getRegistryEntry('moved-host')?.config).toMatchObject({ baseUrl: 'https://old.example' });
    });

    it('answers 500 for a strip that failed for a reason of its own', async () => {
      sanitizeForBaseRedirect.mockRejectedValueOnce(new Error('row rejected'));

      await expect(svc.updateConfig('moved-host', { baseUrl: 'https://new.example' })).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(hostLoader.getRegistryEntry('moved-host')?.config).toMatchObject({ baseUrl: 'https://old.example' });
    });
  });

  it('clears the override when an empty slice is written', async () => {
    await service.updateSessionConfig('sess-cfg', 'sess-A', { lang: 'he' });
    await service.updateSessionConfig('sess-cfg', 'sess-A', {});
    expect(loader.getPlugin('sess-cfg')?.sessionConfig?.['sess-A']).toBeUndefined();
  });

  it('404s for an unknown plugin', async () => {
    await expect(service.updateSessionConfig('ghost', 'sess-A', { lang: 'he' })).rejects.toThrow(/not found/i);
  });

  it('rejects per-session config for a global (non-session-scoped) plugin with 400', async () => {
    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify({ ...manifest, id: 'global-plg', sessionScoped: false })));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    service.install({ buffer: z.toBuffer() });
    await expect(service.updateSessionConfig('global-plg', 'sess-A', { lang: 'he' })).rejects.toThrow(
      BadRequestException,
    );
  });

  // A reload rebuilds the registry entry; it must NOT drop the operator's per-session config or
  // active-session selection. The wipe only surfaces on the SECOND restart (the first still has the
  // pre-wipe in-memory copy), so exercise two reload cycles.
  it('preserves per-session config and active sessions across two restarts', async () => {
    const pluginDir = path.join(pluginsDir, 'sess-cfg');
    await service.updateSessionConfig('sess-cfg', 'sess-A', { lang: 'he' });
    loader.setPluginSessions('sess-cfg', ['sess-A']);

    const reload = (): PluginLoaderService => {
      const l = new PluginLoaderService(
        {
          get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
        } as unknown as ConfigService,
        new HookManager(),
        new PluginStorageService({
          get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
        } as unknown as ConfigService),
        {} as unknown as ModuleRef,
      );
      l.loadPlugin(pluginDir);
      return l;
    };

    const boot2 = reload();
    expect(boot2.getPlugin('sess-cfg')?.sessionConfig?.['sess-A']).toEqual({ lang: 'he' });
    expect(boot2.getPlugin('sess-cfg')?.activeSessions).toEqual(['sess-A']);

    const boot3 = reload();
    expect(boot3.getPlugin('sess-cfg')?.sessionConfig?.['sess-A']).toEqual({ lang: 'he' });
    expect(boot3.getPlugin('sess-cfg')?.activeSessions).toEqual(['sess-A']);
  });
});

describe('PluginsService i18n passthrough', () => {
  function build(manifestI18n: unknown) {
    const plugin = {
      manifest: { id: 'p', name: 'P', version: '1.0.0', type: 'extension', main: 'dist/index.js', i18n: manifestI18n },
      status: 'enabled',
      config: {},
      activeSessions: ['*'],
    };
    const loader = {
      getAllPlugins: () => [plugin],
      getPlugin: () => plugin,
      isBuiltIn: () => false,
    } as unknown as PluginLoaderService;
    return new PluginsService(loader, { get: () => undefined } as unknown as ConfigService);
  }

  it('surfaces manifest.i18n on the DTO (findOne + findAll)', () => {
    const i18n = { es: { name: 'P-es', config: { k: { title: 'T-es' } } } };
    const svc = build(i18n);
    expect(svc.findOne('p').i18n).toEqual(i18n);
    expect(svc.findAll()[0].i18n).toEqual(i18n);
  });

  it('leaves i18n undefined when the manifest has none', () => {
    const svc = build(undefined);
    expect(svc.findOne('p').i18n).toBeUndefined();
  });
});

describe('isIngressCapable', () => {
  it('is true when the manifest has an ingress route AND the webhook:ingress permission', () => {
    expect(isIngressCapable({ ingress: [{ route: 'events' }], permissions: ['webhook:ingress'] })).toBe(true);
  });
  it('is false without an ingress route', () => {
    expect(isIngressCapable({ ingress: [], permissions: ['webhook:ingress'] })).toBe(false);
    expect(isIngressCapable({ permissions: ['webhook:ingress'] })).toBe(false);
  });
  it('is false without the webhook:ingress permission', () => {
    expect(isIngressCapable({ ingress: [{ route: 'events' }], permissions: [] })).toBe(false);
    expect(isIngressCapable({ ingress: [{ route: 'events' }] })).toBe(false);
  });
});

describe('PluginsService — disable when the plugin is not loaded', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let config: ConfigService;

  const build = () => {
    const storage = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(), storage, {} as unknown as ModuleRef);
    return { storage, loader, service: new PluginsService(loader, config) };
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-disable-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Regression: a plugin whose package directory is gone (an interrupted update, or a directory that
  // was never on the data volume) still has a registry entry carrying enabledByOperator — the standing
  // instruction to enable it on every boot. disable() threw NotFound because the loader had nothing to
  // tear down, so the operator could not withdraw that decision by any route: reinstalling the code
  // brought the plugin straight back up.
  it('clears the boot decision for an installed plugin whose code is missing', async () => {
    const first = build();
    first.service.install({ buffer: pkg() });
    first.loader.setOperatorEnabled('svc-plg', true);

    // The code disappears; a restart re-reads the registry but loads nothing.
    fs.rmSync(path.join(pluginsDir, 'svc-plg'), { recursive: true, force: true });
    const restarted = build();
    expect(restarted.loader.getPlugin('svc-plg')).toBeUndefined();
    expect(restarted.storage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(true);

    const res = await restarted.service.disable('svc-plg');

    expect(res.success).toBe(true);
    expect(restarted.storage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(false);
  });

  it('still throws NotFound for an id with no registry entry at all', async () => {
    const { service } = build();
    await expect(service.disable('never-installed')).rejects.toThrow(/not found/i);
  });
});

describe('PluginsService: a plugin the boot restore has not finished with', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let config: ConfigService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-pending-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // The restore enables outside the per-plugin chain once it outlasts the boot wait. A disable answered
  // "not enabled" would then be overtaken by the enable, and an uninstall would leave a worker running
  // under no map entry, so both wait for the restore instead of racing it.
  it('refuses enable, disable, update and uninstall of it, and leaves every other plugin alone', async () => {
    const storage = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(), storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);
    service.install({ buffer: pkg() });
    service.install({ buffer: pkg({ id: 'other-plg' }) });
    loader.setOperatorEnabled('svc-plg', true);
    jest.spyOn(loader, 'isRestorePending').mockImplementation(id => id === 'svc-plg');

    for (const attempt of [
      () => service.enable('svc-plg'),
      () => service.disable('svc-plg'),
      () => service.updatePackage('svc-plg', pkg({ version: '2.0.0' })),
      () => service.uninstall('svc-plg'),
    ]) {
      await expect(attempt()).rejects.toThrow(ConflictException);
      await expect(attempt()).rejects.toThrow(/still being restored/);
    }

    // Nothing changed: the operator's decision stands and the plugin is still installed.
    expect(storage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(true);
    expect(loader.getPlugin('svc-plg')?.manifest.version).toBe('1.0.0');
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(true);

    await expect(service.disable('other-plg')).resolves.toMatchObject({ success: true });
    await expect(service.uninstall('other-plg')).resolves.toMatchObject({ success: true });
  });

  it('takes the same changes again once the restore is done with it', async () => {
    const loader = new PluginLoaderService(
      config,
      new HookManager(),
      new PluginStorageService(config),
      {} as unknown as ModuleRef,
    );
    const service = new PluginsService(loader, config);
    service.install({ buffer: pkg() });
    const pending = jest.spyOn(loader, 'isRestorePending').mockReturnValue(true);
    await expect(service.uninstall('svc-plg')).rejects.toThrow(ConflictException);

    pending.mockReturnValue(false);

    await expect(service.uninstall('svc-plg')).resolves.toMatchObject({ success: true });
  });
});

describe('PluginsService: disable an engine plugin', () => {
  let tmpDir: string;

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const build = (status: PluginStatus, engineType: string) => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-engine-'));
    const settings: Record<string, string> = {
      'plugins.dir': path.join(tmpDir, 'plugins'),
      dataDir: tmpDir,
      'engine.type': engineType,
    };
    const config = { get: (k: string) => settings[k] } as unknown as ConfigService;
    const loader = new PluginLoaderService(
      config,
      new HookManager(),
      new PluginStorageService(config),
      {} as unknown as ModuleRef,
    );
    loader.registerBuiltInPlugin(
      { id: 'baileys', name: 'Baileys', version: '1.0.0', type: PluginType.ENGINE, main: 'index.js' },
      {},
    );
    loader.getPlugin('baileys')!.status = status;
    return { loader, service: new PluginsService(loader, config) };
  };

  // The engine factory is pinned to engine.type and ignores plugin status, so a "disabled" engine kept
  // serving and was re-enabled on the next boot while the API reported it disabled.
  it.each([PluginStatus.ENABLED, PluginStatus.DISABLED])(
    'refuses the active engine plugin in status %s and changes nothing',
    async status => {
      const { loader, service } = build(status, 'baileys');
      const disablePlugin = jest.spyOn(loader, 'disablePlugin');
      const setOperatorEnabled = jest.spyOn(loader, 'setOperatorEnabled');

      const res = await service.disable('baileys');

      expect(res.success).toBe(false);
      expect(res.message).toMatch(/engine\.type/);
      expect(disablePlugin).not.toHaveBeenCalled();
      expect(setOperatorEnabled).not.toHaveBeenCalled();
      expect(loader.getPlugin('baileys')!.status).toBe(status);
    },
  );

  // An engine other than engine.type runs no sessions, so disabling it is an ordinary request.
  it('answers a loaded engine that is not the active one the way it answers any idle plugin', async () => {
    const { service } = build(PluginStatus.DISABLED, 'whatsapp-web.js');

    await expect(service.disable('baileys')).resolves.toEqual({
      success: true,
      message: 'Plugin baileys is not enabled',
    });
  });
});

/**
 * Recovery for a plugin the gateway still has a registry entry for but whose code is gone — the
 * state the loader announces on every boot ("Reinstall it: its config and stored data are kept, unless an
 * uninstall stopped part-way").
 *
 * Under the shipped layout `plugins.dir` IS `<dataDir>/plugins`, so a plugin's package directory and
 * its `ctx.storage` directory are the same path. `ctx.storage` is created eagerly the first time the
 * plugin is enabled, so the directory outlives the package — which is exactly what a container
 * recreate leaves behind when the code lived in the image layer and the data on a volume. Both
 * recovery routes then asked the wrong oracle about it: install read the filesystem (a directory
 * exists, so 409) and uninstall read the runtime map (nothing loaded, so 404), leaving the entry,
 * its config and its secrets unremovable through the API.
 */
describe('PluginsService — recovering a plugin whose code went missing', () => {
  let tmpDir: string;
  let pluginsDir: string;
  let config: ConfigService;

  const build = () => {
    const storage = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(), storage, {} as unknown as ModuleRef);
    return { storage, loader, service: new PluginsService(loader, config) };
  };

  /** Install, leave a `ctx.storage` file behind, then strip the package — the orphan state. */
  function orphan(): ReturnType<typeof build> {
    const first = build();
    first.service.install({ buffer: pkg() });
    first.loader.setOperatorEnabled('svc-plg', true);
    first.storage.setPluginConfig('svc-plg', { token: 'keep-me' });
    fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), '{"lastId":"msg-42"}');

    fs.rmSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'));
    fs.rmSync(path.join(pluginsDir, 'svc-plg', 'index.js'));

    const restarted = build();
    expect(restarted.loader.getPlugin('svc-plg')).toBeUndefined();
    expect(restarted.loader.getRegistryEntry('svc-plg')).toBeDefined();
    return restarted;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-orphan-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('reinstalls over the surviving storage directory, keeping config and stored data', () => {
    const { service, loader, storage } = orphan();

    const dto = service.install({ buffer: pkg() });

    expect(dto.id).toBe('svc-plg');
    expect(loader.getPlugin('svc-plg')).toBeDefined();
    // The two promises the boot warning makes: stored data and config both survive the reinstall.
    expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), 'utf8')).toContain('msg-42');
    expect(storage.getPluginConfig('svc-plg')).toEqual({ token: 'keep-me' });
    expect(storage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(true);
  });

  it('uninstalls an orphan, taking the registry entry and the directory with it', async () => {
    const { service, storage } = orphan();

    const res = await service.uninstall('svc-plg');

    expect(res.success).toBe(true);

    expect(storage.getPluginEntry('svc-plg')).toBeUndefined();
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(false);
  });

  it('does not delete surviving stored data when the reinstall itself fails', () => {
    // Narrowing the install guard turns the rollback into a data-loss path: it used to remove a
    // directory install had just created, and would now remove one holding the operator's data.
    const { service, loader } = orphan();
    jest.spyOn(loader, 'loadPlugin').mockImplementation(() => {
      throw new Error('bad package');
    });

    expect(() => service.install({ buffer: pkg() })).toThrow(BadRequestException);

    expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), 'utf8')).toContain('msg-42');
  });

  it('rejects reinstall archives containing NUL or "." entry paths with BadRequestException instead of TypeError', () => {
    const { service } = orphan();

    const makeForgedZip = (badEntryName: string): Buffer => {
      const z = new AdmZip();
      z.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      z.addFile('placeholder.js', Buffer.from('bad'));
      z.getEntries().find(e => e.entryName === 'placeholder.js')!.entryName = badEntryName;
      const buf = z.toBuffer();
      expect(new AdmZip(buf).getEntries().map(e => e.entryName)).toContain(badEntryName);
      return buf;
    };

    for (const badName of ['bad\0file.js', '.', 'sub/..']) {
      const zip = makeForgedZip(badName);
      expect(() => service.install({ buffer: zip })).toThrow(BadRequestException);
      expect(() => service.install({ buffer: zip })).toThrow(/unsafe path/i);
    }
    expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), 'utf8')).toContain('msg-42');
  });

  it('still refuses to install over a directory the gateway does not own', () => {
    const { service } = build();
    fs.mkdirSync(path.join(pluginsDir, 'svc-plg'), { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'operator-notes.txt'), 'not ours');

    // No registry entry: the gateway never installed this, so merging a package into it would
    // silently adopt whatever is already there.
    expect(() => service.install({ buffer: pkg() })).toThrow(ConflictException);
  });

  it('still refuses a duplicate install of a loaded plugin', () => {
    const { service } = build();
    service.install({ buffer: pkg() });

    expect(() => service.install({ buffer: pkg() })).toThrow(ConflictException);
  });

  it('refuses a plugin path that is a symlink escaping the plugins directory', () => {
    // `existsSync` follows symlinks, so the unconditional guard this replaced happened to refuse
    // this too. Narrowing it to registry-owned directories must not hand the reinstall a path that
    // resolves outside the plugins dir: every write below goes through the link, and so does the
    // rollback's delete.
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'manifest.json'), 'victim');
    const { service, storage } = orphan();
    fs.rmSync(path.join(pluginsDir, 'svc-plg'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(pluginsDir, 'svc-plg'));
    expect(storage.getPluginEntry('svc-plg')).toBeDefined();

    expect(() => service.install({ buffer: pkg() })).toThrow(ConflictException);

    expect(fs.readFileSync(path.join(outside, 'manifest.json'), 'utf8')).toBe('victim');
  });

  it('refuses reinstall when a nested subdirectory symlink inside the plugin dir escapes outside', () => {
    const outside = path.join(tmpDir, 'outside-nested');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'target.js'), 'victim');
    const { service } = orphan();
    const pluginDir = path.join(pluginsDir, 'svc-plg');
    fs.symlinkSync(outside, path.join(pluginDir, 'lib'));

    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    z.addFile('lib/target.js', Buffer.from('overwritten'));

    expect(() => service.install({ buffer: z.toBuffer() })).toThrow(ConflictException);
    expect(fs.readFileSync(path.join(outside, 'target.js'), 'utf8')).toBe('victim');
  });

  it('refuses reinstall when a nested symlink inside the plugin dir would overwrite a file outside', () => {
    const outside = path.join(tmpDir, 'outside-secret.txt');
    fs.writeFileSync(outside, 'secret');
    const { service } = orphan();
    const nestedDir = path.join(pluginsDir, 'svc-plg', 'sub');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.symlinkSync(outside, path.join(nestedDir, 'payload.txt'));

    const z = new AdmZip();
    z.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
    z.addFile('index.js', Buffer.from('module.exports = class {};'));
    z.addFile('sub/payload.txt', Buffer.from('tampered'));

    expect(() => service.install({ buffer: z.toBuffer() })).toThrow(ConflictException);
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret');
  });

  it('does not delete a file the failed install never got as far as writing', () => {
    // The rollback removes what this install wrote. Removing every entry path instead would reach
    // files the write never reached — the previous version's, still sitting in a directory the
    // reinstall was supposed to leave intact.
    const { service } = orphan();
    fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'index.js'), 'previous version');
    // Fail the very first write, so the install has written nothing: every entry path still holds
    // whatever was there before, and the rollback must leave all of it alone.
    const write = jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    expect(() => service.install({ buffer: pkg() })).toThrow(BadRequestException);

    expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'index.js'), 'utf8')).toBe('previous version');
    write.mockRestore();
  });

  describe('when a later entry of a reinstall fails to write', () => {
    // A name over the 255-byte limit fails the write on every filesystem, after the entries before it were written.
    const TOO_LONG = `${'z'.repeat(300)}.txt`;
    const pkgWith = (files: Array<[string, string]>): Buffer => {
      const z = new AdmZip();
      z.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      for (const [name, content] of files) z.addFile(name, Buffer.from(content));
      return z.toBuffer();
    };
    const listing = (): string[] => fs.readdirSync(path.join(pluginsDir, 'svc-plg')).sort();

    it('puts back a stored file that the package also ships', () => {
      const { service, storage } = orphan();
      fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'other.json'), '{"keep":true}');
      const before = listing();

      expect(() =>
        service.install({
          buffer: pkgWith([
            ['key-abc.json', '{"shippedByPackage":true}'],
            [TOO_LONG, 'x'],
          ]),
        }),
      ).toThrow(BadRequestException);

      // The replaced file has its bytes back, the files the install created are gone, the rest was never touched.
      expect(listing()).toEqual(before);
      expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), 'utf8')).toBe('{"lastId":"msg-42"}');
      expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'other.json'), 'utf8')).toBe('{"keep":true}');
      expect(storage.getPluginConfig('svc-plg')).toEqual({ token: 'keep-me' });
    });

    it('removes a subdirectory the failed install created', () => {
      const { service } = orphan();

      expect(() =>
        service.install({
          buffer: pkgWith([
            ['lib/deep/x.txt', 'x'],
            [TOO_LONG, 'x'],
          ]),
        }),
      ).toThrow(BadRequestException);

      expect(listing()).toEqual(['key-abc.json']);
    });

    it('removes the directories a mkdir created before it failed', () => {
      const { service } = orphan();

      // mkdir creates "docs" and then fails on the component past the 255-byte name limit.
      expect(() => service.install({ buffer: pkgWith([[`docs/${'z'.repeat(300)}/readme.txt`, 'x']]) })).toThrow(
        BadRequestException,
      );

      expect(listing()).toEqual(['key-abc.json']);
    });

    it('removes a new file whose write failed midway', () => {
      const { service } = orphan();
      const write = fs.writeFileSync;
      // The write of a new file leaves part of it behind, as a full disk does, and then fails.
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (String(file).endsWith('fresh.js')) {
          write(file, 'module.exp');
          throw new Error('disk full');
        }
        write(file, data, options);
      });

      try {
        expect(() => service.install({ buffer: pkgWith([['fresh.js', 'module.exports = 1;']]) })).toThrow(
          /Failed to install plugin: disk full/,
        );
      } finally {
        spy.mockRestore();
      }

      expect(listing()).toEqual(['key-abc.json']);
    });

    it('puts back a stored file whose replacement failed midway', () => {
      const { service } = orphan();
      const write = fs.writeFileSync;
      // The write of the stored file's replacement empties it, as a full disk does, and then fails.
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (String(file).endsWith('key-abc.json') && Buffer.isBuffer(data) && data.toString().includes('shipped')) {
          write(file, '');
          throw new Error('disk full');
        }
        write(file, data, options);
      });

      try {
        expect(() => service.install({ buffer: pkgWith([['key-abc.json', '{"shippedByPackage":true}']]) })).toThrow(
          /Failed to install plugin: disk full/,
        );
      } finally {
        spy.mockRestore();
      }

      expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), 'utf8')).toBe('{"lastId":"msg-42"}');
      expect(listing()).toEqual(['key-abc.json']);
    });

    it('puts back the files of the version the reinstall was replacing', () => {
      const { service } = orphan();
      fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'index.js'), 'previous version');

      expect(() => service.install({ buffer: pkgWith([[TOO_LONG, 'x']]) })).toThrow(BadRequestException);

      expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'index.js'), 'utf8')).toBe('previous version');
      expect(listing()).toEqual(['index.js', 'key-abc.json']);
    });

    it('keeps a stored file the package does not ship, as before', () => {
      const { service } = orphan();

      expect(() => service.install({ buffer: pkgWith([[TOO_LONG, 'x']]) })).toThrow(BadRequestException);

      expect(listing()).toEqual(['key-abc.json']);
      expect(fs.readFileSync(path.join(pluginsDir, 'svc-plg', 'key-abc.json'), 'utf8')).toContain('msg-42');
    });

    it('still answers why the install failed when a replaced file cannot be put back', () => {
      const { service } = orphan();
      const write = fs.writeFileSync;
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        // Only the undo writes the stored bytes back; every write of the install itself carries package bytes.
        if (Buffer.isBuffer(data) && data.toString() === '{"lastId":"msg-42"}') throw new Error('disk full');
        write(file, data, options);
      });

      try {
        expect(() =>
          service.install({
            buffer: pkgWith([
              ['key-abc.json', '{"shippedByPackage":true}'],
              [TOO_LONG, 'x'],
            ]),
          }),
        ).toThrow(/Failed to install plugin: .*ENAMETOOLONG/);
      } finally {
        spy.mockRestore();
      }
      // The files created by the install are still removed.
      expect(listing()).toEqual(['key-abc.json']);
    });
  });

  it('answers a conflict, not a crash, when a package entry path is occupied by a directory', () => {
    // The write fails with EISDIR, and the rollback's `rmSync(..., { force: true })` fails the same
    // way — `force` suppresses ENOENT, not EISDIR — so without care the second throw escapes the
    // catch entirely and the route answers 500 where it used to answer 409.
    const { service } = orphan();
    fs.mkdirSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'), { recursive: true });

    expect(() => service.install({ buffer: pkg() })).toThrow(ConflictException);
  });

  it('still throws NotFound when uninstalling an id the gateway has never seen', async () => {
    const { service } = build();
    await expect(service.uninstall('never-installed')).rejects.toThrow(NotFoundException);
  });

  it('refuses to uninstall a built-in whose code is not loaded', async () => {
    const { service, storage } = build();
    storage.setPluginEntry({
      id: 'whatsapp-web.js',
      type: PluginType.ENGINE,
      name: 'WhatsApp Web',
      version: '1.0.0',
      status: PluginStatus.INSTALLED,
      config: {},
      builtIn: true,
      installedAt: new Date(),
      updatedAt: new Date(),
    });

    // Reaching the loader's built-in check is the point: this used to 404 as "unknown id", which
    // docs/06 already described as a 400.
    await expect(service.uninstall('whatsapp-web.js')).rejects.toThrow(BadRequestException);
    expect(storage.getPluginEntry('whatsapp-web.js')).toBeDefined();
  });

  it('merges the new package over the old files rather than replacing the directory', () => {
    // Accepted residual, pinned here so it is a decision rather than a surprise: the directory also
    // holds ctx.storage under the shipped layout, so a reinstall cannot clear it first. A file the
    // previous package version shipped and the new one dropped therefore stays on disk. It is inert
    // — nothing loads a file the manifest does not point at — but it is not cleaned up.
    const first = build();
    first.service.install({ buffer: pkg() });
    fs.writeFileSync(path.join(pluginsDir, 'svc-plg', 'legacy.js'), 'module.exports = {};');
    fs.rmSync(path.join(pluginsDir, 'svc-plg', 'manifest.json'));

    build().service.install({ buffer: pkg({ version: '2.0.0' }) });

    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg', 'legacy.js'))).toBe(true);
  });
});

describe('PluginsService remote catalog', () => {
  const fetchMock = fetchSafeBuffer as unknown as jest.Mock;
  const service = (): PluginsService => {
    const config = {
      get: (k: string) => (k === 'plugins.catalogUrl' ? 'https://catalog.example/plugins.json' : undefined),
    } as unknown as ConfigService;
    return new PluginsService({ getAllPlugins: () => [] } as unknown as PluginLoaderService, config);
  };
  const serveOnce = (json: string): void => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(Buffer.from(json)));
  };

  it('keeps unknown extra fields and every optional field of the right type', async () => {
    serveOnce(
      '[{"id":"a","name":"A","version":"1.0.0","description":"d","keywords":["x"],"stars":5,"download":"https://x/a.zip"}]',
    );
    await expect(service().getCatalog()).resolves.toMatchObject([{ id: 'a', stars: 5, keywords: ['x'] }]);
  });

  it('accepts null in optional fields', async () => {
    serveOnce('[{"id":"a","name":"A","version":"1.0.0","homepage":null,"keywords":null}]');
    const [entry] = await service().getCatalog();
    expect(entry).toMatchObject({ id: 'a', installed: false });
    expect(entry).not.toHaveProperty('homepage');
    expect(entry).not.toHaveProperty('keywords');
  });

  // The Catalog tab draws the translated name and description, and an object there takes down the Plugins page.
  it('drops a translated name or description that is not text, and keeps the entry', async () => {
    const i18n = '{"es":{"name":{"text":"Uno"},"description":"Primero"},"de":{"name":"Eins"},"fr":null}';
    serveOnce(
      `[{"id":"a","name":"A","version":"1.0.0","i18n":${i18n}},{"id":"b","name":"B","version":"1.0.0","i18n":5}]`,
    );
    const [a, b] = await service().getCatalog();
    expect(a.i18n).toEqual({ es: { description: 'Primero' }, de: { name: 'Eins' }, fr: null });
    expect(b).toMatchObject({ id: 'b', name: 'B' });
  });

  it('annotates a well-formed catalog', async () => {
    serveOnce('[{"id":"a","name":"A","version":"1.0.0"}]');
    await expect(service().getCatalog()).resolves.toEqual([
      { id: 'a', name: 'A', version: '1.0.0', installed: false, installedVersion: null, updateAvailable: false },
    ]);
  });

  it.each([
    '[null]',
    '[{"id":"a","name":"A","version":"1.0.0"},5]',
    '[[]]',
    '[{"id":"a","name":{},"version":"1.0.0"}]',
    '[{"id":"a","name":"A","version":"1.0.0","description":7}]',
    '[{"id":"a","name":"A"}]',
    '[{"id":"","name":"A","version":"1.0.0"}]',
    '[{"id":"a","name":"A","version":"1.0.0","keywords":"x"}]',
  ])('answers 400, not 500, for a catalog with a malformed entry (%s)', async json => {
    serveOnce(json);
    const err: unknown = await service()
      .getCatalog()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toMatch(/Invalid plugin catalog JSON/);
  });
});

describe('PluginsService: disabling a plugin in ERROR state', () => {
  let tmpDir: string;
  let pluginsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-err-disable-'));
    pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
  });

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('transitions ERROR to DISABLED, clears enabledByOperator, unregisters retained fail-closed hooks, and unblocks sends', async () => {
    const config = {
      get: (k: string) =>
        k === 'plugins.dir'
          ? pluginsDir
          : k === 'dataDir'
            ? tmpDir
            : k === 'hooks.preEgressFailClosed'
              ? true
              : undefined,
    } as unknown as ConfigService;
    const hookManager = new HookManager(config);
    const storage = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, hookManager, storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);

    service.install({ buffer: pkg() });
    loader.setOperatorEnabled('svc-plg', true);
    const plugin = loader.getPlugin('svc-plg')!;
    plugin.status = PluginStatus.ERROR;
    plugin.error = 'worker exited unexpectedly (code 1)';
    hookManager.register('svc-plg', 'message:sending', () =>
      Promise.resolve({ continue: true, error: new Error('plugin worker is no longer running') }),
    );
    hookManager.register('svc-plg', 'webhook:before', () =>
      Promise.resolve({ continue: true, error: new Error('plugin worker is no longer running') }),
    );

    await expect(
      hookManager.execute('message:sending', { input: { text: 'blocked' } }, { sessionId: 's1', source: 'test' }),
    ).rejects.toBeInstanceOf(HookExecutionError);

    const res = await service.disable('svc-plg');

    expect(res).toEqual({ success: true, message: 'Plugin svc-plg disabled successfully' });
    expect(plugin.status).toBe(PluginStatus.DISABLED);
    expect(plugin.error).toBeUndefined();
    expect(storage.getPluginEntry('svc-plg')?.enabledByOperator).toBe(false);
    expect(hookManager.getHookCount('message:sending')).toBe(0);
    expect(hookManager.getHookCount('webhook:before')).toBe(0);
    await expect(
      hookManager.execute('message:sending', { input: { text: 'unblocked' } }, { sessionId: 's1', source: 'test' }),
    ).resolves.toEqual({ continue: true, data: { input: { text: 'unblocked' } } });
  });

  it('keeps the no-op response for INSTALLED and DISABLED plugins and still refuses active ENGINE in ERROR', async () => {
    const config = {
      get: (k: string) =>
        k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : k === 'engine.type' ? 'baileys' : undefined,
    } as unknown as ConfigService;
    const storage = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(config), storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);
    const disablePluginSpy = jest.spyOn(loader, 'disablePlugin');

    service.install({ buffer: pkg() });
    await expect(service.disable('svc-plg')).resolves.toEqual({
      success: true,
      message: 'Plugin svc-plg is not enabled',
    });
    expect(disablePluginSpy).not.toHaveBeenCalled();

    loader.registerBuiltInPlugin(
      { id: 'baileys', name: 'Baileys', version: '1.0.0', type: PluginType.ENGINE, main: 'index.js' },
      {},
    );
    loader.getPlugin('baileys')!.status = PluginStatus.ERROR;
    const engineRes = await service.disable('baileys');
    expect(engineRes.success).toBe(false);
    expect(engineRes.message).toMatch(/engine\.type/);
    expect(disablePluginSpy).not.toHaveBeenCalled();
  });

  it('rejects installPackage when manifest.id exceeds 120 chars and rolls back when registry persistence fails', async () => {
    const config = {
      get: (k: string) => (k === 'plugins.dir' ? pluginsDir : k === 'dataDir' ? tmpDir : undefined),
    } as unknown as ConfigService;
    const storage = new PluginStorageService(config);
    const loader = new PluginLoaderService(config, new HookManager(config), storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);

    const longId = 'p'.repeat(121);
    await expect(service.installPackage({ buffer: pkg({ id: longId }) })).rejects.toThrow(BadRequestException);
    expect(fs.existsSync(path.join(pluginsDir, longId))).toBe(false);

    // Simulate unwritable registry during installPackage: plugin must be unloaded, dir removed, and 500 thrown.
    const writeSpy = jest
      .spyOn(storage as unknown as { writeRegistry: () => void }, 'writeRegistry')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
    try {
      await expect(service.installPackage({ buffer: pkg() })).rejects.toThrow(InternalServerErrorException);
    } finally {
      writeSpy.mockRestore();
    }
    expect(loader.getPlugin('svc-plg')).toBeUndefined();
    expect(storage.getPluginEntry('svc-plg')).toBeUndefined();
    expect(fs.existsSync(path.join(pluginsDir, 'svc-plg'))).toBe(false);
  });
});
