import { Worker } from 'node:worker_threads';
import { envWithoutNodeOptions } from '../common/utils/worker-env';

/**
 * Reads of a SQLite file made on a thread of their own. better-sqlite3 reads from disk synchronously, and on a slow
 * disk one row that keeps its media inline takes seconds, during which the main thread would serve no request and hear
 * no session. Requests are answered one at a time, in order.
 */
const READER_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.driver);
const scans = new Map();
let db;
const sent = error => ({ name: error.name, message: error.message, code: error.code, stack: error.stack });
const operations = {
  query: ({ sql, params }) => ({ rows: db.prepare(sql).all(...params) }),
  // Reads the rows and keeps none: what it read is then cached for the connection that reads them next.
  drain: ({ sql, params }) => {
    for (const row of db.prepare(sql).iterate(...params)) void row;
    return {};
  },
  scan: ({ scan, sql }) => (scans.set(scan, db.prepare(sql).iterate()), {}),
  next: ({ scan, rows }) => {
    const iterator = scans.get(scan);
    const batch = [];
    while (batch.length < rows) {
      const step = iterator.next();
      if (step.done) {
        scans.delete(scan);
        return { rows: batch, done: true };
      }
      batch.push(step.value);
    }
    return { rows: batch };
  },
  end: ({ scan }) => {
    try {
      scans.get(scan)?.return();
    } finally {
      scans.delete(scan);
    }
    return {};
  },
};
parentPort.on('message', ({ id, op, ...args }) => {
  try {
    parentPort.postMessage({ id, ...operations[op](args) });
  } catch (error) {
    parentPort.postMessage({ id, error: sent(error) });
  }
});
try {
  db = new Database(workerData.file, {
    readonly: true,
    fileMustExist: true,
    timeout: workerData.busyTimeoutMs,
  });
  // BEGIN alone takes no snapshot, the first read does.
  if (workerData.transaction) {
    db.exec('BEGIN');
    db.prepare('SELECT COUNT(*) FROM sqlite_master').all();
  }
  parentPort.postMessage({ id: 0 });
} catch (error) {
  db?.close();
  parentPort.postMessage({ id: 0, error: sent(error) });
  parentPort.close();
}
`;

/** The reader thread ended, or died, before it answered: the read it was asked is still to be made. */
export class ReaderUnavailableError extends Error {}

export interface ReaderReply {
  id: number;
  rows?: unknown[];
  done?: boolean;
  error?: { name: string; message: string; code?: string; stack?: string };
}

export interface SqliteReader {
  request(op: 'query' | 'drain' | 'scan' | 'next' | 'end', args: Record<string, unknown>): Promise<ReaderReply>;
  /**
   * Fails the reads asked of it, makes none of those still queued, and resolves once the thread has ended, its
   * connection closed: a query in flight runs to its end, and a walk of rows stops after the row it is on.
   */
  close(): Promise<void>;
  /** Resolves once the thread has ended, closed or on its own. */
  readonly ended: Promise<void>;
}

/** Matches SQLITE_BUSY_TIMEOUT_MS on the main and data connections instead of better-sqlite3's 5 s default. */
const DEFAULT_READER_BUSY_TIMEOUT_MS = 30_000;

export interface SqliteReaderOptions {
  /** Hold one read transaction from the start, so every read sees the database as it was then. */
  transaction: boolean;
  /** What a read asked of the reader once it is closed, or has ended, fails with. */
  closedMessage?: string;
  /** A reader kept for later reads, which must not keep the process running on its own. */
  background?: boolean;
  /** How long SQLite waits on a lock before raising SQLITE_BUSY (defaults to 30000 ms). */
  busyTimeoutMs?: number;
}

/** Opens a read-only connection on `file` on a thread of its own. */
export async function openSqliteReader(file: string, options: SqliteReaderOptions): Promise<SqliteReader> {
  const closedMessage = options.closedMessage ?? 'The database reader was closed while it was being read';
  const busyTimeoutMs =
    typeof options.busyTimeoutMs === 'number' &&
    Number.isInteger(options.busyTimeoutMs) &&
    options.busyTimeoutMs >= 0 &&
    options.busyTimeoutMs <= 0x7fffffff
      ? options.busyTimeoutMs
      : DEFAULT_READER_BUSY_TIMEOUT_MS;
  const worker = new Worker(READER_WORKER, {
    eval: true,
    // Plain inline JavaScript: do not inherit host process.execArgv or NODE_OPTIONS preloads
    // (-r preloads, ts-node, --inspect), which would re-execute host hooks inside every SQLite reader thread.
    execArgv: [],
    env: envWithoutNodeOptions(),
    workerData: { driver: require.resolve('better-sqlite3'), file, transaction: options.transaction, busyTimeoutMs },
  });
  const waiting = new Map<number, { resolve: (reply: ReaderReply) => void; reject: (error: unknown) => void }>();
  const answer = (id: number) => new Promise<ReaderReply>((resolve, reject) => waiting.set(id, { resolve, reject }));
  // A background reader holds the process only while a read waits for its answer: awaited by a hook that runs while
  // nothing else does, as a boot hook can, an unreferenced thread would let the process exit without a word.
  const idle = (): void => {
    // Not once closing: the answer to the close comes before the thread ends, and whoever waits for that end would be
    // left behind by a process with nothing else to do.
    if (options.background && waiting.size === 0 && !closing) worker.unref();
  };
  const failAll = (error: unknown): void => {
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
    idle();
  };
  const opened = answer(0);
  const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()));
  let closing: Promise<void> | undefined;
  worker.on('message', (reply: ReaderReply) => {
    const request = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (!reply.error) request?.resolve(reply);
    // Rebuilt with the name and code it was thrown with: that is how a missing table and a full disk are told apart.
    else request?.reject(Object.assign(new Error(reply.error.message), reply.error));
    idle();
  });
  worker.once('error', error => failAll(new ReaderUnavailableError(error?.message ?? closedMessage, { cause: error })));
  void exited.then(() => {
    // A thread that died takes no more requests: one sent to it would never be answered.
    closing ??= exited;
    failAll(new ReaderUnavailableError(closedMessage));
  });
  try {
    await opened;
  } catch (error) {
    // Until the thread has ended, as long as a caller waits for the reason: unreferenced by the failure, it would let
    // a process with nothing else to do exit first.
    worker.ref();
    await exited;
    throw error;
  }
  idle();
  let id = 0;
  return {
    ended: exited,
    request(op, args) {
      if (closing) return Promise.reject(new ReaderUnavailableError(closedMessage));
      const next = id + 1;
      // Sent first: a request the thread refuses (a parameter that cannot be cloned) rejects here, waiting for nothing.
      try {
        worker.postMessage({ id: next, op, ...args });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      id = next;
      const reply = answer(next);
      if (options.background) worker.ref();
      return reply;
    },
    close() {
      if (!closing) {
        failAll(new ReaderUnavailableError(closedMessage));
        // The thread ends once the driver hands back the query or the row it is on, which nothing cuts short, and
        // starts none of those queued behind it; the driver closes the connection as the thread ends. Referenced until
        // then, so that whoever waits for it is not left behind by a process with nothing else to do.
        if (options.background) worker.ref();
        void worker.terminate();
        closing = exited;
      }
      return closing;
    },
  };
}

/** A BLOB arrives from the reader as a plain Uint8Array; the caller gets the Buffer better-sqlite3 returns. */
export function withBuffers(rows: unknown[]): unknown[] {
  for (const row of rows as Array<Record<string, unknown>>) {
    for (const [column, value] of Object.entries(row)) {
      if (value instanceof Uint8Array) row[column] = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  }
  return rows;
}
