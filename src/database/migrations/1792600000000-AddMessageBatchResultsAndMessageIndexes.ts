import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, dropTableIfExists } from '../pg-schema-ddl';

/**
 * Creates `message_batch_results` for O(1) per-item bulk result persistence and adds composite
 * and partial indexes on `messages` for stats aggregates, cold-reachout pacing and direction
 * filters, and archived-media cursor sweeps. Also drops the redundant single-column `messages(status)`
 * index (`IDX_befd307485dbf0559d17e4a4d2`), which is covered by `IDX_messages_status_createdAt`.
 *
 * Hand-authored because `synchronize` is off for the data connection on PostgreSQL (and optional
 * on SQLite). All statements are idempotent so synchronize-bootstrapped databases adopt cleanly.
 */
export class AddMessageBatchResultsAndMessageIndexes1792600000000 implements MigrationInterface {
  name = 'AddMessageBatchResultsAndMessageIndexes1792600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if ((queryRunner.dataSource ?? queryRunner.connection).options.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }

    if (!(await queryRunner.hasTable('message_batch_results')) && (await queryRunner.hasTable('message_batches'))) {
      await queryRunner.query(
        `CREATE TABLE "message_batch_results" ("batchDbId" varchar NOT NULL, "itemIndex" integer NOT NULL, ` +
          `"chatId" varchar(255) NOT NULL, "status" varchar(20) NOT NULL, "messageId" varchar(255), ` +
          `"error" text, "sentAt" varchar(40), ` +
          `CONSTRAINT "FK_message_batch_results_batchDbId" FOREIGN KEY ("batchDbId") ` +
          `REFERENCES "message_batches" ("id") ON DELETE CASCADE ON UPDATE NO ACTION, ` +
          `PRIMARY KEY ("batchDbId", "itemIndex"))`,
      );
    }

    if (await queryRunner.hasTable('messages')) {
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "IDX_messages_createdAt_direction_sessionId" ` +
          `ON "messages" ("createdAt", "direction", "sessionId")`,
      );
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "IDX_messages_sessionId_chatId_direction_createdAt" ` +
          `ON "messages" ("sessionId", "chatId", "direction", "createdAt")`,
      );
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "IDX_messages_mediaPath_createdAt_id" ` +
          `ON "messages" ("createdAt", "id") WHERE "mediaPath" IS NOT NULL`,
      );
      await dropIndexIfExists(queryRunner, 'IDX_befd307485dbf0559d17e4a4d2');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const isPostgres = (queryRunner.dataSource ?? queryRunner.connection).options.type === 'postgres';
    if (isPostgres) {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }

    if ((await queryRunner.hasTable('message_batch_results')) && (await queryRunner.hasTable('message_batches'))) {
      const rows = (await queryRunner.query(
        `SELECT "batchDbId", "itemIndex", "chatId", "status", "messageId", "error", "sentAt" ` +
          `FROM "message_batch_results" ORDER BY "batchDbId" ASC, "itemIndex" ASC`,
      )) as Array<{
        batchDbId: string;
        itemIndex: number;
        chatId: string;
        status: string;
        messageId: string | null;
        error: string | null;
        sentAt: string | null;
      }>;

      const byBatch = new Map<string, Array<Record<string, unknown>>>();
      for (const row of rows) {
        const item: Record<string, unknown> = {
          chatId: row.chatId,
          status: row.status,
        };
        if (row.messageId != null) item.messageId = row.messageId;
        if (row.error != null) {
          try {
            const parsed: unknown = JSON.parse(row.error);
            if (
              typeof parsed === 'object' &&
              parsed !== null &&
              typeof (parsed as { code?: unknown }).code === 'string' &&
              typeof (parsed as { message?: unknown }).message === 'string'
            ) {
              item.error = {
                code: (parsed as { code: string }).code,
                message: (parsed as { message: string }).message,
              };
            } else {
              item.error = { code: 'SEND_FAILED', message: row.error };
            }
          } catch {
            item.error = { code: 'SEND_FAILED', message: row.error };
          }
        }
        if (row.sentAt != null) item.sentAt = row.sentAt;
        const list = byBatch.get(row.batchDbId);
        if (list) list.push(item);
        else byBatch.set(row.batchDbId, [item]);
      }

      const updateSql = isPostgres
        ? `UPDATE "message_batches" SET "results" = $1 WHERE "id" = $2`
        : `UPDATE "message_batches" SET "results" = ? WHERE "id" = ?`;
      for (const [batchDbId, results] of byBatch) {
        await queryRunner.query(updateSql, [JSON.stringify(results), batchDbId]);
      }
    }

    if (await queryRunner.hasTable('messages')) {
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_befd307485dbf0559d17e4a4d2" ON "messages" ("status")`);
      await dropIndexIfExists(queryRunner, 'IDX_messages_mediaPath_createdAt_id');
      await dropIndexIfExists(queryRunner, 'IDX_messages_sessionId_chatId_direction_createdAt');
      await dropIndexIfExists(queryRunner, 'IDX_messages_createdAt_direction_sessionId');
    }

    await dropTableIfExists(queryRunner, 'message_batch_results');
  }
}
