import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `chat_states.unreadCount`, what a Baileys chat holds unread: its count of messages, or a mark set by hand. It was
 * held in memory alone, so every chat read as read after a restart. Existing rows keep null, which is nothing unread.
 * Hand-authored because `synchronize` is off on the `data` connection for Postgres; the `hasColumn` guard keeps it
 * idempotent where synchronize already added the column.
 */
export class AddChatStateUnreadCount1793500000000 implements MigrationInterface {
  name = 'AddChatStateUnreadCount1793500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('chat_states')) || (await queryRunner.hasColumn('chat_states', 'unreadCount'))) {
      return;
    }
    await queryRunner.query(`ALTER TABLE "chat_states" ADD COLUMN "unreadCount" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasColumn('chat_states', 'unreadCount'))) return;
    // A row that holds nothing but the count carries the epoch as its date. The release before kept no row for such a
    // chat, and would read one as a chat with a state.
    await queryRunner.query(`DELETE FROM "chat_states" WHERE "updatedAt" < '1970-01-02'`);
    await queryRunner.query(`ALTER TABLE "chat_states" DROP COLUMN "unreadCount"`);
  }
}
