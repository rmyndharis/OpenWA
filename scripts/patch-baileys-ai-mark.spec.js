'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { applyAiMarkPatch, isApplied, FILES } = require('./patch-baileys-ai-mark');
const channelChanges = require('./patch-baileys-channel-changes');

/**
 * Same contract as the sibling patcher specs: fire only on the exact shape, refuse loudly on anything else, be safe to
 * run twice. What the patched library makes of a real stanza is exercised against the installed library in
 * test/engine-real/baileys-ai-mark.spec.mjs.
 */

/** A library tree holding both sites of the patch; `change` rewrites one file's text before it is written. */
function fakeBaileys(t, change = (_file, text) => text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-ai-mark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'Utils'), { recursive: true });
  for (const [file, [[, find]]] of FILES) {
    fs.writeFileSync(path.join(dir, file), change(file, `// fixture\n${find}// end\n`));
  }
  return dir;
}
const read = dir => FILES.map(([file]) => fs.readFileSync(path.join(dir, file), 'utf8'));
const PATCHED = FILES.map(([, [[, , replace]]]) => `// fixture\n${replace}// end\n`);

test('patches both files once, and a second run stands down', t => {
  const dir = fakeBaileys(t);
  assert.equal(isApplied(dir), false);
  assert.equal(applyAiMarkPatch(dir).skipped, undefined);
  assert.deepEqual(read(dir), PATCHED);
  assert.equal(isApplied(dir), true);
  assert.deepEqual(applyAiMarkPatch(dir), { skipped: true, reason: 'already patched' });
  assert.deepEqual(read(dir), PATCHED);
});

for (const [index, [file, [[label, find]]]] of FILES.entries()) {
  test(`finishes a tree where only ${path.basename(file)} was patched`, t => {
    const dir = fakeBaileys(t, (name, text) => (name === file ? PATCHED[index] : text));
    assert.equal(isApplied(dir), false);
    applyAiMarkPatch(dir);
    assert.deepEqual(read(dir), PATCHED);
  });

  for (const [shape, change] of [
    ['a missing', text => text.replace(find, () => '// moved upstream\n')],
    ['a repeated', text => `${text}${find}`],
  ]) {
    test(`refuses ${shape} ${label} site and writes neither file`, t => {
      const dir = fakeBaileys(t, (name, text) => (name === file ? change(text) : text));
      const before = read(dir);
      assert.throws(() => applyAiMarkPatch(dir), new RegExp(`expected exactly 1 ${label} site`));
      assert.deepEqual(read(dir), before);
      assert.equal(isApplied(dir), false);
    });
  }
}

test('leaves the same file whether it runs before or after the channel patch, which changes that file too', t => {
  const [[decoder]] = FILES;
  const sites = channelChanges.EDITS.map(([, find]) => find).join('\n');
  const patches = [applyAiMarkPatch, channelChanges.applyChannelChangesPatch];
  const [before, after] = [patches, [...patches].reverse()].map(order => {
    const dir = fakeBaileys(t, (name, text) => (name === decoder ? `${text}${sites}\n` : text));
    for (const apply of order) apply(dir);
    assert.equal(isApplied(dir), true);
    assert.equal(channelChanges.isApplied(dir), true);
    return read(dir);
  });
  assert.deepEqual(before, after);
});

test('a tree without the library is an error for the patcher and reads as applied for the guard', () => {
  const missing = path.join(os.tmpdir(), 'baileys-ai-mark-absent');
  assert.throws(() => applyAiMarkPatch(missing), /not found/);
  assert.equal(isApplied(missing), true);
});
