import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists } from '../pg-schema-ddl';

/**
 * Adds composite index (sessionId, expiresAt) on `status_updates` so active status listings
 * filter directly by session and expiration without scanning all unexpired statuses across sessions.
 */
export class AddStatusUpdatesSessionExpiresAtIndex1793100000000 implements MigrationInterface {
  name = 'AddStatusUpdatesSessionExpiresAtIndex1793100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if ((queryRunner.dataSource ?? queryRunner.connection).options.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }

    if (await queryRunner.hasTable('status_updates')) {
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "IDX_status_updates_sessionId_expiresAt" ON "status_updates" ("sessionId", "expiresAt")`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if ((queryRunner.dataSource ?? queryRunner.connection).options.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }

    if (await queryRunner.hasTable('status_updates')) {
      await dropIndexIfExists(queryRunner, 'IDX_status_updates_sessionId_expiresAt');
    }
  }
}
