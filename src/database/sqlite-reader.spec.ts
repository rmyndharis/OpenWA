import { spawnSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { openWalDataSource } from '../../test/helpers/main-thread-statements';

/** Runs `script` in a process of its own, as a boot hook runs: with nothing else holding the event loop. */
function alone(script: string, file: string, timeout = 60_000) {
  return spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', script, file], {
    cwd: path.resolve(__dirname, '../..'),
    encoding: 'utf8',
    timeout,
  });
}

// A reader kept for later reads is not what keeps the process running, but a read waiting for its answer is: a boot
// hook that awaits one, with nothing else holding the event loop, must not let the process exit before it is answered.
describe('a background reader thread', () => {
  const open = `const { openSqliteReader } = require('./src/database/sqlite-reader');`;

  it('keeps the process alive while a read it was asked waits for the answer, and lets it exit after', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const run = alone(
        `${open}
        (async () => {
          const reader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
          const { rows } = await reader.request('query', { sql: 'SELECT 7 AS n', params: [] });
          console.log(JSON.stringify(rows));
        })();`,
        String(dataSource.options.database),
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: '[{"n":7}]', status: 0 });
    } finally {
      await close();
    }
  });

  it('keeps the process alive until it has reported that the file could not be opened', () => {
    const run = alone(
      `${open}
      openSqliteReader(process.argv[1], { transaction: false, background: true }).then(
        () => console.log('opened'),
        error => console.log('failed: ' + error.message),
      );`,
      path.join(os.tmpdir(), `owa-missing-${process.pid}-${Date.now()}.sqlite`),
    );

    expect({ output: run.stdout.trim().slice(0, 7), status: run.status }).toEqual({ output: 'failed:', status: 0 });
  });

  // The thread ends after the statement it is on: whoever waits for that must not be left behind by the process.
  it('keeps the process alive until it has been closed', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const run = alone(
        `${open}
        (async () => {
          const reader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
          await reader.request('query', { sql: 'SELECT 1', params: [] });
          await reader.close();
          console.log('closed');
        })();`,
        String(dataSource.options.database),
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: 'closed', status: 0 });
    } finally {
      await close();
    }
  });

  // A shutdown waits for the reader to close before it checkpoints the file: the statement in flight is waited for, as
  // nothing can cut it short, but the reads still queued behind it are not run.
  it('ends after the statement in flight when closed, without running the reads queued behind it', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const run = alone(
        `${open}
        const count = n => 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ' + n + ') ' +
          'SELECT count(*) AS n FROM c';
        (async () => {
          const reader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
          const reads = [1e7, 1e13].map(n => reader.request('query', { sql: count(n), params: [] }));
          for (const read of reads) read.catch(() => undefined);
          await reader.close();
          console.log('closed');
        })();`,
        String(dataSource.options.database),
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: 'closed', status: 0 });
    } finally {
      await close();
    }
  });

  // A request the thread cannot be sent waits for no answer, so it must not keep the thread, and the process, up.
  it('lets the process exit after a request that could not be sent', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const run = alone(
        `${open}
        (async () => {
          const reader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
          try {
            await reader.request('query', { sql: 'SELECT ?', params: [() => 1] });
          } catch (error) {
            console.log('refused');
          }
        })();`,
        String(dataSource.options.database),
        20_000,
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: 'refused', status: 0 });
    } finally {
      await close();
    }
  });
});
