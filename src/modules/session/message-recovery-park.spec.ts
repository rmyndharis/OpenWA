import { DataSource, Repository } from 'typeorm';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { Session, SessionStatus } from './entities/session.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { HookManager } from '../../core/hooks';
import { LoggerService } from '../../common/services/logger.service';
import { RecoveryQueue, recoveryQueueOptions } from '../../common/utils/recovery-queue';
import { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import { persistHistoryMessages } from './message-history-projector';
import type { ChangeSlots } from './message-change-park';
import { MessageRecoveryPark, RecoveryParkRuntime } from './message-recovery-park';
import { StatusInboundProjector } from './status-inbound-projector';
import { WebhookService } from '../webhook/webhook.service';

describe('MessageRecoveryPark', () => {
  const makeRuntime = (overrides: Partial<RecoveryParkRuntime> = {}): RecoveryParkRuntime => ({
    applyRevoke: jest.fn().mockResolvedValue(undefined),
    revokeCopies: jest.fn().mockResolvedValue(undefined),
    advanceKeptAcks: jest.fn().mockResolvedValue(undefined),
    writeEdit: jest.fn().mockResolvedValue(undefined),
    changeCopies: jest.fn().mockResolvedValue(undefined),
    storeReactions: jest.fn().mockResolvedValue(undefined),
    replaceForwardPlaceholderOnce: jest.fn().mockResolvedValue(undefined),
    takeOverRequestedRow: jest.fn().mockResolvedValue(undefined),
    storeHistory: jest.fn().mockResolvedValue([]),
    enqueueMessageMutation: jest.fn((_s, _m, work) => void work()),
    getChatMediaArchive: jest.fn().mockReturnValue(undefined),
    ...overrides,
  });

  const makeLogger = (): LoggerService =>
    ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) as unknown as LoggerService;

  const makePark = (opts: {
    messageRepository: Repository<Message>;
    sessionRepository?: Repository<Session>;
    runtime?: RecoveryParkRuntime;
    hookManager?: HookManager;
    logger?: LoggerService;
  }) => {
    const recovery = new RecoveryQueue(recoveryQueueOptions(false, 60_000));
    const park = new MessageRecoveryPark(
      recovery,
      opts.messageRepository,
      new EngineRegistry(),
      { holdMessage: jest.fn() } as unknown as WebhookService,
      opts.hookManager ??
        ({ execute: jest.fn().mockResolvedValue({ continue: true, data: {} }) } as unknown as HookManager),
      opts.logger ?? makeLogger(),
      {} as StatusInboundProjector,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.runtime ?? makeRuntime(),
      opts.sessionRepository,
    );
    park.registerCodecs();
    return { park, recovery };
  };

  const sampleRow = (sessionId = 'sess-1', waMessageId = 'wamid-1'): Message =>
    ({
      id: 'row-1',
      sessionId,
      waMessageId,
      chatId: '628111@c.us',
      from: '628111@c.us',
      to: '628222@c.us',
      body: 'hello',
      type: 'text',
      direction: MessageDirection.INCOMING,
      status: MessageStatus.SENT,
      timestamp: 1_700_000_000,
    }) as Message;

  const sampleIncoming = (id: string): IncomingMessage => ({
    id,
    chatId: '628111@c.us',
    from: '628111@c.us',
    to: '628222@c.us',
    body: `msg-${id}`,
    type: 'text',
    timestamp: 1_700_000_000,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
  });

  describe('storeReceivedRow', () => {
    it('drops the parked row without inserting, firing hooks, or archiving when the session does not exist', async () => {
      const archive = { archive: jest.fn().mockResolvedValue(undefined) };
      const execute = jest.fn().mockResolvedValue({ continue: true, data: {} });
      const insert = jest.fn();
      const exists = jest.fn().mockResolvedValue(false);
      const findOne = jest.fn();
      const messageRepository = {
        insert,
        findOneBy: jest.fn().mockResolvedValue(null),
        create: jest.fn((row: unknown) => row),
      } as unknown as Repository<Message>;
      const sessionRepository = { exists, findOne } as unknown as Repository<Session>;

      const { park, recovery } = makePark({
        messageRepository,
        sessionRepository,
        hookManager: { execute } as unknown as HookManager,
        runtime: makeRuntime({ getChatMediaArchive: () => archive as never }),
      });

      park.keepReceivedRow('sess-gone', sampleRow('sess-gone'), 'incoming', new Error('db down'));
      expect(recovery.size).toBe(1);

      await park.retryParkedChanges();

      expect(exists).toHaveBeenCalledWith({ where: { id: 'sess-gone' } });
      expect(findOne).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(archive.archive).not.toHaveBeenCalled();
      expect(recovery.size).toBe(0);
    });

    it('checks exists (never findOne) and persists when the session exists', async () => {
      const execute = jest.fn().mockResolvedValue({ continue: true, data: {} });
      const insert = jest.fn().mockResolvedValue({ identifiers: [{ id: 'row-1' }], generatedMaps: [{}] });
      const exists = jest.fn().mockResolvedValue(true);
      const findOne = jest.fn().mockResolvedValue(null);
      const messageRepository = {
        insert,
        findOneBy: jest.fn().mockResolvedValue(sampleRow()),
        create: jest.fn((row: unknown) => row),
      } as unknown as Repository<Message>;
      const sessionRepository = { exists, findOne } as unknown as Repository<Session>;

      const { park, recovery } = makePark({
        messageRepository,
        sessionRepository,
        hookManager: { execute } as unknown as HookManager,
      });
      park.keepReceivedRow('sess-1', sampleRow(), 'incoming', new Error('db down'));

      await park.retryParkedChanges();

      expect(exists).toHaveBeenCalledWith({ where: { id: 'sess-1' } });
      expect(findOne).not.toHaveBeenCalled();
      expect(insert).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith('message:persisted', expect.objectContaining({ sessionId: 'sess-1' }), {
        sessionId: 'sess-1',
        source: 'SessionService',
      });
      expect(recovery.size).toBe(0);
    });

    it('propagates DB errors from sessionRepository.exists so RecoveryQueue retries instead of dropping', async () => {
      const insert = jest.fn().mockResolvedValue({ identifiers: [{ id: 'row-1' }], generatedMaps: [{}] });
      const exists = jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))
        .mockResolvedValueOnce(true);
      const messageRepository = {
        insert,
        findOneBy: jest.fn().mockResolvedValue(null),
        create: jest.fn((row: unknown) => row),
      } as unknown as Repository<Message>;
      const sessionRepository = { exists } as unknown as Repository<Session>;

      const { park, recovery } = makePark({ messageRepository, sessionRepository });
      park.keepReceivedRow('sess-1', sampleRow(), 'incoming', new Error('SQLITE_BUSY'));

      await park.retryParkedChanges();
      expect(insert).not.toHaveBeenCalled();
      expect(recovery.size).toBe(1);

      await park.retryParkedChanges();
      expect(insert).toHaveBeenCalledTimes(1);
      expect(recovery.size).toBe(0);
    });
  });

  describe('historySteps.store', () => {
    it('checks sessionRepository.exists per 400-message chunk and stops if the session is deleted between chunks', async () => {
      const storedChunks: number[] = [];
      const storeHistory = jest.fn((_sessionId: string, chunk: IncomingMessage[], isLive: () => boolean) => {
        expect(isLive()).toBe(true);
        storedChunks.push(chunk.length);
        return Promise.resolve([]);
      });
      const exists = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const sessionRepository = { exists } as unknown as Repository<Session>;
      const messageRepository = {} as Repository<Message>;

      const { park, recovery } = makePark({
        messageRepository,
        sessionRepository,
        runtime: makeRuntime({ storeHistory }),
      });

      const messages = Array.from({ length: 450 }, (_, i) => sampleIncoming(`m-${i}`));
      park.keepHistory('sess-1', messages, new Error('db down'));

      await park.retryParkedChanges();

      expect(exists).toHaveBeenCalledTimes(2);
      expect(storedChunks).toEqual([400]);
      expect(recovery.size).toBe(0);
    });

    it('stops persisting mid-chunk when the session is forgotten while a read is in flight', async () => {
      const ds = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [Session, Message],
        synchronize: true,
      }).initialize();
      try {
        const sessionRepo = ds.getRepository(Session);
        const msgRepo = ds.getRepository(Message);
        const session = await sessionRepo.save({ name: 's1', status: SessionStatus.DISCONNECTED, config: {} });

        let releaseFind!: () => void;
        const findGate = new Promise<void>(resolve => (releaseFind = resolve));
        let enteredFind!: () => void;
        const findStarted = new Promise<void>(resolve => (enteredFind = resolve));
        const guardedRepo: Repository<Message> = Object.create(msgRepo) as Repository<Message>;
        const realFind = msgRepo.find.bind(msgRepo);
        guardedRepo.find = async options => {
          enteredFind();
          await findGate;
          return realFind(options);
        };

        const logger = makeLogger();
        const { park, recovery } = makePark({
          messageRepository: guardedRepo,
          runtime: makeRuntime({
            storeHistory: (sid, msgs, isLive) =>
              persistHistoryMessages(guardedRepo, undefined, sid, msgs, logger, isLive),
          }),
        });

        park.keepHistory(session.id, [sampleIncoming('h-1')], new Error('db down'));
        const flushing = park.retryParkedChanges();
        await findStarted;

        // Simulate concurrent session deletion: remove session row and forget its parked recovery records.
        await sessionRepo.delete({ id: session.id });
        recovery.forget(session.id);
        releaseFind();
        await flushing;

        expect(await msgRepo.count({ where: { sessionId: session.id } })).toBe(0);
      } finally {
        await ds.destroy();
      }
    });

    it('emits history_messages_lost when shutdown drain times out mid-retry instead of silently marking stored', async () => {
      let releaseStore!: () => void;
      const storeGate = new Promise<void>(resolve => (releaseStore = resolve));
      let enteredStore!: () => void;
      const storeStarted = new Promise<void>(resolve => (enteredStore = resolve));
      const errorMock = jest.fn();
      const logger = { ...makeLogger(), error: errorMock } as unknown as LoggerService;
      const { park, recovery } = makePark({
        messageRepository: {} as Repository<Message>,
        logger,
        runtime: makeRuntime({
          storeHistory: async () => {
            enteredStore();
            await storeGate;
            return [];
          },
        }),
      });

      park.keepHistory('sess-1', [sampleIncoming('h-lost-1')], new Error('db down'));
      const flushing = park.retryParkedChanges();
      await storeStarted;

      // Drain with 0ms budget gives up the in-flight history batch (reason: 'shutdown').
      await recovery.drain(0);
      releaseStore();
      await flushing;
      await Promise.resolve();

      expect(errorMock).toHaveBeenCalledWith(
        expect.stringContaining('History messages'),
        undefined,
        expect.objectContaining({
          sessionId: 'sess-1',
          reason: 'shutdown',
          action: 'history_messages_lost',
        }),
      );
    });

    it('preserves an off-chain READ ack merged while advanceKeptAcks awaits the DB for DELIVERED', async () => {
      let releaseFirstAck!: () => void;
      const firstAckGate = new Promise<void>(resolve => (releaseFirstAck = resolve));
      let enteredFirstAck!: () => void;
      const firstAckEntered = new Promise<void>(resolve => (enteredFirstAck = resolve));
      const appliedStatuses: MessageStatus[] = [];

      const { park } = makePark({
        messageRepository: {} as Repository<Message>,
        runtime: makeRuntime({
          advanceKeptAcks: async (_sid, _mid, slot) => {
            const statuses = [...slot.acks.values()];
            appliedStatuses.push(...statuses);
            if (appliedStatuses.length === 1) {
              enteredFirstAck();
              await firstAckGate;
            }
          },
        }),
      });

      const judge = { kind: 'reaction' as const, chatId: '' };
      await park.parkChange(
        'sess-1',
        'wa-ack-race',
        { acks: { judge, acks: new Map([['', MessageStatus.DELIVERED]]) } },
        new Error('db down'),
      );

      const firstPass = park.retryParkedChanges();
      await firstAckEntered;

      // Off-chain READ ack merges into the same parked record while advanceKeptAcks(DELIVERED) is in flight.
      await park.parkChange(
        'sess-1',
        'wa-ack-race',
        { acks: { judge, acks: new Map([['', MessageStatus.READ]]) } },
        new Error('db down'),
      );

      releaseFirstAck();
      await firstPass;

      // The READ ack must survive the first pass and be applied on the next retry pass.
      await park.retryParkedChanges();
      expect(appliedStatuses).toEqual([MessageStatus.DELIVERED, MessageStatus.READ]);
    });
  });

  describe('an edit kept for a message', () => {
    const judge = { kind: 'edit', chatId: '628111@c.us' } as const;
    const edit = (body: string): ChangeSlots => ({ edit: { body, judge, mark: 'changed', announceText: true } });
    const keep = (park: MessageRecoveryPark, body: string): Promise<void> =>
      park.parkChange('sess-1', 'wamid-1', edit(body), new Error('db down'));

    it('is let go by a newer one that lands while it is still being kept', async () => {
      const { park, recovery } = makePark({ messageRepository: {} as Repository<Message> });
      const keeping = keep(park, 'first edit');
      await park.settleParked('sess-1', 'wamid-1', edit('second edit'));
      await keeping;

      expect(recovery.size).toBe(0);
    });

    it('is owed to the deliveries when it is kept while they take the one before it', async () => {
      const changeCopies = jest.fn().mockResolvedValue(undefined);
      const writeEdit = jest.fn().mockResolvedValue(undefined).mockRejectedValueOnce(new Error('db down'));
      const { park, recovery } = makePark({
        messageRepository: {} as Repository<Message>,
        runtime: makeRuntime({ changeCopies, writeEdit }),
      });
      await keep(park, 'first edit');
      changeCopies.mockImplementationOnce(() => keep(park, 'second edit'));
      await park.retryParkedChanges();
      await park.retryParkedChanges();

      expect(changeCopies).toHaveBeenCalledTimes(2);
      expect(changeCopies).toHaveBeenLastCalledWith('sess-1', 'wamid-1', 'second edit', judge);
      expect(recovery.size).toBe(0);
    });
  });
});
