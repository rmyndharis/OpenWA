import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import * as yaml from 'js-yaml';
import { CACHE_QUIT_TIMEOUT_MS } from '../cache/cache.service';
import { THROTTLER_REDIS_QUIT_TIMEOUT_MS } from '../throttler/redis-throttler.storage';
import configuration from '../../config/configuration';
import { PLUGIN_SHUTDOWN_WAIT_MS } from '../../core/plugins/plugin-loader.service';
import { ApiKeyUsageTracker } from '../../modules/auth/api-key-usage-tracker.service';
import { WS_REDIS_QUIT_TIMEOUT_MS } from '../../modules/events/redis-io.adapter';
import { INGRESS_SHUTDOWN_WAIT_MS } from '../../modules/integration/integration.constants';
import { MAX_WORKER_CLOSE_WAIT_MS } from '../../modules/queue/processors/close-worker';
import { QUEUE_NAMES } from '../../modules/queue/queue-names';
import { QUEUE_CLOSE_TIMEOUT_MS } from '../../modules/queue/shutdown-safe-queue';
import { ENGINE_TEARDOWN_TIMEOUT_MS } from '../../modules/session/session-lifecycle-fences';
import { INBOUND_COMMIT_DRAIN_SHUTDOWN_MS } from '../../modules/session/session-engine-controls';
import { AUTOSTART_SHUTDOWN_WAIT_MS } from '../../modules/session/session.service';
import { TAKEOVER_SHUTDOWN_WAIT_MS } from '../../modules/takeover/session-takeover.service';
import { PARKED_CHANGES_SHUTDOWN_PASS_MS } from '../../modules/session/message-projector.service';
import { BULK_SHUTDOWN_DRAIN_MS } from '../../modules/message/bulk-message.service';
import * as shutdownBudget from './shutdown-budget';
import {
  DEFAULT_SHUTDOWN_DELAY_MS,
  DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS,
  SHUTDOWN_KILL_DEADLINE_MS,
  SHUTDOWN_MAINTENANCE_WAIT_MS,
  SHUTDOWN_TEARDOWN_LIMIT_MS,
  SQLITE_READER_CLOSE_WAIT_MS,
  STORAGE_FALLBACK_SHUTDOWN_WAIT_MS,
  WEBHOOK_PRUNE_SHUTDOWN_WAIT_MS,
  shutdownTeardownLimitMs,
} from './shutdown-budget';

type BudgetTier = 'base' | 'plugin' | 'clustered';

interface BudgetStage {
  name: string;
  tier: BudgetTier;
  capMs: number;
}

function listProductionTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listProductionTsFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files;
}

/** Parse the documented stage rows and summary totals from shutdown-budget.ts. */
function parseBudgetDoc(source: string): {
  rows: Array<{ name: string; capMs: number }>;
  baseMs: number;
  withPluginsMs: number;
  clusteredMs: number;
} {
  const tableMatch = /\*\s+stage\s+cap\s+applies when\n([\s\S]*?)\n\s*\*\n\s*\* Base/.exec(source);
  if (!tableMatch) throw new Error('Could not find shutdown stage table in shutdown-budget.ts');
  const rows = tableMatch[1].split('\n').map(line => {
    const rowMatch = /^\s*\*\s+(.+?)\s+(\d+)\s+s\s{2,}/.exec(line);
    if (!rowMatch) throw new Error(`Could not parse shutdown stage row: ${line}`);
    return { name: rowMatch[1].trim(), capMs: Number(rowMatch[2]) * 1000 };
  });
  const baseMatch =
    /Base \(single replica, no plugins\):[^=]+=\s*(\d+)\s*s\.\s*With a plugin enabled:\s*(\d+)\s*s\./.exec(source);
  const clusteredMatch = /Clustered \(QUEUE \+ REDIS \+ plugins\):\s*(\d+)\s*s/.exec(source);
  if (!baseMatch || !clusteredMatch) {
    throw new Error('Could not parse Base/WithPlugins/Clustered summary lines in shutdown-budget.ts');
  }
  return {
    rows,
    baseMs: Number(baseMatch[1]) * 1000,
    withPluginsMs: Number(baseMatch[2]) * 1000,
    clusteredMs: Number(clusteredMatch[1]) * 1000,
  };
}

/**
 * The bounded teardown stages, summed in Nest destroy order, must fit the shipped kill deadline. The
 * totals are derived dynamically from the stage table and imported constants so adding, renaming, or
 * raising a stage fails immediately instead of drifting silently.
 */
describe('shutdown time budget', () => {
  const MIN_RESERVE_MS = 5_000;
  const root = join(__dirname, '../../..');
  const budgetSource = readFileSync(join(__dirname, 'shutdown-budget.ts'), 'utf8');
  // Each queue is its own BullModule.registerQueue module, and Nest closes modules one after the other.
  const QUEUE_COUNT = Object.keys(QUEUE_NAMES).length;
  const SEQUENTIAL_MAINTENANCE_CALLERS = [
    'src/modules/chat-media/chat-media-archive.service.ts',
    'src/modules/search/providers/builtin-fts.provider.ts',
    'src/modules/status-store/status-store.service.ts',
    'src/modules/webhook/webhook-outbox.service.ts',
  ].sort();
  // Runs in parallel inside IntegrationModule under INGRESS_SHUTDOWN_WAIT_MS,
  // or inside MessageModule under BULK_SHUTDOWN_DRAIN_MS.
  const PARALLEL_MAINTENANCE_CALLERS = [
    'src/modules/integration/integration-retention.service.ts',
    'src/modules/message/message-retention.service.ts',
    'src/modules/message/pending-message-reaper.service.ts',
  ].sort();

  const STAGES: readonly BudgetStage[] = [
    { name: 'SHUTDOWN_DELAY_MS drain', tier: 'base', capMs: DEFAULT_SHUTDOWN_DELAY_MS },
    { name: 'ingress module drains (prune 1s || 5s)', tier: 'base', capMs: INGRESS_SHUTDOWN_WAIT_MS },
    { name: 'engine teardown', tier: 'base', capMs: ENGINE_TEARDOWN_TIMEOUT_MS },
    { name: 'inbound commit drain', tier: 'base', capMs: INBOUND_COMMIT_DRAIN_SHUTDOWN_MS },
    { name: 'kept rows and changes pass', tier: 'base', capMs: PARKED_CHANGES_SHUTDOWN_PASS_MS },
    { name: 'auto-start wait', tier: 'base', capMs: AUTOSTART_SHUTDOWN_WAIT_MS },
    { name: 'takeover sweep drain', tier: 'base', capMs: TAKEOVER_SHUTDOWN_WAIT_MS },
    { name: 'message module drains (reaper/prune 1s || 5s)', tier: 'base', capMs: BULK_SHUTDOWN_DRAIN_MS },
    {
      name: `maintenance prune/index waits (${SEQUENTIAL_MAINTENANCE_CALLERS.length} x 1s)`,
      tier: 'base',
      capMs: SHUTDOWN_MAINTENANCE_WAIT_MS * SEQUENTIAL_MAINTENANCE_CALLERS.length,
    },
    { name: 'storage fallback sync drain', tier: 'base', capMs: STORAGE_FALLBACK_SHUTDOWN_WAIT_MS },
    { name: 'throttler Redis quit', tier: 'clustered', capMs: THROTTLER_REDIS_QUIT_TIMEOUT_MS },
    { name: 'webhook module drains (prune 1s || 5s)', tier: 'base', capMs: DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS },
    { name: 'queue worker close', tier: 'clustered', capMs: MAX_WORKER_CLOSE_WAIT_MS },
    { name: 'producer queue close', tier: 'clustered', capMs: QUEUE_CLOSE_TIMEOUT_MS * QUEUE_COUNT },
    { name: 'API-key usage flush', tier: 'base', capMs: ApiKeyUsageTracker.SHUTDOWN_FLUSH_TIMEOUT_MS },
    { name: 'cache Redis quit', tier: 'clustered', capMs: CACHE_QUIT_TIMEOUT_MS },
    { name: 'plugin phase (disable + pending enable)', tier: 'plugin', capMs: PLUGIN_SHUTDOWN_WAIT_MS },
    { name: 'WS restricted presence destroy', tier: 'clustered', capMs: WS_REDIS_QUIT_TIMEOUT_MS },
    { name: 'WebSocket adapter Redis quit', tier: 'clustered', capMs: WS_REDIS_QUIT_TIMEOUT_MS },
    { name: 'SQLite reader threads close', tier: 'base', capMs: SQLITE_READER_CLOSE_WAIT_MS },
    { name: 'HTTP close', tier: 'base', capMs: 0 },
  ];

  const sumTiers = (...tiers: BudgetTier[]): number =>
    STAGES.filter(stage => tiers.includes(stage.tier)).reduce((sum, stage) => sum + stage.capMs, 0);

  const base = sumTiers('base');
  const withPlugins = sumTiers('base', 'plugin');
  const clustered = sumTiers('base', 'plugin', 'clustered');

  it('derives base, plugin, and clustered sums that match every row and total in shutdown-budget.ts', () => {
    const doc = parseBudgetDoc(budgetSource);
    expect(doc.rows).toEqual(STAGES.map(({ name, capMs }) => ({ name, capMs })));
    expect(base).toBe(doc.baseMs);
    expect(withPlugins).toBe(doc.withPluginsMs);
    expect(clustered).toBe(doc.clusteredMs);
    expect(WEBHOOK_PRUNE_SHUTDOWN_WAIT_MS).toBeLessThanOrEqual(DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS);
    // The integration retention prune waits beside the ingress reconciler and redrive, in the same module.
    expect(SHUTDOWN_MAINTENANCE_WAIT_MS).toBeLessThanOrEqual(INGRESS_SHUTDOWN_WAIT_MS);
    // The pending-message reaper and message retention prune wait beside bulk drain, in MessageModule.
    expect(SHUTDOWN_MAINTENANCE_WAIT_MS).toBeLessThanOrEqual(BULK_SHUTDOWN_DRAIN_MS);
  });

  it('accounts for every numeric export in shutdown-budget.ts so a new wait constant cannot drift silently', () => {
    const exportedNumericConstants = Object.entries(shutdownBudget)
      .filter(([, value]) => typeof value === 'number')
      .map(([name]) => name)
      .sort();
    expect(exportedNumericConstants).toEqual(
      [
        'DEFAULT_SHUTDOWN_DELAY_MS',
        'DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS',
        'MAX_TIMER_MS',
        'SHUTDOWN_KILL_DEADLINE_MS',
        'SHUTDOWN_KILL_MARGIN_MS',
        'SHUTDOWN_MAINTENANCE_WAIT_MS',
        'SHUTDOWN_TEARDOWN_LIMIT_MS',
        'SQLITE_READER_CLOSE_WAIT_MS',
        'STORAGE_FALLBACK_SHUTDOWN_WAIT_MS',
        'WEBHOOK_PRUNE_SHUTDOWN_WAIT_MS',
      ].sort(),
    );
  });

  it('accounts for every production caller of SHUTDOWN_MAINTENANCE_WAIT_MS', () => {
    const callers = listProductionTsFiles(join(root, 'src'))
      .map(file => relative(root, file).replace(/\\/g, '/'))
      .filter(rel => rel !== 'src/common/services/shutdown-budget.ts')
      .filter(rel => /\bSHUTDOWN_MAINTENANCE_WAIT_MS\b/.test(readFileSync(join(root, rel), 'utf8')))
      .sort();
    expect(callers).toEqual([...SEQUENTIAL_MAINTENANCE_CALLERS, ...PARALLEL_MAINTENANCE_CALLERS].sort());
  });

  it('registers one queue module per queue name, so the queue stage is counted per queue', () => {
    const source = readFileSync(join(root, 'src/modules/queue/queue.module.ts'), 'utf8');
    expect(source.match(/BullModule\.registerQueue(Async)?\(/g)).toHaveLength(QUEUE_COUNT);
  });

  it('uses the webhook drain default the budget is written for', () => {
    expect(configuration().webhook.shutdownDrainMs).toBe(DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS);
  });

  // The reserve pays for the uncapped hooks after the HTTP close. A stage added or raised eats into it; the
  // message names the fix, so the failure does not read as a bare number mismatch.
  it('leaves a reserve for the hooks after the HTTP close, even when every cap is hit at once', () => {
    const reserveMs = SHUTDOWN_TEARDOWN_LIMIT_MS - (clustered - DEFAULT_SHUTDOWN_DELAY_MS);
    expect(
      reserveMs >= MIN_RESERVE_MS
        ? 'ok'
        : `reserve ${reserveMs} ms < ${MIN_RESERVE_MS} ms: raise SHUTDOWN_KILL_DEADLINE_MS, both compose files and the chart in step`,
    ).toBe('ok');
  });

  it('keeps the 82 s teardown limit and the 5 s kill margin the docs quote', () => {
    expect(SHUTDOWN_TEARDOWN_LIMIT_MS).toBe(82_000);
    expect(SHUTDOWN_KILL_DEADLINE_MS - DEFAULT_SHUTDOWN_DELAY_MS - SHUTDOWN_TEARDOWN_LIMIT_MS).toBe(5_000);
  });

  // The prose that quotes the limit and the totals has to follow the constants.
  it.each([
    ['CHANGELOG.md', [SHUTDOWN_TEARDOWN_LIMIT_MS, SHUTDOWN_KILL_DEADLINE_MS]],
    ['.env.example', [SHUTDOWN_TEARDOWN_LIMIT_MS, SHUTDOWN_KILL_DEADLINE_MS]],
    ['docs/06-api-specification.md', [SHUTDOWN_TEARDOWN_LIMIT_MS]],
    ['docker-compose.yml', [SHUTDOWN_TEARDOWN_LIMIT_MS, base, clustered]],
    ['charts/openwa/values.yaml', [SHUTDOWN_TEARDOWN_LIMIT_MS, clustered]],
  ])('quotes the current figures in %s', (file, figures) => {
    const text = readFileSync(join(root, file), 'utf8');
    for (const ms of figures) expect(text).toMatch(new RegExp(`\\b${ms / 1000} ?s\\b`));
  });

  it('moves the teardown limit 1:1 with WEBHOOK_SHUTDOWN_DRAIN_MS and keeps it a valid timer delay', () => {
    expect(shutdownTeardownLimitMs(DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS)).toBe(SHUTDOWN_TEARDOWN_LIMIT_MS);
    expect(shutdownTeardownLimitMs(DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS + 7_000)).toBe(SHUTDOWN_TEARDOWN_LIMIT_MS + 7_000);
    expect(shutdownTeardownLimitMs(0)).toBe(SHUTDOWN_TEARDOWN_LIMIT_MS - DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS);
    expect(shutdownTeardownLimitMs(Number.MAX_SAFE_INTEGER)).toBe(2 ** 31 - 1);
  });

  it('matches the shipped kill deadlines in both compose files and the Helm chart', () => {
    const grace = (file: string) =>
      Number(/^\s+stop_grace_period: (\d+)s$/m.exec(readFileSync(join(root, file), 'utf8'))?.[1]) * 1000;
    const values = readFileSync(join(root, 'charts/openwa/values.yaml'), 'utf8');
    expect(grace('docker-compose.yml')).toBe(SHUTDOWN_KILL_DEADLINE_MS);
    expect(grace('docker-compose.dev.yml')).toBe(SHUTDOWN_KILL_DEADLINE_MS);
    expect(Number(/^terminationGracePeriodSeconds: (\d+)$/m.exec(values)?.[1]) * 1000).toBe(SHUTDOWN_KILL_DEADLINE_MS);
  });

  // dumb-init is PID 1 as root and gosu then runs node as uid 997. A root process without CAP_KILL can only
  // signal its own uid, so a cap_drop ALL stack that does not re-add KILL never delivers SIGTERM to node:
  // every stop waits out the whole kill deadline and ends in SIGKILL with no teardown at all.
  it.each(['docker-compose.yml', 'docker-compose.dev.yml'])('%s re-adds KILL so dumb-init can signal node', file => {
    const compose = yaml.load(readFileSync(join(root, file), 'utf8')) as {
      services: Record<string, { container_name?: string; cap_drop?: string[]; cap_add?: string[] }>;
    };
    const api = Object.values(compose.services).find(service => service.container_name === 'openwa-api');
    expect(api?.cap_drop).toContain('ALL');
    expect(api?.cap_add).toContain('KILL');
  });

  it('re-adds KILL in the Helm chart and in the Kubernetes example of the scaling guide', () => {
    const values = yaml.load(readFileSync(join(root, 'charts/openwa/values.yaml'), 'utf8')) as {
      containerSecurityContext: { capabilities: { add: string[] } };
    };
    expect(values.containerSecurityContext.capabilities.add).toContain('KILL');
    const scaling = readFileSync(join(root, 'docs/13-horizontal-scaling.md'), 'utf8');
    expect(scaling).toMatch(/add: \[[^\]]*'KILL'[^\]]*\]/);
    // Kubernetes' default grace of 30 s is shorter than the teardown can take, so the example sets the deadline.
    expect(scaling).toContain(`terminationGracePeriodSeconds: ${SHUTDOWN_KILL_DEADLINE_MS / 1000}`);
  });

  it('destroys open sockets at the HTTP close, which the table counts as 0 s', () => {
    expect(readFileSync(join(root, 'src/main.ts'), 'utf8')).toMatch(/^\s+forceCloseConnections: true,/m);
  });
});
