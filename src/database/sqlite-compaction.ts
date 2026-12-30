import { existsSync, realpathSync, statfsSync } from 'fs';
import { dirname, resolve } from 'path';
import { createLogger } from '../common/services/logger.service';

const logger = createLogger('SqliteCompaction');

/** The folder SQLite writes to beside a database: that of the file itself, also behind a symbolic link. */
export const folderOf = (file: string): string => dirname(existsSync(file) ? realpathSync(file) : resolve(file));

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
    const directory = folderOf(file);
    // The rows are written twice, to a temporary file and to the journal, plus a tenth left for everybody else.
    const needed = used * 2.2;
    const { bavail, bsize } = statfsSync(directory);
    if (bavail * bsize < needed) {
      logger.warn(
        `Not compacting ${file}: that takes ${megabytes(needed)} of free space in ${directory}, which has ` +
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
