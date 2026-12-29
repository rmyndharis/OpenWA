import { Injectable, HttpException, HttpStatus, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, FindOptionsWhere, IsNull, Not, type EntityManager, type UpdateResult } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { EngineFactory } from '../../engine/engine.factory';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { decideReconnect, clampNumber, STABLE_READY_MS, type ReconnectAttemptState } from './reconnect-policy';
import { SessionLivenessWatchdog } from './session-liveness-watchdog.service';
import { MessageProjector, PARKED_CHANGES_SHUTDOWN_PASS_MS } from './message-projector.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { PresenceStore } from './presence-store.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { resolveEngineInitTimeoutMs } from '../../engine/engine-init-timeout';
import { isKnownTerminalEngineFailure } from '../../engine/terminal-engine-failure';
import { StatusStoreService } from '../status-store/status-store.service';
import { IWhatsAppEngine, AccountRestriction, EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import {
  incrementSessionReconnectAttempts,
  incrementSessionReconnectLoopAlerts,
} from '../../common/metrics/session-reconnect-metrics';
import { EventsGateway } from '../events/events.gateway';
import { WebhookService } from '../webhook/webhook.service';
import { HookManager } from '../../core/hooks';
import { SessionLifecycleFences } from './session-lifecycle-fences';
import { SessionStatusBroadcaster, type UpdateStatusOptions } from './session-status-broadcaster';
import { SessionEngineLeafEvents } from './session-engine-leaf-events';
import {
  RECONNECT_LOOP_REASON,
  SessionEngineEventWiring,
  SessionEngineWiringHost,
} from './session-engine-event-wiring';
import {
  SessionEngineControls,
  ServerShuttingDownException,
  StopMarks,
  type StopHooks,
  INBOUND_COMMIT_DRAIN_STOP_MS,
} from './session-engine-controls';
import { SessionOwnershipService, nodeOwnsSession, normalizeNodeUrl } from './session-ownership.service';
import { credentialState, type CredentialState, type CredentialStateRow } from './session-credential-state';
import { PhoneWrites } from './session-phone-writes';
import { SessionRows } from './session-row-park';
import { clampCodePoints, SESSION_PUSH_NAME_MAX_LENGTH } from './push-name.util';
import { RecoveryQueue } from '../../common/utils/recovery-queue';

/**
 * Eager status-history reads are opt-in. On affected freshly paired whatsapp-web.js accounts,
 * fetching status@broadcast before WhatsApp Web's first scheduled reload makes WhatsApp revoke the
 * companion at that reload. Live status events remain unaffected when this backfill is disabled.
 */
const isStatusSeedOnReadyEnabled = (): boolean => process.env.STATUS_SEED_ON_READY === 'true';

// Message types that carry downloadable media. Any persisted row of these types must have a media
// marker in metadata — never NULL — or the dashboard renders an empty bubble (no placeholder) and the
// by-type stats filter skips the row. Sources that arrive without a media field (the media-free
// history sync) get the omitted marker synthesized at the persistence chokepoints.

export interface ReconnectState extends ReconnectAttemptState {
  /** The pending attempt's timer. Lives here, not in the policy, which stays free of side effects. */
  timer: NodeJS.Timeout | null;
  /**
   * The session row the armed timer re-initializes from: the one read by the report that armed it. A
   * terminal unlink reported while the timer is armed clears its phone, the binding the next engine checks.
   */
  session?: Session;
  /** True while executeReconnect tears down the old engine and awaits any pending credential teardown. */
  teardownInFlight?: boolean;
  /** True while executeReconnect awaits its re-init: an engine failure reported then is parked, not applied. */
  initInFlight?: boolean;
  /** The failure parked during that window, applied or dropped by executeReconnect once init settles. */
  parkedFailure?: { run: () => void; terminal: boolean };
  /**
   * How many attempts executeReconnect has started on this state. An attempt whose re-init fails compares
   * it with its own number: a later attempt may be mid-teardown with nothing registered yet. A timer
   * that READY cancelled never starts, so it does not count.
   */
  started?: number;
  /** When the session last reached READY; consumed by the next scheduleReconnect (see STABLE_READY_MS). */
  readyAt?: number;
  /**
   * When that READY stretch ended inside the engine (it reported a non-READY state without a drop the
   * gateway sees, e.g. a Baileys in-engine reconnect). The stretch is measured to here, not to the next
   * READY or drop, so time spent reconnecting inside the engine never counts as READY time.
   */
  readyEndedAt?: number;
  /**
   * The retry of a disconnect whose session row could not be read: the timer (state.timer holds the same
   * one), how many have been armed, which is what its backoff counts, and the reason it re-runs the
   * disconnect with: the report's own, or a terminal unlink reported while it waited. Ended by a read
   * that answers and by READY.
   */
  readRetry?: { timer: NodeJS.Timeout; attempts: number; reason: string; ended?: boolean };
}

// Reconnect-backoff bounds. An OPERATOR-supplied session.config feeds this math, so the values
// are coerced + clamped: a non-numeric value would otherwise make the delay NaN (setTimeout fires
// at 0 — relaunch storm) and the terminal guard `attempts >= NaN` always false (unbounded loop).
const RECONNECT_BASE_DELAY_MIN_MS = 1000;
const RECONNECT_BASE_DELAY_MAX_MS = 300_000;
const RECONNECT_MAX_ATTEMPTS_CAP = 20;

/**
 * Readers remembered per QR code for its audit row. A code lives tens of seconds and is read by one or two
 * clients, so this is never reached in normal use; a reader past it gets a row on every read instead.
 */
export const QR_AUDIT_READERS_PER_CODE = 32;

/** Coerce + clamp the untyped session.config reconnect knobs to finite, bounded values. Defaults are
 *  a 5000ms base delay and UNLIMITED attempts (`Infinity`): a long-lived session must keep retrying
 *  (the backoff parks at the 5-minute cap) instead of dying permanently after ~2.5 minutes. An EXPLICIT
 *  `maxReconnectAttempts: 0` (disable) is preserved, and 1..20 clamps as before; null means unset. */
export function resolveReconnectConfig(
  config: { maxReconnectAttempts?: unknown; reconnectBaseDelay?: unknown } | null,
): { maxAttempts: number; baseDelay: number } {
  // null, undefined, blank strings, and non-numeric types (booleans, arrays, objects, symbols)
  // mean "unset" (GET /config reports the unlimited default as null), not the 0/1/TypeError that
  // Number() makes of them; a numeric string a create body stored still coerces.
  const toNumber = (v: unknown): number =>
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  const baseRaw = toNumber(config?.reconnectBaseDelay);
  // Floored like maxAttempts: a row stored before the create body was validated can hold a fraction, and
  // GET /config reports this value to clients that decode it as an integer.
  const baseDelay = Math.floor(
    clampNumber(Number.isFinite(baseRaw) ? baseRaw : 5000, RECONNECT_BASE_DELAY_MIN_MS, RECONNECT_BASE_DELAY_MAX_MS),
  );
  const attemptsRaw = toNumber(config?.maxReconnectAttempts);
  const maxAttempts = Number.isFinite(attemptsRaw)
    ? Math.floor(clampNumber(attemptsRaw, 0, RECONNECT_MAX_ATTEMPTS_CAP))
    : Number.POSITIVE_INFINITY;
  return { maxAttempts, baseDelay };
}

/** An armed reconnect timer, or a fired one whose executeReconnect has counted its attempt and not seen READY. */
export function isReconnectPending(state: ReconnectState): boolean {
  return state.timer !== null || (state.attempts > 0 && state.readyAt === undefined);
}

/**
 * Sessions holding a MAX_CONCURRENT_SESSIONS slot: engines, init reservations and pending relaunches. A
 * session waiting out a failed relaunch holds no engine, but re-registers one when its timer fires without
 * a cap check of its own, so it keeps its slot.
 */
export function startSlotHolders(engines: EngineRegistry, reconnectStates: Map<string, ReconnectState>): Set<string> {
  const ids = new Set<string>(engines.activeIds());
  for (const [rid, state] of reconnectStates) if (isReconnectPending(state)) ids.add(rid);
  return ids;
}

export function resolveMaxConcurrentSessions(configService?: Pick<ConfigService, 'get'>): number | null {
  const configured = configService?.get<number>('sessions.maxConcurrent', 0) ?? 0;
  if (!Number.isFinite(configured) || configured <= 0) return null;
  return Math.floor(configured);
}

/**
 * Distinguishes a wedged-initialization timeout from a real engine.initialize() rejection. Only the
 * timeout case is handled inside initializeEngine(); real rejections must propagate untouched so the
 * caller's catch (start() → FAILED+reason, executeReconnect() → retry) keeps the behavior #600/#631
 * established. See initializeEngine().
 */
export class EngineInitTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`engine.initialize() timed out after ${timeoutMs}ms`);
    this.name = 'EngineInitTimeoutError';
  }
}

/**
 * whatsapp-web.js throws this primitive STRING (not an Error) from its inject() auth poll when WA Web's
 * login bootstrap doesn't complete within authTimeoutMs (default 30s). Match it defensively as both the
 * bare string and an Error carrying the same message, since the library's throw shape isn't contracted.
 */
const ENGINE_AUTH_TIMEOUT = 'auth timeout';

/**
 * Diagnostic surfaced when the engine's internal auth-timeout fires (#733): points at the usual cause
 * (the session proxy / network egress / firewall blocking WhatsApp so no QR is ever delivered) and the
 * WWEBJS_AUTH_TIMEOUT_MS knob for legitimately slow first boots.
 */
const ENGINE_AUTH_TIMEOUT_MESSAGE =
  'WhatsApp Web authentication timed out. Verify the session proxy URL and network egress can reach ' +
  'WhatsApp; for slow first boots, raise WWEBJS_AUTH_TIMEOUT_MS.';

function isAuthTimeoutRejection(err: unknown): boolean {
  return err === ENGINE_AUTH_TIMEOUT || (err instanceof Error && err.message === ENGINE_AUTH_TIMEOUT);
}

/**
 * Disconnect reasons that mean WhatsApp revoked this device, as opposed to a link that merely
 * dropped. Only these are audited (#1107): they are one-shot and terminal — no reconnect can
 * restore the link, only a fresh QR can — so they cannot produce the per-attempt flood that keeps
 * the rest of the disconnect transitions out of the audit log.
 *
 * Deliberately not CONFLICT (another device took over, and takeover is recoverable), not
 * DEPRECATED_VERSION (our own client is too old), and not TIMEOUT (a fault, and the single most
 * common reconnect-storm reason). The first three mirror how the whatsapp-web.js adapter classifies
 * the same states.
 *
 * BOTH engines are covered, and they spell it differently: `'logged out'` is the only reason the
 * Baileys adapter ever passes to this callback, emitted for a WhatsApp-originated loggedOut (401)
 * close — the same event, so it must audit the same way. Baileys' other two terminal closes (403
 * forbidden, 440 connectionReplaced) report through onError instead and are not unlinks.
 */
const TERMINAL_UNLINK_REASONS = new Set(['LOGOUT', 'UNPAIRED', 'UNPAIRED_IDLE', 'logged out']);

/**
 * Owns the live WhatsApp engines and every state machine around them: start/stop/logout/forceKill,
 * delete's engine retirement, reconnect backoff, engine-event wiring, and the credential-teardown /
 * initial-status fences that keep concurrent lifecycle actions serialized. SessionService keeps the
 * session-record API (create/find/stats) and the engine query proxies, and delegates every lifecycle
 * verb here. This service is the ONLY writer of the shared EngineRegistry.
 *
 * init ↔ reconnect is mutually recursive (initializeEngine's onDisconnected schedules a reconnect;
 * executeReconnect calls initializeEngine), so they stay in ONE service — splitting them would need
 * forwardRef(), which this codebase deliberately avoids.
 */
/**
 * The session-row fields a READY writes.
 *
 * An empty `phone` must NOT overwrite the bound number. whatsapp-web.js can momentarily report an
 * empty phone at ready (client.info unreadable), and the account-binding guard in
 * SessionEngineEventWiring skips an empty incoming phone rather than rebind-rejecting it, so writing
 * it here would silently clear the stored number and drop the binding guard until the next non-empty
 * ready. In that case keep the existing binding and its push name, which the same unreadable info
 * reports empty, and update only the liveness fields.
 */
export function readyRowUpdate(phone: string, pushName: string, at: Date) {
  return {
    status: SessionStatus.READY,
    ...(phone ? { phone, pushName: clampCodePoints(pushName, SESSION_PUSH_NAME_MAX_LENGTH) } : {}),
    connectedAt: at,
    lastActiveAt: at,
  };
}

@Injectable()
export class SessionEngineLifecycle {
  private readonly logger = createLogger('SessionEngineLifecycle');

  // Live engine instances, owned by the shared EngineRegistry (the narrow port feature modules
  // inject instead of this whole service). This service is the only writer: it creates, replaces and
  // retires engines. `engines` remains a local alias so the lifecycle code below reads unchanged.
  private get engines(): EngineRegistry {
    return this.engineRegistry;
  }

  // Extracted units (plain classes constructed in the constructor below — the TestingModule-frozen
  // provider list means they can't be NestJS providers). The same-named delegates further down
  // keep every call site and spec poke byte-identical (the baileys forwarder precedent).
  private readonly fences: SessionLifecycleFences;
  private readonly broadcaster: SessionStatusBroadcaster;
  private readonly leafEvents: SessionEngineLeafEvents;
  private readonly eventWiring: SessionEngineEventWiring;
  private readonly wiringHost: SessionEngineWiringHost;
  private readonly controls: SessionEngineControls;

  // Set by shutdown() in the same tick as its registry snapshot; initializeEngine refuses from then on.
  private closed = false;

  // Reconnection state per session
  private reconnectStates: Map<string, ReconnectState> = new Map();

  // The status de-dup map is OWNED by the broadcaster (its updateStatus reads/writes it); this
  // getter aliases that exact instance BY REFERENCE (the liveCalls precedent) so the spec's
  // `lastDispatchedStatus.set(...)` / `.get(...)` pokes land on the same Map.
  private get lastDispatchedStatus(): Map<string, SessionStatus> {
    return this.broadcaster.lastDispatchedStatus;
  }

  // Sessions currently being stopped/deleted. An in-flight executeReconnect awaits
  // engine init, so a stop/delete during that window could re-register an engine AFTER
  // teardown (orphan). stop()/delete() add the id here; executeReconnect checks it after its
  // awaits and destroys any engine it just created; start() clears it (intentional restart).
  private stoppingSessions = new StopMarks();

  // Sessions whose engine is mid-initialization (a start() is in flight). Reserved synchronously
  // in start() so a near-simultaneous second start() can't pass the engines.has() check during the
  // awaited hook and orphan an engine the lifecycle could never destroy. Backed by the registry so
  // the infra import pre-flight sees starting sessions through the same port.
  private get initializingSessions(): Set<string> {
    return this.engineRegistry.initializing;
  }

  // Destructive credential-teardown promises (logout rms of the session's on-disk WhatsApp auth
  // dir), keyed by session NAME. A losing logout() promise keeps running past its deadline race and
  // ends in an fs.rm of that dir — the same path a later start() re-creates — so
  // start()/delete()/executeReconnect consult this map and wait (bounded, fail-closed) for
  // settlement before touching that path. The dirs themselves are keyed by Session.id (#1597), and
  // the name is unique, so for a live row the two keys are 1:1 and the name fence covers exactly the
  // id's path; across a delete and a recreate under the same name it merely holds the new session
  // back a little longer than strictly needed, which is the safe direction. The name is also what
  // the public refusal code (SESSION_NAME_TEARDOWN_PENDING) is documented against. Entries
  // self-remove on settlement (identity-checked); nothing else evicts them (delete()'s finally no
  // longer drops them).
  private readonly pendingTeardowns = new Map<string, Promise<void>>();

  // The in-flight `updateStatus(INITIALIZING)` write keyed by id, carrying the EXACT engine it
  // belongs to. initializeEngine registers the engine, then awaits this write before calling
  // adapter initialize(); a lifecycle control (stop/logout/delete/forceKill) can retire the engine
  // during that awaited write. To keep the control action the final persisted owner, every retiring
  // control awaits the captured engine's exact pending promise (looked up by object identity) after
  // setting the stop mark + cancelling reconnect and BEFORE its teardown / final DISCONNECTED write
  // / parent-row deletion. Settlement and removal are identity-checked on both {engine, promise} so
  // a delayed INITIALIZING for engine A can never be awaited as / delete the entry of a replacement
  // engine B the control action did not capture.
  private readonly pendingInitialStatuses = new Map<string, { engine: IWhatsAppEngine; promise: Promise<unknown> }>();

  // The engine an operator-initiated teardown (stop/logout/forceKill) is currently retiring, keyed
  // by id and holding the EXACT instance. An adapter reports DISCONNECTED synchronously on entry to
  // its teardown, before the engine is evicted (whatsapp-web.js then awaits browser.close(), which
  // takes seconds), so that report is announced while GET /sessions still answers
  // `engineLoaded: true`, and the verb's own DISCONNECTED write afterwards is dropped by the
  // broadcaster's de-dup, leaving the corrected view unannounced. The wiring consults this to skip
  // the engine-driven DISCONNECTED for the instance being torn down; the verb announces it after the
  // eviction. Identity-keyed, never on the id alone: a replacement engine from a concurrent start()
  // must still announce, and a mark outliving a refused verb must not mute a later real disconnect.
  // A start or reconnect retiring the engine it just launched marks it too (retireLaunchedEngine): the
  // claim it would be written under may be a peer's by then, so that verb writes the status itself, on
  // a row that is still this node's or has no owner.
  private readonly operatorTeardowns = new Map<string, IWhatsAppEngine>();

  // The engines this node retired, while it owned their session, by a stop, a force-kill, a shutdown, a terminal failure
  // (an engine error, a reconnect with no attempt left) or a reconnect that replaced them, by session and held weakly.
  // Their account stays linked, so a store write one of them hands on once the database refused it is still the
  // session's (see SessionEngineWiringHost.keepsRetired). Dropped when the session is deleted, when its claim is lost to
  // a peer, and when an engine of it clears an unlink.
  private readonly keepingRetired = new Map<string, WeakSet<IWhatsAppEngine>>();

  // The engines that failed for good and are evicted once the messages they handed over are stored, by session.
  private readonly failedEvictions = new Map<string, { engine: IWhatsAppEngine; done: Promise<void> }>();
  // Engines that have reached READY at least once. Monotonic per engine instance: a transient
  // disconnect clears reconnectState.readyAt, so clearPairedNodeAfterRelink checks this set
  // instead of readyAt to avoid wiping freshly persisted paired-node affinity.
  private readonly everReadyEngines = new WeakSet<IWhatsAppEngine>();

  // The ONE-SHOT budget for an automatic stuck-auth credential reset, hoisted out of the adapter
  // instance and keyed by session id. recoverFromStuckAuth() (a generation that authenticated but
  // never reached readiness) claims this synchronously before it wipes LocalAuth; a claim returns true
  // EXACTLY once per episode. Automatic reconnects build a FRESH adapter, so an instance-local budget
  // would reset every generation and wipe credentials forever (the QR -> timeout -> clear loop). The
  // session owns the budget so it survives across reconnect generations within one episode.
  //
  // Cleared ONLY on: an accepted top-level start() (after the duplicate/cap/name-fence checks pass,
  // just before initializeEngine — boot auto-start uses the same method); onReady (recovery proved
  // successful); and a COMMITTED delete (after the parent transaction). NOT cleared on a rejected
  // start, executeReconnect, disconnect, QR, auth failure, engine replacement, or a failed/409 delete.
  private readonly stuckAuthRecoveryUsed = new Set<string>();
  // The QR code last recorded in the audit log per session and the readers it was recorded for, so a client
  // polling one code writes one row. At most one entry per session, dropped when it authenticates and when
  // its engine retires (stop, delete, replacement).
  private readonly auditedQr = new Map<string, { qr: string; readers: Set<string> }>();
  // Moved each time this node records a terminal unlink of a session it owns. A start or an engine holding the
  // binding it read before the move treats it as gone, instead of depending on when the row write lands.
  private readonly bindingEpochs = new Map<string, number>();
  // The writes of a session's phone binding (an unlink's clear, the number and push name a READY links, the synced push
  // name, a logout's clear) are issued in order, and a row read that acts on the phone waits for them, so it cannot
  // return the binding they replace.
  private readonly phoneWrites = new PhoneWrites();
  /** The session row writes the database refused, kept until it answers (see SessionRows). */
  readonly rows: SessionRows;

  constructor(
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @InjectDataSource('data')
    private readonly dataSource: DataSource,
    // messageRepository is NOT injected here (SessionService keeps its own): delete()'s
    // cascade goes through the transaction manager (manager.delete), never the repository.
    private readonly engineFactory: EngineFactory,
    private readonly engineRegistry: EngineRegistry,
    private readonly watchdog: SessionLivenessWatchdog,
    private readonly messages: MessageProjector,
    private readonly sessionErrors: SessionErrorStore,
    private readonly sessionRestrictions: SessionRestrictionStore,
    private readonly presence: PresenceStore,
    private readonly eventsGateway: EventsGateway,
    private readonly webhookService: WebhookService,
    private readonly hookManager: HookManager,
    private readonly statusStore: StatusStoreService,
    @Optional()
    private readonly configService?: ConfigService,
    // Draining flag (set on a termination signal or an admin restart). Used to suppress a mid-shutdown
    // reconnect that would launch a fresh Chromium racing the shutdown teardown. @Optional so the
    // service degrades to today's behaviour if it is ever constructed without the (global) LoggerModule.
    @Optional()
    private readonly shutdownService?: ShutdownService,
    // @Optional so the existing spec constructions keep working. AuditModule is @Global, so a
    // running gateway always has it.
    @Optional()
    private readonly auditService?: AuditService,
    // @Optional for the same reason as the three above: direct-construction specs omit it, and an
    // absent ownership service means a single-process deployment where every session is ours. The
    // ownsSession() default below therefore has to be TRUE, not false.
    @Optional()
    private readonly ownership?: SessionOwnershipService,
    // @Optional for the direct-construction specs; EngineModule is @Global, so a running gateway has it.
    @Optional()
    lidMappingStore?: LidMappingStoreService,
  ) {
    // The lid table may not import the audit log, so its second-lid reports are written to it from here.
    lidMappingStore?.onSecondLid(({ phone, previousLid, newLid, sessionId }) => {
      void this.auditService?.logWarn(AuditAction.PHONE_SECOND_LID_REPORTED, {
        sessionId: sessionId ?? undefined,
        metadata: { phone, previousLid, newLid },
        errorMessage:
          `Phone ${phone} was reported under privacy id ${newLid} while ${previousLid} still maps to it. ` +
          'Review the API keys whose allowed chats name either id or this number.',
      });
    });
    this.engineRegistry.onRetire(id => this.auditedQr.delete(id));
    // The fence Maps are handed over BY REFERENCE: they stay lifecycle fields (specs poke them
    // through the lifecycle), while the fence logic operates on the same instances.
    this.fences = new SessionLifecycleFences({
      engines: this.engineRegistry,
      pendingTeardowns: this.pendingTeardowns,
      pendingInitialStatuses: this.pendingInitialStatuses,
      logger: this.logger,
    });
    const recovery = this.webhookService.recoveryQueue?.();
    this.rows = new SessionRows({
      repository: this.sessionRepository,
      queue: recovery instanceof RecoveryQueue ? recovery : undefined,
      ownership: this.ownership,
      logger: this.logger,
      announce: (id, status) => this.broadcaster.announce(id, status),
    });
    this.broadcaster = new SessionStatusBroadcaster({
      sessionRepository: this.sessionRepository,
      eventsGateway: this.eventsGateway,
      webhookService: this.webhookService,
      logger: this.logger,
      rows: this.rows,
    });
    this.leafEvents = new SessionEngineLeafEvents({
      sessionRepository: this.sessionRepository,
      eventsGateway: this.eventsGateway,
      webhookService: this.webhookService,
      configService: this.configService,
      statusStore: this.statusStore,
      logger: this.logger,
    });
    this.eventWiring = new SessionEngineEventWiring({ logger: this.logger });
    // The wiring host is built ONCE here: arrow closures bind the live methods/state (never a
    // stale copy — specs replace some deps at runtime), and the leaf deps are handed over by
    // reference. Every closure is a deliberately NON-async passthrough returning the callee's own
    // promise object untouched (the Task-1 delegate rule: an `async` wrapper would adopt the inner
    // promise and add settlement hops the retirement-race specs assert against).
    this.wiringHost = {
      isLiveEngine: (id, engine) => this.isLiveEngine(id, engine),
      isOperatorTeardown: (id, engine) => this.operatorTeardowns.get(id) === engine,
      ownsSession: id => this.ownsSession(id),
      keepsRetired: (id, engine) =>
        !this.ownership?.hasLostLease?.(id) && this.keepingRetired.get(id)?.has(engine) === true,
      forgetRetired: id => {
        this.keepingRetired.delete(id);
      },
      hasOwnership: () => Boolean(this.ownership),
      confirmRowOwnership: id => this.confirmRowOwnership(id),
      handleEngineReady: (id, engine, phone, pushName) => this.handleEngineReady(id, engine, phone, pushName),
      handleEnginePushName: (id, engine, pushName) => this.handleEnginePushName(id, engine, pushName),
      rejectRebind: (id, engine, sessionName, previousPhone, incomingPhone) =>
        this.rejectRebind(id, engine, sessionName, previousPhone, incomingPhone),
      handleEngineDisconnected: (id, engine, reason) => this.handleEngineDisconnected(id, engine, reason),
      reportDroppedUnlink: (id, reason) => this.reportDroppedUnlink(id, reason),
      bindingEpoch: id => this.bindingEpochs.get(id) ?? 0,
      updateStatus: (id, status) => this.updateStatus(id, status, { ownerNodeId: this.ownership?.nodeId }),
      cancelReconnect: id => this.cancelReconnect(id),
      endReadyStretch: id => this.endReadyStretch(id),
      parkReconnectInitFailure: (id, run, reason) => this.parkReconnectInitFailure(id, run, reason),
      // An engine failure (a replaced connection, a 403 close) leaves the account linked; one that cleared the account's
      // stores first keeps nothing all the same (see keeps in SessionEngineEventWiring).
      evictAndForceDestroy: (id, engine) => this.evictFailedEngine(id, engine),
      trackPendingCredentialTeardown: (sessionName, raw) => this.trackPendingCredentialTeardown(sessionName, raw),
      reportRestrictionLifted: (id, lifted) => this.reportRestrictionLifted(id, lifted),
      claimStuckAuthRecovery: (id, engine) => {
        // SYNCHRONOUS atomic claim for the one-shot automatic credential-reset budget. The adapter
        // calls this right before it would wipe LocalAuth (recoverFromStuckAuth); a denial makes the
        // adapter fail terminally WITHOUT touching the auth dir. Two guards, in order:
        //  1. the captured engine must still be the live owner — a stale generation (superseded by a
        //     reconnect/restart) must never spend the budget for the current owner;
        //  2. the session id must not already be in the Set — the budget is one claim per episode.
        // Synchronous on purpose: the race between the stuck-auth timeout and a concurrent
        // start()/reconnect is decided within a single event-loop turn (no await between the checks
        // and the Set mutation).
        if (!this.isLiveEngine(id, engine)) return false;
        if (this.stuckAuthRecoveryUsed.has(id)) return false;
        this.stuckAuthRecoveryUsed.add(id);
        return true;
      },
      messages: this.messages,
      sessionErrors: this.sessionErrors,
      sessionRestrictions: this.sessionRestrictions,
      presence: this.presence,
      auditService: this.auditService,
      webhookService: this.webhookService,
      eventsGateway: this.eventsGateway,
      hookManager: this.hookManager,
      leafEvents: this.leafEvents,
    };
    // The controls host wires the extracted control verbs: the dependency values are captured at
    // construction, the shared Sets/Maps and the Task-1 units go over BY REFERENCE (specs poke them
    // through the lifecycle), `dataSource` is a LIVE closure (specs replace it on the instance at
    // runtime — delete()'s transaction must read the current value at call time), and the core
    // call-ins are NON-async passthrough closures (the Task-1 delegate rule above).
    this.controls = new SessionEngineControls({
      ownsSession: (id: string) => this.ownsSession(id),
      isClosed: () => this.closed,
      sessionRepository: this.sessionRepository,
      engineFactory: this.engineFactory,
      engines: this.engineRegistry,
      sessionErrors: this.sessionErrors,
      sessionRestrictions: this.sessionRestrictions,
      presence: this.presence,
      projector: this.messages,
      hookManager: this.hookManager,
      configService: this.configService,
      logger: this.logger,
      dataSource: () => this.dataSource,
      fences: this.fences,
      broadcaster: this.broadcaster,
      rows: this.rows,
      cancelReconnect: id => this.cancelReconnect(id),
      hasEngineBeenReady: engine => this.everReadyEngines.has(engine),
      initializeEngine: (id, session) => this.initializeEngine(id, session),
      executeReconnect: (id, session, state) => this.executeReconnect(id, session, state),
      isSessionRetired: id => this.isSessionRetired(id),
      nodeId: this.ownership?.nodeId,
      ownsPairing: this.ownership ? row => this.ownership!.ownsPairing(row) : undefined,
      bindingEpoch: id => this.bindingEpochs.get(id) ?? 0,
      failedEviction: id => this.failedEvictions.get(id)?.done,
      forgetBindingEpoch: id => {
        this.bindingEpochs.delete(id);
        this.phoneWrites.forget(id);
        this.rows.forget(id);
        this.keepingRetired.delete(id);
        this.eventWiring.forget(id);
        this.watchdog.clear(id);
      },
      retireKeeping: (id, engine) => this.retireKeeping(id, engine),
      forgetClaim: (id, ownsClaim) => this.ownership?.forget(id, ownsClaim),
      readAfterPhoneWrites: (id, read) => this.phoneWrites.readSettled(id, read),
      writePhone: (id, write) => this.phoneWrites.run(id, write),
      prepareStart: (id, desiredState) => this.prepareStart(id, desiredState),
      purgeAuthDirsIfDeleted: id => this.purgeAuthDirsIfDeleted(id),
      updateStatus: (id, status, options) =>
        this.updateStatus(id, status, {
          ownerNodeId: this.ownership?.nodeId,
          allowUnowned: options?.allowUnowned,
        }),
      stoppingSessions: this.stoppingSessions,
      operatorTeardowns: this.operatorTeardowns,
      reconnectStates: this.reconnectStates,
      stuckAuthRecoveryUsed: this.stuckAuthRecoveryUsed,
      initializingSessions: this.initializingSessions,
    });
  }

  // --- Control-verb delegates (SessionEngineControls) ------------------------------------------
  // The 7 public control verbs forward onto the extracted unit, so SessionService's public API
  // path (and every spec calling the verbs on the lifecycle) stays byte-identical. The method
  // contracts (docblocks — including logout's 502 contract and delete's transaction-flow comments)
  // moved to session-engine-controls.ts with the bodies. These forwarders are deliberately
  // NON-async: they return the unit's own promise object untouched, preserving the exact microtask
  // settlement profile the inline methods had (the Task-1 delegate rule above).

  /** Delegate: SessionEngineControls.start. */
  start(
    id: string,
    options?: { explicit?: boolean; relink?: boolean; reconnectOnFailure?: boolean; stoppedSince?: () => boolean },
  ): Promise<Session> {
    return this.controls.start(id, options);
  }

  /** Whether this node's local auth volume holds persisted credentials for `id` under the active engine. */
  hasLocalCredentials(id: string): boolean {
    return this.engineFactory.hasAuthCredentials(id);
  }

  /** Whether the wired EngineFactory exposes credential fingerprinting for superseded-credential checks. */
  hasCredentialFingerprint(): boolean {
    return typeof this.engineFactory.credentialFingerprint === 'function';
  }

  /** Classify local credentials for `id` against the session row's recorded pairing fingerprint. */
  credentialState(id: string, row: CredentialStateRow): CredentialState {
    return credentialState(this.engineFactory, id, row);
  }

  /** Delegate: SessionEngineControls.stop. */
  stop(id: string, hooks?: StopHooks): Promise<Session> {
    return this.controls.stop(id, hooks);
  }

  /** Delegate: SessionEngineControls.logout. */
  logout(id: string, hooks?: StopHooks): Promise<Session> {
    return this.controls.logout(id, hooks);
  }

  /** Delegate: SessionEngineControls.forceKill. */
  forceKill(id: string, hooks?: StopHooks): Promise<Session> {
    return this.controls.forceKill(id, hooks);
  }

  /** Delegate: SessionEngineControls.delete. */
  delete(id: string, hooks?: StopHooks): Promise<void> {
    return this.controls.delete(id, hooks);
  }

  /** Delegate: SessionEngineControls.forgetSession. */
  forgetSession(id: string): void {
    this.controls.forgetSession(id);
  }

  /**
   * True the first time `reader` is handed `qr` for `id`; false while `qr` is the code last recorded for that
   * session and `reader` is one it was recorded for.
   */
  claimQrAudit(id: string, qr: string, reader: string): boolean {
    const recorded = this.auditedQr.get(id);
    const readers = recorded?.qr === qr ? recorded.readers : new Set<string>();
    if (readers.has(reader)) return false;
    // Kept only for a live engine, whose retirement drops it: a read that outlived its engine leaves nothing.
    if (this.engines.has(id)) {
      // A reader past the cap is not remembered, so each of its reads is recorded rather than none.
      if (readers.size < QR_AUDIT_READERS_PER_CODE) readers.add(reader);
      this.auditedQr.set(id, { qr, readers });
    }
    return true;
  }

  /** Undoes claimQrAudit for a row that could not be written, so the reader's next read writes it. */
  releaseQrAudit(id: string, qr: string, reader: string): void {
    const recorded = this.auditedQr.get(id);
    if (recorded?.qr === qr) recorded.readers.delete(reader);
  }

  /** Delegate: SessionEngineControls.holdDelete. */
  holdDelete(id: string): () => void {
    return this.controls.holdDelete(id);
  }

  /** Delegate: SessionEngineControls.refuseDeleteDuringRestore. */
  refuseDeleteDuringRestore(id: string, manager?: EntityManager): Promise<void> | undefined {
    return this.controls.refuseDeleteDuringRestore(id, manager);
  }

  /**
   * Delegate: SessionEngineControls.shutdown. Once the engines are gone, one bounded pass writes what the database
   * refused while it was away (see MessageProjector.settleParkedChanges).
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const id of [...this.reconnectStates.keys()]) {
      this.cancelReconnect(id);
    }
    try {
      await this.controls.shutdown();
    } finally {
      await this.messages.settleParkedChanges(PARKED_CHANGES_SHUTDOWN_PASS_MS);
    }
  }

  /**
   * Delegate: SessionEngineControls.stopOrphanEngines. Its sessions were lost to a peer or are being replaced by an
   * import: no engine retired before keeps for them any more (see keepingRetired).
   */
  stopOrphanEngines(sessionIds: string[]): Promise<{ stopped: string[]; notRunning: string[]; failed: string[] }> {
    for (const id of sessionIds) this.keepingRetired.delete(id);
    return this.controls.stopOrphanEngines(sessionIds);
  }

  /** Note `engine` in keepingRetired as it retires, while it is still the live one and this node owns its session. */
  private retireKeeping(id: string, engine: IWhatsAppEngine): void {
    if (!this.isLiveEngine(id, engine) || !this.ownsSession(id)) return;
    let retired = this.keepingRetired.get(id);
    if (!retired) this.keepingRetired.set(id, (retired = new WeakSet()));
    retired.add(engine);
  }

  /**
   * Evict an engine that failed for good. As in stop(), a message it had already handed over is stored first: the engine
   * stays registered for that long, its later events are ignored, and a start waits (see failedEvictions).
   */
  private evictFailedEngine(id: string, engine: IWhatsAppEngine): void {
    this.retireKeeping(id, engine);
    if (!this.messages.hasInboundCommits?.(id)) return this.evictAndForceDestroy(id, engine);
    const done = this.messages.drainInboundCommits(id, INBOUND_COMMIT_DRAIN_STOP_MS).then(() => {
      if (this.failedEvictions.get(id)?.engine === engine) this.failedEvictions.delete(id);
      // A stop, force-kill or delete that came meanwhile has torn it down already.
      if (this.isLiveEngine(id, engine)) this.evictAndForceDestroy(id, engine);
    });
    this.failedEvictions.set(id, { engine, done });
  }

  // --- Fence delegates (SessionLifecycleFences) ------------------------------------------------
  // Same-named, same-signature forwarders onto the extracted unit, so every existing call site
  // below — and the spec invoking `trackPendingCredentialTeardown` by name — stays byte-identical.
  // The method contracts (docblocks) moved to session-lifecycle-fences.ts with the bodies.
  // These forwarders are deliberately NON-async: they return the unit's own promise object
  // untouched, so callers observe the exact microtask settlement profile the inline methods had
  // (an `async` wrapper would adopt the inner promise and add settlement hops, which the
  // pre-initialize retirement-race specs assert against).

  /** Delegate: SessionLifecycleFences.teardownEngineSafely. */
  private teardownEngineSafely(
    sessionId: string,
    engine: IWhatsAppEngine,
    teardown: (e: IWhatsAppEngine) => Promise<void>,
    label: 'destroy' | 'disconnect' | 'force-destroy' | 'logout',
    sessionName?: string,
  ): Promise<boolean> {
    return this.fences.teardownEngineSafely(sessionId, engine, teardown, label, sessionName);
  }

  /** Delegate: SessionLifecycleFences.trackPendingCredentialTeardown. */
  private trackPendingCredentialTeardown(sessionName: string, raw: Promise<void>): void {
    this.fences.trackPendingCredentialTeardown(sessionName, raw);
  }

  /** Delegate: SessionLifecycleFences.awaitPendingTeardown. */
  private awaitPendingTeardown(sessionName: string): Promise<void> {
    return this.fences.awaitPendingTeardown(sessionName);
  }

  /** Delegate: SessionLifecycleFences.evictAndForceDestroy. */
  private evictAndForceDestroy(id: string, engine: IWhatsAppEngine): void {
    this.fences.evictAndForceDestroy(id, engine);
  }

  /**
   * Set the tearing-down mark synchronously, before any awaited work a retiring control performs.
   *
   * The pre-initialize retirement race turns on this mark being visible to initializeEngine's
   * post-INITIALIZING stop-mark check by the time that awaited DB write settles. stop()/delete()
   * both add the mark internally, but only AFTER their own first await (requireSession /
   * awaitPendingTeardown), and the ownership fence added another await ahead of them — so the mark
   * could land after the window it guards. Exposing it lets SessionService set it at true entry,
   * with nothing awaited in between; a mark left behind by a request that then refuses (a 409) is
   * harmless and is cleared by the next start(), which is what the mark is designed for.
   */
  markStopping(id: string): number {
    return this.stoppingSessions.hold(id);
  }

  /** The operation that held the mark markStopping() returned is done: the mark stays as finished state. */
  settleStopping(id: string, stamp: number | undefined): void {
    if (stamp !== undefined) this.stoppingSessions.settle(id, stamp);
  }

  /** Drop the marks of operations that are done on a session with no row; marks of operations in flight stay. */
  clearFinishedStops(id: string): void {
    this.stoppingSessions.dropFinished(id);
  }

  /**
   * Drop a mark set by markStopping().
   *
   * The "harmless, cleared by the next start()" reasoning above holds only while a session row
   * exists. start() and delete() clear the mark after their own requireSession, so for an id that
   * has no row neither reclamation path is reachable and the entry would outlive the process. Used
   * by SessionService for that case and for a request that fails before it acts (a failed ownership read or claim,
   * a failed stop record); a refusal against a real session still leaves its mark. With the stamp markStopping()
   * returned it drops that mark alone: a later stop or delete of the same session holds a mark of its own, which
   * this call must not take from it.
   */
  clearStopping(id: string, stamp?: number): void {
    if (stamp === undefined) this.stoppingSessions.delete(id);
    else this.stoppingSessions.deleteStamped(id, stamp);
  }

  /**
   * True while this process still has anything alive for the session: a registered engine, an
   * in-flight start(), reconnect state whose armed/executing attempt will re-register one, or a
   * delete still running (its engine is gone by then, but a peer that adopted the lapsed lease
   * would start the session being deleted).
   * The ownership heartbeat consults this so a claim that no longer covers an engine stops being
   * renewed and can lapse for a peer to adopt; the service-level release paths consult it so an
   * "already starting/started" refusal never releases a session this node genuinely runs.
   */
  isEngineActive(id: string): boolean {
    if (this.engines.has(id) || this.initializingSessions.has(id) || this.controls.isDeleting(id)) return true;
    // Reconnect state counts only while an attempt is actually pending: a timer armed by
    // scheduleReconnect, or one that has fired and is running executeReconnect (which has already
    // counted its attempt). The entry start() creates up
    // front — {attempts: 0, timer: null} — is dormant: a start that then failed leaves nothing
    // that will ever re-register an engine, and treating it as liveness would pin the claim to
    // this node forever. So is a state whose last event was READY: its streak survives for the
    // stability window, but nothing is pending until the next drop arms a timer.
    const reconnect = this.reconnectStates.get(id);
    return reconnect != null && isReconnectPending(reconnect);
  }

  /** Sessions holding a MAX_CONCURRENT_SESSIONS slot: engines, init reservations and pending relaunches. */
  startSlotHolders(): Set<string> {
    return startSlotHolders(this.engines, this.reconnectStates);
  }

  /** Whether the last READY stretch lasted STABLE_READY_MS, measured to where it ended (or to now). */
  private readyStretchHeld(state: ReconnectState): boolean {
    return state.readyAt !== undefined && (state.readyEndedAt ?? Date.now()) - state.readyAt >= STABLE_READY_MS;
  }

  /**
   * The live engine left READY without a drop the gateway handles (it reports the new state itself,
   * e.g. a Baileys in-engine reconnect). Records when the READY stretch ended; readyAt stays set, so
   * isEngineActive does not read the session as a pending gateway reconnect.
   */
  endReadyStretch(id: string): void {
    const state = this.reconnectStates.get(id);
    if (state?.readyAt !== undefined && state.readyEndedAt === undefined) state.readyEndedAt = Date.now();
  }

  // --- Leaf-event delegates (SessionEngineLeafEvents) ------------------------------------------
  // Same-named, same-signature forwarders onto the extracted unit, so handleEngineReady's call
  // site stays byte-identical (the wiring reaches the unit directly through host.leafEvents).
  // The method contracts (docblocks) moved to session-engine-leaf-events.ts with the bodies.
  // The promise-returning forwarders are deliberately NON-async (the Task-1 rule above).

  /** Delegate: SessionEngineLeafEvents.seedStatuses. */
  private seedStatuses(sessionId: string, engine: IWhatsAppEngine): Promise<void> {
    return this.leafEvents.seedStatuses(sessionId, engine);
  }

  /**
   * True only while `engine` is still the live engine registered for `id`. Each callback below
   * captures its own engine instance; once the session is stopped (engine removed from the map) or
   * restarted/reconnected (engine replaced), a late callback from the superseded engine must not
   * mutate the session that now belongs to a different — or no — engine. The registry is the
   * single source of truth for the active engine, so identity comparison closes both the
   * post-stop and the stale-generation (stop→start / reconnect-replace) windows the one-shot
   * post-init guard does not cover. An engine that failed for good and only waits for its messages to
   * be stored is registered but no longer live (see evictFailedEngine).
   */
  private isLiveEngine(id: string, engine: IWhatsAppEngine): boolean {
    return this.engines.isLive(id, engine) && this.failedEvictions.get(id)?.engine !== engine;
  }

  /**
   * May this node still write for `id`? Orthogonal to isLiveEngine, and both are required before a
   * status is persisted from an engine callback.
   *
   * A lease can lapse while the process is perfectly healthy — a slow query is enough. The heartbeat
   * notices at its next tick and tears the local engine down, but until that finishes isLiveEngine
   * is still true, so a dying generation can persist a status onto a row a peer now owns. FAILED is
   * the expensive one: it is excluded from the boot reset AND from the takeover sweep, so a session
   * pushed into it is out of every automatic recovery path on every node until an operator acts.
   *
   * Defaults TRUE only when no ownership service is wired, which in practice means a
   * direct-construction spec — the service is an unconditional SessionModule provider, so a running
   * gateway always has one and this fence is live single-node too.
   *
   * SCOPE: Every engine-driven status and metadata write is both gated on `ownsSession(id)` and
   * SQL-fenced on `{ id, nodeId: this.ownership.nodeId }` when ownership is wired, closing the
   * point-in-time TOCTOU window where `owned` is still true in memory after a peer has already
   * claimed the row in the database. That covers event-wiring `persistStatus` (`onQRCode`,
   * `onStateChanged`, `onError`), `initializeEngine`'s `INITIALIZING`, `handleEngineReady`'s
   * status/phone/pushName writes, `handleEngineDisconnected`'s `DISCONNECTED`, `handleEnginePushName`,
   * `rejectRebind`, exhausted-reconnect `FAILED`, start-failure `FAILED`, and `recordTerminalUnlink`.
   * Retirement/cleanup paths where the claim may already have been released (`stop`, `logout`,
   * `forceKill`, init-timeout eviction, retired-engine unlink) allow `{ id, nodeId } OR { id, nodeId: IsNull() }`.
   * When a fenced DB update affects 0 rows, `SessionStatusBroadcaster.updateStatus` and the ready /
   * disconnect handlers skip external webhooks, WebSocket events, and hooks as well.
   */
  private ownsSession(id: string): boolean {
    return nodeOwnsSession(this.ownership, id);
  }

  /**
   * SQL criteria fencing a row update on this node's ownership when SessionOwnershipService is wired.
   * Live-engine callbacks use strict `{ id, nodeId }`; retirement/cleanup paths where the claim may
   * already have been released pass `allowUnowned = true` to include `nodeId IS NULL`.
   */
  private ownedRowWhere(
    id: string,
    allowUnowned = false,
  ): string | FindOptionsWhere<Session> | FindOptionsWhere<Session>[] {
    const nodeId = this.ownership?.nodeId;
    if (nodeId === undefined) return id;
    return allowUnowned
      ? [
          { id, nodeId },
          { id, nodeId: IsNull() },
        ]
      : { id, nodeId };
  }

  /**
   * Confirms against the database that this node still holds a live claim on `id` before firing
   * external notifications on callbacks that do not issue their own fenced row UPDATE. A read that
   * fails proves nothing about the owner, as a failed write does not: this node's own claim answers.
   */
  private async confirmRowOwnership(id: string): Promise<boolean> {
    if (!this.ownsSession(id)) return false;
    if (!this.ownership) return true;
    try {
      return await this.ownership.hasLiveOwnClaim(id);
    } catch (error) {
      this.logger.warn('Failed to confirm row ownership before emitting engine side effects', {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return this.ownsSession(id);
    }
  }

  private async initializeEngine(id: string, session: Session): Promise<void> {
    const bindingEpoch = this.bindingEpochs.get(id) ?? 0;
    // A stop that landed before this engine exists had nothing to tear down and already wrote its
    // DISCONNECTED; registering now would overwrite it with INITIALIZING and then retire. start()
    // clears its own mark and executeReconnect checks it on entry, so a mark seen here always came
    // from a later stop, force-kill, logout or delete. Checked before `closed`: start() answers a
    // retired start as the stop or delete, never as a 503 a client would replay after the restart.
    if (this.stoppingSessions.has(id)) return;
    // shutdown() destroys only the engines registered when it starts. A start or a transient retry
    // still on its way here would register one nothing tears down, so it fails instead; its caller
    // releases the claim. A 503 is not a transient launch failure, so it is not retried.
    if (this.closed) {
      throw new ServerShuttingDownException();
    }
    this.logger.log(`Initializing engine for session: ${session.name}`, {
      sessionId: id,
      action: 'engine_init',
      proxyEnabled: !!session.proxyUrl,
    });

    // The engine is keyed by the session UUID, not its name: names are unique case-sensitively, so
    // two rows differing only in case shared one auth directory on a case-insensitive filesystem
    // (#1597). SessionAuthDirMigration renames the legacy name-keyed directories at boot.
    const engine = this.engineFactory.create({
      sessionId: id,
      dbSessionId: id,
      proxyUrl: session.proxyUrl || undefined,
      proxyType: session.proxyType || undefined,
    });
    // The proxy is registered with the engine, not re-read from the row later: it is the egress this
    // engine will use until it is replaced, and a fetch made on the session's behalf must match it.
    this.engines.set(id, engine, session.proxyUrl || undefined);
    // Presence subscriptions live on the socket, so a fresh engine has none — whatever the previous
    // connection last reported is now unverifiable and would be served as if it were current.
    this.presence.clear(id);
    // Clear any prior failure reason before a fresh start. A recorded account restriction is
    // deliberately NOT cleared here: it describes the account, not this attempt, so a restart does
    // not resolve it — and clearing it per attempt would make it flicker off and on through a
    // reconnect loop, re-announcing one unchanged block on every pass. It is dropped where it is
    // actually disproved (handleEngineReady) or reported lifted.
    this.sessionErrors.clear(id);

    // Mark INITIALIZING before engine.initialize(): the engine drives status forward
    // (QR_READY -> AUTHENTICATING -> READY) through the callbacks below while it
    // initializes, so writing INITIALIZING afterwards would clobber that progress.
    //
    // The INITIALIZING write is awaited here, and a lifecycle control (stop/logout/delete/forceKill)
    // can retire this engine during that await. To keep the control action the final persisted owner,
    // the in-flight write is tracked in pendingInitialStatuses (carrying this exact engine) so each
    // retiring control can await ITS captured engine's write before its own final mutation. After the
    // await, ownership is re-validated by object identity + the synchronous stop mark before the
    // adapter is allowed to initialize — a retired engine must never reach initialize() (which would
    // re-arm a torn-down adapter and open an untracked socket).
    const initialStatusPromise = this.ownsSession(id)
      ? this.updateStatus(id, SessionStatus.INITIALIZING, {
          ownerNodeId: this.ownership?.nodeId,
          canAnnounce: () =>
            !this.closed && this.isLiveEngine(id, engine) && !this.stoppingSessions.has(id) && this.ownsSession(id),
        })
      : Promise.resolve(false);
    this.pendingInitialStatuses.set(id, { engine, promise: initialStatusPromise });
    try {
      await initialStatusPromise;
    } finally {
      // Remove ONLY this engine's entry: a replacement created by a concurrent start()/reconnect
      // (different engine object) must not have its pending entry evicted by this settlement.
      const pending = this.pendingInitialStatuses.get(id);
      if (pending && pending.engine === engine && pending.promise === initialStatusPromise) {
        this.pendingInitialStatuses.delete(id);
      }
    }

    // After the awaited DB write, re-validate ownership before scheduling initialization. The stop
    // mark is set synchronously by every retiring control BEFORE it awaits this engine's pending
    // write, so checking it here (no DB read on the healthy path) closes the pre-initialize window
    // without changing reconnect-when-reload-fails semantics. isLiveEngine guards the stop-mark-less
    // timeout path and any replacement. There is intentionally NO await between these checks and
    // engine.initialize() below — an intervening await would re-open the retirement window, and it is
    // also why ONE isLiveEngine check is enough: the two guards are separated by a synchronous Set
    // lookup, so nothing can swap the engine between them (a second, identical check used to sit
    // after the stop mark and could never disagree with this one). `closed` covers an engine that
    // shutdown() is already destroying: it stays registered until every destroy settles. Returned,
    // not thrown: start()'s failure path would force-destroy the engine shutdown is destroying. start()
    // answers 503 past that path instead.
    if (this.closed || !this.isLiveEngine(id, engine)) {
      return;
    }
    if (this.stoppingSessions.has(id)) {
      return;
    }

    // The callback table moved to SessionEngineEventWiring (session-engine-event-wiring.ts):
    // per-callback liveness gating (five callbacks are deliberately UNGATED), every nested call's
    // order, and the synchronous one-shot stuck-auth claim are preserved there, reaching the
    // lifecycle's live methods/state through the wiringHost built in the constructor.
    // `session.name` is handed over as the immutable snapshot onCredentialTeardownStarted keys on.
    // An unlink recorded while the INITIALIZING write was pending cleared the binding this snapshot still carries.
    const previousPhone = (this.bindingEpochs.get(id) ?? 0) === bindingEpoch ? (session.phone ?? null) : null;
    const initPromise = engine.initialize(
      this.eventWiring.buildCallbacks(id, engine, session.name, this.wiringHost, previousPhone),
    );

    // engine.initialize() launches Chromium and navigates to WhatsApp Web with no internal timeout:
    // whatsapp-web.js calls page.goto(..., { timeout: 0 }) and its web-version-cache fetch has none
    // either. If the browser stalls under container memory pressure (observed in prod: a session
    // wedged in INITIALIZING with no error logged and GET /sessions/:id/qr 400ing forever), or if
    // WhatsApp Web is simply unreachable so the navigation never completes, this await never settles.
    // Race it against a deadline so a wedged init fails fast instead.
    //
    // ONLY the timeout case mutates state here. A REAL rejection (e.g. Chromium can't launch) must
    // propagate untouched so start()'s catch keeps owning FAILED+reason (the diagnosability #600/#631
    // added) — pre-deleting the engine and writing DISCONNECTED here would make start()'s
    // `engines.get(id)` return undefined, skip its FAILED write, and hide the failure reason.
    // The deadline must clear the auth wait an engine runs INSIDE initialize(), or it would SIGKILL a
    // legitimately slow init mid-auth — see resolveEngineInitTimeoutMs for the derivation.
    const engineInitTimeoutMs = resolveEngineInitTimeoutMs();
    // Promise.race can't cancel the losing promise, so swallow a late rejection from initPromise.
    initPromise.catch(() => undefined);

    let initTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        initPromise,
        new Promise<never>((_, reject) => {
          initTimer = setTimeout(() => reject(new EngineInitTimeoutError(engineInitTimeoutMs)), engineInitTimeoutMs);
        }),
      ]);
    } catch (err) {
      if (err instanceof EngineInitTimeoutError) {
        this.logger.error(`Engine initialization timed out for session ${session.name}`, undefined, {
          sessionId: id,
          action: 'engine_init_timeout',
        });
        // Evict from the map BEFORE tearing down. forceDestroy() → beginClientTeardown → setStatus
        // fires onStateChanged SYNCHRONOUSLY while the engine is still live, so isLiveEngine would
        // pass and the callback would run a redundant DISCONNECTED write against this path; removing
        // the engine first makes isLiveEngine return false. Unlike delete()/stop()/forceKill(), this
        // path has no stoppingSessions + cancelReconnect wrap to fall back on. Like
        // evictAndForceDestroy() and start()'s catch, the eviction is identity-checked (deleteIfLive):
        // a stop() + start() during a hung reconnect init may already have registered a new engine,
        // and this stale deadline must neither evict it nor overwrite its error and status. The
        // stale engine is force-destroyed either way, and the caller still gets the 504.
        //
        // Do NOT port this reorder to delete()/stop()/forceKill(): there, engines.has(id) staying
        // TRUE for the duration of the teardown await is the sole deterministic block on a concurrent
        // start() (start() clears stoppingSessions rather than rejecting on it), so delete-first would
        // open a start()-during-teardown orphan-engine window.
        const wasLive = this.isLiveEngine(id, engine) && this.engines.deleteIfLive(id, engine);
        const reconnectState = this.reconnectStates.get(id);
        const reconnectAttempt = reconnectState?.started;
        // The teardown below can outlast a stop, a start or a later reconnect attempt, whose engine and
        // status this deadline must then leave alone.
        const isCurrentTimeout = (): boolean =>
          wasLive &&
          !this.engines.has(id) &&
          this.reconnectStates.get(id) === reconnectState &&
          reconnectState?.started === reconnectAttempt;
        if (wasLive) this.sessionErrors.set(id, err.message);
        // Force-kill whatever got launched so a retry doesn't collide with an orphaned browser.
        // teardownEngineSafely is itself time-bound, so this can't wedge a second time.
        await this.teardownEngineSafely(id, engine, e => e.forceDestroy(), 'force-destroy');
        // A reconnect's own attempt leaves the row INITIALIZING, as a relaunch that rejects does: its catch arms
        // the next attempt, and the reason stored above is the lastError the backoff shows.
        if (isCurrentTimeout() && reconnectAttempt === undefined) {
          // Only on a row that is still this node's or has no owner, as retireLaunchedEngine writes: once the
          // lease was lost during this init, the row belongs to the peer that adopted it and runs its engine.
          const nodeId = this.ownership?.nodeId;
          const ours =
            nodeId === undefined
              ? id
              : [
                  { id, nodeId },
                  { id, nodeId: IsNull() },
                ];
          const live = this.rows.begin(id, 'status');
          if (live.wait) await live.wait;
          const superseded = this.rows.kept(id, 'status');
          let affected: number | undefined;
          try {
            ({ affected } = await this.sessionRepository.update(ours, { status: SessionStatus.DISCONNECTED }));
          } catch (error) {
            this.rows.keepSet(id, 'status', SessionStatus.DISCONNECTED, error, { owners: this.rows.owners(true) });
            throw error;
          } finally {
            live.end();
          }
          if (affected !== 0) this.rows.landed(id, 'status', SessionStatus.DISCONNECTED, superseded);
          // A replacement may reach READY while the database response is still pending.
          if (affected !== 0 && isCurrentTimeout()) this.broadcaster.announce(id, SessionStatus.DISCONNECTED);
        }
        // Map to a diagnostic 504 like the auth-timeout branch below, so a wedged init doesn't escape as a
        // bare 500 (#733 follow-up). This deadline covers EVERY cause and cannot tell them apart: the
        // auth-timeout below only fires once the page has LOADED (whatsapp-web.js navigates with
        // page.goto(..., { waitUntil: 'load', timeout: 0 }) and starts its authTimeoutMs poll in inject()
        // afterwards), so a navigation that hangs (an unreachable WhatsApp Web, or a proxy that accepts
        // the connection and never answers) hits this deadline too, not the auth timeout. The message must
        // name every cause and rule out none. It also says ENGINE, not browser: the deadline is
        // engine-agnostic (Baileys launches no browser), and in the hang case the browser did start.
        throw new HttpException(
          `Engine initialization timed out after ${err.timeoutMs}ms: the engine did not finish starting. ` +
            'WhatsApp Web, the network or the session proxy may be unreachable, or the browser may have ' +
            'stalled during startup (for example a container memory/resource limit). Retry the session; for ' +
            'chronically slow first boots, raise WWEBJS_AUTH_TIMEOUT_MS.',
          HttpStatus.GATEWAY_TIMEOUT,
        );
      } else if (isAuthTimeoutRejection(err)) {
        // The engine's INTERNAL auth-timeout: whatsapp-web.js throws the primitive string 'auth timeout'
        // (see ENGINE_AUTH_TIMEOUT) when its inject poll exhausts authTimeoutMs (default 30s) — the common
        // pre-QR failure when the browser launched but couldn't reach WhatsApp, e.g. a dead/unreachable
        // session proxy (#733). On a start() onError already evicted the engine + wrote FAILED before this
        // catch ran (a reconnect parked that report, and its catch evicts and retries instead), so only
        // the HTTP mapping remains: surface a diagnostic 504 instead of letting the bare string escape to
        // NestJS's default handler as a meaningless 500.
        throw new HttpException(ENGINE_AUTH_TIMEOUT_MESSAGE, HttpStatus.GATEWAY_TIMEOUT);
      }
      throw err;
    } finally {
      if (initTimer) clearTimeout(initTimer);
    }
  }

  /**
   * Refuse a ready link whose account differs from the one this session is bound to. Reached only via
   * the account-binding guard in SessionEngineEventWiring, i.e. the session already carries a phone and
   * a DIFFERENT number scanned its QR. The incoming account is never persisted: log the reason, tear
   * the wrong account's engine down (logout wipes its on-disk credentials and unlinks the device), land
   * the session in FAILED, and audit it. The original `phone` binding is deliberately left in place so
   * a subsequent stranger scan is rejected the same way, and the operator can see which number it is
   * bound to. A caller-initiated logout latches its own teardown flags on both engines, so the
   * disconnected handler (which would null the stored phone) never fires here.
   */
  private async rejectRebind(
    id: string,
    engine: IWhatsAppEngine,
    sessionName: string,
    previousPhone: string,
    incomingPhone: string,
  ): Promise<void> {
    if (!this.isLiveEngine(id, engine)) return;
    const reason =
      `Link rejected: this session is bound to ${previousPhone}, but a different WhatsApp number ` +
      `(${incomingPhone}) scanned its QR. Re-pair the original number, or delete the session to bind a new one.`;
    this.logger.warn('Rejected a QR link from a different WhatsApp account', {
      sessionId: id,
      previousPhone,
      incomingPhone,
      action: 'rebind_rejected',
    });
    // Terminal, not a flap: suppress the reconnect/re-init auto-recovery and stop the watchdog. FAILED
    // (persisted) already excludes the session from boot auto-start and the takeover sweep; a manual
    // start() clears stoppingSessions. cancelReconnect is defensive: a caller-initiated logout does not
    // schedule a reconnect, but a stray timer from before the ready must not fire against a dead engine.
    this.stoppingSessions.add(id);
    this.cancelReconnect(id);
    this.watchdog.clear(id);
    this.sessionErrors.set(id, reason);
    // Record the rejection before the teardown, so it lands even if a concurrent start() replaces the
    // engine while logout runs and the re-fence below returns early.
    void this.auditService?.logWarn(AuditAction.SESSION_REBIND_REJECTED, {
      sessionId: id,
      metadata: { previousPhone, incomingPhone },
      errorMessage: reason,
    });
    // Evicted before the logout, which can take up to its 10s deadline: every inbound callback is gated
    // on the live engine, so the refused account's messages and history sync, which arrive right after
    // the link opens, are dropped instead of stored and dispatched under this session. A start() racing
    // the logout still waits for it: the logout registers its credential fence in this same tick.
    this.engines.deleteIfLive(id, engine);
    // logout() wipes the wrong account's credentials and removes this device from that account. As a refused link: the
    // session's stores and what it keeps are the bound account's, and stay.
    await this.teardownEngineSafely(id, engine, e => e.logout({ refusedLink: true }), 'logout', sessionName);
    // Re-fence after the await, as handleEngineDisconnected does: a concurrent start() may have
    // registered an engine while logout ran. If so it must not get FAILED written over it.
    if (this.engines.has(id)) return;
    // Fenced on ownership like every engine-driven terminal write: a lapsed lease must not park a
    // peer's session unrecoverably in FAILED. Defensively caught like handleEngineReady's row write.
    if (this.ownsSession(id)) {
      await this.updateStatus(id, SessionStatus.FAILED, { ownerNodeId: this.ownership?.nodeId }).catch(err =>
        this.logger.warn('Failed to persist the rebind-rejected FAILED state', {
          sessionId: id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  /** Engine callback body, lifted out of initializeEngine so the wiring table stays readable. */
  private handleEngineReady(id: string, engine: IWhatsAppEngine, phone: string, pushName: string): void {
    if (!this.isLiveEngine(id, engine)) return;
    if (!this.ownsSession(id)) {
      this.logger.warn('Skipped ready handling for a session this node no longer owns', {
        sessionId: id,
        action: 'ready_skipped_not_owned',
      });
      return;
    }
    this.everReadyEngines.add(engine);

    // Clear any stale failure reason on success. READY also ends the pending attempt: a reconnect
    // still armed (the watchdog reported this engine, then it recovered on its own) would tear the
    // recovered engine down. Only the timer goes; the state keeps the session's reconnect settings
    // for its next drop. This READY does not reset the attempt streak: the next scheduleReconnect resets it
    // only if this READY held for STABLE_READY_MS, so a session that flaps keeps backing off.
    // Baileys fires READY again on every internal socket reopen, with no drop reported in between:
    // a previous READY that already held the window ends the streak here, before it is overwritten.
    // The stretch is measured to where it ended (readyEndedAt), so an in-engine reconnect in between
    // is not counted as READY time.
    const reconnectState = this.reconnectStates.get(id);
    if (reconnectState) {
      // The binding this READY writes is the one the episode's next attempt starts from, as the clear of an unlink is.
      if (phone && reconnectState.session) reconnectState.session = { ...reconnectState.session, phone };
      if (this.readyStretchHeld(reconnectState)) reconnectState.attempts = 0;
      reconnectState.readyAt = Date.now();
      reconnectState.readyEndedAt = undefined;
      if (reconnectState.readRetry) reconnectState.readRetry.ended = true;
      reconnectState.readRetry = undefined;
      if (reconnectState.timer) {
        clearTimeout(reconnectState.timer);
        reconnectState.timer = null;
      }
    }
    // A fresh READY stretch starts the watchdog's failure budget clean too.
    this.watchdog.clear(id);
    this.sessionErrors.clear(id);
    // READY proves any in-flight stuck-auth recovery succeeded (or none was needed), so the
    // one-shot recovery budget is re-armed for a future episode.
    this.stuckAuthRecoveryUsed.delete(id);
    this.auditedQr.delete(id);

    const emitReadyEffects = (): void => {
      this.logger.log('Session ready', {
        sessionId: id,
        phone,
        pushName,
        action: 'ready',
      });

      void this.webhookService.dispatch(id, 'session.authenticated', { sessionId: id, phone, pushName });
      this.eventsGateway.emitSessionAuthenticated(id, { phone, pushName });

      // Execute hook for ready event
      void this.hookManager.execute(
        'session:ready',
        { phone, pushName },
        {
          sessionId: id,
          source: 'Engine',
        },
      );

      // Being linked and ready is proof that a connection-level block is over: it is exactly what such
      // a block prevents. A reachout timelock survives because it never stopped the session connecting.
      const liftedByReady = this.sessionRestrictions.clearIfDisprovedByReady(id);
      if (liftedByReady) {
        this.reportRestrictionLifted(id, liftedByReady);
      }

      // Re-apply a prior PUT /presence once per open. Baileys' markOnlineOnConnect has already
      // broadcast `available` during this handshake; without this, an `available: false` the caller
      // published would not survive a transient reconnect inside the same engine. A replaced engine
      // cleared the preference in initializeEngine, so this is a no-op there. Not awaited: on
      // whatsapp-web.js the call is a page evaluate, and READY must not wait on it.
      this.reapplyOwnPresence(id);

      // Best-effort snapshot of the account's own contacts' currently-active statuses. Live status
      // posts arrive through onMessage below; this just backfills what was already up before we
      // connected. Not awaited: onReady must not block on it.
      if (isStatusSeedOnReadyEnabled()) {
        void this.seedStatuses(id, engine);
      } else {
        this.logger.debug('Status backfill on session ready is disabled', {
          sessionId: id,
          action: 'status_seed_on_ready_disabled',
        });
      }
    };

    // The status and times of a READY wait only for the status writes issued before them, fenced on this
    // node's ownership when SessionOwnershipService is wired. Only the number it links waits behind the phone
    // writes of the session: held with it, the status could land after a stop or a failure that followed this
    // READY and put the session back to READY with no engine. Each part the database refuses is kept to be
    // written once it answers, so a restart before then does not lose the number auto-start needs.
    const where = this.ownedRowWhere(id);
    const at = new Date();
    const { status, connectedAt, lastActiveAt, ...binding } = readyRowUpdate(phone, pushName, at);
    const owners = this.rows.owners();
    const persistFailed = (err: unknown): void =>
      this.logger.warn('Failed to persist session ready state', {
        sessionId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    const statusLive = this.rows.begin(id, 'status');
    const pairedCredential = this.engineFactory.credentialFingerprint?.(id) || null;
    const pairedCredentialAt = pairedCredential ? at : null;
    const pairedAffinity = this.ownership
      ? {
          pairedNodeId: this.ownership.nodeId,
          pairedNodeUrl: this.ownership.nodeUrl ? normalizeNodeUrl(this.ownership.nodeUrl) : null,
          pairedCredential,
          pairedCredentialAt,
        }
      : undefined;
    const parkedPairedAffinity = pairedAffinity
      ? {
          ...pairedAffinity,
          pairedCredentialAt: pairedCredentialAt ? pairedCredentialAt.toISOString() : null,
        }
      : undefined;
    const writeStatus = (): Promise<UpdateResult> => {
      const statusKept = this.rows.kept(id, 'status');
      return this.sessionRepository.update(where, { status, connectedAt, lastActiveAt }).then(
        result => {
          statusLive.end();
          const landed = (result as { affected?: number } | undefined)?.affected !== 0;
          if (landed) this.rows.landed(id, 'status', status, statusKept);
          return result;
        },
        (error: unknown) => {
          const times = { connectedAt: at.toISOString(), lastActiveAt: at.toISOString() };
          this.rows.keepSet(id, 'status', status, error, { owners, with: times });
          statusLive.end();
          throw error;
        },
      );
    };
    const statusWrite = statusLive.wait ? statusLive.wait.then(writeStatus) : writeStatus();
    if (binding.phone) {
      const linked = binding.phone;
      void this.phoneWrites
        .run(id, () => {
          const live = this.rows.begin(id, 'phone');
          const issue = (): Promise<void> => {
            const bindingKept = this.rows.kept(id, 'phone');
            return this.sessionRepository.update(where, { ...binding, ...pairedAffinity }).then(
              result => {
                live.end();
                const landed = (result as { affected?: number } | undefined)?.affected !== 0;
                if (landed) this.rows.landed(id, 'phone', linked, bindingKept);
              },
              (error: unknown) => {
                this.rows.keepSet(id, 'phone', linked, error, {
                  owners,
                  with: { pushName: binding.pushName, ...parkedPairedAffinity },
                });
                live.end();
                throw error;
              },
            );
          };
          return live.wait ? live.wait.then(issue) : issue();
        })
        .catch(persistFailed);
    } else if (pairedAffinity) {
      // Serialized with logout, terminal unlink, and parked phone writes so a READY that could not report
      // the phone number still fences on phone IS NOT NULL and strips any superseded paired-node affinity.
      const boundWhere: FindOptionsWhere<Session> = {
        id,
        nodeId: pairedAffinity.pairedNodeId,
        phone: Not(IsNull()),
      };
      void this.phoneWrites
        .run(id, () => {
          const live = this.rows.begin(id, 'phone');
          const issue = (): Promise<void> => {
            const superseded = this.rows.kept(id, 'phone');
            return this.sessionRepository.update(boundWhere, pairedAffinity).then(
              result => {
                live.end();
                const landed = (result as { affected?: number } | undefined)?.affected !== 0;
                if (landed) this.rows.pairedNodeWritten(id, superseded);
              },
              (error: unknown) => {
                this.rows.keepPairedAffinity(id, parkedPairedAffinity!, error, { owners });
                live.end();
                throw error;
              },
            );
          };
          return live.wait ? live.wait.then(issue) : issue();
        })
        .catch(persistFailed);
    }

    if (this.ownership) {
      // With ownership enabled, wait for the fenced DB write so a stale-owned TOCTOU race where a
      // peer already claimed the row (affected === 0) suppresses ready webhooks, WS events, and hooks.
      // A write that fails says nothing about the owner: it is logged, and the gate below still decides.
      void statusWrite
        .catch((err: unknown) => {
          persistFailed(err);
          return undefined;
        })
        .then(result => {
          const updated = (result as { affected?: number } | undefined)?.affected !== 0;
          if (!updated || !this.ownsSession(id) || !this.isLiveEngine(id, engine)) {
            this.logger.warn('Skipped ready notifications after fenced ready write matched no owned row', {
              sessionId: id,
              action: 'ready_notifications_skipped_not_owned',
            });
            return;
          }
          emitReadyEffects();
        })
        .catch(persistFailed);
    } else {
      void statusWrite.catch(persistFailed);
      emitReadyEffects();
    }
  }

  /**
   * Store the account's push name an engine learned after its ready event (Baileys syncs a newly linked
   * account's name only once the connection opened, so the ready row got an empty one). The row alone:
   * session.authenticated went out at ready and is not sent again. Fenced on ownership and SQL nodeId
   * so a peer's row cannot be overwritten, and a session deleted meanwhile has no row to change. Issued
   * with the phone writes: the ready row's own (empty) name may still be waiting behind one, and must
   * not land after this one.
   */
  private handleEnginePushName(id: string, engine: IWhatsAppEngine, pushName: string): void {
    const clamped = pushName ? clampCodePoints(pushName, SESSION_PUSH_NAME_MAX_LENGTH) : '';
    if (!clamped || !this.isLiveEngine(id, engine) || !this.ownsSession(id)) return;
    const where = this.ownedRowWhere(id);
    void this.phoneWrites
      .run(id, () => this.sessionRepository.update(where, { pushName: clamped }))
      .then(() => this.rows.pushNameWritten(id))
      .catch(err =>
        this.logger.warn('Failed to store the synced push name', {
          sessionId: id,
          error: String(err),
          action: 'push_name_store_failed',
        }),
      );
    // Baileys announces a new name in a presence without a type, which brings an account that asked for offline online.
    this.reapplyOwnPresence(id);
  }

  /**
   * Re-publish the last successful PUT /presence for this engine. No-op when the caller never set
   * one, or the engine is already gone. A failure is logged and swallowed: presence must not turn
   * a successful connect into an error, and the stored preference stays for the next open.
   */
  private reapplyOwnPresence(id: string): void {
    const desired = this.presence.getOwnIntent(id);
    if (desired === undefined) return;
    const engine = this.engines.get(id);
    if (!engine) return;
    void engine.setOnlinePresence(desired).catch(error => {
      this.logger.warn(`Could not re-apply own presence for session ${id} (best-effort)`, {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
        action: 'own_presence_reapply_failed',
      });
    });
  }

  /**
   * Announce that a restriction has ended. Shared by the two paths that can end one — the engine
   * reporting it lifted, and a session reaching READY despite a connection-level block — so the two
   * cannot drift into announcing the same thing differently. The caller has already removed it from
   * the store and passes what was removed, since the payload describes the restriction that ended.
   */
  reportRestrictionLifted(id: string, lifted: AccountRestriction): void {
    // Phrased as "no longer in force" rather than "WhatsApp lifted it": only one of the two paths is
    // WhatsApp saying so. The other infers it from the session having connected, and the log should
    // not claim more than was actually observed.
    this.logger.log(`The ${lifted.kind} restriction on this session is no longer in force`, {
      sessionId: id,
      kind: lifted.kind,
      code: lifted.code,
      action: 'account_restriction_lifted',
    });
    void this.webhookService.dispatch(id, 'session.restriction', {
      sessionId: id,
      active: false,
      kind: lifted.kind,
      code: lifted.code,
      expiresAt: null,
    });
    this.eventsGateway.emitSessionRestriction(id, {
      active: false,
      kind: lifted.kind,
      code: lifted.code,
      expiresAt: null,
    });
    void this.auditService?.logInfo(AuditAction.SESSION_RESTRICTION_LIFTED, {
      sessionId: id,
      metadata: { kind: lifted.kind, code: lifted.code },
    });
  }

  /**
   * Shared disconnect handling for BOTH the engine's onDisconnected callback and the liveness
   * watchdog: notify consumers (webhook + WS + hook), persist DISCONNECTED, then schedule a
   * reconnect. The session row is re-read here rather than trusting a caller-held snapshot (the
   * watchdog detects death long after the last state change, and even the callback's closure
   * snapshot can be stale), so the reconnect re-initializes from the row read here, with the phone
   * a terminal unlink clears already cleared: the read waits for the phone writes this process has
   * issued, and is repeated when one is issued while it runs. A later report while that reconnect is armed leaves its
   * timer and snapshot alone, except that a terminal unlink clears the phone on the armed snapshot
   * too. Never throws: a DB hiccup must not turn a disconnect into an unhandled rejection.
   *
   * Concurrency fence: the caller has already gated entry on `isLiveEngine(id, engine)` against
   * the synchronous-callback window, but this handler awaits a DB read and (later) schedules work
   * off a captured `session` snapshot. Between the entry check and the awaits an id can be
   * reassigned — a stop()/reconnect that replaces the engine mid-flight — so the captured engine
   * is treated as an object-identity generation token: every observable side effect and the
   * reconnect scheduling are gated on `engine` STILL being the live owner at the point they run.
   * A stale disconnect handler must not publish disconnect side effects for a session that now
   * belongs to a different engine, nor schedule a reconnect whose timer would later destroy the
   * replacement engine. A terminal unlink is the exception: it needs neither, see reportDroppedUnlink.
   */
  async handleEngineDisconnected(
    id: string,
    engine: IWhatsAppEngine,
    reason: string,
    retry?: { reason: string; ended?: boolean },
  ): Promise<void> {
    // Entry fence: the caller already checked liveness, but the gap between that check and this
    // call site is enough for a stop()/reconnect to swap the engine. Re-verify before doing work.
    if (retry?.ended) return;
    if (!this.isLiveEngine(id, engine)) {
      this.reportDroppedUnlink(id, reason, retry);
      return;
    }

    // An unlink recorded after this point clears the binding the read below may still return, whenever the row is used.
    const bindingEpoch = this.bindingEpochs.get(id) ?? 0;
    let session: Session | null;
    try {
      const read = (): Promise<Session | null> => this.sessionRepository.findOne({ where: { id } });
      // After the phone writes this process issued have been answered, and again if another was issued meanwhile:
      // a read that overlaps an unlink's clear or the number a READY links can return the binding the write replaces.
      if (this.phoneWrites.hasPending(id)) {
        session = await this.phoneWrites.readSettled(id, read);
      } else {
        const mark = this.phoneWrites.mark(id);
        session = await read();
        if (this.phoneWrites.overlapped(id, mark)) session = await this.phoneWrites.readSettled(id, read);
      }
    } catch (err) {
      this.logger.error('Failed to reload the session for reconnect scheduling', String(err), {
        sessionId: id,
        action: 'reconnect_schedule_error',
      });
      // Nothing else revisits this disconnect: the engine reports DISCONNECTED itself, so the liveness
      // watchdog skips it, and it stays registered with its lease renewed. Read again shortly.
      if (!retry?.ended) this.retryDisconnectAfterFailedRead(id, engine, retry?.reason ?? reason, retry);
      return;
    }
    // A session deleted just before this ran has nothing left to reconnect; skip it.
    if (!session) return;
    // The check that no phone write overlapped the read was made where it ended; the report of a retired engine can
    // record its unlink between that check and this continuation, and nothing here awaits until the reconnect is armed.
    if ((this.bindingEpochs.get(id) ?? 0) !== bindingEpoch) session = { ...session, phone: null };

    // Post-await fence: the findOne yield above is the window in which a stop()/reconnect can
    // replace the engine for this id. Only a STILL-live owner may publish disconnect side effects
    // or change the persisted status - otherwise a stale disconnect would (e.g.) clobber a
    // replacement engine that is already READY.
    if (retry?.ended) return;
    if (!this.isLiveEngine(id, engine)) {
      this.reportDroppedUnlink(id, reason, retry);
      return;
    }

    if (retry && TERMINAL_UNLINK_REASONS.has(retry.reason) && !TERMINAL_UNLINK_REASONS.has(reason)) {
      reason = retry.reason;
    }

    // This read answered, so a retry an earlier failed read armed ends here: left pending, it would hold
    // the reconnect slot and publish this same disconnect a second time when it fired. An unlink it was
    // to re-run with is this disconnect's reason now; a retry already re-reading handles its own.
    const pending = this.endReadRetry(id, retry, reason);
    if (pending && TERMINAL_UNLINK_REASONS.has(pending) && !TERMINAL_UNLINK_REASONS.has(reason)) reason = pending;

    this.logger.warn(`Session disconnected: ${reason}`, {
      sessionId: id,
      reason,
      action: 'disconnected',
    });

    if (!this.ownsSession(id)) {
      this.logger.warn('Skipped disconnect broadcast and status write for a session this node no longer owns', {
        sessionId: id,
        reason,
        action: 'disconnect_skipped_not_owned',
      });
      // Still let an exhausted local episode clean up its dead engine and drop reconnect state,
      // while non-exhausted episodes return immediately without arming a reconnect timer.
      if (this.isLiveEngine(id, engine)) {
        this.scheduleReconnect(id, session);
      }
      return;
    }

    if (this.ownership) {
      // With ownership enabled, run the SQL-fenced DISCONNECTED update first so a stale-owned
      // TOCTOU race where a peer already claimed the row (affected === 0) suppresses disconnect
      // webhooks/WS/hooks, unlink phone clears, and reconnect timers.
      const updated = await this.updateStatus(id, SessionStatus.DISCONNECTED, {
        ownerNodeId: this.ownership.nodeId,
        canAnnounce: () => this.isLiveEngine(id, engine) && this.ownsSession(id),
      }).catch(err => {
        this.logger.warn('Failed to persist the disconnected status', {
          sessionId: id,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      });
      if (updated === false || !this.ownsSession(id)) {
        return;
      }
      if (!this.isLiveEngine(id, engine)) {
        this.reportDroppedUnlink(id, reason, retry);
        return;
      }
      if (TERMINAL_UNLINK_REASONS.has(reason) && this.recordTerminalUnlink(id, reason)) {
        session = { ...session, phone: null };
      }
      this.announceDisconnected(id, reason);
      this.scheduleReconnect(id, session);
      return;
    }

    // #1107: everything else this method does with `reason` is ephemeral (a log line, a webhook, a
    // socket emit, a plugin hook) and the only DB write below is the status. So once the process
    // restarts, a WhatsApp unlink is indistinguishable over the API from a network drop: both read
    // `disconnected` with a null `lastError`. Audit the unlinks, and only those. That is the same
    // test SESSION_RESTRICTED already passes next door (rare, not reconnect noise, no other durable
    // record) and it keeps the objection that keeps the rest unemitted intact, since a flapping
    // connection retries with TIMEOUT/NAVIGATION and never with one of these.
    if (TERMINAL_UNLINK_REASONS.has(reason) && this.recordTerminalUnlink(id, reason)) {
      // The phone is the account binding the next engine's onReady checks, and the clear just ended
      // it: the reconnect links whichever number scans its QR, as a start after a restart would.
      session = { ...session, phone: null };
    }

    this.announceDisconnected(id, reason);

    void this.updateStatus(id, SessionStatus.DISCONNECTED).catch(err =>
      this.logger.warn('Failed to persist the disconnected status', {
        sessionId: id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );

    // Pre-schedule fence: scheduleReconnect's timer eventually calls executeReconnect, which does
    // a fresh engines.get(id) and destroys whatever engine currently owns the id. If this engine
    // was superseded since the post-await check above (no await sits between them today, but this
    // is the load-bearing boundary for the reconnect), that timer would destroy the replacement.
    // Object-identity is the exact generation token, so check once more immediately before arming.
    if (!this.isLiveEngine(id, engine)) return;

    // Attempt to reconnect
    this.scheduleReconnect(id, session);
  }

  /**
   * Handle a disconnect again after its session read failed. The retry sits on the episode's reconnect
   * timer, so every control that cancels a reconnect (stop, delete, logout, shutdown) cancels it too, and
   * it re-enters handleEngineDisconnected, whose fences end it once the engine is no longer the live one.
   * The wait doubles from the base reconnect delay up to the reconnect backoff cap until the read answers,
   * so a row that never reads does not log an error every few seconds for the life of the process.
   * A report whose read fails while the episode's timer is armed is left to that timer, except an unlink.
   */
  private retryDisconnectAfterFailedRead(
    id: string,
    engine: IWhatsAppEngine,
    reason: string,
    callerRetry?: { reason: string; ended?: boolean },
  ): void {
    const state = this.reconnectStates.get(id);
    // No retry can be armed once a control or shutdown dropped the episode or the gateway drains, nor once a
    // reconnect replaced this engine across the failed read: a retry armed for it would hold the episode's timer,
    // and the live engine's own drop would then find the slot taken. A first read's unlink is reported now; a
    // retry's is reported by the control or shutdown that ends it.
    if (!state || this.closed || this.shutdownService?.isShuttingDown() || !this.isLiveEngine(id, engine)) {
      if (!callerRetry) this.reportDroppedUnlink(id, reason);
      return;
    }
    if (state.timer) {
      // An unlink must not be lost behind the drop reported before it. A pending read retry re-runs with the
      // unlink's reason once the row reads; an armed reconnect needs no row for it, so it is reported now.
      if (!TERMINAL_UNLINK_REASONS.has(reason)) return;
      if (state.readRetry?.timer === state.timer) state.readRetry.reason = reason;
      else {
        if (state.readRetry) state.readRetry.ended = true;
        state.readRetry = undefined;
        this.reportUnlinkWithoutRow(id, reason);
      }
      return;
    }
    if (state.readRetry && state.readRetry !== callerRetry) {
      if (TERMINAL_UNLINK_REASONS.has(reason)) state.readRetry.reason = reason;
      return;
    }
    const attempts = (state.readRetry?.attempts ?? 0) + 1;
    const delay = Math.min(state.baseDelay * 2 ** (attempts - 1), RECONNECT_BASE_DELAY_MAX_MS);
    const timer = setTimeout(() => {
      state.timer = null;
      void this.handleEngineDisconnected(id, engine, retry.reason, retry);
    }, delay);
    const retry: NonNullable<ReconnectState['readRetry']> = { timer, attempts, reason };
    state.timer = timer;
    state.readRetry = retry;
  }

  /**
   * Records a terminal unlink, none of which needs the session row: the audit row, and while this node owns the
   * session the phone clear on the row and on the snapshot an armed reconnect re-initializes from. Returns
   * whether the phone was cleared.
   *
   * The unlink is terminal: reconnecting can only land on a QR, so the next boot must not resurrect the
   * session (auto-start and the takeover sweep both key on a non-null phone), exactly what logout() already
   * ensures for operator-driven unlinks. The reconnect still runs and shows one QR now; onReady rewrites
   * phone on the next successful link. Fenced on ownership, unlike the DISCONNECTED write: a wrongly nulled
   * phone does not self-heal until the owner's next READY, the same reason the exhausted-reconnect FAILED
   * write is fenced. Fire-and-forget: no await may sit between the callers' identity fences.
   * Reported without the live engine (`ownRowsOnly`), the in-memory ownership can outlast the claim (a launch
   * retired for a lost claim), so the clear lands only on a row that is still this node's or unowned, the
   * predicate retireLaunchedEngine writes under. A clear the database refuses is kept and written once it
   * answers: nothing else clears the number, and a different number linking next would be refused.
   */
  private recordTerminalUnlink(id: string, reason: string, ownRowsOnly = false): boolean {
    if (!this.ownsSession(id)) return false;
    void this.auditService?.logWarn(AuditAction.SESSION_DISCONNECTED, {
      sessionId: id,
      metadata: { reason },
      errorMessage: `WhatsApp unlinked this device (${reason}); the session must be re-paired with a fresh QR`,
    });
    this.bindingEpochs.set(id, (this.bindingEpochs.get(id) ?? 0) + 1);
    const where = this.ownedRowWhere(id, ownRowsOnly);
    void this.phoneWrites
      .run(id, () => {
        const live = this.rows.begin(id, 'phone');
        const issue = (): Promise<void> => {
          const superseded = this.rows.kept(id, 'phone');
          const patch = this.ownership
            ? {
                phone: null,
                pairedNodeId: null,
                pairedNodeUrl: null,
                pairedCredential: null,
                pairedCredentialAt: null,
              }
            : { phone: null };
          return this.sessionRepository.update(where, patch).then(
            result => {
              live.end();
              if ((result as { affected?: number } | undefined)?.affected !== 0) {
                this.rows.landed(id, 'phone', null, superseded);
              }
            },
            (error: unknown) => {
              this.rows.keepSet(id, 'phone', null, error, {
                owners: this.rows.owners(ownRowsOnly),
                ...(this.ownership
                  ? {
                      with: {
                        pairedNodeId: null,
                        pairedNodeUrl: null,
                        pairedCredential: null,
                        pairedCredentialAt: null,
                      },
                    }
                  : {}),
              });
              live.end();
              throw error;
            },
          );
        };
        return live.wait ? live.wait.then(issue) : issue();
      })
      .catch((err: unknown) =>
        this.logger.warn('Failed to clear phone after a terminal unlink', {
          sessionId: id,
          error: String(err),
          action: 'unlink_phone_clear_failed',
        }),
      );
    // A reconnect episode keeps its own snapshot (scheduleReconnect leaves it alone), so the clear reaches that one
    // too, whatever the episode is doing: an attempt that is initializing its replacement re-arms the next attempt
    // from the snapshot when it fails. Only the phone: the rest is what the report that armed it read.
    const armed = this.reconnectStates.get(id);
    if (armed?.session) armed.session = { ...armed.session, phone: null };
    return true;
  }

  /** The disconnect's notifications: the session.disconnected webhook, its socket event and the plugin hook. */
  private announceDisconnected(id: string, reason: string): void {
    void this.webhookService.dispatch(id, 'session.disconnected', { sessionId: id, reason });
    this.eventsGateway.emitSessionDisconnected(id, { reason });
    void this.hookManager.execute('session:disconnected', { reason }, { sessionId: id, source: 'Engine' });
  }

  /**
   * An unlink handled without its session row: recorded, and announced as one whose row read is. Nothing
   * re-runs it, so it is announced once. Suppressed when this node no longer owns the session.
   * Returns whether the unlink was recorded and the phone was cleared.
   */
  private reportUnlinkWithoutRow(id: string, reason: string): boolean {
    if (!this.ownsSession(id)) return false;
    const cleared = this.recordTerminalUnlink(id, reason, true);
    if (!cleared) return false;
    this.announceDisconnected(id, reason);
    return cleared;
  }

  /**
   * A disconnect a fence drops: its engine is no longer the live one, or no read retry can be armed for it. A
   * terminal unlink needs neither the engine nor the row, so it is reported without the row, and the retry that
   * carried it ends, so no flush reports it again. Any other reason is dropped. A replacement already READY has
   * linked an account since, and the binding is its own: a late unlink leaves it alone.
   */
  private reportDroppedUnlink(id: string, reason: string, retry?: { reason: string; ended?: boolean }): void {
    // Defensive, matching the live path: a fired retry carries an unlink only when a later report folded one into it.
    const unlink = retry && TERMINAL_UNLINK_REASONS.has(retry.reason) ? retry.reason : reason;
    if (!TERMINAL_UNLINK_REASONS.has(unlink)) return;
    if (retry) {
      retry.ended = true;
      const state = this.reconnectStates.get(id);
      if (state?.readRetry === retry) state.readRetry = undefined;
    }
    // The audit trail names no engine generation, so a record written now would read as the READY session unlinked.
    const replacementStatus = this.engines.get(id)?.getStatus?.();
    if (replacementStatus === EngineStatus.READY) {
      this.logger.log('Skipped the late unlink of a retired engine: a replacement engine is ready', {
        sessionId: id,
        reason: unlink,
        replacementStatus,
        action: 'retired_unlink_skipped',
      });
      return;
    }
    this.reportUnlinkWithoutRow(id, unlink);
  }

  /**
   * Ends the read retry: its timer, when it is still the one armed, and the count its backoff keeps. Returns
   * the reason of a retry still armed, which never re-runs now; one that fired is re-reading on its own.
   */
  private endReadRetry(id: string, callerRetry?: { ended?: boolean }, callerReason?: string): string | undefined {
    const state = this.reconnectStates.get(id);
    const retry = state?.readRetry;
    if (!state || !retry) return undefined;
    if (state.timer !== retry.timer) {
      if (
        callerRetry === retry ||
        !TERMINAL_UNLINK_REASONS.has(retry.reason) ||
        (callerReason !== undefined && TERMINAL_UNLINK_REASONS.has(callerReason))
      ) {
        if (callerRetry !== retry) retry.ended = true;
        state.readRetry = undefined;
      }
      return undefined;
    }
    state.readRetry = undefined;
    clearTimeout(retry.timer);
    state.timer = null;
    return retry.reason;
  }

  /**
   * Ends a read retry whose engine is gone. Armed, it would hold the timer the next engine's drop needs; armed
   * or already re-reading, it ends at the engine fence. An unlink it carried is reported here instead, so the
   * caller's next engine links whichever number scans its QR. Returns whether the phone was cleared.
   */
  private endReadRetryOfGoneEngine(id: string): boolean {
    const retry = this.reconnectStates.get(id)?.readRetry;
    if (retry) retry.ended = true;
    const reason = retry?.reason;
    this.endReadRetry(id, retry);
    return reason !== undefined && TERMINAL_UNLINK_REASONS.has(reason) && this.reportUnlinkWithoutRow(id, reason);
  }

  private scheduleReconnect(id: string, session: Session): void {
    // Don't launch a fresh engine (Chromium) mid-shutdown: a disconnect during the drain window would
    // otherwise schedule a reconnect that races the shutdown teardown and could orphan a browser.
    // Leaving the session DISCONNECTED is the correct end state — a later start()/auto-restore
    // re-initializes it cleanly.
    if (this.shutdownService?.isShuttingDown()) {
      this.logger.log(`Skipping reconnect during shutdown for session: ${session.name}`, { sessionId: id });
      return;
    }

    const state = this.reconnectStates.get(id);
    if (!state) return;
    // A reconnect is already armed or tearing down the old engine for this episode. Another disconnect
    // report (the liveness watchdog re-probes a wedged engine that still says READY, or the old engine
    // emits its close event while executeReconnect destroys it) must neither consume an attempt nor push
    // the pending one back: re-arming each time kept a long base delay from ever firing. Also keeps two
    // back-to-back disconnects from stacking two timers and double-initializing the engine.
    if (state.timer || state.teardownInFlight) {
      if (state.session && session.phone === null) state.session = { ...state.session, phone: null };
      return;
    }

    // Consume the last READY once. A READY that held for the stability window ended the episode, so
    // this drop starts a fresh streak; a shorter one is the same flap and keeps the streak growing.
    // Cleared either way, so a later re-init failure inside this episode never resets it.
    if (state.readyAt !== undefined) {
      if (this.readyStretchHeld(state)) state.attempts = 0;
      state.readyAt = undefined;
      state.readyEndedAt = undefined;
    }

    // All the backoff rules (budget, exponential delay, loop cadence) live in the
    // pure policy; this method only applies the effects the decision calls for.
    const decision = decideReconnect(state);

    if (decision.kind === 'exhausted') {
      this.logger.error(`Max reconnect attempts reached for session: ${session.name}`, undefined, {
        sessionId: id,
        attempts: state.attempts,
        action: 'reconnect_failed',
      });
      // Don't leave the session silently stuck DISCONNECTED — mark it terminally FAILED with a reason
      // so findOne/findAll surface it via `lastError` and the dashboard shows it needs a restart. The
      // last attempt's own failure is kept alongside: it is the diagnosis, and this write would
      // otherwise erase it. The engine-internal loop banner is not a cause, so it is not repeated.
      const lastError = this.sessionErrors.get(id);
      const reason =
        lastError && !lastError.startsWith(RECONNECT_LOOP_REASON)
          ? `${decision.reason} Last error: ${lastError}`
          : decision.reason;
      this.sessionErrors.set(id, reason);
      // Same ownership fence as the engine callbacks: a reconnect chain that exhausts itself after
      // this node's lease lapsed must not park a peer's session in FAILED, which nothing resets
      // automatically. The in-memory error above is per-process and harmless either way.
      if (this.ownsSession(id)) {
        const ownerNodeId = this.ownership?.nodeId;
        const persistFailed = (err: unknown): void =>
          this.logger.warn('Failed to persist the reconnect-exhausted FAILED state', {
            sessionId: id,
            error: err instanceof Error ? err.message : String(err),
          });
        void this.updateStatus(id, SessionStatus.FAILED, { ownerNodeId })
          // A write that fails says nothing about the owner: it is logged, and the gate below decides.
          .catch((err: unknown) => {
            persistFailed(err);
            return undefined;
          })
          .then(updated => {
            if (updated === false || (updated === undefined && !this.ownsSession(id))) return;
            // The hook signal a terminal failure carries: a failed re-init no longer fires session:error per
            // attempt, so the episode's one terminal end reports it here.
            void this.hookManager.execute('session:error', { reason }, { sessionId: id, source: 'SessionService' });
          })
          .catch(persistFailed);
      }
      // Terminal path: evict the dead engine so it neither holds a concurrency slot nor makes a
      // subsequent start() reject the session as "already started". This mirrors onError's terminal
      // path (the same rationale: leaving the engine in the map wedges the session). The engine may
      // already be gone in the executeReconnect-catch path (it evicts the half-built engine before
      // scheduling a reconnect), so guard on its presence: evictAndForceDestroy takes a non-null engine.
      const deadEngine = this.engines.get(id);
      if (deadEngine) {
        // Its account stays linked, as after onError's terminal eviction.
        this.evictFailedEngine(id, deadEngine);
      }
      // Terminal: drop the reconnect state too. Nothing fires again for this episode, and a stale
      // entry would keep isEngineActive() true: the ownership heartbeat would renew the claim on
      // a session with no engine, pinning it to this node. start() builds fresh state anyway.
      this.cancelReconnect(id);
      return;
    }

    // Never arm a reconnect timer or dispatch reconnect-loop alerts once this node lost ownership.
    if (!this.ownsSession(id)) {
      this.cancelReconnect(id);
      return;
    }

    const delay = decision.delayMs;
    const maxAttemptsLabel = Number.isFinite(state.maxAttempts) ? String(state.maxAttempts) : '∞';
    this.logger.log(
      `Scheduling reconnect attempt ${decision.attempt}/${maxAttemptsLabel} in ${Math.round(delay / 1000)}s`,
      {
        sessionId: id,
        attempt: decision.attempt,
        delayMs: delay,
        action: 'reconnect_scheduled',
      },
    );

    incrementSessionReconnectAttempts();

    // One operator-facing signal per ongoing episode, not spam per attempt (see the policy).
    if (decision.loopAlert) {
      this.logger.warn(`Session is reconnect-looping: attempt ${decision.attempt} scheduled`, {
        sessionId: id,
        attempts: decision.attempt,
        nextDelayMs: delay,
        action: 'reconnect_loop',
      });
      incrementSessionReconnectLoopAlerts();
      void this.webhookService.dispatch(id, 'session.reconnect_loop', {
        sessionId: id,
        attempts: decision.attempt,
        nextDelayMs: delay,
      });
    }

    state.session = session;
    state.timer = setTimeout(() => {
      // Spent: the attempt's own failure path schedules the next one through the guard above.
      state.timer = null;
      void this.executeReconnect(id, state.session ?? session, state);
    }, delay);
  }

  private prepareStart(id: string, desiredState: Session['desiredState']): Promise<boolean> {
    if (this.ownership) return this.ownership.prepareStart(id, desiredState);
    return this.sessionRepository
      .update({ id, desiredState: desiredState ?? IsNull() }, { desiredState: null })
      .then(({ affected }) => affected !== 0);
  }

  /**
   * A start or reconnect cannot keep an engine after a stop, deletion or loss of its live claim.
   * A peer writes no local stop mark, and delete() drops its own mark before a slow init resolves,
   * so the post-init decision also reads the durable record and the current claim.
   */
  private async isSessionRetired(id: string, { renewLapsed = false } = {}): Promise<boolean> {
    if (this.stoppingSessions.has(id)) {
      return true;
    }
    if (this.ownership) {
      if (this.ownership.isPostgres) {
        if (await this.ownership.hasLiveOwnClaim(id)) return false;
        return renewLapsed ? !(await this.ownership.renewOwnClaimIfUncontested(id)) : true;
      }
      const session = await this.sessionRepository.findOne({ where: { id } });
      if (
        session == null ||
        !!session.desiredState ||
        session.nodeId !== this.ownership.nodeId ||
        session.leaseExpiresAt == null
      ) {
        return true;
      }
      if (session.leaseExpiresAt > new Date()) {
        return false;
      }
      return renewLapsed ? !(await this.ownership.renewOwnClaimIfUncontested(id)) : true;
    }
    const session = await this.sessionRepository.findOne({ where: { id } });
    return session == null || !!session.desiredState;
  }

  /**
   * Re-purge a retired session's on-disk auth dirs when its row was deleted while a slow
   * engine.initialize() was still in flight. A start()/(re)connect that lands between delete()'s
   * engine eviction and its row removal initializes a fresh engine that RE-CREATES the auth dir
   * purgeSessionData just emptied (both engines mkdir at init); the post-init guard tears the engine
   * down, but engine teardown never touches the on-disk dirs, so without this second purge the race
   * leaves live WhatsApp credentials behind on the volume. Gated on the row so ONLY the delete race
   * purges: a stop() retirement still has its row and its credentials must survive. The dirs are
   * keyed by the session id, which no recreate can reuse, so a surviving row under the same NAME is
   * no longer consulted: it owns a different directory. Best-effort: a failure is logged, never
   * thrown — the retirement path must still surface the deleted session as NotFound.
   */
  private async purgeAuthDirsIfDeleted(id: string): Promise<void> {
    try {
      if ((await this.sessionRepository.findOne({ where: { id } })) != null) return;
      await this.engineFactory.purgeSessionData(id);
    } catch (error) {
      this.logger.warn('Failed to re-purge session auth dirs after a start/delete race', {
        sessionId: id,
        action: 'engine_repurge_failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async executeReconnect(id: string, session: Session, state: ReconnectState): Promise<void> {
    // The session may have been stopped/deleted or taken over before this fired; do not resurrect it.
    if (this.stoppingSessions.has(id) || !this.ownsSession(id)) {
      // Drop the spent state too: its attempt count would otherwise keep isEngineActive() pinning the lease.
      if (this.reconnectStates.get(id) === state) this.cancelReconnect(id);
      return;
    }
    // The engine this attempt registers, captured like start() does: the catch must reap this one, not
    // whatever a later attempt has registered by the time the init rejects.
    let mine: IWhatsAppEngine | undefined;
    const attempt = (state.started = (state.started ?? 0) + 1);
    try {
      state.teardownInFlight = true;
      try {
        // Clean up old engine. Time-bound the teardown: a wedged Chromium (the common reconnect
        // trigger) makes destroy() hang, and a raw await here would stall the reconnect forever —
        // the session would never re-init nor reach FAILED. teardownEngineSafely always resolves
        // (after 10s on a hang), so reconnection proceeds either way.
        const oldEngine = this.engines.get(id);
        if (oldEngine) {
          // A timed-out destroy() leaves the wedged Chromium process alive (the raced promise never
          // kills it; see start()'s catch), and this path relaunches on the SAME profile dir in the
          // same tick. destroyWithEscalation escalates to a SIGKILL so the replacement browser can't
          // collide with the orphan (#1081); each step is bounded, so it can't wedge a second time.
          await this.fences.destroyWithEscalation(id, oldEngine);
          // As in stop(): a message it had already handed over is stored before the replacement takes its place.
          await this.messages.drainInboundCommits(id, INBOUND_COMMIT_DRAIN_STOP_MS);
          this.retireKeeping(id, oldEngine);
          this.engines.deleteIfLive(id, oldEngine);
          // A failed read of the old engine's report during that teardown armed a retry for it. The attempt that
          // links the next engine ends it: a start since then owns a state of its own, and a later attempt
          // sharing this one ends it itself.
          if (
            this.reconnectStates.get(id) === state &&
            state.started === attempt &&
            this.endReadRetryOfGoneEngine(id)
          ) {
            session = { ...session, phone: null };
          }
        }

        // Credential-teardown fence — BEFORE engineFactory.create (inside initializeEngine). A logout
        // teardown that lost its deadline race is still running and ends in an fs.rm of this session's
        // on-disk profile — the same path initializeEngine is about to populate. Keyed by session NAME
        // (see awaitPendingTeardown) and FAIL CLOSED: a timeout becomes a failed reconnect attempt that is
        // rescheduled WITHOUT touching the auth dir (the catch below schedules the next attempt; no
        // engine was created, so there is nothing to evict and no dir to purge).
        await this.awaitPendingTeardown(session.name);
      } finally {
        if (state.started === attempt) state.teardownInFlight = false;
      }

      // A stop, force-kill, logout, delete, shutdown, or lease loss during the awaits above dropped or
      // replaced this state, and a start or peer takeover may already run its own engine: registering one
      // now would overwrite that engine or launch a duplicate.
      if (this.reconnectStates.get(id) !== state || this.stoppingSessions.has(id) || !this.ownsSession(id)) {
        if (this.reconnectStates.get(id) === state) this.cancelReconnect(id);
        return;
      }
      // Another attempt can finish tearing down this same engine first while sharing the episode.
      if (state.started !== attempt) return;
      if (this.ownership) {
        // Confirm the DB claim is still live before launching a replacement engine so an already-armed
        // reconnect timer never starts a duplicate engine after a peer took over or retired the row.
        // On a transient DB error, keep the existing retry path rather than aborting a healthy reconnect.
        let preInitRetired: boolean;
        try {
          preInitRetired = await this.isSessionRetired(id, { renewLapsed: true });
        } catch {
          preInitRetired = false;
        }
        if (state.started !== attempt) return;
        if (
          preInitRetired ||
          this.reconnectStates.get(id) !== state ||
          this.stoppingSessions.has(id) ||
          !this.ownsSession(id)
        ) {
          if (this.reconnectStates.get(id) === state) this.cancelReconnect(id);
          return;
        }
      }
      // An unlink the old engine reported during the teardown re-armed the state with the binding it cleared.
      session = this.withEpisodeBinding(state, session);

      // Re-initialize. An engine failure reported inside this window is parked (see
      // parkReconnectInitFailure): a failed launch must retry, not land FAILED and strand the session.
      state.initInFlight = true;
      try {
        const before = this.engines.get(id);
        const init = this.initializeEngine(id, session);
        const registered = this.engines.get(id);
        mine = registered !== before ? registered : undefined;
        await init;
      } finally {
        if (state.started === attempt) state.initInFlight = false;
      }
      if (this.reconnectStates.get(id) !== state || state.started !== attempt) {
        await this.purgeAuthDirsIfDeleted(id);
        return;
      }
      // Init resolved, so a failure the engine reported meanwhile (a stuck-auth or readiness timer, an
      // auth failure) is real: apply it, unless a stop/delete/start already replaced this state.
      const parked = state.parkedFailure;
      state.parkedFailure = undefined;
      if (parked && this.reconnectStates.get(id) === state) parked.run();

      // A stop()/delete() may have run while we awaited init — if so, tear down the engine we just
      // registered so it isn't orphaned (the session is meant to be down). delete() clears its
      // teardown mark before this slow init resolves, so re-check the session row exists, not just
      // the mark — otherwise a delete that raced the reconnect leaks a live Chromium/socket.
      // Guard the retirement DB read itself: a transient findOne failure must NOT fall through to the
      // catch below, which would misread the freshly-built, HEALTHY engine as a half-built one and
      // force-kill the session we just recovered. On a read error, assume not-retired and keep it.
      let retired: boolean;
      try {
        retired = await this.isSessionRetired(id, { renewLapsed: true });
      } catch {
        retired = false;
      }
      if (retired || !this.ownsSession(id)) {
        // The read can outlive this attempt. Only its captured engine is ours to retire, and only while it
        // is still the live one (retireLaunchedEngine checks), so a peer's row is not written over.
        if (mine) await this.controls.retireLaunchedEngine(id, mine);
        // Nothing will re-register an engine for this episode now. A state left pending would keep the
        // session counted as active: its lease renewed with no engine behind it, and its cap slot held.
        if (!this.engines.has(id) && this.reconnectStates.get(id) === state && state.started === attempt) {
          this.cancelReconnect(id);
        }
        // Same start/delete window as start()'s post-init guard: this re-init re-created auth dirs
        // delete() had already purged — purge again so no credentials outlive the row.
        await this.purgeAuthDirsIfDeleted(id);
        return;
      }
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // No attempt was scheduled yet when this is the launch of a start (see start()'s reconnectOnFailure).
      this.logger.error(state.attempts ? `Reconnect attempt ${state.attempts} failed` : 'Launch failed', errorMessage, {
        sessionId: id,
        action: 'reconnect_error',
      });
      // A delete (or delete + start) replaced this state while init ran: nothing here is ours any more,
      // and a later attempt in the same episode owns its initialization marker and parked failure too.
      if (this.reconnectStates.get(id) !== state || state.started !== attempt) {
        await this.purgeAuthDirsIfDeleted(id);
        return;
      }
      const parked = state.parkedFailure;
      state.parkedFailure = undefined;
      // A failure only the operator can fix (re-scan, stale profile) stays terminal on a reconnect too.
      if (parked && (parked.terminal || isKnownTerminalEngineFailure(errorMessage))) {
        parked.run();
        return;
      }
      // An engine that rejects without reporting leaves no reason to show during the backoff.
      if (!this.sessionErrors.get(id)) this.sessionErrors.set(id, errorMessage);
      // initializeEngine registers the engine in the map BEFORE engine.initialize() runs, so a rejected
      // re-init leaves a half-built engine behind. Evict + reap it: otherwise a reconnect that later
      // exhausts its attempts strands an orphaned Chromium holding a concurrency slot, and the next
      // start() sees the session as "already started". Only while it is still registered: otherwise the
      // init deadline has reaped it already, or a later attempt destroyed it as its old engine.
      if (mine && this.engines.isLive(id, mine)) this.evictAndForceDestroy(id, mine);
      // A disconnect of this attempt's engine mid-init re-armed the same state, so a later attempt that
      // has started owns the episode, whether it has registered a replacement already or is still tearing
      // this attempt's engine down (the teardown is often what made this init reject). Arming another
      // would destroy its engine as the old one, or kill it on the exhausted branch. One still waiting on
      // its timer needs no return: scheduleReconnect below keeps that timer.
      if (this.engines.has(id) || state.started !== attempt) return;
      if (this.stoppingSessions.has(id)) {
        this.cancelReconnect(id);
        return;
      }
      // A read retry the disconnect of this attempt's own engine armed waits on an engine that is gone
      // now: it would hold the timer the next attempt needs, then fire against the evicted engine and
      // end at its fence, leaving the session with no engine and nothing armed.
      if (this.endReadRetryOfGoneEngine(id)) session = { ...session, phone: null };
      // An unlink recorded while this attempt initialized cleared the episode's snapshot, and a READY it accepted set
      // it, not the session this attempt started from.
      session = this.withEpisodeBinding(state, session);
      // Schedule another attempt. The row stays INITIALIZING through the backoff (an active status, with
      // lastError still showing the reason), so a retryable failure writes nothing per attempt.
      this.scheduleReconnect(id, session);
    }
  }

  /** The attempt's session with the binding the episode's snapshot holds now: an unlink clears it, an accepted READY sets it. */
  private withEpisodeBinding(state: ReconnectState, session: Session): Session {
    return state.session && state.session.phone !== session.phone
      ? { ...session, phone: state.session.phone }
      : session;
  }

  /**
   * Park an engine failure while the current reconnect state's re-init is in flight, so
   * executeReconnect decides once init settles. onError's report supersedes the bare FAILED
   * onStateChanged parks just before it, and a known-terminal report is never displaced by a
   * retryable one. Keyed ONLY on the marker, never on stoppingSessions: stop marks outlive refused
   * requests, and swallowing a failure on them would strand an engine start() then refuses.
   */
  private parkReconnectInitFailure(id: string, run: () => void, reason?: string): boolean {
    const state = this.reconnectStates.get(id);
    if (!state?.initInFlight) return false;
    const terminal = reason !== undefined && isKnownTerminalEngineFailure(reason);
    if (!state.parkedFailure || (reason !== undefined && !state.parkedFailure.terminal)) {
      state.parkedFailure = { run, terminal };
    }
    return true;
  }

  private cancelReconnect(id: string): void {
    this.endReadRetryOfGoneEngine(id);
    const state = this.reconnectStates.get(id);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.reconnectStates.delete(id);
  }

  // Public delegate: SessionStatusBroadcaster.updateStatus (persist + de-duped WS/webhook fan-out).
  // Deliberately NON-async: callers (initializeEngine's pending-initial-status fence above all)
  // must await the broadcaster's own promise object, keeping the exact settlement profile the
  // inline method had — an async wrapper would add adoption hops the retirement-race specs catch.
  updateStatus(id: string, status: SessionStatus, options?: (() => boolean) | UpdateStatusOptions): Promise<boolean> {
    return this.broadcaster.updateStatus(id, status, options);
  }

  /**
   * Public delegate: the fan-out half only, for a caller that wrote the row under its own predicate.
   *
   * Always fans out. The caller's write affecting a row already proves a real transition, and the
   * de-dup map cannot judge one: it only records what THIS process announced, so on a node that never
   * hosted the engine it still holds the status of an earlier correction, not the READY a peer
   * announced since.
   */
  announceStatus(id: string, status: SessionStatus): void {
    this.broadcaster.clear(id);
    this.broadcaster.announce(id, status);
  }
}
