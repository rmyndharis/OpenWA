import { MigrationInterface, QueryRunner } from 'typeorm';
import { qualifyPgTable } from '../pg-schema-ddl';

/**
 * Adds `allowedChats` to `api_keys` — the chat-level allowlist that scopes a key to chosen chats
 * (a curated set of groups, and/or individual contacts) next to the existing session scope.
 *
 * NULL/empty means "every chat", the same fail-open semantic as `allowedSessions`, and the two are
 * independent: a key may carry either list, both, or neither. The column is `simple-array` on the
 * entity, so it is stored as a comma-joined `text` column here, exactly like `allowedSessions`.
 *
 * Runs on the **main** connection (SQLite by default, or PostgreSQL via MAIN_DATABASE_TYPE=postgres). Idempotent: the column is probed
 * before the ALTER, so a run interrupted after the DDL still completes and a database previously
 * created by `synchronize` is safe to adopt.
 */
export class AddApiKeyAllowedChats1786600000000 implements MigrationInterface {
  name = 'AddApiKeyAllowedChats1786600000000';

  private runnerOptions(queryRunner: QueryRunner): { type?: string; schema?: string } {
    return (queryRunner.dataSource ?? queryRunner.connection).options;
  }

  private async hasColumn(queryRunner: QueryRunner, name: string): Promise<boolean> {
    const opts = this.runnerOptions(queryRunner);
    if (opts.type === 'postgres') {
      const schema = opts.schema?.trim();
      const rows = (
        schema
          ? await queryRunner.query(
              `SELECT 1 FROM information_schema.columns
               WHERE table_schema = $1 AND table_name = 'api_keys' AND column_name = $2`,
              [schema, name],
            )
          : await queryRunner.query(
              `SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'api_keys' AND column_name = $1`,
              [name],
            )
      ) as unknown[];
      return rows.length > 0;
    }
    const rows = (await queryRunner.query(`PRAGMA table_info("api_keys")`)) as Array<{ name: string }>;
    return rows.some(r => r.name === name);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner, 'allowedChats'))) {
      const apiKeysTable = qualifyPgTable(this.runnerOptions(queryRunner), 'api_keys', true);
      await queryRunner.query(`ALTER TABLE ${apiKeysTable} ADD COLUMN "allowedChats" text NULL`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasColumn(queryRunner, 'allowedChats')) {
      const apiKeysTable = qualifyPgTable(this.runnerOptions(queryRunner), 'api_keys', true);
      await queryRunner.query(`ALTER TABLE ${apiKeysTable} DROP COLUMN "allowedChats"`);
    }
  }
}
