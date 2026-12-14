import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `sessions.pairedNodeId` and `sessions.pairedNodeUrl`: the node whose local auth volume
 * holds the session's WhatsApp credentials, and where it answers HTTP for forwarded start/delete
 * requests while the session is stopped or unowned. NULL for existing rows and cleared on logout
 * or terminal unlink. Hand-authored because `synchronize` is off on the `data` connection for
 * PostgreSQL.
 */
export class AddSessionPairedNode1792700000000 implements MigrationInterface {
  name = 'AddSessionPairedNode1792700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasColumn('sessions', 'pairedNodeId'))) {
      await queryRunner.query(`ALTER TABLE "sessions" ADD COLUMN "pairedNodeId" varchar(190)`);
    }
    if (!(await queryRunner.hasColumn('sessions', 'pairedNodeUrl'))) {
      await queryRunner.query(`ALTER TABLE "sessions" ADD COLUMN "pairedNodeUrl" varchar(2048)`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasColumn('sessions', 'pairedNodeUrl')) {
      await queryRunner.query(`ALTER TABLE "sessions" DROP COLUMN "pairedNodeUrl"`);
    }
    if (await queryRunner.hasColumn('sessions', 'pairedNodeId')) {
      await queryRunner.query(`ALTER TABLE "sessions" DROP COLUMN "pairedNodeId"`);
    }
  }
}
