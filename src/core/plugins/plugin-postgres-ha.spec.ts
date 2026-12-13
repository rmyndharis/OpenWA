import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DataSource } from 'typeorm';
import type { CacheService } from '../../common/cache/cache.service';
import { HookManager } from '../hooks';
import { PluginKvEntity } from './entities/plugin-kv.entity';
import { PluginRegistryEntity } from './entities/plugin-registry.entity';
import { updatePluginConfigDurable } from './plugin-lifecycle';
import { PluginLoaderService } from './plugin-loader.service';
import {
  PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
  PluginRegistryWriteError,
  PluginStorageService,
} from './plugin-storage.service';
import { PluginInstance, PluginRegistryEntry, PluginStatus, PluginType } from './plugin.interfaces';

interface FakePgRegistryRow {
  pluginId: string;
  entryJson: string;
  updatedAt: Date;
}

interface FakePgKvRow {
  pluginId: string;
  storageKey: string;
  valueJson: string;
  byteSize: number;
  updatedAt: Date;
}

function createFakePostgresMainDataSource() {
  const registryRows = new Map<string, FakePgRegistryRow>();
  const kvRows = new Map<string, FakePgKvRow>();
  const kvKey = (pluginId: string, storageKey: string) => `${pluginId}\0${storageKey}`;

  let failNextRegistryQuery: Error | null = null;
  let failNextKvQuery: Error | null = null;

  const query = jest.fn((sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('SELECT pg_advisory_xact_lock')) {
      return Promise.resolve([]);
    }

    if (normalized.includes('"plugin_registry"')) {
      if (failNextRegistryQuery) {
        const err = failNextRegistryQuery;
        failNextRegistryQuery = null;
        return Promise.reject(err);
      }
      if (normalized.startsWith('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry" WHERE')) {
        const row = registryRows.get(String(params[0]));
        return Promise.resolve(row ? [{ ...row }] : []);
      }
      if (normalized.startsWith('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"')) {
        return Promise.resolve(Array.from(registryRows.values()).map(r => ({ ...r })));
      }
      if (normalized.startsWith('INSERT INTO "plugin_registry"')) {
        const [pluginId, entryJson, updatedAt] = params as [string, string, Date];
        if (normalized.includes('DO NOTHING') && registryRows.has(pluginId)) {
          return Promise.resolve([]);
        }
        registryRows.set(pluginId, {
          pluginId,
          entryJson,
          updatedAt: updatedAt instanceof Date ? updatedAt : new Date(updatedAt),
        });
        return Promise.resolve([]);
      }
      if (normalized.startsWith('DELETE FROM "plugin_registry"')) {
        registryRows.delete(String(params[0]));
        return Promise.resolve([]);
      }
    }

    if (normalized.includes('"plugin_kv"')) {
      if (failNextKvQuery) {
        const err = failNextKvQuery;
        failNextKvQuery = null;
        return Promise.reject(err);
      }
      if (normalized.startsWith('SELECT "valueJson" FROM "plugin_kv"')) {
        const row = kvRows.get(kvKey(String(params[0]), String(params[1])));
        return Promise.resolve(row ? [{ valueJson: row.valueJson }] : []);
      }
      if (normalized.startsWith('SELECT COALESCE(SUM("byteSize"), 0)')) {
        const [pluginId, excludedKey] = params as [string, string];
        let used = 0;
        for (const row of kvRows.values()) {
          if (row.pluginId === pluginId && row.storageKey !== excludedKey) {
            used += row.byteSize;
          }
        }
        return Promise.resolve([{ used: String(used) }]);
      }
      if (normalized.startsWith('INSERT INTO "plugin_kv"')) {
        const [pluginId, storageKey, valueJson, byteSize, updatedAt] = params as [string, string, string, number, Date];
        kvRows.set(kvKey(pluginId, storageKey), {
          pluginId,
          storageKey,
          valueJson,
          byteSize,
          updatedAt,
        });
        return Promise.resolve([]);
      }
      if (normalized.startsWith('DELETE FROM "plugin_kv" WHERE "pluginId" = $1 AND "storageKey" = $2')) {
        kvRows.delete(kvKey(String(params[0]), String(params[1])));
        return Promise.resolve([]);
      }
      if (normalized.startsWith('DELETE FROM "plugin_kv" WHERE "pluginId" = $1')) {
        const pluginId = String(params[0]);
        for (const [k, row] of kvRows.entries()) {
          if (row.pluginId === pluginId) kvRows.delete(k);
        }
        return Promise.resolve([]);
      }
      if (normalized.startsWith('SELECT "storageKey" FROM "plugin_kv"')) {
        const pluginId = String(params[0]);
        const prefix = params.length > 1 ? String(params[1]) : undefined;
        return Promise.resolve(
          Array.from(kvRows.values())
            .filter(r => r.pluginId === pluginId && (!prefix || r.storageKey.startsWith(prefix)))
            .sort((a, b) => a.storageKey.localeCompare(b.storageKey))
            .map(r => ({ storageKey: r.storageKey })),
        );
      }
    }

    return Promise.reject(new Error(`Unexpected SQL in fake postgres main DataSource: ${normalized}`));
  });

  const dataSource = {
    options: { type: 'postgres' },
    query,
    transaction: jest.fn(async <T>(runInTx: (manager: { query: typeof query }) => Promise<T>): Promise<T> => {
      return runInTx({ query });
    }),
  } as unknown as DataSource;

  return {
    dataSource,
    query,
    registryRows,
    kvRows,
    failNextRegistry(err: Error) {
      failNextRegistryQuery = err;
    },
    failNextKv(err: Error) {
      failNextKvQuery = err;
    },
  };
}

function createFakeCacheService() {
  const subscribers = new Map<string, Set<{ onMessage: (msg: string) => void; onReconnect?: () => void }>>();
  const published: Array<{ channel: string; payload: string }> = [];
  const unsubscribeSpies: jest.Mock[] = [];

  const cacheService = {
    isEnabled: jest.fn(() => true),
    publish: jest.fn((channel: string, payload: string) => {
      published.push({ channel, payload });
      const subs = subscribers.get(channel);
      if (subs) {
        for (const sub of subs) sub.onMessage(payload);
      }
      return Promise.resolve();
    }),
    subscribe: jest.fn((channel: string, onMessage: (msg: string) => void, onReconnect?: () => void) => {
      let set = subscribers.get(channel);
      if (!set) {
        set = new Set();
        subscribers.set(channel, set);
      }
      const record = { onMessage, onReconnect };
      set.add(record);
      const unsub = jest.fn(() => {
        set.delete(record);
      });
      unsubscribeSpies.push(unsub);
      return unsub;
    }),
  } as unknown as CacheService;

  return {
    cacheService,
    published,
    unsubscribeSpies,
    emitMessage(channel: string, payload: string) {
      for (const sub of subscribers.get(channel) ?? []) {
        sub.onMessage(payload);
      }
    },
    emitReconnect(channel: string) {
      for (const sub of subscribers.get(channel) ?? []) {
        sub.onReconnect?.();
      }
    },
  };
}

function makeEntry(id: string, overrides: Partial<PluginRegistryEntry> = {}): PluginRegistryEntry {
  return {
    id,
    type: PluginType.EXTENSION,
    name: `Plugin ${id}`,
    version: '1.0.0',
    status: PluginStatus.INSTALLED,
    config: { endpoint: 'https://a.example' },
    builtIn: false,
    installedAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('PluginStorageService PostgreSQL HA mode', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-plg-pg-ha-'));
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function makeConfig(maxBytes = 1024): ConfigService {
    return {
      get: (key: string) => {
        if (key === 'dataDir') return dataDir;
        if (key === 'plugins.storageMaxBytes') return maxBytes;
        if (key === 'plugins.dir') return path.join(dataDir, 'plugins');
        return undefined;
      },
    } as unknown as ConfigService;
  }

  it('defines PostgreSQL main entity classes for plugin_registry and plugin_kv', () => {
    const reg = new PluginRegistryEntity();
    reg.pluginId = 'p1';
    reg.entryJson = '{}';
    reg.updatedAt = new Date();
    const kv = new PluginKvEntity();
    kv.pluginId = 'p1';
    kv.storageKey = 'k';
    kv.valueJson = '1';
    kv.byteSize = 1;
    kv.updatedAt = new Date();
    expect(reg.pluginId).toBe('p1');
    expect(kv.storageKey).toBe('k');
  });

  it('imports legacy registry.json on first Postgres boot when plugin_registry is empty and skips malformed entries', async () => {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const pluginsDir = path.join(dataDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'registry.json'),
      JSON.stringify([makeEntry('migrated-a'), { id: '', name: 'invalid' }]),
    );

    const storage = new PluginStorageService(makeConfig(), pg.dataSource, cache.cacheService);
    expect(storage.isPostgresBacked()).toBe(true);
    await storage.onModuleInit();

    const migrated = storage.getPluginEntry('migrated-a');
    expect(migrated?.id).toBe('migrated-a');
    expect(migrated?.installedAt).toBeInstanceOf(Date);
    expect(migrated?.updatedAt).toBeInstanceOf(Date);
    expect(pg.registryRows.has('migrated-a')).toBe(true);
    storage.onModuleDestroy();
    expect(cache.unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
  });

  it('handles corrupt legacy registry.json and malformed plugin_registry rows gracefully on boot', async () => {
    const pg = createFakePostgresMainDataSource();
    const pluginsDir = path.join(dataDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), '{"not":"an-array"}');

    const storage1 = new PluginStorageService(makeConfig(), pg.dataSource);
    await storage1.onModuleInit();
    expect(storage1.getAllEntries()).toEqual([]);

    const fallbackDate = new Date('2026-02-02T00:00:00.000Z');
    pg.registryRows.set('good', {
      pluginId: 'good',
      entryJson: JSON.stringify({
        id: 'good',
        type: PluginType.EXTENSION,
        name: 'Good',
        version: '1.0.0',
        status: PluginStatus.DISABLED,
        config: {},
        builtIn: false,
        installedAt: '2026-02-01T00:00:00.000Z',
      }),
      updatedAt: fallbackDate,
    });
    pg.registryRows.set('bad-json', {
      pluginId: 'bad-json',
      entryJson: '{not-valid-json',
      updatedAt: fallbackDate,
    });

    const storage2 = new PluginStorageService(makeConfig(), pg.dataSource);
    await storage2.onModuleInit();
    expect(storage2.getAllEntries()).toHaveLength(1);
    expect(storage2.getPluginEntry('good')?.updatedAt).toEqual(fallbackDate);
  });

  it('persists durable mutations to Postgres, publishes invalidations, and rolls back on mustPersist failure', async () => {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const storage = new PluginStorageService(makeConfig(), pg.dataSource, cache.cacheService);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('demo'));
    await storage.flushRegistryWrites();
    expect(pg.registryRows.has('demo')).toBe(true);
    expect(cache.published).toHaveLength(1);

    await storage.setPluginEnabledByOperatorDurable('demo', true);
    expect(storage.getPluginEntry('demo')?.enabledByOperator).toBe(true);

    await storage.setPluginConfigDurable('demo', { endpoint: 'https://b.example' }, { mustPersist: true });
    expect(storage.getPluginConfig('demo')).toEqual({ endpoint: 'https://b.example' });

    await storage.setPluginSessionsDurable('demo', ['s1'], { mustPersist: true });
    expect(storage.getPluginSessions('demo')).toEqual(['s1']);

    await storage.setPluginSessionConfigDurable('demo', { s1: { token: 't1' } }, { mustPersist: true });
    expect(storage.getPluginSessionConfig('demo')).toEqual({ s1: { token: 't1' } });

    await storage.setPluginConfigAndSessionConfigDurable(
      'demo',
      { endpoint: 'https://c.example' },
      { s1: { token: 't2' } },
      { mustPersist: true },
    );
    expect(storage.getPluginConfig('demo')).toEqual({ endpoint: 'https://c.example' });
    expect(storage.getPluginSessionConfig('demo')).toEqual({ s1: { token: 't2' } });

    // mustPersist failure throws PluginRegistryWriteError and leaves in-memory state unchanged.
    pg.failNextRegistry(new Error('pg down'));
    await expect(
      storage.setPluginConfigDurable('demo', { endpoint: 'https://bad.example' }, { mustPersist: true }),
    ).rejects.toThrow(PluginRegistryWriteError);
    expect(storage.getPluginConfig('demo')).toEqual({ endpoint: 'https://c.example' });

    // Best-effort durable failure (mustPersist: false) logs and updates memory without throwing.
    pg.failNextRegistry(new Error('transient pg'));
    await expect(storage.clearOperatorSettingsDurable('demo', { mustPersist: false })).resolves.toBeUndefined();
    expect(storage.getPluginEntry('demo')?.enabledByOperator).toBe(false);

    // Missing pluginId no-ops cleanly.
    await expect(
      storage.setPluginConfigDurable('nonexistent', { a: 1 }, { mustPersist: true }),
    ).resolves.toBeUndefined();
    await expect(storage.deletePluginEntryDurable('nonexistent')).resolves.toBeUndefined();

    // Durable delete failure throws and keeps entry in memory.
    pg.failNextRegistry(new Error('delete failed'));
    await expect(storage.deletePluginEntryDurable('demo')).rejects.toThrow(PluginRegistryWriteError);
    expect(storage.getPluginEntry('demo')).toBeDefined();

    // Durable delete succeeds and removes row from Postgres + memory.
    await storage.deletePluginEntryDurable('demo');
    expect(storage.getPluginEntry('demo')).toBeUndefined();
    expect(pg.registryRows.has('demo')).toBe(false);
    storage.onModuleDestroy();
  });

  it('handles best-effort Postgres sync wrappers and logs DB errors without throwing', async () => {
    const pg = createFakePostgresMainDataSource();
    const storage = new PluginStorageService(makeConfig(), pg.dataSource);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('be'));
    await storage.flushRegistryWrites();

    pg.failNextRegistry(new Error('upsert fail'));
    storage.setPluginConfig('be', { changed: true });
    await storage.flushRegistryWrites();
    expect(storage.getPluginConfig('be')).toEqual({ changed: true });

    storage.setPluginStatus('be', PluginStatus.ENABLED);
    await storage.flushRegistryWrites();
    expect(storage.getPluginStatus('be')).toBe(PluginStatus.ENABLED);

    pg.failNextRegistry(new Error('delete fail'));
    storage.deletePluginEntry('be');
    await storage.flushRegistryWrites();
    expect(storage.getPluginEntry('be')).toBeUndefined();
  });

  it('reloads entries on remote Redis invalidation and reconnect, ignoring self and malformed messages', async () => {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const storage = new PluginStorageService(makeConfig(), pg.dataSource, cache.cacheService);
    await storage.onModuleInit();

    const received: Array<string | undefined> = [];
    const unsubscribeThrowing = storage.onRemoteRegistryChange(() => {
      throw new Error('listener boom');
    });
    storage.onRemoteRegistryChange(pluginId => {
      received.push(pluginId);
    });

    // Malformed payload is ignored.
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, '{broken-json');
    await storage.flushRegistryWrites();
    expect(received).toEqual([]);

    // Self-originated broadcast is ignored.
    storage.setPluginEntry(makeEntry('self-plugin'));
    await storage.flushRegistryWrites();
    expect(received).toEqual([]);

    // Remote single-plugin update reloads that row and notifies listeners (despite throwing listener).
    const remoteUpdated = makeEntry('remote-plugin', { config: { k: 'v1' }, enabledByOperator: true });
    pg.registryRows.set('remote-plugin', {
      pluginId: 'remote-plugin',
      entryJson: JSON.stringify(remoteUpdated),
      updatedAt: new Date(),
    });
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'other-replica', pluginId: 'remote-plugin' }),
    );
    await storage.flushRegistryWrites();
    expect(storage.getPluginEntry('remote-plugin')?.config).toEqual({ k: 'v1' });
    expect(received).toEqual(['remote-plugin']);

    // Remote single-plugin deletion removes entry from local cache.
    pg.registryRows.delete('remote-plugin');
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'other-replica', pluginId: 'remote-plugin' }),
    );
    await storage.flushRegistryWrites();
    expect(storage.getPluginEntry('remote-plugin')).toBeUndefined();
    expect(received).toEqual(['remote-plugin', 'remote-plugin']);

    // Remote wildcard invalidation reloads all rows (and skips bad JSON rows).
    pg.registryRows.set('wild-ok', {
      pluginId: 'wild-ok',
      entryJson: JSON.stringify(makeEntry('wild-ok')),
      updatedAt: new Date(),
    });
    pg.registryRows.set('wild-bad', {
      pluginId: 'wild-bad',
      entryJson: 'not-json',
      updatedAt: new Date(),
    });
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'other-replica' }));
    await storage.flushRegistryWrites();
    expect(storage.getPluginEntry('wild-ok')).toBeDefined();
    expect(received).toEqual(['remote-plugin', 'remote-plugin', undefined]);

    // Explicit reloadRegistryFromDb works for both single and full scopes.
    await storage.reloadRegistryFromDb('wild-ok');
    await storage.reloadRegistryFromDb();

    // Redis reconnect resyncs full registry and handles DB error gracefully.
    unsubscribeThrowing();
    cache.emitReconnect(PLUGIN_REGISTRY_INVALIDATION_CHANNEL);
    await storage.flushRegistryWrites();
    expect(received[received.length - 1]).toBeUndefined();

    pg.failNextRegistry(new Error('reconnect db error'));
    cache.emitReconnect(PLUGIN_REGISTRY_INVALIDATION_CHANNEL);
    await storage.flushRegistryWrites();

    pg.failNextRegistry(new Error('remote refresh db error'));
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'other-replica', pluginId: 'wild-ok' }),
    );
    await storage.flushRegistryWrites();

    // After destroy, remote messages and reconnects are ignored.
    const countBeforeDestroy = received.length;
    storage.onModuleDestroy();
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'other-replica', pluginId: 'wild-ok' }),
    );
    cache.emitReconnect(PLUGIN_REGISTRY_INVALIDATION_CHANNEL);
    await storage.flushRegistryWrites();
    expect(received).toHaveLength(countBeforeDestroy);
  });

  it('implements PostgreSQL-backed plugin_kv get, set, delete, list, quota, validation, and deletePluginData', async () => {
    const pg = createFakePostgresMainDataSource();
    const storage = new PluginStorageService(makeConfig(120), pg.dataSource);
    await storage.onModuleInit();

    const kv = storage.createPluginStorage('kv-plugin');

    // Validation guards.
    expect(await kv.get('../escape')).toBeNull();
    await expect(kv.set('../escape', { a: 1 })).rejects.toThrow(/Unsafe plugin storage key/);
    await expect(kv.set('k'.repeat(185), { a: 1 })).rejects.toThrow(/exceeds 184 UTF-8 bytes/);
    await expect(kv.delete('../escape')).rejects.toThrow(/Unsafe plugin storage key/);

    // Missing key -> null.
    expect(await kv.get('missing')).toBeNull();

    // Write + read + overwrite + list (with and without prefix).
    await kv.set('alpha:1', { n: 1 });
    await kv.set('alpha:2', { n: 2 });
    await kv.set('beta:1', { n: 3 });
    expect(await kv.get('alpha:1')).toEqual({ n: 1 });
    expect(await kv.list()).toEqual(['alpha:1', 'alpha:2', 'beta:1']);
    expect(await kv.list('alpha:')).toEqual(['alpha:1', 'alpha:2']);

    // Overwriting an existing key replaces its byteSize cleanly.
    await kv.set('alpha:1', { n: 10 });
    expect(await kv.get('alpha:1')).toEqual({ n: 10 });

    // Quota enforcement via SUM("byteSize") excluding replaced key.
    await expect(kv.set('huge', 'x'.repeat(200))).rejects.toThrow(/storage quota exceeded/);

    // Delete single key.
    await kv.delete('alpha:2');
    expect(await kv.get('alpha:2')).toBeNull();
    expect(await kv.list()).toEqual(['alpha:1', 'beta:1']);

    // DB error handling across get/set/delete/list.
    pg.failNextKv(new Error('read err'));
    expect(await kv.get('alpha:1')).toBeNull();
    pg.failNextKv(new Error('write err'));
    await expect(kv.set('gamma', { ok: true })).rejects.toThrow(/write err/);
    pg.failNextKv(new Error('delete err'));
    await expect(kv.delete('alpha:1')).rejects.toThrow(/delete err/);
    pg.failNextKv(new Error('list err'));
    expect(await kv.list()).toEqual([]);

    // deletePluginData removes both plugin_kv rows and local directory.
    await storage.deletePluginData('kv-plugin');
    expect(await kv.list()).toEqual([]);
  });
});

describe('PluginLoaderService remote HA reconciliation and durable lifecycle', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-plg-loader-ha-'));
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function createHarness() {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const config = {
      get: (key: string) => {
        if (key === 'dataDir') return dataDir;
        if (key === 'plugins.dir') return path.join(dataDir, 'plugins');
        return undefined;
      },
    } as unknown as ConfigService;

    const storage = new PluginStorageService(config, pg.dataSource, cache.cacheService);
    const hookManager = new HookManager();
    const loader = new PluginLoaderService(config, hookManager, storage, {} as unknown as ModuleRef);

    return { pg, cache, storage, loader };
  }

  it('reconciles remote config, session scope, enable, disable, and uninstall without writing status back to Postgres', async () => {
    const { pg, cache, storage, loader } = createHarness();
    await storage.onModuleInit();
    loader.onModuleInit();

    const onConfigChange = jest.fn();
    const onEnable = jest.fn();
    const onDisable = jest.fn();
    const onUnload = jest.fn();

    // Register a plugin then mark builtIn = false to exercise external-plugin remote enable/disable/unload paths.
    loader.registerBuiltInPlugin(
      {
        id: 'ext-ha',
        name: 'Ext HA',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
        configSchema: {
          type: 'object',
          properties: {
            apiUrl: { type: 'string', title: 'API URL', default: 'https://default.example' },
          },
        },
      },
      { onConfigChange, onEnable, onDisable, onUnload },
    );
    await storage.flushRegistryWrites();
    const plugin = loader.getPlugin('ext-ha') as PluginInstance;
    plugin.builtIn = false;

    const enableSpy = jest.spyOn(loader, 'enablePlugin').mockImplementation((id, opts) => {
      const p = loader.getPlugin(id)!;
      p.status = PluginStatus.ENABLED;
      onEnable(opts);
      return Promise.resolve();
    });
    const disableSpy = jest.spyOn(loader, 'disablePlugin').mockImplementation((id, opts) => {
      const p = loader.getPlugin(id)!;
      p.status = PluginStatus.DISABLED;
      onDisable(opts);
      return Promise.resolve();
    });
    const setStatusSpy = jest.spyOn(storage, 'setPluginStatus');

    // Remote update: config + sessions + enabledByOperator=true.
    pg.registryRows.set('ext-ha', {
      pluginId: 'ext-ha',
      entryJson: JSON.stringify(
        makeEntry('ext-ha', {
          config: { apiUrl: 'https://remote.example' },
          activeSessions: ['s1'],
          sessionConfig: { s1: { apiUrl: 'https://s1.example' } },
          enabledByOperator: true,
        }),
      ),
      updatedAt: new Date(),
    });
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: 'ext-ha' }));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));

    expect(plugin.config).toEqual({ apiUrl: 'https://remote.example' });
    expect(plugin.activeSessions).toEqual(['s1']);
    expect(plugin.sessionConfig).toEqual({ s1: { apiUrl: 'https://s1.example' } });
    expect(enableSpy).toHaveBeenCalledWith('ext-ha', { persistStatus: false });
    expect(setStatusSpy).not.toHaveBeenCalled();

    // While ENABLED, a subsequent remote config change notifies onConfigChange.
    pg.registryRows.set('ext-ha', {
      pluginId: 'ext-ha',
      entryJson: JSON.stringify(
        makeEntry('ext-ha', {
          config: { apiUrl: 'https://remote-v2.example' },
          activeSessions: ['s1'],
          sessionConfig: { s1: { apiUrl: 'https://s1.example' } },
          enabledByOperator: true,
        }),
      ),
      updatedAt: new Date(),
    });
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: 'ext-ha' }));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));
    expect(plugin.config).toEqual({ apiUrl: 'https://remote-v2.example' });
    expect(onConfigChange).toHaveBeenCalledTimes(1);

    // Remote update: enabledByOperator=false disables plugin with persistStatus: false.
    pg.registryRows.set('ext-ha', {
      pluginId: 'ext-ha',
      entryJson: JSON.stringify(
        makeEntry('ext-ha', {
          config: { apiUrl: 'https://remote.example' },
          activeSessions: ['s1'],
          enabledByOperator: false,
        }),
      ),
      updatedAt: new Date(),
    });
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: 'ext-ha' }));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));

    expect(disableSpy).toHaveBeenCalledWith('ext-ha', { persistStatus: false });
    expect(plugin.status).toBe(PluginStatus.DISABLED);

    // Remote enable/disable failures are caught and logged without unhandled rejections.
    enableSpy.mockRejectedValueOnce(new Error('enable boom'));
    pg.registryRows.set('ext-ha', {
      pluginId: 'ext-ha',
      entryJson: JSON.stringify(makeEntry('ext-ha', { enabledByOperator: true })),
      updatedAt: new Date(),
    });
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: 'ext-ha' }));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));

    plugin.status = PluginStatus.ERROR;
    disableSpy.mockRejectedValueOnce(new Error('disable boom'));
    pg.registryRows.set('ext-ha', {
      pluginId: 'ext-ha',
      entryJson: JSON.stringify(makeEntry('ext-ha', { enabledByOperator: false })),
      updatedAt: new Date(),
    });
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: 'ext-ha' }));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));

    // Remote uninstall (row removed from Postgres) unloads the non-built-in plugin.
    plugin.status = PluginStatus.DISABLED;
    pg.registryRows.delete('ext-ha');
    cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: 'ext-ha' }));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));
    expect(loader.getPlugin('ext-ha')).toBeUndefined();
    expect(onUnload).toHaveBeenCalledTimes(1);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('exercises durable operator, session, sessionConfig, and config updates plus persistStatus: false lifecycle', async () => {
    const { storage, loader } = createHarness();
    await storage.onModuleInit();

    loader.registerBuiltInPlugin(
      {
        id: 'scoped-durable',
        name: 'Scoped Durable',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
        sessionScoped: true,
        configSchema: {
          type: 'object',
          properties: {
            apiUrl: { type: 'string', title: 'API URL', default: 'https://default.example' },
          },
        },
      },
      {},
    );
    loader.registerBuiltInPlugin(
      {
        id: 'global-durable',
        name: 'Global Durable',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
        sessionScoped: false,
      },
      {},
    );
    await storage.flushRegistryWrites();

    await loader.setOperatorEnabledDurable('scoped-durable', true);
    expect(storage.getPluginEntry('scoped-durable')?.enabledByOperator).toBe(true);

    await loader.setPluginSessionsDurable('scoped-durable', ['s1'], { mustPersist: true });
    expect(loader.getPlugin('scoped-durable')?.activeSessions).toEqual(['s1']);

    await loader.setPluginSessionConfigDurable(
      'scoped-durable',
      's1',
      { apiUrl: 'https://s1.example' },
      { mustPersist: true },
    );
    expect(loader.getPlugin('scoped-durable')?.sessionConfig).toEqual({ s1: { apiUrl: 'https://s1.example' } });

    // Empty session config removes the per-session override.
    await loader.setPluginSessionConfigDurable('scoped-durable', 's1', {}, { mustPersist: true });
    expect(loader.getPlugin('scoped-durable')?.sessionConfig).toEqual({});

    const updated = await updatePluginConfigDurable(
      loader.getPlugin('scoped-durable')!,
      { apiUrl: 'https://new.example' },
      { mustPersist: true },
    );
    expect(updated).toBe(true);
    expect(loader.getPlugin('scoped-durable')?.config).toEqual({ apiUrl: 'https://new.example' });

    // Validation errors for missing or non-session-scoped plugins.
    await expect(loader.setPluginSessionsDurable('missing', ['s1'])).rejects.toThrow(/not found/);
    await expect(loader.setPluginSessionsDurable('global-durable', ['s1'])).rejects.toThrow(/global/);
    await expect(loader.setPluginSessionConfigDurable('missing', 's1', { a: 1 })).rejects.toThrow(/not found/);
    await expect(loader.setPluginSessionConfigDurable('global-durable', 's1', { a: 1 })).rejects.toThrow(/global/);

    // enablePlugin / disablePlugin / unloadPlugin with persistStatus: false skip setPluginStatus writes.
    const setStatusSpy = jest.spyOn(storage, 'setPluginStatus');
    await loader.enablePlugin('scoped-durable', { persistStatus: false });
    expect(loader.getPlugin('scoped-durable')?.status).toBe(PluginStatus.ENABLED);
    await loader.disablePlugin('scoped-durable', { persistStatus: false });
    expect(loader.getPlugin('scoped-durable')?.status).toBe(PluginStatus.DISABLED);
    await loader.unloadPlugin('scoped-durable', { persistStatus: false });
    expect(loader.getPlugin('scoped-durable')).toBeUndefined();
    expect(setStatusSpy).not.toHaveBeenCalled();

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });
});
