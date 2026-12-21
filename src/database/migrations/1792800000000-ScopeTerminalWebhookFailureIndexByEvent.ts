import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, qualifyPgTable } from '../pg-schema-ddl';

/**
 * Scope the partial unique index on terminal `webhook_delivery_failures` rows by `event` so
 * Note-to-Self messages that dispatch both `message.sent` and `message.received` under the same
 * `(webhookId, idempotencyKey)` keep independent dead-letter records.
 */
export class ScopeTerminalWebhookFailureIndexByEvent1792800000000 implements MigrationInterface {
  name = 'ScopeTerminalWebhookFailureIndexByEvent1792800000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const opts = (queryRunner.dataSource ?? queryRunner.connection)?.options as
      { type?: string; schema?: string } | undefined;
    if (opts?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    const table = qualifyPgTable(opts, 'webhook_delivery_failures', true);
    const payloadOrder = (await queryRunner.hasColumn('webhook_delivery_failures', 'payload'))
      ? 'CASE WHEN "payload" IS NOT NULL THEN 0 ELSE 1 END,'
      : '';
    // Keep one terminal record per (webhookId, idempotencyKey, event) so both migration upgrades
    // and SQLite synchronize boots converge before creating the 3-column partial unique index.
    await queryRunner.query(`DELETE FROM ${table} WHERE "id" IN (
      SELECT "id" FROM (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY "webhookId", "idempotencyKey", "event"
          ORDER BY ${payloadOrder}
            "attempts" DESC, "createdAt" DESC, "id" DESC
        ) AS ordinal FROM ${table}
        WHERE "attempts" > 0 AND "idempotencyKey" IS NOT NULL
      ) AS ranked WHERE ordinal > 1
    )`);
    await dropIndexIfExists(queryRunner, 'UQ_webhook_delivery_failures_terminal');
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "UQ_webhook_delivery_failures_terminal"
      ON ${table} ("webhookId", "idempotencyKey", "event") WHERE "attempts" > 0`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const opts = (queryRunner.dataSource ?? queryRunner.connection)?.options as
      { type?: string; schema?: string } | undefined;
    if (opts?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    const table = qualifyPgTable(opts, 'webhook_delivery_failures', true);
    await dropIndexIfExists(queryRunner, 'UQ_webhook_delivery_failures_terminal');
    const payloadOrder = (await queryRunner.hasColumn('webhook_delivery_failures', 'payload'))
      ? 'CASE WHEN "payload" IS NOT NULL THEN 0 ELSE 1 END,'
      : '';
    // Collapse any cross-event duplicates before restoring the 2-column unique index.
    await queryRunner.query(`DELETE FROM ${table} WHERE "id" IN (
      SELECT "id" FROM (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY "webhookId", "idempotencyKey"
          ORDER BY ${payloadOrder}
            "attempts" DESC, "createdAt" DESC, "id" DESC
        ) AS ordinal FROM ${table}
        WHERE "attempts" > 0 AND "idempotencyKey" IS NOT NULL
      ) AS ranked WHERE ordinal > 1
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "UQ_webhook_delivery_failures_terminal"
      ON ${table} ("webhookId", "idempotencyKey") WHERE "attempts" > 0`);
  }
}
