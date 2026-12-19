import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveMediaRetentionBootWarning } from './config/retention-warning';

jest.mock('./config/load-env', () => ({}));
jest.mock('./config/process-error-monitor', () => ({
  ignoreLostOutput: jest.fn(),
  registerUncaughtExceptionMonitor: jest.fn(),
  registerUnhandledRejectionHandler: jest.fn(),
}));
jest.mock('./config/storage-root', () => ({
  resolveStorageRoot: jest.fn(({ configured }: { configured?: string }) => configured?.trim() || './data/media'),
}));
jest.mock('./modules/docker/docker.service', () => ({
  prestartBuiltinDatabase: jest.fn().mockResolvedValue(undefined),
}));

import { NestFactory } from '@nestjs/core';
import { LoggerService } from './common/services/logger.service';
import { bootstrap } from './main';

describe('resolveMediaRetentionBootWarning', () => {
  it('warns on unbounded inline DB storage when retention is 0 and media downloads are enabled', () => {
    const warning = resolveMediaRetentionBootWarning({});
    expect(warning).toContain('MESSAGE_RETENTION_DAYS=0');
    expect(warning).toContain('MESSAGE_INLINE_MEDIA=inline');
    expect(warning).toContain('messages table');
    expect(warning).toContain('MEDIA_DOWNLOAD_ENABLED=false');

    expect(
      resolveMediaRetentionBootWarning({
        MESSAGE_RETENTION_DAYS: '0',
        MESSAGE_INLINE_MEDIA: 'inline',
        MEDIA_DOWNLOAD_ENABLED: 'true',
      }),
    ).toBe(warning);
  });

  it('warns on unbounded archive storage when MESSAGE_INLINE_MEDIA=archive and CHAT_MEDIA_ARCHIVE_TTL_DAYS=0', () => {
    const warning = resolveMediaRetentionBootWarning({
      MESSAGE_RETENTION_DAYS: '0',
      MESSAGE_INLINE_MEDIA: 'archive',
      CHAT_MEDIA_ARCHIVE_TTL_DAYS: '0',
      MEDIA_DOWNLOAD_ENABLED: 'true',
    });
    expect(warning).toContain('MESSAGE_RETENTION_DAYS=0');
    expect(warning).toContain('CHAT_MEDIA_ARCHIVE_TTL_DAYS=0');
    expect(warning).not.toContain('messages table');

    expect(
      resolveMediaRetentionBootWarning({
        MESSAGE_INLINE_MEDIA: 'archive',
      }),
    ).toBe(warning);
  });

  it('is silent when archive TTL or message retention is positive', () => {
    expect(
      resolveMediaRetentionBootWarning({
        MESSAGE_RETENTION_DAYS: '0',
        MESSAGE_INLINE_MEDIA: 'archive',
        CHAT_MEDIA_ARCHIVE_TTL_DAYS: '30',
        MEDIA_DOWNLOAD_ENABLED: 'true',
      }),
    ).toBeNull();

    expect(
      resolveMediaRetentionBootWarning({
        MESSAGE_RETENTION_DAYS: '30',
        MESSAGE_INLINE_MEDIA: 'inline',
        MEDIA_DOWNLOAD_ENABLED: 'true',
      }),
    ).toBeNull();

    expect(
      resolveMediaRetentionBootWarning({
        MESSAGE_RETENTION_DAYS: '30',
        MESSAGE_INLINE_MEDIA: 'archive',
        CHAT_MEDIA_ARCHIVE_TTL_DAYS: '0',
        MEDIA_DOWNLOAD_ENABLED: 'true',
      }),
    ).toBeNull();
  });

  it('is silent when MEDIA_DOWNLOAD_ENABLED disables downloads regardless of retention or mode', () => {
    for (const disabled of ['false', 'FALSE', ' false ', '0', 'no']) {
      expect(
        resolveMediaRetentionBootWarning({
          MEDIA_DOWNLOAD_ENABLED: disabled,
          MESSAGE_RETENTION_DAYS: '0',
          MESSAGE_INLINE_MEDIA: 'inline',
        }),
      ).toBeNull();

      expect(
        resolveMediaRetentionBootWarning({
          MEDIA_DOWNLOAD_ENABLED: disabled,
          MESSAGE_RETENTION_DAYS: '0',
          MESSAGE_INLINE_MEDIA: 'archive',
          CHAT_MEDIA_ARCHIVE_TTL_DAYS: '0',
        }),
      ).toBeNull();
    }
  });
});

describe('main bootstrap pre-Nest warnings', () => {
  let savedEnv: NodeJS.ProcessEnv;
  let tmpDir: string;

  beforeEach(() => {
    savedEnv = { ...process.env };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-boot-warn-'));
  });

  afterEach(() => {
    process.env = savedEnv;
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runBootstrapPreNest(envOverrides: Record<string, string | undefined>): Promise<string[]> {
    for (const key of [
      'NODE_ENV',
      'LOG_LEVEL',
      'MEDIA_DOWNLOAD_ENABLED',
      'MESSAGE_RETENTION_DAYS',
      'MESSAGE_INLINE_MEDIA',
      'CHAT_MEDIA_ARCHIVE_ENABLED',
      'CHAT_MEDIA_ARCHIVE_TTL_DAYS',
      'REDIS_HOST',
      'SESSION_DATA_PATH',
      'BAILEYS_AUTH_DIR',
    ]) {
      delete process.env[key];
    }
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const warnings: string[] = [];
    jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation((msg: unknown) => {
      warnings.push(String(msg));
    });
    jest.spyOn(NestFactory, 'create').mockRejectedValue(new Error('stop-after-preboot'));

    await expect(bootstrap()).rejects.toThrow('stop-after-preboot');
    return warnings;
  }

  it('emits collectPaddedEnvWarnings and inline retention warning during bootstrap', async () => {
    const paddedSessions = path.join(tmpDir, 'sessions ');
    fs.mkdirSync(path.join(paddedSessions, 'session-1'), { recursive: true });

    const warnings = await runBootstrapPreNest({
      NODE_ENV: 'development',
      REDIS_HOST: ' redis ',
      SESSION_DATA_PATH: paddedSessions,
      MESSAGE_RETENTION_DAYS: '0',
      MESSAGE_INLINE_MEDIA: 'inline',
    });

    expect(warnings.some(w => w.includes('REDIS_HOST=" redis " has surrounding blanks; using "redis"'))).toBe(true);
    expect(warnings.some(w => w.includes(`SESSION_DATA_PATH=${JSON.stringify(paddedSessions)}`))).toBe(true);
    expect(
      warnings.some(w => w.includes('MESSAGE_RETENTION_DAYS=0') && w.includes('MESSAGE_INLINE_MEDIA=inline')),
    ).toBe(true);
  });

  it('emits archive retention warning without inline warning in archive mode with TTL=0', async () => {
    const warnings = await runBootstrapPreNest({
      NODE_ENV: 'development',
      MESSAGE_RETENTION_DAYS: '0',
      MESSAGE_INLINE_MEDIA: 'archive',
      CHAT_MEDIA_ARCHIVE_ENABLED: 'true',
      CHAT_MEDIA_ARCHIVE_TTL_DAYS: '0',
    });

    expect(
      warnings.some(w => w.includes('MESSAGE_RETENTION_DAYS=0') && w.includes('CHAT_MEDIA_ARCHIVE_TTL_DAYS=0')),
    ).toBe(true);
    expect(warnings.some(w => w.includes('messages table'))).toBe(false);
  });

  it('does not emit retention warning when MEDIA_DOWNLOAD_ENABLED=false', async () => {
    const warnings = await runBootstrapPreNest({
      NODE_ENV: 'development',
      MEDIA_DOWNLOAD_ENABLED: 'false',
      MESSAGE_RETENTION_DAYS: '0',
      MESSAGE_INLINE_MEDIA: 'inline',
    });

    expect(warnings.some(w => w.includes('MESSAGE_RETENTION_DAYS=0'))).toBe(false);
  });
});
