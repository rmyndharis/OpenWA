import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { closeOffThreadReads } from '../../src/database/off-thread-reads';

/** A data database on disk in WAL mode, as the gateway runs SQLite, and a `close` that removes it. */
export async function openWalDataSource(
  entities: DataSourceOptions['entities'],
): Promise<{ dataSource: DataSource; close: () => Promise<void> }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-wal-'));
  const dataSource = new DataSource({
    type: 'better-sqlite3',
    database: path.join(directory, 'data.sqlite'),
    prepareDatabase: (db: { pragma(source: string): unknown }) => {
      db.pragma('journal_mode = WAL');
    },
    entities,
    synchronize: true,
  });
  await dataSource.initialize();
  const close = async (): Promise<void> => {
    await closeOffThreadReads(dataSource);
    await dataSource.destroy();
    fs.rmSync(directory, { recursive: true, force: true });
  };
  return { dataSource, close };
}

interface Statement {
  source: string;
  database: unknown;
}

type Execute = (this: Statement, ...args: unknown[]) => unknown;

/** What a reader thread is asked: its operation (`query`, `drain`, ...) and statement. */
export interface ReaderRequest {
  op: string;
  sql?: string;
}

/** A statement the main thread ran (`op` absent), or a request made of a reader thread, in the order they happened. */
export interface DatabaseEvent {
  op?: string;
  sql: string;
}

/**
 * Run `read` and report, in order, every statement the main thread runs meanwhile on the shared better-sqlite3
 * connection (on every connection of the process with `allConnections`, for a restore that runs on one of its own),
 * whether TypeORM prepares it anew or runs one it prepared before, and what the reader threads are asked. A reader
 * thread loads the driver for itself, so what it runs is not among the statements.
 */
export async function mainThreadStatements<T>(
  dataSource: DataSource,
  read: () => Promise<T>,
  { allConnections = false }: { allConnections?: boolean } = {},
): Promise<{ result: T; statements: string[]; requests: ReaderRequest[]; timeline: DatabaseEvent[] }> {
  const handle = (dataSource.driver as unknown as { databaseConnection: { prepare(sql: string): object } })
    .databaseConnection;
  const prototype = Object.getPrototypeOf(handle.prepare('SELECT 1')) as Record<string, Execute>;
  const statements: string[] = [];
  const requests: ReaderRequest[] = [];
  const timeline: DatabaseEvent[] = [];
  const spies: jest.SpyInstance[] = ['run', 'get', 'all', 'iterate'].map(method => {
    const original = prototype[method];
    return jest.spyOn(prototype, method).mockImplementation(function (this: Statement, ...args: unknown[]) {
      if (allConnections || this.database === handle) {
        statements.push(this.source);
        timeline.push({ sql: this.source });
      }
      return original.apply(this, args);
    });
  });
  const worker = Worker.prototype as unknown as { postMessage: (...args: unknown[]) => void };
  const post = worker.postMessage;
  spies.push(
    jest.spyOn(worker, 'postMessage').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const request = args[0] as ReaderRequest;
      requests.push(request);
      if (request.sql) timeline.push({ op: request.op, sql: request.sql });
      post.apply(this, args);
    }),
  );
  try {
    return { result: await read(), statements, requests, timeline };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}
