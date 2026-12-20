/* istanbul ignore file -- PG-gated: only runs under DATABASE_TYPE=postgres (test-postgres CI job);
   skipped in the default test job, so its lines would be unread and skew the global coverage gate. */
import 'reflect-metadata';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, type DataSourceOptions } from 'typeorm';

/**
 * PostgreSQL migration-chain vs entity-metadata drift gate.
 *
 * Mirrors migration-drift.spec.ts on a real PostgreSQL instance: applies both migration chains to
 * clean scratch databases, queries TypeORM's schema builder dry-run (log()), and compares the
 * resulting DDL multiset verbatim against __fixtures__/known-pg-migration-drift.json. Any new
 * entity column, constraint, or index without a matching migration fails immediately.
 */
const POSTGRES_ENABLED = process.env.DATABASE_TYPE === 'postgres';

const DATA_SCRATCH_DB = 'openwa_pg_migration_drift_data_probe';
const MAIN_SCRATCH_DB = 'openwa_pg_migration_drift_main_probe';

const repoRoot = join(__dirname, '../../../..');
const FIXTURE_PATH = join(__dirname, '__fixtures__/known-pg-migration-drift.json');

const importMigrations = (dir: string): unknown[] => {
  const out: unknown[] = [];
  for (const file of readdirSync(dir)
    .filter(f => f.endsWith('.ts') && !f.includes('__tests__') && !f.endsWith('.spec.ts'))
    .sort()) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(join(dir, file)) as Record<string, unknown>;
    const Ctor = Object.values(mod).find(
      (v): v is new () => { up: (runner: never) => Promise<void> } =>
        typeof v === 'function' && (v as { prototype?: { up?: unknown } }).prototype?.up !== undefined,
    );
    if (!Ctor) throw new Error(`Non-migration file in chain dir: ${file}`);
    out.push(Ctor);
  }
  return out;
};

const dataEntities = [
  join(repoRoot, 'src/modules/session/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/webhook/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/message/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/template/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/engine/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/integration/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/status-store/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/automation/**/*.entity{.ts,.js}'),
];

const mainEntities = [
  join(repoRoot, 'src/modules/auth/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/modules/audit/**/*.entity{.ts,.js}'),
  join(repoRoot, 'src/core/plugins/**/*.entity{.ts,.js}'),
];

const connection = (database: string): DataSourceOptions => ({
  type: 'postgres',
  host: process.env.DATABASE_HOST || 'localhost',
  port: Number(process.env.DATABASE_PORT || 5432),
  username: process.env.DATABASE_USERNAME || 'openwa',
  password: process.env.DATABASE_PASSWORD || 'openwa',
  database,
});

async function measureDrift(ds: DataSource): Promise<string[]> {
  await ds.initialize();
  try {
    await ds.runMigrations({ transaction: 'all' });
    // TypeORM's Postgres query runner queries typeorm_metadata during getTables() when generated
    // columns exist, even in dry-run log() mode where the builder never creates the table first.
    await ds.query(
      'CREATE TABLE IF NOT EXISTS "typeorm_metadata" ("type" varchar NOT NULL, "database" varchar, "schema" varchar, "table" varchar, "name" varchar, "value" text)',
    );
    const builder = ds.driver.createSchemaBuilder() as unknown as {
      log: () => Promise<{ upQueries: { query: string }[] }>;
    };
    const { upQueries } = await builder.log();
    return upQueries.map(q => q.query).filter(sql => !/typeorm_metadata/i.test(sql));
  } finally {
    await ds.destroy().catch(() => undefined);
  }
}

const tally = (statements: string[]): Map<string, number> =>
  statements.reduce((counts, sql) => counts.set(sql, (counts.get(sql) ?? 0) + 1), new Map<string, number>());

const expectDriftMatchesSnapshot = (actual: string[], known: string[]): void => {
  expect(Array.isArray(known)).toBe(true);
  const actualCounts = tally(actual);
  const knownCounts = tally(known);
  const describe = (sql: string, from: number, to: number): string => `${from} -> ${to}  ${sql}`;
  const unexpected: string[] = [];
  const missing: string[] = [];
  for (const sql of new Set([...actualCounts.keys(), ...knownCounts.keys()])) {
    const got = actualCounts.get(sql) ?? 0;
    const want = knownCounts.get(sql) ?? 0;
    if (got > want) unexpected.push(describe(sql, want, got));
    if (got < want) missing.push(describe(sql, want, got));
  }
  expect({ unexpected, missing }).toEqual({ unexpected: [], missing: [] });
};

(POSTGRES_ENABLED ? describe : describe.skip)('PostgreSQL migration chain matches entity metadata (drift gate)', () => {
  let admin: DataSource;
  let dataDs: DataSource | undefined;
  let mainDs: DataSource | undefined;

  const known = (): { data: string[]; main: string[] } =>
    JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { data: string[]; main: string[] };

  beforeAll(async () => {
    admin = new DataSource(connection(process.env.DATABASE_NAME || 'openwa'));
    await admin.initialize();
    for (const db of [DATA_SCRATCH_DB, MAIN_SCRATCH_DB]) {
      await admin.query(`DROP DATABASE IF EXISTS "${db}"`);
      await admin.query(`CREATE DATABASE "${db}"`);
      const prep = new DataSource(connection(db));
      await prep.initialize();
      try {
        await prep.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" SCHEMA public');
      } finally {
        await prep.destroy();
      }
    }
  }, 60_000);

  afterAll(async () => {
    await dataDs?.destroy().catch(() => undefined);
    await mainDs?.destroy().catch(() => undefined);
    for (const db of [DATA_SCRATCH_DB, MAIN_SCRATCH_DB]) {
      await admin?.query(`DROP DATABASE IF EXISTS "${db}"`).catch(() => undefined);
    }
    await admin?.destroy().catch(() => undefined);
  });

  it('data connection: drift is EXACTLY the pinned PostgreSQL baseline', async () => {
    dataDs = new DataSource({
      ...connection(DATA_SCRATCH_DB),
      entities: dataEntities,
      migrations: importMigrations(join(repoRoot, 'src/database/migrations')) as never,
    });
    expectDriftMatchesSnapshot(await measureDrift(dataDs), known().data);
  }, 120_000);

  it('main connection: drift is EXACTLY the pinned PostgreSQL baseline', async () => {
    const prevMainType = process.env.MAIN_DATABASE_TYPE;
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    try {
      mainDs = new DataSource({
        ...connection(MAIN_SCRATCH_DB),
        entities: mainEntities,
        migrations: importMigrations(join(repoRoot, 'src/database/migrations-main')) as never,
        migrationsTableName: 'migrations_main',
      });
      expectDriftMatchesSnapshot(await measureDrift(mainDs), known().main);
    } finally {
      if (prevMainType === undefined) delete process.env.MAIN_DATABASE_TYPE;
      else process.env.MAIN_DATABASE_TYPE = prevMainType;
    }
  }, 120_000);
});
