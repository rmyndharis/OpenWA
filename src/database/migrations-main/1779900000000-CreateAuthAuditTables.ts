import { MigrationInterface, QueryRunner } from 'typeorm';
import { ensurePostgresUuidGenerator } from '../pgcrypto-search-path';
import { dropIndexIfExists, dropTableIfExists, qualifyPgTable } from '../pg-schema-ddl';

/**
 * Creates the `api_keys` (auth) and `audit_logs` tables on the **main** connection.
 * The main connection runs this chain at every boot (createMainDataSource, main-connection.ts;
 * `MAIN_DATABASE_SYNCHRONIZE=true` only adds a synchronize after it on SQLite). `IF NOT EXISTS`
 * makes it idempotent, so it adopts a DB an earlier release created by synchronize.
 */
export class CreateAuthAuditTables1779900000000 implements MigrationInterface {
  name = 'CreateAuthAuditTables1779900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const opts = (queryRunner.dataSource ?? queryRunner.connection).options as { type?: string; schema?: string };
    const isPostgres = opts.type === 'postgres';
    const apiKeysTable = qualifyPgTable(opts, 'api_keys', true);
    const auditLogsTable = qualifyPgTable(opts, 'audit_logs', true);

    if (isPostgres) {
      await ensurePostgresUuidGenerator(queryRunner);
      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS ${apiKeysTable} (` +
          `"id" varchar PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::varchar, ` +
          `"name" varchar(100) NOT NULL, ` +
          `"keyHash" varchar(64) NOT NULL, ` +
          `"keyPrefix" varchar(12) NOT NULL, ` +
          `"role" varchar(20) NOT NULL DEFAULT 'operator', ` +
          `"allowedIps" text, ` +
          `"allowedSessions" text, ` +
          `"isActive" boolean NOT NULL DEFAULT true, ` +
          `"expiresAt" timestamp, ` +
          `"lastUsedAt" timestamp, ` +
          `"usageCount" integer NOT NULL DEFAULT 0, ` +
          `"createdAt" timestamp NOT NULL DEFAULT now(), ` +
          `"updatedAt" timestamp NOT NULL DEFAULT now()` +
          `)`,
      );
      await queryRunner.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_api_keys_keyHash" ON ${apiKeysTable} ("keyHash")`,
      );

      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS ${auditLogsTable} (` +
          `"id" varchar PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::varchar, ` +
          `"action" varchar(50) NOT NULL, ` +
          `"severity" varchar(10) NOT NULL DEFAULT 'info', ` +
          `"apiKeyId" varchar(36), ` +
          `"apiKeyName" varchar(100), ` +
          `"sessionId" varchar(36), ` +
          `"sessionName" varchar(100), ` +
          `"ipAddress" varchar(45), ` +
          `"userAgent" varchar(500), ` +
          `"method" varchar(10), ` +
          `"path" varchar(500), ` +
          `"statusCode" integer, ` +
          `"metadata" text, ` +
          `"errorMessage" text, ` +
          `"createdAt" timestamp NOT NULL DEFAULT now()` +
          `)`,
      );
    } else {
      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS ${apiKeysTable} (` +
          `"id" varchar PRIMARY KEY NOT NULL, ` +
          `"name" varchar(100) NOT NULL, ` +
          `"keyHash" varchar(64) NOT NULL, ` +
          `"keyPrefix" varchar(12) NOT NULL, ` +
          `"role" varchar(20) NOT NULL DEFAULT ('operator'), ` +
          `"allowedIps" text, ` +
          `"allowedSessions" text, ` +
          `"isActive" boolean NOT NULL DEFAULT (1), ` +
          `"expiresAt" datetime, ` +
          `"lastUsedAt" datetime, ` +
          `"usageCount" integer NOT NULL DEFAULT (0), ` +
          `"createdAt" datetime NOT NULL DEFAULT (datetime('now')), ` +
          `"updatedAt" datetime NOT NULL DEFAULT (datetime('now'))` +
          `)`,
      );
      await queryRunner.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_api_keys_keyHash" ON ${apiKeysTable} ("keyHash")`,
      );

      await queryRunner.query(
        `CREATE TABLE IF NOT EXISTS ${auditLogsTable} (` +
          `"id" varchar PRIMARY KEY NOT NULL, ` +
          `"action" varchar(50) NOT NULL, ` +
          `"severity" varchar(10) NOT NULL DEFAULT ('info'), ` +
          `"apiKeyId" varchar(36), ` +
          `"apiKeyName" varchar(100), ` +
          `"sessionId" varchar(36), ` +
          `"sessionName" varchar(100), ` +
          `"ipAddress" varchar(45), ` +
          `"userAgent" varchar(500), ` +
          `"method" varchar(10), ` +
          `"path" varchar(500), ` +
          `"statusCode" integer, ` +
          `"metadata" text, ` +
          `"errorMessage" text, ` +
          `"createdAt" datetime NOT NULL DEFAULT (datetime('now'))` +
          `)`,
      );
    }
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_audit_logs_action" ON ${auditLogsTable} ("action")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_audit_logs_apiKeyId" ON ${auditLogsTable} ("apiKeyId")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_audit_logs_sessionId" ON ${auditLogsTable} ("sessionId")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_audit_logs_createdAt" ON ${auditLogsTable} ("createdAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropIndexIfExists(queryRunner, 'IDX_audit_logs_createdAt');
    await dropIndexIfExists(queryRunner, 'IDX_audit_logs_sessionId');
    await dropIndexIfExists(queryRunner, 'IDX_audit_logs_apiKeyId');
    await dropIndexIfExists(queryRunner, 'IDX_audit_logs_action');
    await dropTableIfExists(queryRunner, 'audit_logs');
    await dropIndexIfExists(queryRunner, 'IDX_api_keys_keyHash');
    await dropTableIfExists(queryRunner, 'api_keys');
  }
}
