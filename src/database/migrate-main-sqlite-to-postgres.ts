import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import type { DataSourceOptions } from 'typeorm';
import {
  DEFAULT_DATA_DIR,
  MAX_TIMER_MS,
  resolveNonNegativeIntEnv,
  resolvePositiveIntEnv,
} from '../config/configuration';
import { postgresSchemaError } from '../config/env.validation';
import { isSafeStorageKey } from '../common/utils/path-safety';
import { containsNul } from '../common/validation/no-nul-character';
import { loadCliEnv } from './load-cli-env';
import { createMainDataSource, POSTGRES_MAIN_MIGRATIONS_TABLE } from './main-connection';
import { qualifyPgTable } from './pg-schema-ddl';
import { postgresUtcExtra } from './postgres-utc';

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type BetterSqlite3Constructor = new (
  filename: string,
  options?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number },
) => SqliteDatabase;

export interface TableMigrationCount {
  read: number;
  inserted: number;
  skipped: number;
}

export interface MainMigrationCounts {
  apiKeys: TableMigrationCount;
  auditLogs: TableMigrationCount;
  pluginRegistry: TableMigrationCount;
  pluginKv: TableMigrationCount;
  pluginRegistryKept: string[];
  pluginRegistryReplaced: string[];
  targetOnlyApiKeyIds: string[];
  targetOnlyOtherApiKeyIds: string[];
  apiKeyMismatches: string[];
  apiKeyInvalidExpiresAtIds: string[];
  pluginKvMismatches: string[];
  targetOnlyPluginKvKeys: string[];
  writeErrors: string[];
}

export interface PostgresQueryTarget {
  query: (sql: string, parameters?: unknown[]) => Promise<unknown>;
  options?: { type?: string; schema?: string };
  dataSource?: { options?: { type?: string; schema?: string } };
  connection?: { options?: { type?: string; schema?: string } };
}

function targetTable(target: PostgresQueryTarget, table: string): string {
  const options = target.options ?? target.dataSource?.options ?? target.connection?.options;
  return qualifyPgTable(options, table, true);
}

export interface MigrateMainSqliteToPostgresOptions {
  /** Path to the source SQLite main database (default: MAIN_SQLITE_PATH or ./data/main.sqlite). */
  sqlitePath?: string;
  /** Root directory containing `plugins/registry.json` and `plugins/<id>/key-*.json` (default: PLUGIN_STATE_DIR or ./data). */
  dataDir?: string;
  /**
   * Target PostgreSQL query executor. Pass a single-connection QueryRunner (not a pooled DataSource)
   * when replacePluginIds is non-empty, because replacements run explicit BEGIN/LOCK TABLE/COMMIT
   * statements on target.query.
   */
  target: PostgresQueryTarget;
  /** Plugin IDs whose PostgreSQL registry row should be replaced by the source entry when operator state differs. */
  replacePluginIds?: readonly string[];
  /** PostgreSQL role used by OpenWA runtime instances when the migration runs under a different admin role. */
  appRole?: string;
  /** Informational output callback (defaults to console.log). */
  log?: (message: string) => void;
  /** Warning output callback (defaults to console.warn). */
  warn?: (message: string) => void;
}

const ENCODED_KEY_PREFIX = 'key-';
const LONE_SURROGATE = /\p{Cs}/u;
const isStorableKey = (key: string): boolean => isSafeStorageKey(key) && !LONE_SURROGATE.test(key);
const PG_INT32_MIN = -2_147_483_648;
const PG_INT32_MAX = 2_147_483_647;

function openSqliteReadonly(filePath: string): SqliteDatabase {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const BetterSqlite3 = require('better-sqlite3') as BetterSqlite3Constructor;
  return new BetterSqlite3(filePath, { readonly: true, fileMustExist: true });
}

function encodeStorageKey(key: string): string {
  return (
    ENCODED_KEY_PREFIX +
    Buffer.from(key, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  );
}

function decodeStorageFileName(stem: string): string | null {
  if (!stem.startsWith(ENCODED_KEY_PREFIX)) return null;
  const encoded = stem.slice(ENCODED_KEY_PREFIX.length);
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    return encodeStorageKey(decoded) === stem ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Parse a SQLite `datetime` string (`YYYY-MM-DD HH:MM:SS[.SSS]`, stored in UTC without a zone)
 * or an ISO timestamp into a UTC Date without shifting by the host timezone.
 */
export function parseSqliteUtcTimestamp(raw: unknown): Date | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/** Resolve the local SQLite main file path checked during PostgreSQL migration and boot warnings. */
export function resolveLocalMainSqlitePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAIN_SQLITE_PATH?.trim() || path.join(DEFAULT_DATA_DIR, 'main.sqlite');
}

/**
 * Inspect a local SQLite `main.sqlite` file read-only to check whether it holds existing API keys.
 * Returns `null` when the file does not exist or is zero bytes, a key count when `api_keys` is
 * readable, or `undefined` when a non-empty file exists on disk but could not be inspected.
 */
export function inspectLocalMainSqliteApiKeys(filePath: string): { exists: boolean; keyCount?: number } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { exists: false };
  }
  if (!stat.isFile() || stat.size === 0) {
    return { exists: false };
  }
  let db: SqliteDatabase | undefined;
  try {
    db = openSqliteReadonly(filePath);
    const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'api_keys'`).get();
    if (!hasTable) {
      return { exists: true, keyCount: 0 };
    }
    const row = db.prepare(`SELECT COUNT(*) AS count FROM "api_keys"`).get() as { count?: number | string } | undefined;
    return { exists: true, keyCount: Number(row?.count ?? 0) };
  } catch {
    return { exists: true, keyCount: undefined };
  } finally {
    db?.close();
  }
}

function sqliteHasTable(db: SqliteDatabase, tableName: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName));
}

function sqliteColumnSet(db: SqliteDatabase, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
  return new Set(rows.map(r => r.name));
}

function wasInserted(result: unknown): boolean {
  if (!Array.isArray(result)) return false;
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0].length > 0;
  }
  return result.length > 0;
}

function parseSqliteBoolean(raw: unknown): boolean {
  return raw === true || raw === 1 || raw === '1' || raw === 'true';
}

/**
 * Strip NUL bytes (which PostgreSQL UTF-8 text/varchar rejects with 22021) and optionally clamp
 * to a PostgreSQL varchar(N) character limit without splitting UTF-16 surrogate pairs.
 */
function sanitizePgString(raw: unknown, maxLength?: number): string | null {
  if (raw === null || raw === undefined) return null;
  let str: string;
  if (typeof raw === 'string') {
    str = raw;
  } else if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') {
    str = String(raw);
  } else if (Buffer.isBuffer(raw)) {
    str = raw.toString('utf8');
  } else {
    str = JSON.stringify(raw);
  }
  const cleaned = str.includes('\u0000') ? str.split('\u0000').join('') : str;
  if (maxLength === undefined || cleaned.length <= maxLength) return cleaned;
  return Array.from(cleaned).slice(0, maxLength).join('');
}

/**
 * Coerce a value to a PostgreSQL 32-bit signed integer within [min, 2147483647],
 * returning `fallback` for nullish, non-numeric, fractional, or out-of-range values.
 */
function coercePgInt32<T extends number | null>(raw: unknown, fallback: T, min = PG_INT32_MIN): number | T {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'bigint') {
    if (raw < BigInt(min) || raw > BigInt(PG_INT32_MAX)) return fallback;
    num = Number(raw);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return fallback;
    num = Number(trimmed);
  } else {
    return fallback;
  }
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > PG_INT32_MAX) {
    return fallback;
  }
  return num === 0 ? 0 : num;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * Validate a PostgreSQL identifier or hash varchar(N) value without silently truncating it.
 * Rejects non-strings, empty strings, NUL bytes (PG 22021), and strings longer than `maxLength` chars (PG 22001).
 */
function validatePgIdentity(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\u0000')) return null;
  if (Array.from(raw).length > maxLength) return null;
  return raw;
}

function recordOutcome(counter: TableMigrationCount, inserted: boolean): void {
  counter.read++;
  if (inserted) counter.inserted++;
  else counter.skipped++;
}

function extractQueryRows<T = Record<string, unknown>>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
}

function legacyStorageKey(stem: string, dirHasManifest: boolean): string | null {
  if (dirHasManifest) return null;
  const lower = stem.toLowerCase();
  if (lower === 'manifest' || lower === 'package') return null;
  if (decodeStorageFileName(stem) !== null) return null;
  if (!isStorableKey(stem)) return null;
  return stem;
}

function effectiveEnabled(entry: Record<string, unknown>): boolean {
  return (entry.enabledByOperator ?? entry.status === 'enabled') === true;
}

function hasNonEmptyTimestamp(raw: unknown): boolean {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === 'string') return raw.trim().length > 0;
  return true;
}

function normalizedEpochMs(raw: unknown): number | null | 'invalid' {
  if (!hasNonEmptyTimestamp(raw)) return null;
  const parsed = parseSqliteUtcTimestamp(raw);
  return parsed ? parsed.getTime() : 'invalid';
}

function normalizeNullableText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw.map(item => sanitizePgString(item) ?? '').join(',');
  return sanitizePgString(raw);
}

function operatorStateDiff(source: Record<string, unknown>, target: Record<string, unknown>): string[] {
  const diffs: string[] = [];
  if (effectiveEnabled(source) !== effectiveEnabled(target)) {
    diffs.push('enabled');
  }
  const srcConfig = isPlainObject(source.config) ? source.config : {};
  const tgtConfig = isPlainObject(target.config) ? target.config : {};
  for (const key of new Set([...Object.keys(srcConfig), ...Object.keys(tgtConfig)])) {
    if (!isDeepStrictEqual(srcConfig[key], tgtConfig[key])) {
      diffs.push(`config.${key}`);
    }
  }
  if (!isDeepStrictEqual(source.activeSessions, target.activeSessions)) {
    diffs.push('activeSessions');
  }
  const srcSessionConfig = isPlainObject(source.sessionConfig) ? source.sessionConfig : {};
  const tgtSessionConfig = isPlainObject(target.sessionConfig) ? target.sessionConfig : {};
  if (!isDeepStrictEqual(srcSessionConfig, tgtSessionConfig)) {
    diffs.push('sessionConfig');
  }
  return diffs;
}

interface PgStatActivityClient {
  pid: number;
  usename: string;
  application_name: string | null;
  client_addr: string | null;
  backend_start: Date | string;
  datname?: string;
  current_user_name?: string;
}

const SYSTEM_MONITOR_ROLES = new Set(['rdsadmin', 'postgres_exporter', 'cloudsqladmin', 'azure_superuser', 'azuresu']);

async function otherMainClients(
  target: PostgresQueryTarget,
  appRole?: string,
  warn?: (message: string) => void,
): Promise<PgStatActivityClient[]> {
  const trimmedRole = appRole?.trim() || undefined;
  const result = await target.query(
    `SELECT pid, usename, application_name, client_addr, backend_start,
            current_database() AS datname, current_user AS current_user_name
     FROM pg_stat_activity
     WHERE datname = current_database()
       AND backend_type = 'client backend'
       AND pid <> pg_backend_pid()`,
  );
  const rows = extractQueryRows<PgStatActivityClient>(result);
  const matching: PgStatActivityClient[] = [];
  const otherRoles: PgStatActivityClient[] = [];
  for (const row of rows) {
    const currentUser = row.current_user_name;
    const isCurrentOrMissing = currentUser === undefined || row.usename === currentUser;
    const isAppRole = trimmedRole !== undefined && row.usename === trimmedRole;
    if (trimmedRole ? isAppRole || (currentUser !== undefined && row.usename === currentUser) : isCurrentOrMissing) {
      matching.push(row);
    } else if (!SYSTEM_MONITOR_ROLES.has(row.usename)) {
      otherRoles.push(row);
    }
  }
  if (otherRoles.length > 0 && warn) {
    const roleList = [...new Set(otherRoles.map(r => r.usename || '<unknown>'))].join(', ');
    warn(
      `Detected ${otherRoles.length} other PostgreSQL client connection(s) on this database under different role(s) (${roleList}). ` +
        'If OpenWA runs as one of those roles, pass --app-role <role> so --replace-plugin refuses while instances are running.',
    );
  }
  return matching;
}

function formatReplaceRefusal(prefix: string, clients: PgStatActivityClient[], middleSentence: string): string {
  const role = [...new Set(clients.map(c => c.usename || '<current_user>'))].join(', ') || '<current_user>';
  const db = clients[0]?.datname || '<main>';
  const details = clients
    .map(c => {
      const since =
        c.backend_start instanceof Date ? c.backend_start.toISOString() : String(c.backend_start ?? 'unknown');
      return `pid ${c.pid}, client ${c.client_addr ?? 'local'}, application ${c.application_name || '<none>'}, since ${since}`;
    })
    .join('; ');
  return (
    `${prefix}--replace-plugin needs every OpenWA instance stopped, but ${clients.length} other connection(s) ` +
    `of role ${role} are open on database ${db} (${details}). ${middleSentence} ` +
    'Stop every instance and any other session of this role, connect the helper to PostgreSQL itself rather than to a pooler, and run it again.'
  );
}

interface PluginKvApplyContext {
  writtenPluginKvKeys: Set<string>;
  sourcePluginKvKeys: Set<string>;
  counts: MainMigrationCounts;
  warn: (message: string) => void;
}

async function applyPluginKvEntry(
  target: PostgresQueryTarget,
  pluginId: string,
  storageKey: string,
  valueJson: string,
  byteSize: number,
  updatedAt: Date,
  ctx: PluginKvApplyContext,
): Promise<void> {
  const composite = `${pluginId}\u0000${storageKey}`;
  ctx.sourcePluginKvKeys.add(composite);
  if (ctx.writtenPluginKvKeys.has(composite)) {
    recordOutcome(ctx.counts.pluginKv, false);
    return;
  }

  const pluginKvTable = targetTable(target, 'plugin_kv');
  const result = await target.query(
    `INSERT INTO ${pluginKvTable} ("pluginId", "storageKey", "valueJson", "byteSize", "updatedAt")
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT ("pluginId", "storageKey") DO NOTHING
     RETURNING "storageKey"`,
    [pluginId, storageKey, valueJson, byteSize, updatedAt],
  );

  if (wasInserted(result)) {
    recordOutcome(ctx.counts.pluginKv, true);
    ctx.writtenPluginKvKeys.add(composite);
    return;
  }

  const existingRows = extractQueryRows<{ valueJson: unknown; byteSize: unknown }>(
    await target.query(
      `SELECT "valueJson", "byteSize" FROM ${pluginKvTable} WHERE "pluginId" = $1 AND "storageKey" = $2`,
      [pluginId, storageKey],
    ),
  );
  const existing = existingRows[0];
  const label = `${pluginId}:${storageKey}`;
  if (!existing) {
    ctx.counts.pluginKvMismatches.push(label);
    ctx.warn(
      `PostgreSQL plugin_kv row (${pluginId}, ${storageKey}) was not inserted, and no matching row was found on PostgreSQL.`,
    );
  } else {
    const tgtValue = existing.valueJson;
    let valueMatches = false;
    let parsedBothAsJson = false;
    if (typeof tgtValue === 'string') {
      try {
        const parsedSrc: unknown = JSON.parse(valueJson);
        const parsedTgt: unknown = JSON.parse(tgtValue);
        parsedBothAsJson = true;
        valueMatches = isDeepStrictEqual(parsedSrc, parsedTgt);
      } catch {
        valueMatches = valueJson === tgtValue;
      }
    }
    const byteSizeMismatch =
      !parsedBothAsJson &&
      valueMatches &&
      existing.byteSize !== null &&
      existing.byteSize !== undefined &&
      Number(existing.byteSize) !== byteSize;
    if (!valueMatches || byteSizeMismatch) {
      ctx.counts.pluginKvMismatches.push(label);
      ctx.warn(
        `PostgreSQL plugin_kv row (${pluginId}, ${storageKey}) differs from source in ${!valueMatches ? 'valueJson' : 'byteSize'}.`,
      );
    }
  }

  recordOutcome(ctx.counts.pluginKv, false);
  ctx.writtenPluginKvKeys.add(composite);
}

interface RegistryApplyContext {
  writtenRegistryIds: Set<string>;
  replaceSet: Set<string>;
  pendingReplace: Map<string, { entry: Record<string, unknown>; entryJson: string }>;
  counts: MainMigrationCounts;
  warn: (message: string) => void;
}

async function applyRegistryEntry(
  target: PostgresQueryTarget,
  pluginId: string,
  entry: Record<string, unknown>,
  entryJson: string,
  updatedAt: Date,
  ctx: RegistryApplyContext,
): Promise<void> {
  if (ctx.writtenRegistryIds.has(pluginId)) {
    recordOutcome(ctx.counts.pluginRegistry, false);
    return;
  }

  const pluginRegistryTable = targetTable(target, 'plugin_registry');
  const result = await target.query(
    `INSERT INTO ${pluginRegistryTable} ("pluginId", "entryJson", "updatedAt")
     VALUES ($1, $2, $3)
     ON CONFLICT ("pluginId") DO NOTHING
     RETURNING "pluginId"`,
    [pluginId, entryJson, updatedAt],
  );

  if (wasInserted(result)) {
    recordOutcome(ctx.counts.pluginRegistry, true);
    ctx.writtenRegistryIds.add(pluginId);
    return;
  }

  const existingRows = extractQueryRows<{ entryJson: unknown }>(
    await target.query(`SELECT "entryJson" FROM ${pluginRegistryTable} WHERE "pluginId" = $1`, [pluginId]),
  );
  const existingRaw = existingRows[0]?.entryJson;
  let diffs: string[];
  if (typeof existingRaw === 'string') {
    try {
      const parsedTarget: unknown = JSON.parse(existingRaw);
      diffs = isPlainObject(parsedTarget) ? operatorStateDiff(entry, parsedTarget) : ['entryJson'];
    } catch {
      diffs = ['entryJson'];
    }
  } else {
    diffs = ['entryJson'];
  }

  if (diffs.length === 0) {
    recordOutcome(ctx.counts.pluginRegistry, false);
    ctx.writtenRegistryIds.add(pluginId);
    return;
  }

  if (ctx.replaceSet.has(pluginId)) {
    ctx.pendingReplace.set(pluginId, { entry, entryJson });
    recordOutcome(ctx.counts.pluginRegistry, false);
    ctx.writtenRegistryIds.add(pluginId);
    return;
  }

  ctx.warn(
    `Kept the PostgreSQL plugin_registry row for "${pluginId}": its settings differ from the source in ${diffs.join(', ')}. ` +
      `Either a node booted on this database before the helper ran and wrote defaults (then re-run with every OpenWA instance stopped and --replace-plugin ${pluginId} to take the source settings), ` +
      'or the settings were changed on PostgreSQL after the switch (then keep them; replacing would restore the older SQLite settings).',
  );
  ctx.counts.pluginRegistryKept.push(pluginId);
  recordOutcome(ctx.counts.pluginRegistry, false);
  ctx.writtenRegistryIds.add(pluginId);
}

async function applyPendingReplacements(
  target: PostgresQueryTarget,
  pending: Map<string, { entry: Record<string, unknown>; entryJson: string }>,
  counts: MainMigrationCounts,
  warn: (message: string) => void,
  appRole?: string,
): Promise<Error | null> {
  if (pending.size === 0) return null;

  const pluginRegistryTable = targetTable(target, 'plugin_registry');
  await target.query('BEGIN');
  let closed = false;
  try {
    await target.query(`SET LOCAL lock_timeout = '10s'`);
    try {
      await target.query(`LOCK TABLE ${pluginRegistryTable} IN ACCESS EXCLUSIVE MODE`);
    } catch (error) {
      const pgCode =
        (error as { code?: string; driverError?: { code?: string } } | undefined)?.code ??
        (error as { driverError?: { code?: string } } | undefined)?.driverError?.code;
      if (pgCode === '55P03' || (error instanceof Error && /lock timeout/i.test(error.message))) {
        throw new Error(
          'Could not lock plugin_registry within 10 s: another session holds it. Stop every OpenWA instance and run the helper again.',
          { cause: error },
        );
      }
      throw error;
    }

    const others = await otherMainClients(target, appRole, warn);
    if (others.length > 0) {
      await target.query('ROLLBACK');
      closed = true;
      for (const pluginId of pending.keys()) {
        counts.pluginRegistryKept.push(pluginId);
        warn(
          `Kept the PostgreSQL plugin_registry row for "${pluginId}": replace was refused because other connections of the same role are open.`,
        );
      }
      return new Error(formatReplaceRefusal('Replaced nothing: ', others, 'Everything else was copied.'));
    }

    for (const [pluginId, item] of pending.entries()) {
      const existingRows = extractQueryRows<{ entryJson: unknown }>(
        await target.query(`SELECT "entryJson" FROM ${pluginRegistryTable} WHERE "pluginId" = $1`, [pluginId]),
      );
      const existingRaw = existingRows[0]?.entryJson;
      let stillDiffers = true;
      if (typeof existingRaw === 'string') {
        try {
          const parsedCurrent: unknown = JSON.parse(existingRaw);
          if (isPlainObject(parsedCurrent)) {
            stillDiffers = operatorStateDiff(item.entry, parsedCurrent).length > 0;
          }
        } catch {
          stillDiffers = true;
        }
      }
      if (stillDiffers) {
        if (existingRows.length === 0) {
          await target.query(
            `INSERT INTO ${pluginRegistryTable} ("pluginId", "entryJson", "updatedAt") VALUES ($1, $2, $3)`,
            [pluginId, item.entryJson, new Date()],
          );
        } else {
          await target.query(
            `UPDATE ${pluginRegistryTable} SET "entryJson" = $2, "updatedAt" = $3 WHERE "pluginId" = $1`,
            [pluginId, item.entryJson, new Date()],
          );
        }
        counts.pluginRegistry.skipped--;
        counts.pluginRegistry.inserted++;
        counts.pluginRegistryReplaced.push(pluginId);
      }
    }

    await target.query('COMMIT');
    closed = true;
    return null;
  } catch (error) {
    if (!closed) {
      await target.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Copy existing main-connection state from a local SQLite `main.sqlite` and local plugin files
 * (`<dataDir>/plugins/registry.json` and `<dataDir>/plugins/<id>/`) into PostgreSQL without
 * overwriting rows already present. Reports differing `plugin_registry` rows (unless listed in
 * `replacePluginIds`) and active target-only Default Admin Keys. Preserves API key hashes and
 * plugin config secrets verbatim (requires keeping the same `API_KEY_PEPPER`).
 */
export async function migrateMainSqliteToPostgres(
  options: MigrateMainSqliteToPostgresOptions,
): Promise<MainMigrationCounts> {
  const sqlitePath = options.sqlitePath ?? resolveLocalMainSqlitePath();
  const dataDir = options.dataDir ?? (process.env.PLUGIN_STATE_DIR?.trim() || DEFAULT_DATA_DIR);
  const log = options.log ?? ((msg: string) => console.log(`[migrate-main] ${msg}`));
  const warn = options.warn ?? ((msg: string) => console.warn(`[migrate-main] WARN: ${msg}`));
  const { target } = options;

  if (!fs.existsSync(sqlitePath)) {
    throw new Error(
      `Source SQLite main database not found at ${sqlitePath}; pass --sqlite <path> or set MAIN_SQLITE_PATH`,
    );
  }

  const apiKeysTable = targetTable(target, 'api_keys');
  const auditLogsTable = targetTable(target, 'audit_logs');
  const pluginKvTable = targetTable(target, 'plugin_kv');
  const appRole = options.appRole?.trim() || undefined;
  const replaceSet = new Set((options.replacePluginIds ?? []).filter(Boolean));
  if (replaceSet.size > 0) {
    const others = await otherMainClients(target, appRole, warn);
    if (others.length > 0) {
      throw new Error(formatReplaceRefusal('', others, 'Nothing was written.'));
    }
  }

  const counts: MainMigrationCounts = {
    apiKeys: { read: 0, inserted: 0, skipped: 0 },
    auditLogs: { read: 0, inserted: 0, skipped: 0 },
    pluginRegistry: { read: 0, inserted: 0, skipped: 0 },
    pluginKv: { read: 0, inserted: 0, skipped: 0 },
    pluginRegistryKept: [],
    pluginRegistryReplaced: [],
    targetOnlyApiKeyIds: [],
    targetOnlyOtherApiKeyIds: [],
    apiKeyMismatches: [],
    apiKeyInvalidExpiresAtIds: [],
    pluginKvMismatches: [],
    targetOnlyPluginKvKeys: [],
    writeErrors: [],
  };

  const registryCtx: RegistryApplyContext = {
    writtenRegistryIds: new Set<string>(),
    replaceSet,
    pendingReplace: new Map(),
    counts,
    warn,
  };
  const pluginKvCtx: PluginKvApplyContext = {
    writtenPluginKvKeys: new Set<string>(),
    sourcePluginKvKeys: new Set<string>(),
    counts,
    warn,
  };
  const sourceApiKeyIds = new Set<string>();
  const sourceApiKeyHashes = new Set<string>();

  const db = openSqliteReadonly(sqlitePath);
  try {
    if (sqliteHasTable(db, 'api_keys')) {
      const cols = sqliteColumnSet(db, 'api_keys');
      const hasAllowedChats = cols.has('allowedChats');
      const hasDeniedPermissions = cols.has('deniedPermissions');
      const rows = db.prepare(`SELECT * FROM "api_keys"`).iterate() as IterableIterator<Record<string, unknown>>;
      for (const row of rows) {
        const id = sanitizePgString(row.id);
        if (!id) {
          warn('Skipping api_keys row: invalid or empty id');
          recordOutcome(counts.apiKeys, false);
          continue;
        }
        const keyHash = validatePgIdentity(row.keyHash, 64);
        if (!keyHash) {
          warn(`Skipping api_keys row "${id}": invalid keyHash (must be a non-empty string <= 64 chars without NUL)`);
          recordOutcome(counts.apiKeys, false);
          continue;
        }
        sourceApiKeyIds.add(id);
        sourceApiKeyHashes.add(keyHash);
        const expiresAt = parseSqliteUtcTimestamp(row.expiresAt);
        if (hasNonEmptyTimestamp(row.expiresAt) && expiresAt === null) {
          warn(`Skipping api_keys row "${id}": unparseable expiresAt value`);
          counts.apiKeyInvalidExpiresAtIds.push(id);
          recordOutcome(counts.apiKeys, false);
          continue;
        }
        const name = sanitizePgString(row.name, 100) ?? '';
        const keyPrefix = sanitizePgString(row.keyPrefix, 12) ?? '';
        const role = sanitizePgString(row.role ?? 'operator', 20) || 'operator';
        const allowedIps = sanitizePgString(row.allowedIps);
        const allowedSessions = sanitizePgString(row.allowedSessions);
        const allowedChats = hasAllowedChats ? sanitizePgString(row.allowedChats) : null;
        const deniedPermissions = hasDeniedPermissions ? sanitizePgString(row.deniedPermissions) : null;
        const isActive = parseSqliteBoolean(row.isActive);
        const createdAt = parseSqliteUtcTimestamp(row.createdAt) ?? new Date();
        const updatedAt = parseSqliteUtcTimestamp(row.updatedAt) ?? createdAt;
        const result = await target.query(
          `INSERT INTO ${apiKeysTable} (
             "id", "name", "keyHash", "keyPrefix", "role",
             "allowedIps", "allowedSessions", "allowedChats", "deniedPermissions",
             "isActive", "expiresAt", "lastUsedAt", "usageCount", "createdAt", "updatedAt"
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT DO NOTHING
           RETURNING "id"`,
          [
            id,
            name,
            keyHash,
            keyPrefix,
            role,
            allowedIps,
            allowedSessions,
            allowedChats,
            deniedPermissions,
            isActive,
            expiresAt,
            parseSqliteUtcTimestamp(row.lastUsedAt),
            coercePgInt32(row.usageCount, 0, 0),
            createdAt,
            updatedAt,
          ],
        );
        const inserted = wasInserted(result);
        if (!inserted) {
          const existingRows = extractQueryRows<Record<string, unknown>>(
            await target.query(
              `SELECT "id", "name", "keyHash", "keyPrefix", "role",
                      "allowedIps", "allowedSessions", "allowedChats", "deniedPermissions",
                      "isActive", "expiresAt"
               FROM ${apiKeysTable}
               WHERE "id" = $1 OR "keyHash" = $2`,
              [id, keyHash],
            ),
          );
          if (existingRows.length === 0) {
            counts.apiKeyMismatches.push(id);
            warn(`api_keys row "${id}" was not inserted, and no matching row was found on PostgreSQL.`);
          } else {
            let rowHasDrift = false;
            const srcExpiresMs = expiresAt ? expiresAt.getTime() : null;
            for (const tgtRow of existingRows) {
              const diffs: string[] = [];
              if ((tgtRow.id ?? null) !== id) diffs.push('id');
              if ((tgtRow.keyHash ?? null) !== keyHash) diffs.push('keyHash');
              if ((tgtRow.name ?? '') !== name) diffs.push('name');
              if ((tgtRow.keyPrefix ?? '') !== keyPrefix) diffs.push('keyPrefix');
              if ((tgtRow.role ?? '') !== role) diffs.push('role');
              if (normalizeNullableText(tgtRow.allowedIps) !== allowedIps) diffs.push('allowedIps');
              if (normalizeNullableText(tgtRow.allowedSessions) !== allowedSessions) diffs.push('allowedSessions');
              if (normalizeNullableText(tgtRow.allowedChats) !== allowedChats) diffs.push('allowedChats');
              if (normalizeNullableText(tgtRow.deniedPermissions) !== deniedPermissions) {
                diffs.push('deniedPermissions');
              }
              if (parseSqliteBoolean(tgtRow.isActive) !== isActive) diffs.push('isActive');
              const tgtExpiresMs = normalizedEpochMs(tgtRow.expiresAt);
              if (tgtExpiresMs === 'invalid' || tgtExpiresMs !== srcExpiresMs) {
                diffs.push('expiresAt');
              }
              if (diffs.length > 0) {
                rowHasDrift = true;
                const targetId = typeof tgtRow.id === 'string' ? tgtRow.id : '<unknown>';
                warn(
                  `PostgreSQL api_keys row "${targetId}" conflicts with source row "${id}" and differs in: ${diffs.join(', ')}.`,
                );
              }
            }
            if (rowHasDrift) {
              counts.apiKeyMismatches.push(id);
            }
          }
        }
        recordOutcome(counts.apiKeys, inserted);
      }
    }

    if (sqliteHasTable(db, 'audit_logs')) {
      const rows = db.prepare(`SELECT * FROM "audit_logs"`).iterate() as IterableIterator<Record<string, unknown>>;
      for (const row of rows) {
        const id = sanitizePgString(row.id);
        if (!id) {
          warn('Skipping audit_logs row: invalid or empty id');
          recordOutcome(counts.auditLogs, false);
          continue;
        }
        const createdAt = parseSqliteUtcTimestamp(row.createdAt) ?? new Date();
        const result = await target.query(
          `INSERT INTO ${auditLogsTable} (
             "id", "action", "severity", "apiKeyId", "apiKeyName",
             "sessionId", "sessionName", "ipAddress", "userAgent",
             "method", "path", "statusCode", "metadata", "errorMessage", "createdAt"
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT ("id") DO NOTHING
           RETURNING "id"`,
          [
            id,
            sanitizePgString(row.action, 50) ?? '',
            sanitizePgString(row.severity ?? 'info', 10) || 'info',
            sanitizePgString(row.apiKeyId, 36),
            sanitizePgString(row.apiKeyName, 100),
            sanitizePgString(row.sessionId, 36),
            sanitizePgString(row.sessionName, 100),
            sanitizePgString(row.ipAddress, 45),
            sanitizePgString(row.userAgent, 500),
            sanitizePgString(row.method, 10),
            sanitizePgString(row.path, 500),
            coercePgInt32(row.statusCode, null),
            sanitizePgString(row.metadata),
            sanitizePgString(row.errorMessage),
            createdAt,
          ],
        );
        recordOutcome(counts.auditLogs, wasInserted(result));
      }
    }

    if (sqliteHasTable(db, 'plugin_registry')) {
      const rows = db
        .prepare(`SELECT "pluginId", "entryJson", "updatedAt" FROM "plugin_registry"`)
        .iterate() as IterableIterator<{
        pluginId: unknown;
        entryJson: unknown;
        updatedAt: unknown;
      }>;
      for (const row of rows) {
        const pluginId = validatePgIdentity(row.pluginId, 120);
        if (!pluginId || typeof row.entryJson !== 'string') {
          warn(
            `Skipping plugin_registry row "${sanitizePgString(row.pluginId, 120) ?? '<unknown>'}": invalid pluginId or non-string entryJson`,
          );
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        let parsedEntry: unknown;
        try {
          parsedEntry = JSON.parse(row.entryJson);
        } catch (error) {
          warn(
            `Skipping plugin_registry row "${pluginId}": invalid entryJson (${
              error instanceof Error ? error.message : String(error)
            })`,
          );
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        if (!isPlainObject(parsedEntry)) {
          warn(`Skipping plugin_registry row "${pluginId}": entryJson must be a JSON object`);
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        if (containsNul(parsedEntry)) {
          warn(`Skipping plugin_registry row "${pluginId}": entryJson contains NUL characters`);
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        const entryJson = JSON.stringify(parsedEntry);
        const updatedAt = parseSqliteUtcTimestamp(row.updatedAt) ?? new Date();
        await applyRegistryEntry(target, pluginId, parsedEntry, entryJson, updatedAt, registryCtx);
      }
    }

    if (sqliteHasTable(db, 'plugin_kv')) {
      const rows = db
        .prepare(`SELECT "pluginId", "storageKey", "valueJson", "byteSize", "updatedAt" FROM "plugin_kv"`)
        .iterate() as IterableIterator<{
        pluginId: unknown;
        storageKey: unknown;
        valueJson: unknown;
        byteSize: unknown;
        updatedAt: unknown;
      }>;
      for (const row of rows) {
        const pluginId = validatePgIdentity(row.pluginId, 120);
        const storageKey = validatePgIdentity(row.storageKey, 255);
        const rawValueJson = typeof row.valueJson === 'string' ? row.valueJson : null;
        const valueJson = rawValueJson !== null ? sanitizePgString(rawValueJson) : null;
        if (!pluginId || !storageKey || valueJson === null) {
          warn(
            `Skipping plugin_kv row (plugin="${sanitizePgString(row.pluginId, 120) ?? '<unknown>'}", key="${
              sanitizePgString(row.storageKey, 255) ?? '<unknown>'
            }"): invalid pluginId, storageKey, or non-string valueJson`,
          );
          recordOutcome(counts.pluginKv, false);
          continue;
        }
        const updatedAt = parseSqliteUtcTimestamp(row.updatedAt) ?? new Date();
        const computedByteSize = Math.min(Buffer.byteLength(valueJson, 'utf8'), PG_INT32_MAX);
        const valueHadNulStripped = rawValueJson !== valueJson;
        const byteSize = valueHadNulStripped ? computedByteSize : coercePgInt32(row.byteSize, computedByteSize, 0);
        await applyPluginKvEntry(target, pluginId, storageKey, valueJson, byteSize, updatedAt, pluginKvCtx);
      }
    }
  } finally {
    db.close();
  }

  const targetApiKeyRows = extractQueryRows<{
    id: unknown;
    name: unknown;
    keyHash: unknown;
    role: unknown;
    isActive: unknown;
    expiresAt: unknown;
    createdAt: unknown;
  }>(
    await target.query(
      `SELECT "id", "name", "keyHash", "role", "isActive", "expiresAt", "createdAt"
       FROM ${apiKeysTable}`,
    ),
  );
  const nowMs = Date.now();
  for (const row of targetApiKeyRows) {
    const id = typeof row.id === 'string' ? row.id : '';
    const keyHash = typeof row.keyHash === 'string' ? row.keyHash : '';
    if (!id || sourceApiKeyIds.has(id) || (keyHash && sourceApiKeyHashes.has(keyHash))) {
      continue;
    }
    const role = typeof row.role === 'string' ? row.role : '';
    const isActive = parseSqliteBoolean(row.isActive);
    const expiresMs = normalizedEpochMs(row.expiresAt);
    // A key that signs nobody in is not drift: revoking an unexpected key is how the operator resolves it.
    if (!isActive || (typeof expiresMs === 'number' && expiresMs <= nowMs)) continue;
    if (role === 'admin' && expiresMs !== 'invalid') {
      counts.targetOnlyApiKeyIds.push(id);
      const createdAt =
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : typeof row.createdAt === 'string'
            ? row.createdAt
            : 'unknown';
      if (row.name === 'Default Admin Key') {
        warn(
          `PostgreSQL main holds an active "Default Admin Key" (id ${id}, created ${createdAt}) that is not in the source. ` +
            'If a node booted on this database before the helper ran, that boot seeded it; see docs/11 before revoking it.',
        );
      } else {
        warn(
          `PostgreSQL main holds an active admin api_keys row (id ${id}, name ${JSON.stringify(
            typeof row.name === 'string' ? row.name : '',
          )}, created ${createdAt}) that is not in the source.`,
        );
      }
    } else {
      counts.targetOnlyOtherApiKeyIds.push(id);
      warn(
        `PostgreSQL main holds an api_keys row (id ${id}, role=${role || 'unknown'}, isActive=${String(isActive)}) that is not in the source.`,
      );
    }
  }

  const pluginsDir = path.join(dataDir, 'plugins');
  const registryPath = path.join(pluginsDir, 'registry.json');
  let registryRead = false;
  if (fs.existsSync(registryPath)) {
    let parsedRegistry: unknown[] | null = null;
    let registryMtime = new Date();
    let registryPresent = false;
    try {
      const stat = fs.lstatSync(registryPath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        registryPresent = true;
        registryMtime = stat.mtime;
        const raw = fs.readFileSync(registryPath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
          warn(`Skipping ${registryPath}: expected a JSON array`);
        } else {
          parsedRegistry = parsed as unknown[];
        }
      }
    } catch (error) {
      warn(`Could not read ${registryPath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (parsedRegistry !== null) {
      registryRead = true;
      for (const entry of parsedRegistry) {
        if (!isPlainObject(entry)) {
          warn(`Skipping plugin registry entry in ${registryPath}: expected a JSON object`);
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        const pluginId = validatePgIdentity(entry.id, 120);
        if (!pluginId) {
          warn(
            `Skipping plugin registry entry in ${registryPath}: invalid id (must be a non-empty string <= 120 chars without NUL)`,
          );
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        if (containsNul(entry)) {
          warn(`Skipping plugin registry entry "${pluginId}" in ${registryPath}: contains NUL characters`);
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        let entryJson: string | null;
        try {
          const serialized = JSON.stringify(entry);
          entryJson = typeof serialized === 'string' ? serialized : null;
        } catch (error) {
          warn(
            `Could not serialize plugin registry entry "${pluginId}" in ${registryPath}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        if (entryJson === null) {
          warn(`Skipping plugin registry entry "${pluginId}" in ${registryPath}: invalid entryJson`);
          recordOutcome(counts.pluginRegistry, false);
          continue;
        }
        const updatedAt = parseSqliteUtcTimestamp(entry.updatedAt) ?? registryMtime;
        try {
          await applyRegistryEntry(target, pluginId, entry, entryJson, updatedAt, registryCtx);
        } catch (error) {
          warn(
            `Failed to migrate plugin registry entry "${pluginId}" from ${registryPath}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          counts.writeErrors.push(`plugin_registry:${pluginId}`);
          recordOutcome(counts.pluginRegistry, false);
        }
      }
    } else if (!registryPresent && counts.pluginRegistry.read === 0) {
      warn(
        `No plugin registry file at ${registryPath}; plugin settings were not migrated (pass --data-dir <path> if it lives elsewhere)`,
      );
    }
  } else if (counts.pluginRegistry.read === 0) {
    warn(
      `No plugin registry file at ${registryPath}; plugin settings were not migrated (pass --data-dir <path> if it lives elsewhere)`,
    );
  }

  if (fs.existsSync(pluginsDir)) {
    let pluginEntries: fs.Dirent[] = [];
    try {
      const dirStat = fs.lstatSync(pluginsDir);
      if (dirStat.isDirectory() && !dirStat.isSymbolicLink()) {
        pluginEntries = fs.readdirSync(pluginsDir, { withFileTypes: true });
      }
    } catch (error) {
      warn(`Could not read ${pluginsDir}: ${error instanceof Error ? error.message : String(error)}`);
    }

    for (const dirent of pluginEntries) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink() || dirent.name.startsWith('.')) continue;
      const pluginId = validatePgIdentity(dirent.name, 120);
      if (!pluginId) {
        warn(
          `Skipping plugin state directory "${sanitizePgString(dirent.name, 120) ?? '<unknown>'}": invalid pluginId (must be <= 120 chars without NUL)`,
        );
        continue;
      }
      const pluginDir = path.join(pluginsDir, pluginId);
      let files: string[];
      try {
        files = fs.readdirSync(pluginDir);
      } catch (error) {
        warn(
          `Could not read plugin state directory ${pluginDir}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }

      // Pass 1: encoded `key-*.json` files take precedence over legacy `<key>.json` files.
      for (const file of files) {
        if (!file.startsWith(ENCODED_KEY_PREFIX) || !file.endsWith('.json') || file.includes('.tmp.')) continue;
        const filePath = path.join(pluginDir, file);
        let fileStat: fs.Stats;
        try {
          fileStat = fs.lstatSync(filePath);
        } catch {
          continue;
        }
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
        const stem = file.slice(0, -'.json'.length);
        const decodedKey = decodeStorageFileName(stem);
        if (decodedKey === null || !isSafeStorageKey(decodedKey)) continue;
        const storageKey = validatePgIdentity(decodedKey, 255);
        if (!storageKey) {
          warn(`Skipping plugin KV file ${filePath}: invalid storageKey (must be <= 255 chars without NUL)`);
          continue;
        }

        let rawJson: string;
        try {
          rawJson = fs.readFileSync(filePath, 'utf8');
          JSON.parse(rawJson);
        } catch (error) {
          warn(
            `Invalid JSON in plugin KV file ${filePath} (key "${storageKey}"): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          continue;
        }
        const valueJson = sanitizePgString(rawJson);
        if (valueJson === null) {
          warn(`Skipping plugin KV file ${filePath} (key "${storageKey}"): invalid valueJson`);
          continue;
        }
        const byteSize = Math.min(Buffer.byteLength(valueJson, 'utf8'), PG_INT32_MAX);
        try {
          await applyPluginKvEntry(target, pluginId, storageKey, valueJson, byteSize, fileStat.mtime, pluginKvCtx);
        } catch (error) {
          warn(
            `Failed to migrate plugin KV file ${filePath} (key "${storageKey}"): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          counts.writeErrors.push(`plugin_kv:${pluginId}:${storageKey}`);
          recordOutcome(counts.pluginKv, false);
        }
      }

      // Pass 2: pre-v0.7.9 legacy `<key>.json` files outside package directories.
      const dirHasManifest = files.includes('manifest.json');
      const uncopiedPackageJsonFiles: string[] = [];
      for (const file of files) {
        if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
        const stem = file.slice(0, -'.json'.length);
        if (decodeStorageFileName(stem) !== null) continue;
        const lower = stem.toLowerCase();
        if (lower === 'manifest' || lower === 'package') continue;
        const filePath = path.join(pluginDir, file);
        let fileStat: fs.Stats;
        try {
          fileStat = fs.lstatSync(filePath);
        } catch {
          continue;
        }
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
        if (dirHasManifest) {
          uncopiedPackageJsonFiles.push(file);
          continue;
        }
        const legacyKey = legacyStorageKey(stem, dirHasManifest);
        if (!legacyKey) continue;
        const storageKey = validatePgIdentity(legacyKey, 255);
        if (!storageKey) {
          warn(`Skipping legacy plugin KV file ${filePath}: invalid storageKey (must be <= 255 chars without NUL)`);
          continue;
        }

        let rawJson: string;
        try {
          rawJson = fs.readFileSync(filePath, 'utf8');
          JSON.parse(rawJson);
        } catch (error) {
          warn(
            `Invalid JSON in legacy plugin KV file ${filePath} (key "${storageKey}"): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          continue;
        }
        const valueJson = sanitizePgString(rawJson);
        if (valueJson === null) {
          warn(`Skipping legacy plugin KV file ${filePath} (key "${storageKey}"): invalid valueJson`);
          continue;
        }
        const byteSize = Math.min(Buffer.byteLength(valueJson, 'utf8'), PG_INT32_MAX);
        try {
          await applyPluginKvEntry(target, pluginId, storageKey, valueJson, byteSize, fileStat.mtime, pluginKvCtx);
        } catch (error) {
          warn(
            `Failed to migrate legacy plugin KV file ${filePath} (key "${storageKey}"): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          counts.writeErrors.push(`plugin_kv:${pluginId}:${storageKey}`);
          recordOutcome(counts.pluginKv, false);
        }
      }

      if (uncopiedPackageJsonFiles.length > 0) {
        warn(
          `Not copied from ${pluginDir} (a plugin package directory): ${uncopiedPackageJsonFiles.length} JSON file(s) ` +
            `that may be storage keys written before v0.7.9: ${uncopiedPackageJsonFiles.join(', ')}. ` +
            'If the plugin still reads one of these keys, set it again after the switch.',
        );
      }
    }
  }

  const targetKvRows = extractQueryRows<{ pluginId: unknown; storageKey: unknown }>(
    await target.query(`SELECT "pluginId", "storageKey" FROM ${pluginKvTable}`),
  );
  for (const row of targetKvRows) {
    const pluginId = typeof row.pluginId === 'string' ? row.pluginId : '';
    const storageKey = typeof row.storageKey === 'string' ? row.storageKey : '';
    if (!pluginId || !storageKey) continue;
    if (!pluginKvCtx.sourcePluginKvKeys.has(`${pluginId}\u0000${storageKey}`)) {
      counts.targetOnlyPluginKvKeys.push(`${pluginId}:${storageKey}`);
      warn(`PostgreSQL plugin_kv holds row (${pluginId}, ${storageKey}) that is not in the source.`);
    }
  }

  const refusalError = await applyPendingReplacements(target, registryCtx.pendingReplace, counts, warn, appRole);

  log(
    `Migration summary: ` +
      `api_keys (read=${counts.apiKeys.read}, inserted=${counts.apiKeys.inserted}, skipped=${counts.apiKeys.skipped}), ` +
      `audit_logs (read=${counts.auditLogs.read}, inserted=${counts.auditLogs.inserted}, skipped=${counts.auditLogs.skipped}), ` +
      `plugin_registry (read=${counts.pluginRegistry.read}, inserted=${counts.pluginRegistry.inserted}, skipped=${counts.pluginRegistry.skipped}, replaced=${counts.pluginRegistryReplaced.length}, kept-with-differences=${counts.pluginRegistryKept.length}), ` +
      `plugin_kv (read=${counts.pluginKv.read}, inserted=${counts.pluginKv.inserted}, skipped=${counts.pluginKv.skipped})`,
  );
  if (counts.pluginRegistryKept.length === 0 && registryRead) {
    log('Preserved existing API key hashes and plugin config values; keep the same API_KEY_PEPPER on PostgreSQL.');
  } else if (counts.pluginRegistryKept.length > 0) {
    log(
      'Preserved existing API key hashes; plugin registry rows listed above were kept as they are in PostgreSQL. Keep the same API_KEY_PEPPER on PostgreSQL.',
    );
  } else {
    log('Preserved existing API key hashes; keep the same API_KEY_PEPPER on PostgreSQL.');
  }

  if (refusalError) {
    throw Object.assign(refusalError, { counts });
  }

  return counts;
}

export function buildPostgresMainOptionsFromEnv(env: NodeJS.ProcessEnv): DataSourceOptions {
  const schema = env.MAIN_DATABASE_SCHEMA?.trim() || env.POSTGRES_SCHEMA?.trim() || 'public';
  const schemaEnvName = env.MAIN_DATABASE_SCHEMA?.trim() ? 'MAIN_DATABASE_SCHEMA' : 'POSTGRES_SCHEMA';
  const schemaErr = postgresSchemaError(schema, schemaEnvName);
  if (schemaErr) throw new Error(schemaErr);

  const useCustomSearchPath = schema !== 'public';
  const connectionTimeoutMillis = resolveNonNegativeIntEnv(env.DATABASE_CONNECTION_TIMEOUT_MS, 10000, MAX_TIMER_MS);
  const database =
    env.MAIN_DATABASE_NAME?.trim() ||
    (env.DATABASE_TYPE?.trim() === 'postgres' ? env.DATABASE_NAME?.trim() : undefined) ||
    'openwa';
  const sourceGlob = (...segments: string[]): string => path.join(__dirname, ...segments).replace(/\\/g, '/');

  return {
    type: 'postgres',
    schema,
    host: env.MAIN_DATABASE_HOST?.trim() || env.DATABASE_HOST?.trim() || 'localhost',
    port: resolvePositiveIntEnv(env.MAIN_DATABASE_PORT, resolvePositiveIntEnv(env.DATABASE_PORT, 5432, 65535), 65535),
    username: env.MAIN_DATABASE_USERNAME?.trim() || env.DATABASE_USERNAME?.trim() || undefined,
    password: env.MAIN_DATABASE_PASSWORD?.trim() ? env.MAIN_DATABASE_PASSWORD : env.DATABASE_PASSWORD,
    database,
    entities: [
      sourceGlob('..', 'modules', 'auth', '**', '*.entity{.ts,.js}'),
      sourceGlob('..', 'modules', 'audit', '**', '*.entity{.ts,.js}'),
      sourceGlob('..', 'core', 'plugins', '**', '*.entity{.ts,.js}'),
    ],
    migrations: [sourceGlob('migrations-main', '*{.ts,.js}')],
    migrationsTableName: POSTGRES_MAIN_MIGRATIONS_TABLE,
    synchronize: false,
    logging: env.DATABASE_LOGGING === 'true',
    ssl:
      env.DATABASE_SSL === 'true'
        ? {
            rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
          }
        : false,
    extra: {
      ...postgresUtcExtra(connectionTimeoutMillis, useCustomSearchPath ? { searchPath: `${schema},public` } : {}),
      max: resolveNonNegativeIntEnv(env.DATABASE_POOL_SIZE, 10),
      idleTimeoutMillis: resolveNonNegativeIntEnv(env.DATABASE_IDLE_TIMEOUT_MS, 30000, MAX_TIMER_MS),
      connectionTimeoutMillis,
    },
  };
}

export function parseCliArgs(argv: string[]): {
  sqlitePath?: string;
  dataDir?: string;
  replacePluginIds: string[];
  appRole?: string;
  help: boolean;
} {
  let sqlitePath: string | undefined;
  let dataDir: string | undefined;
  const replacePluginIds: string[] = [];
  let appRole: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--sqlite' && argv[i + 1]) {
      sqlitePath = argv[++i];
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg === '--replace-plugin' && argv[i + 1]) {
      replacePluginIds.push(argv[++i]);
    } else if (arg === '--app-role' && argv[i + 1]) {
      appRole = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return { sqlitePath, dataDir, replacePluginIds, ...(appRole !== undefined ? { appRole } : {}), help };
}

export function resolveCliExitCode(counts: MainMigrationCounts): number {
  if ((counts.writeErrors?.length ?? 0) > 0) {
    return 1;
  }
  const hasDrift =
    counts.pluginRegistryKept.length > 0 ||
    counts.targetOnlyApiKeyIds.length > 0 ||
    counts.targetOnlyOtherApiKeyIds.length > 0 ||
    counts.apiKeyMismatches.length > 0 ||
    counts.apiKeyInvalidExpiresAtIds.length > 0 ||
    counts.pluginKvMismatches.length > 0 ||
    counts.targetOnlyPluginKvKeys.length > 0;
  return hasDrift ? 2 : 0;
}

export interface RunCliDependencies {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  loadEnv?: () => void;
  createDataSource?: typeof createMainDataSource;
  migrate?: typeof migrateMainSqliteToPostgres;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

export async function runCli(deps: RunCliDependencies = {}): Promise<number> {
  const argv = deps.argv ?? process.argv.slice(2);
  const env = deps.env ?? process.env;
  const loadEnvFn = deps.loadEnv ?? loadCliEnv;
  const createDataSourceFn = deps.createDataSource ?? createMainDataSource;
  const migrateFn = deps.migrate ?? migrateMainSqliteToPostgres;
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const errorLog = deps.error ?? ((msg: string) => console.error(msg));

  try {
    loadEnvFn();
    const { sqlitePath, dataDir, replacePluginIds, appRole, help } = parseCliArgs(argv);
    if (help) {
      log(
        'Usage: node dist/database/migrate-main-sqlite-to-postgres.js [--sqlite <path>] [--data-dir <path>] [--replace-plugin <id>] [--app-role <role>]\n' +
          'Migrates api_keys, audit_logs, plugin_registry, and plugin KV files from SQLite/local files to PostgreSQL main.',
      );
      return 0;
    }
    if ((env.MAIN_DATABASE_TYPE || 'sqlite').trim() !== 'postgres') {
      throw new Error('MAIN_DATABASE_TYPE must be set to "postgres" before running migrate-main-sqlite-to-postgres');
    }
    const pgOptions = buildPostgresMainOptionsFromEnv(env);
    const ds = await createDataSourceFn(pgOptions);
    const runner = ds.createQueryRunner();
    try {
      await runner.connect();
      const counts = await migrateFn({
        sqlitePath,
        dataDir,
        replacePluginIds,
        ...(appRole !== undefined ? { appRole } : {}),
        target: runner,
        ...(deps.log ? { log } : {}),
        ...(deps.warn ? { warn: deps.warn } : {}),
      });
      return resolveCliExitCode(counts);
    } finally {
      await runner.release().catch(() => undefined);
      await ds.destroy();
    }
  } catch (error: unknown) {
    errorLog(`[migrate-main] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Hand runCli's result to the shell: a caller tells drift (2) from a failure (1) by it. */
export function exitWith(code: number): void {
  if (code === 1) {
    process.exit(1);
  }
  if (code !== 0) {
    process.exitCode = code;
  }
}

if (require.main === module) {
  void runCli().then(exitWith);
}
