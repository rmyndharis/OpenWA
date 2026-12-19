import * as fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

// The real calls, which a test can make fail once: the module's own exports cannot be spied on.
jest.mock('node:fs', () => {
  const actual = jest.requireActual<typeof import('node:fs')>('node:fs');
  return { ...actual, writeSync: jest.fn(actual.writeSync), openSync: jest.fn(actual.openSync) };
});
const real = jest.requireActual<typeof import('node:fs')>('node:fs');
const writeSync = fs.writeSync as unknown as jest.Mock;
const openSync = fs.openSync as unknown as jest.Mock;
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecoveryJournal, resolveRecoveryJournalPath } from './recovery-journal';
import { LoggerService } from '../services/logger.service';

describe('RecoveryJournal', () => {
  let dir: string;
  let path: string;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const actions = (spy: jest.SpyInstance): unknown[] =>
    (spy.mock.calls as unknown[][]).map(call => (call.at(-1) as { action?: string } | undefined)?.action);
  const lines = (): unknown[] =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as unknown);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recovery-journal-'));
    path = join(dir, 'nested', 'recovery-journal.jsonl');
    warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    writeSync.mockReset().mockImplementation(real.writeSync);
    openSync.mockReset().mockImplementation(real.openSync);
    rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to the data directory, or the path RECOVERY_JOURNAL_PATH names', () => {
    const saved = process.env.RECOVERY_JOURNAL_PATH;
    delete process.env.RECOVERY_JOURNAL_PATH;
    expect(resolveRecoveryJournalPath()).toBe('./data/recovery-journal.jsonl');
    process.env.RECOVERY_JOURNAL_PATH = '/var/lib/openwa/journal.jsonl';
    expect(resolveRecoveryJournalPath()).toBe('/var/lib/openwa/journal.jsonl');
    process.env.RECOVERY_JOURNAL_PATH = '  /var/lib/openwa/padded.jsonl  ';
    expect(resolveRecoveryJournalPath()).toBe('/var/lib/openwa/padded.jsonl');
    process.env.RECOVERY_JOURNAL_PATH = '   \t ';
    expect(resolveRecoveryJournalPath()).toBe('./data/recovery-journal.jsonl');
    if (saved === undefined) delete process.env.RECOVERY_JOURNAL_PATH;
    else process.env.RECOVERY_JOURNAL_PATH = saved;
  });

  it('writes no file while nothing is kept, and one only its owner reads once something is', () => {
    const journal = new RecoveryJournal(path);
    expect(existsSync(path)).toBe(false);

    expect(journal.put('change', 'a', { n: 1 })).toBe(true);

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(lines()).toEqual([{ l: 'change', k: 'a', v: { n: 1 } }]);
    expect(journal.has('change', 'a')).toBe(true);
    journal.close();
  });

  it('narrows a file that is there already to its owner', () => {
    mkdirSync(join(dir, 'nested'));
    writeFileSync(path, '', { mode: 0o644 });
    const journal = new RecoveryJournal(path);

    journal.put('change', 'a', { n: 1 });

    expect(statSync(path).mode & 0o777).toBe(0o600);
    journal.close();
  });

  it('restores the last line of each key, in the order the keys were first kept, each lane once', () => {
    const first = new RecoveryJournal(path);
    first.put('change', 'a', { n: 1 });
    first.put('dispatch', 'x', { n: 1 });
    first.put('change', 'b', { n: 1 });
    first.put('change', 'a', { n: 2 });
    first.put('change', 'c', { n: 1 });
    first.del('change', 'c');
    first.del('change', 'b');
    first.put('change', 'b', { n: 3 });
    first.close();

    const next = new RecoveryJournal(path);

    expect(next.waiting()).toEqual(['change', 'dispatch']);
    expect(next.take('change')).toEqual([
      ['a', { n: 2 }],
      ['b', { n: 3 }],
    ]);
    expect(next.take('change')).toEqual([]);
    expect(next.waiting()).toEqual(['dispatch']);
    expect(next.has('change', 'a')).toBe(true);
    expect(actions(warn)).toContain('recovery_journal_restored');
    // Written again with only what is kept.
    expect(lines()).toEqual([
      { l: 'change', k: 'a', v: { n: 2 } },
      { l: 'dispatch', k: 'x', v: { n: 1 } },
      { l: 'change', k: 'b', v: { n: 3 } },
    ]);
    next.close();
  });

  it('skips a torn last line with a log, and the next line written stands on its own', () => {
    const first = new RecoveryJournal(path);
    first.put('change', 'a', { n: 1 });
    first.close();
    fs.appendFileSync(path, '{"l":"change","k":"b","v":{"n');

    const next = new RecoveryJournal(path);
    next.put('change', 'c', { n: 1 });
    next.close();

    expect(actions(warn)).toContain('recovery_journal_line_skipped');
    expect(new RecoveryJournal(path).take('change')).toEqual([
      ['a', { n: 1 }],
      ['c', { n: 1 }],
    ]);
  });

  it('skips a line that is not one of its own', () => {
    mkdirSync(join(dir, 'nested'));
    writeFileSync(path, '{"l":"elsewhere","k":"a","v":1}\n[1]\n{"l":"change","k":"b","v":1}\n');

    const journal = new RecoveryJournal(path);

    expect(journal.take('change')).toEqual([['b', 1]]);
    expect(journal.waiting()).toEqual([]);
    journal.close();
  });

  it('writes nothing for a record kept again unchanged, and the change once it changed', () => {
    const journal = new RecoveryJournal(path);
    journal.put('receive', 'a', { n: 1 });
    writeSync.mockClear();

    expect(journal.put('receive', 'a', { n: 1 })).toBe(true);
    expect(writeSync).not.toHaveBeenCalled();
    journal.put('receive', 'a', { n: 2 });
    journal.del('receive', 'b never kept');
    journal.del('receive', 'a');
    journal.put('receive', 'c', { n: 1 });
    journal.put('receive', 'a', { n: 2 });

    expect(lines()).toEqual([
      { l: 'receive', k: 'c', v: { n: 1 } },
      { l: 'receive', k: 'a', v: { n: 2 } },
    ]);
    journal.close();
  });

  it('empties the file once nothing is kept', () => {
    const journal = new RecoveryJournal(path);
    journal.put('change', 'a', { n: 1 });
    journal.put('copy', 'b', { n: 1 });
    journal.del('change', 'a');
    expect(lines()).toHaveLength(3);

    journal.del('copy', 'b');
    journal.del('copy', 'never kept');

    expect(readFileSync(path, 'utf8')).toBe('');
    journal.close();
  });

  it('writes the file again with only what is kept once it grew well past that', () => {
    const journal = new RecoveryJournal(path);
    let held: Record<string, unknown> = {};
    journal.snapshot('change', () => [['a', held]]);
    for (let i = 0; i < 400; i++) {
      held = { n: i, pad: 'x'.repeat(4096) };
      journal.put('change', 'a', held);
    }

    expect(statSync(path).size).toBeLessThan(2 * 1024 * 1024);
    journal.close();
    expect(new RecoveryJournal(path).take('change')).toEqual([['a', held]]);
  });

  it('empties the file when a write fails, so it never holds an older state, then writes again', () => {
    const journal = new RecoveryJournal(path);
    journal.put('change', 'a', { n: 1 });
    writeSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });

    expect(journal.put('change', 'a', { n: 2 })).toBe(false);

    expect(journal.has('change', 'a')).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('');
    expect(actions(error)).toEqual(['recovery_journal_write_failed']);
    expect(journal.put('change', 'b', { n: 1 })).toBe(true);
    expect(lines()).toEqual([{ l: 'change', k: 'b', v: { n: 1 } }]);
    journal.close();
  });

  it('logs the failures of a disk that keeps refusing at most once a minute, with their count', () => {
    const journal = new RecoveryJournal(path);
    writeSync.mockImplementation(() => {
      throw new Error('no space left on device');
    });

    for (let i = 0; i < 5; i++) journal.put('change', `k${i}`, { n: i });

    expect(actions(error)).toEqual(['recovery_journal_write_failed']);
    journal.close();
  });

  it('adds nothing to a file it could not empty after a failed write, until it can', () => {
    const journal = new RecoveryJournal(path);
    journal.put('change', 'a', { n: 1 });
    writeSync.mockImplementationOnce(() => {
      throw new Error('I/O error');
    });
    openSync.mockImplementationOnce(() => {
      throw new Error('read-only file system');
    });

    expect(journal.put('change', 'a', { n: 2 })).toBe(false);
    openSync.mockImplementationOnce(() => {
      throw new Error('read-only file system');
    });
    expect(journal.put('change', 'b', { n: 1 })).toBe(false);

    expect(journal.put('change', 'c', { n: 1 })).toBe(true);
    expect(lines()).toEqual([{ l: 'change', k: 'c', v: { n: 1 } }]);
    journal.close();
  });

  it('starts empty, with a log, when the file is there but cannot be read', () => {
    mkdirSync(path, { recursive: true });

    const journal = new RecoveryJournal(path);

    expect(journal.waiting()).toEqual([]);
    expect(actions(error)).toEqual(['recovery_journal_write_failed']);
    expect(journal.put('change', 'a', { n: 1 })).toBe(false);
    journal.close();
  });

  it('lets go of the records of a lane it does not know as unclaimed, with the lane and their count', () => {
    mkdirSync(join(dir, 'nested'));
    // A newer build's lane: two records still kept, one that left.
    writeFileSync(
      path,
      [
        { l: 'copy', k: 'a', v: 1 },
        { l: 'future', k: 'b', v: { n: 1 } },
        { l: 'future', k: 'c', v: { n: 2 } },
        { l: 'future', k: 'c' },
        { l: 'future', k: 'd', v: { n: 3 } },
      ]
        .map(line => `${JSON.stringify(line)}\n`)
        .join(''),
    );

    const journal = new RecoveryJournal(path);

    expect(journal.waiting()).toEqual(['copy']);
    expect(lines()).toEqual([{ l: 'copy', k: 'a', v: 1 }]);
    expect(actions(warn)).not.toContain('recovery_journal_line_skipped');
    expect(error).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.objectContaining({ action: 'recovery_journal_unclaimed', lane: 'future', records: 2 }),
    );
    journal.close();
  });

  it('logs the records it keeps at shutdown and those nothing takes', () => {
    const journal = new RecoveryJournal(path);
    journal.noteKept(0);
    journal.noteKept(2);
    journal.noteUnclaimed('send', 1);

    expect(actions(warn)).toEqual(['recovery_journal_kept']);
    expect(actions(error)).toEqual(['recovery_journal_unclaimed']);
    journal.close();
    journal.close();
  });

  it('preserves the on-disk journal and live state when the boot rewrite fails with ENOSPC', () => {
    const first = new RecoveryJournal(path);
    first.put('change', 'a', { n: 1 });
    first.put('dispatch', 'b', { n: 2 });
    first.close();

    writeSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });

    const loaded = new RecoveryJournal(path);
    expect(readFileSync(path, 'utf8').length).toBeGreaterThan(0);
    expect(loaded.has('change', 'a')).toBe(true);
    expect(loaded.has('dispatch', 'b')).toBe(true);
    expect(loaded.take('change')).toEqual([['a', { n: 1 }]]);
    expect(loaded.take('dispatch')).toEqual([['b', { n: 2 }]]);
    expect(actions(warn)).toContain('recovery_journal_load_rewrite_failed');
    expect(actions(error)).not.toContain('recovery_journal_write_failed');

    // Re-putting an unchanged restored record should hit the populated digest cache and skip writing.
    writeSync.mockClear();
    expect(loaded.put('change', 'a', { n: 1 })).toBe(true);
    expect(writeSync).not.toHaveBeenCalled();
    loaded.close();

    // A subsequent boot must still restore every record from the intact file.
    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([['a', { n: 1 }]]);
    expect(next.take('dispatch')).toEqual([['b', { n: 2 }]]);
    next.close();
  });

  it('preserves the on-disk journal when the boot rewrite fails with EACCES in a read-only directory', () => {
    const first = new RecoveryJournal(path);
    first.put('change', 'a', { n: 1 });
    first.put('copy', 'b', { n: 2 });
    first.close();

    const nestedDir = join(dir, 'nested');
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (isRoot) {
      openSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      });
    } else {
      fs.chmodSync(nestedDir, 0o500);
    }

    try {
      const loaded = new RecoveryJournal(path);
      expect(readFileSync(path, 'utf8').length).toBeGreaterThan(0);
      expect(loaded.has('change', 'a')).toBe(true);
      expect(loaded.has('copy', 'b')).toBe(true);
      expect(loaded.take('change')).toEqual([['a', { n: 1 }]]);
      expect(loaded.take('copy')).toEqual([['b', { n: 2 }]]);
      expect(actions(warn)).toContain('recovery_journal_load_rewrite_failed');
      expect(actions(error)).not.toContain('recovery_journal_write_failed');
      loaded.close();
    } finally {
      if (!isRoot) {
        fs.chmodSync(nestedDir, 0o700);
      }
    }

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([['a', { n: 1 }]]);
    expect(next.take('copy')).toEqual([['b', { n: 2 }]]);
    next.close();
  });

  it('prepends a newline on the next append after a failed boot rewrite over a torn last line', () => {
    const first = new RecoveryJournal(path);
    first.put('change', 'a', { n: 1 });
    first.close();
    fs.appendFileSync(path, '{"l":"change","k":"torn","v":{"n');

    writeSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });

    const loaded = new RecoveryJournal(path);
    expect(loaded.has('change', 'a')).toBe(true);
    expect(loaded.put('change', 'c', { n: 3 })).toBe(true);
    loaded.close();

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([
      ['a', { n: 1 }],
      ['c', { n: 3 }],
    ]);
    next.close();
  });

  it('preserves the on-disk journal and in-memory live state when compaction fails during put()', () => {
    const journal = new RecoveryJournal(path);
    let held: Record<string, unknown> = {};
    journal.snapshot('change', () => [['a', held]]);

    let tmpOpenAttempts = 0;
    openSync.mockImplementation((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (String(target).endsWith('.tmp')) {
        tmpOpenAttempts++;
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return real.openSync(target, flags, mode);
    });

    for (let i = 0; i < 300; i++) {
      held = { n: i, pad: 'x'.repeat(4096) };
      expect(journal.put('change', 'a', held)).toBe(true);
    }

    expect(tmpOpenAttempts).toBe(1);
    expect(statSync(path).size).toBeGreaterThan(1024 * 1024);
    expect(journal.has('change', 'a')).toBe(true);
    expect(actions(error)).toContain('recovery_journal_write_failed');

    // A subsequent small put() stays below the raised compaction watermark and appends cleanly.
    expect(journal.put('change', 'b', { n: 999 })).toBe(true);
    expect(tmpOpenAttempts).toBe(1);
    expect(journal.has('change', 'b')).toBe(true);
    journal.close();

    openSync.mockReset().mockImplementation(real.openSync);
    const restored = new RecoveryJournal(path);
    expect(restored.take('change')).toEqual([
      ['a', held],
      ['b', { n: 999 }],
    ]);
    restored.close();
  });

  it('does not truncate the preserved journal on subsequent put() after failed boot compaction', () => {
    mkdirSync(join(dir, 'nested'), { recursive: true });
    const pad = 'x'.repeat(4096);
    const deadLines = Array.from({ length: 300 }, (_, i) => JSON.stringify({ l: 'change', k: 'a', v: { n: i, pad } }));
    deadLines.push(JSON.stringify({ l: 'change', k: 'keep', v: { n: 1 } }));
    writeFileSync(path, `${deadLines.join('\n')}\n`);

    let tmpOpenAttempts = 0;
    openSync.mockImplementation((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (String(target).endsWith('.tmp')) {
        tmpOpenAttempts++;
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return real.openSync(target, flags, mode);
    });

    const loaded = new RecoveryJournal(path);
    expect(tmpOpenAttempts).toBe(1);
    expect(actions(warn)).toContain('recovery_journal_load_rewrite_failed');
    expect(loaded.has('change', 'a')).toBe(true);
    expect(loaded.has('change', 'keep')).toBe(true);
    const sizeBeforePut = statSync(path).size;
    expect(sizeBeforePut).toBeGreaterThan(1024 * 1024);

    // Appending after failed boot compaction must stay under the raised watermark and keep the file intact.
    expect(loaded.put('change', 'c', { n: 3 })).toBe(true);
    expect(tmpOpenAttempts).toBe(1);
    expect(statSync(path).size).toBeGreaterThan(sizeBeforePut);
    expect(loaded.has('change', 'a')).toBe(true);
    expect(loaded.has('change', 'keep')).toBe(true);
    expect(loaded.has('change', 'c')).toBe(true);
    loaded.close();

    openSync.mockReset().mockImplementation(real.openSync);
    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([
      ['a', { n: 299, pad }],
      ['keep', { n: 1 }],
      ['c', { n: 3 }],
    ]);
    next.close();
  });

  it('tightens a pre-existing .tmp file with mode 0o644 to 0o600 after snapshot rename', () => {
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ l: 'change', k: 'a', v: { n: 1 } })}\n`, { mode: 0o600 });
    const temp = `${path}.tmp`;
    writeFileSync(temp, 'stale temp');
    fs.chmodSync(temp, 0o644);
    expect(statSync(temp).mode & 0o777).toBe(0o644);

    const journal = new RecoveryJournal(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(temp)).toBe(false);
    expect(journal.take('change')).toEqual([['a', { n: 1 }]]);
    journal.close();
  });

  it('marks journal stale when emptying the last deleted record fails so a later put empties before appending', () => {
    const journal = new RecoveryJournal(path);
    expect(journal.put('change', 'a', { n: 1 })).toBe(true);

    // Deleting the last record attempts to empty the file; simulate a transient open error.
    openSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
    });
    journal.del('change', 'a');

    // While emptying still fails, put() refuses to append onto the stale file containing deleted record 'a'.
    openSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
    });
    expect(journal.put('change', 'b', { n: 2 })).toBe(false);

    // Once the filesystem recovers, put() empties the stale file first before writing 'b'.
    expect(journal.put('change', 'b', { n: 2 })).toBe(true);
    expect(lines()).toEqual([{ l: 'change', k: 'b', v: { n: 2 } }]);
    journal.close();

    // Restarting must only restore 'b' and never resurrect deleted record 'a'.
    const restored = new RecoveryJournal(path);
    expect(restored.take('change')).toEqual([['b', { n: 2 }]]);
    restored.close();
  });

  const shortWriteImpl =
    (limit: number) =>
    (fd: number, buf: Buffer | string, off?: number, len?: number): number => {
      if (typeof buf === 'string') {
        const slice = Buffer.from(buf, 'utf8').subarray(0, limit);
        return real.writeSync(fd, slice, 0, slice.length);
      }
      return real.writeSync(fd, buf, off ?? 0, Math.min(len ?? buf.length, limit));
    };

  it('finishes a short write across multiple writeSync calls', () => {
    const journal = new RecoveryJournal(path);
    expect(journal.put('change', 'a', { n: 1 })).toBe(true);

    writeSync.mockImplementationOnce(shortWriteImpl(5));
    expect(journal.put('change', 'b', { n: 1 })).toBe(true);
    expect(journal.put('change', 'c', { n: 1 })).toBe(true);
    journal.close();

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([
      ['a', { n: 1 }],
      ['b', { n: 1 }],
      ['c', { n: 1 }],
    ]);
    next.close();
  });

  it('finishes short writes with multibyte UTF-8 characters using byte offsets', () => {
    const journal = new RecoveryJournal(path);
    expect(journal.put('change', 'a', { n: 1 })).toBe(true);

    const utf8Value = { msg: '日本語🎉🚀テスト' };
    const line = `${JSON.stringify({ l: 'change', k: 'b', v: utf8Value })}\n`;
    expect(Buffer.byteLength(line, 'utf8')).toBeGreaterThan(line.length);

    writeSync.mockImplementation(shortWriteImpl(5));
    expect(journal.put('change', 'b', utf8Value)).toBe(true);
    const callsDuringPut = writeSync.mock.calls.length;
    expect(callsDuringPut).toBeGreaterThan(2);

    writeSync.mockImplementation(real.writeSync);
    expect(journal.put('change', 'c', { n: 3 })).toBe(true);
    journal.close();

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([
      ['a', { n: 1 }],
      ['b', utf8Value],
      ['c', { n: 3 }],
    ]);
    next.close();
  });

  it('empties the file when the remainder of a short write throws', () => {
    const journal = new RecoveryJournal(path);
    expect(journal.put('change', 'a', { n: 1 })).toBe(true);

    writeSync.mockImplementationOnce(shortWriteImpl(5)).mockImplementationOnce(() => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });

    expect(journal.put('change', 'b', { n: 1 })).toBe(false);
    expect(journal.has('change', 'a')).toBe(false);
    expect(journal.has('change', 'b')).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('');
    expect(actions(error)).toContain('recovery_journal_write_failed');

    expect(journal.put('change', 'c', { n: 1 })).toBe(true);
    journal.close();

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([['c', { n: 1 }]]);
    next.close();
  });

  it('treats a zero-byte write as a failure and empties the file', () => {
    const journal = new RecoveryJournal(path);
    expect(journal.put('change', 'a', { n: 1 })).toBe(true);

    writeSync.mockImplementationOnce(() => 0);

    expect(journal.put('change', 'b', { n: 1 })).toBe(false);
    expect(journal.has('change', 'a')).toBe(false);
    expect(journal.has('change', 'b')).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('');
    expect(actions(error)).toContain('recovery_journal_write_failed');

    expect(journal.put('change', 'c', { n: 1 })).toBe(true);
    journal.close();

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([['c', { n: 1 }]]);
    next.close();
  });

  it('finishes a short write during snapshot rewrite across multiple writeSync calls', () => {
    const first = new RecoveryJournal(path);
    expect(first.put('change', 'a', { n: 1 })).toBe(true);
    expect(first.put('change', 'b', { text: '東京🗼' })).toBe(true);
    first.close();

    writeSync.mockClear();
    writeSync.mockImplementation(shortWriteImpl(5));

    const loaded = new RecoveryJournal(path);
    expect(writeSync.mock.calls.length).toBeGreaterThan(1);
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(actions(warn)).not.toContain('recovery_journal_load_rewrite_failed');
    expect(loaded.take('change')).toEqual([
      ['a', { n: 1 }],
      ['b', { text: '東京🗼' }],
    ]);
    loaded.close();

    writeSync.mockImplementation(real.writeSync);
    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([
      ['a', { n: 1 }],
      ['b', { text: '東京🗼' }],
    ]);
    next.close();
  });

  it('preserves the existing journal and unlinks temp when a snapshot write accepts no bytes', () => {
    const first = new RecoveryJournal(path);
    expect(first.put('change', 'a', { n: 1 })).toBe(true);
    expect(first.put('dispatch', 'b', { n: 2 })).toBe(true);
    first.close();
    const before = readFileSync(path, 'utf8');

    writeSync.mockImplementationOnce(() => 0);

    const loaded = new RecoveryJournal(path);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(actions(warn)).toContain('recovery_journal_load_rewrite_failed');
    expect(loaded.take('change')).toEqual([['a', { n: 1 }]]);
    expect(loaded.take('dispatch')).toEqual([['b', { n: 2 }]]);
    loaded.close();

    const next = new RecoveryJournal(path);
    expect(next.take('change')).toEqual([['a', { n: 1 }]]);
    expect(next.take('dispatch')).toEqual([['b', { n: 2 }]]);
    next.close();
  });
});
