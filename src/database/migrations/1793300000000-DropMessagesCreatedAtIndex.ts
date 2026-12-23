import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, qualifyPgTable } from '../pg-schema-ddl';

/**
 * Drops the redundant standalone `IDX_messages_createdAt` index on `messages(createdAt)`, whose
 * createdAt-only range queries are fully covered by the leading column of the composite
 * `IDX_messages_createdAt_direction_sessionId` index added in `1792600000000`.
 */
export class DropMessagesCreatedAtIndex1793300000000 implements MigrationInterface {
  name = 'DropMessagesCreatedAtIndex1793300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const postgres = (queryRunner.dataSource ?? queryRunner.connection).options.type === 'postgres';
    if (postgres) {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
      // While the drop waits behind one long read, such as a dump, every later query on `messages` waits behind it on
      // the nodes still serving. Past this the attempt fails with nothing changed. A start makes ten, seconds apart
      // (retryAttempts in app.module.ts), so those queries get through in between.
      await queryRunner.query(`SET LOCAL lock_timeout = '10s'`);
    }
    if (await queryRunner.hasTable('messages')) {
      await dropIndexIfExists(queryRunner, 'IDX_messages_createdAt');
    }
    if (postgres) await queryRunner.query('SET LOCAL lock_timeout TO DEFAULT');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const opts = (queryRunner.dataSource ?? queryRunner.connection).options as { type?: string; schema?: string };
    if (opts.type === 'postgres') {
      await queryRunner.query('SET LOCAL statement_timeout = 0');
    }
    if (await queryRunner.hasTable('messages')) {
      const table = qualifyPgTable(opts, 'messages', true);
      await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_messages_createdAt" ON ${table} ("createdAt")`);
    }
  }
}
