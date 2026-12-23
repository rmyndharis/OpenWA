import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { disableUnreadCountBridge } from './wwebjs-lifecycle';
import { __resetWebVersionCache } from '../wa-web-version';

/**
 * whatsapp-web.js answers every unread-count change, so every inbound message, with a full chat read from the
 * page and an `unread_count` event nothing here listens to. The adapter turns that bridge off through three
 * things the library does; each is pinned here, because an upgrade that changes one brings the read back with no
 * other sign.
 */
describe('whatsapp-web.js unread-count bridge', () => {
  const libraryDir = path.dirname(require.resolve('whatsapp-web.js/package.json'));
  const clientSource = fs.readFileSync(path.join(libraryDir, 'src', 'Client.js'), 'utf8');

  it('hands the Client the page function that runs on every new document', async () => {
    __resetWebVersionCache();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-unread-count-'));
    // Build the real Client, whose options are merged over the library defaults, but launch no browser.
    const init = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    try {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'sess-unread-count',
        sessionDataPath: dataDir,
        puppeteer: {},
      });
      await adapter.initialize({});

      const { options } = (adapter as unknown as { client: { options: { evalOnNewDoc?: unknown } } }).client;
      expect(options.evalOnNewDoc).toBe(disableUnreadCountBridge);
    } finally {
      init.mockRestore();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('defines a plain function under the name the library bridges', () => {
    const page: { onChatUnreadCountEvent?: (chat: unknown) => unknown } = {};
    const scope = globalThis as { window?: unknown };
    scope.window = page;
    try {
      disableUnreadCountBridge();
    } finally {
      delete scope.window;
    }

    expect(typeof page.onChatUnreadCountEvent).toBe('function');
    expect(page.onChatUnreadCountEvent?.({ id: 'chat' })).toBeUndefined();
  });

  it('is skipped by the library when the page already has the function', async () => {
    const { exposeFunctionIfAbsent } = jest.requireActual<{
      exposeFunctionIfAbsent: (page: unknown, name: string, fn: () => void) => Promise<void>;
    }>(path.join(libraryDir, 'src', 'util', 'Puppeteer.js'));
    const pageWith = (defined: boolean) => ({
      evaluate: jest.fn().mockResolvedValue(defined),
      exposeFunction: jest.fn().mockResolvedValue(undefined),
    });

    const taken = pageWith(true);
    await exposeFunctionIfAbsent(taken, 'onChatUnreadCountEvent', () => undefined);
    expect(taken.exposeFunction).not.toHaveBeenCalled();

    // The control: with nothing on the page, the library does install its own.
    const free = pageWith(false);
    await exposeFunctionIfAbsent(free, 'onChatUnreadCountEvent', () => undefined);
    expect(free.exposeFunction).toHaveBeenCalledWith('onChatUnreadCountEvent', expect.any(Function));
  });

  it('still reaches the bridge the way the no-op replaces it', () => {
    // The bridge is installed only when absent, under this name.
    expect(clientSource).toMatch(/exposeFunctionIfAbsent\(\s*this\.pupPage,\s*'onChatUnreadCountEvent'/);
    // The page calls it by a lookup on `window` at the time of the change, so a later definition is the one called.
    expect(clientSource).toMatch(/Chat\.on\('change:unreadCount',[\s\S]{0,80}window\.onChatUnreadCountEvent\(chat\)/);
    // The page function is registered before the first navigation.
    const registered = clientSource.indexOf('page.evaluateOnNewDocument(this.options.evalOnNewDoc)');
    expect(registered).toBeGreaterThan(-1);
    expect(registered).toBeLessThan(clientSource.indexOf('page.goto(WhatsWebURL'));
  });
});
