#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { constants as osConstants } from 'node:os';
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
const child = spawn(
  process.execPath,
  [cliPath, 'test', '--config=playwright.config.ts', ...process.argv.slice(2)],
  { cwd: dashboardDir, stdio: 'inherit', env: { ...process.env, E2E_PORT: e2ePort } },
);

const forwardSignal = signal => {
  if (!child.killed) {
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  }
};
process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.on('error', err => {
  console.error('Failed to launch Playwright:', err);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    const signum = osConstants.signals[signal] ?? 0;
    process.exit(signum > 0 ? 128 + signum : 1);
  }
  process.exit(code ?? 1);
});
