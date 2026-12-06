import { spawnSync } from 'child_process';
import * as path from 'path';
import { openWalDataSource } from '../../test/helpers/main-thread-statements';

// A reader kept for later reads is not what keeps the process running, but a read waiting for its answer is: a boot
// hook that awaits one, with nothing else holding the event loop, must not let the process exit before it is answered.
describe('a background reader thread', () => {
  it('keeps the process alive while a read it was asked waits for the answer, and lets it exit after', async () => {
    const { dataSource, close } = await openWalDataSource([]);
    try {
      const script = `
        const { openSqliteReader } = require('./src/database/sqlite-reader');
        (async () => {
          const reader = await openSqliteReader(process.argv[1], { transaction: false, background: true });
          const { rows } = await reader.request('query', { sql: 'SELECT 7 AS n', params: [] });
          console.log(JSON.stringify(rows));
        })();
      `;

      const run = spawnSync(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', '-e', script, String(dataSource.options.database)],
        { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 60_000 },
      );

      expect({ output: run.stdout.trim(), status: run.status }).toEqual({ output: '[{"n":7}]', status: 0 });
    } finally {
      await close();
    }
  });
});
