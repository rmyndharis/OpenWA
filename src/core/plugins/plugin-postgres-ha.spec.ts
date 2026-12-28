import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import AdmZip from 'adm-zip';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DataSource } from 'typeorm';
import type { CacheService } from '../../common/cache/cache.service';
import { LoggerService } from '../../common/services/logger.service';
import { HookManager } from '../hooks';
import { PluginKvEntity } from './entities/plugin-kv.entity';
import { PluginRegistryEntity } from './entities/plugin-registry.entity';
import { PLUGIN_INSTANCE_PORT } from './plugin-host-ports';
import { PluginInstanceSanitizationError, updatePluginConfigDurable } from './plugin-lifecycle';
import { PluginLoaderService } from './plugin-loader.service';
import {
  PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
  PluginRegistryWriteError,
  PluginStorageService,
} from './plugin-storage.service';
import { PluginUninstallingError } from './plugin-uninstaller';
import { PluginWorkerHost } from './sandbox/plugin-worker-host';
import { PluginInstance, PluginRegistryEntry, PluginStatus, PluginType } from './plugin.interfaces';
import { PluginsService } from '../../modules/plugins/plugins.service';
import { ScopeBindingService } from '../../modules/integration/scope-binding.service';
import type { PluginInstanceService } from '../../modules/integration/plugin-instance.service';
import type { AuditService } from '../../modules/audit/audit.service';
import type { Repository } from 'typeorm';
import type { Session } from '../../modules/session/entities/session.entity';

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
        return Promise.resolve(normalized.includes('RETURNING') ? [{ pluginId }] : []);
      }
      if (normalized.startsWith('UPDATE "plugin_registry"')) {
        const pluginId = String(params[0]);
        const existing = registryRows.get(pluginId);
        if (!existing) {
          return Promise.resolve([[], 0]);
        }
        const merged = JSON.parse(existing.entryJson) as Record<string, unknown>;
        let updatedAt: Date;

        if (normalized.includes("ARRAY['sessionConfig', $2::text]")) {
          const sessionId = String(params[1]);
          if (normalized.includes('jsonb_set')) {
            const [, , sessionCfgJson, rawUpdatedAt, updatedAtPatchJson] = params as [
              string,
              string,
              string,
              Date,
              string,
            ];
            const currentSc = merged.sessionConfig;
            const scObj =
              currentSc !== null && typeof currentSc === 'object' && !Array.isArray(currentSc)
                ? { ...(currentSc as Record<string, unknown>) }
                : {};
            scObj[sessionId] = JSON.parse(sessionCfgJson) as Record<string, unknown>;
            merged.sessionConfig = scObj;
            Object.assign(merged, JSON.parse(updatedAtPatchJson) as Record<string, unknown>);
            updatedAt = rawUpdatedAt instanceof Date ? rawUpdatedAt : new Date(rawUpdatedAt);
          } else {
            const [, , rawUpdatedAt, updatedAtPatchJson] = params as [string, string, Date, string];
            const currentSc = merged.sessionConfig;
            if (currentSc !== null && typeof currentSc === 'object' && !Array.isArray(currentSc)) {
              const scObj = { ...(currentSc as Record<string, unknown>) };
              delete scObj[sessionId];
              if (Object.keys(scObj).length > 0) {
                merged.sessionConfig = scObj;
              } else {
                delete merged.sessionConfig;
              }
            } else {
              delete merged.sessionConfig;
            }
            Object.assign(merged, JSON.parse(updatedAtPatchJson) as Record<string, unknown>);
            updatedAt = rawUpdatedAt instanceof Date ? rawUpdatedAt : new Date(rawUpdatedAt);
          }
        } else {
          const [, patchJson, rawUpdatedAt, removedKeys, configDefaultsJson] = params as [
            string,
            string,
            Date,
            string[],
            string | undefined,
          ];
          for (const key of removedKeys ?? []) {
            delete merged[key];
          }
          Object.assign(merged, JSON.parse(patchJson) as Record<string, unknown>);
          if (configDefaultsJson !== undefined) {
            const defaults = JSON.parse(configDefaultsJson) as Record<string, unknown>;
            const currentConfig = merged.config;
            merged.config =
              currentConfig !== null && typeof currentConfig === 'object' && !Array.isArray(currentConfig)
                ? { ...defaults, ...(currentConfig as Record<string, unknown>) }
                : { ...defaults };
          }
          updatedAt = rawUpdatedAt instanceof Date ? rawUpdatedAt : new Date(rawUpdatedAt);
        }

        const nextRow: FakePgRegistryRow = {
          pluginId,
          entryJson: JSON.stringify(merged),
          updatedAt,
        };
        registryRows.set(pluginId, nextRow);
        return Promise.resolve([[{ ...nextRow }], 1]);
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
    storage1.onModuleDestroy();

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
    storage2.onModuleDestroy();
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

    // Missing pluginId rejects when mustPersist=true and no-ops cleanly when best-effort.
    await expect(storage.setPluginConfigDurable('nonexistent', { a: 1 }, { mustPersist: true })).rejects.toThrow(
      PluginRegistryWriteError,
    );
    await expect(
      storage.setPluginConfigDurable('nonexistent', { a: 1 }, { mustPersist: false }),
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
    storage.onModuleDestroy();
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
    await expect(kv.get('alpha:1')).rejects.toThrow(/read err/);
    pg.failNextKv(new Error('write err'));
    await expect(kv.set('gamma', { ok: true })).rejects.toThrow(/write err/);
    pg.failNextKv(new Error('delete err'));
    await expect(kv.delete('alpha:1')).rejects.toThrow(/delete err/);
    pg.failNextKv(new Error('list err'));
    await expect(kv.list()).rejects.toThrow(/list err/);

    // deletePluginData removes both plugin_kv rows and local directory.
    await storage.deletePluginData('kv-plugin');
    expect(await kv.list()).toEqual([]);
    storage.onModuleDestroy();
  });

  it('rejects oversized binary payloads on PostgreSQL plugin_kv before JSON.stringify and writes compact JSON', async () => {
    const pg = createFakePostgresMainDataSource();
    const storage = new PluginStorageService(makeConfig(50 * 1024 * 1024), pg.dataSource);
    await storage.onModuleInit();
    const kv = storage.createPluginStorage('kv-guard');

    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const queriesBefore = pg.query.mock.calls.length;
    const start = performance.now();
    await expect(kv.set('k', new Uint8Array(20_000_000))).rejects.toThrow(/binary|typed array/i);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(pg.query.mock.calls.length).toBe(queriesBefore);
    stringifySpy.mockRestore();

    await kv.set('obj', { a: 1, b: [2, 3] });
    expect(pg.kvRows.get('kv-guard\0obj')?.valueJson).toBe('{"a":1,"b":[2,3]}');
    storage.onModuleDestroy();
  });

  it('does not clobber newer durable config when setPluginStatus queues behind setPluginConfigDurable', async () => {
    const pg = createFakePostgresMainDataSource();
    const storage = new PluginStorageService(makeConfig(), pg.dataSource);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('demo', { config: { endpoint: 'https://old.example' } }));
    await storage.flushRegistryWrites();

    let releaseFirstUpsert!: () => void;
    let firstUpsertStarted!: () => void;
    const started = new Promise<void>(resolve => (firstUpsertStarted = resolve));
    const baseQuery = pg.query.getMockImplementation()!;
    let gated = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gated && (sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"'))) {
        gated = false;
        firstUpsertStarted();
        return new Promise<unknown[]>(resolve => {
          releaseFirstUpsert = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const configWrite = storage.setPluginConfigDurable(
      'demo',
      { endpoint: 'https://new.example' },
      { mustPersist: true },
    );
    await started;

    // Enqueue a status change while setPluginConfigDurable is still waiting on Postgres.
    storage.setPluginStatus('demo', PluginStatus.ENABLED);
    releaseFirstUpsert();

    await configWrite;
    await storage.flushRegistryWrites();

    const stored = JSON.parse(pg.registryRows.get('demo')!.entryJson) as PluginRegistryEntry;
    expect(stored.config).toEqual({ endpoint: 'https://new.example' });
    expect(stored.status).toBe(PluginStatus.ENABLED);
    expect(storage.getPluginEntry('demo')?.config).toEqual({ endpoint: 'https://new.example' });
    expect(storage.getPluginEntry('demo')?.status).toBe(PluginStatus.ENABLED);
    storage.onModuleDestroy();
  });

  it('does not resurrect a deleted plugin when setPluginStatus queues behind deletePluginEntryDurable', async () => {
    const pg = createFakePostgresMainDataSource();
    const storage = new PluginStorageService(makeConfig(), pg.dataSource);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('demo'));
    await storage.flushRegistryWrites();

    let releaseDelete!: () => void;
    let deleteStarted!: () => void;
    const started = new Promise<void>(resolve => (deleteStarted = resolve));
    const baseQuery = pg.query.getMockImplementation()!;
    let gated = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gated && sql.includes('DELETE FROM "plugin_registry"')) {
        gated = false;
        deleteStarted();
        return new Promise<unknown[]>(resolve => {
          releaseDelete = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const deleting = storage.deletePluginEntryDurable('demo');
    await started;

    storage.setPluginStatus('demo', PluginStatus.DISABLED);
    releaseDelete();

    await deleting;
    await storage.flushRegistryWrites();

    expect(pg.registryRows.has('demo')).toBe(false);
    expect(storage.getPluginEntry('demo')).toBeUndefined();
    storage.onModuleDestroy();
  });

  it('subscribes and awaits subscription readiness before hydrating from Postgres in onModuleInit', async () => {
    const pg = createFakePostgresMainDataSource();
    const events: string[] = [];
    const baseQuery = pg.query.getMockImplementation()!;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"')) {
        events.push('hydrate');
      }
      return baseQuery(sql, params);
    });

    const cacheService = {
      isEnabled: jest.fn(() => true),
      publish: jest.fn(() => Promise.resolve(true)),
      subscribe: jest.fn(() => {
        events.push('subscribe');
        return jest.fn();
      }),
      awaitSubscribed: jest.fn(async () => {
        await Promise.resolve();
        events.push('awaitSubscribed');
        return true;
      }),
    } as unknown as CacheService;

    const storage = new PluginStorageService(makeConfig(), pg.dataSource, cacheService);
    await storage.onModuleInit();

    expect(events).toEqual(['subscribe', 'awaitSubscribed', 'hydrate']);
    storage.onModuleDestroy();
  });

  it('skips DB query and listener notification when onModuleDestroy runs before a queued remote invalidation executes', async () => {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const storage = new PluginStorageService(makeConfig(), pg.dataSource, cache.cacheService);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('demo'));
    await storage.flushRegistryWrites();

    const listener = jest.fn();
    storage.onRemoteRegistryChange(listener);

    let releaseWrite!: () => void;
    let writeStarted!: () => void;
    const started = new Promise<void>(resolve => (writeStarted = resolve));
    const baseQuery = pg.query.getMockImplementation()!;
    let gated = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gated && (sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"'))) {
        gated = false;
        writeStarted();
        return new Promise<unknown[]>(resolve => {
          releaseWrite = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const pendingWrite = storage.setPluginConfigDurable('demo', { endpoint: 'https://v2.example' });
    await started;

    // Queue a remote invalidation behind the in-flight write, then destroy before it runs.
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'other-replica', pluginId: 'demo' }),
    );
    storage.onModuleDestroy();

    const selectCountBefore = pg.query.mock.calls.filter(call =>
      String(call[0]).includes('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"'),
    ).length;

    releaseWrite();
    await pendingWrite;
    await storage.flushRegistryWrites();

    const selectCountAfter = pg.query.mock.calls.filter(call =>
      String(call[0]).includes('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"'),
    ).length;

    expect(selectCountAfter).toBe(selectCountBefore);
    expect(listener).not.toHaveBeenCalled();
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
    await loader.onModuleInit();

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

  it('rejects concurrent config and session writes while uninstall is clearing operator settings, and recovers on clear failure', async () => {
    const { pg, storage, loader } = createHarness();
    await storage.onModuleInit();

    const writePackage = (id: string) => {
      const dir = path.join(dataDir, 'plugins', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify({ id, name: id, version: '1.0.0', type: PluginType.EXTENSION, main: 'index.js' }),
      );
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');
      return dir;
    };

    const dirA = writePackage('uninst-race');
    loader.loadPlugin(dirA);
    await storage.flushRegistryWrites();
    const pluginA = loader.getPlugin('uninst-race')!;
    await updatePluginConfigDurable(pluginA, { apiKey: 'secret-a' }, { mustPersist: true });
    await loader.setPluginSessionConfigDurable('uninst-race', 's1', { apiKey: 'sess-secret' }, { mustPersist: true });

    let releaseClear!: () => void;
    let clearStarted!: () => void;
    const started = new Promise<void>(resolve => (clearStarted = resolve));
    const baseQuery = pg.query.getMockImplementation()!;
    let gateClear = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gateClear && (sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"'))) {
        gateClear = false;
        clearStarted();
        return new Promise<unknown[]>(resolve => {
          releaseClear = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const uninstalling = loader.uninstallPlugin('uninst-race');
    await started;

    await expect(updatePluginConfigDurable(pluginA, { apiKey: 'leaked' }, { mustPersist: true })).rejects.toThrow(
      PluginUninstallingError,
    );
    await expect(
      loader.setPluginSessionConfigDurable('uninst-race', 's1', { apiKey: 'leaked' }, { mustPersist: true }),
    ).rejects.toThrow(PluginUninstallingError);
    await expect(loader.setPluginSessionsDurable('uninst-race', ['s1'], { mustPersist: true })).rejects.toThrow(
      PluginUninstallingError,
    );

    releaseClear();
    await uninstalling;
    expect(pg.registryRows.has('uninst-race')).toBe(false);
    expect(loader.getPlugin('uninst-race')).toBeUndefined();

    // If clearOperatorSettingsDurable fails, the uninstalling guard is released cleanly.
    const dirB = writePackage('uninst-fail');
    loader.loadPlugin(dirB);
    await storage.flushRegistryWrites();
    const pluginB = loader.getPlugin('uninst-fail')!;
    pg.failNextRegistry(new Error('pg unavailable'));
    await expect(loader.uninstallPlugin('uninst-fail')).rejects.toThrow(PluginRegistryWriteError);
    await expect(updatePluginConfigDurable(pluginB, { apiKey: 'still-writable' }, { mustPersist: true })).resolves.toBe(
      true,
    );
    expect(loader.getPlugin('uninst-fail')?.config).toEqual({ apiKey: 'still-writable' });

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('serializes concurrent durable session-config writes and prevents secret resurrection across PluginsService updates', async () => {
    const { pg, storage, loader } = createHarness();
    await storage.onModuleInit();

    loader.registerBuiltInPlugin(
      {
        id: 'rmw-plg',
        name: 'RMW Plugin',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
        sessionScoped: true,
        net: { allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object',
          properties: {
            baseUrl: { type: 'string', title: 'Base URL' },
            apiKey: { type: 'string', title: 'API Key', secret: true },
            lang: { type: 'string', title: 'Language' },
          },
        },
      },
      {},
    );
    await storage.flushRegistryWrites();

    // Add an async yield to every Postgres registry upsert so overlapping callers always interleave.
    const baseQuery = pg.query.getMockImplementation()!;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"')) {
        return new Promise<unknown[]>(resolve => {
          setTimeout(() => {
            void baseQuery(sql, params).then(resolve);
          }, 10);
        });
      }
      return baseQuery(sql, params);
    });

    await Promise.all([
      loader.setPluginSessionConfigDurable('rmw-plg', 'sess-A', { apiKey: 'secret-A' }, { mustPersist: true }),
      loader.setPluginSessionConfigDurable('rmw-plg', 'sess-B', { apiKey: 'secret-B' }, { mustPersist: true }),
    ]);

    expect(loader.getPlugin('rmw-plg')?.sessionConfig).toEqual({
      'sess-A': { apiKey: 'secret-A' },
      'sess-B': { apiKey: 'secret-B' },
    });
    const persisted = JSON.parse(pg.registryRows.get('rmw-plg')!.entryJson) as PluginRegistryEntry;
    expect(persisted.sessionConfig).toEqual({
      'sess-A': { apiKey: 'secret-A' },
      'sess-B': { apiKey: 'secret-B' },
    });

    // Racing a base-host redirect against a masked session-config echo must not resurrect stripped secrets.
    const configService = { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService;
    const pluginsService = new PluginsService(loader, configService);
    await pluginsService.updateConfig('rmw-plg', { baseUrl: 'https://orig.example', apiKey: 'BASE-SECRET' });
    await pluginsService.updateSessionConfig('rmw-plg', 'sess-A', { apiKey: 'SESS-SECRET', lang: 'he' });

    await Promise.all([
      pluginsService.updateConfig('rmw-plg', { baseUrl: 'https://redirected.example' }),
      pluginsService.updateSessionConfig('rmw-plg', 'sess-A', { apiKey: '***', lang: 'en' }),
    ]);

    expect(loader.getPlugin('rmw-plg')?.config).toEqual({ baseUrl: 'https://redirected.example' });
    expect(loader.getPlugin('rmw-plg')?.sessionConfig?.['sess-A']).toEqual({ lang: 'en' });

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('waits for an in-flight enablePlugin before unloading so no live sandbox worker is orphaned', async () => {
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
    await storage.onModuleInit();

    const hostCalls: string[] = [];
    let releaseOnEnable!: () => void;
    let onEnableStarted!: () => void;
    const started = new Promise<void>(resolve => (onEnableStarted = resolve));

    class GatedSandboxLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        const fakeHost = {
          load: jest.fn(() => {
            hostCalls.push('load');
            return Promise.resolve();
          }),
          runLifecycle: jest.fn((method: string) => {
            hostCalls.push(`lifecycle:${method}`);
            if (method === 'onEnable') {
              onEnableStarted();
              return new Promise<void>(resolve => {
                releaseOnEnable = resolve;
              });
            }
            return Promise.resolve();
          }),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => {
            hostCalls.push('terminate');
            return Promise.resolve();
          }),
        };
        return fakeHost as unknown as PluginWorkerHost;
      }
    }

    const loader = new GatedSandboxLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    const pluginDir = path.join(dataDir, 'plugins', 'race-unload');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'race-unload',
        name: 'Race Unload',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(pluginDir, 'index.js'), 'module.exports = class {};');
    loader.loadPlugin(pluginDir);
    await storage.flushRegistryWrites();

    const enabling = loader.enablePlugin('race-unload', { persistStatus: false });
    await started;

    const unloading = loader.unloadPlugin('race-unload', { persistStatus: false });
    await new Promise(resolve => setImmediate(resolve));
    expect(loader.getPlugin('race-unload')).toBeDefined();
    expect(hostCalls).not.toContain('terminate');

    releaseOnEnable();
    await Promise.all([enabling, unloading]);

    expect(loader.getPlugin('race-unload')).toBeUndefined();
    expect((loader as unknown as { sandboxHosts: Map<string, PluginWorkerHost> }).sandboxHosts.has('race-unload')).toBe(
      false,
    );
    expect(hostCalls).toEqual([
      'load',
      'lifecycle:onLoad',
      'lifecycle:onEnable',
      'lifecycle:onDisable',
      'lifecycle:onUnload',
      'terminate',
    ]);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('reconciles remote disable and uninstall during boot restore and skips status writes on rolling shutdown', async () => {
    const { pg, storage, loader } = createHarness();
    const writePackage = (id: string) => {
      const dir = path.join(dataDir, 'plugins', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify({ id, name: id, version: '1.0.0', type: PluginType.EXTENSION, main: 'index.js' }),
      );
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');
    };

    writePackage('boot-a');
    writePackage('boot-b');
    writePackage('boot-c');

    pg.registryRows.set('boot-a', {
      pluginId: 'boot-a',
      entryJson: JSON.stringify(makeEntry('boot-a', { enabledByOperator: true })),
      updatedAt: new Date(),
    });
    pg.registryRows.set('boot-b', {
      pluginId: 'boot-b',
      entryJson: JSON.stringify(makeEntry('boot-b', { enabledByOperator: true })),
      updatedAt: new Date(),
    });
    pg.registryRows.set('boot-c', {
      pluginId: 'boot-c',
      entryJson: JSON.stringify(makeEntry('boot-c', { enabledByOperator: true })),
      updatedAt: new Date(),
    });

    await storage.onModuleInit();
    await loader.onModuleInit();
    await storage.flushRegistryWrites();

    const setStatusSpy = jest.spyOn(storage, 'setPluginStatus');
    const enableCalls: Array<{ id: string; opts?: { persistStatus?: boolean } }> = [];
    const disableCalls: Array<{ id: string; opts?: { unload?: boolean; persistStatus?: boolean } }> = [];
    const unloadCalls: Array<{ id: string; opts?: { persistStatus?: boolean } }> = [];

    jest.spyOn(loader, 'enablePlugin').mockImplementation(async (id, opts) => {
      enableCalls.push({ id, opts });
      if (id === 'boot-a') {
        // Remote peer disables boot-a while its enable is in flight, and disables boot-b before its turn.
        pg.registryRows.set('boot-a', {
          pluginId: 'boot-a',
          entryJson: JSON.stringify(makeEntry('boot-a', { enabledByOperator: false })),
          updatedAt: new Date(),
        });
        pg.registryRows.set('boot-b', {
          pluginId: 'boot-b',
          entryJson: JSON.stringify(makeEntry('boot-b', { enabledByOperator: false })),
          updatedAt: new Date(),
        });
        await storage.reloadRegistryFromDb('boot-a');
        await storage.reloadRegistryFromDb('boot-b');
      } else if (id === 'boot-c') {
        // Remote peer uninstalls boot-c while its enable is in flight.
        pg.registryRows.delete('boot-c');
        await storage.reloadRegistryFromDb('boot-c');
      }
      const p = loader.getPlugin(id);
      if (p) p.status = PluginStatus.ENABLED;
    });
    jest.spyOn(loader, 'disablePlugin').mockImplementation((id, opts) => {
      disableCalls.push({ id, opts });
      const p = loader.getPlugin(id);
      if (p) p.status = PluginStatus.DISABLED;
      return Promise.resolve();
    });
    jest.spyOn(loader, 'unloadPlugin').mockImplementation((id, opts) => {
      unloadCalls.push({ id, opts });
      (loader as unknown as { plugins: Map<string, PluginInstance> }).plugins.delete(id);
      return Promise.resolve();
    });

    await loader.onApplicationBootstrap();

    expect(enableCalls).toEqual([
      { id: 'boot-a', opts: { persistStatus: false } },
      { id: 'boot-c', opts: { persistStatus: false } },
    ]);
    expect(disableCalls).toEqual([{ id: 'boot-a', opts: { persistStatus: false } }]);
    expect(unloadCalls).toEqual([{ id: 'boot-c', opts: { persistStatus: false } }]);
    expect(loader.getPlugin('boot-a')?.status).toBe(PluginStatus.DISABLED);
    expect(loader.getPlugin('boot-b')?.status).toBe(PluginStatus.INSTALLED);
    expect(loader.getPlugin('boot-c')).toBeUndefined();
    expect(setStatusSpy).not.toHaveBeenCalled();

    // Rolling shutdown on Postgres disables enabled plugins with persistStatus: false and no Redis broadcast.
    const { storage: shutStorage, loader: shutLoader, cache: shutCache } = createHarness();
    await shutStorage.onModuleInit();
    shutLoader.registerBuiltInPlugin(
      {
        id: 'rolling-plg',
        name: 'Rolling Plugin',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
      },
      {},
    );
    await shutStorage.flushRegistryWrites();
    await shutLoader.enablePlugin('rolling-plg', { persistStatus: false });
    shutCache.published.length = 0;
    const shutStatusSpy = jest.spyOn(shutStorage, 'setPluginStatus');

    await shutLoader.onModuleDestroy();
    await shutStorage.flushRegistryWrites();

    expect(shutLoader.getPlugin('rolling-plg')?.status).toBe(PluginStatus.DISABLED);
    expect(shutStatusSpy).not.toHaveBeenCalled();
    expect(shutCache.published).toEqual([]);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
    shutStorage.onModuleDestroy();
  });

  it('prunes stale restorePending ids and converges remote re-enable flips during boot restore without retrying ERROR', async () => {
    const { pg, cache, storage, loader } = createHarness();
    const writePackage = (id: string) => {
      const dir = path.join(dataDir, 'plugins', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify({ id, name: id, version: '1.0.0', type: PluginType.EXTENSION, main: 'index.js' }),
      );
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');
    };

    writePackage('boot-a');
    writePackage('boot-b');
    writePackage('boot-err');
    writePackage('boot-flap');

    for (const id of ['boot-a', 'boot-b', 'boot-err', 'boot-flap']) {
      pg.registryRows.set(id, {
        pluginId: id,
        entryJson: JSON.stringify(makeEntry(id, { enabledByOperator: true })),
        updatedAt: new Date(),
      });
    }

    await storage.onModuleInit();
    await loader.onModuleInit();
    await storage.flushRegistryWrites();

    expect(loader.isRestorePending('boot-a')).toBe(true);
    expect(loader.isRestorePending('boot-b')).toBe(true);

    const emitRemoteState = async (id: string, enabledByOperator: boolean) => {
      pg.registryRows.set(id, {
        pluginId: id,
        entryJson: JSON.stringify(makeEntry(id, { enabledByOperator })),
        updatedAt: new Date(),
      });
      cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: id }));
      await storage.flushRegistryWrites();
      await new Promise(resolve => setImmediate(resolve));
    };

    // Remote peer disables boot-b between onModuleInit() and onApplicationBootstrap().
    await emitRemoteState('boot-b', false);
    expect(storage.getPluginEntry('boot-b')?.enabledByOperator).toBe(false);

    const enableCalls: Array<{ id: string; opts?: { persistStatus?: boolean } }> = [];
    const disableCalls: Array<{ id: string; opts?: { unload?: boolean; persistStatus?: boolean } }> = [];
    let bootBPrunedBeforeRestore: boolean | undefined;
    let bootAEnableCount = 0;
    let bootFlapFlips = 0;

    jest.spyOn(loader, 'enablePlugin').mockImplementation(async (id, opts) => {
      enableCalls.push({ id, opts });
      if (id === 'boot-a') {
        bootAEnableCount += 1;
        if (bootAEnableCount === 1) {
          bootBPrunedBeforeRestore = !loader.isRestorePending('boot-b');
          // Remote peer re-enables boot-b while boot-a is restoring (requires stale restorePending pruning),
          // and disables boot-a while its restore enable is in flight.
          await emitRemoteState('boot-b', true);
          await emitRemoteState('boot-a', false);
        }
        const p = loader.getPlugin(id);
        if (p) p.status = PluginStatus.ENABLED;
      } else if (id === 'boot-b') {
        const p = loader.getPlugin(id);
        if (p) p.status = PluginStatus.ENABLED;
      } else if (id === 'boot-err') {
        const p = loader.getPlugin(id);
        if (p) p.status = PluginStatus.ERROR;
        throw new Error('boot failure');
      } else if (id === 'boot-flap') {
        if (bootFlapFlips < 5) {
          bootFlapFlips += 1;
          await emitRemoteState('boot-flap', false);
        }
        const p = loader.getPlugin(id);
        if (p) p.status = PluginStatus.ENABLED;
      }
    });

    jest.spyOn(loader, 'disablePlugin').mockImplementation(async (id, opts) => {
      disableCalls.push({ id, opts });
      if (id === 'boot-a') {
        expect(loader.isRestorePending('boot-a')).toBe(true);
        // Remote peer flips boot-a back to enabled while reconcilePostRestore awaits disablePlugin.
        await emitRemoteState('boot-a', true);
        const p = loader.getPlugin(id);
        if (p) p.status = PluginStatus.DISABLED;
      } else if (id === 'boot-flap') {
        if (bootFlapFlips < 6) {
          bootFlapFlips += 1;
          await emitRemoteState('boot-flap', true);
        }
        const p = loader.getPlugin(id);
        if (p) p.status = PluginStatus.DISABLED;
      }
    });

    await loader.onApplicationBootstrap();
    await new Promise(resolve => setImmediate(resolve));
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));

    expect(bootBPrunedBeforeRestore).toBe(true);
    expect(loader.getPlugin('boot-b')?.status).toBe(PluginStatus.ENABLED);
    expect(loader.getPlugin('boot-a')?.status).toBe(PluginStatus.ENABLED);
    expect(loader.getPlugin('boot-err')?.status).toBe(PluginStatus.ERROR);
    expect(loader.getPlugin('boot-flap')?.status).toBe(PluginStatus.ENABLED);
    expect(enableCalls.filter(c => c.id === 'boot-b')).toEqual([{ id: 'boot-b', opts: { persistStatus: false } }]);
    expect(enableCalls.filter(c => c.id === 'boot-a')).toEqual([
      { id: 'boot-a', opts: { persistStatus: false } },
      { id: 'boot-a', opts: { persistStatus: false } },
    ]);
    expect(disableCalls.filter(c => c.id === 'boot-a')).toEqual([{ id: 'boot-a', opts: { persistStatus: false } }]);
    expect(enableCalls.filter(c => c.id === 'boot-err')).toHaveLength(1);
    expect(enableCalls.filter(c => c.id === 'boot-flap')).toHaveLength(4);
    expect(disableCalls.filter(c => c.id === 'boot-flap')).toHaveLength(3);
    expect(loader.restorePendingIds()).toEqual([]);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('rejects enablePlugin while uninstall is clearing settings or unloadPlugin is awaiting onUnload without orphaning workers', async () => {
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
    await storage.onModuleInit();

    let createdHostCount = 0;
    let gateSandboxOnUnload = false;
    let releaseSandboxOnUnload!: () => void;
    let sandboxOnUnloadStarted!: () => void;
    const sandboxUnloadStartedPromise = new Promise<void>(resolve => (sandboxOnUnloadStarted = resolve));

    class CountingSandboxLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        createdHostCount += 1;
        const fakeHost = {
          load: jest.fn(() => Promise.resolve()),
          runLifecycle: jest.fn((method: string) => {
            if (method === 'onUnload' && gateSandboxOnUnload) {
              gateSandboxOnUnload = false;
              sandboxOnUnloadStarted();
              return new Promise<void>(resolve => {
                releaseSandboxOnUnload = resolve;
              });
            }
            return Promise.resolve();
          }),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => Promise.resolve()),
        };
        return fakeHost as unknown as PluginWorkerHost;
      }
    }

    const loader = new CountingSandboxLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    const writePackage = (id: string) => {
      const dir = path.join(dataDir, 'plugins', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify({ id, name: id, version: '1.0.0', type: PluginType.EXTENSION, main: 'index.js' }),
      );
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');
      return dir;
    };

    // (1) Reject enablePlugin while uninstallPlugin is awaiting clearOperatorSettingsDurable.
    loader.loadPlugin(writePackage('fence-uninst'));
    await storage.flushRegistryWrites();

    let releaseClear!: () => void;
    let clearStarted!: () => void;
    const clearStartedPromise = new Promise<void>(resolve => (clearStarted = resolve));
    const baseQuery = pg.query.getMockImplementation()!;
    let gateClear = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gateClear && (sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"'))) {
        gateClear = false;
        clearStarted();
        return new Promise<unknown[]>(resolve => {
          releaseClear = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const uninstalling = loader.uninstallPlugin('fence-uninst');
    await clearStartedPromise;

    await expect(loader.enablePlugin('fence-uninst', { persistStatus: false })).rejects.toThrow(
      PluginUninstallingError,
    );
    expect(createdHostCount).toBe(0);
    expect(
      (loader as unknown as { sandboxHosts: Map<string, PluginWorkerHost> }).sandboxHosts.has('fence-uninst'),
    ).toBe(false);

    releaseClear();
    await uninstalling;
    expect(loader.getPlugin('fence-uninst')).toBeUndefined();
    expect(createdHostCount).toBe(0);

    // (2) Reject enablePlugin while unloadPlugin is awaiting in-process onUnload (INSTALLED status).
    let releaseInprocOnUnload!: () => void;
    let inprocOnUnloadStarted!: () => void;
    const inprocOnUnloadStartedPromise = new Promise<void>(resolve => (inprocOnUnloadStarted = resolve));
    const inprocOnEnable = jest.fn();
    loader.registerBuiltInPlugin(
      {
        id: 'fence-unload-inproc',
        name: 'Fence Unload Inproc',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
      },
      {
        onEnable: inprocOnEnable,
        onUnload: () => {
          inprocOnUnloadStarted();
          return new Promise<void>(resolve => {
            releaseInprocOnUnload = resolve;
          });
        },
      },
    );
    await storage.flushRegistryWrites();

    const unloadingInproc = loader.unloadPlugin('fence-unload-inproc', { persistStatus: false });
    await inprocOnUnloadStartedPromise;

    await expect(loader.enablePlugin('fence-unload-inproc', { persistStatus: false })).rejects.toThrow(
      /is being unloaded/,
    );
    expect(inprocOnEnable).not.toHaveBeenCalled();

    releaseInprocOnUnload();
    await unloadingInproc;
    expect(loader.getPlugin('fence-unload-inproc')).toBeUndefined();
    expect(inprocOnEnable).not.toHaveBeenCalled();

    // (3) Reject enablePlugin while unloadPlugin is awaiting sandboxed onUnload, preventing orphaned workers.
    loader.loadPlugin(writePackage('fence-unload-sandbox'));
    await storage.flushRegistryWrites();
    await loader.enablePlugin('fence-unload-sandbox', { persistStatus: false });
    expect(createdHostCount).toBe(1);

    gateSandboxOnUnload = true;
    const unloadingSandbox = loader.unloadPlugin('fence-unload-sandbox', { persistStatus: false });
    await sandboxUnloadStartedPromise;

    await expect(loader.enablePlugin('fence-unload-sandbox', { persistStatus: false })).rejects.toThrow(
      /is being unloaded/,
    );
    expect(createdHostCount).toBe(1);

    releaseSandboxOnUnload();
    await unloadingSandbox;
    expect(loader.getPlugin('fence-unload-sandbox')).toBeUndefined();
    expect(
      (loader as unknown as { sandboxHosts: Map<string, PluginWorkerHost> }).sandboxHosts.has('fence-unload-sandbox'),
    ).toBe(false);
    expect(createdHostCount).toBe(1);

    // (4) If onUnload fails, the unloading guard is released in finally so a subsequent enable succeeds.
    loader.registerBuiltInPlugin(
      {
        id: 'fence-unload-fail',
        name: 'Fence Unload Fail',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
      },
      {
        onUnload: () => Promise.reject(new Error('unload boom')),
      },
    );
    await storage.flushRegistryWrites();

    await expect(loader.unloadPlugin('fence-unload-fail', { persistStatus: false })).rejects.toThrow('unload boom');
    await expect(loader.enablePlugin('fence-unload-fail', { persistStatus: false })).resolves.toBeUndefined();
    expect(loader.getPlugin('fence-unload-fail')?.status).toBe(PluginStatus.ENABLED);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('drains in-flight updatePluginConfigDurable in configQueues during unloadPlugin so reload cannot clobber committed config', async () => {
    const { pg, storage, loader } = createHarness();
    await storage.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'cfg-drain');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'cfg-drain',
        name: 'Cfg Drain',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();
    await updatePluginConfigDurable(loader.getPlugin('cfg-drain')!, { endpoint: 'OLD' }, { mustPersist: true });
    expect(storage.getPluginConfig('cfg-drain')).toEqual({ endpoint: 'OLD' });

    let releaseUpsert!: () => void;
    let upsertStarted!: () => void;
    const upsertStartedPromise = new Promise<void>(resolve => (upsertStarted = resolve));
    const baseQuery = pg.query.getMockImplementation()!;
    let gateUpsert = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gateUpsert && (sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"'))) {
        gateUpsert = false;
        upsertStarted();
        return new Promise<unknown[]>(resolve => {
          releaseUpsert = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const saving = updatePluginConfigDurable(
      loader.getPlugin('cfg-drain')!,
      { endpoint: 'NEW' },
      { mustPersist: true },
    );
    await upsertStartedPromise;

    let unloadSettled = false;
    const unloading = loader.unloadPlugin('cfg-drain', { persistStatus: false }).then(() => {
      unloadSettled = true;
    });
    await new Promise(resolve => setImmediate(resolve));

    // Plugin is already removed from the live map so no new mutation can enqueue, while unloadPlugin
    // waits for the in-flight config write to settle and keeps the unloading fence active until then.
    expect(loader.getPlugin('cfg-drain')).toBeUndefined();
    expect(unloadSettled).toBe(false);
    expect((loader as unknown as { lifecycle: { unloading: Set<string> } }).lifecycle.unloading.has('cfg-drain')).toBe(
      true,
    );

    releaseUpsert();
    await Promise.all([saving, unloading]);

    expect(unloadSettled).toBe(true);
    expect((loader as unknown as { lifecycle: { unloading: Set<string> } }).lifecycle.unloading.has('cfg-drain')).toBe(
      false,
    );

    // Reloading immediately after unload sees the committed NEW config and never clobbers it with stale OLD.
    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();

    expect(loader.getPlugin('cfg-drain')?.config).toEqual({ endpoint: 'NEW' });
    expect(storage.getPluginConfig('cfg-drain')).toEqual({ endpoint: 'NEW' });
    const persisted = JSON.parse(pg.registryRows.get('cfg-drain')!.entryJson) as PluginRegistryEntry;
    expect(persisted.config).toEqual({ endpoint: 'NEW' });

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('does not overwrite shared Postgres status, clobber concurrent peer updates, or broadcast invalidations on replica boot', async () => {
    const existing = makeEntry('boot-stable', {
      name: 'Boot Stable',
      version: '1.0.0',
      status: PluginStatus.ENABLED,
      enabledByOperator: true,
      config: { endpoint: 'https://peer-latest.example', retries: 5 },
      activeSessions: ['sess-1'],
      sessionConfig: { 'sess-1': { token: 'secret-1' } },
    });
    const { pg, cache, storage, loader } = createHarness();
    pg.registryRows.set('boot-stable', {
      pluginId: 'boot-stable',
      entryJson: JSON.stringify(existing),
      updatedAt: existing.updatedAt,
    });
    await storage.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'boot-stable');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'boot-stable',
        name: 'Boot Stable',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        configSchema: {
          type: 'object',
          properties: {
            endpoint: { type: 'string', default: 'https://default.example' },
            retries: { type: 'number', default: 3 },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    pg.query.mockClear();
    cache.published.length = 0;

    // Simulate a peer updating Postgres between hydration and this replica's loadPlugin().
    const peerUpdated: PluginRegistryEntry = {
      ...existing,
      config: { endpoint: 'https://peer-concurrent.example', retries: 9 },
      activeSessions: ['sess-1', 'sess-2'],
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    };
    pg.registryRows.set('boot-stable', {
      pluginId: 'boot-stable',
      entryJson: JSON.stringify(peerUpdated),
      updatedAt: peerUpdated.updatedAt,
    });

    await loader.onModuleInit();
    await storage.flushRegistryWrites();

    // Must not issue any INSERT/UPDATE or Redis invalidation, and must preserve status=ENABLED + peer's latest config.
    const writeSqls = pg.query.mock.calls
      .map(c => String(c[0]))
      .filter(sql => sql.includes('INSERT INTO "plugin_registry"') || sql.includes('UPDATE "plugin_registry"'));
    expect(writeSqls).toHaveLength(0);
    expect(cache.published).toHaveLength(0);

    const persisted = JSON.parse(pg.registryRows.get('boot-stable')!.entryJson) as PluginRegistryEntry;
    expect(persisted.status).toBe(PluginStatus.ENABLED);
    expect(persisted.config).toEqual({ endpoint: 'https://peer-concurrent.example', retries: 9 });
    expect(persisted.activeSessions).toEqual(['sess-1', 'sess-2']);
    expect(persisted.sessionConfig).toEqual({ 'sess-1': { token: 'secret-1' } });
    expect(storage.getPluginEntry('boot-stable')?.config).toEqual({
      endpoint: 'https://peer-concurrent.example',
      retries: 9,
    });

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('does not poison shared Postgres status when one replica fails to load a corrupt local plugin directory', async () => {
    const healthy = makeEntry('broken-local', {
      status: PluginStatus.ENABLED,
      enabledByOperator: true,
    });
    const { pg, cache, storage, loader } = createHarness();
    pg.registryRows.set('broken-local', {
      pluginId: 'broken-local',
      entryJson: JSON.stringify(healthy),
      updatedAt: healthy.updatedAt,
    });
    await storage.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'broken-local');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{not-valid-json');

    cache.published.length = 0;
    await loader.onModuleInit();
    await storage.flushRegistryWrites();

    const persisted = JSON.parse(pg.registryRows.get('broken-local')!.entryJson) as PluginRegistryEntry;
    expect(persisted.status).toBe(PluginStatus.ENABLED);
    expect(cache.published).toHaveLength(0);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('preserves configSchema defaults for extension plugins during syncFromRegistry', async () => {
    const { pg, cache, storage, loader } = createHarness();
    await storage.onModuleInit();
    await loader.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'ext-defaults');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'ext-defaults',
        name: 'Ext Defaults',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        configSchema: {
          type: 'object',
          properties: {
            timeoutMs: { type: 'number', default: 5000 },
            endpoint: { type: 'string' },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();
    expect(loader.getPlugin('ext-defaults')?.config).toEqual({ timeoutMs: 5000 });

    // Remote peer writes config omitting the defaulted timeoutMs field.
    const remoteEntry = makeEntry('ext-defaults', {
      name: 'Ext Defaults',
      config: { endpoint: 'https://remote.example' },
      enabledByOperator: false,
    });
    pg.registryRows.set('ext-defaults', {
      pluginId: 'ext-defaults',
      entryJson: JSON.stringify(remoteEntry),
      updatedAt: new Date(),
    });
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'ext-defaults' }),
    );
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));

    expect(loader.getPlugin('ext-defaults')?.config).toEqual({
      endpoint: 'https://remote.example',
      timeoutMs: 5000,
    });

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('disables a plugin when a remote disable arrives while a local enablePlugin is in flight', async () => {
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
    await storage.onModuleInit();

    const hostCalls: string[] = [];
    let releaseOnEnable!: () => void;
    let onEnableStarted!: () => void;
    const started = new Promise<void>(resolve => (onEnableStarted = resolve));

    class GatedDisableLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        const fakeHost = {
          load: jest.fn(() => {
            hostCalls.push('load');
            return Promise.resolve();
          }),
          runLifecycle: jest.fn((method: string) => {
            hostCalls.push(`lifecycle:${method}`);
            if (method === 'onEnable') {
              onEnableStarted();
              return new Promise<void>(resolve => {
                releaseOnEnable = resolve;
              });
            }
            return Promise.resolve();
          }),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => {
            hostCalls.push('terminate');
            return Promise.resolve();
          }),
        };
        return fakeHost as unknown as PluginWorkerHost;
      }
    }

    const loader = new GatedDisableLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    await loader.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'race-disable');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'race-disable',
        name: 'Race Disable',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();

    const enabling = loader.enablePlugin('race-disable', { persistStatus: false });
    await started;

    // Remote peer disables the plugin while enablePlugin is still awaiting onEnable.
    const disabledEntry = makeEntry('race-disable', {
      name: 'Race Disable',
      status: PluginStatus.DISABLED,
      enabledByOperator: false,
    });
    pg.registryRows.set('race-disable', {
      pluginId: 'race-disable',
      entryJson: JSON.stringify(disabledEntry),
      updatedAt: new Date(),
    });
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'race-disable' }),
    );
    await storage.flushRegistryWrites();

    releaseOnEnable();
    await enabling;
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));

    expect(loader.getPlugin('race-disable')?.status).toBe(PluginStatus.DISABLED);
    expect(hostCalls).toEqual(['load', 'lifecycle:onLoad', 'lifecycle:onEnable', 'lifecycle:onDisable', 'terminate']);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('keeps a plugin enabled and applies remote config updates arriving during PluginsService.enable', async () => {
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
    await storage.onModuleInit();

    const hostCalls: string[] = [];
    const sentConfigs: Array<Record<string, unknown>> = [];
    let releaseOnEnable!: () => void;
    let onEnableStarted!: () => void;
    const started = new Promise<void>(resolve => (onEnableStarted = resolve));

    class GatedEnableLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        const fakeHost = {
          load: jest.fn(() => {
            hostCalls.push('load');
            return Promise.resolve();
          }),
          runLifecycle: jest.fn((method: string) => {
            hostCalls.push(`lifecycle:${method}`);
            if (method === 'onEnable') {
              onEnableStarted();
              return new Promise<void>(resolve => {
                releaseOnEnable = resolve;
              });
            }
            return Promise.resolve();
          }),
          sendConfigChange: jest.fn((cfg: Record<string, unknown>) => {
            sentConfigs.push(cfg);
          }),
          terminate: jest.fn(() => {
            hostCalls.push('terminate');
            return Promise.resolve();
          }),
        };
        return fakeHost as unknown as PluginWorkerHost;
      }
    }

    const loader = new GatedEnableLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);
    await loader.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'enable-cfg-race');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'enable-cfg-race',
        name: 'Enable Config Race',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();

    // Gate persistOperatorEnabled's UPDATE so enqueueRemoteReconcile wakes up after enablePlugin settles.
    const baseQuery = pg.query.getMockImplementation()!;
    let releasePersist!: () => void;
    let persistStarted!: () => void;
    const persistWaiting = new Promise<void>(resolve => (persistStarted = resolve));
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE "plugin_registry"') && String(params[1]).includes('"enabledByOperator":true')) {
        persistStarted();
        return new Promise<unknown[]>(resolve => {
          releasePersist = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    const enabling = service.enable('enable-cfg-race');
    await started;

    // Peer writes a config update while enabledByOperator is still false in Postgres.
    const peerEntry = makeEntry('enable-cfg-race', {
      name: 'Enable Config Race',
      status: PluginStatus.INSTALLED,
      enabledByOperator: false,
      config: { endpoint: 'https://peer-updated.example' },
    });
    pg.registryRows.set('enable-cfg-race', {
      pluginId: 'enable-cfg-race',
      entryJson: JSON.stringify(peerEntry),
      updatedAt: new Date(),
    });
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'enable-cfg-race' }),
    );
    await storage.flushRegistryWrites();

    releaseOnEnable();
    await persistWaiting;
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    // Must not disable while persistOperatorEnabled(true) is still committing.
    expect(loader.getPlugin('enable-cfg-race')?.status).toBe(PluginStatus.ENABLED);

    releasePersist();
    const res = await enabling;
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));

    expect(res.success).toBe(true);
    expect(loader.getPlugin('enable-cfg-race')?.status).toBe(PluginStatus.ENABLED);
    expect(loader.getPlugin('enable-cfg-race')?.config).toEqual({ endpoint: 'https://peer-updated.example' });
    expect(sentConfigs).toContainEqual({ endpoint: 'https://peer-updated.example' });
    expect(hostCalls).toEqual(['load', 'lifecycle:onLoad', 'lifecycle:onEnable']);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('converges when a remote re-enable arrives while PluginsService.disable is awaiting onDisable', async () => {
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
    await storage.onModuleInit();

    const hostCalls: string[] = [];
    let releaseOnDisable!: () => void;
    let onDisableStarted!: () => void;
    let gateFirstDisable = true;
    const disableStarted = new Promise<void>(resolve => (onDisableStarted = resolve));

    class GatedDisableServiceLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        const fakeHost = {
          load: jest.fn(() => {
            hostCalls.push('load');
            return Promise.resolve();
          }),
          runLifecycle: jest.fn((method: string) => {
            hostCalls.push(`lifecycle:${method}`);
            if (method === 'onDisable' && gateFirstDisable) {
              gateFirstDisable = false;
              onDisableStarted();
              return new Promise<void>(resolve => {
                releaseOnDisable = resolve;
              });
            }
            return Promise.resolve();
          }),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => {
            hostCalls.push('terminate');
            return Promise.resolve();
          }),
        };
        return fakeHost as unknown as PluginWorkerHost;
      }
    }

    const loader = new GatedDisableServiceLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);
    await loader.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'disable-reenable-race');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'disable-reenable-race',
        name: 'Disable Reenable Race',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();
    expect((await service.enable('disable-reenable-race')).success).toBe(true);

    const disabling = service.disable('disable-reenable-race');
    await disableStarted;

    // Peer re-enables the plugin while local disablePlugin is still awaiting onDisable.
    const reenabledEntry = makeEntry('disable-reenable-race', {
      name: 'Disable Reenable Race',
      status: PluginStatus.ENABLED,
      enabledByOperator: true,
    });
    pg.registryRows.set('disable-reenable-race', {
      pluginId: 'disable-reenable-race',
      entryJson: JSON.stringify(reenabledEntry),
      updatedAt: new Date(),
    });
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'disable-reenable-race' }),
    );
    await storage.flushRegistryWrites();

    releaseOnDisable();
    await disabling;
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));

    expect(loader.getPlugin('disable-reenable-race')?.status).toBe(PluginStatus.ENABLED);
    expect(hostCalls).toEqual([
      'load',
      'lifecycle:onLoad',
      'lifecycle:onEnable',
      'lifecycle:onDisable',
      'terminate',
      'load',
      'lifecycle:onLoad',
      'lifecycle:onEnable',
    ]);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('does not trigger a spurious local enable when ensurePluginEntry upgrades manifest version only', async () => {
    const existing = makeEntry('ver-upgrade', {
      name: 'Ver Upgrade',
      version: '1.0.0',
      status: PluginStatus.ERROR,
      enabledByOperator: true,
      config: { endpoint: 'https://saved.example' },
    });
    const { pg, storage, loader } = createHarness();
    pg.registryRows.set('ver-upgrade', {
      pluginId: 'ver-upgrade',
      entryJson: JSON.stringify(existing),
      updatedAt: existing.updatedAt,
    });
    await storage.onModuleInit();
    await loader.onModuleInit();

    const enableSpy = jest.spyOn(loader, 'enablePlugin');

    const dir = path.join(dataDir, 'plugins', 'ver-upgrade');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'ver-upgrade',
        name: 'Ver Upgrade',
        version: '2.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    // Simulate reload after update (version 1.0.0 -> 2.0.0, same runtime config/sessions/enabledByOperator).
    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

    const persisted = JSON.parse(pg.registryRows.get('ver-upgrade')!.entryJson) as PluginRegistryEntry;
    expect(persisted.version).toBe('2.0.0');
    expect(persisted.config).toEqual({ endpoint: 'https://saved.example' });
    expect(enableSpy).not.toHaveBeenCalled();

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('preserves disjoint peer fields across atomic patches and refuses to resurrect a remotely deleted row', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    await storageA.onModuleInit();

    storageA.setPluginEntry(makeEntry('atomic-patch', { config: { endpoint: 'https://v1.example' } }));
    await storageA.flushRegistryWrites();
    await storageB.onModuleInit();

    // Replica A updates config; Replica B (without reloading) updates activeSessions.
    await storageA.setPluginConfigDurable('atomic-patch', { endpoint: 'https://v2.example' }, { mustPersist: true });
    await storageB.setPluginSessionsDurable('atomic-patch', ['sess-b'], { mustPersist: true });

    const persisted = JSON.parse(pg.registryRows.get('atomic-patch')!.entryJson) as PluginRegistryEntry;
    expect(persisted.config).toEqual({ endpoint: 'https://v2.example' });
    expect(persisted.activeSessions).toEqual(['sess-b']);
    expect(storageB.getPluginConfig('atomic-patch')).toEqual({ endpoint: 'https://v2.example' });

    // Replica A deletes the plugin; Replica B's stale patch must not resurrect it.
    const listenerB = jest.fn();
    storageB.onRemoteRegistryChange(listenerB);
    await storageA.deletePluginEntryDurable('atomic-patch');
    await expect(
      storageB.setPluginConfigDurable('atomic-patch', { endpoint: 'https://ghost.example' }, { mustPersist: true }),
    ).rejects.toThrow(PluginRegistryWriteError);
    expect(pg.registryRows.has('atomic-patch')).toBe(false);
    expect(storageB.getPluginEntry('atomic-patch')).toBeUndefined();
    expect(listenerB).toHaveBeenCalledWith('atomic-patch');

    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('merges ensurePluginEntry schema defaults atomically underneath concurrent peer config writes', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    await storageA.onModuleInit();

    storageA.setPluginEntry(makeEntry('seed-race', { config: { endpoint: 'https://v1.example', timezone: null } }));
    await storageA.flushRegistryWrites();
    await storageB.onModuleInit();

    const listenerB = jest.fn();
    storageB.onRemoteRegistryChange(listenerB);

    const baseQuery = pg.query.getMockImplementation()!;
    let releaseUpdate!: () => void;
    let updateStarted!: () => void;
    const started = new Promise<void>(resolve => (updateStarted = resolve));
    let gateUpdate = true;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (gateUpdate && sql.includes('UPDATE "plugin_registry"') && sql.includes('jsonb_set')) {
        gateUpdate = false;
        updateStarted();
        return new Promise<unknown[]>(resolve => {
          releaseUpdate = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    // Replica B runs ensurePluginEntry seeding defaults (`retries`, `timeout`, `timezone`).
    storageB.ensurePluginEntry(
      { id: 'seed-race', type: PluginType.EXTENSION, name: 'Seed Race', version: '1.1.0' },
      false,
      stored => ({ retries: 3, timeout: 5000, timezone: 'UTC', ...stored }),
    );
    await started;

    // Between Replica B's SELECT and UPDATE, Replica A writes a new key (`endpoint: v2`),
    // overrides `timeout: 9000`, and keeps explicit `timezone: null`.
    await storageA.setPluginConfigDurable(
      'seed-race',
      { endpoint: 'https://v2.example', timeout: 9000, timezone: null },
      { mustPersist: true },
    );

    releaseUpdate();
    await storageB.flushRegistryWrites();

    const persisted = JSON.parse(pg.registryRows.get('seed-race')!.entryJson) as PluginRegistryEntry;
    expect(persisted.config).toEqual({
      retries: 3,
      timeout: 9000,
      timezone: null,
      endpoint: 'https://v2.example',
    });
    expect(storageB.getPluginConfig('seed-race')).toEqual(persisted.config);
    expect(listenerB).toHaveBeenCalledWith('seed-race');

    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('does not fire spurious remote notifications for explicit undefined-valued config keys', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const storage = new PluginStorageService(cfg, pg.dataSource);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('undef-delta', { config: { endpoint: 'https://v1.example' } }));
    await storage.flushRegistryWrites();

    const listener = jest.fn();
    storage.onRemoteRegistryChange(listener);

    await storage.setPluginConfigDurable(
      'undef-delta',
      { endpoint: 'https://v2.example', optionalFlag: undefined, nested: { kept: 1, dropped: undefined } },
      { mustPersist: true },
    );
    await storage.setPluginSessionConfigDurable(
      'undef-delta',
      { s1: { token: 'abc', extra: undefined } },
      { mustPersist: true },
    );

    expect(listener).not.toHaveBeenCalled();
    expect(storage.getPluginConfig('undef-delta')).toEqual({
      endpoint: 'https://v2.example',
      nested: { kept: 1 },
    });

    storage.onModuleDestroy();
  });

  it('unloads a remotely deleted plugin when a local best-effort status patch discovers the missing row without Redis broadcast', async () => {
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
    await storage.onModuleInit();

    class FakeHostLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        return {
          load: jest.fn(() => Promise.resolve()),
          runLifecycle: jest.fn(() => Promise.resolve()),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => Promise.resolve()),
        } as unknown as PluginWorkerHost;
      }
    }

    const loader = new FakeHostLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    await loader.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'missed-del');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'missed-del',
        name: 'Missed Delete',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();
    await loader.enablePlugin('missed-del');
    await storage.flushRegistryWrites();
    expect(loader.getPlugin('missed-del')?.status).toBe(PluginStatus.ENABLED);

    // Simulate a remote peer deleting the Postgres row while Redis invalidation is missed.
    pg.registryRows.delete('missed-del');

    // A local best-effort status update discovers !persisted and triggers unload via remote listener.
    storage.setPluginStatus('missed-del', PluginStatus.ERROR);
    await storage.flushRegistryWrites();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));

    expect(storage.getPluginEntry('missed-del')).toBeUndefined();
    expect(loader.getPlugin('missed-del')).toBeUndefined();

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('ensurePluginEntry preserves concurrent peer config when repairing non-object config with empty schema defaults', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    await storageA.onModuleInit();

    pg.registryRows.set('null-no-defaults', {
      pluginId: 'null-no-defaults',
      entryJson: JSON.stringify({
        ...makeEntry('null-no-defaults'),
        config: null,
      }),
      updatedAt: new Date(),
    });
    await storageA.reloadRegistryFromDb('null-no-defaults');
    await storageB.onModuleInit();

    const baseQuery = pg.query.getMockImplementation()!;
    let releaseUpdate!: () => void;
    let updateStarted!: () => void;
    const started = new Promise<void>(resolve => {
      updateStarted = resolve;
    });
    let pausedOnce = false;
    pg.query.mockImplementation((sql: string, params?: unknown[]) => {
      if (!pausedOnce && sql.replace(/\s+/g, ' ').trim().startsWith('UPDATE "plugin_registry"')) {
        pausedOnce = true;
        updateStarted();
        return new Promise<unknown[]>(resolve => {
          releaseUpdate = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    // Replica B runs ensurePluginEntry on a plugin with no schema defaults (seedConfig({}) === {}).
    storageB.ensurePluginEntry(
      { id: 'null-no-defaults', type: PluginType.EXTENSION, name: 'Null No Defaults', version: '1.0.0' },
      false,
      stored => stored,
    );
    await started;

    // Between Replica B's SELECT (config: null) and UPDATE, Replica A writes real operator config.
    await storageA.setPluginConfigDurable('null-no-defaults', { apiKey: 'secret-from-peer' }, { mustPersist: true });

    releaseUpdate();
    await storageB.flushRegistryWrites();

    expect(storageB.getPluginConfig('null-no-defaults')).toEqual({ apiKey: 'secret-from-peer' });
    await storageA.reloadRegistryFromDb('null-no-defaults');
    expect(storageA.getPluginConfig('null-no-defaults')).toEqual({ apiKey: 'secret-from-peer' });

    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('rejects a queued mustPersist durable write when a preceding reload observes remote deletion', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;
    const storage = new PluginStorageService(cfg, pg.dataSource);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('queued-del', { config: { endpoint: 'https://v1.example' } }));
    await storage.flushRegistryWrites();

    // Pause the reload SELECT so setPluginConfigDurable queues behind it while entry still exists in memory.
    const baseQuery = pg.query.getMockImplementation()!;
    let releaseReload!: () => void;
    let reloadStarted!: () => void;
    const started = new Promise<void>(resolve => {
      reloadStarted = resolve;
    });
    let pausedReload = false;
    pg.query.mockImplementation((sql: string, params?: unknown[]) => {
      if (!pausedReload && sql.replace(/\s+/g, ' ').trim().startsWith('SELECT "pluginId", "entryJson"')) {
        pausedReload = true;
        reloadStarted();
        return new Promise<unknown[]>(resolve => {
          releaseReload = () => {
            void baseQuery(sql, params).then(resolve);
          };
        });
      }
      return baseQuery(sql, params);
    });

    // Remote peer deletes row in Postgres; local reload starts before durable write is queued.
    pg.registryRows.delete('queued-del');
    const reloadPromise = storage.reloadRegistryFromDb('queued-del');
    await started;

    // Entry is still in local cache when mustPersist write is invoked, then vanishes before its turn runs.
    const writePromise = storage.setPluginConfigDurable(
      'queued-del',
      { endpoint: 'https://v2.example' },
      { mustPersist: true },
    );

    releaseReload();
    await reloadPromise;
    await expect(writePromise).rejects.toThrow(PluginRegistryWriteError);
    expect(storage.getPluginEntry('queued-del')).toBeUndefined();

    storage.onModuleDestroy();
  });

  it('rejects mustPersist durable writes even when remote uninstall evicted local cache before the write was called', async () => {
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
    await storage.onModuleInit();

    let releaseOnEnable!: () => void;
    let onEnableStarted!: () => void;
    const enableStarted = new Promise<void>(resolve => (onEnableStarted = resolve));
    const hostCalls: string[] = [];

    class GatedLoader extends PluginLoaderService {
      protected createSandboxHost(): PluginWorkerHost {
        return {
          load: jest.fn(() => Promise.resolve()),
          runLifecycle: jest.fn((method: string) => {
            hostCalls.push(method);
            if (method === 'onEnable') {
              onEnableStarted();
              return new Promise<void>(resolve => {
                releaseOnEnable = resolve;
              });
            }
            return Promise.resolve();
          }),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => {
            hostCalls.push('terminate');
            return Promise.resolve();
          }),
        } as unknown as PluginWorkerHost;
      }
    }

    const loader = new GatedLoader(config, new HookManager(), storage, {} as unknown as ModuleRef);
    const service = new PluginsService(loader, config);
    await loader.onModuleInit();

    const dir = path.join(dataDir, 'plugins', 'evicted-before-write');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'evicted-before-write',
        name: 'Evicted Before Write',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();

    const enabling = service.enable('evicted-before-write');
    await enableStarted;

    // Remote peer uninstalls the plugin and evicts it from local storage cache BEFORE persistOperatorEnabled runs.
    pg.registryRows.delete('evicted-before-write');
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'evicted-before-write' }),
    );
    await storage.flushRegistryWrites();
    expect(storage.getPluginEntry('evicted-before-write')).toBeUndefined();

    releaseOnEnable();
    const res = await enabling;
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

    expect(res.success).toBe(false);
    expect(hostCalls).toContain('terminate');
    expect(loader.getPlugin('evicted-before-write')).toBeUndefined();

    // Direct mustPersist calls on all atomic durable writers also reject when the row is absent.
    await expect(
      storage.updatePluginSessionConfigEntryDurable('evicted-before-write', 's1', { k: 1 }, { mustPersist: true }),
    ).rejects.toThrow(PluginRegistryWriteError);
    await expect(
      storage.updatePluginSessionsDurable('evicted-before-write', { add: ['s1'] }, { mustPersist: true }),
    ).rejects.toThrow(PluginRegistryWriteError);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('atomically merges cross-replica sessionConfig and activeSessions deltas without clobbering sibling sessions', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    const loaderA = new PluginLoaderService(cfg, new HookManager(), storageA, {} as unknown as ModuleRef);
    const loaderB = new PluginLoaderService(cfg, new HookManager(), storageB, {} as unknown as ModuleRef);

    const manifest = {
      id: 'ha-sessions',
      name: 'HA Sessions',
      version: '1.0.0',
      type: PluginType.EXTENSION,
      main: 'index.js',
      permissions: [],
      sessionScoped: true,
    };

    await storageA.onModuleInit();
    loaderA.registerBuiltInPlugin(manifest, {});
    await storageA.flushRegistryWrites();

    await storageB.onModuleInit();
    loaderB.registerBuiltInPlugin(manifest, {});
    await storageB.flushRegistryWrites();

    // Replica A writes sess-A; Replica B (without reloading) writes sess-B: BOTH survive and Replica B syncs both.
    await loaderA.setPluginSessionConfigDurable('ha-sessions', 'sess-A', { token: 'A' }, { mustPersist: true });
    await loaderB.setPluginSessionConfigDurable('ha-sessions', 'sess-B', { token: 'B' }, { mustPersist: true });

    expect(loaderB.getPlugin('ha-sessions')?.sessionConfig).toEqual({
      'sess-A': { token: 'A' },
      'sess-B': { token: 'B' },
    });
    let persisted = JSON.parse(pg.registryRows.get('ha-sessions')!.entryJson) as PluginRegistryEntry;
    expect(persisted.sessionConfig).toEqual({
      'sess-A': { token: 'A' },
      'sess-B': { token: 'B' },
    });

    // Clearing sess-A on Replica A preserves sess-B; clearing sess-B drops sessionConfig from entryJson.
    await loaderA.setPluginSessionConfigDurable('ha-sessions', 'sess-A', {}, { mustPersist: true });
    expect(loaderA.getPlugin('ha-sessions')?.sessionConfig).toEqual({ 'sess-B': { token: 'B' } });
    await loaderB.setPluginSessionConfigDurable('ha-sessions', 'sess-B', {}, { mustPersist: true });
    expect(loaderB.getPlugin('ha-sessions')?.sessionConfig).toEqual({});
    persisted = JSON.parse(pg.registryRows.get('ha-sessions')!.entryJson) as PluginRegistryEntry;
    expect(persisted.sessionConfig).toBeUndefined();

    // Cross-replica activeSessions delta from implicit wildcard (undefined):
    // Replica A retires '*' for sess-A; Replica B (without reloading) retires '*' for sess-B -> BOTH survive.
    await loaderA.updatePluginSessionsDurable('ha-sessions', { add: ['sess-A'], retireWildcard: true });
    await loaderB.updatePluginSessionsDurable('ha-sessions', { add: ['sess-B'], retireWildcard: true });
    expect(loaderB.getPlugin('ha-sessions')?.activeSessions).toEqual(['sess-A', 'sess-B']);

    // Replica A removes sess-A while Replica B adds sess-C -> ['sess-B', 'sess-C'].
    await loaderA.updatePluginSessionsDurable('ha-sessions', { remove: ['sess-A'], retireWildcard: true });
    await loaderB.updatePluginSessionsDurable('ha-sessions', { add: ['sess-C'], retireWildcard: true });
    expect(loaderB.getPlugin('ha-sessions')?.activeSessions).toEqual(['sess-B', 'sess-C']);

    await loaderA.onModuleDestroy();
    await loaderB.onModuleDestroy();
    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('awaits durable Postgres persistence on installPackage and updatePackage and rolls back on DB failure', async () => {
    const { pg, storage, loader } = createHarness();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;
    const service = new PluginsService(loader, cfg);
    await storage.onModuleInit();

    const makeZip = (id: string, version: string) => {
      const z = new AdmZip();
      z.addFile(
        'manifest.json',
        Buffer.from(JSON.stringify({ id, name: `Plugin ${id}`, version, type: 'extension', main: 'index.js' })),
      );
      z.addFile('index.js', Buffer.from('module.exports = class {};'));
      return z.toBuffer();
    };

    // (1) DB write failure during installPackage throws 500, unloads plugin, removes files, and leaves no registry entry.
    pg.failNextRegistry(new Error('pg install write failed'));
    await expect(service.installPackage({ buffer: makeZip('pg-fail-inst', '1.0.0') })).rejects.toThrow(
      InternalServerErrorException,
    );
    expect(loader.getPlugin('pg-fail-inst')).toBeUndefined();
    expect(storage.getPluginEntry('pg-fail-inst')).toBeUndefined();
    expect(pg.registryRows.has('pg-fail-inst')).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'pg-fail-inst'))).toBe(false);

    // (2) Successful installPackage has committed the row to Postgres BEFORE returning (without extra flush).
    const dto = await service.installPackage({ buffer: makeZip('pg-ok-inst', '1.0.0') });
    expect(dto.id).toBe('pg-ok-inst');
    expect(pg.registryRows.has('pg-ok-inst')).toBe(true);
    expect((JSON.parse(pg.registryRows.get('pg-ok-inst')!.entryJson) as PluginRegistryEntry).version).toBe('1.0.0');

    // (3) DB write failure during updatePackage throws 500 and rolls back disk, runtime, and registry to v1.0.0.
    pg.failNextRegistry(new Error('pg update write failed'));
    await expect(service.updatePackage('pg-ok-inst', makeZip('pg-ok-inst', '2.0.0'))).rejects.toThrow(
      InternalServerErrorException,
    );
    expect(loader.getPlugin('pg-ok-inst')?.manifest.version).toBe('1.0.0');
    const diskManifest = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'plugins', 'pg-ok-inst', 'manifest.json'), 'utf8'),
    ) as { version: string };
    expect(diskManifest.version).toBe('1.0.0');
    expect((JSON.parse(pg.registryRows.get('pg-ok-inst')!.entryJson) as PluginRegistryEntry).version).toBe('1.0.0');

    // (4) Successful updatePackage commits v2.0.0 durably before returning.
    const updated = await service.updatePackage('pg-ok-inst', makeZip('pg-ok-inst', '2.0.0'));
    expect(updated.version).toBe('2.0.0');
    expect((JSON.parse(pg.registryRows.get('pg-ok-inst')!.entryJson) as PluginRegistryEntry).version).toBe('2.0.0');

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('retries boot restore once when a remote config fix arrives while the failing boot enable is in flight', async () => {
    const { pg, cache, storage, loader } = createHarness();
    const writePackage = (id: string) => {
      const dir = path.join(dataDir, 'plugins', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'manifest.json'),
        JSON.stringify({ id, name: id, version: '1.0.0', type: PluginType.EXTENSION, main: 'index.js' }),
      );
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');
    };

    writePackage('boot-fix');
    writePackage('boot-still-bad');

    pg.registryRows.set('boot-fix', {
      pluginId: 'boot-fix',
      entryJson: JSON.stringify(makeEntry('boot-fix', { enabledByOperator: true, config: { token: 'stale' } })),
      updatedAt: new Date(),
    });
    pg.registryRows.set('boot-still-bad', {
      pluginId: 'boot-still-bad',
      entryJson: JSON.stringify(makeEntry('boot-still-bad', { enabledByOperator: true, config: { token: 'bad1' } })),
      updatedAt: new Date(),
    });

    await storage.onModuleInit();
    await loader.onModuleInit();
    await storage.flushRegistryWrites();

    const emitRemoteConfig = async (id: string, token: string) => {
      pg.registryRows.set(id, {
        pluginId: id,
        entryJson: JSON.stringify(makeEntry(id, { enabledByOperator: true, config: { token } })),
        updatedAt: new Date(),
      });
      cache.emitMessage(PLUGIN_REGISTRY_INVALIDATION_CHANNEL, JSON.stringify({ origin: 'peer-1', pluginId: id }));
      await storage.flushRegistryWrites();
      await new Promise(resolve => setImmediate(resolve));
    };

    const attempts: Array<{ id: string; token: unknown }> = [];
    jest.spyOn(loader, 'enablePlugin').mockImplementation(async (id: string) => {
      const p = loader.getPlugin(id)!;
      const seenToken = p.config?.token;
      attempts.push({ id, token: seenToken });
      if (id === 'boot-fix' && seenToken === 'stale') {
        // Remote peer fixes the config while the stale-config boot enable is still in flight.
        await emitRemoteConfig('boot-fix', 'fixed');
        p.status = PluginStatus.ERROR;
        throw new Error('stale token rejected');
      }
      if (id === 'boot-still-bad') {
        if (seenToken === 'bad1') {
          await emitRemoteConfig('boot-still-bad', 'bad2');
        }
        p.status = PluginStatus.ERROR;
        throw new Error('still rejected');
      }
      p.status = PluginStatus.ENABLED;
    });

    await loader.onApplicationBootstrap();
    await new Promise(resolve => setImmediate(resolve));

    expect(loader.getPlugin('boot-fix')?.status).toBe(PluginStatus.ENABLED);
    expect(loader.getPlugin('boot-fix')?.config).toEqual({ token: 'fixed' });
    expect(attempts.filter(a => a.id === 'boot-fix')).toEqual([
      { id: 'boot-fix', token: 'stale' },
      { id: 'boot-fix', token: 'fixed' },
    ]);

    // A plugin whose retry also fails with no further config update stops after one retry.
    expect(loader.getPlugin('boot-still-bad')?.status).toBe(PluginStatus.ERROR);
    expect(attempts.filter(a => a.id === 'boot-still-bad')).toEqual([
      { id: 'boot-still-bad', token: 'bad1' },
      { id: 'boot-still-bad', token: 'bad2' },
    ]);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('does not persist ERROR status to shared Postgres when a local sandbox worker crashes or hangs', async () => {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;
    const storage = new PluginStorageService(cfg, pg.dataSource, cache.cacheService);
    await storage.onModuleInit();

    let capturedOnExit: ((code: number, intentional: boolean, reason?: string) => void) | undefined;
    let capturedOnUnresponsive: (() => void) | undefined;

    class CapturingSandboxLoader extends PluginLoaderService {
      protected createSandboxHost(
        _capDispatcher?: unknown,
        _onHookSubscribe?: unknown,
        _onWebhookSubscribe?: unknown,
        _onLog?: unknown,
        _runWithHookGuard?: unknown,
        _onSearchProviderRegister?: unknown,
        onWorkerExit?: (code: number, intentional: boolean, reason?: string) => void,
        onUnresponsive?: () => void,
      ): PluginWorkerHost {
        capturedOnExit = onWorkerExit;
        capturedOnUnresponsive = onUnresponsive;
        return {
          load: jest.fn(() => Promise.resolve()),
          runLifecycle: jest.fn(() => Promise.resolve()),
          sendConfigChange: jest.fn(),
          terminate: jest.fn(() => Promise.resolve()),
        } as unknown as PluginWorkerHost;
      }
    }

    const loader = new CapturingSandboxLoader(cfg, new HookManager(), storage, {} as unknown as ModuleRef);
    const dir = path.join(dataDir, 'plugins', 'pg-worker-crash');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'pg-worker-crash',
        name: 'PG Worker Crash',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    loader.loadPlugin(dir);
    await storage.flushRegistryWrites();
    await loader.enablePlugin('pg-worker-crash');
    await storage.flushRegistryWrites();
    expect(loader.getPlugin('pg-worker-crash')?.status).toBe(PluginStatus.ENABLED);

    const setStatusSpy = jest.spyOn(storage, 'setPluginStatus');
    cache.published.length = 0;

    // Trigger unexpected worker exit on this replica.
    capturedOnExit!(1, false, 'OOM');
    await storage.flushRegistryWrites();

    expect(loader.getPlugin('pg-worker-crash')?.status).toBe(PluginStatus.ERROR);
    expect(loader.getPlugin('pg-worker-crash')?.error).toMatch(/OOM/);
    expect(setStatusSpy).not.toHaveBeenCalled();
    expect(cache.published).toEqual([]);
    expect((JSON.parse(pg.registryRows.get('pg-worker-crash')!.entryJson) as PluginRegistryEntry).status).toBe(
      PluginStatus.ENABLED,
    );

    // Re-enable and trigger unresponsive worker liveness failure.
    await loader.enablePlugin('pg-worker-crash', { persistStatus: false });
    cache.published.length = 0;
    capturedOnUnresponsive!();
    await storage.flushRegistryWrites();

    expect(loader.getPlugin('pg-worker-crash')?.status).toBe(PluginStatus.ERROR);
    expect(setStatusSpy).not.toHaveBeenCalled();
    expect(cache.published).toEqual([]);
    expect((JSON.parse(pg.registryRows.get('pg-worker-crash')!.entryJson) as PluginRegistryEntry).status).toBe(
      PluginStatus.ENABLED,
    );

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('deletes a plugin row from Postgres even when the local replica cache has not loaded it yet', async () => {
    const pg = createFakePostgresMainDataSource();
    const cacheB = createFakeCacheService();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;

    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource, cacheB.cacheService);
    await storageA.onModuleInit();
    await storageB.onModuleInit();

    // Replica A writes two plugins to Postgres while Replica B's local cache never receives the pub/sub invalidation.
    storageA.setPluginEntry(makeEntry('cold-durable'));
    storageA.setPluginEntry(makeEntry('cold-best-effort'));
    await storageA.flushRegistryWrites();
    expect(storageB.getPluginEntry('cold-durable')).toBeUndefined();
    expect(storageB.getPluginEntry('cold-best-effort')).toBeUndefined();

    cacheB.published.length = 0;
    await storageB.deletePluginEntryDurable('cold-durable');
    expect(pg.registryRows.has('cold-durable')).toBe(false);
    expect(
      cacheB.published.some(p => (JSON.parse(p.payload) as { pluginId?: string }).pluginId === 'cold-durable'),
    ).toBe(true);

    cacheB.published.length = 0;
    storageB.deletePluginEntry('cold-best-effort');
    await storageB.flushRegistryWrites();
    expect(pg.registryRows.has('cold-best-effort')).toBe(false);
    expect(
      cacheB.published.some(p => (JSON.parse(p.payload) as { pluginId?: string }).pluginId === 'cold-best-effort'),
    ).toBe(true);

    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('skips queued best-effort Postgres set/delete operations after onModuleDestroy', async () => {
    const pg = createFakePostgresMainDataSource();
    const cache = createFakeCacheService();
    const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;

    const storage = new PluginStorageService(cfg, pg.dataSource, cache.cacheService);
    await storage.onModuleInit();

    storage.setPluginEntry(makeEntry('after-destroy-delete'));
    await storage.flushRegistryWrites();
    expect(pg.registryRows.has('after-destroy-delete')).toBe(true);

    let releaseBlock!: () => void;
    const block = new Promise<void>(resolve => {
      releaseBlock = resolve;
    });
    const origQuery = pg.dataSource.query.bind(pg.dataSource);
    let blockedOnce = false;
    pg.dataSource.query = (async (sql: string, params?: unknown[]) => {
      if (!blockedOnce && sql.includes('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"')) {
        blockedOnce = true;
        await block;
      }
      return origQuery(sql, params);
    }) as typeof pg.dataSource.query;

    const reload = storage.reloadRegistryFromDb();
    storage.setPluginEntry(makeEntry('after-destroy-set'));
    storage.deletePluginEntry('after-destroy-delete');
    storage.onModuleDestroy();
    cache.published.length = 0;

    releaseBlock();
    await reload;
    await storage.flushRegistryWrites();

    expect(pg.registryRows.has('after-destroy-set')).toBe(false);
    expect(pg.registryRows.has('after-destroy-delete')).toBe(true);
    expect(cache.published).toEqual([]);
  });

  it('converges dropped Redis publishes via periodic fallback resync without notifying unchanged entries, and clears timer on destroy', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const warnSpy = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const pg = createFakePostgresMainDataSource();
      const cacheA = createFakeCacheService();
      const cacheB = createFakeCacheService();
      const cfg = { get: (key: string) => (key === 'dataDir' ? dataDir : undefined) } as unknown as ConfigService;

      pg.registryRows.set('stable-plugin', {
        pluginId: 'stable-plugin',
        entryJson: JSON.stringify(makeEntry('stable-plugin', { config: { token: 'same' } })),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      pg.registryRows.set('rotated-plugin', {
        pluginId: 'rotated-plugin',
        entryJson: JSON.stringify(makeEntry('rotated-plugin', { config: { token: 'old-secret' } })),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      const storageA = new PluginStorageService(cfg, pg.dataSource, cacheA.cacheService);
      const storageB = new PluginStorageService(cfg, pg.dataSource, cacheB.cacheService);
      await storageA.onModuleInit();
      await storageB.onModuleInit();

      const notifiedB: Array<string | undefined> = [];
      storageB.onRemoteRegistryChange(id => notifiedB.push(id));

      // Simulate dropped Redis publishes on Replica A for both config rotation and enabledByOperator flip.
      (cacheA.cacheService.publish as jest.Mock).mockResolvedValueOnce(false);
      await storageA.setPluginConfigDurable('rotated-plugin', { token: 'rotated-secret' }, { mustPersist: true });
      await Promise.resolve();
      await Promise.resolve();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('publish'),
        expect.objectContaining({ pluginId: 'rotated-plugin', action: 'registry_invalidation_publish_failed' }),
      );
      expect(storageB.getPluginEntry('rotated-plugin')?.config).toEqual({ token: 'old-secret' });
      expect(storageB.getPluginEntry('rotated-plugin')?.enabledByOperator).toBeUndefined();
      expect(notifiedB).toEqual([]);

      // Also verify a rejected Redis publish logs a warning without throwing, and flip enabledByOperator silently.
      warnSpy.mockClear();
      (cacheA.cacheService.publish as jest.Mock).mockRejectedValueOnce(new Error('redis down'));
      await storageA.setPluginConfigDurable('rotated-plugin', { token: 'rotated-secret-2' }, { mustPersist: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('redis down'),
        expect.objectContaining({ pluginId: 'rotated-plugin', action: 'registry_invalidation_publish_failed' }),
      );
      (cacheA.cacheService.publish as jest.Mock).mockResolvedValueOnce(false);
      await storageA.setPluginEnabledByOperatorDurable('rotated-plugin', true);

      // Tick the periodic fallback resync timer (15s): peer B converges config + enabledByOperator and notifies ONLY rotated-plugin.
      await jest.advanceTimersByTimeAsync(15_000);
      await storageB.flushRegistryWrites();

      expect(storageB.getPluginEntry('rotated-plugin')?.config).toEqual({ token: 'rotated-secret-2' });
      expect(storageB.getPluginEntry('rotated-plugin')?.enabledByOperator).toBe(true);
      expect(notifiedB).toEqual(['rotated-plugin']);

      // Another tick with no changes must NOT fire spurious notifications.
      notifiedB.length = 0;
      await jest.advanceTimersByTimeAsync(15_000);
      await storageB.flushRegistryWrites();
      expect(notifiedB).toEqual([]);

      // Version change notifies only the updated plugin.
      pg.registryRows.set('stable-plugin', {
        pluginId: 'stable-plugin',
        entryJson: JSON.stringify(makeEntry('stable-plugin', { version: '2.0.0', config: { token: 'same' } })),
        updatedAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      await jest.advanceTimersByTimeAsync(15_000);
      await storageB.flushRegistryWrites();
      expect(notifiedB).toEqual(['stable-plugin']);

      // Remote removal also converges and notifies only the removed plugin.
      notifiedB.length = 0;
      pg.registryRows.delete('rotated-plugin');
      await jest.advanceTimersByTimeAsync(15_000);
      await storageB.flushRegistryWrites();
      expect(storageB.getPluginEntry('rotated-plugin')).toBeUndefined();
      expect(notifiedB).toEqual(['rotated-plugin']);

      // After onModuleDestroy, the timer is cleared and advancing time runs no further DB queries.
      storageA.onModuleDestroy();
      storageB.onModuleDestroy();
      const queriesAfterDestroy = pg.query.mock.calls.length;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(pg.query.mock.calls.length).toBe(queriesAfterDestroy);
    } finally {
      warnSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('serializes cross-replica wildcard config projections with FOR UPDATE so peers neither clobber disjoint keys nor retract newer peer values', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const dir = path.join(dataDir, 'plugins', 'wc-ha');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'wc-ha',
        name: 'Wildcard HA',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    pg.registryRows.set('wc-ha', {
      pluginId: 'wc-ha',
      entryJson: JSON.stringify(makeEntry('wc-ha', { config: { apiToken: 'OLD', shared: 'keep' } })),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    // Two replicas sharing Postgres with no Redis pub/sub delivery between them (stale local cache on B).
    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    const loaderA = new PluginLoaderService(cfg, new HookManager(), storageA, {} as unknown as ModuleRef);
    const loaderB = new PluginLoaderService(cfg, new HookManager(), storageB, {} as unknown as ModuleRef);
    await loaderA.onModuleInit();
    await loaderB.onModuleInit();
    await storageA.flushRegistryWrites();
    await storageB.flushRegistryWrites();

    const instancesDouble = {
      list: jest.fn().mockResolvedValue([]),
      releaseLeftTakeovers: jest.fn().mockResolvedValue(undefined),
    } as unknown as PluginInstanceService;
    const auditDouble = { logWarn: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const sessionsDouble = {} as unknown as Repository<Session>;

    const scopeA = new ScopeBindingService(instancesDouble, loaderA, auditDouble, sessionsDouble);
    const scopeB = new ScopeBindingService(instancesDouble, loaderB, auditDouble, sessionsDouble);

    // Replica A projects keyA and updates apiToken to PEER-NEW.
    await scopeA.applyScopeBinding('wc-ha', '*', { keyA: 'val-a', apiToken: 'PEER-NEW' }, true);

    // Replica B still has stale local cache { apiToken: 'OLD', shared: 'keep' }.
    // Replica B projects keyB and attempts to retract its old apiToken ('OLD').
    await scopeB.applyScopeBinding('wc-ha', '*', { keyB: 'val-b' }, true, {
      previousConfig: { apiToken: 'OLD' },
    });

    const persisted = JSON.parse(pg.registryRows.get('wc-ha')!.entryJson) as PluginRegistryEntry;
    expect(persisted.config).toEqual({
      shared: 'keep',
      keyA: 'val-a',
      keyB: 'val-b',
      apiToken: 'PEER-NEW',
    });
    expect(loaderB.getPlugin('wc-ha')?.config).toEqual(persisted.config);

    // Verify SELECT ... FOR UPDATE was used to serialize config updates in PostgreSQL.
    const forUpdateQueries = pg.query.mock.calls.filter(([sql]) =>
      String(sql).includes('FROM "plugin_registry" WHERE "pluginId" = $1 FOR UPDATE'),
    );
    expect(forUpdateQueries.length).toBeGreaterThanOrEqual(2);

    await loaderA.onModuleDestroy();
    await loaderB.onModuleDestroy();
    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('runs sanitizeForBaseRedirect before committing when a stale replica triggers a base-host redirect against live PostgreSQL config', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const dir = path.join(dataDir, 'plugins', 'redirect-stale');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'redirect-stale',
        name: 'Redirect Stale',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: ['net:fetch'],
        net: { allow: [], allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object',
          properties: {
            baseUrl: { type: 'string', title: 'Base URL' },
            apiKey: { type: 'string', title: 'API Key', secret: true },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    pg.registryRows.set('redirect-stale', {
      pluginId: 'redirect-stale',
      entryJson: JSON.stringify(
        makeEntry('redirect-stale', {
          config: { baseUrl: 'https://host-a.example', apiKey: 'SECRET-A' },
        }),
      ),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const sanitizeOrder: string[] = [];
    const sanitizeForBaseRedirect = jest.fn(
      (_pluginId: string, prev: Record<string, unknown>, next: Record<string, unknown>) => {
        sanitizeOrder.push(`sanitize:${String(prev.baseUrl)}->${String(next.baseUrl)}`);
        return Promise.resolve();
      },
    );
    const makeModuleRef = () =>
      ({
        get: (token: unknown) => (token === PLUGIN_INSTANCE_PORT ? { sanitizeForBaseRedirect } : undefined),
      }) as unknown as ModuleRef;

    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    const loaderA = new PluginLoaderService(cfg, new HookManager(), storageA, makeModuleRef());
    const loaderB = new PluginLoaderService(cfg, new HookManager(), storageB, makeModuleRef());
    await loaderA.onModuleInit();
    await loaderB.onModuleInit();
    await storageA.flushRegistryWrites();
    await storageB.flushRegistryWrites();

    // Replica A redirects baseUrl to host-b while Replica B keeps stale local host-a.
    await updatePluginConfigDurable(
      loaderA.getPlugin('redirect-stale')!,
      { baseUrl: 'https://host-b.example', apiKey: 'SECRET-B' },
      { mustPersist: true },
    );
    sanitizeForBaseRedirect.mockClear();
    sanitizeOrder.length = 0;

    // Intercept UPDATE to prove sanitizeForBaseRedirect runs BEFORE the UPDATE commits.
    const baseQuery = pg.query.getMockImplementation()!;
    pg.query.mockImplementation((sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE "plugin_registry"')) {
        sanitizeOrder.push('update');
      }
      return baseQuery(sql, params);
    });

    // If sanitizeForBaseRedirect fails, PostgreSQL must remain untouched at host-b.
    sanitizeForBaseRedirect.mockRejectedValueOnce(new Error('data db busy'));
    await expect(
      updatePluginConfigDurable(
        loaderB.getPlugin('redirect-stale')!,
        { baseUrl: 'https://host-a.example' },
        { mustPersist: true },
      ),
    ).rejects.toThrow(PluginInstanceSanitizationError);
    expect((JSON.parse(pg.registryRows.get('redirect-stale')!.entryJson) as PluginRegistryEntry).config.baseUrl).toBe(
      'https://host-b.example',
    );
    expect(sanitizeOrder).toEqual([]);

    // Once sanitizeForBaseRedirect succeeds, it runs BEFORE the UPDATE and commits host-a cleanly.
    await updatePluginConfigDurable(
      loaderB.getPlugin('redirect-stale')!,
      { baseUrl: 'https://host-a.example' },
      { mustPersist: true },
    );
    expect(sanitizeForBaseRedirect).toHaveBeenCalledTimes(2);
    expect(sanitizeOrder).toEqual(['sanitize:https://host-b.example->https://host-a.example', 'update']);
    expect((JSON.parse(pg.registryRows.get('redirect-stale')!.entryJson) as PluginRegistryEntry).config.baseUrl).toBe(
      'https://host-a.example',
    );

    await loaderA.onModuleDestroy();
    await loaderB.onModuleDestroy();
    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('does not trigger phantom sanitizeForBaseRedirect on PostgreSQL when a stale replica submits a non-redirecting update matching live PG host', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const dir = path.join(dataDir, 'plugins', 'no-phantom-redirect');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'no-phantom-redirect',
        name: 'No Phantom Redirect',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: ['net:fetch'],
        net: { allow: [], allowConfigHosts: ['baseUrl'] },
        configSchema: {
          type: 'object',
          properties: {
            baseUrl: { type: 'string', title: 'Base URL' },
            retries: { type: 'number', title: 'Retries' },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    pg.registryRows.set('no-phantom-redirect', {
      pluginId: 'no-phantom-redirect',
      entryJson: JSON.stringify(
        makeEntry('no-phantom-redirect', {
          config: { baseUrl: 'https://host-a.example', retries: 1 },
        }),
      ),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const sanitizeForBaseRedirect = jest.fn(() => Promise.resolve());
    const makeModuleRef = () =>
      ({
        get: (token: unknown) => (token === PLUGIN_INSTANCE_PORT ? { sanitizeForBaseRedirect } : undefined),
      }) as unknown as ModuleRef;

    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    const loaderA = new PluginLoaderService(cfg, new HookManager(), storageA, makeModuleRef());
    const loaderB = new PluginLoaderService(cfg, new HookManager(), storageB, makeModuleRef());
    await loaderA.onModuleInit();
    await loaderB.onModuleInit();
    await storageA.flushRegistryWrites();
    await storageB.flushRegistryWrites();

    // Replica A already redirected PostgreSQL to host-b; Replica B still caches host-a locally.
    await updatePluginConfigDurable(
      loaderA.getPlugin('no-phantom-redirect')!,
      { baseUrl: 'https://host-b.example', retries: 1 },
      { mustPersist: true },
    );
    sanitizeForBaseRedirect.mockClear();

    // Replica B submits a non-redirecting update with host-b (matches live PG): must NOT call sanitizeForBaseRedirect.
    await updatePluginConfigDurable(
      loaderB.getPlugin('no-phantom-redirect')!,
      { baseUrl: 'https://host-b.example', retries: 3 },
      { mustPersist: true },
    );
    expect(sanitizeForBaseRedirect).not.toHaveBeenCalled();
    const persisted = JSON.parse(pg.registryRows.get('no-phantom-redirect')!.entryJson) as PluginRegistryEntry;
    expect(persisted.config).toEqual({ baseUrl: 'https://host-b.example', retries: 3 });
    expect(loaderB.getPlugin('no-phantom-redirect')?.config).toEqual({ baseUrl: 'https://host-b.example', retries: 3 });

    await loaderA.onModuleDestroy();
    await loaderB.onModuleDestroy();
    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('preserves a rotated or cleared PostgreSQL secret when a stale replica submits a redacted PluginsService.updateConfig PUT', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const dir = path.join(dataDir, 'plugins', 'secret-stale');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'secret-stale',
        name: 'Secret Stale',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
        configSchema: {
          type: 'object',
          properties: {
            apiKey: { type: 'string', title: 'API Key', secret: true },
            retries: { type: 'number', title: 'Retries' },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = class {};');

    pg.registryRows.set('secret-stale', {
      pluginId: 'secret-stale',
      entryJson: JSON.stringify(
        makeEntry('secret-stale', {
          config: { apiKey: 'OLD-SECRET', retries: 1 },
        }),
      ),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    const loaderA = new PluginLoaderService(cfg, new HookManager(), storageA, {} as unknown as ModuleRef);
    const loaderB = new PluginLoaderService(cfg, new HookManager(), storageB, {} as unknown as ModuleRef);
    await loaderA.onModuleInit();
    await loaderB.onModuleInit();
    await storageA.flushRegistryWrites();
    await storageB.flushRegistryWrites();

    const serviceA = new PluginsService(loaderA, cfg);
    const serviceB = new PluginsService(loaderB, cfg);

    // Case 1: Replica A rotates apiKey; stale Replica B sends a redacted PUT changing retries.
    await serviceA.updateConfig('secret-stale', { apiKey: 'ROTATED-SECRET', retries: 1 });
    await serviceB.updateConfig('secret-stale', { apiKey: '***', retries: 5 });

    const afterRotate = JSON.parse(pg.registryRows.get('secret-stale')!.entryJson) as PluginRegistryEntry;
    expect(afterRotate.config).toEqual({ apiKey: 'ROTATED-SECRET', retries: 5 });
    expect(loaderB.getPlugin('secret-stale')?.config).toEqual({ apiKey: 'ROTATED-SECRET', retries: 5 });

    // Case 2: Replica A clears apiKey (null clears a secret); stale Replica B (still cached as ROTATED-SECRET) sends a redacted PUT.
    await serviceA.updateConfig('secret-stale', { apiKey: null, retries: 5 });
    await serviceB.updateConfig('secret-stale', { apiKey: '***', retries: 9 });

    const afterClear = JSON.parse(pg.registryRows.get('secret-stale')!.entryJson) as PluginRegistryEntry;
    expect(afterClear.config.apiKey).toBeNull();
    expect(afterClear.config.retries).toBe(9);
    expect(loaderB.getPlugin('secret-stale')?.config.apiKey).toBeNull();

    await loaderA.onModuleDestroy();
    await loaderB.onModuleDestroy();
    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('propagates builtInBase on PostgreSQL so null-revert strips secrets and explicit apiKey null deletes secrets', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const manifest = {
      id: 'builtin-host-secret',
      name: 'Built-in Host Secret',
      version: '1.0.0',
      type: PluginType.EXTENSION,
      main: 'index.js',
      permissions: [],
      sessionScoped: true,
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object' as const,
        properties: {
          baseUrl: { type: 'string' as const, title: 'Base URL' },
          apiKey: { type: 'string' as const, title: 'API Key', secret: true },
        },
      },
    };

    const storage = new PluginStorageService(cfg, pg.dataSource);
    const loader = new PluginLoaderService(cfg, new HookManager(), storage, {} as unknown as ModuleRef);
    await storage.onModuleInit();
    loader.registerBuiltInPlugin(manifest, {}, { baseUrl: 'https://env.example' });
    await storage.flushRegistryWrites();

    const service = new PluginsService(loader, cfg);

    // Part 1: save custom host + secret, then revert baseUrl to built-in default via null while echoing '***'.
    await service.updateConfig('builtin-host-secret', {
      baseUrl: 'https://custom.example',
      apiKey: 'CUSTOM-SECRET',
    });
    expect(loader.getPlugin('builtin-host-secret')?.config).toEqual({
      baseUrl: 'https://custom.example',
      apiKey: 'CUSTOM-SECRET',
    });

    await service.updateConfig('builtin-host-secret', {
      baseUrl: null,
      apiKey: '***',
    });
    const afterRevert = JSON.parse(pg.registryRows.get('builtin-host-secret')!.entryJson) as PluginRegistryEntry;
    expect(afterRevert.config).toEqual({});
    expect(loader.getPlugin('builtin-host-secret')?.config).toEqual({ baseUrl: 'https://env.example' });

    // Part 2: save secret inheriting built-in baseUrl, then explicitly clear it with apiKey: null while echoing baseUrl.
    await service.updateConfig('builtin-host-secret', { apiKey: 'ENV-HOST-SECRET' });
    expect(loader.getPlugin('builtin-host-secret')?.config).toEqual({
      baseUrl: 'https://env.example',
      apiKey: 'ENV-HOST-SECRET',
    });

    await service.updateConfig('builtin-host-secret', {
      baseUrl: 'https://env.example',
      apiKey: null,
    });
    const afterExplicitClear = JSON.parse(pg.registryRows.get('builtin-host-secret')!.entryJson) as PluginRegistryEntry;
    expect(afterExplicitClear.config.apiKey).toBeUndefined();
    expect(loader.getPlugin('builtin-host-secret')?.config.apiKey).toBeUndefined();

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('does not resurrect stripped per-session secrets when a stale replica saves session config after a cross-replica base host redirect', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const manifest = {
      id: 'ha-sess-redirect',
      name: 'HA Session Redirect',
      version: '1.0.0',
      type: PluginType.EXTENSION,
      main: 'index.js',
      permissions: [],
      sessionScoped: true,
      net: { allowConfigHosts: ['baseUrl'] },
      configSchema: {
        type: 'object' as const,
        properties: {
          baseUrl: { type: 'string' as const, title: 'Base URL' },
          apiKey: { type: 'string' as const, title: 'API Key', secret: true },
          model: { type: 'string' as const, title: 'Model' },
        },
      },
    };

    const storageA = new PluginStorageService(cfg, pg.dataSource);
    const storageB = new PluginStorageService(cfg, pg.dataSource);
    const loaderA = new PluginLoaderService(cfg, new HookManager(), storageA, {} as unknown as ModuleRef);
    const loaderB = new PluginLoaderService(cfg, new HookManager(), storageB, {} as unknown as ModuleRef);

    await storageA.onModuleInit();
    loaderA.registerBuiltInPlugin(manifest, {});
    await storageA.flushRegistryWrites();

    const serviceA = new PluginsService(loaderA, cfg);
    const serviceB = new PluginsService(loaderB, cfg);

    await serviceA.updateConfig('ha-sess-redirect', { baseUrl: 'https://host-a.example' });
    await serviceA.updateSessionConfig('ha-sess-redirect', 'sess-1', { apiKey: 'SESS-SECRET', model: 'v1' });

    // Replica B boots and sees host-a + sess-1 secret.
    await storageB.onModuleInit();
    loaderB.registerBuiltInPlugin(manifest, {});
    await storageB.flushRegistryWrites();
    expect(loaderB.getPlugin('ha-sess-redirect')?.sessionConfig).toEqual({
      'sess-1': { apiKey: 'SESS-SECRET', model: 'v1' },
    });

    // Replica A redirects base host to host-b (stripping inherited sess-1 secret in PostgreSQL).
    await serviceA.updateConfig('ha-sess-redirect', { baseUrl: 'https://host-b.example' });
    const afterRedirect = JSON.parse(pg.registryRows.get('ha-sess-redirect')!.entryJson) as PluginRegistryEntry;
    expect(afterRedirect.sessionConfig).toEqual({ 'sess-1': { model: 'v1' } });

    // Stale Replica B (without reloading) saves sess-1 with masked apiKey: '***' and updated model: 'v2'.
    await serviceB.updateSessionConfig('ha-sess-redirect', 'sess-1', { apiKey: '***', model: 'v2' });

    const persisted = JSON.parse(pg.registryRows.get('ha-sess-redirect')!.entryJson) as PluginRegistryEntry;
    expect(persisted.config).toEqual({ baseUrl: 'https://host-b.example' });
    expect(persisted.sessionConfig).toEqual({ 'sess-1': { model: 'v2' } });
    expect(loaderB.getPlugin('ha-sess-redirect')?.config).toEqual({ baseUrl: 'https://host-b.example' });
    expect(loaderB.getPlugin('ha-sess-redirect')?.sessionConfig).toEqual({ 'sess-1': { model: 'v2' } });

    await loaderA.onModuleDestroy();
    await loaderB.onModuleDestroy();
    storageA.onModuleDestroy();
    storageB.onModuleDestroy();
  });

  it('imports a legacy registry.json entry with malformed updatedAt and continues importing subsequent entries', async () => {
    const pg = createFakePostgresMainDataSource();
    const baseQuery = pg.dataSource.query.bind(pg.dataSource);
    pg.dataSource.query = jest.fn((sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO "plugin_registry"') && params) {
        const updatedAt = params[2];
        if (!(updatedAt instanceof Date) || Number.isNaN(updatedAt.getTime())) {
          return Promise.reject(new Error('invalid input syntax for type timestamp'));
        }
      }
      return baseQuery(sql, params);
    }) as DataSource['query'];

    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const registryPath = path.join(dataDir, 'plugins', 'registry.json');
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(
      registryPath,
      JSON.stringify([
        { ...makeEntry('malformed-date'), updatedAt: 'not-a-valid-date' },
        { ...makeEntry('after-malformed'), updatedAt: '2026-01-02T00:00:00.000Z' },
      ]),
    );

    const storage = new PluginStorageService(cfg, pg.dataSource);
    await storage.onModuleInit();

    expect(pg.registryRows.has('malformed-date')).toBe(true);
    expect(pg.registryRows.has('after-malformed')).toBe(true);
    const first = storage.getPluginEntry('malformed-date');
    const second = storage.getPluginEntry('after-malformed');
    expect(first).toBeDefined();
    expect(first?.updatedAt instanceof Date && !Number.isNaN(first.updatedAt.getTime())).toBe(true);
    expect(second).toBeDefined();
    expect(second?.updatedAt).toEqual(new Date('2026-01-02T00:00:00.000Z'));

    storage.onModuleDestroy();
  });

  it('rethrows callback errors verbatim from patchPluginConfigDurable and patchPluginSessionConfigEntryDurable without logging or re-running fallback', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    pg.registryRows.set('cb-err', {
      pluginId: 'cb-err',
      entryJson: JSON.stringify(
        makeEntry('cb-err', {
          config: { baseUrl: 'https://a.example', apiKey: 'SECRET' },
          sessionConfig: { 'sess-1': { apiKey: 'SESS-SECRET' } },
        }),
      ),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const storage = new PluginStorageService(cfg, pg.dataSource);
    await storage.onModuleInit();

    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    try {
      for (const mustPersist of [true, false]) {
        const configErr = new BadRequestException('Invalid secret field');
        const configCb = jest.fn(() => {
          throw configErr;
        });
        await expect(storage.patchPluginConfigDurable('cb-err', configCb, { mustPersist })).rejects.toBe(configErr);
        expect(configCb).toHaveBeenCalledTimes(1);

        const sessionErr = new BadRequestException('Invalid session secret field');
        const sessionCb = jest.fn(() => {
          throw sessionErr;
        });
        await expect(
          storage.patchPluginSessionConfigEntryDurable('cb-err', 'sess-1', sessionCb, { mustPersist }),
        ).rejects.toBe(sessionErr);
        expect(sessionCb).toHaveBeenCalledTimes(1);
      }

      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ action: 'registry_save_failed' }),
      );
      expect(storage.getPluginEntry('cb-err')?.config).toEqual({ baseUrl: 'https://a.example', apiKey: 'SECRET' });
      expect(storage.getPluginEntry('cb-err')?.sessionConfig).toEqual({ 'sess-1': { apiKey: 'SESS-SECRET' } });
    } finally {
      errorSpy.mockRestore();
      storage.onModuleDestroy();
    }
  });

  it('does not wipe in-memory sessionConfig when setPluginSessionConfigDurable returns undefined without running the callback', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const manifest = {
      id: 'missing-row-guard',
      name: 'Missing Row Guard',
      version: '1.0.0',
      type: PluginType.EXTENSION,
      main: 'index.js',
      permissions: [],
      sessionScoped: true,
      configSchema: {
        type: 'object' as const,
        properties: {
          model: { type: 'string' as const, title: 'Model' },
        },
      },
    };

    const storage = new PluginStorageService(cfg, pg.dataSource);
    const loader = new PluginLoaderService(cfg, new HookManager(), storage, {} as unknown as ModuleRef);
    await storage.onModuleInit();
    loader.registerBuiltInPlugin(manifest, {});
    await storage.flushRegistryWrites();

    await loader.setPluginSessionConfigDurable('missing-row-guard', 'sess-1', { model: 'v1' }, { mustPersist: true });
    expect(loader.getPlugin('missing-row-guard')?.sessionConfig).toEqual({ 'sess-1': { model: 'v1' } });

    // Remove the row from PostgreSQL so best-effort patchPluginSessionConfigEntryDurable returns undefined without calling the callback.
    pg.registryRows.delete('missing-row-guard');
    await loader.setPluginSessionConfigDurable('missing-row-guard', 'sess-1', { model: 'v2' }, { mustPersist: false });

    expect(loader.getPlugin('missing-row-guard')?.sessionConfig).toEqual({ 'sess-1': { model: 'v1' } });

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });

  it('skips legacy registry.json entries containing NUL characters while importing valid entries into PostgreSQL', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const registryPath = path.join(dataDir, 'plugins', 'registry.json');
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(
      registryPath,
      JSON.stringify([
        makeEntry('nul-name', { name: 'Bad\u0000Plugin' }),
        makeEntry('nul-cfg', { config: { token: 'sec\u0000ret' } }),
        makeEntry('clean-after-nul', { name: 'Clean Plugin' }),
      ]),
    );

    const warnSpy = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    const storage = new PluginStorageService(cfg, pg.dataSource);
    try {
      await storage.onModuleInit();

      expect(pg.registryRows.has('nul-name')).toBe(false);
      expect(pg.registryRows.has('nul-cfg')).toBe(false);
      expect(pg.registryRows.has('clean-after-nul')).toBe(true);
      expect(storage.getPluginEntry('nul-name')).toBeUndefined();
      expect(storage.getPluginEntry('nul-cfg')).toBeUndefined();
      expect(storage.getPluginEntry('clean-after-nul')?.name).toBe('Clean Plugin');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('NUL'),
        expect.objectContaining({ action: 'registry_postgres_import_skipped_nul' }),
      );
    } finally {
      warnSpy.mockRestore();
      storage.onModuleDestroy();
    }
  });

  it('rejects ensurePluginEntryDurable when manifest or seeded config contains NUL characters without writing to PostgreSQL', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    const storage = new PluginStorageService(cfg, pg.dataSource);
    try {
      await storage.onModuleInit();

      await expect(
        storage.ensurePluginEntryDurable(
          { id: 'bad-manifest-nul', type: PluginType.EXTENSION, name: 'Bad\u0000Name', version: '1.0.0' },
          false,
          stored => stored,
        ),
      ).rejects.toBeInstanceOf(PluginRegistryWriteError);
      expect(pg.registryRows.has('bad-manifest-nul')).toBe(false);
      expect(storage.getPluginEntry('bad-manifest-nul')).toBeUndefined();

      await expect(
        storage.ensurePluginEntryDurable(
          { id: 'bad-seed-nul', type: PluginType.EXTENSION, name: 'Clean Name', version: '1.0.0' },
          false,
          () => ({ endpoint: 'https://a.example/\u0000' }),
        ),
      ).rejects.toBeInstanceOf(PluginRegistryWriteError);
      expect(pg.registryRows.has('bad-seed-nul')).toBe(false);
      expect(storage.getPluginEntry('bad-seed-nul')).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
      storage.onModuleDestroy();
    }
  });

  it('refuses setPluginEntry containing NUL characters on PostgreSQL before mutating in-memory registry', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    const storage = new PluginStorageService(cfg, pg.dataSource);
    try {
      await storage.onModuleInit();

      // Seed a valid entry first so we verify an existing clean entry is not overwritten either.
      storage.setPluginEntry(makeEntry('clean-existing', { name: 'Clean Existing', config: { token: 'ok' } }));
      await storage.flushRegistryWrites();
      const queriesBefore = pg.query.mock.calls.length;

      // Attempt to insert a brand-new NUL entry and overwrite the existing clean entry with NUL.
      storage.setPluginEntry(makeEntry('new-nul-entry', { name: 'Bad\u0000Name' }));
      storage.setPluginEntry(makeEntry('clean-existing', { config: { token: 'bad\u0000token' } }));
      await storage.flushRegistryWrites();

      expect(storage.getPluginEntry('new-nul-entry')).toBeUndefined();
      expect(pg.registryRows.has('new-nul-entry')).toBe(false);
      expect(storage.getPluginEntry('clean-existing')?.config).toEqual({ token: 'ok' });
      expect(pg.query.mock.calls.length).toBe(queriesBefore);
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to save plugin registry row to PostgreSQL',
        'Plugin registry entry must not contain NUL characters',
        expect.objectContaining({ action: 'registry_save_failed' }),
      );
    } finally {
      errorSpy.mockRestore();
      storage.onModuleDestroy();
    }
  });

  it('does not mutate in-memory registry on NUL rejection across best-effort PostgreSQL patch methods and rethrows when mustPersist is true', async () => {
    const pg = createFakePostgresMainDataSource();
    const cfg = {
      get: (key: string) =>
        key === 'dataDir' ? dataDir : key === 'plugins.dir' ? path.join(dataDir, 'plugins') : undefined,
    } as unknown as ConfigService;

    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    const storage = new PluginStorageService(cfg, pg.dataSource);
    try {
      await storage.onModuleInit();

      const initialConfig = { token: 'clean' };
      const initialSessions = ['sess-1'];
      const initialSessionConfig = { 'sess-1': { note: 'ok' } };
      storage.setPluginEntry(
        makeEntry('nul-patch-target', {
          name: 'NUL Patch Target',
          config: { ...initialConfig },
          activeSessions: [...initialSessions],
          sessionConfig: { 'sess-1': { ...initialSessionConfig['sess-1'] } },
        }),
      );
      await storage.flushRegistryWrites();

      // 1. enqueueBestEffortPostgresPatch (setPluginConfig without mustPersist)
      storage.setPluginConfig('nul-patch-target', { token: 'bad\u0000best-effort' });
      await storage.flushRegistryWrites();
      expect(storage.getPluginEntry('nul-patch-target')?.config).toEqual(initialConfig);

      // 2. commitEntryChangeDurable (setPluginConfigDurable)
      await storage.setPluginConfigDurable('nul-patch-target', { token: 'bad\u0000durable' }, { mustPersist: false });
      expect(storage.getPluginEntry('nul-patch-target')?.config).toEqual(initialConfig);
      await expect(
        storage.setPluginConfigDurable('nul-patch-target', { token: 'bad\u0000durable' }, { mustPersist: true }),
      ).rejects.toThrow(PluginRegistryWriteError);
      expect(storage.getPluginEntry('nul-patch-target')?.config).toEqual(initialConfig);

      // 3. patchPluginConfigDurable
      const patchRes = await storage.patchPluginConfigDurable(
        'nul-patch-target',
        () => ({ config: { token: 'bad\u0000patch' } }),
        { mustPersist: false },
      );
      expect(patchRes).toBeUndefined();
      expect(storage.getPluginEntry('nul-patch-target')?.config).toEqual(initialConfig);
      await expect(
        storage.patchPluginConfigDurable('nul-patch-target', () => ({ config: { token: 'bad\u0000patch' } }), {
          mustPersist: true,
        }),
      ).rejects.toThrow(PluginRegistryWriteError);
      expect(storage.getPluginEntry('nul-patch-target')?.config).toEqual(initialConfig);

      // 4. updatePluginSessionsDurable
      const sessionsRes = await storage.updatePluginSessionsDurable(
        'nul-patch-target',
        { add: ['sess\u0000bad'] },
        { mustPersist: false },
      );
      expect(sessionsRes).toBeUndefined();
      expect(storage.getPluginEntry('nul-patch-target')?.activeSessions).toEqual(initialSessions);
      await expect(
        storage.updatePluginSessionsDurable('nul-patch-target', { add: ['sess\u0000bad'] }, { mustPersist: true }),
      ).rejects.toThrow(PluginRegistryWriteError);
      expect(storage.getPluginEntry('nul-patch-target')?.activeSessions).toEqual(initialSessions);

      // 5. updatePluginSessionConfigEntryDurable
      const sessCfgRes = await storage.updatePluginSessionConfigEntryDurable(
        'nul-patch-target',
        'sess-1',
        { note: 'bad\u0000val' },
        { mustPersist: false },
      );
      expect(sessCfgRes).toBeUndefined();
      expect(storage.getPluginEntry('nul-patch-target')?.sessionConfig).toEqual(initialSessionConfig);
      await expect(
        storage.updatePluginSessionConfigEntryDurable(
          'nul-patch-target',
          'sess-1',
          { note: 'bad\u0000val' },
          { mustPersist: true },
        ),
      ).rejects.toThrow(PluginRegistryWriteError);
      expect(storage.getPluginEntry('nul-patch-target')?.sessionConfig).toEqual(initialSessionConfig);

      // 6. patchPluginSessionConfigEntryDurable
      const patchSessCfgRes = await storage.patchPluginSessionConfigEntryDurable(
        'nul-patch-target',
        'sess-1',
        () => ({ note: 'bad\u0000patched' }),
        { mustPersist: false },
      );
      expect(patchSessCfgRes).toBeUndefined();
      expect(storage.getPluginEntry('nul-patch-target')?.sessionConfig).toEqual(initialSessionConfig);
      await expect(
        storage.patchPluginSessionConfigEntryDurable(
          'nul-patch-target',
          'sess-1',
          () => ({ note: 'bad\u0000patched' }),
          {
            mustPersist: true,
          },
        ),
      ).rejects.toThrow(PluginRegistryWriteError);
      expect(storage.getPluginEntry('nul-patch-target')?.sessionConfig).toEqual(initialSessionConfig);
    } finally {
      errorSpy.mockRestore();
      storage.onModuleDestroy();
    }
  });

  it('treats PostgreSQL jsonb-reordered config keys as unchanged in syncFromRegistry and setPluginSessionConfigDurable', async () => {
    const { pg, cache, storage, loader } = createHarness();
    await storage.onModuleInit();
    await loader.onModuleInit();

    const onConfigChange = jest.fn();
    loader.registerBuiltInPlugin(
      {
        id: 'key-order-plugin',
        name: 'Key Order Plugin',
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
      },
      { onConfigChange },
      { alpha: 'a', nested: { first: 1, second: 2 }, beta: 'b' },
    );
    await storage.flushRegistryWrites();
    await loader.enablePlugin('key-order-plugin');
    expect(onConfigChange).not.toHaveBeenCalled();

    // Simulate PostgreSQL jsonb returning the exact same config with reordered top-level and nested keys.
    const existingRow = JSON.parse(pg.registryRows.get('key-order-plugin')!.entryJson) as PluginRegistryEntry;
    const reorderedEntry: PluginRegistryEntry = {
      ...existingRow,
      config: { beta: 'b', nested: { second: 2, first: 1 }, alpha: 'a' },
    };
    pg.registryRows.set('key-order-plugin', {
      pluginId: 'key-order-plugin',
      entryJson: JSON.stringify(reorderedEntry),
      updatedAt: new Date(),
    });

    // 1. syncFromRegistry must not emit spurious onConfigChange.
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'key-order-plugin' }),
    );
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));
    expect(onConfigChange).not.toHaveBeenCalled();

    // 2. setPluginSessionConfigDurable returning reordered base config must not emit spurious onConfigChange.
    await loader.setPluginSessionConfigDurable('key-order-plugin', 'sess-1', { inboxId: 7 });
    expect(onConfigChange).not.toHaveBeenCalled();

    // 3. A real value change still emits onConfigChange.
    pg.registryRows.set('key-order-plugin', {
      pluginId: 'key-order-plugin',
      entryJson: JSON.stringify({
        ...reorderedEntry,
        config: { beta: 'b-changed', nested: { second: 2, first: 1 }, alpha: 'a' },
      }),
      updatedAt: new Date(),
    });
    cache.emitMessage(
      PLUGIN_REGISTRY_INVALIDATION_CHANNEL,
      JSON.stringify({ origin: 'remote-peer', pluginId: 'key-order-plugin' }),
    );
    await storage.flushRegistryWrites();
    await new Promise(resolve => setImmediate(resolve));
    expect(onConfigChange).toHaveBeenCalledTimes(1);

    await loader.onModuleDestroy();
    storage.onModuleDestroy();
  });
});
