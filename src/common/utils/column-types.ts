/**
 * Cross-database column type helpers.
 *
 * SQLite lacks native JSON and timestamp types, so we use `simple-json`
 * (JSON.stringify stored as TEXT) and `text` with DateTransformer on the data connection.
 *
 * PostgreSQL has native `jsonb` and `timestamp` types with better
 * indexing and query performance.
 *
 * Use `dateColumnType()` only on entities bound to the data connection (reads `DATABASE_TYPE`).
 * Use `mainDateColumnType()` on entities bound to the main connection (reads `MAIN_DATABASE_TYPE`):
 * SQLite main keeps its historical `datetime` column type while Postgres main uses `timestamp`.
 */

const isPostgres = (): boolean => process.env.DATABASE_TYPE === 'postgres';
const isMainPostgres = (): boolean => process.env.MAIN_DATABASE_TYPE === 'postgres';

/**
 * Always 'simple-json' (TypeORM JSON.stringify/parse over a `text` column), on BOTH dialects.
 *
 * The baseline migration created these columns as `text` on Postgres too (never `jsonb`). The pg
 * driver only auto-parses real json/jsonb columns, so a `jsonb`-typed entity reading the actual
 * `text` column hands back a RAW string — e.g. webhook.events comes through as the string
 * '["message.received"]', and the dashboard's events.map() throws (full-page crash). 'simple-json'
 * parses on read regardless of dialect, matching the real columns. No native jsonb queries exist
 * (all JSON filtering is done in JS), so nothing is lost.
 */
export const jsonColumnType = (): 'simple-json' => 'simple-json';

/**
 * Returns 'timestamp' for PostgreSQL, 'text' for SQLite.
 * Use with DateTransformer for SQLite compatibility.
 */
export const dateColumnType = (): 'timestamp' | 'text' => (isPostgres() ? 'timestamp' : 'text');

/**
 * Returns 'timestamp' when the main connection uses PostgreSQL, 'datetime' when SQLite.
 * Preserves SQLite's historical `datetime` column type on main.sqlite so migration drift stays empty.
 */
export const mainDateColumnType = (): 'timestamp' | 'datetime' => (isMainPostgres() ? 'timestamp' : 'datetime');
