import { Client, ClientConfig } from 'pg';
import { DataSource, DataSourceOptions } from 'typeorm';
import { createLogger } from '../common/services/logger.service';
import { markConnectFailures } from '../common/utils/db-errors';
import { assertDataConnectionUtc, postgresUtcExtra } from './postgres-utc';
import { ScopeTerminalWebhookFailureIndexByEvent1792800000000 } from './migrations/1792800000000-ScopeTerminalWebhookFailureIndexByEvent';
import { AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000 } from './migrations/1793000000000-AddOpenIntegrationDeliveryFailureUniqueIndex';
import { repairSqliteMessageFts } from './sqlite-message-fts';

const logger = createLogger('PgBootMigrations');

// The postgres data connection runs its boot migrations while holding a session-scoped Postgres
// advisory lock, so replicas that boot at the same time serialize instead of racing DDL against
// the shared migrations ledger: the lock holder applies the chain while every other process waits
// inside pg_advisory_lock, then sees a filled ledger and applies nothing. This replaces TypeORM's
// built-in migrationsRun for that connection only (it has no cross-process serialization); the
// sqlite connection without synchronize keeps @nestjs/typeorm's default construction + initialize
// path; with synchronize (the dev and e2e setup) it is initialized here, the terminal-failure dedupe
// runs, and only then does the schema sync.
//
// Lock keys in the two-int4 form (exact in JavaScript; a single bigint key would exceed
// Number.MAX_SAFE_INTEGER). Fixed values so every process and version agrees:
//   0x4f5741 = "OWA" in ASCII bytes
//   0x626f6f74 = "boot" (data connection), 0x6d61696e = "main" (main connection)
export const POSTGRES_BOOT_MIGRATION_LOCK_KEYS: readonly [number, number] = [0x4f5741, 0x626f6f74];
export const POSTGRES_MAIN_BOOT_MIGRATION_LOCK_KEYS: readonly [number, number] = [0x4f5741, 0x6d61696e];

export interface PostgresBootMigrationOptions {
  lockKeys: readonly [number, number];
  /** Optional custom migration body executed while holding the advisory lock. */
  migrate?: (migrator: DataSource) => Promise<void>;
}

// Just the pg client surface used here; doubles as the mock seam for the unit spec. Function
// properties (not method signatures) — these are callback holders, nothing binds `this`.
export interface AdvisoryLockClient {
  connect: () => Promise<unknown>;
  query: (text: string, values?: unknown[]) => Promise<unknown>;
  end: () => Promise<unknown>;
}

// Test seams over the constructions this module performs.
export interface BootDataSourceDeps {
  createDataSource?: (options: DataSourceOptions) => DataSource;
  createLockClient?: (config: ClientConfig, onLost: (error: Error) => void) => AdvisoryLockClient;
  createCancelClient?: (config: ClientConfig, onLost: (error: Error) => void) => AdvisoryLockClient;
}

const CANCEL_BACKEND_TIMEOUT_MS = 2_000;

interface PgPoolEmitter {
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
}

type PostgresOptions = Extract<DataSourceOptions, { type: 'postgres' }>;

/**
 * dataSourceFactory for the 'data' connection. Postgres boot migrations execute here, under the
 * advisory lock, BEFORE the DataSource is handed to any provider — same ordering the built-in
 * migrationsRun gave (it finished inside DataSource.initialize()). SQLite with synchronize is
 * initialized here, deduplicates terminal webhook failures and then synchronizes; other non-postgres
 * options take @nestjs/typeorm's default path: construct only, let the wrapper initialize. The
 * wrapper also skips its own initialize() for the postgres branch because the DataSource comes
 * back already initialized, and keeps applying retryAttempts/retryDelay to this whole factory.
 *
 * It is also where the postgres data connection's UTC pin is applied and then verified, for the same
 * reason: this is the only place that connection is constructed at runtime.
 */
export async function createBootDataSource(
  options: DataSourceOptions | undefined,
  deps: BootDataSourceDeps = {},
): Promise<DataSource> {
  const createDataSource = deps.createDataSource ?? (opts => new DataSource(opts));

  if (options?.type === 'better-sqlite3' && options.synchronize) {
    const dataSource = createDataSource({ ...options, synchronize: false });
    try {
      await dataSource.initialize();
      const runner = dataSource.createQueryRunner();
      try {
        if (await runner.hasTable('webhook_delivery_failures')) {
          await new ScopeTerminalWebhookFailureIndexByEvent1792800000000().up(runner);
        }
        if (await runner.hasTable('integration_delivery_failures')) {
          await new AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000().up(runner);
        }
      } finally {
        await runner.release();
      }
      await dataSource.synchronize();
      // synchronize rebuilds `messages` without its rowids, so the index it kept can now name other messages.
      // Never fail boot over the index: if this repair fails, the search provider's own start-up check re-indexes
      // what it finds orphaned, and the next boot repairs the rest.
      await repairSqliteMessageFts(dataSource).catch((error: unknown) =>
        logger.error(`Failed to repair the SQLite message full-text index: ${String(error)}`),
      );
      return dataSource;
    } catch (error) {
      if (dataSource.isInitialized) await dataSource.destroy().catch(() => undefined);
      throw error;
    }
  }

  if (options?.type !== 'postgres') {
    // useFactory always resolves a full options object; the optional parameter is the library's
    // defensive typing, not a state this connection can actually boot in.
    return createDataSource(options as DataSourceOptions);
  }

  return createLockedPostgresDataSource(options, { lockKeys: POSTGRES_BOOT_MIGRATION_LOCK_KEYS }, deps);
}

/**
 * Shared Postgres boot-migration factory used by both the `data` and `main` connections.
 * Runs migrations on a short-lived pool (no statement_timeout) while holding a session-scoped
 * PostgreSQL advisory lock, verifies UTC on both the migration and runtime pools, then returns
 * the runtime pool with `statement_timeout`, `search_path`, and `markConnectFailures` applied.
 */
export async function createLockedPostgresDataSource(
  options: PostgresOptions,
  config: PostgresBootMigrationOptions,
  deps: BootDataSourceDeps = {},
): Promise<DataSource> {
  const createDataSource = deps.createDataSource ?? (opts => new DataSource(opts));
  const createLockClient = deps.createLockClient ?? createPgLockClient;
  const createCancelClient = deps.createCancelClient ?? createPgLockClient;

  // This connection's migrations run HERE, under the lock: neutralize migrationsRun and synchronize
  // so DataSource.initialize() never starts DDL unsynchronized. The UTC pin is merged in at the
  // same point so both migration and runtime pools share identical session settings.
  //
  // Session settings (statement_timeout, and a non-public schema's search_path) are taken out of
  // the startup packet and set by statement in the connect hook so PgBouncer in session mode
  // accepts every connection cleanly.
  const runtimeExtra = (options.extra ?? {}) as ClientConfig;
  const searchPath = options.schema && options.schema !== 'public' ? `${options.schema},public` : undefined;
  const build = (statementTimeoutMs?: number): DataSource => {
    const pool: ClientConfig = { ...runtimeExtra };
    delete pool.statement_timeout;
    if (searchPath) delete pool.options;
    return createDataSource({
      ...options,
      migrationsRun: false,
      synchronize: false,
      extra: { ...pool, ...postgresUtcExtra(pool.connectionTimeoutMillis, { statementTimeoutMs, searchPath }) },
    });
  };

  // statement_timeout bounds live runtime queries, so the migration chain runs on its own
  // short-lived pool without it, and the runtime DataSource is built only once migrations finish.
  const migrator = build();
  try {
    await migrator.initialize();
    await assertDataConnectionUtc(migrator);
    let holding = false;
    let lockLost = false;
    let cancelInFlight: Promise<void> | undefined;
    const activePids = new Set<number>();
    const driver = migrator.driver as
      | {
          master?: PgPoolEmitter;
          connectedQueryRunners?: Array<{ databaseConnection?: { processID?: unknown } }>;
        }
      | undefined;
    const onAcquire = (client: unknown): void => {
      const pid = (client as { processID?: unknown } | undefined)?.processID;
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) activePids.add(pid);
    };
    const onRelease = (_err: unknown, client: unknown): void => {
      const pid = (client as { processID?: unknown } | undefined)?.processID;
      if (typeof pid === 'number') activePids.delete(pid);
    };
    driver?.master?.on?.('acquire', onAcquire);
    driver?.master?.on?.('release', onRelease);
    const lockClient = createLockClient(lockClientConfig(options), () => {
      if (!holding || lockLost) return;
      lockLost = true;
      const pids = collectMigratorPids(driver, activePids);
      if (pids.length === 0) {
        void migrator.destroy().catch(() => undefined);
        return;
      }
      cancelInFlight = cancelMigratorBackends(options, pids, createCancelClient)
        .catch(() => undefined)
        .finally(() => void migrator.destroy().catch(() => undefined));
    });
    try {
      await lockClient.connect();
      await lockClient.query('SET statement_timeout = 0');
      await lockClient.query('SET idle_session_timeout = 0').catch(() => undefined);
      await lockClient.query('SELECT pg_advisory_lock($1, $2)', [...config.lockKeys]);
      holding = true;
      try {
        if (config.migrate) {
          await config.migrate(migrator);
        } else {
          await migrator.runMigrations({ transaction: options.migrationsTransactionMode });
        }
        if (lockLost) throw new Error('Boot migration lock connection lost while migrating; retrying the boot');
      } finally {
        holding = false;
        const remove = driver?.master?.off ?? driver?.master?.removeListener;
        remove?.call(driver?.master, 'acquire', onAcquire);
        remove?.call(driver?.master, 'release', onRelease);
        await lockClient.query('SELECT pg_advisory_unlock($1, $2)', [...config.lockKeys]).catch(() => undefined);
      }
    } finally {
      await lockClient.end().catch(() => undefined);
      await cancelInFlight;
    }
  } finally {
    await migrator.destroy().catch(() => undefined);
  }

  const dataSource = build(runtimeExtra.statement_timeout || undefined);
  try {
    await dataSource.initialize();
    await assertDataConnectionUtc(dataSource);
  } catch (error) {
    await dataSource.destroy().catch(() => undefined);
    throw error;
  }
  markConnectFailures(dataSource);
  return dataSource;
}

// pg emits 'error' on the client when its socket drops while the client is not ending (a failover,
// pg_terminate_backend, an idle-timeout on the silent wait inside pg_advisory_lock). Unheard, that
// emit throws from the socket handler and exits the process. A waiter's pending lock query rejects on
// its own, so the factory's cleanup and Nest's retry loop take it from there; a holder is stopped by
// onLost, since it lost the lock with the socket.
function createPgLockClient(config: ClientConfig, onLost: (error: Error) => void): AdvisoryLockClient {
  const client = new Client(config);
  client.on('error', (error: Error) => {
    logger.warn(`Boot migration lock connection lost: ${error.message}`);
    onLost(error);
  });
  return client;
}

function collectMigratorPids(
  driver: { connectedQueryRunners?: Array<{ databaseConnection?: { processID?: unknown } }> } | undefined,
  activePids: Set<number>,
): number[] {
  const pids = new Set<number>(activePids);
  for (const runner of driver?.connectedQueryRunners ?? []) {
    const pid = runner?.databaseConnection?.processID;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

async function cancelMigratorBackends(
  options: PostgresOptions,
  pids: readonly number[],
  createCancelClient: (config: ClientConfig, onLost: (error: Error) => void) => AdvisoryLockClient,
): Promise<void> {
  if (pids.length === 0) return;
  const base = lockClientConfig(options);
  const configuredTimeout =
    base.connectionTimeoutMillis && base.connectionTimeoutMillis > 0
      ? base.connectionTimeoutMillis
      : CANCEL_BACKEND_TIMEOUT_MS;
  const controlConfig: ClientConfig = {
    ...base,
    connectionTimeoutMillis: Math.min(configuredTimeout, CANCEL_BACKEND_TIMEOUT_MS),
  };
  const control = createCancelClient(controlConfig, () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timed = <T>(work: Promise<T>): Promise<T> =>
    Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('pg_cancel_backend timed out')), CANCEL_BACKEND_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).finally(() => {
      clearTimeout(timer);
      timer = undefined;
    });
  let timedOut = false;
  try {
    await timed(
      (async () => {
        await control.connect();
        await control.query(`SET statement_timeout = ${CANCEL_BACKEND_TIMEOUT_MS}`).catch(() => undefined);
        for (const pid of pids) {
          await control.query('SELECT pg_cancel_backend($1)', [pid]).catch(() => undefined);
        }
      })(),
    );
  } catch (error) {
    timedOut = true;
    logger.warn(`Could not cancel boot migration backend(s) on lock loss: ${String(error)}`);
  } finally {
    const stream = (control as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream;
    if (timedOut) {
      stream?.destroy?.();
    }
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        control.end().catch(() => undefined),
        new Promise<void>(resolve => {
          endTimer = setTimeout(() => {
            stream?.destroy?.();
            resolve();
          }, 1_000);
          endTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(endTimer);
    }
  }
}

function lockClientConfig(options: PostgresOptions): ClientConfig {
  const extra = (options.extra ?? {}) as { connectionTimeoutMillis?: number };
  return {
    host: options.host,
    port: options.port,
    user: options.username,
    password: options.password,
    database: options.database,
    // Same ssl shape TypeORM's postgres driver forwards to pg; cast only because the two
    // packages type their TLS options independently.
    ssl: options.ssl as ClientConfig['ssl'],
    // Bound a stuck connect like the pool does (app.module's extra carries the same setting).
    connectionTimeoutMillis: extra.connectionTimeoutMillis ?? 10000,
    // No UTC pin here on purpose: this client only ever calls pg_advisory_lock/unlock, so it neither
    // binds nor reads a timestamp and its session zone cannot reach a column.
    // No startup `options` either: statement_timeout is turned off by a SET after connect (see
    // createBootDataSource), which PgBouncer accepts where it refuses the startup parameter. lock_timeout
    // never applies to advisory locks, so it needs no override.
  };
}
