import { DatabaseError } from 'pg';
import { type DataSource, QueryFailedError } from 'typeorm';
import { ReaderUnavailableError } from '../../database/sqlite-reader';

/** Structural view of the driver errors these predicates classify, so classification survives realms. */
type DriverErrorShape = { code?: string; message?: string };
type DriverErrorWrapperShape = { name?: unknown; code?: string; message?: string; driverError?: DriverErrorShape };

// These predicates must not rely on `instanceof` alone: the errors they classify can arrive from
// another realm — better-sqlite3's native addon is cached process-wide and builds its SqliteError from
// whichever realm (jest module registry / vm context) loaded it first, and each copy of typeorm carries
// a distinct QueryFailedError class. Both classes set a stable `name` (better-sqlite3 via a prototype
// descriptor, TypeORM via TypeORMError's `get name()`), so classify on that.
function isNamedError(err: unknown, name: string): err is DriverErrorWrapperShape {
  return typeof err === 'object' && err !== null && (err as DriverErrorWrapperShape).name === name;
}

function isQueryFailedErrorLike(err: unknown): err is DriverErrorWrapperShape {
  return err instanceof QueryFailedError || isNamedError(err, 'QueryFailedError');
}

/** What a PostgreSQL data connection failed to connect with (see markConnectFailures). */
const connectFailures = new WeakSet<object>();

/**
 * Marks every error the data connection fails to hand out a connection with. A refused or timed-out socket, or the
 * pool's own connect timeout, reaches the caller as a plain error that names no database, the shape a Redis or S3
 * client raises too, so it is marked where the connection is acquired.
 */
export function markConnectFailures(dataSource: DataSource): void {
  const driver = dataSource.driver as unknown as { obtainMasterConnection(): Promise<unknown> };
  const obtain = driver.obtainMasterConnection.bind(driver);
  driver.obtainMasterConnection = () =>
    obtain().catch((error: unknown) => {
      if (typeof error === 'object' && error !== null) connectFailures.add(error);
      throw error;
    });
}

/**
 * Whether an error came from a database rather than another dependency: a statement that failed (TypeORM wraps every
 * statement's failure, on both dialects), PostgreSQL refusing a connection, which reaches the caller unwrapped, a
 * connection the data connection could not open, or a SQLite reader thread a shutdown closed under a read. A closed
 * WhatsApp, Redis or browser connection says "connection" too, so a caller that cannot see which call failed asks this
 * before reading an error as the database being away.
 */
export function isDatabaseError(err: unknown): boolean {
  return (
    isQueryFailedErrorLike(err) ||
    err instanceof DatabaseError ||
    err instanceof ReaderUnavailableError ||
    connectFailures.has(err as object)
  );
}

/**
 * Cross-dialect unique-constraint-violation check by driver code/message, for the two dialects we ship
 * (sqlite dev, postgres prod). Lets insert-or-converge (RMW) paths distinguish a real duplicate from an
 * unrelated failure without depending on a specific driver. Add another branch if a third driver is ever
 * supported.
 *
 * Precision matters as much as recall: SQLite prefixes EVERY constraint failure with
 * SQLITE_CONSTRAINT (FK, NOT NULL, CHECK included), so a prefix match would swallow a genuine
 * persistence failure as "already stored": the message-projector would mark a message
 * isNewMessage=false on an FK error and drop it, and session/template creates would answer a
 * misleading 409. Only the unique/primary-key suffixes classify; a decisive non-unique code wins over
 * a misleading message.
 */
export function isUniqueViolation(err: unknown): boolean {
  if (err == null || typeof err !== 'object') return false;
  const e = err as DriverErrorWrapperShape;
  const code = e.driverError?.code ?? e.code;
  if (code === '23505') return true; // postgres unique_violation
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true; // sqlite
  // Every real constraint failure carries its suffix (FOREIGNKEY/NOTNULL/CHECK included), so those are
  // decisive rejections. The one ambiguous shape is the BARE unsuffixed code: defer it to the message.
  if (code != null && code !== 'SQLITE_CONSTRAINT') return false;
  const message = e.driverError?.message ?? e.message ?? '';
  return /UNIQUE constraint failed/i.test(message); // sqlite fallback (message only)
}

/**
 * Cross-dialect "the table does not exist" check. Used to keep a table-clearing DELETE tolerant of a
 * genuinely-absent table while STILL surfacing every other failure (lock, I/O, syntax) — the opposite of
 * a blind `.catch(() => {})`. Postgres has a precise code (42P01 undefined_table). SQLite is matched by
 * MESSAGE only: its generic `SQLITE_ERROR` code (errno 1) is shared with syntax and other real errors, so
 * a code check would over-swallow. The message is read from both the driver error and the wrapped
 * QueryFailedError so a future TypeORM change to the nesting fails toward the regex still matching.
 */
export function isMissingTableError(err: unknown): boolean {
  if (isQueryFailedErrorLike(err)) {
    const driver = err.driverError;
    if (driver?.code === '42P01') return true; // postgres undefined_table
    const message = `${driver?.message ?? ''} ${err.message ?? ''}`;
    return /no such table/i.test(message);
  }
  // better-sqlite3 rejects a missing table at prepare() time. Since typeorm 1.1.1 BetterSqlite3QueryRunner
  // prepares inside its try/catch, so that error arrives wrapped in QueryFailedError (message
  // 'SqliteError: no such table: x') and the branch above matches it. Up to 1.1.0 the prepare sat outside
  // the try/catch and the RAW SqliteError escaped unwrapped; that shape is still recognized, for an older
  // TypeORM copy or a direct driver call. Match it exactly (class name + message): a plain Error whose
  // text happens to mention a missing table must still NOT classify.
  return isNamedError(err, 'SqliteError') && /no such table/i.test(err.message ?? '');
}

/**
 * Driver codes meaning "not now", not "your query is wrong". better-sqlite3 reports lock contention
 * as `code: 'SQLITE_BUSY'` with the message `database is locked`, and TypeORM's QueryFailedError
 * copies the driver's properties onto itself while rewriting the message, so the code is the only
 * reliable token for SQLite. The Postgres codes are admin_shutdown (57P01), cannot_connect_now
 * (57P03), too_many_connections (53300), deadlock_detected (40P01, see isDeadlock) and query_canceled
 * (57014, see isCanceledStatement), which ends a wait for a lock on the statement timeout as SQLITE_BUSY
 * ends one on SQLite's.
 */
const TRANSIENT_DB_CODES = new Set(['SQLITE_BUSY', 'SQLITE_LOCKED', '57P01', '57P03', '53300', '40P01', '57014']);

/**
 * A transaction PostgreSQL aborted on a deadlock (40P01), so the one it ran against could go on: its documentation says
 * to try it again, which may well go through.
 */
export function isDeadlock(err: unknown): boolean {
  const e = err as DriverErrorWrapperShape | undefined;
  return (e?.driverError?.code ?? e?.code) === '40P01';
}

/** A statement PostgreSQL canceled (57014), as on its statement timeout: it changed nothing. */
export function isCanceledStatement(err: unknown): boolean {
  const e = err as DriverErrorWrapperShape | undefined;
  return (e?.driverError?.code ?? e?.code) === '57014';
}

/**
 * Socket codes saying the database's host cannot be reached now: a name that does not resolve, no route to the host
 * or its network, a connection aborted or broken. Read only on an error that is the database's (a failed statement, or
 * the data connection failing to connect), since a webhook target or an engine raises the same codes.
 */
const UNREACHABLE_HOST_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ENETDOWN',
  'ECONNABORTED',
  'EPIPE',
]);

/**
 * A database failure worth one retry: the database or its pool said "not now" (lock contention, a
 * dropped connection, pg-pool's connection timeout, a host it cannot reach), not a rejected statement. A
 * unique violation is never transient: callers read it as the dedup oracle.
 */
export function isTransientDbError(err: unknown): boolean {
  if (err == null || typeof err !== 'object' || isUniqueViolation(err)) return false;
  const e = err as DriverErrorWrapperShape;
  const code = e.driverError?.code ?? e.code;
  if (typeof code === 'string' && TRANSIENT_DB_CODES.has(code)) return true;
  if (
    typeof code === 'string' &&
    UNREACHABLE_HOST_CODES.has(code) &&
    (isQueryFailedErrorLike(err) || connectFailures.has(err))
  )
    return true;
  return /connection|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|terminating connection|timeout exceeded when trying to connect/i.test(
    typeof e.message === 'string' ? e.message : '',
  );
}
