import { MigrationInterface, QueryRunner } from 'typeorm';
import { qualifyPgTable } from '../pg-schema-ddl';

/**
 * Deletes the lid and phone pairs that were only looked up, not reported by WhatsApp, since Baileys 7.1.1 came in:
 * up to 7.2.0 its own store could answer such a lookup with a pair nobody had checked. A deleted row is only a cache
 * miss: a report or a lookup writes the pair again. The session folders are cleaned when they are next opened.
 *
 * `scrub` is shared with import-data, which restores rows from archives taken before this migration ran.
 */
export class DropUnreportedLidMappings1793400000000 implements MigrationInterface {
  name = 'DropUnreportedLidMappings1793400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await DropUnreportedLidMappings1793400000000.scrub(queryRunner);
  }

  static async scrub(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('lid_mappings'))) return;
    const table = qualifyPgTable((queryRunner.dataSource ?? queryRunner.connection)?.options, 'lid_mappings', true);
    await queryRunner.query(
      `DELETE FROM ${table} WHERE NOT "isReported" AND "phone" IS NOT NULL AND "updatedAt" >= '2026-12-08 00:00:00'`,
    );
  }

  public async down(): Promise<void> {
    // Nothing to restore.
  }
}
