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

    const buildBootedProjector = (journalPath: string, opts: { nodeId: string; statusStoreIngest?: jest.Mock }) => {
      const journal = new RecoveryJournal(journalPath);
      const recovery = new RecoveryQueue({ ...recoveryQueueOptions(false, 0), journal });
      const engines = new EngineRegistry();
      const sessions = ds.getRepository(Session);
      const messages = ds.getRepository(Message);
      const ownership = new SessionOwnershipService(sessions, {
        get: (k: string) => ({ 'session.nodeId': opts.nodeId, 'session.leaseTtlMs': 60_000 })[k],
      } as never);
      const eventsGateway = {
        emitMessageEdited: jest.fn(),
        emitMessageReaction: jest.fn(),
        emitStatusReceived: jest.fn(),
      };
      const webhookService = {
        dispatch: jest.fn().mockResolvedValue(undefined),
        changeMessageCopies: jest.fn().mockResolvedValue(undefined),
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
  });
});
