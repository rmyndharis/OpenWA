import 'reflect-metadata';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { LoggerService } from '../common/services/logger.service';
import { Message, MessageDirection } from '../modules/message/entities/message.entity';
import { Session } from '../modules/session/entities/session.entity';
import { AddMessagesFts1782400000000 } from './migrations/1782400000000-AddMessagesFts';
import { folderOf } from './sqlite-compaction';
import { createSqlitePrepareDatabase, type SqliteJournalMode } from './sqlite-pragmas';

interface RawConnection {
  exec(sql: string): unknown;
  close(): void;
}

describe('SQLITE_COMPACT_ON_START', () => {
  const MESSAGES = 300;
  let dir: string;
  let file: string;
  let logged: string[];

  const open = (options: { compact?: boolean; journalMode?: SqliteJournalMode; timeout?: number } = {}) =>
    new DataSource({
      type: 'better-sqlite3',
      database: file,
      entities: [Session, Message],
      timeout: options.timeout,
      prepareDatabase: createSqlitePrepareDatabase(file, options.journalMode, options.compact),
    }).initialize();
  const pragma = async (ds: DataSource, name: string): Promise<number> => {
    const [row] = await ds.query<Array<Record<string, number>>>(`PRAGMA ${name}`);
    return row[name];
  };
  const rowsOf = (ds: DataSource) =>
    ds.query<unknown[]>('SELECT rowid, id, body, metadata FROM messages ORDER BY rowid');

  // As an older release left it: made without incremental auto-vacuum, most of its messages deleted since.
  beforeEach(async () => {
    dir = fs.mkdtempSync(join(tmpdir(), 'owa-sqlite-compaction-'));
    file = join(dir, 'openwa.sqlite');
    const older = await new DataSource({
      type: 'better-sqlite3',
      database: file,
      entities: [Session, Message],
      synchronize: true,
    }).initialize();
    const runner = older.createQueryRunner();
    await new AddMessagesFts1782400000000().up(runner);
    await runner.release();
    await older.getRepository(Message).insert(
      Array.from({ length: MESSAGES }, (_, i) => ({
        id: `m${i}`,
        sessionId: 's',
        chatId: 'c',
        from: 'sender',
        to: 'recipient',
        body: `word${i}`,
        type: 'image',
        direction: MessageDirection.INCOMING,
        metadata: { media: { data: 'x'.repeat(20_000) } },
      })),
    );
    // Gaps between the rows that stay: numbered anew, they would no longer be the rows the search index names.
    await older.query('DELETE FROM messages WHERE rowid % 5 <> 0');
    await older.destroy();
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(LoggerService.prototype, level)
        .mockImplementation((...args: unknown[]) => void logged.push(String(args[0])));
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['WAL', 'DELETE'] as const)('gives the free space of an older file back, once (%s)', async journalMode => {
    const before = fs.statSync(file).size;
    let ds = await open({ journalMode });
    const rows = await rowsOf(ds);
    expect(rows).toHaveLength(MESSAGES / 5);
    expect(await pragma(ds, 'freelist_count')).toBeGreaterThan(0);
    await ds.destroy();

    ds = await open({ journalMode, compact: true });
    try {
      expect(fs.statSync(file).size).toBeLessThan(before / 3);
      expect(await pragma(ds, 'auto_vacuum')).toBe(2);
      expect(await pragma(ds, 'freelist_count')).toBe(0);
      expect(await rowsOf(ds)).toEqual(rows);
      await ds.query(`INSERT INTO "messages_fts"("messages_fts", "rank") VALUES ('integrity-check', 1)`);
      const found = `SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ?`;
      expect(await ds.query(found, ['word274'])).toEqual([{ id: 'm274' }]);
    } finally {
      await ds.destroy();
    }
    expect(logged.filter(line => /compact/i.test(line))).toEqual([
      expect.stringMatching(/^Compacting .*openwa\.sqlite \(6\.\d MB, 4\.\d MB of it free\)/),
      expect.stringMatching(/^Compacted .*openwa\.sqlite to 1\.\d MB in \d+ s$/),
    ]);

    logged = [];
    await (await open({ journalMode, compact: true })).destroy();
    expect(logged.filter(line => /compact/i.test(line))).toEqual([]);
  });

  it('leaves a new file and a database in memory alone', async () => {
    file = join(dir, 'new.sqlite');
    await (await open({ compact: true })).destroy();
    file = ':memory:';
    await (await open({ compact: true })).destroy();
    expect(logged.filter(line => /compact/i.test(line))).toEqual([]);
  });

  it('starts on the file as it is when the disk has no room for the copy', async () => {
    const room = { ...fs.statfsSync(dir), bavail: 1, bsize: 1024 * 1024 };
    jest.spyOn(jest.requireActual<typeof fs>('fs'), 'statfsSync').mockReturnValue(room);
    const ds = await open({ compact: true });
    try {
      expect(await pragma(ds, 'auto_vacuum')).toBe(0);
      expect(await rowsOf(ds)).toHaveLength(MESSAGES / 5);
    } finally {
      await ds.destroy();
    }
    expect(logged).toEqual([
      expect.stringMatching(/^Not compacting .* takes 2\.\d MB of free space in .*, which has 1\.0 MB/),
    ]);
  });

  it.each([
    ['SQLITE_TMPDIR', 1, false],
    ['TMPDIR', 1, false],
    ['SQLITE_TMPDIR', 2, true],
  ])('takes half of the room where %s sends the temporary file (%i MB there)', async (variable, room, compacts) => {
    const original = { SQLITE_TMPDIR: process.env.SQLITE_TMPDIR, TMPDIR: process.env.TMPDIR };
    const elsewhere = join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const actual = jest.requireActual<typeof fs>('fs');
    const { statSync, statfsSync } = actual;
    // A disk of its own. The one of the database has 2 MB, less than both copies take.
    jest.spyOn(actual, 'statSync').mockImplementation(((path: string) => {
      const stat = statSync(path);
      if (path === elsewhere) stat.dev += 1;
      return stat;
    }) as typeof fs.statSync);
    jest.spyOn(actual, 'statfsSync').mockImplementation(((path: string) => ({
      ...statfsSync(path),
      bsize: 1024 * 1024,
      bavail: path === elsewhere ? room : 2,
    })) as typeof fs.statfsSync);
    try {
      delete process.env.SQLITE_TMPDIR;
      process.env[variable] = elsewhere;
      const ds = await open({ compact: true });
      expect(await pragma(ds, 'auto_vacuum')).toBe(compacts ? 2 : 0);
      await ds.destroy();
      expect(logged[0]).toMatch(
        compacts ? /^Compacting / : /^Not compacting .* takes 1\.\d MB .* in .*elsewhere, which has 1/,
      );
    } finally {
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('finds the folder of the file as the system does', () => {
    fs.mkdirSync(join(dir, 'disk', 'release'), { recursive: true });
    fs.renameSync(file, join(dir, 'disk', 'openwa.sqlite'));
    fs.symlinkSync(join(dir, 'disk', 'release'), join(dir, 'current'));
    expect(folderOf(`${dir}/current/../openwa.sqlite`)).toBe(fs.realpathSync(join(dir, 'disk')));
    expect(folderOf(join(dir, 'new', 'openwa.sqlite'))).toBe(join(dir, 'new'));
  });

  it('measures the room beside the file a symbolic link leads to, once the log of a killed start is gone', async () => {
    const crashed = join(dir, 'disk', 'openwa.sqlite');
    fs.mkdirSync(join(dir, 'disk'));
    let ds = await open();
    // As a kill in the middle of a rewrite leaves it: the file with a log that no connection copied back.
    await ds.query('PRAGMA wal_autocheckpoint = 0');
    await ds.query('CREATE TABLE rewrite AS SELECT * FROM messages');
    fs.copyFileSync(file, crashed);
    fs.copyFileSync(`${file}-wal`, `${crashed}-wal`);
    await ds.destroy();
    file = join(dir, 'link.sqlite');
    fs.symlinkSync(crashed, file);
    expect(fs.statSync(`${crashed}-wal`).size).toBeGreaterThan(1024 * 1024);

    const actual = jest.requireActual<typeof fs>('fs');
    const statfs = actual.statfsSync;
    const asked: unknown[] = [];
    jest.spyOn(actual, 'statfsSync').mockImplementation(((folder: string) => {
      asked.push(folder, fs.statSync(`${crashed}-wal`).size);
      return statfs(folder);
    }) as typeof fs.statfsSync);
    ds = await open({ compact: true });
    try {
      expect(asked.slice(0, 2)).toEqual([fs.realpathSync(join(dir, 'disk')), 0]);
      expect(await pragma(ds, 'auto_vacuum')).toBe(2);
    } finally {
      await ds.destroy();
    }
  });

  it('says so when a process that reads the file keeps the disk from getting the space', async () => {
    let ds = await open();
    const Raw = (ds.driver as unknown as { databaseConnection: RawConnection }).databaseConnection.constructor as new (
      path: string,
    ) => RawConnection;
    await ds.destroy();
    const reader = new Raw(file);
    try {
      reader.exec('BEGIN; SELECT COUNT(*) FROM messages');
      ds = await open({ compact: true, timeout: 20 });
      await ds.destroy();
    } finally {
      reader.close();
    }
    expect(logged.at(-1)).toMatch(/^Compacted .* in \d+ s; the disk gets the space once another process stops reading/);
  });

  it('starts on the file as it was when the compaction fails, and does not try again on another connection', async () => {
    let ds = await open({ journalMode: 'DELETE' });
    const Raw = (ds.driver as unknown as { databaseConnection: RawConnection }).databaseConnection.constructor as new (
      path: string,
    ) => RawConnection;
    const rows = await rowsOf(ds);
    await ds.destroy();
    // Somebody else reads the file: with a rollback journal the rewrite cannot be committed past them.
    const reader = new Raw(file);
    reader.exec('BEGIN; SELECT COUNT(*) FROM messages');
    const options = {
      type: 'better-sqlite3' as const,
      database: file,
      entities: [Session, Message],
      timeout: 20,
      prepareDatabase: createSqlitePrepareDatabase(file, 'DELETE', true),
    };
    ds = await new DataSource(options).initialize();
    try {
      expect(await pragma(ds, 'auto_vacuum')).toBe(0);
      expect(await rowsOf(ds)).toEqual(rows);
      reader.close();
      // As a restore does while the gateway runs: a connection of its own, with the same options.
      await (await new DataSource(options).initialize()).destroy();
      expect(logged).toEqual([
        expect.stringMatching(/^Compacting /),
        expect.stringMatching(/^Could not compact .*openwa\.sqlite; starting with the file as it was$/),
      ]);
    } finally {
      await ds.destroy();
    }
  });
});
