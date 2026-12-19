import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `chat_states.deletionFloor`, the epoch ms of a deletion that a message has since re-created the chat of: the
 * floor of the chat's messages, which keeps what the deleted conversation left under another spelling of the chat out
 * of the list after a restart. Existing rows keep null. Hand-authored because `synchronize` is off on the `data`
 * connection for Postgres; the `hasColumn` guard keeps it idempotent where synchronize already added the column.
 */
export class AddChatStateDeletionFloor1792500000000 implements MigrationInterface {
  name = 'AddChatStateDeletionFloor1792500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('chat_states')) || (await queryRunner.hasColumn('chat_states', 'deletionFloor'))) {
      return;
    }
    await queryRunner.query(`ALTER TABLE "chat_states" ADD COLUMN "deletionFloor" bigint`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasColumn('chat_states', 'deletionFloor'))) return;
    // A row that holds nothing but the floor is one the release before kept no row for: the chat a message re-created
    // had its row forgotten. A row that holds a state keeps it.
    await queryRunner.query(
      `DELETE FROM "chat_states" WHERE "deletionFloor" IS NOT NULL AND "deletedAt" IS NULL AND "muteEndTime" IS NULL ` +
        `AND NOT "archived" AND NOT "pinned"`,
    );
    await queryRunner.query(`ALTER TABLE "chat_states" DROP COLUMN "deletionFloor"`);
  }
}
