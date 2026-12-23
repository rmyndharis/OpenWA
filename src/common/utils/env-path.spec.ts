import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  collectPaddedEnvWarnings,
  paddedEnvNote,
  paddedPathNote,
  pathHasContent,
  pathHoldsSessions,
  resolveEnvPath,
} from './env-path';

describe('env-path helpers', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-env-path-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('pathHoldsSessions', () => {
    it('detects session-* entries for SESSION_DATA_PATH and ignores .wa-web-cache or empty dirs', () => {
      const dir = path.join(tmp, 'sessions');
      expect(pathHoldsSessions('SESSION_DATA_PATH', dir)).toBe(false);

      fs.mkdirSync(path.join(dir, '.wa-web-cache'), { recursive: true });
      expect(pathHoldsSessions('SESSION_DATA_PATH', dir)).toBe(false);

      fs.mkdirSync(path.join(dir, 'session-abc'));
      expect(pathHoldsSessions('SESSION_DATA_PATH', dir)).toBe(true);
    });

    it('detects subdirectories (and symlinks to directories) for BAILEYS_AUTH_DIR while ignoring files and broken links', () => {
      const dir = path.join(tmp, 'baileys');
      expect(pathHoldsSessions('BAILEYS_AUTH_DIR', dir)).toBe(false);

      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'last_known_wa_version.json'), '{}');
      expect(pathHoldsSessions('BAILEYS_AUTH_DIR', dir)).toBe(false);

      fs.symlinkSync(path.join(tmp, 'missing-target'), path.join(dir, 'broken-link'));
      expect(pathHoldsSessions('BAILEYS_AUTH_DIR', dir)).toBe(false);

      const targetDir = path.join(tmp, 'real-session');
      fs.mkdirSync(targetDir);
      fs.symlinkSync(targetDir, path.join(dir, 'linked-session'));
      expect(pathHoldsSessions('BAILEYS_AUTH_DIR', dir)).toBe(true);
    });
  });

  describe('resolveEnvPath matrix', () => {
    it('R1/R2: returns trimmed value when unpadded and fallback when unset or blank', () => {
      const unpadded = path.join(tmp, 'sessions');
      expect(resolveEnvPath('SESSION_DATA_PATH', unpadded, './data/sessions')).toBe(unpadded);
      expect(resolveEnvPath('SESSION_DATA_PATH', undefined, './data/sessions')).toBe('./data/sessions');
      expect(resolveEnvPath('SESSION_DATA_PATH', '', './data/sessions')).toBe('./data/sessions');
      expect(resolveEnvPath('SESSION_DATA_PATH', '   \t ', './data/sessions')).toBe('./data/sessions');
      expect(resolveEnvPath('BAILEYS_AUTH_DIR', '   ', './data/baileys')).toBe('./data/baileys');
    });

    it('R3: trims padded values when neither O nor T holds sessions', () => {
      const trimmed = path.join(tmp, 'sessions');
      const padded = `${trimmed} `;
      fs.mkdirSync(trimmed, { recursive: true });
      expect(resolveEnvPath('SESSION_DATA_PATH', padded, './data/sessions')).toBe(trimmed);
      expect(resolveEnvPath('BAILEYS_AUTH_DIR', path.join(tmp, 'baileys '), './data/baileys')).toBe(
        path.join(tmp, 'baileys'),
      );
    });

    it('R4: keeps O when only O holds sessions and T is absent or empty', () => {
      const wwjsTrimmed = path.join(tmp, 'sessions');
      const wwjsPadded = `${wwjsTrimmed} `;
      fs.mkdirSync(path.join(wwjsTrimmed, '.wa-web-cache'), { recursive: true });
      fs.mkdirSync(path.join(wwjsPadded, 'session-x'), { recursive: true });
      expect(resolveEnvPath('SESSION_DATA_PATH', wwjsPadded, './data/sessions')).toBe(wwjsPadded);

      const baileysTrimmed = path.join(tmp, 'baileys');
      const baileysPadded = `${baileysTrimmed} `;
      fs.mkdirSync(path.join(baileysPadded, 'x'), { recursive: true });
      fs.writeFileSync(path.join(baileysPadded, 'x', 'creds.json'), '{}');
      expect(resolveEnvPath('BAILEYS_AUTH_DIR', baileysPadded, './data/baileys')).toBe(baileysPadded);
    });

    it('R5/R6: uses T when T holds sessions, even if O also holds older sessions', () => {
      const wwjsTrimmed = path.join(tmp, 'sessions');
      const wwjsPadded = `${wwjsTrimmed} `;
      fs.mkdirSync(path.join(wwjsTrimmed, 'session-0392'), { recursive: true });
      // R5: only T holds sessions
      expect(resolveEnvPath('SESSION_DATA_PATH', wwjsPadded, './data/sessions')).toBe(wwjsTrimmed);
      // R6: both hold sessions -> T stays in use
      fs.mkdirSync(path.join(wwjsPadded, 'session-0391'), { recursive: true });
      expect(resolveEnvPath('SESSION_DATA_PATH', wwjsPadded, './data/sessions')).toBe(wwjsTrimmed);
    });
  });

  describe('paddedPathNote', () => {
    it('returns null for unpadded or blank values and a short note for R3/R5', () => {
      expect(paddedPathNote('SESSION_DATA_PATH', undefined, './data/sessions', 'the environment')).toBeNull();
      expect(paddedPathNote('SESSION_DATA_PATH', '  ', './data/sessions', 'the environment')).toBeNull();
      expect(paddedPathNote('SESSION_DATA_PATH', './data/sessions', './data/sessions', 'the environment')).toBeNull();

      const trimmed = path.join(tmp, 'sessions');
      const padded = `${trimmed} `;
      expect(paddedPathNote('SESSION_DATA_PATH', padded, trimmed, './.env')).toBe(
        `SESSION_DATA_PATH=${JSON.stringify(padded)} has surrounding blanks; using ${JSON.stringify(trimmed)}`,
      );
    });

    it('gives move-aside before rename for R4 and R6, and strips trailing slashes on T', () => {
      const trimmed = path.join(tmp, 'sessions');
      const padded = `${trimmed} `;
      fs.mkdirSync(path.join(padded, 'session-x'), { recursive: true });

      const r4 = paddedPathNote('SESSION_DATA_PATH', padded, padded, 'data/.env.generated')!;
      expect(r4).toContain('Move the trimmed directory aside');
      expect(r4).not.toContain('Move the directory in use aside');
      expect(r4).toContain(`mv ${JSON.stringify(trimmed)} ${JSON.stringify(`${trimmed}.0.39.2`)}`);
      expect(r4).toContain(`mv ${JSON.stringify(padded)} ${JSON.stringify(trimmed)}`);
      expect(r4.indexOf(`mv ${JSON.stringify(trimmed)} ${JSON.stringify(`${trimmed}.0.39.2`)}`)).toBeLessThan(
        r4.indexOf(`mv ${JSON.stringify(padded)} ${JSON.stringify(trimmed)}`),
      );
      expect(r4).toContain('data/.env.generated');

      // R6: both hold sessions
      fs.mkdirSync(path.join(trimmed, 'session-y'), { recursive: true });
      const r6 = paddedPathNote('SESSION_DATA_PATH', padded, trimmed, './.env')!;
      expect(r6).toContain('Move the trimmed directory aside');
      expect(r6).toContain(`mv ${JSON.stringify(trimmed)} ${JSON.stringify(`${trimmed}.0.39.2`)}`);
      expect(r6).toContain(`mv ${JSON.stringify(padded)} ${JSON.stringify(trimmed)}`);
      expect(r6).toContain(`Sessions linked on 0.39.2 stay in ${JSON.stringify(`${trimmed}.0.39.2`)}`);
      expect(r6).toContain('in ./.env');

      // Trailing-slash padded value: " <dir>/"
      const slashRaw = ` ${path.join(tmp, 'trailing-slash')}/`;
      const cleanTarget = path.join(tmp, 'trailing-slash');
      const note = paddedPathNote('SESSION_DATA_PATH', slashRaw, slashRaw, 'the environment')!;
      expect(note).toContain(`mv ${JSON.stringify(cleanTarget)} ${JSON.stringify(`${cleanTarget}.0.39.2`)}`);
      expect(note).toContain(`mv ${JSON.stringify(slashRaw)} ${JSON.stringify(cleanTarget)}`);
      expect(note).not.toContain(`/.0.39.2`);

      // Root '/' target edge case does not strip down to empty string
      const rootNote = paddedPathNote('SESSION_DATA_PATH', ' / ', ' / ', 'the environment')!;
      expect(rootNote).toContain('mv "/" "/.0.39.2"');
    });
  });

  describe('paddedEnvNote and pathHasContent', () => {
    it('formats plain padded note and optional backup-still-archives clause', () => {
      expect(paddedEnvNote('REDIS_HOST', undefined, 'localhost')).toBeNull();
      expect(paddedEnvNote('REDIS_HOST', '   ', 'localhost')).toBeNull();
      expect(paddedEnvNote('REDIS_HOST', 'redis', 'redis')).toBeNull();
      expect(paddedEnvNote('REDIS_HOST', ' redis ', 'redis')).toBe(
        'REDIS_HOST=" redis " has surrounding blanks; using "redis"',
      );
      expect(paddedEnvNote('PLUGIN_STATE_DIR', '/x ', '/x', true)).toBe(
        'PLUGIN_STATE_DIR="/x " has surrounding blanks; using "/x". "/x " exists and is not used; backup.sh still archives it',
      );
      expect(paddedEnvNote('RECOVERY_JOURNAL_PATH', '/j ', '/j', 'restore')).toBe(
        'RECOVERY_JOURNAL_PATH="/j " has surrounding blanks; using "/j". "/j " exists on disk and is not used (restore.sh checks the path as written)',
      );
    });

    it('detects non-empty files and non-empty directories in pathHasContent', () => {
      const missing = path.join(tmp, 'missing');
      expect(pathHasContent(missing)).toBe(false);

      const emptyFile = path.join(tmp, 'empty-file');
      fs.writeFileSync(emptyFile, '');
      expect(pathHasContent(emptyFile)).toBe(false);

      const fullFile = path.join(tmp, 'full-file');
      fs.writeFileSync(fullFile, 'abc');
      expect(pathHasContent(fullFile)).toBe(true);

      const emptyDir = path.join(tmp, 'empty-dir');
      fs.mkdirSync(emptyDir);
      expect(pathHasContent(emptyDir)).toBe(false);

      const fullDir = path.join(tmp, 'full-dir');
      fs.mkdirSync(fullDir);
      fs.writeFileSync(path.join(fullDir, 'item'), '1');
      expect(pathHasContent(fullDir)).toBe(true);
    });
  });

  describe('collectPaddedEnvWarnings', () => {
    it('collects warnings for session paths, unmigrated paths with content, and trimmed settings including S3_KEY_PREFIX', () => {
      const statePadded = path.join(tmp, 'state ');
      fs.mkdirSync(path.join(statePadded, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(statePadded, 'plugins', 'registry.json'), '{}');

      const sessionsTrimmed = path.join(tmp, 'sessions');
      const sessionsPadded = `${sessionsTrimmed} `;
      fs.mkdirSync(path.join(sessionsPadded, 'session-1'), { recursive: true });

      const journalPadded = path.join(tmp, 'recovery-journal.jsonl ');
      fs.writeFileSync(journalPadded, '{"op":"x"}\n');

      const warnings = collectPaddedEnvWarnings(
        {
          SESSION_DATA_PATH: sessionsPadded,
          BAILEYS_AUTH_DIR: '   ',
          PLUGIN_STATE_DIR: statePadded,
          PLUGINS_DIR: '   ',
          RECOVERY_JOURNAL_PATH: journalPadded,
          S3_KEY_PREFIX: ' staging/ ',
          STORAGE_LOCAL_PATH: ' ./data/media ',
          REDIS_HOST: 'redis',
        },
        key => (key === 'SESSION_DATA_PATH' ? './.env' : 'the environment'),
      );

      expect(warnings).toHaveLength(5);
      expect(warnings[0]).toContain(`SESSION_DATA_PATH=${JSON.stringify(sessionsPadded)}`);
      expect(warnings[0]).toContain('in ./.env');
      expect(warnings[1]).toContain(`PLUGIN_STATE_DIR=${JSON.stringify(statePadded)}`);
      expect(warnings[1]).toContain('exists and is not used; backup.sh still archives it');
      expect(warnings[2]).toContain(`RECOVERY_JOURNAL_PATH=${JSON.stringify(journalPadded)}`);
      expect(warnings[2]).toContain('exists on disk and is not used (restore.sh checks the path as written)');
      expect(warnings[2]).not.toContain('backup.sh');
      expect(warnings[3]).toBe('S3_KEY_PREFIX=" staging/ " has surrounding blanks; using "staging/"');
      expect(warnings[4]).toBe('STORAGE_LOCAL_PATH=" ./data/media " has surrounding blanks; using "./data/media"');
    });
  });
});
