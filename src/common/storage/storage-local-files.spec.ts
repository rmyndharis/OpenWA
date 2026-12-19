import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import {
  deleteLocalFile,
  getLocalFile,
  isReservedFallbackMarkerKey,
  isReservedTempFileKey,
  iterateLocalFiles,
  LOCAL_TEMP_FILE_PREFIX,
  openLocalFile,
  putLocalFile,
  putLocalStream,
  StorageWalkRefusedError,
  sweepStaleLocalTempFiles,
  type LocalWalkOptions,
} from './storage-local-files';

describe('iterateLocalFiles', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-walk-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const write = (file: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'x');
  };

  const walk = async (prefix = '', options?: LocalWalkOptions): Promise<string[]> => {
    const files: string[] = [];
    for await (const file of iterateLocalFiles(root, prefix, options)) files.push(file);
    return files.sort();
  };

  /** A mode-000 directory is still readable by root, so the failure is injected for the one path. */
  const failReaddirAt = (suffix: string, code = 'EACCES'): Error => {
    const error = Object.assign(new Error(`${code}: cannot read ${suffix}`), { code });
    const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    jest
      .spyOn(fs.promises, 'readdir')
      .mockImplementation(((target: fs.PathLike, ...rest: unknown[]) =>
        String(target).endsWith(suffix) ? Promise.reject(error) : readdir(target, ...rest)) as never);
    return error;
  };

  const deepKey = [...Array<string>(20).fill('d'), 'deep.bin'].join('/');

  /** Walk and return what it threw. */
  const refusal = async (prefix = '', options?: LocalWalkOptions): Promise<StorageWalkRefusedError> => {
    const error = await walk(prefix, options).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StorageWalkRefusedError);
    return error as StorageWalkRefusedError;
  };

  it('lists every file with "/" separated keys', async () => {
    write('a.bin');
    write('x/y/b.bin');

    expect(await walk()).toEqual(['a.bin', 'x/y/b.bin']);
    expect(await walk('x/')).toEqual(['x/y/b.bin']);
  });

  it('filters keys by non-slash-terminated prefixes and skips the internal fallback sync marker', async () => {
    write('alpha.bin');
    write('chat-media/s1/a.jpg');
    write('chat-media/s1/b.jpg');
    write('chat-other/c.jpg');
    write('other/d.jpg');
    write('.fallback-sync-pending');

    expect(await walk()).toEqual([
      'alpha.bin',
      'chat-media/s1/a.jpg',
      'chat-media/s1/b.jpg',
      'chat-other/c.jpg',
      'other/d.jpg',
    ]);
    expect(await walk('chat-')).toEqual(['chat-media/s1/a.jpg', 'chat-media/s1/b.jpg', 'chat-other/c.jpg']);
    expect(await walk('chat-media/s1/a')).toEqual(['chat-media/s1/a.jpg']);
    expect(await walk('/abs')).toEqual([]);
    expect(await walk('../escape')).toEqual([]);
  });

  it('skips transient staged temp files during enumeration', async () => {
    write('media/kept.bin');
    write('media/.openwa-tmp-0123456789abcdef');

    expect(await walk()).toEqual(['media/kept.bin']);
  });

  describe('by default', () => {
    // The message reaches the API caller, so it names the path relative to the storage root and the cause, never the
    // host path. The error the host raised, with its path, stays on `cause` for the log.
    it.each(['EACCES', 'EPERM'])('refuses a directory it cannot read (%s), naming it and the cause', async code => {
      write('ok.bin');
      write('locked/hidden.bin');
      const error = failReaddirAt(path.join(root, 'locked'), code);

      const refused = await refusal();

      expect(refused.message).toBe(`Storage directory cannot be read: locked (${code})`);
      expect(refused.message).not.toContain(root);
      expect(refused.name).toBe('StorageWalkRefusedError');
      expect(refused.cause).toBe(error);
    });

    it('names the storage root as "." when the root itself cannot be read', async () => {
      failReaddirAt(root, 'EACCES');

      expect((await refusal()).message).toBe('Storage directory cannot be read: . (EACCES)');
    });

    it('lets any other failure through as it came, so it stays an internal error', async () => {
      write('broken/file.bin');
      const error = failReaddirAt(path.join(root, 'broken'), 'EIO');

      await expect(walk()).rejects.toBe(error);
    });

    // mkfs leaves a root-owned lost+found (mode 0700) at the top of a volume. A store that sits on a volume of
    // its own, read by an unprivileged user, would otherwise refuse every export and count for good.
    describe('for lost+found', () => {
      const lostAndFound = 'lost+found';

      it.each(['EACCES', 'EPERM'])('skips an unreadable %s at the storage root and says so', async code => {
        write('ok.bin');
        write(`${lostAndFound}/recovered.bin`);
        failReaddirAt(path.join(root, lostAndFound), code);
        const log = jest.fn();

        expect(await walk('', { logger: { log, warn: jest.fn() } })).toEqual(['ok.bin']);
        expect(log).toHaveBeenCalledWith(expect.stringContaining(lostAndFound));
      });

      it('walks one it can read like any other directory', async () => {
        write(`${lostAndFound}/recovered.bin`);

        expect(await walk()).toEqual([`${lostAndFound}/recovered.bin`]);
      });

      it('still fails on one that is not at the storage root', async () => {
        write(`nested/${lostAndFound}/recovered.bin`);
        failReaddirAt(path.join(root, 'nested', lostAndFound));

        expect((await refusal()).message).toBe(`Storage directory cannot be read: nested/${lostAndFound} (EACCES)`);
      });

      it('still fails on an error that is not a permission error', async () => {
        write(`${lostAndFound}/recovered.bin`);
        const error = failReaddirAt(path.join(root, lostAndFound), 'EIO');

        await expect(walk()).rejects.toBe(error);
      });
    });

    it('refuses a directory below the maximum depth, naming it', async () => {
      write(deepKey);

      const refused = await refusal();

      expect(refused.message).toMatch(/^Storage directory exceeds the maximum traversal depth: d(\/d){19}$/);
      expect(refused.message).not.toContain(root);
    });

    // A link is neither followed (it can loop, or leave the store) nor listed, so what it points at would be
    // missing from an export or a count without a word. Refusing is the only answer that cannot lose it.
    it.each([
      ['directory', 'linked'],
      ['file', 'alias.bin'],
    ])('refuses a symbolic link to a %s, naming it', async (kind, name) => {
      write('real/inside.bin');
      write('real.bin');
      fs.symlinkSync(path.join(root, kind === 'directory' ? 'real' : 'real.bin'), path.join(root, name));

      const refused = await refusal();

      expect(refused.message).toBe(`Storage path is a symbolic link and is not followed: ${name}`);
      expect(refused.message).not.toContain(root);
    });

    it('walks a prefix that is itself a symbolic link, since the walk starts from a path', async () => {
      write('elsewhere/s1/archived.bin');
      fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'chat-media'));

      expect(await walk('chat-media/')).toEqual(['chat-media/s1/archived.bin']);
    });

    it('treats a directory removed during the walk as empty', async () => {
      write('ok.bin');
      write('gone/file.bin');
      failReaddirAt(path.join(root, 'gone'), 'ENOENT');

      expect(await walk()).toEqual(['ok.bin']);
    });
  });

  describe('when asked to skip what it cannot read', () => {
    const lenient = (): { options: LocalWalkOptions; warn: jest.Mock } => {
      const warn = jest.fn();
      return { options: { skipUnreadable: true, logger: { log: jest.fn(), warn } }, warn };
    };

    it('skips an unreadable directory, names it, and still lists the rest', async () => {
      write('ok.bin');
      write('locked/hidden.bin');
      write('other/fine.bin');
      failReaddirAt(path.join(root, 'locked'));
      const { options, warn } = lenient();

      expect(await walk('', options)).toEqual(['ok.bin', 'other/fine.bin']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"locked"'));
      // The log keeps the host's own account of the failure, with its path; only the API message drops it.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(path.join(root, 'locked')));
    });

    it('skips a directory below the maximum depth and still lists the rest', async () => {
      write('ok.bin');
      write(deepKey);
      const { options, warn } = lenient();

      expect(await walk('', options)).toEqual(['ok.bin']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('maximum traversal depth'));
    });

    it('skips a symbolic link, names it, and still lists the rest', async () => {
      write('ok.bin');
      write('real/inside.bin');
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'linked'));
      const { options, warn } = lenient();

      expect(await walk('', options)).toEqual(['ok.bin', 'real/inside.bin']);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"linked".*symbolic link/));
    });

    it('skips without a logger too', async () => {
      write('ok.bin');
      write('locked/hidden.bin');
      failReaddirAt(path.join(root, 'locked'));

      expect(await walk('', { skipUnreadable: true })).toEqual(['ok.bin']);
    });
  });

  describe('symlink containment', () => {
    let outside: string;

    beforeEach(() => {
      outside = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-outside-'));
      fs.writeFileSync(path.join(outside, 'secret.bin'), 'top-secret');
    });

    afterEach(() => {
      fs.rmSync(outside, { recursive: true, force: true });
    });

    it('rejects a prefix symlink that escapes the storage root (even with skipUnreadable)', async () => {
      fs.symlinkSync(outside, path.join(root, 'escaped'));

      await expect(walk('escaped/')).rejects.toThrow(/outside storage root/);
      await expect(walk('escaped/', { skipUnreadable: true })).rejects.toThrow(/outside storage root/);
    });

    it('returns empty for a missing prefix without throwing', async () => {
      expect(await walk('does-not-exist/')).toEqual([]);
    });

    it('returns empty when a prefix traverses beneath an existing regular file (ENOTDIR)', async () => {
      write('not-a-dir');

      expect(await walk('not-a-dir/child')).toEqual([]);
      expect(await walk('not-a-dir/child/deep')).toEqual([]);
    });

    it('returns empty for a lexical traversal prefix and rethrows non-ENOENT prefix realpath errors', async () => {
      expect(await walk('../outside/')).toEqual([]);

      const eacces = Object.assign(new Error('EACCES: root blocked'), { code: 'EACCES' });
      jest.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(eacces);
      await expect(walk('sub/')).rejects.toBe(eacces);
    });
  });
});

describe('local storage file operations symlink containment', () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-local-contain-'));
    root = path.join(base, 'store');
    outside = path.join(base, 'outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.bin'), 'outside-bytes');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  describe('getLocalFile and openLocalFile', () => {
    it('rejects lexical path traversal outside the storage root', async () => {
      await expect(getLocalFile(root, '../outside/secret.bin')).rejects.toThrow(/outside storage root/);
      await expect(openLocalFile(root, '../outside/secret.bin')).rejects.toThrow(/outside storage root/);
    });

    it('rejects reading through a file or directory symlink that escapes the storage root', async () => {
      fs.symlinkSync(path.join(outside, 'secret.bin'), path.join(root, 'escape-file.bin'));
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));

      await expect(getLocalFile(root, 'escape-file.bin')).rejects.toThrow(/outside storage root/);
      await expect(getLocalFile(root, 'escape-dir/secret.bin')).rejects.toThrow(/outside storage root/);
      await expect(openLocalFile(root, 'escape-file.bin')).rejects.toThrow(/outside storage root/);
      await expect(openLocalFile(root, 'escape-dir/secret.bin')).rejects.toThrow(/outside storage root/);
    });

    it('preserves reading through an intra-root symlink and ENOENT on missing files', async () => {
      fs.mkdirSync(path.join(root, 'real'), { recursive: true });
      fs.writeFileSync(path.join(root, 'real', 'ok.bin'), 'inside-bytes');
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));

      expect((await getLocalFile(root, 'alias/ok.bin')).toString()).toBe('inside-bytes');
      const opened = await openLocalFile(root, 'alias/ok.bin');
      const chunks: Buffer[] = [];
      for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk as Uint8Array));
      expect(Buffer.concat(chunks).toString()).toBe('inside-bytes');
      expect(opened.size).toBe('inside-bytes'.length);

      await expect(getLocalFile(root, 'missing.bin')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(openLocalFile(root, 'missing.bin')).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('putLocalFile', () => {
    it('rejects writing through an escaping directory symlink without creating outside directories', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));

      await expect(putLocalFile(root, 'escape-dir/sub/pwn.bin', Buffer.from('bad'))).rejects.toThrow(
        /outside storage root/,
      );
      expect(fs.existsSync(path.join(outside, 'sub'))).toBe(false);
    });

    it('rejects writing to an escaping file symlink, a dangling symlink, or an intra-root file symlink', async () => {
      fs.symlinkSync(path.join(outside, 'secret.bin'), path.join(root, 'escape-file.bin'));
      fs.symlinkSync(path.join(outside, 'created-via-dangling.bin'), path.join(root, 'dangling.bin'));
      fs.writeFileSync(path.join(root, 'inside.bin'), 'keep');
      fs.symlinkSync(path.join(root, 'inside.bin'), path.join(root, 'intra-file-link.bin'));

      await expect(putLocalFile(root, 'escape-file.bin', Buffer.from('overwrite'))).rejects.toThrow(
        /outside storage root|symbolic link/,
      );
      await expect(putLocalFile(root, 'dangling.bin', Buffer.from('create'))).rejects.toThrow(
        /outside storage root|symbolic link/,
      );
      await expect(putLocalFile(root, 'intra-file-link.bin', Buffer.from('overwrite'))).rejects.toThrow(
        /symbolic link/,
      );

      expect(fs.readFileSync(path.join(outside, 'secret.bin'), 'utf8')).toBe('outside-bytes');
      expect(fs.existsSync(path.join(outside, 'created-via-dangling.bin'))).toBe(false);
      expect(fs.readFileSync(path.join(root, 'inside.bin'), 'utf8')).toBe('keep');
    });

    it('writes regular files into nested directories and through an intra-root directory symlink', async () => {
      fs.mkdirSync(path.join(root, 'real'), { recursive: true });
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));

      await putLocalFile(root, 'nested/dir/file.bin', Buffer.from('hello'));
      await putLocalFile(root, 'alias/sub/file.bin', Buffer.from('world'));

      expect(fs.readFileSync(path.join(root, 'nested/dir/file.bin'), 'utf8')).toBe('hello');
      expect(fs.readFileSync(path.join(root, 'real/sub/file.bin'), 'utf8')).toBe('world');
    });

    it('rejects lexical escapes, root targets, existing escaping parent symlinks, and dangling directory symlinks', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      fs.symlinkSync(path.join(outside, 'missing-dir'), path.join(root, 'dangling-dir'));

      await expect(putLocalFile(root, '../outside/pwn.bin', Buffer.from('bad'))).rejects.toThrow(
        /outside storage root/,
      );
      await expect(putLocalFile(root, '.', Buffer.from('bad'))).rejects.toThrow(/outside storage root/);
      await expect(putLocalFile(root, 'escape-dir/direct.bin', Buffer.from('bad'))).rejects.toThrow(
        /outside storage root/,
      );
      await expect(putLocalFile(root, 'dangling-dir/file.bin', Buffer.from('bad'))).rejects.toThrow(/symbolic link/);
      expect(fs.existsSync(path.join(outside, 'direct.bin'))).toBe(false);
    });

    it('creates a missing storage root for both top-level and nested writes and propagates non-ENOENT errors', async () => {
      const freshTopRoot = path.join(base, 'fresh-top');
      const freshNestedRoot = path.join(base, 'fresh-nested');

      await putLocalFile(freshTopRoot, 'top.bin', Buffer.from('top'));
      await putLocalFile(freshNestedRoot, 'a/b/nested.bin', Buffer.from('nested'));

      expect(fs.readFileSync(path.join(freshTopRoot, 'top.bin'), 'utf8')).toBe('top');
      expect(fs.readFileSync(path.join(freshNestedRoot, 'a/b/nested.bin'), 'utf8')).toBe('nested');

      const eio = Object.assign(new Error('EIO: disk failure'), { code: 'EIO' });
      jest.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(eio);
      await expect(putLocalFile(root, 'top.bin', Buffer.from('x'))).rejects.toBe(eio);

      jest.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(eio);
      await expect(putLocalFile(root, 'sub/nested.bin', Buffer.from('x'))).rejects.toBe(eio);

      const realRealpath = fs.promises.realpath.bind(fs.promises);
      jest
        .spyOn(fs.promises, 'realpath')
        .mockImplementationOnce(p => realRealpath(p))
        .mockRejectedValueOnce(eio);
      await expect(putLocalFile(root, 'sub/nested.bin', Buffer.from('x'))).rejects.toBe(eio);

      jest.spyOn(fs.promises, 'open').mockRejectedValueOnce(eio);
      await expect(putLocalFile(root, 'write-fail.bin', Buffer.from('x'))).rejects.toBe(eio);
    });

    it('preserves an existing file intact and cleans up partial temp files on write or rename failure', async () => {
      const target = path.join(root, 'existing.bin');
      fs.writeFileSync(target, 'original-content');

      const writeErr = Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      const realOpen = fs.promises.open.bind(fs.promises);
      let openedTmpPath = '';
      let closeSpy: jest.SpyInstance | undefined;
      jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (filePath, flags, mode) => {
        openedTmpPath = String(filePath);
        const handle = await realOpen(filePath, flags, mode);
        closeSpy = jest.spyOn(handle, 'close');
        jest.spyOn(handle, 'writeFile').mockRejectedValueOnce(writeErr);
        return handle;
      });
      await expect(putLocalFile(root, 'existing.bin', Buffer.from('replacement'))).rejects.toBe(writeErr);
      expect(openedTmpPath).not.toBe('');
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(openedTmpPath)).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('original-content');
      expect(fs.readdirSync(root)).toEqual(['existing.bin']);

      const renameErr = Object.assign(new Error('EIO: rename failed'), { code: 'EIO' });
      jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(renameErr);
      await expect(putLocalFile(root, 'existing.bin', Buffer.from('replacement'))).rejects.toBe(renameErr);
      expect(fs.readFileSync(target, 'utf8')).toBe('original-content');
      expect(fs.readdirSync(root)).toEqual(['existing.bin']);
    });

    it('replaces an existing file atomically across concurrent writes without leaving temp files', async () => {
      const payloadA = Buffer.alloc(64 * 1024, 'A');
      const payloadB = Buffer.alloc(64 * 1024, 'B');
      await putLocalFile(root, 'shared.bin', payloadA);

      await Promise.all([
        putLocalFile(root, 'shared.bin', payloadA),
        putLocalFile(root, 'shared.bin', payloadB),
        putLocalFile(root, 'shared.bin', payloadA),
        putLocalFile(root, 'shared.bin', payloadB),
      ]);

      const finalBytes = fs.readFileSync(path.join(root, 'shared.bin'));
      expect(finalBytes.equals(payloadA) || finalBytes.equals(payloadB)).toBe(true);
      expect(fs.readdirSync(root)).toEqual(['shared.bin']);
    });

    it('does not unlink a pre-existing temp file when O_EXCL fails with EEXIST', async () => {
      const realOpen = fs.promises.open.bind(fs.promises);
      let collidedTmpPath = '';
      jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (target, flags, mode) => {
        if (typeof target !== 'string') throw new Error('expected string temp path');
        collidedTmpPath = target;
        fs.writeFileSync(collidedTmpPath, 'other-writer-bytes');
        return realOpen(target, flags, mode);
      });
      const unlinkSpy = jest.spyOn(fs.promises, 'unlink');

      await expect(putLocalFile(root, 'target.bin', Buffer.from('new-bytes'))).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(collidedTmpPath).not.toBe('');
      expect(unlinkSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(collidedTmpPath, 'utf8')).toBe('other-writer-bytes');
      expect(fs.existsSync(path.join(root, 'target.bin'))).toBe(false);
    });
  });

  describe('putLocalStream', () => {
    it('rejects escaping directory symlinks before creating outside directories and destroys the stream', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      const stream = Readable.from([Buffer.from('bad')]);

      await expect(putLocalStream(root, 'escape-dir/sub/pwned.bin', stream)).rejects.toThrow(/outside storage root/);
      expect(fs.existsSync(path.join(outside, 'sub'))).toBe(false);
      expect(stream.destroyed).toBe(true);
    });

    it('rejects dangling directory symlinks, target symlinks, lexical escapes, and root targets while destroying stream', async () => {
      fs.symlinkSync(path.join(outside, 'missing-dir'), path.join(root, 'dangling-dir'));
      fs.symlinkSync(path.join(outside, 'secret.bin'), path.join(root, 'escape-file.bin'));
      fs.symlinkSync(path.join(outside, 'created-via-dangling.bin'), path.join(root, 'dangling.bin'));
      fs.writeFileSync(path.join(root, 'inside.bin'), 'keep');
      fs.symlinkSync(path.join(root, 'inside.bin'), path.join(root, 'intra-file-link.bin'));

      const s1 = Readable.from([Buffer.from('bad')]);
      await expect(putLocalStream(root, 'dangling-dir/file.bin', s1)).rejects.toThrow(/symbolic link/);
      expect(s1.destroyed).toBe(true);

      const s2 = Readable.from([Buffer.from('overwrite')]);
      await expect(putLocalStream(root, 'escape-file.bin', s2)).rejects.toThrow(/outside storage root|symbolic link/);
      expect(s2.destroyed).toBe(true);

      const s3 = Readable.from([Buffer.from('create')]);
      await expect(putLocalStream(root, 'dangling.bin', s3)).rejects.toThrow(/outside storage root|symbolic link/);
      expect(s3.destroyed).toBe(true);

      const s4 = Readable.from([Buffer.from('overwrite')]);
      await expect(putLocalStream(root, 'intra-file-link.bin', s4)).rejects.toThrow(/symbolic link/);
      expect(s4.destroyed).toBe(true);

      const s5 = Readable.from([Buffer.from('bad')]);
      await expect(putLocalStream(root, '../outside/pwn.bin', s5)).rejects.toThrow(/outside storage root/);
      expect(s5.destroyed).toBe(true);

      const s6 = Readable.from([Buffer.from('bad')]);
      await expect(putLocalStream(root, '.', s6)).rejects.toThrow(/outside storage root/);
      expect(s6.destroyed).toBe(true);

      expect(fs.readFileSync(path.join(outside, 'secret.bin'), 'utf8')).toBe('outside-bytes');
      expect(fs.existsSync(path.join(outside, 'created-via-dangling.bin'))).toBe(false);
      expect(fs.readFileSync(path.join(root, 'inside.bin'), 'utf8')).toBe('keep');
    });

    it('writes streams cleanly into private dirs and destroys stream on open or read errors', async () => {
      fs.mkdirSync(path.join(root, 'real'), { recursive: true });
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));

      await putLocalStream(root, 'nested/dir/stream.bin', Readable.from([Buffer.from('hello-')]));
      await putLocalStream(root, 'alias/sub/stream.bin', Readable.from([Buffer.from('world')]));

      expect(fs.readFileSync(path.join(root, 'nested/dir/stream.bin'), 'utf8')).toBe('hello-');
      expect(fs.readFileSync(path.join(root, 'real/sub/stream.bin'), 'utf8')).toBe('world');

      const openErr = Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
      jest.spyOn(fs.promises, 'open').mockRejectedValueOnce(openErr);
      const sOpenFail = Readable.from([Buffer.from('x')]);
      await expect(putLocalStream(root, 'open-fail.bin', sOpenFail)).rejects.toBe(openErr);
      expect(sOpenFail.destroyed).toBe(true);

      const sBoom = new Readable({
        read() {
          this.destroy(new Error('source read boom'));
        },
      });
      await expect(putLocalStream(root, 'read-fail.bin', sBoom)).rejects.toThrow('source read boom');
      expect(sBoom.destroyed).toBe(true);
    });

    it('preserves a pre-existing file intact and leaves no temp file when the stream fails mid-transfer', async () => {
      const target = path.join(root, 'keep-me.bin');
      fs.writeFileSync(target, 'intact-original-bytes');

      let chunks = 0;
      const failingStream = new Readable({
        read() {
          if (chunks++ === 0) {
            this.push(Buffer.from('partial-corrupt-prefix'));
          } else {
            this.destroy(new Error('mid-stream disconnect'));
          }
        },
      });

      await expect(putLocalStream(root, 'keep-me.bin', failingStream)).rejects.toThrow('mid-stream disconnect');
      expect(failingStream.destroyed).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('intact-original-bytes');
      expect(fs.readdirSync(root)).toEqual(['keep-me.bin']);
    });

    it('refuses and cleans up the temp file if targetPath becomes a symlink before rename', async () => {
      const target = path.join(root, 'race-link.bin');
      const outsideSecret = path.join(outside, 'secret.bin');

      let emitted = false;
      const stream = new Readable({
        read() {
          if (!emitted) {
            emitted = true;
            this.push(Buffer.from('staged-payload'));
            fs.symlinkSync(outsideSecret, target);
          } else {
            this.push(null);
          }
        },
      });

      await expect(putLocalStream(root, 'race-link.bin', stream)).rejects.toThrow(/symbolic link/);
      expect(fs.readFileSync(outsideSecret, 'utf8')).toBe('outside-bytes');
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(root)).toEqual(['race-link.bin']);
    });

    it('replaces an existing file atomically across concurrent stream overwrites and reads', async () => {
      const payloadA = Buffer.alloc(32 * 1024, 'X');
      const payloadB = Buffer.alloc(32 * 1024, 'Y');
      await putLocalFile(root, 'atomic.bin', payloadA);

      const chunked = (buf: Buffer): Readable =>
        Readable.from([buf.subarray(0, 8192), buf.subarray(8192, 16384), buf.subarray(16384)]);

      const reads: Array<Promise<Buffer>> = [];
      const writes = Promise.all([
        putLocalStream(root, 'atomic.bin', chunked(payloadB)),
        putLocalStream(root, 'atomic.bin', chunked(payloadA)),
        putLocalStream(root, 'atomic.bin', chunked(payloadB)),
      ]);
      for (let i = 0; i < 6; i++) {
        reads.push(getLocalFile(root, 'atomic.bin'));
      }

      await writes;
      const observed = await Promise.all(reads);
      for (const sample of observed) {
        expect(sample.equals(payloadA) || sample.equals(payloadB)).toBe(true);
      }
      const finalBytes = fs.readFileSync(path.join(root, 'atomic.bin'));
      expect(finalBytes.equals(payloadA) || finalBytes.equals(payloadB)).toBe(true);
      expect(fs.readdirSync(root)).toEqual(['atomic.bin']);
    });

    it('does not unlink a pre-existing temp file when O_EXCL open fails with EEXIST', async () => {
      const realOpen = fs.promises.open.bind(fs.promises);
      let collidedTmpPath = '';
      jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (target, flags, mode) => {
        collidedTmpPath = String(target);
        fs.writeFileSync(collidedTmpPath, 'in-flight-stream-bytes');
        return realOpen(target, flags, mode);
      });
      const unlinkSpy = jest.spyOn(fs.promises, 'unlink');
      const stream = Readable.from([Buffer.from('new-stream')]);

      await expect(putLocalStream(root, 'target.bin', stream)).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(collidedTmpPath).not.toBe('');
      expect(stream.destroyed).toBe(true);
      expect(unlinkSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(collidedTmpPath, 'utf8')).toBe('in-flight-stream-bytes');
      expect(fs.existsSync(path.join(root, 'target.bin'))).toBe(false);
    });
  });

  describe('deleteLocalFile', () => {
    it('rejects lexical traversal and root targets', async () => {
      await expect(deleteLocalFile(root, '../outside/secret.bin')).rejects.toThrow(/outside storage root/);
      await expect(deleteLocalFile(root, '.')).rejects.toThrow(/outside storage root/);
    });

    it('rejects deleting through an escaping directory symlink without touching the outside file', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));

      await expect(deleteLocalFile(root, 'escape-dir/secret.bin')).rejects.toThrow(/outside storage root/);
      await expect(deleteLocalFile(root, 'escape-dir/missing-sub/file.bin')).rejects.toThrow(/outside storage root/);
      expect(fs.existsSync(path.join(outside, 'secret.bin'))).toBe(true);
    });

    it('rejects deleting through a dangling directory symlink', async () => {
      fs.symlinkSync(path.join(outside, 'nonexistent-dir'), path.join(root, 'dangling-dir'));

      await expect(deleteLocalFile(root, 'dangling-dir/file.bin')).rejects.toThrow(/symbolic link/);
    });

    it('rejects deleting an escaping file symlink or dangling escaping symlink', async () => {
      fs.symlinkSync(path.join(outside, 'secret.bin'), path.join(root, 'escape-file.bin'));
      fs.symlinkSync(path.join(outside, 'missing.bin'), path.join(root, 'dangling-escape.bin'));

      await expect(deleteLocalFile(root, 'escape-file.bin')).rejects.toThrow(/outside storage root/);
      await expect(deleteLocalFile(root, 'dangling-escape.bin')).rejects.toThrow(/outside storage root/);
      expect(fs.lstatSync(path.join(root, 'escape-file.bin')).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(root, 'dangling-escape.bin')).isSymbolicLink()).toBe(true);
    });

    it('rejects deleting an escaping directory symlink even when filePath has a trailing slash', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      fs.mkdirSync(path.join(root, 'real-dir'), { recursive: true });
      fs.symlinkSync(path.join(root, 'real-dir'), path.join(root, 'intra-dir-link'));

      await expect(deleteLocalFile(root, 'escape-dir/')).rejects.toThrow(/outside storage root/);
      await expect(deleteLocalFile(root, 'intra-dir-link/')).rejects.toThrow(/symbolic link/);
      expect(fs.lstatSync(path.join(root, 'escape-dir')).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(root, 'intra-dir-link')).isSymbolicLink()).toBe(true);
    });

    it('rejects deleting a dangling symlink whose .. segment escapes through an intermediate symlink', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      fs.symlinkSync('escape-dir/../missing.bin', path.join(root, 'dangling-dotdot.bin'));

      await expect(deleteLocalFile(root, 'dangling-dotdot.bin')).rejects.toThrow(/outside storage root/);
      expect(fs.lstatSync(path.join(root, 'dangling-dotdot.bin')).isSymbolicLink()).toBe(true);
    });

    it('deletes regular files and intra-root symlinks and returns cleanly on ENOENT', async () => {
      fs.writeFileSync(path.join(root, 'regular.bin'), 'x');
      fs.writeFileSync(path.join(root, 'target.bin'), 'y');
      fs.symlinkSync(path.join(root, 'target.bin'), path.join(root, 'intra-link.bin'));

      await deleteLocalFile(root, 'regular.bin');
      await deleteLocalFile(root, 'intra-link.bin');
      await expect(deleteLocalFile(root, 'never-existed/file.bin')).resolves.toBeUndefined();
      await expect(deleteLocalFile(path.join(base, 'nonexistent-root'), 'file.bin')).resolves.toBeUndefined();
      await expect(deleteLocalFile(path.join(base, 'nonexistent-root'), 'nested/file.bin')).resolves.toBeUndefined();

      expect(fs.existsSync(path.join(root, 'regular.bin'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'intra-link.bin'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'target.bin'))).toBe(true);
    });

    it('handles nested dangling symlink chains, deep symlink loops, intra-root dangling links, and OS errors', async () => {
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      fs.symlinkSync('./escape-dir/missing-sub/missing.bin', path.join(root, 'dangling-dot-missing.bin'));
      fs.symlinkSync(path.join(outside, 'missing-dir'), path.join(root, 'dangling-hop-1'));
      fs.symlinkSync('dangling-hop-1/leaf.bin', path.join(root, 'dangling-hop-2'));

      await expect(deleteLocalFile(root, 'dangling-dot-missing.bin')).rejects.toThrow(/outside storage root/);
      await expect(deleteLocalFile(root, 'dangling-hop-2')).rejects.toThrow(/outside storage root/);

      fs.symlinkSync('./missing-inside.bin', path.join(root, 'intra-dangling.bin'));
      await deleteLocalFile(root, 'intra-dangling.bin');
      expect(() => fs.lstatSync(path.join(root, 'intra-dangling.bin'))).toThrow();

      // Build a dangling symlink chain deeper than MAX_SYMLINK_DEPTH (40) to trigger ELOOP in left-to-right resolution.
      fs.symlinkSync('./missing-tail', path.join(root, 'chain-0'));
      for (let i = 1; i <= 42; i++) {
        fs.symlinkSync(`chain-${i - 1}/x`, path.join(root, `chain-${i}`));
      }
      await expect(deleteLocalFile(root, 'chain-42')).rejects.toMatchObject({ code: 'ELOOP' });

      // Propagate non-ENOENT errors and tolerate an unlink ENOENT race.
      const eio = Object.assign(new Error('EIO: stat failure'), { code: 'EIO' });
      jest.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(eio);
      await expect(deleteLocalFile(root, 'regular.bin')).rejects.toBe(eio);

      jest.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(eio);
      await expect(deleteLocalFile(root, 'sub/nested.bin')).rejects.toBe(eio);

      const realRealpath = fs.promises.realpath.bind(fs.promises);
      jest
        .spyOn(fs.promises, 'realpath')
        .mockImplementationOnce(p => realRealpath(p))
        .mockRejectedValueOnce(eio);
      await expect(deleteLocalFile(root, 'sub/nested.bin')).rejects.toBe(eio);

      jest.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(eio);
      await expect(deleteLocalFile(root, 'regular.bin')).rejects.toBe(eio);

      fs.writeFileSync(path.join(root, 'race.bin'), 'x');
      jest
        .spyOn(fs.promises, 'unlink')
        .mockRejectedValueOnce(Object.assign(new Error('ENOENT: already gone'), { code: 'ENOENT' }));
      await expect(deleteLocalFile(root, 'race.bin')).resolves.toBeUndefined();

      jest.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(eio);
      await expect(deleteLocalFile(root, 'race.bin')).rejects.toBe(eio);
    });
  });
});

describe('isReservedFallbackMarkerKey', () => {
  it.each([
    '.fallback-sync-pending',
    '.fallback-sync-pending/',
    '.fallback-sync-pending///',
    './.fallback-sync-pending/',
    '.FALLBACK-SYNC-PENDING',
    '.Fallback-Sync-Pending\\',
    '.fallback-sync-pending/child.bin',
  ])('matches reserved fallback marker alias %j', key => {
    expect(isReservedFallbackMarkerKey(key)).toBe(true);
  });

  it.each(['media/ok.bin', 'sub/.fallback-sync-pending', '.fallback-sync-pending-extra', '', './'])(
    'does not match non-marker key %j',
    key => {
      expect(isReservedFallbackMarkerKey(key)).toBe(false);
    },
  );
});

describe('isReservedTempFileKey', () => {
  it.each([
    '.openwa-tmp-0123456789abcdef',
    'media/.openwa-tmp-0123456789abcdef',
    'media/.OPENWA-TMP-0123456789abcdef',
    '.OpenWA-Tmp-dir/child.bin',
    'a/.openwa-tmp-dir/b.bin',
    './.openwa-tmp-1234',
    'media\\.openwa-tmp-1234',
    '.openwa-tmp-',
  ])('matches reserved temp file key %j', key => {
    expect(isReservedTempFileKey(key)).toBe(true);
  });

  it.each(['media/ok.bin', 'media/file.openwa-tmp-123', '.openwa-tmp', 'sub/openwa-tmp-123', '', './'])(
    'does not match normal storage key %j',
    key => {
      expect(isReservedTempFileKey(key)).toBe(false);
    },
  );
});

describe('sweepStaleLocalTempFiles', () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-tmp-sweep-'));
    root = path.join(base, 'media');
    outside = path.join(base, 'outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('removes stale .openwa-tmp-* regular files recursively while keeping fresh, normal, and symlinked entries', async () => {
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const staleRoot = path.join(root, `${LOCAL_TEMP_FILE_PREFIX}stale-root`);
    const nestedDir = path.join(root, 'chat-media', 's1');
    fs.mkdirSync(nestedDir, { recursive: true });
    const staleNested = path.join(nestedDir, `${LOCAL_TEMP_FILE_PREFIX}stale-nested`);
    const staleUpper = path.join(nestedDir, '.OPENWA-TMP-STALE-UPPER');
    const freshNested = path.join(nestedDir, `${LOCAL_TEMP_FILE_PREFIX}fresh`);
    const normalOld = path.join(nestedDir, 'keep.bin');
    const markerOld = path.join(root, '.fallback-sync-pending');
    const outsideTarget = path.join(outside, `${LOCAL_TEMP_FILE_PREFIX}outside-target`);
    const linkedTempFile = path.join(root, `${LOCAL_TEMP_FILE_PREFIX}link-file`);
    const linkedDir = path.join(root, 'linked-outside');

    fs.writeFileSync(staleRoot, 'old');
    fs.writeFileSync(staleNested, 'old');
    fs.writeFileSync(staleUpper, 'old');
    fs.writeFileSync(freshNested, 'fresh');
    fs.writeFileSync(normalOld, 'keep');
    fs.writeFileSync(markerOld, '');
    fs.writeFileSync(outsideTarget, 'outside-keep');
    fs.symlinkSync(outsideTarget, linkedTempFile);
    fs.symlinkSync(outside, linkedDir);

    for (const file of [staleRoot, staleNested, staleUpper, normalOld, markerOld, outsideTarget]) {
      fs.utimesSync(file, oldTime, oldTime);
    }

    const log = jest.fn();
    const warn = jest.fn();
    const removed = await sweepStaleLocalTempFiles(root, 60 * 60 * 1000, { log, warn });

    expect(removed).toBe(3);
    expect(fs.existsSync(staleRoot)).toBe(false);
    expect(fs.existsSync(staleNested)).toBe(false);
    expect(fs.existsSync(staleUpper)).toBe(false);
    expect(fs.existsSync(freshNested)).toBe(true);
    expect(fs.existsSync(normalOld)).toBe(true);
    expect(fs.existsSync(markerOld)).toBe(true);
    expect(fs.lstatSync(linkedTempFile).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(linkedDir).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outsideTarget)).toBe(true);
    expect(log).toHaveBeenCalledWith('Swept 3 stale local storage temp file(s)');
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips TOCTOU file-to-symlink and dir-to-symlink swaps, missing roots, and unreadable subdirs', async () => {
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const outsideFile = path.join(outside, 'secret.bin');
    const outsideDirTmp = path.join(outside, `${LOCAL_TEMP_FILE_PREFIX}outside-dir-file`);
    fs.writeFileSync(outsideFile, 'secret');
    fs.writeFileSync(outsideDirTmp, 'outside-tmp');
    fs.utimesSync(outsideFile, oldTime, oldTime);
    fs.utimesSync(outsideDirTmp, oldTime, oldTime);

    const realRoot = fs.realpathSync(root);
    const swappedFile = path.join(realRoot, `${LOCAL_TEMP_FILE_PREFIX}swapped-file`);
    const swappedDir = path.join(realRoot, 'swapped-dir');
    const lockedDir = path.join(realRoot, 'locked-dir');
    const goodDir = path.join(realRoot, 'good-dir');
    fs.mkdirSync(swappedDir);
    fs.mkdirSync(lockedDir);
    fs.mkdirSync(goodDir);
    fs.writeFileSync(swappedFile, 'old');
    fs.utimesSync(swappedFile, oldTime, oldTime);
    const goodStale = path.join(goodDir, `${LOCAL_TEMP_FILE_PREFIX}good`);
    fs.writeFileSync(goodStale, 'old');
    fs.utimesSync(goodStale, oldTime, oldTime);

    const realLstat = fs.promises.lstat.bind(fs.promises);
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async target => {
      const targetStr = String(target);
      if (targetStr === swappedFile) {
        fs.rmSync(swappedFile, { force: true });
        fs.symlinkSync(outsideFile, swappedFile);
      } else if (targetStr === swappedDir) {
        fs.rmSync(swappedDir, { recursive: true, force: true });
        fs.symlinkSync(outside, swappedDir);
      }
      return realLstat(target);
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    jest
      .spyOn(fs.promises, 'readdir')
      .mockImplementation(((target: fs.PathLike, ...rest: unknown[]) =>
        String(target) === lockedDir
          ? Promise.reject(Object.assign(new Error('EACCES: locked'), { code: 'EACCES' }))
          : realReaddir(target, ...rest)) as never);

    const warn = jest.fn();
    const removed = await sweepStaleLocalTempFiles(root, 60 * 60 * 1000, { log: jest.fn(), warn });

    expect(removed).toBe(1);
    expect(fs.existsSync(goodStale)).toBe(false);
    expect(fs.lstatSync(swappedFile).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(swappedDir).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(fs.existsSync(outsideDirTmp)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    // Missing root resolves cleanly to 0 without throwing.
    await expect(sweepStaleLocalTempFiles(path.join(base, 'does-not-exist'))).resolves.toBe(0);
  });
});
