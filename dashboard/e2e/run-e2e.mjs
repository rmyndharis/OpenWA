#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4173;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

const dashboardDir = dirname(dirname(fileURLToPath(import.meta.url)));
const distIndex = join(dashboardDir, 'dist', 'index.html');
if (!existsSync(distIndex)) {
  console.error('Missing dashboard/dist/index.html. Run `npm run build` inside dashboard/ first.');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { chromium } = require('@playwright/test');
const cliPath = require.resolve('@playwright/test/cli');

if (!existsSync(chromium.executablePath()) || process.env.PW_INSTALL_BROWSER === '1') {
  const args = [cliPath, 'install'];
  if (process.env.CI === 'true' && process.platform === 'linux') {
    args.push('--with-deps');
  }
  args.push('chromium');
  execFileSync(process.execPath, args, { cwd: dashboardDir, stdio: 'inherit' });
}

const e2ePort = process.env.E2E_PORT || String(await pickFreePort());
const res = spawnSync(
  process.execPath,
  [cliPath, 'test', '--config=playwright.config.ts', ...process.argv.slice(2)],
  { cwd: dashboardDir, stdio: 'inherit', env: { ...process.env, E2E_PORT: e2ePort } },
);
process.exit(res.status ?? 1);
