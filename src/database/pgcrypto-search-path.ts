import { QueryRunner } from 'typeorm';

/**
 * On PostgreSQL 12 and older gen_random_uuid() comes from pgcrypto, and the migrations call it unqualified, so it
 * has to resolve through the connection's search_path. pg_extension is database-wide: a pgcrypto installed in a
 * schema off that path passes the presence check, and the first DEFAULT then fails with "function
 * gen_random_uuid() does not exist", which reads as if pgcrypto were missing. Refuse first, naming the schema.
 * Both reads are catalog queries that cannot fail, as a caught SQL error would abort the migration transaction.
 */
export async function assertPgcryptoOnSearchPath(queryRunner: QueryRunner, versionNum: number): Promise<void> {
  const probe = (await queryRunner.query(`SELECT to_regprocedure('gen_random_uuid()') IS NULL AS missing`)) as
    { missing?: boolean }[] | undefined;
  if (!probe?.[0]?.missing) return;
  const rows = (await queryRunner.query(
    `SELECT n.nspname AS schema, current_setting('search_path') AS path ` +
      `FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pgcrypto'`,
  )) as { schema?: string; path?: string }[] | undefined;
  const schema = rows?.[0]?.schema;
  throw new Error(
    `PostgreSQL ${versionNum} (< 13) takes gen_random_uuid() from the pgcrypto extension, which is installed in ` +
      `schema "${schema}", outside this connection's search_path (${rows?.[0]?.path}). It must live in ` +
      `POSTGRES_SCHEMA or public: have a superuser run "ALTER EXTENSION pgcrypto SET SCHEMA public;" once, then ` +
      `restart. Anything else that calls pgcrypto as "${schema}".<function> then has to use public.`,
  );
}

/**
 * Ensures unqualified `gen_random_uuid()` resolves on PostgreSQL before DDL sets it as a column
 * DEFAULT. On PostgreSQL 13+ it is built in and no extension is touched; on 12 and older it ensures
 * `pgcrypto` is installed and visible on the connection's search_path.
 */
export async function ensurePostgresUuidGenerator(queryRunner: QueryRunner): Promise<void> {
  const versionRows = (await queryRunner.query(`SELECT current_setting('server_version_num')::int AS num`)) as
    { num: number | string }[] | undefined;
  const versionNum = Number(versionRows?.[0]?.num ?? 0);
  if (versionNum > 0 && versionNum < 130000) {
    const installed = (await queryRunner.query(`SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto'`)) as
      unknown[] | undefined;
    if (!installed?.length) {
      try {
        await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
      } catch (err) {
        throw new Error(
          `PostgreSQL ${versionNum} (< 13) needs the pgcrypto extension for gen_random_uuid(), but it is ` +
            `not installed and this database role cannot create it. Have a superuser run ` +
            `"CREATE EXTENSION pgcrypto;" once, then restart.`,
          { cause: err },
        );
      }
    }
    await assertPgcryptoOnSearchPath(queryRunner, versionNum);
  }
}
