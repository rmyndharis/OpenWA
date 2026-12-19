import mainDataSource from './data-source-main';

// Keep the checkout's own .env and data/.env.generated out: the CLI data sources load them on import.
jest.mock('./load-cli-env', () => ({ loadCliEnv: jest.fn() }));

// The app runs the MAIN connection (auth/audit) as a separate always-SQLite connection. The
// default data-source.ts CLI only manages the DATA connection's migrations, so this standalone
// DataSource exists so the CLI can run/generate the main-owned migrations too.
describe('main CLI DataSource', () => {
  it('targets the always-SQLite main connection', () => {
    expect(mainDataSource.options.type).toBe('better-sqlite3');
  });

  it('uses the main-owned migrations dir, not the data migrations dir', () => {
    const migrations = (mainDataSource.options.migrations as string[]).join(' ');
    expect(migrations).toContain('migrations-main');
  });

  it('covers the auth and audit entities (the main connection owns them)', () => {
    const entities = (mainDataSource.options.entities as string[]).join(' ');
    expect(entities).toContain('auth');
    expect(entities).toContain('audit');
  });

  // jest.resetModules() + a typed require forces a fresh evaluation of the module with the env var
  // we set, proving MAIN_DATABASE_NAME flows into the DataSource options (not just the cached
  // top-level import, which was evaluated with whatever env existed at spec load).
  it("defaults to './data/main.sqlite' when MAIN_DATABASE_NAME is unset", () => {
    const previous = process.env.MAIN_DATABASE_NAME;
    delete process.env.MAIN_DATABASE_NAME;
    jest.resetModules();
    try {
      // require() (not dynamic import()) — the relative specifier trips TS2835 under
      // moduleResolution:nodenext; jest.resetModules() above still forces a fresh evaluation.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('./data-source-main') as typeof import('./data-source-main');
      expect(String(mod.default.options.database)).toBe('./data/main.sqlite');
    } finally {
      if (previous !== undefined) process.env.MAIN_DATABASE_NAME = previous;
    }
  });

  it('honors MAIN_DATABASE_NAME when set (mirrors configuration.ts)', () => {
    const previous = process.env.MAIN_DATABASE_NAME;
    process.env.MAIN_DATABASE_NAME = '/tmp/test-main.sqlite';
    jest.resetModules();
    try {
      // require() (not dynamic import()) — the relative specifier trips TS2835 under
      // moduleResolution:nodenext; jest.resetModules() above still forces a fresh evaluation.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('./data-source-main') as typeof import('./data-source-main');
      expect(String(mod.default.options.database)).toBe('/tmp/test-main.sqlite');
    } finally {
      if (previous !== undefined) process.env.MAIN_DATABASE_NAME = previous;
      else delete process.env.MAIN_DATABASE_NAME;
    }
  });

  it('trims padded MAIN_DATABASE_NAME and defaults whitespace-only values to ./data/main.sqlite', () => {
    const previous = process.env.MAIN_DATABASE_NAME;
    try {
      process.env.MAIN_DATABASE_NAME = '   ';
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const blankMod = require('./data-source-main') as typeof import('./data-source-main');
      expect(String(blankMod.default.options.database)).toBe('./data/main.sqlite');

      process.env.MAIN_DATABASE_NAME = '  /tmp/padded-main.sqlite  ';
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const paddedMod = require('./data-source-main') as typeof import('./data-source-main');
      expect(String(paddedMod.default.options.database)).toBe('/tmp/padded-main.sqlite');
    } finally {
      if (previous !== undefined) process.env.MAIN_DATABASE_NAME = previous;
      else delete process.env.MAIN_DATABASE_NAME;
      jest.resetModules();
    }
  });

  it('refuses to load when DATABASE_NAME resolves to the main DB file (CLI collision guard)', () => {
    // The migration CLI never runs ConfigModule's validate(), so the SQLite main/data collision
    // guard is applied at module load instead — a shared broken env must fail the CLI too, before
    // any migration runs against the wrong file.
    const prevMain = process.env.MAIN_DATABASE_NAME;
    const prevData = process.env.DATABASE_NAME;
    process.env.MAIN_DATABASE_NAME = '/tmp/cli-guard-main.sqlite';
    process.env.DATABASE_NAME = '/tmp/cli-guard-main.sqlite';
    jest.resetModules();
    try {
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./data-source-main');
      }).toThrow(/DATABASE_NAME/);
    } finally {
      if (prevMain !== undefined) process.env.MAIN_DATABASE_NAME = prevMain;
      else delete process.env.MAIN_DATABASE_NAME;
      if (prevData !== undefined) process.env.DATABASE_NAME = prevData;
      else delete process.env.DATABASE_NAME;
      jest.resetModules();
    }
  });

  it('builds a PostgreSQL DataSource on migrations_main when MAIN_DATABASE_TYPE=postgres', () => {
    const keys = [
      'DATABASE_TYPE',
      'MAIN_DATABASE_TYPE',
      'MAIN_DATABASE_HOST',
      'MAIN_DATABASE_PORT',
      'MAIN_DATABASE_USERNAME',
      'MAIN_DATABASE_PASSWORD',
      'MAIN_DATABASE_NAME',
      'MAIN_DATABASE_SCHEMA',
      'DATABASE_HOST',
      'DATABASE_PORT',
      'DATABASE_USERNAME',
      'DATABASE_PASSWORD',
      'DATABASE_NAME',
      'POSTGRES_SCHEMA',
    ] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    process.env.DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.DATABASE_HOST = 'pg-shared.internal';
    process.env.DATABASE_PORT = '5433';
    process.env.DATABASE_USERNAME = 'openwa';
    process.env.DATABASE_PASSWORD = 'secret';
    process.env.DATABASE_NAME = 'openwa_db';
    process.env.POSTGRES_SCHEMA = 'app_schema';
    process.env.MAIN_DATABASE_SCHEMA = 'main_schema';
    jest.resetModules();
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('./data-source-main') as typeof import('./data-source-main');
      const opts = mod.default.options as unknown as Record<string, unknown>;
      expect(opts.type).toBe('postgres');
      expect(opts.migrationsTableName).toBe('migrations_main');
      expect(opts.host).toBe('pg-shared.internal');
      expect(opts.port).toBe(5433);
      expect(opts.username).toBe('openwa');
      expect(opts.database).toBe('openwa_db');
      expect(opts.schema).toBe('main_schema');
      expect((opts.entities as string[]).join(' ')).toContain('core/plugins');

      // When DATABASE_TYPE is not postgres, DATABASE_NAME holds a SQLite path and is NOT inherited.
      const sqliteDataFallback = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        DATABASE_TYPE: 'sqlite',
        DATABASE_NAME: './data/openwa.sqlite',
      }) as unknown as Record<string, unknown>;
      expect(sqliteDataFallback.database).toBe('openwa');

      // Whitespace-only MAIN_DATABASE_* overrides fall back to DATABASE_* consistently with env validation.
      const blankOverride = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: '   ',
        MAIN_DATABASE_USERNAME: '  ',
        MAIN_DATABASE_PASSWORD: '   ',
        DATABASE_TYPE: 'postgres',
        DATABASE_HOST: 'pg-data.internal',
        DATABASE_USERNAME: 'data_user',
        DATABASE_PASSWORD: 'data-secret-password',
      }) as unknown as Record<string, unknown>;
      expect(blankOverride.host).toBe('pg-data.internal');
      expect(blankOverride.username).toBe('data_user');
      expect(blankOverride.password).toBe('data-secret-password');

      const paddedAndBlankDbNames = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_NAME: '   ',
        DATABASE_TYPE: 'postgres',
        DATABASE_NAME: '  shared_pg_db  ',
      }) as unknown as Record<string, unknown>;
      expect(paddedAndBlankDbNames.database).toBe('shared_pg_db');

      const paddedMainDbName = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_NAME: '  dedicated_main  ',
        DATABASE_TYPE: 'postgres',
        DATABASE_NAME: 'shared_pg_db',
      }) as unknown as Record<string, unknown>;
      expect(paddedMainDbName.database).toBe('dedicated_main');

      const bothBlankDbNames = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_NAME: '   ',
        DATABASE_TYPE: 'postgres',
        DATABASE_NAME: '   ',
      }) as unknown as Record<string, unknown>;
      expect(bothBlankDbNames.database).toBe('openwa');

      const blankNumericAndUser = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_USERNAME: '   ',
        DATABASE_USERNAME: ' \t ',
        DATABASE_PORT: '   ',
        DATABASE_POOL_SIZE: '   ',
        DATABASE_IDLE_TIMEOUT_MS: '   ',
        DATABASE_CONNECTION_TIMEOUT_MS: '   ',
      }) as unknown as { port?: number; username?: string; extra?: Record<string, unknown> };
      expect(blankNumericAndUser.username).toBeUndefined();
      expect(blankNumericAndUser.port).toBe(5432);
      expect(blankNumericAndUser.extra?.max).toBe(10);
      expect(blankNumericAndUser.extra?.idleTimeoutMillis).toBe(30000);
      expect(blankNumericAndUser.extra?.connectionTimeoutMillis).toBe(10000);

      const invalidMainPortFallback = mod.buildPostgresMainDataSourceOptions({
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_PORT: 'not-a-port',
        DATABASE_PORT: '6432',
      }) as unknown as { port?: number };
      expect(invalidMainPortFallback.port).toBe(6432);
    } finally {
      for (const key of keys) {
        if (saved[key] !== undefined) process.env[key] = saved[key];
        else delete process.env[key];
      }
      jest.resetModules();
    }
  });
});
