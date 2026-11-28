import { HOOK_WAIT_FOR_ROOM_SYMBOL, HookManager } from '../../hooks/hook-manager.service';
import type { HookContext } from '../../hooks/hook.interfaces';
import { PluginWorkerHost, SANDBOX_MAX_QUEUED_HOOKS, SANDBOX_PACED_HOOK_LANES } from './plugin-worker-host';
import type { HostToWorkerMessage, PluginWorkerChannel, WorkerToHostMessage } from './protocol';
import { SessionService } from '../../../modules/session/session.service';

type DispatchResult = Awaited<ReturnType<PluginWorkerHost['dispatchHook']>>;

/** A worker whose handlers answer at once (a healthy index), `answerMs` after their dispatch, or never (wedged). */
class IndexChannel implements PluginWorkerChannel {
  hooks = 0;
  private readonly waits: Array<{ n: number; resolve: () => void }> = [];
  private onMsg?: (m: WorkerToHostMessage) => void;
  constructor(private readonly answerMs: number | 'never') {}
  postMessage(message: HostToWorkerMessage): void {
    if (message.kind !== 'hook') return;
    this.hooks++;
    for (const wait of this.waits.filter(w => this.hooks >= w.n)) {
      this.waits.splice(this.waits.indexOf(wait), 1);
      wait.resolve();
    }
    if (this.answerMs === 'never') return;
    const answer = (): void => this.onMsg?.({ kind: 'hook-result', id: message.id, continue: true });
    if (this.answerMs === 0) queueMicrotask(answer);
    else setTimeout(answer, this.answerMs);
  }
  /** Settles once this many hooks reached the worker. */
  received(n: number): Promise<void> {
    return this.hooks >= n ? Promise.resolve() : new Promise(resolve => this.waits.push({ n, resolve }));
  }
  onMessage(handler: (message: WorkerToHostMessage) => void): void {
    this.onMsg = handler;
  }
  onExit(): void {}
  terminate(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * The bridge's shim for message:deleted (plugin-sandbox-bridge.ts), reduced to the dispatch and its wait for room, with
 * every dispatch kept to read how it ended, and each refusal as it comes.
 */
function subscribe(hooks: HookManager, pluginId: string, channel: IndexChannel, capTimeoutMs?: number) {
  const host = new PluginWorkerHost(
    channel,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    capTimeoutMs,
  );
  const dispatches: Array<Promise<DispatchResult>> = [];
  const refusals: string[] = [];
  hooks.register(pluginId, 'message:deleted', async ctx => {
    const waitForRoom =
      (ctx as HookContext & { [HOOK_WAIT_FOR_ROOM_SYMBOL]?: boolean })[HOOK_WAIT_FOR_ROOM_SYMBOL] === true;
    let onQueued: (() => void) | undefined;
    const queued = waitForRoom ? new Promise<void>(resolve => (onQueued = resolve)) : undefined;
    const dispatched = host.dispatchHook({
      event: 'message:deleted',
      data: ctx.data,
      sessionId: ctx.sessionId,
      source: ctx.source,
      ...(waitForRoom ? { waitForRoom, onQueued } : {}),
      timeoutMs: 5_000, // SANDBOX_HOOK_TIMEOUT_MS
    });
    dispatches.push(dispatched);
    void dispatched.then(result => {
      if (result.error?.startsWith('hook dispatch refused')) refusals.push(result.error);
    });
    if (queued) await Promise.race([queued, dispatched]);
    return { continue: true };
  });
  return { host, dispatches, refusals };
}

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
// A plugin runs one deletion in each of its places and keeps as many waiting as it may; one more is past its bound.
const FULL = SANDBOX_PACED_HOOK_LANES + SANDBOX_MAX_QUEUED_HOOKS;
const ROWS = FULL + 200;
const rows = Array.from({ length: ROWS }, (_, i) => ({
  id: `row-${i}`,
  waMessageId: `wa-${i}`,
  chatId: '628111@c.us',
  sessionId: 's1',
}));

/** The removal of a cleared chat of ROWS rows, through SessionService's own chain; settles once it is drained. */
function purge(hooks: HookManager): Promise<void> {
  const service = Object.assign(Object.create(SessionService.prototype) as SessionService, {
    hookManager: hooks,
    purgeEmissions: new Map(),
  }) as unknown as { emitPurged(sessionId: string, rows: unknown[]): void; purgeEmissions: Map<string, Promise<void>> };
  service.emitPurged('s1', rows);
  return service.purgeEmissions.get('s1')!;
}

/**
 * A cleared chat hands its rows' message:deleted over one at a time, each to every subscriber in turn, so a sandboxed
 * plugin that is slow to make room sets the pace for the others. One whose waiting deletions from the clear take no
 * turn for a whole hook budget is skipped instead, so a wedged plugin costs the clear one wait, not one per row.
 */
describe("a cleared chat's deletions beside a plugin that is slow to take them", () => {
  jest.setTimeout(60_000);

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('control: alone, a healthy index receives every removed row with no time passing', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    subscribe(hooks, 'index-a', a);

    await purge(hooks);
    expect(a.hooks).toBe(ROWS);
  });

  it('beside a wedged plugin, a healthy index receives the rest at once after one wait, the wedged one skipped', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel('never');
    subscribe(hooks, 'index-a', a);
    // Production gives the wedged plugin's turns a ceiling of 4 x PLUGIN_CAP_TIMEOUT_MS (30 s): 120 s.
    const wedged = subscribe(hooks, 'wedged-b', b, 30_000);
    const chain = purge(hooks);
    // The wedged plugin is full when the healthy one has the next row; that row then waits for room in the wedged one.
    await a.received(FULL + 1);
    await flush();
    expect(a.hooks).toBe(FULL + 1);

    await jest.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(a.hooks).toBe(ROWS);
    await chain;
    // The wedged plugin got what fitted and lost the rest, as a plugin that slow does.
    const refused = await Promise.all(wedged.dispatches.slice(FULL));
    expect(refused).toHaveLength(ROWS - FULL);
    expect(refused.every(result => result.error?.startsWith('hook dispatch refused'))).toBe(true);
    expect(b.hooks).toBe(SANDBOX_PACED_HOOK_LANES);
    await wedged.host.terminate();
  });

  it('beside a plugin that answers each deletion a second later, a healthy index waits on it, which refuses none', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel(1_000);
    subscribe(hooks, 'index-a', a);
    const slow = subscribe(hooks, 'slow-b', b, 30_000);
    const chain = purge(hooks);
    await a.received(FULL + 1);

    // Each second the slow plugin finishes one deletion in each of its places, which lets as many rows on.
    await jest.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(a.hooks).toBeGreaterThan(FULL + 1);
    expect(a.hooks).toBeLessThan(ROWS);
    // It keeps up, so the clear goes on at its pace, 16 rows a second, until the slow plugin holds every row.
    await jest.advanceTimersByTimeAsync(15_000);
    await chain;
    await flush();

    expect(a.hooks).toBe(ROWS);
    expect(slow.refusals).toEqual([]);
    expect(slow.dispatches).toHaveLength(ROWS);
    await slow.host.terminate();
  });
});
