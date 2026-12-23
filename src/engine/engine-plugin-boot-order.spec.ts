import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DataSource } from 'typeorm';
import { CacheService } from '../common/cache/cache.service';
import { LoggerService } from '../common/services/logger.service';
import { HookManager } from '../core/hooks';
import {
  PluginLoaderService,
  PluginRegistryEntry,
  PluginsModule,
  PluginStatus,
  PluginStorageService,
  PluginType,
} from '../core/plugins';
import { BaileysMessageStoreService } from './adapters/baileys-message-store.service';
import { ChatStateStoreService } from './adapters/baileys-chat-state-store.service';
import { StoredChatPreviewService } from './adapters/baileys-stored-chat-previews.service';
import { EngineFactory } from './engine.factory';
import { LidMappingStoreService } from './identity/lid-mapping-store.service';

interface FakePgRegistryRow {
  pluginId: string;
  entryJson: string;
  updatedAt: Date;
}

interface SqlTraceEntry {
  sql: string;
  params: unknown[];
}

function createDelayedPostgresMainDataSource(initialSelectDelayMs: number) {
  const registryRows = new Map<string, FakePgRegistryRow>();
  const trace: SqlTraceEntry[] = [];
  let fullSelectCount = 0;

  const query = jest.fn(async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    trace.push({ sql: normalized, params: [...params] });

    if (normalized.startsWith('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry" WHERE')) {
      const row = registryRows.get(String(params[0]));
      return row ? [{ ...row }] : [];
    }
    if (normalized.startsWith('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"')) {
      if (fullSelectCount++ === 0 && initialSelectDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, initialSelectDelayMs));
      }
      return Array.from(registryRows.values()).map(r => ({ ...r }));
    }
    if (normalized.startsWith('INSERT INTO "plugin_registry"')) {
      const [pluginId, entryJson, updatedAt] = params as [string, string, Date];
      if (normalized.includes('DO NOTHING') && registryRows.has(pluginId)) {
        return [];
      }
      registryRows.set(pluginId, {
        pluginId,
        entryJson,
        updatedAt: updatedAt instanceof Date ? updatedAt : new Date(updatedAt),
      });
      return normalized.includes('RETURNING') ? [{ pluginId }] : [];
    }
    if (normalized.startsWith('UPDATE "plugin_registry"')) {
      const pluginId = String(params[0]);
      const existing = registryRows.get(pluginId);
      if (!existing) {
        return [[], 0];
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
      return [[{ ...nextRow }], 1];
    }
    throw new Error(`Unexpected SQL in fake postgres main DataSource: ${normalized}`);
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

describe('EngineFactory and PluginStorageService PostgreSQL boot order', () => {
  let dataDir: string;
  let pluginsDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-engine-boot-'));
    pluginsDir = path.join(dataDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('imports legacy data/plugins/registry.json before EngineFactory registers built-in engines', async () => {
    const legacyEntry: PluginRegistryEntry = {
      id: 'legacy-crm-ext',
      type: PluginType.EXTENSION,
      name: 'Legacy CRM Extension',
      version: '1.2.0',
      status: PluginStatus.ENABLED,
      config: { baseUrl: 'https://crm.example', apiToken: 'tok-legacy' },
      builtIn: false,
      installedAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-05T00:00:00.000Z'),
      activeSessions: ['sess-legacy'],
      enabledByOperator: true,
    };
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), JSON.stringify([legacyEntry], null, 2));

    const pg = createDelayedPostgresMainDataSource(30);
    const cacheService = {
      isEnabled: jest.fn(() => true),
      publish: jest.fn(() => Promise.resolve(true)),
      subscribe: jest.fn(() => jest.fn()),
      awaitSubscribed: jest.fn(() => Promise.resolve(true)),
    } as unknown as CacheService;
    const configService = {
      get: (key: string) => {
        if (key === 'dataDir') return dataDir;
        if (key === 'plugins.dir') return pluginsDir;
        if (key === 'plugins.legacyDir') return null;
        if (key === 'engine.type') return 'baileys';
        if (key === 'engine') return { type: 'baileys', baileys: { authDir: path.join(dataDir, 'baileys') } };
        return undefined;
      },
    } as unknown as ConfigService;

    const fakeDataDs = {
      entityMetadatas: [],
      getRepository: () => ({}),
      options: { type: 'better-sqlite3' },
    };

    const callOrder: string[] = [];

    @Global()
    @Module({
      providers: [
        { provide: ConfigService, useValue: configService },
        HookManager,
        { provide: CacheService, useValue: cacheService },
        { provide: getDataSourceToken('main'), useValue: pg.dataSource },
        { provide: getDataSourceToken('data'), useValue: fakeDataDs },
        { provide: BaileysMessageStoreService, useValue: { put: jest.fn(), getMessage: jest.fn() } },
        { provide: LidMappingStoreService, useValue: { getCached: jest.fn(), releaseSession: jest.fn() } },
        { provide: ChatStateStoreService, useValue: { get: jest.fn(), remember: jest.fn() } },
        { provide: StoredChatPreviewService, useValue: {} },
      ],
      exports: [
        ConfigService,
        HookManager,
        CacheService,
        getDataSourceToken('main'),
        getDataSourceToken('data'),
        BaileysMessageStoreService,
        LidMappingStoreService,
        ChatStateStoreService,
        StoredChatPreviewService,
      ],
    })
    class TestInfraModule {}

    // Declared ahead of PluginsModule as a @Global() module so NestJS invokes EngineFactory.onModuleInit
    // before PluginStorageService.onModuleInit, matching the real @Global() EngineModule boot order.
    @Global()
    @Module({
      providers: [EngineFactory],
      exports: [EngineFactory],
    })
    class TestEngineHostModule {}

    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);

    const moduleRef = await Test.createTestingModule({
      imports: [TestInfraModule, TestEngineHostModule, PluginsModule],
    }).compile();

    const storage = moduleRef.get(PluginStorageService);
    const loader = moduleRef.get(PluginLoaderService);
    const factory = moduleRef.get(EngineFactory);

    const origWhenHydrated = storage.whenHydrated.bind(storage);
    jest.spyOn(storage, 'whenHydrated').mockImplementation(() => {
      const p = origWhenHydrated();
      return p.then(() => {
        if (!callOrder.includes('storage:hydrated')) {
          callOrder.push('storage:hydrated');
        }
      });
    });

    const origRegisterBuiltIn = loader.registerBuiltInPlugin.bind(loader);
    jest.spyOn(loader, 'registerBuiltInPlugin').mockImplementation((manifest, instance, config) => {
      callOrder.push(`engine:register:${manifest.id}`);
      origRegisterBuiltIn(manifest, instance, config);
    });

    await moduleRef.init();
    await storage.flushRegistryWrites();

    // Hydration and registry.json import completed before EngineFactory registered either built-in engine.
    expect(callOrder[0]).toBe('storage:hydrated');
    expect(callOrder).toEqual(['storage:hydrated', 'engine:register:whatsapp-web.js', 'engine:register:baileys']);

    // In SQL trace, the legacy entry INSERT must precede any built-in engine INSERT or SELECT.
    const legacyInsertIdx = pg.trace.findIndex(
      t => t.sql.startsWith('INSERT INTO "plugin_registry"') && t.params[0] === 'legacy-crm-ext',
    );
    const firstBuiltInWriteIdx = pg.trace.findIndex(
      t =>
        (t.sql.startsWith('INSERT INTO "plugin_registry"') ||
          t.sql.startsWith('SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry" WHERE')) &&
        (t.params[0] === 'whatsapp-web.js' || t.params[0] === 'baileys'),
    );
    expect(legacyInsertIdx).toBeGreaterThan(-1);
    expect(firstBuiltInWriteIdx).toBeGreaterThan(legacyInsertIdx);

    // Neither legacy registry.json entries nor built-in engines were lost.
    expect(pg.registryRows.has('legacy-crm-ext')).toBe(true);
    expect(pg.registryRows.has('whatsapp-web.js')).toBe(true);
    expect(pg.registryRows.has('baileys')).toBe(true);

    const imported = JSON.parse(pg.registryRows.get('legacy-crm-ext')!.entryJson) as PluginRegistryEntry;
    expect(imported.config).toEqual({ baseUrl: 'https://crm.example', apiToken: 'tok-legacy' });
    expect(imported.activeSessions).toEqual(['sess-legacy']);
    expect(imported.enabledByOperator).toBe(true);

    expect(
      factory
        .getAvailableEngines()
        .map(e => e.id)
        .sort(),
    ).toEqual(['baileys', 'whatsapp-web.js']);
    expect(loader.isPluginEnabled('baileys')).toBe(true);

    await moduleRef.close();
  });
});
