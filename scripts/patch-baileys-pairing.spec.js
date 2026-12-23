'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { applyPairingPatch, isApplied, run, QR_FIND, QR_REPLACE, MARKER } = require('./patch-baileys-pairing');

const SOCKET = path.join('lib', 'Socket', 'socket.js');

function fixture(t, content = '// before\n' + QR_FIND + '// after\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-pairing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'Socket'), { recursive: true });
  fs.writeFileSync(path.join(dir, SOCKET), content);
  return dir;
}

test('applies once and stands down on the complete result', t => {
  const dir = fixture(t);
  assert.equal(isApplied(dir), false);
  assert.deepEqual(applyPairingPatch(dir), { skipped: false });
  assert.equal(isApplied(dir), true);
  const file = path.join(dir, SOCKET);
  const before = fs.readFileSync(file, 'utf8');
  assert.deepEqual(applyPairingPatch(dir), { skipped: true });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

for (const [variant, content] of [
  ['unknown', 'changed upstream code'],
  ['duplicate', QR_FIND + '\n' + QR_FIND],
]) {
  test('refuses ' + variant + ' trees before writing', t => {
    const dir = fixture(t, content);
    const file = path.join(dir, SOCKET);
    assert.throws(() => applyPairingPatch(dir), /Unknown Baileys pairing shape/);
    assert.equal(isApplied(dir), false);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  });
}

test('a tree carrying the marker in another shape says to reinstall', t => {
  const stale = QR_REPLACE.replace('clearTimeout(qrTimer);', '');
  const dir = fixture(t, stale);
  assert.throws(() => applyPairingPatch(dir), /Reinstall @whiskeysockets\/baileys/);
  assert.equal(isApplied(dir), false);
  assert.equal(fs.readFileSync(path.join(dir, SOCKET), 'utf8'), stale);
});

test('missing dependency fails the prepared build instead of reporting a patch', t => {
  const dir = fixture(t);
  fs.rmSync(path.join(dir, SOCKET));
  assert.throws(() => applyPairingPatch(dir));
  assert.equal(isApplied(dir), true);
});

test('best-effort skips unknown shapes while strict mode fails', t => {
  const dir = fixture(t, 'unknown upstream shape');
  assert.equal(run(dir, true), 0);
  assert.equal(run(dir, false), 1);
});

test('best-effort skips and changes nothing when a validated patch cannot be written', t => {
  const dir = fixture(t);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data) => {
    if (String(file).includes('socket.js')) throw new Error('write failed');
    return write(file, data);
  });
  assert.equal(run(dir, true), 0);
  assert.equal(run(dir, false), 1);
  assert.equal(isApplied(dir), false);
  assert.ok(fs.readFileSync(path.join(dir, SOCKET), 'utf8').includes(QR_FIND));
});

test('the find string matches the installed Baileys exactly once', () => {
  const real = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys', SOCKET);
  if (!fs.existsSync(real)) return;
  const source = fs.readFileSync(real, 'utf8');
  if (source.includes(MARKER)) {
    assert.equal(isApplied(path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys')), true);
    return;
  }
  assert.equal(source.split(QR_FIND).length - 1, 1);
});
