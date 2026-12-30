import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThanOrEqual, Raw, Repository } from 'typeorm';
import { Message, MessageDirection } from './entities/message.entity';
import { qualifyPgTable } from '../../database/pg-schema-ddl';
import { PacingChatSpelling } from './entities/pacing-chat-spelling.entity';
import { Session } from '../session/entities/session.entity';
import { phoneKey, phoneSpellings } from '../session/message-mutation-guard';
import { resolveSendPacingConfig, sessionMaxPerHour, sessionMinGap, type SendPacingConfig } from './send-pacing.config';
import {
  onSessionQuietHoursChanged,
  secondsUntilQuietHoursEnd,
  sessionQuietHours,
} from '../../common/utils/quiet-hours';
import { startGuardedInterval } from '../../common/utils/guarded-interval';
import { incrementSendPacingRefusals, type SendPacingRefusalReason } from '../../common/metrics/send-pacing-metrics';
import { createLogger } from '../../common/services/logger.service';
import { SEND_PACING_LIMITED, isPacingLimitedError } from '../../common/errors/send-pacing-limited';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { hasUnknownOutcome, provesNothingSent, wasNeverWritten } from '../../common/errors/engine-not-sent.error';
import { RecipientLookupUnansweredError } from '../../common/errors/engine-page.error';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';
import { ContactDirectory, resolveJidCandidates } from '../../engine/identity/jid-candidates';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { parseWaId, toParticipantWid } from '../../engine/identity/wa-id';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { MessageProjector } from '../session/message-projector.service';
import {
  HeldWriteError,
  type RecoveryLoss,
  type RecoveryQueue,
  type RecoveryRecord,
} from '../../common/utils/recovery-queue';

export { SEND_PACING_LIMITED, isPacingLimitedError };

/**
 * Whether a failed send says anything about the ACCOUNT's standing with WhatsApp — the only thing
 * the breaker is meant to measure.
 *
 * Adapters raise plenty of failures before (or instead of) asking WhatsApp: a blocked media URL, a
 * capability the engine does not implement, a socket that is not connected, a message id that is
 * not in the local store, a malformed request. Counting those lets a client sending bad requests
 * open the breaker on a perfectly healthy session and 429 every send for the cooldown. The rule is
 * therefore: a client-fault or engine-state HTTP status (4xx/501/503) does NOT count; a refusal
 * WhatsApp itself returned — EngineRefusedError (403) — and anything unclassified (a raw engine
 * error, a timeout, a 5xx) does. A rate limit WhatsApp answered (EngineThrottledError, a 503 on the wire)
 * counts as well: it is WhatsApp refusing this account's traffic, the signal the breaker exists to act on,
 * even though the send provably went nowhere (see sentNothing). A whatsapp-web.js send whose recipient lookup did
 * not answer (RecipientLookupUnansweredError) is a 500 that does not count: it says nothing about the account, and
 * neither does any fault the engine marked as raised before anything was sent (markNothingSent), such as a host
 * where sharp cannot load.
 */
export function countsTowardSendBreaker(error: unknown): boolean {
  if (error instanceof EngineRefusedError || error instanceof EngineThrottledError) return true;
  if (error instanceof SsrfBlockedError || error instanceof RecipientLookupUnansweredError) return false;
  if (provesNothingSent(error)) return false;
  if (error instanceof HttpException) {
    const status = error.getStatus();
    // 4xx = the caller's request was wrong; 501 = this engine cannot do it; 503 = the engine is not
    // connected (a transport fault the reconnect machinery owns, not an account signal).
    const NOT_IMPLEMENTED: number = HttpStatus.NOT_IMPLEMENTED;
    const SERVICE_UNAVAILABLE: number = HttpStatus.SERVICE_UNAVAILABLE;
    return !((status >= 400 && status < 500) || status === NOT_IMPLEMENTED || status === SERVICE_UNAVAILABLE);
  }
  return true;
}

/**
 * Whether a send that threw provably never went out, so its admission can be handed back: a client or
 * refusal status (4xx), a 501 for something the engine cannot do, a media URL the SSRF guard blocked
 * before any fetch, a WhatsApp rate limit (EngineThrottledError), turned away before it ran, or an error
 * raised before the message was handed to WhatsApp (EngineNotSentError, or any error markNothingSent
 * recorded, whatever its status: the proof a keyed send frees its Idempotency-Key on). Anything else (a
 * deadline, a dropped socket, a dead page) leaves the outcome unknown; WhatsApp may have taken the message,
 * so its admission stays held. So does an error an adapter marked as raised after it attempted the send
 * (markOutcomeUnknown), whatever its status: a not-ready 409 or an unreachable-recipient 400 then says
 * nothing about the message.
 */
export function sentNothing(error: unknown): boolean {
  if (hasUnknownOutcome(error)) return false;
  return (
    error instanceof SsrfBlockedError ||
    provesNothingSent(error) ||
    (error instanceof HttpException &&
      (error.getStatus() < 500 || error instanceof EngineNotSupportedError || error instanceof EngineThrottledError))
  );
}

/**
 * Whether a send that threw takes no place among the session's sends, as it put no message on its way: also one that
 * failed before its message was written, such as one to a group the account has left, though it keeps its admission.
 */
export function neverWentOut(error: unknown): boolean {
  return sentNothing(error) || wasNeverWritten(error);
}

/**
 * Cold reachouts `assertReachoutAllowed` set aside on the group tally for one request, and the UTC
 * day they were taken from. Hand it back to `refundGroupReachouts` if the engine call fails.
 */
export interface GroupReachoutReservation {
  coldCount: number;
  dayStartMs: number;
}

/** Nothing reserved: the feature is off, no cold schedule, or no stranger in the batch. */
const NO_RESERVATION: GroupReachoutReservation = { coldCount: 0, dayStartMs: 0 };

/** Per-session breaker state. Deliberately in memory — see the class doc. */
interface BreakerState {
  consecutiveFailures: number;
  /** Epoch ms the breaker opened, or null while it is closed. */
  openedAt: number | null;
}

/**
 * A send admitted recently, with the counts it read before it was admitted. A send's row is written by
 * the caller after the check returns (after the plugin gate), so a burst of parallel requests would
 * otherwise all read the same persisted count and all pass. Each cap is judged by the larger of the
 * persisted count and, for every held admission, the count it read plus the admissions held from it
 * on: none of those rows can be in the count it read, so nothing is counted twice. An admission stays held
 * for as long as any admission taken after it is held, since those may have read before its row landed
 * and would otherwise miss it once it stops being held. The cold cap holds its own chain the same way, over
 * the cold admissions alone: only a cold admission reads a cold count.
 */
interface Admission {
  /** Epoch ms its own term ends: a window from its admission, or from its settle. */
  until: number;
  /** An untilSettled caller still has no engine outcome to count in the persisted day. */
  unsettled: boolean;
  /** True once settle(true) has been called (cannot be handed back via settle() anymore). */
  settledSent: boolean;
  /** Epoch ms it stops being held, so only its row counts from then on; refreshed by heldAdmissions. */
  heldUntil: number;
  /** Reset at UTC rollover, then filled from the first current-day count. */
  sentToday: number | null;
  /**
   * Set for a cold send; the key is folded the way the cold count folds dialects. Cleared by heldAdmissions
   * once no cold admission's own term is running, so from then on only its row counts against the cold cap.
   */
  cold: { key: string; coldToday: number | null; writtenAs?: string } | null;
}

/** The admissions a session holds, in the order they were admitted, for one UTC day. */
interface AdmissionHold {
  dayStartMs: number;
  admissions: Admission[];
}

/**
 * How long each admitted send is held against the caps before only its row counts: from its own
 * admission, or for one taken `untilSettled`, from the moment its caller settles it. It only has to
 * outlast the gap between that moment and the row insert. A send that fails before writing a row hands
 * its admission back (see assertSendAllowed), so only one that may still have gone out is over-counted,
 * for this long after it settles, or as long as a send admitted after it is held, if that is longer.
 */
const ADMISSION_WINDOW_MS = 10_000;

/**
 * Safety bound on an admission taken `untilSettled` that its caller never settles. Far longer than an
 * engine send normally runs (a media URL fetch is bounded by MEDIA_DOWNLOAD_TIMEOUT_MS, 30 s by default),
 * so it only matters if a caller loses track of one, which then holds the caps for this long instead of
 * for the rest of the day. A send still running past it stops being held.
 */
const UNSETTLED_ADMISSION_MAX_MS = 5 * 60_000;

/**
 * Settles the admission assertSendAllowed held. Called with nothing, for a send that provably never went
 * out, it hands the admission back at once. Called with `true`, once PENDING is written or the engine returned
 * or failed with an unknown outcome, it holds the admission for ADMISSION_WINDOW_MS while the row or own-send
 * echo lands, or for as long as a send admitted after it is held, if that is longer. Called with nothing after
 * `true`, for a send that never went out after all (neverWentOut), it frees the send's place in the hour alone.
 */
export type SettleAdmission = (mayHaveSent?: boolean) => void;

/**
 * What the minimum gap and the hourly cap know of a session's sends. In memory: a restart lets the next send through
 * and starts the hour over.
 */
interface SendGap {
  /** The last hand-over to the engine, whether a bulk batch made it, which one, and the random part of its pause after it. */
  last?: { at: number; batch: boolean; batchId?: string; jitterMs?: number };
  /**
   * The send that passed and is on its way to the engine, bounded by UNSETTLED_ADMISSION_MAX_MS like an admission. It
   * keeps the others out. An album stays on its way until its last photo went out.
   */
  onItsWay?: { at: number };
  /** Whether a send was refused for the gap or the hourly cap since the last one passed. */
  refused?: boolean;
  /** When each send of the last hour was let through (epoch ms), oldest first. Kept only under an hourly cap. */
  passed?: number[];
}

const HOUR_MS = 60 * 60_000;

/**
 * How long a bulk batch leaves its turn to a send that was refused, once the next one may go: `retryAfterSeconds` is
 * rounded up to a second, and the caller needs a moment to come back.
 */
const TURN_LEFT_MS = 2_000;

/** How much of `ms` is left since `start`. None once the clock stepped back, which says nothing about the time passed. */
const leftSince = (start: { at: number } | undefined, ms: number): number => {
  const passed = start ? Date.now() - start.at : -1;
  return passed < 0 ? 0 : Math.max(0, ms - passed);
};

/** Refusals suppressed since the last audited one, per session. */
interface RefusalSample {
  count: number;
  since: number;
}

/**
 * At most one `SEND_PACING_BLOCKED` row per session per window. A session that hits its daily cap
 * goes on being refused for the rest of the day, so one row per refused send would turn enforcing
 * the limit into an audit flood of its own — the same problem, and the same answer, as the
 * websocket rate limiter's `RATE_LIMIT_EXCEEDED` sampling.
 */
const REFUSAL_AUDIT_WINDOW_MS = 60_000;
/** Bound on the sampling map, so a churn of session ids cannot grow it without limit. */
const MAX_REFUSAL_KEYS = 1000;
/** Ids per IN list in a history read: SQLite binds at most 32766 variables in a statement, PostgreSQL 65535. */
const LOOKUP_CHUNK = 500;

/** The pairings of some chat ids (see PacingChatSpelling), read from either side. */
interface Spellings {
  /** The id `written` stands for. */
  resolvedOf(written: string): string | undefined;
  /** The ids that stand for `filed`. */
  writtenFor(filed: string): string[];
}

/** How long the write of a chat spelling may go unanswered before the recovery queue, and its journal, keep it. */
export const SPELLING_WRITE_WAIT_MS = 2000;
/** Spelling writes sends run at once; the recovery queue takes the rest. */
const MAX_SPELLING_WRITES = 2;
/** How long a retried spelling write waits for a lock on PostgreSQL before its record waits again. */
const SPELLING_RETRY_LOCK_WAIT_MS = 1000;
/**
 * PostgreSQL codes of a write a lock held past its bound, as a restore of the database holds the spellings. Not a
 * statement canceled on its time limit (57014), which the queue holds while a restore runs, as it does when the time
 * limit is shorter than this lock wait, and otherwise gives up once it has gone on for longer than it keeps a record.
 */
const HELD_WRITE_CODES = new Set(['55P03']);

/** A chat spelling on its way to the database (see SendPacingService.saveSpelling). */
interface Spelling {
  sessionId: string;
  written: string;
  filed: string;
  since: number;
}

const isSpelling = (value: unknown): value is Spelling => {
  const spelling = value as Partial<Spelling> | null;
  return (
    typeof spelling === 'object' &&
    spelling !== null &&
    typeof spelling.sessionId === 'string' &&
    typeof spelling.written === 'string' &&
    typeof spelling.filed === 'string' &&
    typeof spelling.since === 'number'
  );
};

const spellingKey = ({ sessionId, written }: Spelling): string => `${sessionId}:${written}`;

/** A send's spelling write put off to the recovery queue while as many as sends may run are in flight. */
class SpellingWritesFull extends Error {}

/** A {@link Spelling} not stored yet; one the database refused waits in the recovery queue until it takes it. */
class SpellingRecord implements RecoveryRecord {
  readonly lane = 'spelling' as const;
  private readonly size: number;

  constructor(
    readonly spelling: Spelling,
    private readonly owner: {
      spellingWaiting(record: SpellingRecord): boolean;
      retrySpelling(record: SpellingRecord): Promise<boolean>;
      spellingGone(record: SpellingRecord, loss?: RecoveryLoss): void;
    },
  ) {
    this.size = JSON.stringify(spelling).length;
  }

  get sessionId(): string {
    return this.spelling.sessionId;
  }

  get since(): number {
    return this.spelling.since;
  }

  bytes(): number {
    return this.size;
  }

  // Small, and what it says stays true: kept until it is stored, or its lane is full.
  ageCapped(): boolean {
    return false;
  }

  waiting(): boolean {
    return this.owner.spellingWaiting(this);
  }

  retry(): Promise<boolean> {
    return this.owner.retrySpelling(this);
  }

  lost(reason: RecoveryLoss): void {
    this.owner.spellingGone(this, reason);
  }

  dropped(): void {
    this.owner.spellingGone(this);
  }
}

/**
 * Refuses outbound sends that a young or misbehaving session should not be making.
 *
 * Two rules, both aimed at the way WhatsApp actually bans automated accounts:
 *
 *  - a **warm-up daily cap**, because a new account that immediately sends at volume is the pattern
 *    that gets numbers banned. The allowance grows with the session's age.
 *  - a **failure-streak breaker**, because a run of consecutive send failures usually means WhatsApp
 *    has already started refusing this account, and continuing to push makes its standing worse.
 *
 * It is plain code called from the send paths, NOT a `message:sending` hook subscriber. That is
 * load-bearing: `runGuarded` (plugin-capability-context.ts) suppresses `message:sending` when a
 * plugin sends from inside its own handler, so a hook-based governor would be silently bypassed on
 * exactly the automated traffic it exists to pace.
 *
 * The daily count is read from the `messages` table rather than a counter of its own. That table is
 * already the durable record of every chat send — bulk included, which persists through the same
 * `saveOutgoingMessage` — and it already carries the `(sessionId, createdAt)` index the count needs.
 * So the cap survives restarts with no table and no migration. The trade is that it counts only what
 * writes a row. Two kinds of path clear this check without ever adding to it: a status post
 * (status.service.ts) and a message edit, which is gated here via applySendingGate but only UPDATEs
 * the existing row, never inserts. A bulk item the engine refuses is a third: bulk persists its row only
 * after the send succeeds, so a failed item is checked against the cap but never counted into it,
 * unlike a failed single send whose PENDING row is kept as FAILED. A session using
 * them can exceed its stated allowance. A Baileys product send (catalog.service.ts `sendProduct`)
 * writes no row itself but is counted through the OUTGOING row its own-send echo persists
 * (MessageProjector.handleOwnSendEcho) shortly after the send returns. Deliberate, and documented in
 * .env.example and docs/06 so the number an operator reads is the number they get.
 * Because the row lands only after the check returns, sends admitted in the last few seconds are
 * also held in memory (see Admission), or a parallel burst would pass against one stale count. A bulk
 * item and a product send write their row only after the engine call, which can outlast that window
 * (a media URL fetch, an upload), so they are held until they settle (see `untilSettled`).
 * The breaker, by contrast, is in memory on purpose: it describes live conditions, and a restart
 * clearing it is the correct behaviour.
 */
@Injectable()
export class SendPacingService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('SendPacingService');
  private readonly breakers = new Map<string, BreakerState>();
  /**
   * Per-session count of cold GROUP-ADD reachouts used today. Group adds (createGroup/
   * addParticipants) persist no message row, so `countColdReachoutsToday` — which reads the messages
   * table — cannot see them; without this tally each add request would get the full daily allowance
   * afresh, making the cap per-request instead of per-day. In memory like the breaker (the service
   * doc explains why); it resets by UTC day, and also on restart — which for this half of the budget
   * means a restart FORGETS what was already spent and hands out the allowance again. That errs
   * toward more reachouts, not fewer. The chat half is counted from the messages table, with the spellings
   * of a number stored beside it (see PacingChatSpelling), and survives a restart.
   */
  private readonly groupReachoutTally = new Map<string, { dayStartMs: number; count: number }>();
  private readonly holds = new Map<string, AdmissionHold>();
  private readonly refusalSamples = new Map<string, RefusalSample>();
  /**
   * The stored `config.quietHours` of every session that has one, so a send reads no row to learn it.
   * Loaded at bootstrap and reloaded every QUIET_HOURS_RELOAD_MS; create and PATCH /config update it at
   * once (onSessionQuietHoursChanged). The reload bounds how long a change made any other way (a restore,
   * a write on another node) takes to apply.
   */
  private quietHoursIndex = new Map<string, unknown>();
  /** Changes notified while a reload is in flight, laid over its result so a stale read cannot undo them. */
  private quietHoursChangedDuringReload: Map<string, unknown> | null = null;
  /** What the minimum gap and the hourly cap need, per session. Its one owning node sees all of its sends. */
  private readonly gaps = new Map<string, SendGap>();
  /** The stored `config.minGapMs` of every session that has one (0 for none), kept like quietHoursIndex. */
  private readonly minGapIndex = new Map<string, number>();
  /** The stored `config.maxPerHour` of every session that has one (0 for none), kept the same way. */
  private readonly maxPerHourIndex = new Map<string, number>();
  private stopQuietHoursReload?: () => void;
  private readonly stopListeningForQuietHours: () => void;
  /** Chat spellings not stored yet, per session by written id (see saveSpelling); the cold rule reads them too. */
  private readonly unstored = new Map<string, Map<string, SpellingRecord>>();
  /** Spelling writes sends have in flight, each holding a database connection. */
  private writesInFlight = 0;
  /** The last write of each written id still unanswered, which the next of that id waits for. */
  private readonly lastWrites = new Map<string, Promise<void>>();
  private readonly recovery?: RecoveryQueue;

  constructor(
    @InjectRepository(Message, 'data')
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @Optional()
    private readonly configService?: ConfigService,
    // @Optional so the standalone constructions in specs keep working. AuditModule is @Global, so in
    // a running gateway it is always present; absent means the console log is the only record.
    @Optional()
    private readonly auditService?: AuditService,
    // @Optional for the same reason. EngineModule is @Global, so a running gateway always has it; absent means
    // a chat is matched under its two user dialects only, never under a lid.
    @Optional()
    private readonly lidMappingStore?: LidMappingStoreService,
    // @Optional for the same reason. It holds the recovery queue; without one, a chat spelling the database refuses is
    // stored by the next send that shows it. It also knows the messages still in their hooks, which have no row yet.
    @Optional()
    private readonly messageProjector?: MessageProjector,
  ) {
    // Registered as the service is built, before the queue's first pass: what the last process kept comes back first.
    this.recovery = messageProjector?.recoveryQueue?.();
    this.recovery?.register('spelling', {
      encode: record => (record as SpellingRecord).spelling,
      decode: (_key, value) => (isSpelling(value) ? this.holdSpelling(value) : undefined),
    });
    messageProjector?.onForgetSession?.(sessionId => this.forgetSession(sessionId));
    this.stopListeningForQuietHours = onSessionQuietHoursChanged((sessionId, config) =>
      this.indexQuietHours(sessionId, config),
    );
  }

  /** Drop what this process keeps for a session whose row is gone. */
  private forgetSession(sessionId: string): void {
    this.breakers.delete(sessionId);
    this.holds.delete(sessionId);
    this.groupReachoutTally.delete(sessionId);
    this.quietHoursIndex.delete(sessionId);
    this.gaps.delete(sessionId);
    this.minGapIndex.delete(sessionId);
    this.maxPerHourIndex.delete(sessionId);
  }

  /**
   * Throw unless this session may send right now. Called at the top of every outbound send path.
   *
   * When the feature is off this does no query and no counting. Quiet hours, the minimum gap and the hourly cap are
   * judged either way, from memory (see quietHoursIndex, minGapIndex and maxPerHourIndex); with none set anywhere, they
   * refuse nothing.
   *
   * `hold: false` judges the send without holding it in the admission window, for a gated send that
   * never writes a row (an edit): holding it would charge the caps for a message that is never sent. It is
   * no new message either, so it neither waits for the minimum gap nor moves it, and the hourly cap leaves it out.
   *
   * `untilSettled` holds the admission for as long as the send runs, for a caller whose row lands only
   * after the engine call (a bulk item, a product send): the window starts when the caller settles it
   * with `true`, bounded by UNSETTLED_ADMISSION_MAX_MS if it never does. Without it the window starts
   * now, for a caller that writes its PENDING row before asking the engine.
   * `whilePreparing` has no safety expiry: its caller must settle in a finally block once the
   * PENDING write finishes or preparation fails, even when hooks take arbitrarily long.
   *
   * Returns the settle for the admission it held, or undefined when it held none. A caller whose send
   * fails before writing a row, and before WhatsApp may have taken it, calls it with nothing so that
   * send stops counting against the caps and the minimum gap at once instead of refusing the next one.
   *
   * `sameSend` is a photo after an album's first: the album is one send to the minimum gap and to the hourly cap.
   *
   * `waits` is a caller that waits for its turn, a bulk batch: another batch leaves no turn to it as to a refused send.
   *
   * `writtenAs` is the chat id as the caller wrote it, when the send files it under another: an earlier
   * version filed a send under the id as written, so the chat's history is looked for there too.
   */
  async assertSendAllowed(
    sessionId: string,
    chatId?: string,
    opts: {
      hold?: boolean;
      untilSettled?: boolean;
      whilePreparing?: boolean;
      writtenAs?: string;
      sameSend?: boolean;
      waits?: boolean;
    } = {},
  ): Promise<SettleAdmission | undefined> {
    const config = resolveSendPacingConfig(this.configService);
    // Quiet hours are their own opt-in, judged whether or not the caps are on.
    this.assertOutsideQuietHours(sessionId, config);
    // So are the minimum gap and the hourly cap.
    const isNewSend = opts.hold !== false && !opts.sameSend;
    const gapMs = isNewSend ? this.minGapMs(sessionId, config) : 0;
    const maxPerHour = isNewSend ? this.maxPerHour(sessionId, config) : 0;
    if (!config.enabled) return this.passSpacing(sessionId, gapMs, maxPerHour, opts.waits);

    this.assertBreakerClosed(sessionId, config);
    // Refused before the reads below; passed only once every other rule has let the send through.
    this.assertSpaced(sessionId, gapMs, maxPerHour, opts.waits);
    const session = await this.sessionRepository.findOne({ where: { id: sessionId } });
    // No row means the send is about to fail on its own for a better reason than pacing; let it.
    if (!session) return;

    const dayStart = startOfUtcDay(new Date());
    // Age from createdAt, NOT connectedAt: connectedAt is overwritten on every connect, so a session
    // that reconnects would look one day old forever and never leave the first rung of the ramp.
    const ageDays = Math.floor((dayStart.getTime() - startOfUtcDay(session.createdAt).getTime()) / DAY_MS);
    const allowance = this.allowanceForAge(config.warmupSchedule, ageDays);
    const dayStartParam = this.toBoundaryParam(dayStart);
    const sentToday = await this.messageRepository.count({
      where: {
        sessionId,
        direction: MessageDirection.OUTGOING,
        createdAt:
          typeof dayStartParam === 'string'
            ? Raw(alias => `${alias} >= :dayStart`, { dayStart: dayStartParam })
            : MoreThanOrEqual(dayStart),
      },
    });
    // A stale count must not reset the new day's held admissions.
    if (startOfUtcDay(new Date()).getTime() !== dayStart.getTime()) {
      return this.assertSendAllowed(sessionId, chatId, opts);
    }
    // The overall cap is the cheaper check and bounds everything, so it settles before the cold probe.
    this.assertUnderDailyCap(sessionId, dayStart, ageDays, allowance, sentToday);
    // A chat already held as a cold admission for this same day (e.g. subsequent items in a multi-photo
    // album) is the same reachout again, so skip the redundant cold-history queries while preserving its
    // cold admission term on the new hold.
    const key = chatId ? coldChatKey(chatId) : undefined;
    const heldCold =
      key && config.coldSchedule.length > 0
        ? this.heldAdmissions(sessionId, dayStart).find(
            a =>
              a.cold?.key === key &&
              a.cold.coldToday !== null &&
              (!opts.writtenAs || a.cold.writtenAs === opts.writtenAs),
          )?.cold
        : undefined;
    const cold = heldCold
      ? null
      : await this.readColdReachouts(sessionId, chatId, dayStart, ageDays, config, opts.writtenAs);
    if (startOfUtcDay(new Date()).getTime() !== dayStart.getTime()) {
      return this.assertSendAllowed(sessionId, chatId, opts);
    }

    // Judged again, and admitted, with no await from here on: a concurrent request admitted while this
    // one was reading must count, and this one must count for the next.
    this.assertUnderDailyCap(sessionId, dayStart, ageDays, allowance, sentToday);
    // A status post (no chatId) never writes a row and never has, so it is not held either.
    if (!chatId) return this.passSpacing(sessionId, gapMs, maxPerHour, opts.waits);
    // A chat already held as a cold admission is the same reachout again, not a new one.
    if (cold && !this.heldAdmissions(sessionId, dayStart).some(a => a.cold?.key === key)) {
      this.assertUnderColdCap(sessionId, dayStart, ageDays, cold);
    }
    const giveBackPass = this.passSpacing(sessionId, gapMs, maxPerHour, opts.waits);
    if (opts.hold !== false) {
      const until = opts.whilePreparing
        ? Infinity
        : Date.now() + (opts.untilSettled ? UNSETTLED_ADMISSION_MAX_MS : ADMISSION_WINDOW_MS);
      const coldAdmission = cold
        ? { key: key!, coldToday: cold.coldToday, writtenAs: opts.writtenAs }
        : heldCold
          ? { key: key!, coldToday: heldCold.coldToday, writtenAs: opts.writtenAs }
          : null;
      const admission: Admission = {
        until,
        unsettled: opts.untilSettled === true,
        settledSent: false,
        heldUntil: until,
        sentToday,
        cold: coldAdmission,
      };
      const hold = this.holds.get(sessionId);
      if (hold?.dayStartMs === dayStart.getTime()) hold.admissions.push(admission);
      else this.holds.set(sessionId, { dayStartMs: dayStart.getTime(), admissions: [admission] });
      let settled = false;
      return (mayHaveSent = false) => {
        if (!mayHaveSent) giveBackPass?.();
        if (settled || admission.settledSent) return;
        settled = true;
        admission.unsettled = false;
        if (mayHaveSent) {
          admission.settledSent = true;
          admission.until = Date.now() + ADMISSION_WINDOW_MS;
          return;
        }
        // Handed back, it holds nothing.
        admission.until = admission.heldUntil = 0;
        const admissions = this.holds.get(sessionId)?.admissions;
        const index = admissions?.indexOf(admission) ?? -1;
        if (admissions && index !== -1) {
          admissions.splice(index, 1);
          if (admissions.length === 0) this.holds.delete(sessionId);
        }
      };
    }
  }

  /** Cold chat reachouts today: the persisted count, or more when the held admissions account for more. */
  private chatReachoutsToday(sessionId: string, dayStart: Date, persisted: number): number {
    const held = this.heldAdmissions(sessionId, dayStart);
    const firstColdIndex = new Map<string, number>();
    for (let i = 0; i < held.length; i++) {
      const key = held[i].cold?.key;
      if (key !== undefined && !firstColdIndex.has(key)) firstColdIndex.set(key, i);
    }
    // Newest first, adding each chat only at its earliest held admission so a repeat admission for an
    // already-held chat cannot be added after a later chat whose coldToday already includes the first one.
    const chats = new Set<string>();
    let count = persisted;
    for (let i = held.length - 1; i >= 0; i--) {
      const cold = held[i].cold;
      if (!cold) continue;
      cold.coldToday ??= persisted;
      if (firstColdIndex.get(cold.key) === i) chats.add(cold.key);
      count = Math.max(count, cold.coldToday + chats.size);
    }
    return count;
  }

  /** This session's held admissions today, oldest first, including preparations carried across midnight. */
  private heldAdmissions(sessionId: string, dayStart: Date): Admission[] {
    const hold = this.holds.get(sessionId);
    if (!hold) return [];
    const now = Date.now();
    if (hold.dayStartMs !== dayStart.getTime()) {
      // Preparations and engine calls still running may write today; completed yesterday's sends do not.
      hold.admissions = hold.admissions.filter(a => a.until === Infinity || (a.unsettled && a.until > now));
      hold.dayStartMs = dayStart.getTime();
      for (const admission of hold.admissions) {
        admission.sentToday = null;
        if (admission.cold) admission.cold.coldToday = null;
      }
    }
    // The cold terms lapse as a whole, once no cold admission's own term is running: a warm admission read no
    // cold count, so it cannot have missed a cold row, and letting it hold them would keep a cold send that
    // wrote no row counted for as long as warm sends keep arriving. Cleared rather than skipped, so a cold
    // admission taken later cannot bring them back.
    if (!hold.admissions.some(a => a.cold && a.until > now)) for (const a of hold.admissions) a.cold = null;
    // Prune dominated prefix entries once expired, cold-cleared, and dominated by a later settled
    // admission whose persisted count already accounts for this prefix plus all intervening entries.
    const admissions = hold.admissions;
    if (
      admissions.length > 1 &&
      admissions[0].until <= now &&
      admissions[0].cold === null &&
      admissions[0].sentToday !== null
    ) {
      let maxDominator = -Infinity;
      const suffixDominator = new Array<number>(admissions.length);
      for (let j = admissions.length - 1; j >= 0; j--) {
        suffixDominator[j] = maxDominator;
        const candidate = admissions[j];
        if (!candidate.settledSent && !candidate.unsettled && candidate.until <= now) {
          candidate.settledSent = true;
        }
        if (candidate.settledSent && candidate.sentToday !== null) {
          maxDominator = Math.max(maxDominator, candidate.sentToday - j);
        }
      }
      let pruneCount = 0;
      while (pruneCount < admissions.length - 1) {
        const head = admissions[pruneCount];
        if (head.until > now || head.cold !== null || head.sentToday === null) break;
        if (suffixDominator[pruneCount] < head.sentToday - pruneCount) break;
        pruneCount++;
      }
      if (pruneCount > 0) admissions.splice(0, pruneCount);
    }
    // Newest first: an admission stays held while the next one is. Each one taken after it may have read
    // its count before this one's row landed, and its own term counts this one and each later one once, on
    // a count read before any of their rows.
    for (let i = hold.admissions.length - 1; i >= 0; i--) {
      const a = hold.admissions[i];
      a.heldUntil = Math.max(a.until, hold.admissions[i + 1]?.heldUntil ?? 0);
    }
    // heldUntil never rises from the oldest admission to the newest, so the hold lapses as a whole, once
    // its oldest admission is no longer held.
    if (hold.dayStartMs === dayStart.getTime() && (hold.admissions[0]?.heldUntil ?? 0) > now) return hold.admissions;
    this.holds.delete(sessionId);
    return [];
  }

  /**
   * Throw unless this session may reach out to these contacts at once.
   *
   * Adding someone to a group is a reachout in every sense that matters: it puts the account in
   * front of a stranger who did not ask for it, and doing it in bulk is the single most
   * ban-associated action this product can perform. So it draws on the same cold budget a first
   * message does — a batch of twenty strangers costs twenty, not one.
   *
   * Quiet hours hold it too, whether or not the caps are on: an invitation reaches a phone at night as a message does.
   *
   * It does NOT consume the overall daily message allowance: no message is sent, and spending a
   * send budget on something that sends nothing would misreport both.
   *
   * The whole batch is refused rather than trimmed. Adding some of the requested participants and
   * reporting success would leave the caller unable to tell who actually got added, and the engines
   * report per-participant outcomes for real failures already — a pacing refusal must not be
   * mistaken for one of those.
   *
   * An allowed batch is reserved on the group tally before this returns, in the same synchronous
   * step as the comparison, so concurrent requests cannot all pass against the same unspent budget.
   * The caller refunds the reservation if the engine call then throws.
   */
  async assertReachoutAllowed(sessionId: string, contactIds: string[]): Promise<GroupReachoutReservation> {
    const config = resolveSendPacingConfig(this.configService);
    this.assertOutsideQuietHours(sessionId, config);
    if (!config.enabled) return NO_RESERVATION;

    this.assertBreakerClosed(sessionId, config);
    if (config.coldSchedule.length === 0 || contactIds.length === 0) return NO_RESERVATION;

    // The same id twice in one request is one contact, and must cost one, and so must the two spellings of
    // one number (see numberKey) and a written id with the number it resolved to (see resolvedNumberOf). Each
    // contact is probed under every form it is stored under (see storedForms): a contact known under the other
    // user-id spelling, or under its lid or phone, is not a stranger.
    const named = new Map<string, string>();
    const participants = contactIds.map(toParticipantWid);
    const notes = await this.readSpellings(sessionId, participants);
    for (const id of participants) {
      const key = numberKey(this.resolvedNumberOf(notes, id));
      if (!named.has(key)) named.set(key, id);
    }
    const unique = [...named.values()];
    const { forms: formsByContact } = await this.storedForms(sessionId, unique);
    const allForms = [...new Set([...formsByContact.values()].flat())];
    const knownIds = new Set<string>();
    for (let i = 0; i < allForms.length; i += LOOKUP_CHUNK) {
      const slice = allForms.slice(i, i + LOOKUP_CHUNK);
      if (slice.length === 0) continue;
      const knownRows = await this.messageRepository
        .createQueryBuilder('m')
        .select('DISTINCT m.chatId', 'chatId')
        .where('m.sessionId = :sessionId', { sessionId })
        .andWhere('m.chatId IN (:...ids)', { ids: slice })
        .getRawMany<{ chatId: string }>();
      for (const row of knownRows) knownIds.add(row.chatId);
    }
    const coldCount = unique.filter(id => !formsByContact.get(id)!.some(v => knownIds.has(v))).length;
    if (coldCount === 0) return NO_RESERVATION;

    const session = await this.sessionRepository.findOne({ where: { id: sessionId } });
    if (!session) return NO_RESERVATION;

    const dayStart = startOfUtcDay(new Date());
    const ageDays = Math.floor((dayStart.getTime() - startOfUtcDay(session.createdAt).getTime()) / DAY_MS);
    const allowance = this.allowanceForAge(config.coldSchedule, ageDays);
    // A batch larger than a whole day's allowance cannot pass on any day of this rung, so a 429 with a
    // retry hint would send a client that honours it round the same refusal every day. Nothing is
    // reserved; the caller has to split the request.
    if (coldCount > allowance) {
      throw new BadRequestException(
        `Reaching ${coldCount} new contact(s) exceeds the daily allowance of ${allowance} new ` +
          `conversation(s) for a session ${ageDays} day(s) old; split the request into batches of at most ${allowance}`,
      );
    }
    // Both sources of the day's reachouts: cold chat messages (persisted rows, or the sends just
    // admitted when those are more) and prior group adds
    // (the in-memory tally). Group adds persist nothing, so without the tally they would not count
    // against themselves and the cap would reset every request.
    const coldChats = await this.countColdReachoutsToday(sessionId, dayStart);
    // The UTC day rolled over while counting: check again against the new day, so the batch is
    // reserved on (and judged by) the day it actually runs in.
    if (startOfUtcDay(new Date()).getTime() !== dayStart.getTime()) {
      return this.assertReachoutAllowed(sessionId, contactIds);
    }
    const groupToday = this.groupReachoutsToday(sessionId, dayStart);
    const usedToday = this.chatReachoutsToday(sessionId, dayStart, coldChats) + groupToday;
    if (usedToday + coldCount <= allowance) {
      // Reserved now, with no await between the check and the charge: a concurrent request must
      // see this batch as spent. The caller refunds it (refundGroupReachouts) if the engine call
      // throws, so a createGroup that 501s on whatsapp-web.js or an add the engine refuses does not
      // burn the day's cold allowance for participants never contacted.
      this.addGroupReachouts(sessionId, dayStart, coldCount);
      return { coldCount, dayStartMs: dayStart.getTime() };
    }

    // Refused only because of cold sends still held: the batch fits once they lapse, not at the next UTC day.
    const retryAfter =
      coldChats + groupToday + coldCount <= allowance
        ? secondsUntilLapsed(
            this.heldAdmissions(sessionId, dayStart)
              .filter(a => a.cold)
              .map(a => a.until),
          )
        : secondsUntilNextUtcDay();
    this.refuse('cold_daily_cap', sessionId, retryAfter, {
      reason:
        `Reaching ${coldCount} new contact(s) would exceed the daily allowance of ${allowance} ` +
        `new conversation(s) for a session ${ageDays} day(s) old (${usedToday} already used)`,
      allowance,
      coldToday: usedToday,
      coldCount,
    });
  }

  /**
   * Give back a reservation from assertReachoutAllowed after the engine call failed. Only the day it
   * was taken from is credited: once the tally has rolled over to a new UTC day, the old day's
   * reservation no longer counts against anything and the new day's tally is left alone.
   */
  refundGroupReachouts(sessionId: string, reservation: GroupReachoutReservation): void {
    if (reservation.coldCount <= 0) return;
    const tally = this.groupReachoutTally.get(sessionId);
    if (!tally || tally.dayStartMs !== reservation.dayStartMs) return;
    tally.count = Math.max(0, tally.count - reservation.coldCount);
  }

  /** Cold group-add reachouts charged to this session today (0 once the stored day rolls over). */
  private groupReachoutsToday(sessionId: string, dayStart: Date): number {
    const tally = this.groupReachoutTally.get(sessionId);
    return tally && tally.dayStartMs === dayStart.getTime() ? tally.count : 0;
  }

  /** Add to today's group-add tally, resetting it first when the stored entry is from an earlier day. */
  private addGroupReachouts(sessionId: string, dayStart: Date, n: number): void {
    const dayStartMs = dayStart.getTime();
    const tally = this.groupReachoutTally.get(sessionId);
    if (tally && tally.dayStartMs === dayStartMs) tally.count += n;
    else this.groupReachoutTally.set(sessionId, { dayStartMs, count: n });
  }

  /**
   * Record a send that failed. A run of these trips the breaker.
   *
   * Only called on failures that reached WhatsApp and came back refused — a validation error thrown
   * before the engine is asked says nothing about the account's standing and must not count, or a
   * client sending malformed requests could trip the breaker on a perfectly healthy session.
   */
  recordSendFailure(sessionId: string): void {
    const config = resolveSendPacingConfig(this.configService);
    if (!config.enabled) return;

    const breaker = this.breakerFor(sessionId);
    breaker.consecutiveFailures += 1;
    if (breaker.openedAt === null && breaker.consecutiveFailures >= config.breakerThreshold) {
      breaker.openedAt = Date.now();
      this.logger.warn(`Send breaker tripped after ${breaker.consecutiveFailures} consecutive failures`, {
        sessionId,
        consecutiveFailures: breaker.consecutiveFailures,
        cooldownMs: config.breakerCooldownMs,
        action: 'send_breaker_tripped',
      });
      // Never sampled: a trip is rare and is the event an operator most wants to find afterwards.
      void this.auditService?.logWarn(AuditAction.SEND_BREAKER_TRIPPED, {
        sessionId,
        metadata: { consecutiveFailures: breaker.consecutiveFailures, cooldownMs: config.breakerCooldownMs },
        errorMessage: `Send breaker tripped after ${breaker.consecutiveFailures} consecutive send failures`,
      });
    }
  }

  /** Record a send that succeeded, which ends any streak in progress. */
  recordSendSuccess(sessionId: string): void {
    const config = resolveSendPacingConfig(this.configService);
    if (!config.enabled) return;

    const breaker = this.breakers.get(sessionId);
    if (!breaker) return;
    // A success proves the account is being served, so the streak resets AND an open breaker closes.
    // Nothing else closes it early: the cooldown is what normally lets traffic back through.
    this.breakers.delete(sessionId);
  }

  /** The allowance for a session this many whole days old, saturating at the schedule's last entry. */
  private allowanceForAge(schedule: number[], ageDays: number): number {
    const index = Math.min(Math.max(ageDays, 0), schedule.length - 1);
    return schedule[index];
  }

  private breakerFor(sessionId: string): BreakerState {
    const existing = this.breakers.get(sessionId);
    if (existing) return existing;
    const created: BreakerState = { consecutiveFailures: 0, openedAt: null };
    this.breakers.set(sessionId, created);
    return created;
  }

  async onApplicationBootstrap(): Promise<void> {
    const warn = (error: unknown) =>
      this.logger.warn(
        `Reloading session quiet hours failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    // The first load is awaited, so the app does not take sends before each session's own window (or its
    // false opt-out) is known: otherwise a session with its own night window could send in the first
    // moments after a restart. A failed load is logged and the next tick retries; it never stops boot.
    await this.reloadQuietHoursIndex().catch(warn);
    this.stopQuietHoursReload = startGuardedInterval(() => this.reloadQuietHoursIndex(), QUIET_HOURS_RELOAD_MS, warn, {
      runImmediately: false,
    });
  }

  onModuleDestroy(): void {
    this.stopQuietHoursReload?.();
    this.stopListeningForQuietHours();
  }

  /**
   * Refuse while the session is inside its quiet hours: its own `config.quietHours` when it has one
   * (`false` lifts them for that session), otherwise `SEND_QUIET_HOURS`. Checked before every other rule,
   * with no query, because the answer is the same for every send until the window ends, which is what
   * `retryAfterSeconds` reports. Public so a bulk batch can be refused before it is accepted.
   */
  assertOutsideQuietHours(sessionId: string, config = resolveSendPacingConfig(this.configService)): void {
    const own = sessionQuietHours({ quietHours: this.quietHoursIndex.get(sessionId) }, config.quietHoursTimeZone);
    const window = own === undefined ? config.quietHours : own;
    if (!window) return;
    const wait = secondsUntilQuietHoursEnd(new Date(), window);
    if (wait === 0) return;
    const { startHour, endHour, timeZone } = window;
    this.refuse('quiet_hours', sessionId, wait, {
      reason: `Sends are paused during quiet hours (${startHour}:00-${endHour}:00 ${timeZone})`,
    });
  }

  /** The session's minimum gap in ms, 0 for none: its own `config.minGapMs`, otherwise `SEND_PACING_MIN_GAP_MS`. */
  minGapMs(sessionId: string, config = resolveSendPacingConfig(this.configService)): number {
    return this.minGapIndex.get(sessionId) ?? config.minGapMs ?? 0;
  }

  /** How long the session's next send has to wait for the minimum gap. */
  minGapWaitMs(sessionId: string, gapMs = this.minGapMs(sessionId)): number {
    const gap = this.gaps.get(sessionId);
    if (!gapMs || !gap) return 0;
    // The gap counts from the hand-over of the send on its way, which is still to come.
    if (leftSince(gap.onItsWay, UNSETTLED_ADMISSION_MAX_MS) > 0) return gapMs;
    return leftSince(gap.last, gapMs);
  }

  /** The most sends of the session in an hour, 0 for no cap: its own `config.maxPerHour` or the environment's. */
  maxPerHour(sessionId: string, config = resolveSendPacingConfig(this.configService)): number {
    return this.maxPerHourIndex.get(sessionId) ?? config.maxPerHour ?? 0;
  }

  /** How long the hourly cap keeps the session's next send: until the one that many sends back is an hour old. */
  private hourlyWaitMs(sessionId: string, maxPerHour: number, hourMs = HOUR_MS): number {
    const at = maxPerHour ? this.gaps.get(sessionId)?.passed?.at(-maxPerHour) : undefined;
    return leftSince(at === undefined ? undefined : { at }, hourMs);
  }

  /**
   * How long a bulk batch, which waits instead of being refused, has to wait for its next item. After an item of a batch
   * a send that was refused meanwhile goes first: a batch that took every turn would keep the replies of the session out
   * until its end.
   *
   * The random part of the pause after that item lengthens the wait: the gap or the cap swallows a shorter pause whole,
   * and the items would go out evenly spaced. Another batch than the one that sent it waits for half of it and so goes
   * first, or the one with the lower random part would take every turn. After another send a batch waits for the gap
   * alone, as it would lose every turn to a steady stream of them.
   */
  batchWaitMs(sessionId: string, batchId?: string): number {
    const gapMs = this.minGapMs(sessionId);
    const gap = this.gaps.get(sessionId);
    const turnLeftMs = gap?.last?.batch && gap.refused ? TURN_LEFT_MS : 0;
    const jitterMs = Math.floor((gap?.last?.jitterMs ?? 0) / (gap?.last?.batchId === batchId ? 1 : 2));
    return Math.max(
      this.minGapWaitMs(sessionId, gapMs && gapMs + turnLeftMs + jitterMs),
      this.hourlyWaitMs(sessionId, this.maxPerHour(sessionId), HOUR_MS + turnLeftMs + jitterMs),
    );
  }

  /**
   * How long that many items of a batch, at least `intervalMs` apart, take from now on, if the session sends nothing
   * else meanwhile: the last one goes out this long from now, and has its interval as well.
   */
  batchDurationMs(sessionId: string, items: number, intervalMs: number): number {
    const now = Date.now();
    const maxPerHour = this.maxPerHour(sessionId);
    const passed = (this.gaps.get(sessionId)?.passed ?? []).filter(earlier => earlier <= now);
    let at = now + this.batchWaitMs(sessionId);
    for (let item = 0; item < items; item++) {
      const earlier = maxPerHour ? passed.at(-maxPerHour) : undefined;
      if (earlier !== undefined) at = Math.max(at, earlier + HOUR_MS);
      passed.push(at);
      at += Math.max(intervalMs, this.minGapMs(sessionId));
    }
    return at - now;
  }

  /** Refuse a send that the session's minimum gap or hourly cap keeps back, for the longer of the two waits. */
  private assertSpaced(sessionId: string, gapMs: number, maxPerHour: number, waits = false): void {
    const gapWait = this.minGapWaitMs(sessionId, gapMs);
    const hourlyWait = this.hourlyWaitMs(sessionId, maxPerHour);
    if (gapWait === 0 && hourlyWait === 0) return;
    if (!waits) this.gaps.get(sessionId)!.refused = true;
    if (gapWait > hourlyWait) {
      this.refuse('min_gap', sessionId, Math.ceil(gapWait / 1000), {
        reason: `Sends of this session must be at least ${gapMs} ms apart`,
      });
    }
    this.refuse('hourly_cap', sessionId, Math.ceil(hourlyWait / 1000), {
      reason: `This session sends at most ${maxPerHour} message(s) an hour`,
    });
  }

  /**
   * Let the send through as the session's next one, to the minimum gap and to the hourly cap. Its settle takes that
   * back while it has not reached the engine, and frees its place in the hour also once it proved not to go out.
   */
  private passSpacing(
    sessionId: string,
    gapMs: number,
    maxPerHour: number,
    waits = false,
  ): SettleAdmission | undefined {
    this.assertSpaced(sessionId, gapMs, maxPerHour, waits);
    if (!gapMs && !maxPerHour) return undefined;
    const gap = this.gaps.get(sessionId) ?? {};
    const at = Date.now();
    const onItsWay = gapMs ? { at } : undefined;
    if (onItsWay) gap.onItsWay = onItsWay;
    if (maxPerHour) {
      // A time ahead of now is from before the clock stepped back: it would count again once the clock gets there.
      const lastHour = (gap.passed ?? []).filter(earlier => earlier <= at && at - earlier < HOUR_MS);
      gap.passed = [...lastHour, at];
    }
    gap.refused = false;
    this.gaps.set(sessionId, gap);
    let isGivenBack = false;
    return (mayHaveSent = false) => {
      if (mayHaveSent || isGivenBack) return;
      isGivenBack = true;
      const index = maxPerHour ? gap.passed!.lastIndexOf(at) : -1;
      if (index !== -1) gap.passed!.splice(index, 1);
      if (onItsWay && gap.onItsWay === onItsWay) gap.onItsWay = undefined;
      // Not the state of others, when this one was dropped before.
      if (this.gaps.get(sessionId) !== gap) return;
      if (!gap.last && !gap.onItsWay && !gap.passed?.length) this.gaps.delete(sessionId);
    };
  }

  /**
   * Run the engine call of a send that passed assertSendAllowed. The minimum gap counts from here rather than from the
   * admission: a plugin's hook and the typing pause come in between and would bring two messages closer together. A
   * failure that proves nothing went out leaves the gap counting from the send before. Noted without a gap as well, so
   * one that is set later applies to the next send.
   *
   * Whichever send is handed over ends the wait for the one on its way, so none its caller lost track of can keep the
   * session silent. A send let through before the gap was set can end that of the first one after it, once.
   */
  async handOver<T>(
    sessionId: string,
    send: () => Promise<T>,
    by?: 'batch' | 'album',
    pause?: { batchId: string; jitterMs: number },
  ): Promise<T> {
    const gap = this.gaps.get(sessionId) ?? {};
    this.gaps.set(sessionId, gap);
    const before = gap.last;
    const handOver = { at: Date.now(), batch: by === 'batch', ...pause };
    gap.last = handOver;
    const { onItsWay } = gap;
    if (by !== 'album') gap.onItsWay = undefined;
    try {
      return await send();
    } catch (error) {
      if (gap.last === handOver && neverWentOut(error)) gap.last = before;
      throw error;
    } finally {
      if (gap.onItsWay === onItsWay) gap.onItsWay = undefined;
    }
  }

  /** A photo of an album is about to go out or did. The album is one send, and the gap counts from its last photo. */
  noteAlbumPhoto(sessionId: string): void {
    const gap = this.gaps.get(sessionId);
    if (!gap?.last) return;
    gap.last = { at: Date.now(), batch: false };
    if (gap.onItsWay) gap.onItsWay.at = Date.now();
  }

  /** Keep a session's stored `config.minGapMs` and `config.maxPerHour` beside its quiet hours. */
  private indexSpacing(sessionId: string, config: unknown): void {
    for (const [index, own] of [
      [this.minGapIndex, sessionMinGap(config)],
      [this.maxPerHourIndex, sessionMaxPerHour(config)],
    ] as const) {
      if (own === null) index.delete(sessionId);
      else index.set(sessionId, own);
    }
  }

  /** Read every session's stored quiet hours and spacing into their index. One query per reload, none per send. */
  async reloadQuietHoursIndex(): Promise<void> {
    const changed = new Map<string, unknown>();
    this.quietHoursChangedDuringReload = changed;
    try {
      const rows = await this.sessionRepository.find({ select: { id: true, config: true } });
      const index = new Map<string, unknown>();
      for (const row of rows) {
        const value = (row.config as Record<string, unknown> | null)?.quietHours;
        if (value !== undefined && value !== null) index.set(row.id, value);
        // A change notified meanwhile is in place already; this row may be older.
        if (!changed.has(row.id)) this.indexSpacing(row.id, row.config);
      }
      for (const [sessionId, value] of changed) {
        if (value === undefined) index.delete(sessionId);
        else index.set(sessionId, value);
      }
      this.quietHoursIndex = index;
    } finally {
      if (this.quietHoursChangedDuringReload === changed) this.quietHoursChangedDuringReload = null;
    }
  }

  private indexQuietHours(sessionId: string, config: unknown): void {
    const raw = (config as Record<string, unknown> | null | undefined)?.quietHours;
    const value = raw === null ? undefined : raw;
    if (value === undefined) this.quietHoursIndex.delete(sessionId);
    else this.quietHoursIndex.set(sessionId, value);
    this.quietHoursChangedDuringReload?.set(sessionId, value);
    this.indexSpacing(sessionId, config);
  }

  private assertBreakerClosed(sessionId: string, config: SendPacingConfig): void {
    const breaker = this.breakers.get(sessionId);
    if (!breaker?.openedAt) return;

    const elapsed = Date.now() - breaker.openedAt;
    if (elapsed >= config.breakerCooldownMs) {
      // Cooldown served. Dropping the entry rather than zeroing it is what keeps the map bounded by
      // the number of sessions currently in trouble instead of every session that ever failed — and
      // it is equivalent, since the next failure recreates it at a count of one either way.
      this.breakers.delete(sessionId);
      return;
    }
    this.refuse('breaker_open', sessionId, Math.ceil((config.breakerCooldownMs - elapsed) / 1000), {
      reason: 'Sends are paused after a run of consecutive send failures',
    });
  }

  private assertUnderDailyCap(
    sessionId: string,
    dayStart: Date,
    ageDays: number,
    allowance: number,
    persisted: number,
  ): void {
    const held = this.heldAdmissions(sessionId, dayStart);
    const sentToday = held.reduce((max, a, i) => {
      a.sentToday ??= persisted;
      return Math.max(max, a.sentToday + held.length - i);
    }, persisted);
    if (sentToday < allowance) return;

    const retryAfter =
      persisted < allowance ? secondsUntilLapsed(held.map(a => a.heldUntil)) : secondsUntilNextUtcDay();
    this.refuse('daily_cap', sessionId, retryAfter, {
      reason: `Daily send allowance of ${allowance} reached for a session ${ageDays} day(s) old`,
      allowance,
      sentToday,
    });
  }

  /**
   * Write one audit row per session per window, folding the refusals suppressed in between into the
   * next row's `suppressed` metadata — so the trail stays accurate without one write per refused
   * send. Modelled on the websocket limiter's own sampling, which exists for the same reason.
   */
  private auditRefusal(
    sessionId: string,
    rule: SendPacingRefusalReason,
    retryAfterSeconds: number,
    message: string,
  ): void {
    const now = Date.now();
    const prior = this.refusalSamples.get(sessionId);
    if (prior && now - prior.since < REFUSAL_AUDIT_WINDOW_MS) {
      prior.count += 1;
      return;
    }
    const suppressed = prior?.count ?? 0;
    // Re-insert rather than mutate, so the map stays in insertion order and the eviction below
    // really does drop the least recently audited session.
    this.refusalSamples.delete(sessionId);
    this.refusalSamples.set(sessionId, { count: 0, since: now });
    while (this.refusalSamples.size > MAX_REFUSAL_KEYS) {
      const oldest = this.refusalSamples.keys().next().value;
      if (oldest === undefined) break;
      this.refusalSamples.delete(oldest);
    }
    void this.auditService?.logWarn(AuditAction.SEND_PACING_BLOCKED, {
      sessionId,
      metadata: { rule, retryAfterSeconds, suppressed },
      errorMessage: message,
    });
  }

  /**
   * Read what the cold-reachout rule needs for this send, or null when the rule does not apply.
   *
   * "Cold" means this account has no history with the contact in EITHER direction, under any form it
   * is stored by as far as the lid table pairs them (a phone sees every lid paired with it, a lid sees
   * its phone but not that phone's other lids): answering someone who wrote to you first is not a
   * reachout, and counting it as one would throttle exactly the traffic WhatsApp wants to see. A chat
   * with no `chatId` (a status post) is not addressed to anyone, so the rule does not apply to it.
   * A number is looked for under each of its spellings (see spellingsOf): the history sits under the
   * one WhatsApp holds, whichever the caller writes.
   *
   * The cheap probe runs first and settles most sends with the chat's pairings and one indexed lookup; the
   * aggregate that counts the day's cold reachouts only runs when this send is itself cold.
   */
  private async readColdReachouts(
    sessionId: string,
    chatId: string | undefined,
    dayStart: Date,
    ageDays: number,
    config: SendPacingConfig,
    writtenAs?: string,
  ): Promise<{ allowance: number; coldToday: number } | null> {
    if (!chatId || config.coldSchedule.length === 0) return null;
    const notes = await this.readSpellings(sessionId, [chatId]);
    // An earlier version filed a send under the id as its caller wrote it. Rows under it are the chat's history, and
    // the pairing is stored, so the day's count reads them as this probe does, after a restart too. Not one with the
    // `.0` agent suffix: earlier versions asked WhatsApp about `<n>0` or `<n>.0` for it and could file a send that
    // reached `<n>0` under it, so a contact known only there is charged as new once rather than passing a stranger.
    if (
      writtenAs &&
      !hasAgentSuffix(writtenAs) &&
      !notes.writtenFor(phoneId(chatId)).includes(writtenAs) &&
      (await this.hasRows(sessionId, dialectVariants(writtenAs)))
    ) {
      this.storeAside(sessionId, this.saveSpelling(sessionId, writtenAs, phoneId(chatId)));
      return null;
    }

    // Any row at all, either direction, any time: one message from them, or one from us last month,
    // and this is an existing relationship rather than a reachout. Probed under both user-id dialects
    // (see dialectVariants) and every spelling of the number (see spellingsOf). The send being checked
    // has not persisted its own row yet — the gate runs before saveOutgoingMessage — so this cannot see it.
    // Nor has a message whose hooks are answering it: it is asked for first, as it leaves there with its row written.
    const spellings = this.spellingsOf(notes, chatId);
    const variants = [...new Set(spellings.flatMap(dialectVariants))];
    if (this.isArriving(sessionId, variants) || (await this.hasRows(sessionId, variants))) return null;

    // Only on a miss: the same contact under the forms the lid table pairs with this one, as the message
    // list reads it. History stored under its lid makes a send addressed by phone a reply, and the reverse.
    // The pair is recorded with the number WhatsApp holds, so each spelling is looked up, and a phone the table
    // gives for a lid is read under its other spelling as well.
    const directory = this.lidDirectory();
    const forms = (await Promise.all(spellings.map(id => resolveJidCandidates(id, directory)))).flat();
    const formNotes = await this.readSpellings(sessionId, forms);
    const every = forms.flatMap(id => this.spellingsOf(formNotes, id)).flatMap(dialectVariants);
    const twins = [...new Set(every)].filter(id => !variants.includes(id));
    if (
      twins.length > 0 &&
      (this.isArriving(sessionId, twins) ||
        (await this.messageRepository.exists({ where: { sessionId, chatId: In(twins) } })))
    ) {
      return null;
    }

    return {
      allowance: this.allowanceForAge(config.coldSchedule, ageDays),
      coldToday: await this.countColdReachoutsToday(sessionId, dayStart),
    };
  }

  /** Whether a message of one of these chats, in either direction, is still in its hooks: its row follows. */
  private isArriving(sessionId: string, chatIds: string[]): boolean {
    return this.messageProjector?.hasMessageInFlight?.(sessionId, chatIds) ?? false;
  }

  /** Whether a row of this session sits under one of these ids, in either direction. */
  private hasRows(sessionId: string, chatIds: string[]): Promise<boolean> {
    return this.messageRepository.exists({ where: chatIds.map(chatId => ({ sessionId, chatId })) });
  }

  /** Refuse a cold reachout once the day's allowance for them is spent. */
  private assertUnderColdCap(
    sessionId: string,
    dayStart: Date,
    ageDays: number,
    { allowance, coldToday: persisted }: { allowance: number; coldToday: number },
  ): void {
    // Group adds share this budget: a day spent adding strangers to groups must leave fewer cold
    // chat reachouts, so fold the in-memory group tally in alongside the chat count.
    const groupToday = this.groupReachoutsToday(sessionId, dayStart);
    const coldToday = this.chatReachoutsToday(sessionId, dayStart, persisted) + groupToday;
    if (coldToday < allowance) return;

    const retryAfter =
      persisted + groupToday < allowance
        ? secondsUntilLapsed(
            this.heldAdmissions(sessionId, dayStart)
              .filter(a => a.cold)
              .map(a => a.until),
          )
        : secondsUntilNextUtcDay();
    this.refuse('cold_daily_cap', sessionId, retryAfter, {
      reason: `Daily allowance of ${allowance} new conversation(s) reached for a session ${ageDays} day(s) old`,
      allowance,
      coldToday,
    });
  }

  private toBoundaryParam(date: Date): Date | string {
    const dbType = String(this.messageRepository.manager?.connection?.options?.type ?? '');
    if (dbType !== 'sqlite' && dbType !== 'better-sqlite3') return date;
    const p2 = (n: number): string => String(n).padStart(2, '0');
    const p3 = (n: number): string => String(n).padStart(3, '0');
    const base =
      `${date.getUTCFullYear()}-${p2(date.getUTCMonth() + 1)}-${p2(date.getUTCDate())} ` +
      `${p2(date.getUTCHours())}:${p2(date.getUTCMinutes())}:${p2(date.getUTCSeconds())}`;
    const ms = date.getUTCMilliseconds();
    return ms === 0 ? base : `${base}.${p3(ms)}`;
  }

  /**
   * Distinct chats this session started today: it sent to them today, nothing in the chat predates
   * today, and nobody wrote to it first — a chat whose counterpart messaged earlier the same day is
   * an answered conversation, not a reachout (the "cold" rule above), however new the chat is.
   * "First" goes by the rows, and by WhatsApp's own time where the rows say otherwise: a plugin's answer
   * is stored before the message it answers, whose row waits for its hooks. That time is in whole seconds,
   * so an equal one counts as theirs.
   * Expressed as NOT EXISTS probes so the outer query stays on the `(sessionId, createdAt)` index
   * and each probe seeks `(sessionId, chatId, createdAt)`; the probes use the chat's two user dialects
   * and today's first outgoing row of those. Another form of the same contact (its lid, or its phone)
   * is applied to what this returns, by countColdReachoutsToday.
   */
  private startedChatsToday(sessionId: string, dayStart: Date): Promise<string[]> {
    const dayStartParam = this.toBoundaryParam(dayStart);
    const canonicalExpr = `REPLACE(m."chatId", '@s.whatsapp.net', '@c.us')`;

    // Group distinct canonical outgoing chats today in a derived table first so both NOT EXISTS probes
    // run once per distinct chat rather than once per message row, and reuse firstOut directly instead
    // of a third correlated MIN() subquery.
    const inner = this.messageRepository
      .createQueryBuilder('m')
      .select(canonicalExpr, 'chatId')
      .addSelect('MIN(m."createdAt")', 'firstOut')
      .addSelect('MIN(m."timestamp")', 'firstSent')
      .where('m.sessionId = :sessionId', { sessionId })
      .andWhere('m.direction = :direction', { direction: MessageDirection.OUTGOING })
      .andWhere('m.createdAt >= :dayStart', { dayStart: dayStartParam })
      .groupBy(canonicalExpr);
    const messagesTable = qualifyPgTable(this.messageRepository.manager?.connection?.options, 'messages', true);
    const pair = `t."chatId", REPLACE(t."chatId", '@c.us', '@s.whatsapp.net')`;
    return this.messageRepository.manager
      .createQueryBuilder()
      .select('t."chatId"', 'chatId')
      .from(`(${inner.getQuery()})`, 't')
      .setParameters(inner.getParameters())
      .where(
        `NOT EXISTS (SELECT 1 FROM ${messagesTable} p WHERE p."sessionId" = :sessionId AND p."chatId" IN (${pair}) AND p."createdAt" < :dayStart)`,
      )
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM ${messagesTable} i WHERE i."sessionId" = :sessionId AND i."chatId" IN (${pair}) AND i."direction" = :incoming AND (i."createdAt" < t."firstOut" OR i."timestamp" <= t."firstSent"))`,
        { incoming: MessageDirection.INCOMING },
      )
      .getRawMany<{ chatId: string }>()
      .then(rows => rows.map(row => row.chatId));
  }

  /**
   * Distinct contacts this session started a conversation with today: the chats it started (see
   * startedChatsToday), less those another form of the same contact shows to be an answer, and counted
   * once per contact. A phone and the lid the table pairs with it are one contact, as the per-send probe
   * (readColdReachouts) reads them, or the two would disagree about who is a stranger.
   *
   * The other forms are read for history from before today together, in chunks of LOOKUP_CHUNK ids, which
   * settles the common chat (a reply to a contact with older history under its other form) without a
   * statement of its own. Which other forms received anything today is read the same way, and only a chat
   * with such a form, whose contact is not counted yet, is checked on its own (answeredUnderOtherForm), one
   * statement each.
   */
  private async countColdReachoutsToday(sessionId: string, dayStart: Date): Promise<number> {
    const chats = await this.startedChatsToday(sessionId, dayStart);
    const { forms, notes } = await this.storedForms(sessionId, chats);
    const twinsOf = new Map<string, string[]>();
    for (const chatId of chats) {
      const own = dialectVariants(chatId);
      // A row under an id with the `.0` agent suffix need not be the number's (see readColdReachouts), so its chat
      // has no other form.
      const twins = hasAgentSuffix(chatId) ? [] : forms.get(chatId)!.filter(id => !own.includes(id));
      twinsOf.set(chatId, twins);
    }
    const older = await this.chatsWithRowsBefore(sessionId, dayStart, [...new Set([...twinsOf.values()].flat())]);
    const started = chats.filter(chatId => !twinsOf.get(chatId)!.some(id => older.has(id)));
    // Only another form that received something today can show a chat to be an answer. Read for all of them in
    // one statement per chunk, so that only such a chat costs a statement of its own (answeredUnderOtherForm):
    // with the other spelling of a number among its forms, nearly every chat has another form.
    const wrote = await this.chatsWithIncomingSince(sessionId, dayStart, [
      ...new Set(started.flatMap(chatId => twinsOf.get(chatId)!)),
    ]);
    const contacts = new Set<string>();
    for (const chatId of started) {
      const twins = twinsOf.get(chatId)!;
      // Keyed by the phone when the table gives one, so a lid and its phone reached today are one
      // reachout, and so are two lids of one phone, the two spellings of one number, and a written id
      // and the number a send showed it resolves to.
      const phone = forms.get(chatId)!.find(id => id.endsWith('@c.us')) ?? chatId;
      const contact = hasAgentSuffix(chatId) ? chatId : numberKey(this.resolvedNumberOf(notes, phone));
      if (contacts.has(contact)) continue;
      if (twins.some(id => wrote.has(id)) && (await this.answeredUnderOtherForm(sessionId, dayStart, chatId, twins)))
        continue;
      contacts.add(contact);
    }
    return contacts.size;
  }

  /**
   * Which of these chats hold a row from before today, in either direction. One statement per chunk of ids
   * (see LOOKUP_CHUNK), however many chats there are.
   */
  private chatsWithRowsBefore(sessionId: string, dayStart: Date, chatIds: string[]): Promise<Set<string>> {
    return this.chatsWith(sessionId, chatIds, 't.createdAt < :dayStart', {
      dayStart: this.toBoundaryParam(dayStart),
    });
  }

  /** Which of these chats hold a row received since the day started. One statement per chunk of ids as well. */
  private chatsWithIncomingSince(sessionId: string, dayStart: Date, chatIds: string[]): Promise<Set<string>> {
    return this.chatsWith(sessionId, chatIds, 't.createdAt >= :dayStart AND t.direction = :incoming', {
      dayStart: this.toBoundaryParam(dayStart),
      incoming: MessageDirection.INCOMING,
    });
  }

  private async chatsWith(
    sessionId: string,
    chatIds: string[],
    condition: string,
    parameters: Record<string, unknown>,
  ): Promise<Set<string>> {
    const found = new Set<string>();
    for (let i = 0; i < chatIds.length; i += LOOKUP_CHUNK) {
      const rows = await this.messageRepository
        .createQueryBuilder('t')
        .select('DISTINCT t.chatId', 'chatId')
        .where('t.sessionId = :sessionId', { sessionId })
        .andWhere('t.chatId IN (:...ids)', { ids: chatIds.slice(i, i + LOOKUP_CHUNK) })
        .andWhere(condition, parameters)
        .getRawMany<{ chatId: string }>();
      for (const row of rows) found.add(row.chatId);
    }
    return found;
  }

  /**
   * Whether another form of this chat's contact shows today's first message to the chat to be an answer: a row
   * we received from it earlier than our first message to this chat today (history from before today is read
   * beforehand, by chatsWithRowsBefore). The first outgoing row of today stays that of the chat's own dialects,
   * as in startedChatsToday; a contact reached under several forms is still counted once, because
   * countColdReachoutsToday keys the survivors on the contact's phone form.
   */
  private answeredUnderOtherForm(sessionId: string, dayStart: Date, chatId: string, twins: string[]): Promise<boolean> {
    const own = dialectVariants(chatId);
    const dayStartParam = this.toBoundaryParam(dayStart);
    const messagesTable = qualifyPgTable(this.messageRepository.manager?.connection?.options, 'messages', true);
    const first = (column: string): string =>
      `(SELECT MIN(o."${column}") FROM ${messagesTable} o WHERE o."sessionId" = :sessionId AND o."chatId" IN (:...own) AND o."direction" = :direction AND o."createdAt" >= :dayStart)`;
    return this.messageRepository
      .createQueryBuilder('t')
      .where('t.sessionId = :sessionId', { sessionId })
      .andWhere('t.chatId IN (:...twins)', { twins })
      .andWhere('t.direction = :incoming', { incoming: MessageDirection.INCOMING })
      .andWhere(`(t."createdAt" < ${first('createdAt')} OR t."timestamp" <= ${first('timestamp')})`, {
        dayStart: dayStartParam,
        direction: MessageDirection.OUTGOING,
        own,
      })
      .getExists();
  }

  /**
   * The lid table as the message list reads it (MessageService.resolveJidCandidates), or none when it is
   * not wired. For one chat at a time; see storedForms for a list.
   */
  private lidDirectory(): ContactDirectory | undefined {
    const store = this.lidMappingStore;
    return (
      store && {
        resolveLid: lid => store.findPhoneForLid(lid),
        lidsForPhone: phone => store.findLidsForPhone(phone),
      }
    );
  }

  /**
   * Every id each of these chats is stored under: its user dialects and the lids or phone the lid table
   * pairs with it, by the rules the message list and the chat fence share (resolveJidCandidates). The table
   * is read once for the whole list, not once per chat. A pairing it does not hold, or holds only as a
   * display lookup, links nothing: the chat stays a separate one. A number comes with its other spelling
   * (see numberSpellings) and what the table pairs with that one, its own forms first, and a phone the table
   * gives for a lid comes with its other spelling too. The pairings read for those forms come with them.
   */
  private async storedForms(
    sessionId: string,
    chatIds: string[],
  ): Promise<{ forms: Map<string, string[]>; notes: Spellings }> {
    const own = await this.readSpellings(sessionId, chatIds);
    const spelled = new Map(chatIds.map(id => [id, this.spellingsOf(own, id)] as const));
    const phones = new Set<string>();
    const lids = new Set<string>();
    for (const id of [...spelled.values()].flat()) {
      const { kind, userPart } = parseWaId(id);
      // A bare number parses as unknown, and resolveJidCandidates qualifies it as a phone.
      if (kind === 'lid') lids.add(userPart);
      else if (kind === 'user' || kind === 'unknown') phones.add(userPart);
    }
    const store = this.lidMappingStore;
    const lidsByPhone: Record<string, string[]> =
      store && phones.size ? await store.lidsForPhonesPersisted([...phones]) : {};
    const phoneByLid: Record<string, string | null> =
      store && lids.size ? await store.phonesForLidsPersisted([...lids]) : {};
    const directory: ContactDirectory = {
      resolveLid: lid => phoneByLid[lid],
      lidsForPhone: phone => lidsByPhone[phone] ?? [],
    };
    const paired = await Promise.all(
      chatIds.map(async id => {
        const forms = await Promise.all(spelled.get(id)!.map(spelling => resolveJidCandidates(spelling, directory)));
        return [id, forms.flat()] as const;
      }),
    );
    const notes = await this.readSpellings(
      sessionId,
      paired.flatMap(([, forms]) => forms),
    );
    const every = paired.map(([id, forms]) => {
      const spellings = forms.flatMap(form => this.spellingsOf(notes, form)).flatMap(dialectVariants);
      return [id, [...new Set(spellings)]] as [string, string[]];
    });
    return { forms: new Map(every), notes };
  }

  /**
   * Note that a send addressed to `writtenChatId` went to the number `resolvedChatId`: WhatsApp holds the number
   * under other digits than the caller wrote, and the send is stored under those. The cold-reachout rule then
   * reads the two ids as one number for this session (see spellingsOf), so a caller that goes on writing the
   * first is not judged to start a new conversation on every send. For a Brazilian, Mexican or Argentine mobile
   * the rule is known (numberSpellings); this covers a number no rule names.
   *
   * Stored (see saveSpelling), so it holds across restarts.
   */
  async rememberResolvedNumber(sessionId: string, writtenChatId: string, resolvedChatId: string): Promise<void> {
    const config = resolveSendPacingConfig(this.configService);
    // Only the cold rule reads a note, and numberSpellings already reads two ids of one numberKey as one.
    if (!config.enabled || config.coldSchedule.length === 0) return;
    if (numberKey(writtenChatId) === numberKey(resolvedChatId)) return;
    await this.saveSpelling(sessionId, phoneId(writtenChatId), phoneId(resolvedChatId));
  }

  /** rememberResolvedNumber for a send that went out: it goes on at once, as saveSpelling promises it. */
  noteResolvedNumber(sessionId: string, writtenChatId: string, resolvedChatId: string): void {
    this.storeAside(sessionId, this.rememberResolvedNumber(sessionId, writtenChatId, resolvedChatId));
  }

  /** Let the write of a pairing a send showed land on its own; the pairing is noted already, and a failure is logged. */
  private storeAside(sessionId: string, write: Promise<void>): void {
    write.catch((error: unknown) =>
      this.logger.warn('Could not note the chat a send was filed under for send pacing', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
        action: 'chat_spelling_note_failed',
      }),
    );
  }

  // Reached through the message repository, so it is always the same data connection.
  private get pairings(): Repository<PacingChatSpelling> {
    return this.messageRepository.manager.getRepository(PacingChatSpelling);
  }

  /**
   * The pairings of these ids, from either side: the stored ones, then those not stored yet, which are newer. One
   * statement per chunk of ids (see LOOKUP_CHUNK).
   */
  private async readSpellings(sessionId: string, chatIds: readonly string[]): Promise<Spellings> {
    const ids = [...new Set(chatIds.map(phoneId))];
    const filedFor = new Map<string, string>();
    for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
      const chunk = ids.slice(i, i + LOOKUP_CHUNK);
      const rows = await this.pairings.find({
        where: [
          { sessionId, written: In(chunk) },
          { sessionId, filed: In(chunk) },
        ],
      });
      for (const row of rows) filedFor.set(row.written, row.filed);
    }
    const asked = new Set(ids);
    for (const { spelling } of this.unstored.get(sessionId)?.values() ?? []) {
      if (asked.has(spelling.written) || asked.has(spelling.filed)) filedFor.set(spelling.written, spelling.filed);
    }
    const writtenFor = new Map<string, string[]>();
    for (const [written, filed] of filedFor) writtenFor.set(filed, [...(writtenFor.get(filed) ?? []), written]);
    return { resolvedOf: written => filedFor.get(written), writtenFor: filed => writtenFor.get(filed) ?? [] };
  }

  /**
   * Store that `written` stands for `filed` (see PacingChatSpelling), unless it is stored already: every send to such a
   * number shows it, and a write waits while the database is being restored. Until it is stored the cold rule reads it
   * from memory, and a write the database refuses, or leaves unanswered for SPELLING_WRITE_WAIT_MS, is kept in the
   * recovery queue until it takes it. A send neither fails over it nor waits for it.
   */
  private async saveSpelling(sessionId: string, written: string, filed: string): Promise<void> {
    const held = this.unstored.get(sessionId)?.get(written);
    if (held?.spelling.filed === filed) return;
    const record = this.holdSpelling({ sessionId, written, filed, since: Date.now() });
    // A newer pairing of the written id replaces the one still kept for it, going on with its tries.
    const key = spellingKey(record.spelling);
    if (held && !this.recovery?.replace(key, record)) this.recovery?.settle('spelling', key);
    const write = this.writeSpelling(record).then(
      () => this.spellingStored(record),
      (error: unknown) => this.keepSpelling(record, error),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<'late'>(resolve => {
      timer = setTimeout(() => resolve('late'), SPELLING_WRITE_WAIT_MS);
      timer.unref?.();
    });
    // A write still unanswered past the bound joins the queue's records, so its journal holds it meanwhile; not one a
    // newer pairing replaced, whose record the queue keeps under the same key.
    const late = (await Promise.race([write, bound])) === 'late';
    clearTimeout(timer);
    if (late && this.isHeld(record)) this.recovery?.park(key, record);
  }

  private holdSpelling(spelling: Spelling): SpellingRecord {
    const record = new SpellingRecord(spelling, this);
    const session = this.unstored.get(spelling.sessionId) ?? new Map<string, SpellingRecord>();
    this.unstored.set(spelling.sessionId, session.set(spelling.written, record));
    return record;
  }

  private isHeld(record: SpellingRecord): boolean {
    return this.unstored.get(record.sessionId)?.get(record.spelling.written) === record;
  }

  /** Writes of one written id run one after another, so a newer pairing is never overwritten by an older one. */
  private writeSpelling(record: SpellingRecord, lockWaitMs?: number): Promise<void> {
    const key = spellingKey(record.spelling);
    const write = (this.lastWrites.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (this.isHeld(record) ? this.upsertSpelling(record.spelling, lockWaitMs) : undefined));
    this.lastWrites.set(key, write);
    const done = (): void => {
      if (this.lastWrites.get(key) === write) this.lastWrites.delete(key);
    };
    void write.then(done, done);
    return write;
  }

  /**
   * Write a pairing unless one as it is stored already, which a restore's lock does not hold back; on PostgreSQL,
   * waiting at most `lockWaitMs` for a lock. A send's write (no `lockWaitMs`) is left to the queue past
   * MAX_SPELLING_WRITES in flight (SpellingWritesFull).
   */
  private async upsertSpelling({ sessionId, written, filed }: Spelling, lockWaitMs?: number): Promise<void> {
    const store = async (pairings: Repository<PacingChatSpelling>): Promise<void> => {
      if (await pairings.existsBy({ sessionId, written, filed })) return;
      // Each write in flight keeps a connection: past a few of the sends', as while a restore holds them, the queue
      // takes the rest, which it writes one at a time.
      if (lockWaitMs === undefined && this.recovery && this.writesInFlight >= MAX_SPELLING_WRITES) {
        throw new SpellingWritesFull();
      }
      this.writesInFlight++;
      try {
        await pairings.upsert({ sessionId, written, filed }, ['sessionId', 'written']);
      } finally {
        this.writesInFlight--;
      }
    };
    if (lockWaitMs === undefined || this.messageRepository.manager.connection?.options.type !== 'postgres') {
      return store(this.pairings);
    }
    await this.messageRepository.manager.transaction(async manager => {
      await manager.query(`SET LOCAL lock_timeout = ${lockWaitMs}`);
      await store(manager.getRepository(PacingChatSpelling));
    });
  }

  /** Stored: nothing more is kept of it. */
  private spellingStored(record: SpellingRecord): void {
    const key = spellingKey(record.spelling);
    if (this.recovery?.get('spelling', key) === record) this.recovery.settle('spelling', key);
    this.spellingGone(record);
  }

  /** A write the database refused is kept until it takes it, unless a newer pairing replaced it meanwhile. */
  private keepSpelling(record: SpellingRecord, error: unknown): void {
    if (!this.isHeld(record)) return;
    if (!(error instanceof SpellingWritesFull)) {
      this.logger.warn('Could not store a chat spelling for the cold-reachout rule', {
        sessionId: record.sessionId,
        error: error instanceof Error ? error.message : String(error),
        action: 'chat_spelling_kept',
      });
    }
    if (this.recovery) this.recovery.park(spellingKey(record.spelling), record);
    else this.spellingGone(record);
  }

  /** Whether a write of the record's id is still unanswered: a try now would wait for it, asking the database nothing. */
  spellingWaiting(record: SpellingRecord): boolean {
    return this.lastWrites.has(spellingKey(record.spelling));
  }

  /**
   * One more try of a kept write, waiting little for a lock: a held one ends the queue's pass, as every spelling waits on
   * the same lock while a restore holds them.
   */
  async retrySpelling(record: SpellingRecord): Promise<boolean> {
    if (!this.isHeld(record)) return true;
    try {
      await this.writeSpelling(record, SPELLING_RETRY_LOCK_WAIT_MS);
      return true;
    } catch (error) {
      const refused = error as { code?: string; driverError?: { code?: string } };
      if (HELD_WRITE_CODES.has(refused.driverError?.code ?? refused.code ?? '')) {
        throw new HeldWriteError('A lock holds the write of a chat spelling');
      }
      throw error;
    }
  }

  /** A spelling stored, replaced, forgotten with its session, or given up on (`loss`), which is logged. */
  spellingGone(record: SpellingRecord, loss?: RecoveryLoss): void {
    if (loss) {
      this.logger.warn('A chat spelling for the cold-reachout rule could not be stored', {
        sessionId: record.sessionId,
        reason: loss,
        action: 'chat_spelling_lost',
      });
    }
    if (!this.isHeld(record)) return;
    const session = this.unstored.get(record.sessionId)!;
    session.delete(record.spelling.written);
    if (session.size === 0) this.unstored.delete(record.sessionId);
  }

  /** The id this one is paired with as written for it (see PacingChatSpelling), else the id. */
  private resolvedNumberOf(notes: Spellings, chatId: string): string {
    return notes.resolvedOf(phoneId(chatId)) ?? chatId;
  }

  /**
   * A chat id with every other id the cold-reachout rule reads as the same number: its other spelling by rule
   * (numberSpellings), the id it is paired with as written for it, and the ids written for it.
   */
  private spellingsOf(notes: Spellings, chatId: string): string[] {
    const id = phoneId(chatId);
    const resolved = notes.resolvedOf(id);
    return [...new Set([...numberSpellings(chatId), ...(resolved ? [resolved] : []), ...notes.writtenFor(id)])];
  }

  private refuse(
    reason: SendPacingRefusalReason,
    sessionId: string,
    retryAfterSeconds: number,
    detail: { reason: string } & Record<string, unknown>,
  ): never {
    incrementSendPacingRefusals(reason);
    this.logger.warn(`Send refused by the pacing governor: ${detail.reason}`, {
      ...detail,
      sessionId,
      rule: reason,
      retryAfterSeconds,
      action: 'send_paced',
    });
    this.auditRefusal(sessionId, reason, retryAfterSeconds, detail.reason);
    // 429 with a body `code`, which is what distinguishes this from the global throttler's own 429 —
    // a client that retries blindly on 429 would otherwise treat a day-long cap like a one-second
    // rate limit. `retryAfterSeconds` says how long the refusal actually lasts.
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Too Many Requests',
        message: detail.reason,
        code: SEND_PACING_LIMITED,
        // Which rule refused, under the same name as the metric's label: a closed quiet-hours window and a
        // spent daily cap ask different things of a caller, and `message` is prose that may change.
        reason,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

const DAY_MS = 86_400_000;
const QUIET_HOURS_RELOAD_MS = 60_000;

/**
 * A chat id with the other spelling of its number as a phone id beside it, where the code base treats two
 * spellings as one number (see phoneSpellings): a Brazilian, Mexican or Argentine mobile with or without its
 * marker digit. WhatsApp holds one of them and a send is stored under that one, whichever the caller wrote.
 * Anything but a phone number, and a number no rule covers, is only itself.
 */
function numberSpellings(chatId: string): string[] {
  const { kind, userPart: number } = parseWaId(chatId);
  // An id whose user part is not a plain number has no other spelling: phoneSpellings would read the digits
  // out of it.
  if (kind !== 'user' || !/^\d+$/.test(number)) return [chatId];
  const others = phoneSpellings(number).filter(spelling => spelling !== number);
  return [chatId, ...others.map(spelling => `${spelling}@c.us`)];
}

/** Whether the id's account part ends in the `.0` agent suffix (`<n>.0@c.us`, `<n>.0:12@s.whatsapp.net`). */
function hasAgentSuffix(chatId: string): boolean {
  return chatId.slice(0, chatId.lastIndexOf('@')).split(':')[0].endsWith('.0');
}

/** A phone id in the neutral dialect, without a device suffix; any other id as it is. */
function phoneId(chatId: string): string {
  const { kind, userPart: number } = parseWaId(chatId);
  return kind === 'user' ? `${number}@c.us` : chatId;
}

/**
 * What two ids of one contact share when both are phone ids: the number, folded as phoneKey folds its two
 * spellings. Any other id (a lid, a group, a user part that is not a plain number) is only itself.
 */
function numberKey(chatId: string): string {
  const { kind, userPart: number } = parseWaId(chatId);
  return kind === 'user' && /^\d+$/.test(number) ? phoneKey(number) : chatId;
}

/**
 * A chat id folded per user dialect, so the window counts the two spellings of a contact alike. Not folded
 * through the lid table: a phone and a lid sent to inside the window count twice, the conservative side,
 * and once the first row lands the per-send probe reads the second as known.
 */
function coldChatKey(chatId: string): string {
  return chatId.replace('@s.whatsapp.net', '@c.us');
}

/**
 * Both spellings of a user id. Stored rows carry either dialect — inbound rows are neutralized to
 * `@c.us`, outbound rows keep the caller's raw form — so a byte-exact history probe misreads a
 * known contact addressed the other way as cold and over-draws the budget. Non-user ids (groups,
 * lids, …) pass through unchanged: a lid's phone, and a phone's lids, are not derivable from the id and
 * come from the lid table (see storedForms).
 */
function dialectVariants(chatId: string): string[] {
  const lower = chatId.toLowerCase();
  if (lower.endsWith('@c.us')) {
    return [chatId, chatId.slice(0, chatId.length - '@c.us'.length) + '@s.whatsapp.net'];
  }
  if (lower.endsWith('@s.whatsapp.net')) {
    return [chatId, chatId.slice(0, chatId.length - '@s.whatsapp.net'.length) + '@c.us'];
  }
  // A bare number is a user id with the suffix left off — the group-participant endpoints accept
  // one and the engines qualify it themselves, so the history probe has to look under both
  // spellings too or a contact the account already knows is charged as a stranger.
  if (/^\d{5,}$/.test(chatId.trim())) {
    const digits = chatId.trim();
    return [digits, `${digits}@c.us`, `${digits}@s.whatsapp.net`];
  }
  return [chatId];
}

/**
 * The cap's day boundary is UTC, not the server's local midnight: a deployment that moves timezone,
 * or replicas in different ones, must not disagree about when the allowance resets.
 */
function startOfUtcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

/**
 * Seconds until every one of these held admissions could have lapsed, given the epoch ms each one's hold
 * ends: when the persisted count alone is under the cap, the refusal lifts then, not at the next UTC day.
 * One still unsettled lapses a window after its settle at the earliest, so it is hinted as if it settled now.
 */
function secondsUntilLapsed(holdEnds: number[]): number {
  const now = Date.now();
  const last = holdEnds.reduce((max, end) => Math.max(max, Math.min(end, now + ADMISSION_WINDOW_MS)), now);
  return Math.max(1, Math.ceil((last - now) / 1000));
}

function secondsUntilNextUtcDay(): number {
  const now = Date.now();
  return Math.max(1, Math.ceil((startOfUtcDay(new Date(now)).getTime() + DAY_MS - now) / 1000));
}
