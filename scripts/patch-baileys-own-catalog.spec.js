'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyOwnCatalogPatch, isApplied, FILES } = require('./patch-baileys-own-catalog');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice. What the patched socket sends and reads is exercised against the installed library in
 * baileys-pairing.integration.spec.mjs.
 */

/** A library tree holding every site of the patch; `change` rewrites one file's text before it is written. */
function fakeBaileys(t, change = (_file, text) => text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-own-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, edits] of FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    const text = `// fixture\n${edits.map(([, find]) => find).join('\n')}\n`;
    fs.writeFileSync(path.join(dir, file), change(file, text));
  }
  return dir;
}
const read = dir => FILES.map(([file]) => fs.readFileSync(path.join(dir, file), 'utf8'));

test('patches every site once, and a second run stands down', t => {
  const dir = fakeBaileys(t);
  assert.equal(isApplied(dir), false);
  assert.equal(applyOwnCatalogPatch(dir).skipped, undefined);
  const once = read(dir);
  FILES.forEach(([, edits], i) => {
    for (const [label, , replace] of edits) assert.equal(once[i].split(replace).length, 2, label);
  });
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyOwnCatalogPatch(dir), { skipped: true, reason: 'already patched' });
  assert.deepEqual(read(dir), once);
});

test('a run cut between the two files is finished by the next one', t => {
  const [[first, [[, find, replace]]]] = FILES;
  const dir = fakeBaileys(t, (file, text) => (file === first ? text.replace(find, () => replace) : text));
  assert.equal(isApplied(dir), false);
  applyOwnCatalogPatch(dir);
  assert.equal(isApplied(dir), true);
});

for (const [file, edits] of FILES) {
  for (const [label, find] of edits) {
    for (const [shape, change] of [
      ['a missing', text => text.replace(find, () => '// moved upstream')],
      ['a repeated', text => `${text}${find}\n`],
    ]) {
      test(`refuses ${shape} ${label} site and writes neither file`, t => {
        const dir = fakeBaileys(t, (name, text) => (name === file ? change(text) : text));
        const before = read(dir);
        assert.throws(() => applyOwnCatalogPatch(dir), new RegExp(`expected exactly 1 ${label} site`));
        assert.deepEqual(read(dir), before);
        assert.equal(isApplied(dir), false);
      });
    }
  }
}

test('a tree without the library is an error for the patcher and no finding for the guard', () => {
  const missing = path.join(os.tmpdir(), 'baileys-own-catalog-absent');
  assert.throws(() => applyOwnCatalogPatch(missing), /not found/);
  assert.equal(isApplied(missing), true);
});
