import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { engineCapabilityMatrix } from './engine-capability-matrix';

/**
 * `docs/29` states the matrix's figures in many places: the intro, the architecture prose, a
 * mermaid node, the §29.4 and §29.6 headings, the §29.4 totals and the §29.8 summary. All of them are
 * hand-written restatements of what `engine-capability-matrix.ts` contains.
 *
 * Adding one interface method updated the matrix and §29.8 and left the other six behind, and
 * nothing noticed: the parity gates compare the matrix to the interface, and no check reads the
 * prose. This binds every count-shaped claim in the file to the source it restates.
 */
/**
 * The same document also names the two engine LIBRARY versions, in the intro and again in the
 * architecture mermaid node. Those are hand-written too, and nothing read them: the Baileys pin
 * moved to 7.0.0-rc14 while both places still said rc13, so the file that exists to be the
 * authority on engine capability was describing a build the tree does not install.
 */
describe('docs/29 names the engine library versions the tree pins', () => {
  const repoRoot = join(__dirname, '..', '..');
  const doc = readFileSync(join(repoRoot, 'docs', '29-engine-capability-matrix.md'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };

  it.each([
    ['whatsapp-web.js', 'whatsapp-web.js'],
    ['@whiskeysockets/baileys', '@whiskeysockets/baileys'],
  ])('states the installed %s version', (_label, dependency) => {
    const pinned = pkg.dependencies[dependency];
    expect(pinned).toBeTruthy();

    // Exact pins, not ranges: a caret here would make "the version docs/29 must name" ambiguous.
    expect(pinned).toMatch(/^\d/);
    expect(doc).toContain(pinned);
  });

  it('names no other exact version of either library', () => {
    // Non-vacuity, and the actual failure mode: a stale version sitting beside a correct figure
    // elsewhere in the file, so a containment check alone would pass. A library reference is not
    // always adjacent to its version either: the intro names the package in backticks a line above
    // its build, so an adjacency scan would miss exactly one of the two places this gate protects.
    //
    // Scan by each pin's own `major.minor.` prefix instead. That is specific enough to skip the
    // section numbers (29.x.y) and the WhatsApp Web build (2.3000.x) that share the file, and catches
    // a drifted build wherever it sits. `1.34.x` is left alone on purpose: a `.x` release-line
    // reference has no digit in its patch position, so the `\d` below never matches it.
    for (const pin of [pkg.dependencies['whatsapp-web.js'], pkg.dependencies['@whiskeysockets/baileys']]) {
      const [major, minor] = pin.split('.');
      const shape = new RegExp(String.raw`\b${major}\.${minor}\.\d[\w.-]*`, 'g');
      const found = doc.match(shape) ?? [];
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter(v => v !== pin)).toEqual([]);
    }
  });
});

describe('docs/29 counts match the capability matrix', () => {
  const read = (...parts: string[]): string => readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');

  /**
   * Recount from the matrix VALUE. The matrix is derived (interface inventory + curated
   * exceptions), so the file text no longer carries one row per method — the derived object is
   * the one source the figures restate, and reading it directly cannot drop a row the way a
   * line-oriented parse could.
   */
  const recount = () => {
    const rows = Object.values(engineCapabilityMatrix()).map(entry => ({
      wwjs: entry.wwjs.status,
      baileys: entry.baileys.status,
    }));
    // Non-vacuous: an empty or truncated matrix would understate every figure and make the whole
    // document "agree".
    expect(rows.length).toBeGreaterThan(80);

    const ok = (s: string): boolean => s === 'supported';
    const supported = rows.filter(r => ok(r.wwjs)).length + rows.filter(r => ok(r.baileys)).length;
    // The REST caller's view counts the two store-backed status reads as neutral rather than
    // wwjs-only; docs/29 states that adjustment explicitly where it uses the figure.
    const neutralRaw = rows.filter(r => ok(r.wwjs) && ok(r.baileys)).length;
    // 'not-available' exactly, not "not supported": the document states uncertain cells separately.
    const wwjsNotAvailable = rows.filter(r => r.wwjs === 'not-available').length;
    const baileysNotAvailable = rows.filter(r => r.baileys === 'not-available').length;
    return {
      methods: rows.length,
      cells: rows.length * 2,
      supported,
      neutral: neutralRaw + 2,
      notAvailable: wwjsNotAvailable + baileysNotAvailable,
      wwjsNotAvailable,
      baileysNotAvailable,
    };
  };

  /** Every phrasing in the file that restates one of those figures. */
  const CLAIMS: { label: string; re: RegExp; of: keyof ReturnType<typeof recount> }[] = [
    { label: 'intro coverage', re: /Coverage is total: all (\d+) `IWhatsAppEngine` methods/, of: 'methods' },
    { label: 'section guide', re: /Rows are the (\d+) `IWhatsAppEngine` methods/, of: 'methods' },
    { label: 'architecture prose', re: /`IWhatsAppEngine` interface \((\d+) methods/, of: 'methods' },
    { label: 'mermaid node', re: /IWhatsAppEngine - (\d+) methods/, of: 'methods' },
    { label: '29.4 heading', re: /contract view \((\d+) methods\)/, of: 'methods' },
    { label: '29.4 totals methods', re: /\*\*Totals:\*\* (\d+) methods/, of: 'methods' },
    { label: '29.4 totals cells', re: /\*\*Totals:\*\* \d+ methods → (\d+) adapter cells/, of: 'cells' },
    { label: '29.4 totals supported', re: /adapter cells: \*\*(\d+) ✅/, of: 'supported' },
    { label: '29.4 REST view', re: /From the REST caller's side: \*\*(\d+)\*\* methods/, of: 'neutral' },
    { label: '29.8 methods', re: /- \*\*(\d+)\*\* interface methods/, of: 'methods' },
    { label: '29.8 cells', re: /interface methods → \*\*(\d+)\*\* adapter cells/, of: 'cells' },
    { label: '29.8 supported', re: /adapter cells: \*\*(\d+) ✅\*\*/, of: 'supported' },
    { label: '29.8 restated supported', re: /Of the (\d+) ✅ cells/, of: 'supported' },
    { label: '29.8 REST view', re: /REST caller's view: \*\*(\d+)\*\* engine-neutral/, of: 'neutral' },
    { label: '29.4 totals not-available', re: /adapter cells: \*\*\d+ ✅, (\d+) ❌\*\*/, of: 'notAvailable' },
    { label: '29.6 heading', re: /^## 29\.6 The (\d+) not-available cells/m, of: 'notAvailable' },
    { label: '29.6.1 heading', re: /^### 29\.6\.1 Baileys adapter \((\d+) cells\)/m, of: 'baileysNotAvailable' },
    { label: '29.6.2 heading', re: /^### 29\.6\.2 wwjs adapter \((\d+) cells\)/m, of: 'wwjsNotAvailable' },
    { label: '29.8 not-available', re: /\*\*\d+ ✅\*\* \/ \*\*(\d+) ❌\*\*/, of: 'notAvailable' },
  ];

  /**
   * The patch counts are a SEPARATE source — `scripts/` — and were outside the claim list above, so
   * they drifted exactly the way the interface figures used to: this release added a patcher to each
   * library and the mermaid node kept saying 4 and 1. Derived from disk the same way
   * `scripts/dockerfile-patchers.spec.js` derives its list, so adding a patcher updates the expected
   * value rather than requiring someone to remember the prose.
   */
  const patchCounts = () => {
    const files = readdirSync(join(__dirname, '..', '..', 'scripts')).filter(
      f => f.startsWith('patch-') && f.endsWith('.js') && !f.endsWith('.spec.js'),
    );
    return {
      total: files.length,
      wwjs: files.filter(f => f.startsWith('patch-wwebjs-')).length,
      baileys: files.filter(f => f.startsWith('patch-baileys-')).length,
    };
  };

  it('states the install-time patch counts the scripts directory actually contains', () => {
    const expected = patchCounts();
    const doc = read('docs', '29-engine-capability-matrix.md');

    // Guard the derivation: a renamed prefix would make every expectation below zero and pass.
    expect(expected.total).toBeGreaterThan(4);
    expect(expected.wwjs + expected.baileys).toBe(expected.total);

    // 29.3's opening sentence and 29.3.2's split spell the figure in prose rather than digits, which
    // is why they drifted while the digit-shaped claims held: a patcher was added to each library and
    // the words stayed at "five" and "1 on Baileys".
    const WORDS: Record<string, number> = {
      four: 4,
      five: 5,
      six: 6,
      seven: 7,
      eight: 8,
      nine: 9,
      ten: 10,
      eleven: 11,
      twelve: 12,
      thirteen: 13,
      fourteen: 14,
      fifteen: 15,
      sixteen: 16,
      seventeen: 17,
      eighteen: 18,
    };
    const spelled = doc.match(/OpenWA ships (\w+) exact, self-disabling source transforms/);
    const wrongProse: string[] = [];
    if (!spelled) wrongProse.push('29.3 opening: phrasing no longer found in the document');
    else if (WORDS[spelled[1]] !== expected.total) {
      wrongProse.push(`29.3 opening: says ${spelled[1]}, scripts/ has ${expected.total}`);
    }
    // docs/12's missing-patch entry restates the same total in words.
    const faq = read('docs', '12-troubleshooting-faq.md').match(/OpenWA applies (\w+) exact source transforms/);
    if (!faq) wrongProse.push('docs/12 missing-patch cause: phrasing no longer found in the document');
    else if (WORDS[faq[1]] !== expected.total) {
      wrongProse.push(`docs/12 missing-patch cause: says ${faq[1]}, scripts/ has ${expected.total}`);
    }

    const claims: { label: string; re: RegExp; want: number }[] = [
      { label: 'intro total', re: /(\d+) install-time patches \(29\.3\)/, want: expected.total },
      { label: '29.3.2 split wwjs', re: /engine-specific \((\d+) on wwjs/, want: expected.wwjs },
      {
        label: '29.3.2 split baileys',
        re: /engine-specific \(\d+ on wwjs,\s*(\d+) on Baileys\)/,
        want: expected.baileys,
      },
      { label: 'mermaid wwjs node', re: /whatsapp-web\.js [\d.]+<br\/>\+ (\d+) OpenWA patch/, want: expected.wwjs },
      { label: 'mermaid baileys node', re: /baileys [\w.-]+<br\/>\+ (\d+) OpenWA patch/, want: expected.baileys },
      { label: '29.8 total', re: /- \*\*(\d+)\*\* install-time patches/, want: expected.total },
      { label: '29.8 split', re: /install-time patches \((\d+) whatsapp-web\.js/, want: expected.wwjs },
      {
        label: '29.8 split baileys',
        re: /install-time patches \(\d+ whatsapp-web\.js \+ (\d+) Baileys\)/,
        want: expected.baileys,
      },
    ];

    const wrong: string[] = [];
    for (const claim of claims) {
      const found = doc.match(claim.re);
      // A phrasing that stopped matching is drift too — the claim did not disappear, the check did.
      if (!found) {
        wrong.push(`${claim.label}: phrasing no longer found in the document`);
        continue;
      }
      const actual = Number(found[1]);
      if (actual !== claim.want) wrong.push(`${claim.label}: says ${actual}, scripts/ has ${claim.want}`);
    }

    expect([...wrongProse, ...wrong]).toEqual([]);
  });

  /**
   * The figures below restate something the DOCUMENT itself contains rather than the matrix, so a
   * matrix-derived check cannot see them drift — and they did: demoting one cell moved the
   * not-available span, marking three rows moved the patch-dependency count, and the 29.5.2 prose
   * split kept the pre-demotion numbers. Each is recounted from the table it summarises.
   */
  it('summarises its own tables with the numbers those tables contain', () => {
    const doc = read('docs', '29-engine-capability-matrix.md');
    const wrong: string[] = [];

    const section = (from: RegExp, to: RegExp): string => {
      const start = doc.search(from);
      const end = doc.slice(start + 1).search(to);
      return end < 0 ? doc.slice(start) : doc.slice(start, start + 1 + end);
    };

    // 29.8's not-available span must match 29.4's, which the matrix-derived test already pins.
    const spanning = doc.match(/0 uncertain\), spanning \*\*(\d+)\*\* methods/);
    const across = doc.match(/0 uncertain\) across (\d+) methods/);
    if (!spanning || !across) wrong.push('not-available span: one of the two phrasings no longer matches');
    else if (spanning[1] !== across[1])
      wrong.push(`not-available span: 29.8 says ${spanning[1]}, 29.4 says ${across[1]}`);

    // 29.8's wwjs patch-dependency count must match the ✅🔧ⁿ marks 29.4 actually carries. 🔧⁶ is the
    // one baileys row-level mark, so it is excluded from the wwjs figure. The class spans every
    // superscript a patcher can carry rather than the ones that happen to be row-marked today: a
    // narrower class makes a NEW mark invisible here, so adding a patcher and marking its row would
    // read as drift in the claim rather than agreement.
    const contract = section(/^## 29\.4 /m, /^## 29\.5 /m);
    const marks = [...contract.matchAll(/✅🔧([¹²³⁴⁵⁶⁷⁸⁹])/g)].map(m => m[1]);
    const wwjsMarks = marks.filter(m => m !== '⁶').length;
    const claimed = doc.match(/\*\*(\d+) wwjs cells carry an explicit patch dependency\*\*/);
    if (!claimed) wrong.push('patch dependency count: phrasing no longer found');
    else if (Number(claimed[1]) !== wwjsMarks) {
      wrong.push(`patch dependency count: says ${claimed[1]}, 29.4 carries ${wwjsMarks}`);
    }

    // 29.8's wwjs inventory split must match the 29.5.2 table it summarises.
    const inventory = section(/^### 29\.5\.2 /m, /^### 29\.5\.3 /m);
    const wired = (inventory.match(/^\| `[^|]+\| *✅/gm) ?? []).length;
    const unexposed = (inventory.match(/^\| `[^|]+\| *❌/gm) ?? []).length;
    const split = doc.match(/wwjs \*\*\d+\*\* Client methods: (\d+) wired,[\s\S]{0,60}?\*\*(\d+) ❌ not\s+exposed\*\*/);
    if (!split) wrong.push('29.5.2 split: phrasing no longer found');
    else {
      if (Number(split[1]) !== wired) wrong.push(`29.5.2 wired: says ${split[1]}, the table has ${wired}`);
      if (Number(split[2]) !== unexposed)
        wrong.push(`29.5.2 not-exposed: says ${split[2]}, the table has ${unexposed}`);
    }

    // The ❌ rows are three kinds: the real capabilities that are missing (the backlog), the rows an adapter page function
    // serves (marked `run in-page`, exposed and not backlog) and the session and transport settings. 29.8 states the
    // three, and they must add up to the rows of the table, the served ones being the rows that carry the mark.
    const inPage = (inventory.match(/^\| `[^|]+\| *❌ \*\*not exposed\*\* \(run in-page\)/gm) ?? []).length;
    const kinds = doc.match(
      /\((\d+) real capabilities, (\d+) served in-page\s+by an adapter page function, and (\d+) session\/transport settings/,
    );
    if (!kinds) wrong.push('29.8 not-exposed kinds: phrasing no longer found');
    else {
      const [real, served, settings] = kinds.slice(1).map(Number);
      if (served !== inPage) wrong.push(`29.8 served in-page: says ${served}, the table marks ${inPage}`);
      if (real + served + settings !== unexposed) {
        wrong.push(`29.8 not-exposed kinds: add up to ${real + served + settings}, the table has ${unexposed}`);
      }
    }

    // Guard every selector: a reworded table would make all the comparisons vacuous.
    expect({ marks: marks.length > 0, wired: wired > 0, unexposed: unexposed > 0, inPage: inPage > 0 }).toEqual({
      marks: true,
      wired: true,
      unexposed: true,
      inPage: true,
    });
    expect(wrong).toEqual([]);
  });

  it('states the same figures everywhere it states them', () => {
    const expected = recount();
    const doc = read('docs', '29-engine-capability-matrix.md');

    const wrong: string[] = [];
    for (const claim of CLAIMS) {
      const found = doc.match(claim.re);
      // A phrasing that stopped matching is drift too — the claim did not disappear, the check did.
      if (!found) {
        wrong.push(`${claim.label}: phrasing no longer found in the document`);
        continue;
      }
      const actual = Number(found[1]);
      if (actual !== expected[claim.of]) {
        wrong.push(`${claim.label}: says ${actual}, matrix has ${expected[claim.of]}`);
      }
    }

    expect(wrong).toEqual([]);
  });

  it('excludes engine-capability-matrix.ts from the production build', () => {
    const repoRoot = join(__dirname, '..', '..');
    const configPath = join(repoRoot, 'tsconfig.build.json');
    const readResult = ts.readConfigFile(configPath, p => readFileSync(p, 'utf8'));
    expect(readResult.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, repoRoot);
    expect(parsed.errors).toEqual([]);
    const matrixPath = join(repoRoot, 'src', 'engine', 'engine-capability-matrix.ts');
    expect(parsed.fileNames).not.toContain(matrixPath);
  });
});
