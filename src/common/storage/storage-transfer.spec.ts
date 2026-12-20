import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { PassThrough, Readable } from 'stream';
import * as tar from 'tar-stream';
import { createGzip, gzipSync } from 'zlib';

import {
  createExportStream,
  DEFAULT_IMPORT_MAX_BYTES,
  DEFAULT_IMPORT_MAX_ENTRIES,
  DEFAULT_IMPORT_MAX_TOTAL_BYTES,
  EXPORT_TMP_DIR_PREFIX,
  ExportFileSource,
  IMPORT_TMP_DIR_PREFIX,
  importFromStream,
  sweepStaleImportTempDirs,
} from './storage-transfer';
import { waitUntil } from '../../../test/helpers/wait-until';

const FILE_BYTES = 256 * 1024;
const files = Array.from({ length: 12 }, (_, i) => `media/file-${String.fromCharCode(97 + i)}.bin`);

const makeLogger = () => ({ warn: jest.fn(), error: jest.fn(), log: jest.fn(), debug: jest.fn() });

// Random bytes do not compress, so gzip cannot hide a file inside a few kilobytes of stream buffer.
const contents = new Map<string, Buffer>();
const contentFor = (name: string): Buffer => {
  if (!contents.has(name)) contents.set(name, randomBytes(FILE_BYTES));
  return contents.get(name)!;
};

/** An openFile that counts the file streams open at once and the files ever opened. */
function trackingOpener(failing: Record<string, 'gone' | 'bucket' | 'open' | 'read'> = {}, withSize = true) {
  const stats = { opened: 0, open: 0, maxOpen: 0 };
  const openFile = (name: string): Promise<ExportFileSource> => {
    if (failing[name] === 'gone')
      return Promise.reject(Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' }));
    if (failing[name] === 'bucket')
      return Promise.reject(
        Object.assign(new Error('The specified bucket does not exist'), {
          name: 'NoSuchBucket',
          $metadata: { httpStatusCode: 404 },
        }),
      );
    if (failing[name] === 'open') return Promise.reject(new Error(`SlowDown: ${name}`));
    const data = contentFor(name);
    stats.opened++;
    stats.open++;
    stats.maxOpen = Math.max(stats.maxOpen, stats.open);
    let offset = 0;
    const stream = new Readable({
      highWaterMark: 16 * 1024,
      read() {
        if (failing[name] === 'read' && offset > 0) {
          this.destroy(new Error(`read failed: ${name}`));
          return;
        }
        const chunk = data.subarray(offset, offset + 16 * 1024);
        offset += chunk.length;
        this.push(chunk.length ? chunk : null);
      },
    });
    stream.once('close', () => stats.open--);
    return Promise.resolve({ stream, size: withSize ? data.length : undefined });
  };
  return { stats, openFile };
}

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function importAll(output: PassThrough, logger: object): Promise<Map<string, Buffer>> {
  const imported = new Map<string, Buffer>();
  await importFromStream(
    output,
    (name, data) => {
      imported.set(name, data);
      return Promise.resolve();
    },
    logger as never,
  );
  return imported;
}

describe('createExportStream streams one file at a time', () => {
  it('returns before reading the store and opens no further files while nothing consumes the output', async () => {
    const { stats, openFile } = trackingOpener();
    const output = await createExportStream(() => Promise.resolve(files), openFile, makeLogger() as never);

    await settle(100);
    // Stream buffers absorb a file or so; every file past that waits for a reader.
    expect(stats.opened).toBeLessThanOrEqual(2);
    output.destroy();
  });

  it('holds one file stream open at a time, skips a file deleted since the listing, and round-trips the rest', async () => {
    const { stats, openFile } = trackingOpener({ 'media/file-c.bin': 'gone' });
    const logger = makeLogger();
    const output = await createExportStream(() => Promise.resolve(files), openFile, logger as never);

    const imported = await importAll(output, logger);

    expect(stats.maxOpen).toBe(1);
    expect(stats.open).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith('Failed to export file: media/file-c.bin', expect.anything());
    expect([...imported.keys()].sort()).toEqual(files.filter(f => f !== 'media/file-c.bin'));
    for (const [name, data] of imported) expect(data.equals(contentFor(name))).toBe(true);
  });

  it('fails the output when a listed file cannot be opened for any other reason', async () => {
    const { stats, openFile } = trackingOpener({ 'media/file-c.bin': 'open' });
    const output = await createExportStream(() => Promise.resolve(files), openFile, makeLogger() as never);

    const error = await new Promise<Error>(resolve => {
      output.on('error', resolve);
      output.resume();
    });
    await settle(20);

    expect(error.message).toBe('SlowDown: media/file-c.bin');
    expect(stats.opened).toBe(2);
  });

  it('fails the output when the bucket itself is gone, not only one object', async () => {
    const { stats, openFile } = trackingOpener({ 'media/file-c.bin': 'bucket' });
    const logger = makeLogger();
    const output = await createExportStream(() => Promise.resolve(files), openFile, logger as never);

    const error = await new Promise<Error>(resolve => {
      output.on('error', resolve);
      output.resume();
    });
    await settle(20);

    expect(error.name).toBe('NoSuchBucket');
    expect(stats.opened).toBe(2);
    expect(logger.warn).not.toHaveBeenCalledWith('Failed to export file: media/file-c.bin', expect.anything());
  });

  it('still exports a file whose size the backend did not report', async () => {
    const { openFile } = trackingOpener({}, false);
    const logger = makeLogger();
    const output = await createExportStream(() => Promise.resolve(files.slice(0, 2)), openFile, logger as never);

    const imported = await importAll(output, logger);

    expect(imported.get(files[1])?.equals(contentFor(files[1]))).toBe(true);
  });

  // A key is an opaque name. A backslash, a doubled slash or a leading `word:` belongs to it, and an archive that
  // rewrites any of them restores the file under a different key.
  it.each([true, false])(
    'writes every key under exactly the name it is stored by (size reported: %s)',
    async withSize => {
      const names = [
        'media/back\\slash.bin',
        'media/dir//double.bin',
        '628123:4@s.whatsapp.net/c.jpg',
        'status:x/y.bin',
      ];
      const { openFile } = trackingOpener({}, withSize);
      const logger = makeLogger();
      const output = await createExportStream(() => Promise.resolve(names), openFile, logger as never);

      const imported = await importAll(output, logger);

      expect([...imported.keys()]).toEqual(names);
      expect(imported.get(names[0])?.equals(contentFor(names[0]))).toBe(true);
    },
  );

  it('fails the output with a read error part-way through a file and stops opening files', async () => {
    const { stats, openFile } = trackingOpener({ 'media/file-b.bin': 'read' });
    const output = await createExportStream(() => Promise.resolve(files), openFile, makeLogger() as never);

    const error = await new Promise<Error>(resolve => {
      output.on('error', resolve);
      output.resume();
    });
    await settle(20);

    expect(error.message).toBe('read failed: media/file-b.bin');
    expect(stats.opened).toBe(2);
    expect(stats.open).toBe(0);
  });

  it('stops and releases the open file when the consumer destroys the output', async () => {
    const { stats, openFile } = trackingOpener();
    const output = await createExportStream(() => Promise.resolve(files), openFile, makeLogger() as never);
    await settle(50);
    const openedBefore = stats.opened;

    output.destroy();
    await settle(50);

    expect(stats.open).toBe(0);
    expect(stats.opened).toBe(openedBefore);
  });
});

describe('createExportStream releases the archive streams', () => {
  // The tar and gzip streams hold whatever the consumer had not read yet, and zlib a native handle. Destroying
  // the output has to release them at once, not leave them to the garbage collector. Nothing else fails when it
  // does not: the export stops opening files either way, so only the two streams themselves can show it.
  it('destroys the tar and gzip streams when the consumer destroys the output mid-entry', async () => {
    const realZlib = jest.requireActual<typeof import('zlib')>('zlib');
    const realCreateGzip = realZlib.createGzip;
    const readOnlyExport = { configurable: true, enumerable: true, writable: false };
    const gzips: Array<{ destroyed: boolean }> = [];
    // createGzip is a read-only export. jest.spyOn cannot wrap it, and the failed attempt makes the suite fail
    // when the mocks are restored, so the export is replaced by hand for the length of the test.
    Object.defineProperty(realZlib, 'createGzip', {
      ...readOnlyExport,
      value: (...args: Parameters<typeof realCreateGzip>) => {
        const gzip = realCreateGzip(...args);
        gzips.push(gzip);
        return gzip;
      },
    });
    const pack = jest.spyOn(jest.requireActual<typeof tar>('tar-stream'), 'pack');
    try {
      let reading = false;
      // An entry that never ends, so the export is parked inside it when the consumer goes away.
      const stuck = new Readable({
        read() {
          reading = true;
        },
      });
      const output = await createExportStream(
        () => Promise.resolve(['media/stuck.bin']),
        () => Promise.resolve({ stream: stuck, size: FILE_BYTES }),
        makeLogger() as never,
      );
      await waitUntil(() => reading);
      expect(reading).toBe(true);
      expect(pack).toHaveBeenCalledTimes(1);
      expect(gzips).toHaveLength(1);
      const tarPack = pack.mock.results[0].value as { destroyed: boolean };
      const gzip = gzips[0];
      expect(tarPack.destroyed).toBe(false);
      expect(gzip.destroyed).toBe(false);

      output.destroy();
      // Destroying a stream finishes on a later tick; a missing teardown shows here as a stream still open.
      await waitUntil(() => tarPack.destroyed && gzip.destroyed);

      expect(tarPack.destroyed).toBe(true);
      expect(gzip.destroyed).toBe(true);
    } finally {
      pack.mockRestore();
      Object.defineProperty(realZlib, 'createGzip', { ...readOnlyExport, value: realCreateGzip });
    }
  }, 60_000);
});

describe('importFromStream reports refused writes', () => {
  it('counts every entry putFile rejects as failed, and none as imported', async () => {
    const { openFile } = trackingOpener();
    const names = files.slice(0, 3);
    const output = await createExportStream(() => Promise.resolve(names), openFile, makeLogger() as never);

    const result = await importFromStream(
      output,
      () => Promise.reject(new Error('AccessDenied')),
      makeLogger() as never,
    );

    expect(result).toEqual({ imported: 0, failed: names.length });
  });

  // putStream gets a read stream of the entry's temp file, deleted once the upload settles. One that refuses the entry
  // before reading it leaves that stream's open racing the delete, and an ENOENT from it had no listener.
  it('counts an entry putStream refuses before reading, though the stream opens the file after its delete', async () => {
    const realFs = jest.requireActual<typeof import('fs')>('fs');
    const open = realFs.open as unknown as (...args: unknown[]) => void;
    let openSettled: Promise<void> | undefined;
    let openError: NodeJS.ErrnoException | null | undefined;
    const openSpy = jest.spyOn(realFs, 'open').mockImplementation((file: fs.PathLike, ...rest: unknown[]) => {
      if (!String(file).includes('owa-tar-imp-') || rest[0] !== 'r') return open(file, ...rest);
      const callback = rest.pop() as (err: NodeJS.ErrnoException | null, fd?: number) => void;
      // The order a lagging threadpool thread gives: the delete lands before the open.
      openSettled = waitUntil(() => !realFs.existsSync(String(file))).then(
        () =>
          new Promise<void>(resolve =>
            open(file, ...rest, (err: NodeJS.ErrnoException | null, fd?: number) => {
              openError = err;
              callback(err, fd);
              resolve();
            }),
          ),
      );
    });
    const pack = tar.pack();
    pack.entry({ name: 'refused.bin' }, Buffer.from('payload'));
    pack.finalize();

    try {
      const result = await importFromStream(pack.pipe(createGzip()), () => Promise.resolve(), makeLogger() as never, {
        putStream: () => Promise.reject(new Error('Refusing to store an unsafe storage key: refused.bin')),
      });
      expect(openSettled).toBeDefined();
      await openSettled;
      await new Promise(resolve => setImmediate(resolve));

      expect(openError?.code).toBe('ENOENT');
      expect(result).toEqual({ imported: 0, failed: 1 });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('closes the archive when it cannot make its temp directory', async () => {
    const realFs = jest.requireActual<typeof import('fs')>('fs');
    const mkdtempSpy = jest.spyOn(realFs, 'mkdtempSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, mkdtemp'), { code: 'ENOSPC' });
    });
    const input = new PassThrough();

    try {
      await expect(importFromStream(input, () => Promise.resolve(), makeLogger() as never)).rejects.toThrow('ENOSPC');
    } finally {
      mkdtempSpy.mockRestore();
    }

    expect(input.destroyed).toBe(true);
  });

  // A file stream still opening reports its failed open once it is closed, as an 'error' event nothing listened for,
  // which ended the process: here the import could neither make its temp directory nor read its archive.
  it('keeps the failed open of an archive it closed for want of a temp directory from ending the process', async () => {
    const realFs = jest.requireActual<typeof import('fs')>('fs');
    const mkdtempSpy = jest.spyOn(realFs, 'mkdtempSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, mkdtemp'), { code: 'ENOSPC' });
    });
    const input = fs.createReadStream(path.join(__dirname, `missing-${randomBytes(6).toString('hex')}`, 'a.tar.gz'));
    const closed = new Promise<void>(resolve => input.once('close', () => resolve()));

    try {
      await expect(importFromStream(input, () => Promise.resolve(), makeLogger() as never)).rejects.toThrow('ENOSPC');
    } finally {
      mkdtempSpy.mockRestore();
    }

    await closed;
  });
});

describe('importFromStream writes regular files only', () => {
  it('skips directory and link entries and drops a leading ./ from the key', async () => {
    const pack = tar.pack();
    pack.entry({ name: './', type: 'directory' });
    pack.entry({ name: './status/', type: 'directory' });
    pack.entry({ name: './status/link.jpg', type: 'symlink', linkname: 'a.jpg' });
    pack.entry({ name: './status/hard.jpg', type: 'link', linkname: './status/a.jpg' });
    pack.entry({ name: './status/a.jpg' }, Buffer.from('jpeg!!'));
    pack.finalize();
    const written = new Map<string, Buffer>();

    const result = await importFromStream(
      pack.pipe(createGzip()),
      (name, data) => {
        written.set(name, data);
        return Promise.resolve();
      },
      makeLogger() as never,
    );

    expect([...written.keys()]).toEqual(['status/a.jpg']);
    expect(written.get('status/a.jpg')?.toString()).toBe('jpeg!!');
    expect(result).toEqual({ imported: 1, failed: 0 });
  });

  it('enforces per-entry and total byte caps while draining non-regular symlink entries with a crafted payload', async () => {
    const buildCraftedSymlinkTarGz = async (entries: Array<{ name: string; bytes: number }>): Promise<Buffer> => {
      const pack = tar.pack();
      for (const e of entries) {
        pack.entry({ name: e.name }, Buffer.alloc(e.bytes, 0x61));
      }
      pack.finalize();
      const rawTar = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        pack
          .on('data', (c: Buffer) => chunks.push(c))
          .on('end', () => resolve(Buffer.concat(chunks)))
          .on('error', reject);
      });
      // Patch every tar entry header's typeflag (byte 156) from '0' (file) to '2' (symlink) and
      // recompute its octal header checksum (bytes 148..155) so tar-stream streams the crafted body.
      let offset = 0;
      for (const e of entries) {
        rawTar[offset + 156] = '2'.charCodeAt(0);
        rawTar.fill(0x20, offset + 148, offset + 156);
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += rawTar[offset + i];
        rawTar.write(`${sum.toString(8).padStart(6, '0')}\0 `, offset + 148, 8, 'ascii');
        const bodyBlocks = Math.ceil(e.bytes / 512) * 512;
        offset += 512 + bodyBlocks;
      }
      return gzipSync(rawTar);
    };

    const prevEntry = process.env.STORAGE_IMPORT_MAX_BYTES;
    const prevTotal = process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES;
    try {
      process.env.STORAGE_IMPORT_MAX_BYTES = '32';
      process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES = '1024';
      const overEntry = await buildCraftedSymlinkTarGz([{ name: 'bomb-link', bytes: 64 }]);
      const putFile = jest.fn().mockResolvedValue(undefined);
      await expect(importFromStream(Readable.from([overEntry]), putFile, makeLogger() as never)).rejects.toThrow(
        /32-byte per-entry cap \(STORAGE_IMPORT_MAX_BYTES\)/,
      );
      expect(putFile).not.toHaveBeenCalled();

      process.env.STORAGE_IMPORT_MAX_BYTES = '100';
      process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES = '100';
      const overTotal = await buildCraftedSymlinkTarGz([
        { name: 'sym-1', bytes: 64 },
        { name: 'sym-2', bytes: 64 },
      ]);
      await expect(importFromStream(Readable.from([overTotal]), putFile, makeLogger() as never)).rejects.toThrow(
        /100-byte total cap \(STORAGE_IMPORT_MAX_TOTAL_BYTES\)/,
      );
      expect(putFile).not.toHaveBeenCalled();
    } finally {
      if (prevEntry === undefined) delete process.env.STORAGE_IMPORT_MAX_BYTES;
      else process.env.STORAGE_IMPORT_MAX_BYTES = prevEntry;
      if (prevTotal === undefined) delete process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES;
      else process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES = prevTotal;
    }
  });
});

describe('importFromStream reports partial counts on an abort', () => {
  it('carries the entries already written on an entry-cap rejection', async () => {
    const prev = process.env.STORAGE_IMPORT_MAX_ENTRIES;
    process.env.STORAGE_IMPORT_MAX_ENTRIES = '2';
    const pack = tar.pack();
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) pack.entry({ name }, Buffer.from(name));
    pack.finalize();
    const written: string[] = [];
    try {
      const rejection = await importFromStream(
        pack.pipe(createGzip()),
        name => {
          written.push(name);
          return Promise.resolve();
        },
        makeLogger() as never,
      ).catch((err: unknown) => err);

      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toMatch(/2-entry limit \(STORAGE_IMPORT_MAX_ENTRIES\)/);
      expect(rejection).toMatchObject({ imported: 2, failed: 0 });
      expect(written).toEqual(['a.jpg', 'b.jpg']);
    } finally {
      if (prev === undefined) delete process.env.STORAGE_IMPORT_MAX_ENTRIES;
      else process.env.STORAGE_IMPORT_MAX_ENTRIES = prev;
    }
  });
});

describe('importFromStream caps the total bytes one import extracts', () => {
  const withTotalCap = async <T>(cap: string, run: () => Promise<T>): Promise<T> => {
    const prev = process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES;
    process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES = cap;
    try {
      return await run();
    } finally {
      if (prev === undefined) delete process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES;
      else process.env.STORAGE_IMPORT_MAX_TOTAL_BYTES = prev;
    }
  };
  const importEntries = (written: Map<string, Buffer>, sizes: number[]) => {
    const pack = tar.pack();
    sizes.forEach((size, i) => pack.entry({ name: `e${i}.bin` }, Buffer.alloc(size, 0x61)));
    pack.finalize();
    return importFromStream(
      pack.pipe(createGzip()),
      (name, data) => {
        written.set(name, data);
        return Promise.resolve();
      },
      makeLogger() as never,
    );
  };
  const bytesIn = (written: Map<string, Buffer>): number => [...written.values()].reduce((n, b) => n + b.length, 0);

  it('aborts when entries that each fit the per-entry cap add up past the total cap', async () => {
    const written = new Map<string, Buffer>();
    const rejection = await withTotalCap('10000', () => importEntries(written, [4000, 4000, 4000, 4000])).catch(
      (err: unknown) => err,
    );

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/10000-byte total cap \(STORAGE_IMPORT_MAX_TOTAL_BYTES\)/);
    expect(rejection).toMatchObject({ imported: 2, failed: 0 });
    expect([...written.keys()]).toEqual(['e0.bin', 'e1.bin']);
    expect(bytesIn(written)).toBeLessThanOrEqual(10000);
  });

  it('imports an archive whose total is exactly the cap', async () => {
    const written = new Map<string, Buffer>();
    const result = await withTotalCap('8000', () => importEntries(written, [4000, 4000]));

    expect(result).toEqual({ imported: 2, failed: 0 });
    expect(bytesIn(written)).toBe(8000);
  });

  it('warns at export time when the archive holds more bytes than the import accepts', async () => {
    const exportWith = async (cap: string) => {
      const logger = makeLogger();
      await withTotalCap(cap, async () => {
        const { openFile } = trackingOpener();
        const output = await createExportStream(() => Promise.resolve(files.slice(0, 3)), openFile, logger as never);
        await new Promise<void>(resolve => output.on('end', resolve).resume());
      });
      return logger.warn;
    };

    expect(await exportWith(String(3 * FILE_BYTES))).not.toHaveBeenCalled();
    expect(await exportWith(String(3 * FILE_BYTES - 1))).toHaveBeenCalledWith(
      expect.stringContaining('Raise STORAGE_IMPORT_MAX_TOTAL_BYTES'),
    );
  });
});

describe('createExportStream and the per-entry import cap', () => {
  it('warns at export time when one file is larger than the import accepts', async () => {
    const exportWith = async (cap: string) => {
      const logger = makeLogger();
      const prev = process.env.STORAGE_IMPORT_MAX_BYTES;
      process.env.STORAGE_IMPORT_MAX_BYTES = cap;
      try {
        const { openFile } = trackingOpener();
        const output = await createExportStream(() => Promise.resolve(files.slice(0, 3)), openFile, logger as never);
        await new Promise<void>(resolve => output.on('end', resolve).resume());
      } finally {
        if (prev === undefined) delete process.env.STORAGE_IMPORT_MAX_BYTES;
        else process.env.STORAGE_IMPORT_MAX_BYTES = prev;
      }
      return logger.warn;
    };

    expect(await exportWith(String(FILE_BYTES))).not.toHaveBeenCalled();
    const warn = await exportWith(String(FILE_BYTES - 1));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Raise STORAGE_IMPORT_MAX_BYTES'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`(${FILE_BYTES} bytes)`));
  });
});

describe('the per-entry import cap boundary', () => {
  const importOne = async (cap: string, size: number) => {
    const prev = process.env.STORAGE_IMPORT_MAX_BYTES;
    process.env.STORAGE_IMPORT_MAX_BYTES = cap;
    const pack = tar.pack();
    pack.entry({ name: 'only.bin' }, Buffer.alloc(size, 0x61));
    pack.finalize();
    try {
      return await importFromStream(pack.pipe(createGzip()), () => Promise.resolve(), makeLogger() as never).catch(
        (err: unknown) => err,
      );
    } finally {
      if (prev === undefined) delete process.env.STORAGE_IMPORT_MAX_BYTES;
      else process.env.STORAGE_IMPORT_MAX_BYTES = prev;
    }
  };

  it('imports an entry of exactly the cap and aborts on one byte more', async () => {
    expect(await importOne('10', 10)).toEqual({ imported: 1, failed: 0 });
    const over = await importOne('10', 11);
    expect(over).toBeInstanceOf(Error);
    expect((over as Error).message).toMatch(/10-byte per-entry cap \(STORAGE_IMPORT_MAX_BYTES\)/);
  });
});

describe('createExportStream and the entry-count limit this deployment lowered', () => {
  it('warns above the lower limit, though the shipped default would not', async () => {
    const prev = process.env.STORAGE_IMPORT_MAX_ENTRIES;
    process.env.STORAGE_IMPORT_MAX_ENTRIES = '2';
    const logger = makeLogger();
    try {
      const { openFile } = trackingOpener();
      const output = await createExportStream(() => Promise.resolve(files.slice(0, 3)), openFile, logger as never);
      await new Promise<void>(resolve => output.on('end', resolve).resume());
    } finally {
      if (prev === undefined) delete process.env.STORAGE_IMPORT_MAX_ENTRIES;
      else process.env.STORAGE_IMPORT_MAX_ENTRIES = prev;
    }
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('above the import limit of 2'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Raise STORAGE_IMPORT_MAX_ENTRIES'));
  });
});

// A backend that does not report a length (ExportFileSource.size is optional) still exports a file the
// destination may refuse, so the warning is worked out from the bytes actually read.
describe('createExportStream warns about import limits for files of unreported size', () => {
  const exportWithLimits = async (limits: Record<string, string>, sizes: number[]) => {
    const previous = Object.fromEntries(Object.keys(limits).map(key => [key, process.env[key]]));
    Object.assign(process.env, limits);
    const logger = makeLogger();
    try {
      const names = sizes.map((_, index) => `media/unknown-${index}.bin`);
      const output = await createExportStream(
        () => Promise.resolve(names),
        name => Promise.resolve({ stream: Readable.from([Buffer.alloc(sizes[names.indexOf(name)], 0x61)]) }),
        logger as never,
      );
      await new Promise<void>(resolve => output.on('end', resolve).resume());
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    return logger;
  };

  it('warns when one file is above the per-entry limit', async () => {
    const logger = await exportWithLimits({ STORAGE_IMPORT_MAX_BYTES: '5' }, [6]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Raise STORAGE_IMPORT_MAX_BYTES'));
  });

  it('warns when the files together are above the total limit', async () => {
    const logger = await exportWithLimits({ STORAGE_IMPORT_MAX_TOTAL_BYTES: '5' }, [3, 3]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Raise STORAGE_IMPORT_MAX_TOTAL_BYTES'));
  });

  it('stays quiet at exactly the limits', async () => {
    const logger = await exportWithLimits(
      { STORAGE_IMPORT_MAX_BYTES: '3', STORAGE_IMPORT_MAX_TOTAL_BYTES: '6' },
      [3, 3],
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

// docs/14, .env.example and the upgrade notes state these figures, and an operator sizes an import
// against them: a drifted default changes what an import is allowed to extract without a word.
describe('storage import caps', () => {
  it('ship at the documented defaults', () => {
    expect(DEFAULT_IMPORT_MAX_BYTES).toBe(209_715_200);
    expect(DEFAULT_IMPORT_MAX_ENTRIES).toBe(100_000);
    expect(DEFAULT_IMPORT_MAX_TOTAL_BYTES).toBe(10_737_418_240);
  });
});

describe('streaming tar transfer avoids large heap buffering', () => {
  it('spills unsized export streams cleanly and streams tar entries during import via putStream without Buffer.concat of whole payloads', async () => {
    const payload = randomBytes(512 * 1024);
    const largeConcatSizes: number[] = [];
    const realConcat = Buffer.concat.bind(Buffer);
    const concatSpy = jest
      .spyOn(Buffer, 'concat')
      .mockImplementation((list: readonly Uint8Array[], totalLength?: number) => {
        const out = realConcat(list, totalLength);
        if (out.length >= 256 * 1024) largeConcatSizes.push(out.length);
        return out;
      });

    try {
      const openUnsized = (): Promise<ExportFileSource> =>
        Promise.resolve({
          size: undefined,
          stream: Readable.from(
            Array.from({ length: payload.length / 4096 }, (_, i) => payload.subarray(i * 4096, (i + 1) * 4096)),
          ),
        });

      const exported = await createExportStream(
        () => Promise.resolve(['media/unsized.bin']),
        openUnsized,
        makeLogger() as never,
      );

      const streamed = new Map<string, { bytes: Buffer; reportedSize: number }>();
      const putStream = async (filePath: string, stream: Readable, sizeBytes: number) => {
        const chunks: Buffer[] = [];
        for await (const c of stream as AsyncIterable<Buffer | Uint8Array | string>) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        streamed.set(filePath, { bytes: realConcat(chunks), reportedSize: sizeBytes });
      };

      const res = await importFromStream(
        exported,
        () => Promise.reject(new Error('should prefer streaming putStream over buffering putFile')),
        makeLogger() as never,
        { putStream },
      );

      expect(res).toEqual({ imported: 1, failed: 0 });
      expect(largeConcatSizes).toEqual([]);
      expect(streamed.get('media/unsized.bin')?.reportedSize).toBe(payload.length);
      expect(streamed.get('media/unsized.bin')?.bytes.equals(payload)).toBe(true);
    } finally {
      concatSpy.mockRestore();
    }
  });

  it('destroys output and cleans up spill files when an unsized export stream fails or output closes early', async () => {
    const logger = makeLogger();
    const failing = await createExportStream(
      () => Promise.resolve(['media/fail.bin']),
      () =>
        Promise.resolve({
          size: undefined,
          stream: new Readable({
            read() {
              this.destroy(new Error('unsized read boom'));
            },
          }),
        }),
      logger as never,
    );
    await expect(
      new Promise<void>((resolve, reject) => {
        failing.on('error', reject);
        failing.on('end', resolve);
        failing.resume();
      }),
    ).rejects.toThrow('unsized read boom');
    expect(logger.error).toHaveBeenCalledWith('Export failed reading file: media/fail.bin', 'Error: unsized read boom');

    const slowSrc = new PassThrough();
    const closedEarly = await createExportStream(
      () => Promise.resolve(['media/slow.bin']),
      () => Promise.resolve({ size: undefined, stream: slowSrc }),
      logger as never,
    );
    await new Promise(resolve => setTimeout(resolve, 15));
    closedEarly.destroy();
    slowSrc.end(Buffer.alloc(32, 0x42));
    await new Promise(resolve => setTimeout(resolve, 25));

    // putStream error counts against failed imports without aborting the archive.
    const validTarGz = await createExportStream(
      () => Promise.resolve(['media/ok.bin']),
      () => Promise.resolve({ size: 4, stream: Readable.from([Buffer.from('abcd')]) }),
      logger as never,
    );
    const failedRes = await importFromStream(validTarGz, () => Promise.resolve(), logger as never, {
      putStream: () => Promise.reject(new Error('stream upload failed')),
    });
    expect(failedRes).toEqual({ imported: 0, failed: 1 });

    // Corrupt tar bytes inside valid gzip surface through extract.on('error').
    await expect(
      importFromStream(Readable.from([gzipSync(Buffer.alloc(1024, 0x78))]), () => Promise.resolve(), logger as never),
    ).rejects.toThrow();
  });

  it('destroys output cleanly without rm(undefined) if mkdtemp rejects for an unsized export entry', async () => {
    const logger = makeLogger();
    const mkdtempErr = Object.assign(new Error('ENOSPC: tmp full'), { code: 'ENOSPC' });
    const mkdtempSpy = jest.spyOn(fs.promises, 'mkdtemp').mockRejectedValueOnce(mkdtempErr);
    const rmSpy = jest.spyOn(fs.promises, 'rm');

    try {
      const output = await createExportStream(
        () => Promise.resolve(['media/unsized.bin']),
        () => Promise.resolve({ size: undefined, stream: Readable.from([Buffer.from('hello')]) }),
        logger as never,
      );
      await expect(
        new Promise<void>((resolve, reject) => {
          output.on('error', reject);
          output.on('end', resolve);
          output.resume();
        }),
      ).rejects.toThrow('ENOSPC: tmp full');
      expect(rmSpy).not.toHaveBeenCalled();
    } finally {
      mkdtempSpy.mockRestore();
      rmSpy.mockRestore();
    }
  });

  it('keeps temp files alive for in-flight putStream until upload settles and removes tmpDir afterward on mid-import abort', async () => {
    const logger = makeLogger();
    let createdTmpDir = '';

    const pack = tar.pack();
    pack.entry({ name: 'first.bin' }, Buffer.from('first-payload'));
    pack.entry({ name: 'second.bin' }, Buffer.from('second-payload'));
    pack.finalize();
    const archiveBytes = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      pack
        .pipe(createGzip())
        .on('data', (c: Buffer) => chunks.push(c))
        .on('end', () => resolve(Buffer.concat(chunks)))
        .on('error', reject);
    });

    const input = new PassThrough();
    let releaseUpload!: () => void;
    let uploadStarted!: () => void;
    const uploadStartedP = new Promise<void>(resolve => (uploadStarted = resolve));
    const readChunks: Buffer[] = [];

    const importP = importFromStream(input, () => Promise.resolve(), logger as never, {
      putStream: async (_key, stream) => {
        const entryPath = String((stream as unknown as { path?: string }).path ?? '');
        createdTmpDir = path.dirname(entryPath);
        uploadStarted();
        await new Promise<void>(resolve => (releaseUpload = resolve));
        for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
          readChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      },
    });

    // Feed enough bytes to deliver first.bin while leaving gzip incomplete, then fail input mid-import.
    input.write(archiveBytes.subarray(0, archiveBytes.length - 4));
    await uploadStartedP;

    input.destroy(new Error('mid-import network drop'));
    await expect(importP).rejects.toThrow('mid-import network drop');

    // In-flight putStream must still be able to read its temp file without ENOENT from premature rm -rf.
    expect(createdTmpDir).not.toBe('');
    expect(fs.existsSync(createdTmpDir)).toBe(true);
    releaseUpload();
    await waitUntil(() => !fs.existsSync(createdTmpDir));
    expect(Buffer.concat(readChunks).toString()).toBe('first-payload');
  });

  it('rejects unsafe tar entry keys before spilling temp files while still enforcing size caps', async () => {
    const logger = makeLogger();
    const realFs = jest.requireActual<typeof import('fs')>('fs');
    const writeStreamSpy = jest.spyOn(realFs, 'createWriteStream');
    const pack = tar.pack();
    pack.entry({ name: '../evil.bin' }, Buffer.from('should-not-spill'));
    pack.entry({ name: 'a/./dot.bin' }, Buffer.from('dot-segment'));
    pack.entry({ name: '.fallback-sync-pending' }, Buffer.from('marker'));
    pack.entry({ name: '.fallback-sync-pending/' }, Buffer.from('marker-slash'));
    pack.entry({ name: '.fallback-sync-pending///' }, Buffer.from('marker-slashes'));
    pack.entry({ name: './.fallback-sync-pending/' }, Buffer.from('marker-dot-slash'));
    pack.entry({ name: '.FALLBACK-SYNC-PENDING' }, Buffer.from('marker-upper'));
    pack.entry({ name: '.openwa-tmp-root123' }, Buffer.from('temp-root'));
    pack.entry({ name: 'media/.openwa-tmp-nested456' }, Buffer.from('temp-nested'));
    pack.entry({ name: 'media/.OPENWA-TMP-UPPER789' }, Buffer.from('temp-upper'));
    pack.entry({ name: 'media/.openwa-tmp-dir/child.bin' }, Buffer.from('temp-dir'));
    pack.entry({ name: 'safe/ok.bin' }, Buffer.from('ok'));
    pack.finalize();

    const imported = new Map<string, Buffer>();
    try {
      const result = await importFromStream(
        pack.pipe(createGzip()),
        (name, data) => {
          imported.set(name, data);
          return Promise.resolve();
        },
        logger as never,
      );
      expect(result).toEqual({ imported: 1, failed: 11 });
      expect([...imported.keys()]).toEqual(['safe/ok.bin']);
      // Only the single safe entry created a temp spill file.
      expect(writeStreamSpy).toHaveBeenCalledTimes(1);
    } finally {
      writeStreamSpy.mockRestore();
    }

    const prev = process.env.STORAGE_IMPORT_MAX_BYTES;
    process.env.STORAGE_IMPORT_MAX_BYTES = '8';
    try {
      const bombPack = tar.pack();
      bombPack.entry({ name: '../bomb.bin' }, Buffer.alloc(64, 0x61));
      bombPack.finalize();
      await expect(
        importFromStream(bombPack.pipe(createGzip()), () => Promise.resolve(), logger as never),
      ).rejects.toThrow(/8-byte per-entry cap/);
    } finally {
      if (prev === undefined) delete process.env.STORAGE_IMPORT_MAX_BYTES;
      else process.env.STORAGE_IMPORT_MAX_BYTES = prev;
    }
  });

  it('sweeps stale import temp directories while leaving recent and unrelated directories intact', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-sweep-root-'));
    try {
      const stale = path.join(tmpRoot, `${IMPORT_TMP_DIR_PREFIX}stale`);
      const recent = path.join(tmpRoot, `${IMPORT_TMP_DIR_PREFIX}recent`);
      const other = path.join(tmpRoot, 'unrelated-dir');
      fs.mkdirSync(stale);
      fs.mkdirSync(recent);
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(stale, 'entry-1'), 'old');
      const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
      fs.utimesSync(stale, oldTime, oldTime);
      fs.utimesSync(other, oldTime, oldTime);

      const removed = await sweepStaleImportTempDirs(tmpRoot, 24 * 60 * 60 * 1000);

      expect(removed).toBe(1);
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(recent)).toBe(true);
      expect(fs.existsSync(other)).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('skips symlink entries (including TOCTOU directory-to-symlink swaps) and ignores concurrent ENOENT without warning', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-sweep-edge-'));
    const tmpRoot = path.join(base, 'tmp');
    const outsideTarget = path.join(base, 'outside-target');
    const swappedTarget = path.join(base, 'swapped-target');
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.mkdirSync(swappedTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(swappedTarget, 'keep.txt'), 'keep');

    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(outsideTarget, oldTime, oldTime);
    fs.utimesSync(swappedTarget, oldTime, oldTime);

    const directLink = path.join(tmpRoot, `${IMPORT_TMP_DIR_PREFIX}symlink`);
    fs.symlinkSync(outsideTarget, directLink);

    const swappedDir = path.join(tmpRoot, `${IMPORT_TMP_DIR_PREFIX}swapped`);
    const vanishedDir = path.join(tmpRoot, `${IMPORT_TMP_DIR_PREFIX}vanished`);
    const staleDir = path.join(tmpRoot, `${IMPORT_TMP_DIR_PREFIX}real-stale`);
    fs.mkdirSync(swappedDir);
    fs.mkdirSync(vanishedDir);
    fs.mkdirSync(staleDir);
    fs.utimesSync(swappedDir, oldTime, oldTime);
    fs.utimesSync(vanishedDir, oldTime, oldTime);
    fs.utimesSync(staleDir, oldTime, oldTime);

    const logger = makeLogger();
    const realLstat = fs.promises.lstat.bind(fs.promises);
    const lstatSpy = jest.spyOn(fs.promises, 'lstat').mockImplementation(async target => {
      const targetStr = String(target);
      if (targetStr === swappedDir) {
        // Simulate a TOCTOU swap: directory replaced with a symlink to an old outside directory after readdir.
        fs.rmSync(swappedDir, { recursive: true, force: true });
        fs.symlinkSync(swappedTarget, swappedDir);
      } else if (targetStr === vanishedDir) {
        // Simulate concurrent cleanup removing the directory after readdir.
        fs.rmSync(vanishedDir, { recursive: true, force: true });
      }
      return realLstat(target);
    });

    try {
      const removed = await sweepStaleImportTempDirs(tmpRoot, 24 * 60 * 60 * 1000, logger as never);

      expect(removed).toBe(1);
      expect(fs.existsSync(staleDir)).toBe(false);
      expect(fs.lstatSync(directLink).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(swappedDir).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(outsideTarget, 'keep.txt'))).toBe(true);
      expect(fs.existsSync(path.join(swappedTarget, 'keep.txt'))).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      lstatSpy.mockRestore();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('importFromStream directory entries', () => {
  const buildTarHeader = (name: string, typeflag: string, size: number): Buffer => {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000755\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum field filled with spaces before computing checksum
    header.write(typeflag, 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return header;
  };

  it('skips a size-0 directory entry and imports subsequent regular files', async () => {
    const pack = tar.pack();
    pack.entry({ name: 'nested/', type: 'directory', size: 0 });
    pack.entry({ name: 'nested/ok.txt', type: 'file' }, Buffer.from('hello'));
    pack.finalize();

    const written = new Map<string, Buffer>();
    const result = await importFromStream(
      pack.pipe(createGzip()),
      (name, data) => {
        written.set(name, data);
        return Promise.resolve();
      },
      makeLogger() as never,
    );

    expect(result).toEqual({ imported: 1, failed: 0 });
    expect(written.get('nested/ok.txt')?.toString('utf8')).toBe('hello');
  });

  it('rejects a crafted directory entry with non-zero size cleanly without hanging', async () => {
    const dirHeader = buildTarHeader('bad-dir/', '5', 5);
    const payloadBlock = Buffer.alloc(512, 0);
    payloadBlock.write('hello', 0, 'utf8');
    const trailer = Buffer.alloc(1024, 0);
    const gzipped = gzipSync(Buffer.concat([dirHeader, payloadBlock, trailer]));

    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      importFromStream(Readable.from([gzipped]), () => Promise.resolve(), makeLogger() as never).then(
        result => ({ kind: 'resolved' as const, result }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'hung' }>(resolve => {
        timer = setTimeout(() => resolve({ kind: 'hung' }), 1_500);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind === 'rejected') {
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/directory entry "bad-dir\/" declares non-zero size \(5\)/);
    }
  });

  it('spills oversized streams into options.tmpRoot rather than os.tmpdir()', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-custom-tmproot-'));
    try {
      const files = ['nested/no-size.bin'];
      const stream = await createExportStream(
        () => Promise.resolve(files),
        () => Promise.resolve({ stream: Readable.from([Buffer.from('payload-without-size')]) }),
        makeLogger() as never,
        { tmpRoot },
      );

      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(Buffer.concat(chunks).length).toBeGreaterThan(0);
      expect(fs.existsSync(tmpRoot)).toBe(true);
      expect(fs.readdirSync(tmpRoot)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('exposes cleanupPromise on mid-import abort so callers can wait for staging removal after prompt rejection', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-imp-cleanup-'));
    try {
      const pack = tar.pack();
      pack.entry({ name: 'a.txt', type: 'file' }, Buffer.from('alpha'));
      pack.entry({ name: 'b.txt', type: 'file' }, Buffer.from('beta'));
      pack.finalize();
      const archive = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const gz = pack.pipe(createGzip());
        gz.on('data', (c: Buffer) => chunks.push(c));
        gz.on('end', () => resolve(Buffer.concat(chunks)));
        gz.on('error', reject);
      });

      const input = new PassThrough();
      let releaseUpload!: () => void;
      const uploadGate = new Promise<void>(resolve => {
        releaseUpload = resolve;
      });
      let errCaught: (Error & { cleanupPromise?: Promise<void> }) | undefined;
      const importing = importFromStream(input, () => Promise.resolve(), makeLogger() as never, {
        tmpRoot,
        putStream: async () => {
          input.destroy(new Error('mid-import abort'));
          await uploadGate;
        },
      }).catch(err => {
        errCaught = err as Error & { cleanupPromise?: Promise<void> };
      });
      input.write(archive);
      await new Promise(resolve => setTimeout(resolve, 20));
      // Rejection settles promptly even while putStream + tmpDir cleanup are still pending.
      await importing;
      expect(errCaught).toBeInstanceOf(Error);
      expect(errCaught?.cleanupPromise).toBeDefined();
      releaseUpload();
      await errCaught!.cleanupPromise;

      expect(fs.readdirSync(tmpRoot)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sweeps both stale import and export staging directories in sweepStaleImportTempDirs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-sweep-both-'));
    try {
      const impDir = fs.mkdtempSync(path.join(root, IMPORT_TMP_DIR_PREFIX));
      const expDir = fs.mkdtempSync(path.join(root, EXPORT_TMP_DIR_PREFIX));
      const freshImpDir = fs.mkdtempSync(path.join(root, IMPORT_TMP_DIR_PREFIX));
      const keepDir = fs.mkdtempSync(path.join(root, 'unrelated-'));
      const past = new Date(Date.now() - 10_000);
      fs.utimesSync(impDir, past, past);
      fs.utimesSync(expDir, past, past);
      fs.utimesSync(keepDir, past, past);
      const removed = await sweepStaleImportTempDirs(root, 1_000, makeLogger() as never);
      expect(removed).toBe(2);
      expect(fs.existsSync(impDir)).toBe(false);
      expect(fs.existsSync(expDir)).toBe(false);
      expect(fs.existsSync(freshImpDir)).toBe(true);
      expect(fs.existsSync(keepDir)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to os.tmpdir() when tmpRoot mkdir fails with EROFS or EACCES', async () => {
    const realFs = jest.requireActual<typeof import('fs')>('fs');
    const origMkdir = realFs.promises.mkdir.bind(realFs.promises);
    const mkdirSpy = jest.spyOn(realFs.promises, 'mkdir').mockImplementation(((
      target: fs.PathLike,
      options?: fs.MakeDirectoryOptions,
    ) => {
      if (String(target) === '/readonly-volume/tmp') {
        return Promise.reject(Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }));
      }
      return origMkdir(target, options);
    }) as typeof fs.promises.mkdir);
    try {
      const stream = await createExportStream(
        () => Promise.resolve(['nested/no-size.bin']),
        () => Promise.resolve({ stream: Readable.from([Buffer.from('payload')]) }),
        makeLogger() as never,
        { tmpRoot: '/readonly-volume/tmp' },
      );
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).length).toBeGreaterThan(0);
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it('falls back to os.tmpdir() when an existing tmpRoot is unwritable (mkdtemp EACCES) on both export and import', async () => {
    const roDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-ro-tmp-'));
    try {
      fs.chmodSync(roDir, 0o555);
      // Export unsized entry against pre-existing unwritable tmpRoot (mkdir succeeds silently, mkdtemp hits EACCES).
      const stream = await createExportStream(
        () => Promise.resolve(['nested/no-size.bin']),
        () => Promise.resolve({ stream: Readable.from([Buffer.from('payload-ro')]) }),
        makeLogger() as never,
        { tmpRoot: roDir },
      );
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      const archive = Buffer.concat(chunks);
      expect(archive.length).toBeGreaterThan(0);

      // Import the generated archive against the same pre-existing unwritable tmpRoot.
      const saved: Record<string, Buffer> = {};
      const result = await importFromStream(
        Readable.from([archive]),
        (key, data) => {
          saved[key] = data;
          return Promise.resolve();
        },
        makeLogger() as never,
        { tmpRoot: roDir },
      );
      expect(result.imported).toBe(1);
      expect(saved['nested/no-size.bin']?.toString()).toBe('payload-ro');
    } finally {
      fs.chmodSync(roDir, 0o700);
      fs.rmSync(roDir, { recursive: true, force: true });
    }
  });
});
