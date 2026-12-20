import { QueryRunner } from 'typeorm';

interface RunnerWithOptions {
  dataSource?: { options?: { type?: string; schema?: string } };
  connection?: { options?: { type?: string; schema?: string } };
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Formats a table identifier for raw SQL, schema-qualifying `"<schema>"."<table>"` on PostgreSQL
 * whenever a custom `schema` option is configured so statements never depend on session
 * `search_path` or fall through to `public`.
 */
export function qualifyPgTable(
  options: { type?: string; schema?: string } | undefined,
  table: string,
  quotedUnqualified = false,
): string {
  if (options?.type === 'postgres' && typeof options.schema === 'string' && options.schema.length > 0) {
    return `${quoteIdent(options.schema)}.${quoteIdent(table)}`;
  }
  return quotedUnqualified ? quoteIdent(table) : table;
}

function runnerOptions(queryRunner: QueryRunner): { type?: string; schema?: string } | undefined {
  const r = queryRunner as unknown as RunnerWithOptions;
  return (r.dataSource ?? r.connection)?.options;
}

/**
 * Resolves the target PostgreSQL schema for unqualified DDL drops.
 *
 * When a custom schema is configured (`search_path = "<schema>,public"`), an unqualified
 * `DROP INDEX IF EXISTS "name"` or `DROP TABLE IF EXISTS "name"` falls through to `public` if
 * the object does not exist in `<schema>`, which can drop an unrelated object in `public`.
 *
 * Reads `current_schema()` first (the live PostgreSQL search_path head), falling back to the
 * DataSource `schema` option (or `'public'` when unset) if a mocked query runner returns no rows.
 */
async function resolvePostgresSchema(queryRunner: QueryRunner): Promise<string> {
  const rows = (await queryRunner.query(`SELECT current_schema() AS "schema"`)) as
    Array<{ schema?: string | null }> | undefined;
  const current = rows?.[0]?.schema;
  if (typeof current === 'string' && current.length > 0) return current;
  const configured = runnerOptions(queryRunner)?.schema;
  return typeof configured === 'string' && configured.length > 0 ? configured : 'public';
}

/**
 * Drops an index if it exists, schema-qualifying the identifier on PostgreSQL so a
 * `<schema>,public` search_path never falls through to `public`.
 */
export async function dropIndexIfExists(queryRunner: QueryRunner, indexName: string): Promise<void> {
  if (runnerOptions(queryRunner)?.type === 'postgres') {
    const schema = await resolvePostgresSchema(queryRunner);
    await queryRunner.query(`DROP INDEX IF EXISTS ${quoteIdent(schema)}.${quoteIdent(indexName)}`);
    return;
  }
  await queryRunner.query(`DROP INDEX IF EXISTS ${quoteIdent(indexName)}`);
}

/**
 * Drops a table if it exists, schema-qualifying the identifier on PostgreSQL so a
 * `<schema>,public` search_path never falls through to `public`.
 */
export async function dropTableIfExists(queryRunner: QueryRunner, tableName: string): Promise<void> {
  if (runnerOptions(queryRunner)?.type === 'postgres') {
    const schema = await resolvePostgresSchema(queryRunner);
    await queryRunner.query(`DROP TABLE IF EXISTS ${quoteIdent(schema)}.${quoteIdent(tableName)}`);
    return;
  }
  await queryRunner.query(`DROP TABLE IF EXISTS ${quoteIdent(tableName)}`);
}
