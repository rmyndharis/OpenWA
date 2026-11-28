import * as path from 'path';
import { DataSource, Repository } from 'typeorm';
import { HOOK_STARTS_BURST_SYMBOL, HOOK_WAIT_FOR_ROOM_SYMBOL, HookManager } from '../../hooks/hook-manager.service';
import type { HookContext, HookEvent } from '../../hooks/hook.interfaces';
import { PluginWorkerHost, SANDBOX_MAX_QUEUED_HOOKS, SANDBOX_PACED_HOOK_LANES } from './plugin-worker-host';
import { SANDBOX_MAX_INFLIGHT_CAPS } from './protocol';
import { WorkerThreadChannel } from './worker-thread-channel';
import { Message, MessageDirection } from '../../../modules/message/entities/message.entity';
import { Session, SessionStatus } from '../../../modules/session/entities/session.entity';
import { SessionService } from '../../../modules/session/session.service';

const ROOT = path.resolve(__dirname, '../../../..');
const BOOTSTRAP = path.resolve(__dirname, 'worker-bootstrap.ts');
// The worker runs the TS bootstrap through ts-node, as in plugin-worker.integration.spec.ts.
const TS_NODE_OPTS = JSON.stringify({
  module: 'commonjs',
  moduleResolution: 'node',
  resolvePackageJsonExports: false,
  ignoreDeprecations: '6.0',
});
const CHAT = '628111@c.us';
const ROWS = 200;
// More rows than one plugin may have waiting for their turn, and no multiple of the purge's batches of 500, so the
// purge hands its last rows over just before it returns.
const PURGED_ROWS = SANDBOX_MAX_QUEUED_HOOKS + 200;

type DispatchResult = Awaited<ReturnType<PluginWorkerHost['dispatchHook']>>;

/**
 * The gateway fires message:persisted for every message it stores without awaiting it, so a backlog stored at reconnect
 * is a burst of hundreds; a clear or a chat delete hands the message:deleted of every row it removed over one at a
 * time, each waiting for room among the plugin's waiting ones. A sandboxed plugin that mirrors them through a
 * capability (an outside index, one call per message, as docs/27 shows) must see every one of them, though the host
 * runs at most SANDBOX_MAX_INFLIGHT_CAPS of its capability calls at once and keeps at most SANDBOX_MAX_QUEUED_HOOKS of
 * each event waiting, a purge's deletions counted apart. Each case runs the real hook manager into a real worker
 * thread behind the host's real bounds.
 */
describe('a sandboxed plugin mirroring every stored and removed message through a slow capability', () => {
  jest.setTimeout(60_000);

  let ds: DataSource;
  let messages: Repository<Message>;
  let sessionId: string;
  let hooks: HookManager;
  let host: PluginWorkerHost;
  // What reached the index, every hook execution fired, and every dispatch into the worker with a wait for the n-th.
  let written: Set<string>;
  let removed: Set<string>;
  let executions: Array<Promise<unknown>>;
  let dispatches: Array<Promise<DispatchResult>>;
  let dispatched: { n: number; resolve: () => void } | undefined;
  // The outside index answers each call after delayMs, and none before indexOpen settles.
  let delayMs: number;
  let indexOpen: Promise<void>;

  const allDispatched = (n: number): Promise<void> =>
    dispatches.length >= n ? Promise.resolve() : new Promise(resolve => (dispatched = { n, resolve }));

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session, Message],
      synchronize: true,
    }).initialize();
    messages = ds.getRepository(Message);
    sessionId = (
      await ds
        .getRepository(Session)
        .save(ds.getRepository(Session).create({ name: 'burst', status: SessionStatus.READY, config: {} }))
    ).id;
    written = new Set();
    removed = new Set();
    executions = [];
    dispatches = [];
    dispatched = undefined;
    delayMs = 20;
    indexOpen = Promise.resolve();
    hooks = new HookManager();
    const execute = hooks.execute.bind(hooks);
    jest.spyOn(hooks, 'execute').mockImplementation((...args: Parameters<HookManager['execute']>) => {
      const run = execute(...args);
      executions.push(run.catch(() => undefined));
      return run;
    });
    host = new PluginWorkerHost(
      new WorkerThreadChannel({
        workerEntry: BOOTSTRAP,
        execArgv: ['-r', 'ts-node/register/transpile-only'],
        env: { ...process.env, TS_NODE_COMPILER_OPTIONS: TS_NODE_OPTS },
        maxOldGenerationSizeMb: 256,
      }),
      async (verb, args) => {
        await indexOpen;
        await new Promise(resolve => setTimeout(resolve, delayMs));
        if (verb === 'storage.set') written.add(String(args[0]));
        if (verb === 'storage.delete') removed.add(String(args[0]));
        return null;
      },
      undefined,
      undefined,
      undefined,
      (events, run) => hooks.runInFlight(events as HookEvent[], run),
      SANDBOX_MAX_INFLIGHT_CAPS,
      undefined,
      undefined,
      30_000,
    );
    await host.load(path.resolve(ROOT, 'test/fixtures/sandbox/index-mirror-plugin.cjs'), {
      pluginId: 'index',
      config: {},
    });
    await host.runLifecycle('onEnable');
    // The bridge's shim for these two events (plugin-sandbox-bridge.ts), reduced to the dispatch: it answers once the
    // host has queued the event or refused it, never waiting for the handler; only a purge's deletion waits for room.
    for (const event of ['message:persisted', 'message:deleted'] as HookEvent[]) {
      hooks.register('index', event, async hookCtx => {
        const marks = hookCtx as HookContext & {
          [HOOK_WAIT_FOR_ROOM_SYMBOL]?: boolean;
          [HOOK_STARTS_BURST_SYMBOL]?: boolean;
        };
        let onQueued!: () => void;
        const queued = new Promise<void>(resolve => (onQueued = resolve));
        const dispatch = host.dispatchHook({
          event,
          data: hookCtx.data,
          sessionId: hookCtx.sessionId,
          source: hookCtx.source,
          inFlight: hooks.currentInFlight(),
          // Generous, so a stalled machine cannot turn a wait into a refusal (plugin-worker-host.spec.ts pins the cap).
          timeoutMs: 600_000,
          waitForRoom: marks[HOOK_WAIT_FOR_ROOM_SYMBOL] === true,
          startsBurst: marks[HOOK_STARTS_BURST_SYMBOL] === true,
          onQueued,
        });
        dispatches.push(dispatch);
        if (dispatched && dispatches.length >= dispatched.n) dispatched.resolve();
        await Promise.race([queued, dispatch]);
        return { continue: true };
      });
    }
  });

  afterEach(async () => {
    await host.terminate();
    await ds.destroy();
    jest.restoreAllMocks();
  });

  const row = (i: number) => ({
    sessionId,
    waMessageId: `wa-${i}`,
    chatId: CHAT,
    from: CHAT,
    to: '628222@c.us',
    body: `text ${i}`,
    type: 'text',
    direction: MessageDirection.INCOMING,
    timestamp: 1_700_000_000 + i,
    createdAt: new Date(Date.now() - 60_000),
  });

  it(`removes from the index every row of a cleared chat of ${PURGED_ROWS} messages, though the host keeps no more than ${SANDBOX_MAX_QUEUED_HOOKS} waiting`, async () => {
    for (let i = 0; i < PURGED_ROWS; i += 50) {
      await messages.insert(Array.from({ length: Math.min(50, PURGED_ROWS - i) }, (_, j) => row(i + j)));
    }
    const stored = (await messages.find({ select: { id: true } })).map(message => `doc:${message.id}`);
    // The removal a clear or a chat delete makes, through SessionService's own code.
    const purger = Object.assign(Object.create(SessionService.prototype) as SessionService, {
      messageRepository: messages,
      lidMappingStore: { findPhoneForLid: () => Promise.resolve(null), findLidsForPhone: () => Promise.resolve([]) },
      hookManager: hooks,
      purgeEmissions: new Map(),
    }) as unknown as { purgeStoredChatOnce(sessionId: string, chatId: string, cutoff: Date): Promise<void> };
    // The index is slow to answer, and answers nothing until it is opened below.
    delayMs = 1;
    let openIndex!: () => void;
    indexOpen = new Promise(resolve => (openIndex = resolve));

    await purger.purgeStoredChatOnce(sessionId, CHAT, new Date());
    // Back with every row gone, before most of their deletions were even fired.
    const full = SANDBOX_PACED_HOOK_LANES + SANDBOX_MAX_QUEUED_HOOKS;
    expect(executions.length).toBeLessThanOrEqual(full + 1);
    expect(await messages.count()).toBe(0);
    // With the index shut, the deletions go on until the plugin runs one in each of its places and holds as many
    // waiting as it may; the next one waits for room, and none is fired after it.
    await allDispatched(full + 1);
    await new Promise(resolve => setImmediate(resolve));
    expect(executions).toHaveLength(full + 1);
    openIndex();
    await allDispatched(PURGED_ROWS);
    const results = await Promise.all(dispatches);

    expect(results.filter(result => result.error !== undefined)).toEqual([]);
    expect([...removed].sort()).toEqual(stored.sort());
  });

  it(`writes to the index every message of a backlog of ${ROWS} stored at reconnect`, async () => {
    // As the projector stores a backlog: each row committed, then its message:persisted fired and not awaited.
    for (let i = 0; i < ROWS; i++) {
      const { identifiers } = await messages.insert(row(i));
      const message = { ...row(i), id: identifiers[0].id as string };
      void hooks
        .execute('message:persisted', { sessionId, message }, { sessionId, source: 'SessionService' })
        .catch(() => undefined);
    }
    // Every execution handed its event over; then every handler ran.
    await Promise.all(executions);
    await Promise.all(dispatches);

    expect(written.size).toBe(ROWS);
  });
});
