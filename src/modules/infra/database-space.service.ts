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

/** How much is given back between two checkpoints, and how long the log may get before a commit makes one itself. */
const CHECKPOINT_BYTES = 16 * MIB;
const AUTOCHECKPOINT_PAGES = 16_384;

/** How long to wait before a checkpoint is made again that a reader kept from copying the whole log. */
const HELD_PAUSE_MS = 2_000;

type Handle = ReturnType<typeof sharedConnection>;

const read = (db: Handle, name: string): number => Number(db.pragma(name, { simple: true }));

const freeBytes = (db: Handle): number => read(db, 'freelist_count') * read(db, 'page_size');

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
  const autocheckpoint = read(db, 'wal_autocheckpoint');
  let uncopied = wal ? CHECKPOINT_BYTES : 0;
  // While a reader needs the log it cannot start over, and every page moved would only make it longer. A search is over
  // soon, an export can take an hour. To leave the log then would leave the copy to a commit, on the event loop.
  const copyLog = async (): Promise<boolean> => {
    while (!stopped()) {
      if (await checkpointOffThread(db.name)) {
        uncopied = 0;
        return true;
      }
      await pause(HELD_PAUSE_MS, undefined, { ref: false });
    }
    return false;
  };
  db.pragma(`wal_autocheckpoint = ${AUTOCHECKPOINT_PAGES}`);
  try {
    while (await ready()) {
      if (uncopied >= CHECKPOINT_BYTES) {
        if (await copyLog()) await checkFreeList(dataSource);
        continue;
      }
      const started = performance.now();
      let given = 0;
      const unlocked = withoutWaiting(db, () => {
        const before = freeBytes(db);
        for (let left = before; left > 0 && performance.now() - started < TURN_MS; given = before - left) {
          db.exec(statement);
          left = freeBytes(db);
        }
        return true;
      });
      bytes += given;
      if (wal) uncopied += given;
      locked = !unlocked;
      if (locked || given <= 0) break;
      await pause(Math.max(PAUSE_MIN_MS, performance.now() - started));
    }
    // The file ends where the log says only once that is copied back too.
    if (uncopied > 0) await copyLog();
    return { bytes, locked };
  } finally {
    if (db.open) db.pragma(`wal_autocheckpoint = ${autocheckpoint}`);
  }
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
