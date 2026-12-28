'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { applyBackport, isApplied, FILES, ANCHOR, FIX } = require('./patch-wwebjs-message-order.js');

const INSTALLED = path.join(__dirname, '..', 'node_modules', 'whatsapp-web.js');

function makeDependency(...sources) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-message-order-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  FILES.forEach((relative, index) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), sources[index]);
  });
  return root;
}

const read = root => FILES.map(relative => fs.readFileSync(path.join(root, relative), 'utf8'));

test('changes the comparison in both files and nothing else', () => {
  const root = makeDependency(`chat\n${ANCHOR}\ntail\n`, `channel\n${ANCHOR}\ntail\n`);

  assert.deepEqual(applyBackport(root), {
    skipped: false,
    note: 'messages of one second keep their order in a history cut to its limit',
  });
  assert.deepEqual(read(root), [`chat\n${FIX}\ntail\n`, `channel\n${FIX}\ntail\n`]);
});

test('is idempotent, and finishes a run that changed only one of the files', () => {
  const root = makeDependency(`chat\n${FIX}\n`, `channel\n${ANCHOR}\n`);

  assert.equal(isApplied(root), false);
  assert.equal(applyBackport(root).skipped, false);
  assert.deepEqual(read(root), [`chat\n${FIX}\n`, `channel\n${FIX}\n`]);
  assert.equal(isApplied(root), true);
  assert.deepEqual(applyBackport(root), {
    skipped: true,
    reason: 'installed whatsapp-web.js already keeps the order of messages of one second',
  });
});

for (const [label, source] of [
  ['an unknown shape', 'msgs.reverse();\n'],
  ['a fix beside the old comparison', `${ANCHOR}\n${FIX}\n`],
  ['the old comparison twice', `${ANCHOR}\n${ANCHOR}\n`],
]) {
  test(`rejects ${label} in either file without changing the other`, () => {
    for (const sources of [
      [source, ANCHOR],
      [ANCHOR, source],
    ]) {
      const root = makeDependency(...sources);
      assert.throws(() => applyBackport(root), /unsupported (Chat|Channel)\.js shape/);
      assert.deepEqual(read(root), sources);
      assert.equal(isApplied(root), false);
    }
  });
}

test('the installed library, patched, cuts a history to the newest messages in the order they were sent', async () => {
  // A copy of the installed files: the fixtures above are built from this patcher's own strings, so they would pass
  // just the same once the library stopped containing them. `fetchMessages` runs as the library wrote it.
  const root = makeDependency(...read(INSTALLED));
  applyBackport(root);
  assert.equal(isApplied(root), true);

  const seconds = [1, 2, 2, 2, 3, 3];
  const models = seconds.map((t, index) => ({ t, id: { fromMe: false }, index }));
  for (const source of read(root)) {
    const body = source.slice(source.indexOf('async fetchMessages(searchOptions) {'));
    const fetchMessages = vm.runInNewContext(`({ ${body.slice(0, body.indexOf('\n    }\n') + 6)} })`, {
      window: {
        WWebJS: { getChat: async () => ({ msgs: { getModelsArray: () => models } }), getMessageModel: m => m },
      },
      Message: function (client, model) {
        this.index = model.index;
      },
    }).fetchMessages;
    const self = { client: { pupPage: { evaluate: (page, ...args) => page(...args) } }, id: { _serialized: 'chat' } };
    const listed = await fetchMessages.call(self, { limit: 5 });
    assert.deepEqual(
      Array.from(listed, message => message.index),
      [1, 2, 3, 4, 5],
    );
  }
});
