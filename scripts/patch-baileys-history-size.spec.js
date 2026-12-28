'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyHistorySizePatch, isApplied, EDITS } = require('./patch-baileys-history-size');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice. What the patched library makes of a part past the limit is exercised against the installed library in
 * test/engine-real/baileys-history-size.spec.mjs.
 */

const FILE = path.join('lib', 'Utils', 'history.js');

/** A library tree holding every site of the patch; `change` rewrites the text before it is written. */
function fakeBaileys(t, change = text => text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-history-size-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'Utils'), { recursive: true });
  fs.writeFileSync(path.join(dir, FILE), change(`// fixture\n${EDITS.map(([, find]) => find).join('\n')}\n`));
  return dir;
}
const read = dir => fs.readFileSync(path.join(dir, FILE), 'utf8');

test('patches every site once, and a second run stands down', t => {
  const dir = fakeBaileys(t);
  assert.equal(isApplied(dir), false);
  assert.equal(applyHistorySizePatch(dir).skipped, undefined);
  const once = read(dir);
  for (const [label, , replace] of EDITS) assert.equal(once.split(replace).length, 2, label);
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyHistorySizePatch(dir), { skipped: true, reason: 'already patched' });
  assert.equal(read(dir), once);
});

for (const [label, find, replace] of EDITS) {
  for (const [shape, change] of [
    ['a missing', text => text.replace(find, () => '// moved upstream')],
    ['a repeated', text => `${text}${find}\n`],
  ]) {
    test(`refuses ${shape} ${label} site and writes nothing`, t => {
      const dir = fakeBaileys(t, change);
      const before = read(dir);
      assert.throws(() => applyHistorySizePatch(dir), new RegExp(`expected exactly 1 ${label} site`));
      assert.equal(read(dir), before);
      assert.equal(isApplied(dir), false);
    });
  }

  test(`a tree that carries only the ${label} edit reads as not applied and is left as it is`, t => {
    const dir = fakeBaileys(t, text => text.replace(find, () => replace));
    const before = read(dir);
    assert.equal(isApplied(dir), false);
    assert.throws(() => applyHistorySizePatch(dir), /no file written/);
    assert.equal(read(dir), before);
  });
}

test('a tree without the library is an error for the patcher and reads as applied for the guard', () => {
  const missing = path.join(os.tmpdir(), 'baileys-history-size-absent');
  assert.throws(() => applyHistorySizePatch(missing), /not found/);
  assert.equal(isApplied(missing), true);
});
