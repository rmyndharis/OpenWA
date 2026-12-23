import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { hasFunctionInPage } from './wwebjs-bundles';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineNotSentError, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';

/**
 * On WhatsApp Web `2.3000.1056699981` `WAWebGroupCreateJob` is not in the main bundle: the page defines it once
 * `requireBundle()` of `WAWebNewGroupFlowLoadable` has settled, which it does when the New group screen opens. Without
 * it the library's `createGroup` resolves `CreateGroupError: ...`, and its invitation branch reaches a `Chat.find` the
 * current build cannot run, so the adapter answered 501 (#2186). It now loads the bundle when the page has no job and
 * calls the library without that branch. The page below defines the job only when that load runs.
 */
describe('createGroup on whatsapp-web.js', () => {
  const GID = '120363000000000003@g.us';
  const LOADABLE = 'WAWebNewGroupFlowLoadable';
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /**
   * The registry of a page whose create job appears when `requireBundle` runs. `defined` is a page that already has the
   * job, `defines: false` a bundle that does not define it, `load` replaces the load itself, and `loadable: false` is a
   * build that has no such loadable (Meta's `require` throws for a module the page has not defined, inside a guard).
   */
  const page = (
    opts: { defined?: boolean; defines?: boolean; load?: () => Promise<void>; loadable?: boolean } = {},
  ) => {
    const modules: Record<string, unknown> = opts.defined ? { WAWebGroupCreateJob: { createGroup: jest.fn() } } : {};
    const requireBundle = jest.fn(
      opts.load ??
        (() => {
          if (opts.defines !== false) modules.WAWebGroupCreateJob = { createGroup: jest.fn() };
          return Promise.resolve();
        }),
    );
    g.window = {
      require: (name: string) => {
        if (name === LOADABLE && opts.loadable !== false) return { requireBundle };
        if (name in modules) return modules[name];
        throw new Error(`Requiring unknown module "${name}"`);
      },
    };
    return { requireBundle };
  };

  // What the library resolves for a create: the account itself and an added participant answer 200, a participant whose
  // privacy refuses the add answers 403 and, without the invitation branch, is neither added nor invited.
  const created = (gid: unknown = { server: 'g.us', user: '120363000000000003', _serialized: GID }) => ({
    title: 'Team',
    gid,
    participants: {
      '628000000001@c.us': { statusCode: 200, message: 'added', isGroupCreator: true, isInviteV4Sent: false },
      '628111111111@c.us': { statusCode: 200, message: 'added', isGroupCreator: false, isInviteV4Sent: false },
      '628222222222@c.us': { statusCode: 403, message: 'invite only', isGroupCreator: false, isInviteV4Sent: false },
    },
  });

  const adapterWith = (createGroup: jest.Mock) => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = {
      info: { wid: { _serialized: '628000000001@c.us', user: '628000000001' } },
      createGroup,
      pupPage: {
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
    };
    return adapter;
  };

  it('loads the new group bundle on a page without the job, then creates without the invitation branch', async () => {
    const { requireBundle } = page();
    const createGroup = jest.fn().mockResolvedValue(created());

    await expect(adapterWith(createGroup).createGroup('Team', ['628111111111', '628222222222@c.us'])).resolves.toEqual({
      id: GID,
      name: 'Team',
      participantsCount: 2,
      isAdmin: true,
    });
    expect(requireBundle).toHaveBeenCalledTimes(1);
    expect(createGroup).toHaveBeenCalledWith('Team', ['628111111111@c.us', '628222222222@c.us'], {
      autoSendInviteV4: false,
    });
  });

  it('leaves the bundle alone when the page already has the job', async () => {
    const { requireBundle } = page({ defined: true });
    const createGroup = jest.fn().mockResolvedValue(created());

    await expect(adapterWith(createGroup).createGroup('Team', ['628111111111@c.us'])).resolves.toMatchObject({
      id: GID,
    });
    expect(requireBundle).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof page>[0]]>([
    ['the build has no such loadable', { loadable: false }],
    ['the bundle defines no create job', { defines: false }],
  ])('answers 501 and asks nothing of WhatsApp when %s', async (_case, opts) => {
    page(opts);
    const createGroup = jest.fn();

    const attempt = adapterWith(createGroup).createGroup('Team', ['628111111111@c.us']);

    await expect(attempt).rejects.toBeInstanceOf(EngineNotSupportedError);
    await expect(attempt).rejects.toThrow(/createGroup\(no create job on this build\)/);
    expect(createGroup).not.toHaveBeenCalled();
  });

  // A load that does not come through says nothing of the build: nothing was asked of WhatsApp, so the 503 is marked not
  // sent and a paced create gives its budget back.
  it('answers the retryable 503, marked not sent, when the load rejects', async () => {
    page({ load: () => Promise.reject(new Error('chunk failed')) });
    const createGroup = jest.fn();

    const failure = await adapterWith(createGroup)
      .createGroup('Team', ['628111111111@c.us'])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(EngineNotSentError);
    expect((failure as Error).message).toMatch(/did not load the new group bundle/);
    expect(provesNothingSent(failure)).toBe(true);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('answers the retryable 503 when the load is still pending after ten seconds', async () => {
    jest.useFakeTimers();
    page({ load: () => new Promise(() => undefined) });
    const createGroup = jest.fn();
    const attempt = adapterWith(createGroup).createGroup('Team', ['628111111111@c.us']);
    const settled = expect(attempt).rejects.toBeInstanceOf(EngineNotSentError);

    // Let the call reach the load before the clock runs, or its timer would be set after the time has passed.
    for (let turn = 0; turn < 200 && jest.getTimerCount() === 0; turn++) await Promise.resolve();
    await jest.advanceTimersByTimeAsync(10_000);

    await settled;
    expect(createGroup).not.toHaveBeenCalled();
  });

  // whatsapp-web.js reports a failed create by RESOLVING a reason string instead of throwing, with no status in it.
  it("surfaces the library's reason when the create fails", async () => {
    page({ defined: true });
    const createGroup = jest
      .fn()
      .mockResolvedValue('CreateGroupError: An unknown error occupied while creating a group');

    const attempt = adapterWith(createGroup).createGroup('Team', ['628111111111@c.us']);

    await expect(attempt).rejects.toThrow(/CreateGroupError/);
    await expect(attempt).rejects.not.toBeInstanceOf(EngineNotSupportedError);
  });

  it('never returns a placeholder when the group id cannot be read', async () => {
    page({ defined: true });
    const createGroup = jest.fn().mockResolvedValue(created({ someFutureName: 'x' }));

    const attempt = adapterWith(createGroup).createGroup('Team', ['628111111111@c.us']);

    await expect(attempt).rejects.toThrow(/id could not be read/);
    await expect(attempt).rejects.not.toThrow(/undefined/);
  });

  it('reads a group id that arrives as a string', async () => {
    page({ defined: true });
    const createGroup = jest.fn().mockResolvedValue(created(GID));

    await expect(adapterWith(createGroup).createGroup('Team', ['628111111111@c.us'])).resolves.toMatchObject({
      id: GID,
    });
  });

  // The create does not converge when repeated: a create that outran the protocol budget may still have made the group,
  // so it keeps its own error and is no replayable 503.
  it('keeps the raw error of a create that timed out', async () => {
    page({ defined: true });
    const timeout = new Error(
      "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
    );
    const createGroup = jest.fn().mockRejectedValue(timeout);

    const attempt = adapterWith(createGroup).createGroup('Team', ['628111111111@c.us']);

    await expect(attempt).rejects.toBe(timeout);
    await expect(attempt).rejects.not.toBeInstanceOf(EngineTransportError);
  });

  it('refuses before the engine is ready, like every other guarded method', async () => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });

    await expect(adapter.createGroup('team', ['628123456789@c.us'])).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('answers EngineNotSentError when the check for the job hits a protocol timeout or dead page before createGroup', async () => {
    const timeout = new Error(
      "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls",
    );
    const deadPage = new Error('Protocol error (Runtime.callFunctionOn): Target closed');

    for (const failure of [timeout, deadPage]) {
      const createGroup = jest.fn();
      const adapter = adapterWith(createGroup);
      const client = (adapter as unknown as { client: { pupPage: { evaluate: jest.Mock } } }).client;
      client.pupPage.evaluate = jest.fn().mockRejectedValue(failure);

      const error: unknown = await adapter.createGroup('Team', ['628111111111@c.us']).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(EngineNotSentError);
      expect(provesNothingSent(error)).toBe(true);
      expect(createGroup).not.toHaveBeenCalled();
    }
  });

  describe('hasFunctionInPage', () => {
    const hasCreateJob = () => hasFunctionInPage('WAWebGroupCreateJob', 'createGroup');

    it('answers whether the page defines the create job', () => {
      g.window = { require: () => ({ createGroup: () => undefined }) };
      expect(hasCreateJob()).toBe(true);

      g.window = { require: () => undefined };
      expect(hasCreateJob()).toBe(false);

      g.window = {
        require: () => {
          throw new Error('Requiring unknown module');
        },
      };
      expect(hasCreateJob()).toBe(false);
    });

    it('lets a document with no require through, since that page is reloading', () => {
      g.window = {};

      expect(hasCreateJob).toThrow();
    });
  });
});
