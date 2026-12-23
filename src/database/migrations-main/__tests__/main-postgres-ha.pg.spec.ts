/* istanbul ignore file -- PG-gated: only runs under DATABASE_TYPE=postgres (test-postgres CI job);
   skipped in the default test job, so its lines would be unread and skew the global coverage gate. */
import 'reflect-metadata';
import * as fs from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { lastValueFrom, of } from 'rxjs';
import { DataSource, DataSourceOptions } from 'typeorm';
import type { ConfigService } from '@nestjs/config';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import { Reflector } from '@nestjs/core';

const POSTGRES_ENABLED = process.env.DATABASE_TYPE === 'postgres';
const REDIS_LIVE_ENABLED = Boolean(process.env.REDIS_HOST);

// Ensure main entity decorators resolve mainDateColumnType() to 'timestamp' when this PG spec runs
// under DATABASE_TYPE=postgres even if the caller did not also export MAIN_DATABASE_TYPE=postgres.
const ORIGINAL_MAIN_DB_TYPE = process.env.MAIN_DATABASE_TYPE;
if (POSTGRES_ENABLED) {
  process.env.MAIN_DATABASE_TYPE = 'postgres';
}

/* eslint-disable @typescript-eslint/no-require-imports */
const { createMainDataSource, mainConnectionOptions, POSTGRES_MAIN_MIGRATIONS_TABLE } =
  require('../../main-connection') as typeof import('../../main-connection');
const { createBootDataSource } = require('../../pg-boot-migrations') as typeof import('../../pg-boot-migrations');
const { ApiKey, ApiKeyRole } =
  require('../../../modules/auth/entities/api-key.entity') as typeof import('../../../modules/auth/entities/api-key.entity');
const { BrowserSession } =
  require('../../../modules/auth/entities/browser-session.entity') as typeof import('../../../modules/auth/entities/browser-session.entity');
const { AuthService } =
  require('../../../modules/auth/auth.service') as typeof import('../../../modules/auth/auth.service');
const { ActiveKeyIndex } =
  require('../../../modules/auth/active-key-index') as typeof import('../../../modules/auth/active-key-index');
const { BrowserSessionService } =
  require('../../../modules/auth/browser-session.service') as typeof import('../../../modules/auth/browser-session.service');
const { BROWSER_SESSION_COOKIE_NAME } =
  require('../../../modules/auth/browser-session.util') as typeof import('../../../modules/auth/browser-session.util');
const { SessionProxyInterceptor } =
  require('../../../modules/session/session-proxy.interceptor') as typeof import('../../../modules/session/session-proxy.interceptor');
const { PluginStorageService, PluginRegistryWriteError } =
  require('../../../core/plugins/plugin-storage.service') as typeof import('../../../core/plugins/plugin-storage.service');
const { migrateMainSqliteToPostgres } =
  require('../../migrate-main-sqlite-to-postgres') as typeof import('../../migrate-main-sqlite-to-postgres');
const { PluginLoaderService } =
  require('../../../core/plugins/plugin-loader.service') as typeof import('../../../core/plugins/plugin-loader.service');
const { HookManager } = require('../../../core/hooks') as typeof import('../../../core/hooks');
const { PluginStatus, PluginType } =
  require('../../../core/plugins/plugin.interfaces') as typeof import('../../../core/plugins/plugin.interfaces');
const { PluginRegistryEntity } =
  require('../../../core/plugins/entities/plugin-registry.entity') as typeof import('../../../core/plugins/entities/plugin-registry.entity');
const { PluginKvEntity } =
  require('../../../core/plugins/entities/plugin-kv.entity') as typeof import('../../../core/plugins/entities/plugin-kv.entity');
const { CacheService } =
  require('../../../common/cache/cache.service') as typeof import('../../../common/cache/cache.service');
/* eslint-enable @typescript-eslint/no-require-imports */

// Keep references alive so entity decorators evaluate while MAIN_DATABASE_TYPE='postgres'.
void PluginRegistryEntity;
void PluginKvEntity;

const TEST_SCHEMA = 'openwa_main_ha_test';

function pgBaseConnection() {
  return {
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'openwa',
    password: process.env.DATABASE_PASSWORD || 'openwa',
    database: process.env.DATABASE_NAME || 'openwa',
  };
}

function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const base = pgBaseConnection();
  const map: Record<string, unknown> = {
    'database.type': 'postgres',
    'database.host': base.host,
    'database.port': base.port,
    'database.username': base.username,
    'database.password': base.password,
    'database.name': base.database,
    'database.schema': TEST_SCHEMA,
    'database.ssl': false,
    'database.sslRejectUnauthorized': true,
    'database.poolSize': 10,
    'database.statementTimeoutMs': 30000,
    'database.idleTimeoutMs': 30000,
    'database.connectionTimeoutMs': 10000,
    'database.logging': false,
    'session.proxyTimeoutMs': 5000,
    'session.proxySecret': '',
    ...overrides,
  };
  return {
    get: <T>(key: string, defaultValue?: T): T => (key in map ? (map[key] as T) : (defaultValue as T)),
  } as unknown as ConfigService;
}

function makeUsageTrackerStub() {
  return {
    record: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    forget: jest.fn(),
    clear: jest.fn(),
  } as never;
}

function makeModuleRefStub(): ModuleRef {
  return {
    get: jest.fn(() => undefined),
  } as unknown as ModuleRef;
}

/** Deterministic in-process pub/sub bus mirroring CacheService.publish/subscribe for Redis-free CI jobs. */
class InMemoryPubSubBus {
  private readonly channels = new Map<string, Set<(msg: string) => void>>();

  createClient(): InstanceType<typeof CacheService> {
    return {
      isEnabled: () => true,
      publish: (channel: string, message: string) => {
        for (const listener of this.channels.get(channel) ?? []) {
          listener(message);
        }
        return Promise.resolve(true);
      },
      subscribe: (channel: string, listener: (message: string) => void) => {
        let listeners = this.channels.get(channel);
        if (!listeners) {
          listeners = new Set();
          this.channels.set(channel, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners?.delete(listener);
        };
      },
    } as unknown as InstanceType<typeof CacheService>;
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

(POSTGRES_ENABLED ? describe : describe.skip)('Multi-replica HA on PostgreSQL main database', () => {
  let admin: DataSource;
  let savedPepper: string | undefined;
  let savedMasterKey: string | undefined;
  let savedBootstrapFile: string | undefined;

  beforeAll(async () => {
    savedPepper = process.env.API_KEY_PEPPER;
    savedMasterKey = process.env.API_MASTER_KEY;
    savedBootstrapFile = process.env.BOOTSTRAP_KEY_FILE;
    process.env.API_KEY_PEPPER = 'ha-test-shared-pepper-32-chars!!';

    admin = new DataSource({ type: 'postgres', ...pgBaseConnection() });
    await admin.initialize();
  }, 60_000);

  beforeEach(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  }, 60_000);

  afterAll(async () => {
    if (ORIGINAL_MAIN_DB_TYPE !== undefined) process.env.MAIN_DATABASE_TYPE = ORIGINAL_MAIN_DB_TYPE;
    else delete process.env.MAIN_DATABASE_TYPE;
    if (savedPepper !== undefined) process.env.API_KEY_PEPPER = savedPepper;
    else delete process.env.API_KEY_PEPPER;
    if (savedMasterKey !== undefined) process.env.API_MASTER_KEY = savedMasterKey;
    else delete process.env.API_MASTER_KEY;
    if (savedBootstrapFile !== undefined) process.env.BOOTSTRAP_KEY_FILE = savedBootstrapFile;
    else delete process.env.BOOTSTRAP_KEY_FILE;

    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => undefined);
      await admin.destroy();
    }
  });

  it('runs main migrations on migrations_main separately from data migrations, serializes 2 replicas, and pins UTC', async () => {
    const config = makeConfig();
    const mainOpts = mainConnectionOptions(config);
    expect((mainOpts as { migrationsTableName?: string }).migrationsTableName).toBe(POSTGRES_MAIN_MIGRATIONS_TABLE);

    // Boot data migrations and TWO concurrent main replicas into the exact same schema.
    const dataOpts: DataSourceOptions = {
      type: 'postgres',
      ...pgBaseConnection(),
      migrations: [path.join(__dirname, '..', '..', 'migrations', '*{.ts,.js}')],
      extra: { options: `-c search_path=${TEST_SCHEMA},public` },
    };

    const [dataDs, mainReplicaA, mainReplicaB] = await Promise.all([
      createBootDataSource(dataOpts),
      createMainDataSource(mainOpts),
      createMainDataSource(mainOpts),
    ]);

    try {
      const dataLedger = await dataDs.query<Array<{ name: string }>>('SELECT name FROM "migrations"');
      const mainLedger = await mainReplicaA.query<Array<{ name: string }>>(
        `SELECT name FROM "${POSTGRES_MAIN_MIGRATIONS_TABLE}"`,
      );

      expect(dataLedger.length).toBe(dataDs.migrations.length);
      expect(mainLedger.length).toBe(mainReplicaA.migrations.length);
      expect(new Set(mainLedger.map(r => r.name)).size).toBe(mainReplicaA.migrations.length);

      // Ledgers must not overlap.
      const dataNames = new Set(dataLedger.map(r => r.name));
      for (const row of mainLedger) {
        expect(dataNames.has(row.name)).toBe(false);
      }

      // Verify UTC timezone pin on pooled connections.
      const tzRows = await mainReplicaA.query<Array<{ TimeZone: string }>>('SHOW TimeZone');
      expect(tzRows[0]?.TimeZone).toBe('UTC');
    } finally {
      await Promise.allSettled([dataDs.destroy(), mainReplicaA.destroy(), mainReplicaB.destroy()]);
    }
  }, 120_000);

  it('serializes concurrent 2-replica AuthService bootstrap with pg_advisory_xact_lock and enforces last-admin guard on Postgres', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-auth-'));
    process.env.API_MASTER_KEY = 'openwa_ha_shared_master_key_32_characters_long';
    process.env.BOOTSTRAP_KEY_FILE = path.join(tmpDir, '.api-key');

    const config = makeConfig();
    const [dsA, dsB] = await Promise.all([
      createMainDataSource(mainConnectionOptions(config)),
      createMainDataSource(mainConnectionOptions(config)),
    ]);

    try {
      const repoA = dsA.getRepository(ApiKey);
      const repoB = dsB.getRepository(ApiKey);
      const authA = new AuthService(repoA, makeUsageTrackerStub(), makeModuleRefStub());
      const authB = new AuthService(repoB, makeUsageTrackerStub(), makeModuleRefStub());

      // Concurrent first boot on an empty api_keys table must not crash or create duplicate admin keys.
      await Promise.all([authA.onModuleInit(), authB.onModuleInit()]);

      const allKeys = await repoA.find();
      expect(allKeys).toHaveLength(1);
      expect(allKeys[0].role).toBe(ApiKeyRole.ADMIN);
      expect(allKeys[0].isActive).toBe(true);

      // Last-admin protection (exercises `isActive = TRUE` and native Date comparison on Postgres timestamp).
      await expect(authA.revoke(allKeys[0].id)).rejects.toThrow(/last active admin/i);
      await expect(authA.delete(allKeys[0].id)).rejects.toThrow(/last active admin/i);
      await expect(authA.update(allKeys[0].id, { role: ApiKeyRole.OPERATOR })).rejects.toThrow(/last active admin/i);

      // An expired or shorter-lived second admin must NOT unlock revoking the non-expiring first admin.
      const expiredAdmin = await authA.createApiKey({
        name: 'Expired Admin',
        role: ApiKeyRole.ADMIN,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      await expect(authA.revoke(allKeys[0].id)).rejects.toThrow(/last active admin/i);

      const temporaryAdmin = await authA.createApiKey({
        name: 'Temporary Admin',
        role: ApiKeyRole.ADMIN,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
      await expect(authA.revoke(allKeys[0].id)).rejects.toThrow(/no other admin key lasts as long/i);

      // A non-expiring second admin unlocks revoking the first admin.
      const validAdmin = await authA.createApiKey({
        name: 'Valid Admin',
        role: ApiKeyRole.ADMIN,
      });
      await expect(authA.revoke(allKeys[0].id)).resolves.toMatchObject({ id: allKeys[0].id, isActive: false });

      // Validating raw keys on replica B works seamlessly against shared Postgres.
      const validated = await authB.validateApiKey(validAdmin.rawKey);
      expect(validated?.id).toBe(validAdmin.apiKey.id);
      const validatedTemp = await authB.validateApiKey(temporaryAdmin.rawKey);
      expect(validatedTemp?.id).toBe(temporaryAdmin.apiKey.id);
      await expect(authB.validateApiKey(expiredAdmin.rawKey)).rejects.toThrow(/expired/i);

      // Concurrent 2-admin revoke across 2 replicas must serialize via pg_advisory_xact_lock
      // so MVCC snapshot isolation can never leave zero usable admin keys.
      const peerAdmin = await authA.createApiKey({ name: 'Peer Admin', role: ApiKeyRole.ADMIN });
      const concurrent = await Promise.allSettled([
        authA.revoke(validAdmin.apiKey.id),
        authB.revoke(peerAdmin.apiKey.id),
      ]);
      const fulfilled = concurrent.filter(r => r.status === 'fulfilled');
      const rejected = concurrent.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0].reason)).toMatch(/last active admin/i);
      const survivingUsableAdmins = (await repoA.find({ where: { role: ApiKeyRole.ADMIN, isActive: true } })).filter(
        k => k.expiresAt === null,
      );
      expect(survivingUsableAdmins).toHaveLength(1);
    } finally {
      await Promise.allSettled([dsA.destroy(), dsB.destroy()]);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      delete process.env.API_MASTER_KEY;
      delete process.env.BOOTSTRAP_KEY_FILE;
    }
  }, 120_000);

  it('validates BrowserSession cookies across replicas and forwards them through SessionProxyInterceptor on Postgres main', async () => {
    const config = makeConfig();
    const [dsA, dsB] = await Promise.all([
      createMainDataSource(mainConnectionOptions(config)),
      createMainDataSource(mainConnectionOptions(config)),
    ]);

    const authA = new AuthService(dsA.getRepository(ApiKey), makeUsageTrackerStub(), makeModuleRefStub());
    const authB = new AuthService(dsB.getRepository(ApiKey), makeUsageTrackerStub(), makeModuleRefStub());
    const sessionsA = new BrowserSessionService(
      dsA.getRepository(BrowserSession),
      authA,
      makeModuleRefStub(),
      undefined,
      config,
    );
    const sessionsB = new BrowserSessionService(
      dsB.getRepository(BrowserSession),
      authB,
      makeModuleRefStub(),
      undefined,
      config,
    );

    const seenOnPeer: Array<{ cookie?: string; csrf?: string; resolvedApiKeyId?: string }> = [];
    const peerErrors: unknown[] = [];
    const peer = http.createServer((req, res) => {
      const rawCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
      const tokenMatch = new RegExp(`(?:^|;\\s*)${BROWSER_SESSION_COOKIE_NAME}=([^;]+)`).exec(rawCookie);
      const rawToken = tokenMatch ? decodeURIComponent(tokenMatch[1]) : '';
      void sessionsB.validateSessionToken(rawToken).then(
        validated => {
          seenOnPeer.push({
            cookie: rawCookie,
            csrf: typeof req.headers['x-requested-with'] === 'string' ? req.headers['x-requested-with'] : undefined,
            resolvedApiKeyId: validated?.apiKey.id,
          });
          res.writeHead(validated ? 200 : 401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ authenticated: Boolean(validated), apiKeyId: validated?.apiKey.id ?? null }));
        },
        (err: unknown) => {
          peerErrors.push(err);
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end();
        },
      );
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const { apiKey } = await authA.createApiKey({ name: 'Dashboard Key', role: ApiKeyRole.ADMIN });
      const { token } = await sessionsA.createSession(apiKey);

      const sid = '3f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a3c';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector,
        {} as never,
        {
          nodeId: 'replica-a',
          nodeUrl: 'http://127.0.0.1:2785',
          findLiveOwner: jest.fn().mockResolvedValue({
            id: sid,
            nodeId: 'replica-b',
            nodeUrl: peerUrl,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          }),
          findPairedNode: jest.fn().mockResolvedValue(null),
        } as never,
        config,
      );

      const res = {
        status: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        send: jest.fn(),
        end: jest.fn(),
      };
      const req = {
        method: 'POST',
        originalUrl: `/api/sessions/${sid}/messages/send-text`,
        params: { sessionId: sid },
        headers: {
          cookie: `other_app=secret; ${BROWSER_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; theme=dark`,
          'x-requested-with': 'OpenWA-Dashboard',
          'content-type': 'application/json',
        },
        body: { text: 'hello' },
        socket: { remoteAddress: '127.0.0.1' },
      };
      const context = {
        getType: () => 'http',
        getClass: () => class {},
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
      } as unknown as ExecutionContext;
      const next: CallHandler = { handle: () => of('local') };

      await lastValueFrom(await interceptor.intercept(context, next), { defaultValue: undefined });

      expect(peerErrors).toEqual([]);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(seenOnPeer).toHaveLength(1);
      expect(seenOnPeer[0].cookie).toBe(`${BROWSER_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`);
      expect(seenOnPeer[0].csrf).toBe('OpenWA-Dashboard');
      expect(seenOnPeer[0].resolvedApiKeyId).toBe(apiKey.id);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
      await Promise.allSettled([dsA.destroy(), dsB.destroy()]);
    }
  }, 120_000);

  it('hydrates plugin_registry (including one-time registry.json seed), persists durable updates with rollback, and enforces plugin_kv CRUD + quota', async () => {
    const tmpDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-plg-a-'));
    const tmpDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-plg-b-'));
    fs.mkdirSync(path.join(tmpDirA, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDirA, 'plugins', 'registry.json'),
      JSON.stringify([
        {
          id: 'seeded-plugin',
          type: PluginType.EXTENSION,
          name: 'Seeded Plugin',
          version: '1.0.0',
          status: PluginStatus.INSTALLED,
          config: { baseUrl: 'https://seed.example' },
          builtIn: false,
          enabledByOperator: true,
          installedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]),
    );

    const configA = makeConfig({ dataDir: tmpDirA, 'plugins.storageMaxBytes': 120 });
    const configB = makeConfig({ dataDir: tmpDirB, 'plugins.storageMaxBytes': 120 });
    const [dsA, dsB] = await Promise.all([
      createMainDataSource(mainConnectionOptions(configA)),
      createMainDataSource(mainConnectionOptions(configB)),
    ]);

    const storageA = new PluginStorageService(configA, dsA);
    const storageB = new PluginStorageService(configB, dsB);

    try {
      // Replica A imports local registry.json into empty plugin_registry table.
      await storageA.onModuleInit();
      expect(storageA.getPluginEntry('seeded-plugin')?.config).toEqual({ baseUrl: 'https://seed.example' });
      expect(storageA.getPluginEntry('seeded-plugin')?.enabledByOperator).toBe(true);

      // Replica B (no local registry.json) hydrates the exact same entry from PostgreSQL.
      await storageB.onModuleInit();
      expect(storageB.getPluginEntry('seeded-plugin')?.config).toEqual({ baseUrl: 'https://seed.example' });

      // Durable update on replica A is visible in Postgres and reloadable on replica B.
      await storageA.setPluginConfigDurable(
        'seeded-plugin',
        { baseUrl: 'https://updated.example' },
        { mustPersist: true },
      );
      await storageA.setPluginSessionsDurable('seeded-plugin', ['sess-1', 'sess-2'], { mustPersist: true });
      await storageB.reloadRegistryFromDb('seeded-plugin');
      expect(storageB.getPluginConfig('seeded-plugin')).toEqual({ baseUrl: 'https://updated.example' });
      expect(storageB.getPluginSessions('seeded-plugin')).toEqual(['sess-1', 'sess-2']);

      // Rollback on DB error when mustPersist=true leaves in-memory state untouched, and a concurrent
      // succeeding write queued right behind a failed write never leaks the failed field into Postgres.
      const querySpy = jest.spyOn(dsA, 'query').mockRejectedValueOnce(new Error('simulated DB outage'));
      const failingWrite = storageA.setPluginConfigDurable(
        'seeded-plugin',
        { baseUrl: 'https://failed.example' },
        { mustPersist: true },
      );
      const succeedingWrite = storageA.setPluginSessionsDurable('seeded-plugin', ['sess-9'], { mustPersist: true });
      await expect(failingWrite).rejects.toThrow(PluginRegistryWriteError);
      await expect(succeedingWrite).resolves.toBeUndefined();
      querySpy.mockRestore();

      expect(storageA.getPluginConfig('seeded-plugin')).toEqual({ baseUrl: 'https://updated.example' });
      expect(storageA.getPluginSessions('seeded-plugin')).toEqual(['sess-9']);
      await storageB.reloadRegistryFromDb('seeded-plugin');
      expect(storageB.getPluginConfig('seeded-plugin')).toEqual({ baseUrl: 'https://updated.example' });
      expect(storageB.getPluginSessions('seeded-plugin')).toEqual(['sess-9']);

      // Interleaved remote reload + local durable write: remote activeSessions update survives
      // when local queues a config write right after the remote write commits.
      await storageB.setPluginSessionsDurable('seeded-plugin', ['sess-remote'], { mustPersist: true });
      await Promise.all([
        storageA.reloadRegistryFromDb('seeded-plugin'),
        storageA.setPluginConfigDurable('seeded-plugin', { baseUrl: 'https://merged.example' }, { mustPersist: true }),
      ]);
      await storageB.reloadRegistryFromDb('seeded-plugin');
      expect(storageB.getPluginConfig('seeded-plugin')).toEqual({ baseUrl: 'https://merged.example' });
      expect(storageB.getPluginSessions('seeded-plugin')).toEqual(['sess-remote']);

      // Shared plugin_kv CRUD + prefix list + quota enforcement + deletePluginData across replicas.
      const kvA = storageA.createPluginStorage('seeded-plugin');
      const kvB = storageB.createPluginStorage('seeded-plugin');

      await kvA.set('chat:1', { count: 1 });
      await kvA.set('chat:2', { count: 2 });
      await kvA.set('meta:v', { ok: true });

      expect(await kvB.get('chat:1')).toEqual({ count: 1 });
      expect(await kvB.list('chat:')).toEqual(['chat:1', 'chat:2']);
      expect(await kvB.list()).toEqual(['chat:1', 'chat:2', 'meta:v']);

      // Overwriting an existing key excludes its previous byteSize from the quota calculation.
      await kvA.set('chat:1', { count: 9 });
      expect(await kvB.get('chat:1')).toEqual({ count: 9 });

      // Exceeding maxPluginStorageBytes (120 bytes) rejects cleanly.
      await expect(kvA.set('huge', { data: 'x'.repeat(200) })).rejects.toThrow(/storage quota exceeded/i);

      await kvB.delete('chat:2');
      expect(await kvA.get('chat:2')).toBeNull();
      expect(await kvA.list('chat:')).toEqual(['chat:1']);

      await storageA.deletePluginData('seeded-plugin');
      expect(await kvB.list()).toEqual([]);

      // Disjoint-field atomic patch across two live replicas without reloading in between:
      // Replica B updates activeSessions while Replica A updates config; both survive in Postgres.
      await storageA.setPluginConfigDurable(
        'seeded-plugin',
        { baseUrl: 'https://atomic-a.example' },
        { mustPersist: true },
      );
      await storageB.setPluginSessionsDurable('seeded-plugin', ['sess-atomic-b'], { mustPersist: true });
      expect(storageB.getPluginConfig('seeded-plugin')).toEqual({ baseUrl: 'https://atomic-a.example' });
      expect(storageB.getPluginSessions('seeded-plugin')).toEqual(['sess-atomic-b']);
      await storageA.reloadRegistryFromDb('seeded-plugin');
      expect(storageA.getPluginConfig('seeded-plugin')).toEqual({ baseUrl: 'https://atomic-a.example' });
      expect(storageA.getPluginSessions('seeded-plugin')).toEqual(['sess-atomic-b']);

      // clearOperatorSettingsDurable removes activeSessions/sessionConfig keys via jsonb key deletion.
      await storageA.setPluginSessionConfigDurable('seeded-plugin', { 'sess-atomic-b': { token: 'sec' } });
      await storageA.clearOperatorSettingsDurable('seeded-plugin', { mustPersist: true });
      await storageB.reloadRegistryFromDb('seeded-plugin');
      expect(storageB.getPluginEntry('seeded-plugin')?.activeSessions).toBeUndefined();
      expect(storageB.getPluginEntry('seeded-plugin')?.sessionConfig).toBeUndefined();
      expect(storageB.getPluginEntry('seeded-plugin')?.enabledByOperator).toBe(false);

      // Concurrent ensurePluginEntry boot insert + rolling version upgrade against real PostgreSQL.
      storageA.ensurePluginEntry(
        { id: 'boot-race', type: PluginType.EXTENSION, name: 'Boot Race', version: '1.0.0' },
        false,
        stored => ({ retries: 3, ...stored }),
      );
      storageB.ensurePluginEntry(
        { id: 'boot-race', type: PluginType.EXTENSION, name: 'Boot Race', version: '1.1.0' },
        false,
        stored => ({ retries: 3, ...stored }),
      );
      await Promise.all([storageA.flushRegistryWrites(), storageB.flushRegistryWrites()]);
      await storageA.reloadRegistryFromDb('boot-race');
      await storageB.reloadRegistryFromDb('boot-race');
      expect(storageA.getPluginEntry('boot-race')?.config).toEqual({ retries: 3 });
      expect(storageB.getPluginEntry('boot-race')?.config).toEqual({ retries: 3 });

      // Atomic default seeding under concurrent peer config write against real PostgreSQL:
      // Replica B seeds defaults while Replica A writes a new key, overrides one default, and sets explicit null.
      await storageA.setPluginConfigDurable(
        'boot-race',
        { endpoint: 'https://v1.example', timezone: null },
        { mustPersist: true },
      );
      await storageB.reloadRegistryFromDb('boot-race');

      const origQueryB = dsB.query.bind(dsB);
      let releaseSeedUpdate!: () => void;
      let seedUpdateStarted!: () => void;
      const seedStarted = new Promise<void>(resolve => (seedUpdateStarted = resolve));
      let gateSeedUpdate = true;
      const querySpyB = jest.spyOn(dsB, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
        if (gateSeedUpdate && /UPDATE (?:"[^"]+"\.)?"plugin_registry"/.test(sql) && sql.includes('jsonb_set')) {
          gateSeedUpdate = false;
          seedUpdateStarted();
          return new Promise(resolve => {
            releaseSeedUpdate = () => {
              void origQueryB(sql, params).then(resolve);
            };
          });
        }
        return origQueryB(sql, params);
      }) as typeof dsB.query);

      storageB.ensurePluginEntry(
        { id: 'boot-race', type: PluginType.EXTENSION, name: 'Boot Race', version: '1.2.0' },
        false,
        stored => ({ retries: 3, timeout: 5000, timezone: 'UTC', ...stored }),
      );
      await seedStarted;

      await storageA.setPluginConfigDurable(
        'boot-race',
        { endpoint: 'https://v2.example', timeout: 9000, timezone: null },
        { mustPersist: true },
      );

      releaseSeedUpdate();
      await storageB.flushRegistryWrites();
      querySpyB.mockRestore();

      await storageA.reloadRegistryFromDb('boot-race');
      expect(storageA.getPluginConfig('boot-race')).toEqual({
        retries: 3,
        timeout: 9000,
        timezone: null,
        endpoint: 'https://v2.example',
      });
      expect(storageB.getPluginConfig('boot-race')).toEqual({
        retries: 3,
        timeout: 9000,
        timezone: null,
        endpoint: 'https://v2.example',
      });

      // Non-object JSONB config (`config: null`) is repaired cleanly by the jsonb_typeof guard in SQL.
      await dsA.query(
        `UPDATE "plugin_registry"
         SET "entryJson" = jsonb_set("entryJson"::jsonb, '{config}', 'null'::jsonb, true)::text
         WHERE "pluginId" = $1`,
        ['boot-race'],
      );
      await storageB.reloadRegistryFromDb('boot-race');
      storageB.ensurePluginEntry(
        { id: 'boot-race', type: PluginType.EXTENSION, name: 'Boot Race', version: '1.2.0' },
        false,
        stored => ({ retries: 3, ...stored }),
      );
      await storageB.flushRegistryWrites();
      await storageA.reloadRegistryFromDb('boot-race');
      expect(storageA.getPluginConfig('boot-race')).toEqual({ retries: 3 });

      // Repairing `config: null` when schema defaults are empty (`{}`) still uses atomic SQL jsonb_set
      // so a concurrent peer config write between SELECT and UPDATE is preserved.
      await dsA.query(
        `UPDATE "plugin_registry"
         SET "entryJson" = jsonb_set("entryJson"::jsonb, '{config}', 'null'::jsonb, true)::text
         WHERE "pluginId" = $1`,
        ['boot-race'],
      );
      await storageB.reloadRegistryFromDb('boot-race');
      let releaseRepairUpdate!: () => void;
      let repairUpdateStarted!: () => void;
      const repairStarted = new Promise<void>(resolve => {
        repairUpdateStarted = resolve;
      });
      const origQueryB2 = dsB.query.bind(dsB);
      let pausedRepair = false;
      const querySpyB2 = jest.spyOn(dsB, 'query').mockImplementation(((sql: string, params?: unknown[]) => {
        if (!pausedRepair && /^UPDATE (?:"[^"]+"\.)?"plugin_registry"/.test(sql.replace(/\s+/g, ' ').trim())) {
          pausedRepair = true;
          repairUpdateStarted();
          return new Promise(resolve => {
            releaseRepairUpdate = () => {
              void origQueryB2(sql, params).then(resolve);
            };
          });
        }
        return origQueryB2(sql, params);
      }) as typeof dsB.query);

      storageB.ensurePluginEntry(
        { id: 'boot-race', type: PluginType.EXTENSION, name: 'Boot Race', version: '1.2.0' },
        false,
        stored => stored,
      );
      await repairStarted;
      await storageA.setPluginConfigDurable('boot-race', { apiKey: 'live-pg-secret' }, { mustPersist: true });
      releaseRepairUpdate();
      await storageB.flushRegistryWrites();
      querySpyB2.mockRestore();
      await storageA.reloadRegistryFromDb('boot-race');
      expect(storageA.getPluginConfig('boot-race')).toEqual({ apiKey: 'live-pg-secret' });
      expect(storageB.getPluginConfig('boot-race')).toEqual({ apiKey: 'live-pg-secret' });

      // Explicit undefined-valued object properties in config do not trigger a spurious remote notification.
      const undefListener = jest.fn();
      const unsubUndef = storageA.onRemoteRegistryChange(undefListener);
      await storageA.setPluginConfigDurable(
        'boot-race',
        { retries: 3, optionalKey: undefined, nested: { a: 1, b: undefined } },
        { mustPersist: true },
      );
      unsubUndef();
      expect(undefListener).not.toHaveBeenCalled();

      // Atomic per-session sessionConfig and activeSessions delta writes across two live replicas
      // without reloading between writes: concurrent sess-A (Replica A) and sess-B (Replica B) both survive.
      await Promise.all([
        storageA.updatePluginSessionConfigEntryDurable(
          'boot-race',
          'sess-A',
          { apiKey: 'secret-A', host: 'https://a.example' },
          { mustPersist: true },
        ),
        storageB.updatePluginSessionConfigEntryDurable(
          'boot-race',
          'sess-B',
          { apiKey: 'secret-B', host: 'https://b.example' },
          { mustPersist: true },
        ),
      ]);
      await storageA.reloadRegistryFromDb('boot-race');
      await storageB.reloadRegistryFromDb('boot-race');
      expect(storageA.getPluginSessionConfig('boot-race')).toEqual({
        'sess-A': { apiKey: 'secret-A', host: 'https://a.example' },
        'sess-B': { apiKey: 'secret-B', host: 'https://b.example' },
      });
      expect(storageB.getPluginSessionConfig('boot-race')).toEqual(storageA.getPluginSessionConfig('boot-race'));

      // Deleting one session entry keeps sibling sessions intact; deleting the last entry drops sessionConfig.
      const afterDeleteA = await storageA.updatePluginSessionConfigEntryDurable('boot-race', 'sess-A', undefined, {
        mustPersist: true,
      });
      expect(afterDeleteA?.sessionConfig).toEqual({
        'sess-B': { apiKey: 'secret-B', host: 'https://b.example' },
      });
      const afterDeleteB = await storageB.updatePluginSessionConfigEntryDurable('boot-race', 'sess-B', undefined, {
        mustPersist: true,
      });
      expect(afterDeleteB?.sessionConfig).toBeUndefined();
      await storageA.reloadRegistryFromDb('boot-race');
      expect(storageA.getPluginEntry('boot-race')?.sessionConfig).toBeUndefined();

      // Concurrent cross-replica activeSessions delta writes starting from implicit wildcard (undefined):
      // both concrete sessions survive after retiring '*'.
      await Promise.all([
        storageA.updatePluginSessionsDurable('boot-race', { add: ['sess-A'], retireWildcard: true }),
        storageB.updatePluginSessionsDurable('boot-race', { add: ['sess-B'], retireWildcard: true }),
      ]);
      await storageA.reloadRegistryFromDb('boot-race');
      expect(new Set(storageA.getPluginSessions('boot-race'))).toEqual(new Set(['sess-A', 'sess-B']));

      // Concurrent remove + add across replicas converges without resurrecting removed sessions.
      await Promise.all([
        storageA.updatePluginSessionsDurable('boot-race', { remove: ['sess-A'], retireWildcard: true }),
        storageB.updatePluginSessionsDurable('boot-race', { add: ['sess-C'], retireWildcard: true }),
      ]);
      await storageA.reloadRegistryFromDb('boot-race');
      expect(new Set(storageA.getPluginSessions('boot-race'))).toEqual(new Set(['sess-B', 'sess-C']));

      await storageA.deletePluginEntryDurable('boot-race');

      // A mustPersist write on Replica B after remote deletion already evicted local cache must still reject.
      await storageB.reloadRegistryFromDb('boot-race');
      expect(storageB.getPluginEntry('boot-race')).toBeUndefined();
      await expect(
        storageB.setPluginConfigDurable('boot-race', { endpoint: 'https://ghost.example' }, { mustPersist: true }),
      ).rejects.toThrow(PluginRegistryWriteError);

      await storageA.deletePluginEntryDurable('seeded-plugin');
      await storageB.reloadRegistryFromDb('seeded-plugin');
      expect(storageB.getPluginEntry('seeded-plugin')).toBeUndefined();
    } finally {
      storageA.onModuleDestroy();
      storageB.onModuleDestroy();
      await Promise.allSettled([dsA.destroy(), dsB.destroy()]);
      fs.rmSync(tmpDirA, { recursive: true, force: true });
      fs.rmSync(tmpDirB, { recursive: true, force: true });
    }
  }, 120_000);

  it('propagates ActiveKeyIndex and PluginStorageService invalidations across replicas via pub/sub', async () => {
    const bus = new InMemoryPubSubBus();
    const cacheA = bus.createClient();
    const cacheB = bus.createClient();

    const tmpDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-bus-a-'));
    const tmpDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-bus-b-'));
    const configA = makeConfig({ dataDir: tmpDirA });
    const configB = makeConfig({ dataDir: tmpDirB });

    const [dsA, dsB] = await Promise.all([
      createMainDataSource(mainConnectionOptions(configA)),
      createMainDataSource(mainConnectionOptions(configB)),
    ]);

    const indexA = new ActiveKeyIndex(dsA.getRepository(ApiKey), dsA.getRepository(BrowserSession), cacheA);
    const indexB = new ActiveKeyIndex(dsB.getRepository(ApiKey), dsB.getRepository(BrowserSession), cacheB);
    const authA = new AuthService(dsA.getRepository(ApiKey), makeUsageTrackerStub(), makeModuleRefStub(), indexA);
    const sessionsA = new BrowserSessionService(
      dsA.getRepository(BrowserSession),
      authA,
      makeModuleRefStub(),
      indexA,
      configA,
    );
    const storageA = new PluginStorageService(configA, dsA, cacheA);
    const storageB = new PluginStorageService(configB, dsB, cacheB);

    try {
      await Promise.all([
        indexA.onApplicationBootstrap(),
        indexB.onApplicationBootstrap(),
        storageA.onModuleInit(),
        storageB.onModuleInit(),
      ]);

      const { apiKey, rawKey } = await authA.createApiKey({ name: 'Key 1', role: ApiKeyRole.ADMIN });
      await authA.createApiKey({ name: 'Key 2', role: ApiKeyRole.ADMIN });
      const { token } = await sessionsA.createSession(apiKey);

      const recogniseKey = (idx: InstanceType<typeof ActiveKeyIndex>) =>
        idx.recognise({ 'x-api-key': rawKey }, '127.0.0.1');
      const recogniseCookie = (idx: InstanceType<typeof ActiveKeyIndex>) =>
        idx.recognise({ cookie: `${BROWSER_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}` }, '127.0.0.1');

      await waitForCondition(() => Boolean(recogniseKey(indexB)) && Boolean(recogniseCookie(indexB)));

      // Revoking on replica A immediately evicts both browser session and key on replica B.
      await sessionsA.revokeByToken(token);
      expect(recogniseCookie(indexB)).toBeUndefined();

      await authA.revoke(apiKey.id);
      expect(recogniseKey(indexB)).toBeUndefined();

      // Plugin registry change on replica A invalidates and refreshes replica B.
      storageA.setPluginEntry({
        id: 'sync-plugin',
        type: PluginType.EXTENSION,
        name: 'Sync Plugin',
        version: '1.0.0',
        status: PluginStatus.INSTALLED,
        config: { mode: 'v1' },
        builtIn: false,
        installedAt: new Date(),
        updatedAt: new Date(),
      });
      await storageA.flushRegistryWrites();
      await waitForCondition(() => storageB.getPluginConfig('sync-plugin')?.mode === 'v1');

      const remoteEvents: Array<string | undefined> = [];
      storageB.onRemoteRegistryChange(id => remoteEvents.push(id));

      await storageA.setPluginConfigDurable('sync-plugin', { mode: 'v2' }, { mustPersist: true });
      await waitForCondition(() => storageB.getPluginConfig('sync-plugin')?.mode === 'v2');
      expect(remoteEvents).toContain('sync-plugin');

      // Live peer runtime reconciliation on PluginLoaderService: config, enabledByOperator (enable/disable),
      // and remote uninstall removal converge on replica B without writing back to Postgres or re-publishing.
      const loaderB = new PluginLoaderService(configB, new HookManager(), storageB, makeModuleRefStub());
      let enableCalls = 0;
      let disableCalls = 0;
      let unloadCalls = 0;
      jest
        .spyOn(
          (loaderB as unknown as { sandboxBridge: { enableSandboxed: () => Promise<void> } }).sandboxBridge,
          'enableSandboxed',
        )
        .mockImplementation(() => {
          enableCalls++;
          return Promise.resolve();
        });
      const livePlugin = {
        manifest: {
          id: 'sync-plugin',
          name: 'Sync Plugin',
          version: '1.0.0',
          type: PluginType.EXTENSION,
          main: 'index.js',
        },
        status: PluginStatus.INSTALLED,
        config: { mode: 'v2' },
        instance: {
          onDisable: () => {
            disableCalls++;
            return Promise.resolve();
          },
          onUnload: () => {
            unloadCalls++;
            return Promise.resolve();
          },
        },
        builtIn: false,
      };
      (loaderB as unknown as { plugins: Map<string, unknown> }).plugins.set('sync-plugin', livePlugin);
      await loaderB.onModuleInit();

      const publishBSpy = jest.spyOn(cacheB, 'publish');
      const setStatusBSpy = jest.spyOn(storageB, 'setPluginStatus');

      await storageA.setPluginEnabledByOperatorDurable('sync-plugin', true);
      await waitForCondition(() => loaderB.getPlugin('sync-plugin')?.status === PluginStatus.ENABLED);
      expect(enableCalls).toBe(1);

      await storageA.setPluginEnabledByOperatorDurable('sync-plugin', false);
      await waitForCondition(() => loaderB.getPlugin('sync-plugin')?.status === PluginStatus.DISABLED);
      expect(disableCalls).toBe(1);

      await storageA.deletePluginEntryDurable('sync-plugin');
      await waitForCondition(() => loaderB.getPlugin('sync-plugin') === undefined);
      expect(unloadCalls).toBe(1);

      // Remote peer reconciliation must NEVER write back status or re-publish invalidations.
      expect(setStatusBSpy).not.toHaveBeenCalled();
      expect(publishBSpy).not.toHaveBeenCalled();
      await loaderB.onModuleDestroy();
    } finally {
      indexA.onModuleDestroy();
      indexB.onModuleDestroy();
      storageA.onModuleDestroy();
      storageB.onModuleDestroy();
      await Promise.allSettled([dsA.destroy(), dsB.destroy()]);
      fs.rmSync(tmpDirA, { recursive: true, force: true });
      fs.rmSync(tmpDirB, { recursive: true, force: true });
    }
  }, 120_000);

  (REDIS_LIVE_ENABLED ? it : it.skip)(
    'propagates ActiveKeyIndex and PluginStorageService invalidations across two replicas over live Redis pub/sub',
    async () => {
      const prevRedisEnabled = process.env.REDIS_ENABLED;
      process.env.REDIS_ENABLED = 'true';

      const tmpDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-redis-a-'));
      const tmpDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-redis-b-'));
      const configA = makeConfig({ dataDir: tmpDirA, 'cache.enabled': true });
      const configB = makeConfig({ dataDir: tmpDirB, 'cache.enabled': true });

      const cacheA = new CacheService(configA);
      const cacheB = new CacheService(configB);
      const [dsA, dsB] = await Promise.all([
        createMainDataSource(mainConnectionOptions(configA)),
        createMainDataSource(mainConnectionOptions(configB)),
      ]);

      const indexA = new ActiveKeyIndex(dsA.getRepository(ApiKey), dsA.getRepository(BrowserSession), cacheA);
      const indexB = new ActiveKeyIndex(dsB.getRepository(ApiKey), dsB.getRepository(BrowserSession), cacheB);
      const authA = new AuthService(dsA.getRepository(ApiKey), makeUsageTrackerStub(), makeModuleRefStub(), indexA);
      const sessionsA = new BrowserSessionService(
        dsA.getRepository(BrowserSession),
        authA,
        makeModuleRefStub(),
        indexA,
        configA,
      );
      const storageA = new PluginStorageService(configA, dsA, cacheA);
      const storageB = new PluginStorageService(configB, dsB, cacheB);

      try {
        await Promise.all([
          indexA.onApplicationBootstrap(),
          indexB.onApplicationBootstrap(),
          storageA.onModuleInit(),
          storageB.onModuleInit(),
        ]);

        // Wait for both live Redis subscriber clients to complete SUBSCRIBE handshake.
        expect(await cacheA.awaitSubscriptionsReady(5000)).toBe(true);
        expect(await cacheB.awaitSubscriptionsReady(5000)).toBe(true);

        const { apiKey, rawKey } = await authA.createApiKey({ name: 'Live Key 1', role: ApiKeyRole.ADMIN });
        await authA.createApiKey({ name: 'Live Key 2', role: ApiKeyRole.ADMIN });
        const { token } = await sessionsA.createSession(apiKey);

        const recogniseKey = (idx: InstanceType<typeof ActiveKeyIndex>) =>
          idx.recognise({ 'x-api-key': rawKey }, '127.0.0.1');
        const recogniseCookie = (idx: InstanceType<typeof ActiveKeyIndex>) =>
          idx.recognise({ cookie: `${BROWSER_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}` }, '127.0.0.1');

        await waitForCondition(() => Boolean(recogniseKey(indexB)) && Boolean(recogniseCookie(indexB)));

        await sessionsA.revokeByToken(token);
        await waitForCondition(() => recogniseCookie(indexB) === undefined);

        await authA.revoke(apiKey.id);
        await waitForCondition(() => recogniseKey(indexB) === undefined);

        storageA.setPluginEntry({
          id: 'live-redis-plugin',
          type: PluginType.EXTENSION,
          name: 'Live Redis Plugin',
          version: '1.0.0',
          status: PluginStatus.INSTALLED,
          config: { token: 'alpha' },
          builtIn: false,
          installedAt: new Date(),
          updatedAt: new Date(),
        });
        await storageA.flushRegistryWrites();
        await waitForCondition(() => storageB.getPluginConfig('live-redis-plugin')?.token === 'alpha');

        await storageA.setPluginConfigDurable('live-redis-plugin', { token: 'beta' }, { mustPersist: true });
        await waitForCondition(() => storageB.getPluginConfig('live-redis-plugin')?.token === 'beta');
      } finally {
        indexA.onModuleDestroy();
        indexB.onModuleDestroy();
        storageA.onModuleDestroy();
        storageB.onModuleDestroy();
        await Promise.allSettled([cacheA.onModuleDestroy(), cacheB.onModuleDestroy(), dsA.destroy(), dsB.destroy()]);
        fs.rmSync(tmpDirA, { recursive: true, force: true });
        fs.rmSync(tmpDirB, { recursive: true, force: true });
        if (prevRedisEnabled !== undefined) process.env.REDIS_ENABLED = prevRedisEnabled;
        else delete process.env.REDIS_ENABLED;
      }
    },
    120_000,
  );

  it('keeps differing plugin_registry rows, refuses --replace-plugin while another client is open, and locks plugin_registry during replacement', async () => {
    const tmpDirBoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-mig-boot-'));
    const tmpDirSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-mig-src-'));
    const sqlitePath = path.join(tmpDirSrc, 'main.sqlite');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const BetterSqlite3 = require('better-sqlite3') as new (filename: string) => {
      exec(sql: string): void;
      close(): void;
    };
    const sqliteDb = new BetterSqlite3(sqlitePath);
    try {
      sqliteDb.exec(`
        CREATE TABLE "api_keys" (
          "id" varchar PRIMARY KEY NOT NULL,
          "name" varchar(100) NOT NULL,
          "keyHash" varchar(64) NOT NULL,
          "keyPrefix" varchar(12) NOT NULL,
          "role" varchar(20) NOT NULL DEFAULT ('operator'),
          "isActive" boolean NOT NULL DEFAULT (1),
          "usageCount" integer NOT NULL DEFAULT (0),
          "createdAt" datetime NOT NULL,
          "updatedAt" datetime NOT NULL
        );
        INSERT INTO "api_keys" ("id", "name", "keyHash", "keyPrefix", "role", "isActive", "usageCount", "createdAt", "updatedAt")
        VALUES ('src-key-1', 'Source Key', '${'a'.repeat(64)}', 'owa_k1_src01', 'admin', 1, 0, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000');
      `);
    } finally {
      sqliteDb.close();
    }

    fs.mkdirSync(path.join(tmpDirSrc, 'plugins', 'relay'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDirSrc, 'plugins', 'registry.json'),
      JSON.stringify([
        {
          id: 'baileys',
          type: PluginType.ENGINE,
          name: 'Baileys Engine',
          version: '1.0.0',
          status: PluginStatus.INSTALLED,
          config: { retryMs: 2000 },
          builtIn: true,
          enabledByOperator: true,
          activeSessions: ['sess-source-1'],
          installedAt: '2026-12-16T10:00:00.000Z',
          updatedAt: '2026-12-16T10:00:00.000Z',
        },
      ]),
    );
    fs.writeFileSync(path.join(tmpDirSrc, 'plugins', 'relay', 'state.json'), JSON.stringify({ cursor: 7 }));

    process.env.BOOTSTRAP_KEY_FILE = path.join(tmpDirBoot, '.api-key');
    const configBoot = makeConfig({ dataDir: tmpDirBoot });
    const configMig = makeConfig({ dataDir: tmpDirSrc });

    const dsBoot = await createMainDataSource(mainConnectionOptions(configBoot));
    const authBoot = new AuthService(dsBoot.getRepository(ApiKey), makeUsageTrackerStub(), makeModuleRefStub());
    const storageBoot = new PluginStorageService(configBoot, dsBoot);
    let dsMig: DataSource | undefined;
    let runnerMig: ReturnType<DataSource['createQueryRunner']> | undefined;

    try {
      await authBoot.onModuleInit();
      await storageBoot.onModuleInit();
      storageBoot.ensurePluginEntry(
        { id: 'baileys', type: PluginType.ENGINE, name: 'Baileys Engine', version: '1.0.0' },
        true,
        () => ({ retryMs: 1000 }),
      );
      await storageBoot.flushRegistryWrites();

      const seededAdmin = await dsBoot.getRepository(ApiKey).findOne({ where: { name: 'Default Admin Key' } });
      expect(seededAdmin).toBeTruthy();

      dsMig = await createMainDataSource(mainConnectionOptions(configMig));
      runnerMig = dsMig.createQueryRunner();
      await runnerMig.connect();

      const keptWarns: string[] = [];
      const keptCounts = await migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir: tmpDirSrc,
        target: runnerMig,
        log: () => undefined,
        warn: m => keptWarns.push(m),
      });

      expect((keptCounts as unknown as { pluginRegistryKept?: string[] }).pluginRegistryKept).toEqual(['baileys']);
      expect((keptCounts as unknown as { targetOnlyApiKeyIds?: string[] }).targetOnlyApiKeyIds).toEqual([
        seededAdmin!.id,
      ]);
      expect(keptWarns.some(w => w.includes('"baileys"'))).toBe(true);
      expect(keptWarns.some(w => w.includes(seededAdmin!.id))).toBe(true);

      const kvRows = (await runnerMig.query(
        `SELECT "valueJson" FROM "plugin_kv" WHERE "pluginId" = $1 AND "storageKey" = $2`,
        ['relay', 'state'],
      )) as Array<{ valueJson: string }>;
      expect(JSON.parse(kvRows[0].valueJson)).toEqual({ cursor: 7 });

      // With dsBoot still connected under the same role, --replace-plugin refuses fail-fast.
      await expect(
        migrateMainSqliteToPostgres({
          sqlitePath,
          dataDir: tmpDirSrc,
          target: runnerMig,
          replacePluginIds: ['baileys'],
          log: () => undefined,
          warn: () => undefined,
        }),
      ).rejects.toThrow(/every OpenWA instance stopped/i);

      // Close other connections of the same role (dsBoot and the spec's admin DataSource).
      storageBoot.onModuleDestroy();
      await dsBoot.destroy();
      await admin.destroy();
      // destroy() returns before PostgreSQL has ended the connections, and one it still lists makes the helper refuse.
      const openConnections = `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()`;
      for (let i = 0; i < 400 && ((await runnerMig.query(openConnections)) as unknown[]).length > 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      // Pause right after the pg_stat_activity check inside the ACCESS EXCLUSIVE transaction to prove
      // a concurrent reader blocks until COMMIT and then observes the replaced row.
      const baseRunnerQuery = runnerMig.query.bind(runnerMig);
      let statCheckedResolve!: () => void;
      const statChecked = new Promise<void>(resolve => (statCheckedResolve = resolve));
      let releaseAfterCheck!: () => void;
      const holdAfterCheck = new Promise<void>(resolve => (releaseAfterCheck = resolve));
      let inReplaceTx = false;
      let pausedOnce = false;

      const gatedTarget: { query: (sql: string, params?: unknown[]) => Promise<unknown> } = {
        query: async (sql: string, params?: unknown[]): Promise<unknown> => {
          const result: unknown = await baseRunnerQuery(sql, params);
          if (sql.trim() === 'BEGIN') inReplaceTx = true;
          if (!pausedOnce && inReplaceTx && sql.includes('pg_stat_activity')) {
            pausedOnce = true;
            statCheckedResolve();
            await holdAfterCheck;
          }
          if (sql.trim() === 'COMMIT' || sql.trim() === 'ROLLBACK') inReplaceTx = false;
          return result;
        },
      };

      const replacePromise = migrateMainSqliteToPostgres({
        sqlitePath,
        dataDir: tmpDirSrc,
        target: gatedTarget,
        replacePluginIds: ['baileys'],
        log: () => undefined,
        warn: () => undefined,
      });

      // A refusal ends the test here, instead of leaving it waiting for a check that never comes.
      await Promise.race([statChecked, replacePromise]);

      // Start a second reader AFTER the pg_stat_activity check; ACCESS EXCLUSIVE lock must block it until COMMIT.
      const dsReader = new DataSource({
        type: 'postgres',
        ...pgBaseConnection(),
        schema: TEST_SCHEMA,
        extra: { options: `-c search_path=${TEST_SCHEMA},public` },
      });
      await dsReader.initialize();
      let readerSettled = false;
      const readerPromise = dsReader
        .query(`SELECT "entryJson" FROM "plugin_registry" WHERE "pluginId" = $1`, ['baileys'])
        .then(rows => {
          readerSettled = true;
          return rows as Array<{ entryJson: string }>;
        });

      await new Promise(resolve => setTimeout(resolve, 150));
      expect(readerSettled).toBe(false);

      releaseAfterCheck();
      const replacedCounts = await replacePromise;
      expect((replacedCounts as unknown as { pluginRegistryReplaced?: string[] }).pluginRegistryReplaced).toEqual([
        'baileys',
      ]);

      const readRows = await readerPromise;
      const parsedReplaced = JSON.parse(readRows[0].entryJson) as {
        activeSessions?: string[];
        config?: Record<string, unknown>;
      };
      expect(parsedReplaced.activeSessions).toEqual(['sess-source-1']);
      expect(parsedReplaced.config).toEqual({ retryMs: 2000 });

      await dsReader.destroy();

      // Next PluginStorageService hydration reads the replaced activeSessions and config.
      const dsNext = await createMainDataSource(mainConnectionOptions(configBoot));
      const storageNext = new PluginStorageService(configBoot, dsNext);
      try {
        await storageNext.onModuleInit();
        expect(storageNext.getPluginSessions('baileys')).toEqual(['sess-source-1']);
        expect(storageNext.getPluginConfig('baileys')).toEqual({ retryMs: 2000 });
      } finally {
        storageNext.onModuleDestroy();
        await dsNext.destroy();
      }
    } finally {
      await runnerMig?.release().catch(() => undefined);
      await dsMig?.destroy().catch(() => undefined);
      storageBoot.onModuleDestroy();
      if (dsBoot.isInitialized) await dsBoot.destroy().catch(() => undefined);
      if (!admin.isInitialized) {
        admin = new DataSource({ type: 'postgres', ...pgBaseConnection() });
        await admin.initialize();
      }
      fs.rmSync(tmpDirBoot, { recursive: true, force: true });
      fs.rmSync(tmpDirSrc, { recursive: true, force: true });
    }
  }, 120_000);
});
