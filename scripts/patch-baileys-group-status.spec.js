'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyGroupStatusPatch, isApplied, FILES } = require('./patch-baileys-group-status');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice. What the patched library sends is exercised in test/engine-real/baileys-resend.spec.mjs.
 */

const [[FILE, [[, FIND, REPLACE]]]] = FILES;

function fakeBaileys(t, text = `// fixture\n${FIND}// end\n`) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-group-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(path.join(dir, FILE)), { recursive: true });
  fs.writeFileSync(path.join(dir, FILE), text);
  return dir;
}
const read = dir => fs.readFileSync(path.join(dir, FILE), 'utf8');

test('patches the file once, and a second run stands down', t => {
  const dir = fakeBaileys(t);
  assert.equal(isApplied(dir), false);
  assert.equal(applyGroupStatusPatch(dir).skipped, undefined);
  assert.equal(read(dir), `// fixture\n${REPLACE}// end\n`);
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyGroupStatusPatch(dir), { skipped: true, reason: 'already patched' });
  assert.equal(read(dir), `// fixture\n${REPLACE}// end\n`);
});

for (const [shape, text] of [
  ['a missing', '// moved upstream\n'],
  ['a repeated', `${FIND}${FIND}`],
]) {
  test(`refuses ${shape} site and writes nothing`, t => {
    const dir = fakeBaileys(t, text);
    assert.throws(() => applyGroupStatusPatch(dir), /expected exactly 1 media type site/);
    assert.equal(read(dir), text);
    assert.equal(isApplied(dir), false);
  });
}

test('a tree without the library is an error for the patcher and reads as applied for the guard', () => {
  const missing = path.join(os.tmpdir(), 'baileys-group-status-absent');
  assert.throws(() => applyGroupStatusPatch(missing), /not found/);
  assert.equal(isApplied(missing), true);
});
