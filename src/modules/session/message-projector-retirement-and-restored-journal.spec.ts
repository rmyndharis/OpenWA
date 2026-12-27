import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { MessageProjector } from './message-projector.service';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionEngineEventWiring, type SessionEngineWiringHost } from './session-engine-event-wiring';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { Session, SessionStatus } from './entities/session.entity';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { RecoveryQueue, recoveryQueueOptions } from '../../common/utils/recovery-queue';
import { RecoveryJournal } from '../../common/utils/recovery-journal';
import { createLogger } from '../../common/services/logger.service';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { waitUntil } from '../../../test/helpers/wait-until';

const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const CHAT_ID = '628111@c.us';

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('announced revokes across engine replacement, keepsRetired parking, and restored journal ownership', () => {
  describe('announced revoke across same-node engine replacement vs cluster ownership loss', () => {
    it('clears the stored row and withdraws outbox copies when the engine is replaced on the same node after message.revoked is announced', async () => {
      const engines = new EngineRegistry();
      const engineA = { id: 'a' } as unknown as IWhatsAppEngine;
      const engineB = { id: 'b' } as unknown as IWhatsAppEngine;
      engines.set(SESSION_ID, engineA);

      const owned = true;
      const ownership = {
        nodeId: 'node-a',
        owns: jest.fn<boolean, [string]>(() => owned),
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
      };
      const messageRepository = {
        findOne: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        insert: jest.fn().mockResolvedValue({ identifiers: [] }),
        manager: { connection: { options: { type: 'better-sqlite3' } } },
      };
      const eventsGateway = { emitMessageRevoked: jest.fn() };
      const webhookService = {
        dispatch: jest.fn().mockResolvedValue(undefined),
        changeMessageCopies: jest.fn().mockResolvedValue(undefined),
        holdMessage: jest.fn(),
        recoveryQueue: () => new RecoveryQueue(recoveryQueueOptions(false, 0)),
      };
      const projector = new MessageProjector(
        messageRepository as never,
        {} as never,
        engines,
        eventsGateway as never,
        webhookService as never,
        { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        ownership as unknown as SessionOwnershipService,
      );

      let releaseBlocker!: () => void;
      const blocker = new Promise<void>(resolve => {
        releaseBlocker = resolve;
      });
      projector.enqueueMessageMutation(SESSION_ID, 'M-rev-replace', () => blocker);

      // Revoke is announced while engineA is live and owned; its DB clear waits behind `blocker`.
      projector.handleMessageRevoked(SESSION_ID, engineA, { id: 'M-rev-replace', chatId: CHAT_ID } as never);
      await flush();
      expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);
      expect(webhookService.dispatch).toHaveBeenCalledWith(SESSION_ID, 'message.revoked', expect.anything());

      // Same-node reconnect/watchdog replaces engineA with engineB while node-a still owns the session.
      engines.set(SESSION_ID, engineB);
      expect(engines.isLive(SESSION_ID, engineA)).toBe(false);
      expect(ownership.owns(SESSION_ID)).toBe(true);

      releaseBlocker();
      await flush();
      await flush();

      expect(webhookService.changeMessageCopies).toHaveBeenCalledWith(
        SESSION_ID,
        'M-rev-replace',
        { kind: 'close' },
        undefined,
      );
      expect(messageRepository.update).toHaveBeenCalledWith(
        { sessionId: SESSION_ID, waMessageId: 'M-rev-replace' },
        expect.objectContaining({ type: 'revoked', body: '' }),
      );
    });

    it('fences stored row clear and outbox withdrawal when cluster ownership is lost before the queued revoke runs', async () => {
      const engines = new EngineRegistry();
      const engineA = { id: 'a' } as unknown as IWhatsAppEngine;
      engines.set(SESSION_ID, engineA);

      let owned = true;
      const ownership = {
        nodeId: 'node-a',
        owns: jest.fn<boolean, [string]>(() => owned),
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
      };
      const messageRepository = {
        findOne: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        insert: jest.fn().mockResolvedValue({ identifiers: [] }),
        manager: { connection: { options: { type: 'better-sqlite3' } } },
      };
      const eventsGateway = { emitMessageRevoked: jest.fn() };
      const webhookService = {
        dispatch: jest.fn().mockResolvedValue(undefined),
        changeMessageCopies: jest.fn().mockResolvedValue(undefined),
        holdMessage: jest.fn(),
        recoveryQueue: () => new RecoveryQueue(recoveryQueueOptions(false, 0)),
      };
      const projector = new MessageProjector(
        messageRepository as never,
        {} as never,
        engines,
        eventsGateway as never,
        webhookService as never,
        { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        ownership as unknown as SessionOwnershipService,
      );

      let releaseBlocker!: () => void;
      const blocker = new Promise<void>(resolve => {
        releaseBlocker = resolve;
      });
      projector.enqueueMessageMutation(SESSION_ID, 'M-rev-lost', () => blocker);

      projector.handleMessageRevoked(SESSION_ID, engineA, { id: 'M-rev-lost', chatId: CHAT_ID } as never);
      await flush();
      expect(eventsGateway.emitMessageRevoked).toHaveBeenCalledTimes(1);

      // Cluster lease is lost before the queued DB clear runs -> revoke persistence must remain fenced.
      owned = false;
      releaseBlocker();
      await flush();
      await flush();

      expect(webhookService.changeMessageCopies).not.toHaveBeenCalled();
      expect(messageRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('sibling async parking gates agree with keepsRetired', () => {
    const dbUnavailable = () => Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });

    it('parks failed reactions, edits, and history batches when the engine is retired under keepsRetired, without emitting live notifications', async () => {
      const engines = new EngineRegistry();
      const engine = { id: 'e1' } as unknown as IWhatsAppEngine;
      engines.set(SESSION_ID, engine);

      let owned = true;
      let keptRetired = false;
      const ownership = {
        nodeId: 'node-a',
        owns: jest.fn<boolean, [string]>(() => owned),
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
      };
      const recovery = new RecoveryQueue(recoveryQueueOptions(false, 0));
      const eventsGateway = {
        emitMessageReaction: jest.fn(),
        emitMessageEdited: jest.fn(),
      };
      const webhookService = {
        dispatch: jest.fn().mockResolvedValue(undefined),
        changeMessageCopies: jest.fn().mockResolvedValue(undefined),
        reconcilePreparedDeliveries: jest.fn().mockResolvedValue([]),
        holdMessage: jest.fn(),
        recoveryQueue: () => recovery,
      };

      let rejectWrite!: (err: Error) => void;
      const deferFail = () =>
        new Promise<never>((_resolve, reject) => {
          rejectWrite = reject;
        });

      const messageRepository = {
        find: jest.fn().mockImplementation(deferFail),
        findOne: jest.fn().mockResolvedValue({
          id: 'row-1',
          sessionId: SESSION_ID,
          waMessageId: 'M-1',
          chatId: CHAT_ID,
          direction: MessageDirection.INCOMING,
          metadata: '{}',
        }),
        update: jest.fn().mockImplementation(deferFail),
        insert: jest.fn().mockImplementation(deferFail),
        manager: { connection: { options: { type: 'better-sqlite3' } } },
      };

      const projector = new MessageProjector(
        messageRepository as never,
        {} as never,
        engines,
        eventsGateway as never,
        webhookService as never,
        { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        ownership as unknown as SessionOwnershipService,
      );

      const host = {
        isLiveEngine: (id: string, e: IWhatsAppEngine) => engines.isLive(id, e),
        ownsSession: (id: string) => ownership.owns(id),
        keepsRetired: (_id: string, e: IWhatsAppEngine) => keptRetired && e === engine,
        messages: projector,
      } as unknown as SessionEngineWiringHost;
      const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
      const cb = wiring.buildCallbacks(SESSION_ID, engine, 'wa', host);

      // 1. Reaction fails on DB after engine retires with keepsRetired -> parked, no live broadcast.
      cb.onMessageReaction?.({
        messageId: 'M-1',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'ok',
      });
      await flush();
      keptRetired = true;
      engines.delete(SESSION_ID);
      rejectWrite(dbUnavailable());
      await flush();
      await flush();

      expect([...recovery.records('change')].some(r => r.sessionId === SESSION_ID)).toBe(true);
      expect(eventsGateway.emitMessageReaction).not.toHaveBeenCalled();

      // Reset for edit test.
      projector.forgetSession(SESSION_ID);
      keptRetired = false;
      engines.set(SESSION_ID, engine);

      // 2. Edit fails on DB after engine retires with keepsRetired -> parked, no live broadcast.
      cb.onMessageEdited?.({
        messageId: 'M-1',
        chatId: CHAT_ID,
        body: 'edited',
        fromMe: false,
        timestamp: 2,
      } as never);
      await flush();
      keptRetired = true;
      engines.delete(SESSION_ID);
      rejectWrite(dbUnavailable());
      await flush();
      await flush();

      expect([...recovery.records('change')].some(r => r.sessionId === SESSION_ID)).toBe(true);
      expect(eventsGateway.emitMessageEdited).not.toHaveBeenCalled();

      // Reset for history test.
      projector.forgetSession(SESSION_ID);
      keptRetired = false;
      engines.set(SESSION_ID, engine);

      // 3. History batch fails on DB after engine retires with keepsRetired -> parked into history lane.
      const histPromise = cb.onHistoryMessages?.([
        {
          id: 'H-keep',
          chatId: CHAT_ID,
          from: CHAT_ID,
          to: 'me',
          body: 'hist',
          type: 'text',
          timestamp: 1_700_000_000,
          fromMe: false,
          isGroup: false,
          kind: 'individual',
        },
      ]);
      await flush();
      keptRetired = true;
      engines.delete(SESSION_ID);
      rejectWrite(dbUnavailable());
      await histPromise;

      expect([...recovery.records('history')].some(r => r.sessionId === SESSION_ID)).toBe(true);

      // Negative control: when ownership is lost and NOT keptRetired, history batch is NOT parked.
      projector.forgetSession(SESSION_ID);
      keptRetired = false;
      owned = true;
      engines.set(SESSION_ID, engine);

      const histLostPromise = cb.onHistoryMessages?.([
        {
          id: 'H-drop',
          chatId: CHAT_ID,
          from: CHAT_ID,
          to: 'me',
          body: 'hist-drop',
          type: 'text',
          timestamp: 1_700_000_001,
          fromMe: false,
          isGroup: false,
          kind: 'individual',
        },
      ]);
      await flush();
      owned = false;
      engines.delete(SESSION_ID);
      rejectWrite(dbUnavailable());
      await histLostPromise;

      expect([...recovery.records('history')]).toEqual([]);
      await recovery.drain(0);
    });

    it('parks reactions and edits when findOne fails during storedRowVerdict while the engine is retired under keepsRetired', async () => {
      const engines = new EngineRegistry();
      const engine = { id: 'e1' } as unknown as IWhatsAppEngine;
      engines.set(SESSION_ID, engine);

      let keptRetired = false;
      const ownership = {
        nodeId: 'node-a',
        owns: jest.fn<boolean, [string]>(() => true),
        isHeldByOtherNode: jest.fn().mockResolvedValue(false),
      };
      const recovery = new RecoveryQueue(recoveryQueueOptions(false, 0));
      const eventsGateway = {
        emitMessageReaction: jest.fn(),
        emitMessageEdited: jest.fn(),
      };
      const webhookService = {
        dispatch: jest.fn().mockResolvedValue(undefined),
        changeMessageCopies: jest.fn().mockResolvedValue(undefined),
        reconcilePreparedDeliveries: jest.fn().mockResolvedValue([]),
        holdMessage: jest.fn(),
        recoveryQueue: () => recovery,
      };
      let rejectRead!: (err: Error) => void;
      const messageRepository = {
        findOne: jest.fn().mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              rejectRead = reject;
            }),
        ),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        insert: jest.fn().mockResolvedValue({ identifiers: [] }),
        manager: { connection: { options: { type: 'better-sqlite3' } } },
      };
      const projector = new MessageProjector(
        messageRepository as never,
        {} as never,
        engines,
        eventsGateway as never,
        webhookService as never,
        { execute: jest.fn().mockResolvedValue({ continue: true }) } as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        ownership as unknown as SessionOwnershipService,
      );

      const host = {
        isLiveEngine: (id: string, e: IWhatsAppEngine) => engines.isLive(id, e),
        ownsSession: (id: string) => ownership.owns(id),
        keepsRetired: (_id: string, e: IWhatsAppEngine) => keptRetired && e === engine,
        messages: projector,
      } as unknown as SessionEngineWiringHost;
      const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
      const cb = wiring.buildCallbacks(SESSION_ID, engine, 'wa', host);

      // 1. Reaction: engine retires under keepsRetired while storedRowVerdict awaits findOne, and findOne rejects.
      cb.onMessageReaction?.({
        messageId: 'M-verdict-react',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'yes',
      });
      await flush();
      keptRetired = true;
      engines.delete(SESSION_ID);
      rejectRead(dbUnavailable());
      await flush();
      await flush();

      expect([...recovery.records('change')].some(r => r.sessionId === SESSION_ID)).toBe(true);
      expect(eventsGateway.emitMessageReaction).not.toHaveBeenCalled();

      // 2. Edit: engine retires under keepsRetired while storedRowVerdict awaits findOne, and findOne rejects.
      projector.forgetSession(SESSION_ID);
      keptRetired = false;
      engines.set(SESSION_ID, engine);

      cb.onMessageEdited?.({
        messageId: 'M-verdict-edit',
        chatId: CHAT_ID,
        body: 'after outage',
        fromMe: false,
        timestamp: 3,
      } as never);
      await flush();
      keptRetired = true;
      engines.delete(SESSION_ID);
      rejectRead(dbUnavailable());
      await flush();
      await flush();

      expect([...recovery.records('change')].some(r => r.sessionId === SESSION_ID)).toBe(true);
      expect(eventsGateway.emitMessageEdited).not.toHaveBeenCalled();
      await recovery.drain(0);
    });
  });

  describe('journal-restored edits, reactions, and stories at boot before claim', () => {
    let tmpDir: string;
    let ds: DataSource;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-restored-journal-'));
      ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session, Message],
        synchronize: true,
      }).initialize();
      await ds.getRepository(Session).save(
        ds.getRepository(Session).create({
          id: SESSION_ID,
          name: 'boot-session',
          phone: '628999',
          status: SessionStatus.DISCONNECTED,
          nodeId: null,
          leaseExpiresAt: null,
          config: {},
        }),
      );
      await ds.getRepository(Message).save(
        ds.getRepository(Message).create({
          sessionId: SESSION_ID,
          waMessageId: 'M-EDIT',
          chatId: CHAT_ID,
          from: CHAT_ID,
          to: '628999@c.us',
          body: 'before edit',
          type: 'text',
          direction: MessageDirection.INCOMING,
          status: MessageStatus.SENT,
          timestamp: 1_700_000_000,
          metadata: {},
        }),
      );
      await ds.getRepository(Message).save(
        ds.getRepository(Message).create({
          sessionId: SESSION_ID,
          waMessageId: 'M-REACT',
          chatId: CHAT_ID,
          from: CHAT_ID,
          to: '628999@c.us',
          body: 'react target',
          type: 'text',
          direction: MessageDirection.INCOMING,
          status: MessageStatus.SENT,
          timestamp: 1_700_000_001,
          metadata: {},
        }),
      );
    });

    afterEach(async () => {
      await ds.destroy();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const buildBootedProjector = (
      journalPath: string,
      opts: { nodeId: string; leaseTtlMs?: number; statusStoreIngest?: jest.Mock },
    ) => {
      const journal = new RecoveryJournal(journalPath);
      const recovery = new RecoveryQueue({ ...recoveryQueueOptions(false, 0), journal });
      const engines = new EngineRegistry();
      const sessions = ds.getRepository(Session);
      const messages = ds.getRepository(Message);
      const ownership = new SessionOwnershipService(sessions, {
        get: (k: string) => ({ 'session.nodeId': opts.nodeId, 'session.leaseTtlMs': opts.leaseTtlMs ?? 60_000 })[k],
      } as never);
      const eventsGateway = {
        emitMessageEdited: jest.fn(),
        emitMessageReaction: jest.fn(),
        emitStatusReceived: jest.fn(),
      };
      const webhookService = {
        dispatch: jest.fn().mockResolvedValue(undefined),
        changeMessageCopies: jest.fn().mockResolvedValue(undefined),
        reconcilePreparedDeliveries: jest.fn().mockResolvedValue([]),
        holdMessage: jest.fn(),
        recoveryQueue: () => recovery,
      };
      const hookManager = { execute: jest.fn().mockResolvedValue({ continue: true }) };
      const statusStore = {
        ingest:
          opts.statusStoreIngest ??
          jest.fn().mockImplementation((_sid: string, status: { waStatusId: string; contactJid: string }) =>
            Promise.resolve({
              created: true,
              row: {
                waStatusId: status.waStatusId,
                contactJid: status.contactJid,
                type: 'text',
                caption: 'restored story',
                mediaPath: null,
                mediaOmitted: false,
                postedAt: Date.now(),
                expiresAt: Date.now() + 60_000,
              },
            }),
          ),
        removeRevoked: jest.fn().mockResolvedValue(undefined),
      };
      const projector = new MessageProjector(
        messages,
        sessions,
        engines,
        eventsGateway as never,
        webhookService as never,
        hookManager as never,
        statusStore as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        ownership,
      );
      return {
        journal,
        recovery,
        engines,
        ownership,
        eventsGateway,
        webhookService,
        hookManager,
        statusStore,
        projector,
      };
    };

    const seedJournalFromCrash = async (journalPath: string) => {
      const first = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engine = { id: 'old' } as unknown as IWhatsAppEngine;
      first.engines.set(SESSION_ID, engine);
      await first.ownership.claim(SESSION_ID);

      // Force DB outage while parking an edit, a reaction, and a story.
      const dbErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      const findSpy = jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValue(dbErr);
      first.statusStore.ingest.mockRejectedValue(dbErr);

      first.projector.applyMessageEditQueued(SESSION_ID, {
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'after edit',
        fromMe: false,
        timestamp: 10,
      } as never);
      first.projector.applyReactionQueued(SESSION_ID, {
        messageId: 'M-REACT',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'yes',
      });
      first.projector.handleInboundMessage(SESSION_ID, engine, {
        id: 'ST-BOOT',
        chatId: 'status@broadcast',
        from: 'status@broadcast',
        author: CHAT_ID,
        to: '628999@c.us',
        body: 'restored story',
        type: 'text',
        timestamp: Math.floor(Date.now() / 1000),
        fromMe: false,
        isGroup: false,
        isStatusBroadcast: true,
        kind: 'status',
      });

      await waitUntil(() => [...first.recovery.records('change')].length === 2);
      await waitUntil(() => [...first.recovery.records('receive')].length === 1);
      // Simulate process crash before DB recovers: stop timers with 0 budget while DB is still failing,
      // then close the journal so all parked records remain on disk for the next boot.
      await first.recovery.drain(0);
      first.journal.close();
      findSpy.mockRestore();
      await first.ownership.release(SESSION_ID);
    };

    it('persists restored edits and reactions and announces restored stories at boot before the session is claimed', async () => {
      const journalPath = path.join(tmpDir, 'recovery.sqlite');
      await seedJournalFromCrash(journalPath);

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      // AUTO_START_SESSIONS=false: ownership.owns(SESSION_ID) is false at boot!
      expect(restarted.ownership.owns(SESSION_ID)).toBe(false);

      restarted.recovery.ready();
      await restarted.recovery.drain(5_000);

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('after edit');
      expect((edited.metadata as { edited?: boolean }).edited).toBe(true);
      expect(restarted.hookManager.execute).toHaveBeenCalledWith(
        'message:persisted',
        expect.objectContaining({
          sessionId: SESSION_ID,
          message: expect.objectContaining({ waMessageId: 'M-EDIT', body: 'after edit' }) as unknown,
        }),
        expect.anything(),
      );

      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toEqual({ [CHAT_ID]: 'yes' });

      expect(restarted.eventsGateway.emitStatusReceived).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ statusId: 'ST-BOOT' }),
      );
      expect(restarted.webhookService.dispatch).toHaveBeenCalledWith(
        SESSION_ID,
        'status.received',
        expect.objectContaining({ statusId: 'ST-BOOT' }),
      );
      restarted.journal.close();
    });

    it('drops restored edits and reactions and suppresses restored status.received when a live peer took over the session', async () => {
      const journalPath = path.join(tmpDir, 'recovery-takeover.sqlite');
      await seedJournalFromCrash(journalPath);

      // Another live peer took over the session before this node restarted.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      (restarted.ownership as unknown as { now: () => number }).now = () => performance.now() + 60_001;
      restarted.recovery.ready();
      await restarted.recovery.drain(5_000);

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('before edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();
      expect(restarted.statusStore.ingest).not.toHaveBeenCalled();
      expect(restarted.eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
      expect(restarted.webhookService.dispatch).not.toHaveBeenCalledWith(
        SESSION_ID,
        'status.received',
        expect.anything(),
      );
      restarted.journal.close();
    });

    it('keeps restored edits, reactions, and stories in the queue inside the first lease TTL when a live peer holds the session', async () => {
      const journalPath = path.join(tmpDir, 'recovery-takeover-inside-window.sqlite');
      await seedJournalFromCrash(journalPath);

      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      restarted.recovery.ready();
      await restarted.recovery.flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('before edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();
      expect(restarted.statusStore.ingest).not.toHaveBeenCalled();
      expect(restarted.eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
      expect([...restarted.recovery.records('change')]).toHaveLength(2);
      expect([...restarted.recovery.records('receive')]).toHaveLength(1);

      await restarted.recovery.drain(0);
      restarted.journal.close();
    });

    it('keeps restored edits, reactions, and stories across a new node id while the previous lease is live and applies them once it lapses', async () => {
      const journalPath = path.join(tmpDir, 'recovery-new-node-id.sqlite');
      await seedJournalFromCrash(journalPath);

      // Previous identity's lease is still live after an abrupt stop / recreate under a new hostname.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-a', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a-recreated' });
      restarted.recovery.ready();
      await restarted.recovery.flush();

      // First pass inside the window keeps all restored items queued without applying or dropping them.
      expect(
        (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' })).body,
      ).toBe('before edit');
      expect(
        (
          (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' }))
            .metadata as { reactions?: Record<string, string> }
        ).reactions,
      ).toBeUndefined();
      expect(restarted.eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
      expect([...restarted.recovery.records('change')]).toHaveLength(2);
      expect([...restarted.recovery.records('receive')]).toHaveLength(1);

      // Once the old lease lapses and the startup window expires, the restored changes and story land.
      await ds.getRepository(Session).update({ id: SESSION_ID }, { leaseExpiresAt: new Date(Date.now() - 1_000) });
      (restarted.ownership as unknown as { now: () => number }).now = () => performance.now() + 60_001;
      await restarted.recovery.flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('after edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toEqual({ [CHAT_ID]: 'yes' });
      expect(restarted.eventsGateway.emitStatusReceived).toHaveBeenCalledTimes(1);
      expect(restarted.webhookService.dispatch).toHaveBeenCalledWith(
        SESSION_ID,
        'status.received',
        expect.objectContaining({ statusId: 'ST-BOOT' }),
      );
      expect([...restarted.recovery.records('change')]).toHaveLength(0);
      expect([...restarted.recovery.records('receive')]).toHaveLength(0);

      await restarted.recovery.drain(0);
      restarted.journal.close();
    });

    it('applies restored edits, reactions, and stories at the first pass when restarted with the same node id while its lease is live', async () => {
      const journalPath = path.join(tmpDir, 'recovery-same-node-id.sqlite');
      await seedJournalFromCrash(journalPath);

      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-a', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      restarted.recovery.ready();
      await restarted.recovery.flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('after edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toEqual({ [CHAT_ID]: 'yes' });
      expect(restarted.eventsGateway.emitStatusReceived).toHaveBeenCalledTimes(1);

      await restarted.recovery.drain(0);
      restarted.journal.close();
    });

    it('applies deferred restored changes and stories once this node claims the session after the previous lease lapses', async () => {
      const journalPath = path.join(tmpDir, 'recovery-claim-after-lapse.sqlite');
      await seedJournalFromCrash(journalPath);

      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-a', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a-recreated' });
      restarted.recovery.ready();
      await restarted.recovery.flush();
      expect([...restarted.recovery.records('change')]).toHaveLength(2);
      expect([...restarted.recovery.records('receive')]).toHaveLength(1);

      await ds.getRepository(Session).update({ id: SESSION_ID }, { leaseExpiresAt: new Date(Date.now() - 1_000) });
      expect(await restarted.ownership.claim(SESSION_ID)).toBe(true);
      await restarted.recovery.flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('after edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toEqual({ [CHAT_ID]: 'yes' });
      expect(restarted.eventsGateway.emitStatusReceived).toHaveBeenCalledTimes(1);

      await restarted.recovery.drain(0);
      restarted.journal.close();
    });

    it('drops deferred restored changes and stories at the end of the startup window when a peer adopts after the previous lease lapses', async () => {
      const journalPath = path.join(tmpDir, 'recovery-peer-adopts-inside-window.sqlite');
      await seedJournalFromCrash(journalPath);

      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-a', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a-recreated' });
      restarted.recovery.ready();
      await restarted.recovery.flush();
      expect([...restarted.recovery.records('change')]).toHaveLength(2);
      expect([...restarted.recovery.records('receive')]).toHaveLength(1);

      // Previous lease lapses and a peer claims the session before the window ends.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await restarted.recovery.flush();
      expect([...restarted.recovery.records('change')]).toHaveLength(2);
      expect([...restarted.recovery.records('receive')]).toHaveLength(1);

      // Once the window expires, the peer's live lease causes them to drop.
      (restarted.ownership as unknown as { now: () => number }).now = () => performance.now() + 60_001;
      await restarted.recovery.drain(5_000);

      expect(
        (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' })).body,
      ).toBe('before edit');
      expect(
        (
          (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' }))
            .metadata as { reactions?: Record<string, string> }
        ).reactions,
      ).toBeUndefined();
      expect(restarted.statusStore.ingest).not.toHaveBeenCalled();
      expect([...restarted.recovery.records('change')]).toHaveLength(0);
      expect([...restarted.recovery.records('receive')]).toHaveLength(0);
      restarted.journal.close();
    });

    it('drops restored changes and suppresses restored stories immediately when this process observed lease loss inside the startup window', async () => {
      const journalPath = path.join(tmpDir, 'recovery-restored-lease-loss-in-window.sqlite');
      await seedJournalFromCrash(journalPath);

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a-recreated' });
      expect(await restarted.ownership.claim(SESSION_ID)).toBe(true);

      // A peer steals the session and this node's heartbeat observes the involuntary loss inside the window.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await restarted.ownership.renew();
      expect(restarted.ownership.hasLostLease(SESSION_ID)).toBe(true);

      restarted.recovery.ready();
      await restarted.recovery.drain(5_000);

      expect(
        (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' })).body,
      ).toBe('before edit');
      expect(
        (
          (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' }))
            .metadata as { reactions?: Record<string, string> }
        ).reactions,
      ).toBeUndefined();
      expect(restarted.statusStore.ingest).not.toHaveBeenCalled();
      expect(restarted.eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
      expect([...restarted.recovery.records('change')]).toHaveLength(0);
      expect([...restarted.recovery.records('receive')]).toHaveLength(0);
      restarted.journal.close();
    });

    it('drops live-parked edits, reactions, and stories immediately when a peer holds a live lease inside the startup window', async () => {
      const journalPath = path.join(tmpDir, 'recovery-live-parked-peer-in-window.sqlite');
      const node = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engine = { id: 'live-peer' } as unknown as IWhatsAppEngine;
      node.engines.set(SESSION_ID, engine);
      await node.ownership.claim(SESSION_ID);

      const dbErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      const findSpy = jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValue(dbErr);
      node.statusStore.ingest.mockRejectedValueOnce(dbErr);

      node.projector.applyMessageEditQueued(SESSION_ID, {
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'live edit before release',
        fromMe: false,
        timestamp: 25,
      } as never);
      node.projector.applyReactionQueued(SESSION_ID, {
        messageId: 'M-REACT',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'live',
      });
      node.projector.handleInboundMessage(SESSION_ID, engine, {
        id: 'ST-LIVE-PEER',
        chatId: 'status@broadcast',
        from: 'status@broadcast',
        author: CHAT_ID,
        to: '628999@c.us',
        body: 'live story before release',
        type: 'text',
        timestamp: Math.floor(Date.now() / 1000),
        fromMe: false,
        isGroup: false,
        isStatusBroadcast: true,
        kind: 'status',
      });

      await waitUntil(() => [...node.recovery.records('change')].length === 2);
      await waitUntil(() => [...node.recovery.records('receive')].length === 1);
      findSpy.mockRestore();
      node.statusStore.ingest.mockClear();

      // Voluntary release leaves leaseLost false, and a peer holds a live lease while still inside the startup window.
      node.engines.delete(SESSION_ID);
      await node.ownership.release(SESSION_ID);
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });

      await node.projector.retryParkedChanges();
      await flush();

      expect(
        (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' })).body,
      ).toBe('before edit');
      expect(
        (
          (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' }))
            .metadata as { reactions?: Record<string, string> }
        ).reactions,
      ).toBeUndefined();
      expect(node.statusStore.ingest).not.toHaveBeenCalled();
      expect([...node.recovery.records('change')]).toHaveLength(0);
      expect([...node.recovery.records('receive')]).toHaveLength(0);

      await node.recovery.drain(0);
      node.journal.close();
    });

    it('bounds the startup wait to the restarted node leaseTtlMs when SESSION_LEASE_TTL_MS is lowered across a restart', async () => {
      const journalPath = path.join(tmpDir, 'recovery-lowered-ttl.sqlite');
      await seedJournalFromCrash(journalPath);

      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-a', leaseExpiresAt: new Date(Date.now() + 60_000) });

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a-recreated', leaseTtlMs: 10_000 });
      restarted.recovery.ready();
      await restarted.recovery.flush();
      expect([...restarted.recovery.records('change')]).toHaveLength(2);
      expect([...restarted.recovery.records('receive')]).toHaveLength(1);

      // Stepping past the new shorter TTL ends the window even though the previous 60s lease has not lapsed yet.
      (restarted.ownership as unknown as { now: () => number }).now = () => performance.now() + 10_001;
      await restarted.recovery.drain(5_000);

      expect(
        (await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' })).body,
      ).toBe('before edit');
      expect([...restarted.recovery.records('change')]).toHaveLength(0);
      expect([...restarted.recovery.records('receive')]).toHaveLength(0);
      restarted.journal.close();
    });

    it('keeps restored changes and stories queued for retry when the DB ownership check transiently fails', async () => {
      const journalPath = path.join(tmpDir, 'recovery-db-fail.sqlite');
      await seedJournalFromCrash(journalPath);

      const restarted = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const checkSpy = jest
        .spyOn(restarted.ownership, 'isHeldByOtherNode')
        .mockRejectedValue(Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' }));

      const changeRecords = [...restarted.recovery.records('change')];
      const storyRecords = [...restarted.recovery.records('receive')];
      expect(changeRecords).toHaveLength(2);
      expect(storyRecords).toHaveLength(1);

      for (const rec of [...changeRecords, ...storyRecords]) {
        await expect(restarted.recovery.attempt(rec)).rejects.toThrow(/SQLITE_BUSY/);
      }
      // Nothing was dropped on DB failure, and once DB answers all of them apply cleanly.
      checkSpy.mockRestore();
      restarted.recovery.ready();
      await restarted.recovery.drain(5_000);

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('after edit');
      expect(restarted.eventsGateway.emitStatusReceived).toHaveBeenCalledTimes(1);
      restarted.journal.close();
    });

    it('preserves live-parked edit, reaction, and story (status.received) after a voluntary single-node stop()', async () => {
      const journalPath = path.join(tmpDir, 'recovery-voluntary-stop.sqlite');
      const node = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engine = { id: 'live-1' } as unknown as IWhatsAppEngine;
      node.engines.set(SESSION_ID, engine);
      await node.ownership.claim(SESSION_ID);

      // Force DB outage while live edit, reaction, and story arrive and park (restored === false).
      const dbErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      const findSpy = jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValue(dbErr);
      node.statusStore.ingest.mockRejectedValueOnce(dbErr);

      node.projector.applyMessageEditQueued(SESSION_ID, {
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'edited before stop',
        fromMe: false,
        timestamp: 20,
      } as never);
      node.projector.applyReactionQueued(SESSION_ID, {
        messageId: 'M-REACT',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'ok',
      });
      node.projector.handleInboundMessage(SESSION_ID, engine, {
        id: 'ST-LIVE-STOP',
        chatId: 'status@broadcast',
        from: 'status@broadcast',
        author: CHAT_ID,
        to: '628999@c.us',
        body: 'story before stop',
        type: 'text',
        timestamp: Math.floor(Date.now() / 1000),
        fromMe: false,
        isGroup: false,
        isStatusBroadcast: true,
        kind: 'status',
      });

      await waitUntil(() => [...node.recovery.records('change')].length === 2);
      await waitUntil(() => [...node.recovery.records('receive')].length === 1);

      // Voluntary stop(): engine evicted and ownership claim released (not an involuntary lease loss).
      node.engines.delete(SESSION_ID);
      await node.ownership.release(SESSION_ID);
      expect(node.ownership.owns(SESSION_ID)).toBe(false);
      expect(node.ownership.hasLostLease(SESSION_ID)).toBe(false);

      // DB recovers on single-node (no other node holds the session).
      findSpy.mockRestore();
      await node.projector.retryParkedChanges();
      await flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('edited before stop');
      expect((edited.metadata as { edited?: boolean }).edited).toBe(true);

      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toEqual({ [CHAT_ID]: 'ok' });

      expect(node.eventsGateway.emitStatusReceived).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ statusId: 'ST-LIVE-STOP' }),
      );
      expect(node.webhookService.dispatch).toHaveBeenCalledWith(
        SESSION_ID,
        'status.received',
        expect.objectContaining({ statusId: 'ST-LIVE-STOP' }),
      );

      await node.recovery.drain(0);
      node.journal.close();
    });

    it('drops live-parked edit, reaction, and story after involuntary lease loss even if the peer later releases', async () => {
      const journalPath = path.join(tmpDir, 'recovery-lease-loss.sqlite');
      const node = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engine = { id: 'live-2' } as unknown as IWhatsAppEngine;
      node.engines.set(SESSION_ID, engine);
      await node.ownership.claim(SESSION_ID);

      const dbErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      const findSpy = jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValue(dbErr);
      node.statusStore.ingest.mockRejectedValueOnce(dbErr);

      node.projector.applyMessageEditQueued(SESSION_ID, {
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'stale after lease loss',
        fromMe: false,
        timestamp: 21,
      } as never);
      node.projector.applyReactionQueued(SESSION_ID, {
        messageId: 'M-REACT',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'stale',
      });
      node.projector.handleInboundMessage(SESSION_ID, engine, {
        id: 'ST-LEASE-LOST',
        chatId: 'status@broadcast',
        from: 'status@broadcast',
        author: CHAT_ID,
        to: '628999@c.us',
        body: 'story before lease loss',
        type: 'text',
        timestamp: Math.floor(Date.now() / 1000),
        fromMe: false,
        isGroup: false,
        isStatusBroadcast: true,
        kind: 'status',
      });

      await waitUntil(() => [...node.recovery.records('change')].length === 2);
      await waitUntil(() => [...node.recovery.records('receive')].length === 1);
      node.statusStore.ingest.mockClear();

      // DB recovers, peer takes over, and Node A's heartbeat detects involuntary lease loss.
      findSpy.mockRestore();
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await node.ownership.renew();
      node.engines.delete(SESSION_ID);
      expect(node.ownership.owns(SESSION_ID)).toBe(false);
      expect(node.ownership.hasLostLease(SESSION_ID)).toBe(true);

      // Even if Node B subsequently releases the claim, Node A's pre-loss parked items must stay dropped.
      await ds.getRepository(Session).update({ id: SESSION_ID }, { nodeId: null, leaseExpiresAt: null });

      await node.projector.retryParkedChanges();
      await flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('before edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();
      expect(node.statusStore.ingest).not.toHaveBeenCalled();
      expect(node.eventsGateway.emitStatusReceived).not.toHaveBeenCalled();
      expect(node.webhookService.dispatch).not.toHaveBeenCalledWith(SESSION_ID, 'status.received', expect.anything());

      // Re-claiming on Node A clears the lease-loss mark.
      expect(await node.ownership.claim(SESSION_ID)).toBe(true);
      expect(node.ownership.hasLostLease(SESSION_ID)).toBe(false);

      await node.recovery.drain(0);
      node.journal.close();
    });

    it('blocks stale keepsRetired edit and reaction writes on Node A after voluntary stop() and claim by Node B', async () => {
      const journalPath = path.join(tmpDir, 'recovery-keeps-retired-peer.sqlite');
      const nodeA = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const ownershipB = new SessionOwnershipService(ds.getRepository(Session), {
        get: (k: string) => ({ 'session.nodeId': 'node-b', 'session.leaseTtlMs': 60_000 })[k],
      } as never);
      const engineA = { id: 'engine-a' } as unknown as IWhatsAppEngine;
      nodeA.engines.set(SESSION_ID, engineA);
      await nodeA.ownership.claim(SESSION_ID);

      let keptRetired = false;
      const host = {
        isLiveEngine: (id: string, e: IWhatsAppEngine) => nodeA.engines.isLive(id, e),
        ownsSession: (id: string) => nodeA.ownership.owns(id),
        keepsRetired: (_id: string, e: IWhatsAppEngine) => keptRetired && e === engineA,
        messages: nodeA.projector,
      } as unknown as SessionEngineWiringHost;
      const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
      const cb = wiring.buildCallbacks(SESSION_ID, engineA, 'boot-session', host);

      let releaseEditBlocker!: () => void;
      let releaseReactBlocker!: () => void;
      nodeA.projector.enqueueMessageMutation(
        SESSION_ID,
        'M-EDIT',
        () => new Promise<void>(resolve => (releaseEditBlocker = resolve)),
      );
      nodeA.projector.enqueueMessageMutation(
        SESSION_ID,
        'M-REACT',
        () => new Promise<void>(resolve => (releaseReactBlocker = resolve)),
      );

      // Queue edit and reaction on Node A while engineA is still live and owned.
      cb.onMessageEdited?.({
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'stale node-a edit',
        fromMe: false,
        timestamp: 30,
      } as never);
      cb.onMessageReaction?.({
        messageId: 'M-REACT',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'stale-node-a',
      });
      await flush();

      // Node A voluntarily stops: keepsRetired stays armed and DB claim is released (onLeaseLoss never fires).
      keptRetired = true;
      nodeA.engines.delete(SESSION_ID);
      await nodeA.ownership.release(SESSION_ID);

      // Node B claims the session in the shared database.
      expect(await ownershipB.claim(SESSION_ID)).toBe(true);

      // Unblock Node A's queued mutations: both must see Node B's live lease and drop without writing or parking.
      releaseEditBlocker();
      releaseReactBlocker();
      await flush();
      await flush();

      const edited = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('before edit');
      const reacted = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();
      expect([...nodeA.recovery.records('change')]).toEqual([]);
      expect(nodeA.eventsGateway.emitMessageEdited).not.toHaveBeenCalled();
      expect(nodeA.eventsGateway.emitMessageReaction).not.toHaveBeenCalled();

      await nodeA.recovery.drain(0);
      nodeA.journal.close();
    });

    it('blocks stale keepsRetired edit and reaction writes when Node B claims during storedRowVerdict', async () => {
      const journalPath = path.join(tmpDir, 'recovery-keeps-retired-midflight.sqlite');
      const nodeA = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const ownershipB = new SessionOwnershipService(ds.getRepository(Session), {
        get: (k: string) => ({ 'session.nodeId': 'node-b', 'session.leaseTtlMs': 60_000 })[k],
      } as never);
      const engineA = { id: 'engine-a' } as unknown as IWhatsAppEngine;
      nodeA.engines.set(SESSION_ID, engineA);
      await nodeA.ownership.claim(SESSION_ID);

      let keptRetired = false;
      const host = {
        isLiveEngine: (id: string, e: IWhatsAppEngine) => nodeA.engines.isLive(id, e),
        ownsSession: (id: string) => nodeA.ownership.owns(id),
        keepsRetired: (_id: string, e: IWhatsAppEngine) => keptRetired && e === engineA,
        messages: nodeA.projector,
      } as unknown as SessionEngineWiringHost;
      const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
      const cb = wiring.buildCallbacks(SESSION_ID, engineA, 'boot-session', host);

      const repo = ds.getRepository(Message);
      const realFindOne = repo.findOne.bind(repo);
      const releases: Array<() => void> = [];
      const findSpy = jest.spyOn(repo, 'findOne').mockImplementation(async options => {
        const result = await realFindOne(options);
        await new Promise<void>(resolve => releases.push(resolve));
        return result;
      });

      cb.onMessageEdited?.({
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'midflight node-a edit',
        fromMe: false,
        timestamp: 31,
      } as never);
      cb.onMessageReaction?.({
        messageId: 'M-REACT',
        chatId: CHAT_ID,
        senderId: CHAT_ID,
        reaction: 'midflight-node-a',
      });
      await waitUntil(() => releases.length === 2);

      // Node A voluntarily stops and releases while storedRowVerdict is suspended; Node B claims.
      keptRetired = true;
      nodeA.engines.delete(SESSION_ID);
      await nodeA.ownership.release(SESSION_ID);
      expect(await ownershipB.claim(SESSION_ID)).toBe(true);

      findSpy.mockRestore();
      for (const release of releases) release();
      await flush();
      await flush();

      const edited = await repo.findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(edited.body).toBe('before edit');
      const reacted = await repo.findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect((reacted.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();
      expect([...nodeA.recovery.records('change')]).toEqual([]);

      await nodeA.recovery.drain(0);
      nodeA.journal.close();
    });

    it('fences parkedOutboxSteps for parked edits after lease loss or peer takeover while still applying revokes', async () => {
      const journalPath = path.join(tmpDir, 'recovery-outbox-fence.sqlite');
      const nodeA = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engineA = { id: 'engine-a' } as unknown as IWhatsAppEngine;
      nodeA.engines.set(SESSION_ID, engineA);
      await nodeA.ownership.claim(SESSION_ID);

      // Seed a row for the revoke target as well.
      await ds.getRepository(Message).save(
        ds.getRepository(Message).create({
          sessionId: SESSION_ID,
          waMessageId: 'M-REVOKE',
          chatId: CHAT_ID,
          from: CHAT_ID,
          to: '628999@c.us',
          body: 'to be revoked',
          type: 'text',
          direction: MessageDirection.INCOMING,
          status: MessageStatus.SENT,
          timestamp: 1_700_000_002,
          metadata: {},
        }),
      );

      const dbErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      const findSpy = jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValue(dbErr);
      nodeA.webhookService.changeMessageCopies.mockRejectedValue(dbErr);

      nodeA.projector.applyMessageEditQueued(SESSION_ID, {
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'stale parked edit',
        fromMe: false,
        timestamp: 40,
      } as never);
      await nodeA.projector.recordRevoke(
        SESSION_ID,
        'M-REVOKE',
        { kind: 'revoke', chatId: CHAT_ID, fromMe: false },
        true,
      );

      await waitUntil(() => [...nodeA.recovery.records('change')].length === 2);
      const parkedBefore = [...nodeA.recovery.records('change')] as unknown as Array<{
        slots: { edit?: { outboxSettled?: boolean }; revoke?: { outboxSettled?: boolean } };
      }>;
      expect(parkedBefore.find(r => r.slots.edit)?.slots.edit?.outboxSettled).toBeUndefined();
      expect(parkedBefore.find(r => r.slots.revoke)?.slots.revoke?.outboxSettled).toBeUndefined();

      findSpy.mockRestore();
      nodeA.webhookService.changeMessageCopies.mockReset().mockResolvedValue(undefined);

      // Peer takes over and Node A observes involuntary lease loss.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeA.ownership.renew();
      nodeA.engines.delete(SESSION_ID);
      expect(nodeA.ownership.hasLostLease(SESSION_ID)).toBe(true);

      await nodeA.projector.retryParkedChanges();
      await flush();

      // Parked edit must NOT rewrite outbox copies or overwrite the stored row.
      expect(nodeA.webhookService.changeMessageCopies).not.toHaveBeenCalledWith(
        SESSION_ID,
        'M-EDIT',
        expect.objectContaining({ kind: 'rewrite' }),
        expect.anything(),
      );
      const editRow = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(editRow.body).toBe('before edit');

      // Parked revoke STILL closes outbox copies and clears the stored row.
      expect(nodeA.webhookService.changeMessageCopies).toHaveBeenCalledWith(
        SESSION_ID,
        'M-REVOKE',
        expect.objectContaining({ kind: 'close' }),
        expect.anything(),
      );
      const revokeRow = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REVOKE' });
      expect(revokeRow.type).toBe('revoked');
      expect(revokeRow.body).toBe('');

      await nodeA.recovery.drain(0);
      nodeA.journal.close();
    });

    it('retries parkedOutboxSteps for a parked edit after a transient DB error during ownership verification', async () => {
      const journalPath = path.join(tmpDir, 'recovery-outbox-db-retry.sqlite');
      const nodeA = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engineA = { id: 'engine-a' } as unknown as IWhatsAppEngine;
      nodeA.engines.set(SESSION_ID, engineA);
      await nodeA.ownership.claim(SESSION_ID);

      const dbErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      const findSpy = jest.spyOn(ds.getRepository(Message), 'findOne').mockRejectedValue(dbErr);
      nodeA.webhookService.changeMessageCopies.mockRejectedValue(dbErr);

      nodeA.projector.applyMessageEditQueued(SESSION_ID, {
        messageId: 'M-EDIT',
        chatId: CHAT_ID,
        body: 'edit after voluntary stop',
        fromMe: false,
        timestamp: 41,
      } as never);
      await waitUntil(() => [...nodeA.recovery.records('change')].length === 1);
      findSpy.mockRestore();
      nodeA.webhookService.changeMessageCopies.mockReset().mockResolvedValue(undefined);

      // Voluntary release leaves session unowned; ownership check transiently fails once.
      nodeA.engines.delete(SESSION_ID);
      await nodeA.ownership.release(SESSION_ID);
      const peerSpy = jest
        .spyOn(nodeA.ownership, 'isHeldByOtherNode')
        .mockRejectedValueOnce(Object.assign(new Error('connection terminated'), { code: 'ECONNREFUSED' }));

      await nodeA.projector.retryParkedChanges();
      await flush();

      // Outbox step was not run and the record stays parked with outboxSettled still unset.
      expect(nodeA.webhookService.changeMessageCopies).not.toHaveBeenCalled();
      const parked = [...nodeA.recovery.records('change')] as unknown as Array<{
        slots: { edit?: { outboxSettled?: boolean } };
      }>;
      expect(parked).toHaveLength(1);
      expect(parked[0].slots.edit?.outboxSettled).toBeUndefined();

      peerSpy.mockRestore();
      await nodeA.projector.retryParkedChanges();
      await flush();

      expect(nodeA.webhookService.changeMessageCopies).toHaveBeenCalledWith(
        SESSION_ID,
        'M-EDIT',
        { kind: 'rewrite', body: 'edit after voluntary stop' },
        expect.anything(),
      );
      const editRow = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(editRow.body).toBe('edit after voluntary stop');

      await nodeA.recovery.drain(0);
      nodeA.journal.close();
    });

    it('fences settleOnRetire outbox reconciliation and runOrPark edits/reactions after lease loss while still applying acks and revokes', async () => {
      const journalPath = path.join(tmpDir, 'recovery-settle-retire-fence.sqlite');
      const nodeA = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engineA = { id: 'engine-a' } as unknown as IWhatsAppEngine;
      nodeA.engines.set(SESSION_ID, engineA);
      await nodeA.ownership.claim(SESSION_ID);

      // Peer takes over and Node A loses lease.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeA.ownership.renew();
      nodeA.engines.delete(SESSION_ID);
      expect(nodeA.ownership.hasLostLease(SESSION_ID)).toBe(true);

      const persistOutbox = (
        nodeA.projector as unknown as {
          persistOutbox: {
            settleOnRetire: (
              id: string,
              event: 'message.received' | 'message.sent',
              message: Record<string, unknown>,
              entry: Record<string, unknown>,
              outcome: Record<string, unknown>,
              prepared: unknown[] | undefined,
              identity: Record<string, unknown>,
            ) => Promise<void>;
          };
        }
      ).persistOutbox;

      // A message the account sent: a receipt moves no other.
      await ds
        .getRepository(Message)
        .update({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' }, { direction: MessageDirection.OUTGOING });
      const prepared = [{ idempotencyKey: 'k1', webhookId: 'w1', deliveryId: 'd1' }];
      await persistOutbox.settleOnRetire(
        SESSION_ID,
        'message.sent',
        { id: 'M-EDIT', chatId: CHAT_ID, fromMe: true, body: 'before edit' },
        {
          editedBody: 'stale retired edit',
          edited: true,
          reactions: { [CHAT_ID]: 'stale-react' },
          acks: new Map([[CHAT_ID, MessageStatus.READ]]),
        },
        { landed: 'yes', openedDeliveries: prepared },
        prepared,
        { chatId: CHAT_ID, fromMe: true },
      );

      // Stale edit must NOT reconcile prepared outbox deliveries or overwrite the DB row.
      expect(nodeA.webhookService.reconcilePreparedDeliveries).not.toHaveBeenCalled();
      const row = await ds.getRepository(Message).findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(row.body).toBe('before edit');
      expect((row.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();
      // Receipts still advance safely even after lease loss.
      expect(row.status).toBe(MessageStatus.READ);

      // A revoke in settleOnRetire still reconciles API-delete outbox copies and clears the row.
      await persistOutbox.settleOnRetire(
        SESSION_ID,
        'message.received',
        { id: 'M-REACT', chatId: CHAT_ID, fromMe: false, body: 'react target' },
        { revoked: true, revokeAnnounced: false },
        { landed: 'yes', openedDeliveries: prepared },
        prepared,
        { chatId: CHAT_ID, fromMe: false },
      );
      expect(nodeA.webhookService.reconcilePreparedDeliveries).toHaveBeenCalledTimes(1);
      const revokedRow = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect(revokedRow.type).toBe('revoked');
      expect(revokedRow.body).toBe('');

      await nodeA.recovery.drain(0);
      nodeA.journal.close();
    });

    it('re-evaluates announce and ownership in applyChangesMadeInFlight when lease is lost before the queued task runs', async () => {
      const journalPath = path.join(tmpDir, 'recovery-inflight-fence.sqlite');
      const nodeA = buildBootedProjector(journalPath, { nodeId: 'node-a' });
      const engineA = { id: 'engine-a' } as unknown as IWhatsAppEngine;
      nodeA.engines.set(SESSION_ID, engineA);
      await nodeA.ownership.claim(SESSION_ID);

      let releaseEditBlocker!: () => void;
      let releaseRevokeBlocker!: () => void;
      nodeA.projector.enqueueMessageMutation(
        SESSION_ID,
        'M-EDIT',
        () => new Promise<void>(resolve => (releaseEditBlocker = resolve)),
      );
      nodeA.projector.enqueueMessageMutation(
        SESSION_ID,
        'M-REACT',
        () => new Promise<void>(resolve => (releaseRevokeBlocker = resolve)),
      );

      const editRowBefore = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      const revokeRowBefore = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });

      const persistOutbox = (
        nodeA.projector as unknown as {
          persistOutbox: {
            applyChangesMadeInFlight: (
              id: string,
              message: { id: string; chatId: string; fromMe: boolean },
              pending: Record<string, unknown>,
              insertedCleared?: boolean,
              lostInsert?: unknown,
              unrevokedOnly?: boolean,
              inserted?: { id: string },
            ) => void;
          };
        }
      ).persistOutbox;

      // Enqueue while engineA is live and owned.
      persistOutbox.applyChangesMadeInFlight(
        SESSION_ID,
        { id: 'M-EDIT', chatId: CHAT_ID, fromMe: false },
        { editedBody: 'stale inflight edit', edited: true, reactions: { [CHAT_ID]: 'x' } },
        false,
        undefined,
        false,
        { id: editRowBefore.id },
      );
      persistOutbox.applyChangesMadeInFlight(
        SESSION_ID,
        { id: 'M-REACT', chatId: CHAT_ID, fromMe: false },
        { revoked: true, revokeAnnounced: true },
        false,
        undefined,
        false,
        { id: revokeRowBefore.id },
      );

      // Lose lease to Node B before either queued mutation executes.
      await ds
        .getRepository(Session)
        .update({ id: SESSION_ID }, { nodeId: 'node-b', leaseExpiresAt: new Date(Date.now() + 60_000) });
      await nodeA.ownership.renew();
      expect(nodeA.ownership.owns(SESSION_ID)).toBe(false);
      expect(nodeA.ownership.hasLostLease(SESSION_ID)).toBe(true);

      nodeA.hookManager.execute.mockClear();
      releaseEditBlocker();
      releaseRevokeBlocker();
      await flush();
      await flush();

      // Edit and reaction are dropped on lease loss; row stays untouched and nothing is announced.
      const editRowAfter = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-EDIT' });
      expect(editRowAfter.body).toBe('before edit');
      expect((editRowAfter.metadata as { reactions?: Record<string, string> }).reactions).toBeUndefined();

      // Revoke still clears the row, but does NOT announce message:persisted because ownership dropped.
      const revokeRowAfter = await ds
        .getRepository(Message)
        .findOneByOrFail({ sessionId: SESSION_ID, waMessageId: 'M-REACT' });
      expect(revokeRowAfter.type).toBe('revoked');
      expect(revokeRowAfter.body).toBe('');
      expect(nodeA.hookManager.execute).not.toHaveBeenCalledWith(
        'message:persisted',
        expect.anything(),
        expect.anything(),
      );

      await nodeA.recovery.drain(0);
      nodeA.journal.close();
    });
  });
});
