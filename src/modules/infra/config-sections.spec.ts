import { BadRequestException } from '@nestjs/common';
import configuration from '../../config/configuration';
import { recordOsEnvKeys, recordPinnedEnvKeys } from '../../config/env-precedence';
import {
  applyDatabaseSection,
  applyEngineSection,
  applyRedisSection,
  applyStorageSection,
  type ConfigSectionContext,
} from './config-sections';

const cases: Array<readonly [string, string, boolean | undefined, string, boolean]> = [
  'database',
  'redis',
  'storage',
].flatMap(service =>
  ['omitted', 'same', 'changed'].flatMap(selection =>
    [undefined, true, false].flatMap(builtIn =>
      ['none', 'bundled', 'external'].map(pin => [service, selection, builtIn, pin, false] as const),
    ),
  ),
);
cases.push(
  ...['database', 'storage'].flatMap(service =>
    [undefined, true].flatMap(builtIn =>
      ['none', 'bundled', 'external'].map(pin => [service, 'changed', builtIn, pin, true] as const),
    ),
  ),
);
const envKeys = /^(DATABASE_|POSTGRES_|REDIS_|STORAGE_|S3_|MINIO_|QUEUE_|CACHE_)/;
let previous: Record<string, string | undefined>;
beforeEach(() => {
  previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => envKeys.test(key)));
  for (const key of Object.keys(previous)) delete process.env[key];
  recordOsEnvKeys({});
  recordPinnedEnvKeys({});
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (envKeys.test(key)) delete process.env[key];
  Object.assign(process.env, previous);
  recordOsEnvKeys({});
  recordPinnedEnvKeys({});
});

it.each(cases)(
  '%s selection %s with builtIn %s and %s host pin, selection pinned %s',
  (service, selection, builtIn, pin, pinSelection) => {
    const changed = selection === 'changed';
    const ctx: ConfigSectionContext = { updates: {}, staleKeys: new Set(), profiles: [] };
    const existing: Record<string, string> =
      service === 'database'
        ? {
            DATABASE_TYPE: changed ? 'sqlite' : 'postgres',
            POSTGRES_BUILTIN: 'true',
            DATABASE_HOST: 'openwa-postgres',
            DATABASE_PORT: '6432',
            DATABASE_USERNAME: 'app',
            DATABASE_PASSWORD: 'StoredPassword123456',
            DATABASE_NAME: changed ? './data/openwa.sqlite' : 'appdb',
            POSTGRES_SCHEMA: 'tenant',
            DATABASE_SSL: 'false',
          }
        : service === 'redis'
          ? {
              REDIS_ENABLED: changed ? 'false' : 'true',
              REDIS_BUILTIN: 'true',
              REDIS_HOST: 'openwa-redis',
              REDIS_PORT: '6380',
              REDIS_PASSWORD: 'StoredRedis123456',
            }
          : {
              STORAGE_TYPE: changed ? 'local' : 's3',
              MINIO_BUILTIN: 'true',
              S3_ENDPOINT: 'http://openwa-minio:9000',
              S3_ACCESS_KEY: 'StoredKey123456',
              S3_SECRET_KEY: 'StoredSecret1234567890',
              S3_BUCKET: 'media',
              S3_REGION: 'eu-west-1',
            };
    const hostKey = service === 'database' ? 'DATABASE_HOST' : service === 'redis' ? 'REDIS_HOST' : 'S3_ENDPOINT';
    if (pin !== 'none') {
      const value =
        pin === 'bundled'
          ? existing[hostKey]
          : service === 'storage'
            ? 'https://storage.external.example'
            : 'external.example';
      process.env[hostKey] = value;
      recordPinnedEnvKeys({ [hostKey]: value });
    }
    if (pinSelection) {
      const key = service === 'database' ? 'DATABASE_TYPE' : 'STORAGE_TYPE';
      process.env[key] = service === 'database' ? 'postgres' : 's3';
      recordPinnedEnvKeys({
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => envKeys.test(name))),
        [key]: process.env[key],
      });
    }
    const expected = { ...existing };
    const flagKey =
      service === 'database' ? 'POSTGRES_BUILTIN' : service === 'redis' ? 'REDIS_BUILTIN' : 'MINIO_BUILTIN';
    if (builtIn !== undefined) expected[flagKey] = String(builtIn);
    if (selection !== 'omitted')
      expected[service === 'database' ? 'DATABASE_TYPE' : service === 'redis' ? 'REDIS_ENABLED' : 'STORAGE_TYPE'] =
        service === 'database' ? 'postgres' : service === 'redis' ? 'true' : 's3';

    if (service === 'database') {
      const fields =
        builtIn === false
          ? {
              host: 'new.external.example',
              port: '6433',
              username: 'newuser',
              password: 'NewPassword123456',
              database: 'newdb',
              schema: 'new_schema',
            }
          : {};
      applyDatabaseSection(
        {
          ...(selection === 'omitted' ? {} : { type: 'postgres' }),
          ...(builtIn === undefined ? {} : { builtIn }),
          ...fields,
        },
        existing,
        ctx,
      );
      if (builtIn === false)
        Object.assign(expected, {
          DATABASE_HOST: 'new.external.example',
          DATABASE_PORT: '6433',
          DATABASE_USERNAME: 'newuser',
          DATABASE_PASSWORD: 'NewPassword123456',
          DATABASE_NAME: 'newdb',
          POSTGRES_SCHEMA: 'new_schema',
        });
      else if (!(builtIn === undefined && pin === 'external' && !changed))
        Object.assign(expected, {
          DATABASE_HOST: 'postgres',
          DATABASE_PORT: '5432',
          DATABASE_USERNAME: !changed && pin !== 'external' ? 'app' : 'openwa',
          DATABASE_PASSWORD: changed ? 'openwa' : existing.DATABASE_PASSWORD,
          DATABASE_NAME: !changed && pin !== 'external' ? 'appdb' : 'openwa',
          POSTGRES_SCHEMA: !changed && pin !== 'external' ? 'tenant' : 'public',
        });
    } else if (service === 'redis') {
      const fields =
        builtIn === false ? { host: 'new.external.example', port: '6381', password: 'NewRedis123456' } : {};
      applyRedisSection(
        {
          ...(selection === 'omitted' ? {} : { enabled: true }),
          ...(builtIn === undefined ? {} : { builtIn }),
          ...fields,
        },
        existing,
        ctx,
      );
      if (builtIn === false)
        Object.assign(expected, {
          REDIS_HOST: 'new.external.example',
          REDIS_PORT: '6381',
          REDIS_PASSWORD: 'NewRedis123456',
        });
      else if (!(builtIn === undefined && pin === 'external')) {
        Object.assign(expected, { REDIS_HOST: 'redis', REDIS_PORT: '6379' });
        if (pin !== 'external') expected.REDIS_TLS = 'false';
        if (changed) delete expected.REDIS_PASSWORD;
      }
    } else {
      const fields =
        builtIn === false
          ? {
              s3Endpoint: 'https://new.external.example',
              s3Bucket: 'new-bucket',
              s3Region: 'new-region',
              s3AccessKey: 'NewKey123456',
              s3SecretKey: 'NewSecret1234567890',
            }
          : {};
      applyStorageSection(
        {
          ...(selection === 'omitted' ? {} : { type: 's3' }),
          ...(builtIn === undefined ? {} : { builtIn }),
          ...fields,
        },
        existing,
        ctx,
      );
      if (builtIn === false) {
        delete expected.S3_ACCESS_KEY;
        delete expected.S3_SECRET_KEY;
        Object.assign(expected, {
          S3_ENDPOINT: 'https://new.external.example',
          S3_BUCKET: 'new-bucket',
          S3_REGION: 'new-region',
          S3_ACCESS_KEY_ID: 'NewKey123456',
          S3_SECRET_ACCESS_KEY: 'NewSecret1234567890',
        });
      } else if (!(builtIn === undefined && pin === 'external' && !changed))
        Object.assign(expected, {
          S3_ENDPOINT: 'http://minio:9000',
          S3_BUCKET: !changed && pin !== 'external' ? 'media' : 'openwa',
          S3_REGION: !changed && pin !== 'external' ? 'eu-west-1' : 'us-east-1',
          S3_ACCESS_KEY_ID: changed ? 'minioadmin' : existing.S3_ACCESS_KEY,
          S3_SECRET_ACCESS_KEY: changed ? 'minioadmin' : existing.S3_SECRET_KEY,
        });
    }
    const merged = { ...existing, ...ctx.updates };
    for (const key of ctx.staleKeys) delete merged[key];
    expect(merged).toEqual(expected);
  },
);

function savedValues(existing: Record<string, string>, ctx: ConfigSectionContext): Record<string, string> {
  const saved = { ...existing, ...ctx.updates };
  for (const key of ctx.staleKeys) delete saved[key];
  return saved;
}

function context(): ConfigSectionContext {
  return { updates: {}, staleKeys: new Set(), profiles: [] };
}

it.each(['true', 'false'])(
  'preserves stored bundled TLS keys beneath an external host pin with startup flag %s',
  flag => {
    process.env.DATABASE_HOST = 'db.external.example';
    process.env.DATABASE_SSL = 'true';
    recordPinnedEnvKeys({ DATABASE_HOST: process.env.DATABASE_HOST, DATABASE_SSL: 'true' });
    const existing = {
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: 'openwa-POSTGRES.',
      POSTGRES_BUILTIN: flag,
      DATABASE_PASSWORD: 'StoredPassword123456',
      DATABASE_SSL: 'false',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'postgres', sslEnabled: true, sslRejectUnauthorized: true }, existing, ctx);

    expect(savedValues(existing, ctx)).toEqual(existing);
  },
);

it.each([true, false])('writes explicitly chosen database TLS under an external host pin, builtIn %s', builtIn => {
  process.env.DATABASE_HOST = 'db.pinned.example';
  recordPinnedEnvKeys({ DATABASE_HOST: process.env.DATABASE_HOST });
  const existing = { DATABASE_TYPE: 'postgres', DATABASE_HOST: 'postgres', DATABASE_SSL: 'false' };
  const ctx = context();

  applyDatabaseSection({ builtIn, sslEnabled: true, sslRejectUnauthorized: false }, existing, ctx);

  expect(savedValues(existing, ctx)).toMatchObject({
    DATABASE_SSL: 'true',
    DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
  });
});

const credentialNames = [
  ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'],
  ['S3_ACCESS_KEY', 'S3_SECRET_KEY'],
] as const;

it.each(credentialNames)('removes inactive S3 credentials %s and %s when selecting local storage', (access, secret) => {
  const existing = {
    STORAGE_TYPE: 's3',
    S3_ENDPOINT: 'https://s3.old.example',
    [access]: 'StoredKey123456',
    [secret]: 'StoredSecret1234567890',
  };
  const ctx = context();

  applyStorageSection({ type: 'local' }, existing, ctx);

  expect(savedValues(existing, ctx)).toEqual({ STORAGE_TYPE: 'local', MINIO_BUILTIN: 'false' });
});

it.each(['true', 'false'])(
  'keeps only credentials belonging to the selected external database with startup flag %s',
  flag => {
    for (const type of ['postgres', 'sqlite']) {
      for (const host of ['db.external.example', ' OpenWA-POSTGRES. ']) {
        const existing = {
          DATABASE_TYPE: type,
          DATABASE_HOST: host,
          POSTGRES_BUILTIN: flag,
          DATABASE_PASSWORD: 'StoredPassword123456',
        };
        const ctx = context();

        applyDatabaseSection(
          { type: 'postgres', builtIn: false, host: 'db.external.example', password: '' },
          existing,
          ctx,
        );

        expect(savedValues(existing, ctx).DATABASE_PASSWORD).toBe(
          type === 'postgres' && host === 'db.external.example' ? 'StoredPassword123456' : undefined,
        );
      }
    }
  },
);

it.each(credentialNames)(
  'keeps only credentials %s and %s belonging to selected external S3 storage',
  (access, secret) => {
    for (const flag of ['true', 'false']) {
      for (const type of ['s3', 'local']) {
        for (const endpoint of ['https://s3.external.example', 'http://OpenWA-MINIO.:9000']) {
          const existing = {
            STORAGE_TYPE: type,
            S3_ENDPOINT: endpoint,
            MINIO_BUILTIN: flag,
            [access]: 'StoredKey123456',
            [secret]: 'StoredSecret1234567890',
          };
          const ctx = context();

          applyStorageSection(
            { type: 's3', builtIn: false, s3Endpoint: 'https://s3.external.example', s3AccessKey: '', s3SecretKey: '' },
            existing,
            ctx,
          );

          const saved = savedValues(existing, ctx);
          expect([saved[access], saved[secret]]).toEqual(
            type === 's3' && endpoint === 'https://s3.external.example'
              ? ['StoredKey123456', 'StoredSecret1234567890']
              : [undefined, undefined],
          );
        }
      }
    }
  },
);

it.each(credentialNames)('fresh S3 credentials replace inactive %s and %s', (access, secret) => {
  const existing = { STORAGE_TYPE: 'local', [access]: 'OldKey123456', [secret]: 'OldSecret1234567890' };
  const ctx = context();

  applyStorageSection(
    { type: 's3', builtIn: false, s3AccessKey: 'NewKey123456', s3SecretKey: 'NewSecret1234567890' },
    existing,
    ctx,
  );

  expect(savedValues(existing, ctx)).toMatchObject({
    S3_ACCESS_KEY_ID: 'NewKey123456',
    S3_SECRET_ACCESS_KEY: 'NewSecret1234567890',
  });
  expect(savedValues(existing, ctx).S3_ACCESS_KEY).toBeUndefined();
  expect(savedValues(existing, ctx).S3_SECRET_KEY).toBeUndefined();
});

it('does not carry the bundled S3 endpoint into a newly selected external service', () => {
  const ctx = context();
  const existing = { STORAGE_TYPE: 's3', MINIO_BUILTIN: 'false', S3_ENDPOINT: 'http://OpenWA-MINIO.:9000' };

  applyStorageSection(
    { builtIn: false, s3AccessKey: 'NewKey123456', s3SecretKey: 'NewSecret1234567890' },
    existing,
    ctx,
  );

  expect(savedValues(existing, ctx).S3_ENDPOINT).toBeUndefined();
});

it.each(['true', 'false'])('keeps external Redis credentials independently of startup flag %s', flag => {
  const existing = {
    REDIS_ENABLED: 'true',
    REDIS_BUILTIN: flag,
    REDIS_HOST: 'redis.external.example',
    REDIS_PASSWORD: 'StoredRedis123456',
  };
  const ctx = context();

  applyRedisSection({ enabled: true, builtIn: false, host: existing.REDIS_HOST, password: '' }, existing, ctx);

  expect(savedValues(existing, ctx).REDIS_PASSWORD).toBe('StoredRedis123456');
});

describe('Redis username ownership', () => {
  const existing = {
    REDIS_ENABLED: 'true',
    REDIS_BUILTIN: 'true',
    REDIS_HOST: 'redis',
    REDIS_PORT: '6381',
    REDIS_USERNAME: 'worker',
    REDIS_PASSWORD: 'DummyRedisPassword123456',
    REDIS_TLS: 'false',
  };

  it.each([true, undefined])('clears a generated username for the bundled preset %s', builtIn => {
    const ctx = context();
    applyRedisSection({ enabled: true, builtIn, password: '' }, existing, ctx);
    expect(savedValues(existing, ctx).REDIS_USERNAME).toBeUndefined();
  });

  it('preserves the explicit preset tuple beside an external host pin', () => {
    process.env.REDIS_HOST = 'cache.external.invalid';
    recordPinnedEnvKeys({ REDIS_HOST: process.env.REDIS_HOST });
    const ctx = context();
    applyRedisSection({ enabled: true, builtIn: true, password: '' }, existing, ctx);
    const saved = savedValues(existing, ctx);
    expect(saved.REDIS_USERNAME).toBe('worker');
    expect(saved.REDIS_PORT).toBe('6379');
    expect(saved.REDIS_PASSWORD).toBe('DummyRedisPassword123456');
  });

  it('keeps a named external username when the choice stays external', () => {
    const ctx = context();
    applyRedisSection({ enabled: true, builtIn: false, host: 'cache.external.invalid', password: '' }, existing, ctx);
    expect(savedValues(existing, ctx).REDIS_USERNAME).toBe('worker');
  });
});

describe('Built-in Redis password ownership', () => {
  it.each([
    ['queue-only', { REDIS_ENABLED: 'false', QUEUE_ENABLED: 'true', CACHE_ENABLED: 'false' }],
    ['cache-only', { REDIS_ENABLED: 'false', QUEUE_ENABLED: 'false', CACHE_ENABLED: 'true' }],
  ])('preserves built-in REDIS_PASSWORD for %s built-in Redis when saving with a blank password', (_label, flags) => {
    const existing = {
      ...flags,
      REDIS_BUILTIN: 'true',
      REDIS_HOST: 'redis',
      REDIS_PORT: '6379',
      REDIS_PASSWORD: 'BuiltinRedisSecret123',
    };
    const ctx = context();

    applyRedisSection({ builtIn: true, password: '' }, existing, ctx);

    expect(savedValues(existing, ctx).REDIS_PASSWORD).toBe('BuiltinRedisSecret123');
  });

  it.each([
    ['queue-only', { REDIS_ENABLED: 'false', QUEUE_ENABLED: 'true' }],
    ['cache-only', { REDIS_ENABLED: 'false', CACHE_ENABLED: 'true' }],
  ])(
    'preserves running process built-in REDIS_PASSWORD for %s Redis after an unapplied switch away and back',
    (_label, flags) => {
      Object.assign(process.env, flags, {
        REDIS_HOST: 'redis',
        REDIS_PASSWORD: 'RunningBuiltinSecret456',
      });
      const existing = {
        ...flags,
        REDIS_BUILTIN: 'false',
        REDIS_HOST: 'cache.external.example',
        REDIS_PASSWORD: 'ExternalPassword789',
      };
      const ctx = context();

      applyRedisSection({ builtIn: true, password: '' }, existing, ctx);

      expect(savedValues(existing, ctx).REDIS_PASSWORD).toBe('RunningBuiltinSecret456');
    },
  );

  it('clears built-in REDIS_PASSWORD when switching from password-protected built-in Redis to external with blank password', () => {
    const existing = {
      REDIS_ENABLED: 'true',
      REDIS_BUILTIN: 'true',
      REDIS_HOST: 'redis',
      REDIS_PORT: '6379',
      REDIS_PASSWORD: 'BuiltinRedisSecret123',
    };
    const ctx = context();

    applyRedisSection({ enabled: true, builtIn: false, host: 'cache.external.example', password: '' }, existing, ctx);

    expect(savedValues(existing, ctx).REDIS_PASSWORD).toBeUndefined();

    const ctxWithNew = context();
    applyRedisSection(
      { enabled: true, builtIn: false, host: 'cache.external.example', password: 'FreshExternalSecret789' },
      existing,
      ctxWithNew,
    );
    expect(savedValues(existing, ctxWithNew).REDIS_PASSWORD).toBe('FreshExternalSecret789');
  });
});

describe('PostgreSQL database name', () => {
  const external = { host: 'db.example.invalid', username: 'app', password: 'DummyPassword123456' };

  it.each([['sqlite'], [undefined]])('does not keep a SQLite file path as the name (stored type %s)', type => {
    const existing = { ...(type ? { DATABASE_TYPE: type } : {}), DATABASE_NAME: './data/customer.sqlite' };
    const ctx = context();
    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external }, existing, ctx);
    expect(savedValues(existing, ctx)).not.toHaveProperty('DATABASE_NAME');
  });

  it.each([
    ['the host environment', true],
    ['the project .env', false],
  ])('keeps the stored name when %s alone sets the type to postgres', (_origin, host) => {
    process.env.DATABASE_TYPE = 'postgres';
    recordOsEnvKeys(host ? { DATABASE_TYPE: 'postgres' } : {});
    recordPinnedEnvKeys({ DATABASE_TYPE: 'postgres' });
    const existing = { DATABASE_NAME: 'appdb', DATABASE_HOST: 'db.example.invalid' };
    const ctx = context();
    applyDatabaseSection({ builtIn: false, ...external }, existing, ctx);
    expect(savedValues(existing, ctx).DATABASE_NAME).toBe('appdb');
  });

  it('still drops a SQLite file path when the environment pins the type to sqlite', () => {
    process.env.DATABASE_TYPE = 'sqlite';
    recordPinnedEnvKeys({ DATABASE_TYPE: 'sqlite' });
    const existing = { DATABASE_NAME: './data/customer.sqlite' };
    const ctx = context();
    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external }, existing, ctx);
    expect(savedValues(existing, ctx)).not.toHaveProperty('DATABASE_NAME');
  });

  it('keeps the stored name of a PostgreSQL configuration and writes one that is sent', () => {
    const existing = { DATABASE_TYPE: 'postgres', DATABASE_NAME: 'appdb' };
    const kept = context();
    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external }, existing, kept);
    expect(savedValues(existing, kept).DATABASE_NAME).toBe('appdb');
    const sent = context();
    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external, database: 'other' }, existing, sent);
    expect(savedValues(existing, sent).DATABASE_NAME).toBe('other');
  });

  it('trims padded database names and falls back to openwa when whitespace-only', () => {
    const existing = { DATABASE_TYPE: 'postgres', DATABASE_NAME: 'appdb' };
    const padded = context();
    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external, database: '  prod_db  ' }, existing, padded);
    expect(savedValues(existing, padded).DATABASE_NAME).toBe('prod_db');

    const blank = context();
    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external, database: '   ' }, existing, blank);
    expect(savedValues(existing, blank).DATABASE_NAME).toBe('openwa');
  });
});

describe('External S3 field trimming', () => {
  const existing = {
    STORAGE_TYPE: 's3',
    MINIO_BUILTIN: 'false',
    S3_ENDPOINT: 'https://s3.old.example',
    S3_BUCKET: 'old-bucket',
    S3_REGION: 'eu-west-1',
    S3_ACCESS_KEY_ID: 'StoredKey123456',
    S3_SECRET_ACCESS_KEY: 'StoredSecret1234567890',
  };

  it('trims padded s3Endpoint, s3Bucket, and s3Region values', () => {
    const ctx = context();
    applyStorageSection(
      {
        type: 's3',
        builtIn: false,
        s3Endpoint: '  https://s3.new.example  ',
        s3Bucket: '  media-prod  ',
        s3Region: '  us-west-2  ',
      },
      existing,
      ctx,
    );

    const saved = savedValues(existing, ctx);
    expect(saved.S3_ENDPOINT).toBe('https://s3.new.example');
    expect(saved.S3_BUCKET).toBe('media-prod');
    expect(saved.S3_REGION).toBe('us-west-2');
  });

  it('clears whitespace-only s3Endpoint and s3Bucket and defaults whitespace-only s3Region', () => {
    const ctx = context();
    applyStorageSection(
      {
        type: 's3',
        builtIn: false,
        s3Endpoint: '   ',
        s3Bucket: '   ',
        s3Region: '   ',
      },
      existing,
      ctx,
    );

    const saved = savedValues(existing, ctx);
    expect(saved.S3_ENDPOINT).toBeUndefined();
    expect(saved.S3_BUCKET).toBeUndefined();
    expect(saved.S3_REGION).toBe('ap-southeast-1');
  });

  it('clears a stale bundled MinIO endpoint when switching to external S3 with whitespace-only s3Endpoint', () => {
    const bundled = {
      STORAGE_TYPE: 's3',
      MINIO_BUILTIN: 'true',
      S3_ENDPOINT: 'http://minio:9000',
      S3_BUCKET: 'openwa',
      S3_REGION: 'us-east-1',
    };
    const ctx = context();
    applyStorageSection(
      {
        type: 's3',
        builtIn: false,
        s3Endpoint: '   ',
        s3Bucket: '  prod-bucket  ',
        s3AccessKey: 'AKIANEWEXAMPLE',
        s3SecretKey: 'NewSecret1234567890',
      },
      bundled,
      ctx,
    );

    const saved = savedValues(bundled, ctx);
    expect(saved.S3_ENDPOINT).toBeUndefined();
    expect(saved.S3_BUCKET).toBe('prod-bucket');
  });

  it('ignores whitespace-only canonical S3 credentials in built-in MinIO so legacy keys or defaults apply', () => {
    const existingWithBlankCanonical = {
      STORAGE_TYPE: 's3',
      MINIO_BUILTIN: 'true',
      S3_ENDPOINT: 'http://minio:9000',
      S3_ACCESS_KEY_ID: '   ',
      S3_SECRET_ACCESS_KEY: '  \t ',
      S3_ACCESS_KEY: 'LegacyMinioKey',
      S3_SECRET_KEY: 'LegacyMinioSecret',
    };
    const ctxLegacy = context();
    applyStorageSection({ type: 's3', builtIn: true }, existingWithBlankCanonical, ctxLegacy);

    const savedLegacy = savedValues(existingWithBlankCanonical, ctxLegacy);
    expect(savedLegacy.S3_ACCESS_KEY_ID).toBe('LegacyMinioKey');
    expect(savedLegacy.S3_SECRET_ACCESS_KEY).toBe('LegacyMinioSecret');

    const existingAllBlank = {
      STORAGE_TYPE: 's3',
      MINIO_BUILTIN: 'true',
      S3_ENDPOINT: 'http://minio:9000',
      S3_ACCESS_KEY_ID: '   ',
      S3_SECRET_ACCESS_KEY: '   ',
      S3_ACCESS_KEY: '   ',
      S3_SECRET_KEY: '   ',
    };
    const ctxDefault = context();
    applyStorageSection({ type: 's3', builtIn: true }, existingAllBlank, ctxDefault);

    const savedDefault = savedValues(existingAllBlank, ctxDefault);
    expect(savedDefault.S3_ACCESS_KEY_ID).toBe('minioadmin');
    expect(savedDefault.S3_SECRET_ACCESS_KEY).toBe('minioadmin');

    const existingPaddedSecret = {
      STORAGE_TYPE: 's3',
      MINIO_BUILTIN: 'true',
      S3_ENDPOINT: 'http://minio:9000',
      S3_ACCESS_KEY_ID: '  CustomKey  ',
      S3_SECRET_ACCESS_KEY: '  CustomSecret  ',
    };
    const ctxVerbatim = context();
    applyStorageSection({ type: 's3', builtIn: true }, existingPaddedSecret, ctxVerbatim);

    const savedVerbatim = savedValues(existingPaddedSecret, ctxVerbatim);
    expect(savedVerbatim.S3_ACCESS_KEY_ID).toBe('  CustomKey  ');
    expect(savedVerbatim.S3_SECRET_ACCESS_KEY).toBe('  CustomSecret  ');
  });

  it('treats whitespace-only external S3 credentials as unset while preserving non-blank secrets verbatim', () => {
    const bundled = {
      STORAGE_TYPE: 's3',
      MINIO_BUILTIN: 'true',
      S3_ENDPOINT: 'http://minio:9000',
      S3_ACCESS_KEY_ID: 'minioadmin',
      S3_SECRET_ACCESS_KEY: 'minioadmin',
    };
    const ctxSwitch = context();
    applyStorageSection(
      {
        type: 's3',
        builtIn: false,
        s3Endpoint: 'https://s3.external.example',
        s3AccessKey: '   ',
        s3SecretKey: '   ',
      },
      bundled,
      ctxSwitch,
    );
    const savedSwitch = savedValues(bundled, ctxSwitch);
    expect(savedSwitch.S3_ACCESS_KEY_ID).toBeUndefined();
    expect(savedSwitch.S3_SECRET_ACCESS_KEY).toBeUndefined();

    const ctxKeep = context();
    applyStorageSection(
      {
        type: 's3',
        builtIn: false,
        s3AccessKey: '   ',
        s3SecretKey: '\t ',
      },
      existing,
      ctxKeep,
    );
    const savedKeep = savedValues(existing, ctxKeep);
    expect(savedKeep.S3_ACCESS_KEY_ID).toBe('StoredKey123456');
    expect(savedKeep.S3_SECRET_ACCESS_KEY).toBe('StoredSecret1234567890');

    const ctxVerbatim = context();
    applyStorageSection(
      {
        type: 's3',
        builtIn: false,
        s3AccessKey: '  ExternalKey  ',
        s3SecretKey: '  ExternalSecret  ',
      },
      existing,
      ctxVerbatim,
    );
    const savedVerbatim = savedValues(existing, ctxVerbatim);
    expect(savedVerbatim.S3_ACCESS_KEY_ID).toBe('  ExternalKey  ');
    expect(savedVerbatim.S3_SECRET_ACCESS_KEY).toBe('  ExternalSecret  ');
  });
});

describe('PostgreSQL pool size', () => {
  const external = { host: 'db.example.invalid', username: 'app', password: 'DummyPassword123456' };

  // The next boot reads the value back as digits, and a number written in exponent form (`1e+21`) is refused.
  it.each([[-1], [1.5], [1e21], [2 ** 53]])('refuses a pool size of %s without writing it', poolSize => {
    const ctx = context();

    expect(() => applyDatabaseSection({ type: 'postgres', builtIn: false, ...external, poolSize }, {}, ctx)).toThrow(
      BadRequestException,
    );
    expect(ctx.updates).not.toHaveProperty('DATABASE_POOL_SIZE');
  });

  it.each([
    [25, '25'],
    [1e7, '10000000'],
    [0, '10'],
  ])('writes a pool size of %s as %s', (poolSize, written) => {
    const ctx = context();

    applyDatabaseSection({ type: 'postgres', builtIn: false, ...external, poolSize }, {}, ctx);

    expect(ctx.updates.DATABASE_POOL_SIZE).toBe(written);
  });
});

// The page sends both paths back with every save. `./uploads` is the storage path v0.2.0 to v0.7.3 saved.
describe.each([
  [
    'storage.localPath',
    'STORAGE_LOCAL_PATH',
    './uploads',
    './data/../uploads',
    (value: string, existing: Record<string, string>, ctx: ConfigSectionContext) =>
      applyStorageSection({ type: 'local', localPath: value }, existing, ctx),
  ],
  [
    'engine.sessionDataPath',
    'SESSION_DATA_PATH',
    '/var/lib/openwa/sessions',
    '/var/lib/openwa/../openwa/sessions',
    (value: string, existing: Record<string, string>, ctx: ConfigSectionContext) =>
      applyEngineSection({ sessionDataPath: value }, existing, ctx, {} as never),
  ],
])('%s already in effect outside ./data', (_field, key, current, sameTarget, apply) => {
  const stored = { [key]: current };
  let previousValue: string | undefined;
  beforeEach(() => (previousValue = process.env[key]));
  afterEach(() => {
    if (previousValue === undefined) delete process.env[key];
    else process.env[key] = previousValue;
  });

  it.each([current, `  ${current} `])('keeps the stored path when %j is sent back', sent => {
    const ctx = context();
    apply(sent, stored, ctx);
    expect(savedValues(stored, ctx)[key]).toBe(current);
  });

  it('keeps the path the environment pins without copying it into the saved file', () => {
    process.env[key] = current;
    recordPinnedEnvKeys({ [key]: current });
    const ctx = context();
    apply(current, {}, ctx);
    expect(ctx.updates).not.toHaveProperty(key);
  });

  it('saves a new path inside ./data', () => {
    const ctx = context();
    apply('./data/moved', stored, ctx);
    expect(ctx.updates[key]).toBe('./data/moved');
  });

  it('saves a path inside ./data on an install that never stored one', () => {
    const ctx = context();
    apply('./data/default', {}, ctx);
    expect(ctx.updates[key]).toBe('./data/default');
  });

  // Equal means equal after trimming spaces: a value that only resolves to the same place is a new path.
  it.each([`${current}-2`, '/etc/openwa', '../outside', sameTarget, `${current}/`])(
    'refuses a move to %j outside ./data',
    sent => {
      const ctx = context();
      expect(() => apply(sent, stored, ctx)).toThrow(BadRequestException);
      expect(ctx.updates).not.toHaveProperty(key);
    },
  );

  it.each([`${current}\t`, `\n${current}`, `${current}\0`])('refuses %j, which carries a control character', sent => {
    const ctx = context();
    expect(() => apply(sent, stored, ctx)).toThrow(/control characters/);
    expect(ctx.updates).not.toHaveProperty(key);
  });
});

describe('split-DB MAIN_DATABASE_TYPE=postgres preservation', () => {
  const mainKeys = [
    'MAIN_DATABASE_TYPE',
    'MAIN_DATABASE_HOST',
    'MAIN_DATABASE_PORT',
    'MAIN_DATABASE_USERNAME',
    'MAIN_DATABASE_PASSWORD',
    'MAIN_DATABASE_NAME',
    'MAIN_DATABASE_SCHEMA',
  ];
  let savedMain: Record<string, string | undefined>;

  const pinMain = (vars: Record<string, string>) => {
    Object.assign(process.env, vars);
    recordOsEnvKeys(vars);
    recordPinnedEnvKeys(vars);
  };

  beforeEach(() => {
    savedMain = Object.fromEntries(mainKeys.map(k => [k, process.env[k]]));
    for (const k of mainKeys) delete process.env[k];
  });

  afterEach(() => {
    for (const k of mainKeys) {
      if (savedMain[k] === undefined) delete process.env[k];
      else process.env[k] = savedMain[k];
    }
  });

  it('preserves POSTGRES_BUILTIN=true and postgres profile when data switches to sqlite while main targets bundled postgres', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres', MAIN_DATABASE_HOST: 'postgres' });
    const existing = {
      DATABASE_TYPE: 'postgres',
      POSTGRES_BUILTIN: 'true',
      DATABASE_HOST: 'postgres',
      DATABASE_NAME: 'openwa',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    const saved = savedValues(existing, ctx);
    expect(saved.DATABASE_TYPE).toBe('sqlite');
    expect(saved.POSTGRES_BUILTIN).toBe('true');
    expect(saved.DATABASE_NAME).toBeUndefined();
    expect(ctx.profiles).toEqual(['postgres']);
  });

  it('preserves POSTGRES_BUILTIN=true when data switches to external postgres while main targets bundled postgres', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres', MAIN_DATABASE_HOST: 'openwa-postgres' });
    const existing = {
      DATABASE_TYPE: 'postgres',
      POSTGRES_BUILTIN: 'true',
      DATABASE_HOST: 'postgres',
      DATABASE_PASSWORD: 'openwa',
    };
    const ctx = context();

    applyDatabaseSection(
      {
        type: 'postgres',
        builtIn: false,
        host: 'rds-data.internal',
        username: 'app',
        password: 'StrongDataPassword123!',
      },
      existing,
      ctx,
    );

    const saved = savedValues(existing, ctx);
    expect(saved.POSTGRES_BUILTIN).toBe('true');
    expect(saved.DATABASE_HOST).toBe('rds-data.internal');
    expect(ctx.profiles).toEqual(['postgres']);
  });

  it('preserves POSTGRES_BUILTIN=true when main leaves hosts unset without an external pin', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres' });
    const existing = { DATABASE_TYPE: 'sqlite', POSTGRES_BUILTIN: 'true' };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    expect(savedValues(existing, ctx).POSTGRES_BUILTIN).toBe('true');
    expect(ctx.profiles).toEqual(['postgres']);
  });

  it('resets POSTGRES_BUILTIN to false when main targets an external host and data switches to sqlite', () => {
    pinMain({
      MAIN_DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_HOST: 'rds-main.internal',
      MAIN_DATABASE_USERNAME: 'main_user',
      MAIN_DATABASE_PASSWORD: 'StrongMainPassword123!',
    });
    const existing = {
      DATABASE_TYPE: 'postgres',
      POSTGRES_BUILTIN: 'true',
      DATABASE_HOST: 'postgres',
      DATABASE_PORT: '5432',
      DATABASE_USERNAME: 'openwa',
      DATABASE_PASSWORD: 'openwa',
      DATABASE_NAME: 'openwa',
      POSTGRES_SCHEMA: 'custom_schema',
      DATABASE_POOL_SIZE: '20',
      DATABASE_SSL: 'true',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    const saved = savedValues(existing, ctx);
    expect(saved.POSTGRES_BUILTIN).toBe('false');
    expect(ctx.profiles).toEqual([]);
    // Overridden keys and SQLite-incompatible DATABASE_NAME are dropped; inherited keys stay.
    expect(saved.DATABASE_NAME).toBeUndefined();
    expect(saved.DATABASE_HOST).toBeUndefined();
    expect(saved.DATABASE_USERNAME).toBeUndefined();
    expect(saved.DATABASE_PASSWORD).toBeUndefined();
    expect(saved.DATABASE_PORT).toBe('5432');
    expect(saved.POSTGRES_SCHEMA).toBe('custom_schema');
    expect(saved.DATABASE_POOL_SIZE).toBe('20');
    expect(saved.DATABASE_SSL).toBe('true');
    expect(saved.DATABASE_SSL_REJECT_UNAUTHORIZED).toBe('false');
  });

  it('keeps all inherited DATABASE_* keys when MAIN_DATABASE_TYPE=postgres has no MAIN_DATABASE_* overrides', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres' });
    const existing = {
      DATABASE_TYPE: 'postgres',
      POSTGRES_BUILTIN: 'true',
      DATABASE_HOST: 'postgres',
      DATABASE_PORT: '5432',
      DATABASE_USERNAME: 'openwa',
      DATABASE_PASSWORD: 'openwa',
      DATABASE_NAME: 'openwa',
      POSTGRES_SCHEMA: 'main_schema',
      DATABASE_POOL_SIZE: '15',
      DATABASE_SSL: 'false',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'true',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    expect(savedValues(existing, ctx)).toEqual({
      DATABASE_TYPE: 'sqlite',
      POSTGRES_BUILTIN: 'true',
      DATABASE_HOST: 'postgres',
      DATABASE_PORT: '5432',
      DATABASE_USERNAME: 'openwa',
      DATABASE_PASSWORD: 'openwa',
      MAIN_DATABASE_NAME: 'openwa',
      POSTGRES_SCHEMA: 'main_schema',
      DATABASE_POOL_SIZE: '15',
      DATABASE_SSL: 'false',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'true',
    });
    expect(ctx.profiles).toEqual(['postgres']);
  });

  it('preserves inherited non-default PostgreSQL DATABASE_NAME in MAIN_DATABASE_NAME when switching data DB to sqlite', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres' });
    const existing = {
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: 'rds-main.internal',
      DATABASE_PORT: '5432',
      DATABASE_USERNAME: 'openwa',
      DATABASE_PASSWORD: 'StrongPassword123!',
      DATABASE_NAME: 'wa_prod',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    const saved = savedValues(existing, ctx);
    expect(saved.DATABASE_TYPE).toBe('sqlite');
    expect(saved.DATABASE_NAME).toBeUndefined();
    expect(saved.MAIN_DATABASE_NAME).toBe('wa_prod');

    // Simulate next boot loading the saved values alongside pinned MAIN_DATABASE_TYPE=postgres.
    const touchedKeys = Array.from(new Set([...Object.keys(saved), 'DATABASE_NAME', 'POSTGRES_BUILTIN']));
    const snapshot = Object.fromEntries(touchedKeys.map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, saved);
      delete process.env.DATABASE_NAME;
      expect(configuration().database.name).toBe('wa_prod');
    } finally {
      for (const key of touchedKeys) {
        if (snapshot[key] === undefined) delete process.env[key];
        else process.env[key] = snapshot[key];
      }
    }
  });

  it('keeps an explicit MAIN_DATABASE_NAME override untouched when switching data DB to sqlite', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres' });
    const existing = {
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: 'rds-main.internal',
      DATABASE_NAME: 'wa_data',
      MAIN_DATABASE_NAME: 'wa_auth',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    const saved = savedValues(existing, ctx);
    expect(saved.DATABASE_NAME).toBeUndefined();
    expect(saved.MAIN_DATABASE_NAME).toBe('wa_auth');
  });

  it('does not add postgres to profiles when main targets postgres without POSTGRES_BUILTIN=true', () => {
    pinMain({ MAIN_DATABASE_TYPE: 'postgres', MAIN_DATABASE_HOST: 'postgres' });
    const existing = { DATABASE_TYPE: 'sqlite', POSTGRES_BUILTIN: 'false' };
    const ctx = context();

    applyDatabaseSection({ type: 'sqlite', builtIn: false }, existing, ctx);

    expect(savedValues(existing, ctx).POSTGRES_BUILTIN).toBe('false');
    expect(ctx.profiles).toEqual([]);
  });

  it('falls back to defaults instead of preserving whitespace-only username or schema on bundled postgres', () => {
    const existing = {
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: 'postgres',
      DATABASE_USERNAME: '   ',
      DATABASE_NAME: '   ',
      POSTGRES_SCHEMA: '  \t ',
    };
    const ctx = context();

    applyDatabaseSection({ type: 'postgres', builtIn: true }, existing, ctx);

    expect(ctx.updates.DATABASE_USERNAME).toBe('openwa');
    expect(ctx.updates.DATABASE_NAME).toBe('openwa');
    expect(ctx.updates.POSTGRES_SCHEMA).toBe('public');
  });
});
