'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * The Dockerfile hand-lists the patchers it copies into the production stage and the ones it runs
 * fatally afterwards. A hand-written list silently loses a patcher added later: the file is absent
 * from the image, postinstall's fs.existsSync guard skips it without a word, and the fix it carries
 * never reaches the published image. That is exactly what happened to the Baileys app-state
 * patcher, which shipped in postinstall and was never added here.
 *
 * Derive the set instead of restating it.
 */
const ROOT = path.join(__dirname, '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');

// The production stage's instructions, comment lines dropped and continuation lines joined. Searching
// the whole file let a RUN line, a comment or the builder stage stand in for the instruction a test
// names, so a patcher dropped from the production COPY still passed.
const productionOf = text =>
  text
    .slice(text.search(/^FROM .* AS production$/m))
    .split('\n')
    .filter(line => !line.trimStart().startsWith('#'))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .split('\n');
const production = productionOf(dockerfile);
const copied = production.filter(line => line.startsWith('COPY ')).flatMap(line => line.trim().split(/\s+/));

const patchers = fs
  .readdirSync(__dirname)
  .filter(f => f.startsWith('patch-') && f.endsWith('.js') && !f.endsWith('.spec.js'))
  .sort();

test('the fixture finds the patchers and the production stage at all', () => {
  // Guard the guard: an empty list would make every assertion below vacuously pass.
  assert.ok(patchers.length >= 5, `expected several patchers, found ${patchers.length}`);
  assert.ok(
    copied.length > 0 && production.some(line => line.startsWith('RUN ')),
    'no COPY or RUN instruction found in the production stage',
  );
});

test('every patcher is COPIED into the production stage', () => {
  const missing = patchers.filter(p => !copied.includes(`scripts/${p}`));
  assert.deepEqual(missing, [], `not copied into the image: ${missing.join(', ')}`);
});

test('every sibling module a patcher requires is COPIED into the production stage', () => {
  // A patcher that needs ./atomic-write.js fails with MODULE_NOT_FOUND in the image build when only the
  // patcher itself was copied. Derive the modules from the patchers' own require calls.
  const needed = new Set(
    patchers.flatMap(p =>
      [...fs.readFileSync(path.join(__dirname, p), 'utf8').matchAll(/require\('\.\/([\w-]+)(?:\.js)?'\)/g)].map(
        match => `scripts/${match[1]}.js`,
      ),
    ),
  );
  assert.ok(needed.has('scripts/atomic-write.js'), 'the fixture did not find the shared write helper');
  const missing = [...needed].filter(file => !copied.includes(file));
  assert.deepEqual(missing, [], `required by a patcher but not copied into the image: ${missing.join(', ')}`);
});

/**
 * Why a patcher would not fail the image build. Each must be its own `node scripts/<p>` command, with no
 * arguments, in the RUN that starts with `npm ci --omit=dev`, and that RUN must chain with `&&` alone: after a `;`
 * or an `||` anywhere in it, a later command's exit status replaces a failing patcher's.
 */
function fatalRunProblems(text) {
  const install = productionOf(text).find(line => /^RUN npm ci --omit=dev\b/.test(line));
  if (!install) return ['the production stage has no RUN starting with `npm ci --omit=dev`'];
  const commands = install
    .slice('RUN '.length)
    .split('&&')
    .map(command => command.trim().split(/\s+/).join(' '));
  const problems = patchers.filter(p => !commands.includes(`node scripts/${p}`)).map(p => `${p} is not run fatally`);
  if (/;|\|\|/.test(install)) problems.push('the install RUN chains with `;` or `||`');
  return problems;
}

test('every patcher is RUN fatally after npm ci', () => {
  // The postinstall hook runs them --best-effort; the explicit run is the real gate, so a shape
  // change fails the image build instead of shipping unpatched.
  assert.deepEqual(fatalRunProblems(dockerfile), []);
});

test('a patcher run in a way that cannot fail the image build is reported', () => {
  const edit = (from, to) => {
    assert.ok(dockerfile.includes(from), `the Dockerfile no longer contains ${JSON.stringify(from)}: move this anchor`);
    return dockerfile.replace(from, to);
  };
  assert.deepEqual(
    fatalRunProblems(
      edit('&& node scripts/patch-wwebjs-status.js \\', '&& node scripts/patch-wwebjs-status.js --best-effort \\'),
    ),
    ['patch-wwebjs-status.js is not run fatally'],
  );
  assert.deepEqual(
    fatalRunProblems(
      edit('&& node scripts/patch-wwebjs-media-id.js \\', '; node scripts/patch-wwebjs-media-id.js || true \\'),
    ),
    [
      // The `;` also joins the patcher before it into one command, whose failure it masks the same way.
      'patch-wwebjs-media-id.js is not run fatally',
      'patch-wwebjs-participant-arity.js is not run fatally',
      'the install RUN chains with `;` or `||`',
    ],
  );
  // Every patcher keeps its own command here, but a trailing `|| true` masks a failure anywhere before it.
  assert.deepEqual(fatalRunProblems(edit('&& npm cache clean --force', '&& npm cache clean --force || true')), [
    'the install RUN chains with `;` or `||`',
  ]);
});

test('every patcher is also wired into postinstall', () => {
  // Ask postinstall what it would run, rather than searching its text for the name. A substring
  // search is satisfied by the patcher appearing in a comment, so a patcher could be described in
  // the docblock, wired nowhere, and still pass here.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-patchers-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const p of patchers) fs.writeFileSync(path.join(root, 'scripts', p), '// stub\n');

  const planned = require('./postinstall.js')
    .planSteps(root, {})
    .flatMap(step => step.args || [])
    .map(arg => path.basename(arg));
  const missing = patchers.filter(p => !planned.includes(p));
  assert.deepEqual(missing, [], `not wired into postinstall: ${missing.join(', ')}`);
});

test('production stage does not install the GNU patch package', () => {
  const aptRuns = production.filter(line => /\bapt-get\s+install\b/.test(line));
  assert.ok(aptRuns.length > 0, 'no apt-get install RUN found in the production stage');
  const installsPatch = aptRuns.some(line => /(?:^|\s)patch(?:\s|$)/.test(line));
  assert.equal(installsPatch, false, 'production stage still installs the unused GNU patch package');
});

/**
 * Why the amd64 browser could reach the image unverified. Puppeteer's installer checks no hash and the
 * Chrome for Testing version lists publish none, so the RUN that downloads the archive must compare it
 * with a pinned sha256 and unpack only that file, after the check, chained with `&&` alone.
 */
function chromeArchiveProblems(text) {
  const run = productionOf(text).find(line => line.includes('/chrome-for-testing-public/'));
  if (!run) return ['the production stage downloads no Chrome for Testing archive'];
  const check = /echo "[0-9a-f]{64} {2}(\S+)" \| sha256sum --check --strict -/.exec(run);
  if (!check) return ['the archive is not checked against a pinned sha256'];
  const zip = check[1];
  const [download, checked, unpack] = [`-o ${zip} `, check[0], `unzip -q ${zip} `].map(s => run.indexOf(s));
  if (download < 0 || unpack < 0 || download > checked || checked > unpack) {
    return [`${zip} is not downloaded, checked and only then unpacked`];
  }
  if (/;|\|\|/.test(run.slice(checked, unpack))) return ['a failed check does not stop the unpack'];
  // A bump that misses the unpack directory still works, under a directory named for the old build.
  const versions = new Set(run.match(/\d+\.\d+\.\d+\.\d+/g));
  return versions.size === 1 ? [] : ['the download URL and the unpack directory name different versions'];
}

test('the amd64 Chrome for Testing archive is checked against a pinned sha256 before it is unpacked', () => {
  assert.deepEqual(chromeArchiveProblems(dockerfile), []);
});

test('a Chrome for Testing archive that could be unpacked unverified is reported', () => {
  const edit = (pattern, to) => {
    assert.match(dockerfile, pattern, `the Dockerfile no longer matches ${pattern}: move this anchor`);
    return dockerfile.replace(pattern, to);
  };
  const checkLine = /echo "[0-9a-f]{64} {2}\S+" \| sha256sum --check --strict - && \\\n\s*/;
  assert.deepEqual(chromeArchiveProblems(edit(checkLine, '')), ['the archive is not checked against a pinned sha256']);
  assert.deepEqual(chromeArchiveProblems(edit(/(sha256sum --check --strict -) &&/, '$1 ||')), [
    'a failed check does not stop the unpack',
  ]);
  assert.deepEqual(chromeArchiveProblems(edit(/unzip -q (\S+)/, 'unzip -q $1.other')), [
    '/tmp/chrome-linux64.zip is not downloaded, checked and only then unpacked',
  ]);
  assert.deepEqual(
    chromeArchiveProblems(edit(/-d \/opt\/puppeteer\/chrome\/linux-[\d.]+/, '-d /opt/puppeteer/chrome/linux-1.2.3.4')),
    ['the download URL and the unpack directory name different versions'],
  );
});

test('docs install the same Chrome for Testing build as the image', () => {
  // The amd64 pin is bumped by hand, and the docs repeat the download URL (or the puppeteer install
  // command). A bump that misses them leaves a copy-paste recipe for an older, unpatched browser.
  const pin = /(?:chrome-for-testing-public\/|browsers install 'chrome@)([\d.]+)/g;
  const images = [...dockerfile.matchAll(pin)].map(m => m[1]);
  assert.equal(images.length, 1, 'expected exactly one Chrome for Testing download in the Dockerfile');
  const docs = fs
    .readdirSync(path.join(ROOT, 'docs'), { recursive: true })
    .filter(f => f.endsWith('.md'))
    .flatMap(f => [...fs.readFileSync(path.join(ROOT, 'docs', f), 'utf8').matchAll(pin)].map(m => `${f}: ${m[1]}`));
  assert.ok(docs.length > 0, 'no doc shows the download; drop this test if that is intended');
  const stale = docs.filter(d => !d.endsWith(`: ${images[0]}`));
  assert.deepEqual(stale, [], `docs pin a different Chrome than the Dockerfile (${images[0]})`);
});

function runArm64ChromiumBlock(chromiumVersion) {
  const lines = dockerfile.split('\n');
  const start = lines.findIndex(line => line.startsWith('RUN if [ "$TARGETARCH" = arm64 ]; then'));
  assert.ok(start >= 0, 'the Dockerfile no longer has the arm64 chromium RUN block');
  const end = lines.findIndex((line, i) => i > start && line.trim() === 'fi');
  assert.ok(end > start, 'the arm64 chromium RUN block has no closing fi');
  const block = lines
    .slice(start, end + 1)
    .join('\n')
    .slice('RUN '.length);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-arm64-chromium-'));
  try {
    const bin = path.join(dir, 'bin');
    const lnLog = path.join(dir, 'ln.log');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'dpkg-query'), `#!/bin/sh\nprintf '%s\\n' "$FAKE_CHROMIUM"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'ln'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${lnLog}'\n`, { mode: 0o755 });
    const res = spawnSync('sh', ['-c', block], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TARGETARCH: 'arm64',
        EXPECTED_ARM64_CHROMIUM_MAJOR: '156',
        FAKE_CHROMIUM: chromiumVersion,
      },
      encoding: 'utf8',
    });
    const lnCalls = fs.existsSync(lnLog) ? fs.readFileSync(lnLog, 'utf8').trim().split('\n').filter(Boolean) : [];
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, lnCalls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('an arm64 build with an unexpected chromium major warns and continues', () => {
  const res = runArm64ChromiumBlock('157.0.1-1~deb12u1');
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
  assert.match(res.stderr, /WARNING: arm64 chromium major is '157', expected '156'/);
  assert.deepEqual(res.lnCalls, ['-s /usr/bin/chromium /usr/local/bin/puppeteer-chrome']);
});

test('an arm64 build with the expected chromium major symlinks quietly', () => {
  const res = runArm64ChromiumBlock('156.0.8078.149-1~deb12u1');
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
  assert.equal(res.stderr, '');
  assert.deepEqual(res.lnCalls, ['-s /usr/bin/chromium /usr/local/bin/puppeteer-chrome']);
});
