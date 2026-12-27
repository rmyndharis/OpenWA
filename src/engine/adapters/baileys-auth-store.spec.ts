import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BufferJSON } from '@whiskeysockets/baileys';
import {
  type BaileysAuthLib,
  DEFAULT_MESSAGE_SECRET_FLUSH_DEBOUNCE_MS,
  type MessageSecretStoreOptions,
  createScheduledMessageCache,
  drainAuthFolder,
  useAtomicMultiFileAuthState,
} from './baileys-auth-store';

describe('useAtomicMultiFileAuthState', () => {
  let dir: string;
  let lib: BaileysAuthLib;
  let initAuthCreds: jest.Mock;
  let fromObject: jest.Mock;
  let logger: { warn: jest.Mock; error: jest.Mock };

  const load = (options?: MessageSecretStoreOptions) => useAtomicMultiFileAuthState(dir, lib, logger, options);
  const write = (file: string, data: unknown) =>
    fs.writeFileSync(path.join(dir, file), JSON.stringify(data, BufferJSON.replacer));
  const leftovers = () => fs.readdirSync(dir).filter(f => f.endsWith('.tmp'));

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-auth-')), 'session');
    initAuthCreds = jest.fn(() => ({ fresh: true }));
    fromObject = jest.fn((o: object) => ({ revived: o }));
    lib = { initAuthCreds, BufferJSON, proto: { Message: { AppStateSyncKeyData: { fromObject } } } } as never;
    logger = { warn: jest.fn(), error: jest.fn() };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it('creates the folder and mints new creds on a first link', async () => {
    const { state } = await load();

    expect(state.creds).toEqual({ fresh: true });
    expect(initAuthCreds).toHaveBeenCalledTimes(1);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  describe('the phone and lid pairs an earlier version stored', () => {
    const reported: Record<string, string> = { '111': '628111', '222': '628222' };
    const phonesForLids = jest.fn((lids: string[]) =>
      Promise.resolve(Object.fromEntries(lids.map(lid => [lid, reported[lid] ?? null]))),
    );
    const open = () => useAtomicMultiFileAuthState(dir, lib, logger, undefined, phonesForLids);
    const pairFiles = () => fs.readdirSync(dir).filter(name => name.startsWith('lid-mapping-'));
    const pair = (phone: string, lid: string) => {
      write(`lid-mapping-${phone}.json`, lid);
      write(`lid-mapping-${lid}_reverse.json`, phone);
    };

    beforeEach(() => {
      phonesForLids.mockClear();
      fs.mkdirSync(dir, { recursive: true });
      write('creds.json', { me: { id: '628999@s.whatsapp.net' } });
    });

    it('keeps only those WhatsApp reported, once, and leaves every other key alone', async () => {
      pair('628111', '111');
      // 222 belongs to 628222: this phone was filed under it by mistake.
      pair('628333', '222');
      pair('628444', '444');
      write('session-444_1.0.json', { a: 1 });

      const { state } = await open();

      expect(pairFiles().sort()).toEqual(['lid-mapping-111_reverse.json', 'lid-mapping-628111.json']);
      expect(fs.existsSync(path.join(dir, 'session-444_1.0.json'))).toBe(true);

      await state.keys.set({ 'lid-mapping': { '628444': '444' } });
      await open();
      expect(pairFiles()).toContain('lid-mapping-628444.json');
      expect(phonesForLids).toHaveBeenCalledTimes(1);
    });

    it('checks them on the next connect when the table could not be read', async () => {
      pair('628444', '444');
      phonesForLids.mockRejectedValueOnce(new Error('database is locked'));

      await open();
      expect(pairFiles()).toHaveLength(2);

      await open();
      expect(pairFiles()).toEqual([]);
    });

    it('waits for a linked account, so a first pairing is not marked as checked', async () => {
      write('creds.json', { me: undefined });
      await open();
      write('creds.json', { me: { id: '628999@s.whatsapp.net' } });
      pair('628444', '444');

      await open();

      expect(pairFiles()).toEqual([]);
    });
  });

  it('refuses a folder path that is a file', async () => {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, 'x');

    await expect(load()).rejects.toThrow(/not a directory/);
  });

  it('saves creds atomically and loads them back with their Buffers', async () => {
    const first = await load();
    Object.assign(first.state.creds, { noiseKey: { private: Buffer.from([1, 2, 3]) } });
    await first.saveCreds();

    expect(leftovers()).toEqual([]);
    const second = await load();
    expect(initAuthCreds).toHaveBeenCalledTimes(1);
    expect(second.state.creds).toEqual({ fresh: true, noiseKey: { private: Buffer.from([1, 2, 3]) } });
  });

  it.each(['{"noiseKey":', '', 'null', '[]'])(
    'moves an unusable creds.json (%j) aside with its key files and starts a new link',
    async raw => {
      fs.mkdirSync(path.join(dir, 'corrupt-1'), { recursive: true });
      const files = { 'creds.json': raw, 'pre-key-1.json': '{"k":1}', 'session-x.0.json': '{"s":1}' };
      for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);

      const { state } = await load();

      expect(state.creds).toEqual({ fresh: true });
      const entries = fs.readdirSync(dir);
      const quarantined = entries.filter(f => f.startsWith('corrupt-') && f !== 'corrupt-1');
      expect(quarantined).toHaveLength(1);
      expect(entries.sort()).toEqual(['corrupt-1', quarantined[0]].sort());
      expect(fs.readdirSync(path.join(dir, 'corrupt-1'))).toEqual([]);
      for (const [name, body] of Object.entries(files)) {
        expect(fs.readFileSync(path.join(dir, quarantined[0], name), 'utf-8')).toBe(body);
      }
      expect(await state.keys.get('session', ['x.0'])).toEqual({ 'x.0': null });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(quarantined[0]));
    },
  );

  it('keeps an unparseable creds.json in place until every key file has moved', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const files = { 'creds.json': '{"noiseKey":', 'pre-key-1.json': '{"k":1}', 'session-x.0.json': '{"s":1}' };
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    // Both attempts land in the same millisecond, so the retry must not reuse the first attempt's folder name.
    const sameMs = () => jest.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
    sameMs();
    // Directory order is filesystem-defined; list creds.json first, as a hash-ordered directory may.
    const readdir = fs.promises.readdir.bind(fs.promises) as (p: string) => Promise<string[]>;
    jest
      .spyOn(fs.promises, 'readdir')
      .mockImplementationOnce((async (p: string) => [
        'creds.json',
        ...(await readdir(p)).filter(f => f !== 'creds.json'),
      ]) as never);
    const rename = fs.promises.rename.bind(fs.promises);
    jest
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (from, to) =>
        path.basename(String(from)) === 'session-x.0.json' ? Promise.reject(new Error('EBUSY')) : rename(from, to),
      );

    await expect(load()).rejects.toThrow('EBUSY');
    expect(fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8')).toBe(files['creds.json']);
    expect(initAuthCreds).not.toHaveBeenCalled();

    jest.restoreAllMocks();
    sameMs();
    const { state } = await load();
    expect(state.creds).toEqual({ fresh: true });
    expect(fs.readdirSync(dir).every(f => f.startsWith('corrupt-'))).toBe(true);
  });

  it('fails instead of relinking when creds.json exists but cannot be read', async () => {
    fs.mkdirSync(path.join(dir, 'creds.json'), { recursive: true });

    await expect(load()).rejects.toThrow();
    expect(initAuthCreds).not.toHaveBeenCalled();
  });

  it('keeps the previous creds.json and no temp file when the write fails', async () => {
    fs.mkdirSync(dir, { recursive: true });
    write('creds.json', { old: true });
    const { state, saveCreds } = await load();
    Object.assign(state.creds, { old: false });
    jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('ENOSPC'));

    await expect(saveCreds()).rejects.toThrow('ENOSPC');

    expect(JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8'))).toEqual({ old: true });
    expect(leftovers()).toEqual([]);
  });

  it('leaves the last state after concurrent saves', async () => {
    const { state, saveCreds } = await load();
    const saves: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      Object.assign(state.creds, { counter: i });
      saves.push(saveCreds());
    }
    await Promise.all(saves);

    expect(JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8'))).toEqual({ fresh: true, counter: 19 });
    expect(leftovers()).toEqual([]);
  });

  it('reads key files in the Baileys multi-file layout and writes them back the same way', async () => {
    fs.mkdirSync(dir, { recursive: true });
    // Baileys maps '/' to '__' and ':' to '-' in file names.
    write('session-123-4@s.whatsapp.net.json', Buffer.from('abc'));
    write('app-state-sync-key-AAA__B.json', { keyData: 'k' });
    const { state } = await load();

    const sessions = await state.keys.get('session', ['123:4@s.whatsapp.net', 'missing']);
    expect(sessions).toEqual({ '123:4@s.whatsapp.net': Buffer.from('abc'), missing: null });
    const syncKeys = await state.keys.get('app-state-sync-key', ['AAA/B']);
    expect(syncKeys['AAA/B']).toEqual({ revived: { keyData: 'k' } });
    expect(fromObject).toHaveBeenCalledWith({ keyData: 'k' });

    await state.keys.set({ 'pre-key': { '7': { public: Buffer.from([7]), private: Buffer.from([8]) } } });
    expect(fs.existsSync(path.join(dir, 'pre-key-7.json'))).toBe(true);
    expect(await state.keys.get('pre-key', ['7'])).toEqual({
      '7': { public: Buffer.from([7]), private: Buffer.from([8]) },
    });
    expect(leftovers()).toEqual([]);

    await state.keys.set({ session: { '123:4@s.whatsapp.net': null } });
    expect(fs.existsSync(path.join(dir, 'session-123-4@s.whatsapp.net.json'))).toBe(false);
  });

  it('maps a backslash in a key id like a slash', async () => {
    const { state } = await load();
    const id = 'g\\..\\..\\up::1';

    await state.keys.set({ 'sender-key': { [id]: Buffer.from('k') } });

    expect(fs.readdirSync(dir)).toContain('sender-key-g__..__..__up--1.json');
    expect(await state.keys.get('sender-key', [id])).toEqual({ [id]: Buffer.from('k') });
  });

  it('reads an unparseable key file as absent', async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pre-key-1.json'), '{');
    const { state } = await load();

    expect(await state.keys.get('pre-key', ['1'])).toEqual({ '1': null });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('close() drains in-flight writes and fences queued and subsequent writes so dead creds cannot resurrect after restart', async () => {
    const first = await load();
    Object.assign(first.state.creds, { stale: 1 });

    // Hold the first atomic rename so a second saveCreds queues behind it.
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseFirstRename!: () => void;
    let firstRenameReached!: () => void;
    const reached = new Promise<void>(resolve => {
      firstRenameReached = resolve;
    });
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
      firstRenameReached();
      await new Promise<void>(resolve => {
        releaseFirstRename = resolve;
      });
      return realRename(from, to);
    });

    const write1 = first.saveCreds();
    await reached;

    // Queue a second creds write behind write1, then call close() before write1 finishes.
    Object.assign(first.state.creds, { stale: 2 });
    const write2 = first.saveCreds();
    let closeSettled = false;
    const closing = first.close().then(() => {
      closeSettled = true;
    });

    // close() must wait for the already-in-flight write1 before resolving.
    await new Promise(resolve => setImmediate(resolve));
    expect(closeSettled).toBe(false);

    releaseFirstRename();
    await Promise.all([write1, write2, closing]);
    expect(closeSettled).toBe(true);
    // write2 was fenced and never invoked rename or created a second file.
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8'))).toEqual({ fresh: true, stale: 1 });
    expect(leftovers()).toEqual([]);

    // Wipe the auth folder and immediately restart a fresh session in the same folder.
    await fs.promises.rm(dir, { recursive: true, force: true });
    const restarted = await load();
    expect(restarted.state.creds).toEqual({ fresh: true });
    expect(initAuthCreds).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(dir, 'creds.json'))).toBe(false);

    // Late writes or key mutations from the closed instance must be no-ops and never touch the fresh folder.
    await first.saveCreds();
    await first.state.keys.set({ session: { '123@s.whatsapp.net': Buffer.from('stale') } });
    await first.state.keys.set({ session: { '123@s.whatsapp.net': null } });
    expect(fs.existsSync(path.join(dir, 'creds.json'))).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('drainAuthFolder waits only for in-flight operations under the target folder and not sibling prefixes', async () => {
    const siblingDir = `${dir}2`;
    try {
      const targetAuth = await load();
      const siblingAuth = await useAtomicMultiFileAuthState(siblingDir, lib, logger);

      const realRename = fs.promises.rename.bind(fs.promises);
      let releaseTarget!: () => void;
      let releaseSibling!: () => void;
      let targetReached!: () => void;
      let siblingReached!: () => void;
      const targetAtRename = new Promise<void>(resolve => {
        targetReached = resolve;
      });
      const siblingAtRename = new Promise<void>(resolve => {
        siblingReached = resolve;
      });

      jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        const dest = String(to);
        if (dest.startsWith(siblingDir)) {
          siblingReached();
          await new Promise<void>(resolve => {
            releaseSibling = resolve;
          });
        } else if (dest.startsWith(dir)) {
          targetReached();
          await new Promise<void>(resolve => {
            releaseTarget = resolve;
          });
        }
        return realRename(from, to);
      });

      const targetSave = targetAuth.saveCreds();
      const siblingSave = siblingAuth.saveCreds();
      await Promise.all([targetAtRename, siblingAtRename]);

      let drained = false;
      const draining = drainAuthFolder(dir).then(() => {
        drained = true;
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(drained).toBe(false);

      // Releasing only the target folder lets drainAuthFolder(dir) finish even while siblingDir is still busy.
      releaseTarget();
      await Promise.all([targetSave, draining]);
      expect(drained).toBe(true);

      releaseSibling();
      await siblingSave;
    } finally {
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('stores, reads, lists, and deletes message-secret keys and handles prefix collisions in listIds', async () => {
    const { state, close } = await load();
    const secretA = { secret: Buffer.from([1, 2, 3, 4]), ts: 1_700_000_000 };
    const secretB = { secret: Buffer.from([5, 6, 7, 8]), ts: 1_700_000_100 };

    await state.keys.set({
      'message-secret': { chatA_senderA_msg1: secretA, chatB_senderB_msg2: secretB },
      'sender-key': { '120363000-123@g.us::5511999.0': new Uint8Array([9]) },
      'sender-key-memory': { '120363000-123@g.us': { '5511999.0': true } },
      'app-state-sync-key': { 'ab/cd': { keyData: Buffer.from([7]) } },
      tctoken: { __index: { token: Buffer.from([1]) } },
    });
    // Leftover temp files must not be yielded by listIds.
    fs.writeFileSync(path.join(dir, 'message-secret-stale.json.tmp'), '{}');

    const collect = async <T>(gen: AsyncIterable<T>): Promise<T[]> => {
      const out: T[] = [];
      for await (const item of gen) out.push(item);
      return out;
    };

    expect((await collect(state.keys.listIds!('message-secret'))).sort()).toEqual([
      'chatA_senderA_msg1',
      'chatB_senderB_msg2',
    ]);
    expect(await collect(state.keys.listIds!('sender-key'))).toEqual(['120363000-123@g.us::5511999.0']);
    expect(await collect(state.keys.listIds!('sender-key-memory'))).toEqual(['120363000-123@g.us']);
    expect(await collect(state.keys.listIds!('app-state-sync-key'))).toEqual(['ab/cd']);
    expect(await collect(state.keys.listIds!('tctoken'))).toEqual(['__index']);

    const secrets = await state.keys.get('message-secret', ['chatA_senderA_msg1']);
    expect(secrets['chatA_senderA_msg1']).toEqual(secretA);

    const listedSyncKeys = await collect(state.keys.list!('app-state-sync-key'));
    expect(listedSyncKeys).toEqual([['ab/cd', { revived: { keyData: Buffer.from([7]) } }]]);

    await state.keys.set({ 'message-secret': { chatA_senderA_msg1: null } });
    expect(await collect(state.keys.listIds!('message-secret'))).toEqual(['chatB_senderB_msg2']);

    await close();
    expect(await collect(state.keys.listIds!('message-secret'))).toEqual([]);
  });

  it('stores message-secret entries in a single bounded file with LRU eviction and persists Buffers across reload', async () => {
    const first = await load({ maxEntries: 3, flushDebounceMs: 50 });
    const secret = (n: number) => ({ secret: Buffer.alloc(32, n), timestampS: 1_700_000_000 + n });

    await first.state.keys.set({ 'message-secret': { id1: secret(1), id2: secret(2), id3: secret(3) } });
    // Reading id1 refreshes its recency so id2 becomes the oldest entry.
    expect(await first.state.keys.get('message-secret', ['id1'])).toEqual({ id1: secret(1) });
    await first.state.keys.set({ 'message-secret': { id4: secret(4), id5: secret(5) } });
    await first.close();

    const files = fs.readdirSync(dir);
    expect(files.filter(f => f.startsWith('message-secret-'))).toEqual([]);
    expect(files).toContain('message-secrets.json');
    expect(leftovers()).toEqual([]);

    const second = await load({ maxEntries: 3 });
    expect(await second.state.keys.get('message-secret', ['id1', 'id2', 'id3', 'id4', 'id5'])).toEqual({
      id1: secret(1),
      id2: null,
      id3: null,
      id4: secret(4),
      id5: secret(5),
    });
    const listed: Array<readonly [string, unknown]> = [];
    for await (const entry of second.state.keys.list!('message-secret')) listed.push(entry);
    expect(listed.map(([id]) => id).sort()).toEqual(['id1', 'id4', 'id5']);
    await second.close();
  });

  it('drops expired message-secret entries by maxAgeMs and record expiresAtS', async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const { state, close } = await load({ maxAgeMs: 10_000, flushDebounceMs: 20 });

    const shortLived = { secret: Buffer.alloc(32, 1), expiresAtS: Math.floor(now / 1000) + 2 };
    const normal = { secret: Buffer.alloc(32, 2), timestampS: Math.floor(now / 1000) };
    await state.keys.set({ 'message-secret': { short: shortLived, normal } });

    now += 3_000;
    expect(await state.keys.get('message-secret', ['short', 'normal'])).toEqual({
      short: null,
      normal,
    });

    now += 8_000;
    const ids: string[] = [];
    for await (const id of state.keys.listIds!('message-secret')) ids.push(id);
    expect(ids).toEqual([]);
    expect(await state.keys.get('message-secret', ['normal'])).toEqual({ normal: null });
    await close();
  });

  it('migrates legacy message-secret-*.json files into the single store keeping newest up to cap and removes them', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const makeLegacy = (id: string, byte: number, ageMs: number) => {
      const file = path.join(dir, `message-secret-${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ secret: Buffer.alloc(32, byte) }, BufferJSON.replacer));
      const mtime = new Date(now - ageMs);
      fs.utimesSync(file, mtime, mtime);
    };
    makeLegacy('expired', 1, 40 * 24 * 60 * 60 * 1000);
    makeLegacy('old', 2, 5_000);
    makeLegacy('mid', 3, 3_000);
    makeLegacy('new', 4, 1_000);
    fs.writeFileSync(path.join(dir, 'message-secret-corrupt.json'), '{not-json');

    const { state, close } = await load({ maxEntries: 2, maxAgeMs: 30 * 24 * 60 * 60 * 1000 });

    const files = fs.readdirSync(dir);
    expect(files.filter(f => f.startsWith('message-secret-'))).toEqual([]);
    expect(files).toContain('message-secrets.json');
    expect(await state.keys.get('message-secret', ['expired', 'old', 'mid', 'new', 'corrupt'])).toEqual({
      expired: null,
      old: null,
      mid: { secret: Buffer.alloc(32, 3) },
      new: { secret: Buffer.alloc(32, 4) },
      corrupt: null,
    });
    expect(logger.warn).toHaveBeenCalled();
    await close();
  });

  it('coalesces rapid message-secret writes, flushes on drainAuthFolder/close, and blocks late writes after close', async () => {
    const renameSpy = jest.spyOn(fs.promises, 'rename');
    const first = await load({ flushDebounceMs: 200 });

    await first.state.keys.set({ 'message-secret': { a: { secret: Buffer.alloc(32, 1) } } });
    await first.state.keys.set({ 'message-secret': { b: { secret: Buffer.alloc(32, 2) } } });
    await first.state.keys.set({ 'message-secret': { c: { secret: Buffer.alloc(32, 3) } } });
    // Debounced writes have not flushed synchronously yet.
    expect(renameSpy).not.toHaveBeenCalled();

    // drainAuthFolder flushes pending debounced secrets in one atomic write.
    await drainAuthFolder(dir);
    expect(renameSpy).toHaveBeenCalledTimes(1);

    // Another buffered write before close() is flushed by close().
    await first.state.keys.set({ 'message-secret': { d: { secret: Buffer.alloc(32, 4) } } });
    await first.close();
    expect(renameSpy).toHaveBeenCalledTimes(2);

    // Wipe and restart: late writes on the closed instance must be blocked and never resurrect the file.
    await fs.promises.rm(dir, { recursive: true, force: true });
    const restarted = await load({ flushDebounceMs: 10 });
    await first.state.keys.set({ 'message-secret': { late: { secret: Buffer.alloc(32, 9) } } });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(false);
    expect(await restarted.state.keys.get('message-secret', ['late'])).toEqual({ late: null });
    await restarted.close();
  });

  it('quarantines message-secrets.json alongside corrupt creds.json', async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'creds.json'), '{bad');
    const body = JSON.stringify(
      { version: 1, entries: [['k1', { secret: Buffer.alloc(32, 7) }, Date.now()]] },
      BufferJSON.replacer,
    );
    fs.writeFileSync(path.join(dir, 'message-secrets.json'), body);

    const { state, close } = await load();

    const entries = fs.readdirSync(dir);
    const quarantined = entries.filter(f => f.startsWith('corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(entries).toEqual(quarantined);
    expect(fs.readFileSync(path.join(dir, quarantined[0], 'message-secrets.json'), 'utf-8')).toBe(body);
    expect(await state.keys.get('message-secret', ['k1'])).toEqual({ k1: null });
    await close();
  });

  it('preserves newer entries in message-secrets.json over stale legacy files and removes message-secrets.json when emptied', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const newer = { secret: Buffer.alloc(32, 9) };
    const stale = { secret: Buffer.alloc(32, 1) };
    fs.writeFileSync(
      path.join(dir, 'message-secrets.json'),
      JSON.stringify({ version: 1, entries: [['same', newer, now]] }, BufferJSON.replacer),
    );
    const legacyFile = path.join(dir, 'message-secret-same.json');
    fs.writeFileSync(legacyFile, JSON.stringify(stale, BufferJSON.replacer));
    const olderTime = new Date(now - 60_000);
    fs.utimesSync(legacyFile, olderTime, olderTime);

    const { state, close } = await load({ flushDebounceMs: 10 });
    expect(fs.existsSync(legacyFile)).toBe(false);
    expect(await state.keys.get('message-secret', ['same'])).toEqual({ same: newer });

    await state.keys.set({ 'message-secret': { same: null } });
    await close();
    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(false);
  });

  it('completes an already-queued message-secret flush if close() runs before its serialized callback starts', async () => {
    const first = await load({ flushDebounceMs: 500 });
    const secretA = { secret: Buffer.alloc(32, 1) };
    const secretB = { secret: Buffer.alloc(32, 2) };

    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseFirstRename!: () => void;
    let firstRenameReached!: () => void;
    const reached = new Promise<void>(resolve => {
      firstRenameReached = resolve;
    });
    jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
      firstRenameReached();
      await new Promise<void>(resolve => {
        releaseFirstRename = resolve;
      });
      return realRename(from, to);
    });

    // Trigger flush 1 via drainAuthFolder and pause while its rename is in flight.
    await first.state.keys.set({ 'message-secret': { a: secretA } });
    const flush1 = drainAuthFolder(dir);
    await reached;

    // Queue a second batch and commit its flush (via drainAuthFolder) while flush 1 still holds the file chain,
    // then call close() before flush 2's serialized callback begins executing.
    await first.state.keys.set({ 'message-secret': { b: secretB } });
    const flush2 = drainAuthFolder(dir);
    const closing = first.close();

    releaseFirstRename();
    await Promise.all([flush1, flush2, closing]);

    const reloaded = await load();
    expect(await reloaded.state.keys.get('message-secret', ['a', 'b'])).toEqual({ a: secretA, b: secretB });
    await reloaded.close();
  });

  it('flushes an overlapping prior instance debounced message-secret write before loading a new auth state', async () => {
    const first = await load({ flushDebounceMs: 500 });
    const secretA = { secret: Buffer.alloc(32, 3) };
    const secretB = { secret: Buffer.alloc(32, 4) };

    // First instance queues a debounced write (still pending, not yet written to disk).
    await first.state.keys.set({ 'message-secret': { a: secretA } });
    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(false);

    // Reconnect opens the new auth state BEFORE closing the previous one.
    const second = await load({ flushDebounceMs: 500 });
    expect(await second.state.keys.get('message-secret', ['a'])).toEqual({ a: secretA });

    await first.close();
    await second.state.keys.set({ 'message-secret': { b: secretB } });
    await second.close();

    const third = await load();
    expect(await third.state.keys.get('message-secret', ['a', 'b'])).toEqual({ a: secretA, b: secretB });
    await third.close();
  });

  it('keeps draining in drainAuthFolder if a new debounced message-secret write arrives during a flush', async () => {
    const first = await load({ flushDebounceMs: 500 });
    const secretA = { secret: Buffer.alloc(32, 5) };
    const secretB = { secret: Buffer.alloc(32, 6) };

    const realRename = fs.promises.rename.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      const res = await realRename(from, to);
      if (!injected && String(to).endsWith('message-secrets.json')) {
        injected = true;
        // A new debounced write arrives right as the first flush finishes its rename.
        await first.state.keys.set({ 'message-secret': { b: secretB } });
      }
      return res;
    });

    await first.state.keys.set({ 'message-secret': { a: secretA } });
    await drainAuthFolder(dir);

    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'message-secrets.json'), 'utf-8'), BufferJSON.reviver) as {
      entries: Array<[string, unknown, number]>;
    };
    expect(parsed.entries.map(([id]) => id).sort()).toEqual(['a', 'b']);
    await first.close();
  });

  it('discards prior open stores on corrupt-creds quarantine so neither their timer nor close recreates message-secrets.json', async () => {
    const first = await load({ flushDebounceMs: 30 });
    await first.state.keys.set({ 'message-secret': { stale: { secret: Buffer.alloc(32, 8) } } });
    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(false);

    // Corrupt creds.json while the prior store still has a pending debounced secret write.
    fs.writeFileSync(path.join(dir, 'creds.json'), '{corrupt');

    const fresh = await load({ flushDebounceMs: 30 });

    // Waiting past the prior store's debounce window and closing it must not recreate message-secrets.json.
    await new Promise(resolve => setTimeout(resolve, 60));
    await first.close();

    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(false);
    expect(await fresh.state.keys.get('message-secret', ['stale'])).toEqual({ stale: null });
    await fresh.close();
  });

  it('preserves dirty secrets after a transient flush failure so the next store flushes and loads them', async () => {
    const first = await load({ flushDebounceMs: 15 });
    const secretA = { secret: Buffer.alloc(32, 11) };

    const realRename = fs.promises.rename.bind(fs.promises);
    let failedOnce = false;
    let resolveFailed!: () => void;
    const firstFailure = new Promise<void>(resolve => {
      resolveFailed = resolve;
    });
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (!failedOnce && String(to).endsWith('message-secrets.json')) {
        failedOnce = true;
        resolveFailed();
        throw new Error('ENOSPC');
      }
      return realRename(from, to);
    });

    await first.state.keys.set({ 'message-secret': { a: secretA } });
    // Wait for the debounced flush attempt to run and fail once.
    await firstFailure;
    await new Promise(resolve => setImmediate(resolve));
    expect(failedOnce).toBe(true);
    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(false);

    // Reconnect opens the next store; it must retry the prior store's dirty flusher and load secretA.
    const second = await load({ flushDebounceMs: 500 });
    expect(await second.state.keys.get('message-secret', ['a'])).toEqual({ a: secretA });

    await first.close();
    await second.close();
  });

  it('terminates drainAuthFolder cleanly on a persistent write failure without looping infinitely', async () => {
    const first = await load({ flushDebounceMs: 500 });
    await first.state.keys.set({ 'message-secret': { a: { secret: Buffer.alloc(32, 12) } } });

    const renameSpy = jest.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('EROFS'));

    await drainAuthFolder(dir);

    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to persist Baileys message secrets',
      expect.objectContaining({ error: 'EROFS' }),
    );
    await first.close();
  });

  it('preserves the original write failure error when temp-file cleanup also fails', async () => {
    const first = await load({ flushDebounceMs: 500 });
    jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('ENOSPC original'));
    jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EACCES cleanup'));

    await expect(first.state.keys.set({ session: { '1': Buffer.from('x') } })).rejects.toThrow('ENOSPC original');
    await first.close();
  });

  it('drains and quarantines an in-flight Signal key write from a prior store before returning a fresh store', async () => {
    const first = await load();
    const sessionTarget = path.join(dir, 'session-1.json');
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseSessionRename!: () => void;
    let sessionRenameReached!: () => void;
    const reached = new Promise<void>(resolve => {
      sessionRenameReached = resolve;
    });
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === sessionTarget) {
        sessionRenameReached();
        await new Promise<void>(resolve => {
          releaseSessionRename = resolve;
        });
      }
      return realRename(from, to);
    });

    const inFlightKey = first.state.keys.set({ session: { '1': Buffer.from('old-session') } });
    await reached;
    // Queue another key write behind the in-flight write on the same file.
    const queuedKey = first.state.keys.set({ session: { '1': Buffer.from('queued-session') } });

    const credsTarget = path.join(dir, 'creds.json');
    fs.writeFileSync(credsTarget, '{corrupt');

    const realReadFile = fs.promises.readFile.bind(fs.promises);
    let credsReadDone!: () => void;
    const credsRead = new Promise<void>(resolve => {
      credsReadDone = resolve;
    });
    jest.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const res = await realReadFile(file, options as never);
      if (file === credsTarget) credsReadDone();
      return res;
    });

    let freshSettled = false;
    const freshPromise = load().then(res => {
      freshSettled = true;
      return res;
    });

    // Wait until quarantine has read corrupt creds.json and entered the file-chain drain.
    await credsRead;
    await new Promise(resolve => setImmediate(resolve));
    expect(freshSettled).toBe(false);

    releaseSessionRename();
    const [, , fresh] = await Promise.all([inFlightKey, queuedKey, freshPromise]);
    expect(freshSettled).toBe(true);

    const entries = fs.readdirSync(dir);
    const quarantined = entries.filter(f => f.startsWith('corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(entries).toEqual(quarantined);
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, quarantined[0], 'session-1.json'), 'utf-8'), BufferJSON.reviver),
    ).toEqual(Buffer.from('old-session'));
    expect(fs.existsSync(path.join(dir, quarantined[0], 'creds.json'))).toBe(true);
    expect(await fresh.state.keys.get('session', ['1'])).toEqual({ '1': null });
    await first.close();
    await fresh.close();
  });

  it('cancels a closing prior store queued message-secret flush when corrupt-creds quarantine runs', async () => {
    const first = await load({ flushDebounceMs: 500 });
    const secretA = { secret: Buffer.alloc(32, 1) };
    const secretB = { secret: Buffer.alloc(32, 2) };
    const secretsTarget = path.join(dir, 'message-secrets.json');

    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseFirstSecretRename!: () => void;
    let firstSecretRenameReached!: () => void;
    const reached = new Promise<void>(resolve => {
      firstSecretRenameReached = resolve;
    });
    let secretWriteCount = 0;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === secretsTarget) {
        secretWriteCount++;
        if (secretWriteCount === 1) {
          firstSecretRenameReached();
          await new Promise<void>(resolve => {
            releaseFirstSecretRename = resolve;
          });
        }
      }
      return realRename(from, to);
    });

    await first.state.keys.set({ 'message-secret': { a: secretA } });
    const draining = drainAuthFolder(dir);
    await reached;

    // Queue a second dirty secret and begin closing first (which queues flushSecrets(true) behind the held rename).
    await first.state.keys.set({ 'message-secret': { b: secretB } });
    const closing = first.close();

    // Corrupt creds.json and open a fresh store while first is closing.
    const credsTarget = path.join(dir, 'creds.json');
    fs.writeFileSync(credsTarget, '[]');
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    let credsReadDone!: () => void;
    const credsRead = new Promise<void>(resolve => {
      credsReadDone = resolve;
    });
    jest.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const res = await realReadFile(file, options as never);
      if (file === credsTarget) credsReadDone();
      return res;
    });

    const freshPromise = load({ flushDebounceMs: 500 });
    await credsRead;
    await new Promise(resolve => setImmediate(resolve));

    releaseFirstSecretRename();
    const [, , fresh] = await Promise.all([draining, closing, freshPromise]);

    // The queued flushSecrets(true) was cancelled by discard(), and only the first file was written and quarantined.
    expect(secretWriteCount).toBe(1);
    const entries = fs.readdirSync(dir);
    const quarantined = entries.filter(f => f.startsWith('corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(entries).toEqual(quarantined);
    const archivedSecrets = JSON.parse(
      fs.readFileSync(path.join(dir, quarantined[0], 'message-secrets.json'), 'utf-8'),
      BufferJSON.reviver,
    ) as { entries: Array<[string, unknown, number]> };
    expect(archivedSecrets.entries.map(([id]) => id)).toEqual(['a']);
    expect(await fresh.state.keys.get('message-secret', ['a', 'b'])).toEqual({ a: null, b: null });
    await fresh.close();
  });

  it('ignores a disappearing temp file during corrupt-creds quarantine without aborting', async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'creds.json'), '{corrupt');
    fs.writeFileSync(path.join(dir, 'session-1.json'), '{"s":1}');
    const tmpFile = path.join(dir, 'session-1.json.123.abcd.tmp');
    fs.writeFileSync(tmpFile, '{}');

    const realRename = fs.promises.rename.bind(fs.promises);
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from).endsWith('.tmp')) {
        fs.rmSync(String(from), { force: true });
      }
      return realRename(from, to);
    });

    const fresh = await load();
    expect(fresh.state.creds).toEqual({ fresh: true });
    const entries = fs.readdirSync(dir);
    const quarantined = entries.filter(f => f.startsWith('corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(entries).toEqual(quarantined);
    expect(fs.readFileSync(path.join(dir, quarantined[0], 'session-1.json'), 'utf-8')).toBe('{"s":1}');
    expect(fs.readFileSync(path.join(dir, quarantined[0], 'creds.json'), 'utf-8')).toBe('{corrupt');
    await fresh.close();
  });

  it('does not discard or move files of a store opened right behind corrupt-creds quarantine', async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'creds.json'), '{corrupt');
    fs.writeFileSync(path.join(dir, 'session-stale.json'), '{"old":true}');

    const credsTarget = path.join(dir, 'creds.json');
    const realRename = fs.promises.rename.bind(fs.promises);
    let quarantineEntered!: () => void;
    const entered = new Promise<void>(resolve => {
      quarantineEntered = resolve;
    });
    let releaseCredsRename!: () => void;
    const credsRenameReleased = new Promise<void>(resolve => {
      releaseCredsRename = resolve;
    });

    jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === credsTarget) {
        quarantineEntered();
        await credsRenameReleased;
      }
      return realRename(from, to);
    });

    const callerAPromise = load({ flushDebounceMs: 10 });
    await entered;

    // Caller B opens right behind Caller A while Caller A still holds the creds lock.
    const callerBPromise = load({ flushDebounceMs: 10 });
    const callerBWork = callerBPromise.then(async callerB => {
      (callerB.state.creds as unknown as Record<string, unknown>).me = { id: '628111@s.whatsapp.net' };
      await callerB.saveCreds();
      await callerB.state.keys.set({
        session: { fresh: { ok: 1 } as never },
        'message-secret': { 'fresh-secret': new Uint8Array([9, 8, 7]) as never },
      });
      return callerB;
    });

    releaseCredsRename();
    const [callerA, callerB] = await Promise.all([callerAPromise, callerBWork]);

    // Caller B's freshly written creds and key files remain in place, not moved into corrupt-*.
    const entries = fs.readdirSync(dir);
    const quarantined = entries.filter(f => f.startsWith('corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(entries).toEqual(expect.arrayContaining(['creds.json', 'session-fresh.json', quarantined[0]]));
    expect(JSON.parse(fs.readFileSync(credsTarget, 'utf-8'))).toMatchObject({
      me: { id: '628111@s.whatsapp.net' },
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'session-fresh.json'), 'utf-8'))).toEqual({ ok: 1 });

    // Only the pre-quarantine corrupt files were archived.
    expect(fs.readdirSync(path.join(dir, quarantined[0])).sort()).toEqual(['creds.json', 'session-stale.json']);

    // Caller B was not discarded: subsequent writes and queued secrets still persist and read back.
    await callerB.state.keys.set({ session: { after: { ok: 2 } as never } });
    expect(await callerB.state.keys.get('session', ['fresh', 'after'])).toEqual({
      fresh: { ok: 1 },
      after: { ok: 2 },
    });
    expect(await callerB.state.keys.get('message-secret', ['fresh-secret'])).toEqual({
      'fresh-secret': new Uint8Array([9, 8, 7]),
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'session-after.json'), 'utf-8'))).toEqual({ ok: 2 });

    await Promise.all([callerA.close(), callerB.close()]);
    expect(fs.existsSync(path.join(dir, 'message-secrets.json'))).toBe(true);
  });

  describe('message-secret upkeep and rewrite cadence', () => {
    const secretsPath = () => path.join(dir, 'message-secrets.json');
    const onDisk = (): Array<[string, unknown, number]> =>
      (JSON.parse(fs.readFileSync(secretsPath(), 'utf-8'), BufferJSON.reviver) as { entries: never }).entries;
    const writeSecrets = (entries: unknown[]) =>
      fs.writeFileSync(secretsPath(), JSON.stringify({ version: 1, entries }, BufferJSON.replacer));
    const setupLinkedDir = () => {
      fs.mkdirSync(dir, { recursive: true });
      write('creds.json', { me: { id: '628111:1@s.whatsapp.net' }, account: {} });
    };
    const record = (n: number, extra: object = {}) => ({ secret: Buffer.alloc(32, n), ...extra });
    const errno = (code: string) => Object.assign(new Error(`${code}: refused`), { code });
    const secretRewrites = (spy: jest.SpyInstance) =>
      spy.mock.calls.filter(([, to]) => String(to) === secretsPath()).length;
    const armedWindows = (spy: jest.SpyInstance): Array<[() => void, number]> =>
      (spy.mock.calls as Array<[() => void, number]>).filter(
        ([, delay]) => delay === DEFAULT_MESSAGE_SECRET_FLUSH_DEBOUNCE_MS,
      );
    const fifty = () => Array.from({ length: 50 }, (_, i) => [`kept${i}`, record(i), Date.now() - 1_000]);
    const failSecretsReadOnce = () => {
      const realReadFile = fs.promises.readFile.bind(fs.promises);
      let left = 1;
      return jest
        .spyOn(fs.promises, 'readFile')
        .mockImplementation((target, options) =>
          target === secretsPath() && left-- > 0
            ? Promise.reject(errno('EMFILE'))
            : realReadFile(target, options as never),
        );
    };

    it('opens with an expired entry on a volume that refuses the write, and drops it once the volume takes one', async () => {
      setupLinkedDir();
      const expired = record(2, { expiresAtS: Math.floor(Date.now() / 1000) - 60 });
      writeSecrets([
        ['fresh', record(1), Date.now()],
        ['status', expired, Date.now() - 86_460_000],
      ]);
      const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValue(errno('ENOSPC'));

      const opened = await load();

      expect(opened.state.creds).toEqual({ me: { id: '628111:1@s.whatsapp.net' }, account: {} });
      expect(await opened.state.keys.get('message-secret', ['fresh', 'status'])).toEqual({
        fresh: record(1),
        status: null,
      });
      await drainAuthFolder(dir);
      expect(logger.warn).toHaveBeenCalledWith(
        'Failed to persist Baileys message secrets',
        expect.objectContaining({ error: 'ENOSPC: refused' }),
      );
      expect(onDisk().map(([id]) => id)).toEqual(['fresh', 'status']);

      rename.mockRestore();
      await opened.close();
      expect(onDisk().map(([id]) => id)).toEqual(['fresh']);
    });

    it('opens with a legacy file on a read-only directory and migrates it at the next open that can write', async () => {
      setupLinkedDir();
      const legacy = path.join(dir, 'message-secret-legacy.json');
      fs.writeFileSync(legacy, JSON.stringify(record(3), BufferJSON.replacer));
      fs.chmodSync(dir, 0o555);

      const opened = await load();

      expect(await opened.state.keys.get('message-secret', ['legacy'])).toEqual({ legacy: record(3) });
      expect(fs.existsSync(legacy)).toBe(true);
      expect(fs.existsSync(secretsPath())).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith('Failed to persist Baileys message secrets', expect.anything());

      fs.chmodSync(dir, 0o700);
      await opened.close();
      expect(onDisk().map(([id]) => id)).toEqual(['legacy']);
      expect(fs.existsSync(legacy)).toBe(true);
      const again = await load();
      expect(fs.existsSync(legacy)).toBe(false);
      expect(await again.state.keys.get('message-secret', ['legacy'])).toEqual({ legacy: record(3) });
      await again.close();
    });

    it('keeps the legacy files when a full volume refuses the consolidated file, though it would let them go', async () => {
      setupLinkedDir();
      const legacy = path.join(dir, 'message-secret-legacy.json');
      fs.writeFileSync(legacy, JSON.stringify(record(3), BufferJSON.replacer));
      const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValue(errno('ENOSPC'));

      const opened = await load();

      expect(fs.existsSync(legacy)).toBe(true);
      expect(fs.existsSync(secretsPath())).toBe(false);
      expect(await opened.state.keys.get('message-secret', ['legacy'])).toEqual({ legacy: record(3) });
      rename.mockRestore();
      await opened.close();
    });

    it('opens when the folder cannot be listed', async () => {
      setupLinkedDir();
      writeSecrets([['fresh', record(1), Date.now()]]);
      jest.spyOn(fs.promises, 'readdir').mockRejectedValue(errno('EACCES'));

      const opened = await load();

      expect(await opened.state.keys.get('message-secret', ['fresh'])).toEqual({ fresh: record(1) });
      expect(logger.warn).toHaveBeenCalledWith(
        'Could not look for legacy Baileys message secret files',
        expect.objectContaining({ error: 'EACCES: refused' }),
      );
      await opened.close();
    });

    it('opens when every entry expired and the file cannot be removed', async () => {
      setupLinkedDir();
      writeSecrets([['old', record(2), Date.now() - 31 * 86_400_000]]);
      const realRm = fs.promises.rm.bind(fs.promises);
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation((target, options) =>
          String(target) === secretsPath() ? Promise.reject(errno('EROFS')) : realRm(target, options),
        );

      const opened = await load();

      expect(await opened.state.keys.get('message-secret', ['old'])).toEqual({ old: null });
      await opened.close();
      expect(logger.warn).toHaveBeenCalledWith(
        'Failed to persist Baileys message secrets',
        expect.objectContaining({ error: 'EROFS: refused' }),
      );
    });

    it('still fails the open when creds.json cannot be read (control: only the secrets are optional)', async () => {
      fs.mkdirSync(path.join(dir, 'creds.json'), { recursive: true });
      await expect(load()).rejects.toThrow();
    });

    it('never rewrites a secrets file it could not read (EMFILE on the read and the listing), and the next open reads it whole', async () => {
      setupLinkedDir();
      writeSecrets(fifty());
      failSecretsReadOnce();
      const readdir = jest.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(errno('EMFILE'));

      const opened = await load();
      readdir.mockRestore();

      await opened.state.keys.set({ 'message-secret': { fresh: record(99) } });
      expect(await opened.state.keys.get('message-secret', ['fresh'])).toEqual({ fresh: record(99) });
      await opened.close();
      expect(onDisk()).toHaveLength(50);

      const again = await load();
      expect(Object.values(await again.state.keys.get('message-secret', ['kept0', 'kept49'])).every(Boolean)).toBe(
        true,
      );
      await again.close();
    });

    it('never rewrites a secrets file it could not read when only the read failed (0.39.x replaced it)', async () => {
      setupLinkedDir();
      writeSecrets(fifty());
      failSecretsReadOnce();

      const opened = await load();
      await opened.state.keys.set({ 'message-secret': { fresh: record(99) } });
      await opened.close();

      expect(onDisk()).toHaveLength(50);
    });

    it('keeps a secrets file it could not read and the legacy files beside it, and migrates them at the next open', async () => {
      setupLinkedDir();
      writeSecrets(fifty());
      const legacy = path.join(dir, 'message-secret-legacy.json');
      fs.writeFileSync(legacy, JSON.stringify(record(3), BufferJSON.replacer));
      failSecretsReadOnce();

      const opened = await load();

      expect(await opened.state.keys.get('message-secret', ['legacy'])).toEqual({ legacy: record(3) });
      await opened.close();
      expect(onDisk()).toHaveLength(50);
      expect(fs.existsSync(legacy)).toBe(true);

      const again = await load();
      expect(fs.existsSync(legacy)).toBe(false);
      expect(onDisk()).toHaveLength(51);
      await again.close();
    });

    it('still replaces a file whose content does not parse (control: only a failed read keeps it)', async () => {
      setupLinkedDir();
      fs.writeFileSync(secretsPath(), '{"version":1,"entries":[["a",{"secret":{"type":"Buf');
      const opened = await load();
      expect(logger.warn).toHaveBeenCalledWith('Unreadable Baileys message secrets file ignored', {
        file: secretsPath(),
      });
      await opened.state.keys.set({ 'message-secret': { b: record(2) } });
      await opened.close();
      expect(onDisk().map(([id]) => id)).toEqual(['b']);
    });

    it('does not rewrite the file for each message: three secrets 300 ms apart wait for one flush', async () => {
      const rename = jest.spyOn(fs.promises, 'rename');
      const timers = jest.spyOn(global, 'setTimeout');
      const opened = await load();
      for (let i = 0; i < 3; i++) {
        await opened.state.keys.set({ 'message-secret': { [`m${i}`]: record(i) } });
        await new Promise(resolve => setTimeout(resolve, 300));
      }

      expect(secretRewrites(rename)).toBe(0);
      const armed = armedWindows(timers);
      expect(DEFAULT_MESSAGE_SECRET_FLUSH_DEBOUNCE_MS).toBe(15 * 60 * 1000);
      expect(armed).toHaveLength(1);

      armed[0][0]();
      await drainAuthFolder(dir);
      expect(secretRewrites(rename)).toBe(1);
      expect(onDisk().map(([id]) => id)).toEqual(['m0', 'm1', 'm2']);

      timers.mockClear();
      await opened.close();
      expect(armedWindows(timers)).toHaveLength(0);
      expect(secretRewrites(rename)).toBe(1);
    });

    it('a slow volume does not queue snapshots: 60 secrets 10 ms apart with 300 ms writes cost one write', async () => {
      const realRename = fs.promises.rename.bind(fs.promises);
      const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        await new Promise(resolve => setTimeout(resolve, 300));
        return realRename(from, to);
      });
      const timers = jest.spyOn(global, 'setTimeout');
      const opened = await load();
      for (let i = 0; i < 60; i++) {
        await opened.state.keys.set({ 'message-secret': { [`b${i}`]: record(i % 251) } });
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const atBurstEnd = secretRewrites(rename);
      const armed = armedWindows(timers);
      if (armed.length > 0) armed[0][0]();
      await drainAuthFolder(dir);
      expect(atBurstEnd).toBe(0);
      expect(secretRewrites(rename)).toBe(1);
      await opened.close();
    });

    it('a stop inside the window writes the pending secrets', async () => {
      const opened = await load();
      await opened.state.keys.set({ 'message-secret': { a: record(1) } });
      expect(fs.existsSync(secretsPath())).toBe(false);
      await opened.close();
      expect(onDisk().map(([id]) => id)).toEqual(['a']);
    });

    it('a refused flush is logged once and retried by the next change, not by a timer of its own', async () => {
      const timers = jest.spyOn(global, 'setTimeout');
      const opened = await load();
      await opened.state.keys.set({ 'message-secret': { a: record(1) } });
      expect(armedWindows(timers)).toHaveLength(1);
      const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValue(errno('EROFS'));
      const logged = new Promise<void>(resolve => {
        logger.warn.mockImplementationOnce(() => {
          resolve();
        });
      });
      armedWindows(timers)[0][0]();
      await logged;
      await new Promise(resolve => setImmediate(resolve));
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(armedWindows(timers)).toHaveLength(1);

      await opened.state.keys.set({ 'message-secret': { b: record(2) } });
      expect(armedWindows(timers)).toHaveLength(2);
      rename.mockRestore();
      await opened.close();
      expect(onDisk().map(([id]) => id)).toEqual(['a', 'b']);
    });

    it('two sessions: a change in one store arms and writes only its own file', async () => {
      const other = `${dir}-b`;
      fs.mkdirSync(other, { recursive: true });
      try {
        const timers = jest.spyOn(global, 'setTimeout');
        const a = await load();
        const b = await useAtomicMultiFileAuthState(other, lib, logger);
        await a.state.keys.set({ 'message-secret': { a1: record(1) } });
        const armed = armedWindows(timers);
        expect(armed).toHaveLength(1);
        armed[0][0]();
        await drainAuthFolder(dir);
        expect(fs.existsSync(secretsPath())).toBe(true);
        expect(fs.existsSync(path.join(other, 'message-secrets.json'))).toBe(false);
        await Promise.all([a.close(), b.close()]);
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    });

    it('a crash inside the window loses only what was not flushed: the file keeps its last complete content', async () => {
      setupLinkedDir();
      writeSecrets([['flushed', record(1), Date.now()]]);
      const opened = await load();
      await opened.state.keys.set({ 'message-secret': { pending: record(2) } });
      expect(onDisk().map(([id]) => id)).toEqual(['flushed']);
      expect(await opened.state.keys.get('message-secret', ['pending'])).toEqual({ pending: record(2) });
      await opened.close();
    });
  });
});

// scripts/smoke-test-engine-libs.sh imports the real Baileys module in the built image and fails on a
// missing export. Its list has to follow what the adapter reads, or an upstream rename ships unnoticed.
describe('engine library smoke export list', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const script = fs.readFileSync(path.join(root, 'scripts', 'smoke-test-engine-libs.sh'), 'utf8');
  const used = [.../const used = \[([^\]]*)\]/.exec(script)![1].matchAll(/'([^']+)'/g)].map(m => m[1]);

  const dir = path.join(root, 'src', 'engine');
  const libDir = path.join(root, 'node_modules', '@whiskeysockets', 'baileys', 'lib');
  const sources = fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map(f =>
      fs
        .readFileSync(path.join(dir, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, ''),
    );
  const code = sources.join('\n');

  it('covers every export the engine code picks from the module', () => {
    const picked = [...code.matchAll(/Pick<typeof BaileysLib, ([^>]+)>/g)].flatMap(m =>
      m[1].match(/'[^']+'/g)!.map(n => n.slice(1, -1)),
    );
    expect(picked).toEqual(expect.arrayContaining(['initAuthCreds', 'extractMessageContent']));
    expect(used).toEqual(expect.arrayContaining(picked));
  });

  // A function the adapter calls on the loaded module is read only when a message of its kind arrives, and a catch
  // around the call hides its absence, so the smoke import is the one place that would see it gone.
  it('covers every function the engine code calls on the loaded module', () => {
    const called = new Set<string>();
    for (const source of sources) {
      // The module reaches the code as a parameter annotated with its type, or as the answer of loadLib().
      const variables = [
        ...[...source.matchAll(/\b(\w+): typeof BaileysLib\b/g)].map(m => m[1]),
        ...[...source.matchAll(/\b(?:const|let) (\w+) = await [\w.]*loadLib\(\)/g)].map(m => m[1]),
      ];
      for (const variable of variables) {
        for (const [, name] of source.matchAll(new RegExp(`\\b${variable}\\.([A-Za-z_]\\w*)\\(`, 'g')))
          called.add(name);
      }
    }
    expect([...called]).toEqual(
      expect.arrayContaining(['decryptPollVote', 'normalizeMessageContent', 'prepareWAMessageMedia']),
    );
    // Only a name the library declares as an export: another variable named like the module's may call array methods.
    const declarations = fs
      .readdirSync(libDir, { recursive: true, encoding: 'utf8' })
      .filter(f => f.endsWith('.d.ts'))
      .map(f => fs.readFileSync(path.join(libDir, f), 'utf8'));
    const declared = (name: string): boolean =>
      declarations.some(text => new RegExp(`\\bexport declare (?:const|function|class) ${name}\\b`).test(text));
    expect([...called].filter(name => declared(name) && !used.includes(name))).toEqual([]);
  });

  it('lists only exports the engine code still uses', () => {
    expect(used.filter(name => name !== 'default' && !new RegExp(`\\b${name}\\b`).test(code))).toEqual([]);
  });
});

describe('BaileysAuthStore bounded key I/O concurrency', () => {
  let dir: string;
  let lib: BaileysAuthLib;

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-auth-batch-')), 'session');
    lib = {
      initAuthCreds: jest.fn(() => ({ fresh: true })),
      BufferJSON,
      proto: { Message: { AppStateSyncKeyData: { fromObject: (o: object) => o } } },
    } as never;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it('caps concurrent file operations across large keys.set and keys.get batches', async () => {
    const { state } = await useAtomicMultiFileAuthState(dir, lib, { warn: jest.fn(), error: jest.fn() });
    const realOpen = fs.promises.open.bind(fs.promises);
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    let activeOpens = 0;
    let peakOpens = 0;
    let activeReads = 0;
    let peakReads = 0;

    const openSpy = jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      activeOpens++;
      peakOpens = Math.max(peakOpens, activeOpens);
      try {
        return await realOpen(...args);
      } finally {
        activeOpens--;
      }
    });
    const readSpy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      activeReads++;
      peakReads = Math.max(peakReads, activeReads);
      await new Promise(resolve => setImmediate(resolve));
      try {
        return await realReadFile(...args);
      } finally {
        activeReads--;
      }
    });

    try {
      const preKeys: Record<string, { id: number }> = {};
      const ids: string[] = [];
      for (let i = 0; i < 80; i++) {
        const id = `k${i}`;
        ids.push(id);
        preKeys[id] = { id: i };
      }
      await state.keys.set({ 'pre-key': preKeys } as never);
      const got = await state.keys.get('pre-key', ids);
      expect(Object.keys(got)).toHaveLength(80);
      expect(got.k79).toEqual({ id: 79 });
      expect(peakOpens).toBeLessThanOrEqual(32);
      expect(peakReads).toBeLessThanOrEqual(32);
    } finally {
      openSpy.mockRestore();
      readSpy.mockRestore();
    }
  });
});

describe('createScheduledMessageCache', () => {
  const DAY = 24 * 60 * 60 * 1000;
  let authFolder: string;
  let logger: { warn: jest.Mock };
  let clock: number;
  const open = (bounds: { maxEntries?: number; maxBytes?: number } = {}) =>
    createScheduledMessageCache(authFolder, logger, { ...bounds, now: () => clock });
  const files = () => fs.readdirSync(path.join(authFolder, 'scheduled-messages'));
  const pending = (id: string, fromMe = false) => ({ key: { id, fromMe }, encPayload: 'AA==' });

  beforeEach(() => {
    authFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'baileys-scheduled-'));
    logger = { warn: jest.fn() };
    clock = Date.now();
  });

  afterEach(() => fs.rmSync(authFolder, { recursive: true, force: true }));

  it('gives a message back to a later start, until it is deleted', async () => {
    await open().set('pending:a', pending('A'));

    const later = open();
    await expect(later.get('pending:a')).resolves.toEqual(pending('A'));
    await expect(later.read('pending:a')).resolves.toEqual({ at: clock, value: pending('A') });
    await later.del('pending:a');

    await expect(open().get('pending:a')).resolves.toBeUndefined();
    expect(files()).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('keeps ids apart whatever their text, and inside its folder', async () => {
    const cache = open();
    const ids = ['a/b', 'a__b', '../../creds', 'x'.repeat(5000), 'nul\0'];
    for (const id of ids) await cache.set(`pending:${id}`, id);

    for (const id of ids) await expect(cache.get(`pending:${id}`)).resolves.toBe(id);
    expect(fs.readdirSync(authFolder)).toEqual(['scheduled-messages']);
    expect(files()).toHaveLength(ids.length);
  });

  it('gives nothing back after 30 days, and deletes it with the next write', async () => {
    const cache = open();
    await cache.set('pending:a', pending('A'));

    clock += 31 * DAY;
    await expect(cache.get('pending:a')).resolves.toBeUndefined();
    await cache.set('pending:b', pending('B'));

    expect(files()).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['entries', { maxEntries: 2 }],
    ['bytes', { maxBytes: 250 }],
  ])('drops the oldest past its %s, counting what an earlier start kept, and says so', async (_name, bounds) => {
    await open(bounds).set('pending:a', 'a'.repeat(80));
    clock += 1;
    const later = open(bounds);
    await later.set('pending:b', 'b'.repeat(80));
    clock += 1;
    await later.set('pending:c', 'c'.repeat(80));

    await expect(later.get('pending:a')).resolves.toBeUndefined();
    await expect(later.get('pending:b')).resolves.toBe('b'.repeat(80));
    await expect(later.get('pending:c')).resolves.toBe('c'.repeat(80));
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('says so when a message cannot be kept, and never makes the folder of a deleted session again', async () => {
    fs.rmSync(authFolder, { recursive: true });

    await expect(open().keep('pending:a', pending('A'))).resolves.toBe(false);

    expect(fs.existsSync(authFolder)).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('reads an unreadable file as no message, with a warning', async () => {
    const cache = open();
    await cache.set('pending:a', pending('A'));
    fs.writeFileSync(path.join(authFolder, 'scheduled-messages', files()[0]), '{');

    await expect(cache.get('pending:a')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('knows a received message whose key came for five minutes', async () => {
    const cache = open();
    await expect(cache.keep('pending:a', pending('A'))).resolves.toBe(true);
    await cache.set('pending:own', pending('OWN', true));
    await cache.read('pending:a');
    expect(cache.revealing('A')).toBe(false);

    await cache.get('pending:a');
    await cache.get('pending:own');
    expect(cache.revealing('A')).toBe(true);
    expect(cache.revealing('OWN')).toBe(false);

    clock += 6 * 60 * 1000;
    expect(cache.revealing('A')).toBe(false);
  });

  it('is waited for before the auth folder is deleted', async () => {
    const cache = open();
    await cache.set('pending:a', pending('A'));
    const write = cache.set('pending:b', pending('B'));
    await new Promise(resolve => setImmediate(resolve));

    await drainAuthFolder(authFolder);
    fs.rmSync(authFolder, { recursive: true });
    await write;

    expect(fs.existsSync(authFolder)).toBe(false);
  });
});
