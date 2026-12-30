import { realpath, stat } from 'fs/promises';
import { setTimeout as pause } from 'timers/promises';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { awaitNoOpenTransaction, sharedConnectionIsHeld } from '../../common/utils/shared-connection';
import { warmOffThread } from '../../database/off-thread-reads';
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

/** How often, and after what pause, a checkpoint is made again that a reader kept from copying the whole log. */
const HELD_ATTEMPTS = 10;
const HELD_PAUSE_MS = 200;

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
 * pages from the end of the file into free ones, on the event loop, a few milliseconds at a time. The log is copied back
 * on a worker thread: its syncs would hold the loop for as long as the disk takes. `held` says that a reader or a lock of
 * somebody else ended it, and the next run goes on.
 */
export async function giveBackFreeSpace(
  dataSource: DataSource,
  stopped: () => boolean,
): Promise<{ bytes: number; held: boolean }> {
  // A statement inside somebody else's transaction would be theirs to roll back, and a restore holds the connection.
  const ready = async (): Promise<boolean> => (await awaitNoOpenTransaction(dataSource)) && !stopped();
  let bytes = 0;
  if (!(await ready())) return { bytes, held: false };
  const db = sharedConnection(dataSource);
  const free = withoutWaiting(db, () => (read(db, 'auto_vacuum') === INCREMENTAL ? freeBytes(db) : 0));
  if (free === undefined) return { bytes, held: true };
  if (free <= FREE_BYTES_KEPT) return { bytes, held: false };

  const wal = db.pragma('journal_mode', { simple: true }) === 'wal';
  const statement = `PRAGMA incremental_vacuum(${wal ? STATEMENT_PAGES.wal : STATEMENT_PAGES.journal})`;
  const autocheckpoint = read(db, 'wal_autocheckpoint');
  let uncopied = wal ? CHECKPOINT_BYTES : 0;
  let attempts = 0;
  // The first statement reads the list of free pages, which takes a cold disk seconds for a long one. This check reads
  // the same list, on a thread of its own.
  await warmOffThread(dataSource, `PRAGMA quick_check('sqlite_schema')`);
  db.pragma(`wal_autocheckpoint = ${AUTOCHECKPOINT_PAGES}`);
  try {
    while (await ready()) {
      if (uncopied >= CHECKPOINT_BYTES) {
        // While a reader needs the log it cannot start over, and every page moved would only make it longer. A search
        // is over soon, an export is not.
        if (await checkpointOffThread(db.name)) uncopied = attempts = 0;
        else if (++attempts === HELD_ATTEMPTS) return { bytes, held: true };
        else await pause(HELD_PAUSE_MS);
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
      if (!unlocked) return { bytes, held: true };
      if (given <= 0) break;
      await pause(Math.max(PAUSE_MIN_MS, performance.now() - started));
    }
    // The file ends where the log says only once that is copied back too.
    if (uncopied > 0 && !stopped()) await checkpointOffThread(db.name);
    return { bytes, held: false };
  } finally {
    if (db.open) db.pragma(`wal_autocheckpoint = ${autocheckpoint}`);
  }
}

/**
 * Returns the space of deleted rows to the disk, whatever deleted them: retention, a removed session, a restore. SQLite
 * itself only reuses it. PostgreSQL is left to its own autovacuum.
 */
@Injectable()
export class DatabaseSpaceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('DatabaseSpaceService');
  private readonly told = new Set<DataSource>();
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(
    @InjectDataSource('data') private readonly dataDataSource: DataSource,
    @InjectDataSource('main') private readonly mainDataSource: DataSource,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.run(), GIVE_BACK_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** One pass over both databases. */
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    for (const dataSource of [this.dataDataSource, this.mainDataSource]) {
      if (dataSource.options.type !== 'better-sqlite3') continue;
      await this.giveBack(dataSource, String(dataSource.options.database)).catch((error: unknown) =>
        this.logger.warn('Could not give free database space back to the disk', { error: String(error) }),
      );
    }
    this.running = false;
  }

  private async giveBack(dataSource: DataSource, file: string): Promise<void> {
    const { bytes, held } = await giveBackFreeSpace(dataSource, () => this.stopped);
    if (bytes > 0) this.logger.log(`Gave ${Math.round(bytes / MIB)} MB of free space in ${file} back to the disk`);
    if (held) this.logger.log(`Another reader or a lock keeps free space in ${file} for now; the next pass goes on`);
    if (this.stopped || this.told.has(dataSource)) return;
    const reclaimable = (await databaseSize(dataSource))?.reclaimableBytes;
    if (!reclaimable) return;
    this.told.add(dataSource);
    this.logger.log(
      `${file} keeps ${Math.round(reclaimable / MIB)} MB of free space for new rows; ` +
        'SQLITE_COMPACT_ON_START=true gives it back to the disk at the next start',
    );
  }
}
