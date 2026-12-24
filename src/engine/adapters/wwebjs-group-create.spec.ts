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
 * it no group can be made, so the adapter answered 501 (#2186). It loads the bundle when the page has no job. The page
 * below defines the job only when that load runs. What the job is asked for and what it answers is covered in
 * wwebjs-group-people.spec.ts.
 */
describe('createGroup on whatsapp-web.js', () => {
  const GID = '120363000000000003@g.us';
  const LOADABLE = 'WAWebNewGroupFlowLoadable';
  const INVITE_ONLY = '628222222222@c.us';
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
    const createGroup = jest.fn().mockResolvedValue({
      wid: GID,
      participants: [{ wid: '628000000001@c.us' }, { wid: '628111111111@c.us' }, { wid: INVITE_ONLY, error: '403' }],
    });
    const modules: Record<string, unknown> = {
      WAWebWidFactory: { createWid: (id: string) => id },
      WAWebQueryExistsJob: { queryWidExists: (wid: string) => Promise.resolve({ wid }) },
      ...(opts.defined ? { WAWebGroupCreateJob: { createGroup } } : {}),
    };
    const requireBundle = jest.fn(
      opts.load ??
        (() => {
          if (opts.defines !== false) modules.WAWebGroupCreateJob = { createGroup };
          return Promise.resolve();
        }),
    );
    g.window = {
      WWebJS: { getChat: jest.fn(), enforceLidAndPnRetrieval: jest.fn() },
      require: (name: string) => {
        if (name === LOADABLE && opts.loadable !== false) return { requireBundle };
        if (name in modules) return modules[name];
        throw new Error(`Requiring unknown module "${name}"`);
      },
    };
    return { requireBundle, createGroup };
  };

  const ready = () => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    const evaluate = jest.fn((fn: (...a: unknown[]) => unknown, ...a: unknown[]) =>
      Promise.resolve().then(() => fn(...a)),
    );
    (adapter as unknown as { client: unknown }).client = {
      info: { wid: { _serialized: '628000000001@c.us', user: '628000000001' } },
      pupPage: { evaluate },
    };
    return { adapter, evaluate };
  };

  it('loads the new group bundle on a page without the job, then creates', async () => {
    const { requireBundle, createGroup } = page();

    await expect(ready().adapter.createGroup('Team', ['628111111111', INVITE_ONLY])).resolves.toEqual({
      id: GID,
      name: 'Team',
      participantsCount: 2,
      isAdmin: true,
    });
    expect(requireBundle).toHaveBeenCalledTimes(1);
    expect(createGroup).toHaveBeenCalledWith(expect.objectContaining({ title: 'Team' }), [
      { phoneNumber: '628111111111@c.us' },
      { phoneNumber: INVITE_ONLY },
    ]);
  });

  it('leaves the bundle alone when the page already has the job', async () => {
    const { requireBundle } = page({ defined: true });

    await expect(ready().adapter.createGroup('Team', ['628111111111@c.us'])).resolves.toMatchObject({ id: GID });
    expect(requireBundle).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof page>[0]]>([
    ['the build has no such loadable', { loadable: false }],
    ['the bundle defines no create job', { defines: false }],
  ])('answers 501 and asks nothing of WhatsApp when %s', async (_case, opts) => {
    const { createGroup } = page(opts);

    const attempt = ready().adapter.createGroup('Team', ['628111111111@c.us']);

    await expect(attempt).rejects.toBeInstanceOf(EngineNotSupportedError);
    await expect(attempt).rejects.toThrow(/createGroup\(no create job on this build\)/);
    expect(createGroup).not.toHaveBeenCalled();
  });

  // A load that does not come through says nothing of the build: nothing was asked of WhatsApp, so the 503 is marked not
  // sent and a paced create gives its budget back.
  it('answers the retryable 503, marked not sent, when the load rejects', async () => {
    const { createGroup } = page({ load: () => Promise.reject(new Error('chunk failed')) });

    const failure = await ready()
      .adapter.createGroup('Team', ['628111111111@c.us'])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(EngineNotSentError);
    expect((failure as Error).message).toMatch(/did not load the new group bundle/);
    expect(provesNothingSent(failure)).toBe(true);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('answers the retryable 503 when the load is still pending after ten seconds', async () => {
    jest.useFakeTimers();
    const { createGroup } = page({ load: () => new Promise(() => undefined) });
    const attempt = ready().adapter.createGroup('Team', ['628111111111@c.us']);
    const settled = expect(attempt).rejects.toBeInstanceOf(EngineNotSentError);

    // Let the call reach the load before the clock runs, or its timer would be set after the time has passed.
    for (let turn = 0; turn < 200 && jest.getTimerCount() === 0; turn++) await Promise.resolve();
    await jest.advanceTimersByTimeAsync(10_000);

    await settled;
    expect(createGroup).not.toHaveBeenCalled();
  });

  // The create does not converge when repeated: a create that outran the protocol budget may still have made the group,
  // so it keeps its own error and is no replayable 503.
  it('keeps the raw error of a create that timed out', async () => {
    const timeout = new Error(
      "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
    );
    const { adapter, evaluate } = ready();
    evaluate.mockResolvedValueOnce(true).mockRejectedValueOnce(timeout);

    const attempt = adapter.createGroup('Team', ['628111111111@c.us']);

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
      const { adapter, evaluate } = ready();
      evaluate.mockRejectedValue(failure);

      const error: unknown = await adapter.createGroup('Team', ['628111111111@c.us']).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(EngineNotSentError);
      expect(provesNothingSent(error)).toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(1);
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
