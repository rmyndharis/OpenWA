import { captureSessionWrites, SessionWriteScope } from '../../common/utils/session-write-scope';
import {
  BadRequestException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  NotImplementedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SendPacingService, SEND_PACING_LIMITED, countsTowardSendBreaker, sentNothing } from './send-pacing.service';
import { markNeverWritten, markNothingSent, markOutcomeUnknown } from '../../common/errors/engine-not-sent.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import { EnginePageError, RecipientLookupUnansweredError } from '../../common/errors/engine-page.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';
import {
  computeSendPacingConfig,
  maxPerHourEnvError,
  minGapEnvError,
  parseMaxPerHour,
  parseMinGap,
  type SendPacingConfig,
} from './send-pacing.config';
import { getSendPacingRefusals, resetSendPacingRefusals } from '../../common/metrics/send-pacing-metrics';
import { notifySessionQuietHoursChanged } from '../../common/utils/quiet-hours';
import { MessageDirection, type Message } from './entities/message.entity';
import type { Session } from '../session/entities/session.entity';
import type { Repository } from 'typeorm';
import type { ConfigService } from '@nestjs/config';
import { MessageSendService } from './message-send.service';
import { BulkMessageService } from './bulk-message.service';
import { StatusService } from '../status/status.service';
import { CatalogService } from '../catalog/catalog.service';
import { GroupService } from '../group/group.service';

const DAY_MS = 86_400_000;

/** A session that first existed `ageDays` whole UTC days ago. */
const sessionAged = (ageDays: number): Session =>
  ({ id: 's1', createdAt: new Date(Date.now() - ageDays * DAY_MS) }) as Session;

interface Harness {
  service: SendPacingService;
  count: jest.Mock;
  findOne: jest.Mock;
  exists: jest.Mock;
  audit: { logWarn: jest.Mock; logInfo: jest.Mock };
  sessionFind: jest.Mock;
}

const build = (
  config: Partial<SendPacingConfig> = {},
  sentToday = 0,
  session: Session | null = sessionAged(0),
  chat: { hasHistory?: boolean; coldToday?: number } = {},
  projector?: unknown,
): Harness => {
  const count = jest.fn().mockResolvedValue(sentToday);
  const findOne = jest.fn().mockResolvedValue(session);
  const sessionFind = jest.fn().mockResolvedValue([]);
  // Default to a chat with history: most tests are about the overall cap, and a warm chat keeps the
  // cold rule out of their way.
  const exists = jest.fn().mockResolvedValue(chat.hasHistory ?? true);
  const createQueryBuilder = jest.fn(() => {
    const qb: Record<string, unknown> = {};
    for (const method of ['select', 'addSelect', 'where', 'andWhere', 'groupBy', 'from', 'setParameters']) {
      qb[method] = jest.fn(() => qb);
    }
    qb.getQuery = jest.fn(() => 'SELECT "chatId", MIN("createdAt") AS "firstOut" FROM "messages"');
    qb.getParameters = jest.fn(() => ({}));
    // The chats the account started today, one row each: the day's count is how many there are.
    qb.getRawMany = jest
      .fn()
      .mockResolvedValue(Array.from({ length: chat.coldToday ?? 0 }, (_, i) => ({ chatId: `cold-${i}@c.us` })));
    return qb;
  });
  const configService = {
    get: (key: string) =>
      key === 'sendPacing' ? { ...computeSendPacingConfig({}), enabled: true, ...config } : undefined,
  } as unknown as ConfigService;
  const audit = { logWarn: jest.fn().mockResolvedValue(null), logInfo: jest.fn().mockResolvedValue(null) };
  // No stored pairing of chat spellings.
  const manager = {
    createQueryBuilder,
    getRepository: () => ({
      find: jest.fn().mockResolvedValue([]),
      existsBy: jest.fn().mockResolvedValue(false),
      upsert: jest.fn(),
    }),
  };
  const service = new SendPacingService(
    { count, exists, createQueryBuilder, manager } as unknown as Repository<Message>,
    { findOne, find: sessionFind } as unknown as Repository<Session>,
    configService,
    audit as unknown as ConstructorParameters<typeof SendPacingService>[3],
    undefined,
    projector as ConstructorParameters<typeof SendPacingService>[5],
  );
  return { service, count, findOne, audit, exists, sessionFind };
};

/** The (action, context) pair of one audit call, typed so assertions do not fall back to `any`. */
const auditCall = (mock: jest.Mock, index = 0): [string, { sessionId?: string; metadata?: Record<string, unknown> }] =>
  mock.mock.calls[index] as [string, { sessionId?: string; metadata?: Record<string, unknown> }];

/** Assert the throw is the pacing 429 and hand back its body for further checks. */
const expectPacingRefusal = async (promise: Promise<unknown>): Promise<Record<string, unknown>> => {
  await expect(promise).rejects.toBeInstanceOf(HttpException);
  const error = await promise.then(
    () => null,
    (e: HttpException) => e,
  );
  expect(error?.getStatus()).toBe(429);
  return error?.getResponse() as Record<string, unknown>;
};

describe('SendPacingService', () => {
  beforeEach(() => resetSendPacingRefusals());

  it('settles an admission only once', async () => {
    const { service } = build({ warmupSchedule: [1] });
    const settle = await service.assertSendAllowed('s1', 'first@c.us', { whilePreparing: true });
    settle?.(true);
    settle?.();

    await expectPacingRefusal(service.assertSendAllowed('s1', 'second@c.us'));
  });

  describe('when disabled', () => {
    // The disabled path must cost nothing and change nothing — a deployment that has not opted in
    // has to behave exactly as it did before this feature existed, including doing no DB work.
    it('allows the send without touching the database', async () => {
      const { service, count, findOne } = build({ enabled: false }, 999_999);

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();

      expect(count).not.toHaveBeenCalled();
      expect(findOne).not.toHaveBeenCalled();
    });

    it('ignores failures, so enabling it later does not start with a pre-tripped breaker', async () => {
      const { service } = build({ enabled: false });
      for (let i = 0; i < 50; i++) service.recordSendFailure('s1');

      const enabled = build({ breakerThreshold: 1 });
      await expect(enabled.service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });
  });

  describe('the warm-up daily cap', () => {
    it('allows a send while the session is under its allowance', async () => {
      const { service } = build({ warmupSchedule: [10] }, 9);

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });

    // The boundary is the whole point of a cap: at exactly the allowance the budget is spent.
    it('refuses the send that would exceed the allowance', async () => {
      const { service } = build({ warmupSchedule: [10] }, 10);

      const body = await expectPacingRefusal(service.assertSendAllowed('s1'));

      expect(body.reason).toBe('daily_cap');
      expect(body.code).toBe(SEND_PACING_LIMITED);
      expect(body.message).toContain('10');
    });

    // The ramp is the anti-ban mechanism: a day-old account must not get a mature account's budget.
    it('grows the allowance with the session age', async () => {
      const young = build({ warmupSchedule: [10, 100] }, 20, sessionAged(0));
      await expectPacingRefusal(young.service.assertSendAllowed('s1'));

      const older = build({ warmupSchedule: [10, 100] }, 20, sessionAged(1));
      await expect(older.service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });

    // Beyond the schedule the last rung applies forever, rather than falling off the end into
    // undefined (which would compare as NaN and let everything through).
    it('saturates at the final rung for a session older than the schedule', async () => {
      const { service } = build({ warmupSchedule: [10, 100] }, 99, sessionAged(365));

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });

    it("counts only this session's outgoing messages since the start of the UTC day", async () => {
      const { service, count } = build({ warmupSchedule: [10] }, 0);

      await service.assertSendAllowed('s1');

      const [[options]] = count.mock.calls as [[{ where: Record<string, unknown> }]];
      const where = options.where;
      expect(where.sessionId).toBe('s1');
      expect(where.direction).toBe(MessageDirection.OUTGOING);
      expect(where.createdAt).toBeDefined();
    });

    // A send for a session with no row is about to fail for a better reason than pacing; the
    // governor must not be the thing that reports it.
    it('stays out of the way when the session row is missing', async () => {
      const { service, count } = build({ warmupSchedule: [1] }, 99, null);

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      expect(count).not.toHaveBeenCalled();
    });

    it('tells the caller how long the refusal lasts', async () => {
      const { service } = build({ warmupSchedule: [1] }, 5);

      const body = await expectPacingRefusal(service.assertSendAllowed('s1'));

      // Until the next UTC midnight — never zero, or a client would retry immediately in a loop.
      expect(body.retryAfterSeconds).toBeGreaterThan(0);
      expect(body.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    });
  });

  describe('a session whose row is gone', () => {
    it('drops its breaker, admission hold and group tally when the projector forgets it, and no other, session', async () => {
      let forget!: (sessionId: string) => void;
      const projector = {
        recoveryQueue: () => undefined,
        onForgetSession: (listener: (sessionId: string) => void) => {
          forget = listener;
        },
      };
      const { service } = build({ breakerThreshold: 1, warmupSchedule: [1000] }, 0, sessionAged(0), {}, projector);
      const kept = service as unknown as {
        holds: Map<string, unknown>;
        groupReachoutTally: Map<string, unknown>;
      };
      for (const id of ['s1', 's2']) {
        service.recordSendFailure(id);
        kept.holds.set(id, { dayStartMs: 0, admissions: [] });
        kept.groupReachoutTally.set(id, { dayStartMs: 0, count: 1 });
      }
      await expectPacingRefusal(service.assertSendAllowed('s1'));

      forget('s1');

      expect([...kept.holds.keys()]).toEqual(['s2']);
      expect([...kept.groupReachoutTally.keys()]).toEqual(['s2']);
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      await expectPacingRefusal(service.assertSendAllowed('s2'));
    });
  });

  describe('quiet hours', () => {
    const night = { startHour: 22, endHour: 7, timeZone: 'UTC' };
    const at = (iso: string) => jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate'] });
    afterEach(() => jest.useRealTimers());

    it('refuses every send inside the window, before any cap query, until it ends', async () => {
      at('2026-03-10T23:00:00Z');
      const { service, count, audit } = build({ quietHours: night });

      const body = await expectPacingRefusal(service.assertSendAllowed('s1', 'a@c.us'));

      expect(body.reason).toBe('quiet_hours');
      expect(body.code).toBe(SEND_PACING_LIMITED);
      expect(body.retryAfterSeconds).toBe(8 * 3600);
      expect(body.message).toContain('quiet hours');
      expect(getSendPacingRefusals().get('quiet_hours')).toBe(1);
      expect(auditCall(audit.logWarn)[1].metadata?.rule).toBe('quiet_hours');
      expect(count).not.toHaveBeenCalled();
    });

    it('lets the send through outside the window', async () => {
      at('2026-03-10T12:00:00Z');
      const { service } = build({ quietHours: night });

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });

    // Its own opt-in: an operator can keep nights quiet without turning on the daily caps.
    it('applies with the caps off, and leaves them off', async () => {
      at('2026-03-10T23:00:00Z');
      const { service, count } = build({ enabled: false, quietHours: night });
      await expectPacingRefusal(service.assertSendAllowed('s1'));

      at('2026-03-10T12:00:00Z');
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      expect(count).not.toHaveBeenCalled();
    });

    it('holds a group create or participant add too, with the caps on or off', async () => {
      at('2026-03-10T23:00:00Z');
      for (const enabled of [true, false]) {
        const { service, count } = build({ enabled, quietHours: night });
        const body = await expectPacingRefusal(service.assertReachoutAllowed('s1', ['a@c.us']));
        expect(body.reason).toBe('quiet_hours');
        expect(count).not.toHaveBeenCalled();
      }
    });

    it("follows the session's own window over the environment's", async () => {
      at('2026-03-10T12:00:00Z');
      const { service, findOne } = build({ enabled: false, quietHours: night });
      notifySessionQuietHoursChanged('s1', { quietHours: { start: 11, end: 13 } });

      const body = await expectPacingRefusal(service.assertSendAllowed('s1'));
      expect(body.retryAfterSeconds).toBe(3600);
      // From memory: a send reads no row to learn it.
      expect(findOne).not.toHaveBeenCalled();
    });

    it("reads a session window with no zone in the environment's zone", async () => {
      // 09:00 UTC is 12:00 in Riyadh.
      at('2026-03-10T09:00:00Z');
      const { service } = build({ enabled: false, quietHoursTimeZone: 'Asia/Riyadh' });
      notifySessionQuietHoursChanged('s1', { quietHours: { start: 11, end: 13 } });

      await expectPacingRefusal(service.assertSendAllowed('s1'));
    });

    it('lets a session opt out of the environment window with false, and back in with null', async () => {
      at('2026-03-10T23:00:00Z');
      const { service } = build({ enabled: false, quietHours: night });
      notifySessionQuietHoursChanged('s1', { quietHours: false });
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();

      notifySessionQuietHoursChanged('s1', {});
      await expectPacingRefusal(service.assertSendAllowed('s1'));
    });

    it('loads every stored setting on reload, keeping a change notified while it ran', async () => {
      at('2026-03-10T12:00:00Z');
      const { service, sessionFind } = build({ enabled: false });
      let answer!: (rows: unknown[]) => void;
      sessionFind.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));

      const reload = service.reloadQuietHoursIndex();
      // PATCH /config lands while the reload's read is in flight; the stale row must not undo it.
      notifySessionQuietHoursChanged('s2', { quietHours: false });
      answer([
        { id: 's1', config: { quietHours: { start: 11, end: 13 } } },
        { id: 's2', config: { quietHours: { start: 11, end: 13 } } },
        { id: 's3', config: {} },
      ]);
      await reload;

      await expectPacingRefusal(service.assertSendAllowed('s1'));
      await expect(service.assertSendAllowed('s2')).resolves.toBeUndefined();
      await expect(service.assertSendAllowed('s3')).resolves.toBeUndefined();
    });

    it('applies stored settings before boot finishes, then reloads on the interval', async () => {
      jest.useFakeTimers({ now: new Date('2026-03-10T12:00:00Z') });
      const { service, sessionFind } = build({ enabled: false });
      sessionFind.mockResolvedValue([{ id: 's1', config: { quietHours: { start: 11, end: 13 } } }]);

      await service.onApplicationBootstrap();

      await expectPacingRefusal(service.assertSendAllowed('s1'));
      expect(sessionFind).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(sessionFind).toHaveBeenCalledTimes(2);
      service.onModuleDestroy();
      jest.useRealTimers();
    });

    it('still boots when the first load fails', async () => {
      const { service, sessionFind } = build({ enabled: false });
      sessionFind.mockRejectedValue(new Error('db down'));

      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
      service.onModuleDestroy();
    });

    it('forgets the setting of a session whose row is gone', async () => {
      at('2026-03-10T12:00:00Z');
      let forget!: (sessionId: string) => void;
      const projector = { onForgetSession: (fn: (sessionId: string) => void) => (forget = fn) };
      const { service } = build({ enabled: false }, 0, sessionAged(0), {}, projector);
      notifySessionQuietHoursChanged('s1', { quietHours: { start: 11, end: 13 } });

      forget('s1');
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });
  });

  describe('the minimum gap', () => {
    const START = 1_700_000_000_000;
    const at = (ms: number) => jest.setSystemTime(START + ms);
    beforeEach(() => jest.useFakeTimers({ now: START, doNotFake: ['nextTick', 'setImmediate'] }));
    afterEach(() => jest.useRealTimers());

    type Service = ReturnType<typeof build>['service'];
    /** A send that passes and reaches the engine at once. */
    const send = async (service: Service, sessionId = 's1', chatId?: string): Promise<void> => {
      await service.assertSendAllowed(sessionId, chatId);
      await service.handOver(sessionId, () => Promise.resolve());
    };

    it('refuses a send that follows another inside the gap, and says how long is left', async () => {
      const { service, count, audit } = build({ enabled: false, minGapMs: 5_000 });
      await send(service, 's1', 'a@c.us');

      at(2_000);
      const body = await expectPacingRefusal(service.assertSendAllowed('s1', 'b@c.us'));

      expect(body.reason).toBe('min_gap');
      expect(body.code).toBe(SEND_PACING_LIMITED);
      expect(body.retryAfterSeconds).toBe(3);
      expect(getSendPacingRefusals().get('min_gap')).toBe(1);
      expect(auditCall(audit.logWarn)[1].metadata?.rule).toBe('min_gap');
      // Fail-fast and its own opt-in: the caps stay off, so a refusal reads no row.
      expect(count).not.toHaveBeenCalled();
      // Another session has its own gap.
      await send(service, 's2');

      at(5_000);
      await send(service, 's1', 'c@c.us');
    });

    it('does nothing when no gap is set', async () => {
      const { service } = build({ enabled: false, minGapMs: null });
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      expect(service.minGapWaitMs('s1')).toBe(0);
    });

    it('counts from the hand-over, and lets no other send past one on its way there', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      await service.assertSendAllowed('s1', 'a@c.us');

      // The first send is in its typing pause, longer than the gap has been running.
      at(4_900);
      expect((await expectPacingRefusal(service.assertSendAllowed('s1', 'b@c.us'))).retryAfterSeconds).toBe(5);
      await service.handOver('s1', () => Promise.resolve());

      at(9_000);
      expect((await expectPacingRefusal(service.assertSendAllowed('s1', 'b@c.us'))).retryAfterSeconds).toBe(1);
      at(9_900);
      await send(service, 's1', 'b@c.us');
    });

    it('stops waiting for a send that never reaches the engine', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      const giveUp = await service.assertSendAllowed('s1');
      at(5 * 60_000 - 1);
      await expectPacingRefusal(service.assertSendAllowed('s1'));
      at(5 * 60_000);
      await service.assertSendAllowed('s1');
      // Given up this late, it lets none past the one that is on its way now.
      giveUp?.();
      await expectPacingRefusal(service.assertSendAllowed('s1'));
    });

    it('keeps a send on its way in sight when one from before the others is given up last', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      const first = await service.assertSendAllowed('s1');
      at(5 * 60_000);
      (await service.assertSendAllowed('s1'))?.();
      await service.assertSendAllowed('s1');
      first?.();
      await expectPacingRefusal(service.assertSendAllowed('s1'));
    });

    it.each([false, true])('leaves the gap as it was when nothing goes out (caps on: %p)', async enabled => {
      const { service } = build({ enabled, minGapMs: 5_000 });
      const gaps = (service as unknown as { gaps: Map<string, unknown> }).gaps;

      // Given up before the engine is asked: a plugin's veto, a body without media, a stopped session.
      (await service.assertSendAllowed('s1', 'a@c.us', { whilePreparing: true }))?.();
      expect(gaps.size).toBe(0);
      await send(service, 's1', 'a@c.us');

      // The gap of the send before still counts after another was given up or was not sent.
      at(5_000);
      (await service.assertSendAllowed('s1', 'a@c.us', { whilePreparing: true }))?.();
      for (const refused of [
        markNothingSent(new HttpException('no media', 400)),
        markNeverWritten(new Error('forbidden')), // a group the account has left
      ]) {
        await service.assertSendAllowed('s1', 'a@c.us');
        await expect(service.handOver('s1', () => Promise.reject(refused))).rejects.toBe(refused);
        expect(service.minGapWaitMs('s1')).toBe(0);
      }

      // One that may have gone out counts.
      await service.assertSendAllowed('s1', 'a@c.us');
      await expect(service.handOver('s1', () => Promise.reject(new Error('timeout')))).rejects.toThrow('timeout');
      expect(service.minGapWaitMs('s1')).toBe(5_000);
    });

    it('keeps the gap of a later send when an earlier one turns out not to be sent', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      await service.assertSendAllowed('s1');
      let fail!: (error: Error) => void;
      const slow = service.handOver('s1', () => new Promise<void>((_, reject) => (fail = reject)));
      at(5_000);
      await send(service);

      fail(markNothingSent(new Error('upload refused')));
      await expect(slow).rejects.toThrow('upload refused');
      expect(service.minGapWaitMs('s1')).toBe(5_000);
    });

    it('is judged after the breaker and leaves the gap to the send no other rule refuses', async () => {
      const { service } = build({ minGapMs: 5_000, breakerThreshold: 1, warmupSchedule: [1000] });
      await send(service, 's1', 'a@c.us');
      service.recordSendFailure('s1');
      for (let i = 0; i < 3; i++) {
        expect((await expectPacingRefusal(service.assertSendAllowed('s1', 'a@c.us'))).reason).toBe('breaker_open');
      }

      const capped = build({ minGapMs: 5_000, warmupSchedule: [10] }, 10);
      for (let i = 0; i < 3; i++) {
        expect((await expectPacingRefusal(capped.service.assertSendAllowed('s1', 'a@c.us'))).reason).toBe('daily_cap');
      }
    });

    it('lets one of the sends that arrive together through while the caps are read', async () => {
      const { service } = build({ minGapMs: 5_000, warmupSchedule: [1000] });
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => service.assertSendAllowed('s1', 'a@c.us')),
      );
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    });

    it('does not judge a send twice when its count crosses midnight UTC', async () => {
      const { service, count } = build({ minGapMs: 5_000, warmupSchedule: [1000] });
      count.mockImplementationOnce(() => {
        jest.setSystemTime(Date.now() + 24 * 60 * 60_000);
        return Promise.resolve(0);
      });
      await send(service, 's1', 'a@c.us');
      expect(count).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])('neither holds up an edit nor counts it (caps on: %p)', async enabled => {
      const { service } = build({ enabled, minGapMs: 5_000 });
      await send(service, 's1', 'a@c.us');
      at(1_000);
      await expect(service.assertSendAllowed('s1', 'a@c.us', { hold: false })).resolves.toBeUndefined();
      expect(service.minGapWaitMs('s1')).toBe(4_000);
    });

    const batchItem = async (service: Service, pause?: { batchId: string; jitterMs: number }) => {
      await service.assertSendAllowed('s1');
      await service.handOver('s1', () => Promise.resolve(), 'batch', pause);
    };

    it('gives a send that was refused its turn between the items of a batch', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      await batchItem(service);
      expect(service.batchWaitMs('s1')).toBe(5_000);

      at(2_500);
      expect((await expectPacingRefusal(service.assertSendAllowed('s1'))).retryAfterSeconds).toBe(3);
      // The caller is back within three seconds and a little more, so the batch leaves it the turn.
      at(5_000);
      expect(service.batchWaitMs('s1')).toBe(2_000);
      at(5_600);
      await send(service);

      // The next turn is the batch's, although another send was refused.
      at(6_000);
      await expectPacingRefusal(service.assertSendAllowed('s1'));
      at(10_600);
      expect(service.batchWaitMs('s1')).toBe(0);
      await batchItem(service);

      // One that does not come back holds the batch up no longer than that, and the gap that counts is the current one.
      at(11_000);
      await expectPacingRefusal(service.assertSendAllowed('s1'));
      expect(service.batchWaitMs('s1')).toBe(6_600);
      notifySessionQuietHoursChanged('s1', { minGapMs: 1_000 });
      expect(service.batchWaitMs('s1')).toBe(2_600);
      notifySessionQuietHoursChanged('s1', { minGapMs: 0 });
      expect(service.batchWaitMs('s1')).toBe(0);
    });

    it('lengthens the gap by the random part of the pause after an item of a batch, and after no other send', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      await batchItem(service, { batchId: 'b1', jitterMs: 1_200 });
      expect(service.batchWaitMs('s1', 'b1')).toBe(6_200);
      // Beside the turn left to a refused send, which must not eat into it.
      await expectPacingRefusal(service.assertSendAllowed('s1'));
      expect(service.batchWaitMs('s1', 'b1')).toBe(8_200);

      // A single send waits for the gap alone, and the batch does not fall behind a stream of them.
      at(5_000);
      await send(service);
      expect(service.batchWaitMs('s1', 'b1')).toBe(5_000);
    });

    it('lets another batch of the session go before the one that sent last', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      for (const [batchId, other] of [
        ['b1', 'b2'],
        ['b2', 'b1'],
      ]) {
        await batchItem(service, { batchId, jitterMs: 1_200 });
        expect([service.batchWaitMs('s1', batchId), service.batchWaitMs('s1', other)]).toEqual([6_200, 5_600]);
        at(Date.now() - START + 5_600);
      }
    });

    it('leaves no turn to a batch that found the turn taken', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      await batchItem(service);
      await expectPacingRefusal(service.assertSendAllowed('s1', undefined, { waits: true }));
      expect(service.batchWaitMs('s1')).toBe(5_000);
    });

    it('adds no wait for the random part of a pause when no gap is set', async () => {
      const { service } = build({ enabled: false, minGapMs: null });
      await batchItem(service, { batchId: 'b1', jitterMs: 1_200 });
      expect(service.batchWaitMs('s1', 'b1')).toBe(0);
    });

    it('keeps a turn once for a refused send, however short the gap is', async () => {
      const { service } = build({ enabled: false, minGapMs: 500 });
      await batchItem(service);
      await expectPacingRefusal(service.assertSendAllowed('s1'));
      at(500);
      await send(service);
      at(1_000);
      await batchItem(service);
      // Nobody was refused since.
      expect(service.batchWaitMs('s1')).toBe(500);
    });

    it('applies a gap that is set later to the send after the last one', async () => {
      const { service } = build({ enabled: false, minGapMs: null });
      await send(service);
      at(1_000);
      notifySessionQuietHoursChanged('s1', { minGapMs: 5_000 });
      expect((await expectPacingRefusal(service.assertSendAllowed('s1'))).retryAfterSeconds).toBe(4);
    });

    it('counts an album as one send, which keeps the others out until its last photo', async () => {
      const { service } = build({ enabled: false, minGapMs: 5_000 });
      await service.assertSendAllowed('s1', 'a@c.us');
      await service.assertSendAllowed('s1', 'a@c.us', { sameSend: true });
      await service.assertSendAllowed('s1', 'a@c.us', { sameSend: true });
      const tooLate = new HttpException('the third photo is no image', 400);
      const album = service.handOver(
        's1',
        async () => {
          for (const photo of [1, 2, 3]) {
            // Four minutes each: longer than the gap, and all three longer than one send may stay on its way.
            at(photo * 240_000 - 1);
            await expectPacingRefusal(service.assertSendAllowed('s1', 'b@c.us'));
            at(photo * 240_000);
            service.noteAlbumPhoto('s1');
          }
          throw tooLate;
        },
        'album',
      );
      // Its header and photos went out, whatever the last failure proves.
      await expect(album).rejects.toBe(tooLate);
      expect(service.minGapWaitMs('s1')).toBe(5_000);
      at(3 * 240_000 + 5_000);
      await send(service);
    });

    it("follows the session's own gap, which 0 or false turns off", async () => {
      const { service } = build({ enabled: false, minGapMs: 10_000 });
      for (const none of [0, false]) {
        notifySessionQuietHoursChanged('s1', { minGapMs: none });
        await send(service);
        await send(service);
      }

      notifySessionQuietHoursChanged('s1', { minGapMs: 2_000 });
      expect(service.minGapWaitMs('s1')).toBe(2_000);

      // Cleared, or a value written around the validator: the environment's again.
      for (const config of [{}, { minGapMs: null }, { minGapMs: '2000' }, { minGapMs: 1.5 }, { minGapMs: -1 }]) {
        notifySessionQuietHoursChanged('s1', config);
        expect(service.minGapMs('s1')).toBe(10_000);
      }
    });

    it('reads the stored gaps at boot and again, without undoing a change made while they are read', async () => {
      const { service, sessionFind } = build({ enabled: false, minGapMs: null });
      sessionFind.mockResolvedValueOnce([
        { id: 's1', config: { minGapMs: 600_000 } },
        { id: 's2', config: { minGapMs: 3_000 } },
      ]);
      await service.reloadQuietHoursIndex();
      expect([service.minGapMs('s1'), service.minGapMs('s2')]).toEqual([600_000, 3_000]);

      sessionFind.mockImplementationOnce(() => {
        notifySessionQuietHoursChanged('s1', { minGapMs: 0 });
        return Promise.resolve([
          { id: 's1', config: { minGapMs: 600_000 } },
          { id: 's2', config: {} },
        ]);
      });
      await service.reloadQuietHoursIndex();
      expect([service.minGapMs('s1'), service.minGapMs('s2')]).toEqual([0, 0]);
    });

    it('holds up no send when the clock steps back', async () => {
      const { service } = build({ enabled: false, minGapMs: 3_000 });
      await send(service);
      at(-60 * 60_000);
      await send(service);
      expect(service.minGapWaitMs('s1')).toBe(3_000);

      // Nor behind a send that never reached the engine.
      at(-50 * 60_000);
      await service.assertSendAllowed('s1');
      at(-2 * 60 * 60_000);
      await send(service);
    });

    it('forgets the gap of a session whose row is gone', async () => {
      let forget!: (sessionId: string) => void;
      const projector = { onForgetSession: (fn: (sessionId: string) => void) => (forget = fn) };
      const { service } = build({ enabled: false, minGapMs: null }, 0, sessionAged(0), {}, projector);
      notifySessionQuietHoursChanged('s1', { minGapMs: 5_000 });
      await send(service);

      forget('s1');
      expect(service.minGapMs('s1')).toBe(0);
      notifySessionQuietHoursChanged('s1', { minGapMs: 5_000 });
      await send(service);
    });

    it('reads the environment gap, and refuses a value that is not a whole number of milliseconds', () => {
      expect(computeSendPacingConfig({}).minGapMs).toBeNull();
      expect(computeSendPacingConfig({ SEND_PACING_MIN_GAP_MS: ' 3000 ' }).minGapMs).toBe(3000);
      for (const none of [undefined, '', 'off', 'OFF', '0']) {
        expect(parseMinGap(none)).toBeNull();
        expect(minGapEnvError(none)).toBeNull();
      }
      expect(minGapEnvError('3600000')).toBeNull();
      for (const bad of ['soon', '3600001', '-1', '1.5', '3000-5000', 'false']) {
        expect(minGapEnvError(bad)).toMatch(/SEND_PACING_MIN_GAP_MS/);
        expect(parseMinGap(bad)).toBeNull();
      }
    });
  });

  describe('the hourly cap', () => {
    const START = 1_700_000_000_000;
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const at = (ms: number) => jest.setSystemTime(START + ms);
    beforeEach(() => jest.useFakeTimers({ now: START, doNotFake: ['nextTick', 'setImmediate'] }));
    afterEach(() => jest.useRealTimers());

    type Service = ReturnType<typeof build>['service'];
    /** A send that passes and reaches the engine at once. */
    const send = async (
      service: Service,
      by?: 'batch',
      pause?: { batchId: string; jitterMs: number },
    ): Promise<void> => {
      const settle = await service.assertSendAllowed('s1', 'a@c.us');
      settle?.(true);
      await service.handOver('s1', () => Promise.resolve(), by, pause);
    };
    const refusal = (service: Service) => expectPacingRefusal(service.assertSendAllowed('s1', 'a@c.us'));
    /** How many of several sends in a row pass. */
    const passes = async (service: Service, tries = 5): Promise<number> => {
      const results = await Promise.allSettled(
        Array.from({ length: tries }, () => service.assertSendAllowed('s1', 'a@c.us')),
      );
      return results.filter(r => r.status === 'fulfilled').length;
    };

    it('refuses a send past the cap, and lets one more through each time the oldest is an hour old', async () => {
      const { service, count, audit } = build({ enabled: false, maxPerHour: 3 });
      for (const minute of [0, 10, 20]) {
        at(minute * MINUTE);
        await send(service);
      }

      at(30 * MINUTE);
      const body = await refusal(service);

      expect(body).toMatchObject({ code: SEND_PACING_LIMITED, reason: 'hourly_cap', retryAfterSeconds: 30 * 60 });
      expect(getSendPacingRefusals().get('hourly_cap')).toBe(1);
      expect(auditCall(audit.logWarn)[1].metadata?.rule).toBe('hourly_cap');
      // Fail-fast and its own opt-in: the caps stay off, so a refusal reads no row.
      expect(count).not.toHaveBeenCalled();
      // Another session has its own hour.
      await expect(service.assertSendAllowed('s2')).resolves.toEqual(expect.any(Function));

      at(HOUR - 1);
      expect((await refusal(service)).retryAfterSeconds).toBe(1);
      at(HOUR);
      expect(await passes(service)).toBe(1);
      expect((await refusal(service)).retryAfterSeconds).toBe(10 * 60);
      // Only the last hour is kept.
      const { gaps } = service as unknown as { gaps: Map<string, { passed: number[] }> };
      expect(gaps.get('s1')?.passed).toHaveLength(3);
    });

    it('does nothing when no cap is set', async () => {
      const { service } = build({ enabled: false, maxPerHour: null });
      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      expect(await passes(service, 50)).toBe(50);
      expect(service.maxPerHour('s1')).toBe(0);
    });

    it('lets no more of the sends that arrive together through than the cap has left', async () => {
      const { service, findOne } = build({ maxPerHour: 2, warmupSchedule: [1000] });
      expect(await passes(service)).toBe(2);

      // Once it is used up, a refusal reads no row.
      findOne.mockClear();
      await refusal(service);
      expect(findOne).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'counts a send from when it is let through, until it proves not to go out (caps on: %p)',
      async on => {
        const { service } = build({ enabled: on, maxPerHour: 2, warmupSchedule: [1000] });
        const { gaps } = service as unknown as { gaps: Map<string, unknown> };
        const letThrough = () => service.assertSendAllowed('s1', 'a@c.us', { whilePreparing: true });

        // Given up before the engine is asked: a plugin's veto, a body without media, a stopped session.
        const vetoed = await letThrough();
        vetoed?.();
        expect(gaps.size).toBe(0);

        // One that may have gone out counts.
        (await letThrough())?.(true);
        await expect(service.handOver('s1', () => Promise.reject(new Error('timeout')))).rejects.toThrow('timeout');
        // One whose row was written before the engine turned it away does not.
        const turnedAway = await letThrough();
        turnedAway?.(true);
        const refused = markNothingSent(new HttpException('not connected', 409));
        await expect(service.handOver('s1', () => Promise.reject(refused))).rejects.toBe(refused);
        turnedAway?.();
        // Nor does either take the place of another when it is given up once more.
        turnedAway?.();
        vetoed?.();
        expect(await passes(service)).toBe(1);
      },
    );

    it('still counts for the day a send that frees its place in the hour once its row was written', async () => {
      const { service } = build({ maxPerHour: 1, warmupSchedule: [1] });
      const failed = await service.assertSendAllowed('s1', 'a@c.us', { whilePreparing: true });
      failed?.(true);
      failed?.();
      expect((await refusal(service)).reason).toBe('daily_cap');
    });

    it('is judged after the breaker, and counts no send another rule refuses', async () => {
      const { service } = build({ maxPerHour: 1, breakerThreshold: 1, warmupSchedule: [1000] });
      await send(service);
      service.recordSendFailure('s1');
      expect((await refusal(service)).reason).toBe('breaker_open');

      const capped = build({ maxPerHour: 1, warmupSchedule: [10] }, 10);
      for (let i = 0; i < 3; i++) expect((await refusal(capped.service)).reason).toBe('daily_cap');
    });

    it('names the rule that keeps the send back the longest when the minimum gap is not over either', async () => {
      const { service } = build({ enabled: false, minGapMs: 5 * MINUTE, maxPerHour: 2 });
      await send(service);
      at(MINUTE);
      expect(await refusal(service)).toMatchObject({ reason: 'min_gap', retryAfterSeconds: 4 * 60 });
      at(5 * MINUTE);
      await send(service);

      at(6 * MINUTE);
      expect(await refusal(service)).toMatchObject({ reason: 'hourly_cap', retryAfterSeconds: 54 * 60 });
      expect(service.batchWaitMs('s1')).toBe(54 * MINUTE);

      // The second is an hour old in a minute, and the third was sent three minutes ago.
      at(HOUR + MINUTE);
      await send(service);
      at(HOUR + 4 * MINUTE);
      expect(await refusal(service)).toMatchObject({ reason: 'min_gap', retryAfterSeconds: 2 * 60 });
      expect(service.batchWaitMs('s1')).toBe(2 * MINUTE);
    });

    it('says how long the items of a batch take, with what went out before', async () => {
      const { service } = build({ enabled: false, minGapMs: null, maxPerHour: null });
      const minutes = (items: number) => service.batchDurationMs('s1', items, 5_000) / MINUTE;
      expect(minutes(6)).toBe(0.5);
      notifySessionQuietHoursChanged('s1', { minGapMs: MINUTE });
      expect(minutes(6)).toBe(6);

      notifySessionQuietHoursChanged('s1', { maxPerHour: 2 });
      expect(minutes(2)).toBe(10 / 60);
      expect(minutes(6)).toBe(120 + 10 / 60);
      await send(service);
      at(10 * MINUTE);
      await send(service);
      // The two places are free again at 60 and at 70 minutes, and an hour later each time.
      at(20 * MINUTE);
      expect([1, 2, 3].map(minutes)).toEqual([40 + 5 / 60, 50 + 5 / 60, 100 + 5 / 60]);
      // The first item waits for the gap after the send before it.
      notifySessionQuietHoursChanged('s1', { minGapMs: 15 * MINUTE });
      expect(minutes(1)).toBe(5 + 15);
      // This far apart, the items never use the cap up.
      notifySessionQuietHoursChanged('s1', { maxPerHour: 2, minGapMs: 30 * MINUTE });
      at(3 * HOUR);
      expect(minutes(4)).toBe(120);

      // What went out before the clock stepped back holds up no item.
      notifySessionQuietHoursChanged('s1', { maxPerHour: 1 });
      at(-HOUR);
      expect(minutes(1)).toBe(5 / 60);
    });

    it.each([false, true])(
      'neither holds up an edit nor counts it, and a status post counts (caps on: %p)',
      async on => {
        const { service } = build({ enabled: on, maxPerHour: 1, warmupSchedule: [1000] });
        const edit = () => service.assertSendAllowed('s1', 'a@c.us', { hold: false });
        await expect(edit()).resolves.toBeUndefined();
        await service.assertSendAllowed('s1');
        await expect(edit()).resolves.toBeUndefined();
        expect((await expectPacingRefusal(service.assertSendAllowed('s1'))).reason).toBe('hourly_cap');
      },
    );

    it.each([false, true])('counts an album as one send (caps on: %p)', async on => {
      const { service } = build({ enabled: on, maxPerHour: 2, warmupSchedule: [1000] });
      await service.assertSendAllowed('s1', 'a@c.us');
      for (let i = 0; i < 4; i++) await service.assertSendAllowed('s1', 'a@c.us', { sameSend: true });
      expect(await passes(service)).toBe(1);
    });

    it('gives a send that was refused its turn between the items of a batch', async () => {
      const { service } = build({ enabled: false, maxPerHour: 2 });
      await send(service, 'batch');
      at(10 * MINUTE);
      await send(service, 'batch');
      expect(service.batchWaitMs('s1')).toBe(50 * MINUTE);

      at(20 * MINUTE);
      expect((await refusal(service)).retryAfterSeconds).toBe(40 * 60);
      // The caller is back when its wait is over, so the batch leaves it the turn for a moment.
      at(HOUR);
      expect(service.batchWaitMs('s1')).toBe(2_000);
      await send(service);
      // The next one is the batch's.
      expect(service.batchWaitMs('s1')).toBe(10 * MINUTE);
      at(HOUR + 10 * MINUTE);
      expect(service.batchWaitMs('s1')).toBe(0);
      await send(service, 'batch');

      // A caller that does not come back holds the batch up no longer than that.
      await refusal(service);
      at(2 * HOUR + 2_000);
      expect(service.batchWaitMs('s1')).toBe(0);
    });

    it('takes on the random part of the pause after an item of a batch, half of it for another batch', async () => {
      const { service } = build({ enabled: false, maxPerHour: 1 });
      await send(service, 'batch', { batchId: 'b1', jitterMs: 1_200 });
      expect([service.batchWaitMs('s1', 'b1'), service.batchWaitMs('s1', 'b2')]).toEqual([HOUR + 1_200, HOUR + 600]);
      expect((await refusal(service)).retryAfterSeconds).toBe(60 * 60);
    });

    it('counts what went out before the cap was changed', async () => {
      const { service } = build({ enabled: false, maxPerHour: 3 });
      for (const minute of [0, 10, 20]) {
        at(minute * MINUTE);
        await send(service);
      }
      notifySessionQuietHoursChanged('s1', { maxPerHour: 1 });
      expect((await refusal(service)).retryAfterSeconds).toBe(60 * 60);
      notifySessionQuietHoursChanged('s1', { maxPerHour: 5 });
      expect(await passes(service)).toBe(2);
    });

    it("follows the session's own cap, which 0 or false turns off", async () => {
      const { service } = build({ enabled: false, maxPerHour: 1 });
      for (const none of [0, false]) {
        notifySessionQuietHoursChanged('s1', { maxPerHour: none });
        expect(await passes(service)).toBe(5);
      }

      notifySessionQuietHoursChanged('s1', { maxPerHour: 2 });
      expect(await passes(service)).toBe(2);

      // Cleared, or a value written around the validator: the environment's again.
      for (const config of [{}, { maxPerHour: null }, { maxPerHour: '2' }, { maxPerHour: 1.5 }, { maxPerHour: -1 }]) {
        notifySessionQuietHoursChanged('s1', config);
        expect(service.maxPerHour('s1')).toBe(1);
      }
    });

    it('reads the stored caps at boot and again, without undoing a change made while they are read', async () => {
      const { service, sessionFind } = build({ enabled: false, maxPerHour: null });
      const caps = () => [service.maxPerHour('s1'), service.maxPerHour('s2')];
      sessionFind.mockResolvedValueOnce([
        { id: 's1', config: { maxPerHour: 60 } },
        { id: 's2', config: { maxPerHour: 30 } },
      ]);
      await service.reloadQuietHoursIndex();
      expect(caps()).toEqual([60, 30]);

      sessionFind.mockImplementationOnce(() => {
        notifySessionQuietHoursChanged('s1', { maxPerHour: 0 });
        return Promise.resolve([
          { id: 's1', config: { maxPerHour: 60 } },
          { id: 's2', config: {} },
        ]);
      });
      await service.reloadQuietHoursIndex();
      expect(caps()).toEqual([0, 0]);
    });

    it('starts the hour over when the clock steps back', async () => {
      const { service } = build({ enabled: false, maxPerHour: 2 });
      at(2 * HOUR);
      expect(await passes(service)).toBe(2);
      // What went out before the step counts neither now nor once the clock gets there again.
      for (const hour of [0, 1, 2]) {
        at(hour * HOUR);
        expect(await passes(service)).toBe(2);
      }
    });

    it('forgets the hour of a session whose row is gone', async () => {
      let forget!: (sessionId: string) => void;
      const projector = { onForgetSession: (fn: (sessionId: string) => void) => (forget = fn) };
      const { service } = build({ enabled: false, maxPerHour: null }, 0, sessionAged(0), {}, projector);
      notifySessionQuietHoursChanged('s1', { maxPerHour: 1 });
      await send(service);

      forget('s1');
      expect(service.maxPerHour('s1')).toBe(0);
      notifySessionQuietHoursChanged('s1', { maxPerHour: 1 });
      await send(service);
    });

    it('reads the environment cap, and refuses a value that is not a whole number of sends', () => {
      expect(computeSendPacingConfig({}).maxPerHour).toBeNull();
      expect(computeSendPacingConfig({ SEND_PACING_MAX_PER_HOUR: ' 60 ' }).maxPerHour).toBe(60);
      for (const none of [undefined, '', 'off', 'OFF', '0']) {
        expect(parseMaxPerHour(none)).toBeNull();
        expect(maxPerHourEnvError(none)).toBeNull();
      }
      expect(maxPerHourEnvError('10000')).toBeNull();
      for (const bad of ['many', '10001', '-1', '1.5', '60/h', 'false']) {
        expect(maxPerHourEnvError(bad)).toMatch(/SEND_PACING_MAX_PER_HOUR/);
        expect(parseMaxPerHour(bad)).toBeNull();
      }
    });
  });

  describe('the failure-streak breaker', () => {
    it('stays closed below the threshold', async () => {
      const { service } = build({ breakerThreshold: 3, warmupSchedule: [1000] });
      service.recordSendFailure('s1');
      service.recordSendFailure('s1');

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });

    it('opens on the threshold failure and refuses further sends', async () => {
      const { service } = build({ breakerThreshold: 3, warmupSchedule: [1000] });
      service.recordSendFailure('s1');
      service.recordSendFailure('s1');
      service.recordSendFailure('s1');

      const body = await expectPacingRefusal(service.assertSendAllowed('s1'));
      expect(body.reason).toBe('breaker_open');
      expect(body.code).toBe(SEND_PACING_LIMITED);
    });

    // A success proves WhatsApp is still serving this account, so a streak that never completed
    // must not accumulate across unrelated failures hours apart.
    it('a success resets the streak', async () => {
      const { service } = build({ breakerThreshold: 3, warmupSchedule: [1000] });
      service.recordSendFailure('s1');
      service.recordSendFailure('s1');
      service.recordSendSuccess('s1');
      service.recordSendFailure('s1');

      await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
    });

    it('closes again once the cooldown has elapsed', async () => {
      jest.useFakeTimers();
      try {
        const { service } = build({ breakerThreshold: 1, breakerCooldownMs: 60_000, warmupSchedule: [1000] });
        service.recordSendFailure('s1');
        await expectPacingRefusal(service.assertSendAllowed('s1'));

        jest.advanceTimersByTime(60_001);

        await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });

    // One session's trouble must not stop another's traffic — they are different WhatsApp accounts.
    it('is per session', async () => {
      const { service } = build({ breakerThreshold: 1, warmupSchedule: [1000] });
      service.recordSendFailure('s1');

      await expectPacingRefusal(service.assertSendAllowed('s1'));
      await expect(service.assertSendAllowed('s2')).resolves.toBeUndefined();
    });

    // The breaker is checked before the cap so an account WhatsApp is already refusing does not pay
    // for a DB count on every attempt.
    it('refuses without querying the daily count', async () => {
      const { service, count } = build({ breakerThreshold: 1, warmupSchedule: [1000] });
      service.recordSendFailure('s1');

      await expectPacingRefusal(service.assertSendAllowed('s1'));

      expect(count).not.toHaveBeenCalled();
    });
  });

  describe('metrics', () => {
    it('counts refusals by the rule that caused them', async () => {
      const capped = build({ warmupSchedule: [1] }, 5);
      await expectPacingRefusal(capped.service.assertSendAllowed('s1'));

      const tripped = build({ breakerThreshold: 1, warmupSchedule: [1000] });
      tripped.service.recordSendFailure('s1');
      await expectPacingRefusal(tripped.service.assertSendAllowed('s1'));

      expect(getSendPacingRefusals().get('daily_cap')).toBe(1);
      expect(getSendPacingRefusals().get('breaker_open')).toBe(1);
    });

    it('records nothing when sends are allowed', async () => {
      const { service } = build({ warmupSchedule: [10] }, 0);
      await service.assertSendAllowed('s1');

      expect(getSendPacingRefusals().size).toBe(0);
    });
  });
});

describe('computeSendPacingConfig', () => {
  it('is off unless explicitly enabled', () => {
    expect(computeSendPacingConfig({}).enabled).toBe(false);
    expect(computeSendPacingConfig({ SEND_PACING_ENABLED: 'TRUE' }).enabled).toBe(false);
    expect(computeSendPacingConfig({ SEND_PACING_ENABLED: 'true' }).enabled).toBe(true);
  });

  it('parses a warm-up schedule', () => {
    expect(computeSendPacingConfig({ SEND_PACING_WARMUP_SCHEDULE: '5, 10,20' }).warmupSchedule).toEqual([5, 10, 20]);
  });

  // A schedule with one bad entry falls back WHOLESALE rather than skipping the entry: a ramp with a
  // hole in it would apply a different policy than the operator wrote, and quietly sending more than
  // intended is the one outcome this feature exists to prevent.
  it.each(['5,abc,20', '5,0,20', '', '   ', '5,-1', '5,10.9,20', '1e2,20', '0x10,20'])(
    'falls back to the default schedule for %p',
    raw => {
      const parsed = computeSendPacingConfig({ SEND_PACING_WARMUP_SCHEDULE: raw }).warmupSchedule;
      expect(parsed).toEqual(computeSendPacingConfig({}).warmupSchedule);
    },
  );

  // A container env cannot carry the empty value: the blank-clearing at boot deletes it, and the
  // default schedule applies instead. `0` and `off` survive that, so they are the portable off switch.
  it.each(['', '0', 'off', ' OFF '])('disables the cold-reachout rule for %p', raw => {
    expect(computeSendPacingConfig({ SEND_PACING_COLD_DAILY_CAP: raw }).coldSchedule).toEqual([]);
  });

  it.each(['0', 'off'])('keeps the warm-up schedule on its default for %p', raw => {
    const parsed = computeSendPacingConfig({ SEND_PACING_WARMUP_SCHEDULE: raw }).warmupSchedule;
    expect(parsed).toEqual(computeSendPacingConfig({}).warmupSchedule);
  });

  it.each([
    ['SEND_PACING_BREAKER_THRESHOLD', 'breakerThreshold'],
    ['SEND_PACING_BREAKER_COOLDOWN_MS', 'breakerCooldownMs'],
  ])('falls back on a nonsensical, fractional, non-decimal, or unsafe %s', (envKey, field) => {
    const defaults = computeSendPacingConfig({});
    for (const bad of ['nonsense', '0', '-5', '1.9', '1e4', '0x100', '1e30', '9007199254740992', '   ']) {
      const cfg = computeSendPacingConfig({ [envKey]: bad });
      expect(cfg[field as 'breakerThreshold']).toBe(defaults[field as 'breakerThreshold']);
    }
  });

  it('enforces minimum and date-safe maximum bounds on SEND_PACING_BREAKER_COOLDOWN_MS', () => {
    const defaults = computeSendPacingConfig({});
    expect(computeSendPacingConfig({ SEND_PACING_BREAKER_COOLDOWN_MS: '999' }).breakerCooldownMs).toBe(
      defaults.breakerCooldownMs,
    );
    expect(computeSendPacingConfig({ SEND_PACING_BREAKER_COOLDOWN_MS: '1000' }).breakerCooldownMs).toBe(1000);
    expect(
      computeSendPacingConfig({ SEND_PACING_BREAKER_COOLDOWN_MS: String(36500 * 86_400_000 + 1) }).breakerCooldownMs,
    ).toBe(defaults.breakerCooldownMs);
  });
});

// The governor is only as good as the number of send paths that consult it. These pin the
// wiring itself rather than the policy: each is a path that reaches WhatsApp, and a refactor that
// stops calling the governor from any of them reopens a hole silently.
describe('send paths consult the governor', () => {
  const refusing = (): { batchWaitMs: () => number; assertSendAllowed: jest.Mock } => ({
    batchWaitMs: () => 0,
    assertSendAllowed: jest.fn().mockRejectedValue(new HttpException({ code: SEND_PACING_LIMITED }, 429)),
  });

  it('MessageSendService refuses before the plugin gate runs and before the engine is asked', async () => {
    const hookManager = { execute: jest.fn() };
    const engine = { sendTextMessage: jest.fn() };
    const pacing = refusing();
    const service = new MessageSendService(
      { save: jest.fn() } as never,
      { isActive: () => true } as never,
      { get: () => engine, require: () => engine } as never,
      hookManager as never,
      {} as never,
      pacing as never,
    );

    await expect(service.sendText('s1', { chatId: 'c@c.us', text: 'hi' })).rejects.toBeInstanceOf(HttpException);

    // The recipient must reach the governor too: without it the cold-reachout rule has nothing to
    // classify and silently degrades to the overall cap.
    expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', 'c@c.us', { whilePreparing: true });
    // The ordering decision, pinned: a paced-out send is never offered to plugins, so no
    // `message:sending` fires and nothing is persisted or sent.
    expect(hookManager.execute).not.toHaveBeenCalled();
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });

  it('StatusService refuses before the plugin gate runs and before the engine is asked', async () => {
    const hookManager = { execute: jest.fn() };
    const engine = { postTextStatus: jest.fn() };
    const pacing = refusing();
    const service = new StatusService(
      { require: () => engine } as never,
      hookManager as never,
      {} as never,
      {} as never,
      pacing as never,
    );

    await expect(service.postTextStatus('s1', 'hi', {})).rejects.toBeInstanceOf(HttpException);

    expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1');
    expect(hookManager.execute).not.toHaveBeenCalled();
    expect(engine.postTextStatus).not.toHaveBeenCalled();
  });

  // This path does NOT go through MessageService, which is exactly why it needs its own call —
  // sending a product is a real outbound chat message, not a catalog read.
  it('CatalogService.sendProduct refuses before the engine is asked', async () => {
    const hookManager = { execute: jest.fn() };
    const engine = { sendProduct: jest.fn() };
    const pacing = refusing();
    const service = new CatalogService({ require: () => engine } as never, pacing as never, hookManager as never);

    await expect(service.sendProduct('s1', 'c@c.us', 'p1')).rejects.toBeInstanceOf(HttpException);

    expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', 'c@c.us', { untilSettled: true });
    expect(hookManager.execute).not.toHaveBeenCalled();
    expect(engine.sendProduct).not.toHaveBeenCalled();
  });

  // Group participant adds reach WhatsApp with no moderation gate of any kind, so the governor is
  // the only thing standing between a caller and a bulk invite blast.
  it('GroupService refuses participant adds and group creation before the engine is asked', async () => {
    const engine = { addParticipants: jest.fn(), createGroup: jest.fn() };
    const pacing = {
      assertReachoutAllowed: jest.fn().mockRejectedValue(new HttpException({ code: SEND_PACING_LIMITED }, 429)),
    };
    const service = new GroupService({ require: () => engine } as never, pacing as never);

    // Addressable ids on purpose: the participant guard runs BEFORE pacing, so a placeholder like
    // `a@c.us` would 400 first and the governor would never be consulted — this test would then
    // pass for the wrong reason while asserting nothing about pacing.
    await expect(
      service.addParticipants('s1', '120363000000000001@g.us', ['628111111@c.us', '628222222@c.us']),
    ).rejects.toBeInstanceOf(HttpException);
    await expect(service.createGroup('s1', 'New', ['628111111@c.us'])).rejects.toBeInstanceOf(HttpException);

    expect(pacing.assertReachoutAllowed).toHaveBeenNthCalledWith(1, 's1', ['628111111@c.us', '628222222@c.us']);
    expect(pacing.assertReachoutAllowed).toHaveBeenNthCalledWith(2, 's1', ['628111111@c.us']);
    expect(engine.addParticipants).not.toHaveBeenCalled();
    expect(engine.createGroup).not.toHaveBeenCalled();
  });

  // Bulk keeps its own inlined copy of the moderation gate, so it is the classic place for the two
  // to drift apart. A refusal fails just the item, leaving the batch to carry on.
  it('BulkMessageService consults the governor per item, before its own gate copy', async () => {
    const hookManager = { execute: jest.fn() };
    const engine = { sendTextMessage: jest.fn() };
    const pacing = refusing();
    const batch = {
      id: 'b1',
      batchId: 'bx',
      sessionId: 's1',
      status: 'pending',
      currentIndex: 0,
      messages: [{ chatId: 'c@c.us', type: 'text', content: { text: 'hi' } }],
      options: { delayBetweenMessages: 0, randomizeDelay: false, stopOnError: false },
      progress: { total: 1, sent: 0, failed: 0, pending: 1, cancelled: 0 },
      results: [],
    };
    const service = new BulkMessageService(
      {
        findOne: jest.fn().mockResolvedValue(batch),
        save: jest.fn((b: unknown) => Promise.resolve(b)),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      } as never,
      { get: () => engine } as never,
      { saveOutgoingMessage: jest.fn() } as never,
      hookManager as never,
      pacing as never,
    );

    await (
      service as unknown as {
        processBatch: (id: string, reserved: boolean, lifetime: SessionWriteScope) => Promise<void>;
      }
    ).processBatch(
      'b1',
      false,
      captureSessionWrites((service as unknown as { batchRepository: object }).batchRepository, 's1'),
    );

    expect(pacing.assertSendAllowed).toHaveBeenCalledWith('s1', 'c@c.us', { untilSettled: true, waits: true });
    expect(hookManager.execute).not.toHaveBeenCalledWith('message:sending', expect.anything(), expect.anything());
    expect(engine.sendTextMessage).not.toHaveBeenCalled();
  });
});

// The store that serves pacing state to the API is in memory, so the audit log is the durable
// record of enforcement. It has to stay accurate without becoming a flood of its own: a session that
// hits its daily cap goes on being refused for the rest of the day.
describe('SendPacingService audit trail', () => {
  beforeEach(() => resetSendPacingRefusals());

  it('records a breaker trip without sampling — it is rare and alert-worthy', () => {
    const { service, audit } = build({ breakerThreshold: 2 });

    service.recordSendFailure('s1');
    service.recordSendFailure('s1');

    const [action, context] = auditCall(audit.logWarn);
    expect(action).toBe('send_breaker_tripped');
    expect(context.sessionId).toBe('s1');
    expect(context.metadata).toMatchObject({ consecutiveFailures: 2 });
  });

  it('records a trip once per episode, not once per subsequent failure', () => {
    const { service, audit } = build({ breakerThreshold: 1 });

    service.recordSendFailure('s1');
    service.recordSendFailure('s1');
    service.recordSendFailure('s1');

    expect(audit.logWarn).toHaveBeenCalledTimes(1);
  });

  it('records a refusal with the rule that caused it', async () => {
    const { service, audit } = build({ warmupSchedule: [1] }, 5);

    await expectPacingRefusal(service.assertSendAllowed('s1'));

    const [action, context] = auditCall(audit.logWarn);
    expect(action).toBe('send_pacing_blocked');
    expect(context.sessionId).toBe('s1');
    expect(context.metadata).toMatchObject({ rule: 'daily_cap', suppressed: 0 });
  });

  // The sampling is the load-bearing part: without it, one capped session generates an audit row per
  // rejected request for the rest of the UTC day.
  it('samples repeat refusals to one row per window, carrying the suppressed count', async () => {
    const { service, audit } = build({ warmupSchedule: [1] }, 5);

    for (let i = 0; i < 5; i++) await expectPacingRefusal(service.assertSendAllowed('s1'));

    expect(audit.logWarn).toHaveBeenCalledTimes(1);

    // Past the window the next refusal is written, and it reports the four it stood in for.
    jest.useFakeTimers();
    try {
      jest.setSystemTime(Date.now() + 61_000);
      await expectPacingRefusal(service.assertSendAllowed('s1'));
    } finally {
      jest.useRealTimers();
    }

    expect(audit.logWarn).toHaveBeenCalledTimes(2);
    expect(auditCall(audit.logWarn, 1)[1].metadata).toMatchObject({ suppressed: 4 });
  });

  // Sampling is per session: one noisy account must not hide another's enforcement from the trail.
  it('samples per session', async () => {
    const a = build({ warmupSchedule: [1] }, 5);
    await expectPacingRefusal(a.service.assertSendAllowed('s1'));
    await expectPacingRefusal(a.service.assertSendAllowed('s2'));

    expect(a.audit.logWarn).toHaveBeenCalledTimes(2);
  });
});

// Starting conversations with strangers is the behaviour WhatsApp actually punishes — its own
// reachout timelock exists for exactly this — so cold reachouts get their own, far tighter budget
// than replies do.
describe('SendPacingService cold-reachout cap', () => {
  beforeEach(() => resetSendPacingRefusals());

  const cold = (over: Partial<SendPacingConfig> = {}): Partial<SendPacingConfig> => ({
    warmupSchedule: [1000],
    coldSchedule: [3],
    ...over,
  });

  // The distinction the whole rule rests on: replying to someone who wrote to you first is not a
  // reachout, and throttling it would suppress exactly the traffic WhatsApp wants to see.
  it('does not count a chat this account already has history with', async () => {
    const { service, exists } = build(cold(), 0, sessionAged(0), { hasHistory: true, coldToday: 99 });

    await expect(service.assertSendAllowed('s1', 'known@c.us')).resolves.toBeInstanceOf(Function);

    // Probed under both user-id dialects: stored rows may carry either spelling.
    expect(exists).toHaveBeenCalledWith({
      where: [
        { sessionId: 's1', chatId: 'known@c.us' },
        { sessionId: 's1', chatId: 'known@s.whatsapp.net' },
      ],
    });
  });

  // An earlier version filed a send under the chat id as its caller wrote it, so a send naming that spelling finds
  // its history there too.
  it('looks for history under the chat id as its caller wrote it as well', async () => {
    const { service, exists } = build(cold(), 0, sessionAged(0), { hasHistory: true, coldToday: 99 });

    await expect(
      service.assertSendAllowed('s1', '628111@s.whatsapp.net', { writtenAs: '628111:12@S.WHATSAPP.NET' }),
    ).resolves.toBeInstanceOf(Function);

    expect(exists).toHaveBeenCalledWith({
      where: [
        { sessionId: 's1', chatId: '628111:12@S.WHATSAPP.NET' },
        { sessionId: 's1', chatId: '628111:12@c.us' },
      ],
    });
  });

  it("allows a cold reachout while the day's allowance remains", async () => {
    const { service } = build(cold(), 0, sessionAged(0), { hasHistory: false, coldToday: 2 });

    await expect(service.assertSendAllowed('s1', 'stranger@c.us')).resolves.toBeInstanceOf(Function);
  });

  it('refuses the cold reachout that would exceed the allowance', async () => {
    const { service } = build(cold(), 0, sessionAged(0), { hasHistory: false, coldToday: 3 });

    const body = await expectPacingRefusal(service.assertSendAllowed('s1', 'stranger@c.us'));

    expect(body.reason).toBe('cold_daily_cap');
    expect(body.code).toBe(SEND_PACING_LIMITED);
    expect(body.message).toContain('new conversation');
  });

  // The cold budget ramps with account age on the same principle as the overall one.
  it('grows the cold allowance with the session age', async () => {
    const young = build(cold({ coldSchedule: [3, 30] }), 0, sessionAged(0), { hasHistory: false, coldToday: 5 });
    await expectPacingRefusal(young.service.assertSendAllowed('s1', 'stranger@c.us'));

    const older = build(cold({ coldSchedule: [3, 30] }), 0, sessionAged(1), { hasHistory: false, coldToday: 5 });
    await expect(older.service.assertSendAllowed('s1', 'stranger@c.us')).resolves.toBeInstanceOf(Function);
  });

  // A status post addresses no one in particular, so it is not a reachout and must never consume the
  // budget meant for first contacts.
  it('does not apply to a send with no recipient, and does not probe for one', async () => {
    const { service, exists } = build(cold(), 0, sessionAged(0), { hasHistory: false, coldToday: 999 });

    await expect(service.assertSendAllowed('s1')).resolves.toBeUndefined();

    expect(exists).not.toHaveBeenCalled();
  });

  it('is disabled by an empty cold schedule, without probing the chat', async () => {
    const { service, exists } = build(cold({ coldSchedule: [] }), 0, sessionAged(0), {
      hasHistory: false,
      coldToday: 999,
    });

    await expect(service.assertSendAllowed('s1', 'stranger@c.us')).resolves.toBeInstanceOf(Function);

    expect(exists).not.toHaveBeenCalled();
  });

  // The overall cap is the cheaper check and bounds everything, so it must settle first — a session
  // over its total budget should not also pay for the cold probe.
  it('lets the overall cap refuse first, without probing the chat', async () => {
    const { service, exists } = build(cold({ warmupSchedule: [1] }), 5, sessionAged(0), { hasHistory: false });

    const body = await expectPacingRefusal(service.assertSendAllowed('s1', 'stranger@c.us'));

    expect(body.reason).toBe('daily_cap');
    expect(body.message).toContain('Daily send allowance');
    expect(exists).not.toHaveBeenCalled();
  });

  it('counts the refusal under its own rule', async () => {
    const { service, audit } = build(cold(), 0, sessionAged(0), { hasHistory: false, coldToday: 3 });

    await expectPacingRefusal(service.assertSendAllowed('s1', 'stranger@c.us'));

    expect(getSendPacingRefusals().get('cold_daily_cap')).toBe(1);
    expect(auditCall(audit.logWarn)[1].metadata).toMatchObject({ rule: 'cold_daily_cap' });
  });
});

// The breaker exists to notice that WHATSAPP is refusing this account's sends. Adapters also raise
// client-fault and engine-state errors from inside the same engine call, and counting those let a
// client sending malformed requests open the breaker on a perfectly healthy session — 429ing every
// send, including unrelated ones, for the whole cooldown.
describe('countsTowardSendBreaker', () => {
  it.each([
    ['an SSRF-blocked media URL', new SsrfBlockedError('Host resolves to 169.254.169.254')],
    ['a capability this engine lacks (501)', new EngineNotSupportedError('customLinkPreview')],
    ['a disconnected engine (503)', new ServiceUnavailableException('engine not connected')],
    ['a malformed request (400)', new BadRequestException('recipients is required')],
    ['an unknown message id (404)', new NotFoundException('message not found')],
    [
      'a send whose recipient lookup did not answer (500 RecipientLookupUnansweredError)',
      new RecipientLookupUnansweredError({ name: 'Error', message: 'No LID for user' }, new Error('No LID for user')),
    ],
    [
      'a server-side fault the engine marked as raised before anything was sent',
      markNothingSent(new InternalServerErrorException('sharp could not load')),
    ],
  ])('does not count %s', (_label, error) => {
    expect(countsTowardSendBreaker(error)).toBe(false);
  });

  it.each([
    ['a WhatsApp refusal (403 EngineRefusedError)', new EngineRefusedError('not allowed to send here')],
    ['a WhatsApp rate limit (503 EngineThrottledError)', new EngineThrottledError('WhatsApp rate-limited the send')],
    ['a raw engine error', new Error('ack error 500')],
    ['a server-side fault', new InternalServerErrorException('boom')],
    [
      'a failure WhatsApp Web threw in the page (500 EnginePageError)',
      new EnginePageError({ name: 'TypeError', message: 'x' }, new Error('page threw {}')),
    ],
  ])('counts %s', (_label, error) => {
    expect(countsTowardSendBreaker(error)).toBe(true);
  });
});

// A bulk item or product card whose engine proves nothing went out hands its admission back at once, as a keyed
// send frees its Idempotency-Key on the same proof. Held instead, it refused the next send near the cap.
describe('sentNothing', () => {
  it('reads any refusal the engine marked as raised before the send as nothing sent, a 501 included', () => {
    const refusal = (): NotImplementedException =>
      new NotImplementedException('whatsapp-web.js cannot send a poll to a channel; nothing was sent.');

    expect(sentNothing(markNothingSent(refusal()))).toBe(true);
    expect(sentNothing(refusal())).toBe(false);
  });

  // An adapter answers a client status once the write may already have left; the status alone proves nothing then.
  it.each([
    ['a not-ready 409', () => new EngineNotReadyError()],
    ['an unreachable-recipient 400', () => new RecipientUnreachableError('628111@c.us')],
    ['a 404', () => new NotFoundException('message not found')],
  ])('reads %s the engine marked as raised after the send was attempted as an unknown outcome', (_label, make) => {
    expect(sentNothing(make())).toBe(true);
    expect(sentNothing(markOutcomeUnknown(make()))).toBe(false);
  });

  it('keeps the hand-back for a refusal WhatsApp answered and for an unmarked client fault', () => {
    expect(sentNothing(new EngineRefusedError('not allowed to send here'))).toBe(true);
    expect(sentNothing(new BadRequestException('recipients is required'))).toBe(true);
  });
});

describe('SendPacingService dominated-prefix pruning', () => {
  beforeEach(() => {
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
      .setSystemTime(new Date('2026-08-03T12:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('bounds heldAdmissions in O(1) across continuous < 10s sends without premature daily-cap refusals', async () => {
    let persisted = 0;
    const messageRepository = {
      count: jest.fn(() => Promise.resolve(persisted)),
    };
    const sessionRepository = {
      findOne: jest.fn(() => Promise.resolve({ id: 's1', createdAt: new Date('2026-06-01T00:00:00.000Z') })),
    };
    const configService = {
      get: (key: string) =>
        key === 'sendPacing'
          ? {
              enabled: true,
              warmupSchedule: [500],
              coldSchedule: [],
              breakerThreshold: 5,
              breakerCooldownMs: 300_000,
            }
          : undefined,
    };
    const service = new SendPacingService(
      messageRepository as never,
      sessionRepository as never,
      configService as never,
    );
    const holds = (service as unknown as { holds: Map<string, { admissions: unknown[] }> }).holds;

    let maxAdmissions = 0;
    for (let i = 0; i < 500; i++) {
      const settle = await service.assertSendAllowed('s1', 'known@c.us', { whilePreparing: true });
      settle?.(true);
      persisted += 1;
      maxAdmissions = Math.max(maxAdmissions, holds.get('s1')?.admissions.length ?? 0);
      jest.advanceTimersByTime(3_000);
    }

    expect(persisted).toBe(500);
    // 10s window / 3s cadence holds at most 4-5 overlapping entries at any point instead of 500.
    expect(maxAdmissions).toBeLessThanOrEqual(5);
    expect(holds.get('s1')?.admissions.length ?? 0).toBeLessThanOrEqual(5);

    const refusal = await service.assertSendAllowed('s1', 'known@c.us').catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(429);
  });

  it('does not allow a late settle(false) to release an expired dominator that was already promoted', async () => {
    const messageRepository = {
      count: jest.fn(() => Promise.resolve(0)),
    };
    const sessionRepository = {
      findOne: jest.fn(() => Promise.resolve({ id: 's1', createdAt: new Date('2026-06-01T00:00:00.000Z') })),
    };
    const configService = {
      get: (key: string) =>
        key === 'sendPacing'
          ? {
              enabled: true,
              warmupSchedule: [2],
              coldSchedule: [],
              breakerThreshold: 5,
              breakerCooldownMs: 300_000,
            }
          : undefined,
    };
    const service = new SendPacingService(
      messageRepository as never,
      sessionRepository as never,
      configService as never,
    );

    // Admission #1 holds a settle handle (untilSettled: false) that expires after 10s.
    const settleFirst = await service.assertSendAllowed('s1', 'known@c.us');
    jest.advanceTimersByTime(11_000);

    // Admission #2 settles as sent; pruning promotes #1 (expired) as settled before dropping it.
    const settleSecond = await service.assertSendAllowed('s1', 'known@c.us', { whilePreparing: true });
    settleSecond?.(true);

    // Calling settleFirst(false) late must be a no-op and must not splice an unrelated hold.
    settleFirst?.(false);
    const holds = (service as unknown as { holds: Map<string, { admissions: unknown[] }> }).holds;
    expect(holds.get('s1')?.admissions.length ?? 0).toBe(1);
  });

  it('schema-qualifies messages table in raw PostgreSQL pacing queries under a custom schema', async () => {
    const clauses: string[] = [];
    interface MockQb {
      select: jest.Mock;
      addSelect: jest.Mock;
      from: jest.Mock;
      setParameters: jest.Mock;
      where: jest.Mock;
      andWhere: jest.Mock;
      groupBy: jest.Mock;
      getQuery: jest.Mock;
      getParameters: jest.Mock;
      getRawMany: jest.Mock;
    }
    const makeQb = (): MockQb => {
      const qb: MockQb = {
        select: jest.fn(),
        addSelect: jest.fn(),
        from: jest.fn(),
        setParameters: jest.fn(),
        where: jest.fn((sql: string) => {
          clauses.push(sql);
          return qb;
        }),
        andWhere: jest.fn((sql: string) => {
          clauses.push(sql);
          return qb;
        }),
        groupBy: jest.fn(),
        getQuery: jest.fn(() => 'SELECT 1'),
        getParameters: jest.fn(() => ({})),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      qb.select.mockReturnValue(qb);
      qb.addSelect.mockReturnValue(qb);
      qb.from.mockReturnValue(qb);
      qb.setParameters.mockReturnValue(qb);
      qb.groupBy.mockReturnValue(qb);
      return qb;
    };
    const messageRepository = {
      count: jest.fn().mockResolvedValue(0),
      exists: jest.fn().mockResolvedValue(false),
      createQueryBuilder: jest.fn(makeQb),
      manager: {
        connection: { options: { type: 'postgres', schema: 'tenant_data' } },
        createQueryBuilder: jest.fn(makeQb),
        getRepository: jest.fn(() => ({ find: jest.fn().mockResolvedValue([]) })),
      },
    };
    const sessionRepository = {
      findOne: jest.fn().mockResolvedValue({ id: 's1', createdAt: new Date('2026-06-01T00:00:00.000Z') }),
    };
    const configService = {
      get: (key: string) =>
        key === 'sendPacing'
          ? {
              enabled: true,
              warmupSchedule: [5],
              coldSchedule: [2],
              breakerThreshold: 5,
              breakerCooldownMs: 300_000,
            }
          : undefined,
    };
    const service = new SendPacingService(
      messageRepository as never,
      sessionRepository as never,
      configService as never,
    );

    const settle = await service.assertSendAllowed('s1', 'new-contact@c.us');
    settle?.(false);

    expect(clauses.filter(c => c.includes('"tenant_data"."messages"')).length).toBeGreaterThanOrEqual(2);
  });
});
