import * as wwebjs from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';

// The library's own page code, which `LoadUtils` installs as `window.WWebJS`, and its own `Message.delete` and `star`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils') as { LoadUtils: () => void };
const { Message } = wwebjs as unknown as { Message: { prototype: object } };

/**
 * WhatsApp Web runs one deletion for everyone, one deletion for this account and one star at a time per chat: a second
 * call of the same function made meanwhile is dropped and handed the promise of the first. whatsapp-web.js also reaches
 * those functions through an event that answers nothing, so of several deletions sent together one took place, all of
 * them answered 200, and a deletion WhatsApp Web failed answered 200 as well.
 *
 * The page below behaves as build 2.3000.1060640977 does, read off its scripts and seen on a linked account.
 */
describe('deleting and starring messages through the page', () => {
  const CHAT = '628111@c.us';
  const CHANNEL = '120363401234567890@newsletter';
  const g = globalThis as unknown as { window?: Record<string, unknown> };

  afterEach(() => {
    delete g.window;
  });

  interface Held {
    id: { _serialized: string; remote: string };
    type: string;
    star: boolean;
  }

  interface Page {
    chatId?: string;
    /** The account may not delete its messages for everyone here (its own chat, a message past the window). */
    onlyForMe?: boolean;
    /** The page lets none of these messages be starred. */
    noStar?: boolean;
    /** What a revoke answers per message key, in place of `OK`. */
    revokeAnswers?: Record<string, string>;
    /** Message keys whose deletion for this account, or whose star, the page does not complete. */
    failing?: string[];
    /** A message deleted for everyone is still found under its old id, as the notice it became. */
    keepsNotice?: boolean;
    /** The slot of a finished call still holds its promise. */
    keepsPromise?: boolean;
    /** Modules this build does not define: `require` answers `undefined` for them, as on a booted page. */
    without?: string[];
  }

  const installPage = (page: Page = {}) => {
    const chatId = page.chatId ?? CHAT;
    const done: string[] = [];
    const store = new Map<string, Held>();
    for (const key of ['A', 'B', 'C']) {
      const id = `true_${chatId}_${key}`;
      store.set(id, { id: { _serialized: id, remote: chatId }, type: 'chat', star: false });
    }
    const keyOf = (message: Held) => message.id._serialized.split('_')[2];
    const chat = { id: chatId, promises: {} as Record<string, Promise<unknown> | null> };
    const tick = () => new Promise(resolve => setImmediate(resolve));
    // `if (chat.promises.x) return chat.promises.x`, then the work, which empties the slot once it settles.
    const start = (slot: string, work: () => Promise<unknown>) =>
      (chat.promises[slot] = tick()
        .then(work)
        .finally(() => {
          if (!page.keepsPromise) chat.promises[slot] = null;
        }));
    const oneAtATime = (slot: string, work: () => Promise<unknown>) => chat.promises[slot] ?? start(slot, work);
    const revokeOne = (message: Held, what: string) => {
      const answer = page.revokeAnswers?.[keyOf(message)] ?? 'OK';
      if (answer === 'OK') {
        done.push(`${what} ${keyOf(message)}`);
        if (!page.keepsNotice) store.delete(message.id._serialized);
        message.type = 'revoked';
      }
      return { messageSendResult: answer };
    };
    const actions = {
      sendRevokeMsgs: (_chat: unknown, record: { list: Held[] }) =>
        oneAtATime('sendRevokeMsgs', () => Promise.resolve(record.list.map(m => revokeOne(m, 'revoke')))),
      // This one looks up what hangs on the message before it takes the slot.
      sendDeleteMsgs: async ({ record }: { record: { list: Held[] } }) => {
        if (chat.promises.sendDeleteMsgs) return chat.promises.sendDeleteMsgs;
        await Promise.resolve();
        return start('sendDeleteMsgs', () => {
          const [message] = record.list;
          if (page.failing?.includes(keyOf(message))) return Promise.resolve(0);
          done.push(`delete ${keyOf(message)}`);
          store.delete(message.id._serialized);
          return Promise.resolve(1);
        });
      },
      sendStarMsgs: (_chat: unknown, [message]: Held[], star: boolean) =>
        oneAtATime('sendStarMsgs', () => {
          if (page.failing?.includes(keyOf(message))) return Promise.reject(new Error('star messages failed'));
          done.push(`${star ? 'star' : 'unstar'} ${keyOf(message)}`);
          message.star = star;
          return Promise.resolve();
        }),
    };
    const event = (run: () => Promise<unknown>) => void run().catch(() => undefined);
    const mayRevoke = (message: Held) => !page.onlyForMe && message.type !== 'revoked';
    const modules: Record<string, unknown> = {
      WAWebCollections: {
        Msg: {
          get: (id: string) => (id.endsWith('_C') ? undefined : store.get(id)),
          getMessagesById: (ids: string[]) =>
            Promise.resolve({ messages: ids.map(id => store.get(id)).filter(Boolean) }),
        },
        Chat: { get: () => undefined, find: () => Promise.resolve(chat) },
      },
      WAWebChatSendMessages: actions,
      WAWebNewsletterRevokeMsgAction: {
        sendNewsletterRevokeMsgs: (_chat: unknown, list: Held[]) =>
          tick().then(() => list.map(m => revokeOne(m, 'revoke post'))),
      },
      WAWebChatGetters: { getIsNewsletter: () => chatId === CHANNEL },
      WAWebMsgActionCapability: {
        canSenderRevokeMsg: mayRevoke,
        canAdminRevokeMsg: () => false,
        canStarMsg: () => !page.noStar,
      },
      // What the library calls: an event, whose listener runs the action for the page's toast.
      WAWebCmd: {
        Cmd: {
          sendRevokeMsgs: (c: unknown, record: { list: Held[] }) => event(() => actions.sendRevokeMsgs(c, record)),
          sendDeleteMsgs: (_c: unknown, record: { list: Held[] }) => event(() => actions.sendDeleteMsgs({ record })),
          sendStarMsgs: (c: unknown, list: Held[]) => event(() => actions.sendStarMsgs(c, list, true)),
          sendUnstarMsgs: (c: unknown, list: Held[]) => event(() => actions.sendStarMsgs(c, list, false)),
        },
      },
    };
    for (const name of page.without ?? []) delete modules[name];
    g.window = { Debug: { VERSION: '2.3000.1060640977' }, require: (name: string) => modules[name] };
    LoadUtils();
    return { done, store, settled: async () => void (await tick(), await tick(), await tick()) };
  };

  /** A ready adapter whose chat lists the three messages: the library's own `Message`, whose calls run in the page. */
  const adapterOnThatPage = (chatId = CHAT, idField = '_serialized') => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    const client = {
      getChatById: jest.fn(),
      pupPage: {
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
    };
    const messages = ['A', 'B', 'C'].map(key =>
      Object.assign(Object.create(Message.prototype) as object, {
        client,
        id: { [idField]: `true_${chatId}_${key}`, id: key },
        fromMe: true,
        to: chatId,
      }),
    );
    client.getChatById.mockResolvedValue({ fetchMessages: jest.fn().mockResolvedValue(messages) });
    (adapter as unknown as { client: unknown }).client = client;
    return { adapter, messages, client };
  };

  const CHANGES = [
    {
      what: 'a deletion for everyone',
      does: 'revoke',
      run: (a: WhatsAppWebJsAdapter, k: string) => a.deleteMessage(CHAT, k, true),
    },
    {
      what: 'a deletion for this account',
      does: 'delete',
      run: (a: WhatsAppWebJsAdapter, k: string) => a.deleteMessage(CHAT, k, false),
    },
    { what: 'a star', does: 'star', run: (a: WhatsAppWebJsAdapter, k: string) => a.starMessage(CHAT, k, true) },
    { what: 'an unstar', does: 'unstar', run: (a: WhatsAppWebJsAdapter, k: string) => a.starMessage(CHAT, k, false) },
  ];

  it.each(CHANGES)('makes every one of $what when several are asked for together', async ({ does, run }) => {
    const page = installPage();
    const { adapter } = adapterOnThatPage();

    await Promise.all(['A', 'B', 'C'].map(key => run(adapter, key)));

    expect(page.done).toEqual([`${does} A`, `${does} B`, `${does} C`]);
  });

  // The control: what the library's own calls do on the same page, and what the adapter runs on a build without the
  // functions it calls.
  it('makes one of three through the library, which answers all of them', async () => {
    const page = installPage({ without: ['WAWebNewsletterRevokeMsgAction'] });
    const { adapter } = adapterOnThatPage();

    await Promise.all(['A', 'B', 'C'].map(key => adapter.deleteMessage(CHAT, key, true)));
    await page.settled();

    expect(page.done).toEqual(['revoke A']);
  });

  it.each([
    ['WAWebChatSendMessages', false],
    ['WAWebMsgActionCapability', false],
    ['WAWebChatGetters', false],
    ['WAWebCollections', false],
  ])('runs the library’s own call on a build without %s', async name => {
    installPage({ without: [name] });
    const { adapter, messages } = adapterOnThatPage();
    const own = { delete: jest.fn(), star: jest.fn(), unstar: jest.fn() };
    Object.assign(messages[0], own);

    await adapter.deleteMessage(CHAT, 'A', false);
    await adapter.deleteMessage(CHAT, 'A', true);
    await adapter.starMessage(CHAT, 'A', true);
    await adapter.starMessage(CHAT, 'A', false);

    expect(own.delete.mock.calls).toEqual([[false], [true]]);
    expect(own.star).toHaveBeenCalledTimes(1);
    expect(own.unstar).toHaveBeenCalledTimes(1);
  });

  it('answers a 503 for a deletion for everyone the page did not complete, and still makes the one behind it', async () => {
    const page = installPage({ revokeAnswers: { A: 'ERROR_NETWORK' } });
    const { adapter } = adapterOnThatPage();

    const [first, second] = await Promise.allSettled(['A', 'B'].map(key => adapter.deleteMessage(CHAT, key, true)));

    expect(first).toMatchObject({ status: 'rejected', reason: expect.any(EngineTransportError) as unknown });
    expect((first as PromiseRejectedResult).reason).toMatchObject({
      message: expect.stringContaining('(ERROR_NETWORK)') as unknown,
    });
    expect(second.status).toBe('fulfilled');
    expect(page.done).toEqual(['revoke B']);
  });

  it('answers a 503 for a deletion for this account that removed nothing', async () => {
    const page = installPage({ failing: ['A'] });

    await expect(adapterOnThatPage().adapter.deleteMessage(CHAT, 'A', false)).rejects.toBeInstanceOf(
      EngineTransportError,
    );
    expect(page.done).toEqual([]);
  });

  it('does not hand a star that failed to the one behind it', async () => {
    const page = installPage({ failing: ['A'] });
    const { adapter } = adapterOnThatPage();

    const [first, second] = await Promise.allSettled(['A', 'B'].map(key => adapter.starMessage(CHAT, key, true)));

    expect(first).toMatchObject({ reason: expect.any(EngineTransportError) as unknown });
    expect(second.status).toBe('fulfilled');
    expect(page.done).toEqual(['star B']);
  });

  it('refuses a star WhatsApp Web does not let the account set', async () => {
    const page = installPage({ noStar: true });

    await expect(adapterOnThatPage().adapter.starMessage(CHAT, 'A', true)).rejects.toBeInstanceOf(EngineRefusedError);
    expect(page.done).toEqual([]);
  });

  it('deletes a message the account cannot delete for everyone for this account alone', async () => {
    const page = installPage({ onlyForMe: true });
    const { adapter } = adapterOnThatPage();

    await Promise.all(['A', 'B'].map(key => adapter.deleteMessage(CHAT, key, true)));

    expect(page.done).toEqual(['delete A', 'delete B']);
  });

  it.each([
    [true, false],
    [true, true],
    [false, false],
  ])(
    'takes a second deletion of one message as made by the first (for everyone: %s, notice: %s)',
    async (all, keepsNotice) => {
      const page = installPage({ keepsNotice });
      const { adapter } = adapterOnThatPage();

      await expect(
        Promise.all([adapter.deleteMessage(CHAT, 'A', all), adapter.deleteMessage(CHAT, 'A', all)]),
      ).resolves.toHaveLength(2);
      expect([...new Set(page.done)]).toEqual([`${all ? 'revoke' : 'delete'} A`]);
    },
  );

  it('waits for one running call once, on a page that keeps its promise', async () => {
    const page = installPage({ keepsPromise: true });
    const { adapter } = adapterOnThatPage();

    await adapter.starMessage(CHAT, 'A', true);
    await expect(adapter.starMessage(CHAT, 'B', true)).resolves.toBeUndefined();
    expect(page.done).toEqual(['star A']);
  });

  it('deletes channel posts through the channel’s own revoke', async () => {
    const page = installPage({ chatId: CHANNEL, revokeAnswers: { B: 'ERROR_CANCELLED', C: 'ERROR_NETWORK' } });
    const { adapter } = adapterOnThatPage(CHANNEL);

    await expect(adapter.deleteMessage(CHANNEL, 'A', true)).resolves.toMatchObject({ id: `true_${CHANNEL}_A` });
    // The page sends no revoke for a post it may not delete, and a repeat is answered the same.
    await expect(adapter.deleteMessage(CHANNEL, 'B', true)).rejects.toBeInstanceOf(EngineRefusedError);
    await expect(adapter.deleteMessage(CHANNEL, 'C', true)).rejects.toBeInstanceOf(EngineTransportError);
    expect(page.done).toEqual(['revoke post A']);
  });

  it('finds the message by the id a build renamed the field of', async () => {
    const page = installPage();

    await adapterOnThatPage(CHAT, '$1').adapter.deleteMessage(CHAT, 'A', true);

    expect(page.done).toEqual(['revoke A']);
  });

  it('answers a message the page no longer holds with a 404, and with the 409 when a reload emptied the page', async () => {
    const page = installPage();
    const { adapter, client } = adapterOnThatPage();
    page.store.clear();

    await expect(adapter.deleteMessage(CHAT, 'A', true)).rejects.toBeInstanceOf(MessageNotFoundError);
    await expect(adapter.starMessage(CHAT, 'A', true)).rejects.toBeInstanceOf(MessageNotFoundError);

    // The page told of a navigation once the call had started.
    const { lifecycle } = adapter as unknown as { lifecycle: { stampedNavigations: () => number } };
    jest.spyOn(lifecycle, 'stampedNavigations').mockImplementation(() => client.getChatById.mock.calls.length);
    await expect(adapter.deleteMessage(CHAT, 'A', true)).rejects.toBeInstanceOf(EnginePageReloadingError);
  });
});
