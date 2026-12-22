import { DataSource, type QueryRunner } from 'typeorm';
import { DropMessagesCreatedAtIndex1793300000000 } from '../1793300000000-DropMessagesCreatedAtIndex';

describe('DropMessagesCreatedAtIndex1793300000000 migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    await ds.query(`CREATE TABLE "messages" ("id" text PRIMARY KEY, "createdAt" text NOT NULL)`);
    await ds.query(`CREATE INDEX "IDX_messages_createdAt" ON "messages" ("createdAt")`);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('drops IDX_messages_createdAt in up() and recreates it in down()', async () => {
    const runner = ds.createQueryRunner();
    const migration = new DropMessagesCreatedAtIndex1793300000000();

    const listIndexes = async (): Promise<string[]> =>
      (await ds.query<Array<{ name: string }>>(`PRAGMA index_list('messages')`)).map(r => r.name);

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();
    expect(await listIndexes()).not.toContain('IDX_messages_createdAt');

    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();
    expect(await listIndexes()).toContain('IDX_messages_createdAt');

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

    const migration = new DropMessagesCreatedAtIndex1793300000000();
    await migration.up(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    // Bounded: while it waits behind one long read, every other query on `messages` waits behind it.
    expect(queries.slice(1)).toEqual([
      "SET LOCAL lock_timeout = '10s'",
      'DROP INDEX IF EXISTS "public"."IDX_messages_createdAt"',
      'SET LOCAL lock_timeout TO DEFAULT',
    ]);

    queries.length = 0;
    await migration.down(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toContain('CREATE INDEX IF NOT EXISTS "IDX_messages_createdAt" ON "public"."messages"');
  });
});
