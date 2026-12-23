import { MigrationInterface, QueryRunner } from 'typeorm';
import { qualifyPgTable } from '../pg-schema-ddl';

/**
 * Clear what earlier releases kept on a revoked message's row.
 *
 * A revoke used to empty only `body`, leaving the inline media, quote and reactions in `metadata` and
 * the archived-media pointer in `mediaPath`/`mediaMimetype`, so the list and media endpoints kept
 * serving content the sender deleted. New revokes clear all of it; this brings the rows revoked
 * before that in line. The archived files those pointers referenced become unreferenced, and the
 * chat-media orphan sweep reaps them after its grace window.
 *
 * Idempotent, and `down` is a no-op: the cleared content is not recoverable. `scrub` is shared with
 * import-data, which restores rows from archives taken before this migration ran, and which may narrow it to a
 * `range` of rows.
 */
export class ScrubRevokedMessageContent1786900000000 implements MigrationInterface {
  name = 'ScrubRevokedMessageContent1786900000000';

  static async scrub(queryRunner: QueryRunner, range?: string): Promise<void> {
    if (!(await queryRunner.hasTable('messages'))) return;
    const messagesTable = qualifyPgTable((queryRunner.dataSource ?? queryRunner.connection)?.options, 'messages', true);
    await queryRunner.query(
      `UPDATE ${messagesTable} SET "body" = '', "metadata" = NULL, "mediaPath" = NULL, "mediaMimetype" = NULL WHERE "type" = 'revoked'` +
        (range ? ` AND ${range}` : ''),
    );
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    await ScrubRevokedMessageContent1786900000000.scrub(queryRunner);
  }

  public async down(): Promise<void> {
    // Nothing to restore.
  }
}
