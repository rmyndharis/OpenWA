import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `sessions.pairedCredential` (SHA-256 hex fingerprint of the active credential set) and
 * `sessions.pairedCredentialAt` (`READY` timestamp binding that fingerprint to the last completed
 * pairing). Both are nullable, populated on `READY`, and cleared with `pairedNodeId` and
 * `pairedNodeUrl` on logout, terminal unlink, or relink. `pairedCredentialAt` matches `connectedAt`'s
 * dialect type (`timestamp` on PostgreSQL, `text` on SQLite).
 */
export class AddSessionPairedCredential1792900000000 implements MigrationInterface {
  name = 'AddSessionPairedCredential1792900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasColumn('sessions', 'pairedCredential'))) {
      await queryRunner.query(`ALTER TABLE "sessions" ADD COLUMN "pairedCredential" varchar(64)`);
    }
    if (!(await queryRunner.hasColumn('sessions', 'pairedCredentialAt'))) {
      const atType = queryRunner.connection.options.type === 'postgres' ? 'timestamp' : 'text';
      await queryRunner.query(`ALTER TABLE "sessions" ADD COLUMN "pairedCredentialAt" ${atType}`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasColumn('sessions', 'pairedCredentialAt')) {
      await queryRunner.query(`ALTER TABLE "sessions" DROP COLUMN "pairedCredentialAt"`);
    }
    if (await queryRunner.hasColumn('sessions', 'pairedCredential')) {
      await queryRunner.query(`ALTER TABLE "sessions" DROP COLUMN "pairedCredential"`);
    }
  }
}
