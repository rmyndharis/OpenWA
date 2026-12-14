import { Global, Injectable, Module, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DataSource } from 'typeorm';
import { CacheService } from '../../common/cache/cache.service';
import { LoggerService } from '../../common/services/logger.service';
import { HookManager } from '../hooks';
import { PluginLoaderService } from './plugin-loader.service';
import { PluginStorageService } from './plugin-storage.service';
import { PluginsModule } from './plugins.module';
import { PluginRegistryEntry, PluginStatus, PluginType } from './plugin.interfaces';

interface FakePgRegistryRow {
  pluginId: string;
  entryJson: string;
  updatedAt: Date;
}

interface SqlTraceEntry {
  sql: string;
  params: unknown[];
}

function createFakePostgresMainDataSource() {
  const registryRows = new Map<string, FakePgRegistryRow>();
  const trace: SqlTraceEntry[] = [];

  const query = jest.fn((sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    trace.push({ sql: normalized, params: [...params] });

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
      const updatedAt = rawUpdatedAt instanceof Date ? rawUpdatedAt : new Date(rawUpdatedAt);
      const nextRow: FakePgRegistryRow = {
        pluginId,
        entryJson: JSON.stringify(merged),
        updatedAt,
      };
      registryRows.set(pluginId, nextRow);
      return Promise.resolve([[{ ...nextRow }], 1]);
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

  return { dataSource, query, registryRows, trace };
}

function createFakeCacheService() {
  const subscribe = jest.fn(() => jest.fn());
  const cacheService = {
    isEnabled: jest.fn(() => true),
    publish: jest.fn(() => Promise.resolve(true)),
    subscribe,
    awaitSubscribed: jest.fn(() => Promise.resolve(true)),
  } as unknown as CacheService;
  return { cacheService, subscribe };
}

describe('PostgreSQL plugin boot hydration order (NestJS module init)', () => {
  let dataDir: string;
  let pluginsDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-pg-boot-'));
    pluginsDir = path.join(dataDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function writeUserPluginPackage(id: string): void {
    const pkgDir = path.join(pluginsDir, id);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'manifest.json'),
      JSON.stringify({
        id,
        name: `Plugin ${id}`,
        version: '1.0.0',
        type: PluginType.EXTENSION,
        main: 'index.js',
        permissions: [],
        configSchema: {
          type: 'object',
          properties: {
            baseUrl: { type: 'string', title: 'Base URL', default: 'https://default.example' },
            apiToken: { type: 'string', title: 'API Token', format: 'password' },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = class {};');
  }

  function buildBootApp(pg: ReturnType<typeof createFakePostgresMainDataSource>, cache: CacheService) {
    const configService = {
      get: (key: string) => {
        if (key === 'dataDir') return dataDir;
        if (key === 'plugins.dir') return pluginsDir;
        if (key === 'plugins.legacyDir') return null;
        return undefined;
      },
    } as unknown as ConfigService;

    const fakeDataDs = {
      entityMetadatas: [],
      getRepository: () => ({}),
      options: { type: 'better-sqlite3' },
    };

    @Global()
    @Module({
      providers: [
        { provide: ConfigService, useValue: configService },
        HookManager,
        { provide: CacheService, useValue: cache },
        { provide: getDataSourceToken('main'), useValue: pg.dataSource },
        { provide: getDataSourceToken('data'), useValue: fakeDataDs },
      ],
      exports: [ConfigService, HookManager, CacheService, getDataSourceToken('main'), getDataSourceToken('data')],
    })
    class FakeInfraModule {}

    @Injectable()
    class FakeEngineFactory implements OnModuleInit {
      constructor(private readonly pluginLoader: PluginLoaderService) {}

      async onModuleInit(): Promise<void> {
        await this.pluginLoader.whenStorageHydrated();
        this.pluginLoader.registerBuiltInPlugin(
          {
            id: 'engine-builtin',
            name: 'Engine Builtin',
            version: '1.0.0',
            type: PluginType.ENGINE,
            main: 'index.js',
            permissions: [],
          },
          {},
          { engineKey: 'default-value' },
        );
      }
    }

    @Global()
    @Module({
      providers: [FakeEngineFactory],
      exports: [FakeEngineFactory],
    })
    class FakeGlobalEngineModule {}

    return Test.createTestingModule({
      imports: [FakeInfraModule, PluginsModule, FakeGlobalEngineModule],
    }).compile();
  }

  it('hydrates and imports local registry.json before any ensurePluginEntry INSERT and preserves boot restore fence', async () => {
    writeUserPluginPackage('relay-ext');
    const localEntry: PluginRegistryEntry = {
      id: 'relay-ext',
      type: PluginType.EXTENSION,
      name: 'Plugin relay-ext',
      version: '1.0.0',
      status: PluginStatus.ENABLED,
      config: { baseUrl: 'https://tenant.example', apiToken: 'secret-token-123' },
      builtIn: false,
      installedAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      activeSessions: ['sess-1'],
      enabledByOperator: true,
    };
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), JSON.stringify([localEntry], null, 2));

    const pg = createFakePostgresMainDataSource();
    const { cacheService: cache } = createFakeCacheService();
    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);

    const moduleRef = await buildBootApp(pg, cache);
    const loader = moduleRef.get(PluginLoaderService);
    const storage = moduleRef.get(PluginStorageService);

    let enableCallsDuringModuleInit = 0;
    let restorePendingBeforeBootstrap = false;
    let pluginConfigBeforeBootstrap: Record<string, unknown> | undefined;
    let activeSessionsBeforeBootstrap: string[] | undefined;

    const origBootstrap = loader.onApplicationBootstrap.bind(loader);
    jest.spyOn(loader, 'onApplicationBootstrap').mockImplementation(async () => {
      restorePendingBeforeBootstrap = loader.isRestorePending('relay-ext');
      pluginConfigBeforeBootstrap = loader.getPlugin('relay-ext')?.config;
      activeSessionsBeforeBootstrap = loader.getPlugin('relay-ext')?.activeSessions;
      return origBootstrap();
    });

    const enableSpy = jest.spyOn(loader, 'enablePlugin').mockImplementation((id: string) => {
      if (!restorePendingBeforeBootstrap) {
        enableCallsDuringModuleInit++;
      }
      const plugin = loader.getPlugin(id);
      if (plugin) plugin.status = PluginStatus.ENABLED;
      return Promise.resolve();
    });

    await moduleRef.init();
    await storage.flushRegistryWrites();

    // 1. Full table SELECT (hydrateRegistryFromPostgres) MUST precede every ensurePluginEntry query/INSERT.
    const hydrateIdx = pg.trace.findIndex(
      t => t.sql === 'SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"',
    );
    const firstInsertIdx = pg.trace.findIndex(t => t.sql.startsWith('INSERT INTO "plugin_registry"'));
    const firstSingleSelectIdx = pg.trace.findIndex(t =>
      t.sql.startsWith('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry" WHERE'),
    );
    expect(hydrateIdx).toBe(0);
    expect(firstInsertIdx).toBeGreaterThan(hydrateIdx);
    expect(firstSingleSelectIdx).toBeGreaterThan(firstInsertIdx);

    // 2. registry.json entry was imported into plugin_registry with enabledByOperator, config, secrets, activeSessions.
    expect(pg.registryRows.has('relay-ext')).toBe(true);
    const persisted = JSON.parse(pg.registryRows.get('relay-ext')!.entryJson) as PluginRegistryEntry;
    expect(persisted.enabledByOperator).toBe(true);
    expect(persisted.config).toEqual({ baseUrl: 'https://tenant.example', apiToken: 'secret-token-123' });
    expect(persisted.activeSessions).toEqual(['sess-1']);

    // 3. scanAtBoot saw hydrated config/sessions, queued restorePending before bootstrap, did not enable early, and logged no false ERROR.
    expect(restorePendingBeforeBootstrap).toBe(true);
    expect(pluginConfigBeforeBootstrap).toEqual({ baseUrl: 'https://tenant.example', apiToken: 'secret-token-123' });
    expect(activeSessionsBeforeBootstrap).toEqual(['sess-1']);
    expect(enableCallsDuringModuleInit).toBe(0);
    expect(enableSpy).toHaveBeenCalledWith('relay-ext', { persistStatus: false });
    expect(errorSpy).not.toHaveBeenCalled();

    // 4. Built-in plugin registered from FakeGlobalEngineModule also persisted cleanly after hydration.
    expect(pg.registryRows.has('engine-builtin')).toBe(true);

    await moduleRef.close();
  });

  it('hydrates an already populated plugin_registry table without importing registry.json or overwriting rows', async () => {
    writeUserPluginPackage('relay-ext');
    // Stale local registry.json must be ignored when PostgreSQL already has rows.
    const staleLocalEntry: PluginRegistryEntry = {
      id: 'relay-ext',
      type: PluginType.EXTENSION,
      name: 'Plugin relay-ext',
      version: '1.0.0',
      status: PluginStatus.DISABLED,
      config: { baseUrl: 'https://stale-local.example', apiToken: 'stale-secret' },
      builtIn: false,
      installedAt: new Date('2025-01-01T00:00:00.000Z'),
      updatedAt: new Date('2025-01-01T00:00:00.000Z'),
      activeSessions: ['stale-sess'],
      enabledByOperator: false,
    };
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), JSON.stringify([staleLocalEntry], null, 2));

    const pg = createFakePostgresMainDataSource();
    const existingPgEntry: PluginRegistryEntry = {
      id: 'relay-ext',
      type: PluginType.EXTENSION,
      name: 'Plugin relay-ext',
      version: '1.0.0',
      status: PluginStatus.ENABLED,
      config: { baseUrl: 'https://live-pg.example', apiToken: 'rotated-pg-secret' },
      builtIn: false,
      installedAt: new Date('2026-02-01T00:00:00.000Z'),
      updatedAt: new Date('2026-03-01T00:00:00.000Z'),
      activeSessions: ['sess-pg-1'],
      enabledByOperator: true,
    };
    pg.registryRows.set('relay-ext', {
      pluginId: 'relay-ext',
      entryJson: JSON.stringify(existingPgEntry),
      updatedAt: existingPgEntry.updatedAt,
    });

    const { cacheService: cache } = createFakeCacheService();
    const errorSpy = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);

    const moduleRef = await buildBootApp(pg, cache);
    const loader = moduleRef.get(PluginLoaderService);
    const storage = moduleRef.get(PluginStorageService);

    let restorePendingBeforeBootstrap = false;
    const origBootstrap = loader.onApplicationBootstrap.bind(loader);
    jest.spyOn(loader, 'onApplicationBootstrap').mockImplementation(async () => {
      restorePendingBeforeBootstrap = loader.isRestorePending('relay-ext');
      return origBootstrap();
    });
    jest.spyOn(loader, 'enablePlugin').mockImplementation((id: string) => {
      const plugin = loader.getPlugin(id);
      if (plugin) plugin.status = PluginStatus.ENABLED;
      return Promise.resolve();
    });

    await moduleRef.init();
    await storage.flushRegistryWrites();

    expect(restorePendingBeforeBootstrap).toBe(true);
    expect(loader.getPlugin('relay-ext')?.config).toEqual({
      baseUrl: 'https://live-pg.example',
      apiToken: 'rotated-pg-secret',
    });
    expect(loader.getPlugin('relay-ext')?.activeSessions).toEqual(['sess-pg-1']);

    // Existing row must not have been overwritten by an INSERT or UPDATE for relay-ext.
    const relayWrites = pg.trace.filter(
      t =>
        (t.sql.startsWith('INSERT INTO "plugin_registry"') || t.sql.startsWith('UPDATE "plugin_registry"')) &&
        t.params[0] === 'relay-ext',
    );
    expect(relayWrites).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();

    await moduleRef.close();
  });

  it('memoizes whenHydrated across concurrent callers and resolves immediately on SQLite', async () => {
    const pg = createFakePostgresMainDataSource();
    const { cacheService: cache, subscribe } = createFakeCacheService();
    const configService = {
      get: (key: string) => (key === 'dataDir' ? dataDir : key === 'plugins.dir' ? pluginsDir : undefined),
    } as unknown as ConfigService;

    const pgStorage = new PluginStorageService(configService, pg.dataSource, cache);
    const p1 = pgStorage.whenHydrated();
    const p2 = pgStorage.whenHydrated();
    expect(p1).toBe(p2);
    await Promise.all([p1, p2, pgStorage.onModuleInit()]);

    const fullSelects = pg.trace.filter(
      t => t.sql === 'SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"',
    );
    expect(fullSelects).toHaveLength(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    pgStorage.onModuleDestroy();

    const sqliteStorage = new PluginStorageService(configService);
    expect(sqliteStorage.isPostgresBacked()).toBe(false);
    expect(sqliteStorage.isHydrated()).toBe(true);
    await expect(sqliteStorage.whenHydrated()).resolves.toBeUndefined();
  });
});
