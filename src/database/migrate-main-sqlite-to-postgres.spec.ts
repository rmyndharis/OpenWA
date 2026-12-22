import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import {
  buildPostgresMainOptionsFromEnv,
  migrateMainSqliteToPostgres,
  parseCliArgs,
  parseSqliteUtcTimestamp,
  exitWith,
  resolveCliExitCode,
  runCli,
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
function createFakePostgresTarget(options?: {
  otherClients?: () => Array<{
    pid: number;
    usename: string;
    application_name: string | null;
    client_addr: string | null;
    backend_start: Date;
    datname?: string;
  }>;
  onQuery?: (sql: string, params: unknown[]) => void | Promise<void>;
}) {
  const apiKeys = new Map<string, Record<string, unknown>>();
  const apiKeyHashes = new Set<string>();
  const auditLogs = new Map<string, Record<string, unknown>>();
  const pluginRegistry = new Map<string, Record<string, unknown>>();
  const pluginKv = new Map<string, Record<string, unknown>>();
  const statements: Array<{ sql: string; params: unknown[] }> = [];

  const target: PostgresQueryTarget = {
    query: jest.fn(async (sql: string, params: unknown[] = []): Promise<unknown> => {
      const normalizedSql = sql.replace(/\s+/g, ' ').trim();
      statements.push({ sql: normalizedSql, params });
      if (options?.onQuery) {
        await options.onQuery(normalizedSql, params);
      }

      if (normalizedSql === 'BEGIN' || normalizedSql === 'COMMIT' || normalizedSql === 'ROLLBACK') {
        return [];
      }
      if (normalizedSql.startsWith('SET LOCAL lock_timeout')) {
        return [];
      }
      if (normalizedSql.startsWith('LOCK TABLE "plugin_registry"')) {
        return [];
      }
      if (normalizedSql.includes('FROM pg_stat_activity')) {
        return options?.otherClients ? options.otherClients() : [];
      }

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
          return [];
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
        return [{ id }];
      }

      if (normalizedSql.includes('FROM "api_keys"') && normalizedSql.startsWith('SELECT')) {
        if (normalizedSql.includes('WHERE "id" = $1 OR "keyHash" = $2')) {
          const [matchId, matchKeyHash] = params;
          return Array.from(apiKeys.values()).filter(row => row.id === matchId || row.keyHash === matchKeyHash);
        }
        return Array.from(apiKeys.values());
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
          return [];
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
        return [{ id }];
      }

      if (sql.includes('INSERT INTO "plugin_registry"')) {
        const [pluginId, entryJson, updatedAt] = params;
        if (pluginRegistry.has(String(pluginId))) {
          return [];
        }
        pluginRegistry.set(String(pluginId), { pluginId, entryJson, updatedAt });
        return [{ pluginId }];
      }

      if (normalizedSql.startsWith('SELECT "entryJson" FROM "plugin_registry"')) {
        const row = pluginRegistry.get(String(params[0]));
        return row ? [{ entryJson: row.entryJson }] : [];
      }

      if (normalizedSql.startsWith('UPDATE "plugin_registry"')) {
        const [pluginId, entryJson, updatedAt] = params;
        if (!pluginRegistry.has(String(pluginId))) {
          return [];
        }
        pluginRegistry.set(String(pluginId), { pluginId, entryJson, updatedAt });
        return [{ pluginId }];
      }

      if (sql.includes('INSERT INTO "plugin_kv"')) {
        const [pluginId, storageKey, valueJson, byteSize, updatedAt] = params;
        const composite = `${String(pluginId)}\u0000${String(storageKey)}`;
        if (pluginKv.has(composite)) {
          return [];
        }
        pluginKv.set(composite, { pluginId, storageKey, valueJson, byteSize, updatedAt });
        return [{ storageKey }];
      }

      if (normalizedSql.includes('FROM "plugin_kv"') && normalizedSql.startsWith('SELECT')) {
        if (normalizedSql.includes('WHERE "pluginId" = $1 AND "storageKey" = $2')) {
          const composite = `${String(params[0])}\u0000${String(params[1])}`;
          const row = pluginKv.get(composite);
          return row ? [{ valueJson: row.valueJson, byteSize: row.byteSize }] : [];
        }
        return Array.from(pluginKv.values()).map(row => ({
          pluginId: row.pluginId,
          storageKey: row.storageKey,
        }));
      }

      throw new Error(`Unexpected SQL in fake PG target: ${sql}`);
    }),
  };

  return { target, apiKeys, apiKeyHashes, auditLogs, pluginRegistry, pluginKv, statements };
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
      pluginRegistryKept: [],
      pluginRegistryReplaced: [],
      targetOnlyApiKeyIds: [],
      targetOnlyOtherApiKeyIds: [],
      apiKeyMismatches: [],
      apiKeyInvalidExpiresAtIds: [],
      pluginKvMismatches: [],
      targetOnlyPluginKvKeys: [],
      writeErrors: [],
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
      pluginRegistryKept: [],
      pluginRegistryReplaced: [],
      targetOnlyApiKeyIds: [],
      targetOnlyOtherApiKeyIds: [],
      apiKeyMismatches: [],
      apiKeyInvalidExpiresAtIds: [],
      pluginKvMismatches: [],
      targetOnlyPluginKvKeys: [],
      writeErrors: [],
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
      pluginRegistryKept: [],
      pluginRegistryReplaced: [],
      targetOnlyApiKeyIds: [],
      targetOnlyOtherApiKeyIds: [],
      apiKeyMismatches: [],
      apiKeyInvalidExpiresAtIds: [],
      pluginKvMismatches: [],
      targetOnlyPluginKvKeys: [],
      writeErrors: [],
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
      pluginRegistryKept: [],
      pluginRegistryReplaced: [],
      targetOnlyApiKeyIds: [],
      targetOnlyOtherApiKeyIds: [],
      apiKeyMismatches: [],
      apiKeyInvalidExpiresAtIds: [],
      pluginKvMismatches: [],
      targetOnlyPluginKvKeys: [],
      writeErrors: ['plugin_registry:failing-reg-plugin', 'plugin_kv:surviving-kv-plugin:a-failing-kv'],
    });
    expect(resolveCliExitCode(counts)).toBe(1);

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
      pluginRegistryKept: [],
      pluginRegistryReplaced: [],
      targetOnlyApiKeyIds: [],
      targetOnlyOtherApiKeyIds: [],
      apiKeyMismatches: [],
      apiKeyInvalidExpiresAtIds: [],
      pluginKvMismatches: [],
      targetOnlyPluginKvKeys: [],
      writeErrors: [],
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

  it('keeps and reports a PostgreSQL plugin row that differs from the source in operator state, and replaces it on request', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();

    const sourceEntry = {
      id: 'baileys',
      type: 'engine',
      name: 'Baileys Engine',
      version: '1.0.0',
      status: 'installed',
      config: {},
      builtIn: true,
      installedAt: '2026-12-16T13:00:00.000Z',
      updatedAt: '2026-12-16T13:00:05.000Z',
      activeSessions: ['eb3425cb-c1f6-481f-b0b0-ce0cf3e63af3'],
      enabledByOperator: false,
    };
    const seededDefault =
      '{"id": "baileys", "name": "Baileys Engine", "type": "engine", "config": {}, "status": "enabled", "builtIn": true, ' +
      '"version": "1.0.0", "updatedAt": "2026-12-16T13:33:10.637Z", "installedAt": "2026-12-16T13:33:10.637Z", "enabledByOperator": false}';

    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), JSON.stringify([sourceEntry]));

    const pg = createFakePostgresTarget();
    pg.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: seededDefault,
      updatedAt: new Date('2026-12-16T13:33:10.637Z'),
    });

    const logs: string[] = [];
    const warns: string[] = [];
    const keptRun = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: m => logs.push(m),
      warn: m => warns.push(m),
    });

    expect(keptRun.pluginRegistry).toEqual({ read: 1, inserted: 0, skipped: 1 });
    expect(keptRun.pluginRegistryKept).toEqual(['baileys']);
    expect(keptRun.pluginRegistryReplaced).toEqual([]);
    expect(warns.some(w => w.includes('"baileys"') && w.includes('activeSessions'))).toBe(true);
    expect(logs.some(l => l.includes('plugin config values'))).toBe(false);
    expect(
      (JSON.parse(pg.pluginRegistry.get('baileys')!.entryJson as string) as { activeSessions?: string[] })
        .activeSessions,
    ).toBeUndefined();

    const replaceLogs: string[] = [];
    const replaceWarns: string[] = [];
    const replacedRun = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      replacePluginIds: ['baileys'],
      log: m => replaceLogs.push(m),
      warn: m => replaceWarns.push(m),
    });

    expect(replacedRun.pluginRegistry).toEqual({ read: 1, inserted: 1, skipped: 0 });
    expect(replacedRun.pluginRegistryKept).toEqual([]);
    expect(replacedRun.pluginRegistryReplaced).toEqual(['baileys']);
    expect(
      (JSON.parse(pg.pluginRegistry.get('baileys')!.entryJson as string) as { activeSessions?: string[] })
        .activeSessions,
    ).toEqual(['eb3425cb-c1f6-481f-b0b0-ce0cf3e63af3']);
    expect(replaceWarns.some(w => w.includes('"baileys"'))).toBe(false);
    expect(replaceLogs.some(l => l.includes('plugin config values'))).toBe(true);
  });

  it('treats a row rewritten by a boot (jsonb order, status, version) as already migrated, and detects removed config keys', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();

    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([
        {
          id: 'webhook-relay',
          type: 'extension',
          name: 'Webhook Relay',
          version: '1.0.0',
          status: 'installed',
          config: { token: 'x' },
          enabledByOperator: true,
          updatedAt: '2026-12-16T10:00:00.000Z',
        },
      ]),
    );

    const pg = createFakePostgresTarget();
    pg.pluginRegistry.set('webhook-relay', {
      pluginId: 'webhook-relay',
      entryJson: JSON.stringify({
        name: 'Webhook Relay',
        id: 'webhook-relay',
        type: 'extension',
        status: 'enabled',
        version: '1.0.1',
        config: { token: 'x' },
        enabledByOperator: true,
        updatedAt: '2026-12-16T12:00:00.000Z',
      }),
      updatedAt: new Date('2026-12-16T12:00:00.000Z'),
    });

    const logs: string[] = [];
    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: m => logs.push(m),
      warn: m => warns.push(m),
    });

    expect(counts.pluginRegistry).toEqual({ read: 1, inserted: 0, skipped: 1 });
    expect((counts as unknown as { pluginRegistryKept?: string[] }).pluginRegistryKept).toEqual([]);
    expect(warns).toEqual([]);
    expect(logs.some(l => l.includes('Preserved existing API key hashes and plugin config values'))).toBe(true);

    // A config key present on PostgreSQL that was removed from source must be flagged as config.<key> drift.
    pg.pluginRegistry.set('webhook-relay', {
      pluginId: 'webhook-relay',
      entryJson: JSON.stringify({
        id: 'webhook-relay',
        status: 'enabled',
        config: { token: 'x', legacySecret: 'stale-on-pg' },
        enabledByOperator: true,
      }),
      updatedAt: new Date('2026-12-16T12:00:00.000Z'),
    });
    const removedKeyWarns: string[] = [];
    const removedKeyCounts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => removedKeyWarns.push(m),
    });
    expect(removedKeyCounts.pluginRegistryKept).toEqual(['webhook-relay']);
    expect(removedKeyWarns.some(w => w.includes('config.legacySecret'))).toBe(true);
  });

  it('derives enablement from status for an entry without enabledByOperator', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();

    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([
        {
          id: 'legacy-enabled-plugin',
          status: 'enabled',
          config: { endpoint: 'https://a.example' },
        },
      ]),
    );

    const pg = createFakePostgresTarget();
    pg.pluginRegistry.set('legacy-enabled-plugin', {
      pluginId: 'legacy-enabled-plugin',
      entryJson: JSON.stringify({
        id: 'legacy-enabled-plugin',
        status: 'enabled',
        enabledByOperator: true,
        config: { endpoint: 'https://a.example' },
      }),
      updatedAt: new Date(),
    });

    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect(counts.pluginRegistry).toEqual({ read: 1, inserted: 0, skipped: 1 });
    expect((counts as unknown as { pluginRegistryKept?: string[] }).pluginRegistryKept).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('lets the first source decide an id held by both sources, also when the row is kept or replaced', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "plugin_registry" (
          "pluginId" varchar(120) PRIMARY KEY NOT NULL,
          "entryJson" text,
          "updatedAt" datetime
        );
        INSERT INTO "plugin_registry" ("pluginId", "entryJson", "updatedAt")
        VALUES ('db-plugin', '{"id":"db-plugin","config":{"apiSecret":"top-secret-1"},"activeSessions":["s1"]}', '2026-04-01 09:00:00.000');
      `);
    } finally {
      db.close();
    }

    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([
        {
          id: 'db-plugin',
          config: { apiSecret: 'stale-copy' },
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
      ]),
    );

    const pg = createFakePostgresTarget();
    pg.pluginRegistry.set('db-plugin', {
      pluginId: 'db-plugin',
      entryJson: JSON.stringify({ id: 'db-plugin', config: {} }),
      updatedAt: new Date('2026-04-02T00:00:00.000Z'),
    });

    const warns1: string[] = [];
    const run1 = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns1.push(m),
    });

    expect(run1.pluginRegistry).toEqual({ read: 2, inserted: 0, skipped: 2 });
    expect((run1 as unknown as { pluginRegistryKept?: string[] }).pluginRegistryKept).toEqual(['db-plugin']);
    expect(warns1.filter(w => w.includes('db-plugin'))).toHaveLength(1);
    expect(JSON.parse(pg.pluginRegistry.get('db-plugin')!.entryJson as string)).toEqual({
      id: 'db-plugin',
      config: {},
    });

    pg.statements.length = 0;
    const run2 = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      replacePluginIds: ['db-plugin'],
      log: () => undefined,
      warn: () => undefined,
    });

    expect(run2.pluginRegistry).toEqual({ read: 2, inserted: 1, skipped: 1 });
    expect((run2 as unknown as { pluginRegistryReplaced?: string[] }).pluginRegistryReplaced).toEqual(['db-plugin']);
    expect(JSON.parse(pg.pluginRegistry.get('db-plugin')!.entryJson as string)).toEqual({
      id: 'db-plugin',
      config: { apiSecret: 'top-secret-1' },
      activeSessions: ['s1'],
    });
    expect(pg.statements.filter(s => s.sql.startsWith('UPDATE "plugin_registry"'))).toHaveLength(1);
  });

  it('refuses --replace-plugin while another client of the same role is connected, and skips pg_stat_activity without the flag', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([{ id: 'baileys', activeSessions: ['s1'] }]),
    );

    const pg = createFakePostgresTarget({
      otherClients: () => [
        {
          pid: 4242,
          usename: 'openwa',
          application_name: '',
          client_addr: '10.0.0.7',
          backend_start: new Date('2026-12-16T12:00:00.000Z'),
          datname: 'openwa',
        },
      ],
    });

    await expect(
      migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir,
        target: pg.target,
        replacePluginIds: ['baileys'],
        log: () => undefined,
        warn: () => undefined,
      }),
    ).rejects.toThrow(/every OpenWA instance stopped[\s\S]*4242/);

    expect(pg.statements.some(s => s.sql.startsWith('INSERT ') || s.sql.startsWith('UPDATE '))).toBe(false);

    pg.statements.length = 0;
    const noReplace = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: () => undefined,
    });
    expect(noReplace.pluginRegistry).toEqual({ read: 1, inserted: 1, skipped: 0 });
    expect(pg.statements.some(s => s.sql.includes('pg_stat_activity'))).toBe(false);
  });

  it('replaces in one transaction that locks plugin_registry before checking pg_stat_activity', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([{ id: 'baileys', activeSessions: ['s1'] }]),
    );

    const pg = createFakePostgresTarget();
    pg.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: JSON.stringify({ id: 'baileys' }),
      updatedAt: new Date(),
    });

    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      replacePluginIds: ['baileys'],
      log: () => undefined,
      warn: () => undefined,
    });

    expect((counts as unknown as { pluginRegistryReplaced?: string[] }).pluginRegistryReplaced).toEqual(['baileys']);
    const sqls = pg.statements.map(s => s.sql);
    const beginIdx = sqls.indexOf('BEGIN');
    const timeoutIdx = sqls.findIndex(s => s.startsWith('SET LOCAL lock_timeout'));
    const lockIdx = sqls.findIndex(s => s.startsWith('LOCK TABLE "plugin_registry" IN ACCESS EXCLUSIVE MODE'));
    const statIdx = sqls.findIndex((s, idx) => idx > beginIdx && s.includes('pg_stat_activity'));
    const rereadIdx = sqls.findIndex(
      (s, idx) => idx > statIdx && s.startsWith('SELECT "entryJson" FROM "plugin_registry"'),
    );
    const updateIdx = sqls.findIndex(s => s.startsWith('UPDATE "plugin_registry"'));
    const commitIdx = sqls.indexOf('COMMIT');

    expect(beginIdx).toBeGreaterThan(-1);
    expect(timeoutIdx).toBeGreaterThan(beginIdx);
    expect(lockIdx).toBeGreaterThan(timeoutIdx);
    expect(statIdx).toBeGreaterThan(lockIdx);
    expect(rereadIdx).toBeGreaterThan(statIdx);
    expect(updateIdx).toBeGreaterThan(rereadIdx);
    expect(commitIdx).toBeGreaterThan(updateIdx);
    expect(sqls.slice(0, beginIdx).some(s => s.startsWith('UPDATE '))).toBe(false);
  });

  it('rolls back and replaces nothing when a client connected during the copy', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([
        { id: 'baileys', activeSessions: ['s1'] },
        { id: 'new-plugin', enabledByOperator: true },
      ]),
    );

    let statCalls = 0;
    const pg = createFakePostgresTarget({
      otherClients: () => {
        statCalls++;
        if (statCalls === 1) return [];
        return [
          {
            pid: 5150,
            usename: 'openwa',
            application_name: '',
            client_addr: '10.0.0.9',
            backend_start: new Date('2026-12-16T12:05:00.000Z'),
            datname: 'openwa',
          },
        ];
      },
    });
    pg.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: JSON.stringify({ id: 'baileys' }),
      updatedAt: new Date(),
    });

    const logs: string[] = [];
    let caught: (Error & { counts?: { pluginRegistryKept?: string[] } }) | undefined;
    try {
      await migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir,
        target: pg.target,
        replacePluginIds: ['baileys'],
        log: m => logs.push(m),
        warn: () => undefined,
      });
    } catch (err) {
      caught = err as Error & { counts?: { pluginRegistryKept?: string[] } };
    }

    expect(caught?.message).toMatch(/Replaced nothing[\s\S]*5150/);
    expect(caught?.counts?.pluginRegistryKept).toEqual(['baileys']);
    expect(pg.statements.some(s => s.sql === 'ROLLBACK')).toBe(true);
    expect(pg.statements.some(s => s.sql.startsWith('UPDATE "plugin_registry"'))).toBe(false);
    expect(pg.pluginRegistry.has('new-plugin')).toBe(true);
    expect(
      (JSON.parse(pg.pluginRegistry.get('baileys')!.entryJson as string) as { activeSessions?: string[] })
        .activeSessions,
    ).toBeUndefined();
    expect(logs.some(l => l.includes('Migration summary:') && l.includes('kept-with-differences=1'))).toBe(true);
  });

  it('skips a pending row that became equal before the lock', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([{ id: 'baileys', activeSessions: ['s1'] }]),
    );

    const pg = createFakePostgresTarget({
      onQuery: sql => {
        if (sql === 'BEGIN') {
          pg.pluginRegistry.set('baileys', {
            pluginId: 'baileys',
            entryJson: JSON.stringify({ id: 'baileys', activeSessions: ['s1'] }),
            updatedAt: new Date(),
          });
        }
      },
    });
    pg.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: JSON.stringify({ id: 'baileys' }),
      updatedAt: new Date(),
    });

    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      replacePluginIds: ['baileys'],
      log: () => undefined,
      warn: () => undefined,
    });

    expect(counts.pluginRegistry).toEqual({ read: 1, inserted: 0, skipped: 1 });
    expect((counts as unknown as { pluginRegistryReplaced?: string[] }).pluginRegistryReplaced).toEqual([]);
    expect((counts as unknown as { pluginRegistryKept?: string[] }).pluginRegistryKept).toEqual([]);
    expect(pg.statements.some(s => s.sql.startsWith('UPDATE "plugin_registry"'))).toBe(false);
    expect(pg.statements.some(s => s.sql === 'COMMIT')).toBe(true);
  });

  it('lists active PostgreSQL Default Admin Key rows the source does not hold without printing prefixes or hashes', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "api_keys" (
          "id" varchar PRIMARY KEY NOT NULL,
          "name" varchar(100) NOT NULL,
          "keyHash" varchar(64) NOT NULL,
          "keyPrefix" varchar(12) NOT NULL,
          "role" varchar(20) NOT NULL DEFAULT ('operator'),
          "isActive" boolean NOT NULL DEFAULT (1),
          "createdAt" datetime NOT NULL,
          "updatedAt" datetime NOT NULL
        );
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "isActive", "createdAt", "updatedAt")
        VALUES ('key-1', 'Default Admin Key', 'hash-source-1', 'owa_k1_src01', 'admin', 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
      `);
    } finally {
      db.close();
    }
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), '[]');

    const pg = createFakePostgresTarget();
    pg.apiKeys.set('seeded-1', {
      id: 'seeded-1',
      name: 'Default Admin Key',
      keyHash: 'hash-seeded-only',
      keyPrefix: 'owa_k1_seed1',
      role: 'admin',
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    });
    pg.apiKeys.set('master-dup', {
      id: 'master-dup',
      name: 'Default Admin Key',
      keyHash: 'hash-source-1',
      keyPrefix: '(master key)',
      role: 'admin',
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    });
    pg.apiKeys.set('ops-2', {
      id: 'ops-2',
      name: 'ci key',
      keyHash: 'hash-ci-key',
      keyPrefix: 'owa_k1_ops02',
      role: 'operator',
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    });
    pg.apiKeys.set('revoked-seed', {
      id: 'revoked-seed',
      name: 'Default Admin Key',
      keyHash: 'hash-revoked-seed',
      keyPrefix: 'owa_k1_revok',
      role: 'admin',
      isActive: false,
      expiresAt: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    });

    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect((counts as unknown as { targetOnlyApiKeyIds?: string[] }).targetOnlyApiKeyIds).toEqual(['seeded-1']);
    const seedWarns = warns.filter(w => w.includes('Default Admin Key'));
    expect(seedWarns).toHaveLength(1);
    expect(seedWarns[0]).toContain('seeded-1');
    expect(seedWarns[0]).not.toContain('owa_k1_');
    expect(seedWarns[0]).not.toContain('hash-seeded-only');
  });

  it('copies legacy pre-v0.7.9 storage files outside package directories, encoded value first', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();

    const pluginsDir = path.join(dataDir, 'plugins');
    const relayDir = path.join(pluginsDir, 'relay');
    const otherDir = path.join(pluginsDir, 'other');
    fs.mkdirSync(relayDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), '[]');

    fs.writeFileSync(path.join(relayDir, 'state.json'), JSON.stringify({ v: 1 }));
    fs.writeFileSync(path.join(otherDir, 'cursor.json'), JSON.stringify({ v: 'old' }));
    fs.writeFileSync(path.join(otherDir, encodeKeyFileName('cursor')), JSON.stringify({ v: 'new' }));

    const pg = createFakePostgresTarget();
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: () => undefined,
    });

    expect(counts.pluginKv).toEqual({ read: 3, inserted: 2, skipped: 1 });
    expect(JSON.parse(pg.pluginKv.get('relay\u0000state')!.valueJson as string)).toEqual({ v: 1 });
    expect(JSON.parse(pg.pluginKv.get('other\u0000cursor')!.valueJson as string)).toEqual({ v: 'new' });
  });

  it('does not copy root JSON files of a package directory and warns once per directory', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();

    const pluginsDir = path.join(dataDir, 'plugins');
    const pkgDir = path.join(pluginsDir, 'pkg-plugin');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), '[]');
    fs.writeFileSync(path.join(pkgDir, 'manifest.json'), JSON.stringify({ id: 'pkg-plugin' }));
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'pkg-plugin' }));
    fs.writeFileSync(path.join(pkgDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));
    fs.writeFileSync(path.join(pkgDir, 'legacy.json'), JSON.stringify({ token: 'old' }));

    const pg = createFakePostgresTarget();
    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect(counts.pluginKv).toEqual({ read: 0, inserted: 0, skipped: 0 });
    expect(pg.pluginKv.size).toBe(0);
    const pkgWarns = warns.filter(w => w.includes('plugin package directory'));
    expect(pkgWarns).toHaveLength(1);
    expect(pkgWarns[0]).toContain('tsconfig.json');
    expect(pkgWarns[0]).toContain('legacy.json');
    expect(pkgWarns[0]).not.toContain('manifest.json');
    expect(pkgWarns[0]).not.toContain('package.json');
  });

  it('fails before writing when the source SQLite main database is missing', async () => {
    const pg = createFakePostgresTarget();
    const missingPath = path.join(tmpDir, 'absent-main.sqlite');

    await expect(
      migrateMainSqliteToPostgres({
        sqlitePath: missingPath,
        dataDir,
        target: pg.target,
        log: () => undefined,
        warn: () => undefined,
      }),
    ).rejects.toThrow(
      new RegExp(`Source SQLite main database not found at.*${missingPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    );

    expect(pg.statements).toEqual([]);
  });

  it('warns when registry.json is missing and drops plugin config values from the summary line', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();

    const pg = createFakePostgresTarget();
    const logs: string[] = [];
    const warns: string[] = [];
    await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: m => logs.push(m),
      warn: m => warns.push(m),
    });

    expect(warns.some(w => w.includes('No plugin registry file at'))).toBe(true);
    expect(logs.some(l => l.includes('plugin config values'))).toBe(false);
    expect(logs.some(l => l.includes('API_KEY_PEPPER'))).toBe(true);
  });

  it('refuses another client even when it carries an openwa-migrate-main application_name, and maps 55P03 lock timeout cleanly', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([{ id: 'baileys', activeSessions: ['s1'] }]),
    );

    const pgNamed = createFakePostgresTarget({
      otherClients: () => [
        {
          pid: 9001,
          usename: 'openwa',
          application_name: 'openwa-migrate-main',
          client_addr: null,
          backend_start: new Date('2026-12-16T12:00:00.000Z'),
          datname: 'openwa',
        },
      ],
    });

    await expect(
      migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir,
        target: pgNamed.target,
        replacePluginIds: ['baileys'],
        log: () => undefined,
        warn: () => undefined,
      }),
    ).rejects.toThrow(/9001[\s\S]*openwa-migrate-main/);

    const pgLockTimeout = createFakePostgresTarget({
      onQuery: sql => {
        if (sql.startsWith('LOCK TABLE "plugin_registry"')) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
      },
    });
    pgLockTimeout.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: JSON.stringify({ id: 'baileys' }),
      updatedAt: new Date(),
    });

    await expect(
      migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir,
        target: pgLockTimeout.target,
        replacePluginIds: ['baileys'],
        log: () => undefined,
        warn: () => undefined,
      }),
    ).rejects.toThrow(/Could not lock plugin_registry within 10 s/);
    expect(pgLockTimeout.statements.some(s => s.sql === 'ROLLBACK')).toBe(true);
  });

  it('parses repeatable --replace-plugin CLI arguments', () => {
    expect(
      parseCliArgs([
        '--sqlite',
        '/a/main.sqlite',
        '--data-dir',
        '/a',
        '--replace-plugin',
        'baileys',
        '--replace-plugin',
        'relay',
      ]),
    ).toEqual({
      sqlitePath: '/a/main.sqlite',
      dataDir: '/a',
      replacePluginIds: ['baileys', 'relay'],
      help: false,
    });
    expect(parseCliArgs(['--app-role', 'openwa_app'])).toEqual({
      sqlitePath: undefined,
      dataDir: undefined,
      replacePluginIds: [],
      appRole: 'openwa_app',
      help: false,
    });
    expect(parseCliArgs(['--help'])).toEqual({
      sqlitePath: undefined,
      dataDir: undefined,
      replacePluginIds: [],
      help: true,
    });
    expect(() => parseCliArgs(['--replace-plugin'])).toThrow(/Unknown or incomplete argument/);
  });

  it('detects --app-role connections while ignoring monitor roles and warning on other unrecognized roles', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([{ id: 'baileys', activeSessions: ['s1'] }]),
    );

    const warns: string[] = [];
    const pgAdminOnly = createFakePostgresTarget({
      otherClients: () => [
        {
          pid: 9100,
          usename: 'postgres_exporter',
          application_name: 'exporter',
          client_addr: null,
          backend_start: new Date('2026-12-16T12:00:00.000Z'),
          datname: 'openwa',
          current_user_name: 'pg_admin',
        } as never,
        {
          pid: 9101,
          usename: 'analytics_reader',
          application_name: 'psql',
          client_addr: null,
          backend_start: new Date('2026-12-16T12:00:00.000Z'),
          datname: 'openwa',
          current_user_name: 'pg_admin',
        } as never,
      ],
    });
    pgAdminOnly.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: JSON.stringify({ id: 'baileys' }),
      updatedAt: new Date(),
    });

    await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pgAdminOnly.target,
      replacePluginIds: ['baileys'],
      log: () => undefined,
      warn: m => warns.push(m),
    });
    expect(warns.some(w => w.includes('analytics_reader') && w.includes('--app-role'))).toBe(true);
    expect(warns.some(w => w.includes('postgres_exporter'))).toBe(false);

    const pgAppRole = createFakePostgresTarget({
      otherClients: () => [
        {
          pid: 9102,
          usename: 'openwa_app',
          application_name: 'openwa',
          client_addr: null,
          backend_start: new Date('2026-12-16T12:00:00.000Z'),
          datname: 'openwa',
          current_user_name: 'pg_admin',
        } as never,
      ],
    });
    await expect(
      migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir,
        target: pgAppRole.target,
        replacePluginIds: ['baileys'],
        appRole: 'openwa_app',
        log: () => undefined,
        warn: () => undefined,
      }),
    ).rejects.toThrow(/openwa_app[\s\S]*9102/);
  });

  it('skips unparseable non-empty expiresAt instead of turning it into NULL', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "api_keys" (
          "id" varchar PRIMARY KEY NOT NULL,
          "name" varchar(100) NOT NULL,
          "keyHash" varchar(64) NOT NULL,
          "keyPrefix" varchar(12) NOT NULL,
          "role" varchar(20) NOT NULL DEFAULT ('operator'),
          "isActive" boolean NOT NULL DEFAULT (1),
          "expiresAt" datetime,
          "createdAt" datetime NOT NULL,
          "updatedAt" datetime NOT NULL
        );
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "isActive", "expiresAt", "createdAt", "updatedAt")
        VALUES
          ('bad-exp', 'Bad Expiry', '${'a'.repeat(64)}', 'owa_k1_badex', 'operator', 1, 'not-a-timestamp', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('null-exp', 'Null Expiry', '${'b'.repeat(64)}', 'owa_k1_nullex', 'operator', 1, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
      `);
    } finally {
      db.close();
    }
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), '[]');

    const pg = createFakePostgresTarget();
    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect(pg.apiKeys.has('bad-exp')).toBe(false);
    expect(pg.apiKeys.has('null-exp')).toBe(true);
    expect(pg.apiKeys.get('null-exp')?.expiresAt).toBeNull();
    expect(counts.apiKeys).toEqual({ read: 2, inserted: 1, skipped: 1 });
    expect(counts.apiKeyInvalidExpiresAtIds).toEqual(['bad-exp']);
    expect(warns.some(w => w.includes('bad-exp') && w.includes('expiresAt'))).toBe(true);
    expect(resolveCliExitCode(counts)).toBe(2);
  });

  it('detects api_keys mismatches on id or keyHash conflict while normalizing equivalent expiresAt timestamps', async () => {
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
          "createdAt" datetime NOT NULL,
          "updatedAt" datetime NOT NULL
        );
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "allowedIps", "allowedSessions", "allowedChats", "deniedPermissions", "isActive", "expiresAt", "createdAt", "updatedAt")
        VALUES
          ('k-same', 'Matching Key', '${'1'.repeat(64)}', 'owa_k1_same1', 'operator', '10.0.0.1', 's1', 'c1@g.us', 'sessions:delete', 1, '2027-06-01 12:00:00.000', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('k-revoked', 'Revoked In Source', '${'2'.repeat(64)}', 'owa_k1_rev01', 'viewer', '10.0.0.2', 's2', 'c2@g.us', 'messages:send', 0, '2027-06-01 12:00:00.000', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
          ('k-hash-dup', 'Hash Collision', '${'3'.repeat(64)}', 'owa_k1_hdup1', 'operator', NULL, NULL, NULL, NULL, 1, NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
      `);
    } finally {
      db.close();
    }
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), '[]');

    const pg = createFakePostgresTarget();
    pg.apiKeys.set('k-same', {
      id: 'k-same',
      name: 'Matching Key',
      keyHash: '1'.repeat(64),
      keyPrefix: 'owa_k1_same1',
      role: 'operator',
      allowedIps: '10.0.0.1',
      allowedSessions: 's1',
      allowedChats: 'c1@g.us',
      deniedPermissions: 'sessions:delete',
      isActive: true,
      expiresAt: new Date('2027-06-01T12:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    pg.apiKeys.set('k-revoked', {
      id: 'k-revoked',
      name: 'Revoked In Source',
      keyHash: '2'.repeat(64),
      keyPrefix: 'owa_k1_rev01',
      role: 'admin',
      allowedIps: '10.0.0.99',
      allowedSessions: null,
      allowedChats: 'c2@g.us',
      deniedPermissions: null,
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    pg.apiKeys.set('other-id-same-hash', {
      id: 'other-id-same-hash',
      name: 'Hash Collision',
      keyHash: '3'.repeat(64),
      keyPrefix: 'owa_k1_hdup1',
      role: 'operator',
      allowedIps: null,
      allowedSessions: null,
      allowedChats: null,
      deniedPermissions: null,
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    pg.apiKeyHashes.add('1'.repeat(64));
    pg.apiKeyHashes.add('2'.repeat(64));
    pg.apiKeyHashes.add('3'.repeat(64));

    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect(counts.apiKeyMismatches).toEqual(['k-revoked', 'k-hash-dup']);
    expect(
      warns.some(
        w => w.includes('k-revoked') && w.includes('role') && w.includes('isActive') && w.includes('expiresAt'),
      ),
    ).toBe(true);
    expect(warns.some(w => w.includes('k-hash-dup') && w.includes('other-id-same-hash') && w.includes('id'))).toBe(
      true,
    );
    expect(warns.some(w => w.includes('k-same'))).toBe(false);
    expect(resolveCliExitCode(counts)).toBe(2);
  });

  it('flags non-default active target-only admin keys and target-only non-admin keys', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), '[]');

    const pg = createFakePostgresTarget();
    pg.apiKeys.set('custom-admin-1', {
      id: 'custom-admin-1',
      name: 'Rogue Admin',
      keyHash: 'hash-custom-admin',
      keyPrefix: 'owa_k1_rogue',
      role: 'admin',
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    });
    pg.apiKeys.set('extra-op-1', {
      id: 'extra-op-1',
      name: 'Extra Operator',
      keyHash: 'hash-extra-op',
      keyPrefix: 'owa_k1_extop',
      role: 'operator',
      isActive: true,
      expiresAt: null,
      createdAt: new Date('2026-12-16T00:00:00.000Z'),
    });

    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect(counts.targetOnlyApiKeyIds).toEqual(['custom-admin-1']);
    expect(counts.targetOnlyOtherApiKeyIds).toEqual(['extra-op-1']);
    expect(warns.some(w => w.includes('custom-admin-1') && w.includes('Rogue Admin'))).toBe(true);
    expect(warns.some(w => w.includes('extra-op-1') && w.includes('role=operator'))).toBe(true);
    expect(resolveCliExitCode(counts)).toBe(2);

    // Resolved as the runbook says: one key revoked, the other expired. A re-run reports neither.
    pg.apiKeys.get('custom-admin-1')!.isActive = false;
    pg.apiKeys.get('extra-op-1')!.expiresAt = new Date(Date.now() - 60_000);
    const rerun = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: () => undefined,
    });

    expect(rerun.targetOnlyApiKeyIds).toEqual([]);
    expect(rerun.targetOnlyOtherApiKeyIds).toEqual([]);
    expect(resolveCliExitCode(rerun)).toBe(0);
  });

  it('compares plugin_kv conflicts across all passes without intra-run false drift and detects target-only rows', async () => {
    const db = openSqliteWrite(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE "plugin_kv" (
          "pluginId" varchar(120) NOT NULL,
          "storageKey" varchar(255) NOT NULL,
          "valueJson" text,
          "byteSize" integer,
          "updatedAt" datetime,
          PRIMARY KEY ("pluginId", "storageKey")
        );
        INSERT INTO "plugin_kv" ("pluginId", "storageKey", "valueJson", "byteSize", "updatedAt") VALUES
          ('p1', 'same-semantic', '{"a":1,"b":2}', 13, '2026-01-01 00:00:00'),
          ('p1', 'drift-sql', '{"cursor":10}', 13, '2026-01-01 00:00:00');
      `);
    } finally {
      db.close();
    }

    const pluginsDir = path.join(dataDir, 'plugins');
    const p1Dir = path.join(pluginsDir, 'p1');
    const p2Dir = path.join(pluginsDir, 'p2');
    fs.mkdirSync(p1Dir, { recursive: true });
    fs.mkdirSync(p2Dir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), '[]');
    // Same key as SQLite p1/same-semantic with different local value -> intra-run duplicate, no false target drift.
    fs.writeFileSync(path.join(p1Dir, encodeKeyFileName('same-semantic')), JSON.stringify({ a: 99, b: 99 }));
    fs.writeFileSync(path.join(p2Dir, encodeKeyFileName('drift-encoded')), JSON.stringify({ token: 'src' }));
    fs.writeFileSync(path.join(p2Dir, 'drift-legacy.json'), JSON.stringify({ v: 'src' }));

    const pg = createFakePostgresTarget();
    pg.pluginKv.set('p1\u0000same-semantic', {
      pluginId: 'p1',
      storageKey: 'same-semantic',
      valueJson: '{ "b": 2, "a": 1 }',
      byteSize: 18,
      updatedAt: new Date(),
    });
    pg.pluginKv.set('p1\u0000drift-sql', {
      pluginId: 'p1',
      storageKey: 'drift-sql',
      valueJson: '{"cursor":999}',
      byteSize: 14,
      updatedAt: new Date(),
    });
    pg.pluginKv.set('p2\u0000drift-encoded', {
      pluginId: 'p2',
      storageKey: 'drift-encoded',
      valueJson: '{"token":"pg"}',
      byteSize: 14,
      updatedAt: new Date(),
    });
    pg.pluginKv.set('p2\u0000drift-legacy', {
      pluginId: 'p2',
      storageKey: 'drift-legacy',
      valueJson: '{"v":"pg"}',
      byteSize: 10,
      updatedAt: new Date(),
    });
    pg.pluginKv.set('p3\u0000pg-only-key', {
      pluginId: 'p3',
      storageKey: 'pg-only-key',
      valueJson: '{"only":"pg"}',
      byteSize: 13,
      updatedAt: new Date(),
    });

    const warns: string[] = [];
    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      log: () => undefined,
      warn: m => warns.push(m),
    });

    expect(counts.pluginKvMismatches).toEqual(['p1:drift-sql', 'p2:drift-encoded', 'p2:drift-legacy']);
    expect(counts.targetOnlyPluginKvKeys).toEqual(['p3:pg-only-key']);
    expect(warns.some(w => w.includes('same-semantic'))).toBe(false);
    expect(warns.some(w => w.includes('p3, pg-only-key'))).toBe(true);
    expect(resolveCliExitCode(counts)).toBe(2);
  });

  describe('runCli exit codes', () => {
    it.each([
      [0, undefined, []],
      [1, undefined, [[1]]],
      [2, 2, []],
    ])('leaves the process with the result %i', (code, exitCode, exits) => {
      const before = process.exitCode;
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      try {
        process.exitCode = undefined;
        exitWith(code);
        const after = process.exitCode;
        expect(exit.mock.calls).toEqual(exits);
        if (code !== 1) expect(after).toBe(exitCode);
      } finally {
        process.exitCode = before;
        exit.mockRestore();
      }
    });

    const emptyCounts = () => ({
      apiKeys: { read: 0, inserted: 0, skipped: 0 },
      auditLogs: { read: 0, inserted: 0, skipped: 0 },
      pluginRegistry: { read: 0, inserted: 0, skipped: 0 },
      pluginKv: { read: 0, inserted: 0, skipped: 0 },
      pluginRegistryKept: [],
      pluginRegistryReplaced: [],
      targetOnlyApiKeyIds: [],
      targetOnlyOtherApiKeyIds: [],
      apiKeyMismatches: [],
      apiKeyInvalidExpiresAtIds: [],
      pluginKvMismatches: [],
      targetOnlyPluginKvKeys: [],
      writeErrors: [],
    });

    const makeFakeDataSource = () => {
      const runner = {
        connect: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue([]),
      };
      const ds = {
        createQueryRunner: jest.fn(() => runner),
        destroy: jest.fn().mockResolvedValue(undefined),
      };
      return { ds, runner };
    };

    it('returns 0 on --help and on clean migration', async () => {
      const logs: string[] = [];
      const helpCode = await runCli({
        argv: ['--help'],
        loadEnv: () => undefined,
        log: m => logs.push(m),
        error: () => undefined,
      });
      expect(helpCode).toBe(0);
      expect(logs[0]).toContain('Usage:');

      const { ds, runner } = makeFakeDataSource();
      const db = openSqliteWrite(sqlitePath);
      db.close();
      fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'plugins', 'registry.json'), '[]');
      const pg = createFakePostgresTarget();
      runner.query.mockImplementation((sql: string, params?: unknown[]) => pg.target.query(sql, params));

      const cleanCode = await runCli({
        argv: ['--sqlite', sqlitePath, '--data-dir', dataDir],
        env: { MAIN_DATABASE_TYPE: 'postgres' },
        loadEnv: () => undefined,
        createDataSource: jest.fn().mockResolvedValue(ds),
        log: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      });
      expect(cleanCode).toBe(0);
      expect(runner.release).toHaveBeenCalledTimes(1);
      expect(ds.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns 1 on invalid CLI args, non-postgres MAIN_DATABASE_TYPE, or missing sqlite file', async () => {
      const errors: string[] = [];
      expect(
        await runCli({
          argv: ['--unknown-flag'],
          loadEnv: () => undefined,
          error: m => errors.push(m),
        }),
      ).toBe(1);
      expect(
        await runCli({
          argv: [],
          env: { MAIN_DATABASE_TYPE: 'sqlite' },
          loadEnv: () => undefined,
          error: m => errors.push(m),
        }),
      ).toBe(1);

      const { ds } = makeFakeDataSource();
      expect(
        await runCli({
          argv: ['--sqlite', path.join(tmpDir, 'missing.sqlite'), '--data-dir', dataDir],
          env: { MAIN_DATABASE_TYPE: 'postgres' },
          loadEnv: () => undefined,
          createDataSource: jest.fn().mockResolvedValue(ds),
          log: () => undefined,
          warn: () => undefined,
          error: m => errors.push(m),
        }),
      ).toBe(1);
      expect(ds.destroy).toHaveBeenCalledTimes(1);
      expect(errors).toHaveLength(3);
    });

    it.each([
      ['pluginRegistryKept', { pluginRegistryKept: ['baileys'] }],
      ['targetOnlyApiKeyIds', { targetOnlyApiKeyIds: ['admin-1'] }],
      ['targetOnlyOtherApiKeyIds', { targetOnlyOtherApiKeyIds: ['op-1'] }],
      ['apiKeyMismatches', { apiKeyMismatches: ['key-1'] }],
      ['apiKeyInvalidExpiresAtIds', { apiKeyInvalidExpiresAtIds: ['key-bad-exp'] }],
      ['pluginKvMismatches', { pluginKvMismatches: ['p1:k1'] }],
      ['targetOnlyPluginKvKeys', { targetOnlyPluginKvKeys: ['p2:k2'] }],
    ] as const)('returns 2 when %s reports drift', async (_label, patch) => {
      const { ds } = makeFakeDataSource();
      const code = await runCli({
        argv: ['--sqlite', sqlitePath, '--data-dir', dataDir],
        env: { MAIN_DATABASE_TYPE: 'postgres' },
        loadEnv: () => undefined,
        createDataSource: jest.fn().mockResolvedValue(ds),
        migrate: jest.fn().mockResolvedValue({ ...emptyCounts(), ...patch }),
        log: () => undefined,
        error: () => undefined,
      });
      expect(code).toBe(2);
    });

    it('returns 1 when writeErrors are recorded even alongside drift', async () => {
      const { ds } = makeFakeDataSource();
      const code = await runCli({
        argv: ['--sqlite', sqlitePath, '--data-dir', dataDir],
        env: { MAIN_DATABASE_TYPE: 'postgres' },
        loadEnv: () => undefined,
        createDataSource: jest.fn().mockResolvedValue(ds),
        migrate: jest.fn().mockResolvedValue({
          ...emptyCounts(),
          pluginRegistryKept: ['baileys'],
          writeErrors: ['plugin_kv:p1:k1'],
        }),
        log: () => undefined,
        error: () => undefined,
      });
      expect(code).toBe(1);
    });
  });

  it('inserts a --replace-plugin row inside the lock when it was deleted before the lock was acquired', async () => {
    const db = openSqliteWrite(sqlitePath);
    db.close();
    fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'registry.json'),
      JSON.stringify([{ id: 'baileys', activeSessions: ['s1'] }]),
    );

    let locked = false;
    const pg = createFakePostgresTarget({
      onQuery: sql => {
        if (sql.startsWith('LOCK TABLE "plugin_registry"')) {
          locked = true;
          pg.pluginRegistry.delete('baileys');
        }
      },
    });
    pg.pluginRegistry.set('baileys', {
      pluginId: 'baileys',
      entryJson: JSON.stringify({ id: 'baileys' }),
      updatedAt: new Date(),
    });

    const counts = await migrateMainSqliteToPostgres({
      sqlitePath,
      dataDir,
      target: pg.target,
      replacePluginIds: ['baileys'],
      log: () => undefined,
      warn: () => undefined,
    });

    expect(locked).toBe(true);
    expect(counts.pluginRegistryReplaced).toEqual(['baileys']);
    expect(JSON.parse(pg.pluginRegistry.get('baileys')!.entryJson as string)).toEqual({
      id: 'baileys',
      activeSessions: ['s1'],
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
      expect.stringContaining('node dist/database/migrate-main-sqlite-to-postgres.js'),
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

  it('schema-qualifies all target PostgreSQL tables when target carries custom schema options', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-mig-schema-'));
    try {
      const sqlitePath = path.join(dir, 'main.sqlite');
      const db = openSqliteWrite(sqlitePath);
      try {
        db.exec(`
          CREATE TABLE "api_keys" (
            "id" varchar PRIMARY KEY, "name" varchar, "keyHash" varchar, "keyPrefix" varchar,
            "role" varchar, "allowedIps" text, "allowedSessions" text,
            "isActive" integer, "expiresAt" datetime, "lastUsedAt" datetime,
            "usageCount" integer, "createdAt" datetime, "updatedAt" datetime
          );
          CREATE TABLE "audit_logs" (
            "id" varchar PRIMARY KEY, "action" varchar, "severity" varchar, "apiKeyId" varchar,
            "apiKeyName" varchar, "sessionId" varchar, "sessionName" varchar, "ipAddress" varchar,
            "userAgent" varchar, "method" varchar, "path" varchar, "statusCode" integer,
            "metadata" text, "errorMessage" text, "createdAt" datetime
          );
          CREATE TABLE "plugin_registry" ("pluginId" varchar PRIMARY KEY, "entryJson" text, "updatedAt" datetime);
          CREATE TABLE "plugin_kv" ("pluginId" varchar, "storageKey" varchar, "valueJson" text, "byteSize" integer, "updatedAt" datetime);
          INSERT INTO "api_keys" VALUES ('k1','Admin','h1','ow_','admin',NULL,NULL,1,NULL,NULL,0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
          INSERT INTO "audit_logs" VALUES ('a1','boot','info',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,200,NULL,NULL,'2026-01-01T00:00:00.000Z');
          INSERT INTO "plugin_registry" VALUES ('p1','{"id":"p1","enabled":true,"config":{"a":1}}','2026-01-01T00:00:00.000Z');
          INSERT INTO "plugin_kv" VALUES ('p1','k','{"v":1}',7,'2026-01-01T00:00:00.000Z');
        `);
      } finally {
        db.close();
      }

      const statements: string[] = [];
      const target: PostgresQueryTarget = {
        dataSource: { options: { type: 'postgres', schema: 'custom_main' } },
        query: jest.fn((sql: string) => {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          statements.push(normalized);
          if (normalized.includes('INSERT INTO "custom_main"."plugin_registry"')) return Promise.resolve([]);
          if (normalized.includes('SELECT "entryJson" FROM "custom_main"."plugin_registry"')) {
            return Promise.resolve([{ entryJson: JSON.stringify({ id: 'p1', enabled: false, config: { a: 2 } }) }]);
          }
          if (normalized.startsWith('INSERT INTO')) return Promise.resolve([{ id: 'ok' }]);
          return Promise.resolve([]);
        }),
      };

      await migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir: dir,
        target,
        replacePluginIds: ['p1'],
        log: () => undefined,
        warn: () => undefined,
      });

      expect(statements.some(s => s.includes('INSERT INTO "custom_main"."api_keys"'))).toBe(true);
      expect(statements.some(s => s.includes('FROM "custom_main"."api_keys"'))).toBe(true);
      expect(statements.some(s => s.includes('INSERT INTO "custom_main"."audit_logs"'))).toBe(true);
      expect(statements.some(s => s.includes('INSERT INTO "custom_main"."plugin_registry"'))).toBe(true);
      expect(statements.some(s => s.includes('LOCK TABLE "custom_main"."plugin_registry"'))).toBe(true);
      expect(statements.some(s => s.includes('UPDATE "custom_main"."plugin_registry"'))).toBe(true);
      expect(statements.some(s => s.includes('INSERT INTO "custom_main"."plugin_kv"'))).toBe(true);
      expect(statements.some(s => s.includes('FROM "custom_main"."plugin_kv"'))).toBe(true);
      expect(
        statements.every(
          s => !/(?:FROM|INTO|UPDATE|LOCK TABLE)\s+"(api_keys|audit_logs|plugin_registry|plugin_kv)"/.test(s),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
