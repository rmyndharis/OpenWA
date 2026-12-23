import type { QueryRunner } from 'typeorm';
import { dropIndexIfExists, dropTableIfExists } from '../../pg-schema-ddl';
import { CreateAuthAuditTables1779900000000 } from '../../migrations-main/1779900000000-CreateAuthAuditTables';
import { AddApiKeyAllowedChats1786600000000 } from '../../migrations-main/1786600000000-AddApiKeyAllowedChats';
import { DropSynchronizeIndexDuplicates1786610000000 } from '../../migrations-main/1786610000000-DropSynchronizeIndexDuplicates';
import { CreateBrowserSessions1792000000000 } from '../../migrations-main/1792000000000-CreateBrowserSessions';
import { AddApiKeyDeniedPermissions1794000000000 } from '../../migrations-main/1794000000000-AddApiKeyDeniedPermissions';
import { CreatePluginRegistryAndKvTables1795000000000 } from '../../migrations-main/1795000000000-CreatePluginRegistryAndKvTables';
import { AddMessagesWaMessageIdUnique1781300000000 } from '../1781300000000-AddMessagesWaMessageIdUnique';
import { DropRedundantMessagesSessionIdIndex1781600000000 } from '../1781600000000-DropRedundantMessagesSessionIdIndex';
import { AddBaileysStoredMessagesSessionCreatedIdIndex1786800000000 } from '../1786800000000-AddBaileysStoredMessagesSessionCreatedIdIndex';
import { AddMessageBatchResultsAndMessageIndexes1792600000000 } from '../1792600000000-AddMessageBatchResultsAndMessageIndexes';
import { ScopeTerminalWebhookFailureIndexByEvent1792800000000 } from '../1792800000000-ScopeTerminalWebhookFailureIndexByEvent';
import { AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000 } from '../1793000000000-AddOpenIntegrationDeliveryFailureUniqueIndex';
import { AddStatusUpdatesSessionExpiresAtIndex1793100000000 } from '../1793100000000-AddStatusUpdatesSessionExpiresAtIndex';
import { ScopeSendIdempotencyKeyByApiKey1793200000000 } from '../1793200000000-ScopeSendIdempotencyKeyByApiKey';
import { DropMessagesCreatedAtIndex1793300000000 } from '../1793300000000-DropMessagesCreatedAtIndex';
import { DropUnreportedLidMappings1793400000000 } from '../1793400000000-DropUnreportedLidMappings';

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

  it('prefers configured options.schema over current_schema(), falling back to current_schema() and public when unset', async () => {
    const withConfigured = makePgRunner('public', 'custom_main');
    await dropTableIfExists(withConfigured.runner, 'api_keys');
    expect(withConfigured.queries).toEqual(['DROP TABLE IF EXISTS "custom_main"."api_keys"']);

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

  it('qualifies raw DDL and information_schema probes against configured options.schema even if current_schema() is public', async () => {
    const schema = 'tenant_isolated';
    const makeRunner = (hasCol = false) => {
      const queries: Array<{ sql: string; params?: unknown[] }> = [];
      const runner = {
        dataSource: { options: { type: 'postgres', schema } },
        hasTable: jest.fn().mockResolvedValue(true),
        hasColumn: jest.fn().mockResolvedValue(hasCol),
        query: jest.fn((sql: string, params?: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('to_regprocedure')) return Promise.resolve([{ missing: false }]);
          if (sql.includes('current_schema()')) return Promise.resolve([{ schema: 'public' }]);
          if (sql.includes('information_schema.columns')) return Promise.resolve(hasCol ? [{ '?column?': 1 }] : []);
          return Promise.resolve([]);
        }),
      } as unknown as QueryRunner;
      return { runner, queries };
    };

    const migrations: Array<[string, (r: QueryRunner) => Promise<void>, boolean]> = [
      ['CreateAuthAuditTables.up', r => new CreateAuthAuditTables1779900000000().up(r), false],
      ['AddApiKeyAllowedChats.up', r => new AddApiKeyAllowedChats1786600000000().up(r), false],
      ['AddApiKeyAllowedChats.down', r => new AddApiKeyAllowedChats1786600000000().down(r), true],
      ['DropSynchronizeIndexDuplicates.up', r => new DropSynchronizeIndexDuplicates1786610000000().up(r), false],
      ['CreateBrowserSessions.up', r => new CreateBrowserSessions1792000000000().up(r), false],
      ['AddApiKeyDeniedPermissions.up', r => new AddApiKeyDeniedPermissions1794000000000().up(r), false],
      ['AddApiKeyDeniedPermissions.down', r => new AddApiKeyDeniedPermissions1794000000000().down(r), true],
      ['CreatePluginRegistryAndKvTables.up', r => new CreatePluginRegistryAndKvTables1795000000000().up(r), false],
      [
        'ScopeTerminalWebhookFailureIndexByEvent.up',
        r => new ScopeTerminalWebhookFailureIndexByEvent1792800000000().up(r),
        true,
      ],
      [
        'ScopeTerminalWebhookFailureIndexByEvent.down',
        r => new ScopeTerminalWebhookFailureIndexByEvent1792800000000().down(r),
        true,
      ],
      [
        'AddOpenIntegrationDeliveryFailureUniqueIndex.up',
        r => new AddOpenIntegrationDeliveryFailureUniqueIndex1793000000000().up(r),
        true,
      ],
      [
        'AddStatusUpdatesSessionExpiresAtIndex.up',
        r => new AddStatusUpdatesSessionExpiresAtIndex1793100000000().up(r),
        true,
      ],
      ['ScopeSendIdempotencyKeyByApiKey.up', r => new ScopeSendIdempotencyKeyByApiKey1793200000000().up(r), false],
      ['ScopeSendIdempotencyKeyByApiKey.down', r => new ScopeSendIdempotencyKeyByApiKey1793200000000().down(r), true],
      ['DropMessagesCreatedAtIndex.down', r => new DropMessagesCreatedAtIndex1793300000000().down(r), true],
      ['DropUnreportedLidMappings.up', r => new DropUnreportedLidMappings1793400000000().up(r), true],
    ];

    for (const [label, run, hasCol] of migrations) {
      const { runner, queries } = makeRunner(hasCol);
      await run(runner);
      const ddlOrDml = queries.filter(
        ({ sql }) => /^(CREATE|ALTER|DELETE|DROP)\b/i.test(sql.trim()) || sql.includes('information_schema.columns'),
      );
      expect({ label, hasStatements: ddlOrDml.length > 0 }).toEqual({ label, hasStatements: true });
      for (const { sql, params } of ddlOrDml) {
        if (sql.includes('information_schema.columns')) {
          expect(sql).toContain('table_schema = $1');
          expect(params?.[0]).toBe(schema);
        } else {
          expect(sql).toContain(`"${schema}".`);
        }
      }
    }
  });
});
