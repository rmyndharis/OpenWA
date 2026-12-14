import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropIndexIfExists, dropTableIfExists } from '../pg-schema-ddl';

/**
 * Creates `pacing_chat_spellings`, the chat id pairings the send-pacing cold-reachout rule reads as one contact (see
 * PacingChatSpelling). CASCADE FK to sessions: a pairing means nothing without its session. Hand authored because
 * `synchronize` is off for `data` on Postgres (and optional on SQLite); the `hasTable` guard keeps it idempotent on a
 * DB where synchronize already created it.
 */
export class AddPacingChatSpellings1792400000000 implements MigrationInterface {
  name = 'AddPacingChatSpellings1792400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('pacing_chat_spellings')) return;
    const isPostgres = queryRunner.dataSource.options.type === 'postgres';
    const createdAt = isPostgres
      ? `"createdAt" TIMESTAMP NOT NULL DEFAULT now()`
      : `"createdAt" datetime NOT NULL DEFAULT (datetime('now'))`;

    await queryRunner.query(
      `CREATE TABLE "pacing_chat_spellings" ("sessionId" varchar NOT NULL, "written" varchar NOT NULL, ` +
        `"filed" varchar NOT NULL, ${createdAt}, ` +
        `CONSTRAINT "FK_pacing_chat_spellings_sessionId" FOREIGN KEY ("sessionId") REFERENCES "sessions" ("id") ` +
        `ON DELETE CASCADE ON UPDATE NO ACTION, PRIMARY KEY ("sessionId", "written"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_pacing_chat_spellings_filed" ON "pacing_chat_spellings" ("sessionId", "filed")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropIndexIfExists(queryRunner, 'IDX_pacing_chat_spellings_filed');
    await dropTableIfExists(queryRunner, 'pacing_chat_spellings');
  }
}
