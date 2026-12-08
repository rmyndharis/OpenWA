import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, type Logger, type Repository } from 'typeorm';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { LidMapping } from '../../engine/identity/lid-mapping.entity';
import { Session } from '../session/entities/session.entity';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { PacingChatSpelling } from './entities/pacing-chat-spelling.entity';
import { computeSendPacingConfig, type SendPacingConfig } from './send-pacing.config';
import { SendPacingService, SPELLING_WRITE_WAIT_MS } from './send-pacing.service';
import { MessageProjector } from '../session/message-projector.service';
import {
  RECOVERY_MAX_AGE_MS,
  RECOVERY_MAX_RECORD_FAILURES,
  RecoveryQueue,
  recoveryQueueOptions,
} from '../../common/utils/recovery-queue';
import { RecoveryJournal } from '../../common/utils/recovery-journal';

/**
 * WhatsApp holds some numbers under other digits than people write (a Brazilian mobile with or without its ninth
 * digit), and a send is stored under the number WhatsApp holds, where the contact's own messages arrive. A caller
 * that goes on writing the other spelling is still talking to a contact the account knows, so the cold-reachout
 * rule has to find that history: such a send is never counted as a new conversation and never refused as one.
 *
 * Real tables and the real lid store, SQLite in memory.
 */
describe('cold-reachout rule for a number written in its other spelling', () => {
  const DAY_MS = 86_400_000;
  const NOW = new Date('2026-08-03T12:00:00.000Z');
  const YESTERDAY = '2026-08-02T09:00:00.000Z';
  const EIGHT = '2026-08-03T08:00:00.000Z';
  const NINE = '2026-08-03T09:00:00.000Z';
  /** The number as the caller writes it, and as WhatsApp holds it. */
  const WRITTEN = '5511987654321';
  const HELD = '551187654321';
  const LID = '187654321098765';
  const STRANGER = '6289900000001@c.us';
  const OTHER_STRANGER = '6289900000002@c.us';

  let ds: DataSource;
  let messages: Repository<Message>;
  let sessions: Repository<Session>;
  let lids: Repository<LidMapping>;
  let store: LidMappingStoreService;
  let service: SendPacingService;
  let sessionId: string;
  let pacing: SendPacingConfig;
  let lidReads: jest.SpyInstance[];
  /** The statements the connection runs while a case records them; null when none does. */
  let recorded: string[] | null = null;
  const recorder: Logger = {
    logQuery: query => void recorded?.push(query),
    logQueryError: () => undefined,
    logQuerySlow: () => undefined,
    logSchemaBuild: () => undefined,
    logMigration: () => undefined,
    log: () => undefined,
  };

  const add = (chatId: string, at: string, direction = MessageDirection.OUTGOING): Promise<unknown> =>
    messages.insert({
      id: randomUUID(),
      sessionId,
      chatId,
      from: 'a',
      to: 'b',
      type: 'text',
      direction,
      createdAt: new Date(at),
    });
  const pair = (phone: string, isReported = true): Promise<unknown> =>
    lids.insert({ lid: LID, phone, sessionId: null, isReported });
  const countToday = (): Promise<number> =>
    (
      service as unknown as { countColdReachoutsToday(session: string, dayStart: Date): Promise<number> }
    ).countColdReachoutsToday(sessionId, new Date('2026-08-03T00:00:00.000Z'));
  const refused = { status: 429 };

  beforeEach(async () => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'performance',
        'hrtime',
      ],
    });
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Message, Session, LidMapping, PacingChatSpelling],
      synchronize: true,
      logging: ['query'],
      logger: recorder,
    }).initialize();
    messages = ds.getRepository(Message);
    sessions = ds.getRepository(Session);
    lids = ds.getRepository(LidMapping);
    // Old enough that only the cold rule can refuse anything.
    sessionId = (await sessions.save({ name: 'bot', createdAt: new Date(NOW.getTime() - 30 * DAY_MS) })).id;
    store = new LidMappingStoreService(lids);
    lidReads = (
      ['findLidsForPhone', 'findPhoneForLid', 'lidsForPhonesPersisted', 'phonesForLidsPersisted'] as const
    ).map(method => jest.spyOn(store, method));
    pacing = { ...computeSendPacingConfig({}), enabled: true, warmupSchedule: [10_000], coldSchedule: [1] };
    service = await start();
  });

  /**
   * A pacing service over the same database, as a restarted gateway or another node builds it, keeping what the
   * database refuses in `recovery`, as in a running gateway.
   */
  const start = async (recovery?: RecoveryQueue): Promise<SendPacingService> => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        SendPacingService,
        ...(recovery ? [{ provide: MessageProjector, useValue: { recoveryQueue: () => recovery } }] : []),
        { provide: getRepositoryToken(Message, 'data'), useValue: messages },
        { provide: getRepositoryToken(Session, 'data'), useValue: sessions },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'sendPacing' ? pacing : undefined) } },
        { provide: LidMappingStoreService, useValue: store },
      ],
    }).compile();
    return moduleRef.get(SendPacingService);
  };
  const pairings = (): Promise<Array<[string, string, string]>> =>
    ds
      .getRepository(PacingChatSpelling)
      .find()
      .then(rows => rows.map(row => [row.sessionId, row.written, row.filed] as [string, string, string]).sort());
  /** The pairings once one is stored: a send's admission leaves its write to land on its own. */
  const storedPairings = async (): Promise<Array<[string, string, string]>> => {
    for (let turn = 0; turn < 100 && (await pairings()).length === 0; turn++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    return pairings();
  };

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await ds.destroy();
  });

  describe('with the cold reachout of the day spent on a stranger', () => {
    beforeEach(() => add(STRANGER, NINE));

    it.each([
      ['@c.us', '@c.us'],
      ['@c.us', '@s.whatsapp.net'],
      ['@s.whatsapp.net', '@c.us'],
      ['@s.whatsapp.net', '@s.whatsapp.net'],
    ])(
      'lets a send to the written spelling (%s) through after an earlier one was stored under the held number (%s)',
      async (written, stored) => {
        await add(`${HELD}${stored}`, YESTERDAY);

        await expect(service.assertSendAllowed(sessionId, `${WRITTEN}${written}`)).resolves.toBeDefined();
      },
    );

    it('finds that history with the one indexed probe, without reading the lid table', async () => {
      await add(`${HELD}@c.us`, YESTERDAY);

      recorded = [];
      await service.assertSendAllowed(sessionId, `${WRITTEN}@c.us`);
      const probes = recorded.filter(statement => statement.includes('"chatId"'));
      recorded = null;

      expect(probes).toHaveLength(1);
      expect(lidReads.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(0);
    });

    it('lets an answer in the written spelling through when the contact wrote first, under the held number', async () => {
      await add(`${HELD}@c.us`, YESTERDAY, MessageDirection.INCOMING);

      await expect(service.assertSendAllowed(sessionId, `${WRITTEN}@c.us`)).resolves.toBeDefined();
    });

    it('lets it through when the contact wrote first under the lid reported for the held number', async () => {
      await add(`${LID}@lid`, YESTERDAY, MessageDirection.INCOMING);
      await pair(HELD);

      await expect(service.assertSendAllowed(sessionId, `${WRITTEN}@c.us`)).resolves.toBeDefined();
    });

    it('still refuses it when that lid is only a display lookup of the held number', async () => {
      await add(`${LID}@lid`, YESTERDAY, MessageDirection.INCOMING);
      await pair(HELD, false);

      await expect(service.assertSendAllowed(sessionId, `${WRITTEN}@c.us`)).rejects.toMatchObject(refused);
    });

    it('lets a send to the held number through when a row of an earlier release sits under the written spelling', async () => {
      await add(`${WRITTEN}@c.us`, YESTERDAY);

      await expect(service.assertSendAllowed(sessionId, `${HELD}@c.us`)).resolves.toBeDefined();
    });

    it('lets a send addressed to the lid through when the history is under the spelling its pair does not name', async () => {
      // The pair names the held number; the row is one an earlier release stored as the caller wrote it.
      await pair(HELD);
      await add(`${WRITTEN}@c.us`, YESTERDAY);

      await expect(service.assertSendAllowed(sessionId, `${LID}@lid`)).resolves.toBeDefined();
    });

    it('treats a number no rule covers as before: another number is a stranger, the same one is not', async () => {
      await add('6281234567890@c.us', YESTERDAY);

      await expect(service.assertSendAllowed(sessionId, '62812345678901@c.us')).rejects.toMatchObject(refused);
      await expect(service.assertSendAllowed(sessionId, '6281234567890@s.whatsapp.net')).resolves.toBeDefined();
    });

    it('reads no number out of an id that is not a plain number', async () => {
      await add('551187654321@c.us', YESTERDAY);
      await add('120363000000000001@g.us', YESTERDAY);

      // Their digits, read as a number, would be that Brazilian mobile in its other spelling.
      await expect(service.assertSendAllowed(sessionId, 'x5511987654321@c.us')).rejects.toMatchObject(refused);
      await expect(service.assertSendAllowed(sessionId, '5511987654321@g.us')).rejects.toMatchObject(refused);
    });

    it('does not charge a group add in the written spelling when the history is under the lid of the held number', async () => {
      await add(`${LID}@lid`, YESTERDAY, MessageDirection.INCOMING);
      await pair(HELD);

      await expect(service.assertReachoutAllowed(sessionId, [`${WRITTEN}@c.us`])).resolves.toBeDefined();
    });

    it('does not charge a group add of the contact named in its written spelling', async () => {
      await add(`${HELD}@c.us`, YESTERDAY, MessageDirection.INCOMING);

      await expect(service.assertReachoutAllowed(sessionId, [`${WRITTEN}@c.us`])).resolves.toBeDefined();
      await expect(service.assertReachoutAllowed(sessionId, [OTHER_STRANGER])).rejects.toMatchObject(refused);
    });
  });

  describe('a number WhatsApp resolves by a rule the gateway does not know', () => {
    /** As a caller writes it and as WhatsApp answered a send to it: no rule of the three folds these. */
    const WROTE = '6281234567890@c.us';
    const RESOLVED = '628123456789@c.us';
    beforeEach(() => add(STRANGER, NINE));

    it('is a stranger in the written spelling until a send has shown what it resolves to', async () => {
      await add(RESOLVED, YESTERDAY);
      await expect(service.assertSendAllowed(sessionId, WROTE)).rejects.toMatchObject(refused);

      await service.rememberResolvedNumber(sessionId, '6281234567890:7@s.whatsapp.net', RESOLVED);

      await expect(service.assertSendAllowed(sessionId, WROTE)).resolves.toBeDefined();
      await expect(service.assertSendAllowed(sessionId, '6281234567890@s.whatsapp.net')).resolves.toBeDefined();
    });

    it('reads the history under the lid a send to the written id was filed under', async () => {
      await add(`${LID}@lid`, YESTERDAY);
      await expect(service.assertSendAllowed(sessionId, WROTE)).rejects.toMatchObject(refused);

      await service.rememberResolvedNumber(sessionId, WROTE, `${LID}@lid`);

      await expect(service.assertSendAllowed(sessionId, WROTE)).resolves.toBeDefined();
    });

    it('is remembered for the session whose send showed it, and for no other', async () => {
      const other = (await sessions.save({ name: 'other', createdAt: new Date(NOW.getTime() - 30 * DAY_MS) })).id;
      await add(RESOLVED, YESTERDAY);

      await service.rememberResolvedNumber(other, WROTE, RESOLVED);

      await expect(service.assertSendAllowed(sessionId, WROTE)).rejects.toMatchObject(refused);
    });

    it('lets a send to the resolved number through on a row of an earlier release under the written id', async () => {
      await add(WROTE, YESTERDAY);
      await expect(service.assertSendAllowed(sessionId, RESOLVED)).rejects.toMatchObject(refused);

      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

      await expect(service.assertSendAllowed(sessionId, RESOLVED)).resolves.toBeDefined();
    });

    it('keeps the count of the day in step with that', async () => {
      // The send of today was stored under the resolved number; the history is under the written id.
      await add(WROTE, YESTERDAY);
      await add(RESOLVED, NINE);
      expect(await countToday()).toBe(2);

      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

      expect(await countToday()).toBe(1);
    });

    it('counts a contact once whose failed first attempt is under the written id and the retry under the resolved one', async () => {
      await add(WROTE, EIGHT);
      await messages.update({ chatId: WROTE }, { status: MessageStatus.FAILED });
      await add(RESOLVED, NINE);

      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

      // The stranger and this contact.
      expect(await countToday()).toBe(2);
    });

    it('charges a group add that names the written and the resolved id once', async () => {
      // One of the two slots is spent on the stranger: charged as two, the add would be refused.
      pacing.coldSchedule = [2];
      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

      await expect(service.assertReachoutAllowed(sessionId, [WROTE, RESOLVED])).resolves.toBeDefined();
      await expect(service.assertReachoutAllowed(sessionId, [OTHER_STRANGER])).rejects.toMatchObject(refused);
    });

    it.each([
      ['pacing is off', { enabled: false }],
      ['no cold cap is set', { coldSchedule: [] }],
    ])('notes nothing while %s', async (_case, off: Partial<SendPacingConfig>) => {
      await add(RESOLVED, YESTERDAY);
      const on = pacing;
      pacing = { ...on, ...off };
      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
      pacing = on;

      await expect(service.assertSendAllowed(sessionId, WROTE)).rejects.toMatchObject(refused);
    });

    it('stores no number the spelling rule already folds', async () => {
      await service.rememberResolvedNumber(sessionId, `${WRITTEN}@c.us`, `${HELD}@c.us`);

      expect(await pairings()).toEqual([]);
    });

    it('keeps a resolved number across a restart', async () => {
      await add(RESOLVED, YESTERDAY);
      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

      service = await start();

      await expect(service.assertSendAllowed(sessionId, WROTE)).resolves.toBeDefined();
    });

    it('keeps the id an earlier version filed sends under across a restart', async () => {
      const filed = `${HELD}:12@s.whatsapp.net`;
      await add(filed, YESTERDAY);
      await service.assertSendAllowed(sessionId, `${HELD}@c.us`, { hold: false, writtenAs: filed });
      expect(await storedPairings()).toEqual([[sessionId, filed, `${HELD}@c.us`]]);

      service = await start();

      // Written without the suffix, as the caller may from then on.
      await expect(service.assertSendAllowed(sessionId, `${HELD}@c.us`)).resolves.toBeDefined();
      expect(await pairings()).toEqual([[sessionId, filed, `${HELD}@c.us`]]);
    });

    it.each([
      ['no row sits under it', `${HELD}:12@c.us`, undefined],
      ['it has the `.0` agent suffix', `${HELD}.0@c.us`, `${HELD}.0@c.us`],
    ])('stores no id as written while %s', async (_case, writtenAs, row) => {
      pacing.coldSchedule = [10];
      if (row) await add(row, YESTERDAY);
      // A pairing is noted before the admission answers, and its write lands later: none may be noted at all.
      const noted = jest.spyOn(service as unknown as { saveSpelling: () => Promise<void> }, 'saveSpelling');

      await service.assertSendAllowed(sessionId, `${HELD}@c.us`, { writtenAs });

      expect(noted).not.toHaveBeenCalled();
      expect(await pairings()).toEqual([]);
    });

    it('drops the pairings of a session with the session', async () => {
      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

      await sessions.delete(sessionId);

      expect(await pairings()).toEqual([]);
    });

    // Every send to such a number shows it again, and a write waits on a restore of the database.
    it('writes a pairing it holds no second time, and a changed one once', async () => {
      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
      const upsert = jest.spyOn(ds.getRepository(PacingChatSpelling), 'upsert');

      await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
      await service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us');

      expect(upsert).toHaveBeenCalledTimes(1);
      expect((await pairings()).map(([, , filed]) => filed)).toEqual(['628999999999@c.us']);
    });

    it('fails no send over a pairing it cannot store', async () => {
      const filed = `${HELD}:12@c.us`;
      await add(filed, YESTERDAY);
      jest.spyOn(ds.getRepository(PacingChatSpelling), 'upsert').mockRejectedValue(new Error('disk full'));

      await expect(service.assertSendAllowed(sessionId, `${HELD}@c.us`, { writtenAs: filed })).resolves.toBeDefined();
      await expect(service.rememberResolvedNumber(sessionId, WROTE, RESOLVED)).resolves.toBeUndefined();
    });

    it('logs a pairing a send noted that could not be kept, and leaves the send alone', async () => {
      jest.spyOn(service, 'rememberResolvedNumber').mockRejectedValue(new Error('boom'));
      const { logger } = service as unknown as { logger: { warn: (...args: unknown[]) => void } };
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      expect(service.noteResolvedNumber(sessionId, WROTE, RESOLVED)).toBeUndefined();
      await new Promise(resolve => setImmediate(resolve));

      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ sessionId, error: 'boom', action: 'chat_spelling_note_failed' }),
      );
    });

    describe('when the database refuses its write', () => {
      const refusal = (code: string): Error => Object.assign(new Error(code), { driverError: { code } });
      const upsert = () => jest.spyOn(ds.getRepository(PacingChatSpelling), 'upsert');
      let recovery: RecoveryQueue;
      let dir: string | undefined;

      beforeEach(async () => {
        recovery = new RecoveryQueue(recoveryQueueOptions(false, 60_000));
        service = await start(recovery);
        await add(RESOLVED, YESTERDAY);
      });

      // Ends the queue's own passes before the database goes.
      afterEach(async () => {
        jest.useRealTimers();
        upsert().mockRejectedValue(refusal('SQLITE_IOERR'));
        await recovery.drain(0);
        if (dir) rmSync(dir, { recursive: true, force: true });
        dir = undefined;
      });

      it('reads the pairing meanwhile, keeps it, and stores it once the database answers', async () => {
        upsert().mockRejectedValueOnce(refusal('SQLITE_IOERR'));

        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await expect(service.assertSendAllowed(sessionId, WROTE)).resolves.toBeDefined();
        expect(await pairings()).toEqual([]);
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, RESOLVED]]);
        expect(recovery.size).toBe(0);
      });

      it('waits for a restore that holds the table rather than giving the pairing up, however long it lasts', async () => {
        let clock = Date.now();
        recovery = new RecoveryQueue({ ...recoveryQueueOptions(false, 60_000), now: () => clock });
        service = await start(recovery);
        // A send's write waits for the lock until PostgreSQL cancels it; a retry waits a second at most.
        const held = upsert().mockRejectedValue(refusal('55P03')).mockRejectedValueOnce(refusal('57014'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        await recovery.flush();
        clock += RECOVERY_MAX_AGE_MS + 1;
        for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await recovery.flush();
        expect(recovery.size).toBe(1);
        held.mockRestore();
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, RESOLVED]]);
      });

      // Under a statement timeout shorter than a retry's lock wait, the time limit cancels a write the restore holds first.
      it('waits for a restore whose lock the time limit ends first, however long it lasts', async () => {
        let clock = Date.now();
        recovery = new RecoveryQueue({
          ...recoveryQueueOptions(false, 60_000),
          now: () => clock,
          restoreRunning: () => Promise.resolve(true),
        });
        service = await start(recovery);
        const held = upsert().mockRejectedValue(refusal('57014'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        await recovery.flush();
        clock += RECOVERY_MAX_AGE_MS + 1;
        for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await recovery.flush();
        expect(recovery.size).toBe(1);
        held.mockRestore();
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, RESOLVED]]);
      });

      // A write PostgreSQL cancels on its time limit while no restore runs is too slow on its own: it is given up once it
      // has been canceled for longer than the queue keeps a record.
      it('gives up a pairing whose write PostgreSQL keeps canceling for longer than the queue keeps one', async () => {
        let clock = Date.now();
        recovery = new RecoveryQueue({
          ...recoveryQueueOptions(false, 60_000),
          now: () => clock,
          restoreRunning: () => Promise.resolve(false),
        });
        service = await start(recovery);
        upsert().mockRejectedValue(refusal('57014'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        for (let pass = 0; pass <= RECOVERY_MAX_RECORD_FAILURES; pass++) await recovery.flush();
        expect(recovery.size).toBe(1);
        clock += RECOVERY_MAX_AGE_MS + 1;
        for (let pass = 0; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await recovery.flush();

        expect(recovery.size).toBe(0);
        expect(await pairings()).toEqual([]);
      });

      it('replaces a kept pairing with a newer one of the same written id', async () => {
        upsert().mockRejectedValueOnce(refusal('SQLITE_IOERR'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        await service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us');
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, '628999999999@c.us']]);
        expect(recovery.size).toBe(0);
      });

      // Each send to the number can pair it anew: one starting afresh would never be given up.
      it('goes on with the canceled tries of the kept pairing a newer one of its written id replaces', async () => {
        let clock = Date.now();
        recovery = new RecoveryQueue({
          ...recoveryQueueOptions(false, 60_000),
          now: () => clock,
          restoreRunning: () => Promise.resolve(false),
        });
        service = await start(recovery);
        upsert().mockRejectedValue(refusal('57014'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await recovery.flush();
        clock += RECOVERY_MAX_AGE_MS + 1;
        await recovery.flush();

        await service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us');
        for (let pass = 1; pass < RECOVERY_MAX_RECORD_FAILURES; pass++) await recovery.flush();

        expect(recovery.size).toBe(0);
        expect(await pairings()).toEqual([]);
      });

      it('keeps nothing of a session that is forgotten', async () => {
        upsert().mockRejectedValueOnce(refusal('SQLITE_IOERR'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        recovery.forget(sessionId);

        await expect(service.assertSendAllowed(sessionId, WROTE)).rejects.toMatchObject(refused);
      });

      it('keeps the pairing across a restart in the recovery journal', async () => {
        dir = mkdtempSync(join(tmpdir(), 'openwa-spelling-'));
        const journaled = (): RecoveryQueue =>
          new RecoveryQueue({
            ...recoveryQueueOptions(false, 60_000),
            journal: new RecoveryJournal(join(dir!, 'journal.jsonl')),
          });
        const first = journaled();
        service = await start(first);
        const held = upsert().mockRejectedValue(refusal('SQLITE_IOERR'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await first.drain(0);
        held.mockRestore();

        recovery = journaled();
        service = await start(recovery);
        await expect(service.assertSendAllowed(sessionId, WROTE)).resolves.toBeDefined();
        recovery.ready();
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, RESOLVED]]);
      });

      // Kept for the next start, the older pairing would be written there over the newer one.
      it('lets go of the pairing kept past the shutdown pass once a newer one of its id comes', async () => {
        dir = mkdtempSync(join(tmpdir(), 'openwa-spelling-'));
        const journaled = (): RecoveryQueue =>
          new RecoveryQueue({
            ...recoveryQueueOptions(false, 60_000),
            journal: new RecoveryJournal(join(dir!, 'journal.jsonl')),
          });
        const first = journaled();
        service = await start(first);
        const held = upsert().mockRejectedValue(refusal('SQLITE_IOERR'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await first.drain(0);
        held.mockRestore();
        await service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us');

        recovery = journaled();
        service = await start(recovery);
        recovery.ready();
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, '628999999999@c.us']]);
      });

      // Journaled, the older pairing would be written at the next start over the newer one stored meanwhile.
      it('keeps no late write of a pairing a newer one of its id replaced', async () => {
        dir = mkdtempSync(join(tmpdir(), 'openwa-spelling-'));
        const journaled = (): RecoveryQueue =>
          new RecoveryQueue({
            ...recoveryQueueOptions(false, 60_000),
            journal: new RecoveryJournal(join(dir!, 'journal.jsonl')),
          });
        service = await start(journaled());
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        let refuse!: () => void;
        upsert().mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(refusal('SQLITE_IOERR')))));
        const older = service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await jest.advanceTimersByTimeAsync(SPELLING_WRITE_WAIT_MS - 1);
        const newer = service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us');
        await jest.advanceTimersByTimeAsync(1);
        refuse();
        await Promise.all([older, newer]);
        jest.useRealTimers();

        recovery = journaled();
        service = await start(recovery);
        recovery.ready();
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, '628999999999@c.us']]);
      });

      // Each write in flight keeps a database connection, so past two the queue takes the rest, one at a time.
      it('keeps two writes in flight at most, and journals those past the wait bound', async () => {
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        const held = upsert().mockReturnValue(new Promise(() => undefined));

        const sends = ['6281111111111', '6282222222222', '6283333333333'].map(written =>
          service.rememberResolvedNumber(sessionId, `${written}@c.us`, `${written}9@c.us`),
        );
        await new Promise(resolve => setImmediate(resolve));
        expect(held).toHaveBeenCalledTimes(2);
        expect(recovery.size).toBe(1);
        await jest.advanceTimersByTimeAsync(SPELLING_WRITE_WAIT_MS);
        await Promise.all(sends);

        expect(recovery.size).toBe(3);
      });

      // Tried again meanwhile, it would wait behind that write: the queue passes it by, its tries timed on.
      it('waits, untried, while the write a pairing kept past the wait bound is still unanswered', async () => {
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        let answer!: () => void;
        const held = upsert().mockReturnValueOnce(new Promise(resolve => (answer = () => resolve({} as never))));
        const send = service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await jest.advanceTimersByTimeAsync(SPELLING_WRITE_WAIT_MS);
        await send;
        const [record] = [...recovery.records('spelling')];

        expect(record.waiting?.()).toBe(true);
        await recovery.flush();
        expect(held).toHaveBeenCalledTimes(1);

        answer();
        await new Promise(resolve => setImmediate(resolve));
        expect(record.waiting?.()).toBe(false);
        expect(recovery.size).toBe(0);
      });

      it('queues no pairing it holds already while two others are being written', async () => {
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        upsert().mockReturnValue(new Promise(() => undefined));
        const held = ['6281111111111', '6282222222222'].map(written =>
          service.rememberResolvedNumber(sessionId, `${written}@c.us`, `${written}9@c.us`),
        );
        await new Promise(resolve => setImmediate(resolve));

        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        expect(recovery.size).toBe(0);
        await jest.advanceTimersByTimeAsync(SPELLING_WRITE_WAIT_MS);
        await Promise.all(held);
      });

      it('keeps only the newer pairing in the queue while an older write of its id is held', async () => {
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        upsert().mockReturnValue(new Promise(() => undefined));
        const held = [
          service.rememberResolvedNumber(sessionId, '6281111111111@c.us', '628111111111@c.us'),
          service.rememberResolvedNumber(sessionId, WROTE, RESOLVED),
        ];
        await new Promise(resolve => setImmediate(resolve));
        held.push(service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us'));
        await jest.advanceTimersByTimeAsync(SPELLING_WRITE_WAIT_MS);
        await Promise.all(held);

        const kept = [...recovery.records('spelling')].map(
          record => (record as unknown as { spelling: { filed: string } }).spelling.filed,
        );
        expect(kept.sort()).toEqual(['628111111111@c.us', '628999999999@c.us']);
      });

      it('ends a pass at the first write a lock holds, trying no further spelling in it', async () => {
        const held = upsert().mockRejectedValue(refusal('55P03'));
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await service.rememberResolvedNumber(sessionId, '6281111111111@c.us', '628111111111@c.us');
        held.mockClear();

        await recovery.flush();

        expect(held).toHaveBeenCalledTimes(1);
        expect(recovery.size).toBe(2);
      });

      it('writes the pairings of one id one after another, so the newer one stays', async () => {
        const repository = ds.getRepository(PacingChatSpelling);
        const store = repository.upsert.bind(repository);
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));
        upsert().mockImplementationOnce(async (...args: Parameters<typeof store>) => {
          await gate;
          return store(...args);
        });

        const older = service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        const newer = service.rememberResolvedNumber(sessionId, WROTE, '628999999999@c.us');
        await new Promise(resolve => setTimeout(resolve, 100));
        release();
        await Promise.all([older, newer]);
        await recovery.flush();

        expect(await pairings()).toEqual([[sessionId, WROTE, '628999999999@c.us']]);
      });

      it('holds a send back no longer than the wait bound while the database holds the write', async () => {
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        upsert().mockReturnValue(new Promise(() => undefined));

        const sent = service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);
        await jest.advanceTimersByTimeAsync(SPELLING_WRITE_WAIT_MS);

        await expect(sent).resolves.toBeUndefined();
        await expect(service.assertSendAllowed(sessionId, WROTE)).resolves.toBeDefined();
      });

      it('admits a send to a chat an earlier version filed as written while the database holds that pairing', async () => {
        jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        upsert().mockReturnValue(new Promise(() => undefined));
        const filed = `${HELD}:12@s.whatsapp.net`;
        await add(filed, YESTERDAY);

        // No timer runs, so a send that waited on the write would never be admitted.
        await expect(service.assertSendAllowed(sessionId, `${HELD}@c.us`, { writtenAs: filed })).resolves.toBeDefined();
      });
    });

    it.each([
      ['the written id, with the history under the resolved one', '6281234567890:3@s.whatsapp.net', RESOLVED],
      ['the resolved id, with the history under the written one', '628123456789:3@s.whatsapp.net', WROTE],
    ])(
      'finds the history of %s, asked in the other dialect with a device suffix, in the one probe',
      async (_case, asked, stored) => {
        await add(stored, YESTERDAY);
        await service.rememberResolvedNumber(sessionId, WROTE, RESOLVED);

        recorded = [];
        await expect(service.assertSendAllowed(sessionId, asked)).resolves.toBeDefined();
        const probes = recorded.filter(statement => statement.includes('"chatId"'));
        recorded = null;

        expect(probes).toHaveLength(1);
        expect(lidReads.reduce((total, spy) => total + spy.mock.calls.length, 0)).toBe(0);
      },
    );
  });

  it('charges a group add that names one number in both spellings once', async () => {
    // An allowance of one: charged as two, the request is refused as larger than the whole day allows.
    await expect(
      service.assertReachoutAllowed(sessionId, [`${WRITTEN}@c.us`, `${HELD}@s.whatsapp.net`, `${HELD}@c.us`]),
    ).resolves.toBeDefined();
    await expect(service.assertReachoutAllowed(sessionId, [OTHER_STRANGER])).rejects.toMatchObject(refused);
  });

  it('holds no cold slot for such a send while it is in flight', async () => {
    pacing.coldSchedule = [2];
    await add(STRANGER, NINE);
    await add(`${HELD}@c.us`, YESTERDAY);

    // Admitted and not settled: the send is still on its way.
    await service.assertSendAllowed(sessionId, `${WRITTEN}@c.us`, { untilSettled: true });

    await expect(service.assertSendAllowed(sessionId, OTHER_STRANGER)).resolves.toBeDefined();
  });

  describe('the count of the day', () => {
    it('reads the chats started today in the same few statements, however many are written in two spellings', async () => {
      const started = async (chats: number): Promise<number> => {
        await messages.clear();
        await messages.insert(
          Array.from({ length: chats }, (_, i) => ({
            id: randomUUID(),
            sessionId,
            chatId: `55119${String(i).padStart(8, '0')}@c.us`,
            from: 'a',
            to: 'b',
            type: 'text',
            direction: MessageDirection.OUTGOING,
            createdAt: new Date(NINE),
          })),
        );
        recorded = [];
        expect(await countToday()).toBe(chats);
        const statements = recorded.length;
        recorded = null;
        return statements;
      };

      const few = await started(3);
      expect(await started(200)).toBe(few);
      // The two pairing reads included (see storedForms).
      expect(few).toBeLessThanOrEqual(7);
    });

    it('still leaves out a chat that another form of its contact wrote to first today', async () => {
      await add(`${HELD}@c.us`, EIGHT, MessageDirection.INCOMING);
      await add(`${WRITTEN}@c.us`, NINE);
      await add(STRANGER, NINE);

      expect(await countToday()).toBe(1);
    });

    it('leaves out a chat stored under the held number whose older history is under the written spelling', async () => {
      await add(STRANGER, NINE);
      await add(`${WRITTEN}@c.us`, YESTERDAY);
      await add(`${HELD}@c.us`, NINE);

      expect(await countToday()).toBe(1);
    });

    it('counts a contact reached today under both spellings once', async () => {
      await add(`${WRITTEN}@c.us`, EIGHT);
      await add(`${HELD}@c.us`, NINE);

      expect(await countToday()).toBe(1);
    });

    it('leaves out a lid chat whose older history is under the spelling its pair does not name', async () => {
      await pair(HELD);
      await add(`${WRITTEN}@c.us`, YESTERDAY);
      await add(`${LID}@lid`, NINE);

      expect(await countToday()).toBe(0);
    });

    it('counts two chats whose ids are no plain numbers as two', async () => {
      await add('alice@c.us', EIGHT);
      await add('bob@c.us', NINE);

      expect(await countToday()).toBe(2);
    });

    it('counts a contact reached today under the lid of the held number and under the written spelling once', async () => {
      await pair(HELD);
      await add(`${LID}@lid`, EIGHT);
      await add(`${WRITTEN}@c.us`, NINE);

      expect(await countToday()).toBe(1);
    });
  });

  // An earlier version filed a send under the chat id as its caller wrote it, where a send now files it under the
  // id WhatsApp writes and hands pacing the one written as `writtenAs`.
  describe('a send whose chat an earlier version filed under the id as written', () => {
    it('leaves the cold reachout of the day for a stranger', async () => {
      await add(`${HELD}:12@s.whatsapp.net`, YESTERDAY);
      const settle = await service.assertSendAllowed(sessionId, `${HELD}@s.whatsapp.net`, {
        whilePreparing: true,
        writtenAs: `${HELD}:12@s.whatsapp.net`,
      });
      await add(`${HELD}@s.whatsapp.net`, NINE);
      settle?.(true);

      expect(await countToday()).toBe(0);
      await expect(service.assertSendAllowed(sessionId, STRANGER)).resolves.toBeDefined();
    });

    // Earlier versions could send to such an id on another number, `<n>0`, as WhatsApp answered what they asked about
    // it, and Baileys up to 0.32.1 filed even that send under the id as written: no row there shows a contact with `<n>`.
    it.each([MessageStatus.SENT, MessageStatus.FAILED])(
      'reads no history under an id with the `.0` agent suffix, from a send left %s',
      async status => {
        await add(STRANGER, NINE);
        await add(`${HELD}.0@s.whatsapp.net`, YESTERDAY);
        await messages.update({ chatId: `${HELD}.0@s.whatsapp.net` }, { status });

        await expect(
          service.assertSendAllowed(sessionId, `${HELD}@c.us`, { writtenAs: `${HELD}.0@s.whatsapp.net` }),
        ).rejects.toMatchObject(refused);
        // A group add of the number reads the same history the send does.
        await expect(service.assertReachoutAllowed(sessionId, [`${HELD}@c.us`])).rejects.toMatchObject(refused);
      },
    );

    // A row an earlier version filed under such an id today, as on the day of an upgrade, need not be the number's.
    it('counts a chat started today under an id with the `.0` agent suffix on its own', async () => {
      await add(`${HELD}.0@c.us`, NINE);
      await add(`${HELD}@c.us`, NINE);

      expect(await countToday()).toBe(2);
    });

    it('counts it though the number has older history', async () => {
      await add(`${HELD}@c.us`, YESTERDAY);
      await add(`${HELD}.0@c.us`, NINE);

      expect(await countToday()).toBe(1);
    });
  });
});
