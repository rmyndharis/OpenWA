/**
 * Unit tests for scripts/ci-docs-only.sh (node:test, no deps). Run: `npm run test:scripts`.
 *
 * The script decides which CI jobs a pull request skips, so a path it wrongly calls documentation drops
 * gates without a sound. Every case feeds it NUL-separated paths the way `git diff --name-only -z` does.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');

const SCRIPT = path.join(__dirname, 'ci-docs-only.sh');

function classify(paths, { terminated = true } = {}) {
  const input = paths.join('\0') + (terminated && paths.length > 0 ? '\0' : '');
  const result = spawnSync('bash', [SCRIPT], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout.trim();
}

test('Markdown under docs/, Markdown at the root and the sponsor note read true', () => {
  for (const paths of [
    ['docs/09-testing-strategy.md'],
    ['docs/superpowers/plans/x.md'],
    ['README.md'],
    ['CHANGELOG.md', 'docs/15-project-roadmap.md'],
    ['.github/release-notes-sponsor.md'],
    ['docs/my notes.md'],
  ]) {
    assert.equal(classify(paths), 'true', paths.join(', '));
  }
});

test('any other path reads false', () => {
  for (const file of [
    'src/main.ts',
    'package.json',
    'Dockerfile',
    'scripts/ci-docs-only.sh',
    '.github/workflows/ci.yml',
    '.github/FUNDING.yml',
    '.github/dependabot.yml',
    'LICENSE',
    'docs/examples/grafana/openwa-overview.json',
    'docs/examples/n8n/workflow.json',
    'docs/logo/openwa.svg',
    'sdk/python/README.md',
    'dashboard/README.md',
    'charts/openwa/README.md',
  ]) {
    assert.equal(classify([file]), 'false', file);
  }
});

test('one code path among documentation makes the change code, in either order', () => {
  assert.equal(classify(['docs/a.md', 'src/main.ts']), 'false');
  assert.equal(classify(['src/main.ts', 'docs/a.md']), 'false');
  assert.equal(classify(['docs/a.md', 'README.md', 'docs/b.md', 'docs/logo/openwa.svg']), 'false');
});

test('a path that only looks like documentation reads false', () => {
  for (const file of [
    'docs-extra/x.md',
    'Docs/x.md',
    'xdocs/x.md',
    'docs.md/x.ts',
    'docs/x.md.ts',
    'docs/x.mdx',
    'README.markdown',
    'NOTES.MD',
    '.github/release-notes-sponsor.md.bak',
    '.github/release-notes-sponsor.mdx',
    '.github/other.md',
    'src/notes.md',
  ]) {
    assert.equal(classify([file]), 'false', file);
  }
});

test('an empty list reads false', () => {
  assert.equal(classify([]), 'false');
});

test('a record the input leaves without its NUL reads false, whatever it names', () => {
  assert.equal(classify(['docs/a.md'], { terminated: false }), 'false');
  assert.equal(classify(['docs/a.md', 'docs/b.md'], { terminated: false }), 'false');
  assert.equal(classify(['docs/a.md', 'src/main.ts'], { terminated: false }), 'false');
});

// The changes job pipes `git diff -z` into the script under `pipefail`. A script that stops reading at the
// first code path leaves git with output it can no longer write: git dies of SIGPIPE, the pipeline reports
// that, and the step fails instead of reading `false`. The list has to outgrow every pipe buffer to show it.
test('an early code path leaves a producer that still has output to write unharmed', () => {
  const producer = "{ printf 'src/main.ts\\0'; seq 1 400000 | sed 's#^#docs/f#; s#$#.md#' | tr '\\n' '\\0'; }";
  const result = spawnSync('bash', ['-o', 'pipefail', '-c', `${producer} | bash '${SCRIPT}'`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'false');
});

test('a path is read whole, with its spaces and newlines', () => {
  assert.equal(classify([' docs/a.md']), 'false');
  assert.equal(classify(['docs/a.md ']), 'false');
  assert.equal(classify(['docs/a.md\nsrc/main.ts']), 'false');
  assert.equal(classify(['src/main.ts\ndocs/a.md']), 'false');
  assert.equal(classify(['docs/two\nlines.md']), 'true');
});
