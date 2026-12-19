#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const res = spawnSync(
  process.execPath,
  [cliPath, 'test', '--config=playwright.config.ts', ...process.argv.slice(2)],
  { cwd: dashboardDir, stdio: 'inherit' },
);
process.exit(res.status ?? 1);
