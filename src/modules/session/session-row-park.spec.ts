// The pause before a launch's one retry: a test that sets `mockRetryPause` ends it as soon as its hook is done.
let mockRetryPause: (() => void | Promise<void>) | undefined;
jest.mock('node:timers/promises', () => {
  const actual = jest.requireActual<typeof import('node:timers/promises')>('node:timers/promises');
  return {
    ...actual,
    setTimeout: (ms: number, value?: unknown) => {
      if (!mockRetryPause) return actual.setTimeout(ms, value);
      return Promise.resolve(mockRetryPause()).then(() => value);
    },
  };
});

import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, type DataSourceOptions, Repository } from 'typeorm';
import { waitUntil } from '../../../test/helpers/wait-until';
import { Session, SessionStatus } from './entities/session.entity';
import { Message } from '../message/entities/message.entity';
import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionService } from './session.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { SessionOwnershipService } from './session-ownership.service';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { resolveEngineInitTimeoutMs } from '../../engine/engine-init-timeout';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus, type EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import { RecoveryQueue, recoveryQueueOptions } from '../../common/utils/recovery-queue';
import { LIVE_WRITE_WAIT_MS, type SessionRowWrite } from './session-row-park';
import { RecoveryJournal } from '../../common/utils/recovery-journal';
import { LoggerService } from '../../common/services/logger.service';
import { postgresUtcExtra } from '../../database/postgres-utc';

const pg = process.env.DATABASE_TYPE === 'postgres';

/**
 * A write of a session row the database refused (its status, the number a READY links or an unlink clears, an
 * operator's stop) is kept and written once the database answers, only while no later write reached the row, and
 * a restart finds it in the journal and writes it before the boot reset and auto-start read the rows.
 */
describe(`Session row writes the database refused, kept until it answers (${pg ? 'PostgreSQL' : 'SQLite'})`, () => {
  let dir: string;
  let ds: DataSource;
  let schema: string | undefined;
  let sessions: Repository<Session>;
  let id: string;
  // Set while the database refuses the writes of the session rows it matches, with the error it answers.
  let refuse: ((patch: Record<string, unknown>) => Error | undefined) | undefined;
  // Awaited before a write of a session row reaches the database, to run another request at that point.
  let beforeWrite: ((patch: Record<string, unknown>) => Promise<void>) | undefined;
  // Awaited after a write landed and before its answer comes back, as a database across the network answers late.
  let afterWrite: ((patch: Record<string, unknown>) => Promise<void>) | undefined;
  // Awaited once, after the next row read through findOne and before its answer comes back.
  let afterRead: (() => Promise<void>) | undefined;
  // What each write of a session row that landed wrote, in the order their answers reached the caller.
  let answeredWrites: Array<Record<string, unknown>>;
  let nodes: Array<{ queue: RecoveryQueue; lifecycle: SessionEngineLifecycle }>;
  const unavailable = (): Error => Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
  const rejected = (): Error =>
    Object.assign(new Error('CHECK constraint failed'), { code: 'SQLITE_CONSTRAINT_CHECK' });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- a jest spy, read for its calls
  const logged = (): jest.Mock => LoggerService.prototype.error as jest.Mock;

  beforeAll(async () => {
    if (pg) {
      schema = `session_row_park_${randomUUID().replace(/-/g, '')}`;
      const options: DataSourceOptions = {
        type: 'postgres',
        host: process.env.DATABASE_HOST || 'localhost',
        port: Number(process.env.DATABASE_PORT || 5432),
        username: process.env.DATABASE_USERNAME || 'openwa',
        password: process.env.DATABASE_PASSWORD || 'openwa',
        database: process.env.DATABASE_NAME || 'openwa',
        schema,
        entities: [Session, Message],
        extra: postgresUtcExtra(),
      };
      const setup = await new DataSource(options).initialize();
      await setup.query(`CREATE SCHEMA "${schema}"`);
      await setup.destroy();
      ds = await new DataSource({ ...options, synchronize: true }).initialize();
    } else {
      ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session, Message],
        synchronize: true,
      }).initialize();
    }
  });

  afterAll(async () => {
    if (schema) await ds.query(`DROP SCHEMA "${schema}" CASCADE`);
    await ds.destroy();
  });

  beforeEach(async () => {
    jest.spyOn(LoggerService.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    refuse = undefined;
    beforeWrite = undefined;
    afterWrite = undefined;
    afterRead = undefined;
    mockRetryPause = undefined;
    nodes = [];
    answeredWrites = [];
    dir = mkdtempSync(join(tmpdir(), 'session-row-park-'));
    await ds.getRepository(Message).clear();
    await ds.getRepository(Session).clear();
    sessions = ds.getRepository(Session);
    const update = sessions.update.bind(sessions);
    const write = (...[where, patch]: Parameters<typeof update>): ReturnType<typeof update> => {
      const error = refuse?.(patch);
      if (error) return Promise.reject(error);
      const held = afterWrite;
      return update(where, patch).then(async result => {
        if (held) await held(patch);
        answeredWrites.push(patch);
        return result;
      });
    };
    jest
      .spyOn(sessions, 'update')
      .mockImplementation((where, patch) =>
        beforeWrite ? beforeWrite(patch).then(() => write(where, patch)) : write(where, patch),
      );
    const findOne = sessions.findOne.bind(sessions);
    jest.spyOn(sessions, 'findOne').mockImplementation(async options => {
      const row = await findOne(options);
      const held = afterRead;
      afterRead = undefined;
      if (held) await held();
      return row;
    });
    id = (
      await sessions.save(
        sessions.create({ name: 'kept', status: SessionStatus.DISCONNECTED, phone: '628111', config: {} }),
      )
    ).id;
  });

  afterEach(async () => {
    refuse = undefined;
    beforeWrite = undefined;
    afterWrite = undefined;
    mockRetryPause = undefined;
    jest.useRealTimers();
    // A reconnect an unlink armed must not fire after the test.
    for (const node of nodes) await node.lifecycle.shutdown();
    for (const node of nodes) await node.queue.drain(0);
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * One process over the shared database: its journal (opened at start), queue, lifecycle and session service. With
   * `nodeId` it holds claims as that node does in a cluster.
   */
  function boot({
    nodeId,
    nodeUrl,
    journalFile = 'recovery-journal.jsonl',
  }: { nodeId?: string; nodeUrl?: string; journalFile?: string } = {}) {
    const journal = new RecoveryJournal(join(dir, journalFile));
    // Only the test's own flush runs a pass.
    const queue = new RecoveryQueue({
      ...recoveryQueueOptions(false, 60_000),
      baseDelayMs: 600_000,
      capDelayMs: 600_000,
      journal,
    });
    const registry = new EngineRegistry();
    let callbacks: EngineEventCallbacks | undefined;
    let engineStatus = EngineStatus.INITIALIZING;
    const engine = {
      initialize: jest.fn((cb: EngineEventCallbacks) => {
        engineStatus = EngineStatus.INITIALIZING;
        callbacks = {
          ...cb,
          onReady: (phone, pushName) => {
            engineStatus = EngineStatus.READY;
            cb.onReady?.(phone, pushName);
          },
          onDisconnected: reason => {
            engineStatus = EngineStatus.DISCONNECTED;
            cb.onDisconnected?.(reason);
          },
        };
        return Promise.resolve();
      }),
      getStatus: jest.fn(() => engineStatus),
      destroy: jest.fn().mockResolvedValue(undefined),
      forceDestroy: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      logout: jest.fn().mockResolvedValue(undefined),
    };
    const factory = {
      create: jest.fn(() => engine),
      purgeSessionData: jest.fn().mockResolvedValue(undefined),
      hasAuthCredentials: jest.fn().mockReturnValue(true),
    };
    const events = {
      emitSessionStatus: jest.fn(),
      emitSessionDisconnected: jest.fn(),
      emitSessionAuthenticated: jest.fn(),
      emitQRCode: jest.fn(),
    };
    const hooks = { execute: jest.fn().mockResolvedValue({ continue: true }) };
    const settings: Record<string, unknown> = {
      features: { autoStartSessions: true },
      'session.nodeId': nodeId,
      ...(nodeUrl !== undefined ? { 'session.nodeUrl': nodeUrl } : {}),
    };
    const config = { get: (key: string, fallback?: unknown) => settings[key] ?? fallback };
    const ownership = nodeId ? new SessionOwnershipService(sessions, config as never) : undefined;
    const shutdown = { draining: false, isShuttingDown: () => shutdown.draining };
    const webhooks = { dispatch: jest.fn().mockResolvedValue(undefined), recoveryQueue: () => queue };
    const errors = new SessionErrorStore();
    const restrictions = new SessionRestrictionStore();
    const presence = { clear: jest.fn(), getOwnIntent: jest.fn() };
    const watchdog = { clear: jest.fn(), start: jest.fn(), stop: jest.fn() };
    const projector = {
      holdsInbound: false,
      settleParkedChanges: jest.fn().mockResolvedValue(undefined),
      // As the projector does: what is kept for a removed session goes with it.
      forgetSession: (sessionId: string) => queue.forget(sessionId),
    };
    const lifecycle = new SessionEngineLifecycle(
      sessions,
      ds,
      factory as never,
      registry,
      watchdog as never,
      projector as never,
      errors,
      restrictions,
      presence as never,
      events as never,
      webhooks as never,
      hooks as never,
      {} as never,
      config as never,
      undefined,
      undefined,
      ownership,
    );
    const service = new SessionService(
      sessions,
      ds.getRepository(Message),
      ds,
      registry,
      watchdog as never,
      errors,
      restrictions,
      presence as never,
      hooks as never,
      lifecycle,
      {} as never,
      config as never,
      ownership,
      shutdown as never,
    );
    const node = {
      journal,
      queue,
      registry,
      lifecycle,
      service,
      factory,
      engine,
      events,
      hooks,
      shutdown,
      ownership,
      callbacks: () => callbacks!,
    };
    nodes.push(node);
    return node;
  }

  /** The process dies while the database refuses its writes: the journal is all it leaves. */
  const crash = (node: ReturnType<typeof boot>): void => node.journal.close();

  /** The next process starts as the gateway boots one: module init, the queue let go, then the bootstrap hooks. */
  async function restart(options: { nodeId?: string } = {}) {
    const node = boot(options);
    await node.service.onModuleInit();
    node.queue.ready();
    node.service.onApplicationBootstrap();
    await (node.service as unknown as { autoStartRun: Promise<void> }).autoStartRun;
    return node;
  }

  const rowOf = (): Promise<Session> => sessions.findOneByOrFail({ id });
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  /** Until `ready` holds. By time, not event loop turns: how many turns a PostgreSQL round trip takes varies. */
  const until = async (ready: () => boolean | Promise<boolean>): Promise<void> => {
    await waitUntil(ready, 4_000);
    expect(await ready()).toBe(true);
  };
  /** Resolves once a write that `match` picks, answered from now on, has landed and its caller has the answer. */
  const landing = (match: (patch: Record<string, unknown>) => boolean): Promise<void> => {
    const from = answeredWrites.length;
    return until(() => answeredWrites.slice(from).some(match)).then(settle);
  };
  const keptOf = (node: { queue: RecoveryQueue }, field: string) =>
    node.queue.get('session', `${id}:${field}`) as { write: { with?: { pushName?: string } } } | undefined;
  describe('a status write', () => {
    /** The status is written once, then the database refuses the next one: a reconnect that ran out lands FAILED. */
    async function keptFailed() {
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.INITIALIZING);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.FAILED)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      return node;
    }

    it('is written once the database answers, and announced', async () => {
      const node = await keptFailed();

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
      expect(node.events.emitSessionStatus).toHaveBeenLastCalledWith(id, SessionStatus.FAILED);
    });

    // Landed before a claim is handed back: a refusal throws, so the release tries again further apart.
    it('is landed for a claim once the database answers, and a refusal of it throws', async () => {
      const node = await keptFailed();
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.rows.landKept(id)).rejects.toThrow('disk I/O error');

      refuse = undefined;
      await expect(node.lifecycle.rows.landKept(id)).resolves.toBe(true);
      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
    });

    // A live write of the column issued while a kept write of it lands waits for that try (see begin), then is refused in
    // turn and kept under the same key: landing the first one for a claim settles that one only.
    it('keeps a write refused right after a kept write of its column landed for a claim', async () => {
      const node = await keptFailed();
      let newer: Promise<unknown> | undefined;
      afterWrite = patch => {
        if (!newer && patch.status === SessionStatus.FAILED) {
          refuse = next => (next.status === SessionStatus.DISCONNECTED ? unavailable() : undefined);
          newer = node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED).catch((error: unknown) => error);
        }
        return Promise.resolve();
      };

      await expect(node.lifecycle.rows.landKept(id)).resolves.toBe(false);
      expect(await newer).toMatchObject({ message: 'disk I/O error' });
      refuse = undefined;
      afterWrite = undefined;
      expect((await rowOf()).status).toBe(SessionStatus.FAILED);

      await node.queue.flush();
      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
      expect([...node.queue.records('session')]).toHaveLength(0);
    });

    it('lands at the next boot before the reset, so auto-start leaves the failed session down', async () => {
      crash(await keptFailed());

      const next = await restart();

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
      expect(next.factory.create).not.toHaveBeenCalled();
      // What a dead process saw is not announced as current.
      expect(next.events.emitSessionStatus).not.toHaveBeenCalled();
    });

    it('that says an engine runs lands as disconnected when the next boot could not land it before its reset', async () => {
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.FAILED);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.READY)).rejects.toThrow('disk I/O error');
      crash(node);
      // The next boot's first status write, the kept one, is refused; the reset goes through.
      let refused = false;
      refuse = patch => ('status' in patch && !refused ? ((refused = true), unavailable()) : undefined);

      const next = await restart();
      await next.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('gives way to a later status this process wrote', async () => {
      const node = await keptFailed();
      await node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED);

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('gives way to a status another node wrote since', async () => {
      const node = await keptFailed();
      await sessions.update(id, { status: SessionStatus.READY, nodeId: 'node-b' });

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.READY);
    });

    it('gives way to a later write of this process that put back the status it was meant to replace', async () => {
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.READY);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      // The engine came back on its own.
      await node.lifecycle.updateStatus(id, SessionStatus.READY);

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.READY);
    });

    it('is given up with its own loss action once the database rejects it for a reason of its own', async () => {
      const node = await keptFailed();
      refuse = patch => ('status' in patch ? rejected() : undefined);

      for (let pass = 0; pass < 3; pass++) await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.INITIALIZING);
      expect(logged()).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ sessionId: id, reason: 'failures', action: 'session_status_write_lost' }),
      );
    });

    it('keeps one write per session, the newest refused one over the older', async () => {
      const node = await keptFailed();
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      expect([...node.queue.records('session')]).toHaveLength(1);

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('that lands is what the next refused status write is guarded on', async () => {
      const node = await keptFailed();
      await node.queue.flush();
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED)).rejects.toThrow('disk I/O error');
      refuse = undefined;

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('refused after a read of the row that a landing write overtook is guarded on that write', async () => {
      const node = boot();
      await node.service.start(id, { explicit: true });
      expect((await rowOf()).status).not.toBe(SessionStatus.READY);
      // Another start reads the row, and the engine's READY lands while that read's answer is on its way.
      afterRead = () => node.lifecycle.updateStatus(id, SessionStatus.READY).then(() => undefined);
      await expect(node.lifecycle.start(id)).rejects.toThrow('already started');
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.FAILED)).rejects.toThrow('disk I/O error');
      refuse = undefined;

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
    });

    it('refused while an earlier write of the column was on its way stays kept when that one lands', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.READY);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      // The engine came back, and its READY lands well before the answer comes back. Meanwhile the engine fails: its
      // FAILED goes out once the READY has held it up for the limit, and the database refuses it.
      let answer!: () => void;
      const answered = new Promise<void>(resolve => (answer = resolve));
      let landed = false;
      afterWrite = patch => {
        if (patch.status !== SessionStatus.READY) return Promise.resolve();
        landed = true;
        return answered;
      };
      const ready = node.lifecycle.updateStatus(id, SessionStatus.READY);
      await until(() => landed);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      const failed = expect(node.lifecycle.updateStatus(id, SessionStatus.FAILED)).rejects.toThrow('disk I/O error');
      await jest.advanceTimersByTimeAsync(LIVE_WRITE_WAIT_MS);
      await failed;
      refuse = undefined;
      answer();
      await ready;

      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
    });

    it('whose try is on its way when a live status write is sent lands before it', async () => {
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.READY);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      // A pass tries the kept DISCONNECTED, and the engine comes back while that write is on its way to the database.
      let reach!: () => void;
      const reached = new Promise<void>(resolve => (reach = resolve));
      let trying = false;
      beforeWrite = patch => {
        if (patch.status !== SessionStatus.DISCONNECTED) return Promise.resolve();
        trying = true;
        return reached;
      };
      const pass = node.queue.flush();
      await until(() => trying);
      const ready = node.lifecycle.updateStatus(id, SessionStatus.READY);
      await settle();
      reach();
      await pass;
      await ready;

      expect((await rowOf()).status).toBe(SessionStatus.READY);
    });

    it('of a session deleted meanwhile is dropped with it, and nothing is lost', async () => {
      const node = await keptFailed();

      // What a committed delete does: the row goes, then what this process kept of the session.
      await sessions.delete(id);
      node.lifecycle.forgetSession(id);
      await node.queue.flush();

      expect([...node.queue.records('session')]).toHaveLength(0);
      expect(logged()).not.toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ sessionId: id }),
      );
    });

    it('that the journal holds unreadable is let go at the next start', async () => {
      const unreadable = [
        { l: 'session', k: `${id}:status`, v: { s: id } },
        { l: 'session', k: `${id}:phone`, v: { s: id, t: 1, f: 'phone', m: [1] } },
      ];
      writeFileSync(join(dir, 'recovery-journal.jsonl'), unreadable.map(line => `${JSON.stringify(line)}\n`).join(''));

      const next = await restart();

      expect([...next.queue.records('session')]).toHaveLength(0);
      expect(next.factory.create).toHaveBeenCalledTimes(1);
    });

    it('of a launch retired as it started is written once the database answers', async () => {
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.INITIALIZING);
      node.registry.set(id, node.engine as never);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      const controls = (
        node.lifecycle as unknown as { controls: { retireLaunchedEngine(id: string, e: unknown): Promise<void> } }
      ).controls;

      await controls.retireLaunchedEngine(id, node.engine);
      refuse = undefined;
      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('of a start whose engine never finished starting is written once the database answers', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      const node = boot();
      node.engine.initialize.mockReturnValue(new Promise<void>(() => undefined));
      refuse = patch => (patch.status === SessionStatus.DISCONNECTED ? unavailable() : undefined);

      const started = node.lifecycle.start(id).catch((error: unknown) => error);
      await until(() => node.engine.initialize.mock.calls.length > 0);
      await jest.advanceTimersByTimeAsync(resolveEngineInitTimeoutMs());
      expect(await started).toMatchObject({ message: 'disk I/O error' });
      refuse = undefined;
      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('kept as a start runs is settled by the status the timeout of that start writes', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      const node = boot();
      let events: EngineEventCallbacks | undefined;
      node.engine.initialize.mockImplementation((callbacks: EngineEventCallbacks) => {
        events = callbacks;
        return new Promise<void>(() => undefined);
      });
      const started = node.lifecycle.start(id).catch((error: unknown) => error);
      await until(() => events !== undefined);
      // The engine shows a QR whose status the database refuses, and never finishes starting.
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      events!.onQRCode!('qr');
      await until(() => keptOf(node, 'status') !== undefined);
      refuse = undefined;

      await jest.advanceTimersByTimeAsync(resolveEngineInitTimeoutMs());
      await started;

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
      expect([...node.queue.records('session')]).toHaveLength(0);
    });

    it('kept as a launch starts is settled by the status the retirement of that launch writes', async () => {
      const node = boot();
      await node.lifecycle.updateStatus(id, SessionStatus.INITIALIZING);
      node.registry.set(id, node.engine as never);
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.QR_READY)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      const controls = (
        node.lifecycle as unknown as { controls: { retireLaunchedEngine(id: string, e: unknown): Promise<void> } }
      ).controls;

      await controls.retireLaunchedEngine(id, node.engine);

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
      expect([...node.queue.records('session')]).toHaveLength(0);
    });

    it('that hands a failed start back to the next boot, refused as shutdown begins, is written once the database answers', async () => {
      const node = boot();
      node.engine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
      mockRetryPause = () => {
        node.shutdown.draining = true;
        refuse = patch => (patch.status === SessionStatus.DISCONNECTED ? unavailable() : undefined);
      };

      await expect(node.service.start(id, { explicit: true })).rejects.toThrow('Server is shutting down');
      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
      refuse = undefined;
      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('that fails a start, refused, is handed back with that start as shutdown begins, so the next boot restores it', async () => {
      const node = boot();
      node.engine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
      // The database refuses the FAILED of the first attempt; shutdown begins while the start waits to retry.
      refuse = patch => (patch.status === SessionStatus.FAILED ? unavailable() : undefined);
      mockRetryPause = () => {
        refuse = undefined;
        node.shutdown.draining = true;
      };

      await expect(node.service.start(id, { explicit: true })).rejects.toThrow('Server is shutting down');
      expect((await rowOf()).status).toBe(SessionStatus.INITIALIZING);
      crash(node);
      const next = await restart();

      expect(next.factory.create).toHaveBeenCalledTimes(1);
    });

    it('kept while a failed start waits to retry is settled by the hand-back of that start as shutdown begins', async () => {
      const node = boot();
      node.engine.initialize.mockRejectedValueOnce(new EngineTransportError('Protocol error: Target closed'));
      mockRetryPause = async () => {
        mockRetryPause = undefined;
        // Another start of the session meets a database that refuses its status writes; then shutdown begins.
        refuse = patch => ('status' in patch ? unavailable() : undefined);
        await expect(node.service.start(id, { explicit: true })).rejects.toThrow('disk I/O error');
        refuse = undefined;
        expect(keptOf(node, 'status')).toBeDefined();
        node.shutdown.draining = true;
      };

      await expect(node.service.start(id, { explicit: true })).rejects.toThrow('Server is shutting down');

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
      expect([...node.queue.records('session')]).toHaveLength(0);
    });

    it('of a released row a failed start left claiming to run is written once the database answers', async () => {
      // A node that vanished left the row READY on a lapsed lease; this node's start of it fails at launch.
      await sessions.update(id, {
        status: SessionStatus.READY,
        nodeId: 'node-x',
        claimedAt: new Date(Date.now() - 300_000),
        leaseExpiresAt: new Date(Date.now() - 1_000),
      });
      const node = boot({ nodeId: 'node-a' });
      node.factory.create.mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      });
      refuse = patch => (patch.status === SessionStatus.DISCONNECTED ? unavailable() : undefined);

      await expect(node.service.start(id, { explicit: true })).rejects.toThrow('EACCES');
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, nodeId: null });
      refuse = undefined;
      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });
  });

  describe('the READY row', () => {
    /** A fresh link: the session has no number yet, its engine starts, and the database refuses the row its READY writes. */
    async function keptReady(pushName = 'Alice', options: { nodeId?: string } = {}) {
      await sessions.update(id, { phone: null });
      const node = boot(options);
      await node.service.start(id, { explicit: true });
      refuse = patch => ('status' in patch || 'phone' in patch ? unavailable() : undefined);
      node.callbacks().onReady!('628111', pushName);
      await until(() => keptOf(node, 'status') !== undefined && keptOf(node, 'phone') !== undefined);
      refuse = undefined;
      return node;
    }

    it('is written once the database answers', async () => {
      const node = await keptReady();

      await node.queue.flush();

      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, phone: '628111', pushName: 'Alice' });
      expect((await rowOf()).connectedAt).toBeInstanceOf(Date);
    });

    it('survives a restart before the database answers, and the session auto-starts', async () => {
      crash(await keptReady());

      const next = await restart();

      expect(next.factory.create).toHaveBeenCalledTimes(1);
      expect((await rowOf()).phone).toBe('628111');
    });

    it('gives way to a later status and binding this process wrote', async () => {
      const node = await keptReady();
      await node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED);
      const ready = landing(patch => patch.status === SessionStatus.READY);
      const linked = landing(patch => patch.phone === '628222');
      node.callbacks().onReady!('628222', 'Bob');
      await ready;
      await linked;
      await node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED);

      await node.queue.flush();

      expect(await rowOf()).toMatchObject({ status: SessionStatus.DISCONNECTED, phone: '628222', pushName: 'Bob' });
    });

    it('gives way to a binding another node wrote since', async () => {
      const node = await keptReady();
      await sessions.update(id, { phone: '628333', status: SessionStatus.READY, nodeId: 'node-b' });

      await node.queue.flush();

      expect((await rowOf()).phone).toBe('628333');
    });

    it('lands after this node released its claim, as a stop does', async () => {
      const node = await keptReady('Alice', { nodeId: 'node-a' });
      await node.service.stop(id);
      expect((await rowOf()).nodeId).toBeNull();

      await node.queue.flush();

      expect((await rowOf()).phone).toBe('628111');
    });

    it('survives a restart of the same node of a cluster, and the session auto-starts', async () => {
      crash(await keptReady('Alice', { nodeId: 'node-a' }));

      const next = await restart({ nodeId: 'node-a' });
      next.ownership?.stopHeartbeat();

      expect(next.factory.create).toHaveBeenCalledTimes(1);
      expect(await rowOf()).toMatchObject({ phone: '628111', nodeId: 'node-a' });
    });

    it('survives a stop of its node while the database still refuses it, the claim kept for the next start', async () => {
      const node = await keptReady('Alice', { nodeId: 'node-a' });
      refuse = patch => ('status' in patch || 'phone' in patch ? unavailable() : undefined);
      await node.service.onModuleDestroy();
      refuse = undefined;
      expect((await rowOf()).nodeId).toBe('node-a');
      crash(node);

      const next = await restart({ nodeId: 'node-a' });
      next.ownership?.stopHeartbeat();

      expect(next.factory.create).toHaveBeenCalledTimes(1);
      expect((await rowOf()).phone).toBe('628111');
    });

    it('restored after a restart keeps the claim of its session, started again there, when that node stops', async () => {
      crash(await keptReady('Alice', { nodeId: 'node-a' }));
      // The next start of node-a cannot land the binding yet. An operator starts the session there, and node-a stops.
      refuse = patch => ('phone' in patch ? unavailable() : undefined);
      const next = await restart({ nodeId: 'node-a' });
      next.ownership?.stopHeartbeat();
      await next.service.start(id, { explicit: true });
      await next.service.onModuleDestroy();
      refuse = undefined;
      expect((await rowOf()).nodeId).toBe('node-a');
      crash(next);

      const last = await restart({ nodeId: 'node-a' });
      last.ownership?.stopHeartbeat();

      expect((await rowOf()).phone).toBe('628111');
    });

    it('keeps the push name the engine synced after it', async () => {
      const node = await keptReady('');
      node.callbacks().onPushNameChanged!('Alice');
      await until(() => keptOf(node, 'phone')?.write.with?.pushName === undefined);

      await node.queue.flush();

      expect(await rowOf()).toMatchObject({ phone: '628111', pushName: 'Alice' });
    });

    it('settles a status kept before it, when the engine reports READY again', async () => {
      const node = boot();
      await node.service.start(id, { explicit: true });
      const ready = landing(patch => patch.status === SessionStatus.READY);
      node.callbacks().onReady!('628111', 'Alice');
      await ready;
      refuse = patch => ('status' in patch ? unavailable() : undefined);
      await expect(node.lifecycle.updateStatus(id, SessionStatus.DISCONNECTED)).rejects.toThrow('disk I/O error');
      refuse = undefined;

      const again = landing(patch => patch.status === SessionStatus.READY);
      node.callbacks().onReady!('628111', 'Alice');
      await again;
      await node.queue.flush();

      expect((await rowOf()).status).toBe(SessionStatus.READY);
    });

    it('kept is settled by the clear of an unlink that follows it', async () => {
      const node = await keptReady();
      const cleared = landing(patch => patch.phone === null);
      await node.lifecycle.handleEngineDisconnected(id, node.engine as never, 'LOGOUT');
      await cleared;

      await node.queue.flush();

      expect((await rowOf()).phone).toBeNull();
    });

    it('kept is settled by the clear of a logout that follows it', async () => {
      const node = await keptReady();
      await node.service.logout(id);

      await node.queue.flush();

      expect((await rowOf()).phone).toBeNull();
    });

    it('is given up with its own loss action for the binding', async () => {
      const node = await keptReady();
      refuse = patch => ('phone' in patch ? rejected() : undefined);

      for (let pass = 0; pass < 3; pass++) await node.queue.flush();

      expect((await rowOf()).phone).toBeNull();
      expect(logged()).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ sessionId: id, reason: 'failures', action: 'session_phone_write_lost' }),
      );
    });
  });

  describe('the phone clear after an unlink', () => {
    /** The session runs bound to 628111; WhatsApp unlinks it, and the database refuses the clear of its number. */
    async function keptClear(options: { nodeId?: string } = {}) {
      const node = boot(options);
      await node.service.start(id, { explicit: true });
      refuse = patch => ('phone' in patch ? unavailable() : undefined);
      await node.lifecycle.handleEngineDisconnected(id, node.engine as never, 'LOGOUT');
      await until(() => keptOf(node, 'phone') !== undefined);
      refuse = undefined;
      return node;
    }

    it('is written once the database answers', async () => {
      const node = await keptClear();
      expect((await rowOf()).phone).toBe('628111');

      await node.queue.flush();

      expect((await rowOf()).phone).toBeNull();
    });

    it('survives a restart before the database answers, so auto-start leaves the unlinked session down', async () => {
      crash(await keptClear());

      const next = await restart();

      expect((await rowOf()).phone).toBeNull();
      expect(next.factory.create).not.toHaveBeenCalled();
    });

    it('gives way to the number a later READY linked', async () => {
      const node = await keptClear();
      const linked = landing(patch => patch.phone === '628222');
      node.callbacks().onReady!('628222', 'Bob');
      await linked;

      await node.queue.flush();

      expect((await rowOf()).phone).toBe('628222');
    });

    it('gives way to a number another node linked since', async () => {
      const node = await keptClear();
      await sessions.update(id, { phone: '628333', nodeId: 'node-b' });

      await node.queue.flush();

      expect((await rowOf()).phone).toBe('628333');
    });

    it('gives way to the same number linked again since, also while its answer is on its way', async () => {
      const node = await keptClear();
      let answer!: () => void;
      const answered = new Promise<void>(resolve => (answer = resolve));
      afterWrite = patch => (patch.phone === '628111' ? answered : Promise.resolve());
      node.callbacks().onReady!('628111', 'Alice');
      await until(async () => (await rowOf()).pushName === 'Alice');

      // A pass runs after the number landed and before its answer came back.
      await node.queue.flush();
      answer();
      await settle();
      await node.queue.flush();

      expect((await rowOf()).phone).toBe('628111');
    });

    it('keeps the claim through a stop while a live write of the number is on its way', async () => {
      const node = await keptClear({ nodeId: 'node-a' });
      // The engine links again, and its binding is on its way to the database when an operator stops the session.
      let reach!: () => void;
      const reached = new Promise<void>(resolve => (reach = resolve));
      let sent = false;
      beforeWrite = patch => {
        if (patch.phone !== '628222') return Promise.resolve();
        sent = true;
        return reached;
      };
      node.callbacks().onReady!('628222', 'Bob');
      await until(() => sent);
      await node.service.stop(id);
      expect((await rowOf()).nodeId).toBe('node-a');
      // The binding then meets a database that cannot answer.
      refuse = patch => ('phone' in patch ? unavailable() : undefined);
      reach();
      await until(() => keptOf(node, 'phone')?.write.with?.pushName === 'Bob');
      refuse = undefined;

      await node.queue.flush();

      expect((await rowOf()).phone).toBe('628222');
    });

    it('of a logout is written once the database answers', async () => {
      const node = boot();
      await node.service.start(id, { explicit: true });
      refuse = patch => ('phone' in patch ? unavailable() : undefined);

      await expect(node.service.logout(id)).rejects.toThrow('disk I/O error');
      refuse = undefined;
      await node.queue.flush();

      expect((await rowOf()).phone).toBeNull();
    });

    it.each([
      ['answered', (patch: Record<string, unknown>) => 'phone' in patch],
      ['refused too', (patch: Record<string, unknown>) => 'phone' in patch || 'status' in patch],
    ])(
      'of a logout is written once the database answers, with the status that logout writes after it, %s',
      async (_label, refused) => {
        const node = boot();
        await node.service.start(id, { explicit: true });
        node.callbacks().onReady!('628111', 'Alice');
        await landing(patch => patch.status === SessionStatus.READY);
        refuse = patch => (refused(patch) ? unavailable() : undefined);

        await expect(node.service.logout(id)).rejects.toThrow('disk I/O error');
        refuse = undefined;
        await node.queue.flush();

        expect(await rowOf()).toMatchObject({ phone: null, status: SessionStatus.DISCONNECTED });
        expect(node.events.emitSessionStatus).toHaveBeenLastCalledWith(id, SessionStatus.DISCONNECTED);
      },
    );
  });

  describe('a write the shutdown pass left for the next start', () => {
    /** A write of the status to `to` is kept, and the shutdown pass of the session lane meets the database still away. */
    async function leftForNextStart(to: SessionStatus) {
      const node = boot();
      const moves: SessionRowWrite['moves'] = [[SessionStatus.DISCONNECTED, to]];
      node.lifecycle.rows.keep(id, { field: 'status', moves }, unavailable());
      refuse = () => unavailable();
      await node.queue.drain(5_000, ['session']);
      return node;
    }

    it('is written by that pass when the database answers by then, and nothing is left for the next start', async () => {
      const node = boot();
      const moves: SessionRowWrite['moves'] = [[SessionStatus.DISCONNECTED, SessionStatus.FAILED]];
      node.lifecycle.rows.keep(id, { field: 'status', moves }, unavailable());

      await node.queue.drain(5_000, ['session']);

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
      expect([...node.queue.records('session')]).toHaveLength(0);
      expect(node.journal.has('session', `${id}:status`)).toBe(false);
    });

    it('composes with a write of its column refused after that pass, as a kept write does', async () => {
      const node = await leftForNextStart(SessionStatus.INITIALIZING);
      const moves: SessionRowWrite['moves'] = [[SessionStatus.INITIALIZING, SessionStatus.FAILED]];
      node.lifecycle.rows.keep(id, { field: 'status', moves }, unavailable());
      refuse = undefined;
      crash(node);

      await boot().lifecycle.rows.landRestored();

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
    });

    it('is not tried again in this process, so its session keeps the claim, and the next start lands it', async () => {
      const node = await leftForNextStart(SessionStatus.FAILED);
      refuse = undefined;

      await expect(node.lifecycle.rows.landKept(id)).resolves.toBe(false);
      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
      crash(node);
      await boot().lifecycle.rows.landRestored();

      expect((await rowOf()).status).toBe(SessionStatus.FAILED);
    });
  });

  describe('two live writes of one column', () => {
    /** Holds the writes `held` picks before they reach the database, as a pool can keep one waiting for a connection. */
    function holding(held: (patch: Record<string, unknown>) => boolean) {
      const arrived: Array<Record<string, unknown>> = [];
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      beforeWrite = patch => {
        arrived.push(patch);
        return held(patch) ? released : Promise.resolve();
      };
      return { arrived, release };
    }
    const isStatus = (status: SessionStatus) => (patch: Record<string, unknown>) => patch.status === status;

    it('land in the order the engine reported them, also when the first waits for a connection', async () => {
      const node = boot();
      await node.service.start(id, { explicit: true });
      // The engine reports READY, whose write waits for a connection of the pool, and drops at once.
      const ready = holding(isStatus(SessionStatus.READY));
      node.callbacks().onReady!('628111', 'Alice');
      await until(() => ready.arrived.some(isStatus(SessionStatus.READY)));
      node.callbacks().onStateChanged!(EngineStatus.DISCONNECTED);
      await settle();
      // A write that went out meanwhile has landed by the time the READY gets its connection.
      const dropped = isStatus(SessionStatus.DISCONNECTED);
      await until(() => !ready.arrived.some(dropped) || answeredWrites.some(dropped));
      ready.release();
      await until(() => answeredWrites.some(dropped) && answeredWrites.some(isStatus(SessionStatus.READY)));

      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);
    });

    it('of the number land in the order issued: the clear of an unlink after the number a READY linked', async () => {
      const node = boot();
      await node.service.start(id, { explicit: true });
      const linked = holding(patch => patch.phone === '628111');
      node.callbacks().onReady!('628111', 'Alice');
      await until(() => linked.arrived.some(patch => patch.phone === '628111'));
      const unlinked = node.lifecycle.handleEngineDisconnected(id, node.engine as never, 'LOGOUT');
      await settle();
      linked.release();
      await unlinked;
      await until(() => answeredWrites.some(patch => patch.phone === null));

      expect((await rowOf()).phone).toBeNull();
    });
  });

  describe('a later write by another node that puts back the value a kept write replaced', () => {
    /** node-a's database stayed away past its lease, which lapsed: node-b may take the session over. */
    const lapse = (): Promise<unknown> => sessions.update(id, { leaseExpiresAt: new Date(Date.now() - 1_000) });
    const nodeB = () => boot({ nodeId: 'node-b', journalFile: 'node-b.jsonl' });

    /** node-a runs the session linked to 628111; WhatsApp unlinks it, and the database refuses the clear. */
    async function keptUnlinkOnA() {
      const a = boot({ nodeId: 'node-a' });
      await a.service.start(id, { explicit: true });
      const ready = landing(patch => patch.status === SessionStatus.READY);
      const linked = landing(patch => patch.phone === '628111');
      a.callbacks().onReady!('628111', 'Alice');
      await ready;
      await linked;
      refuse = patch => ('phone' in patch ? unavailable() : undefined);
      await a.lifecycle.handleEngineDisconnected(id, a.engine as never, 'LOGOUT');
      await until(() => keptOf(a, 'phone') !== undefined);
      refuse = undefined;
      return a;
    }

    /** node-b takes the session over, the same number links again there, and node-b stops it, handing it back. */
    async function relinkedOnB(): Promise<void> {
      await lapse();
      const b = nodeB();
      await b.service.start(id, { explicit: true });
      const linked = landing(patch => patch.phone === '628111');
      b.callbacks().onReady!('628111', 'Alice');
      await linked;
      await b.service.stop(id);
      expect(await rowOf()).toMatchObject({ nodeId: null, phone: '628111' });
    }

    it('wins over a kept stop record: an operator start on that node, which then hands the session back', async () => {
      const a = boot({ nodeId: 'node-a' });
      await a.service.start(id, { explicit: true });
      refuse = patch => ('desiredState' in patch ? unavailable() : undefined);
      await a.service.forceKill(id);
      refuse = undefined;
      await lapse();
      const b = nodeB();
      b.factory.create.mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      });
      await expect(b.service.start(id, { explicit: true })).rejects.toThrow('EACCES');
      expect(await rowOf()).toMatchObject({ nodeId: null, desiredState: null });

      await a.queue.flush();

      expect((await rowOf()).desiredState).toBeNull();
    });

    it('wins over a kept phone clear: the same number linked again on that node, which then stops', async () => {
      const a = await keptUnlinkOnA();
      await relinkedOnB();

      await a.queue.flush();

      expect((await rowOf()).phone).toBe('628111');
    });

    it('wins over a kept phone clear when this node takes the session back afterwards', async () => {
      const a = await keptUnlinkOnA();
      await relinkedOnB();
      // node-a's heartbeat finds the claim gone and tears its engine down, then an operator starts the session there.
      await a.ownership!.renew();
      await a.lifecycle.stopOrphanEngines([id]);
      await a.service.start(id, { explicit: true });
      expect((await rowOf()).nodeId).toBe('node-a');

      await a.queue.flush();

      expect((await rowOf()).phone).toBe('628111');
    });

    it('wins over a kept stop record, also once this node keeps a write of that record under a later claim', async () => {
      const a = boot({ nodeId: 'node-a' });
      await a.service.start(id, { explicit: true });
      refuse = patch => ('desiredState' in patch ? unavailable() : undefined);
      await a.service.forceKill(id);
      refuse = undefined;
      await lapse();
      const b = nodeB();
      b.factory.create.mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      });
      await expect(b.service.start(id, { explicit: true })).rejects.toThrow('EACCES');
      // node-a's heartbeat finds the claim gone. A delete of the session there then fails before removing anything,
      // and the database refuses the clear of the record that delete wrote.
      await a.ownership!.renew();
      const fences = (a.lifecycle as unknown as { fences: { awaitPendingTeardown(name: string): Promise<void> } })
        .fences;
      jest.spyOn(fences, 'awaitPendingTeardown').mockRejectedValueOnce(new Error('a logout teardown is pending'));
      refuse = patch => (patch.desiredState === null ? unavailable() : undefined);
      await expect(a.service.delete(id)).rejects.toThrow('a logout teardown is pending');
      refuse = undefined;

      await a.queue.flush();

      expect((await rowOf()).desiredState).toBeNull();
    });
  });

  describe('a stop record', () => {
    /** The session runs; the database refuses the stop its force-kill records, and the kill goes on. */
    async function keptKill(options: { nodeId?: string } = {}) {
      const node = boot(options);
      await node.service.start(id, { explicit: true });
      refuse = patch => ('desiredState' in patch ? unavailable() : undefined);
      await node.service.forceKill(id);
      expect(node.engine.forceDestroy).toHaveBeenCalledTimes(1);
      refuse = undefined;
      return node;
    }

    it('of a force-kill is written once the database answers, and the kill does not wait for it', async () => {
      const node = await keptKill();
      expect((await rowOf()).desiredState).toBeNull();

      await node.queue.flush();

      expect((await rowOf()).desiredState).toBe('stopped');
    });

    it('of a force-kill survives a restart before the database answers, so auto-start leaves the session down', async () => {
      crash(await keptKill());

      const next = await restart();

      expect((await rowOf()).desiredState).toBe('stopped');
      expect(next.factory.create).not.toHaveBeenCalled();
    });

    it("is honoured by a start other than an operator's before it lands", async () => {
      const node = await keptKill();

      await expect(node.service.start(id)).rejects.toThrow('was stopped');

      expect(node.factory.create).toHaveBeenCalledTimes(1);
    });

    it("gives way to an operator's start sent after it", async () => {
      const node = await keptKill();
      await node.service.start(id, { explicit: true });

      await node.queue.flush();

      expect((await rowOf()).desiredState).toBeNull();
      expect(node.registry.has(id)).toBe(true);
    });

    it('gives way to another node that took the session since', async () => {
      const node = await keptKill({ nodeId: 'node-a' });
      await sessions.update(id, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });

      await node.queue.flush();

      expect((await rowOf()).desiredState).toBeNull();
    });

    it('of a force-kill keeps the claim it was written under until it lands', async () => {
      const node = await keptKill({ nodeId: 'node-a' });
      expect((await rowOf()).nodeId).toBe('node-a');

      await node.queue.flush();

      expect((await rowOf()).desiredState).toBe('stopped');
    });

    it('holds back no other kept write while a delete of its session runs on this node', async () => {
      const other = (
        await sessions.save(sessions.create({ name: 'other', status: SessionStatus.DISCONNECTED, config: {} }))
      ).id;
      const node = await keptKill();
      await node.lifecycle.updateStatus(other, SessionStatus.INITIALIZING);
      // The database still refuses: a pass finds it so, and from then on the queue tries one record first.
      refuse = () => unavailable();
      await expect(node.lifecycle.updateStatus(other, SessionStatus.FAILED)).rejects.toThrow('disk I/O error');
      await node.queue.flush();
      const endDelete = node.lifecycle.holdDelete(id);
      refuse = undefined;

      await node.queue.flush();
      endDelete();

      expect((await sessions.findOneByOrFail({ id: other })).status).toBe(SessionStatus.FAILED);
      expect((await rowOf()).desiredState).toBe('stopped');
    });

    it('that a stop landing during a start re-records is written once the database answers', async () => {
      // An explicit start clears the stop it read just after a new stop wrote the same record, erasing it.
      await sessions.update(id, { desiredState: 'stopped' });
      const node = boot();
      let stopping: Promise<unknown> | undefined;
      beforeWrite = async patch => {
        if (stopping || patch.desiredState !== null) return;
        stopping = node.service.stop(id);
        await stopping;
        refuse = next => (next.desiredState === 'stopped' ? unavailable() : undefined);
      };

      await node.service.start(id, { explicit: true });
      beforeWrite = undefined;
      refuse = undefined;
      expect((await rowOf()).desiredState).toBeNull();
      await node.queue.flush();

      expect((await rowOf()).desiredState).toBe('stopped');
      expect(node.registry.has(id)).toBe(false);
    });

    it('cleared after a failed delete, refused, is taken over by the next delete of the session', async () => {
      const node = boot();
      const fences = (node.lifecycle as unknown as { fences: { awaitPendingTeardown(name: string): Promise<void> } })
        .fences;
      jest
        .spyOn(fences, 'awaitPendingTeardown')
        .mockRejectedValueOnce(new Error('a logout teardown is pending'))
        .mockRejectedValueOnce(new Error('a logout teardown is pending'));
      refuse = patch => (patch.desiredState === null ? unavailable() : undefined);
      await expect(node.service.delete(id)).rejects.toThrow('a logout teardown is pending');
      refuse = undefined;

      await expect(node.service.delete(id)).rejects.toThrow('a logout teardown is pending');

      expect((await rowOf()).desiredState).toBeNull();
      expect([...node.queue.records('session')]).toHaveLength(0);
    });

    it('cleared after a delete that failed before removing anything is written once the database answers', async () => {
      const node = boot();
      const fences = (node.lifecycle as unknown as { fences: { awaitPendingTeardown(name: string): Promise<void> } })
        .fences;
      jest.spyOn(fences, 'awaitPendingTeardown').mockRejectedValueOnce(new Error('a logout teardown is pending'));
      refuse = patch => (patch.desiredState === null ? unavailable() : undefined);

      await expect(node.service.delete(id)).rejects.toThrow('a logout teardown is pending');
      refuse = undefined;
      expect((await rowOf()).desiredState).toBe('deleting');
      await node.queue.flush();

      expect((await rowOf()).desiredState).toBeNull();
    });

    it('of a force-kill outlasts the clear of a delete that failed after it, both refused', async () => {
      const node = await keptKill();
      const fences = (node.lifecycle as unknown as { fences: { awaitPendingTeardown(name: string): Promise<void> } })
        .fences;
      jest.spyOn(fences, 'awaitPendingTeardown').mockRejectedValueOnce(new Error('a logout teardown is pending'));
      refuse = patch => (patch.desiredState === null ? unavailable() : undefined);

      await expect(node.service.delete(id)).rejects.toThrow('a logout teardown is pending');
      refuse = undefined;
      expect((await rowOf()).desiredState).toBe('deleting');
      expect([...node.queue.records('session')]).toHaveLength(1);
      await node.queue.flush();

      expect((await rowOf()).desiredState).toBe('stopped');
    });

    it('is given up with its own loss action', async () => {
      const node = await keptKill();
      refuse = patch => ('desiredState' in patch ? rejected() : undefined);

      for (let pass = 0; pass < 3; pass++) await node.queue.flush();

      expect((await rowOf()).desiredState).toBeNull();
      expect(logged()).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        expect.objectContaining({ sessionId: id, reason: 'failures', action: 'session_stop_write_lost' }),
      );
    });

    it('pushNameWritten strips only pushName and preserves pairedNodeId and pairedNodeUrl clears or values', async () => {
      const node = boot();
      await sessions.update(id, {
        phone: '628111',
        pushName: 'Old',
        pairedNodeId: 'pod-a',
        pairedNodeUrl: 'http://pod-a:2785',
      });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, node.lifecycle.rows.mark(id));

      expect(
        node.lifecycle.rows.keepSet(id, 'phone', null, unavailable(), {
          owners: node.lifecycle.rows.owners(),
          with: { pushName: 'Stale', pairedNodeId: null, pairedNodeUrl: null },
        }),
      ).toBe(true);
      node.lifecycle.rows.pushNameWritten(id);

      const kept = node.lifecycle.rows.kept(id, 'phone');
      expect(kept?.write.with).toEqual({ pairedNodeId: null, pairedNodeUrl: null });

      await node.queue.flush();
      const updated = await rowOf();
      expect(updated.phone).toBeNull();
      expect(updated.pushName).toBe('Old');
      expect(updated.pairedNodeId).toBeNull();
      expect(updated.pairedNodeUrl).toBeNull();

      // When pushName is the only field in `with`, stripping it collapses `with` to undefined.
      expect(
        node.lifecycle.rows.keepSet(id, 'phone', '628222', unavailable(), {
          owners: node.lifecycle.rows.owners(),
          with: { pushName: 'OnlyPush' },
        }),
      ).toBe(true);
      node.lifecycle.rows.pushNameWritten(id);
      expect(node.lifecycle.rows.kept(id, 'phone')?.write.with).toBeUndefined();
    });

    it('downgrades allowUnowned ([node, null]) keepSet writes to [null] when unowned, landing only on an unowned row', async () => {
      const node = boot({ nodeId: 'node-a' });
      await sessions.update(id, { status: SessionStatus.READY, nodeId: null, leaseExpiresAt: null });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, node.lifecycle.rows.mark(id));
      expect(node.ownership!.owns(id)).toBe(false);

      // A strict owner-only write ([node-a]) is still dropped when this node does not own the session.
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: ['node-a'],
        }),
      ).toBe(false);
      expect(node.lifecycle.rows.kept(id, 'status')).toBeUndefined();

      // An allowUnowned write ([node-a, null]) is preserved as [null] with no claim fence.
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: ['node-a', null],
        }),
      ).toBe(true);
      const kept = node.lifecycle.rows.kept(id, 'status');
      expect(kept?.write.owners).toEqual([null]);
      expect(kept?.claim).toBeUndefined();

      // When the DB recovers while the row is unowned, the write lands cleanly.
      await node.queue.flush();
      expect((await rowOf()).status).toBe(SessionStatus.DISCONNECTED);

      // If another node claims the row before the DB recovers, the downgraded [null] write does not overwrite it.
      await sessions.update(id, {
        status: SessionStatus.READY,
        nodeId: 'node-b',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, node.lifecycle.rows.mark(id));
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: ['node-a', null],
        }),
      ).toBe(true);
      await node.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, nodeId: 'node-b' });
    });

    it('owners(true) returns [nodeId, null] when ownership is active and undefined without ownership', () => {
      const haNode = boot({ nodeId: 'node-a' });
      expect(haNode.lifecycle.rows.owners()).toEqual(['node-a']);
      expect(haNode.lifecycle.rows.owners(true)).toEqual(['node-a', null]);

      const singleNode = boot();
      expect(singleNode.lifecycle.rows.owners()).toBeUndefined();
      expect(singleNode.lifecycle.rows.owners(true)).toBeUndefined();
    });

    it('apply() narrows claim-lost allowUnowned ([node, null]) writes to [null] instead of discarding them', async () => {
      const node = boot({ nodeId: 'node-a' });
      await expect(node.ownership!.claim(id)).resolves.toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: 'node-a' });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, node.lifecycle.rows.mark(id));

      // Park an allowUnowned write while the claim is active: claim() is captured and initially true.
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: node.lifecycle.rows.owners(true),
        }),
      ).toBe(true);
      const kept = node.lifecycle.rows.kept(id, 'status');
      expect(kept?.write.owners).toEqual(['node-a', null]);
      expect(kept?.claim?.()).toBe(true);

      // Claim ends and row becomes unowned before DB recovery flush.
      await node.ownership!.release(id);
      expect(kept?.claim?.()).toBe(false);
      expect((await rowOf()).nodeId).toBeNull();

      await node.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.DISCONNECTED, nodeId: null });

      // If a peer claimed the row after claim loss, the narrowed [null] write leaves the peer row intact.
      await expect(node.ownership!.claim(id)).resolves.toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: 'node-a' });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, node.lifecycle.rows.mark(id));
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: node.lifecycle.rows.owners(true),
        }),
      ).toBe(true);
      await node.ownership!.release(id);
      await sessions.update(id, {
        status: SessionStatus.READY,
        nodeId: 'node-b',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      await node.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, nodeId: 'node-b' });

      // If this same node re-claimed the row under a fresh claim, the earlier claim's narrowed [null] write does not clobber it.
      await sessions.update(id, { status: SessionStatus.READY, nodeId: null, leaseExpiresAt: null });
      await expect(node.ownership!.claim(id)).resolves.toBe(true);
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, node.lifecycle.rows.mark(id));
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: node.lifecycle.rows.owners(true),
        }),
      ).toBe(true);
      await node.ownership!.release(id);
      await expect(node.ownership!.claim(id)).resolves.toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: 'node-a' });
      await node.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, nodeId: 'node-a' });

      // An owner-only write ([node-a]) is still discarded after claim loss even if the row is unowned.
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, node.lifecycle.rows.mark(id));
      expect(
        node.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: node.lifecycle.rows.owners(),
        }),
      ).toBe(true);
      await node.ownership!.release(id);
      await node.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, nodeId: null });
    });

    it('parks and lands logout clearPhone on an unowned row after claim release when DB temporarily refuses', async () => {
      const node = boot({ nodeId: 'node-a' });
      await sessions.update(id, {
        status: SessionStatus.READY,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
      await node.service.start(id, { explicit: true });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, node.lifecycle.rows.mark(id));

      refuse = patch => ('phone' in patch ? unavailable() : undefined);
      await expect(node.service.logout(id)).rejects.toThrow('disk I/O error');
      refuse = undefined;

      // Even if the claim was released leaving the row unowned, the parked clearPhone write narrows to [null] and lands.
      await node.ownership!.release(id);
      expect((await rowOf()).nodeId).toBeNull();
      expect((await rowOf()).phone).toBe('628111');

      await node.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: null,
        pairedNodeId: null,
        pairedNodeUrl: null,
      });
    });

    it('discards a pre-loss allowUnowned ([node, null]) write after lease loss even if the peer later releases the row', async () => {
      const nodeA = boot({ nodeId: 'node-a' });
      await expect(nodeA.ownership!.claim(id)).resolves.toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: 'node-a' });
      nodeA.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: null }, nodeA.lifecycle.rows.mark(id));

      expect(
        nodeA.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: nodeA.lifecycle.rows.owners(true),
        }),
      ).toBe(true);

      // Lease lapses and node-b claims then releases the row; node-a's heartbeat records lease loss.
      await sessions.update(id, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeA.ownership!.renew();
      expect(nodeA.ownership!.hasLostLease(id)).toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: null, leaseExpiresAt: null });

      await nodeA.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, nodeId: null });
    });

    it('parks and replays post-init relink pairedNodeId clear when DB refuses after initializeEngine', async () => {
      const nodeB = boot({ nodeId: 'node-b', journalFile: 'node-b-relink.jsonl' });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });

      refuse = patch => ('pairedNodeId' in patch ? unavailable() : undefined);
      await expect(nodeB.service.start(id, { explicit: true, relink: true })).resolves.toMatchObject({ id });
      refuse = undefined;

      expect(nodeB.registry.has(id)).toBe(true);
      expect(await rowOf()).toMatchObject({
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });

      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pairedNodeId: null,
        pairedNodeUrl: null,
      });
    });

    it('skips parking a relink pairedNodeId clear when onReady already parked pairedNodeId for this node', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-relink-ready-parked.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });

      nodeB.engine.initialize.mockImplementationOnce(cb => {
        refuse = patch => ('phone' in patch || 'pairedNodeId' in patch ? unavailable() : undefined);
        nodeB.engine.getStatus.mockReturnValue(EngineStatus.READY);
        cb.onReady?.('628111', 'Alice');
        return Promise.resolve();
      });

      await expect(nodeB.service.start(id, { explicit: true, relink: true })).resolves.toMatchObject({ id });
      refuse = undefined;

      const kept = nodeB.lifecycle.rows.kept(id, 'phone');
      expect(kept?.write.with).toMatchObject({
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });

      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });
    });

    it('skips parking a relink pairedNodeId clear when its DB update fails after onReady arrived in flight', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-relink-inflight-ready.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });

      let triggered = false;
      beforeWrite = patch => {
        if (!triggered && patch.pairedNodeId === null) {
          triggered = true;
          nodeB.callbacks().onReady!('628111', 'Alice');
        }
        return Promise.resolve();
      };
      refuse = patch => (patch.pairedNodeId === null ? unavailable() : undefined);

      await expect(nodeB.service.start(id, { explicit: true, relink: true })).resolves.toMatchObject({ id });
      beforeWrite = undefined;
      refuse = undefined;

      await until(async () => (await rowOf()).pairedNodeId === 'node-b');
      expect(nodeB.lifecycle.rows.kept(id, 'phone')).toBeUndefined();
      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });
    });

    it('settles a parked relink pairedNodeId clear when a LID-only onReady writes paired affinity', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-relink-lid-ready.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });

      refuse = patch => ('pairedNodeId' in patch ? unavailable() : undefined);
      await expect(nodeB.service.start(id, { explicit: true, relink: true })).resolves.toMatchObject({ id });
      refuse = undefined;
      expect(nodeB.lifecycle.rows.kept(id, 'phone')?.write.with).toEqual({
        pairedNodeId: null,
        pairedNodeUrl: null,
        pairedCredential: null,
        pairedCredentialAt: null,
      });

      // LID-only onReady reports empty phone while the row already holds phone '628111'.
      const paired = landing(patch => patch.pairedNodeId === 'node-b');
      nodeB.callbacks().onReady!('', 'Alice');
      await paired;

      expect(nodeB.lifecycle.rows.kept(id, 'phone')).toBeUndefined();
      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });
    });

    it('preserves a parked terminal unlink phone clear when a LID-only onReady writes paired affinity', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-lid-ready-preserves-unlink.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
      await nodeB.service.start(id, { explicit: true });
      nodeB.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, nodeB.lifecycle.rows.mark(id));

      // Park a terminal unlink (phone -> null) with pairedNodeId: null.
      expect(
        nodeB.lifecycle.rows.keepSet(id, 'phone', null, unavailable(), {
          owners: nodeB.lifecycle.rows.owners(),
          with: { pairedNodeId: null, pairedNodeUrl: null },
        }),
      ).toBe(true);

      const paired = landing(patch => patch.pairedNodeId === 'node-b');
      nodeB.callbacks().onReady!('', 'Alice');
      await paired;

      // Only pairedNodeId/pairedNodeUrl are stripped; the parked phone -> null transition remains intact.
      const kept = nodeB.lifecycle.rows.kept(id, 'phone');
      expect(kept?.write.moves).toEqual([['628111', null]]);
      expect(kept?.write.with).toBeUndefined();

      await nodeB.queue.flush();
      expect((await rowOf()).phone).toBeNull();
    });

    it('preserves a parked pushName update when a LID-only onReady writes paired affinity', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-lid-ready-preserves-pushname.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pushName: null,
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
      await nodeB.service.start(id, { explicit: true });
      nodeB.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, nodeB.lifecycle.rows.mark(id));

      expect(
        nodeB.lifecycle.rows.keepSet(id, 'phone', '628111', unavailable(), {
          owners: nodeB.lifecycle.rows.owners(),
          with: { pushName: 'Alice', pairedNodeId: 'node-a', pairedNodeUrl: 'http://node-a:2785' },
        }),
      ).toBe(true);

      const paired = landing(patch => patch.pairedNodeId === 'node-b');
      nodeB.callbacks().onReady!('', '');
      await paired;

      const kept = nodeB.lifecycle.rows.kept(id, 'phone');
      expect(kept?.write.with).toEqual({ pushName: 'Alice' });

      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pushName: 'Alice',
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });
    });

    it('parks and replays paired affinity on LID-only onReady DB failure when phone is known non-null', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-lid-ready-parks-affinity.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
      await nodeB.service.start(id, { explicit: true });

      refuse = patch => ('pairedNodeId' in patch ? unavailable() : undefined);
      nodeB.callbacks().onReady!('', 'Alice');
      await until(() => nodeB.lifecycle.rows.kept(id, 'phone')?.write.with?.pairedNodeId === 'node-b');
      refuse = undefined;

      const kept = nodeB.lifecycle.rows.kept(id, 'phone');
      expect(kept?.write.moves).toEqual([['628111', '628111']]);
      expect(kept?.write.with).toEqual({
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
        pairedCredential: null,
        pairedCredentialAt: null,
      });

      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });
    });

    it('skips parking paired affinity on LID-only onReady DB failure when phone is null or a terminal unlink is parked', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-lid-ready-skip-park.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: null,
        pairedNodeId: null,
        pairedNodeUrl: null,
      });
      await nodeB.service.start(id, { explicit: true });

      expect(
        nodeB.lifecycle.rows.keepPairedAffinity(
          id,
          { pairedNodeId: 'node-b', pairedNodeUrl: 'http://node-b:2785' },
          unavailable(),
          { owners: nodeB.lifecycle.rows.owners() },
        ),
      ).toBe(false);
      expect(nodeB.lifecycle.rows.kept(id, 'phone')).toBeUndefined();

      // Now simulate a known bound phone with an active parked terminal unlink (phone -> null).
      await sessions.update(id, { phone: '628111', pairedNodeId: 'node-a', pairedNodeUrl: 'http://node-a:2785' });
      nodeB.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, nodeB.lifecycle.rows.mark(id));
      expect(
        nodeB.lifecycle.rows.keepSet(id, 'phone', null, unavailable(), {
          owners: nodeB.lifecycle.rows.owners(),
          with: { pairedNodeId: null, pairedNodeUrl: null },
        }),
      ).toBe(true);

      refuse = patch => ('pairedNodeId' in patch ? unavailable() : undefined);
      nodeB.callbacks().onReady!('', 'Alice');
      await until(() =>
        (sessions.update as jest.Mock).mock.calls.some(
          ([, p]) => (p as { pairedNodeId?: unknown }).pairedNodeId === 'node-b',
        ),
      );
      refuse = undefined;

      // The parked terminal unlink must remain untouched and land cleanly on flush.
      const kept = nodeB.lifecycle.rows.kept(id, 'phone');
      expect(kept?.write.moves).toEqual([['628111', null]]);
      expect(kept?.write.with).toEqual({ pairedNodeId: null, pairedNodeUrl: null });

      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: null,
        pairedNodeId: null,
        pairedNodeUrl: null,
      });
    });

    it('discards parked LID-only paired affinity after claim loss', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-lid-ready-claim-loss.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
      await nodeB.service.start(id, { explicit: true });

      refuse = patch => ('pairedNodeId' in patch ? unavailable() : undefined);
      nodeB.callbacks().onReady!('', 'Alice');
      await until(() => nodeB.lifecycle.rows.kept(id, 'phone')?.write.with?.pairedNodeId === 'node-b');
      refuse = undefined;

      // Peer takes over the row and lease expires on node-b.
      await sessions.update(id, { nodeId: 'node-c', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeB.ownership!.renew();
      expect(nodeB.ownership!.hasLostLease(id)).toBe(true);

      await nodeB.queue.flush();
      expect(await rowOf()).toMatchObject({
        nodeId: 'node-c',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
    });

    it('strips stale pre-relink paired affinity before initializeEngine on same-node relink', async () => {
      const nodeA = boot({
        nodeId: 'node-a',
        nodeUrl: 'http://node-a:2785',
        journalFile: 'node-a-same-node-relink.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });
      await expect(nodeA.ownership!.claim(id)).resolves.toBe(true);
      nodeA.lifecycle.rows.saw(
        id,
        { status: SessionStatus.DISCONNECTED, phone: '628111' },
        nodeA.lifecycle.rows.mark(id),
      );

      // Pre-relink parked READY write under the same node's live claim generation.
      expect(
        nodeA.lifecycle.rows.keepSet(id, 'phone', '628111', unavailable(), {
          owners: nodeA.lifecycle.rows.owners(),
          with: { pushName: 'Alice', pairedNodeId: 'node-a', pairedNodeUrl: 'http://node-a:2785' },
        }),
      ).toBe(true);

      let keptDuringInit: ReturnType<typeof nodeA.lifecycle.rows.kept>;
      nodeA.engine.initialize.mockImplementationOnce(() => {
        keptDuringInit = nodeA.lifecycle.rows.kept(id, 'phone');
        return Promise.resolve();
      });

      // Refuse pairedNodeId clear so clearPairedNodeAfterRelink takes its catch path.
      refuse = patch => ('pairedNodeId' in patch ? unavailable() : undefined);
      await expect(nodeA.service.start(id, { explicit: true, relink: true })).resolves.toMatchObject({ id });
      refuse = undefined;

      // Before initializeEngine, stale pairedNodeId/pairedNodeUrl were stripped while pushName stayed.
      expect(keptDuringInit!.write.with).toEqual({ pushName: 'Alice' });
      // Because stale pairedNodeId was stripped, alreadyPairedHere did not false-positive and the clear parked.
      expect(nodeA.lifecycle.rows.kept(id, 'phone')?.write.with).toEqual({
        pushName: 'Alice',
        pairedNodeId: null,
        pairedNodeUrl: null,
        pairedCredential: null,
        pairedCredentialAt: null,
      });

      await nodeA.queue.flush();
      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pushName: 'Alice',
        pairedNodeId: null,
        pairedNodeUrl: null,
      });
    });

    it('does not wipe freshly persisted paired affinity when a relink engine disconnects right after READY', async () => {
      const nodeB = boot({
        nodeId: 'node-b',
        nodeUrl: 'http://node-b:2785',
        journalFile: 'node-b-relink-ready-then-disconnect.jsonl',
      });
      await sessions.update(id, {
        status: SessionStatus.DISCONNECTED,
        phone: '628111',
        pairedNodeId: 'node-a',
        pairedNodeUrl: 'http://node-a:2785',
      });

      nodeB.engine.initialize.mockImplementationOnce(cb => {
        // Engine reaches READY and writes pairedNodeId = node-b, then transiently disconnects
        // before initialize() resolves (clearing reconnectState.readyAt in scheduleReconnect).
        nodeB.engine.getStatus.mockReturnValue(EngineStatus.READY);
        cb.onReady?.('628111', 'Alice');
        nodeB.engine.getStatus.mockReturnValue(EngineStatus.DISCONNECTED);
        cb.onDisconnected?.('CONFLICT');
        return Promise.resolve();
      });

      await expect(nodeB.service.start(id, { explicit: true, relink: true })).resolves.toMatchObject({ id });
      await until(async () => (await rowOf()).pairedNodeId === 'node-b');
      await nodeB.queue.flush();

      expect(await rowOf()).toMatchObject({
        phone: '628111',
        pairedNodeId: 'node-b',
        pairedNodeUrl: 'http://node-b:2785/',
      });
    });

    it('rejects owners(true) keep() narrowing when hasLostLease is already true before keep() runs', async () => {
      const nodeA = boot({ nodeId: 'node-a', journalFile: 'node-a-lost-lease-keep.jsonl' });
      await expect(nodeA.ownership!.claim(id)).resolves.toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: 'node-a', phone: '628111' });
      nodeA.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, nodeA.lifecycle.rows.mark(id));

      // Peer takes over, node-a observes lease loss, then peer releases leaving the row unowned.
      await sessions.update(id, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeA.ownership!.renew();
      expect(nodeA.ownership!.hasLostLease(id)).toBe(true);
      await sessions.update(id, { status: SessionStatus.READY, nodeId: null, leaseExpiresAt: null });

      expect(
        nodeA.lifecycle.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, unavailable(), {
          owners: nodeA.lifecycle.rows.owners(true),
        }),
      ).toBe(false);
      expect(
        nodeA.lifecycle.rows.keepSet(id, 'phone', null, unavailable(), {
          owners: nodeA.lifecycle.rows.owners(true),
          with: { pairedNodeId: null, pairedNodeUrl: null },
        }),
      ).toBe(false);
      expect(nodeA.lifecycle.rows.kept(id, 'status')).toBeUndefined();
      expect(nodeA.lifecycle.rows.kept(id, 'phone')).toBeUndefined();

      await nodeA.queue.flush();
      expect(await rowOf()).toMatchObject({ status: SessionStatus.READY, phone: '628111', nodeId: null });
    });

    it('parks an explicit unowned ([null]) operator desiredState write even when hasLostLease is true', async () => {
      const nodeA = boot({ nodeId: 'node-a', journalFile: 'node-a-explicit-unowned-stop.jsonl' });
      await nodeA.service.start(id, { explicit: true });
      // Peer takes over, node-a observes lease loss, then peer releases leaving the row unowned.
      await sessions.update(id, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeA.ownership!.renew();
      expect(nodeA.ownership!.hasLostLease(id)).toBe(true);
      expect(nodeA.ownership!.owns(id)).toBe(false);
      await sessions.update(id, { nodeId: null, leaseExpiresAt: null, desiredState: null });

      // Operator force-kills the local engine while DB refuses desiredState writes:
      // forceKill passes [null] directly because this node no longer holds the claim.
      refuse = patch => ('desiredState' in patch ? unavailable() : undefined);
      await nodeA.service.forceKill(id);
      refuse = undefined;

      expect(nodeA.lifecycle.rows.kept(id, 'desiredState')?.write.owners).toEqual([null]);
      expect((await rowOf()).desiredState).toBeNull();

      await nodeA.queue.flush();
      expect((await rowOf()).desiredState).toBe('stopped');

      // An explicit [null] desiredState write parked while hasLostLease is true still leaves
      // a peer-owned row untouched if another node claims it before recovery.
      await sessions.update(id, {
        desiredState: null,
        nodeId: 'node-b',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      expect(
        nodeA.lifecycle.rows.keep(
          id,
          { field: 'desiredState', moves: [[null, 'stopped']], owners: [null] },
          unavailable(),
        ),
      ).toBe(true);
      await nodeA.queue.flush();
      expect(await rowOf()).toMatchObject({ desiredState: null, nodeId: 'node-b' });
    });

    it('lands pairedCredential and pairedCredentialAt (both ISO timestamp and null without epoch fallback) and strips them in pairedNodeWritten', async () => {
      const node = boot({ nodeId: 'node-a', journalFile: 'node-a-paired-cred-park.jsonl' });
      const stampedAt = new Date('2026-12-16T11:22:33.000Z');
      await sessions.update(id, { status: SessionStatus.READY, phone: '628111' });
      await node.service.start(id, { explicit: true });
      node.lifecycle.rows.saw(id, { status: SessionStatus.READY, phone: '628111' }, node.lifecycle.rows.mark(id));

      expect(
        node.lifecycle.rows.keepPairedAffinity(
          id,
          {
            pairedNodeId: 'node-a',
            pairedNodeUrl: 'http://node-a:2785/',
            pairedCredential: 'f'.repeat(64),
            pairedCredentialAt: stampedAt.toISOString(),
          },
          unavailable(),
          { owners: node.lifecycle.rows.owners() },
        ),
      ).toBe(true);

      await node.queue.flush();
      const landed = await rowOf();
      expect(landed.pairedCredential).toBe('f'.repeat(64));
      expect(landed.pairedCredentialAt).toBeInstanceOf(Date);
      expect(landed.pairedCredentialAt?.getTime()).toBe(stampedAt.getTime());

      // Landing null pairedCredentialAt keeps null (never coerced to 1970-01-01).
      expect(
        node.lifecycle.rows.keepPairedAffinity(
          id,
          {
            pairedNodeId: 'node-a',
            pairedNodeUrl: 'http://node-a:2785/',
            pairedCredential: null,
            pairedCredentialAt: null,
          },
          unavailable(),
          { owners: node.lifecycle.rows.owners() },
        ),
      ).toBe(true);
      await node.queue.flush();
      const nulled = await rowOf();
      expect(nulled.pairedCredential).toBeNull();
      expect(nulled.pairedCredentialAt).toBeNull();

      // pairedNodeWritten strips pairedCredential and pairedCredentialAt alongside pairedNodeId/pairedNodeUrl.
      expect(
        node.lifecycle.rows.keepSet(id, 'phone', '628111', unavailable(), {
          owners: node.lifecycle.rows.owners(),
          with: {
            pushName: 'Alice',
            pairedNodeId: 'node-a',
            pairedNodeUrl: 'http://node-a:2785/',
            pairedCredential: 'e'.repeat(64),
            pairedCredentialAt: stampedAt.toISOString(),
          },
        }),
      ).toBe(true);
      const superseded = node.lifecycle.rows.kept(id, 'phone');
      node.lifecycle.rows.pairedNodeWritten(id, superseded);
      expect(node.lifecycle.rows.kept(id, 'phone')?.write.with).toEqual({ pushName: 'Alice' });
    });
  });
});
