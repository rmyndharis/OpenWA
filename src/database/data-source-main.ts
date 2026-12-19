import { DataSource, DataSourceOptions } from 'typeorm';
import * as path from 'path';
import { loadCliEnv } from './load-cli-env';
import { postgresUtcExtra } from './postgres-utc';
import { POSTGRES_MAIN_MIGRATIONS_TABLE } from './main-connection';
import { createSqlitePrepareDatabase, parseStrictSqliteJournalMode } from './sqlite-pragmas';
import { postgresSchemaError, sqliteDataMainPathCollision } from '../config/env.validation';
import { resolveNonNegativeIntEnv, resolvePositiveIntEnv } from '../common/utils/env-int';
import { MAX_TIMER_MS } from '../common/services/shutdown-budget';

// Load environment variables with the app's precedence (mirrors data-source.ts / main.ts).
loadCliEnv();

const rawMainDbType = process.env.MAIN_DATABASE_TYPE;
if (rawMainDbType?.trim() && rawMainDbType !== 'sqlite' && rawMainDbType !== 'postgres') {
  throw new Error(`MAIN_DATABASE_TYPE must be "sqlite" or "postgres" (got ${JSON.stringify(rawMainDbType)})`);
}

// Same guard as data-source.ts: the TypeORM CLI never runs ConfigModule's validate(), so the
// SQLite main/data file collision check from env.validation is re-applied here.
const sqlitePathCollision = sqliteDataMainPathCollision(process.env);
if (sqlitePathCollision) {
  throw new Error(sqlitePathCollision);
}

const mainDbType = process.env.MAIN_DATABASE_TYPE?.trim() || 'sqlite';

if (mainDbType === 'postgres') {
  const schemaToCheck = process.env.MAIN_DATABASE_SCHEMA || process.env.POSTGRES_SCHEMA;
  const schemaEnvName = process.env.MAIN_DATABASE_SCHEMA ? 'MAIN_DATABASE_SCHEMA' : 'POSTGRES_SCHEMA';
  const pgSchemaErr = schemaToCheck ? postgresSchemaError(schemaToCheck, schemaEnvName) : null;
  if (pgSchemaErr) {
    throw new Error(pgSchemaErr);
  }
}

const sourceGlob = (...segments: string[]): string => path.join(__dirname, ...segments).replace(/\\/g, '/');

const mainEntities = [
  sourceGlob('..', 'modules', 'auth', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'audit', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'core', 'plugins', '**', '*.entity{.ts,.js}'),
];
const mainMigrations = [sourceGlob('migrations-main', '*{.ts,.js}')];

/**
 * Standalone TypeORM CLI DataSource for the MAIN connection (auth, audit, browser sessions,
 * shared plugin registry/KV). Supports SQLite (default) and opt-in PostgreSQL
 * (`MAIN_DATABASE_TYPE=postgres`, using the dedicated `migrations_main` ledger).
 *
 * Usage: `npm run migration:run:main` (dev) / `migration:run:main:prod` (compiled).
 */
export function buildPostgresMainDataSourceOptions(env: NodeJS.ProcessEnv = process.env): DataSourceOptions {
  const schema = env.MAIN_DATABASE_SCHEMA?.trim() || env.POSTGRES_SCHEMA?.trim() || 'public';
  const useCustomSearchPath = schema !== 'public';
  const connectionTimeoutMillis = resolveNonNegativeIntEnv(env.DATABASE_CONNECTION_TIMEOUT_MS, 10000, MAX_TIMER_MS);
  const database =
    env.MAIN_DATABASE_NAME?.trim() ||
    (env.DATABASE_TYPE?.trim() === 'postgres' ? env.DATABASE_NAME?.trim() : undefined) ||
    'openwa';
  return {
    type: 'postgres',
    schema,
    host: env.MAIN_DATABASE_HOST?.trim() || env.DATABASE_HOST?.trim() || 'localhost',
    port: resolvePositiveIntEnv(env.MAIN_DATABASE_PORT, resolvePositiveIntEnv(env.DATABASE_PORT, 5432, 65535), 65535),
    username: env.MAIN_DATABASE_USERNAME?.trim() || env.DATABASE_USERNAME?.trim() || undefined,
    password: env.MAIN_DATABASE_PASSWORD?.trim() ? env.MAIN_DATABASE_PASSWORD : env.DATABASE_PASSWORD,
    database,
    entities: mainEntities,
    migrations: mainMigrations,
    migrationsTableName: POSTGRES_MAIN_MIGRATIONS_TABLE,
    synchronize: false,
    logging: env.DATABASE_LOGGING === 'true',
    ssl:
      env.DATABASE_SSL === 'true'
        ? {
            rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
          }
        : false,
    extra: {
      ...postgresUtcExtra(connectionTimeoutMillis, useCustomSearchPath ? { searchPath: `${schema},public` } : {}),
      max: resolveNonNegativeIntEnv(env.DATABASE_POOL_SIZE, 10),
      idleTimeoutMillis: resolveNonNegativeIntEnv(env.DATABASE_IDLE_TIMEOUT_MS, 30000, MAX_TIMER_MS),
      connectionTimeoutMillis,
    },
  };
}

const mainDatabasePath = process.env.MAIN_DATABASE_NAME?.trim() || './data/main.sqlite';
const sqliteJournalMode = parseStrictSqliteJournalMode(process.env.SQLITE_JOURNAL_MODE);
const sqliteMainDataSourceOptions: DataSourceOptions = {
  type: 'better-sqlite3',
  database: mainDatabasePath,
  prepareDatabase: createSqlitePrepareDatabase(mainDatabasePath, sqliteJournalMode),
  entities: mainEntities,
  migrations: mainMigrations,
  synchronize: false,
  logging: process.env.DATABASE_LOGGING === 'true',
};

export const postgresMainDataSourceOptions: DataSourceOptions = buildPostgresMainDataSourceOptions();

const mainDataSource = new DataSource(
  mainDbType === 'postgres' ? postgresMainDataSourceOptions : sqliteMainDataSourceOptions,
);

export default mainDataSource;
