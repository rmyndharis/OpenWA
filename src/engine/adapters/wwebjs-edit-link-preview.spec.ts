import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';

const CHAT = '628123456789@c.us';
const MESSAGE = `true_${CHAT}_M1`;
const LINK = 'https://example.com/x';

/**
 * Drives the library's own `Message.edit` and page helper on a page that answers `getLinkPreview` with `answer`.
 * WhatsApp Web gives none to an account that turned link previews off, or when the lookup failed.
 */
describe('editing a message to a text with a link', () => {
  const g = globalThis as { window?: unknown };
  const realWindow = g.window;
  afterEach(() => {
    g.window = realWindow;
  });

  function page(answer: () => Promise<unknown>) {
    const sendMessageEdit = jest.fn().mockResolvedValue(undefined);
    const id = { _serialized: MESSAGE, id: 'M1', fromMe: true, remote: CHAT };
    const shown = { id, serialize: () => ({ id, t: 1700000000, type: 'chat', from: CHAT, to: CHAT }) };
    const modules: Record<string, unknown> = {
      WAWebCollections: { Msg: { get: () => shown } },
      WAWebMsgActionCapability: { canEditText: () => true, canEditCaption: () => false },
      WAWebWidFactory: { createWid: (wid: string) => wid },
      WALinkify: {
        findLink: (text: string) => {
          const url = /https:\S+/.exec(text)?.[0];
          return url ? { url, domain: new URL(url).hostname } : null;
        },
      },
      WAWebLinkPreviewChatAction: { getLinkPreview: answer },
      WAWebSendMessageEditAction: { sendMessageEdit },
    };
    g.window = { require: (name: string) => modules[name] };
    /* eslint-disable @typescript-eslint/no-require-imports */
    (require('whatsapp-web.js/src/util/Injected/Utils.js') as { LoadUtils: () => void }).LoadUtils();
    const Message = require('whatsapp-web.js/src/structures/Message') as new (client: unknown, data: unknown) => object;
    /* eslint-enable @typescript-eslint/no-require-imports */
    const pupPage = { evaluate: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args) };
    const message = new Message({ pupPage }, shown.serialize());
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    Object.assign(adapter, {
      status: EngineStatus.READY,
      client: { getChatById: () => Promise.resolve({ fetchMessages: () => Promise.resolve([message]) }) },
    });
    return { adapter, shown, sendMessageEdit };
  }

  it.each<[string, () => Promise<unknown>]>([
    ['the account has link previews turned off', () => Promise.resolve(null)],
    ['the preview lookup failed', () => Promise.resolve(undefined)],
    ['the preview is there', () => Promise.resolve({ url: LINK, data: { title: 'Example' } })],
    ['the phone has not answered the preview request yet', () => new Promise(() => {})],
  ])(
    'sends the edit when %s',
    async (_, answer) => {
      const { adapter, shown, sendMessageEdit } = page(answer);

      await expect(adapter.editMessage(CHAT, MESSAGE, `see ${LINK}`)).resolves.toMatchObject({ id: MESSAGE });
      expect(sendMessageEdit).toHaveBeenCalledTimes(1);
      expect(sendMessageEdit).toHaveBeenCalledWith(shown, `see ${LINK}`, expect.anything());
    },
    5_000,
  );

  it('keeps the mentions of such an edit', async () => {
    const { adapter, shown, sendMessageEdit } = page(() => Promise.resolve(null));

    await adapter.editMessage(CHAT, MESSAGE, `@628111 see ${LINK}`, ['628111@c.us']);
    expect(sendMessageEdit).toHaveBeenCalledWith(
      shown,
      `@628111 see ${LINK}`,
      expect.objectContaining({ mentionedJidList: ['628111@c.us'] }),
    );
  });
});
