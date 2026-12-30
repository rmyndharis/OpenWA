import { chmodSync, existsSync } from 'fs';
import { BeforeApplicationShutdown, Injectable, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { createLogger } from '../common/services/logger.service';
import { SQLITE_READER_CLOSE_WAIT_MS } from '../common/services/shutdown-budget';
import { ShutdownService } from '../common/services/shutdown.service';
import { closeOffThreadReads, stopReadingAhead } from './off-thread-reads';
import { checkpointSettled } from './sqlite-checkpoint';

/** Whether `work` settles within `ms`; the timer holds no process open. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>(resolve => {
        timer = setTimeout(resolve, ms, false);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// better-sqlite3 creates its database files with 0666 & umask (0644 under the usual 022), so the
// SQLite files end up group/world-readable while every sibling secret in data/ was tightened to
// 0600/0700. That matters because these files ARE secret stores: openwa.sqlite holds the webhook
// and plugin-instance HMAC secrets and session proxy URLs in plaintext. The container deployment is
// insulated (named volume, non-root user), but bare-metal and bind-mount hosts get world-readable
// secrets. Tighten on every boot, the same re-tighten-on-start posture the credential dirs use, so
// a file recreated by a restore or a copy also converges back.
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

/**
 * chmod each database file (plus its WAL/rollback sidecars) to owner-only, best-effort: a failure is
 * logged and skipped, never allowed to fail the boot. Returns the paths actually tightened.
 */
export function tightenSqliteFilePermissions(paths: string[], warn: (message: string) => void): string[] {
  const tightened: string[] = [];
  for (const path of paths) {
    for (const candidate of [path, ...SIDECAR_SUFFIXES.map(suffix => `${path}${suffix}`)]) {
      if (!existsSync(candidate)) continue;
      try {
        chmodSync(candidate, 0o600);
        tightened.push(candidate);
      } catch (error) {
        warn(
          `Could not tighten ${candidate} to owner-only permissions: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return tightened;
}

/**
 * Applies the tightening to whichever bundled SQLite databases are active once every DataSource
 * has initialized. The DataSources initialize eagerly inside their provider factories (before any
 * lifecycle hook runs), and Nest runs every onModuleInit before any onApplicationBootstrap, so any
 * SQLite files exist by the time this hook fires. Both the main and data connections mirror their
 * app.module factory branches (skipping PostgreSQL when MAIN_DATABASE_TYPE=postgres or
 * DATABASE_TYPE=postgres; env.validation confines each to sqlite or postgres).
 */
@Injectable()
export class SqlitePermissionsBoot implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = createLogger('SqlitePermissions');

  constructor(
    private readonly config: ConfigService,
    @Optional() @InjectDataSource('main') private readonly mainDataSource?: DataSource,
    @Optional() @InjectDataSource('data') private readonly dataDataSource?: DataSource,
    @Optional() shutdown?: ShutdownService,
  ) {
    shutdown?.onShutdown(() => {
      for (const ds of [mainDataSource, dataDataSource]) if (ds) stopReadingAhead(ds);
    });
  }

  onApplicationBootstrap(): void {
    const paths: string[] = [];
    if (this.config.get<string>('database.type', 'sqlite') !== 'postgres') {
      paths.push(this.config.get<string>('database.database', './data/main.sqlite'));
    }
    if (this.config.get<string>('dataDatabase.type', 'sqlite') !== 'postgres') {
      paths.push(this.config.get<string>('dataDatabase.database', './data/openwa.sqlite'));
    }
    tightenSqliteFilePermissions(paths, message => this.logger.warn(message));
  }

  /**
   * Flushes and truncates SQLite WAL files during clean shutdown.
   * Runs after all `onModuleDestroy` writers have finished and before `TypeOrmCoreModule.onApplicationShutdown`
   * closes the DataSources, leaving a self-contained database file for offline copies and backups.
   */
  async beforeApplicationShutdown(): Promise<void> {
    // A reader thread in the middle of a read would hold the truncation back, and keeps the sidecars of its file. It
    // ends only once its statement has, which nothing cuts short: one still reading past the cap is left to the exit.
    // So would a checkpoint on a worker thread, which DatabaseSpaceService leaves behind when it stops.
    const reading = new Set<DataSource>();
    await Promise.all(
      [this.mainDataSource, this.dataDataSource].map(async ds => {
        const threads = ds && Promise.all([closeOffThreadReads(ds), checkpointSettled(String(ds.options?.database))]);
        if (threads && !(await settlesWithin(threads, SQLITE_READER_CLOSE_WAIT_MS))) reading.add(ds);
      }),
    );
    if (this.config.get<string>('database.journalMode', 'WAL') !== 'WAL') return;

    const connections: Array<[string, DataSource | undefined]> = [
      ['main', this.mainDataSource],
      ['data', this.dataDataSource],
    ];
    for (const [label, ds] of connections) {
      if (!ds || !ds.isInitialized) continue;
      if (ds.options.type !== 'better-sqlite3') continue;
      if (String(ds.options.database ?? '').trim() === ':memory:') continue;
      if (reading.has(ds)) {
        this.logger.warn(
          `SQLite WAL checkpoint on shutdown skipped for ${label} connection: a worker thread is still reading the ` +
            'file or copying its WAL, and SQLite copies the rest into the database file at its next open',
        );
        continue;
      }
      try {
        const result = await ds.query<Array<{ busy?: number; log?: number; checkpointed?: number }> | undefined>(
          'PRAGMA wal_checkpoint(TRUNCATE)',
        );
        const row = Array.isArray(result) ? result[0] : undefined;
        if (row) {
          const busy = typeof row.busy === 'number' ? row.busy : 0;
          const log = typeof row.log === 'number' ? row.log : 0;
          const checkpointed = typeof row.checkpointed === 'number' ? row.checkpointed : 0;
          if (busy !== 0 || checkpointed < log) {
            this.logger.warn(
              `SQLite WAL checkpoint on shutdown was incomplete for ${label} connection ` +
                `(busy=${busy}, checkpointed=${checkpointed}, log=${log})`,
            );
          }
        }
      } catch (error) {
        this.logger.warn(
          `Could not checkpoint SQLite WAL for ${label} connection on shutdown: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
