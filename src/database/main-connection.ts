import { join } from 'path';
import type { ConfigService } from '@nestjs/config';
import { DataSource, MigrationExecutor, type DataSourceOptions } from 'typeorm';
import {
  type BootDataSourceDeps,
  createLockedPostgresDataSource,
  POSTGRES_MAIN_BOOT_MIGRATION_LOCK_KEYS,
} from './pg-boot-migrations';
import { createSqlitePrepareDatabase, resolveSqliteJournalMode } from './sqlite-pragmas';

/**
 * Raised when the main database does not match this release: its migrations ledger records a
 * migration this release does not ship (a newer release has upgraded it), or a column the entities
 * need is missing after every shipped migration ran (an older release has rebuilt the table, or an
 * entity column has no migrations-main migration yet). Boot stops instead of reading missing
 * columns as NULL or misreading a newer schema.
 */
export class MainSchemaMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MainSchemaMismatchError';
  }
}

/**
 * How long a runtime SQLite write waits on a lock before failing with SQLITE_BUSY. scripts/backup.sh
 * holds a read transaction for each file's whole online copy and blocks writes until it ends, so
 * this matches the backup's own `.timeout 30000` instead of better-sqlite3's 5 s default.
 * better-sqlite3 waits synchronously, so the wait blocks the event loop.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 30_000;

/** Separate TypeORM migration ledger used when the main connection targets PostgreSQL. */
export const POSTGRES_MAIN_MIGRATIONS_TABLE = 'migrations_main';

export type MainDatabaseSource =
  | Pick<DataSource, 'options'>
  | { manager?: { connection?: { options?: { type?: unknown } } } }
  | Pick<ConfigService, 'get'>
  | null
  | undefined;

/**
 * True when the `main` database connection targets shared PostgreSQL (`MAIN_DATABASE_TYPE=postgres`)
 * rather than node-local SQLite. Accepts a `DataSource`, a TypeORM `Repository`, or `ConfigService`.
 */
export function isSharedMainDatabase(source: MainDatabaseSource): boolean {
  if (!source) return false;
  if ('options' in source && source.options) {
    return (source.options as { type?: unknown }).type === 'postgres';
  }
  if ('manager' in source && source.manager) {
    return source.manager.connection?.options?.type === 'postgres';
  }
  if ('get' in source && typeof source.get === 'function') {
    return source.get<string>('database.type', 'sqlite') === 'postgres';
  }
  return false;
}

/** Retrying cannot fix a schema mismatch, so it fails the boot at once instead of nine times. */
export const retryMainConnection = (err: unknown): boolean => !(err instanceof MainSchemaMismatchError);

function mainEntityGlobs(): string[] {
  return [
    join(__dirname, '..', 'modules/auth/**/*.entity{.ts,.js}'),
    join(__dirname, '..', 'modules/audit/**/*.entity{.ts,.js}'),
    join(__dirname, '..', 'core/plugins/**/*.entity{.ts,.js}'),
  ];
}

/**
 * TypeORM options for the main (auth, audit, browser sessions, shared plugin state) connection.
 *
 * Defaults to a node-local SQLite file (`MAIN_DATABASE_TYPE=sqlite`) and supports opt-in PostgreSQL
 * (`MAIN_DATABASE_TYPE=postgres`) for multi-replica deployments. Schema management defaults to the
 * main-owned migration chain (`migrations-main`). On SQLite, `MAIN_DATABASE_SYNCHRONIZE=true`
 * additionally synchronizes after the chain; on PostgreSQL, synchronize is rejected at validation
 * and migrations run under a dedicated advisory lock (`migrations_main` ledger).
 */
export function mainConnectionOptions(configService: ConfigService): DataSourceOptions & {
  name: string;
  toRetry: (err: unknown) => boolean;
  retryAttempts?: number;
  retryDelay?: number;
} {
  const dbType = configService.get<string>('database.type', 'sqlite');
  const entities = mainEntityGlobs();
  const migrations = [join(__dirname, 'migrations-main/*{.ts,.js}')];
  const logging = configService.get<boolean>('database.logging', false);

  if (dbType === 'postgres') {
    const schema = configService.get<string>('database.schema', 'public');
    const useCustomSearchPath = schema && schema !== 'public';
    return {
      name: 'main',
      type: 'postgres' as const,
      schema,
      host: configService.get<string>('database.host'),
      port: configService.get<number>('database.port'),
      username: configService.get<string>('database.username'),
      password: configService.get<string>('database.password'),
      database: configService.get<string>('database.name', 'openwa'),
      ssl: configService.get<boolean>('database.ssl', false)
        ? {
            rejectUnauthorized: configService.get<boolean>('database.sslRejectUnauthorized', true),
          }
        : false,
      entities,
      migrations,
      migrationsTableName: POSTGRES_MAIN_MIGRATIONS_TABLE,
      synchronize: false,
      migrationsRun: false,
      logging,
      retryAttempts: 10,
      retryDelay: 3000,
      extra: {
        max: configService.get<number>('database.poolSize', 10),
        statement_timeout: configService.get<number>('database.statementTimeoutMs', 30000),
        idleTimeoutMillis: configService.get<number>('database.idleTimeoutMs', 30000),
        connectionTimeoutMillis: configService.get<number>('database.connectionTimeoutMs', 10000),
        ...(useCustomSearchPath ? { options: `-c search_path=${schema},public` } : {}),
      },
      toRetry: retryMainConnection,
    };
  }

  const database = configService.get<string>('database.database', './data/main.sqlite');
  const journalMode = resolveSqliteJournalMode(configService.get<string>('database.journalMode'));
  return {
    // Nest's TypeOrmCoreModule resolves the DataSource to close at shutdown from these options.
    name: 'main',
    type: 'better-sqlite3',
    database,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
    prepareDatabase: createSqlitePrepareDatabase(
      database,
      journalMode,
      configService.get<boolean>('database.compactOnStart', false),
    ),
    entities,
    // Dedicated migrations dir for the main connection only (must NOT run the data-connection
    // migrations, which target session/webhook/message tables).
    migrations,
    // Read by createMainDataSource, which owns the schema steps (initialize() never runs them).
    synchronize: configService.get<boolean>('database.synchronize', false),
    logging,
    toRetry: retryMainConnection,
  };
}

async function runCheckedMainMigrations(ds: DataSource, dbLabel: string): Promise<void> {
  const shipped = new Set(ds.migrations.map(m => m.name));
  const unknown = (await new MigrationExecutor(ds).getExecutedMigrations())
    .map(m => m.name)
    .filter(name => !shipped.has(name));
  if (unknown.length) {
    throw new MainSchemaMismatchError(
      `${dbLabel} records migration(s) this release does not ship (${unknown.join(', ')}): a ` +
        'newer OpenWA release has upgraded it. Run that release, or restore the file from the backup taken ' +
        'before the upgrade (docs/14-migration-guide.md, section 14.6).',
    );
  }

  await ds.runMigrations({ transaction: 'all' });

  const isPostgres = ds.options.type === 'postgres';
  const configuredSchema =
    isPostgres && typeof (ds.options as { schema?: unknown }).schema === 'string'
      ? (ds.options as { schema: string }).schema.trim() || undefined
      : undefined;
  const missing: string[] = [];
  for (const metadata of ds.entityMetadatas) {
    const rows = isPostgres
      ? configuredSchema
        ? await ds.query<Array<{ name: string }>>(
            `SELECT column_name AS name FROM information_schema.columns ` +
              `WHERE table_schema = $1 AND table_name = $2`,
            [configuredSchema, metadata.tableName],
          )
        : await ds.query<Array<{ name: string }>>(
            `SELECT column_name AS name FROM information_schema.columns ` +
              `WHERE table_schema = current_schema() AND table_name = $1`,
            [metadata.tableName],
          )
      : await ds.query<Array<{ name: string }>>(`PRAGMA table_info("${metadata.tableName}")`);
    const present = new Set(rows.map(r => r.name));
    for (const column of metadata.columns) {
      if (!present.has(column.databaseName)) missing.push(`${metadata.tableName}.${column.databaseName}`);
    }
  }
  if (missing.length) {
    throw new MainSchemaMismatchError(
      `${dbLabel} lacks ${missing.join(', ')} after every shipped migrations-main migration ` +
        'ran. Either an older OpenWA release has rebuilt the table and the values it held are gone (restore ' +
        'the file from the backup taken before the downgrade, docs/14-migration-guide.md, section 14.6; ' +
        'without a backup, docs/05-database-design.md section 5.6 re-creates the column empty, and each ' +
        "key's chat scope must then be re-applied), or " +
        'an entity declares a column that no migrations-main migration creates yet (add one: ' +
        'MAIN_DATABASE_SYNCHRONIZE=true does not add columns the chain lacks).',
    );
  }
}

/**
 * dataSourceFactory for the main connection. Order: refuse a ledger from a newer release, run the
 * migration chain (under a session-scoped advisory lock on PostgreSQL), refuse a missing entity
 * column, then synchronize on SQLite if MAIN_DATABASE_SYNCHRONIZE=true.
 */
export async function createMainDataSource(
  options?: DataSourceOptions,
  deps: BootDataSourceDeps = {},
): Promise<DataSource> {
  // useFactory always resolves a full options object; the optional parameter is the library's typing.
  const opts = options as DataSourceOptions;

  if (opts.type === 'postgres') {
    const dbLabel = String(opts.database ?? 'main');
    return createLockedPostgresDataSource(
      opts,
      {
        lockKeys: POSTGRES_MAIN_BOOT_MIGRATION_LOCK_KEYS,
        migrate: migrator => runCheckedMainMigrations(migrator, dbLabel),
      },
      deps,
    );
  }

  const ds = new DataSource({ ...opts, synchronize: false, migrationsRun: false });
  await ds.initialize();
  try {
    await runCheckedMainMigrations(ds, String(opts.database));
    if (opts.synchronize) await ds.synchronize();
    return ds;
  } catch (err) {
    await ds.destroy().catch(() => undefined);
    throw err;
  }
}
