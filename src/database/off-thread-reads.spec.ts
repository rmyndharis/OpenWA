import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { Column, DataSource, Entity, PrimaryColumn, QueryFailedError } from 'typeorm';
import { isDatabaseError } from '../common/utils/db-errors';
import { holdSharedConnection } from '../common/utils/shared-connection';
import { LoggerService } from '../common/services/logger.service';
import {
  closeOffThreadReads,
  offThreadFile,
  queryOffThread,
  stopReadingAhead,
  warmFind,
  warmOffThread,
} from './off-thread-reads';
import { SqlitePermissionsBoot } from './sqlite-file-permissions';

@Entity('rows')
class Row {
  @PrimaryColumn({ type: 'varchar' })
  id!: string;

  @Column({ type: 'text' })
  payload!: string;

  @Column({ type: 'integer' })
  flag!: number;

  /** Left out of every default read, as the payloads kept off the lists are. */
  @Column({ type: 'text', nullable: true, select: false })
  hidden!: string | null;
}

describe('reads made off the main thread', () => {
  let directory: string;
  const databases: DataSource[] = [];

  const open = async (journal: 'WAL' | 'DELETE' | 'memory'): Promise<DataSource> => {
    const ds = new DataSource({
      type: 'better-sqlite3',
      database: journal === 'memory' ? ':memory:' : path.join(directory, `db-${databases.length}.sqlite`),
      prepareDatabase: (db: { pragma: (source: string) => unknown }) => {
        if (journal !== 'memory') db.pragma(`journal_mode = ${journal}`);
      },
      entities: [Row],
      synchronize: true,
    });
    databases.push(ds);
    await ds.initialize();
    await ds.getRepository(Row).insert([
      { id: 'a', payload: 'x'.repeat(10), flag: 1 },
      { id: 'b', payload: 'y'.repeat(10), flag: 0 },
    ]);
    return ds;
  };

  /** The statements prepared on this thread from now on. */
  const preparedHere = (ds: DataSource): string[] => {
    const prepared: string[] = [];
    const connection = (ds.driver as unknown as { databaseConnection: object }).databaseConnection;
    const proto = Object.getPrototypeOf(connection) as { prepare: (sql: string) => unknown };
    const prepare = proto.prepare;
    jest.spyOn(proto, 'prepare').mockImplementation(function (this: unknown, sql: string) {
      prepared.push(sql);
      return prepare.call(this, sql);
    });
    return prepared;
  };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-off-thread-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const ds of databases.splice(0)) {
      await closeOffThreadReads(ds);
      await ds.destroy();
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  /** What the reader threads are asked from now on. */
  const asked = (): Array<{ op: string; sql: string }> => {
    const messages: Array<{ op: string; sql: string }> = [];
    const proto = Worker.prototype as unknown as { postMessage: (...args: unknown[]) => void };
    const post = proto.postMessage;
    jest.spyOn(proto, 'postMessage').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const { op, sql } = args[0] as { op: string; sql: string };
      messages.push({ op, sql });
      post.apply(this, args);
    });
    return messages;
  };

  it('answers a query of a WAL file from another thread, as the shared connection would', async () => {
    const ds = await open('WAL');
    const sql = 'SELECT id, payload, flag FROM rows WHERE flag = ? ORDER BY id';
    const prepared = preparedHere(ds);

    const there = await queryOffThread(ds, sql, [true]);

    expect(prepared.filter(statement => statement.includes('FROM rows'))).toEqual([]);
    expect(there).toEqual(await ds.query(sql, [1]));
  });

  it('sees what the shared connection committed before the read', async () => {
    const ds = await open('WAL');
    await queryOffThread(ds, 'SELECT 1');
    await ds.getRepository(Row).insert({ id: 'c', payload: 'z', flag: 1 });

    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toHaveLength(3);
  });

  it('reads rows ahead of the main thread without reading them on it', async () => {
    const ds = await open('WAL');
    const prepared = preparedHere(ds);
    const messages = asked();

    await warmOffThread(ds, 'SELECT * FROM rows WHERE id = ?', ['a']);

    expect(messages).toEqual([{ op: 'drain', sql: 'SELECT * FROM rows WHERE id = ?' }]);
    expect(prepared.filter(sql => sql.includes('FROM rows'))).toEqual([]);
  });

  // The statement that follows is to find the rows cached, so it waits until the thread has read them.
  it('settles only once the thread has answered that it read the rows', async () => {
    const ds = await open('WAL');
    const proto = Worker.prototype as unknown as { postMessage: (...args: unknown[]) => void };
    const post = proto.postMessage;
    const drainAsked = new Promise<() => void>(resolve => {
      jest.spyOn(proto, 'postMessage').mockImplementation(function (this: unknown, ...args: unknown[]) {
        if ((args[0] as { op: string }).op === 'drain') resolve(() => post.apply(this, args));
        else post.apply(this, args);
      });
    });
    let settled = false;
    const warming = warmOffThread(ds, 'SELECT * FROM rows').then(() => (settled = true));

    const send = await drainAsked;
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);

    send();
    await warming;
    expect(settled).toBe(true);
  });

  // A column kept off the default reads can be the last one of a row, and nothing else reads past the data before it.
  it('reads a whole row, the columns left out of default reads too, unless the caller selects its own', async () => {
    const ds = await open('WAL');
    const messages = asked();

    await warmFind(ds.getRepository(Row), { where: { id: 'a' } });
    await warmFind(ds.getRepository(Row), { where: { id: 'a' }, select: { id: true } });

    const [whole, selected] = messages.map(message => message.sql);
    expect(whole).toContain('"hidden"');
    expect(selected).not.toContain('"hidden"');
  });

  // The statistics of a large history read for minutes; a search or a page of messages must not wait behind them.
  it('answers a quick read while a long one of the statistics lane is still being read', async () => {
    const ds = await open('WAL');
    // Seconds on a loaded host and a few hundred milliseconds on an idle one: far longer than the quick read, either way.
    const long =
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000) SELECT count(*) AS n FROM c';
    await queryOffThread(ds, 'SELECT 1');
    await queryOffThread(ds, 'SELECT 1', [], 'stats');
    let longDone = false;
    const slow = queryOffThread(ds, long, [], 'stats').then(rows => ((longDone = true), rows));

    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toHaveLength(2);

    expect(longDone).toBe(false);
    await expect(slow).resolves.toEqual([{ n: 10_000_000 }]);
  }, 60_000);

  // A read ahead only spares the main thread the wait for the disk: once a stop begins, a destroy hook must not wait for
  // one behind every read queued on its thread. The answers a request still needs keep their threads.
  it('lets the callers of reads ahead go on at once when a stop begins, and keeps the answers off the main thread', async () => {
    const ds = await open('WAL');
    const long =
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000) SELECT count(*) AS n FROM c';
    await warmOffThread(ds, 'SELECT 1');
    await queryOffThread(ds, 'SELECT 1');
    let released = 0;
    void warmOffThread(ds, long).then(() => released++);
    void warmOffThread(ds, 'SELECT id FROM rows').then(() => released++);
    const warn = jest.spyOn(LoggerService.prototype, 'warn');

    stopReadingAhead(ds);
    for (let turn = 0; turn < 20 && released < 2; turn++) await new Promise(resolve => setImmediate(resolve));

    expect(released).toBe(2);
    const prepared = preparedHere(ds);
    const messages = asked();
    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toHaveLength(2);
    await warmOffThread(ds, 'SELECT id FROM rows');
    expect(prepared).toEqual([]);
    expect(messages.map(({ op }) => op)).toEqual(['query']);
    expect(warn).not.toHaveBeenCalled();
  }, 60_000);

  // A shutdown ends the readers, and what one was still reading fails: run again on the shared connection, a read of
  // minutes would hold the main thread, and the timer that forces the process out, until it ended.
  it('fails a read still in flight when the readers are ended, instead of running it on the main thread', async () => {
    const ds = await open('WAL');
    const long =
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000) SELECT count(*) AS n FROM c';
    await queryOffThread(ds, 'SELECT 1', [], 'stats');
    const slow = queryOffThread(ds, long, [], 'stats').then(
      () => 'answered',
      (error: unknown) => (error as Error).message,
    );

    await closeOffThreadReads(ds);

    await expect(slow).resolves.toMatch(/reader was closed/);
  }, 60_000);

  // The class decides how a failure is answered: a database that refuses is a retryable 503, any other error a 500.
  it('fails a statement the way the shared connection does', async () => {
    const ds = await open('WAL');

    const there: unknown = await queryOffThread(ds, 'SELECT * FROM missing').catch((error: unknown) => error);
    const here = (await ds.query('SELECT * FROM missing').catch((error: unknown) => error)) as Error;

    expect(there).toBeInstanceOf(QueryFailedError);
    expect(isDatabaseError(there)).toBe(true);
    expect(there).toMatchObject({ message: here.message, driverError: { code: 'SQLITE_ERROR', name: 'SqliteError' } });
  });

  // A read ahead is a favor to the statement that follows it: one that cannot even be built leaves that statement to
  // report what is wrong, and does not fail the receipt, the delete or the download it was meant to speed up.
  it('does not fail the statement it precedes when it cannot be built', async () => {
    const ds = await open('WAL');
    const repository = ds.getRepository(Row);

    await expect(warmFind(repository, { where: { nope: 1 } as never })).resolves.toBeUndefined();
    await expect(repository.find({ where: { nope: 1 } as never })).rejects.toThrow();
  });

  // A restore holds the shared connection so that a read waits for it, and sees the data it leaves.
  it('reads on the shared connection while a restore holds it, which makes the read wait', async () => {
    const ds = await open('WAL');
    const messages = asked();
    const hold = await holdSharedConnection(ds);
    expect(hold).toBeDefined();

    const read = queryOffThread(ds, 'SELECT id FROM rows ORDER BY id');
    let answered = false;
    void read.then(() => (answered = true));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(answered).toBe(false);
    hold!.release();

    await expect(read).resolves.toHaveLength(2);
    expect(messages).toEqual([]);
  });

  // A thread that ends mid-read, or that cannot open the file, is the reader's fault, not the read's.
  it('reads on the shared connection when the reader ends before it answers', async () => {
    const ds = await open('WAL');
    await queryOffThread(ds, 'SELECT 1');
    const proto = Worker.prototype as unknown as { postMessage: (...args: unknown[]) => void };
    jest.spyOn(proto, 'postMessage').mockImplementationOnce(function (this: Worker) {
      void this.terminate();
    });

    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('reads on the shared connection, and not again for a while, when no reader can open the file', async () => {
    const ds = await open('WAL');
    const file = offThreadFile(ds)!;
    fs.rmSync(file);
    const messages = asked();

    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toEqual([{ id: 'a' }, { id: 'b' }]);
    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toHaveLength(2);

    expect(messages).toEqual([]);
    expect(offThreadFile(ds)).toBeUndefined();
  });

  // A read inside the caller's transaction would not see its writes, and a wait there lets other writes join it.
  it('does not wait for a thread while a transaction is open on the shared connection', async () => {
    const ds = await open('WAL');
    const messages = asked();

    await ds.transaction(async manager => {
      await manager.query(`INSERT INTO rows (id, payload, flag) VALUES ('c', 'z', 1)`);
      await warmOffThread(ds, 'SELECT * FROM rows', []);
      await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toHaveLength(3);
    });

    expect(messages).toEqual([]);
  });

  it.each(['DELETE', 'memory'] as const)('reads on the shared connection where no thread can (%s)', async journal => {
    const ds = await open(journal);
    const prepared = preparedHere(ds);

    await expect(queryOffThread(ds, 'SELECT id FROM rows ORDER BY id')).resolves.toEqual([{ id: 'a' }, { id: 'b' }]);
    await warmOffThread(ds, 'SELECT * FROM rows', []);

    expect(offThreadFile(ds)).toBeUndefined();
    expect(prepared.filter(sql => sql.includes('FROM rows'))).toHaveLength(1);
  });

  it('starts another reader once one has died', async () => {
    const ds = await open('WAL');
    const threads: Worker[] = [];
    const proto = Worker.prototype as unknown as { once: (...args: unknown[]) => unknown };
    const once = proto.once;
    jest.spyOn(proto, 'once').mockImplementation(function (this: unknown, ...args: unknown[]) {
      threads.push(this as Worker);
      return once.apply(this, args);
    });
    await queryOffThread(ds, 'SELECT 1');

    await threads.at(-1)!.terminate();

    await expect(queryOffThread(ds, 'SELECT id FROM rows')).resolves.toHaveLength(2);
    await closeOffThreadReads(ds);
    expect(threads.map(thread => thread.threadId)).toEqual(threads.map(() => -1));
  });

  // A reader opened while the process shuts down would hold the checkpoint's truncation back.
  it('starts no reader once ended', async () => {
    const ds = await open('WAL');
    await closeOffThreadReads(ds);
    const messages = asked();

    await expect(queryOffThread(ds, 'SELECT id FROM rows')).resolves.toHaveLength(2);
    await warmOffThread(ds, 'SELECT * FROM rows', []);

    expect(messages).toEqual([]);
  });

  /** From now on, in order: each reader thread that ends, and each statement the shared connections of `sources` run. */
  const endsAndStatements = (...sources: DataSource[]): string[] => {
    const order: string[] = [];
    const proto = Worker.prototype as unknown as { terminate: () => Promise<number> };
    const terminate = proto.terminate;
    jest.spyOn(proto, 'terminate').mockImplementation(function (this: Worker) {
      this.once('exit', () => order.push('ended'));
      return terminate.call(this);
    });
    for (const ds of sources) {
      const query = ds.query.bind(ds);
      jest.spyOn(ds, 'query').mockImplementation((...args: Parameters<DataSource['query']>) => {
        order.push(args[0]);
        return query(...args);
      });
    }
    return order;
  };
  const CHECKPOINT = 'PRAGMA wal_checkpoint(TRUNCATE)';

  it('is ended before the shutdown checkpoint of the write-ahead log', async () => {
    const ds = await open('WAL');
    await queryOffThread(ds, 'SELECT 1');
    const order = endsAndStatements(ds);
    const config = { get: (key: string, fallback?: unknown) => (key === 'database.journalMode' ? 'WAL' : fallback) };

    await new SqlitePermissionsBoot(config as never, undefined, ds).beforeApplicationShutdown();

    expect(order).toEqual(['ended', CHECKPOINT]);
  });

  // Whichever database a prune or a request read from, its thread is gone before the checkpoint, and the sidecars with it.
  it('ends the readers of the main database too before the shutdown checkpoint', async () => {
    const main = await open('WAL');
    const data = await open('WAL');
    await queryOffThread(main, 'SELECT 1');
    await queryOffThread(data, 'SELECT 1');
    const order = endsAndStatements(main, data);
    const config = { get: (key: string, fallback?: unknown) => (key === 'database.journalMode' ? 'WAL' : fallback) };

    await new SqlitePermissionsBoot(config as never, main, data).beforeApplicationShutdown();

    expect(order).toEqual(['ended', 'ended', CHECKPOINT, CHECKPOINT]);
  });

  it('gives up a turn of the event loop after every read', async () => {
    const ds = await open('WAL');
    await queryOffThread(ds, 'SELECT 1');
    const proto = Worker.prototype as unknown as { postMessage: (...args: unknown[]) => void };
    const post = proto.postMessage;
    const nothing = new Int32Array(new SharedArrayBuffer(4));
    jest.spyOn(proto, 'postMessage').mockImplementation(function (this: unknown, ...args: unknown[]) {
      post.apply(this, args);
      Atomics.wait(nothing, 0, 0, 20);
    });
    let turns = 0;
    let counting = true;
    const count = (): void => {
      turns++;
      if (counting) setImmediate(count);
    };
    setImmediate(count);

    for (let i = 0; i < 5; i++) await queryOffThread(ds, 'SELECT 1');
    counting = false;

    expect(turns).toBeGreaterThanOrEqual(5);
  });

  it('does not submit a warm read to the worker when stopReadingAhead fires while opening the reader', async () => {
    const ds = await open('WAL');
    const messages = asked();

    const warmP = warmOffThread(ds, 'SELECT * FROM rows', []);
    // Shutdown starts synchronously while openSqliteReader is still starting in the background.
    const closeP = closeOffThreadReads(ds);

    await Promise.all([warmP, closeP]);
    expect(messages.filter(m => m.op === 'warm')).toEqual([]);
  });
});
