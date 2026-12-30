import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, symlinkSync, writeSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as pause } from 'timers/promises';
import { DataSource } from 'typeorm';
import { LoggerService } from '../../common/services/logger.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { holdSharedConnection } from '../../common/utils/shared-connection';
import * as offThreadReads from '../../database/off-thread-reads';
import * as sqliteCheckpoint from '../../database/sqlite-checkpoint';
import { createSqlitePrepareDatabase, type SqliteJournalMode } from '../../database/sqlite-pragmas';
import { databaseSize, DatabaseSpaceService, giveBackFreeSpace } from './database-space.service';
import { sharedConnection } from './export-snapshot';

const MIB = 1024 * 1024;
const running = (): boolean => false;

describe('free space of a SQLite database', () => {
  // Each test writes a file larger than the free space that is left alone.
  jest.setTimeout(60_000);
  let dir: string;
  let file: string;
  let open: DataSource[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'owa-database-space-'));
    file = join(dir, 'openwa.sqlite');
    open = [];
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    for (const ds of open) if (ds.isInitialized) await ds.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  const connect = async (
    madeBy: 'this release' | 'an older release' = 'this release',
    journalMode?: SqliteJournalMode,
  ): Promise<DataSource> => {
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: file,
      ...(madeBy === 'this release'
        ? { prepareDatabase: createSqlitePrepareDatabase(file, journalMode) }
        : { enableWAL: true }),
    }).initialize();
    open.push(ds);
    return ds;
  };
  const add = (ds: DataSource, megabytes: number, content = 'zeroblob'): Promise<unknown> =>
    ds.query(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${megabytes})
       INSERT INTO media (data) SELECT ${content}(${MIB}) FROM n`,
    );
  /** A file with `megabytes` of free space in front of the rows that stay, a megabyte each. */
  const withFreeSpace = async (
    megabytes: number,
    madeBy?: Parameters<typeof connect>[0],
    journalMode?: SqliteJournalMode,
    stay = 2,
  ): Promise<{ ds: DataSource; kept: unknown[] }> => {
    const ds = await connect(madeBy, journalMode);
    await ds.query('CREATE TABLE media (id INTEGER PRIMARY KEY, data BLOB)');
    await add(ds, megabytes);
    await add(ds, stay, 'randomblob');
    await ds.query(`DELETE FROM media WHERE id <= ${megabytes}`);
    await ds.query('PRAGMA wal_checkpoint(TRUNCATE)');
    return { ds, kept: await ds.query<unknown[]>('SELECT id, hex(data) AS data FROM media ORDER BY id') };
  };
  /** A connection of somebody else to the same file, as another process has one. */
  const another = (ds: DataSource): { exec(sql: string): unknown; close(): void } =>
    new (
      sharedConnection(ds) as unknown as { constructor: new (path: string) => ReturnType<typeof another> }
    ).constructor(file);
  const pragma = (ds: DataSource, name: string): unknown => sharedConnection(ds).pragma(name, { simple: true });
  const freePages = (ds: DataSource): number => Number(pragma(ds, 'freelist_count'));
  const logPages = (ds: DataSource): number =>
    (sharedConnection(ds).pragma('wal_checkpoint(NOOP)') as Array<{ log: number }>)[0].log;

  it.each([
    ['WAL', 8],
    ['DELETE', 64],
  ] as const)('goes back to the disk a few pages at a time, and every row stays (%s)', async (mode, pages) => {
    const { ds, kept } = await withFreeSpace(80, 'this release', mode);
    const before = statSync(file).size;
    // Nothing to compact: it goes back by itself.
    expect(await databaseSize(ds)).toEqual({ sizeBytes: before });
    const statements = jest.spyOn(sharedConnection(ds), 'exec');
    let turns = 0;
    const turn = setInterval(() => turns++, 1);

    const { bytes: given } = await giveBackFreeSpace(ds, running);
    clearInterval(turn);

    expect(given).toBeGreaterThan(79 * MIB);
    expect(freePages(ds)).toBe(0);
    expect(before - statSync(file).size).toBeGreaterThan(79 * MIB);
    expect(await ds.query('SELECT id, hex(data) AS data FROM media ORDER BY id')).toEqual(kept);
    expect(await ds.query('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(new Set(statements.mock.calls.map(([sql]) => sql))).toEqual(
      new Set([`PRAGMA incremental_vacuum(${pages})`]),
    );
    // The event loop had its turn between the statements.
    expect(turns).toBeGreaterThanOrEqual(5);
  });

  it('holds the event loop for one statement of a slow disk, and leaves it alone for as long', async () => {
    const { ds } = await withFreeSpace(80);
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    const at: number[] = [];
    jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      at.push(performance.now());
      const until = performance.now() + 40;
      exec(sql);
      while (performance.now() < until);
      at.push(performance.now());
      return db;
    });

    await giveBackFreeSpace(ds, () => at.length === 6);

    expect(at).toHaveLength(6);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(39);
    expect(at[4] - at[3]).toBeGreaterThanOrEqual(39);
  });

  it('has the log copied back on a worker thread before a commit does it on the event loop', async () => {
    const { ds } = await withFreeSpace(80, 'this release', 'WAL', 10);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    let longest = 0;
    jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      exec(sql);
      longest = Math.max(longest, logPages(ds));
      return db;
    });
    expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);

    await giveBackFreeSpace(ds, running);

    expect(longest).toBeGreaterThan(500);
    expect(longest).toBeLessThan(1000);
    expect(checkpoint.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);
  });

  it('has the list of free pages read before a statement needs it, on a thread no receipt or edit waits for', async () => {
    const { ds } = await withFreeSpace(80);
    const order: string[] = [];
    const ask = offThreadReads.queryOffThread;
    jest.spyOn(offThreadReads, 'queryOffThread').mockImplementation(async (source, sql, params, lane) => {
      const answer = await ask(source, sql, params, lane);
      order.push(`${lane}: ${sql}`);
      return answer;
    });
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      order.push(sql);
      return exec(sql);
    });

    await giveBackFreeSpace(ds, running);

    expect(order[0]).toBe("stats: PRAGMA quick_check('sqlite_schema')");
    expect(order[1]).toBe('PRAGMA incremental_vacuum(8)');
  });

  it('stays in a file whose list of free pages names a page in use, which would be overwritten', async () => {
    const { ds: sound } = await withFreeSpace(80);
    const [{ rootpage }] = await sound.query<Array<{ rootpage: number }>>(
      "SELECT rootpage FROM sqlite_master WHERE name = 'media'",
    );
    await sound.destroy();
    const fd = openSync(file, 'r+');
    const number = Buffer.alloc(4);
    readSync(fd, number, 0, 4, 32);
    const firstOfTheList = (number.readUInt32BE() - 1) * 4096;
    number.writeUInt32BE(rootpage);
    writeSync(fd, number, 0, 4, firstOfTheList + 8);
    closeSync(fd);

    const ds = await connect();
    const steps = jest.spyOn(sharedConnection(ds), 'exec');
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    await new DatabaseSpaceService(ds, ds).run();
    expect(steps).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      [
        expect.stringMatching(/^Could not give the free space in .*openwa\.sqlite back$/),
        { error: expect.stringContaining('list of free pages is damaged') as string },
      ],
    ]);
    expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);
  });

  it.each([
    ['a reader, without a write-ahead log', 'DELETE', 'BEGIN; SELECT COUNT(*) FROM media', true],
    ['a writer', 'WAL', 'BEGIN IMMEDIATE', true],
    // What it keeps from being read is not known to be there.
    ['a lock on the whole file', 'DELETE', 'BEGIN EXCLUSIVE', false],
  ] as const)('does not hold the event loop for %s in another process', async (_who, mode, lock, locked) => {
    const { ds } = await withFreeSpace(80, 'this release', mode);
    const log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    pragma(ds, 'busy_timeout = 20000');
    const other = another(ds);
    try {
      other.exec(lock);
      const started = performance.now();
      expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, locked });
      // Without a log there is none to copy, and the worker would wait for the lock.
      if (mode === 'DELETE') expect(checkpoint).not.toHaveBeenCalled();
      await new DatabaseSpaceService(ds, ds).run();
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(log.mock.calls.map(([message]) => String(message))).toEqual(
        locked ? [expect.stringMatching(/^Another process locks .*openwa\.sqlite, which keeps its free space/)] : [],
      );
      expect(pragma(ds, 'busy_timeout')).toBe(20_000);

      other.exec('COMMIT');
      expect((await giveBackFreeSpace(ds, running)).bytes).toBeGreaterThan(79 * MIB);
    } finally {
      other.close();
    }
  });

  it('is tried again by the next run after a statement that failed or freed nothing', async () => {
    const { ds } = await withFreeSpace(80);
    const steps = jest.spyOn(sharedConnection(ds), 'exec');
    steps.mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    await expect(giveBackFreeSpace(ds, running)).rejects.toThrow('disk I/O error');
    expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);
    steps.mockImplementation(() => undefined);
    expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, locked: false });
    steps.mockRestore();
    expect((await giveBackFreeSpace(ds, running)).bytes).toBeGreaterThan(79 * MIB);
  });

  it.each(['this release', 'an older release'] as const)(
    'stays in the file for its next rows while there is little of it (made by %s)',
    async madeBy => {
      const { ds } = await withFreeSpace(60, madeBy);
      const free = freePages(ds);
      expect(free).toBeGreaterThan(0);
      expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, locked: false });
      expect(freePages(ds)).toBe(free);
      expect(await databaseSize(ds)).not.toHaveProperty('reclaimableBytes');
    },
  );

  it('stays in a file an older release made, which says so and what gives it back', async () => {
    const { ds } = await withFreeSpace(80, 'an older release');
    const free = freePages(ds);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, locked: false });
    expect(freePages(ds)).toBe(free);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await databaseSize(ds)).toEqual({ sizeBytes: expect.any(Number) as number, reclaimableBytes: free * 4096 });

    const log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const service = new DatabaseSpaceService(ds, ds);
    await service.run();
    await service.run();
    const ended = new DatabaseSpaceService(ds, ds);
    ended.onModuleDestroy();
    await ended.run();
    expect(log.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringMatching(/openwa\.sqlite keeps 80 MB of free space .*SQLITE_COMPACT_ON_START=true/),
    ]);
  });

  it('is left out of the size, and holds nothing up, while another process locks the file', async () => {
    const { ds } = await withFreeSpace(80, 'an older release');
    await ds.query('PRAGMA journal_mode = DELETE');
    pragma(ds, 'busy_timeout = 20000');
    const other = another(ds);
    try {
      other.exec('BEGIN EXCLUSIVE');
      const started = performance.now();
      expect(await databaseSize(ds)).toEqual({ sizeBytes: statSync(file).size });
      expect(performance.now() - started).toBeLessThan(10_000);
      other.exec('COMMIT');
      expect(await databaseSize(ds)).toHaveProperty('reclaimableBytes');
    } finally {
      other.close();
    }
  });

  it('waits for a transaction of somebody else to end', async () => {
    const { ds } = await withFreeSpace(80);
    const steps = jest.spyOn(sharedConnection(ds), 'exec');
    const runner = ds.createQueryRunner();
    await runner.startTransaction();
    await runner.query('INSERT INTO media (data) VALUES (zeroblob(10))');
    const giving = giveBackFreeSpace(ds, running);
    await pause(60);
    expect(steps).not.toHaveBeenCalled();
    await runner.rollbackTransaction();
    expect((await giving).bytes).toBeGreaterThan(79 * MIB);
  });

  it('waits while a restore holds the database, and the size is still answered meanwhile', async () => {
    const { ds } = await withFreeSpace(80);
    const steps = jest.spyOn(sharedConnection(ds), 'exec');
    const hold = await holdSharedConnection(ds);
    const giving = giveBackFreeSpace(ds, running);
    await pause(60);
    expect(steps).not.toHaveBeenCalled();
    const pragma = jest.spyOn(sharedConnection(ds), 'pragma');
    expect((await databaseSize(ds))?.sizeBytes).toBeGreaterThan(80 * MIB);
    expect(pragma).not.toHaveBeenCalled();
    hold?.release();
    expect((await giving).bytes).toBeGreaterThan(79 * MIB);
  });

  it('waits for a reader that needs the write-ahead log, and leaves no more of it than any commit copies', async () => {
    const { ds } = await withFreeSpace(80);
    const reader = another(ds);
    const statements = jest.spyOn(sharedConnection(ds), 'exec');
    const check = jest.spyOn(offThreadReads, 'queryOffThread');
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    try {
      // As an export does for as long as its download runs.
      reader.exec('BEGIN; SELECT COUNT(*) FROM media');
      const giving = giveBackFreeSpace(ds, running);
      while (checkpoint.mock.calls.length === 0) await pause(20);
      await pause(500);
      const { length: made } = statements.mock.calls;
      expect(logPages(ds)).toBeLessThan(1000);
      expect(freePages(ds)).toBeGreaterThan((75 * MIB) / 4096);
      await pause(500);
      expect(statements).toHaveBeenCalledTimes(made);
      expect(checkpoint).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledTimes(1);

      reader.exec('COMMIT');
      expect((await giving).bytes).toBeGreaterThan(79 * MIB);
      // The list of free pages may not be cached any more after an hour.
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      reader.close();
    }
  });

  it.each([
    ['a commit of the gateway comes during the copy', false],
    ['a reader still needs a log that is copied already', true],
  ])('writes nothing while the log cannot start over, as when %s', async (_why, reads) => {
    const { ds } = await withFreeSpace(80, 'this release', 'WAL', 10);
    const reader = another(ds);
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    let longest = 0;
    const statements = jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      exec(sql);
      longest = Math.max(longest, logPages(ds));
      return db;
    });
    const copy = sqliteCheckpoint.checkpointOffThread;
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread').mockImplementationOnce(async path => {
      // It keeps the commit from starting the log over, as the copy itself does until it is done.
      reader.exec('BEGIN; SELECT COUNT(*) FROM media');
      const whole = await copy(path);
      if (!reads) {
        await ds.query('UPDATE media SET data = zeroblob(10) WHERE id = 81');
        reader.exec('COMMIT');
      }
      return whole;
    });
    try {
      const giving = giveBackFreeSpace(ds, running);
      while (checkpoint.mock.calls.length === 0) await pause(20);
      expect(await checkpoint.mock.results[0].value).toBe(true);
      const { length: made } = statements.mock.calls;
      await pause(500);
      expect(statements).toHaveBeenCalledTimes(made);
      if (reads) reader.exec('COMMIT');
      expect((await giving).bytes).toBeGreaterThan(79 * MIB);
      expect(longest).toBeLessThan(1000);
    } finally {
      reader.close();
    }
  });

  it('does not take a log it may not look at for one that is copied already', async () => {
    const { ds } = await withFreeSpace(80);
    const db = sharedConnection(ds);
    const pragma = db.pragma.bind(db);
    const looks: string[] = [];
    jest.spyOn(db, 'pragma').mockImplementation((source: string, options?: { simple: true }) => {
      if (source.startsWith('wal_checkpoint')) looks.push(source);
      // As another process that writes at that moment has SQLite answer.
      return looks.length === 1 && source === looks[0]
        ? [{ busy: 1, log: -1, checkpointed: -1 }]
        : pragma(source, options);
    });
    expect((await giveBackFreeSpace(ds, running)).bytes).toBeGreaterThan(79 * MIB);
    // RESTART would copy all of it, on the event loop.
    expect(looks.slice(0, 2)).toEqual(['wal_checkpoint(NOOP)', 'wal_checkpoint(NOOP)']);
  });

  it('gives something back in every turn, also where the time of one is up before its first statement', async () => {
    const { ds } = await withFreeSpace(80);
    const now = performance.now.bind(performance);
    // As on a computer with too much to do: a minute goes by between two lines.
    jest
      .spyOn(performance, 'now')
      .mockImplementationOnce(now)
      .mockImplementationOnce(() => now() + 60_000);
    expect((await giveBackFreeSpace(ds, running)).bytes).toBeGreaterThan(79 * MIB);
  });

  it('copies back what it wrote also when another process ends it', async () => {
    const { ds } = await withFreeSpace(80);
    const other = another(ds);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    const statements = jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      exec(sql);
      if (statements.mock.calls.length === 1) other.exec('BEGIN IMMEDIATE');
      return db;
    });
    try {
      expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 8 * 4096, locked: true });
      expect(checkpoint).toHaveBeenCalledTimes(1);
      expect(await checkpoint.mock.results[0].value).toBe(true);
    } finally {
      other.close();
    }
  });

  it('leaves a connection alone that the shutdown closed meanwhile', async () => {
    const { ds } = await withFreeSpace(80);
    const statements = jest.spyOn(sharedConnection(ds), 'exec');
    let ended = false;
    const giving = giveBackFreeSpace(ds, () => ended);
    while (statements.mock.calls.length === 0) await pause(1);
    ended = true;
    await ds.destroy();
    expect((await giving).bytes).toBeGreaterThan(0);
  });

  it.each(['begins', 'reaches the destroy hooks'])('ends with the turn it is in when a stop %s', async stop => {
    const { ds } = await withFreeSpace(80);
    const log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    const shutdown = new ShutdownService();
    const service = new DatabaseSpaceService(ds, ds, shutdown);
    const steps = jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      if (stop === 'begins') shutdown.markShuttingDown();
      else service.onModuleDestroy();
      return exec(sql);
    });
    await service.run();
    expect(steps).toHaveBeenCalled();
    expect(freePages(ds)).toBeGreaterThan(0);
    expect(log.mock.calls.filter(([message]) => String(message).startsWith('Gave'))).toHaveLength(1);
    // The shutdown copies the rest of the log itself.
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('is looked at every fifteen minutes in both databases, one pass at a time', async () => {
    const { ds: data } = await withFreeSpace(80);
    file = join(dir, 'main.sqlite');
    const { ds: main } = await withFreeSpace(80);
    const log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const service = new DatabaseSpaceService(data, main);
    const run = jest.spyOn(service, 'run');
    jest.useFakeTimers({
      doNotFake: ['setTimeout', 'setImmediate', 'performance', 'Date', 'nextTick', 'queueMicrotask'],
    });
    service.onModuleInit();
    jest.advanceTimersByTime(15 * 60 * 1000 - 1);
    expect(run).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    // A pass that takes longer than the interval is not joined by a second one.
    await service.run();
    await run.mock.results[0].value;
    await add(data, 70);
    await data.query('DELETE FROM media WHERE id > 82');
    jest.advanceTimersByTime(15 * 60 * 1000);
    await run.mock.results[2].value;
    service.onModuleDestroy();
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(3);
    // The two databases do not wait for each other.
    expect(log.mock.calls.map(([message]) => String(message)).sort()).toEqual([
      expect.stringMatching(/^Gave 70 MB of free space in .*openwa\.sqlite back to the disk$/),
      expect.stringMatching(/^Gave 80 MB of free space in .*main\.sqlite back to the disk$/),
      expect.stringMatching(/^Gave 80 MB of free space in .*openwa\.sqlite back to the disk$/),
    ]);
  });

  it('goes on with the other database when one fails', async () => {
    const { ds: main } = await withFreeSpace(80);
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    const broken = { options: { type: 'better-sqlite3', database: 'x' }, driver: {} } as unknown as DataSource;
    await new DatabaseSpaceService(broken, main).run();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(freePages(main)).toBe(0);
  });

  it('goes on in one database while a reader holds up the other', async () => {
    const { ds: main } = await withFreeSpace(80);
    file = join(dir, 'data.sqlite');
    const { ds: data } = await withFreeSpace(80);
    const reader = another(data);
    try {
      reader.exec('BEGIN; SELECT COUNT(*) FROM media');
      await data.query('UPDATE media SET data = zeroblob(10) WHERE id = 82');
      const passes = new DatabaseSpaceService(data, main).run();
      while (freePages(main) > 0) await pause(50);
      expect(freePages(data)).toBeGreaterThan(0);
      reader.exec('COMMIT');
      await passes;
      expect(freePages(data)).toBe(0);
    } finally {
      reader.close();
    }
  });

  it('has nothing to report of a check that a stop cut short', async () => {
    const { ds } = await withFreeSpace(80);
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    const service = new DatabaseSpaceService(ds, ds);
    jest.spyOn(offThreadReads, 'queryOffThread').mockImplementation(() => {
      service.onModuleDestroy();
      return Promise.reject(new Error('The database reader was closed while it was being read'));
    });
    await service.run();
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves PostgreSQL to its own autovacuum', async () => {
    const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    const query = jest.fn();
    const postgres = { options: { type: 'postgres' }, query } as unknown as DataSource;
    await new DatabaseSpaceService(postgres, postgres).run();
    expect(query).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('databaseSize', () => {
  it('counts a SQLite file and its write-ahead log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owa-database-size-'));
    const file = join(dir, 'openwa.sqlite');
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: file,
      prepareDatabase: createSqlitePrepareDatabase(file),
    }).initialize();
    try {
      await ds.query('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      const log = statSync(`${file}-wal`).size;
      expect(log).toBeGreaterThan(0);
      expect(await databaseSize(ds)).toEqual({ sizeBytes: statSync(file).size + log });
    } finally {
      await ds.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds the write-ahead log beside the file a symbolic link leads to', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owa-database-size-'));
    const [target, link] = [join(dir, 'disk', 'openwa.sqlite'), join(dir, 'openwa.sqlite')];
    mkdirSync(join(dir, 'disk'));
    symlinkSync(target, link);
    const ds = await new DataSource({
      type: 'better-sqlite3',
      database: link,
      prepareDatabase: createSqlitePrepareDatabase(link),
    }).initialize();
    try {
      await ds.query('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      expect(statSync(`${target}-wal`).size).toBeGreaterThan(0);
      expect(await databaseSize(ds)).toEqual({ sizeBytes: statSync(target).size + statSync(`${target}-wal`).size });
    } finally {
      await ds.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has nothing to say of a database in memory', async () => {
    const ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    try {
      expect(await databaseSize(ds)).toBeUndefined();
    } finally {
      await ds.destroy();
    }
  });

  it('asks PostgreSQL for the size of its database', async () => {
    const query = jest.fn(() => Promise.resolve([{ size: '9007199254740991' }]));
    expect(await databaseSize({ options: { type: 'postgres' }, query } as unknown as DataSource)).toEqual({
      sizeBytes: 9007199254740991,
    });
    expect(query).toHaveBeenCalledWith('SELECT pg_database_size(current_database()) AS size');
  });
});
