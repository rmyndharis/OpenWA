'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { applyBackport, isApplied, ANCHOR, FIX } = require('./patch-wwebjs-chat-removed.js');

// The real shape around the anchor: the removed-chat binding, then the archive one, which looks its chat up too.
const ARCHIVE =
  "            'onArchiveChatEvent',\n            async (chat, currState, prevState) => {\n" +
  '                const _chat = await this.getChatById(chat.id);\n';
const BEFORE = `${ANCHOR}\n                this.emit(Events.CHAT_REMOVED, _chat);\n            },\n        );\n${ARCHIVE}`;
const AFTER = `${FIX}\n                this.emit(Events.CHAT_REMOVED, _chat);\n            },\n        );\n${ARCHIVE}`;

function makeDependency(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-chat-removed-'));
  const client = path.join(root, 'src', 'Client.js');
  fs.mkdirSync(path.dirname(client), { recursive: true });
  fs.writeFileSync(client, source);
  return { root, client };
}

test('builds the removed chat from the model it was handed, leaving the archive lookup alone', () => {
  const { root, client } = makeDependency(`head\n${BEFORE}tail\n`);

  const result = applyBackport(root);

  assert.deepEqual(result, { skipped: false, note: 'chat_removed reports the removed chat without creating it again' });
  assert.equal(fs.readFileSync(client, 'utf8'), `head\n${AFTER}tail\n`);
});

test('is idempotent once the fix is present', () => {
  const { root, client } = makeDependency(`head\n${AFTER}tail\n`);
  const original = fs.readFileSync(client, 'utf8');

  assert.deepEqual(applyBackport(root), {
    skipped: true,
    reason: 'installed whatsapp-web.js already reports a removed chat from its model',
  });
  assert.equal(fs.readFileSync(client, 'utf8'), original);
});

test('reports the patch as applied only once the transform has run', () => {
  const { root } = makeDependency(`head\n${BEFORE}tail\n`);

  assert.equal(isApplied(root), false);
  applyBackport(root);
  assert.equal(isApplied(root), true);
});

test('rejects an unknown dependency shape without changing it', () => {
  const { root, client } = makeDependency("this.emit(Events.CHAT_REMOVED, chat);\n");
  const original = fs.readFileSync(client, 'utf8');

  assert.throws(() => applyBackport(root), /unsupported Client\.js shape/);
  assert.equal(fs.readFileSync(client, 'utf8'), original);
});

test('rejects a fix present alongside the anchor without changing it', () => {
  const { root, client } = makeDependency(`${AFTER}${BEFORE}`);
  const original = fs.readFileSync(client, 'utf8');

  assert.throws(() => applyBackport(root), /unsupported Client\.js shape/);
  assert.equal(fs.readFileSync(client, 'utf8'), original);
});

test('the patched handler emits the chat it was handed and never looks one up', async () => {
  // The handler as the patch leaves it, run against a client whose lookup would create the chat again.
  const { root, client } = makeDependency(`head\n${BEFORE}tail\n`);
  applyBackport(root);
  const patched = fs.readFileSync(client, 'utf8');
  const start = patched.indexOf('async (chat) => {');
  const end = patched.indexOf('            },\n', start);
  const body = patched.slice(start, end) + '}';
  const emitted = [];
  let lookups = 0;
  const self = {
    emit: (event, chat) => emitted.push({ event, chat }),
    getChatById: async () => {
      lookups += 1;
      return { recreated: true };
    },
  };
  const ChatFactory = { create: (clientArg, data) => ({ from: data, client: clientArg }) };
  const handler = vm.runInNewContext(`(function () { return ${body}; })`, {
    ChatFactory,
    Events: { CHAT_REMOVED: 'chat_removed' },
  }).call(self);

  const model = { id: { _serialized: '1@c.us' }, archive: true, isMuted: true };
  await handler(model);
  await handler(null);

  assert.equal(lookups, 0);
  assert.deepEqual(emitted, [
    { event: 'chat_removed', chat: { from: model, client: self } },
    { event: 'chat_removed', chat: undefined },
  ]);
});

test('applies to a copy of the installed whatsapp-web.js, or finds it applied there already', () => {
  // The fixtures above are built from this patcher's own find strings, so they pass just the same once the
  // library stops containing them. A copy of the installed file does not.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-chat-removed-installed-'));
  const file = path.join('src', 'Client.js');
  fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js', file), path.join(dir, file));
  applyBackport(dir);
  assert.equal(isApplied(dir), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
