import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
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
  it('ends after the statement in flight when closed, without running the reads queued behind it', () => {
    const file = path.join(os.tmpdir(), `owa-reader-close-${process.pid}-${Date.now()}.sqlite`);
    try {
      const run = alone(
        `const Database = require('better-sqlite3');
        ${open}
        const file = process.argv[1];
        // Out of WAL mode a read holds the file until its statement ends, and no commit can take it meanwhile.
        const probe = new Database(file, { timeout: 0 });
        probe.exec('CREATE TABLE t (x)');
        const reading = () => {
          try {
            probe.exec('BEGIN IMMEDIATE; INSERT INTO t VALUES (1); COMMIT');
            return false;
          } catch (error) {
            if (probe.inTransaction) probe.exec('ROLLBACK');
            if (error.code !== 'SQLITE_BUSY') throw error;
            return true;
          }
        };
        const count = n => 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ' + n + ') ' +
          'SELECT count(*) + (SELECT count(*) FROM t) AS n FROM c';
        (async () => {
          const reader = await openSqliteReader(file, { transaction: false, background: true });
          const reads = [1e7, 1e13].map(n => reader.request('query', { sql: count(n), params: [] }));
          for (const read of reads) read.catch(() => undefined);
          while (!reading()) await new Promise(resolve => setTimeout(resolve, 5));
          await reader.close();
          console.log(reading() ? 'closed while reading' : 'closed');
        })();`,
        file,
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: 'closed', status: 0 });
    } finally {
      for (const leftover of [file, `${file}-journal`]) rmSync(leftover, { force: true });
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

  it('applies a 30000 ms busy_timeout by default and honors an explicit busyTimeoutMs override', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const run = alone(
        `${open}
        (async () => {
          const defaultReader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
          const { rows: dRows } = await defaultReader.request('query', { sql: 'PRAGMA busy_timeout', params: [] });
          await defaultReader.close();
          const customReader = await openSqliteReader(process.argv[1], {
            transaction: false,
            background: true,
            busyTimeoutMs: 12345,
          });
          const { rows: cRows } = await customReader.request('query', { sql: 'PRAGMA busy_timeout', params: [] });
          await customReader.close();
          console.log(JSON.stringify([dRows[0].timeout, cRows[0].timeout]));
        })();`,
        String(dataSource.options.database),
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: '[30000,12345]', status: 0 });
    } finally {
      await close();
    }
  });

  it('falls back to 30000 ms for fractional, overflow, negative, or non-finite busyTimeoutMs and honors 32-bit bounds', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const run = alone(
        `${open}
        (async () => {
          const cases = [12.5, 0x80000000, Number.MAX_SAFE_INTEGER, -1, Number.NaN, Number.POSITIVE_INFINITY, 0, 0x7fffffff];
          const results = [];
          for (const busyTimeoutMs of cases) {
            const reader = await openSqliteReader(process.argv[1], {
              transaction: false,
              background: true,
              busyTimeoutMs,
            });
            const { rows } = await reader.request('query', { sql: 'PRAGMA busy_timeout', params: [] });
            await reader.close();
            results.push(rows[0].timeout);
          }
          console.log(JSON.stringify(results));
        })();`,
        String(dataSource.options.database),
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({
        output: '[30000,30000,30000,30000,30000,30000,0,2147483647]',
        status: 0,
      });
    } finally {
      await close();
    }
  });

  it('does not inherit parent execArgv or NODE_OPTIONS preloads in reader or checkpoint worker threads', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'owa-worker-execargv-'));
    try {
      const markerFile = path.join(tempDir, 'preload-runs.log');
      const preloadFile = path.join(tempDir, 'preload.js');
      const nodeOptionsPreloadFile = path.join(tempDir, 'node-options-preload.js');
      writeFileSync(
        preloadFile,
        `const fs = require('fs');
        const { threadId } = require('node:worker_threads');
        fs.appendFileSync(${JSON.stringify(markerFile)}, 'exec:' + String(threadId) + '\\n');\n`,
      );
      writeFileSync(
        nodeOptionsPreloadFile,
        `const fs = require('fs');
        const { threadId } = require('node:worker_threads');
        fs.appendFileSync(${JSON.stringify(markerFile)}, 'env:' + String(threadId) + '\\n');\n`,
      );
      const run = spawnSync(
        process.execPath,
        [
          '-r',
          'ts-node/register/transpile-only',
          '-r',
          preloadFile,
          '-e',
          `const { openSqliteReader } = require('./src/database/sqlite-reader');
          const { checkpointOffThread } = require('./src/database/sqlite-checkpoint');
          (async () => {
            const reader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
            const { rows } = await reader.request('query', { sql: 'SELECT 1 AS ok', params: [] });
            await reader.close();
            await checkpointOffThread(process.argv[1]);
            console.log(JSON.stringify(rows));
          })();`,
          String(dataSource.options.database),
        ],
        {
          cwd: path.resolve(__dirname, '../..'),
          env: { ...process.env, NODE_OPTIONS: `-r ${nodeOptionsPreloadFile}` },
          encoding: 'utf8',
          timeout: 60_000,
        },
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: '[{"ok":1}]', status: 0 });
      expect(readFileSync(markerFile, 'utf8').trim().split('\n').sort()).toEqual(['env:0', 'exec:0']);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      await close();
    }
  });
});
