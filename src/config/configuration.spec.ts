import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import configuration, {
  DEFAULT_DATA_DIR,
  PINNED_BROWSER_LOCALE,
  resolveNonNegativeIntEnv,
  withPinnedBrowserLocale,
} from './configuration';

describe('configuration — main DB synchronize', () => {
  const orig = process.env.MAIN_DATABASE_SYNCHRONIZE;

  afterEach(() => {
    if (orig === undefined) delete process.env.MAIN_DATABASE_SYNCHRONIZE;
    else process.env.MAIN_DATABASE_SYNCHRONIZE = orig;
  });

  it('defaults the main DB to its migration chain (synchronize off), including a blank compose forward', () => {
    delete process.env.MAIN_DATABASE_SYNCHRONIZE;
    expect(configuration().database.synchronize).toBe(false);
    process.env.MAIN_DATABASE_SYNCHRONIZE = '';
    expect(configuration().database.synchronize).toBe(false);
  });

  it('synchronizes only when MAIN_DATABASE_SYNCHRONIZE="true"', () => {
    process.env.MAIN_DATABASE_SYNCHRONIZE = 'false';
    expect(configuration().database.synchronize).toBe(false);
    process.env.MAIN_DATABASE_SYNCHRONIZE = 'true';
    expect(configuration().database.synchronize).toBe(true);
  });
});

describe('configuration — Postgres database name', () => {
  const orig = process.env.DATABASE_NAME;
  afterEach(() => {
    if (orig === undefined) delete process.env.DATABASE_NAME;
    else process.env.DATABASE_NAME = orig;
  });

  it('resolves dataDatabase.name from DATABASE_NAME (matches the migration CLI), default openwa', () => {
    delete process.env.DATABASE_NAME;
    expect(configuration().dataDatabase.name).toBe('openwa');
    process.env.DATABASE_NAME = 'prod_db';
    expect(configuration().dataDatabase.name).toBe('prod_db');
    process.env.DATABASE_NAME = '  padded_db  ';
    expect(configuration().dataDatabase.name).toBe('padded_db');
    process.env.DATABASE_NAME = '   ';
    expect(configuration().dataDatabase.name).toBe('openwa');
  });
});

describe('configuration — Puppeteer args delimiter', () => {
  const orig = process.env.PUPPETEER_ARGS;
  afterEach(() => {
    if (orig === undefined) delete process.env.PUPPETEER_ARGS;
    else process.env.PUPPETEER_ARGS = orig;
  });

  // The dashboard Infrastructure form persists browser args space-separated, while .env/compose
  // use commas. The parser must accept both so each flag reaches Chromium as a discrete argv token
  // (a single glued token like "--no-sandbox --disable-gpu" silently neuters --no-sandbox).
  it('splits space-separated PUPPETEER_ARGS into discrete flags (dashboard-written form)', () => {
    process.env.PUPPETEER_ARGS = '--no-sandbox --disable-gpu';
    // The locale pin is appended after the split (see withPinnedBrowserLocale) — assert the split
    // itself, not the whole list, so this test keeps testing the delimiter and nothing else.
    expect(configuration().engine.puppeteer.args.slice(0, 2)).toEqual(['--no-sandbox', '--disable-gpu']);
  });

  it('still splits comma-separated PUPPETEER_ARGS (.env / docker-compose form)', () => {
    process.env.PUPPETEER_ARGS = '--no-sandbox,--disable-setuid-sandbox';
    expect(configuration().engine.puppeteer.args.slice(0, 2)).toEqual(['--no-sandbox', '--disable-setuid-sandbox']);
  });

  // A comma only separates flags when the next token is a flag: Chromium flag values carry commas
  // themselves, and splitting inside one turned its tail into a stray positional argument.
  it('keeps a comma inside a flag value in that flag', () => {
    process.env.PUPPETEER_ARGS =
      '--no-sandbox,--disable-features=IsolateOrigins,site-per-process, --window-size=1280,720 --disable-gpu,';
    expect(configuration().engine.puppeteer.args.slice(0, 4)).toEqual([
      '--no-sandbox',
      '--disable-features=IsolateOrigins,site-per-process',
      '--window-size=1280,720',
      '--disable-gpu',
    ]);
  });

  it('defaults to the Docker-relevant sandbox flag set when unset', () => {
    delete process.env.PUPPETEER_ARGS;
    expect(configuration().engine.puppeteer.args).toEqual([
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--lang=${PINNED_BROWSER_LOCALE}`,
    ]);
  });

  it.each(['   ', ',,,', ' , , '])(
    'falls back to the default sandbox flag set when PUPPETEER_ARGS=%j parses to zero flags',
    blankOrCommas => {
      process.env.PUPPETEER_ARGS = blankOrCommas;
      expect(configuration().engine.puppeteer.args).toEqual([
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        `--lang=${PINNED_BROWSER_LOCALE}`,
      ]);
    },
  );
});

describe('configuration — Postgres pool timeouts', () => {
  const keys = ['DATABASE_STATEMENT_TIMEOUT_MS', 'DATABASE_IDLE_TIMEOUT_MS', 'DATABASE_CONNECTION_TIMEOUT_MS'];
  const orig: Record<string, string | undefined> = {};
  beforeEach(() => keys.forEach(k => (orig[k] = process.env[k])));
  afterEach(() =>
    keys.forEach(k => {
      if (orig[k] === undefined) delete process.env[k];
      else process.env[k] = orig[k];
    }),
  );

  it('defaults to sane pool timeouts (30s statement, 30s idle, 10s connection)', () => {
    keys.forEach(k => delete process.env[k]);
    const cfg = configuration().dataDatabase;
    expect(cfg.statementTimeoutMs).toBe(30000);
    expect(cfg.idleTimeoutMs).toBe(30000);
    expect(cfg.connectionTimeoutMs).toBe(10000);
  });

  it('honors env overrides (incl. 0 to disable a timeout)', () => {
    process.env.DATABASE_STATEMENT_TIMEOUT_MS = '0';
    process.env.DATABASE_IDLE_TIMEOUT_MS = '15000';
    process.env.DATABASE_CONNECTION_TIMEOUT_MS = '2000';
    const cfg = configuration().dataDatabase;
    expect(cfg.statementTimeoutMs).toBe(0);
    expect(cfg.idleTimeoutMs).toBe(15000);
    expect(cfg.connectionTimeoutMs).toBe(2000);
  });
});

describe('configuration — plugins directory default', () => {
  const orig = process.env.PLUGINS_DIR;
  afterEach(() => {
    if (orig === undefined) delete process.env.PLUGINS_DIR;
    else process.env.PLUGINS_DIR = orig;
  });

  // The package dir and the registry are two halves of one install: PluginStorageService writes
  // <dataDir>/plugins/registry.json, so a package dir defaulting anywhere else means the loader scans
  // an empty tree while the registry still lists every plugin as installed — and, in Docker, an
  // install lands in the container layer instead of on the data volume.
  it('defaults plugins.dir to <dataDir>/plugins so plugin code and the registry share one tree', () => {
    delete process.env.PLUGINS_DIR;
    const cfg = configuration();
    expect(cfg.dataDir).toBe(DEFAULT_DATA_DIR);
    expect(cfg.plugins.dir).toBe(path.join(cfg.dataDir, 'plugins'));
  });

  it('exposes the historical ./plugins default as legacyDir so an existing install keeps loading', () => {
    delete process.env.PLUGINS_DIR;
    expect(configuration().plugins.legacyDir).toBe('./plugins');
  });

  it('lets an explicit PLUGINS_DIR win, and drops the legacy fallback with it', () => {
    process.env.PLUGINS_DIR = '/srv/openwa-plugins';
    const cfg = configuration();
    expect(cfg.plugins.dir).toBe('/srv/openwa-plugins');
    // An operator who named the directory has said where plugins live; nothing may second-guess it.
    expect(cfg.plugins.legacyDir).toBeNull();
  });
});

describe('configuration — plugin download cap is fail-safe', () => {
  const orig = process.env.PLUGIN_DOWNLOAD_MAX_BYTES;
  afterEach(() => {
    if (orig === undefined) delete process.env.PLUGIN_DOWNLOAD_MAX_BYTES;
    else process.env.PLUGIN_DOWNLOAD_MAX_BYTES = orig;
  });

  it('uses the env value when it is a valid positive integer', () => {
    process.env.PLUGIN_DOWNLOAD_MAX_BYTES = '1048576';
    expect(configuration().plugins.downloadMaxBytes).toBe(1048576);
  });

  it('falls back to the 5 MB default when the env value is non-numeric or non-positive', () => {
    for (const bad of ['abc', 'unlimited', '0', '-1']) {
      process.env.PLUGIN_DOWNLOAD_MAX_BYTES = bad;
      expect(configuration().plugins.downloadMaxBytes).toBe(5 * 1024 * 1024);
    }
  });
});

describe('configuration — status media cap is fail-safe', () => {
  const orig = process.env.STATUS_MEDIA_MAX_BYTES;
  afterEach(() => {
    if (orig === undefined) delete process.env.STATUS_MEDIA_MAX_BYTES;
    else process.env.STATUS_MEDIA_MAX_BYTES = orig;
  });

  it('uses the env value when it is a valid positive integer', () => {
    process.env.STATUS_MEDIA_MAX_BYTES = '2097152';
    expect(configuration().status.mediaMaxBytes).toBe(2097152);
  });

  it('falls back to the 10 MiB default when unset, empty, non-numeric, or non-positive', () => {
    delete process.env.STATUS_MEDIA_MAX_BYTES;
    expect(configuration().status.mediaMaxBytes).toBe(10 * 1024 * 1024);
    // A non-positive value must NOT disable the per-file cap — it falls back to the default.
    for (const bad of ['', 'abc', '0', '-5']) {
      process.env.STATUS_MEDIA_MAX_BYTES = bad;
      expect(configuration().status.mediaMaxBytes).toBe(10 * 1024 * 1024);
    }
  });
});

describe('configuration — in-flight body budget', () => {
  const keys = ['INFLIGHT_BODY_BUDGET_BYTES', 'BODY_SIZE_LIMIT'];
  const orig: Record<string, string | undefined> = {};
  beforeEach(() => keys.forEach(k => (orig[k] = process.env[k])));
  afterEach(() =>
    keys.forEach(k => {
      if (orig[k] === undefined) delete process.env[k];
      else process.env[k] = orig[k];
    }),
  );

  it('defaults to 4 × the per-request body cap and scales with BODY_SIZE_LIMIT', () => {
    keys.forEach(k => delete process.env[k]);
    expect(configuration().http.inflightBodyBudgetBytes).toBe(100 * 1024 * 1024);
    process.env.BODY_SIZE_LIMIT = '5mb';
    expect(configuration().http.inflightBodyBudgetBytes).toBe(20 * 1024 * 1024);
  });

  it('honors an explicit INFLIGHT_BODY_BUDGET_BYTES override', () => {
    process.env.INFLIGHT_BODY_BUDGET_BYTES = '52428800';
    expect(configuration().http.inflightBodyBudgetBytes).toBe(52428800);
  });
});

describe('configuration — webhook fan-out knobs are fail-safe', () => {
  const keys = ['WEBHOOK_MAX_PER_SESSION', 'WEBHOOK_MEDIA_INLINE_MAX_BYTES'];
  const orig: Record<string, string | undefined> = {};
  beforeEach(() => keys.forEach(k => (orig[k] = process.env[k])));
  afterEach(() =>
    keys.forEach(k => {
      if (orig[k] === undefined) delete process.env[k];
      else process.env[k] = orig[k];
    }),
  );

  it('defaults: 16 webhooks per session, 1 MiB inline media', () => {
    keys.forEach(k => delete process.env[k]);
    expect(configuration().webhook.maxPerSession).toBe(16);
    expect(configuration().webhook.mediaInlineMaxBytes).toBe(1024 * 1024);
  });

  it('honors valid non-negative overrides (0 = cap disabled / never inline)', () => {
    process.env.WEBHOOK_MAX_PER_SESSION = '0';
    process.env.WEBHOOK_MEDIA_INLINE_MAX_BYTES = '0';
    expect(configuration().webhook.maxPerSession).toBe(0);
    expect(configuration().webhook.mediaInlineMaxBytes).toBe(0);
    process.env.WEBHOOK_MAX_PER_SESSION = '32';
    process.env.WEBHOOK_MEDIA_INLINE_MAX_BYTES = '262144';
    expect(configuration().webhook.maxPerSession).toBe(32);
    expect(configuration().webhook.mediaInlineMaxBytes).toBe(262144);
  });

  it('falls back to the defaults on garbage or negative values (never silently unlimited)', () => {
    for (const bad of ['', 'abc', '-1']) {
      process.env.WEBHOOK_MAX_PER_SESSION = bad;
      process.env.WEBHOOK_MEDIA_INLINE_MAX_BYTES = bad;
      expect(configuration().webhook.maxPerSession).toBe(16);
      expect(configuration().webhook.mediaInlineMaxBytes).toBe(1024 * 1024);
    }
  });
});

describe('configuration search namespace', () => {
  // Save/restore the SEARCH_* env vars so a CI .env that sets them cannot flake the default-value
  // assertions below (mirrors the mutate-and-restore pattern used for PLUGIN_DOWNLOAD_MAX_BYTES etc.).
  const keys = ['SEARCH_ENABLED', 'SEARCH_PROVIDER', 'SEARCH_CONTAINS_ENABLED'];
  const orig: Record<string, string | undefined> = {};
  beforeEach(() => keys.forEach(k => (orig[k] = process.env[k])));
  afterEach(() =>
    keys.forEach(k => {
      if (orig[k] === undefined) delete process.env[k];
      else process.env[k] = orig[k];
    }),
  );

  it('exposes search defaults', () => {
    keys.forEach(k => delete process.env[k]);
    const cfg = configuration();
    expect(cfg.search).toEqual({ enabled: true, provider: 'auto', containsEnabled: false });
  });
});

describe('configuration stats namespace', () => {
  const orig = process.env.STATS_CACHE_TTL_MS;
  afterEach(() => {
    if (orig === undefined) delete process.env.STATS_CACHE_TTL_MS;
    else process.env.STATS_CACHE_TTL_MS = orig;
  });

  it('exposes stats memo defaults and parses STATS_CACHE_TTL_MS (0 disables the memo)', () => {
    delete process.env.STATS_CACHE_TTL_MS;
    expect(configuration().stats.cacheTtlMs).toBe(30000);
    process.env.STATS_CACHE_TTL_MS = '0';
    expect(configuration().stats.cacheTtlMs).toBe(0);
    process.env.STATS_CACHE_TTL_MS = '60000';
    expect(configuration().stats.cacheTtlMs).toBe(60000);
  });
});

describe('configuration — webhook payload cap is fail-safe', () => {
  const orig = process.env.WEBHOOK_MAX_PAYLOAD_BYTES;
  afterEach(() => {
    if (orig === undefined) delete process.env.WEBHOOK_MAX_PAYLOAD_BYTES;
    else process.env.WEBHOOK_MAX_PAYLOAD_BYTES = orig;
  });

  it('defaults to 1 MiB and honors a valid positive override', () => {
    delete process.env.WEBHOOK_MAX_PAYLOAD_BYTES;
    expect(configuration().webhook.maxPayloadBytes).toBe(1024 * 1024);
    process.env.WEBHOOK_MAX_PAYLOAD_BYTES = '2097152';
    expect(configuration().webhook.maxPayloadBytes).toBe(2097152);
  });

  it('falls back to the default on empty, garbage, zero, or negative values', () => {
    // 0 is NOT an opt-out here (a 0-byte cap rejects every dispatch — a total webhook outage),
    // and a NaN would silently disable the cap (`payloadBytes > NaN` is always false).
    for (const bad of ['', 'abc', '0', '-1']) {
      process.env.WEBHOOK_MAX_PAYLOAD_BYTES = bad;
      expect(configuration().webhook.maxPayloadBytes).toBe(1024 * 1024);
    }
  });
});

describe('configuration: webhook degraded session concurrency', () => {
  const orig = process.env.WEBHOOK_DEGRADED_SESSION_CONCURRENCY;
  afterEach(() => {
    if (orig === undefined) delete process.env.WEBHOOK_DEGRADED_SESSION_CONCURRENCY;
    else process.env.WEBHOOK_DEGRADED_SESSION_CONCURRENCY = orig;
  });

  it('is undefined when unset or unusable, so each path derives it from its own pool', () => {
    for (const value of [undefined, '', 'abc', '0', '-2']) {
      if (value === undefined) delete process.env.WEBHOOK_DEGRADED_SESSION_CONCURRENCY;
      else process.env.WEBHOOK_DEGRADED_SESSION_CONCURRENCY = value;
      expect(configuration().webhook.degradedSessionConcurrency).toBeUndefined();
    }
  });

  it('honors a positive override', () => {
    process.env.WEBHOOK_DEGRADED_SESSION_CONCURRENCY = '3';
    expect(configuration().webhook.degradedSessionConcurrency).toBe(3);
  });
});

describe('configuration — webhook shutdown drain is fail-safe', () => {
  const orig = process.env.WEBHOOK_SHUTDOWN_DRAIN_MS;
  afterEach(() => {
    if (orig === undefined) delete process.env.WEBHOOK_SHUTDOWN_DRAIN_MS;
    else process.env.WEBHOOK_SHUTDOWN_DRAIN_MS = orig;
  });

  it('defaults to 5000 and honors a valid override, incl. an explicit 0 (no wait)', () => {
    delete process.env.WEBHOOK_SHUTDOWN_DRAIN_MS;
    expect(configuration().webhook.shutdownDrainMs).toBe(5000);
    process.env.WEBHOOK_SHUTDOWN_DRAIN_MS = '10000';
    expect(configuration().webhook.shutdownDrainMs).toBe(10000);
    process.env.WEBHOOK_SHUTDOWN_DRAIN_MS = '0';
    expect(configuration().webhook.shutdownDrainMs).toBe(0);
  });

  it('falls back to the default on blank or garbage (a NaN would remove the drain deadline)', () => {
    for (const bad of ['', '   ', 'abc', '1e4']) {
      process.env.WEBHOOK_SHUTDOWN_DRAIN_MS = bad;
      expect(configuration().webhook.shutdownDrainMs).toBe(5000);
    }
  });
});

describe('configuration: webhook failure payload retention', () => {
  const orig = process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS;
  afterEach(() => {
    if (orig === undefined) delete process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS;
    else process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS = orig;
  });

  // 0 keeps no message body on a failure row, so a changed default would start persisting every
  // failed delivery's event data on every deployment that never opted in.
  it('keeps no payload by default and honors an hours override', () => {
    delete process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS;
    expect(configuration().webhook.failurePayloadRetentionHours).toBe(0);
    process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS = '24';
    expect(configuration().webhook.failurePayloadRetentionHours).toBe(24);
  });

  it('falls back to keeping nothing on a value it cannot read', () => {
    for (const bad of ['', '24h', '-1', '1.5']) {
      process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS = bad;
      expect(configuration().webhook.failurePayloadRetentionHours).toBe(0);
    }
  });
});

describe('configuration: chat media inline mode', () => {
  const orig = process.env.MESSAGE_INLINE_MEDIA;
  afterEach(() => {
    if (orig === undefined) delete process.env.MESSAGE_INLINE_MEDIA;
    else process.env.MESSAGE_INLINE_MEDIA = orig;
  });

  // Archive mode replaces the stored inline copy, so only the exact word turns it on.
  it('stays inline unless the value is exactly archive', () => {
    delete process.env.MESSAGE_INLINE_MEDIA;
    expect(configuration().chatMedia.inlineMode).toBe('inline');
    for (const other of ['inline', 'Archive', 'ARCHIVE', ' archive', 'archive ', 'true']) {
      process.env.MESSAGE_INLINE_MEDIA = other;
      expect(configuration().chatMedia.inlineMode).toBe('inline');
    }
    process.env.MESSAGE_INLINE_MEDIA = 'archive';
    expect(configuration().chatMedia.inlineMode).toBe('archive');
  });
});

describe('resolveNonNegativeIntEnv', () => {
  it('treats blank/whitespace as unset and falls back (never the 0 opt-out sentinel)', () => {
    // Number('') is 0, which would otherwise pass a finite && >= 0 guard and silently land on
    // the documented 0 = unlimited/disabled sentinel.
    expect(resolveNonNegativeIntEnv(undefined, 5000)).toBe(5000);
    expect(resolveNonNegativeIntEnv('', 5000)).toBe(5000);
    expect(resolveNonNegativeIntEnv('   ', 5000)).toBe(5000);
  });

  it('reserves 0 for an explicit opt-out and honors valid values', () => {
    expect(resolveNonNegativeIntEnv('0', 5000)).toBe(0);
    expect(resolveNonNegativeIntEnv('250', 5000)).toBe(250);
  });

  it('falls back on garbage, non-decimal spellings, and integers above MAX_SAFE_INTEGER', () => {
    for (const bad of ['abc', '-1', '1.5', '1e6', '0x100', '9007199254740992', '999999999999999999999']) {
      expect(resolveNonNegativeIntEnv(bad, 5000)).toBe(5000);
    }
  });
});

// WhatsApp Web renders its chrome in the BROWSER's language, and the onboarding-modal detector (#982)
// matches visible English text. Pinning the locale is what makes that match deterministic across the
// amd64 (Chrome for Testing) and arm64 (Debian chromium) images and any host install.
describe('withPinnedBrowserLocale', () => {
  it('appends the pin when the args carry no --lang', () => {
    expect(withPinnedBrowserLocale(['--no-sandbox'])).toEqual(['--no-sandbox', `--lang=${PINNED_BROWSER_LOCALE}`]);
  });

  it('leaves an operator-supplied --lang alone (theirs wins, and it is not duplicated)', () => {
    expect(withPinnedBrowserLocale(['--no-sandbox', '--lang=de-DE'])).toEqual(['--no-sandbox', '--lang=de-DE']);
    // `--lang` with no value, and the `--lang foo` spelling, both count as operator-supplied.
    expect(withPinnedBrowserLocale(['--lang'])).toEqual(['--lang']);
  });

  it('never mutates the input array', () => {
    // The resolved puppeteer args object is shared by every session; mutating it leaked one session's
    // proxy flag into the others once already (#840).
    const original = ['--no-sandbox'];
    const result = withPinnedBrowserLocale(original);
    expect(original).toEqual(['--no-sandbox']);
    expect(result).not.toBe(original);
  });
});

describe('configuration — puppeteer locale pin', () => {
  const orig = process.env.PUPPETEER_ARGS;

  afterEach(() => {
    if (orig === undefined) delete process.env.PUPPETEER_ARGS;
    else process.env.PUPPETEER_ARGS = orig;
  });

  it('pins the locale on the default args', () => {
    delete process.env.PUPPETEER_ARGS;
    expect(configuration().engine.puppeteer.args).toContain(`--lang=${PINNED_BROWSER_LOCALE}`);
  });

  // PUPPETEER_ARGS REPLACES the defaults, so applying the pin only to the default string would let any
  // deployment that customises args for an unrelated reason silently lose the onboarding detector.
  it('still pins the locale when the operator overrides PUPPETEER_ARGS', () => {
    process.env.PUPPETEER_ARGS = '--no-sandbox,--disable-gpu';
    const args = configuration().engine.puppeteer.args;
    expect(args).toEqual(['--no-sandbox', '--disable-gpu', `--lang=${PINNED_BROWSER_LOCALE}`]);
  });

  it('respects an explicit --lang inside PUPPETEER_ARGS', () => {
    process.env.PUPPETEER_ARGS = '--no-sandbox --lang=id-ID';
    expect(configuration().engine.puppeteer.args).toEqual(['--no-sandbox', '--lang=id-ID']);
  });
});

describe('configuration SQLite journal mode', () => {
  const orig = process.env.SQLITE_JOURNAL_MODE;

  afterEach(() => {
    if (orig === undefined) delete process.env.SQLITE_JOURNAL_MODE;
    else process.env.SQLITE_JOURNAL_MODE = orig;
  });

  it('defaults both database and dataDatabase journalMode to WAL when unset or blank', () => {
    delete process.env.SQLITE_JOURNAL_MODE;
    const cfg = configuration() as unknown as {
      database: { journalMode?: string };
      dataDatabase: { journalMode?: string };
    };
    expect(cfg.database.journalMode).toBe('WAL');
    expect(cfg.dataDatabase.journalMode).toBe('WAL');

    process.env.SQLITE_JOURNAL_MODE = '   ';
    const blankCfg = configuration() as unknown as {
      database: { journalMode?: string };
      dataDatabase: { journalMode?: string };
    };
    expect(blankCfg.database.journalMode).toBe('WAL');
    expect(blankCfg.dataDatabase.journalMode).toBe('WAL');
  });

  it('honors SQLITE_JOURNAL_MODE=DELETE on both database namespaces', () => {
    process.env.SQLITE_JOURNAL_MODE = 'DELETE';
    const cfg = configuration() as unknown as {
      database: { journalMode?: string };
      dataDatabase: { journalMode?: string };
    };
    expect(cfg.database.journalMode).toBe('DELETE');
    expect(cfg.dataDatabase.journalMode).toBe('DELETE');
  });
});

describe('configuration SQLITE_COMPACT_ON_START', () => {
  const orig = process.env.SQLITE_COMPACT_ON_START;

  afterEach(() => {
    if (orig === undefined) delete process.env.SQLITE_COMPACT_ON_START;
    else process.env.SQLITE_COMPACT_ON_START = orig;
  });

  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
  ])('compacts both SQLite files at the start only when it is "true" (%j)', (value, expected) => {
    if (value === undefined) delete process.env.SQLITE_COMPACT_ON_START;
    else process.env.SQLITE_COMPACT_ON_START = value;
    expect(configuration().database.compactOnStart).toBe(expected);
    expect(configuration().dataDatabase.compactOnStart).toBe(expected);
  });
});

describe('configuration pre-egress hook and browser session settings', () => {
  const keys = ['HOOK_PRE_EGRESS_FAIL_CLOSED', 'DASHBOARD_SESSION_TTL_MS', 'DASHBOARD_SESSION_COOKIE_SECURE'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('exposes safe defaults when hook and browser session env vars are unset', () => {
    const cfg = configuration() as unknown as {
      hooks?: { preEgressFailClosed?: boolean };
      auth?: { dashboardSessionTtlMs?: number; dashboardSessionCookieSecure?: boolean };
    };
    expect(cfg.hooks?.preEgressFailClosed).toBe(false);
    expect(cfg.auth?.dashboardSessionTtlMs).toBe(43_200_000);
    expect(cfg.auth?.dashboardSessionCookieSecure).toBeUndefined();
  });

  it('reflects explicit pre-egress hook and browser session overrides', () => {
    process.env.HOOK_PRE_EGRESS_FAIL_CLOSED = 'true';
    process.env.DASHBOARD_SESSION_TTL_MS = '3600000';
    process.env.DASHBOARD_SESSION_COOKIE_SECURE = 'true';

    const cfg = configuration() as unknown as {
      hooks?: { preEgressFailClosed?: boolean };
      auth?: { dashboardSessionTtlMs?: number; dashboardSessionCookieSecure?: boolean };
    };
    expect(cfg.hooks?.preEgressFailClosed).toBe(true);
    expect(cfg.auth?.dashboardSessionTtlMs).toBe(3_600_000);
    expect(cfg.auth?.dashboardSessionCookieSecure).toBe(true);

    process.env.DASHBOARD_SESSION_COOKIE_SECURE = 'false';
    const insecureCfg = configuration() as unknown as {
      auth?: { dashboardSessionCookieSecure?: boolean };
    };
    expect(insecureCfg.auth?.dashboardSessionCookieSecure).toBe(false);

    process.env.DASHBOARD_SESSION_COOKIE_SECURE = ' true ';
    expect(configuration().auth.dashboardSessionCookieSecure).toBe(true);
    process.env.DASHBOARD_SESSION_COOKIE_SECURE = ' false ';
    expect(configuration().auth.dashboardSessionCookieSecure).toBe(false);
  });
});

describe('configuration session proxy secret', () => {
  const orig = process.env.SESSION_PROXY_SECRET;

  afterEach(() => {
    if (orig === undefined) delete process.env.SESSION_PROXY_SECRET;
    else process.env.SESSION_PROXY_SECRET = orig;
  });

  it('defaults session.proxySecret to empty string when unset or blank', () => {
    delete process.env.SESSION_PROXY_SECRET;
    expect(configuration().session.proxySecret).toBe('');
    process.env.SESSION_PROXY_SECRET = '   ';
    expect(configuration().session.proxySecret).toBe('');
  });

  it('reads and trims SESSION_PROXY_SECRET into session.proxySecret', () => {
    process.env.SESSION_PROXY_SECRET = '  inter-node-hmac-secret-0123456789  ';
    expect(configuration().session.proxySecret).toBe('inter-node-hmac-secret-0123456789');
  });
});

describe('configuration storage S3 field trimming', () => {
  const keys = ['S3_BUCKET', 'S3_REGION', 'S3_ENDPOINT'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('normalizes whitespace-only S3 bucket, region, and endpoint to undefined', () => {
    process.env.S3_BUCKET = '   ';
    process.env.S3_REGION = '   ';
    process.env.S3_ENDPOINT = '   ';

    const { s3 } = configuration().storage;
    expect(s3.bucket).toBeUndefined();
    expect(s3.region).toBeUndefined();
    expect(s3.endpoint).toBeUndefined();
  });

  it('trims padded S3 bucket, region, and endpoint values', () => {
    process.env.S3_BUCKET = '  prod-bucket  ';
    process.env.S3_REGION = '  ap-southeast-1  ';
    process.env.S3_ENDPOINT = '  https://s3.example.com  ';

    const { s3 } = configuration().storage;
    expect(s3.bucket).toBe('prod-bucket');
    expect(s3.region).toBe('ap-southeast-1');
    expect(s3.endpoint).toBe('https://s3.example.com');
  });
});

describe('configuration database name and SQLite path trimming', () => {
  const keys = ['DATABASE_TYPE', 'DATABASE_NAME', 'MAIN_DATABASE_NAME'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('defaults SQLite paths when DATABASE_NAME or MAIN_DATABASE_NAME is unset or whitespace-only', () => {
    expect(configuration().database.database).toBe('./data/main.sqlite');
    expect(configuration().dataDatabase.database).toBe('./data/openwa.sqlite');

    process.env.MAIN_DATABASE_NAME = '   ';
    process.env.DATABASE_NAME = ' \t ';
    expect(configuration().database.database).toBe('./data/main.sqlite');
    expect(configuration().dataDatabase.database).toBe('./data/openwa.sqlite');
  });

  it('trims padded SQLite paths for MAIN_DATABASE_NAME and DATABASE_NAME', () => {
    process.env.MAIN_DATABASE_NAME = '  ./data/custom-main.sqlite  ';
    process.env.DATABASE_NAME = '  ./data/custom-data.sqlite  ';

    expect(configuration().database.database).toBe('./data/custom-main.sqlite');
    expect(configuration().dataDatabase.database).toBe('./data/custom-data.sqlite');
  });

  it('trims padded and ignores whitespace-only Postgres database names for main and data connections', () => {
    process.env.DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_NAME = '   ';
    process.env.DATABASE_NAME = '  shared_pg_db  ';

    expect(configuration().database.name).toBe('shared_pg_db');
    expect(configuration().dataDatabase.name).toBe('shared_pg_db');

    process.env.MAIN_DATABASE_NAME = '  dedicated_main_db  ';
    expect(configuration().database.name).toBe('dedicated_main_db');

    process.env.MAIN_DATABASE_NAME = '   ';
    process.env.DATABASE_NAME = '   ';
    expect(configuration().database.name).toBe('openwa');
    expect(configuration().dataDatabase.name).toBe('openwa');
  });

  it('trims DATABASE_HOST, DATABASE_USERNAME, and REDIS_HOST with clean blank fallbacks', () => {
    const extraKeys = ['DATABASE_HOST', 'DATABASE_USERNAME', 'MAIN_DATABASE_USERNAME', 'REDIS_HOST'] as const;
    const savedExtra = Object.fromEntries(extraKeys.map(k => [k, process.env[k]]));
    try {
      process.env.DATABASE_HOST = '  pg.internal  ';
      process.env.DATABASE_USERNAME = '  openwa_user  ';
      process.env.REDIS_HOST = '  redis.internal  ';
      delete process.env.MAIN_DATABASE_USERNAME;

      const trimmed = configuration();
      expect(trimmed.dataDatabase.host).toBe('pg.internal');
      expect(trimmed.dataDatabase.username).toBe('openwa_user');
      expect(trimmed.database.username).toBe('openwa_user');
      expect(trimmed.redis.host).toBe('redis.internal');

      process.env.DATABASE_HOST = '   ';
      process.env.DATABASE_USERNAME = ' \t ';
      process.env.MAIN_DATABASE_USERNAME = '   ';
      process.env.REDIS_HOST = '  ';

      const blank = configuration();
      expect(blank.dataDatabase.host).toBe('localhost');
      expect(blank.dataDatabase.username).toBeUndefined();
      expect(blank.database.username).toBeUndefined();
      expect(blank.redis.host).toBe('localhost');
    } finally {
      for (const k of extraKeys) {
        if (savedExtra[k] === undefined) delete process.env[k];
        else process.env[k] = savedExtra[k];
      }
    }
  });

  it('falls back cleanly on whitespace-only numeric and string env vars instead of NaN or blank literals', () => {
    const testKeys = [
      'PORT',
      'PLUGIN_STATE_DIR',
      'REQUEST_TIMEOUT_MS',
      'HEADERS_TIMEOUT_MS',
      'KEEPALIVE_TIMEOUT_MS',
      'SEARCH_PROVIDER',
      'STATS_CACHE_TTL_MS',
      'REDIS_PORT',
      'REDIS_CONNECT_TIMEOUT_MS',
      'MAIN_DATABASE_TYPE',
      'DATABASE_TYPE',
      'POSTGRES_SCHEMA',
      'DATABASE_PORT',
      'DATABASE_POOL_SIZE',
      'DATABASE_STATEMENT_TIMEOUT_MS',
      'DATABASE_IDLE_TIMEOUT_MS',
      'DATABASE_CONNECTION_TIMEOUT_MS',
      'ENGINE_TYPE',
      'PUPPETEER_EXECUTABLE_PATH',
      'SESSION_DATA_PATH',
      'BAILEYS_AUTH_DIR',
      'MAX_CONCURRENT_SESSIONS',
      'WEBHOOK_TIMEOUT',
      'WEBHOOK_RETRY_DELAY',
      'WEBHOOK_DISPATCH_CONCURRENCY',
      'WEBHOOK_DISPATCH_MAX_QUEUED',
      'RATE_LIMIT_SHORT_TTL',
      'RATE_LIMIT_SHORT_LIMIT',
      'RATE_LIMIT_MEDIUM_TTL',
      'RATE_LIMIT_MEDIUM_LIMIT',
      'RATE_LIMIT_LONG_TTL',
      'RATE_LIMIT_LONG_LIMIT',
      'PLUGINS_DIR',
      'PLUGIN_CATALOG_URL',
      'NODE_ID',
      'NODE_URL',
      'FFMPEG_PATH',
      'STORAGE_TYPE',
      'STORAGE_LOCAL_PATH',
    ] as const;
    const savedExtra = Object.fromEntries(testKeys.map(k => [k, process.env[k]]));
    try {
      for (const k of testKeys) {
        process.env[k] = '   \t ';
      }
      const cfg = configuration();
      expect(cfg.port).toBe(2785);
      expect(cfg.dataDir).toBe(DEFAULT_DATA_DIR);
      expect(cfg.http.requestTimeoutMs).toBe(300000);
      expect(cfg.http.headersTimeoutMs).toBe(65000);
      expect(cfg.http.keepAliveTimeoutMs).toBe(5000);
      expect(cfg.search.provider).toBe('auto');
      expect(cfg.stats.cacheTtlMs).toBe(30000);
      expect(cfg.redis.port).toBe(6379);
      expect(cfg.redis.connectTimeoutMs).toBe(5000);
      expect(cfg.database.type).toBe('sqlite');
      expect(cfg.database.poolSize).toBe(10);
      expect(cfg.database.statementTimeoutMs).toBe(30000);
      expect(cfg.database.idleTimeoutMs).toBe(30000);
      expect(cfg.database.connectionTimeoutMs).toBe(10000);
      expect(cfg.dataDatabase.type).toBe('sqlite');
      expect(cfg.dataDatabase.schema).toBe('public');
      expect(cfg.dataDatabase.port).toBe(5432);
      expect(cfg.dataDatabase.poolSize).toBe(10);
      expect(cfg.dataDatabase.statementTimeoutMs).toBe(30000);
      expect(cfg.dataDatabase.idleTimeoutMs).toBe(30000);
      expect(cfg.dataDatabase.connectionTimeoutMs).toBe(10000);
      expect(cfg.engine.type).toBe('whatsapp-web.js');
      expect(cfg.engine.puppeteer.executablePath).toBeUndefined();
      expect(cfg.engine.sessionDataPath).toBe('./data/sessions');
      expect(cfg.engine.baileys.authDir).toBe('./data/baileys');
      expect(cfg.sessions.maxConcurrent).toBe(0);
      expect(cfg.webhook.timeout).toBe(10000);
      expect(cfg.webhook.retryDelay).toBe(5000);
      expect(cfg.webhook.dispatchConcurrency).toBe(16);
      expect(cfg.webhook.dispatchMaxQueued).toBe(1000);
      expect(cfg.api.rateLimit).toEqual({
        shortTtl: 1000,
        shortLimit: 10,
        mediumTtl: 60000,
        mediumLimit: 100,
        longTtl: 3600000,
        longLimit: 1000,
      });
      expect(cfg.plugins.dir).toBe(path.join(DEFAULT_DATA_DIR, 'plugins'));
      expect(cfg.plugins.legacyDir).toBe('./plugins');
      expect(cfg.plugins.catalogUrl).toContain('OpenWA-plugins');
      expect(cfg.session.nodeId).toBe('');
      expect(cfg.session.nodeUrl).toBe('');
      expect(cfg.mediaConversion.ffmpegPath).toBe('ffmpeg');
      expect(cfg.storage.type).toBe('local');
      expect(cfg.storage.localPath).toBe('./data/media');
    } finally {
      for (const k of testKeys) {
        if (savedExtra[k] === undefined) delete process.env[k];
        else process.env[k] = savedExtra[k];
      }
    }
  });

  it('falls back to DATABASE_PORT before 5432 when MAIN_DATABASE_PORT is non-numeric or out of range', () => {
    const prevMainPort = process.env.MAIN_DATABASE_PORT;
    const prevDataPort = process.env.DATABASE_PORT;
    try {
      process.env.MAIN_DATABASE_PORT = 'not-a-port';
      process.env.DATABASE_PORT = '6432';
      expect(configuration().database.port).toBe(6432);

      process.env.MAIN_DATABASE_PORT = '65536';
      expect(configuration().database.port).toBe(6432);

      process.env.DATABASE_PORT = '65536';
      expect(configuration().database.port).toBe(5432);
      expect(configuration().dataDatabase.port).toBe(5432);
    } finally {
      if (prevMainPort === undefined) delete process.env.MAIN_DATABASE_PORT;
      else process.env.MAIN_DATABASE_PORT = prevMainPort;
      if (prevDataPort === undefined) delete process.env.DATABASE_PORT;
      else process.env.DATABASE_PORT = prevDataPort;
    }
  });

  it('rejects unit-suffixed, scientific, hex, unsafe, and timer-overflowing values across remaining numeric knobs', () => {
    const keys = [
      'PUPPETEER_PROTOCOL_TIMEOUT_MS',
      'WEBHOOK_DEGRADED_SESSION_CONCURRENCY',
      'WEBHOOK_TIMEOUT',
      'WEBHOOK_RETRY_DELAY',
      'PLUGIN_DOWNLOAD_MAX_BYTES',
      'PLUGIN_CAP_TIMEOUT_MS',
      'PLUGIN_STORAGE_MAX_BYTES',
      'PLUGIN_REGISTRY_RESYNC_INTERVAL_MS',
      'STATUS_MEDIA_MAX_BYTES',
      'STATUS_ORPHAN_SWEEP_INTERVAL_MS',
      'STATUS_ORPHAN_GRACE_MS',
      'CHAT_MEDIA_ARCHIVE_MAX_BYTES',
      'CHAT_MEDIA_ARCHIVE_TTL_DAYS',
      'CHAT_MEDIA_ORPHAN_SWEEP_INTERVAL_MS',
      'CHAT_MEDIA_ORPHAN_GRACE_MS',
      'SESSION_PROXY_TIMEOUT_MS',
      'SESSION_LEASE_TTL_MS',
      'SESSION_LEASE_HEARTBEAT_MS',
      'SESSION_TAKEOVER_SWEEP_MS',
      'AUTOMATION_MAX_PER_SESSION',
      'MEDIA_CONVERSION_TIMEOUT_MS',
      'MEDIA_CONVERSION_MAX_OUTPUT_BYTES',
      'MEDIA_CONVERSION_CONCURRENCY',
      'TEMPLATE_RENDER_MAX_CHARS',
    ] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    try {
      for (const bad of ['50mb', '30s', '1h', '1e6', '0x100', '9007199254740992', '   ']) {
        for (const k of keys) process.env[k] = bad;
        const cfg = configuration();
        expect(cfg.engine.puppeteer.protocolTimeoutMs).toBeUndefined();
        expect(cfg.webhook.degradedSessionConcurrency).toBeUndefined();
        expect(cfg.webhook.timeout).toBe(10_000);
        expect(cfg.webhook.retryDelay).toBe(5_000);
        expect(cfg.plugins.downloadMaxBytes).toBe(5 * 1024 * 1024);
        expect(cfg.plugins.capTimeoutMs).toBe(30_000);
        expect(cfg.plugins.storageMaxBytes).toBe(50 * 1024 * 1024);
        expect(cfg.plugins.registryResyncIntervalMs).toBe(15_000);
        expect(cfg.status.mediaMaxBytes).toBe(10 * 1024 * 1024);
        expect(cfg.status.orphanSweepIntervalMs).toBe(60 * 60 * 1000);
        expect(cfg.status.orphanGraceMs).toBe(60 * 60 * 1000);
        expect(cfg.chatMedia.maxBytes).toBe(25 * 1024 * 1024);
        expect(cfg.chatMedia.ttlDays).toBe(0);
        expect(cfg.chatMedia.orphanSweepIntervalMs).toBe(60 * 60 * 1000);
        expect(cfg.chatMedia.orphanGraceMs).toBe(60 * 60 * 1000);
        expect(cfg.session.proxyTimeoutMs).toBe(60_000);
        expect(cfg.session.leaseTtlMs).toBe(60_000);
        expect(cfg.session.leaseHeartbeatMs).toBe(20_000);
        expect(cfg.session.takeoverSweepMs).toBe(30_000);
        expect(cfg.automation.maxPerSession).toBe(32);
        expect(cfg.mediaConversion.timeoutMs).toBe(60_000);
        expect(cfg.mediaConversion.maxOutputBytes).toBe(50 * 1024 * 1024);
        expect(cfg.mediaConversion.concurrency).toBe(2);
        expect(cfg.template.renderMaxChars).toBe(64 * 1024);
      }

      // Preserve documented 0 disable semantics and enforce timer caps.
      for (const k of keys) delete process.env[k];
      process.env.CHAT_MEDIA_ARCHIVE_TTL_DAYS = '0';
      process.env.AUTOMATION_MAX_PER_SESSION = '0';
      process.env.PLUGIN_CAP_TIMEOUT_MS = String(Math.floor(2_147_483_647 / 4) + 1);
      process.env.WEBHOOK_RETRY_DELAY = String(Math.floor(2_147_483_647 / 8) + 1);
      process.env.MEDIA_CONVERSION_TIMEOUT_MS = '2147483648';
      const capped = configuration();
      expect(capped.chatMedia.ttlDays).toBe(0);
      expect(capped.automation.maxPerSession).toBe(0);
      expect(capped.plugins.capTimeoutMs).toBe(30_000);
      expect(capped.webhook.retryDelay).toBe(5_000);
      expect(capped.mediaConversion.timeoutMs).toBe(60_000);

      // Date-cutoff bounds and S3_KEY_PREFIX trimming.
      const prevHours = process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS;
      const prevPrefix = process.env.S3_KEY_PREFIX;
      try {
        process.env.CHAT_MEDIA_ARCHIVE_TTL_DAYS = '36501';
        process.env.SESSION_LEASE_TTL_MS = String(36500 * 86_400_000 + 1);
        process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS = String(36500 * 24 + 50);
        process.env.S3_KEY_PREFIX = '  staging/  ';
        const bounded = configuration();
        expect(bounded.chatMedia.ttlDays).toBe(0);
        expect(bounded.session.leaseTtlMs).toBe(60_000);
        expect(bounded.webhook.failurePayloadRetentionHours).toBe(36500 * 24);
        expect(bounded.storage.s3.keyPrefix).toBe('staging/');

        process.env.S3_KEY_PREFIX = '   ';
        expect(configuration().storage.s3.keyPrefix).toBeUndefined();
      } finally {
        if (prevHours === undefined) delete process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS;
        else process.env.WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS = prevHours;
        if (prevPrefix === undefined) delete process.env.S3_KEY_PREFIX;
        else process.env.S3_KEY_PREFIX = prevPrefix;
      }
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('keeps padded SESSION_DATA_PATH and BAILEYS_AUTH_DIR on the as-written path only when only it holds sessions', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-cfg-pad-'));
    const prevSessionPath = process.env.SESSION_DATA_PATH;
    const prevBaileysDir = process.env.BAILEYS_AUTH_DIR;
    try {
      // R4: entrypoint-created empty trimmed dir + pre-0.39.2 padded dir holding session-x
      const wwjsTrimmed = path.join(tmp, 'sessions');
      const wwjsPadded = `${wwjsTrimmed} `;
      fs.mkdirSync(path.join(wwjsTrimmed, '.wa-web-cache'), { recursive: true });
      fs.mkdirSync(path.join(wwjsPadded, 'session-x'), { recursive: true });

      // R4: absent trimmed dir + pre-0.39.2 padded dir holding session dir (not only version JSON)
      const baileysTrimmed = path.join(tmp, 'baileys');
      const baileysPadded = `${baileysTrimmed} `;
      fs.mkdirSync(path.join(baileysPadded, 'acct-1'), { recursive: true });
      fs.writeFileSync(path.join(baileysPadded, 'acct-1', 'creds.json'), '{}');

      process.env.SESSION_DATA_PATH = wwjsPadded;
      process.env.BAILEYS_AUTH_DIR = baileysPadded;

      const r4 = configuration();
      expect(r4.engine.sessionDataPath).toBe(wwjsPadded);
      expect(r4.engine.baileys.authDir).toBe(baileysPadded);

      // R6: once trimmed dir also holds sessions, keep using the trimmed dir
      fs.mkdirSync(path.join(wwjsTrimmed, 'session-y'), { recursive: true });
      fs.mkdirSync(path.join(baileysTrimmed, 'acct-2'), { recursive: true });
      const r6 = configuration();
      expect(r6.engine.sessionDataPath).toBe(wwjsTrimmed);
      expect(r6.engine.baileys.authDir).toBe(baileysTrimmed);
    } finally {
      if (prevSessionPath === undefined) delete process.env.SESSION_DATA_PATH;
      else process.env.SESSION_DATA_PATH = prevSessionPath;
      if (prevBaileysDir === undefined) delete process.env.BAILEYS_AUTH_DIR;
      else process.env.BAILEYS_AUTH_DIR = prevBaileysDir;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
