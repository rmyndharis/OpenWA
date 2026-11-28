import { HOOK_STARTS_BURST_SYMBOL, HOOK_WAIT_FOR_ROOM_SYMBOL, HookManager } from '../../hooks/hook-manager.service';
import type { HookContext } from '../../hooks/hook.interfaces';
import {
  PluginWorkerHost,
  SANDBOX_MAX_QUEUED_HOOKS,
  SANDBOX_PACED_HOOK_LANES,
  pacedHookLane,
} from './plugin-worker-host';
import type { HostToWorkerMessage, PluginWorkerChannel, WorkerToHostMessage } from './protocol';
import { SessionService } from '../../../modules/session/session.service';

type DispatchResult = Awaited<ReturnType<PluginWorkerHost['dispatchHook']>>;

/**
 * A worker whose handlers answer at once (a healthy index), `answerMs` after their dispatch, or never (wedged); the one
 * for the row `stuckId`, if given, never answers.
 */
class IndexChannel implements PluginWorkerChannel {
  hooks = 0;
  private readonly waits: Array<{ n: number; resolve: () => void }> = [];
  private onMsg?: (m: WorkerToHostMessage) => void;
  constructor(
    private readonly answerMs: number | 'never',
    private readonly stuckId?: string,
  ) {}
  postMessage(message: HostToWorkerMessage): void {
    if (message.kind !== 'hook') return;
    this.hooks++;
    for (const wait of this.waits.filter(w => this.hooks >= w.n)) {
      this.waits.splice(this.waits.indexOf(wait), 1);
      wait.resolve();
    }
    const row = (message.data as { message?: { id?: unknown } } | undefined)?.message?.id;
    if (this.answerMs === 'never' || (this.stuckId !== undefined && row === this.stuckId)) return;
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
    const marks = ctx as HookContext & { [HOOK_WAIT_FOR_ROOM_SYMBOL]?: boolean; [HOOK_STARTS_BURST_SYMBOL]?: boolean };
    const waitForRoom = marks[HOOK_WAIT_FOR_ROOM_SYMBOL] === true;
    const startsBurst = marks[HOOK_STARTS_BURST_SYMBOL] === true;
    let onQueued: (() => void) | undefined;
    const queued = waitForRoom ? new Promise<void>(resolve => (onQueued = resolve)) : undefined;
    const dispatched = host.dispatchHook({
      event: 'message:deleted',
      data: ctx.data,
      sessionId: ctx.sessionId,
      source: ctx.source,
      ...(waitForRoom ? { waitForRoom, onQueued } : {}),
      ...(startsBurst ? { startsBurst } : {}),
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

/**
 * The removal of a cleared chat of `count` rows of `sessionId`, through SessionService's own chain, as one clear (its
 * first deletion marked); settles once it is drained.
 */
function purge(hooks: HookManager, count = ROWS, sessionId = 's1'): Promise<void> {
  const service = Object.assign(Object.create(SessionService.prototype) as SessionService, {
    hookManager: hooks,
    purgeEmissions: new Map(),
  }) as unknown as {
    emitPurged(sessionId: string, rows: unknown[], startsClear: boolean): void;
    purgeEmissions: Map<string, Promise<void>>;
  };
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `row-${i}`,
    waMessageId: `wa-${i}`,
    chatId: '628111@c.us',
    sessionId,
  }));
  service.emitPurged(sessionId, rows, true);
  return service.purgeEmissions.get(sessionId)!;
}

/** A stored message handed to a plugin, as the projector does without waiting for room. */
function store(host: PluginWorkerHost, id: string): void {
  void host.dispatchHook({
    event: 'message:persisted',
    data: { sessionId: 's1', message: { id } },
    sessionId: 's1',
    source: 'MessageProjector',
    timeoutMs: 5_000,
  });
}

/** Advance the clock a second at a time until `done` reads true, at most `seconds` times. */
async function advanceUntil(done: () => boolean, seconds: number): Promise<void> {
  for (let s = 0; s < seconds && !done(); s++) await jest.advanceTimersByTimeAsync(1_000);
}

/**
 * A cleared chat hands its rows' message:deleted over one at a time, each to every subscriber in turn, so a sandboxed
 * plugin that is slow to make room sets the pace for the others while its handlers keep returning. One whose handlers
 * return nothing for a whole hook budget is skipped instead, so a wedged plugin costs the clear one wait, not one per
 * row.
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

  it('beside a plugin already busy that answers every call in 6 s, a healthy index waits on it, never skipping it', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel(6_000);
    subscribe(hooks, 'index-a', a);
    const slow = subscribe(hooks, 'slow-b', b, 30_000);
    // Busy before the clear: a stored message reaches each of its places 375 ms after the one before, so by the clear
    // its handlers return one every 375 ms.
    const perLane = new Map<number, string>();
    for (let i = 0; perLane.size < SANDBOX_PACED_HOOK_LANES; i++) {
      const lane = pacedHookLane('s1', { message: { id: `stored-${i}` } });
      if (!perLane.has(lane)) perLane.set(lane, `stored-${i}`);
    }
    for (const id of perLane.values()) {
      store(slow.host, id);
      await jest.advanceTimersByTimeAsync(375);
    }
    await jest.advanceTimersByTimeAsync(500);
    let drained = false;
    const chain = purge(hooks).then(() => (drained = true));
    await a.received(SANDBOX_MAX_QUEUED_HOOKS + 1);

    // Ten seconds on, the clear goes at the slow plugin's pace, one row each time one of its handlers finishes.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(a.hooks).toBeGreaterThan(SANDBOX_MAX_QUEUED_HOOKS + 1);
    expect(a.hooks).toBeLessThan(ROWS);
    await advanceUntil(() => drained, 120);
    await chain;
    await flush();

    expect(a.hooks).toBe(ROWS);
    expect(slow.refusals).toEqual([]);
    await slow.host.terminate();
  });

  it('a healthy plugin busy with stored messages when a large chat is cleared waits on, refusing no deletion', async () => {
    const hooks = new HookManager();
    const channel = new IndexChannel(100);
    const index = subscribe(hooks, 'index', channel, 30_000);
    // 1,600 stored messages handed over just before: about ten seconds of work for each of its places at 100 ms a call.
    for (let i = 0; i < 1_600; i++) store(index.host, `stored-${i}`);
    let drained = false;
    const chain = purge(hooks, FULL + 1_000).then(() => (drained = true));

    await advanceUntil(() => drained, 60);
    await chain;
    await flush();

    expect(index.refusals).toEqual([]);
    expect(index.dispatches).toHaveLength(FULL + 1_000);
    await index.host.terminate();
  });

  it('beside a wedged plugin kept turning by hooks it never answers, a later clear waits once, then reaches a healthy index', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel('never');
    subscribe(hooks, 'index-a', a);
    const wedged = subscribe(hooks, 'wedged-b', b, 30_000);
    // Two message:received a second, which the wedged plugin never answers: each times out, and past 32 late claims
    // each gives back the oldest, which ends the turn of a deletion stuck in its handler and starts the next one's.
    const inbound = (): void => {
      for (let i = 0; i < 2; i++) {
        void wedged.host.dispatchHook({
          event: 'message:received',
          data: {},
          sessionId: 's1',
          source: 'Engine',
          timeoutMs: 5_000,
        });
      }
    };
    // A first clear fills the wedged plugin's queue; the rest is refused after one wait.
    let firstDone = false;
    const first = purge(hooks).then(() => (firstDone = true));
    await a.received(FULL + 1);
    for (let s = 0; s < 10 && !firstDone; s++) {
      inbound();
      await jest.advanceTimersByTimeAsync(1_000);
    }
    await first;
    for (let s = 0; s < 40; s++) {
      inbound();
      await jest.advanceTimersByTimeAsync(1_000);
    }

    // A later clear gives the wedged plugin its 5 s to return something, which it does not: one wait, then each of its
    // rows is refused at once.
    const before = a.hooks;
    const second = purge(hooks, 300);
    await flush();
    expect(a.hooks - before).toBeLessThan(300);
    for (let s = 0; s < 5; s++) {
      inbound();
      await jest.advanceTimersByTimeAsync(1_000);
    }
    await flush();
    expect(a.hooks - before).toBe(300);
    await second;
    await wedged.host.terminate();
  });

  it('a plugin idle before a clear whose handlers answer in 200 ms takes it at its pace, refusing none', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel(200);
    subscribe(hooks, 'index-a', a);
    const quick = subscribe(hooks, 'quick-b', b, 30_000);
    // Ten minutes with nothing to do: none of its handlers has returned for that long.
    await jest.advanceTimersByTimeAsync(600_000);
    let drained = false;
    const chain = purge(hooks).then(() => (drained = true));

    await advanceUntil(() => drained, 30);
    await chain;
    await flush();

    expect(a.hooks).toBe(ROWS);
    expect(quick.refusals).toEqual([]);
    await quick.host.terminate();
  });

  it('a plugin answering in 200 ms with one stored row left open takes a clear 6 s later at its pace, refusing none', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel(200, 'stuck');
    subscribe(hooks, 'index-a', a);
    const mostly = subscribe(hooks, 'mostly-b', b, 30_000);
    // One stored row whose handler never returns holds its place, and nothing else comes back for 6 s.
    store(mostly.host, 'stuck');
    await jest.advanceTimersByTimeAsync(6_000);
    let drained = false;
    const chain = purge(hooks).then(() => (drained = true));

    await advanceUntil(() => drained, 30);
    await chain;
    await flush();

    expect(a.hooks).toBe(ROWS);
    expect(mostly.refusals).toEqual([]);
    await mostly.host.terminate();
  });

  it('a later clear into a wedged plugin waits once for it, then skips it', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel('never');
    subscribe(hooks, 'index-a', a);
    const wedged = subscribe(hooks, 'wedged-b', b, 30_000);
    // A first clear of one row: its deletion takes a place at once and never returns.
    await purge(hooks, 1);
    await jest.advanceTimersByTimeAsync(10_000);

    // A later clear: its first deletion gives the clear its 5 s to see a result.
    const chain = purge(hooks);
    await a.received(FULL + 1);
    await flush();
    expect(a.hooks).toBeLessThan(1 + ROWS);
    await jest.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(a.hooks).toBe(1 + ROWS);
    await chain;
    const refusals = wedged.refusals;
    expect(refusals[0]).toMatch(/after waiting 5000ms$/);
    expect(refusals.slice(1).every(error => error.endsWith('and the plugin returned nothing in 5000ms'))).toBe(true);
    await wedged.host.terminate();
  });

  it('a clear while an earlier one still waits behind a handler left open gets its own 5 s, refusing none', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel(200, 'stuck');
    subscribe(hooks, 'index-a', a);
    const mostly = subscribe(hooks, 'mostly-b', b, 30_000);
    // One stored row whose handler never returns holds its place; an earlier clear's deletions in that place wait
    // behind it while the other places finish theirs, and then nothing comes back for well over 5 s.
    store(mostly.host, 'stuck');
    await flush();
    await purge(hooks, 1_000);
    await jest.advanceTimersByTimeAsync(20_000);
    let drained = false;
    const chain = purge(hooks).then(() => (drained = true));

    await advanceUntil(() => drained, 30);
    await chain;
    await flush();

    expect(a.hooks).toBe(1_000 + ROWS);
    expect(mostly.refusals).toEqual([]);
    await mostly.host.terminate();
  });

  /**
   * A clear of 10 rows in a new session every 3 s for 30 s beside the clear `s1`, the clock going on a second at a
   * time until every clear drained (at most 60 s).
   */
  const withClearsElsewhere = async (hooks: HookManager, s1: Promise<unknown>, onSecond?: (second: number) => void) => {
    const others: Array<Promise<void>> = [];
    let left = 1;
    const done = (): void => {
      left--;
    };
    void s1.then(done);
    for (let s = 1; s <= 60 && left > 0; s++) {
      if (s % 3 === 0 && s <= 30) {
        left++;
        others.push(purge(hooks, 10, `other-${s}`).then(done));
      }
      await jest.advanceTimersByTimeAsync(1_000);
      onSecond?.(s);
    }
    return { count: others.length, all: Promise.all([s1, ...others]) };
  };

  it('beside a wedged plugin, clears in other sessions every 3 s cost each one wait and hold no other clear', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel('never');
    subscribe(hooks, 'index-a', a);
    const wedged = subscribe(hooks, 'wedged-b', b, 30_000);
    let drained = false;
    const s1 = purge(hooks).then(() => (drained = true));
    await a.received(FULL + 1);

    // The clear of s1 is skipped by the wedged plugin after its own 5 s, however many clears start elsewhere.
    let drainedBy6s = false;
    const elsewhere = await withClearsElsewhere(hooks, s1, second => {
      if (second === 6) drainedBy6s = drained;
    });
    expect(drainedBy6s).toBe(true);
    await elsewhere.all;
    expect(a.hooks).toBe(ROWS + 10 * elsewhere.count);
    // Each clear waited once for the wedged plugin, then was refused by it at once.
    expect(wedged.refusals.filter(error => error.endsWith('after waiting 5000ms'))).toHaveLength(1 + elsewhere.count);
    await wedged.host.terminate();
  });

  it('a healthy plugin loses nothing of a clear while clears start in other sessions every 3 s', async () => {
    const hooks = new HookManager();
    const a = new IndexChannel(0);
    const b = new IndexChannel(200);
    subscribe(hooks, 'index-a', a);
    const quick = subscribe(hooks, 'quick-b', b, 30_000);

    const elsewhere = await withClearsElsewhere(hooks, purge(hooks));
    await elsewhere.all;
    await flush();

    expect(a.hooks).toBe(ROWS + 10 * elsewhere.count);
    expect(quick.refusals).toEqual([]);
    await quick.host.terminate();
  });
});
