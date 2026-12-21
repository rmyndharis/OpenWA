import { DataSource, type QueryRunner } from 'typeorm';
import { AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000 } from '../1793000000000-AddOpenIntegrationDeliveryFailureUniqueIndex';

describe('AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000 migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    await ds.query(`CREATE TABLE "integration_delivery_failures" (
      "id" text PRIMARY KEY,
      "direction" text NOT NULL,
      "pluginId" text NOT NULL,
      "instanceId" text NOT NULL,
      "deliveryId" text,
      "attempts" integer NOT NULL,
      "payload" text,
      "redriven" boolean NOT NULL DEFAULT 0,
      "claimedAt" text,
      "createdAt" text NOT NULL
    )`);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('deduplicates open unclaimed rows, creates partial unique index, and drops it cleanly on down()', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000();

    await ds.query(`INSERT INTO "integration_delivery_failures" VALUES
      ('open-nopayload', 'ingress', 'cw', 'i1', 'dlv-1', 5, NULL, 0, NULL, '2026-01-03'),
      ('open-payload-old', 'ingress', 'cw', 'i1', 'dlv-1', 2, '{"a":1}', 0, NULL, '2026-01-01'),
      ('open-payload-new', 'ingress', 'cw', 'i1', 'dlv-1', 2, '{"a":2}', 0, NULL, '2026-01-02'),
      ('claimed-1', 'ingress', 'cw', 'i1', 'dlv-1', 1, NULL, 0, '2026-01-02', '2026-01-02'),
      ('redriven-1', 'ingress', 'cw', 'i1', 'dlv-1', 1, NULL, 1, NULL, '2026-01-01'),
      ('null-dlv-1', 'ingress', 'cw', 'i1', NULL, 1, NULL, 0, NULL, '2026-01-01'),
      ('null-dlv-2', 'ingress', 'cw', 'i1', NULL, 1, NULL, 0, NULL, '2026-01-02')`);

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.not.toThrow();

    const remaining = await ds.query<Array<{ id: string }>>(
      `SELECT "id" FROM "integration_delivery_failures" ORDER BY "id"`,
    );
    expect(remaining.map(r => r.id)).toEqual([
      'claimed-1',
      'null-dlv-1',
      'null-dlv-2',
      'open-payload-new',
      'redriven-1',
    ]);

    // Duplicate open unclaimed row is rejected.
    await expect(
      ds.query(`INSERT INTO "integration_delivery_failures" VALUES
        ('dup-open', 'ingress', 'cw', 'i1', 'dlv-1', 1, NULL, 0, NULL, '2026-01-04')`),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    // down() drops the partial unique index so inserts succeed again.
    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();
    await expect(
      ds.query(`INSERT INTO "integration_delivery_failures" VALUES
        ('dup-after-down', 'ingress', 'cw', 'i1', 'dlv-1', 1, NULL, 0, NULL, '2026-01-04')`),
    ).resolves.toBeDefined();

    await runner.release();
  });

  it('sets statement_timeout = 0 on PostgreSQL in up() and down()', async () => {
    const queries: string[] = [];
    const pgRunner = {
      dataSource: { options: { type: 'postgres', schema: 'tenant' } },
      hasTable: jest.fn().mockResolvedValue(true),
      hasColumn: jest.fn().mockResolvedValue(true),
      query: jest.fn((sql: string) => {
        queries.push(sql);
        if (sql.includes('current_schema()')) return Promise.resolve([{ schema: 'tenant' }]);
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    const migration = new AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000();
    await migration.up(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toContain('DELETE FROM "tenant"."integration_delivery_failures"');
    expect(queries[2]).toContain('ON "tenant"."integration_delivery_failures"');
    expect(queries[2]).toContain('UQ_integration_delivery_failures_open_delivery');

    queries.length = 0;
    await migration.down(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toBe('DROP INDEX IF EXISTS "tenant"."UQ_integration_delivery_failures_open_delivery"');
  });
});
