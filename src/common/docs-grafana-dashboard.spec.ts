import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface DashboardTarget {
  expr?: string;
  refId?: string;
  datasource?: { uid?: string };
}

interface DashboardPanel {
  id: number;
  type: string;
  title?: string;
  datasource?: { uid?: string };
  targets?: DashboardTarget[];
  panels?: DashboardPanel[];
}

interface DashboardVariable {
  name: string;
  type: string;
  definition?: string;
}

interface Dashboard {
  uid?: string;
  title?: string;
  panels: DashboardPanel[];
  templating: { list: DashboardVariable[] };
}

/**
 * `docs/examples/grafana/openwa-overview.json` is a dashboard an operator imports into Grafana, and
 * every panel in it is a PromQL string. Nothing in the build reads a PromQL string, so a metric
 * renamed or dropped in `MetricsService` would leave a panel that quietly shows "No data" — the
 * failure an operator notices only during the incident the dashboard exists for.
 *
 * This gate reads the dashboard's queries against the renderer's own emission sites, the same way
 * `docs-metrics-list.spec.ts` binds the metric table in docs/10. It also guards the one trap in the
 * naming: `openwa_messages_total` and `openwa_messages_failed_total` end in `_total` but are gauges
 * of stored rows, so `rate()` over them looks right and plots nonsense.
 */
describe('docs/examples/grafana dashboard matches the metrics OpenWA emits', () => {
  const repoRoot = join(__dirname, '..', '..');
  const read = (...parts: string[]): string => readFileSync(join(repoRoot, ...parts), 'utf8');

  const dashboard = JSON.parse(read('docs', 'examples', 'grafana', 'openwa-overview.json')) as Dashboard;

  /** Rows can nest panels when collapsed; a query inside one is a query like any other. */
  const flatten = (panels: DashboardPanel[]): DashboardPanel[] => panels.flatMap(p => [p, ...flatten(p.panels ?? [])]);
  const panels = flatten(dashboard.panels);
  const dataPanels = panels.filter(p => p.type !== 'row');

  /** Every PromQL string in the dashboard, with where it lives for the failure message. */
  const queries = (): Array<{ where: string; expr: string }> => [
    ...dataPanels.flatMap(p =>
      (p.targets ?? []).map(t => ({ where: `panel "${p.title ?? p.id}"`, expr: t.expr ?? '' })),
    ),
    ...dashboard.templating.list
      .filter(v => v.type === 'query')
      .map(v => ({ where: `variable "${v.name}"`, expr: v.definition ?? '' })),
  ];

  /**
   * Files whose lines end up in one scrape. `docs-metrics-list.spec.ts` fails when a helper spliced
   * into `render()` is missing from its own copy of this list, so it is the gate for this one too.
   */
  const RENDER_SOURCES = [
    ['src', 'modules', 'metrics', 'metrics.service.ts'],
    ['src', 'common', 'metrics', 'request-metrics.ts'],
  ];

  /** Series a PromQL query can name: gauges and counters as emitted, a histogram as its three parts. */
  const queryable = (): Map<string, 'gauge' | 'counter'> => {
    const found = new Map<string, 'gauge' | 'counter'>();
    for (const parts of RENDER_SOURCES) {
      const source = read(...parts);
      for (const [, name] of source.matchAll(/\bgauge\(\s*'([a-z][a-z0-9_]*)'/g)) {
        found.set(name, 'gauge');
      }
      for (const [, name, type] of source.matchAll(/# TYPE ([a-z][a-z0-9_]*) (gauge|counter|histogram)/g)) {
        if (type === 'histogram') {
          for (const suffix of ['_bucket', '_sum', '_count']) found.set(`${name}${suffix}`, 'counter');
        } else {
          found.set(name, type as 'gauge' | 'counter');
        }
      }
    }
    return found;
  };

  /** The series names a query mentions: OpenWA's own prefix, plus the two unprefixed RED series. */
  const SERIES = /\b((?:openwa|http)_[a-z0-9_]+)\b/g;
  const seriesIn = (expr: string): string[] => [...expr.matchAll(SERIES)].map(m => m[1]);

  // Positive control. The readers are regex-based, and one that matches nothing would make every
  // comparison below pass vacuously.
  it('reads something from both the dashboard and the renderer', () => {
    expect(queries().length).toBeGreaterThanOrEqual(20);
    expect(new Set(queries().flatMap(q => seriesIn(q.expr))).size).toBeGreaterThanOrEqual(15);
    expect(queryable().size).toBeGreaterThanOrEqual(15);
    expect(queryable().get('openwa_up')).toBe('gauge');
    expect(queryable().get('http_requests_total')).toBe('counter');
    expect(queryable().get('http_request_duration_seconds_bucket')).toBe('counter');
    // The trap named in the header comment: a `_total` suffix is not a counter here.
    expect(queryable().get('openwa_messages_total')).toBe('gauge');
    expect(queryable().get('openwa_messages_failed_total')).toBe('gauge');
  });

  it('queries only series the renderer emits', () => {
    const known = queryable();
    const unknown = queries().flatMap(q =>
      seriesIn(q.expr)
        .filter(name => !known.has(name))
        .map(name => `${name} in ${q.where}`),
    );
    expect(unknown).toEqual([]);
  });

  it('applies rate, irate, increase and resets only to counters and histogram series', () => {
    const known = queryable();
    const calls = queries().flatMap(q =>
      [...q.expr.matchAll(/\b(?:rate|irate|increase|resets)\(\s*([a-z_][a-z0-9_]*)/g)].map(m => ({
        name: m[1],
        where: q.where,
      })),
    );
    expect(calls.length).toBeGreaterThanOrEqual(5); // control: the pattern must match something

    const misapplied = calls
      .filter(call => known.get(call.name) !== 'counter')
      .map(call => `${call.name} is ${known.get(call.name) ?? 'unknown'} in ${call.where}`);
    expect(misapplied).toEqual([]);
  });

  it('feeds histogram_quantile only _bucket series', () => {
    const calls = queries().filter(q => q.expr.includes('histogram_quantile('));
    expect(calls.length).toBeGreaterThan(0); // control

    const wrong = calls.flatMap(q =>
      seriesIn(q.expr)
        .filter(name => !name.endsWith('_bucket'))
        .map(name => `${name} in ${q.where}`),
    );
    expect(wrong).toEqual([]);
  });

  it('writes label_replace group references as ${1}, never as $1 followed by a name character', () => {
    // Prometheus expands the replacement with Go's regexp.Expand, which reads `$1xx` as a group named
    // "1xx", finds none and substitutes nothing. The label then vanishes without an error, and a panel
    // that groups by it collapses into one unlabelled series.
    const ambiguous = queries().flatMap(q => [...q.expr.matchAll(/\$\d+[A-Za-z_]/g)].map(m => `${m[0]} in ${q.where}`));
    expect(ambiguous).toEqual([]);
  });

  it('gives every panel a unique id, the datasource variable and at least one query', () => {
    const ids = panels.map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);

    const problems = dataPanels.flatMap(p => {
      const where = `panel "${p.title ?? p.id}"`;
      const targets = p.targets ?? [];
      const found: string[] = [];
      if (targets.length === 0) found.push(`${where} has no query`);
      if (targets.some(t => !t.expr?.trim())) found.push(`${where} has an empty query`);
      if (new Set(targets.map(t => t.refId)).size !== targets.length) found.push(`${where} repeats a refId`);
      // A pinned uid only exists on the Grafana the author exported from; the variable resolves anywhere.
      if (p.datasource?.uid !== '${datasource}') found.push(`${where} does not use the datasource variable`);
      if (targets.some(t => t.datasource?.uid !== '${datasource}')) {
        found.push(`${where} has a query that does not use the datasource variable`);
      }
      return found;
    });
    expect(problems).toEqual([]);
  });

  it('declares every dashboard variable its queries use', () => {
    const declared = new Set(dashboard.templating.list.map(v => v.name));
    expect(declared.has('datasource')).toBe(true); // control: the list was read

    // `$__rate_interval` and the other `$__` names are Grafana built-ins; `$1` in a label_replace
    // replacement starts with a digit and is not a name either.
    const undeclared = queries().flatMap(q =>
      [...q.expr.matchAll(/\$\{?([A-Za-z][A-Za-z0-9_]*)\}?/g)]
        .map(m => m[1])
        .filter(name => !declared.has(name))
        .map(name => `$${name} in ${q.where}`),
    );
    expect(undeclared).toEqual([]);
  });

  it('keeps a stable uid and title so a reimport updates the dashboard instead of adding one', () => {
    expect(dashboard.uid).toBe('openwa-overview');
    expect(dashboard.title).toBe('OpenWA Overview');
  });
});
