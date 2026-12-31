/**
 * Post-install hook (npm `postinstall`).
 *
 * Eighteen conditional steps, each skipped when its target is absent so the hook is a no-op where the
 * piece is missing (the Docker builder stage copies package*.json long before any source):
 *
 *   1. `npm ci` inside dashboard/ when dashboard/ exists (unless `OPENWA_SKIP_DASHBOARD_POSTINSTALL`
 *      is `1` or `true` for backend-only CI jobs): the dashboard carries its own lockfile and
 *      the root install would otherwise leave it without dependencies. We invoke `npm ci` directly
 *      via `process.execPath` and `npm_execpath` when `npm_execpath` points to `npm-cli.*`
 *      (avoiding `shell: true`, falling back to `npm` / `npm.cmd` when `npm_execpath` is absent
 *      or points to another package manager such as pnpm, yarn, or bun) with any
 *      `npm_config_allow_scripts`
 *      environment variable stripped so that npm 11 does not reject `allow-scripts=true` from user
 *      `.npmrc` with EALLOWSCRIPTS. A failure here MUST abort the install: the old inline hook
 *      swallowed spawnSync's exit status, so a red dashboard install still reported `npm install`
 *      success and the breakage surfaced only at build/run time.
 *   2. `node scripts/patch-wwebjs-newsletter-preview.js --best-effort` when present. The production
 *      Docker stage runs it again without best-effort, making dependency drift a build failure.
 *   3. `node scripts/patch-wwebjs-status.js --best-effort` when present: the status posting
 *      repairs, gated the same way as step 2.
 *   4. `node scripts/patch-wwebjs-ready-sync.js --best-effort` when present: the readiness
 *      marker, gated the same way.
 *   5. `node scripts/patch-wwebjs-media-id.js --best-effort` when present, stripping the media
 *      model's private id from the outgoing message so media sends work again, gated the same way.
 *   6. `node scripts/patch-wwebjs-send-error.js --best-effort` when present, making a failed send
 *      report what the page threw instead of `t: t`, gated the same way.
 *   7. `node scripts/patch-baileys-pairing.js --best-effort` when present, stopping the QR timer
 *      once `creds.me` is set, clearing prior timers, and guarding closed-socket refresh. Steps 7-14 are the
 *      Baileys patches. Every patcher runs whenever its script is present, whatever ENGINE_TYPE is set to.
 *   8. `node scripts/patch-baileys-status-ack.js --best-effort` when present, decoding and
 *      acknowledging the top-level `<status>` stanza, so its status is delivered and the server stops
 *      ending the stream over it.
 *   9. `node scripts/patch-baileys-event-buffer.js --best-effort` when present, so the library's
 *      event buffer keeps every group update, history sync lid to phone pair and RSVP it holds, hands a
 *      message over as it was sent when its edit arrives with it, and lets no receipt take back another.
 *  10. `node scripts/patch-baileys-sync-actions.js --best-effort` when present, so every chat action of the
 *      app-state sync, a deletion included, reaches the adapter with its date.
 *  11. `node scripts/patch-baileys-own-catalog.js --best-effort` when present, so the account's own
 *      catalog is read from the API WhatsApp Web reads it from.
 *  12. `node scripts/patch-baileys-receipts.js --best-effort` when present, so the receipts of several
 *      recipients in one stanza are reported, and a message is sent again only to somebody it went to.
 *  13. `node scripts/patch-baileys-channel-changes.js --best-effort` when present, so the edit and the
 *      deletion of a channel post, and a post the account made elsewhere, are read as what they are.
 *  14. `node scripts/patch-baileys-ai-mark.js --best-effort` when present, so a live message keeps the
 *      mark WhatsApp puts on what the AI agent of a business wrote.
 *  15. `node scripts/patch-baileys-group-status.js --best-effort` when present, so an image, a video or
 *      a voice note posted to a group as a status names its media type.
 *  16. `node scripts/patch-wwebjs-puppeteer.js` when present. Browser teardown must use the
 *      connected getter required by Puppeteer 25; an unknown source shape aborts the install.
 *  17. `node scripts/patch-wwebjs-login-route.js --best-effort` when present, so a session not linked
 *      yet still gets a QR or pairing code on WhatsApp Web's /login/ page, gated the same way.
 *  18. `node scripts/patch-wwebjs-chat-removed.js --best-effort` when present, so a deleted chat is
 *      reported without whatsapp-web.js creating it again, gated the same way.
 *  19. `node scripts/patch-wwebjs-message-order.js --best-effort` when present, so messages of the same
 *      second keep their order in a chat or channel history, gated the same way.
 *
 * Structured with pure planning + injectable spawn, so the spec (scripts/postinstall.spec.js,
 * node:test) exercises every branch without a real npm run.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

/**
 * Sanitize an environment object for child invocations.
 *
 * npm 11 rejects `--allow-scripts` in project-scoped installs (`npm ci`, `npm install`) when it
 * originates from the environment (`npm_config_allow_scripts`) rather than `.npmrc` or
 * `package.json`. When a root install is invoked with `allow-scripts=true` in `.npmrc`, npm
 * exports that setting to the lifecycle environment as `npm_config_allow_scripts`. Stripping it
 * prevents nested npm executions (`npm run dashboard:ci` -> `cd dashboard && npm ci`) from
 * failing with EALLOWSCRIPTS while preserving the user's `.npmrc` configuration.
 */
function sanitizeEnv(env = process.env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (/^npm_config_allow[_-]scripts$/i.test(key)) {
      delete clean[key];
    }
  }
  return clean;
}

function shouldSkipDashboardInstall(env) {
  const raw = env.OPENWA_SKIP_DASHBOARD_POSTINSTALL;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function dashboardInstallStep(root, cleanEnv, platform = process.platform) {
  const cwd = path.join(root, 'dashboard');
  if (cleanEnv.npm_execpath && /(?:^|[\\/])npm-cli\.[cm]?js$/i.test(cleanEnv.npm_execpath)) {
    return {
      name: 'dashboard dependencies (npm ci)',
      command: process.execPath,
      args: [cleanEnv.npm_execpath, 'ci'],
      options: { stdio: 'inherit', cwd, env: cleanEnv },
    };
  }
  if (platform === 'win32') {
    return {
      name: 'dashboard dependencies (npm ci)',
      command: 'npm.cmd',
      args: ['ci'],
      options: { stdio: 'inherit', shell: true, cwd, env: cleanEnv },
    };
  }
  return {
    name: 'dashboard dependencies (npm ci)',
    command: 'npm',
    args: ['ci'],
    options: { stdio: 'inherit', cwd, env: cleanEnv },
  };
}

/** The steps to run for a given repo root, in order. */
function planSteps(root, env = process.env, platform = process.platform) {
  const cleanEnv = sanitizeEnv(env);
  const steps = [];
  if (fs.existsSync(path.join(root, 'dashboard')) && !shouldSkipDashboardInstall(cleanEnv)) {
    steps.push(dashboardInstallStep(root, cleanEnv, platform));
  }
  const previewPatcher = path.join(root, 'scripts', 'patch-wwebjs-newsletter-preview.js');
  if (fs.existsSync(previewPatcher)) {
    steps.push({
      name: 'whatsapp-web.js newsletter preview backport (scripts/patch-wwebjs-newsletter-preview.js --best-effort)',
      command: process.execPath,
      args: [previewPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const statusPatcher = path.join(root, 'scripts', 'patch-wwebjs-status.js');
  if (fs.existsSync(statusPatcher)) {
    steps.push({
      name: 'whatsapp-web.js status send repair (scripts/patch-wwebjs-status.js --best-effort)',
      command: process.execPath,
      args: [statusPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const readySyncPatcher = path.join(root, 'scripts', 'patch-wwebjs-ready-sync.js');
  if (fs.existsSync(readySyncPatcher)) {
    steps.push({
      name: 'whatsapp-web.js ready-sync repair (scripts/patch-wwebjs-ready-sync.js --best-effort)',
      command: process.execPath,
      args: [readySyncPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const mediaIdPatcher = path.join(root, 'scripts', 'patch-wwebjs-media-id.js');
  if (fs.existsSync(mediaIdPatcher)) {
    steps.push({
      name: 'whatsapp-web.js media send repair (scripts/patch-wwebjs-media-id.js --best-effort)',
      command: process.execPath,
      args: [mediaIdPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const sendErrorPatcher = path.join(root, 'scripts', 'patch-wwebjs-send-error.js');
  if (fs.existsSync(sendErrorPatcher)) {
    steps.push({
      name: 'whatsapp-web.js send error capture (scripts/patch-wwebjs-send-error.js --best-effort)',
      command: process.execPath,
      args: [sendErrorPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysPairingPatcher = path.join(root, 'scripts', 'patch-baileys-pairing.js');
  if (fs.existsSync(baileysPairingPatcher)) {
    steps.push({
      name: 'Baileys pairing refresh (scripts/patch-baileys-pairing.js --best-effort)',
      command: process.execPath,
      args: [baileysPairingPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysStatusAckPatcher = path.join(root, 'scripts', 'patch-baileys-status-ack.js');
  if (fs.existsSync(baileysStatusAckPatcher)) {
    steps.push({
      name: 'Baileys status stanza ack (scripts/patch-baileys-status-ack.js --best-effort)',
      command: process.execPath,
      args: [baileysStatusAckPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysEventBufferPatcher = path.join(root, 'scripts', 'patch-baileys-event-buffer.js');
  if (fs.existsSync(baileysEventBufferPatcher)) {
    steps.push({
      name: 'Baileys event buffer merges (scripts/patch-baileys-event-buffer.js --best-effort)',
      command: process.execPath,
      args: [baileysEventBufferPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysSyncActionsPatcher = path.join(root, 'scripts', 'patch-baileys-sync-actions.js');
  if (fs.existsSync(baileysSyncActionsPatcher)) {
    steps.push({
      name: 'Baileys app-state sync actions (scripts/patch-baileys-sync-actions.js --best-effort)',
      command: process.execPath,
      args: [baileysSyncActionsPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysOwnCatalogPatcher = path.join(root, 'scripts', 'patch-baileys-own-catalog.js');
  if (fs.existsSync(baileysOwnCatalogPatcher)) {
    steps.push({
      name: 'Baileys own catalog reads (scripts/patch-baileys-own-catalog.js --best-effort)',
      command: process.execPath,
      args: [baileysOwnCatalogPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysReceiptsPatcher = path.join(root, 'scripts', 'patch-baileys-receipts.js');
  if (fs.existsSync(baileysReceiptsPatcher)) {
    steps.push({
      name: 'Baileys receipts (scripts/patch-baileys-receipts.js --best-effort)',
      command: process.execPath,
      args: [baileysReceiptsPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysChannelChangesPatcher = path.join(root, 'scripts', 'patch-baileys-channel-changes.js');
  if (fs.existsSync(baileysChannelChangesPatcher)) {
    steps.push({
      name: 'Baileys channel post changes (scripts/patch-baileys-channel-changes.js --best-effort)',
      command: process.execPath,
      args: [baileysChannelChangesPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysAiMarkPatcher = path.join(root, 'scripts', 'patch-baileys-ai-mark.js');
  if (fs.existsSync(baileysAiMarkPatcher)) {
    steps.push({
      name: 'Baileys AI agent mark (scripts/patch-baileys-ai-mark.js --best-effort)',
      command: process.execPath,
      args: [baileysAiMarkPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const baileysGroupStatusPatcher = path.join(root, 'scripts', 'patch-baileys-group-status.js');
  if (fs.existsSync(baileysGroupStatusPatcher)) {
    steps.push({
      name: 'Baileys group status media type (scripts/patch-baileys-group-status.js --best-effort)',
      command: process.execPath,
      args: [baileysGroupStatusPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const puppeteerPatcher = path.join(root, 'scripts', 'patch-wwebjs-puppeteer.js');
  if (fs.existsSync(puppeteerPatcher)) {
    steps.push({
      name: 'whatsapp-web.js Puppeteer compatibility (scripts/patch-wwebjs-puppeteer.js)',
      command: process.execPath,
      args: [puppeteerPatcher],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const loginRoutePatcher = path.join(root, 'scripts', 'patch-wwebjs-login-route.js');
  if (fs.existsSync(loginRoutePatcher)) {
    steps.push({
      name: 'whatsapp-web.js /login/ route handling (scripts/patch-wwebjs-login-route.js --best-effort)',
      command: process.execPath,
      args: [loginRoutePatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const chatRemovedPatcher = path.join(root, 'scripts', 'patch-wwebjs-chat-removed.js');
  if (fs.existsSync(chatRemovedPatcher)) {
    steps.push({
      name: 'whatsapp-web.js removed chat report (scripts/patch-wwebjs-chat-removed.js --best-effort)',
      command: process.execPath,
      args: [chatRemovedPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  const messageOrderPatcher = path.join(root, 'scripts', 'patch-wwebjs-message-order.js');
  if (fs.existsSync(messageOrderPatcher)) {
    steps.push({
      name: 'whatsapp-web.js message order (scripts/patch-wwebjs-message-order.js --best-effort)',
      command: process.execPath,
      args: [messageOrderPatcher, '--best-effort'],
      options: { stdio: 'inherit', cwd: root, env: cleanEnv },
    });
  }
  return steps;
}

/** Human-readable failure cause from a spawnSync result. */
function failureReason(res) {
  if (res.error) return `failed to start — ${res.error.message}`;
  if (typeof res.status === 'number' && res.status !== 0) return `exit code ${res.status}`;
  if (res.signal) return `killed by ${res.signal}`;
  return null;
}

/**
 * Run the planned steps, stopping at the first failure. Returns the process exit code (0 = all
 * steps ran clean or were absent). `spawn` is injectable for tests.
 */
function run(root = ROOT, spawn = spawnSync, env = process.env) {
  const steps = planSteps(root, env);
  if (!steps.length) {
    console.log('postinstall: no dashboard/ or patch script present — nothing to do.');
    return 0;
  }
  for (const step of steps) {
    const res = spawn(step.command, step.args, step.options);
    const reason = failureReason(res ?? {});
    if (reason) {
      console.error(
        `postinstall: ${step.name} failed (${reason}). The install is INCOMPLETE — ` +
          'fix the error above and re-run `npm install`.',
      );
      return 1;
    }
  }
  return 0;
}

if (require.main === module) {
  process.exit(run());
}

module.exports = { sanitizeEnv, planSteps, failureReason, run, ROOT };
