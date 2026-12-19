import { DataSource, type QueryRunner } from 'typeorm';
import { ScopeSendIdempotencyKeyByApiKey1793200000000 } from '../1793200000000-ScopeSendIdempotencyKeyByApiKey';

describe('ScopeSendIdempotencyKeyByApiKey1793200000000 migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    await ds.query(`CREATE TABLE "send_idempotency_keys" (
      "id" text PRIMARY KEY,
      "sessionId" text NOT NULL,
      "idempotencyKey" text NOT NULL,
      "createdAt" text NOT NULL
    )`);
    await ds.query(
      `CREATE UNIQUE INDEX "UQ_send_idempotency_keys_session_key" ON "send_idempotency_keys" ("sessionId", "idempotencyKey")`,
    );
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('scopes uniqueness by apiKeyId in up() and collapses cross-key duplicates cleanly in down()', async () => {
    const runner = ds.createQueryRunner();
    const migration = new ScopeSendIdempotencyKeyByApiKey1793200000000();

    await ds.query(`INSERT INTO "send_idempotency_keys" VALUES ('r0', 's1', 'k1', '2026-01-01')`);

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();

    // Distinct API keys can now claim the same (sessionId, idempotencyKey).
    await ds.query(`INSERT INTO "send_idempotency_keys" ("id", "sessionId", "apiKeyId", "idempotencyKey", "createdAt")
      VALUES ('r1', 's1', 'key-a', 'k1', '2026-01-02'), ('r2', 's1', 'key-b', 'k1', '2026-01-03')`);

    // Same API key collision is still rejected.
    await expect(
      ds.query(`INSERT INTO "send_idempotency_keys" ("id", "sessionId", "apiKeyId", "idempotencyKey", "createdAt")
        VALUES ('r-dup', 's1', 'key-a', 'k1', '2026-01-04')`),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    // down() keeps only the newest row per (sessionId, idempotencyKey), restores the 2-column index, and drops apiKeyId.
    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();

    const rows = await ds.query<Array<{ id: string }>>(`SELECT "id" FROM "send_idempotency_keys"`);
    expect(rows.map(r => r.id)).toEqual(['r2']);
    expect(await runner.hasColumn('send_idempotency_keys', 'apiKeyId')).toBe(false);

    await expect(
      ds.query(`INSERT INTO "send_idempotency_keys" ("id", "sessionId", "idempotencyKey", "createdAt")
        VALUES ('r3', 's1', 'k1', '2026-01-05')`),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    await runner.release();
  });

  it('sets statement_timeout = 0 on PostgreSQL in both up() and down()', async () => {
    const queries: string[] = [];
    const pgRunner = {
      dataSource: { options: { type: 'postgres', schema: 'tenant' } },
      hasTable: jest.fn().mockResolvedValue(true),
      hasColumn: jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
      query: jest.fn((sql: string) => {
        queries.push(sql);
        if (sql.includes('current_schema()')) return Promise.resolve([{ schema: 'tenant' }]);
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    const migration = new ScopeSendIdempotencyKeyByApiKey1793200000000();
    await migration.up(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries.some(q => q.includes('UQ_send_idempotency_keys_session_apikey_key'))).toBe(true);

    queries.length = 0;
    await migration.down(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries.some(q => q.includes('DROP COLUMN "apiKeyId"'))).toBe(true);
  });
});
