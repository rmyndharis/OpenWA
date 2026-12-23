import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { __resetWebVersionCache } from '../wa-web-version';

/**
 * WhatsApp Web keeps its own connection state, which can leave CONNECTED and come back without the session status
 * moving. The log line for each change is the only record of it, and the way to tell a connection that dropped from
 * a page that held messages back while connected (#2174).
 */
describe('whatsapp-web.js connection state log', () => {
  it('logs each state WhatsApp Web reports', async () => {
    __resetWebVersionCache();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-connection-state-'));
    // Build the real Client and its listeners, but launch no browser.
    const init = jest
      .spyOn(Client.prototype as unknown as { initialize: () => Promise<void> }, 'initialize')
      .mockResolvedValue(undefined);
    try {
      const adapter = new WhatsAppWebJsAdapter({
        sessionId: 'sess-connection-state',
        sessionDataPath: dataDir,
        puppeteer: {},
      });
      await adapter.initialize({});
      const { client, logger } = adapter as unknown as { client: Client; logger: { log: () => void } };
      const log = jest.spyOn(logger, 'log');

      client.emit('change_state', 'OPENING');
      client.emit('change_state', 'CONNECTED');

      const lines = log.mock.calls.filter(([, context]: unknown[]) => {
        return (context as { action?: string } | undefined)?.action === 'wa_state_changed';
      });
      expect(lines).toEqual([
        [
          expect.stringContaining('OPENING'),
          { sessionId: 'sess-connection-state', action: 'wa_state_changed', state: 'OPENING' },
        ],
        [
          expect.stringContaining('CONNECTED'),
          { sessionId: 'sess-connection-state', action: 'wa_state_changed', state: 'CONNECTED' },
        ],
      ]);

      // A superseded or nulled client must not log state transitions for the adapter.
      (adapter as unknown as { client: unknown }).client = null;
      client.emit('change_state', 'UNPAIRED');
      const afterNull = log.mock.calls.filter(([, context]: unknown[]) => {
        return (context as { action?: string } | undefined)?.action === 'wa_state_changed';
      });
      expect(afterNull).toHaveLength(2);
    } finally {
      init.mockRestore();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('is fed by the library on every change of the page state', () => {
    const libraryDir = path.dirname(require.resolve('whatsapp-web.js/package.json'));
    const clientSource = fs.readFileSync(path.join(libraryDir, 'src', 'Client.js'), 'utf8');
    const { Events } = jest.requireActual<{ Events: { STATE_CHANGED: string } }>(
      path.join(libraryDir, 'src', 'util', 'Constants.js'),
    );

    expect(Events.STATE_CHANGED).toBe('change_state');
    expect(clientSource).toMatch(
      /AppState\.on\(\s*'change:state',[\s\S]{0,120}window\.onAppStateChangedEvent\(state\)/,
    );
    expect(clientSource).toMatch(/'onAppStateChangedEvent',[\s\S]{0,400}this\.emit\(Events\.STATE_CHANGED, state\)/);
  });
});
