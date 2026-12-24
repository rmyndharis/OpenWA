import { Client } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';

/**
 * whatsapp-web.js archives, pins and marks a chat as unread by an event it does not wait for. WhatsApp Web compares the
 * change with the state the chat has at that moment and drops one that changes nothing, so an opposite change asked
 * before the first was stored was dropped, and both were answered as done.
 *
 * The page behaves as build 2.3000.1060640977 does, read off its scripts: a change is in `chat.promises` from the event
 * on and in the chat once it is stored. The calls are the library's own.
 */
describe('a change of a chat is answered once WhatsApp Web has made it', () => {
  const CHAT = '628111222333@c.us';
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
  });

  /** `store` is what WhatsApp Web does with a change it takes: the default stores it a little later. */
  const setup = (store: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 5))) => {
    type Chat = { archive: boolean; pin?: number; unreadCount: number; promises: Record<string, unknown> };
    const chat: Chat = { archive: false, unreadCount: 0, promises: {} };
    // The page's own listener swallows the failure, as it does behind the event.
    const run = (slot: string, apply: () => void, wrap: (promise: Promise<void>) => unknown) => {
      const promise = store()
        .then(apply)
        .finally(() => delete chat.promises[slot]);
      promise.catch(() => undefined);
      chat.promises[slot] = wrap(promise);
    };
    const Cmd = {
      archiveChat: (target: Chat, archive: boolean) => {
        if (target.archive === archive) return;
        run(
          'setArchive',
          () => void (target.archive = archive),
          promise => ({ promise }),
        );
      },
      pinChat: (target: Chat, pin: boolean) =>
        run(
          'setPin',
          () => void (target.pin = pin ? 1_800_000_000 : 0),
          promise => ({ promise }),
        ),
      markChatUnread: (target: Chat) =>
        run(
          'markUnread',
          () => void (target.unreadCount = -1),
          promise => promise,
        ),
    };
    g.window = {
      WWebJS: { getChat: () => Promise.resolve(chat) },
      require: (name: string) =>
        ({ WAWebCmd: { Cmd }, WAWebCollections: { Chat: { getModelsArray: () => [chat] } } })[name],
    };
    const client: Record<string, unknown> = {
      pupBrowser: { connected: true },
      pupPage: {
        isClosed: () => false,
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
      getChatById: () => Promise.resolve({ id: { _serialized: CHAT }, markUnread: () => own('markChatUnread') }),
    };
    type Call = 'archiveChat' | 'unarchiveChat' | 'pinChat' | 'unpinChat' | 'markChatUnread';
    const own = (name: Call): Promise<unknown> =>
      (Client.prototype[name] as (id: string) => Promise<unknown>).call(client, CHAT);
    for (const name of ['archiveChat', 'unarchiveChat', 'pinChat', 'unpinChat'] as const)
      client[name] = () => own(name);

    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    return { adapter, chat };
  };

  it('leaves a chat unarchived that was archived and unarchived right after', async () => {
    const { adapter, chat } = setup();

    await expect(adapter.archiveChat(CHAT, true)).resolves.toBe(true);
    expect(chat.archive).toBe(true);
    await expect(adapter.archiveChat(CHAT, false)).resolves.toBe(true);
    expect(chat.archive).toBe(false);
  });

  it('leaves a chat unpinned that was pinned and unpinned right after', async () => {
    const { adapter, chat } = setup();

    await expect(adapter.pinChat(CHAT, true)).resolves.toBe(true);
    expect(chat.pin).toBeTruthy();
    await expect(adapter.pinChat(CHAT, false)).resolves.toBe(true);
    expect(chat.pin).toBeFalsy();
  });

  it('answers a chat marked as unread once it is', async () => {
    const { adapter, chat } = setup();

    await expect(adapter.markUnread(CHAT)).resolves.toBe(true);
    expect(chat.unreadCount).toBe(-1);
  });

  it('answers the state of a chat that already was as asked', async () => {
    const { adapter } = setup();

    await expect(adapter.archiveChat(CHAT, false)).resolves.toBe(true);
    await expect(adapter.pinChat(CHAT, false)).resolves.toBe(true);
  });

  it.each([
    ['archive', (a: WhatsAppWebJsAdapter) => a.archiveChat(CHAT, true)],
    ['pin', (a: WhatsAppWebJsAdapter) => a.pinChat(CHAT, true)],
    ['unread mark', (a: WhatsAppWebJsAdapter) => a.markUnread(CHAT)],
  ])('answers false when WhatsApp Web did not store the %s', async (_change, act) => {
    const { adapter } = setup(() => Promise.reject(new Error('update chat table failed')));

    await expect(act(adapter)).resolves.toBe(false);
  });

  it('answers for the change it asked for when another one of the chat fails', async () => {
    const { adapter, chat } = setup();
    const pin = Promise.reject(new Error('update chat table failed'));
    pin.catch(() => undefined);
    chat.promises.setPin = { promise: pin };

    await expect(adapter.archiveChat(CHAT, true)).resolves.toBe(true);
  });

  it('answers false for an unpin WhatsApp Web did not store', async () => {
    const { adapter, chat } = setup(() => Promise.reject(new Error('update chat table failed')));
    chat.pin = 1_800_000_000;

    await expect(adapter.pinChat(CHAT, false)).resolves.toBe(false);
  });
});
