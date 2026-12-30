import { realpathSync, statfsSync, statSync } from 'fs';
import { dirname, resolve } from 'path';
import { createLogger } from '../common/services/logger.service';

const logger = createLogger('SqliteCompaction');

/** The folder SQLite writes to beside a database: that of the file itself, also behind a symbolic link. */
export function folderOf(file: string): string {
  try {
    // As the system follows the path: realpathSync itself takes a `link/..` out of it before it looks.
    return dirname(realpathSync.native(file));
  } catch {
    return dirname(resolve(file));
  }
}

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * SQLITE_COMPACT_ON_START: rewrite a file an older release made without its free pages, in the mode new files have
 * (see createSqlitePrepareDatabase). It gives its free space back by itself afterwards, so the next start finds
 * nothing to do. Rows keep their rowid, which the full-text index names them by: every table here has a key.
 *
 * When it fails, SQLite rolls the rewrite back and the gateway starts on the file as it was.
 */
export function compactSqliteFile(
  db: { pragma(source: string, options?: { simple?: boolean }): unknown; exec(source: string): unknown },
  file: string,
): void {
  const read = (name: string): number => Number(db.pragma(name, { simple: true }));
  try {
    if (read('auto_vacuum') !== 0) return;
    // A start that was killed in the middle leaves its rewrite in the log, which would count as used space below.
    db.pragma('wal_checkpoint(TRUNCATE)');
    const pageSize = read('page_size');
    const size = read('page_count') * pageSize;
    const used = size - read('freelist_count') * pageSize;
    // The rows are written twice, to the journal beside the file and to a temporary file, plus a tenth for everybody else.
    const beside = folderOf(file);
    const folders = [beside, process.env.SQLITE_TMPDIR || process.env.TMPDIR || beside];
    for (const folder of folders) {
      const { dev } = statSync(folder);
      const needed = used * 1.1 * folders.filter(other => statSync(other).dev === dev).length;
      const { bavail, bsize } = statfsSync(folder);
      if (bavail * bsize >= needed) continue;
      logger.warn(
        `Not compacting ${file}: that takes ${megabytes(needed)} of free space in ${folder}, which has ` +
          `${megabytes(bavail * bsize)}. Starting with the file as it is`,
      );
      return;
    }
    logger.log(
      `Compacting ${file} (${megabytes(size)}, ${megabytes(size - used)} of it free); this start takes longer`,
    );
    const started = Date.now();
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    // The log holds the whole file once more until it is copied back, which another process that reads it can prevent.
    const [{ busy }] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    const seconds = Math.round((Date.now() - started) / 1000);
    const result = `Compacted ${file} to ${megabytes(read('page_count') * pageSize)} in ${seconds} s`;
    logger.log(busy ? `${result}; the disk gets the space once another process stops reading the file` : result);
  } catch (error) {
    logger.error(`Could not compact ${file}; starting with the file as it was`, String(error));
  }
}
