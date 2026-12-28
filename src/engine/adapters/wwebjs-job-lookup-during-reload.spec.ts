import { EventEmitter } from 'events';
import { Client, MessageTypes } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { WwebjsLifecycle } from './wwebjs-lifecycle';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EnginePageReloadingError, ENGINE_PAGE_RELOADING } from '../../common/errors/engine-page-reloading.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { deleteGroupPictureInPage, joinInviteInPage, readInviteInfoInPage, revokeInviteInPage } from './wwebjs-groups';
import { readStatusSetterInPage } from './wwebjs-profile';
import { pinInPage } from './wwebjs-page-writes';

// The library declares its message as a type only.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Message } = require('whatsapp-web.js') as { Message: new (client: unknown, data: object) => object };

/**
 * A page function that finds no job answers `'missing'`, and the adapter turns that into the 501 of a build that lacks
 * the job. A document a reload has just opened answers the same, because its modules are not defined yet, so a call that
 * a navigation lands on was told its build had no job, which a client reads as final. The navigation is stamped by the
 * time the answer comes back, so the answer is the retryable 409 then; with no navigation it stays the 501.
 */
describe('a page that finds no job while a navigation lands on the call', () => {
  const GROUP = '120363000000000001@g.us';
  const OWN = '628000000001@c.us';
  const CHAT = '628111@c.us';
  const MESSAGE_ID = 'true_628111@c.us_ABC';
  const g = globalThis as unknown as { window?: unknown };

  beforeEach(() => {
    // The lifecycle warns of every navigation it stamps.
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete g.window;
    jest.restoreAllMocks();
  });

  const wire = () => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 'sess-missing-job', sessionDataPath: './data/sessions' });
    const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn() });
    const group = { id: { _serialized: GROUP }, isGroup: true, participants: [], groupMetadata: {} };
    const chat = {
      id: { _serialized: CHAT },
      fetchMessages: jest.fn().mockResolvedValue([{ id: { _serialized: MESSAGE_ID, id: 'ABC' } }]),
    };
    const client = Object.assign(new EventEmitter(), {
      info: { wid: { _serialized: OWN, user: '628000000001' } },
      pupBrowser: new EventEmitter(),
      pupPage,
      getChatById: jest.fn((id: string) => Promise.resolve(id === GROUP ? group : chat)),
    }) as unknown as EventEmitter & Record<string, unknown>;
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    const lifecycle = (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle;
    lifecycle.attachPuppeteerLifecycleListeners();
    /**
     * The page function as it runs on a document that has `require` and no module yet. With `navigates` the page
     * tells of its navigation as the call is released, which is when it runs on the new document.
     */
    const onBootingDocument = (helper: unknown, navigates: boolean) =>
      pupPage.evaluate.mockImplementation((fn: (...a: unknown[]) => unknown, ...args: unknown[]) => {
        // Anything else asked of the page is the lifecycle's own read of the helpers after the navigation.
        if (fn !== helper) return Promise.resolve(false);
        if (navigates) pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
        g.window = { require: () => undefined };
        return Promise.resolve().then(() => fn(...args));
      });
    return { adapter, lifecycle, onBootingDocument };
  };
  type Wire = ReturnType<typeof wire>;

  const SITES: Array<[string, unknown, (w: Wire) => Promise<unknown>]> = [
    ['the invite revoke', revokeInviteInPage, w => w.adapter.revokeGroupInviteCode(GROUP)],
    ['the group join', joinInviteInPage, w => w.adapter.joinGroupViaInviteCode('CODE')],
    ['the invite preview', readInviteInfoInPage, w => w.adapter.getGroupJoinInfo('CODE')],
    ['the group picture delete', deleteGroupPictureInPage, w => w.adapter.deleteGroupPicture(GROUP)],
    ['the own picture delete', deleteGroupPictureInPage, w => w.adapter.deleteProfilePicture()],
    ['the About probe', readStatusSetterInPage, w => w.adapter.setProfileStatus('hello')],
    ['the pin', pinInPage, w => w.adapter.pinMessage(CHAT, MESSAGE_ID, 0)],
    ['the unpin', pinInPage, w => w.adapter.unpinMessage(CHAT, MESSAGE_ID)],
  ];

  it.each(SITES)('%s answers the retryable 409 when a navigation was stamped', async (_site, helper, call) => {
    const w = wire();
    w.onBootingDocument(helper, true);

    const error = (await call(w).catch((e: unknown) => e)) as EnginePageReloadingError;

    expect(w.lifecycle.stampedNavigations()).toBe(1);
    expect(error).toBeInstanceOf(EnginePageReloadingError);
    expect(error.getResponse()).toMatchObject({ statusCode: 409, code: ENGINE_PAGE_RELOADING });
  });

  it.each(SITES)(
    '%s stays the 501 of a build without the job when no navigation was stamped',
    async (_site, helper, call) => {
      const w = wire();
      w.onBootingDocument(helper, false);

      const error = await call(w).catch((e: unknown) => e);

      expect(w.lifecycle.stampedNavigations()).toBe(0);
      expect(error).toBeInstanceOf(EngineNotSupportedError);
    },
  );
});

/**
 * The library looks the message up again for every action on it, and answers nothing when the page does not hold it: an
 * edit, a pin, the receipts and the file read as refused or not found, and a reaction, a vote and a status deletion as
 * done. A document a reload has just opened holds no message yet either, so the answer is the retryable 409 then.
 */
describe('a message the page does not hold when a navigation lands on the call', () => {
  const CHAT = '628111@c.us';
  const MESSAGE_ID = 'true_628111@c.us_ABC';
  const g = globalThis as unknown as { window?: unknown };

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete g.window;
    jest.restoreAllMocks();
  });

  const OWN_STATUS = 'true_status@broadcast_HELD';
  const status = { id: { fromMe: true, remote: { isStatus: () => true } }, t: 1 };
  const modules: Record<string, unknown> = {
    WAWebCollections: {
      Msg: {
        get: (id: string) => (id === OWN_STATUS ? status : undefined),
        getMessagesById: () => Promise.resolve({ messages: [] }),
      },
      Reactions: { find: () => Promise.resolve(undefined) },
      Status: { getMyStatus: () => ({}) },
    },
    WAWebSendPinMessageAction: { sendPinInChatMsg: ({ msg }: { msg: unknown }) => Promise.resolve(msg) },
    'WAWebProtobufsE2E.pb': { Message$PinInChatMessage$Type: { PIN_FOR_ALL: 1, UNPIN_FOR_ALL: 2 } },
    WAWebPinMsgConstants: { getPinExpiryOption: () => 1 },
    WAWebRevokeStatusAction: { sendStatusRevokeMsgAction: () => Promise.resolve('OK') },
    WAWebUserPrefsMultiDevice: { getPairingTimestamp: () => 10 },
  };

  /** An adapter that found the message, on a page without it, which navigates as the `at`th call to it runs. */
  const adapterOver = (navigation: 'none' | 'inside the document' | 'reload', at: number): WhatsAppWebJsAdapter => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 'sess-lost-message', sessionDataPath: './data/sessions' });
    const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn() });
    const client = Object.assign(Object.create(Client.prototype) as object, {
      info: { wid: { _serialized: '628000000001@c.us', user: '628000000001' } },
      pupBrowser: new EventEmitter(),
      pupPage,
    });
    const message = new Message(client, {
      id: { _serialized: MESSAGE_ID, id: 'ABC', fromMe: true },
      from: '628000000001@c.us',
      to: CHAT,
      type: MessageTypes.POLL_CREATION,
      hasReaction: true,
    });
    const chat = { id: { _serialized: CHAT }, fetchMessages: () => Promise.resolve([message]) };
    Object.assign(client, { getChatById: () => Promise.resolve(chat) });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    let callsLeft = navigation === 'none' ? 0 : at;
    pupPage.evaluate.mockImplementation(async (fn: (...a: unknown[]) => unknown, ...args: unknown[]) => {
      if (callsLeft > 0 && --callsLeft === 0) {
        // The adapter asks the page for the helpers as this lands, ahead of the call below.
        pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
      }
      await Promise.resolve();
      g.window = {
        require: (name: string) => modules[name],
        ...(navigation === 'reload' ? {} : { WWebJS: { getMessageModel: (held: unknown) => held } }),
      };
      const answer: unknown = await fn(...args);
      await new Promise(setImmediate);
      return answer;
    });
    return adapter;
  };

  // What it answers with no reload, and which of its calls to the page acts on the message.
  const SITES: Array<[string, (adapter: WhatsAppWebJsAdapter) => Promise<unknown>, unknown, number]> = [
    ['an edit', a => a.editMessage(CHAT, MESSAGE_ID, 'new text'), EngineRefusedError, 1],
    ['a pin', a => a.pinMessage(CHAT, MESSAGE_ID, 86400), EngineRefusedError, 1],
    ['an unpin', a => a.unpinMessage(CHAT, MESSAGE_ID), EngineRefusedError, 1],
    ['a vote', a => a.votePoll(CHAT, MESSAGE_ID, []), undefined, 1],
    ['a reaction', a => a.reactToMessage(CHAT, MESSAGE_ID, '+'), undefined, 1],
    ['the reactions', a => a.getMessageReactions(CHAT, MESSAGE_ID), [], 1],
    ['the receipts', a => a.getMessageReceipts(CHAT, MESSAGE_ID), MessageNotFoundError, 1],
    ['the file of a message', a => a.findMessageMedia(CHAT, MESSAGE_ID), MessageNotFoundError, 1],
    ['a status deletion', a => a.deleteStatus('true_status@broadcast_ABC'), undefined, 3],
    ['a status deletion with no record', a => a.deleteStatus(OWN_STATUS), EngineNotSupportedError, 2],
  ];

  it.each(SITES)('%s answers the retryable 409 after a reload', async (_site, call, _answer, at) => {
    await expect(call(adapterOver('reload', at))).rejects.toBeInstanceOf(EnginePageReloadingError);
  });

  it.each(SITES)('%s keeps its answer with no reload', async (_site, call, answer, at) => {
    for (const navigation of ['none', 'inside the document'] as const) {
      const result = await call(adapterOver(navigation, at)).catch((error: unknown) => error);
      if (typeof answer === 'function') expect(result).toBeInstanceOf(answer);
      else expect(result).toEqual(answer);
    }
  });
});
