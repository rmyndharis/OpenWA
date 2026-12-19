#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLAYWRIGHT_VERSION = '1.66.1';
const dashboardDir = dirname(dirname(fileURLToPath(import.meta.url)));
const localRequire = createRequire(import.meta.url);

function resolvePlaywrightDir() {
  try {
    return dirname(dirname(localRequire.resolve('@playwright/test/package.json')));
  } catch {
    // Install into an isolated cache directory so dashboard/package-lock.json stays untouched.
    const cacheDir = join(tmpdir(), `openwa-playwright-${PLAYWRIGHT_VERSION}`);
    const pkgJson = join(cacheDir, 'node_modules', '@playwright', 'test', 'package.json');
    if (!existsSync(pkgJson)) {
      mkdirSync(cacheDir, { recursive: true });
      execFileSync(
        'npm',
        ['install', '--no-save', '--no-package-lock', '--ignore-scripts', `@playwright/test@${PLAYWRIGHT_VERSION}`],
        { cwd: cacheDir, stdio: 'inherit' },
      );
    }
    return join(cacheDir, 'node_modules');
  }
}

const nodeModulesDir = resolvePlaywrightDir();
const pwRequire = createRequire(join(nodeModulesDir, '_anchor.js'));
const { chromium } = pwRequire('playwright');
const cliPath = pwRequire.resolve('@playwright/test/cli');

if (!existsSync(chromium.executablePath()) || process.env.PW_INSTALL_BROWSER === '1') {
  const args = [cliPath, 'install'];
  if (process.env.CI === 'true' && process.platform === 'linux') {
    args.push('--with-deps');
  }
  args.push('chromium');
  execFileSync(process.execPath, args, { cwd: dashboardDir, stdio: 'inherit' });
}

const loaderPath = join(dashboardDir, 'e2e', 'playwright-loader.mjs');
const env = {
  ...process.env,
  OPENWA_PLAYWRIGHT_NODE_MODULES: nodeModulesDir,
  NODE_PATH: process.env.NODE_PATH ? `${nodeModulesDir}:${process.env.NODE_PATH}` : nodeModulesDir,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${loaderPath}`].filter(Boolean).join(' '),
};
const res = spawnSync(
  process.execPath,
  [cliPath, 'test', '--config=playwright.config.ts', ...process.argv.slice(2)],
  { cwd: dashboardDir, env, stdio: 'inherit' },
);
process.exit(res.status ?? 1);
