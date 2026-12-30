import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as pause } from 'timers/promises';
import { DataSource } from 'typeorm';
import { LoggerService } from '../../common/services/logger.service';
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
  /** A file with `megabytes` of free space in front of two rows that stay. */
  const withFreeSpace = async (
    megabytes: number,
    ...made: Parameters<typeof connect>
  ): Promise<{ ds: DataSource; kept: unknown[] }> => {
    const ds = await connect(...made);
    await ds.query('CREATE TABLE media (id INTEGER PRIMARY KEY, data BLOB)');
    await add(ds, megabytes);
    await add(ds, 2, 'randomblob');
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

  it('has the log copied back on a worker thread, not by a commit on the event loop', async () => {
    const { ds } = await withFreeSpace(80);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    const during = new Set<unknown>();
    jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      during.add(pragma(ds, 'wal_autocheckpoint'));
      return exec(sql);
    });
    expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);

    await giveBackFreeSpace(ds, running);

    expect([...during]).toEqual([16_384]);
    expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);
    // One before the first statement, one after a turn that made it 16 MB or more, and one for the rest.
    expect(checkpoint.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(checkpoint.mock.calls.length).toBeLessThanOrEqual(7);
  });

  it('has the list of free pages read on a thread of its own before the first statement', async () => {
    const { ds } = await withFreeSpace(80);
    const order: string[] = [];
    const warm = offThreadReads.warmOffThread;
    jest.spyOn(offThreadReads, 'warmOffThread').mockImplementation(async (source, sql) => {
      await warm(source, sql);
      order.push(sql);
    });
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      order.push(sql);
      return exec(sql);
    });

    await giveBackFreeSpace(ds, running);

    expect(order[0]).toBe("PRAGMA quick_check('sqlite_schema')");
    expect(order.lastIndexOf(order[0])).toBe(0);
    expect(order.length).toBeGreaterThan(1);
  });

  it.each([
    ['a reader, without a write-ahead log', 'DELETE', 'BEGIN; SELECT COUNT(*) FROM media'],
    ['a writer', 'WAL', 'BEGIN IMMEDIATE'],
    ['a lock on the whole file', 'DELETE', 'BEGIN EXCLUSIVE'],
  ] as const)('does not hold the event loop for %s in another process', async (_who, mode, lock) => {
    const { ds } = await withFreeSpace(80, 'this release', mode);
    const log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    pragma(ds, 'busy_timeout = 20000');
    const other = another(ds);
    try {
      other.exec(lock);
      const started = performance.now();
      expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, held: true });
      await new DatabaseSpaceService(ds, ds).run();
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(log.mock.calls.map(([message]) => String(message))).toEqual(
        Array(2).fill(expect.stringMatching(/^Another reader or a lock keeps free space in .*openwa\.sqlite for now/)),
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
    expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, held: false });
    steps.mockRestore();
    expect((await giveBackFreeSpace(ds, running)).bytes).toBeGreaterThan(79 * MIB);
  });

  it.each(['this release', 'an older release'] as const)(
    'stays in the file for its next rows while there is little of it (made by %s)',
    async madeBy => {
      const { ds } = await withFreeSpace(60, madeBy);
      const free = freePages(ds);
      expect(free).toBeGreaterThan(0);
      expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, held: false });
      expect(freePages(ds)).toBe(free);
      expect(await databaseSize(ds)).not.toHaveProperty('reclaimableBytes');
    },
  );

  it('stays in a file an older release made, which says so and what gives it back', async () => {
    const { ds } = await withFreeSpace(80, 'an older release');
    const free = freePages(ds);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, held: false });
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

  it('waits for a reader that keeps the write-ahead log from starting over, and leaves a long one to the next run', async () => {
    const { ds } = await withFreeSpace(80);
    const reader = another(ds);
    const steps = jest.spyOn(sharedConnection(ds), 'exec');
    try {
      // As an export does for as long as its download runs, while the gateway goes on writing.
      reader.exec('BEGIN; SELECT COUNT(*) FROM media');
      await ds.query('UPDATE media SET data = zeroblob(10) WHERE id = 82');
      expect(await giveBackFreeSpace(ds, running)).toEqual({ bytes: 0, held: true });
      expect(steps).not.toHaveBeenCalled();
      expect(pragma(ds, 'wal_autocheckpoint')).toBe(1000);

      // As a search does, which is over in a moment.
      const giving = giveBackFreeSpace(ds, running);
      await pause(300);
      reader.exec('COMMIT');
      expect((await giving).bytes).toBeGreaterThan(79 * MIB);
    } finally {
      reader.close();
    }
  });

  it('goes on after searches that held the log up now and then', async () => {
    const { ds } = await withFreeSpace(80);
    const checkpoint = sqliteCheckpoint.checkpointOffThread;
    let asked = 0;
    jest.spyOn(sqliteCheckpoint, 'checkpointOffThread').mockImplementation(async path => {
      // Six in a row are over before a run gives up; a dozen in all are no reason to.
      return ++asked % 7 === 0 && checkpoint(path);
    });
    const giving = giveBackFreeSpace(ds, () => asked > 14);
    expect((await giving).bytes).toBeGreaterThan(16 * MIB);
    expect(asked).toBeGreaterThan(14);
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

  it('ends at shutdown with the turn it is in', async () => {
    const { ds } = await withFreeSpace(80);
    const log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    const checkpoint = jest.spyOn(sqliteCheckpoint, 'checkpointOffThread');
    const db = sharedConnection(ds);
    const exec = db.exec.bind(db);
    const service = new DatabaseSpaceService(ds, ds);
    const steps = jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
      service.onModuleDestroy();
      return exec(sql);
    });
    await service.run();
    expect(steps).toHaveBeenCalled();
    expect(freePages(ds)).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledTimes(1);
    // The one before the first statement: the shutdown copies the rest of the log itself.
    expect(checkpoint).toHaveBeenCalledTimes(1);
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
    expect(log.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringMatching(/^Gave 80 MB of free space in .*openwa\.sqlite back to the disk$/),
      expect.stringMatching(/^Gave 80 MB of free space in .*main\.sqlite back to the disk$/),
      expect.stringMatching(/^Gave 70 MB of free space in .*openwa\.sqlite back to the disk$/),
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
