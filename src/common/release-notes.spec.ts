import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';

type Step = { name?: string; run?: string; with?: { body_path?: string } };
type Workflow = { jobs: Record<string, { steps?: Step[] }> };

describe('Release note extraction', () => {
  const workflow = load(
    readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8'),
  ) as Workflow;
  const steps = Object.values(workflow.jobs).flatMap(job => job.steps ?? []);
  const extract = steps.find(step => step.name === 'Extract release notes from CHANGELOG')!;
  const publish = steps.find(step => step.name === 'Create GitHub Release')!;

  // Runs the step on `changelog` for `version` and returns the release body it writes.
  const extractNotes = (changelog: string, version: string): string => {
    const directory = mkdtempSync(join(tmpdir(), 'openwa-release-notes-'));
    try {
      const output = join(directory, 'outputs');
      writeFileSync(output, '');
      writeFileSync(join(directory, 'CHANGELOG.md'), changelog);
      const result = spawnSync('/bin/bash', ['-e', '-o', 'pipefail', '-c', extract.run!], {
        cwd: directory,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 65536,
        env: {
          PATH: process.env.PATH,
          VERSION: version,
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: directory,
        },
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(readFileSync(output, 'utf8')).toBe('');
      return readFileSync(join(directory, 'release-notes.md'), 'utf8');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  it.each([
    ['normal', '### Fixed\n\n- Preserve message order.'],
    ['heredoc', '```sh\ncat <<EOF\nhello\nEOF\n```'],
    ['repeated delimiter', 'EOF\nEOF\nNOTES=unexpected\nstill notes'],
    ['literal text', '-n\n\\n stays literal\n${HOME} and $(false) are text'],
    ['empty', ''],
  ])('preserves %s notes without interpreting their content', (_name, notes) => {
    expect(publish.with?.body_path).toBe('${{ runner.temp }}/release-notes.md');
    expect(extractNotes(`# Changelog\n\n## [0.26.0]\n${notes}\n## [0.25.0]\nolder section\n`, '0.26.0')).toBe(
      `${notes || 'Release v0.26.0'}\n`,
    );
  });

  // The version is matched as text, not as a pattern: a dot in it matches only a dot, a `+` is a character, and
  // a version with no section of its own gets the placeholder body.
  it.each([
    ['0.26.0', '## [0x26x0]\ndecoy\n## [0.26.0]\nnotes\n## [0.25.0]\nolder\n', 'notes'],
    ['1.0.0+build.1', '## [1.0.0+build.1] - 2026-01-01\nnotes\n## [1.0.0]\nolder\n', 'notes'],
    ['0.27.0', '## [0.26.0]\nnotes\n## [0.25.0]\nolder\n', 'Release v0.27.0'],
  ])('takes the section headed by %s literally', (version, changelog, body) => {
    expect(extractNotes(`# Changelog\n\n${changelog}`, version)).toBe(`${body}\n`);
  });

  describe('sponsor note', () => {
    const append = steps.find(step => step.name === 'Append the sponsor note')!;
    const notes = '### Fixed\n\n- Preserve message order.\n';

    const run = (sponsor?: string): string => {
      const directory = mkdtempSync(join(tmpdir(), 'openwa-release-sponsor-'));
      try {
        writeFileSync(join(directory, 'release-notes.md'), notes);
        if (sponsor !== undefined) {
          mkdirSync(join(directory, '.github'));
          writeFileSync(join(directory, '.github', 'release-notes-sponsor.md'), sponsor);
        }
        const result = spawnSync('/bin/bash', ['-e', '-o', 'pipefail', '-c', append.run!], {
          cwd: directory,
          encoding: 'utf8',
          timeout: 5000,
          env: { PATH: process.env.PATH, RUNNER_TEMP: directory },
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        return readFileSync(join(directory, 'release-notes.md'), 'utf8');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };

    it('runs after the notes are extracted and before the release is created', () => {
      expect(steps.indexOf(extract)).toBeLessThan(steps.indexOf(append));
      expect(steps.indexOf(append)).toBeLessThan(steps.indexOf(publish));
    });

    it('closes the notes with the sponsor file under a rule', () => {
      expect(run('Sponsored by Example. ${HOME} $(false) stays text.\n')).toBe(
        `${notes}\n---\n\nSponsored by Example. \${HOME} $(false) stays text.\n`,
      );
    });

    it('leaves the notes alone when there is no sponsor file', () => {
      expect(run()).toBe(notes);
    });
  });
});
