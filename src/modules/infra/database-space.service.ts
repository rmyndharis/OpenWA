import { realpath, stat } from 'fs/promises';
import { setTimeout as pause } from 'timers/promises';
import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { awaitNoOpenTransaction, sharedConnectionIsHeld } from '../../common/utils/shared-connection';
import { queryOffThread } from '../../database/off-thread-reads';
import { checkpointOffThread } from '../../database/sqlite-checkpoint';
import { sharedConnection } from './export-snapshot';

const MIB = 1024 * 1024;

/** `PRAGMA auto_vacuum` of a file that gives its free pages back when asked (see createSqlitePrepareDatabase). */
const INCREMENTAL = 2;

/** Up to this much free space is left to the next rows: a file that gave it back would only ask for it again. */
const FREE_BYTES_KEPT = 64 * MIB;

const GIVE_BACK_INTERVAL_MS = 15 * 60 * 1000;

/**
 * The most pages one statement gives back: few, since a cold disk reads each page to move on its own. Without a
 * write-ahead log a statement waits for its own syncs whatever its size, so there it takes more.
 */
const STATEMENT_PAGES = { wal: 8, journal: 64 };

/** How long the statements go on before the event loop has its turn, for as long again but no less than the pause. */
const TURN_MS = 10;
const PAUSE_MIN_MS = 5;

/**
 * How long a run lets the write-ahead log get: less than the 1000 pages from which on every commit copies the log itself,
 * on the event loop.
 */
const LOG_PAGES = 750;

/** How long to wait before the log is looked at again that a reader, or a commit made during the copy, keeps in use. */
const HELD_PAUSE_MS = 2_000;

type Handle = ReturnType<typeof sharedConnection>;

const read = (db: Handle, name: string): number => Number(db.pragma(name, { simple: true }));

const freeBytes = (db: Handle): number => read(db, 'freelist_count') * read(db, 'page_size');

interface LogState {
  busy: number;
  log: number;
  checkpointed: number;
}

const checkpoint = (db: Handle, mode: 'NOOP' | 'RESTART'): LogState =>
  (db.pragma(`wal_checkpoint(${mode})`) as LogState[])[0];

/**
 * The pages in the write-ahead log, or none when the next commit starts it over: all of it is copied back, and no reader
 * needs it any more, which RESTART finds out.
 */
const logPages = (db: Handle): number => {
  const { log, checkpointed } = checkpoint(db, 'NOOP');
  // There is no log, or another process that writes keeps it from being looked at.
  if (log < 0) return 0;
  return log === checkpointed && checkpoint(db, 'RESTART').busy === 0 ? 0 : log;
};

/**
 * Runs `work` without waiting for a lock that another process holds, which better-sqlite3 would do on the event loop, for
 * up to SQLITE_BUSY_TIMEOUT_MS. Undefined when there is one.
 */
function withoutWaiting<T>(db: Handle, work: () => T): T | undefined {
  const timeout = read(db, 'busy_timeout');
  db.pragma('busy_timeout = 0');
  try {
    return work();
  } catch (error) {
    if ((error as { code?: string } | null)?.code?.startsWith('SQLITE_BUSY')) return undefined;
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

/** Free space that only a compaction gives back (SQLITE_COMPACT_ON_START), once there is enough to be worth one. */
const stuckBytes = (db: Handle): number | undefined => {
  const free = withoutWaiting(db, () => (read(db, 'auto_vacuum') === 0 ? freeBytes(db) : 0)) ?? 0;
  return free > FREE_BYTES_KEPT ? free : undefined;
};

export interface DatabaseSize {
  sizeBytes: number;
  reclaimableBytes?: number;
}

/** The size on disk of a database, its write-ahead log included; undefined for one in memory. */
export async function databaseSize(dataSource: DataSource): Promise<DatabaseSize | undefined> {
  if (dataSource.options.type === 'postgres') {
    const [row] = await dataSource.query<Array<{ size: string }>>(
      'SELECT pg_database_size(current_database()) AS size',
    );
    return { sizeBytes: Number(row.size) };
  }
  const db = sharedConnection(dataSource);
  if (db.memory) return undefined;
  // SQLite keeps the log beside the file itself, also behind a symbolic link.
  const path = await realpath(db.name);
  const [file, log] = await Promise.all([stat(path), stat(`${path}-wal`).catch(() => undefined)]);
  // A read of a file a restore is writing could wait for the restore, on the event loop.
  const reclaimableBytes = sharedConnectionIsHeld(dataSource) ? undefined : stuckBytes(db);
  return { sizeBytes: file.size + (log?.size ?? 0), ...(reclaimableBytes ? { reclaimableBytes } : {}) };
}

/**
 * Give the free pages of a SQLite file back to the disk once they hold more than FREE_BYTES_KEPT. The statements move
 * pages from the end of the file into free ones, on the event loop, a few milliseconds at a time. Worker threads copy the
 * log back, whose syncs would hold the loop for as long as the disk takes, and read the list of free pages first.
 * `locked` says that another process ended it, and the next run goes on.
 */
export async function giveBackFreeSpace(
  dataSource: DataSource,
  stopped: () => boolean,
): Promise<{ bytes: number; locked: boolean }> {
  // A statement inside somebody else's transaction would be theirs to roll back, and a restore holds the connection.
  const ready = async (): Promise<boolean> => (await awaitNoOpenTransaction(dataSource)) && !stopped();
  let bytes = 0;
  let locked = false;
  if (!(await ready())) return { bytes, locked };
  const db = sharedConnection(dataSource);
  const free = withoutWaiting(db, () => (read(db, 'auto_vacuum') === INCREMENTAL ? freeBytes(db) : 0)) ?? 0;
  if (free <= FREE_BYTES_KEPT) return { bytes, locked };

  const wal = db.pragma('journal_mode', { simple: true }) === 'wal';
  const statement = `PRAGMA incremental_vacuum(${wal ? STATEMENT_PAGES.wal : STATEMENT_PAGES.journal})`;
  let listCached = !wal;
  let copied = false;
  while (await ready()) {
    if ((withoutWaiting(db, () => logPages(db)) ?? 0) >= LOG_PAGES) {
      if (copied) {
        // The log is still in use, and every page moved would only make it longer. A search is over soon, an export can
        // take an hour, and a busy gateway has its next commit copy what little is left.
        await pause(HELD_PAUSE_MS, undefined, { ref: false });
        listCached = false;
      } else await checkpointOffThread(db.name);
      copied = !copied;
      continue;
    }
    copied = false;
    if (!listCached) {
      await checkFreeList(dataSource);
      listCached = true;
      continue;
    }
    const started = performance.now();
    let given = 0;
    const unlocked = withoutWaiting(db, () => {
      const before = freeBytes(db);
      do {
        db.exec(statement);
        given = before - freeBytes(db);
      } while (given < before && performance.now() - started < TURN_MS && logPages(db) < LOG_PAGES);
      return true;
    });
    bytes += given;
    locked = !unlocked;
    if (locked || given <= 0) break;
    await pause(Math.max(PAUSE_MIN_MS, performance.now() - started));
  }
  // The file ends where the log says only once that is copied back too.
  if (wal && !stopped()) await checkpointOffThread(db.name);
  return { bytes, locked };
}

/**
 * The next statement may read the whole list of free pages, which takes a cold disk seconds for a long one, on the event
 * loop. SQLite's check of the list reads it before that on a reader thread, and a damaged list, by which a page in use
 * would be overwritten, is left alone.
 */
async function checkFreeList(dataSource: DataSource): Promise<void> {
  const check = `PRAGMA quick_check('sqlite_schema')`;
  const [list] = await queryOffThread<{ quick_check: string }>(dataSource, check, [], 'stats');
  if (list.quick_check !== 'ok') throw new Error(`Its list of free pages is damaged: ${list.quick_check}`);
}

/**
 * Returns the space of deleted rows to the disk, whatever deleted them: retention, a removed session, a restore. SQLite
 * itself only reuses it. PostgreSQL is left to its own autovacuum.
 */
@Injectable()
export class DatabaseSpaceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('DatabaseSpaceService');
  private readonly told = new Set<DataSource>();
  private readonly running = new Set<DataSource>();
  private timer?: ReturnType<typeof setInterval>;
  private destroyed = false;
  private readonly stopped = (): boolean => this.destroyed || this.shutdown?.isShuttingDown() === true;

  constructor(
    @InjectDataSource('data') private readonly dataDataSource: DataSource,
    @InjectDataSource('main') private readonly mainDataSource: DataSource,
    @Optional() private readonly shutdown?: ShutdownService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.run(), GIVE_BACK_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    clearInterval(this.timer);
  }

  /** A pass over each database, on its own: one can wait for a reader of its file for as long as that reads. */
  async run(): Promise<void> {
    await Promise.all([this.dataDataSource, this.mainDataSource].map(dataSource => this.pass(dataSource)));
  }

  private async pass(dataSource: DataSource): Promise<void> {
    if (dataSource.options.type !== 'better-sqlite3' || this.running.has(dataSource)) return;
    this.running.add(dataSource);
    const file = String(dataSource.options.database);
    try {
      await this.giveBack(dataSource, file);
    } catch (error) {
      // A stop ends the reader threads, also in the middle of a check.
      if (!this.stopped()) this.logger.warn(`Could not give the free space in ${file} back`, { error: String(error) });
    } finally {
      this.running.delete(dataSource);
    }
  }

  private async giveBack(dataSource: DataSource, file: string): Promise<void> {
    const { bytes, locked } = await giveBackFreeSpace(dataSource, this.stopped);
    if (bytes > 0) this.logger.log(`Gave ${Math.round(bytes / MIB)} MB of free space in ${file} back to the disk`);
    if (locked) this.logger.log(`Another process locks ${file}, which keeps its free space until the next pass`);
    if (this.stopped() || this.told.has(dataSource)) return;
    const reclaimable = (await databaseSize(dataSource))?.reclaimableBytes;
    if (!reclaimable) return;
    this.told.add(dataSource);
    this.logger.log(
      `${file} keeps ${Math.round(reclaimable / MIB)} MB of free space for new rows; ` +
        'SQLITE_COMPACT_ON_START=true gives it back to the disk at the next start',
    );
  }
}
