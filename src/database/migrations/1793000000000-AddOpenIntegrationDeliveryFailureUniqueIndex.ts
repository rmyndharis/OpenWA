import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, qualifyPgTable } from '../pg-schema-ddl';

/**
 * Deduplicate any pre-existing open (`redriven = false`) `integration_delivery_failures` rows per
 * `(direction, pluginId, instanceId, deliveryId)` and enforce a partial unique index so concurrent
 * replicas or reconciler/processor paths cannot insert duplicate open dead-letter rows.
 */
export class AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000 implements MigrationInterface {
  name = 'AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('integration_delivery_failures'))) return;
    const opts = (queryRunner.dataSource ?? queryRunner.connection)?.options as
      { type?: string; schema?: string } | undefined;
    if (opts?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    const table = qualifyPgTable(opts, 'integration_delivery_failures', true);
    const payloadOrder = (await queryRunner.hasColumn('integration_delivery_failures', 'payload'))
      ? 'CASE WHEN "payload" IS NOT NULL THEN 0 ELSE 1 END,'
      : '';
    const hasClaimedAt = await queryRunner.hasColumn('integration_delivery_failures', 'claimedAt');
    const unclaimedFilter = hasClaimedAt ? ' AND "claimedAt" IS NULL' : '';
    await queryRunner.query(`DELETE FROM ${table} WHERE "id" IN (
      SELECT "id" FROM (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY "direction", "pluginId", "instanceId", "deliveryId"
          ORDER BY ${payloadOrder}
            "attempts" DESC, "createdAt" DESC, "id" ASC
        ) AS ordinal
        FROM ${table}
        WHERE "redriven" = false${unclaimedFilter} AND "deliveryId" IS NOT NULL
      ) AS ranked WHERE ordinal > 1
    )`);
    const indexFilter = hasClaimedAt ? '"redriven" = false AND "claimedAt" IS NULL' : '"redriven" = false';
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_integration_delivery_failures_open_delivery" ` +
        `ON ${table} ("direction", "pluginId", "instanceId", "deliveryId") WHERE ${indexFilter}`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('integration_delivery_failures'))) return;
    if ((queryRunner.dataSource ?? queryRunner.connection)?.options?.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    await dropIndexIfExists(queryRunner, 'UQ_integration_delivery_failures_open_delivery');
  }
}
