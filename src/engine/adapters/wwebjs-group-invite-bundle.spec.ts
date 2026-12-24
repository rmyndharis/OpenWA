import { EventEmitter } from 'events';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { joinInviteInPage } from './wwebjs-groups';
import { loadBundleInPage } from './wwebjs-bundles';
import { type WwebjsLifecycle } from './wwebjs-lifecycle';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

/**
 * On the live WhatsApp Web build the invite jobs are not in the main bundle: `WAWebGroupInviteJob` and
 * `WAWebMexFetchGroupInviteCodeJob` are defined once `requireBundle()` of `WAWebGroupInviteLinkDrawerLoadable` has
 * settled, which the page does when its invite link drawer opens. On a fresh page `require` answers `undefined` for them,
 * which the adapter read as a build without the jobs: reading the invite code, revoking it and joining by code answered
 * 501 on an account that can do all three in WhatsApp Web. The adapter now loads the bundle when the first run found no
 * job, and runs again. A build without the bundle is still the 501, and a load that fails or stays pending is the
 * retryable 503, since it says nothing of the build. The page below defines the jobs only when that load runs.
 */
describe('invite routes on a page that has not loaded the invite link bundle', () => {
  const GROUP = '120363000000000001@g.us';
  const GID = '120363000000000002@g.us';
  const LOADABLE = 'WAWebGroupInviteLinkDrawerLoadable';
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const fetchCode = jest.fn();
  const reset = jest.fn();
  const join = jest.fn();
  // The library's own read, which dies on the same missing module as the page function did.
  const libraryRead = jest.fn();
  const jobs = () => ({
    WAWebMexFetchGroupInviteCodeJob: { fetchMexGroupInviteCode: fetchCode },
    WAWebGroupInviteJob: { resetGroupInviteCode: reset, joinGroupViaInvite: join },
  });

  beforeEach(() => {
    fetchCode.mockReset().mockResolvedValue('CODE');
    reset.mockReset().mockResolvedValue({ code: 'NEWCODE' });
    join.mockReset().mockResolvedValue({ gid: { _serialized: GID } });
    libraryRead
      .mockReset()
      .mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'fetchMexGroupInviteCode')"));
  });

  /**
   * The registry of a page whose invite jobs appear when `requireBundle` runs. `from` is what the load defines, `load`
   * replaces the load itself, and `loadable: false` is a build that has no such loadable (Meta's `require` throws for a
   * module the page has not defined, inside a guard).
   */
  const page = (
    opts: {
      defined?: Record<string, unknown>;
      from?: Record<string, unknown>;
      load?: () => Promise<void>;
      loadable?: boolean;
    } = {},
  ) => {
    const defined: Record<string, unknown> = {
      WAWebWidFactory: { createWid: (id: string) => ({ _serialized: id }) },
      ...opts.defined,
    };
    const requireBundle = jest.fn(
      opts.load ??
        (() => {
          Object.assign(defined, opts.from ?? jobs());
          return Promise.resolve();
        }),
    );
    g.window = {
      require: (name: string) => {
        if (name === LOADABLE && opts.loadable !== false) return { requireBundle };
        if (name in defined) return defined[name];
        throw new Error(`Requiring unknown module "${name}"`);
      },
    };
    return { requireBundle };
  };

  const adapterOnThatPage = () => {
    const chat = {
      id: { _serialized: GROUP },
      isGroup: true,
      participants: [],
      groupMetadata: {},
      getInviteCode: libraryRead,
    };
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = {
      info: { wid: { _serialized: '628000000001@c.us', user: '628000000001' } },
      getChatById: jest.fn().mockResolvedValue(chat),
      pupPage: {
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
    };
    return adapter;
  };

  const routes: [string, (adapter: WhatsAppWebJsAdapter) => Promise<unknown>, unknown, RegExp][] = [
    [
      'reads the invite code',
      adapter => adapter.getGroupInviteCode(GROUP),
      'CODE',
      /getGroupInviteCode\(no invite code job on this build\)/,
    ],
    [
      'revokes the invite code',
      adapter => adapter.revokeGroupInviteCode(GROUP),
      'NEWCODE',
      /revokeGroupInviteCode\(no reset job on this build\)/,
    ],
    [
      'joins by invite code',
      adapter => adapter.joinGroupViaInviteCode('CODE'),
      GID,
      /joinGroupViaInviteCode\(no join job on this build\)/,
    ],
  ];

  describe.each(routes)('when it %s', (_route, run, answer, noJob) => {
    it('loads the bundle once and gives the answer of the job it defines', async () => {
      const { requireBundle } = page();

      await expect(run(adapterOnThatPage())).resolves.toBe(answer);
      expect(requireBundle).toHaveBeenCalledTimes(1);
    });

    it('leaves the bundle alone when the page already has the jobs', async () => {
      const { requireBundle } = page({ defined: jobs() });

      await expect(run(adapterOnThatPage())).resolves.toBe(answer);
      expect(requireBundle).not.toHaveBeenCalled();
    });

    it.each<[string, Parameters<typeof page>[0]]>([
      ['the build has no such loadable', { loadable: false }],
      ['the bundle defines no invite job', { from: {} }],
    ])('keeps the 501 when %s', async (_case, opts) => {
      const { requireBundle } = page(opts);

      const attempt = run(adapterOnThatPage());

      await expect(attempt).rejects.toBeInstanceOf(EngineNotSupportedError);
      await expect(attempt).rejects.toThrow(noJob);
      expect(requireBundle.mock.calls.length).toBeLessThanOrEqual(1);
    });

    // A load that does not come through says nothing of the build, so it is no 501: nothing was asked of WhatsApp and
    // the next call loads again.
    it('answers the retryable 503 when the load rejects, and loads again on the next call', async () => {
      const { requireBundle } = page({ load: () => Promise.reject(new Error('chunk failed')) });
      const adapter = adapterOnThatPage();

      const attempt = run(adapter);

      await expect(attempt).rejects.toBeInstanceOf(EngineTransportError);
      await expect(attempt).rejects.toThrow(/did not load the invite link bundle/);
      expect(libraryRead).not.toHaveBeenCalled();
      expect(requireBundle).toHaveBeenCalledTimes(1);

      page();
      await expect(run(adapter)).resolves.toBe(answer);
    });

    it('answers the retryable 503 when the load is still pending after ten seconds', async () => {
      jest.useFakeTimers();
      page({ load: () => new Promise(() => undefined) });
      const attempt = run(adapterOnThatPage());
      const settled = expect(attempt).rejects.toBeInstanceOf(EngineTransportError);

      // Let the route reach the load before the clock runs, or its timer would be set after the time has passed.
      for (let turn = 0; turn < 200 && jest.getTimerCount() === 0; turn++) await Promise.resolve();
      await jest.advanceTimersByTimeAsync(10_000);

      await settled;
      expect(libraryRead).not.toHaveBeenCalled();
    });
  });

  // A document that a navigation just opened has not defined its modules yet, so its answer says nothing of the build.
  it('loads nothing into a document a navigation opened during the run, and answers the retryable 409', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { requireBundle } = page();
    const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn() });
    const client = Object.assign(new EventEmitter(), { pupBrowser: new EventEmitter(), pupPage });
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions' });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    pupPage.evaluate.mockImplementation((fn: (...a: unknown[]) => unknown, ...args: unknown[]) => {
      // Anything but the join and the bundle load is the lifecycle reading the helpers after the navigation.
      if (fn !== joinInviteInPage && fn !== loadBundleInPage) return Promise.resolve(false);
      if (fn === joinInviteInPage) pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
      return Promise.resolve().then(() => fn(...args));
    });

    await expect(adapter.joinGroupViaInviteCode('CODE')).rejects.toBeInstanceOf(EnginePageReloadingError);
    expect(requireBundle).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
  });

  // A load that fails in a document a reload is booting is the reload's 409, not a 503 that blames the bundle.
  it('answers the retryable 409 when the page reloaded while the bundle failed to load', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    page({ defined: {} });
    const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn() });
    const client = Object.assign(new EventEmitter(), { pupBrowser: new EventEmitter(), pupPage });
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions' });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { callbacks: unknown }).callbacks = {};
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { lifecycle: WwebjsLifecycle }).lifecycle.attachPuppeteerLifecycleListeners();
    pupPage.evaluate.mockImplementation((fn: (...a: unknown[]) => unknown, ...args: unknown[]) => {
      if (fn !== joinInviteInPage && fn !== loadBundleInPage) return Promise.resolve(false);
      if (fn === loadBundleInPage) {
        pupPage.emit('framenavigated', { url: () => 'https://web.whatsapp.com/' });
        return Promise.resolve('failed');
      }
      return Promise.resolve().then(() => fn(...args));
    });

    await expect(adapter.joinGroupViaInviteCode('CODE')).rejects.toBeInstanceOf(EnginePageReloadingError);
    expect(join).not.toHaveBeenCalled();
  });

  describe('loadBundleInPage', () => {
    it('answers loaded once the bundle settled and leaves no timer behind', async () => {
      jest.useFakeTimers();
      page();

      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('loaded');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('answers failed for a document with no require, a page that is reloading', async () => {
      g.window = {};

      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('failed');
    });

    it('answers absent when require throws for the loadable', async () => {
      g.window = {
        require: () => {
          throw new Error('Requiring unknown module');
        },
      };

      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('absent');
    });

    it('answers absent for a loadable with no requireBundle, and for one the page does not define', async () => {
      g.window = { require: () => ({}) };
      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('absent');

      g.window = { require: () => undefined };
      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('absent');
    });

    it('answers failed when requireBundle throws before it returns', async () => {
      g.window = {
        require: () => ({
          requireBundle: () => {
            throw new Error('no loader');
          },
        }),
      };

      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('failed');
    });

    it('answers failed when requireBundle rejects, and leaves no timer behind', async () => {
      jest.useFakeTimers();
      g.window = { require: () => ({ requireBundle: () => Promise.reject(new Error('chunk failed')) }) };

      await expect(loadBundleInPage(LOADABLE, 5_000)).resolves.toBe('failed');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('gives up on a load that stays pending', async () => {
      jest.useFakeTimers();
      g.window = { require: () => ({ requireBundle: () => new Promise(() => undefined) }) };

      const outcome = loadBundleInPage(LOADABLE, 5_000);
      await jest.advanceTimersByTimeAsync(5_000);

      await expect(outcome).resolves.toBe('failed');
    });
  });
});
