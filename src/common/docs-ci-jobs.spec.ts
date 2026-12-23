import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'js-yaml';

/**
 * `docs/09-testing-strategy.md` §9.6 restates the jobs in `.github/workflows/ci.yml` so a contributor
 * can read which gates must pass. Nothing bound the two, so the table rotted: three commits on a single
 * day added a job, added a lint step and widened a shellcheck scope, and none of them touched `docs/`.
 * The table stayed green while describing CI that no longer existed.
 *
 * This gate compares the two directly. A job added to the workflow without a row, a row left behind
 * after the workflow drops the job, a reordering, or a `build` dependency list that no longer matches
 * `needs:` all fail here.
 */
describe('docs/09 §9.6 matches the CI workflow', () => {
  const read = (...parts: string[]): string => readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');

  const workflow = (): string => {
    const yaml = read('.github', 'workflows', 'ci.yml');
    return yaml.slice(yaml.indexOf('\njobs:\n'));
  };

  /** Top-level job ids, in declaration order: two-space-indented keys under `jobs:`. */
  const declaredJobs = (): string[] => [...workflow().matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map(match => match[1]);

  /** The `needs:` list of one job, as written. */
  const needsOf = (job: string): string[] => {
    const jobs = workflow();
    const header = `\n  ${job}:\n`;
    // Start past the job's own header line, or the search for the next job would match it at index 0.
    const rest = jobs.slice(jobs.indexOf(header) + header.length);
    const end = rest.search(/^ {2}[a-z][a-z0-9-]*:$/m);
    const block = end === -1 ? rest : rest.slice(0, end);
    const needs = block.match(/^ {4}needs: \[([^\]]+)\]$/m);
    return needs ? needs[1].split(',').map(id => id.trim()) : [];
  };

  /** Parse the §9.6 table: `| \`job\` | prose |`, job ids backticked in the first column. */
  const section = (): string => {
    const doc = read('docs', '09-testing-strategy.md');
    return doc.slice(doc.indexOf('## 9.6'), doc.indexOf('## 9.7'));
  };

  const documentedRows = (): Map<string, string> => {
    const rows = new Map<string, string>();
    for (const line of section().split('\n')) {
      const cells = line.split('|').map(cell => cell.trim());
      // A data row is `| `id` | checks |` — exactly two cells, the first a backticked id.
      if (cells.length !== 4) continue;
      const id = cells[1].match(/^`([a-z][a-z0-9-]*)`$/);
      if (id) rows.set(id[1], cells[2]);
    }
    return rows;
  };

  it('lists every workflow job, only those, in declaration order', () => {
    const declared = declaredJobs();
    const documented = [...documentedRows().keys()];

    // Guard both parsers: either one silently matching nothing would make this pass vacuously.
    expect(declared.length).toBeGreaterThan(5);
    expect(documented.length).toBeGreaterThan(5);
    expect(documented).toEqual(declared);
  });

  it("states the build job's full dependency list", () => {
    const row = documentedRows().get('build');
    expect(row).toBeDefined();

    // The row reads `... after a/b/c jobs pass`; compare token-for-token, so a merely
    // overlapping list — one id short, or naming `test-postgres` where `needs` says `test` — fails.
    const listed = row?.match(/after ([a-z0-9/-]+) jobs pass/);
    expect(listed).not.toBeNull();
    expect(listed?.[1].split('/')).toEqual(needsOf('build'));
  });
});

/**
 * `docs/10` §10.3 lists what the Scheduled Security Scan runs. A job added to that workflow can turn
 * the weekly run red, so a reader who meets the failure must find the job named there.
 */
describe('docs/10 names every Scheduled Security Scan job', () => {
  const read = (...parts: string[]): string => readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');

  it('mentions each job id in backticks', () => {
    const yaml = read('.github', 'workflows', 'security-scan.yml');
    const jobs = [...yaml.slice(yaml.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map(m => m[1]);
    const doc = read('docs', '10-devops-infrastructure.md');
    const paragraph = doc.slice(doc.indexOf('`.github/workflows/security-scan.yml`'), doc.indexOf('## 10.4'));

    expect(jobs.length).toBeGreaterThan(1);
    expect(jobs.filter(job => !paragraph.includes(`\`${job}\``))).toEqual([]);
  });
});

/**
 * docs/04 and docs/16 describe `base-image-drift` in prose. It fails on either of two conditions, and
 * the docs/16 policy table lists what the weekly run checks, so a reader who meets a red run must find
 * both the job and the condition that tripped it.
 */
describe('docs/04 and docs/16 describe the base-image-drift job in full', () => {
  const read = (...parts: string[]): string => readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');

  it.each(['04-security-design.md', '16-risk-management.md'])('%s gives both failure conditions', file => {
    const lines = read('docs', file)
      .split('\n')
      .filter(line => line.includes('`base-image-drift`'));

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/FROM digests disagree/);
      expect(line).toMatch(
        /served that image for 7 or more days, or for 3 or more days with the pin last changed 28 or more days ago/,
      );
    }
  });

  it('lists the drift check in the docs/16 policy table row', () => {
    const row = read('docs', '16-risk-management.md')
      .split('\n')
      .find(line => line.startsWith('| Scheduled Security Scan'));

    expect(row).toMatch(/base-image drift/);
  });
});

/**
 * The drift step runs against stubbed `docker` and `git`, so its grace can be checked without a
 * registry. node:22-slim can sit unchanged for weeks, so an old pin says nothing on its own: the run
 * must wait until the tag has served the new image long enough for a Monday Dependabot run to see it.
 */
describe('base-image-drift grace', () => {
  const PIN = 'a'.repeat(64);
  const LIVE = 'b'.repeat(64);
  const DAY = 86400;

  // The step reads the image build time with real jq; without it every run takes the "could not
  // read" branch and the failing cases report a bare status mismatch. Fail by name instead of skipping.
  beforeAll(() => {
    if (spawnSync('jq', ['--version']).status !== 0) {
      throw new Error('jq is required: the base-image-drift step parses the image build time with it');
    }
  });

  const script = (): string => {
    const doc = yaml.load(
      readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'security-scan.yml'), 'utf8'),
    ) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const step = doc.jobs['base-image-drift'].steps.find(
      s => s.name === 'Compare the Dockerfile pin with node:22-slim',
    );
    if (!step?.run) throw new Error('drift step not found');
    return step.run;
  };

  const run = (opts: {
    live: string;
    liveDays: number | null;
    pinDays: number;
  }): { status: number | null; out: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'drift-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const now = Math.floor(Date.now() / 1000);
      const image =
        opts.liveDays === null
          ? '{}'
          : JSON.stringify({
              'linux/amd64': {
                created: new Date((now - opts.liveDays * DAY) * 1000).toISOString().replace('Z', '123456Z'),
              },
            });
      writeFileSync(
        join(dir, 'Dockerfile'),
        `FROM docker.io/node:22-slim@sha256:${PIN} AS builder\nFROM docker.io/node:22-slim@sha256:${PIN}\n`,
      );
      const stubs: Record<string, string> = {
        docker: `case "$*" in *Manifest.Digest*) echo sha256:${opts.live} ;; *) echo '${image}' ;; esac`,
        git: `echo ${now - opts.pinDays * DAY}`,
      };
      for (const [name, body] of Object.entries(stubs)) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      }
      const res = spawnSync('bash', ['-e', '-c', script()], {
        cwd: dir,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      });
      return { status: res.status, out: res.stdout + res.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('passes when the pin matches the tag', () => {
    expect(run({ live: PIN, liveDays: 0, pinDays: 90 }).status).toBe(0);
  });

  it('passes when an old pin meets a tag that moved yesterday', () => {
    const res = run({ live: LIVE, liveDays: 1, pinDays: 21 });
    expect(res.status).toBe(0);
    expect(res.out).toContain('::notice::');
  });

  it('fails once the tag has served the new image for a week', () => {
    const res = run({ live: LIVE, liveDays: 8, pinDays: 21 });
    expect(res.status).toBe(1);
    expect(res.out).toContain('::error file=Dockerfile::');
  });

  it('fails a pin 28 or more days old once the tag has served the new image for 3 days', () => {
    expect(run({ live: LIVE, liveDays: 3, pinDays: 30 }).status).toBe(1);
  });

  // The pin's age counts from when it was set, not from when it went stale: a tag quiet for a month
  // that moved yesterday must still wait for the Monday Dependabot run.
  it('passes the first move after a quiet month until a Dependabot run has seen it', () => {
    const res = run({ live: LIVE, liveDays: 1, pinDays: 30 });
    expect(res.status).toBe(0);
    expect(res.out).toContain('::notice::');
  });

  it('skips the run when the build time of the live image cannot be read', () => {
    const res = run({ live: LIVE, liveDays: null, pinDays: 21 });
    expect(res.status).toBe(0);
    expect(res.out).toContain('::warning::');
  });
});

/**
 * The Chrome for Testing drift step runs against stubbed `curl` and `git`, verifying grace-period
 * handling and graceful warning when the upstream version feed is unreachable or malformed.
 */
describe('chrome-drift grace', () => {
  const DAY = 86400;

  beforeAll(() => {
    if (spawnSync('jq', ['--version']).status !== 0) {
      throw new Error('jq is required: the chrome-drift step parses the Chrome for Testing feed with it');
    }
  });

  const script = (): string => {
    const doc = yaml.load(
      readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'security-scan.yml'), 'utf8'),
    ) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const step = doc.jobs['chrome-drift'].steps.find(s => s.name === 'Compare the Dockerfile Chrome pin with Stable');
    if (!step?.run) throw new Error('chrome-drift step not found');
    return step.run;
  };

  const run = (opts: {
    pinned?: string;
    stable?: string | null;
    curlFails?: boolean;
    liveDays?: number | null;
    headFails?: boolean;
    badLastModified?: boolean;
    pinDays?: number;
  }): { status: number | null; out: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'chrome-drift-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const now = Math.floor(Date.now() / 1000);
      const pinned = opts.pinned ?? '159.0.8154.59';
      writeFileSync(
        join(dir, 'Dockerfile'),
        `RUN curl -o /tmp/chrome.zip https://storage.googleapis.com/chrome-for-testing-public/${pinned}/linux64/chrome-linux64.zip\n`,
      );
      const payload =
        opts.stable === null ? '{}' : JSON.stringify({ channels: { Stable: { version: opts.stable ?? pinned } } });
      const headResponse = (() => {
        if (opts.headFails) return 'exit 22';
        if (opts.badLastModified) return `printf 'HTTP/2 200\\r\\nLast-Modified: not-a-date\\r\\n'`;
        if (opts.liveDays === null || opts.liveDays === undefined) return `printf 'HTTP/2 200\\r\\n'`;
        const httpDate = new Date((now - opts.liveDays * DAY) * 1000).toUTCString();
        return `printf 'HTTP/2 200\\r\\nlast-modified: %s\\r\\n' '${httpDate}'`;
      })();
      const curlScript = [
        'case "$*" in',
        `  *-fsSI*) ${headResponse} ;;`,
        `  *) ${opts.curlFails ? 'exit 22' : `printf '%s' '${payload}'`} ;;`,
        'esac',
      ].join('\n');
      const stubs: Record<string, string> = {
        curl: curlScript,
        git: `echo ${now - (opts.pinDays ?? 14) * DAY}`,
      };
      for (const [name, body] of Object.entries(stubs)) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      }
      const res = spawnSync('bash', ['-e', '-c', script()], {
        cwd: dir,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      });
      return { status: res.status, out: res.stdout + res.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('passes when the pinned Chrome matches Stable', () => {
    expect(run({ pinned: '159.0.8154.59', stable: '159.0.8154.59', pinDays: 90 }).status).toBe(0);
  });

  it('passes with a notice when an old pin meets a brand-new Stable release (Last-Modified < 7 days)', () => {
    const res = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', liveDays: 1, pinDays: 21 });
    expect(res.status).toBe(0);
    expect(res.out).toContain('::notice::');
  });

  it('passes the first move after a quiet month while Last-Modified is under 3 days', () => {
    const res = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', liveDays: 1, pinDays: 35 });
    expect(res.status).toBe(0);
    expect(res.out).toContain('::notice::');
  });

  it('fails once Stable has been live for 7 or more days', () => {
    const res = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', liveDays: 7, pinDays: 21 });
    expect(res.status).toBe(1);
    expect(res.out).toContain('::error file=Dockerfile::');
  });

  it('fails a pin 28 or more days old once Stable has been live for 3 or more days', () => {
    const res = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', liveDays: 3, pinDays: 30 });
    expect(res.status).toBe(1);
    expect(res.out).toContain('::error file=Dockerfile::');
  });

  it('falls back to 7-day pin-age grace when Last-Modified is missing, unparseable, or unreachable', () => {
    const inside = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', liveDays: null, pinDays: 3 });
    expect(inside.status).toBe(0);
    expect(inside.out).toContain('::notice::');

    const pastMissing = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', liveDays: null, pinDays: 7 });
    expect(pastMissing.status).toBe(1);
    expect(pastMissing.out).toContain('::error file=Dockerfile::');

    const pastHeadFail = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', headFails: true, pinDays: 7 });
    expect(pastHeadFail.status).toBe(1);

    const pastBadDate = run({ pinned: '159.0.8154.59', stable: '160.0.8195.19', badLastModified: true, pinDays: 7 });
    expect(pastBadDate.status).toBe(1);
  });

  it('warns and passes when the version feed is unreachable or malformed', () => {
    const net = run({ curlFails: true });
    expect(net.status).toBe(0);
    expect(net.out).toContain('::warning::');

    const bad = run({ stable: null });
    expect(bad.status).toBe(0);
    expect(bad.out).toContain('::warning::');
  });
});

/**
 * The arm64 Chromium major drift step runs against stubbed `curl` and `xzcat`, confirming that
 * an upstream Debian bookworm-security major bump fails loudly while network/index errors warn.
 */
describe('arm64 chromium major drift', () => {
  const script = (): string => {
    const doc = yaml.load(
      readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'security-scan.yml'), 'utf8'),
    ) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    };
    const step = doc.jobs['chrome-drift'].steps.find(
      s => s.name === 'Compare the Dockerfile arm64 Chromium major pin with Debian bookworm-security',
    );
    if (!step?.run) throw new Error('arm64 chromium drift step not found');
    return step.run;
  };

  const run = (opts: {
    dockerfile?: string;
    packagesText?: string;
    curlFails?: boolean;
    xzFails?: boolean;
  }): { status: number | null; out: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'arm64-chromium-drift-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(dir, 'Dockerfile'), opts.dockerfile ?? 'ARG EXPECTED_ARM64_CHROMIUM_MAJOR=156\n');
      const packages =
        opts.packagesText ?? 'Package: chromium\nVersion: 156.0.8078.149-1~deb12u1\nArchitecture: arm64\n\n';
      writeFileSync(join(dir, 'packages.txt'), packages);
      const curlScript = opts.curlFails
        ? 'exit 22'
        : [
            'out=""',
            'while [ $# -gt 0 ]; do',
            '  if [ "$1" = "-o" ]; then out=$2; shift 2; else shift; fi',
            'done',
            `cp '${join(dir, 'packages.txt')}' "$out"`,
          ].join('\n');
      const xzScript = opts.xzFails ? 'exit 1' : 'cat "$1"';
      for (const [name, body] of Object.entries({ curl: curlScript, xzcat: xzScript })) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      }
      const res = spawnSync('bash', ['-eo', 'pipefail', '-c', script()], {
        cwd: dir,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      });
      return { status: res.status, out: res.stdout + res.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('passes when the Dockerfile arm64 Chromium major matches Debian bookworm-security', () => {
    const res = run({});
    expect(res.status).toBe(0);
    expect(res.out).toContain('arm64 Chromium major pin is current: 156');
  });

  it('passes with an epoch-prefixed Debian version on the same major', () => {
    const res = run({ packagesText: 'Package: chromium\nVersion: 1:156.0.8078.149-1~deb12u1\n\n' });
    expect(res.status).toBe(0);
  });

  it('fails loudly when Debian bookworm-security moves to a new Chromium major', () => {
    const res = run({ packagesText: 'Package: chromium\nVersion: 157.0.8100.12-1~deb12u1\n\n' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('::error file=Dockerfile::');
    expect(res.out).toContain('major 157');
  });

  it('selects the highest Chromium version when Packages.xz contains multiple stanzas', () => {
    const res = run({
      packagesText: [
        'Package: chromium',
        'Version: 157.0.8100.12-1~deb12u1',
        '',
        'Package: chromium',
        'Version: 156.0.8078.149-1~deb12u1',
        '',
      ].join('\n'),
    });
    expect(res.status).toBe(1);
    expect(res.out).toContain('157.0.8100.12-1~deb12u1 (major 157)');
  });

  it('fails when Dockerfile is missing EXPECTED_ARM64_CHROMIUM_MAJOR', () => {
    const res = run({ dockerfile: 'FROM node:22-slim\n' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('expected one EXPECTED_ARM64_CHROMIUM_MAJOR pin');
  });

  it('warns and passes when the Debian mirror or package index is unreachable or malformed', () => {
    const net = run({ curlFails: true });
    expect(net.status).toBe(0);
    expect(net.out).toContain('::warning::');

    const badXz = run({ xzFails: true });
    expect(badXz.status).toBe(0);
    expect(badXz.out).toContain('::warning::');

    const missingPkg = run({ packagesText: 'Package: other\nVersion: 1.0\n\n' });
    expect(missingPkg.status).toBe(0);
    expect(missingPkg.out).toContain('::warning::');
  });
});
