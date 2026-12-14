import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BufferJSON } from '@whiskeysockets/baileys';
import { type BaileysAuthLib, drainAuthFolder, useAtomicMultiFileAuthState } from './baileys-auth-store';

describe('useAtomicMultiFileAuthState', () => {
  let dir: string;
  let lib: BaileysAuthLib;
  let initAuthCreds: jest.Mock;
  let fromObject: jest.Mock;
  let logger: { warn: jest.Mock; error: jest.Mock };

  const load = () => useAtomicMultiFileAuthState(dir, lib, logger);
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
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it('creates the folder and mints new creds on a first link', async () => {
    const { state } = await load();

    expect(state.creds).toEqual({ fresh: true });
    expect(initAuthCreds).toHaveBeenCalledTimes(1);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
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

  it.each(['{"noiseKey":', '', 'null'])(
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
