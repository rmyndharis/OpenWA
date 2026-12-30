import { Worker } from 'worker_threads';
import { envWithoutNodeOptions } from '../common/utils/worker-env';

// PASSIVE never waits for a lock. A connection of the worker's own keeps the copy and its syncs off the event loop.
const CHECKPOINT_WORKER = `
const { parentPort, workerData } = require('worker_threads');
const Database = require(workerData.driver);
const db = new Database(workerData.file, { fileMustExist: true });
try {
  const [{ busy, log, checkpointed }] = db.pragma('wal_checkpoint(PASSIVE)');
  parentPort.postMessage(busy === 0 && log === checkpointed);
} finally {
  db.close();
}
`;

const underWay = new Map<string, Promise<unknown>>();

/** Resolves once no checkpoint of `file` is under way on a worker thread: one would keep the WAL from being truncated. */
export const checkpointSettled = (file: string): Promise<unknown> => underWay.get(file) ?? Promise.resolve();

/**
 * Copies the WAL of a SQLite file back into the file on a worker thread; nothing to do outside WAL mode. Resolves false
 * when a part had to stay, since a reader still needs it: the WAL cannot start over then.
 */
export function checkpointOffThread(file: string): Promise<boolean> {
  const checkpoint = new Promise<boolean>((resolve, reject) => {
    const worker = new Worker(CHECKPOINT_WORKER, {
      eval: true,
      // Plain inline JavaScript: do not inherit host process.execArgv or NODE_OPTIONS preloads.
      execArgv: [],
      env: envWithoutNodeOptions(),
      workerData: { file, driver: require.resolve('better-sqlite3') },
    });
    let copied = false;
    worker.once('message', (all: boolean) => (copied = all));
    // An error ends the worker and is emitted before its exit, so a failed checkpoint has rejected by then.
    worker.once('error', reject);
    worker.once('exit', code =>
      code === 0 ? resolve(copied) : reject(new Error(`SQLite checkpoint worker exited with code ${code}`)),
    );
  });
  const settled = checkpoint.then(
    () => undefined,
    () => undefined,
  );
  underWay.set(file, settled);
  return checkpoint;
}
