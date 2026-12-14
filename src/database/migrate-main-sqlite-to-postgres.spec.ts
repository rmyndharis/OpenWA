import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import {
  migrateMainSqliteToPostgres,
  parseSqliteUtcTimestamp,
  type PostgresQueryTarget,
} from './migrate-main-sqlite-to-postgres';
import { createMainDataSource, mainConnectionOptions } from './main-connection';
import type { ConfigService } from '@nestjs/config';
import { AuthService } from '../modules/auth/auth.service';
import { ApiKey, ApiKeyRole } from '../modules/auth/entities/api-key.entity';
import { LoggerService } from '../common/services/logger.service';
import { hashApiKey } from '../modules/auth/api-key-hash';

type SqliteDb = { exec(sql: string): void; close(): void };
const openSqliteWrite = (filePath: string): SqliteDb => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const BetterSqlite3 = require('better-sqlite3') as new (filename: string) => SqliteDb;
  return new BetterSqlite3(filePath);
};

function encodeKeyFileName(key: string): string {
  return (
    'key-' +
    Buffer.from(key, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '') +
    '.json'
  );
}

/**
 * Stateful fake PostgreSQL target that enforces the primary keys and unique constraints
 * of api_keys, audit_logs, plugin_registry, and plugin_kv for ON CONFLICT DO NOTHING inserts.
 */
function createFakePostgresTarget() {
  const apiKeys = new Map<string, Record<string, unknown>>();
  const apiKeyHashes = new Set<string>();
  const auditLogs = new Map<string, Record<string, unknown>>();
  const pluginRegistry = new Map<string, Record<string, unknown>>();
  const pluginKv = new Map<string, Record<string, unknown>>();

  const target: PostgresQueryTarget = {
    query: jest.fn((sql: string, params: unknown[] = []): Promise<unknown> => {
      if (sql.includes('INSERT INTO "api_keys"')) {
        const [
          id,
          name,
          keyHash,
          keyPrefix,
          role,
          allowedIps,
          allowedSessions,
          allowedChats,
          deniedPermissions,
          isActive,
          expiresAt,
          lastUsedAt,
          usageCount,
          createdAt,
          updatedAt,
        ] = params;
        if (apiKeys.has(String(id)) || apiKeyHashes.has(String(keyHash))) {
          return Promise.resolve([]);
        }
        apiKeys.set(String(id), {
          id,
          name,
          keyHash,
          keyPrefix,
          role,
          allowedIps,
          allowedSessions,
          allowedChats,
          deniedPermissions,
          isActive,
          expiresAt,
          lastUsedAt,
          usageCount,
          createdAt,
          updatedAt,
        });
        apiKeyHashes.add(String(keyHash));
        return Promise.resolve([{ id }]);
      }

      if (sql.includes('INSERT INTO "audit_logs"')) {
        const [
          id,
          action,
          severity,
          apiKeyId,
          apiKeyName,
          sessionId,
          sessionName,
          ipAddress,
          userAgent,
          method,
          reqPath,
          statusCode,
          metadata,
          errorMessage,
          createdAt,
        ] = params;
        if (auditLogs.has(String(id))) {
          return Promise.resolve([]);
        }
        auditLogs.set(String(id), {
          id,
          action,
          severity,
          apiKeyId,
          apiKeyName,
          sessionId,
          sessionName,
          ipAddress,
          userAgent,
          method,
          path: reqPath,
          statusCode,
          metadata,
          errorMessage,
          createdAt,
        });
        return Promise.resolve([{ id }]);
      }

      if (sql.includes('INSERT INTO "plugin_registry"')) {
        const [pluginId, entryJson, updatedAt] = params;
        if (pluginRegistry.has(String(pluginId))) {
          return Promise.resolve([]);
        }
        pluginRegistry.set(String(pluginId), { pluginId, entryJson, updatedAt });
        return Promise.resolve([{ pluginId }]);
      }

      if (sql.includes('INSERT INTO "plugin_kv"')) {
        const [pluginId, storageKey, valueJson, byteSize, updatedAt] = params;
        const composite = `${String(pluginId)}\u0000${String(storageKey)}`;
        if (pluginKv.has(composite)) {
          return Promise.resolve([]);
        }
        pluginKv.set(composite, { pluginId, storageKey, valueJson, byteSize, updatedAt });
        return Promise.resolve([{ storageKey }]);
      }

      return Promise.reject(new Error(`Unexpected SQL in fake PG target: ${sql}`));
    }),
  };

  return { target, apiKeys, auditLogs, pluginRegistry, pluginKv };
}

describe('migrateMainSqliteToPostgres', () => {
  let tmpDir: string;
  let sqlitePath: string;
  let dataDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-main-migrate-'));
    sqlitePath = path.join(tmpDir, 'main.sqlite');
    dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses SQLite UTC timestamps without shifting by host timezone', () => {
    expect(parseSqliteUtcTimestamp('2026-03-10 14:25:30.123')?.toISOString()).toBe('2026-03-10T14:25:30.123Z');
    expect(parseSqliteUtcTimestamp('2026-03-10 14:25:30')?.toISOString()).toBe('2026-03-10T14:25:30.000Z');
    expect(parseSqliteUtcTimestamp('2026-03-10T14:25:30.500Z')?.toISOString()).toBe('2026-03-10T14:25:30.500Z');
    expect(parseSqliteUtcTimestamp(null)).toBeNull();
    expect(parseSqliteUtcTimestamp('')).toBeNull();
  });

  it('migrates api_keys, audit_logs, plugin_registry, and plugin KV files idempotently', async () => {
    const config = {
      get: (key: string, fallback?: unknown) => (key === 'database.database' ? sqlitePath : fallback),
    } as unknown as ConfigService;
    const ds: DataSource = await createMainDataSource(mainConnectionOptions(config));
    const pepper = 'shared-pepper-value';
    const rawKey = 'owa_k1_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const keyHash = hashApiKey(rawKey, pepper);

    try {
      await ds.query(
        `INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "allowedIps", "allowedSessions", "allowedChats", "deniedPermissions", "isActive", "expiresAt", "lastUsedAt", "usageCount", "createdAt", "updatedAt")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'key-1',
          'Primary Admin',
          keyHash,
          'owa_k1_01234',
          ApiKeyRole.ADMIN,
          '10.0.0.1,10.0.0.2',
          'sess-a',
          '123@g.us',
          'sessions:delete',
          1,
          '2027-01-01 00:00:00.000',
          '2026-04-01 12:00:00.000',
          42,
          '2026-01-01 08:00:00.000',
          '2026-04-01 12:00:00.000',
        ],
      );
      await ds.query(
        `INSERT INTO "audit_logs" ("id", "action", "severity", "apiKeyId", "apiKeyName", "sessionId", "sessionName", "ipAddress", "userAgent", "method", "path", "statusCode", "metadata", "errorMessage", "createdAt")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'audit-1',
          'api_key_created',
          'info',
          'key-1',
          'Primary Admin',
          null,
          null,
          '127.0.0.1',
          'curl/8.0',
          'POST',
          '/api/auth/keys',
          201,
          JSON.stringify({ role: 'admin' }),
          null,
          '2026-01-01 08:00:01.000',
        ],
      );
      await ds.query(`INSERT INTO "plugin_registry" ("pluginId", "entryJson", "updatedAt") VALUES (?, ?, ?)`, [
        'db-plugin',
        JSON.stringify({ id: 'db-plugin', enabled: true, config: { apiSecret: 'top-secret-1' } }),
        '2026-04-01 09:00:00.000',
      ]);
    } finally {
      await ds.destroy();
    }

    // Seed local registry.json and per-plugin KV files.
    const pluginsDir = path.join(dataDir, 'plugins');
    const pluginOneDir = path.join(pluginsDir, 'webhook-relay');
    fs.mkdirSync(pluginOneDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'registry.json'),
      JSON.stringify([
        {
          id: 'webhook-relay',
          enabled: true,
          config: { token: 'secret-token-xyz' },
          updatedAt: '2026-04-02T10:00:00.000Z',
        },
        // Duplicate of db-plugin should be skipped cleanly via ON CONFLICT DO NOTHING.
        {
          id: 'db-plugin',
          enabled: false,
          config: { apiSecret: 'stale-copy' },
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
      ]),
    );
    const kvContent = JSON.stringify({ cursor: 99, secret: 'kv-secret' });
    fs.writeFileSync(path.join(pluginOneDir, encodeKeyFileName('sync/cursor:v1')), kvContent);
    // Corrupt JSON file and non-KV manifest.json should be safely ignored/warned.
    fs.writeFileSync(path.join(pluginOneDir, encodeKeyFileName('broken-key')), '{not-valid-json');
    fs.writeFileSync(path.join(pluginOneDir, 'manifest.json'), JSON.stringify({ id: 'webhook-relay' }));

    const pg = createFakePostgresTarget();
    const logs: string[] = [];
    const warns: string[] = [];

    const first = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: msg => logs.push(msg),
      warn: msg => warns.push(msg),
    });

    expect(first).toEqual({
      apiKeys: { read: 1, inserted: 1, skipped: 0 },
      auditLogs: { read: 1, inserted: 1, skipped: 0 },
      pluginRegistry: { read: 3, inserted: 2, skipped: 1 },
      pluginKv: { read: 1, inserted: 1, skipped: 0 },
    });

    expect(pg.apiKeys.get('key-1')).toMatchObject({
      id: 'key-1',
      name: 'Primary Admin',
      keyHash,
      keyPrefix: 'owa_k1_01234',
      role: 'admin',
      allowedIps: '10.0.0.1,10.0.0.2',
      allowedSessions: 'sess-a',
      allowedChats: '123@g.us',
      deniedPermissions: 'sessions:delete',
      isActive: true,
      usageCount: 42,
    });
    expect((pg.apiKeys.get('key-1')!.createdAt as Date).toISOString()).toBe('2026-01-01T08:00:00.000Z');
    expect((pg.apiKeys.get('key-1')!.expiresAt as Date).toISOString()).toBe('2027-01-01T00:00:00.000Z');

    expect(pg.auditLogs.get('audit-1')).toMatchObject({
      id: 'audit-1',
      action: 'api_key_created',
      statusCode: 201,
    });
    expect(JSON.parse(pg.pluginRegistry.get('webhook-relay')!.entryJson as string)).toMatchObject({
      id: 'webhook-relay',
      config: { token: 'secret-token-xyz' },
    });
    expect(JSON.parse(pg.pluginRegistry.get('db-plugin')!.entryJson as string)).toMatchObject({
      id: 'db-plugin',
      config: { apiSecret: 'top-secret-1' },
    });
    expect(pg.pluginKv.get('webhook-relay\u0000sync/cursor:v1')).toMatchObject({
      pluginId: 'webhook-relay',
      storageKey: 'sync/cursor:v1',
      valueJson: kvContent,
      byteSize: Buffer.byteLength(kvContent, 'utf8'),
    });
    expect(warns.some(w => w.includes('broken-key') || w.includes('Invalid JSON'))).toBe(true);
    expect(logs.some(l => l.includes('API_KEY_PEPPER'))).toBe(true);

    // Re-running must be idempotent: zero new inserts, every item counted as skipped.
    const second = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(second).toEqual({
      apiKeys: { read: 1, inserted: 0, skipped: 1 },
      auditLogs: { read: 1, inserted: 0, skipped: 1 },
      pluginRegistry: { read: 3, inserted: 0, skipped: 3 },
      pluginKv: { read: 1, inserted: 0, skipped: 1 },
    });
  });

  it('handles older main.sqlite schemas lacking allowedChats and deniedPermissions columns', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "api_keys" (
          "id" varchar PRIMARY KEY NOT NULL,
          "name" varchar(100) NOT NULL,
          "keyHash" varchar(64) NOT NULL,
          "keyPrefix" varchar(12) NOT NULL,
          "role" varchar(20) NOT NULL DEFAULT ('operator'),
          "allowedIps" text,
          "allowedSessions" text,
          "isActive" boolean NOT NULL DEFAULT (1),
          "expiresAt" datetime,
          "lastUsedAt" datetime,
          "usageCount" integer NOT NULL DEFAULT (0),
          "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
          "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "isActive", "usageCount", "createdAt", "updatedAt")
        VALUES ('legacy-1', 'Legacy Key', 'hash-legacy', 'owa_k1_legac', 'admin', 1, 5, '2025-12-01 00:00:00', '2025-12-01 00:00:00'),
               ('legacy-revoked', 'Revoked Key', 'hash-revoked', 'owa_k1_revok', 'operator', '0', 1, '2025-12-01 00:00:00', '2025-12-01 00:00:00');
      `);
    } finally {
      db.close();
    }

    const pg = createFakePostgresTarget();
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: () => undefined,
    });

    expect(counts.apiKeys).toEqual({ read: 2, inserted: 2, skipped: 0 });
    expect(pg.apiKeys.get('legacy-1')).toMatchObject({
      id: 'legacy-1',
      allowedChats: null,
      deniedPermissions: null,
      isActive: true,
    });
    expect(pg.apiKeys.get('legacy-revoked')).toMatchObject({
      id: 'legacy-revoked',
      isActive: false,
    });
  });
});

describe('AuthService PostgreSQL boot warning when local main.sqlite has existing keys', () => {
  let tmpDir: string;
  let sqlitePath: string;
  let prevMainSqlitePath: string | undefined;
  let prevBootstrapKeyFile: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-auth-pg-warn-'));
    sqlitePath = path.join(tmpDir, 'main.sqlite');
    prevMainSqlitePath = process.env.MAIN_SQLITE_PATH;
    prevBootstrapKeyFile = process.env.BOOTSTRAP_KEY_FILE;
    process.env.MAIN_SQLITE_PATH = sqlitePath;
    process.env.BOOTSTRAP_KEY_FILE = path.join(tmpDir, '.api-key');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevMainSqlitePath === undefined) delete process.env.MAIN_SQLITE_PATH;
    else process.env.MAIN_SQLITE_PATH = prevMainSqlitePath;
    if (prevBootstrapKeyFile === undefined) delete process.env.BOOTSTRAP_KEY_FILE;
    else process.env.BOOTSTRAP_KEY_FILE = prevBootstrapKeyFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makePgAuthService = (existingCount: number) => {
    const order: string[] = [];
    const repoInTx = {
      count: jest.fn(() => Promise.resolve(existingCount)),
      create: jest.fn((data: Partial<ApiKey>) => ({ id: 'seeded-1', ...data })),
      save: jest.fn((entity: Partial<ApiKey>) => {
        order.push('save');
        return Promise.resolve(entity);
      }),
    };
    const apiKeyRepository = {
      findOne: jest.fn().mockResolvedValue(null),
      manager: {
        connection: { options: { type: 'postgres' } },
        transaction: jest.fn(async (fn: (manager: unknown) => Promise<unknown>) =>
          fn({
            query: jest.fn().mockResolvedValue([]),
            getRepository: jest.fn(() => repoInTx),
          }),
        ),
      },
    };
    const usageTracker = { record: jest.fn(), forget: jest.fn(), flushOnShutdown: jest.fn() };
    const moduleRef = { get: jest.fn() };
    const service = new AuthService(apiKeyRepository as never, usageTracker as never, moduleRef as never);
    return { service, order };
  };

  it('warns before seeding when PostgreSQL api_keys is empty and local main.sqlite contains keys', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "api_keys" ("id" varchar PRIMARY KEY NOT NULL, "name" varchar(100) NOT NULL);
        INSERT INTO "api_keys" ("id", "name") VALUES ('k1', 'Old Key 1'), ('k2', 'Old Key 2');
      `);
    } finally {
      db.close();
    }

    const { service, order } = makePgAuthService(0);
    jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation((_msg, ctx) => {
      if ((ctx as { action?: string } | undefined)?.action === 'main_sqlite_not_migrated_to_postgres') {
        order.push('warn');
      }
    });

    await service.onModuleInit();

    expect(order).toEqual(['warn', 'save']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('node --run migrate:main-to-postgres:prod'),
      expect.objectContaining({
        action: 'main_sqlite_not_migrated_to_postgres',
        path: sqlitePath,
        sqliteKeyCount: 2,
      }),
    );
  });

  it('stays quiet when PostgreSQL api_keys already has rows or when local main.sqlite is absent', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "api_keys" ("id" varchar PRIMARY KEY NOT NULL);
        INSERT INTO "api_keys" ("id") VALUES ('k1');
      `);
    } finally {
      db.close();
    }

    jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);

    const populated = makePgAuthService(1);
    await populated.service.onModuleInit();
    expect(warnSpy).not.toHaveBeenCalled();

    fs.rmSync(sqlitePath, { force: true });
    const freshPg = makePgAuthService(0);
    await freshPg.service.onModuleInit();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
