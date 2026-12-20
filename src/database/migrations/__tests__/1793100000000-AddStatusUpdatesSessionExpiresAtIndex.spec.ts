import { DataSource, type QueryRunner } from 'typeorm';
import { AddStatusUpdatesSessionExpiresAtIndex1793100000000 } from '../1793100000000-AddStatusUpdatesSessionExpiresAtIndex';

describe('AddStatusUpdatesSessionExpiresAtIndex1793100000000 migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    await ds.query(`CREATE TABLE "status_updates" (
      "id" text PRIMARY KEY,
      "sessionId" text NOT NULL,
      "expiresAt" text NOT NULL
    )`);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('creates IDX_status_updates_sessionId_expiresAt in up() and drops it in down()', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddStatusUpdatesSessionExpiresAtIndex1793100000000();

    const listIndexes = async (): Promise<string[]> =>
      (await ds.query<Array<{ name: string }>>(`PRAGMA index_list('status_updates')`)).map(r => r.name);

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();
    expect(await listIndexes()).toContain('IDX_status_updates_sessionId_expiresAt');

    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();
    expect(await listIndexes()).not.toContain('IDX_status_updates_sessionId_expiresAt');

    await runner.release();
  });

  it('sets statement_timeout = 0 on PostgreSQL in up() and down()', async () => {
    const queries: string[] = [];
    const pgRunner = {
      dataSource: { options: { type: 'postgres', schema: 'public' } },
      hasTable: jest.fn().mockResolvedValue(true),
      query: jest.fn((sql: string) => {
        queries.push(sql);
        if (sql.includes('current_schema()')) return Promise.resolve([{ schema: 'public' }]);
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    const migration = new AddStatusUpdatesSessionExpiresAtIndex1793100000000();
    await migration.up(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toContain('ON "public"."status_updates"');
    expect(queries[1]).toContain('IDX_status_updates_sessionId_expiresAt');

    queries.length = 0;
    await migration.down(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toBe('DROP INDEX IF EXISTS "public"."IDX_status_updates_sessionId_expiresAt"');
  });
});
