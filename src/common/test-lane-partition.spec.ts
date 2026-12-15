import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { executableLinesConservative } from './workflow-lines';

/**
 * The doc-lint suites live in one canonical list (`jest.doc-specs.cjs`), which feeds both
 * `jest.config.cjs` (excluding them from the unit lane and coverage denominators) and
 * `jest.docs.config.cjs` (matching them for `npm run test:docs`). This spec verifies both configs
 * stay derived from that list, that `coveragePathIgnorePatterns` hides no real source path, and
 * that every listed spec exists on disk.
 */
describe('Test lane partition', () => {
  const repoRoot = join(__dirname, '..', '..');
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: { 'test:docs'?: string; 'test:scripts'?: string; 'test:engine-real'?: string };
    jest?: unknown;
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const docSpecs = require(join(repoRoot, 'jest.doc-specs.cjs')) as string[];
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const jestConfig = require(join(repoRoot, 'jest.config.cjs')) as {
    testPathIgnorePatterns?: string[];
    coveragePathIgnorePatterns?: string[];
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const jestDocsConfig = require(join(repoRoot, 'jest.docs.config.cjs')) as {
    testRegex?: unknown;
    testMatch?: string[];
    testPathIgnorePatterns?: string[];
  };

  /** Every spec path the docs Jest config matches, normalized back to repo-relative `src/...`. */
  const docLane = (): Set<string> =>
    new Set((jestDocsConfig.testMatch ?? []).map(entry => entry.replace(/^<rootDir>\//, 'src/')));

  /** The ignore patterns with `/node_modules/` dropped (dependency code, not a lane). */
  const unitLaneExcludes = (): string[] =>
    (jestConfig.testPathIgnorePatterns ?? []).filter(pattern => pattern !== '/node_modules/');

  /** A spec path as the ignore patterns write it: dots escaped, anchored at the end. */
  const asPattern = (path: string): string => `${path.replace(/[\\.]/g, '\\$&')}$`;

  /** An ignore pattern back as the spec path. */
  const asPath = (pattern: string): string => pattern.replace(/\\\./g, '.').replace(/\$$/, '');

  it('wires test:docs through jest.docs.config.cjs with no duplicate inline package.json jest config', () => {
    expect(pkg.scripts['test:docs']).toBe('jest --config jest.docs.config.cjs');
    expect(pkg.jest).toBeUndefined();
    expect(jestDocsConfig.testRegex).toBeUndefined();
    expect(jestDocsConfig.testPathIgnorePatterns).toEqual(['/node_modules/']);
    expect(docSpecs.length).toBeGreaterThan(20);
    expect(new Set(docSpecs).size).toBe(docSpecs.length);
  });

  it('lists the same suites in jest.docs.config.cjs and the unit-lane ignore patterns', () => {
    const docs = docLane();
    const excluded = unitLaneExcludes();

    // Guard the parser: lists that scanned to nothing would make the equality below pass vacuously.
    expect(docs.size).toBeGreaterThan(20);
    expect(excluded.length).toBeGreaterThan(20);

    const onlyInDocs = [...docs].filter(path => !excluded.includes(asPattern(path)));
    const onlyInIgnored = excluded.filter(pattern => !docs.has(asPath(pattern)));
    if (onlyInDocs.length || onlyInIgnored.length) {
      throw new Error(
        'jest.docs.config.cjs and jest.config.cjs testPathIgnorePatterns name different suites: ' +
          'a suite listed in one but not the other runs in no lane. ' +
          `Only in jest.docs.config.cjs: ${onlyInDocs.join(', ') || '(none)'}. ` +
          `Only in testPathIgnorePatterns: ${onlyInIgnored.join(', ') || '(none)'}.`,
      );
    }
  });

  /**
   * `coveragePathIgnorePatterns` exists to keep the doc-lint suites out of the coverage
   * DENOMINATORS: excluded from the unit lane, they would otherwise be counted as source files with
   * 0% coverage and drag every floor down. So it has to mirror the ignore list, and it has to
   * contain nothing else.
   *
   * The second half is the one that bites. Adding a real source path here removes that code from
   * every ratio silently: the floors keep passing, on a smaller denominator, and coverage that
   * never existed reads as coverage that does.
   */
  it('keeps the coverage ignore list a mirror of the test ignore list, and nothing more', () => {
    const testIgnores = jestConfig.testPathIgnorePatterns ?? [];
    const coverageIgnores = jestConfig.coveragePathIgnorePatterns ?? [];

    // Vacuity guard: two empty arrays are trivially equal.
    expect(coverageIgnores.length).toBeGreaterThan(20);

    const testSet = new Set(testIgnores);
    const coverageSet = new Set(coverageIgnores);
    expect({
      onlyInCoverage: [...coverageSet].filter(p => !testSet.has(p)),
      onlyInTest: [...testSet].filter(p => !coverageSet.has(p)),
    }).toEqual({ onlyInCoverage: [], onlyInTest: [] });

    // A pattern that is neither `/node_modules/` nor a single spec file is a source path, and a
    // source path here deletes that code from the coverage ratios.
    const notASpec = coverageIgnores.filter(p => p !== '/node_modules/' && !p.endsWith('\\.spec\\.ts$'));
    expect(notASpec).toEqual([]);
  });

  /**
   * `scripts/` has its own lane. `test:scripts` hands node:test an explicit list of positionals,
   * and jest never looks in that directory, so the two lanes cannot cover for each other: a spec
   * written under `scripts/` and left out of that string runs NOWHERE, and nothing fails to say so.
   *
   * Unlike the doc lane above there is no second list to compare against, so the comparison is
   * against the directory itself. That also catches the reverse, a renamed or deleted spec still
   * named by the script, which makes the whole node:test invocation exit non-zero on a file it
   * cannot open.
   */
  it('runs every spec under scripts/ in the test:scripts lane', () => {
    const isSpec = (name: string): boolean => name.endsWith('.spec.js') || name.endsWith('.spec.mjs');
    const onDisk = readdirSync(join(repoRoot, 'scripts'))
      .filter(isSpec)
      .map(name => `scripts/${name}`);
    const named = (pkg.scripts['test:scripts'] ?? '').split(/\s+/).filter(isSpec);

    // Vacuity guard: an empty directory scan or an unparsed script would pass the diff below.
    expect(onDisk.length).toBeGreaterThan(10);
    expect(named.length).toBeGreaterThan(10);

    expect({
      neverRun: onDisk.filter(path => !named.includes(path)).sort(),
      namedButAbsent: named.filter(path => !onDisk.includes(path)).sort(),
    }).toEqual({ neverRun: [], namedButAbsent: [] });
  });

  /**
   * `test/engine-real/` is run by `test:engine-real` alone, which hands node:test an explicit list of files, and the
   * build job of ci.yml and the release workflow run nothing but that script. Jest never looks in that directory, so
   * a proof written there and left out of the string runs NOWHERE, and a renamed or deleted one still named by it
   * makes the whole invocation exit non-zero on a file it cannot open. The comparison is against the directory, all
   * of it: a proof in a subdirectory, or named `*.test.mjs` or `*.spec.js`, is as unrun as a top-level `*.spec.mjs`.
   * Only the helpers under `support/` are imported rather than run.
   */
  it('runs every proof under test/engine-real/ in the test:engine-real lane', () => {
    const isProof = (path: string): boolean => /\.(mjs|js)$/.test(path) && !path.split('/').includes('support');
    const onDisk = (readdirSync(join(repoRoot, 'test', 'engine-real'), { recursive: true }) as string[])
      .map(path => `test/engine-real/${path.split('\\').join('/')}`)
      .filter(isProof);
    const named = (pkg.scripts['test:engine-real'] ?? '').split(/\s+/).filter(isProof);

    // Vacuity guard: an empty directory scan or an unparsed script would pass the diff below.
    expect(onDisk.length).toBeGreaterThanOrEqual(2);
    expect(named.length).toBeGreaterThanOrEqual(2);

    expect({
      neverRun: onDisk.filter(path => !named.includes(path)).sort(),
      namedButAbsent: named.filter(path => !onDisk.includes(path)).sort(),
    }).toEqual({ neverRun: [], namedButAbsent: [] });
  });

  /**
   * The PostgreSQL specs self-skip unless DATABASE_TYPE=postgres, so the unit lane reports one as
   * skipped, which is green. The only lane that sets it is the `test-postgres` job, which delegates
   * to `scripts/run-pg-specs.mjs` in both ci.yml and release.yml so branch and tag lanes cannot drift.
   * Verify each workflow invokes that shared runner and diff its exported PG_SPECS list against the
   * files on disk.
   */
  const sharedPgSpecs = (): string[] => {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { PG_SPECS } from './scripts/run-pg-specs.mjs'; process.stdout.write(JSON.stringify(PG_SPECS));",
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    if (result.status !== 0) {
      throw new Error(`Failed to read PG_SPECS from scripts/run-pg-specs.mjs: ${result.stderr}`);
    }
    return JSON.parse(result.stdout) as string[];
  };

  /** Every `*.spec.ts` path executed by the workflow's `test-postgres` job (shared runner + any inline spec). */
  const postgresJobSpecs = (file: string): string[] => {
    const workflow = yaml.load(readFileSync(join(repoRoot, '.github', 'workflows', file), 'utf8')) as {
      jobs?: Record<string, { steps?: { run?: string }[] }>;
    };
    const runs = (workflow.jobs?.['test-postgres']?.steps ?? []).map(step =>
      executableLinesConservative(step.run ?? ''),
    );
    const usesSharedRunner = runs.some(run => /(?:^|\n)[ \t]*node scripts\/run-pg-specs\.mjs\b/.test(run));
    const inline = runs.flatMap(run => run.split(/\s+/)).filter(token => token.endsWith('.spec.ts'));
    return [...(usesSharedRunner ? sharedPgSpecs() : []), ...inline];
  };

  it.each(['ci.yml', 'release.yml'])('runs the shared scripts/run-pg-specs.mjs runner in %s test-postgres', file => {
    const workflow = yaml.load(readFileSync(join(repoRoot, '.github', 'workflows', file), 'utf8')) as {
      jobs?: Record<string, { steps?: { run?: string }[] }>;
    };
    const runs = (workflow.jobs?.['test-postgres']?.steps ?? []).map(step =>
      executableLinesConservative(step.run ?? ''),
    );
    expect(runs.some(run => /(?:^|\n)[ \t]*node scripts\/run-pg-specs\.mjs\b/.test(run))).toBe(true);
  });

  it.each(['ci.yml', 'release.yml'])('runs every *.pg.spec.ts in the %s test-postgres job', file => {
    const isPgSpec = (path: string): boolean => path.endsWith('.pg.spec.ts');
    const onDisk = (readdirSync(join(repoRoot, 'src'), { recursive: true }) as string[])
      .filter(isPgSpec)
      .map(path => `src/${path.split('\\').join('/')}`);
    const named = postgresJobSpecs(file).filter(isPgSpec);

    // Vacuity guard: a scan or a parse that found nothing would pass the diff below.
    expect(onDisk.length).toBeGreaterThanOrEqual(5);
    expect(named.length).toBeGreaterThanOrEqual(5);

    expect({
      neverRun: onDisk.filter(path => !named.includes(path)).sort(),
      namedButAbsent: named.filter(path => !onDisk.includes(path)).sort(),
    }).toEqual({ neverRun: [], namedButAbsent: [] });
  });

  /**
   * A spec that picks its dialect from DATABASE_TYPE is not a `*.pg.spec.ts`, so the scan above never
   * sees it, yet its PostgreSQL half runs only in this job. Dropping it from both workflows at once
   * leaves release-gate-parity green (the two still agree) and the scenarios silently SQLite-only. A
   * hand-kept list cannot see a spec nobody added to it, so the list is every plain spec on disk that
   * compares DATABASE_TYPE with postgres (`===`, `!==`, or the loose forms). A spec that reads the variable
   * into another name first is not seen; compare it in place.
   */
  const dialectSwitchedSpecs = (): string[] =>
    (readdirSync(join(repoRoot, 'src'), { recursive: true }) as string[])
      .map(path => `src/${path.split('\\').join('/')}`)
      .filter(path => path.endsWith('.spec.ts') && !path.endsWith('.pg.spec.ts'))
      .filter(path => /DATABASE_TYPE\s*[!=]==?\s*['"]postgres['"]/.test(readFileSync(join(repoRoot, path), 'utf8')))
      .sort();

  it.each(['ci.yml', 'release.yml'])('runs the dialect-switched specs in the %s test-postgres job', file => {
    const onDisk = dialectSwitchedSpecs();
    const named = postgresJobSpecs(file).filter(path => !path.endsWith('.pg.spec.ts'));

    // Vacuity guard: the scan must find the twelve specs that switch today.
    expect(onDisk.length).toBeGreaterThanOrEqual(12);
    expect({
      neverRun: onDisk.filter(path => !named.includes(path)),
      unlisted: named.filter(path => !onDisk.includes(path)).sort(),
    }).toEqual({ neverRun: [], unlisted: [] });
  });

  it('names suites that exist on disk', () => {
    const paths = [...new Set([...docLane(), ...unitLaneExcludes().map(asPath)])];
    expect(paths.length).toBeGreaterThan(20);

    // A renamed spec leaves a stale entry in whichever list was not updated — and an empty lane.
    const missing = paths.filter(path => !existsSync(join(repoRoot, path)));
    expect(missing).toEqual([]);
  });
});
