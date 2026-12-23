import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropTableIfExists, qualifyPgTable } from '../pg-schema-ddl';

/**
 * Creates `plugin_registry` and `plugin_kv` on the main connection so multi-replica PostgreSQL
 * deployments share plugin enable decisions, config, per-session config, and `ctx.storage` KV state
 * across pods instead of keeping them in pod-local files. Created on SQLite too so entity metadata
 * stays aligned with zero migration drift.
 */
export class CreatePluginRegistryAndKvTables1795000000000 implements MigrationInterface {
  name = 'CreatePluginRegistryAndKvTables1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const opts = (queryRunner.dataSource ?? queryRunner.connection).options as { type?: string; schema?: string };
    const isPostgres = opts.type === 'postgres';
    const tsType = isPostgres ? 'timestamp' : 'datetime';
    const registryTable = qualifyPgTable(opts, 'plugin_registry', true);
    const kvTable = qualifyPgTable(opts, 'plugin_kv', true);

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS ${registryTable} (` +
        `"pluginId" varchar(120) PRIMARY KEY NOT NULL, ` +
        `"entryJson" text NOT NULL, ` +
        `"updatedAt" ${tsType} NOT NULL` +
        `)`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS ${kvTable} (` +
        `"pluginId" varchar(120) NOT NULL, ` +
        `"storageKey" varchar(255) NOT NULL, ` +
        `"valueJson" text NOT NULL, ` +
        `"byteSize" integer NOT NULL, ` +
        `"updatedAt" ${tsType} NOT NULL, ` +
        `PRIMARY KEY ("pluginId", "storageKey")` +
        `)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropTableIfExists(queryRunner, 'plugin_kv');
    await dropTableIfExists(queryRunner, 'plugin_registry');
  }
}
