import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { QueryFailedError } from 'typeorm';
import type { DataSource, FindManyOptions, ObjectLiteral, Repository, SelectQueryBuilder } from 'typeorm';
import { createLogger } from '../common/services/logger.service';
import { sharedConnectionIsHeld } from '../common/utils/shared-connection';
import { openSqliteReader, ReaderUnavailableError, withBuffers, type SqliteReader } from './sqlite-reader';

/*
 * Reads of the data database made on threads of their own, for the reads whose rows may keep media inline. better-sqlite3
 * reads from disk on the calling thread, and a message that keeps its media inline stores megabytes ahead of its later
 * columns, so reading even those holds the process for as long as the disk takes. PostgreSQL reads off the main thread
 * by itself, and a database in memory or outside WAL mode, which a second reader cannot share, is read as before.
 */

/** Answers for a caller, and rows read ahead of a statement of the main thread: a long answer must not hold up the other. */
type Lane = 'query' | 'stats' | 'previews' | 'warm';

/**
 * The lane an answer is read on: the statistics of a large history can read for minutes, and a search or a page of
 * messages must not wait behind them. A Baileys start gives up on its stored chats after a while, so they are read on
 * a lane of their own.
 */
type AnswerLane = Exclude<Lane, 'warm'>;

/** From this size of inline payload on, a row is read ahead on a reader thread before the main thread reads it whole. */
export const LARGE_ROW_BYTES = 256 * 1024;

/** How long reads stay on the main thread once a reader failed to open, or ended before it answered. */
const PAUSE_MS = 60_000;

const logger = createLogger('OffThreadReads');
const lanes = new WeakMap<DataSource, Partial<Record<Lane, Promise<SqliteReader>>>>();
/** The data sources whose readers were ended for good (see closeOffThreadReads). */
const ended = new WeakSet<DataSource>();
/** The data sources nothing is read ahead for any more (see stopReadingAhead). */
const unwarmed = new WeakSet<DataSource>();
/** When each data source gets its readers back after one failed (see readersUnavailable). */
const pausedUntil = new WeakMap<DataSource, number>();

interface SharedHandle {
  readonly name: string;
  readonly memory: boolean;
  readonly inTransaction: boolean;
  pragma(source: string, options: { simple: true }): unknown;
}

const sharedHandle = (dataSource: DataSource | undefined): SharedHandle | undefined =>
  dataSource?.options?.type === 'better-sqlite3'
    ? (dataSource.driver as unknown as { databaseConnection?: SharedHandle } | undefined)?.databaseConnection
    : undefined;

/**
 * The database file a reader thread can read beside the shared connection: SQLite, on disk, in WAL mode, and while no
 * transaction is open there, whose writes the reader would not see and which a wait for it would let other writes join.
 */
export function offThreadFile(dataSource: DataSource | undefined): string | undefined {
  const shared = sharedHandle(dataSource);
  if (!shared || shared.memory || shared.inTransaction || ended.has(dataSource!)) return undefined;
  if (Date.now() < (pausedUntil.get(dataSource!) ?? 0)) return undefined;
  return shared.pragma('journal_mode', { simple: true }) === 'wal' ? shared.name : undefined;
}

/** The reader of a lane, opened on first use and again once it has ended. */
function readerOf(dataSource: DataSource, file: string, lane: Lane): Promise<SqliteReader> {
  const readers = lanes.get(dataSource) ?? {};
  lanes.set(dataSource, readers);
  const open = readers[lane];
  if (open) return open;
  const opening = openSqliteReader(file, { transaction: false, background: true });
  readers[lane] = opening;
  const forget = (): void => {
    if (readers[lane] === opening) delete readers[lane];
  };
  void opening.then(reader => reader.ended.then(forget), forget);
  return opening;
}

/** TypeORM binds a boolean as a number on SQLite; a reader thread is handed the same. */
const bound = (params: unknown[]): unknown[] =>
  params.map(value => (typeof value === 'boolean' ? Number(value) : value));

/**
 * The reader could not do its job: it did not open, or ended before it answered. Reads go to the main thread for a
 * while, so that a reader that fails every time does not cost a thread each time.
 */
function readersUnavailable(dataSource: DataSource, error: unknown): void {
  pausedUntil.set(dataSource, Date.now() + PAUSE_MS);
  if (ended.has(dataSource)) return;
  logger.warn('Reads on worker threads are paused for a minute; they run on the main thread meanwhile', {
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * The rows of a read, made on a thread of its own where the database allows it, on the shared connection otherwise: also
 * while a restore holds the shared connection (it waits there like any read, and sees the data the restore leaves), and
 * when the reader fails to open or ends before it answers, which is not the read's fault.
 */
export async function queryOffThread<T = unknown>(
  dataSource: DataSource,
  sql: string,
  params: unknown[] = [],
  lane: AnswerLane = 'query',
): Promise<T[]> {
  const file = offThreadFile(dataSource);
  if (!file || sharedConnectionIsHeld(dataSource)) return dataSource.query(sql, params);
  let reader: SqliteReader;
  try {
    reader = await readerOf(dataSource, file, lane);
  } catch (error) {
    // Ended for good while it opened: the process is stopping, and a read run here would hold it for as long as it takes.
    if (ended.has(dataSource)) throw error;
    readersUnavailable(dataSource, error);
    return dataSource.query(sql, params);
  }
  if (ended.has(dataSource)) {
    throw new ReaderUnavailableError('The database reader was closed while it was being read');
  }
  try {
    const { rows } = await reader.request('query', { sql, params: bound(params) });
    // Node takes replies already waiting in one turn of the event loop, so each read gives one up itself.
    await yieldToEventLoop();
    return withBuffers(rows!) as T[];
  } catch (error) {
    // The statement failed, as on the shared connection, where TypeORM wraps what the driver throws: what a caller
    // matches on, and the class that tells a database that refuses (answered 503) from any other failure, is that.
    if (!(error instanceof ReaderUnavailableError)) throw new QueryFailedError(sql, params, error as Error);
    // Ended for good while it read, by a shutdown: the read is not run again on the shared connection, where one of
    // minutes would hold the main thread, and the timer that forces the process out, until it ended.
    if (ended.has(dataSource)) throw error;
    readersUnavailable(dataSource, error);
    return dataSource.query(sql, params);
  }
}

/**
 * Read nothing ahead of the main thread any more, as a stop begins: a read ahead only spares the main thread the wait for
 * the disk, and a destroy hook that waited for one would wait behind every read queued on its thread. Their callers go on
 * at once; the read the thread runs goes on to its end (see closeOffThreadReads). The answers keep their threads.
 */
export function stopReadingAhead(dataSource: DataSource): void {
  unwarmed.add(dataSource);
  void lanes.get(dataSource)?.warm?.then(
    reader => reader.close(),
    () => undefined,
  );
}

/**
 * Read `sql` on a thread of its own and drop its rows, so that the main thread's read or write of them finds their pages
 * cached instead of waiting for the disk. Best effort: a read that fails leaves the main thread to meet the failure.
 */
export async function warmOffThread(dataSource: DataSource, sql: string, params: unknown[] = []): Promise<void> {
  const file = unwarmed.has(dataSource) ? undefined : offThreadFile(dataSource);
  if (!file) return;
  try {
    const reader = await readerOf(dataSource, file, 'warm');
    if (unwarmed.has(dataSource) || ended.has(dataSource)) return;
    await reader.request('drain', { sql, params: bound(params) }).catch((error: unknown) => {
      // Closed by a stop, the reader says nothing of the others.
      if (error instanceof ReaderUnavailableError && !unwarmed.has(dataSource)) readersUnavailable(dataSource, error);
      // Any other failure is the statement's: the one it ran ahead of reads the same rows and reports it.
    });
  } catch (error) {
    if (!unwarmed.has(dataSource)) readersUnavailable(dataSource, error);
  }
  await yieldToEventLoop();
}

/** The raw rows of `query`, read off the main thread where {@link offThreadFile} allows. */
export function rawManyOffThread<T = unknown>(
  query: SelectQueryBuilder<ObjectLiteral>,
  lane: AnswerLane = 'query',
): Promise<T[]> {
  if (!offThreadFile(query.connection)) return query.getRawMany<T>();
  const [sql, params] = query.getQueryAndParameters();
  return queryOffThread<T>(query.connection, sql, params, lane);
}

/** `query.getCount()` of a query without joins, made off the main thread where {@link offThreadFile} allows. */
export async function countOffThread(
  query: SelectQueryBuilder<ObjectLiteral>,
  lane: AnswerLane = 'query',
): Promise<number> {
  if (!offThreadFile(query.connection)) return query.getCount();
  const counting = query
    .clone()
    .orderBy()
    .offset(undefined)
    .limit(undefined)
    .skip(undefined)
    .take(undefined)
    .select('COUNT(*)', 'count');
  const [row] = await rawManyOffThread<{ count: number }>(counting, lane);
  return Number(row.count);
}

/**
 * Have a reader thread read what `query` selects, before the main thread reads it (see {@link warmOffThread}). A favor to
 * the statement that follows, never a cause of its failure: a query that cannot be built is left to that statement,
 * which reports what is wrong with it.
 */
export async function warmQuery(query: SelectQueryBuilder<ObjectLiteral>): Promise<void> {
  if (!offThreadFile(query.connection)) return;
  let built: [string, unknown[]];
  try {
    built = query.getQueryAndParameters();
  } catch {
    return;
  }
  await warmOffThread(query.connection, ...built);
}

/**
 * Have a reader thread read what `repository.find(options)` reads (the whole rows without a `select`), before the main
 * thread reads them, or rewrites or deletes them: either walks every page of a row that keeps its media inline.
 */
export async function warmFind<T extends ObjectLiteral>(
  repository: Repository<T>,
  options: FindManyOptions<T>,
): Promise<void> {
  if (!offThreadFile(repository.manager?.connection)) return;
  let query: SelectQueryBuilder<T>;
  try {
    query = repository.createQueryBuilder('warm').setFindOptions(options);
    // Whole rows include the columns every default read leaves out (a payload kept off the lists, which can be the last
    // column of its row, so that nothing else reads past the data before it).
    if (!options.select) {
      for (const column of repository.metadata.columns) {
        if (!column.isSelect) query.addSelect(`warm.${column.propertyName}`);
      }
    }
  } catch {
    // As in warmQuery: the statement this precedes reports it.
    return;
  }
  await warmQuery(query);
}

/** End the reader threads of a data source for good, before it is closed: later reads of it run on the main thread. */
export async function closeOffThreadReads(dataSource: DataSource): Promise<void> {
  ended.add(dataSource);
  const readers = lanes.get(dataSource);
  if (!readers) return;
  lanes.delete(dataSource);
  await Promise.all(
    Object.values(readers).map(opening =>
      opening.then(
        reader => reader.close(),
        () => undefined,
      ),
    ),
  );
}
