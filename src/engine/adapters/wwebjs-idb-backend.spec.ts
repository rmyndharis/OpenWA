import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { NEW_PROFILE_IDB_BACKEND_ARG } from './wwebjs-lifecycle';
import { __resetWebVersionCache } from '../wa-web-version';

/**
 * Chrome for Testing keeps the IndexedDB of a new profile in SQLite, where one write transaction blocks every other
 * write of the same database, so one long write inside WhatsApp Web holds inbound messages back for every chat
 * (#2174). The adapter starts new profiles on LevelDB with one launch argument, which reaches the browser through
 * two things the libraries do; both are pinned here, because an upgrade that changes one drops it with no other sign.
 */
describe('whatsapp-web.js IndexedDB backend', () => {
  const launchArgs = async (args?: string[]): Promise<string[]> => {
    __resetWebVersionCache();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-idb-backend-'));
    // Build the real Client, whose options are merged over the library defaults, but launch no browser.
    const init = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    try {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'sess-idb-backend',
        sessionDataPath: dataDir,
        puppeteer: args ? { args } : {},
      });
      await adapter.initialize({});
      return (adapter as unknown as { client: { options: { puppeteer: { args: string[] } } } }).client.options.puppeteer
        .args;
    } finally {
      init.mockRestore();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };

  it('starts a new profile on LevelDB and leaves an existing store alone', async () => {
    expect(NEW_PROFILE_IDB_BACKEND_ARG).toBe('--enable-features=IdbSqliteOnDiskRollout:stage/UseLevelDbForNewStores');
    expect(await launchArgs()).toContain(NEW_PROFILE_IDB_BACKEND_ARG);
  });

  it('does so for configured args as well', async () => {
    const args = await launchArgs(['--no-sandbox', '--enable-features=Foo']);

    expect(args).toEqual(
      expect.arrayContaining(['--no-sandbox', '--enable-features=Foo', NEW_PROFILE_IDB_BACKEND_ARG]),
    );
  });

  it.each([
    '--disable-features=IdbSqliteOnDiskRollout',
    '--enable-features=IdbSqliteOnDiskRollout',
    '--enable-features=Foo,IdbSqliteBackingStore',
  ])('leaves the backend to configured args that name it (%s)', async configured => {
    const args = await launchArgs(['--no-sandbox', configured]);

    expect(args).toContain(configured);
    expect(args).not.toContain(NEW_PROFILE_IDB_BACKEND_ARG);
  });

  it('is merged by Puppeteer into the one feature list the browser reads', () => {
    // The browser honours only the last --enable-features switch, and Puppeteer adds one of its own. Puppeteer is
    // an ES module that Jest maps to a stub, so the real one is asked in a Node process of its own.
    const projectDir = path.resolve(path.dirname(require.resolve('puppeteer/package.json')), '..', '..');
    const script =
      "import puppeteer from 'puppeteer';" +
      'console.log(JSON.stringify(await puppeteer.defaultArgs({ args: JSON.parse(process.argv[1]) })));';
    const merged = JSON.parse(
      execFileSync(
        process.execPath,
        ['--input-type=module', '-e', script, JSON.stringify(['--enable-features=Foo', NEW_PROFILE_IDB_BACKEND_ARG])],
        { cwd: projectDir, encoding: 'utf8', timeout: 30_000 },
      ),
    ) as string[];

    const enabled = merged.filter(arg => arg.startsWith('--enable-features='));
    expect(enabled).toHaveLength(1);
    expect(enabled[0].slice('--enable-features='.length).split(',')).toEqual(
      expect.arrayContaining(['Foo', 'IdbSqliteOnDiskRollout:stage/UseLevelDbForNewStores']),
    );
  });

  it('is handed to the launch by whatsapp-web.js', () => {
    const libraryDir = path.dirname(require.resolve('whatsapp-web.js/package.json'));
    const clientSource = fs.readFileSync(path.join(libraryDir, 'src', 'Client.js'), 'utf8');

    expect(clientSource).toMatch(/const browserArgs = \[\.\.\.\(puppeteerOpts\.args \|\| \[\]\)\];/);
    expect(clientSource).toMatch(/puppeteer\.launch\(\{[\s\S]{0,120}args: browserArgs/);
  });
});
