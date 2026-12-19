import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists } from '../pg-schema-ddl';

/**
 * Scope `send_idempotency_keys` uniqueness to `(sessionId, apiKeyId, idempotencyKey)` so one API
 * key's `Idempotency-Key` cannot collide with, replay, or block another API key's send on the
 * same session. Uses `NOT NULL DEFAULT ''` to avoid SQL `NULL != NULL` uniqueness gaps across
 * dialects.
 */
export class ScopeSendIdempotencyKeyByApiKey1793200000000 implements MigrationInterface {
  name = 'ScopeSendIdempotencyKeyByApiKey1793200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('send_idempotency_keys'))) return;
    if ((queryRunner.dataSource ?? queryRunner.connection)?.options?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    if (!(await queryRunner.hasColumn('send_idempotency_keys', 'apiKeyId'))) {
      await queryRunner.query(`ALTER TABLE "send_idempotency_keys" ADD COLUMN "apiKeyId" varchar NOT NULL DEFAULT ''`);
    }
    await dropIndexIfExists(queryRunner, 'UQ_send_idempotency_keys_session_key');
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_send_idempotency_keys_session_apikey_key" ` +
        `ON "send_idempotency_keys" ("sessionId", "apiKeyId", "idempotencyKey")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('send_idempotency_keys'))) return;
    if ((queryRunner.dataSource ?? queryRunner.connection)?.options?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    await dropIndexIfExists(queryRunner, 'UQ_send_idempotency_keys_session_apikey_key');
    // Collapse any cross-apiKeyId duplicates before restoring the 2-column unique index.
    await queryRunner.query(`DELETE FROM "send_idempotency_keys" WHERE "id" IN (
      SELECT "id" FROM (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY "sessionId", "idempotencyKey"
          ORDER BY "createdAt" DESC, "id" DESC
        ) AS ordinal FROM "send_idempotency_keys"
      ) AS ranked WHERE ordinal > 1
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_send_idempotency_keys_session_key" ` +
        `ON "send_idempotency_keys" ("sessionId", "idempotencyKey")`,
    );
    if (await queryRunner.hasColumn('send_idempotency_keys', 'apiKeyId')) {
      await queryRunner.query(`ALTER TABLE "send_idempotency_keys" DROP COLUMN "apiKeyId"`);
    }
  }
}
