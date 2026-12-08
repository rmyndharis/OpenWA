'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const { applyBackport, isApplied, ANCHOR, FIX, IMPORT } = require('./patch-baileys-ciphertext-retry.js');

const PROCESS = path.join('lib', 'Utils', 'process-message.js');
const INSTALLED = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys', PROCESS);
const BEFORE = `${IMPORT}const processMessage = async () => {\n${ANCHOR}        mark();\n    }\n};\n`;
const AFTER = `${IMPORT}const processMessage = async () => {\n${FIX}        mark();\n    }\n};\n`;

function makeDependency(t, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ciphertext-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, PROCESS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return { root, file };
}

test('leaves a CIPHERTEXT stub out of the idempotency guard', t => {
  const { root, file } = makeDependency(t, BEFORE);

  assert.deepEqual(applyBackport(root), {
    skipped: false,
    note: 'a message that decrypts after a CIPHERTEXT stub is processed, not skipped',
  });
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER);
});

test('is idempotent once the fix is present', t => {
  const { root, file } = makeDependency(t, AFTER);

  assert.deepEqual(applyBackport(root), {
    skipped: true,
    reason: 'installed Baileys already processes a message that decrypts after a stub',
  });
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER);
});

test('reports the patch as applied only once the transform has run', t => {
  const { root } = makeDependency(t, BEFORE);

  assert.equal(isApplied(root), false);
  applyBackport(root);
  assert.equal(isApplied(root), true);
});

test('rejects an unknown shape without changing it', t => {
  for (const source of ['const processMessage = async () => {};\n', AFTER + ANCHOR, BEFORE.replace(IMPORT, '')]) {
    const { root, file } = makeDependency(t, source);
    assert.throws(() => applyBackport(root), /unsupported lib\/Utils\/process-message\.js shape/);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

test('a missing file is an error, and an unreadable tree reads as applied', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ciphertext-retry-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.throws(() => applyBackport(root), /not found/);
  assert.equal(isApplied(root), true);
});

/** The installed module as the library ships it, whether or not this tree has been patched already. */
function pristineInstalled() {
  const source = fs.readFileSync(INSTALLED, 'utf8');
  return source.includes(FIX) ? source.replace(FIX, ANCHOR) : source;
}

/** Loads a copy of the module from a temporary file, its imports pointed back at the installed library. */
async function loadProcessMessage(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ciphertext-retry-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resolve = createRequire(INSTALLED).resolve;
  const file = path.join(dir, 'process-message.mjs');
  fs.writeFileSync(
    file,
    source.replace(/from '([^']+)'/g, (_, spec) => {
      const target = spec.startsWith('.') ? path.resolve(path.dirname(INSTALLED), spec) : resolve(spec);
      return `from '${pathToFileURL(target).href}'`;
    }),
  );
  return (await import(pathToFileURL(file).href)).default;
}

/** Hands processMessage a message that failed to decrypt, then the copy of it that decrypted. */
async function deliverStubThenMessage(processMessage) {
  const key = { remoteJid: '628111000000@s.whatsapp.net', fromMe: false, id: 'RETRIED' };
  const cache = new Map();
  const processedMessageCache = {
    get: async id => cache.get(id),
    set: async (id, value) => void cache.set(id, value),
    del: async id => void cache.delete(id),
  };
  const emitted = [];
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
  const context = {
    processedMessageCache,
    ev: { emit: (event, value) => emitted.push([event, value]) },
    creds: { me: { id: '628999000000:1@s.whatsapp.net' } },
    logger: quiet,
    options: {},
    getMessage: async () => undefined,
  };
  await processMessage(
    { key, messageTimestamp: 1700000000, messageStubType: 2, messageStubParameters: ['No session'] },
    context,
  );
  await processMessage({ key, messageTimestamp: 1700000000, message: { conversation: 'hello' } }, context);
  return emitted.filter(([event]) => event === 'chats.update').map(([, chats]) => chats[0]);
}

test(
  'the installed processMessage handles the copy that decrypts after its stub once patched, and skips it unpatched',
  { skip: !fs.existsSync(INSTALLED) },
  async t => {
    const pristine = pristineInstalled();
    const { root, file } = makeDependency(t, pristine);
    applyBackport(root);

    const patched = await deliverStubThenMessage(await loadProcessMessage(t, fs.readFileSync(file, 'utf8')));
    assert.deepEqual(
      patched.map(chat => chat.unreadCount),
      [1],
    );
    // The control: the library as shipped never processes that copy, so it counts nothing as unread.
    assert.deepEqual(await deliverStubThenMessage(await loadProcessMessage(t, pristine)), []);
  },
);
