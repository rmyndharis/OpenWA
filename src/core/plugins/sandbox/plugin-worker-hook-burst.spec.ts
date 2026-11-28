import * as path from 'path';
import { DataSource, Repository } from 'typeorm';
import { HookManager } from '../../hooks/hook-manager.service';
import type { HookEvent } from '../../hooks/hook.interfaces';
import { PluginWorkerHost } from './plugin-worker-host';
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

/**
 * The gateway fires message:persisted for every message it stores and message:deleted for every row a clear removes,
 * without awaiting them: a backlog stored at reconnect, or a cleared chat, is a burst of hundreds. A sandboxed plugin
 * that mirrors them through a capability (an outside index, one call per message, as docs/27 shows) must see every one
 * of them, though the host runs at most SANDBOX_MAX_INFLIGHT_CAPS of its capability calls at once. Each case runs the
 * real hook manager into a real worker thread behind the host's real bound; the outside index answers each call
 * after 20 ms.
 */
describe('a sandboxed plugin mirroring every stored and removed message through a slow capability', () => {
  jest.setTimeout(60_000);

  let ds: DataSource;
  let messages: Repository<Message>;
  let sessionId: string;
  let hooks: HookManager;
  let host: PluginWorkerHost;
  // What reached the index, and every hook execution fired, to wait until each has settled.
  let written: Set<string>;
  let removed: Set<string>;
  let executions: Array<Promise<unknown>>;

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
        await new Promise(resolve => setTimeout(resolve, 20));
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
    // The bridge's shim (plugin-sandbox-bridge.ts), reduced to the dispatch and awaiting it, so a test can wait until each
    // was delivered (the bridge itself does not hold the chain for these two events).
    for (const event of ['message:persisted', 'message:deleted'] as HookEvent[]) {
      hooks.register('index', event, async hookCtx => {
        const result = await host.dispatchHook({
          event,
          data: hookCtx.data,
          sessionId: hookCtx.sessionId,
          source: hookCtx.source,
          inFlight: hooks.currentInFlight(),
          timeoutMs: 5_000,
        });
        // The bridge surfaces a handler's failure the same way: the chain goes on, the error is reported.
        return { continue: result.continue, ...(result.error ? { error: new Error(result.error) } : {}) };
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

  it(`removes from the index every row of a cleared chat of ${ROWS} messages`, async () => {
    for (let i = 0; i < ROWS; i++) await messages.insert(row(i));
    const stored = (await messages.find({ select: { id: true } })).map(message => `doc:${message.id}`);
    // The removal a clear or a chat delete makes, through SessionService's own code.
    const purger = Object.assign(Object.create(SessionService.prototype) as SessionService, {
      messageRepository: messages,
      lidMappingStore: { findPhoneForLid: () => Promise.resolve(null), findLidsForPhone: () => Promise.resolve([]) },
      hookManager: hooks,
    }) as unknown as { purgeStoredChatOnce(sessionId: string, chatId: string, cutoff: Date): Promise<void> };

    await purger.purgeStoredChatOnce(sessionId, CHAT, new Date());
    expect(executions).toHaveLength(ROWS);
    await Promise.all(executions);

    expect(await messages.count()).toBe(0);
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
    await Promise.all(executions);

    expect(written.size).toBe(ROWS);
  });
});
