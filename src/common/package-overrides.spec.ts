import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * An `overrides` entry for a package nothing in the tree depends on constrains nothing, yet reads as
 * an active security pin, and the docs cite these entries as the pins in force. Every package an
 * override names must be one the lockfile actually installs.
 */
describe('package.json overrides', () => {
  type Overrides = { [name: string]: string | Overrides };
  const read = (file: string): unknown => JSON.parse(readFileSync(join(__dirname, '..', '..', file), 'utf8'));
  const pkg = read('package.json') as { overrides?: Overrides };
  const lock = read('package-lock.json') as { packages: Record<string, unknown> };

  /** Every package an override names, at any depth, without its `@<range>` selector. */
  const named = (overrides: Overrides): string[] =>
    Object.entries(overrides).flatMap(([key, value]) => [
      ...(key === '.' ? [] : [key.replace(/(?!^)@.*$/, '')]),
      ...(typeof value === 'string' ? [] : named(value)),
    ]);

  it('names only packages the lockfile installs', () => {
    const installed = new Set(Object.keys(lock.packages).map(path => path.replace(/^.*node_modules\//, '')));
    const names = [...new Set(named(pkg.overrides ?? {}))];
    // Vacuity guard: an unparsed overrides block would pass the check below.
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter(name => !installed.has(name))).toEqual([]);
  });
});

/**
 * A lockfile written anew can bring back a version with a published advisory. `check:audit` stops at high and critical
 * ones, and only once the registry lists them.
 */
describe('locked versions with their published advisories closed', () => {
  it.each([
    ['package-lock.json', 'ws', ['8.23.4']],
    ['package-lock.json', 'brace-expansion', ['1.1.22', '2.1.8', '5.1.6']],
    ['package-lock.json', 'minimatch', ['3.1.5', '5.1.9', '11.0.28']],
    ['package-lock.json', '@isaacs/nonrecursive-glob-match', ['1.1.13']],
    ['package-lock.json', 'music-metadata', ['13.7.0']],
    ['dashboard/package-lock.json', 'ws', ['8.23.4']],
    ['dashboard/package-lock.json', 'brace-expansion', ['5.1.6']],
    ['dashboard/package-lock.json', 'minimatch', ['11.0.28']],
    ['dashboard/package-lock.json', '@isaacs/nonrecursive-glob-match', ['1.1.13']],
    ['dashboard/package-lock.json', 'i18next', ['27.2.17']],
  ])('%s holds %s at %j or later', (file, name, floors) => {
    const { packages } = JSON.parse(readFileSync(join(__dirname, '..', '..', file), 'utf8')) as {
      packages: Record<string, { version: string }>;
    };
    const copies = Object.entries(packages).filter(([path]) => path.endsWith(`node_modules/${name}`));
    expect(copies.length).toBeGreaterThan(0);
    // A copy of a later major than any named here is past them all.
    const below = copies.filter(([, { version }]) => {
      const floor = floors.find(f => parseInt(f) >= parseInt(version)) ?? '0';
      return version.localeCompare(floor, 'en', { numeric: true }) < 0;
    });
    expect(below.map(([path, { version }]) => `${path} ${version}`)).toEqual([]);
  });
});
