import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import {
  buildPostgresMainOptionsFromEnv,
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

  it('sanitizes NUL bytes and clamps over-length audit_logs and api_keys varchar columns so plugin tables still migrate', async () => {
    const config = {
      get: (key: string, fallback?: unknown) => (key === 'database.database' ? sqlitePath : fallback),
    } as unknown as ConfigService;
    const ds: DataSource = await createMainDataSource(mainConnectionOptions(config));

    try {
      await ds.query(
        `INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "allowedIps", "allowedSessions", "allowedChats", "deniedPermissions", "isActive", "usageCount", "createdAt", "updatedAt")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'key-dirty',
          `Admin\u0000Key-${'n'.repeat(140)}`,
          'a'.repeat(64),
          'owa_\u0000k1_123456789',
          'operator\u0000extra-role-overflow',
          '10.0.0.1\u0000,10.0.0.2',
          'sess-1\u0000,sess-2',
          '123@c.us\u0000,456@g.us',
          'sessions:delete\u0000,webhooks:write',
          1,
          3,
          '2026-01-01 00:00:00.000',
          '2026-01-01 00:00:00.000',
        ],
      );
      await ds.query(
        `INSERT INTO "audit_logs" ("id", "action", "severity", "apiKeyId", "apiKeyName", "sessionId", "sessionName", "ipAddress", "userAgent", "method", "path", "statusCode", "metadata", "errorMessage", "createdAt")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'audit-dirty',
          `action_\u0000${'a'.repeat(80)}`,
          `warn_\u0000${'s'.repeat(20)}`,
          `ak_\u0000${'k'.repeat(60)}`,
          `keyname_\u0000${'n'.repeat(140)}`,
          `sid_\u0000${'i'.repeat(60)}`,
          `sname_\u0000${'m'.repeat(140)}`,
          `2001:db8::\u0000${'f'.repeat(80)}`,
          `${'u'.repeat(499)}😀\u0000${'z'.repeat(200)}`,
          `PROPFIND\u0000${'M'.repeat(20)}`,
          `/api/\u0000${'p'.repeat(700)}`,
          400,
          `{"note":"bad\u0000meta"}`,
          `err\u0000message`,
          '2026-01-01 00:00:01.000',
        ],
      );
      await ds.query(`INSERT INTO "plugin_registry" ("pluginId", "entryJson", "updatedAt") VALUES (?, ?, ?)`, [
        'after-audit-plugin',
        JSON.stringify({ id: 'after-audit-plugin', enabled: true }),
        '2026-04-01 09:00:00.000',
      ]);
      await ds.query(
        `INSERT INTO "plugin_kv" ("pluginId", "storageKey", "valueJson", "byteSize", "updatedAt") VALUES (?, ?, ?, ?, ?)`,
        ['after-audit-plugin', 'cursor', '{"v":1}', 7, '2026-04-01 09:00:00.000'],
      );
    } finally {
      await ds.destroy();
    }

    const pg = createFakePostgresTarget();
    const baseQuery = pg.target.query;
    const assertPgString = (label: string, value: unknown, maxChars?: number): void => {
      if (typeof value !== 'string') return;
      if (value.includes('\u0000')) {
        throw Object.assign(new Error(`invalid byte sequence for encoding "UTF8": 0x00 (${label})`), { code: '22021' });
      }
      if (maxChars !== undefined && Array.from(value).length > maxChars) {
        throw Object.assign(new Error(`value too long for type character varying(${maxChars}) (${label})`), {
          code: '22001',
        });
      }
    };
    const strictTarget: PostgresQueryTarget = {
      query: (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO "api_keys"')) {
          assertPgString('api_keys.id', params[0]);
          assertPgString('api_keys.name', params[1], 100);
          assertPgString('api_keys.keyHash', params[2], 64);
          assertPgString('api_keys.keyPrefix', params[3], 12);
          assertPgString('api_keys.role', params[4], 20);
          assertPgString('api_keys.allowedIps', params[5]);
          assertPgString('api_keys.allowedSessions', params[6]);
          assertPgString('api_keys.allowedChats', params[7]);
          assertPgString('api_keys.deniedPermissions', params[8]);
        } else if (sql.includes('INSERT INTO "audit_logs"')) {
          assertPgString('audit_logs.id', params[0]);
          assertPgString('audit_logs.action', params[1], 50);
          assertPgString('audit_logs.severity', params[2], 10);
          assertPgString('audit_logs.apiKeyId', params[3], 36);
          assertPgString('audit_logs.apiKeyName', params[4], 100);
          assertPgString('audit_logs.sessionId', params[5], 36);
          assertPgString('audit_logs.sessionName', params[6], 100);
          assertPgString('audit_logs.ipAddress', params[7], 45);
          assertPgString('audit_logs.userAgent', params[8], 500);
          assertPgString('audit_logs.method', params[9], 10);
          assertPgString('audit_logs.path', params[10], 500);
          assertPgString('audit_logs.metadata', params[12]);
          assertPgString('audit_logs.errorMessage', params[13]);
        }
        return baseQuery(sql, params);
      },
    };

    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: strictTarget,
      log: () => undefined,
      warn: () => undefined,
    });

    expect(counts).toEqual({
      apiKeys: { read: 1, inserted: 1, skipped: 0 },
      auditLogs: { read: 1, inserted: 1, skipped: 0 },
      pluginRegistry: { read: 1, inserted: 1, skipped: 0 },
      pluginKv: { read: 1, inserted: 1, skipped: 0 },
    });

    const migratedKey = pg.apiKeys.get('key-dirty')!;
    expect(migratedKey.name).toBe(`AdminKey-${'n'.repeat(91)}`);
    expect(migratedKey.keyPrefix).toBe('owa_k1_12345');
    expect(migratedKey.allowedIps).toBe('10.0.0.1,10.0.0.2');
    expect(migratedKey.allowedSessions).toBe('sess-1,sess-2');
    expect(migratedKey.allowedChats).toBe('123@c.us,456@g.us');
    expect(migratedKey.deniedPermissions).toBe('sessions:delete,webhooks:write');

    const migratedAudit = pg.auditLogs.get('audit-dirty')!;
    expect(Array.from(migratedAudit.action as string)).toHaveLength(50);
    expect(Array.from(migratedAudit.severity as string)).toHaveLength(10);
    expect(Array.from(migratedAudit.apiKeyId as string)).toHaveLength(36);
    expect(Array.from(migratedAudit.apiKeyName as string)).toHaveLength(100);
    expect(Array.from(migratedAudit.sessionId as string)).toHaveLength(36);
    expect(Array.from(migratedAudit.sessionName as string)).toHaveLength(100);
    expect(Array.from(migratedAudit.ipAddress as string)).toHaveLength(45);
    expect(Array.from(migratedAudit.userAgent as string)).toHaveLength(500);
    expect(migratedAudit.userAgent).toBe(`${'u'.repeat(499)}😀`);
    expect(Array.from(migratedAudit.method as string)).toHaveLength(10);
    expect(Array.from(migratedAudit.path as string)).toHaveLength(500);
    expect(migratedAudit.metadata).toBe('{"note":"badmeta"}');
    expect(migratedAudit.errorMessage).toBe('errmessage');
    expect(pg.pluginRegistry.has('after-audit-plugin')).toBe(true);
    expect(pg.pluginKv.has('after-audit-plugin\u0000cursor')).toBe(true);
  });

  it('coerces malformed int32 columns, skips invalid identity/hash rows, and isolates per-entry plugin failures', async () => {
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
          "allowedChats" text,
          "deniedPermissions" text,
          "isActive" boolean NOT NULL DEFAULT (1),
          "expiresAt" datetime,
          "lastUsedAt" datetime,
          "usageCount" integer,
          "createdAt" datetime,
          "updatedAt" datetime
        );
        CREATE TABLE "audit_logs" (
          "id" varchar PRIMARY KEY NOT NULL,
          "action" varchar(50) NOT NULL,
          "severity" varchar(10) NOT NULL DEFAULT ('info'),
          "apiKeyId" varchar(36),
          "apiKeyName" varchar(100),
          "sessionId" varchar(36),
          "sessionName" varchar(100),
          "ipAddress" varchar(45),
          "userAgent" varchar(500),
          "method" varchar(10),
          "path" varchar(500),
          "statusCode" integer,
          "metadata" text,
          "errorMessage" text,
          "createdAt" datetime
        );
        CREATE TABLE "plugin_registry" (
          "pluginId" varchar(120) PRIMARY KEY NOT NULL,
          "entryJson" text,
          "updatedAt" datetime
        );
        CREATE TABLE "plugin_kv" (
          "pluginId" varchar(120) NOT NULL,
          "storageKey" varchar(255) NOT NULL,
          "valueJson" text,
          "byteSize" integer,
          "updatedAt" datetime,
          PRIMARY KEY ("pluginId", "storageKey")
        );
      `);
      // Invalid keyHashes (over-length, empty, NUL) plus valid rows with malformed usageCount values.
      db.exec(`
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "isActive", "usageCount", "createdAt", "updatedAt") VALUES
          ('key-overlong-hash', 'Bad Hash', '${'h'.repeat(65)}', 'owa_k1_bad01', 'operator', 1, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-empty-hash', 'Empty Hash', '', 'owa_k1_bad02', 'operator', 1, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-nul-hash', 'Nul Hash', 'abc' || char(0) || 'def', 'owa_k1_bad03', 'operator', 1, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-bad-usage-str', 'Str Usage', '${'1'.repeat(64)}', 'owa_k1_ok001', 'operator', 1, 'not-a-number', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-bad-usage-overflow', 'Big Usage', '${'2'.repeat(64)}', 'owa_k1_ok002', 'operator', 1, 9000000000, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-bad-usage-float', 'Float Usage', '${'3'.repeat(64)}', 'owa_k1_ok003', 'operator', 1, 3.5, '2026-01-01 00:00:00', '2026-01-01 00:00:00');

        INSERT INTO "audit_logs" ("id", "action", "severity", "statusCode", "createdAt") VALUES
          ('audit-bad-status-str', 'login', 'info', 'oops', '2026-01-01 00:00:00'),
          ('audit-bad-status-overflow', 'login', 'info', 2147483648, '2026-01-01 00:00:00'),
          ('audit-bad-status-blank', 'login', 'info', '   ', '2026-01-01 00:00:00'),
          ('audit-ok-status', 'login', 'info', '204', '2026-01-01 00:00:00');

        INSERT INTO "plugin_registry" ("pluginId", "entryJson", "updatedAt") VALUES
          ('${'p'.repeat(121)}', '{"id":"too-long"}', '2026-01-01 00:00:00'),
          ('null-entry-plugin', NULL, '2026-01-01 00:00:00'),
          ('sql-valid-plugin', '{"id":"sql-valid-plugin","note":"ok"}', '2026-01-01 00:00:00');

        INSERT INTO "plugin_kv" ("pluginId", "storageKey", "valueJson", "byteSize", "updatedAt") VALUES
          ('sql-valid-plugin', '${'k'.repeat(256)}', '{"v":1}', 7, '2026-01-01 00:00:00'),
          ('sql-valid-plugin', 'bad-val', NULL, 7, '2026-01-01 00:00:00'),
          ('sql-valid-plugin', 'good-key', '{"x":"ok' || char(0) || '"}', 'not-an-int', '2026-01-01 00:00:00');
      `);
    } finally {
      db.close();
    }

    // Seed plugins/registry.json with NUL in entry.id, an entry whose insert will throw, and a valid trailing entry.
    const pluginsDir = path.join(dataDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'registry.json'),
      JSON.stringify([
        { id: 'bad\u0000plugin', enabled: true },
        { id: 'failing-reg-plugin', enabled: true },
        { id: 'surviving-reg-plugin', enabled: true },
      ]),
    );

    // Seed an over-length pluginId directory (>120 chars) and a valid plugin directory containing both a failing and valid KV file.
    const overlongPluginDir = path.join(pluginsDir, 'd'.repeat(121));
    fs.mkdirSync(overlongPluginDir, { recursive: true });
    fs.writeFileSync(path.join(overlongPluginDir, encodeKeyFileName('ignored-key')), JSON.stringify({ v: 1 }));

    const validPluginDir = path.join(pluginsDir, 'surviving-kv-plugin');
    fs.mkdirSync(validPluginDir, { recursive: true });
    fs.writeFileSync(path.join(validPluginDir, encodeKeyFileName('a-failing-kv')), JSON.stringify({ v: 1 }));
    fs.writeFileSync(path.join(validPluginDir, encodeKeyFileName('z-surviving-kv')), JSON.stringify({ v: 2 }));

    const pg = createFakePostgresTarget();
    const baseQuery = pg.target.query;
    const resilientTarget: PostgresQueryTarget = {
      query: (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO "plugin_registry"') && params[0] === 'failing-reg-plugin') {
          return Promise.reject(new Error('simulated per-entry registry failure'));
        }
        if (sql.includes('INSERT INTO "plugin_kv"') && params[1] === 'a-failing-kv') {
          return Promise.reject(new Error('simulated per-entry kv failure'));
        }
        return baseQuery(sql, params);
      },
    };

    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: resilientTarget,
      log: () => undefined,
      warn: msg => warns.push(msg),
    });

    expect(counts).toEqual({
      apiKeys: { read: 6, inserted: 3, skipped: 3 },
      auditLogs: { read: 4, inserted: 4, skipped: 0 },
      pluginRegistry: { read: 6, inserted: 2, skipped: 4 },
      pluginKv: { read: 5, inserted: 2, skipped: 3 },
    });

    // Malformed usageCount coerced to 0; invalid keyHash rows skipped cleanly.
    expect(pg.apiKeys.has('key-overlong-hash')).toBe(false);
    expect(pg.apiKeys.has('key-empty-hash')).toBe(false);
    expect(pg.apiKeys.has('key-nul-hash')).toBe(false);
    expect(pg.apiKeys.get('key-bad-usage-str')?.usageCount).toBe(0);
    expect(pg.apiKeys.get('key-bad-usage-overflow')?.usageCount).toBe(0);
    expect(pg.apiKeys.get('key-bad-usage-float')?.usageCount).toBe(0);

    // Malformed statusCode coerced to null; numeric string coerced to int32.
    expect(pg.auditLogs.get('audit-bad-status-str')?.statusCode).toBeNull();
    expect(pg.auditLogs.get('audit-bad-status-overflow')?.statusCode).toBeNull();
    expect(pg.auditLogs.get('audit-bad-status-blank')?.statusCode).toBeNull();
    expect(pg.auditLogs.get('audit-ok-status')?.statusCode).toBe(204);

    // SQLite plugin_registry & plugin_kv sanitized and bad byteSize fell back to computed byte length.
    expect(pg.pluginRegistry.get('sql-valid-plugin')?.entryJson).toBe('{"id":"sql-valid-plugin","note":"ok"}');
    expect(pg.pluginKv.get('sql-valid-plugin\u0000good-key')).toMatchObject({
      valueJson: '{"x":"ok"}',
      byteSize: Buffer.byteLength('{"x":"ok"}', 'utf8'),
    });

    // Registry and KV loops continued past NUL id, over-length directory, and per-entry DB errors.
    expect(pg.pluginRegistry.has('surviving-reg-plugin')).toBe(true);
    expect(pg.pluginKv.has('surviving-kv-plugin\u0000z-surviving-kv')).toBe(true);
    expect(pg.pluginKv.has(`${'d'.repeat(121)}\u0000ignored-key`)).toBe(false);
    expect(warns.length).toBeGreaterThanOrEqual(8);
  });

  it('rejects malformed/NUL plugin_registry rows, empty api_keys/audit_logs ids, and negative or stale byteSize/usageCount', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "api_keys" (
          "id" varchar,
          "name" varchar(100) NOT NULL,
          "keyHash" varchar(64) NOT NULL,
          "keyPrefix" varchar(12) NOT NULL,
          "role" varchar(20) NOT NULL DEFAULT ('operator'),
          "isActive" boolean NOT NULL DEFAULT (1),
          "usageCount" integer,
          "createdAt" datetime,
          "updatedAt" datetime
        );
        CREATE TABLE "audit_logs" (
          "id" varchar,
          "action" varchar(50) NOT NULL,
          "severity" varchar(10) NOT NULL DEFAULT ('info'),
          "statusCode" integer,
          "createdAt" datetime
        );
        CREATE TABLE "plugin_registry" (
          "pluginId" varchar(120) PRIMARY KEY NOT NULL,
          "entryJson" text,
          "updatedAt" datetime
        );
        CREATE TABLE "plugin_kv" (
          "pluginId" varchar(120) NOT NULL,
          "storageKey" varchar(255) NOT NULL,
          "valueJson" text,
          "byteSize" integer,
          "updatedAt" datetime,
          PRIMARY KEY ("pluginId", "storageKey")
        );
      `);
      db.exec(`
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "isActive", "usageCount", "createdAt", "updatedAt") VALUES
          ('', 'Empty ID', '${'a'.repeat(64)}', 'owa_k1_00001', 'operator', 1, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          (NULL, 'Null ID', '${'b'.repeat(64)}', 'owa_k1_00002', 'operator', 1, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          (char(0) || char(0), 'All NUL ID', '${'c'.repeat(64)}', 'owa_k1_00003', 'operator', 1, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-neg-usage', 'Neg Usage', '${'d'.repeat(64)}', 'owa_k1_00004', 'operator', 1, -15, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-neg-str-usage', 'Neg Str Usage', '${'e'.repeat(64)}', 'owa_k1_00005', 'operator', 1, '-7', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('key-zero-usage', 'Zero Usage', '${'f'.repeat(64)}', 'owa_k1_00006', 'operator', 1, 0, '2026-01-01 00:00:00', '2026-01-01 00:00:00');

        INSERT INTO "audit_logs" ("id", "action", "severity", "statusCode", "createdAt") VALUES
          ('', 'empty_id', 'info', 200, '2026-01-01 00:00:00'),
          (NULL, 'null_id', 'info', 200, '2026-01-01 00:00:00'),
          (char(0), 'nul_id', 'info', 200, '2026-01-01 00:00:00'),
          ('audit-good', 'ok', 'info', 200, '2026-01-01 00:00:00');

        INSERT INTO "plugin_registry" ("pluginId", "entryJson", "updatedAt") VALUES
          ('sql-bad-json', '{not-json', '2026-01-01 00:00:00'),
          ('sql-raw-nul', '{"id":"sql-raw-nul","v":"a' || char(0) || 'b"}', '2026-01-01 00:00:00'),
          ('sql-escaped-nul', '{"id":"sql-escaped-nul","config":{"tok":"a\\u0000b"}}', '2026-01-01 00:00:00'),
          ('sql-array-json', '["not","an","object"]', '2026-01-01 00:00:00'),
          ('sql-primitive-json', '"just-a-string"', '2026-01-01 00:00:00'),
          ('sql-null-json', 'null', '2026-01-01 00:00:00'),
          ('sql-clean-plugin', '{"id":"sql-clean-plugin","enabled":true}', '2026-01-01 00:00:00');

        INSERT INTO "plugin_kv" ("pluginId", "storageKey", "valueJson", "byteSize", "updatedAt") VALUES
          ('sql-clean-plugin', 'neg-size', '{"k":1}', -50, '2026-01-01 00:00:00'),
          ('sql-clean-plugin', 'nul-stripped', '{"v":"ab' || char(0) || 'cd"}', 999, '2026-01-01 00:00:00'),
          ('sql-clean-plugin', 'valid-size', '{"k":2}', 7, '2026-01-01 00:00:00');
      `);
    } finally {
      db.close();
    }

    const pluginsDir = path.join(dataDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'registry.json'),
      JSON.stringify([
        null,
        'primitive-entry',
        ['array-entry'],
        { id: 'file-nul-config', config: { secret: 'bad\u0000val' } },
        { id: 'file-nul-key', config: { 'bad\u0000key': 'v' } },
        { id: 'file-clean-plugin', config: { ok: true } },
      ]),
    );

    const pg = createFakePostgresTarget();
    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: msg => warns.push(msg),
    });

    expect(counts).toEqual({
      apiKeys: { read: 6, inserted: 3, skipped: 3 },
      auditLogs: { read: 4, inserted: 1, skipped: 3 },
      pluginRegistry: { read: 13, inserted: 2, skipped: 11 },
      pluginKv: { read: 3, inserted: 3, skipped: 0 },
    });

    // Empty/null/all-NUL ids skipped; negative usageCount clamped to 0.
    expect(pg.apiKeys.has('')).toBe(false);
    expect(pg.apiKeys.get('key-neg-usage')?.usageCount).toBe(0);
    expect(pg.apiKeys.get('key-neg-str-usage')?.usageCount).toBe(0);
    expect(pg.apiKeys.get('key-zero-usage')?.usageCount).toBe(0);
    expect(pg.auditLogs.has('')).toBe(false);
    expect(pg.auditLogs.has('audit-good')).toBe(true);

    // Only clean object registry rows migrated from SQLite and registry.json.
    expect(Array.from(pg.pluginRegistry.keys()).sort()).toEqual(['file-clean-plugin', 'sql-clean-plugin']);

    // Negative byteSize and NUL-stripped valueJson both recomputed from sanitized UTF-8 byte length.
    expect(pg.pluginKv.get('sql-clean-plugin\u0000neg-size')?.byteSize).toBe(Buffer.byteLength('{"k":1}', 'utf8'));
    expect(pg.pluginKv.get('sql-clean-plugin\u0000nul-stripped')).toMatchObject({
      valueJson: '{"v":"abcd"}',
      byteSize: Buffer.byteLength('{"v":"abcd"}', 'utf8'),
    });
    expect(pg.pluginKv.get('sql-clean-plugin\u0000valid-size')?.byteSize).toBe(7);
    expect(warns.some(w => w.includes('NUL'))).toBe(true);
    expect(warns.some(w => w.includes('api_keys'))).toBe(true);
    expect(warns.some(w => w.includes('audit_logs'))).toBe(true);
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

describe('buildPostgresMainOptionsFromEnv', () => {
  it('handles whitespace-only MAIN_DATABASE_* and DATABASE_* values without NaN or blank credentials', () => {
    const opts = buildPostgresMainOptionsFromEnv({
      MAIN_DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_HOST: '   ',
      MAIN_DATABASE_PORT: '   ',
      MAIN_DATABASE_USERNAME: '   ',
      MAIN_DATABASE_PASSWORD: '   ',
      MAIN_DATABASE_NAME: '   ',
      MAIN_DATABASE_SCHEMA: '   ',
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: '  pg-shared.internal  ',
      DATABASE_PORT: '   ',
      DATABASE_USERNAME: ' \t ',
      DATABASE_PASSWORD: 'shared-password',
      DATABASE_NAME: '  shared_db  ',
      POSTGRES_SCHEMA: '   ',
      DATABASE_POOL_SIZE: '   ',
      DATABASE_IDLE_TIMEOUT_MS: '   ',
      DATABASE_CONNECTION_TIMEOUT_MS: '   ',
    }) as unknown as {
      host?: string;
      port?: number;
      username?: string;
      password?: string;
      database?: string;
      schema?: string;
      extra?: Record<string, unknown>;
    };

    expect(opts.host).toBe('pg-shared.internal');
    expect(opts.port).toBe(5432);
    expect(opts.username).toBeUndefined();
    expect(opts.password).toBe('shared-password');
    expect(opts.database).toBe('shared_db');
    expect(opts.schema).toBe('public');
    expect(opts.extra?.max).toBe(10);
    expect(opts.extra?.idleTimeoutMillis).toBe(30000);
    expect(opts.extra?.connectionTimeoutMillis).toBe(10000);
  });

  it('falls back to DATABASE_PORT before 5432 when MAIN_DATABASE_PORT is non-numeric', () => {
    const opts = buildPostgresMainOptionsFromEnv({
      MAIN_DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_PORT: 'invalid',
      DATABASE_PORT: '6432',
    }) as unknown as { port?: number };
    expect(opts.port).toBe(6432);
  });
});
