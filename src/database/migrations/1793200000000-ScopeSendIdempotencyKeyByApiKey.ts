import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, qualifyPgTable } from '../pg-schema-ddl';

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
    const opts = (queryRunner.dataSource ?? queryRunner.connection)?.options as
      { type?: string; schema?: string } | undefined;
    if (opts?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    const table = qualifyPgTable(opts, 'send_idempotency_keys', true);
    if (!(await queryRunner.hasColumn('send_idempotency_keys', 'apiKeyId'))) {
      await queryRunner.query(`ALTER TABLE ${table} ADD COLUMN "apiKeyId" varchar NOT NULL DEFAULT ''`);
    }
    await dropIndexIfExists(queryRunner, 'UQ_send_idempotency_keys_session_key');
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_send_idempotency_keys_session_apikey_key" ` +
        `ON ${table} ("sessionId", "apiKeyId", "idempotencyKey")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('send_idempotency_keys'))) return;
    const opts = (queryRunner.dataSource ?? queryRunner.connection)?.options as
      { type?: string; schema?: string } | undefined;
    if (opts?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    const table = qualifyPgTable(opts, 'send_idempotency_keys', true);
    await dropIndexIfExists(queryRunner, 'UQ_send_idempotency_keys_session_apikey_key');
    // Collapse any cross-apiKeyId duplicates before restoring the 2-column unique index.
    await queryRunner.query(`DELETE FROM ${table} WHERE "id" IN (
      SELECT "id" FROM (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY "sessionId", "idempotencyKey"
          ORDER BY "createdAt" DESC, "id" DESC
        ) AS ordinal FROM ${table}
      ) AS ranked WHERE ordinal > 1
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_send_idempotency_keys_session_key" ` +
        `ON ${table} ("sessionId", "idempotencyKey")`,
    );
    if (await queryRunner.hasColumn('send_idempotency_keys', 'apiKeyId')) {
      await queryRunner.query(`ALTER TABLE ${table} DROP COLUMN "apiKeyId"`);
    }
  }
}
