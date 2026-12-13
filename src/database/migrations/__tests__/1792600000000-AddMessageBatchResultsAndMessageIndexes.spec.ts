import { DataSource, type QueryRunner } from 'typeorm';
import { AddMessageBatchResultsAndMessageIndexes1792600000000 } from '../1792600000000-AddMessageBatchResultsAndMessageIndexes';

describe('AddMessageBatchResultsAndMessageIndexes migration', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    await ds.initialize();
    await ds.query(
      `CREATE TABLE "messages" ("id" varchar PRIMARY KEY NOT NULL, "sessionId" varchar NOT NULL, ` +
        `"chatId" varchar NOT NULL, "direction" varchar NOT NULL, "status" varchar NOT NULL, ` +
        `"mediaPath" varchar, "createdAt" datetime NOT NULL DEFAULT (datetime('now')))`,
    );
    await ds.query(`CREATE INDEX "IDX_befd307485dbf0559d17e4a4d2" ON "messages" ("status")`);
    await ds.query(
      `CREATE TABLE "message_batches" ("id" varchar PRIMARY KEY NOT NULL, "batch_id" varchar NOT NULL, ` +
        `"session_id" varchar NOT NULL, "status" varchar NOT NULL DEFAULT ('pending'), ` +
        `"messages" text NOT NULL, "options" text, "progress" text, "results" text, ` +
        `"current_index" integer NOT NULL DEFAULT (0), ` +
        `"created_at" datetime NOT NULL DEFAULT (datetime('now')), ` +
        `"updated_at" datetime NOT NULL DEFAULT (datetime('now')))`,
    );
  });

  afterEach(async () => {
    await ds.destroy();
  });

  const indexNames = async (runner: QueryRunner, table: string): Promise<string[]> => {
    const rows = (await runner.query(`PRAGMA index_list("${table}")`)) as Array<{ name: string }>;
    return rows.map(row => row.name);
  };

  it('creates message_batch_results and message indexes, drops redundant status index, and is idempotent', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddMessageBatchResultsAndMessageIndexes1792600000000();

    await migration.up(runner);
    expect(await runner.hasTable('message_batch_results')).toBe(true);
    const indexes = await indexNames(runner, 'messages');
    expect(indexes).toContain('IDX_messages_createdAt_direction_sessionId');
    expect(indexes).toContain('IDX_messages_sessionId_chatId_direction_createdAt');
    expect(indexes).toContain('IDX_messages_mediaPath_createdAt_id');
    expect(indexes).not.toContain('IDX_befd307485dbf0559d17e4a4d2');

    // Second up() is a safe no-op.
    await expect(migration.up(runner)).resolves.not.toThrow();
    await runner.release();
  });

  it('losslessly restores per-item results into message_batches.results on down() without clobbering legacy rows', async () => {
    const runner = ds.createQueryRunner();
    const migration = new AddMessageBatchResultsAndMessageIndexes1792600000000();
    await migration.up(runner);

    await runner.query(
      `INSERT INTO "message_batches" ("id", "batch_id", "session_id", "status", "messages", "results") ` +
        `VALUES ('b-norm', 'batch-1', 's1', 'completed', '[]', '[]')`,
    );
    const legacyResults = JSON.stringify([
      { chatId: 'legacy@c.us', status: 'sent', messageId: 'wa-legacy', sentAt: '2026-01-01T00:00:00.000Z' },
    ]);
    await runner.query(
      `INSERT INTO "message_batches" ("id", "batch_id", "session_id", "status", "messages", "results") ` +
        `VALUES ('b-legacy', 'batch-2', 's1', 'completed', '[]', ?)`,
      [legacyResults],
    );

    // Insert index 1 before index 0 to confirm ordered reconstruction.
    await runner.query(
      `INSERT INTO "message_batch_results" ("batchDbId", "itemIndex", "chatId", "status", "messageId", "error", "sentAt") ` +
        `VALUES ('b-norm', 1, '2@c.us', 'failed', NULL, ?, NULL)`,
      [JSON.stringify({ code: 'SEND_FAILED', message: 'not registered' })],
    );
    await runner.query(
      `INSERT INTO "message_batch_results" ("batchDbId", "itemIndex", "chatId", "status", "messageId", "error", "sentAt") ` +
        `VALUES ('b-norm', 0, '1@c.us', 'sent', 'wa-0', NULL, '2026-08-07T12:00:00.000Z')`,
    );

    await migration.down(runner);

    expect(await runner.hasTable('message_batch_results')).toBe(false);
    const indexes = await indexNames(runner, 'messages');
    expect(indexes).not.toContain('IDX_messages_createdAt_direction_sessionId');
    expect(indexes).not.toContain('IDX_messages_sessionId_chatId_direction_createdAt');
    expect(indexes).not.toContain('IDX_messages_mediaPath_createdAt_id');
    expect(indexes).toContain('IDX_befd307485dbf0559d17e4a4d2');

    const [normRow] = (await runner.query(`SELECT "results" FROM "message_batches" WHERE "id" = 'b-norm'`)) as Array<{
      results: string;
    }>;
    expect(JSON.parse(normRow.results)).toEqual([
      { chatId: '1@c.us', status: 'sent', messageId: 'wa-0', sentAt: '2026-08-07T12:00:00.000Z' },
      { chatId: '2@c.us', status: 'failed', error: { code: 'SEND_FAILED', message: 'not registered' } },
    ]);

    const [legacyRow] = (await runner.query(
      `SELECT "results" FROM "message_batches" WHERE "id" = 'b-legacy'`,
    )) as Array<{ results: string }>;
    expect(legacyRow.results).toBe(legacyResults);

    await runner.release();
  });

  it('uses $1/$2 placeholders and lifts statement_timeout on PostgreSQL down()', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const pgRunner = {
      dataSource: { options: { type: 'postgres' } },
      hasTable: jest.fn().mockResolvedValue(true),
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.startsWith('SELECT "batchDbId"')) {
          return Promise.resolve([
            {
              batchDbId: 'b-pg',
              itemIndex: 0,
              chatId: '1@c.us',
              status: 'sent',
              messageId: 'wa-pg',
              error: null,
              sentAt: '2026-08-07T12:00:00.000Z',
            },
          ]);
        }
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    await new AddMessageBatchResultsAndMessageIndexes1792600000000().down(pgRunner);

    expect(calls[0].sql).toBe('SET LOCAL statement_timeout = 0');
    const updateCall = calls.find(c => c.sql.startsWith('UPDATE "message_batches"'));
    expect(updateCall).toEqual({
      sql: 'UPDATE "message_batches" SET "results" = $1 WHERE "id" = $2',
      params: [
        JSON.stringify([{ chatId: '1@c.us', status: 'sent', messageId: 'wa-pg', sentAt: '2026-08-07T12:00:00.000Z' }]),
        'b-pg',
      ],
    });
  });
});
