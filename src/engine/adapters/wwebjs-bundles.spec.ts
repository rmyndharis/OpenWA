import { EventEmitter } from 'events';
import * as wwebjs from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { hasFunctionInPage, loadBundleInPage } from './wwebjs-bundles';
import { type WwebjsLifecycle } from './wwebjs-lifecycle';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineNotSentError, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

// The library's own page code, which `LoadUtils` installs as `window.WWebJS`, and its own `Client` and `Message` calls.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils') as { LoadUtils: () => void };
type Call = (this: unknown, ...args: unknown[]) => Promise<unknown>;
const { Client, Message } = wwebjs as unknown as {
  Client: { prototype: Record<'createCallLink' | 'setDisplayName' | 'revokeStatusMessage', Call> };
  Message: { prototype: object };
};

/**
 * WhatsApp Web `2.3000.1059955095` defines four functions whatsapp-web.js calls only once the bundle of a screen has
 * loaded, which on a gateway nobody opens. The library requires their modules without asking, so forwarding a message,
 * creating a call link, changing the profile name and deleting a status died in the page with a TypeError and answered
 * a bare 500. The adapter now loads the bundle first.
 *
 * The page below is as strict as that build, read off a live one: `require` answers `undefined` for a module the page
 * has not defined, each screen has a loadable that is defined at rest, only the one of the forward screen exports
 * `requireBundle`, and the others are loaded by the entry they name, through `JSResource`. The library's own calls run
 * against it.
 */
describe('whatsapp-web.js calls whose function sits in a lazy bundle', () => {
  const SOURCE = '628111111111@c.us';
  const GROUP = '120363000000000001@g.us';
  const MESSAGE_ID = 'false_628111111111@c.us_ABC';
  const STATUS_ID = 'true_status@broadcast_DEF';
  const START = 1_829_000_000_000;
  const g = globalThis as unknown as { window?: Record<string, unknown> };

  const forwardMessages = jest.fn();
  const createEventCallLink = jest.fn();
  const setPushname = jest.fn();
  const sendStatusRevokeMsgAction = jest.fn();

  interface Route {
    run: (adapter: WhatsAppWebJsAdapter) => Promise<unknown>;
    answer: unknown;
    /** The module the library requires, and the function it calls in it. */
    module: string;
    name: string;
    fn: jest.Mock;
    calledWith: unknown[];
    loadable: string;
    /** What the page is asked to load: the loadable's own `requireBundle`, or the entry. */
    load: string;
    bundle: string;
    unsupported: RegExp;
  }

  const forwarded = { id: { _serialized: `true_${GROUP}_COPY` }, timestamp: 1_798_000_000, isForwarded: true };
  const message = { id: { _serialized: MESSAGE_ID, fromMe: false, remote: { isStatus: () => false } } };
  const status = { id: { _serialized: STATUS_ID, fromMe: true, remote: { isStatus: () => true } } };
  const contactStatus = { id: { _serialized: 'theirs', fromMe: false, remote: { isStatus: () => true } } };
  const myStatus = { id: 'status@broadcast' };
  const chat = { id: GROUP };

  const routes: Record<string, Route> = {
    'a forward': {
      run: a => a.forwardMessage(SOURCE, GROUP, MESSAGE_ID),
      answer: { id: forwarded.id._serialized, timestamp: forwarded.timestamp },
      module: 'WAWebChatForwardMessage',
      name: 'forwardMessages',
      fn: forwardMessages,
      calledWith: [{ chat, msgs: [message], multicast: true, includeCaption: true, appendedText: undefined }],
      loadable: 'WAWebForwardMessageFlowLoadable',
      load: 'requireBundle',
      bundle: 'forward message',
      unsupported: /forwardMessage\(no forward action on this build\)/,
    },
    'a call link': {
      run: a => a.createCallLink('audio', START),
      answer: 'https://call.whatsapp.com/voice/TOKEN',
      module: 'WAWebGenerateEventCallLink',
      name: 'createEventCallLink',
      fn: createEventCallLink,
      calledWith: [START / 1000, 'voice'],
      loadable: 'WAWebEventsCreateEventModalFlowLoadable',
      load: 'WAWebEventsCreateEventModalFlow.react',
      bundle: 'call link',
      unsupported: /createCallLink\(no call link action on this build\)/,
    },
    'a profile name': {
      run: a => a.setProfileName('ACME'),
      answer: undefined,
      module: 'WAWebSetPushnameConnAction',
      name: 'setPushname',
      fn: setPushname,
      calledWith: ['ACME'],
      loadable: 'WAWebProfileDrawerLoadable',
      load: 'WAWebProfileDrawer.react',
      bundle: 'profile',
      unsupported: /setProfileName\(no name action on this build\)/,
    },
    'a status deletion': {
      run: a => a.deleteStatus(STATUS_ID),
      answer: undefined,
      module: 'WAWebRevokeStatusAction',
      name: 'sendStatusRevokeMsgAction',
      fn: sendStatusRevokeMsgAction,
      calledWith: [myStatus, status],
      loadable: 'WAWebStatusDrawerFlowLoadable',
      load: 'WAWebStatusDrawerFlow.react',
      bundle: 'status',
      unsupported: /deleteStatus\(no revoke action on this build\)/,
    },
  };
  const all = Object.entries(routes);

  beforeEach(() => {
    forwardMessages.mockReset().mockResolvedValue([]);
    createEventCallLink.mockReset().mockResolvedValue('https://call.whatsapp.com/voice/TOKEN');
    setPushname.mockReset().mockResolvedValue(undefined);
    sendStatusRevokeMsgAction.mockReset().mockResolvedValue('OK');
  });

  afterEach(() => {
    delete g.window;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** What a bundle defines once it has loaded: the module the library requires. */
  const bundleOf = (route: Route): Record<string, unknown> => ({ [route.module]: { [route.name]: route.fn } });

  /**
   * A booted page at rest, whose bundles define their function when they load. `opened` is a page whose screens were
   * opened before, `empty` a build whose bundles define none of the four, `without` the modules a build does not have,
   * and `load` replaces the load itself, handed what defines the function. `loads` lists what the page was asked to load.
   */
  const page = (
    opts: {
      opened?: boolean;
      empty?: boolean;
      without?: string[];
      load?: (define: () => void) => Promise<void>;
    } = {},
  ) => {
    const loads: string[] = [];
    const defined: Record<string, unknown> = {
      WAWebConnModel: { Conn: { canSetMyPushname: () => true } },
      WAWebWidFactory: { createWid: (id: string) => id },
      WAWebCollections: {
        Chat: { get: (id: string) => (id === GROUP ? chat : undefined) },
        Status: { getMyStatus: () => myStatus },
        Msg: {
          get: (id: string) => ({ [MESSAGE_ID]: message, [STATUS_ID]: status, theirs: contactStatus })[id],
          getMessagesById: () => Promise.resolve({ messages: [] }),
        },
      },
    };
    const load = (name: string): Promise<void> => {
      loads.push(name);
      const route = all.find(([, r]) => r.load === name)?.[1];
      // An entry the page does not know never settles: only a script that ran resolves the load.
      if (!route) return new Promise(() => undefined);
      const define = () => void Object.assign(defined, bundleOf(route));
      if (opts.load) return opts.load(define);
      if (!opts.empty) define();
      return Promise.resolve();
    };
    Object.assign(defined, {
      JSResource: (entry: string) => ({ load: () => load(entry) }),
      WAWebForwardMessageFlowLoadable: {
        ForwardMessageFlowLoadable: () => undefined,
        requireBundle: () => load('requireBundle'),
      },
      WAWebEventsCreateEventModalFlowLoadable: { EventsCreateEventModalFlowLoadable: () => undefined },
      // The component is the module itself.
      WAWebProfileDrawerLoadable: Object.assign(() => undefined, { displayName: 'ProfileDrawerLoadable' }),
      WAWebStatusDrawerFlowLoadable: {
        StatusDrawerFlowLoadable: () => undefined,
        renderStatusDrawerLoading: () => undefined,
      },
    });
    if (opts.opened) for (const [, route] of all) Object.assign(defined, bundleOf(route));
    for (const name of opts.without ?? []) delete defined[name];
    g.window = { require: (name: string) => defined[name] };
    LoadUtils();
    return { loads };
  };

  /** A ready adapter whose client runs the library's own calls in that page. */
  const adapterOnThatPage = () => {
    const pupPage = Object.assign(new EventEmitter(), {
      evaluate: jest.fn((fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a))),
      isClosed: () => false,
    });
    const client = Object.assign(new EventEmitter(), {
      pupBrowser: Object.assign(new EventEmitter(), { connected: true }),
      pupPage,
    }) as unknown as Record<string, unknown>;
    for (const name of ['createCallLink', 'setDisplayName', 'revokeStatusMessage'] as const) {
      client[name] = (...args: unknown[]) => Client.prototype[name].apply(client, args);
    }
    const toForward = Object.assign(Object.create(Message.prototype) as object, {
      client,
      id: { _serialized: MESSAGE_ID, id: 'ABC' },
    });
    client.getChatById = jest.fn((id: string) =>
      Promise.resolve({
        // The destination holds one more copy for each time the page has forwarded the message.
        fetchMessages: () =>
          Promise.resolve(
            id === SOURCE
              ? [toForward]
              : forwardMessages.mock.calls.map((_call, n) =>
                  n === 0 ? forwarded : { ...forwarded, id: { _serialized: `COPY${n}` } },
                ),
          ),
      }),
    );
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    return { adapter, pupPage };
  };

  /** Let a call reach the load before a faked clock runs, or its timer would be set after the time has passed. */
  const reachTheLoad = async () => {
    for (let turn = 0; turn < 200 && jest.getTimerCount() === 0; turn++) await Promise.resolve();
  };

  const failureOf = (attempt: Promise<unknown>): Promise<unknown> =>
    attempt.then(
      () => {
        throw new Error('expected the call to fail');
      },
      (error: unknown) => error,
    );

  describe.each(all)('%s', (_what, route) => {
    it('loads the bundle once, then answers what the library call answers', async () => {
      const { loads } = page();
      const { adapter } = adapterOnThatPage();

      await expect(route.run(adapter)).resolves.toEqual(route.answer);
      expect(loads).toEqual([route.load]);
      expect(route.fn).toHaveBeenCalledTimes(1);
      expect(route.fn).toHaveBeenCalledWith(...route.calledWith);

      // The page keeps what it loaded.
      await route.run(adapter);
      expect(loads).toEqual([route.load]);
    });

    it('loads nothing on a page that has the function already', async () => {
      const { loads } = page({ opened: true });

      await expect(route.run(adapterOnThatPage().adapter)).resolves.toEqual(route.answer);
      expect(loads).toEqual([]);
    });

    it('answers 501 when the bundle does not define the function', async () => {
      const { loads } = page({ empty: true });

      const failure = await failureOf(route.run(adapterOnThatPage().adapter));

      expect(failure).toBeInstanceOf(EngineNotSupportedError);
      expect((failure as Error).message).toMatch(route.unsupported);
      expect(loads).toEqual([route.load]);
    });

    // The page would ask WhatsApp's servers for an entry it does not know, so a build without the screen is not asked.
    it('answers 501 and asks the page for no entry when the build has no such screen', async () => {
      const { loads } = page({ without: [route.loadable] });

      const failure = await failureOf(route.run(adapterOnThatPage().adapter));

      expect(failure).toBeInstanceOf(EngineNotSupportedError);
      expect((failure as Error).message).toMatch(route.unsupported);
      expect(loads).toEqual([]);
    });

    it('answers the retryable 503, marked not sent, when the load rejects, and loads again on the next call', async () => {
      page({ load: () => Promise.reject(new Error('chunk failed')) });
      const { adapter } = adapterOnThatPage();

      const failure = await failureOf(route.run(adapter));

      expect(failure).toBeInstanceOf(EngineNotSentError);
      expect((failure as Error).message).toBe(`WhatsApp Web did not load the ${route.bundle} bundle`);
      expect(provesNothingSent(failure)).toBe(true);
      expect(route.fn).not.toHaveBeenCalled();

      page();
      await expect(route.run(adapter)).resolves.toEqual(route.answer);
    });

    it('waits for a load that takes almost ten seconds', async () => {
      jest.useFakeTimers();
      page({
        load: define =>
          new Promise(resolve => {
            setTimeout(() => {
              define();
              resolve();
            }, 9_999);
          }),
      });
      const settled = expect(route.run(adapterOnThatPage().adapter)).resolves.toEqual(route.answer);

      await reachTheLoad();
      await jest.advanceTimersByTimeAsync(9_999);

      await settled;
      expect(route.fn).toHaveBeenCalledTimes(1);
    });

    it('answers the retryable 503 when the load is still pending after ten seconds', async () => {
      jest.useFakeTimers();
      page({ load: () => new Promise(() => undefined) });
      const settled = expect(route.run(adapterOnThatPage().adapter)).rejects.toBeInstanceOf(EngineNotSentError);

      await reachTheLoad();
      await jest.advanceTimersByTimeAsync(10_000);

      await settled;
      expect(route.fn).not.toHaveBeenCalled();
    });

    // A document that a reload has just opened has not defined its modules yet: its answer says nothing of the build.
    it('answers the retryable 409 when the page reloaded under the load', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      page({ empty: true });
      const { adapter, pupPage } = adapterOnThatPage();
      const evaluate = pupPage.evaluate.getMockImplementation()!;
      pupPage.evaluate.mockImplementation((fn, ...args) => {
        if (fn === (loadBundleInPage as unknown)) {
          delete (g.window as { WWebJS?: unknown }).WWebJS;
          pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
        }
        return evaluate(fn, ...args);
      });

      const failure = await failureOf(route.run(adapter));

      expect(failure).toBeInstanceOf(EnginePageReloadingError);
      expect(provesNothingSent(failure)).toBe(true);
      expect(route.fn).not.toHaveBeenCalled();
    });

    it('answers the not-ready 409, before the library call, when the session went away while the bundle loaded', async () => {
      page();
      const { adapter, pupPage } = adapterOnThatPage();
      const evaluate = pupPage.evaluate.getMockImplementation()!;
      pupPage.evaluate.mockImplementation((fn, ...args) => {
        if (fn === (loadBundleInPage as unknown)) {
          (adapter as unknown as { status: EngineStatus }).status = EngineStatus.DISCONNECTED;
        }
        return evaluate(fn, ...args);
      });

      await expect(route.run(adapter)).rejects.toBeInstanceOf(EngineNotReadyError);
      expect(route.fn).not.toHaveBeenCalled();
    });

    it.each([
      ['died', new Error('Protocol error (Runtime.callFunctionOn): Target closed')],
      [
        'did not answer in time',
        new Error(
          "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
        ),
      ],
    ])('sends nothing and says so when the page %s under the check', async (how, raised) => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      page();
      const { adapter, pupPage } = adapterOnThatPage();
      pupPage.evaluate.mockImplementation(fn => {
        if (fn === (hasFunctionInPage as unknown)) return Promise.reject(raised);
        throw new Error('nothing may run after the check failed');
      });

      const failure = await failureOf(route.run(adapter));

      // A forward answers a page that died as every other read before a send does, with the not-ready 409.
      const notReady = how === 'died' && route.fn === forwardMessages;
      expect(failure).toBeInstanceOf(notReady ? EngineNotReadyError : EngineNotSentError);
      expect(provesNothingSent(failure)).toBe(true);
      expect(route.fn).not.toHaveBeenCalled();
    });
  });

  // The 404 comes first: a message that is not there needs no bundle.
  it('loads nothing for a forward of a message that is not in the chat', async () => {
    const { loads } = page();

    await expect(adapterOnThatPage().adapter.forwardMessage(SOURCE, GROUP, 'unknown')).rejects.toMatchObject({
      status: 404,
    });
    expect(loads).toEqual([]);
  });

  describe('what deleting a status answers', () => {
    // `sendStatusRevokeMsgAction` never throws: it resolves `OK`, or a code when the revoke did not go through.
    it.each(['ERROR_UNKNOWN', 'ERROR_NETWORK'])(
      'answers the retryable 503 when WhatsApp Web reports that the revoke failed with %s',
      async code => {
        page();
        sendStatusRevokeMsgAction.mockResolvedValue(code);

        const failure = await failureOf(adapterOnThatPage().adapter.deleteStatus(STATUS_ID));

        expect(failure).toBeInstanceOf(EngineTransportError);
        expect((failure as Error).message).toContain(code);
        expect(provesNothingSent(failure)).toBe(false);
      },
    );
  });

  // The library answers these before it needs the function, so what became of the bundle does not matter to them.
  describe.each([
    ['whose bundle loads', {}],
    ['whose bundle fails to load', { load: () => Promise.reject(new Error('chunk failed')) }],
    ['of a build without the screens', { without: all.map(([, route]) => route.loadable) }],
  ])('on a page %s', (_what, opts) => {
    it('keeps the 200 of a status deletion for an id the page does not hold', async () => {
      page(opts);

      await expect(adapterOnThatPage().adapter.deleteStatus('gone')).resolves.toBeUndefined();
      expect(sendStatusRevokeMsgAction).not.toHaveBeenCalled();
    });

    it("keeps the 403 of a status deletion for a contact's status", async () => {
      page(opts);

      await expect(adapterOnThatPage().adapter.deleteStatus('theirs')).rejects.toBeInstanceOf(EngineRefusedError);
      expect(sendStatusRevokeMsgAction).not.toHaveBeenCalled();
    });

    it('keeps the 403 of an account that may not change its name', async () => {
      page(opts);
      (g.window as { require: (m: string) => { Conn: { canSetMyPushname: () => boolean } } }).require(
        'WAWebConnModel',
      ).Conn.canSetMyPushname = () => false;

      await expect(adapterOnThatPage().adapter.setProfileName('ACME')).rejects.toBeInstanceOf(EngineRefusedError);
      expect(setPushname).not.toHaveBeenCalled();
    });
  });

  describe('loadBundleInPage with an entry', () => {
    it('prefers the requireBundle of the loadable', async () => {
      const load = jest.fn();
      const requireBundle = jest.fn().mockResolvedValue(undefined);
      g.window = { require: (name: string) => (name === 'JSResource' ? () => ({ load }) : { requireBundle }) };

      await expect(loadBundleInPage('Loadable', 5_000, 'Entry.react')).resolves.toBe('loaded');
      expect(requireBundle).toHaveBeenCalledTimes(1);
      expect(load).not.toHaveBeenCalled();
    });

    // A loadable is built on that loader, so a page that defines one without the other is a build that loads its screens
    // another way, not a page that is still booting.
    it('answers absent when the build has no resource loader to ask', async () => {
      g.window = { require: (name: string) => (name === 'JSResource' ? undefined : {}) };

      await expect(loadBundleInPage('Loadable', 5_000, 'Entry.react')).resolves.toBe('absent');
    });
  });
});
