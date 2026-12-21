import { MigrationInterface, QueryRunner } from 'typeorm';
import { ensurePostgresUuidGenerator } from '../pgcrypto-search-path';
import { dropIndexIfExists, dropTableIfExists, qualifyPgTable } from '../pg-schema-ddl';

/**
 * Creates the `browser_sessions` table on the main (auth/audit) connection so dashboard
 * logins exchange an API key once for an opaque server-side session bound to the underlying API key.
 */
export class CreateBrowserSessions1792000000000 implements MigrationInterface {
  name = 'CreateBrowserSessions1792000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const opts = (queryRunner.dataSource ?? queryRunner.connection).options as { type?: string; schema?: string };
    const isPostgres = opts.type === 'postgres';
    const table = qualifyPgTable(opts, 'browser_sessions', true);
    if (isPostgres) {
      await ensurePostgresUuidGenerator(queryRunner);
      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS ${table} (` +
          `"id" varchar PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::varchar, ` +
          `"tokenHash" varchar(64) NOT NULL, ` +
          `"apiKeyId" varchar(36) NOT NULL, ` +
          `"createdAt" timestamp NOT NULL DEFAULT now(), ` +
          `"expiresAt" timestamp NOT NULL, ` +
          `"revokedAt" timestamp` +
          `)`,
      );
    } else {
      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS ${table} (` +
          `"id" varchar PRIMARY KEY NOT NULL, ` +
          `"tokenHash" varchar(64) NOT NULL, ` +
          `"apiKeyId" varchar(36) NOT NULL, ` +
          `"createdAt" datetime NOT NULL DEFAULT (datetime('now')), ` +
          `"expiresAt" datetime NOT NULL, ` +
          `"revokedAt" datetime` +
          `)`,
      );
    }
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_browser_sessions_tokenHash" ON ${table} ("tokenHash")`,
    );
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_browser_sessions_apiKeyId" ON ${table} ("apiKeyId")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_browser_sessions_expiresAt" ON ${table} ("expiresAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropIndexIfExists(queryRunner, 'IDX_browser_sessions_expiresAt');
    await dropIndexIfExists(queryRunner, 'IDX_browser_sessions_apiKeyId');
    await dropIndexIfExists(queryRunner, 'UQ_browser_sessions_tokenHash');
    await dropTableIfExists(queryRunner, 'browser_sessions');
  }
}
