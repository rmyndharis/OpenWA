import { DataSource, DataSourceOptions } from 'typeorm';
import * as path from 'path';
import { loadCliEnv } from './load-cli-env';
import { postgresUtcExtra } from './postgres-utc';
import { createSqlitePrepareDatabase, parseStrictSqliteJournalMode } from './sqlite-pragmas';
import { postgresSchemaError, sqliteDataMainPathCollision } from '../config/env.validation';
import { resolveNonNegativeIntEnv, resolvePositiveIntEnv } from '../common/utils/env-int';
import { MAX_TIMER_MS } from '../common/services/shutdown-budget';

// Load env with the same precedence as the app (process.env > .env > data/.env.generated), so the
// migration CLI targets the SAME database the dashboard configured — not the default SQLite DB.
loadCliEnv();

// The TypeORM CLI never runs ConfigModule's validate(), so the boot-time guards in env.validation
// don't apply here. The selector is checked raw, as boot does: a padded 'postgres ' from the host env,
// or a quoted one from .env (dotenv keeps the padding inside quotes), would otherwise fail the exact
// comparison below and migrate a SQLite file named after the database. It runs after loadCliEnv, so
// both sources reach it.
const rawDbType = process.env.DATABASE_TYPE;
if (rawDbType?.trim() && rawDbType !== 'sqlite' && rawDbType !== 'postgres') {
  throw new Error(`DATABASE_TYPE must be "sqlite" or "postgres" (got ${JSON.stringify(rawDbType)})`);
}

// The other boot guard that matters for a DDL-issuing connection is re-applied explicitly:
// DATABASE_NAME must not resolve to the main (auth/audit) SQLite file, or data migrations would
// run against the wrong database. Resolved exactly like the runtime (env → default), so the CLI
// and the app make the same call.
const sqlitePathCollision = sqliteDataMainPathCollision(process.env);
if (sqlitePathCollision) {
  throw new Error(sqlitePathCollision);
}

const dbType = process.env.DATABASE_TYPE?.trim() || 'sqlite';

// Same POSTGRES_SCHEMA rule as boot: a mixed-case name is quoted by TypeORM (ledger) but folded to
// lower case in the unquoted search_path (raw migration DDL), splitting one migration run across two
// schemas.
const pgSchemaError =
  dbType === 'postgres' && process.env.POSTGRES_SCHEMA ? postgresSchemaError(process.env.POSTGRES_SCHEMA) : null;
if (pgSchemaError) {
  throw new Error(pgSchemaError);
}

const sourceGlob = (...segments: string[]): string => path.join(__dirname, ...segments).replace(/\\/g, '/');

// Scoped to the DATA-owned modules only (session/webhook/message/template/engine/integration/status-store/automation),
// mirroring the runtime data connection (app.module.ts). A broad '**' glob would also sweep in the main-owned
// auth/audit entities and pollute `migration:generate` against the data DB with their DDL.
const dataEntities = [
  sourceGlob('..', 'modules', 'session', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'webhook', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'message', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'template', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'engine', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'integration', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'status-store', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'automation', '**', '*.entity{.ts,.js}'),
  sourceGlob('..', 'modules', 'scheduler', '**', '*.entity{.ts,.js}'),
];
const dataMigrations = [sourceGlob('migrations', '*{.ts,.js}')];

// SQLite configuration
const sqliteDatabasePath = process.env.DATABASE_NAME?.trim() || './data/openwa.sqlite';
const sqliteJournalMode = parseStrictSqliteJournalMode(process.env.SQLITE_JOURNAL_MODE);
const sqliteDataSourceOptions: DataSourceOptions = {
  type: 'better-sqlite3',
  database: sqliteDatabasePath,
  prepareDatabase: createSqlitePrepareDatabase(sqliteDatabasePath, sqliteJournalMode),
  entities: dataEntities,
  migrations: dataMigrations,
  synchronize: false,
  logging: process.env.DATABASE_LOGGING === 'true',
};

// PostgreSQL configuration.
//
// Exported as plain DataSourceOptions, NOT a DataSource instance: the TypeORM CLI's loadDataSource()
// rejects a data-source file that exports more than one DataSource instance ("must contain only one
// export of DataSource"). Keeping the postgres config as an options object leaves exactly one instance
// export (the default below) so every `migration:*` command resolves it.
// Schema selection: a non-public POSTGRES_SCHEMA sets TypeORM's `schema` option AND the session
// search_path (by a statement on connect, see postgresUtcExtra) so the project's RAW, unqualified migration SQL
// (CREATE TABLE "x"..., ALTER TABLE "y"...) resolves to the configured schema. TypeORM's `schema`
// option alone does NOT set search_path: without that statement, raw DDL would land in
// `public` while the migration ledger lands in the configured schema. `<schema>,public` keeps public
// on the path so pg_catalog + any public helpers still resolve; the configured schema wins.
//
// Exported as a builder so the schema/search_path logic is unit-testable without mutating process.env
// or reloading the module. The default `postgresDataSourceOptions` reads the loaded env at module eval.
export function buildPostgresDataSourceOptions(env: NodeJS.ProcessEnv = process.env): DataSourceOptions {
  const schema = env.POSTGRES_SCHEMA?.trim() || 'public';
  const useCustomSearchPath = schema !== 'public';
  const connectionTimeoutMillis = resolveNonNegativeIntEnv(env.DATABASE_CONNECTION_TIMEOUT_MS, 10000, MAX_TIMER_MS);
  return {
    type: 'postgres',
    schema,
    host: env.DATABASE_HOST?.trim() || 'localhost',
    port: resolvePositiveIntEnv(env.DATABASE_PORT, 5432, 65535),
    username: env.DATABASE_USERNAME?.trim() || undefined,
    password: env.DATABASE_PASSWORD,
    database: env.DATABASE_NAME?.trim() || 'openwa',
    entities: dataEntities,
    migrations: dataMigrations,
    synchronize: false, // Never auto-sync in production
    logging: env.DATABASE_LOGGING === 'true',
    ssl:
      env.DATABASE_SSL === 'true'
        ? {
            rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
          }
        : false,
    extra: {
      // Same UTC pin the runtime data connection carries (pg-boot-migrations.ts): a migration that
      // rewrites a timestamp column must mean the same thing as the app that wrote it. The search_path of
      // a non-public schema (see above) is set in the same connect hook, as on the runtime connection.
      ...postgresUtcExtra(connectionTimeoutMillis, useCustomSearchPath ? { searchPath: `${schema},public` } : {}),
      max: resolveNonNegativeIntEnv(env.DATABASE_POOL_SIZE, 10),
      // Pool resilience only. NO statement_timeout here: this connection runs migrations, and a
      // long CREATE INDEX / backfill must not be aborted mid-flight.
      idleTimeoutMillis: resolveNonNegativeIntEnv(env.DATABASE_IDLE_TIMEOUT_MS, 30000, MAX_TIMER_MS),
      connectionTimeoutMillis,
    },
  };
}

export const postgresDataSourceOptions: DataSourceOptions = buildPostgresDataSourceOptions();

// Exactly ONE DataSource instance is exported (the default), selected by DATABASE_TYPE.
export default new DataSource(dbType === 'postgres' ? postgresDataSourceOptions : sqliteDataSourceOptions);
