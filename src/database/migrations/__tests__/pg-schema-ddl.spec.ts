import type { QueryRunner } from 'typeorm';
import { dropIndexIfExists, dropTableIfExists } from '../../pg-schema-ddl';
import { CreateAuthAuditTables1779900000000 } from '../../migrations-main/1779900000000-CreateAuthAuditTables';
import { DropSynchronizeIndexDuplicates1786610000000 } from '../../migrations-main/1786610000000-DropSynchronizeIndexDuplicates';
import { CreateBrowserSessions1792000000000 } from '../../migrations-main/1792000000000-CreateBrowserSessions';
import { CreatePluginRegistryAndKvTables1795000000000 } from '../../migrations-main/1795000000000-CreatePluginRegistryAndKvTables';
import { AddMessagesWaMessageIdUnique1781300000000 } from '../1781300000000-AddMessagesWaMessageIdUnique';
import { DropRedundantMessagesSessionIdIndex1781600000000 } from '../1781600000000-DropRedundantMessagesSessionIdIndex';
import { AddBaileysStoredMessagesSessionCreatedIdIndex1786800000000 } from '../1786800000000-AddBaileysStoredMessagesSessionCreatedIdIndex';
import { AddMessageBatchResultsAndMessageIndexes1792600000000 } from '../1792600000000-AddMessageBatchResultsAndMessageIndexes';

function makePgRunner(currentSchema: string | null, configuredSchema?: string) {
  const queries: string[] = [];
  const runner = {
    dataSource: { options: { type: 'postgres', ...(configuredSchema ? { schema: configuredSchema } : {}) } },
    hasTable: jest.fn().mockResolvedValue(true),
    hasColumn: jest.fn().mockResolvedValue(true),
    query: jest.fn((sql: string) => {
      queries.push(sql);
      if (sql.includes('current_schema()')) {
        return Promise.resolve(currentSchema ? [{ schema: currentSchema }] : []);
      }
      return Promise.resolve([]);
    }),
  } as unknown as QueryRunner;
  return { runner, queries };
}

describe('pg-schema-ddl', () => {
  it('schema-qualifies DROP INDEX and DROP TABLE with current_schema() on PostgreSQL', async () => {
    const { runner, queries } = makePgRunner('tenant_alpha');

    await dropIndexIfExists(runner, 'IDX_example');
    await dropTableIfExists(runner, 'example_table');

    expect(queries).toEqual([
      'SELECT current_schema() AS "schema"',
      'DROP INDEX IF EXISTS "tenant_alpha"."IDX_example"',
      'SELECT current_schema() AS "schema"',
      'DROP TABLE IF EXISTS "tenant_alpha"."example_table"',
    ]);
  });

  it('escapes embedded double quotes in schema and object identifiers on PostgreSQL', async () => {
    const { runner, queries } = makePgRunner('odd"schema');

    await dropIndexIfExists(runner, 'IDX_a');

    expect(queries[1]).toBe('DROP INDEX IF EXISTS "odd""schema"."IDX_a"');
  });

  it('falls back to configured options.schema or public when current_schema() returns no rows', async () => {
    const withConfigured = makePgRunner(null, 'custom_main');
    await dropTableIfExists(withConfigured.runner, 'api_keys');
    expect(withConfigured.queries[1]).toBe('DROP TABLE IF EXISTS "custom_main"."api_keys"');

    const withDefault = makePgRunner(null);
    await dropIndexIfExists(withDefault.runner, 'IDX_fallback');
    expect(withDefault.queries[1]).toBe('DROP INDEX IF EXISTS "public"."IDX_fallback"');
  });

  it('keeps unqualified DROP statements on SQLite without querying current_schema()', async () => {
    const queries: string[] = [];
    const sqliteRunner = {
      dataSource: { options: { type: 'better-sqlite3' } },
      query: jest.fn((sql: string) => {
        queries.push(sql);
        return Promise.resolve([]);
      }),
    } as unknown as QueryRunner;

    await dropIndexIfExists(sqliteRunner, 'IDX_sqlite');
    await dropTableIfExists(sqliteRunner, 'sqlite_table');

    expect(queries).toEqual(['DROP INDEX IF EXISTS "IDX_sqlite"', 'DROP TABLE IF EXISTS "sqlite_table"']);
  });

  it('qualifies every DROP INDEX and DROP TABLE in main and data migrations on a custom PostgreSQL schema', async () => {
    const schema = 'openwa_custom';
    const cases: Array<[string, (runner: QueryRunner) => Promise<void>]> = [
      ['CreateAuthAuditTables.down', r => new CreateAuthAuditTables1779900000000().down(r)],
      ['DropSynchronizeIndexDuplicates.up', r => new DropSynchronizeIndexDuplicates1786610000000().up(r)],
      ['CreateBrowserSessions.down', r => new CreateBrowserSessions1792000000000().down(r)],
      ['CreatePluginRegistryAndKvTables.down', r => new CreatePluginRegistryAndKvTables1795000000000().down(r)],
      ['AddMessagesWaMessageIdUnique.up', r => new AddMessagesWaMessageIdUnique1781300000000().up(r)],
      ['AddMessagesWaMessageIdUnique.down', r => new AddMessagesWaMessageIdUnique1781300000000().down(r)],
      ['DropRedundantMessagesSessionIdIndex.up', r => new DropRedundantMessagesSessionIdIndex1781600000000().up(r)],
      [
        'AddBaileysStoredMessagesSessionCreatedIdIndex.up',
        r => new AddBaileysStoredMessagesSessionCreatedIdIndex1786800000000().up(r),
      ],
      [
        'AddBaileysStoredMessagesSessionCreatedIdIndex.down',
        r => new AddBaileysStoredMessagesSessionCreatedIdIndex1786800000000().down(r),
      ],
      [
        'AddMessageBatchResultsAndMessageIndexes.up',
        r => new AddMessageBatchResultsAndMessageIndexes1792600000000().up(r),
      ],
      [
        'AddMessageBatchResultsAndMessageIndexes.down',
        r => new AddMessageBatchResultsAndMessageIndexes1792600000000().down(r),
      ],
    ];

    for (const [label, run] of cases) {
      const { runner, queries } = makePgRunner(schema);
      await run(runner);
      const drops = queries.filter(q => /^DROP (INDEX|TABLE)/i.test(q));
      expect({ label, hasDrops: drops.length > 0 }).toEqual({ label, hasDrops: true });
      for (const sql of drops) {
        expect(sql).toMatch(new RegExp(`^DROP (INDEX|TABLE) IF EXISTS "${schema}"\\."[^"]+"$`));
      }
    }
  });
});
