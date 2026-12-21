import { DataSource, type QueryRunner } from 'typeorm';
import { ScopeTerminalWebhookFailureIndexByEvent1792800000000 } from '../1792800000000-ScopeTerminalWebhookFailureIndexByEvent';

describe('ScopeTerminalWebhookFailureIndexByEvent migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    await ds.query(`CREATE TABLE "webhook_delivery_failures" (
      "id" text PRIMARY KEY,
      "webhookId" text NOT NULL,
      "event" text NOT NULL,
      "idempotencyKey" text,
      "attempts" integer NOT NULL,
      "payload" text,
      "createdAt" text NOT NULL
    )`);
    await ds.query(`CREATE UNIQUE INDEX "UQ_webhook_delivery_failures_terminal"
      ON "webhook_delivery_failures" ("webhookId", "idempotencyKey") WHERE "attempts" > 0`);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('allows distinct events for the same (webhookId, idempotencyKey) after up(), enforces per-event uniqueness, and deduplicates cleanly on down()', async () => {
    const runner = ds.createQueryRunner();
    const migration = new ScopeTerminalWebhookFailureIndexByEvent1792800000000();

    await ds.query(`INSERT INTO "webhook_delivery_failures" VALUES
      ('sent-1', 'w1', 'message.sent', 'k1', 3, NULL, '2026-10-05'),
      ('unattempted-1', 'w1', 'message.received', 'k1', 0, NULL, '2026-10-03'),
      ('unkeyed-1', 'w1', 'message.sent', NULL, 2, NULL, '2026-10-05'),
      ('unkeyed-2', 'w1', 'message.received', NULL, 2, NULL, '2026-10-05')`);

    // Before up(), the old 2-column unique index blocks a cross-event terminal row for the same key.
    await expect(
      ds.query(`INSERT INTO "webhook_delivery_failures" VALUES
        ('recv-1', 'w1', 'message.received', 'k1', 2, '{"body":"kept"}', '2026-10-04')`),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    await migration.up(runner);
    // Idempotent second up() run.
    await expect(migration.up(runner)).resolves.not.toThrow();

    // Cross-event terminal failure for the same (webhookId, idempotencyKey) is now allowed.
    await expect(
      ds.query(`INSERT INTO "webhook_delivery_failures" VALUES
        ('recv-1', 'w1', 'message.received', 'k1', 2, '{"body":"kept"}', '2026-10-04')`),
    ).resolves.toBeDefined();

    // Same-event terminal duplicate is still rejected.
    await expect(
      ds.query(`INSERT INTO "webhook_delivery_failures" VALUES
        ('recv-dup', 'w1', 'message.received', 'k1', 1, NULL, '2026-10-06')`),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    // down() deduplicates cross-event terminal rows (keeping the payload-bearing row) before restoring the 2-column index.
    await migration.down(runner);
    await expect(migration.down(runner)).resolves.not.toThrow();

    const remaining = await ds.query<Array<{ id: string }>>(
      `SELECT "id" FROM "webhook_delivery_failures" ORDER BY "id"`,
    );
    expect(remaining.map(r => r.id)).toEqual(['recv-1', 'unattempted-1', 'unkeyed-1', 'unkeyed-2']);

    // The 2-column unique index is back in force after down().
    await expect(
      ds.query(`INSERT INTO "webhook_delivery_failures" VALUES
        ('sent-2', 'w1', 'message.sent', 'k1', 1, NULL, '2026-10-07')`),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    await runner.release();
  });

  it('uses PostgreSQL statement_timeout=0 and schema-qualified DROP INDEX in up() and down()', async () => {
    const queries: string[] = [];
    const pgRunner = {
      dataSource: { options: { type: 'postgres', schema: 'tenant' } },
      hasColumn: jest.fn().mockResolvedValue(true),
      query: jest.fn((sql: string) => {
        queries.push(sql);
        if (sql.includes('current_schema()')) return Promise.resolve([{ schema: 'tenant' }]);
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    const migration = new ScopeTerminalWebhookFailureIndexByEvent1792800000000();

    await migration.up(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toContain('DELETE FROM "tenant"."webhook_delivery_failures"');
    expect(queries[1]).toContain('PARTITION BY "webhookId", "idempotencyKey", "event"');
    expect(queries[2]).toBe('DROP INDEX IF EXISTS "tenant"."UQ_webhook_delivery_failures_terminal"');
    expect(queries[3]).toContain('ON "tenant"."webhook_delivery_failures"');
    expect(queries[3]).toContain('("webhookId", "idempotencyKey", "event") WHERE "attempts" > 0');

    queries.length = 0;
    await migration.down(pgRunner);
    expect(queries[0]).toBe('SET LOCAL statement_timeout = 0');
    expect(queries[1]).toBe('DROP INDEX IF EXISTS "tenant"."UQ_webhook_delivery_failures_terminal"');
    expect(queries[2]).toContain('DELETE FROM "tenant"."webhook_delivery_failures"');
    expect(queries[3]).toContain('ON "tenant"."webhook_delivery_failures"');
    expect(queries[3]).toContain('("webhookId", "idempotencyKey") WHERE "attempts" > 0');
  });
});
