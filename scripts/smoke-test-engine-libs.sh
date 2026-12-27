#!/bin/sh
# Smoke test: load both WhatsApp engine libraries inside the built image, the way a session does.
# Usage: OPENWA_SMOKE_IMAGE=<image> [OPENWA_SMOKE_PLATFORM=linux/arm64] ./scripts/smoke-test-engine-libs.sh
# Requires Docker. Needs no network and no WhatsApp account.
#
# Booting the image proves neither engine works. Baileys is ESM and imported lazily on the first
# session start, so a patch the Dockerfile applies to it, or a dependency missing on one
# architecture, only fails once a user starts a session. whatsapp-web.js loads at boot, but the
# browser it drives is launched per session and differs by architecture (Chrome for Testing on
# amd64, Debian's chromium on arm64). Each probe runs through the real entrypoint, so it executes
# as the openwa user with the directories the entrypoint prepares.
#
# Two more checks close the script: the image carries no TypeScript toolchain, and the migration CLI
# the runbooks drive still runs without one. On linux/arm64, it also verifies that Debian's chromium
# major matches Dockerfile's EXPECTED_ARM64_CHROMIUM_MAJOR pin.
set -e

IMAGE="${OPENWA_SMOKE_IMAGE:?set OPENWA_SMOKE_IMAGE to the image under test}"
if [ -n "${OPENWA_SMOKE_PLATFORM:-}" ]; then
  set -- --platform "$OPENWA_SMOKE_PLATFORM"
  LABEL="$OPENWA_SMOKE_PLATFORM"
else
  set --
  LABEL="host platform"
fi

echo "==> [$LABEL] Importing @whiskeysockets/baileys with ENGINE_TYPE=baileys..."
# The names the Baileys adapter reads from the module. A rename upstream, or a patched file that no
# longer parses, fails here instead of on a user's first session.
docker run --rm "$@" -e ENGINE_TYPE=baileys "$IMAGE" node -e "
import('@whiskeysockets/baileys')
  .then(m => {
    const used = ['default', 'initAuthCreds', 'makeCacheableSignalKeyStore', 'fetchLatestBaileysVersion',
      'fetchLatestWaWebVersion', 'normalizeMessageContent', 'extractMessageContent', 'getContentType',
      'downloadMediaMessage', 'BufferJSON', 'proto', 'DisconnectReason', 'S_WHATSAPP_NET', 'ALL_WA_PATCH_NAMES',
      'CALL_VIDEO_PREFIX', 'CALL_AUDIO_PREFIX', 'isRealMessage', 'decryptPollVote', 'USyncQuery', 'USyncUser',
      'prepareWAMessageMedia', 'getChatId', 'jidNormalizedUser', 'isLidUser', 'getKeyAuthor',
      'decryptEventResponse', 'isWhatsAppMediaHost', 'getUrlFromDirectPath', 'isJidNewsletter',
      'getHttpStream', 'aesEncryptGCM', 'decryptConditionalRevealMessage', 'pendingScheduledMessageCacheKey',
      'orphanRevealKeyCacheKey', 'cancelledScheduledMessageCacheKey', 'getMessageSecretKeyId'];
    const missing = used.filter(name => m[name] === undefined);
    if (missing.length > 0 || typeof m.default !== 'function') throw new Error('missing exports: ' + missing.join(', '));
    console.log('PASS: Baileys loaded with every export the adapter uses');
  })
  .catch(error => { console.error('FAIL:', error); process.exit(1); });
"

# A platform other than the Docker daemon's own runs under user-mode emulation (for example during
# a local cross-platform smoke check; CI and release build and smoke both amd64 and arm64 natively),
# where a full browser launch is slow and unreliable. There the probe executes the browser binary
# instead, which still fails on a missing shared library or a binary built for the wrong
# architecture. The daemon's own platform gets the full launch.
NATIVE="linux/$(docker version --format '{{.Server.Arch}}')"
if [ -n "${OPENWA_SMOKE_PLATFORM:-}" ] && [ "$OPENWA_SMOKE_PLATFORM" != "$NATIVE" ]; then
  echo "==> [$LABEL] Loading whatsapp-web.js and running the image's browser binary (emulated, no launch)..."
  docker run --rm "$@" "$IMAGE" sh -c "node -e \"require('whatsapp-web.js')\" && \"\$PUPPETEER_EXECUTABLE_PATH\" --version"
  echo "PASS: whatsapp-web.js loaded and the browser binary runs"
else
  echo "==> [$LABEL] Loading whatsapp-web.js, launching the image's browser, and verifying LevelDB IndexedDB..."
  # The same launch options the engine uses by default (configuration.ts + wwebjs-lifecycle.ts):
  # PUPPETEER_EXECUTABLE_PATH, default PUPPETEER_ARGS, and the LevelDB IndexedDB rollout stage
  # against a fresh profile so a Chrome major that stops honouring the flag fails here.
  docker run --rm "$@" "$IMAGE" node -e "
  const fs = require('fs');
  const http = require('http');
  const os = require('os');
  const path = require('path');
  const { Client } = require('whatsapp-web.js');
  (async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-idb-smoke-'));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><body>openwa-idb-smoke</body></html>');
    });
    let browser;
    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      browser = await require('puppeteer').launch({
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
        userDataDir: profileDir,
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--enable-features=IdbSqliteOnDiskRollout:stage/UseLevelDbForNewStores',
        ],
      });
      console.log('PASS: browser launched: ' + (await browser.version()));
      const page = await browser.newPage();
      await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'domcontentloaded' });
      await page.evaluate(async () => {
        await new Promise((resolve, reject) => {
          const req = indexedDB.open('openwa-smoke', 1);
          req.onupgradeneeded = () => {
            req.result.createObjectStore('kv');
          };
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('kv', 'readwrite');
            tx.objectStore('kv').put('ok', 'probe');
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => reject(tx.error);
          };
        });
      });
      await Client.prototype.destroy.call({ pupBrowser: browser, authStrategy: { destroy: async () => {} } });
      if (browser.connected) throw new Error('whatsapp-web.js destroy left the browser connected');
      browser = null;
      console.log('PASS: whatsapp-web.js destroy closed the browser');
      const entries = fs.readdirSync(profileDir, { recursive: true }).map(String);
      if (!entries.some(entry => entry.endsWith('.indexeddb.leveldb'))) {
        throw new Error('Expected *.indexeddb.leveldb in fresh Chrome profile, found: ' + entries.join(', '));
      }
      console.log('PASS: browser created LevelDB IndexedDB store with IdbSqliteOnDiskRollout:stage/UseLevelDbForNewStores');
    } finally {
      if (browser && browser.connected) await browser.close().catch(() => {});
      await new Promise(resolve => server.close(resolve)).catch(() => {});
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  })().catch(error => { console.error('FAIL:', error); process.exit(1); });
  "
fi

echo "==> [$LABEL] Checking the image carries no TypeScript toolchain or global npm..."
# npm ci --omit=dev keeps typescript and ts-node, which are devDependencies and also optional peers of
# typeorm and valibot, so the Dockerfile removes them with their bin links, and strips global npm, npx,
# and corepack after install. Nothing loads any of them at run time. find lists a bin link that a removal
# left dangling, which a test for existence would call absent.
LEFTOVER=$(docker run --rm "$@" "$IMAGE" find node_modules node_modules/.bin /usr/local/lib/node_modules /usr/local/bin -maxdepth 1 \
  '(' -name typescript -o -name 'ts-node*' -o -name ts-script -o -name tsc -o -name tsserver -o -name npm -o -name npx -o -name corepack ')')
if [ -n "$LEFTOVER" ]; then
  echo "FAIL: the image still carries the TypeScript toolchain or global npm:" >&2
  printf '%s\n' "$LEFTOVER" >&2
  exit 1
fi
echo "PASS: no typescript, ts-node, or global npm in the image"

echo "==> [$LABEL] Running the migration CLI the runbooks use (node --run migration:show:prod)..."
# The plain typeorm CLI on the compiled data source, invoked via Node's built-in script runner without npm.
# An empty database lists every migration as pending.
# The pattern is not anchored: the CLI underlines each line where the environment advertises color.
MIGRATIONS=$(docker run --rm "$@" "$IMAGE" node --run migration:show:prod)
if ! printf '%s\n' "$MIGRATIONS" | grep -q '\[ \] '; then
  echo "FAIL: node --run migration:show:prod listed no pending migration on an empty database:" >&2
  printf '%s\n' "$MIGRATIONS" >&2
  exit 1
fi
echo "PASS: the migration CLI lists the compiled migrations without ts-node or npm"

if [ "${OPENWA_SMOKE_PLATFORM:-$NATIVE}" = linux/arm64 ]; then
  echo "==> [$LABEL] Checking arm64 chromium major against Dockerfile pin..."
  PINNED=$(sed -n 's/^ARG EXPECTED_ARM64_CHROMIUM_MAJOR=\([0-9][0-9]*\)$/\1/p' "$(dirname "$0")/../Dockerfile")
  ACTUAL=$(docker run --rm "$@" "$IMAGE" dpkg-query -W -f='${Version}' chromium | sed -E 's/^[0-9]+://; s/\..*//')
  if [ -z "$PINNED" ] || [ "$ACTUAL" != "$PINNED" ]; then
    echo "FAIL: [$LABEL] chromium major is '${ACTUAL:-unknown}', the Dockerfile pins '${PINNED:-none}': bump EXPECTED_ARM64_CHROMIUM_MAJOR with a CHANGELOG upgrade note" >&2
    exit 1
  fi
  echo "PASS: [$LABEL] chromium major $ACTUAL matches the Dockerfile pin"
fi

echo ""
echo "Engine library smoke passed on $LABEL"
