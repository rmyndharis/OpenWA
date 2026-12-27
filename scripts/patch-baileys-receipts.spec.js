'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyReceiptsPatch, isApplied, FILES } = require('./patch-baileys-receipts');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice. What the patched socket makes of a receipt is exercised against the installed library in
 * test/engine-real/baileys-wire.spec.mjs.
 */

/** A library tree holding every site of the patch; `change` rewrites one file's text before it is written. */
function fakeBaileys(t, change = (_file, text) => text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-receipts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'Socket'), { recursive: true });
  for (const [file, edits] of FILES) {
    const text = `// fixture\n${edits.map(([, find]) => find).join('\n')}\n`;
    fs.writeFileSync(path.join(dir, file), change(file, text));
  }
  return dir;
}
const read = dir => FILES.map(([file]) => fs.readFileSync(path.join(dir, file), 'utf8'));

test('patches every site once, and a second run stands down', t => {
  const dir = fakeBaileys(t);
  assert.equal(isApplied(dir), false);
  assert.equal(applyReceiptsPatch(dir).skipped, undefined);
  const once = read(dir);
  FILES.forEach(([, edits], i) => {
    for (const [label, , replace] of edits) assert.equal(once[i].split(replace).length, 2, label);
  });
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyReceiptsPatch(dir), { skipped: true, reason: 'already patched' });
  assert.deepEqual(read(dir), once);
});

for (const [file, edits] of FILES) {
  for (const [label, find] of edits) {
    for (const [shape, change] of [
      ['a missing', text => text.replace(find, () => '// moved upstream\n')],
      ['a repeated', text => `${text}${find}`],
    ]) {
      test(`refuses ${shape} ${label} site and writes nothing`, t => {
        const dir = fakeBaileys(t, (name, text) => (name === file ? change(text) : text));
        const before = read(dir);
        assert.throws(() => applyReceiptsPatch(dir), new RegExp(`expected exactly 1 ${label} site`));
        assert.deepEqual(read(dir), before);
        assert.equal(isApplied(dir), false);
      });
    }
  }
}

test('a tree without the library is an error for the patcher and no finding for the guard', () => {
  const missing = path.join(os.tmpdir(), 'baileys-receipts-absent');
  assert.throws(() => applyReceiptsPatch(missing), /not found/);
  assert.equal(isApplied(missing), true);
});
