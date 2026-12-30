import * as path from 'path';
import * as fs from 'fs';
import type { ClientRequest } from 'http';
import type { Agent } from 'https';
import type { Socket } from 'net';
import * as qrcode from 'qrcode';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { type Dispatcher } from 'undici';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { BaileysEventMap, BinaryNode, CacheStore, Chat, WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { ILogger } from '@whiskeysockets/baileys/lib/Utils/logger.js';
import {
  type ConnectionCloseStage,
  EngineEventCallbacks,
  EngineStatus,
  type ReconnectContext,
} from '../interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { createProxyDispatcher, hasUnauthenticatableSocks4Credentials } from '../../common/security/proxy-dispatcher';
import { type ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { type createLogger } from '../../common/services/logger.service';
import { BaileysAdapterConfig } from '../types/baileys.types';
import {
  createScheduledMessageCache,
  drainAuthFolder,
  useAtomicMultiFileAuthState,
  type ScheduledMessageCache,
} from './baileys-auth-store';
import { createBaileysLogger } from './baileys-logger';
import { GroupMetadataCache, groupMetadataCacheTtlMs } from './baileys-group-metadata-cache';
import type { PostedStatus } from './baileys-status';
import { BaileysResendGuard } from './baileys-resend-guard';
import { BaileysVersionResolver } from './baileys-version-resolver';
import { parseBaileysNumber } from './baileys-number';
import { unappliedPatches, unappliedPatchesMessage } from './engine-patch-status';
import {
  ACCOUNT_REJECTED_REASON,
  CONNECTION_REPLACED_REASON,
  LOGOUT_CLEANUP_FAILED_REASON,
} from '../terminal-engine-failure';
import { differentWaIds, keyChatIds, type BaileysEvents } from './baileys-events';
import type { BaileysHistory } from './baileys-history';
import {
  countedChatId,
  countedMessageKind,
  mayCountSeveralNonContent,
  mayHoldOnlyNonContent,
  withoutMergedNonContentMessage,
  withoutNonContentMessage,
  withoutNonContentOnlyFlush,
} from './baileys-message-mapper';
import { SESSION_STORE_MAP_CAP_DEFAULT, type BaileysSessionStore } from './baileys-session-store';
import { ownAccountIds, type StoredChatPreview } from './baileys-stored-chat-previews.service';
import { resolveNonNegativeIntEnv } from '../../config/configuration';
import { chatKind, userPart } from '../identity/wa-id';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';

/**
 * How long a start waits for the stored chats. They serve the listing only, so a read that is slower than
 * this (a very large table, a busy database) is given up rather than holding the session's start. A read
 * SQLite makes on the main thread (outside WAL mode, see offThreadFile) is one synchronous statement, so this
 * clock cannot fire until it has ended.
 */
const STORED_PREVIEWS_READ_TIMEOUT_MS = 10_000;

/**
 * How long a stop waits for the unread counts to be written: well under the ten seconds a teardown gets before it counts
 * as failed, so a database that does not answer cannot fail the stop. The store goes on writing them.
 */
const UNREAD_FLUSH_WAIT_MS = 4_000;

/** The work, or an error once it has taken `budgetMs`: a late answer is dropped. */
async function withinBudget<T>(work: Promise<T>, budgetMs = STORED_PREVIEWS_READ_TIMEOUT_MS): Promise<T> {
  // Suppress late rejections if the timeout wins the race.
  void work.catch(() => undefined);
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        giveUp = setTimeout(() => reject(new Error(`no answer within ${budgetMs} ms`)), budgetMs);
      }),
    ]);
  } finally {
    clearTimeout(giveUp);
  }
}

/** Linked-device identity shown in WhatsApp (Settings → Linked Devices). The OS platform is
 * operator-configurable via BAILEYS_BROWSER_NAME; defaults to 'Ubuntu' because some accounts reject a
 * non-standard name on phone-number (pairing-code) linking. Only new pairings carry the name. */
const BAILEYS_BROWSER: [string, string, string] = [
  process.env.BAILEYS_BROWSER_NAME?.trim() || 'Ubuntu',
  'Chrome',
  '120.0.0',
];

/**
 * How long logout() waits for WhatsApp to acknowledge the `remove-companion-device` IQ. Completion of
 * an engine-native unlink requires a tagged IQ result from the server (NOT a WebSocket write flush),
 * so this bound is the difference between a 502 (operation incomplete) and a 200 (unlink completed).
 * Set above the typical round-trip but well under the service's 10s teardown deadline so a wedged
 * transport surfaces as a retryable 502 instead of wedging the session.
 */
const BAILEYS_LOGOUT_ACK_TIMEOUT_MS = 8_000;

/**
 * Backstop for a socket whose WebSocket never leaves CONNECTING, which emits no open, error or close
 * and so never reaches the reconnect path. Above Baileys' connectTimeoutMs (20 s by default), which
 * ws already enforces on a handshake that gets no answer, and applied only while the WebSocket is
 * still connecting, so it never cuts into a login or a socket waiting for its QR to be scanned.
 */
const BAILEYS_WS_CONNECTING_DEADLINE_MS = 60_000;

/**
 * How long a requested pairing code may wait to be entered before the session goes back to a fresh QR.
 * Once a code is requested the patched library renders no further QR and never ends the registration
 * itself (scripts/patch-baileys-pairing.js), so this is the only bound on that wait. WhatsApp's own
 * validity for a code is not published; WhatsApp Web replaces its code every 3 minutes (the 180 s
 * default of whatsapp-web.js requestPairingCode), so 5 minutes from the latest request does not cut off
 * a code the phone can still accept.
 */
export const BAILEYS_PAIRING_CODE_WINDOW_MS = 5 * 60_000;

/** The longest a Baileys QR ref lives (the first one; later ones live 20 s), after which its image cannot link. */
const BAILEYS_QR_REF_MAX_LIFETIME_MS = 60_000;

/** Baileys' close error when an unscanned registration runs out of refs; matched by message only. */
const QR_REFS_ENDED = 'QR refs attempts ended';
/** The close this lifecycle raises when a requested pairing code was not entered in time. */
const PAIRING_CODE_NOT_ENTERED = 'Pairing code was not entered in time';
/** The close this lifecycle raises when a pairing code RPC rejects while waiting for a QR, so QR rotation resumes. */
const PAIRING_CODE_REQUEST_FAILED = 'Pairing code request failed';

/**
 * ws's error for a WebSocket upgrade answered with an HTTP status instead of 101. Baileys closes with that status
 * as the code of a Boom whose `data` is this error, while a verdict WhatsApp gives on an open connection (a failure
 * or stream error frame) carries the frame there.
 */
const UPGRADE_REFUSED = /^Unexpected server response: \d+$/;

/**
 * Whether a close is the edge or a proxy refusing the upgrade. Its status is the HTTP one, so a 401, 403 or 440 shares
 * a code with the verdicts that end a session, though WhatsApp has said nothing about the account.
 */
function isRefusedUpgrade(error: unknown): boolean {
  const message = (error as { data?: { message?: unknown } } | undefined)?.data?.message;
  return typeof message === 'string' && UPGRADE_REFUSED.test(message);
}

/** Bound on an HTTP(S) proxy's CONNECT reply, matching Baileys' default connectTimeoutMs. */
const PROXY_CONNECT_TIMEOUT_MS = 20_000;

/** The 18 Baileys socket events wired in connectInner() and detached on replacement or teardown. */
const SOCKET_EVENTS = [
  'connection.update',
  'creds.update',
  'messages.upsert',
  'messages.update',
  'message-receipt.update',
  'contacts.upsert',
  'contacts.update',
  'chats.upsert',
  'chats.update',
  'chats.delete',
  'messaging-history.set',
  'lid-mapping.update',
  'group-participants.update',
  'groups.update',
  'groups.upsert',
  'group.join-request',
  'call',
  'presence.update',
] as const;

/** The events scripts/patch-baileys-sync-actions.js adds to the socket's emitter, which Baileys' types do not name. */
const SYNC_ACTION_EVENTS = ['openwa.sync-action', 'openwa.sync-actions.done'] as const;

/** Whether a session announces the account as online when it connects (`BAILEYS_MARK_ONLINE_ON_CONNECT`). */
const marksOnlineOnConnect = (): boolean => process.env.BAILEYS_MARK_ONLINE_ON_CONNECT !== 'false';

type UntypedListener = (...args: never[]) => void;

/** The socket's emitter, including events Baileys' types do not name and optional teardown methods on mocks. */
type UntypedEmitter = {
  on(event: string, listener: UntypedListener): unknown;
  off?(event: string, listener: UntypedListener): unknown;
  removeListener?(event: string, listener: UntypedListener): unknown;
  removeAllListeners?(event: string): unknown;
};

/**
 * HttpsProxyAgent whose proxy socket cannot outlive the request that asked for it. The library awaits
 * the CONNECT reply with no abort hook or timeout, so a proxy that accepts TCP and never answers kept
 * its socket open after ws abandoned the handshake: one more open connection per reconnect attempt.
 * The socket is destroyed when the request is aborted (what ws does) or when the reply is overdue (a
 * request destroyed before it has a socket emits nothing). The signal has to be in connectOpts while
 * super.connect() runs synchronously, which is where the socket is opened; it is restored right after
 * so concurrent requests on the agent keep their own.
 */
class AbortableHttpsProxyAgent extends HttpsProxyAgent<string> {
  constructor(
    proxyUrl: string,
    private readonly connectTimeoutMs: number,
  ) {
    super(proxyUrl);
  }

  override async connect(req: ClientRequest, opts: Parameters<HttpsProxyAgent<string>['connect']>[1]): Promise<Socket> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    req.once('abort', abort);
    const timer = setTimeout(abort, this.connectTimeoutMs);
    timer.unref();
    const connectOpts = this.connectOpts;
    this.connectOpts = { ...connectOpts, signal: controller.signal };
    const pending = super.connect(req, opts);
    this.connectOpts = connectOpts;
    try {
      return await pending;
    } finally {
      clearTimeout(timer);
      req.off('abort', abort);
    }
  }
}

/**
 * Build the Node-layer agent for a session egress proxy (#859). The WhatsApp WebSocket (`agent`), media
 * uploads and the library's own downloads (`fetchAgent`) ride it; the adapter's downloads and the version
 * lookup go through global fetch, which needs {@link createProxyDispatcher} instead. Credentials stay in the URL and are
 * authenticated on the socket itself, so none of the Chromium CDP auth timing the wwjs engine is
 * exposed to applies here. The scheme set matches the create-session DTO validator; anything else
 * (a pre-validation DB row) throws, failing the session closed rather than silently going direct.
 */
export function createProxyAgent(proxyUrl: string, connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS): Agent {
  const { protocol } = new URL(proxyUrl);
  if (protocol === 'http:' || protocol === 'https:') {
    return new AbortableHttpsProxyAgent(proxyUrl, connectTimeoutMs);
  }
  if (protocol === 'socks4:' || protocol === 'socks5:') {
    const agent = new SocksProxyAgent(proxyUrl);
    // The library passes URL.hostname through, so an IPv6 literal keeps its brackets and fails as a
    // DNS lookup of "[::1]". Mutated in place: userId and password are non-enumerable on this object.
    agent.proxy.host = agent.proxy.host?.replace(/^\[|\]$/g, '');
    return agent;
  }
  throw new Error(`Unsupported proxy protocol for the baileys engine: ${protocol}`);
}

/** How long a Signal key stays in memory in front of the key files: the default of Baileys' own cache. */
const SIGNAL_KEY_CACHE_TTL_MS = 5 * 60_000;

/** The key cache as this module makes it: a Baileys CacheStore whose calls all answer at once. */
export interface KeyCache extends CacheStore {
  readonly size: number;
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): boolean;
  del(key: string): boolean;
  flushAll(): void;
}

/**
 * The cache behind `makeCacheableSignalKeyStore`, one for each socket. Earlier Baileys releases built a NodeCache
 * whose internal interval timer only close() cleared; this timer-free cache also avoids per-entry purge timers and
 * expires entries on reads/writes, becoming garbage once the socket that holds it is collected.
 */
export function createKeyCache(ttlMs: number = SIGNAL_KEY_CACHE_TTL_MS, now: () => number = Date.now): KeyCache {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    get size() {
      return entries.size;
    },
    get<T>(key: string): T | undefined {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value as T;
    },
    set<T>(key: string, value: T): boolean {
      // Every entry lives the same time, so keeping the Map in the order of writing keeps the expired ones in front.
      entries.delete(key);
      const at = now();
      for (const [oldKey, { expiresAt }] of entries) {
        if (expiresAt > at) break;
        entries.delete(oldKey);
      }
      entries.set(key, { value, expiresAt: at + ttlMs });
      return true;
    },
    del: (key: string): boolean => entries.delete(key),
    flushAll(): void {
      entries.clear();
    },
  };
}

/**
 * When WhatsApp linked this device, epoch ms: the timestamp (seconds) of the device identity the pairing stored in the
 * credentials, so a later start reads the same. Undefined when they hold none or it cannot be read.
 */
function deviceLinkedAt(
  lib: typeof BaileysLib | undefined,
  account: { details?: Uint8Array | null } | null | undefined,
): number | undefined {
  if (!lib || !account?.details) return undefined;
  try {
    const seconds = parseBaileysNumber(lib.proto.ADVDeviceIdentity.decode(account.details).timestamp);
    return seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** What the close branch reports about one socket; `loggingIn` is false for a registration. */
const newSocketProgress = (loggingIn: boolean) => ({
  startedAt: Date.now(),
  loggingIn,
  wsOpened: false,
  linked: false,
  loginConfirmed: false,
  opened: false,
});

/**
 * Connection lifecycle extracted from BaileysAdapter: connect/reconnect with capped backoff, QR
 * rendering, logout with the remove-companion-device ACK, terminal-close handling, and the state
 * behind them (sock, status, reconnect counters, the lazily-loaded library). The adapter keeps the
 * public IWhatsAppEngine members as thin forwarders and injects this narrow host surface via
 * closures, so the delegate never touches adapter state directly; the two state fields the rest of
 * the adapter reads live (`sock`) are public here and aliased by adapter accessors.
 */
export interface BaileysLifecycleHost {
  readonly logger: ReturnType<typeof createLogger>;
  /** This session's multi-file auth dir (authDir/sessionId) — wiped by clearAuthState on terminal logout. */
  readonly authPath: string;
  /** Adapter config, passed through: proxyUrl/sessionId in connectInner, messageStore/dbSessionId in
   *  the retry-getMessage path and logout's session cleanup. */
  readonly config: BaileysAdapterConfig;
  /** Live-call cache handle — the map is owned by the events delegate (call events + rejectCall);
   *  lifecycle teardown clears it so a late rejectCall() reports not-found on a dead socket. */
  readonly liveCalls: Map<string, { callFrom: string; expiresAt: number }>;
  /** The library failed to read a stored message (see BaileysEvents.noteUnreadStoredMessage). */
  noteUnreadStoredMessage?(key: BaileysLib.WAMessageKey): void;
  /** Whether the session keeps the copy of a message the store refused, to write it once it answers. */
  isStoredCopyKept?(messageId: string): boolean;
  /** A status this session posted, or the deletion of one, for as long as a status is up. */
  postedStatus?(id: string): PostedStatus | undefined;
  /** A change this session sent lately (see BaileysMessagingHost.rememberOwnChange). */
  sentChange?(id: string): BaileysLib.WAMessage | undefined;
  /**
   * Whether `id` is that of a message that was deleted for everyone, or of an edit this session sent of one. The answer
   * to a deletion that is out is waited for.
   */
  isWithdrawn?(id: string): Promise<boolean>;
  /** The stored messages of the unlinked account are about to be cleared (see EngineEventCallbacks). */
  onStoredAccountCleared?(): void;
  /** How many times the account was unlinked and its stored state cleared: a read begun before one is not the new account's. */
  accountClears?(): number;
  /** The database refused that clear: it runs again up to `before` once it answers (see EngineEventCallbacks). */
  onStoredAccountWipeRefused?(before: Date): void;
  /** `628999:12@s.whatsapp.net` / `628999@s.whatsapp.net` -> `628999`. */
  extractPhone(id: string | undefined): string | null;
  toNeutralJid(jid: string): string;
  /** Persist contact records pushed by the socket (contacts.upsert/update, messaging-history.set). */
  upsertContacts: BaileysSessionStore['upsertContacts'];
  /** Persist chat records pushed by the socket (chats.upsert/update, messaging-history.set). */
  upsertChats: BaileysSessionStore['upsertChats'];
  /** Drop chats the socket reports deleted (chats.delete). */
  removeChats: BaileysSessionStore['removeChats'];
  /** Take in an action of the app-state sync, as the patched library reports it (openwa.sync-action). */
  noteSyncAction?: BaileysSessionStore['noteSyncAction'];
  /** Apply the deletions of the app-state sync after a link (openwa.sync-actions.done). */
  settleSyncedDeletions?: BaileysSessionStore['settleSyncedDeletions'];
  /** The socket of the app-state actions is gone: settle (unless refused) or drop what they left pending. */
  endSyncActions?: BaileysSessionStore['endSyncActions'];
  /** Tell the session store when WhatsApp linked this device (each open). */
  setLinkedAt?: BaileysSessionStore['setLinkedAt'];
  /** End the wait for the replay of a chat's mark-read write: a count the filter took out was that replay. */
  endReadEcho?: BaileysSessionStore['endReadEcho'];
  /** Apply a deletion of the chat the library dropped for an update of which the filter leaves nothing. */
  weighDeletion?: BaileysSessionStore['weighDeletion'];
  /** Forget the replays the session awaits of its own mark-read writes: the socket that held them is replaced. */
  dropReadEchoes?: BaileysSessionStore['dropReadEchoes'];
  /** Drop cached send-path recipient number-id lookups when a socket is replaced or torn down. */
  clearNumberIdCache?: () => void;
  /** List the chats the gateway stored messages of (once, before the first socket opens). */
  seedStoredPreviews: BaileysSessionStore['seedStoredPreviews'];
  /** Take up what the chats held unread when the last engine stopped (once, after the stored chats are listed). */
  seedUnread: BaileysSessionStore['seedUnread'];
  /** Note nothing of the unread counts any more: they were written for the next engine, here or elsewhere. */
  closeUnread?: BaileysSessionStore['closeUnread'];
  /** Learn lid<->phone mappings pushed by the socket (messaging-history.set, lid-mapping.update). */
  addLidMappings: BaileysSessionStore['addLidMappings'];
  handleMessagesUpsert: BaileysEvents['handleMessagesUpsert'];
  handleMessagesUpdate: BaileysEvents['handleMessagesUpdate'];
  handleMessageReceiptUpdate: BaileysEvents['handleMessageReceiptUpdate'];
  logContactEvent: BaileysEvents['logContactEvent'];
  handleGroupParticipantsUpdate: BaileysEvents['handleGroupParticipantsUpdate'];
  handleGroupsUpdate: BaileysEvents['handleGroupsUpdate'];
  handleGroupsUpsert: BaileysEvents['handleGroupsUpsert'];
  handleGroupJoinRequest: BaileysEvents['handleGroupJoinRequest'];
  handleCallEvents: BaileysEvents['handleCallEvents'];
  handlePresenceUpdate: BaileysEvents['handlePresenceUpdate'];
  /** Drop the store writes of messages still being processed; called before an unlink wipes the store. */
  fenceStoredWrites: BaileysEvents['fenceStoredWrites'];
  /** Inbound media download limiter closed on teardown so queued tasks fail fast when fenced. */
  readonly inboundLimiter?: ConcurrencyLimiter;
  captureHistoryMessages: BaileysHistory['captureHistoryMessages'];
  /** Backfill names the initial sync skipped (runs on connection 'open'). */
  hydrateNames: BaileysHistory['hydrateNames'];
  /** Pull the saved address book from a snapshot (a first link's pull, once its history sync is quiet). */
  restoreAddressbookSnapshot: BaileysHistory['restoreAddressbookSnapshot'];
  /** The currently-registered onQRCode callback, if any (assigned at initialize()). */
  getOnQRCode(): EngineEventCallbacks['onQRCode'];
  /** The currently-registered onReady callback, if any (assigned at initialize()). */
  getOnReady(): EngineEventCallbacks['onReady'];
  /** The currently-registered onPushNameChanged callback, if any (assigned at initialize()). */
  getOnPushNameChanged(): EngineEventCallbacks['onPushNameChanged'];
  /** The currently-registered onDisconnected callback, if any (assigned at initialize()). */
  getOnDisconnected(): EngineEventCallbacks['onDisconnected'];
  /** The currently-registered onReconnecting callback, if any (assigned at initialize()). */
  getOnReconnecting(): EngineEventCallbacks['onReconnecting'];
  /** The currently-registered onError callback, if any (assigned at initialize()). */
  getOnError(): EngineEventCallbacks['onError'];
  /** The currently-registered onStateChanged callback, if any (assigned at initialize()). */
  getOnStateChanged(): EngineEventCallbacks['onStateChanged'];
  /** The currently-registered onCredentialTeardownStarted callback, if any (assigned at initialize()). */
  getOnCredentialTeardownStarted(): EngineEventCallbacks['onCredentialTeardownStarted'];
  /** The currently-registered onAccountRestriction callback, if any (assigned at initialize()). */
  getOnAccountRestriction(): EngineEventCallbacks['onAccountRestriction'];
}

export class BaileysLifecycle {
  /** A close more than this long after the previous close restarts the backoff counter from scratch
   *  instead of inheriting an old incident's attempts. The backoff wait counts toward the gap. */
  private static readonly RECONNECT_STABILITY_RESET_MS = 5 * 60_000;
  /** How long a first link's history sync must stay silent before the address-book pull runs. */
  private static readonly ADDRESSBOOK_QUIET_MS = 20_000;

  /** Live Baileys socket, null when disconnected. Public so the adapter's `sock` accessor can alias
   *  it (an unmodified spec pokes `adapter.sock` through a cast; delegate hosts read it live). */
  sock: WASocket | null = null;
  private status: EngineStatus = EngineStatus.DISCONNECTED;
  private qrCode: string | null = null;
  private qrRenderSequence = 0;
  private phoneNumber: string | null = null;
  private pushName: string | null = null;
  /** Aborted by disconnect()/logout()/destroy() and terminal closes; the adapter is single-use from then on. */
  private readonly teardown = new AbortController();
  private get intentionalClose(): boolean {
    return this.teardown.signal.aborted;
  }
  private readonly versionResolver: BaileysVersionResolver;
  private connecting = false;
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** The current socket's BAILEYS_WS_CONNECTING_DEADLINE_MS backstop. */
  private connectingTimer?: ReturnType<typeof setTimeout>;
  /** A first link's pending address-book pull (see scheduleAddressbookRestore). */
  private addressbookTimer?: ReturnType<typeof setTimeout>;
  /** A requested pairing code's timers: dropping the superseded QR, then ending the wait (see requestPairingCode). */
  private pairingTimers: ReturnType<typeof setTimeout>[] = [];
  /** Date.now() of the last close that scheduled a reconnect — input to the stability reset. */
  private lastConnectionCloseAt = 0;
  /** How far the current socket has got, for the close log and the reconnect report (see closeStage). */
  private socketProgress = newSocketProgress(false);
  /** Set by the first connect, which is the only one that may seed the listing from the stored messages. */
  private storedPreviewsRead = false;
  /** The number of the account the credentials name once its link is complete, as of the latest connect. */
  private accountPhone?: string;
  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  private lib?: typeof BaileysLib;
  /** The session proxy's fetch dispatcher, built on first use and closed at teardown. */
  private dispatcher?: Dispatcher;
  /** The active socket's proxy agent, destroyed on replacement or teardown. */
  private proxyAgent?: Agent;
  /** One-shot latch so duplicate 401 loggedOut closes run remote-logout cleanup at most once. */
  private remoteLoggedOutHandled = false;
  /** Active auth-state instances opened by this lifecycle, fenced and drained before wiping authPath. */
  private readonly authClosers = new Set<() => Promise<void>>();
  /** In-flight drain promises from auth states already fenced ahead of clearAuthState(). */
  private readonly authDrains = new Set<Promise<void>>();
  /** Listeners this lifecycle registered on `sock.ev`, so teardown detaches only ours and keeps Baileys' internal ones. */
  private readonly socketListeners = new WeakMap<WASocket, Array<[string, UntypedListener]>>();
  /**
   * The participant lists Baileys reuses for group sends instead of querying one per message. Kept up to
   * date by the group events registered below, dropped with every socket (see dropConnectionState).
   * Public so the groups delegate can forget a group right after it changes its membership.
   */
  readonly groupMetadata = new GroupMetadataCache(groupMetadataCacheTtlMs());
  /** Whom a group message or a status went to, kept across sockets like the ids of the messages themselves. */
  readonly resendGuard: BaileysResendGuard;

  /** The scheduled messages still sealed. Public so the history delegate can add those the history sync brings. */
  readonly scheduledMessages: ScheduledMessageCache;

  constructor(private readonly host: BaileysLifecycleHost) {
    this.scheduledMessages = createScheduledMessageCache(this.host.authPath, this.host.logger);
    this.resendGuard = new BaileysResendGuard(this.host, this.groupMetadata);
    this.versionResolver = new BaileysVersionResolver({
      authDir: this.host.config.authDir || path.dirname(this.host.authPath),
      sessionId: this.host.config.sessionId,
      logger: this.host.logger,
      proxyUrl: this.host.config.proxyUrl,
    });
  }

  /** The module once {@link loadLib} has loaded it, which happens before any socket exists. */
  get loadedLib(): typeof BaileysLib | undefined {
    return this.lib;
  }

  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  async loadLib(): Promise<typeof BaileysLib> {
    return (this.lib ??= await import('@whiskeysockets/baileys'));
  }

  /** Dispatcher for Baileys' global-fetch calls: undefined without a proxy (direct). */
  fetchDispatcher(): Dispatcher | undefined {
    const { proxyUrl } = this.host.config;
    if (!proxyUrl) {
      return undefined;
    }
    return (this.dispatcher ??= createProxyDispatcher(proxyUrl));
  }

  /**
   * Drop the proxy's pooled tunnels at teardown instead of leaving them to idle out. close(), not
   * destroy(): a request already in progress finishes. A later fetch builds a fresh dispatcher.
   */
  private closeFetchDispatcher(): void {
    const dispatcher = this.dispatcher;
    this.dispatcher = undefined;
    void dispatcher?.close().catch(() => undefined);
  }

  private trackedSocketEvents(sock: WASocket): {
    on<T extends keyof BaileysEventMap>(event: T, listener: (arg: BaileysEventMap[T]) => void): void;
    on<T = unknown>(event: string, listener: (arg: T) => void): void;
  } {
    let list = this.socketListeners.get(sock);
    if (!list) {
      list = [];
      this.socketListeners.set(sock, list);
    }
    const tracked = list;
    return {
      on: (event: string, listener: UntypedListener): void => {
        (sock.ev as unknown as UntypedEmitter).on(event, listener);
        tracked.push([event, listener]);
      },
    };
  }

  private detachSocketListeners(
    sock: WASocket | null | undefined,
    keep: readonly string[] = [],
    options: { settle?: boolean } = {},
  ): void {
    const settle = options.settle ?? true;
    // The first-sync chat updates the buffer still holds reach the store before nothing listens: a stop or a handover
    // ends the socket unheard, so the close that releases them otherwise (scripts/patch-baileys-event-buffer.js) is not.
    // Not on a refused link (the one detach that keeps listeners to follow its unlink) and not on an unlink teardown:
    // nothing of that account is kept.
    try {
      if (!keep.length && settle) {
        (sock?.ev as { releaseFirstSyncChatUpdates?: () => void } | undefined)?.releaseFirstSyncChatUpdates?.();
      }
      // Likewise the deletions of a link's app-state sync still running, whose end goes unheard; the dates of
      // deletions the socket's buffer held go with it.
      this.host.endSyncActions?.(!keep.length && settle);
    } catch (error) {
      this.host.logger.warn('Could not keep the chat states of the first sync', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const ev = sock?.ev as UntypedEmitter | undefined;
    const remove =
      typeof ev?.off === 'function'
        ? ev.off.bind(ev)
        : typeof ev?.removeListener === 'function'
          ? ev.removeListener.bind(ev)
          : undefined;
    if (sock && remove) {
      const tracked = this.socketListeners.get(sock);
      if (!tracked) return;
      const remaining: Array<[string, UntypedListener]> = [];
      for (const entry of tracked) {
        const [event, listener] = entry;
        if (keep.includes(event)) {
          remaining.push(entry);
          continue;
        }
        try {
          remove(event, listener);
        } catch {
          // Safe no-op for already-closed or minimal stub sockets.
        }
      }
      if (remaining.length > 0) this.socketListeners.set(sock, remaining);
      else this.socketListeners.delete(sock);
      return;
    }
    if (sock) {
      const tracked = this.socketListeners.get(sock);
      if (tracked) {
        const remaining = tracked.filter(([event]) => keep.includes(event));
        if (remaining.length > 0) this.socketListeners.set(sock, remaining);
        else this.socketListeners.delete(sock);
      }
    }
    for (const event of [...SOCKET_EVENTS, ...SYNC_ACTION_EVENTS]) {
      if (keep.includes(event)) continue;
      try {
        ev?.removeAllListeners?.(event);
      } catch {
        // Safe no-op for already-closed or minimal stub sockets.
      }
    }
  }

  private destroyAgent(agent: Agent | undefined): void {
    try {
      agent?.destroy?.();
    } catch {
      // Best-effort cleanup of proxy sockets.
    }
  }

  private destroyProxyAgent(): void {
    const agent = this.proxyAgent;
    this.proxyAgent = undefined;
    this.destroyAgent(agent);
  }

  async initialize(): Promise<void> {
    // Single-use after teardown: disconnect()/destroy()/forceDestroy()/logout() set this latch, and
    // it must NOT be re-armed here. A retired adapter (e.g. one whose session was stopped/deleted
    // during the service's pre-initialize window) would otherwise open a fresh socket no caller is
    // tracking. A new adapter starts with the latch false, so the first initialize() proceeds; a
    // later teardown leaves it true for the adapter's lifetime. connectInner() re-checks the latch
    // after its auth/version awaits as a fence against teardown during those I/O steps.
    if (this.intentionalClose) {
      return;
    }
    const chatStateStore = this.host.config.chatStateStore;
    if (chatStateStore) {
      await chatStateStore.refreshSession(this.host.config.sessionId).catch(() => undefined);
      // A teardown during that read must still keep this adapter from opening a socket.
      if (this.intentionalClose) {
        return;
      }
    }

    // An install that skipped a Baileys patch fails later with errors that name no cause, such as a
    // newsletter create that cannot parse its reply.
    // Say so here instead, while the operator is still looking at the startup logs.
    const unapplied = unappliedPatches('baileys');
    if (unapplied.length) {
      this.host.logger.error(unappliedPatchesMessage('baileys', unapplied));
    }

    try {
      await this.connect();
    } catch (err) {
      this.setStatus(EngineStatus.FAILED);
      this.host.getOnError()?.(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private async connect(): Promise<void> {
    // I4: in-flight guard — skip if a connect() is already in progress.
    if (this.connecting) {
      return;
    }
    this.connecting = true;
    try {
      await this.connectInner();
    } finally {
      this.connecting = false;
    }
  }

  private async connectInner(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.setStatus(EngineStatus.INITIALIZING);
    // Build the egress proxy agent BEFORE any auth-state I/O so an unusable proxy value fails the
    // session (engine_error) instead of silently connecting direct (#859).
    let proxyAgent: Agent | undefined;
    let agentAdopted = false;
    let closeAuth: (() => Promise<void>) | undefined;
    let authAdopted = false;
    if (this.host.config.proxyUrl) {
      proxyAgent = createProxyAgent(this.host.config.proxyUrl);
      const { protocol, host } = new URL(this.host.config.proxyUrl);
      // Credential-stripped, matching the wwjs adapter's log line (#628).
      this.host.logger.log(`Using proxy: ${protocol}//${host}`, { sessionId: this.host.config.sessionId });
      if (hasUnauthenticatableSocks4Credentials(this.host.config.proxyUrl)) {
        this.host.logger.warn(
          `Proxy for session ${this.host.config.sessionId} has credentials on a SOCKS4 proxy, which has no ` +
            `authentication step: the user name is sent as the connect request's user id and the password is ` +
            `dropped. Use a socks5, http or https proxy, or an IP-authorized one.`,
        );
      }
    }
    try {
      const b = await this.loadLib();
      // The first load of the library takes a while; a stop meanwhile must not have the auth dir created for it.
      if (this.intentionalClose) {
        return;
      }
      const pairs = this.host.config.lidMappingStore;
      const auth = await useAtomicMultiFileAuthState(
        this.host.authPath,
        b,
        this.host.logger,
        undefined,
        pairs?.readPhonesForLids && (lids => pairs.readPhonesForLids!(lids)),
      );
      const { state, saveCreds } = auth;
      closeAuth = typeof auth.close === 'function' ? auth.close : undefined;
      if (closeAuth) {
        this.authClosers.add(closeAuth);
      }
      // A teardown during those loads already closed the dispatcher: the lookup would build a new one
      // that nothing closes and send the stopped session's requests through its proxy. One during the
      // lookup aborts it, and the latch check below bails.
      if (this.intentionalClose) {
        return;
      }
      // A pairing-code request writes creds.me before the code is entered, and only a completed pairing
      // writes creds.account. Baileys logs in whenever creds.me is set, so a code that was never entered
      // would turn every later connect into a login for a device that does not exist, and no QR could follow.
      if (state.creds.me && !state.creds.account) {
        this.host.logger.warn('Discarding a pairing code that was never entered; the session shows a new QR', {
          sessionId: this.host.config.sessionId,
        });
        delete state.creds.me;
        delete state.creds.pairingCode;
        // Dropped in memory either way: a failed save only means the next connect drops it again.
        await saveCreds().catch(err =>
          this.host.logger.warn('Could not save the credentials after discarding an unfinished pairing', {
            sessionId: this.host.config.sessionId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        if (this.intentionalClose) {
          return;
        }
      }
      // A new engine starts with no chats (see BaileysSessionStore). The first connect lists the stored ones
      // while no socket exists, so no message, edit or delete can come between the read and the seed. A first
      // link has no account yet and gets its chats from history sync, which the connect after the scan must
      // not race, so a connect that cannot seed still uses up the one read.
      const me = state.creds.account ? state.creds.me?.id : undefined;
      this.accountPhone = me ? userPart(me) : undefined;
      if (!this.storedPreviewsRead) {
        this.storedPreviewsRead = true;
        if (me) {
          await this.seedStoredPreviews(userPart(me));
          await this.seedUnread();
          if (this.intentionalClose) {
            return;
          }
        }
      }
      const version = await this.versionResolver.resolve(b, {
        dispatcher: this.fetchDispatcher(),
        signal: this.teardown.signal,
      });
      // BaileysLogger matches ILogger exactly; cast needed because the module resolves the type
      // through a deep import path that TypeScript does not auto-unify here. Shared by the key
      // store wrapper below and the socket itself, rather than constructing two instances.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const baileysLogger = createBaileysLogger() as unknown as ILogger;

      // Wrap the raw file-backed signal key store with Baileys' own official caching layer.
      // Without it, every session read/write hits disk directly with no protection against a
      // write-then-immediate-read race — observed here as a freshly-established Signal session
      // appearing "missing" moments later, forcing Baileys to discard it and start a brand new
      // PreKey handshake on the very next send (visible as repeated "Closing session" log spam and
      // the recipient stuck on "waiting for this message" until a slow WhatsApp-side retry rescues
      // it). makeCacheableSignalKeyStore keeps the just-written state visible in memory immediately,
      // regardless of disk I/O timing. The cache is this socket's own and holds no timer (see createKeyCache).
      state.keys = b.makeCacheableSignalKeyStore(state.keys, baileysLogger, createKeyCache());

      // C2: resurrect-after-stop guard — if disconnect/logout/destroy ran during the awaits above,
      // bail now so we don't create a live socket for a session that was intentionally stopped.
      if (this.intentionalClose) {
        return;
      }

      // An internal reconnect (transient drop) overwrites this.sock WITHOUT going through
      // disconnect/logout/destroy, so the previous socket's WebSocket and the 18 ev listeners we
      // register below would leak on every reconnect. Tear the prior socket down first. Detach OUR
      // connection.update listener BEFORE end(): Baileys' own end() emits a synthetic
      // connection.update {connection:'close'} once the WebSocket has closed, which — if still wired —
      // would re-enter handleConnectionUpdate and schedule a spurious second reconnect.
      const previous = this.sock;
      this.sock = null;
      if (previous) {
        this.detachSocketListeners(previous);
        try {
          void previous.end(undefined);
        } catch {
          // end() may already have run from Baileys' own close handler: a safe no-op.
        }
        for (const priorClose of [...this.authClosers]) {
          if (priorClose !== closeAuth) this.fenceAuthState(priorClose);
        }
      }
      this.destroyProxyAgent();

      // Group changes made while the previous socket was down never reached it, so nothing it cached is
      // trusted by the next one. The same holds for the replay of a write it still held: ending the socket destroys its
      // event buffer, and a zero the next socket brings is a read of the account, not that replay.
      this.groupMetadata.clear();
      this.host.clearNumberIdCache?.();
      this.host.dropReadEchoes?.();
      this.cancelPairingWindow();
      this.resetHeldChats();

      const fetchDispatcher = this.fetchDispatcher();
      const sock: WASocket = b.default({
        auth: state,
        version,
        browser: BAILEYS_BROWSER,
        printQRInTerminal: false,
        // Session egress proxy (#859): the WS, media uploads and the downloads Baileys runs itself (the
        // history-sync payload, the app-state external blobs) share one agent; undefined = direct. The
        // adapter's own media downloads use fetchDispatcher() instead.
        agent: proxyAgent,
        fetchAgent: proxyAgent,
        // The same dispatcher for the fetches Baileys runs off this config itself: a URL handed to a
        // send (a product card image) and the catalog changes.
        // Without it they leave direct from the host IP even on a proxied session. `{}` is Baileys' own
        // default for the key, and is what an unproxied session gets.
        options: fetchDispatcher ? { dispatcher: fetchDispatcher } : {},
        // Enable the initial sync. Baileys defaults `shouldSyncHistoryMessage` to `() => !!syncFullHistory`,
        // so leaving both unset disables ALL history + app-state sync - no contacts, chats, recent history,
        // or lid->phone mappings ever arrive (the address-book app-state sync only runs once history sync is
        // enabled; see WhiskeySockets/Baileys Socket/index.js + Socket/chats.js). Returning true enables it
        // while keeping the full-archive download opt-in: with syncFullHistory false WhatsApp sends the
        // RECENT window + the full contact/app-state snapshot, not the entire message history.
        shouldSyncHistoryMessage: () => process.env.BAILEYS_SYNC_HISTORY !== 'false',
        syncFullHistory:
          process.env.BAILEYS_SYNC_HISTORY !== 'false' && process.env.BAILEYS_SYNC_FULL_HISTORY === 'true',
        // Baileys defaults markOnlineOnConnect to true: every (re)connect broadcasts `available`,
        // and WhatsApp suppresses the paired phone's push notifications while any linked device is
        // online — a 24/7 gateway then permanently silences the phone (#871). Set
        // BAILEYS_MARK_ONLINE_ON_CONNECT=false to stay invisible; the default preserves prior
        // behavior. Note this only gates the on-connect presence: the typing / chat-state API still
        // sends per-chat presence for that call regardless.
        markOnlineOnConnect: marksOnlineOnConnect(),
        scheduledMessageCache: this.scheduledMessages,
        // Baileys defaults this to `async () => undefined` (Defaults/index.js). Without a real
        // implementation, WhatsApp's message-retry protocol — triggered whenever a recipient's client
        // fails to decrypt on the first attempt — has nothing to resend, so the recipient is stuck on
        // "waiting for this message" indefinitely instead of the retry resolving it within seconds.
        // Backed by the same messageStore used for reply/forward/react/delete-by-id. Baileys relays the
        // answer to key.remoteJid, and a retry receipt names its message by id alone, so a stored message
        // from a provably different chat is refused: a forged receipt must not pull it into this one.
        // Baileys asks for a retried message as the account's own (key.fromMe) and sends what this returns
        // again under the account's identity, so such a lookup is answered only with a message the account
        // sent. A vote or an RSVP names a poll or an event of another author with fromMe false, and is
        // still read.
        getMessage: async key => {
          if (!key.id) {
            return undefined;
          }
          // The store holds no status posted here, and Baileys forgets its own copy when the connection ends. Asked for
          // under another chat, a status stays unknown: it would reach people it was not posted to.
          const posted = chatKind(key.remoteJid ?? '') === 'status' && this.host.postedStatus?.(key.id)?.message;
          if (posted) return posted;
          // Nor does it hold a change sent here, of which Baileys forgets its copy at the first request outside a group.
          // A read that fails is noted, so an RSVP the library cannot decrypt for it is kept instead of lost.
          const stored =
            this.host.sentChange?.(key.id) ??
            (await this.host.config.messageStore
              ?.getMessage(this.host.config.dbSessionId, key.id)
              .catch((error: unknown) => {
                this.host.noteUnreadStoredMessage?.(key);
                throw error;
              }));
          if (!stored) {
            // Not written yet, its copy kept: what the library could not read for it is kept as for a failed read.
            if (this.host.isStoredCopyKept?.(key.id)) this.host.noteUnreadStoredMessage?.(key);
            return undefined;
          }
          if (key.fromMe && stored.key.fromMe !== true) {
            return undefined;
          }
          // The store keeps the message as JSON, where the library's encoder takes the name of an enum value for 0.
          const message = stored.message ? b.proto.Message.fromObject(stored.message) : undefined;
          // An RSVP to an event this account posted in a 1:1 chat names the event by its key as the guest
          // sees it, so its remoteJid is this account. Baileys 7.1 rewrites that key to our side, but one left as
          // the guest wrote it is asked for so: our own 1:1 message asked for under our own jid is that same chat.
          const bare = (jid: string): string => `${userPart(jid)}@${jid.split('@')[1]}`;
          const asked = key.remoteJid ? bare(key.remoteJid) : undefined;
          const me = this.sock?.user;
          const askedByGuest =
            !!asked &&
            stored.key.fromMe === true &&
            chatKind(stored.key.remoteJid ?? '') === 'individual' &&
            [me?.id, me?.lid].some(own => !!own && bare(own) === asked);
          if (askedByGuest) {
            return message;
          }
          const neutral = (jid: string): string => this.host.toNeutralJid(jid);
          const chat = keyChatIds(stored.key);
          if (differentWaIds(chat, [key.remoteJid], neutral)) {
            return undefined;
          }
          // A lid the session cannot map cannot be compared with a phone-number chat, so ask Baileys'
          // own mapping (a local store read) for its phone number too. When neither knows it, the retry
          // is still answered: refusing then would leave a real recipient waiting for good, at the cost of
          // answering a requester known only by such a lid that holds the id of a phone-number chat's message.
          // The stored side is not looked up: a message filed under a lid with no number beside it, as the
          // account's own message typed in a chat addressed by lid is, answers a retry asked by any phone number.
          const lid = key.remoteJid;
          if (lid?.endsWith('@lid') && neutral(lid).endsWith('@lid')) {
            const pn = await this.sock?.signalRepository?.lidMapping?.getPNForLID(lid).catch(() => null);
            if (pn && differentWaIds(chat, [pn], neutral)) {
              return undefined;
            }
          }
          return message;
        },
        // Every group send needs the group's participant list, and without this Baileys queries it for each
        // message. Read through the cache, on a miss with the same query Baileys would have made; a failure
        // surfaces as the send's own, exactly as before. 0 in BAILEYS_GROUP_METADATA_CACHE_TTL_MS switches it
        // off, and Baileys then queries on its own.
        cachedGroupMetadata: jid => this.groupMetadata.read(jid, () => sock.groupMetadata(jid)),
        // Read by scripts/patch-baileys-receipts.js, so Baileys' own type does not name them.
        ...({
          openwaSentTo: (chat: string, id: string, to: string[]) => this.resendGuard.record(chat, id, to),
          openwaMayResend: (chat: string, ids: string[], by: string) => this.resendGuard.allowed(sock, chat, ids, by),
          openwaIsWithdrawn: (id: string) => this.host.isWithdrawn?.(id),
        } as object),
        logger: baileysLogger,
      });

      // Baileys logs in whenever creds.me is set and registers otherwise. It reports a login only once
      // the pre-key upload and the activation that follow it are done (connection 'open'); the frame that
      // confirms the login comes first, and whether it came tells a login WhatsApp never answered from
      // one that failed afterwards. The object belongs to this socket, so a late frame of a replaced
      // socket cannot mark the next one.
      const progress = newSocketProgress(Boolean(state.creds.me));
      this.socketProgress = progress;
      try {
        sock.ws.on('CB:success', () => {
          progress.loginConfirmed = true;
        });
        // A socket that never opens (no network, a dead proxy, a refused upgrade, the connecting deadline) closes
        // before any frame is exchanged, and says nothing about the login: it is reported as such.
        sock.ws.on('open', () => {
          progress.wsOpened = true;
        });
        // The library tells of a refusal without its device, and joins those of one message that come close together.
        sock.ws.on('CB:ack,class:message', ({ attrs: { error, from, id, participant } }: BinaryNode) => {
          if (error && from && id) this.resendGuard.noteRefused(from, id, participant);
        });

        // WhatsApp asks some accounts for a passkey before it completes a link: a WebAuthn assertion the new
        // device has to return. Baileys acknowledges the request and does nothing else, so the link stalls
        // and the session keeps showing QR codes with no word of why (#560). Nothing here can answer the
        // request; saying that it arrived is what turns a silent stall into a known limit. It is reported
        // as a restriction because that is what it is, and because the request comes with no status change:
        // the restriction is the one channel that reaches the API, the dashboard and the webhook without one.
        // A connection that has opened completed its login, so a request that arrives after that does not
        // stand in the way of it, and is not reported: nothing would lift the restriction again.
        let passkeyAsked = false;
        sock.ws.on('CB:notification,type:passkey_prologue_request', () => {
          if (this.sock !== sock || this.intentionalClose) return;
          if (passkeyAsked || progress.opened) return;
          passkeyAsked = true;
          this.host.getOnAccountRestriction()?.({ kind: 'passkey_required', code: 'passkey_prologue_request' });
          this.host.logger.warn(
            'WhatsApp asked for a passkey to finish linking this device. The Baileys engine cannot answer ' +
              'that request, so the link will not complete; see "Linking asks for a passkey" in the troubleshooting FAQ.',
            { sessionId: this.host.config.sessionId, action: 'baileys_passkey_required' },
          );
        });

        // Baileys raises the counter above 0 once, when a first link's initial sync ends (or times out).
        // Whole-creds emits carry the field too, so only that transition on a first link arms the pull.
        const ev = this.trackedSocketEvents(sock);
        let awaitingFirstSync = !((state.creds.accountSyncCounter ?? 0) > 0);
        ev.on('creds.update', update => {
          void saveCreds().catch(err => {
            this.host.logger.warn('Baileys creds.update save failed', {
              sessionId: this.host.config.sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
          if (awaitingFirstSync && (update.accountSyncCounter ?? 0) > 0) {
            awaitingFirstSync = false;
            this.scheduleAddressbookRestore(sock);
          }
          // A newly linked account's name syncs only after the connection opened (an app-state push name or an
          // own message), so the one read at open was empty. Before READY the open branch reads it live anyway.
          const name = update.me?.name;
          if (name && name !== this.pushName && this.sock === sock && this.status === EngineStatus.READY) {
            this.pushName = name;
            // The library announces the name in a presence without a type, which WhatsApp takes for `available`.
            if (!marksOnlineOnConnect()) {
              void sock.sendPresenceUpdate('unavailable').catch(error => {
                this.host.logger.warn('Could not stay offline after the account name changed', {
                  sessionId: this.host.config.sessionId,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
            }
            this.host.getOnPushNameChanged()?.(name);
          }
        });
        ev.on('connection.update', update => this.handleConnectionUpdate(update, sock));
        ev.on('messages.upsert', event => {
          this.countHeldFlushMessages(event.messages);
          this.host.handleMessagesUpsert(event);
        });
        ev.on('messages.update', updates => this.host.handleMessagesUpdate(updates));
        ev.on('message-receipt.update', updates => this.host.handleMessageReceiptUpdate(updates));
        ev.on('contacts.upsert', contacts => {
          if (process.env.BAILEYS_SYNC_CONTACTS === 'false') return;
          this.host.logContactEvent('contacts.upsert', contacts);
          this.host.upsertContacts(contacts);
        });
        ev.on('contacts.update', updates => {
          if (process.env.BAILEYS_SYNC_CONTACTS === 'false') return;
          this.host.logContactEvent('contacts.update', updates);
          this.host.upsertContacts(updates);
        });
        ev.on('chats.upsert', chats => {
          this.host.logger.debug('Baileys chats event', {
            action: 'baileys_chats',
            event: 'upsert',
            count: chats?.length ?? 0,
          });
          this.upsertMergedChats(chats);
        });
        ev.on('chats.update', updates => {
          this.host.logger.debug('Baileys chats event', {
            action: 'baileys_chats',
            event: 'update',
            count: updates?.length ?? 0,
          });
          // A disappearing-messages timer changed on the phone (or turned off, which reads null) reaches us as a
          // chat update only, and the cached list's timer is what a group send stamps on its stanza. The same
          // own key makes upsertChats take the new timer.
          for (const update of updates ?? []) {
            if (Object.hasOwn(update, 'ephemeralExpiration')) this.groupMetadata.invalidate(update.id);
          }
          // A message that is none of its own leaves the chat as it was: its count stays out, and so does its time, which
          // would bring back a chat WhatsApp deleted. An update that does not count exactly one message waits for the
          // messages of its flush, which say whether the chat holds a message of its own (see settleHeldChats).
          const now: Partial<Chat>[] = [];
          for (const update of updates ?? []) {
            if (mayHoldOnlyNonContent(update, this.loadedLib)) this.hold(update, false);
            else now.push(this.withRevealedCount(update));
          }
          this.applyChatUpdates(now, update => withoutNonContentMessage(update, this.loadedLib));
        });
        ev.on('chats.delete', ids => {
          this.host.logger.debug('Baileys chats event', {
            action: 'baileys_chats',
            event: 'delete',
            count: ids?.length ?? 0,
          });
          this.host.removeChats(ids);
        });
        // A deletion the app state reports carries the newest message it covered (scripts/patch-baileys-sync-actions.js).
        // Unbuffered, so it is in before the chats.delete of the same sync; one of the sync after a link has none, and
        // is applied when that resync ends. Another resync can end first while it still waits on a later collection.
        ev.on('openwa.sync-action', (action: Parameters<BaileysSessionStore['noteSyncAction']>[0]) =>
          this.host.noteSyncAction?.(action),
        );
        ev.on('openwa.sync-actions.done', (end?: { initial?: boolean }) => {
          if (end?.initial) this.host.settleSyncedDeletions?.();
        });
        // The same events keep the group metadata cache honest: a membership change, a (re)join, a settings
        // change or a whole-metadata snapshot drops that group, so the next send reads it again.
        ev.on('group-participants.update', event => {
          this.groupMetadata.invalidate(event.id);
          this.host.handleGroupParticipantsUpdate(event);
        });
        ev.on('groups.update', updates => {
          this.groupMetadata.applyUpdates(updates);
          this.host.handleGroupsUpdate(updates);
        });
        ev.on('groups.upsert', groups => {
          for (const group of groups) this.groupMetadata.invalidate(group.id);
          this.host.handleGroupsUpsert(groups);
        });
        ev.on('group.join-request', event => this.host.handleGroupJoinRequest(event));
        ev.on('messaging-history.set', history => {
          if (process.env.BAILEYS_SYNC_HISTORY === 'false') return;
          // A chunk still arriving means the pull could be absorbed into the next one: wait again.
          if (this.addressbookTimer) {
            this.scheduleAddressbookRestore(sock);
          }
          // History sync copies conversation.displayName into `name`, which is a chat title, not the
          // address-book saved name (that arrives via contacts.upsert from app-state contactAction).
          // Keep it as the title so chat-name fallback still works, and leave `name` unset so
          // GET /contacts stays the agenda rather than every 1:1 the account has ever opened.
          // A push name entry with nothing in it says nothing of the contact's.
          if (process.env.BAILEYS_SYNC_CONTACTS !== 'false') {
            this.host.upsertContacts(
              (history.contacts ?? []).map(c => ({
                ...c,
                title: c.name,
                notify: c.notify || undefined,
                name: undefined,
              })),
            );
          }
          this.upsertMergedChats(history.chats, true);
          this.host.addLidMappings(history.lidPnMappings ?? []);
          void this.host
            .captureHistoryMessages(history.messages ?? [])
            .catch(error => this.host.logger.warn('Failed to capture history messages', { error: String(error) }));
          this.host.logger.debug('History sync received', {
            action: 'baileys_history_set',
            sessionId: this.host.config.sessionId,
            syncType: history.syncType,
            isLatest: history.isLatest,
            progress: history.progress,
            chats: history.chats?.length ?? 0,
            messages: history.messages?.length ?? 0,
            contacts: history.contacts?.length ?? 0,
            namedContacts: history.contacts?.filter(c => c.name || c.notify).length ?? 0,
            lidContacts: history.contacts?.filter(c => c.lid).length ?? 0,
            lidPnMappings: history.lidPnMappings?.length ?? 0,
          });
        });
        // WhatsApp pushes this when a lid<->phone mapping is learned (renamed from the pre-v7
        // 'chats.phoneNumberShare' event, whose { lid, jid } payload this shape directly replaces).
        ev.on('lid-mapping.update', ({ lid, pn }) => this.host.addLidMappings([{ lid, pn }]));
        ev.on('call', calls => this.host.handleCallEvents(calls));
        ev.on('presence.update', update => this.host.handlePresenceUpdate(update));
      } catch (err) {
        this.detachSocketListeners(sock);
        try {
          void sock.end(undefined);
        } catch {
          // Best-effort cleanup of partially wired socket.
        }
        throw err;
      }

      this.proxyAgent = proxyAgent;
      agentAdopted = true;
      authAdopted = true;
      // Clear the in-flight connect guard before exposing the new socket: a close queued in a
      // microtask during socket setup runs before connect()'s finally block, and must not be
      // dropped as a duplicate close.
      this.connecting = false;
      this.sock = sock;
      this.connectingTimer = setTimeout(() => {
        if (this.sock === sock && sock.ws.isConnecting) {
          void sock.end(new Error(`WebSocket still connecting after ${BAILEYS_WS_CONNECTING_DEADLINE_MS} ms`));
        }
      }, BAILEYS_WS_CONNECTING_DEADLINE_MS);
      this.connectingTimer.unref();
    } finally {
      if (!agentAdopted) {
        this.destroyAgent(proxyAgent);
      }
      if (!authAdopted && closeAuth) {
        this.fenceAuthState(closeAuth);
      }
    }
  }

  /**
   * The chat updates and chunks of one flush that end in a message that is none of its own from a contact and whose
   * count is not that of one message. The library's event buffer adds the counts of a flush, lowers the sum for a
   * message read elsewhere, and emits its chat updates before its messages, so such a chat cannot say whether it holds a
   * message of its own until the messages have been seen: it is held, and settled in the microtask that follows the
   * flush, which runs after all of its events.
   */
  private heldChats: Array<{ chat: Partial<Chat>; merged: boolean; history: boolean }> = [];
  private settleScheduled = false;
  private chatFlushEpoch = 0;
  /** What the library's unread count took the messages of that flush for, per chat. */
  private countedInFlush = new Map<string, { content: number; noContent: number }>();

  private resetHeldChats(): void {
    this.chatFlushEpoch++;
    this.heldChats = [];
    this.countedInFlush = new Map();
    this.settleScheduled = false;
  }

  private countHeldFlushMessages(messages: WAMessage[] | undefined): void {
    const lib = this.loadedLib;
    if (this.heldChats.length === 0 || !lib) return;
    for (const message of messages ?? []) {
      const kind = countedMessageKind(message, lib);
      const chatId = countedChatId(message.key, lib);
      if (!kind || !chatId) continue;
      const counts = this.countedInFlush.get(chatId) ?? { content: 0, noContent: 0 };
      counts[kind]++;
      this.countedInFlush.set(chatId, counts);
    }
  }

  /**
   * The held chats, once their flush has been seen. A flush that counted no message of its own for a chat, and at least
   * one that is none of its own, left the chat with none: a live update loses its message and time, and the count the
   * messages explain (see {@link withoutNonContentOnlyFlush}); a chunk is filtered as a single such message is when its
   * count is exactly the number of them, since the count of a chunk is its own plus theirs. Any other keeps what the
   * library gave it, as before: the flush holds a message of its own, or the count says the chat does.
   */
  private settleHeldChats(): void {
    const held = this.heldChats;
    const counted = this.countedInFlush;
    this.heldChats = [];
    this.countedInFlush = new Map();
    this.settleScheduled = false;
    const lib = this.loadedLib;
    const noContentOnly = (chat: Partial<Chat>): number => {
      const counts = chat.id ? counted.get(chat.id) : undefined;
      return counts && counts.content === 0 ? counts.noContent : 0;
    };
    // The library emits the chunks and upserts of a flush before its updates, and so they are applied.
    const merged = (history: boolean) =>
      held
        .filter(h => h.merged && h.history === history)
        .map(h => {
          const noContent = noContentOnly(h.chat);
          return withoutMergedNonContentMessage(h.chat, lib, noContent === h.chat.unreadCount ? noContent : 1);
        });
    // A flush holds a chat in its history chunk or in its upserts, never in both.
    const chunks = merged(true);
    if (chunks.length) this.host.upsertChats(chunks, true);
    this.host.upsertChats(merged(false));
    this.applyChatUpdates(
      held.filter(h => !h.merged).map(h => h.chat),
      update => {
        const noContent = noContentOnly(update);
        return noContent > 0 ? withoutNonContentOnlyFlush(update, lib, noContent) : update;
      },
    );
  }

  /**
   * The update of a scheduled message whose content just came, counting it as the unread message it is. Baileys counted
   * it when it came sealed, and that count was taken out with the placeholder. A count the update carries stands: it is
   * the placeholder's own, or that of another message of the flush, and it is an increment, not a total.
   */
  private withRevealedCount(update: Partial<Chat>): Partial<Chat> {
    const id = update.messages?.[0]?.message?.key?.id;
    if (!id || Object.hasOwn(update, 'unreadCount') || !this.scheduledMessages.revealing(id)) return update;
    return { ...update, unreadCount: 1 };
  }

  /** Hold a chat that may hold only messages of no content until the messages of its flush have been seen. */
  private hold(chat: Partial<Chat>, merged: boolean, history = false): void {
    this.heldChats.push({ chat, merged, history });
    if (this.settleScheduled) return;
    this.settleScheduled = true;
    const epoch = this.chatFlushEpoch;
    queueMicrotask(() => {
      if (epoch !== this.chatFlushEpoch || this.intentionalClose) return;
      try {
        this.settleHeldChats();
      } catch (error) {
        // No caller is left to throw to: a refused write is logged, as the event handlers' own are.
        this.host.logger.warn('Could not apply the chats of a flush', { error: String(error) });
      }
    });
  }

  /**
   * Hand chat updates to the store as `settle` leaves them, without what a last message that is none of its own put
   * in them. A count taken out may be the one the library summed the replay of the session's own read into, and
   * upsertChats never sees it, so it ends the wait for that replay here.
   */
  private applyChatUpdates(
    updates: Partial<Chat>[],
    settle: (update: Partial<Chat>) => Partial<Chat> | undefined,
  ): void {
    this.host.upsertChats(
      updates.flatMap(update => {
        const kept = settle(update);
        if (update.id && Object.hasOwn(update, 'unreadCount') && !(kept && Object.hasOwn(kept, 'unreadCount'))) {
          this.host.endReadEcho?.(update.id);
        }
        if (update.id && !kept) this.host.weighDeletion?.(update.id);
        return kept ?? [];
      }),
    );
  }

  /**
   * The chats of a history chunk or an upsert, as the library's event buffer hands them over: one that a chat update
   * was merged into carries that update's last message and time, which a message that is none of its own must not
   * leave on the chat (see {@link withoutMergedNonContentMessage}). A history chunk's are applied as history.
   */
  private upsertMergedChats(chats: Partial<Chat>[] | undefined, history = false): void {
    const now: Partial<Chat>[] = [];
    for (const chat of chats ?? []) {
      if (mayCountSeveralNonContent(chat, this.loadedLib)) this.hold(chat, true, history);
      else now.push(withoutMergedNonContentMessage(chat, this.loadedLib));
    }
    this.host.upsertChats(now, history);
  }

  /**
   * Pull the address book once a first link's history sync has gone quiet. During the initial sync
   * Baileys folds saved names into the history batch, where they are stripped as chat titles (see
   * BaileysHistory.hydrateNames), and that run opens with accountSyncCounter 0, so the pull on
   * 'open' skips it. Pulling straight away would share the event buffer with the next history chunk
   * and be absorbed the same way, so every chunk pushes the pull back by the quiet window.
   */
  private scheduleAddressbookRestore(sock: WASocket): void {
    if (process.env.BAILEYS_SYNC_CONTACTS === 'false') return;
    this.cancelAddressbookRestore();
    this.addressbookTimer = setTimeout(() => {
      this.addressbookTimer = undefined;
      if (this.sock !== sock) {
        return;
      }
      this.host.restoreAddressbookSnapshot().catch(err => {
        this.host.logger.warn('Address-book restore after the initial sync failed', {
          sessionId: this.host.config.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, BaileysLifecycle.ADDRESSBOOK_QUIET_MS);
    this.addressbookTimer.unref();
  }

  private cancelAddressbookRestore(): void {
    clearTimeout(this.addressbookTimer);
    this.addressbookTimer = undefined;
  }

  /**
   * Bound the wait for a pairing code requested on `sock`. Past the longest QR ref lifetime the image
   * rendered before the request cannot link any more and nothing replaces it, so it is no longer served;
   * past BAILEYS_PAIRING_CODE_WINDOW_MS the socket ends like an unscanned QR window, and the reconnect
   * registers again (connectInner drops the unfinished pairing) with a new QR. A repeat request starts
   * the wait over; a link, any close and every teardown cancel it.
   */
  private armPairingWindow(sock: WASocket): void {
    this.cancelPairingWindow();
    const waiting = (): boolean => this.sock === sock && this.status === EngineStatus.QR_READY;
    const dropQr = setTimeout(() => {
      if (waiting()) this.qrCode = null;
    }, BAILEYS_QR_REF_MAX_LIFETIME_MS);
    const end = setTimeout(() => {
      if (!waiting()) return;
      this.host.logger.log('Pairing code was not entered in time; starting a new registration', {
        sessionId: this.host.config.sessionId,
        action: 'baileys_pairing_code_expired',
      });
      void sock.end(new Error(PAIRING_CODE_NOT_ENTERED));
    }, BAILEYS_PAIRING_CODE_WINDOW_MS);
    dropQr.unref();
    end.unref();
    this.pairingTimers = [dropQr, end];
  }

  private cancelPairingWindow(): void {
    for (const timer of this.pairingTimers) clearTimeout(timer);
    this.pairingTimers = [];
  }

  private handleConnectionUpdate(
    update: {
      connection?: string;
      qr?: string;
      isNewLogin?: boolean;
      lastDisconnect?: { error?: unknown };
      reachoutTimeLock?: { isActive?: boolean; timeEnforcementEnds?: Date; enforcementType?: string };
    },
    sock: WASocket | null = this.sock,
  ): void {
    if (!sock || this.sock !== sock) return;
    if (this.intentionalClose) {
      if (update.connection === 'close') {
        clearTimeout(this.connectingTimer);
        this.cancelAddressbookRestore();
        this.cancelPairingWindow();
        this.setStatus(EngineStatus.DISCONNECTED);
      }
      return;
    }
    const { connection, qr, isNewLogin, lastDisconnect, reachoutTimeLock } = update;

    // Arrives on its own update (no `connection` key) both when WhatsApp pushes a change and when
    // probeAccountRestriction() pulls the current state — Baileys routes its own query result back
    // through this same event, so one handler covers both channels.
    if (reachoutTimeLock) {
      this.reportReachoutTimelock(reachoutTimeLock);
    }

    // Baileys keeps rotating the QR (every 20-60 s) until the socket ends, including after the link
    // was accepted; a refresh in that window must not put the session back at QR_READY.
    if (qr && this.status !== EngineStatus.AUTHENTICATING) {
      // Baileys hands us the raw QR ref string; render it to a PNG data URL so the stored
      // value matches the whatsapp-web.js engine's contract (the dashboard does <img src={qrCode}>).
      void this.handleQrCode(qr);
    }

    if (isNewLogin) {
      this.forgetUnread();
      // WhatsApp accepted the QR scan or pairing code. It asks for a restart next (a 515 close, which
      // the branch below turns into INITIALIZING) and the reconnect opens READY. Left at QR_READY, a
      // repeat pairing request in that window would pass the guard and overwrite the just-linked
      // creds.me. AUTHENTICATING is what whatsapp-web.js reports at the same point. The link worked, so
      // that restart is attempt 1 whatever failed before the scan.
      this.qrCode = null;
      this.reconnectAttempts = 0;
      this.cancelPairingWindow();
      this.socketProgress.linked = true;
      this.setStatus(EngineStatus.AUTHENTICATING);
    }

    if (connection === 'connecting') {
      this.setStatus(EngineStatus.INITIALIZING);
    }

    if (connection === 'open') {
      this.socketProgress.opened = true;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      clearTimeout(this.connectingTimer);
      this.cancelPairingWindow();
      this.qrCode = null;
      this.phoneNumber = this.host.extractPhone(this.sock?.user?.id);
      // Read directly from creds.me so mocked and older sockets work the same way.
      this.pushName = this.sock?.authState?.creds?.me?.name ?? null;
      // The account's own lid<->phone pair. Baileys stores it in its own mapping without emitting
      // lid-mapping.update, and an account whose only traffic is API sends never sees it on a message
      // key either, so a lid-addressed group's `<lid>@lid` row for the account stayed unresolved and
      // every self-admin check read it as somebody else.
      const me = this.sock?.user;
      if (me?.id && me.lid) {
        this.host.addLidMappings([{ lid: `${userPart(me.lid)}@lid`, pn: `${userPart(me.id)}@s.whatsapp.net` }]);
      }
      this.host.setLinkedAt?.(deviceLinkedAt(this.loadedLib, this.sock?.authState?.creds?.account));
      // The reconnect counter is not reset here: a connection that drops seconds after the handshake
      // would otherwise redial at attempt 1 forever. The close branch resets it once more than the
      // stability window passes between drops.
      this.setStatus(EngineStatus.READY);
      this.host.getOnReady()?.(this.phoneNumber ?? '', this.pushName ?? '');
      // WhatsApp only PUSHES a timelock when it changes, so a gateway that starts (or reconnects)
      // while the account is already restricted would never hear about it. Ask once per connection.
      void this.probeAccountRestriction();
      // Backfill names the initial sync skipped (see BaileysHistory.hydrateNames).
      void this.host.hydrateNames();
    }

    if (connection === 'close') {
      clearTimeout(this.connectingTimer);
      this.cancelAddressbookRestore();
      this.cancelPairingWindow();
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
        ?.statusCode;
      // The code the terminal branches below act on. A refused upgrade keeps its HTTP status for the log and the
      // reconnect callback, but it is no verdict on the account: it retries with backoff like any other drop.
      const verdictCode = isRefusedUpgrade(lastDisconnect?.error) ? undefined : statusCode;

      if (this.intentionalClose) {
        this.setStatus(EngineStatus.DISCONNECTED);
        return;
      }

      if (verdictCode === (this.lib?.DisconnectReason.loggedOut ?? 401)) {
        // Credentials invalidated — terminal. Re-linking requires a fresh QR/pairing, so the now-dead
        // multi-file auth dir MUST be wiped: otherwise the next connect() reloads the stale creds and
        // Baileys silently retries them instead of emitting a new QR, leaving the session stuck (no QR).
        void this.handleRemoteLoggedOut();
        return;
      }

      if (verdictCode === (this.lib?.DisconnectReason.connectionReplaced ?? 440)) {
        // Another live instance took over this account. Reconnecting
        // would fight it — two instances endlessly replacing each other — so this is terminal:
        // the operator stops the other instance, then starts this session again (onError = terminal
        // + evict in the session service). Auth state is NOT cleared: the link itself is still valid,
        // and teardownTerminalClose hands on any buffered events before fencing and detaching.
        this.teardownTerminalClose();
        this.host.getOnError()?.(
          `${CONNECTION_REPLACED_REASON} — stop the other instance, then start this session again`,
        );
        return;
      }

      if (verdictCode === (this.lib?.DisconnectReason.forbidden ?? 403)) {
        // The account itself was rejected by WhatsApp (banned/blocked — an authorization-level
        // refusal that must not be retried). Retrying forever is pointless and risks worsening
        // the account's standing, so this is terminal like 440. Auth state is NOT cleared (unlike
        // 401): this is an account-level refusal, not dead credentials — the operator keeps the auth
        // files for inspection and can retry manually once the account issue is resolved, and
        // teardownTerminalClose hands on any buffered events before fencing and detaching.
        this.teardownTerminalClose();
        this.host.getOnError()?.(
          `${ACCOUNT_REJECTED_REASON} — the number is likely banned or blocked; reconnecting will not help`,
        );
        return;
      }

      if (verdictCode === 405) {
        this.versionResolver.invalidateCache(this.dispatcher);
      }

      // Every other close (408/411/428/500/503/515/undefined) is transient: reconnect with capped
      // backoff and NO attempt ceiling, because a long network outage must not kill the session.
      // Baileys end() (used under autoConnect: true) emits connection.update('close') and then calls
      // ev.destroy() without flushing buffered events, unlike closeConnection(). Release any events
      // buffered during post-connect catch-up before ev.destroy() discards them and before status leaves READY.
      if (this.releaseBufferedEvents(sock, 'transient close') && (this.intentionalClose || this.sock !== sock)) {
        return;
      }

      // The counter resets on a scan, when a QR window runs out, and via the stability window below.
      // Do NOT fire onDisconnected here; this is a transient drop, not a terminal disconnect.
      // The code alone does not say what failed (a 428 ends a QR wait, an unanswered login and a
      // day-old session alike), so the line also says how far this connection had got and for how long.
      const stage = this.closeStage();
      const closed: ReconnectContext = { stage, statusCode, aliveMs: Date.now() - this.socketProgress.startedAt };
      // The restart WhatsApp asks for once it has accepted a link is the expected next step, not a drop.
      const linkRestart = stage === 'linked' && statusCode === (this.lib?.DisconnectReason.restartRequired ?? 515);
      this.host.logger.log(
        linkRestart
          ? 'Baileys link accepted; restarting the connection as WhatsApp asked'
          : 'Baileys connection dropped; reconnecting',
        {
          sessionId: this.host.config.sessionId,
          statusCode,
          reason: (lastDisconnect?.error as Error | undefined)?.message,
          stage,
          aliveMs: closed.aliveMs,
          action: linkRestart ? 'baileys_link_restart' : 'baileys_connection_dropped',
        },
      );

      // Baileys ends an unscanned socket with a 408 once its QR refs run out, the same code as a lost
      // connection, so only its message tells them apart. Every other close while a QR waits (503, 500,
      // 428, a lost connection) is a failure like any other. Should Baileys reword the message, the
      // expiry counts too, which backs off rather than loops. A pairing code nobody entered ends the
      // same kind of window (armPairingWindow).
      const closeMessage = (lastDisconnect?.error as Error | undefined)?.message;
      const qrWindowEnded =
        closeMessage === QR_REFS_ENDED ||
        closeMessage === PAIRING_CODE_NOT_ENTERED ||
        closeMessage === PAIRING_CODE_REQUEST_FAILED;

      // The socket is dead NOW, but the reconnect attempt only runs after the backoff delay below
      // (up to 60 s + jitter; connectInner's own setStatus(INITIALIZING) fires just before the new
      // socket is created). Staying READY across that window makes probeLiveness() report a live
      // session and lets sends fail against the dead socket, so drop to INITIALIZING here — the
      // 'open' branch restores READY. setStatus no-ops on an unchanged status, so the duplicate
      // closes Baileys can emit per drop do not flap onStateChanged.
      this.setStatus(EngineStatus.INITIALIZING);

      // Duplicate close while a reconnect is already in flight or scheduled: ignore it without
      // burning an attempt or arming a timer that would later disconnect the newly opened socket.
      if (this.connecting || this.reconnectTimer) {
        return;
      }

      // Stability reset: a close more than 5 minutes after the previous one starts the backoff fresh
      // instead of inheriting the old counter. The gap runs close to close, so the backoff wait counts
      // toward it. A drop sooner than that keeps climbing it, so a link that fails right after each
      // handshake backs off instead of redialing every second or two.
      // A QR window that ran out resets it too: WhatsApp answered, and a QR left unscanned for hours
      // must not add up to a reconnect loop.
      const now = Date.now();
      if (qrWindowEnded || now - this.lastConnectionCloseAt > BaileysLifecycle.RECONNECT_STABILITY_RESET_MS) {
        this.reconnectAttempts = 0;
      }
      this.lastConnectionCloseAt = now;
      this.scheduleReconnect(!qrWindowEnded, closed);
    }
  }

  /** How far the current socket had got: see {@link ConnectionCloseStage}. */
  private closeStage(): ConnectionCloseStage {
    const { loggingIn, wsOpened, linked, loginConfirmed, opened } = this.socketProgress;
    if (opened) return 'open';
    if (linked) return 'linked';
    if (!wsOpened && !loginConfirmed) return 'connecting';
    if (!loggingIn) return 'registration';
    return loginConfirmed ? 'login_confirmed' : 'login_unconfirmed';
  }

  /**
   * Translate Baileys' reachout-timelock state into the neutral restriction signal. Baileys reports
   * this first-class — it is not inferred from failures — and it reports the lift as well as the
   * onset, so `isActive: false` is a positive "no restriction" and is forwarded as `null`.
   *
   * A timelock does NOT close the connection: the account stays linked and existing chats keep
   * working, only starting new conversations is blocked. Nothing here touches status or reconnects.
   */
  private reportReachoutTimelock(state: {
    isActive?: boolean;
    timeEnforcementEnds?: Date;
    enforcementType?: string;
  }): void {
    const report = this.host.getOnAccountRestriction();
    if (!report) return;

    if (!state.isActive) {
      report(null);
      return;
    }

    // `time_enforcement_ends` is a server-supplied string Baileys parses with parseInt, so a
    // malformed value yields an Invalid Date whose getTime() is NaN — which would serialize to null
    // and read as "no expiry known". Same outcome, but reached deliberately rather than by accident.
    const endsAt = state.timeEnforcementEnds?.getTime();
    report({
      kind: 'reachout_timelock',
      // DEFAULT is Baileys' own "no specific enforcement type" value, not a placeholder of ours.
      code: state.enforcementType ?? 'DEFAULT',
      expiresAt: typeof endsAt === 'number' && Number.isFinite(endsAt) ? endsAt : undefined,
    });
  }

  /**
   * Ask WhatsApp for the account's current restriction standing. The answer is not used here:
   * Baileys emits its own `connection.update { reachoutTimeLock }` with the result, so it arrives
   * through the same path as a pushed change.
   *
   * Best-effort by design — an account or server that does not answer this query must not turn a
   * healthy connection into a logged failure, so it stays at debug level.
   */
  private async probeAccountRestriction(): Promise<void> {
    try {
      await this.sock?.fetchAccountReachoutTimelock();
    } catch (error) {
      this.host.logger.debug('Could not read the account restriction state', {
        action: 'baileys_restriction_probe_failed',
        sessionId: this.host.config.sessionId,
        error: String(error),
      });
    }
  }

  /**
   * Schedule the next reconnect attempt with capped exponential backoff (1 s doubling up to a 60 s
   * cap, plus up to 1 s jitter). Deliberately NO attempt ceiling: transient drops retry forever —
   * only loggedOut (401), forbidden (403), and connectionReplaced (440) are terminal. A connect()
   * failure inside the attempt is just a failed attempt: warn and schedule the next one.
   *
   * `countAttempt` false is only the close that ends an unscanned QR window: the connection worked,
   * so the reconnect is neither an attempt nor reported, and after the reset it waits the first step.
   * `closed` describes the connection whose close led here; a failed connect() has none.
   */
  private scheduleReconnect(countAttempt = true, closed?: ReconnectContext): void {
    if (this.intentionalClose || this.reconnectTimer) {
      return;
    }
    if (countAttempt) {
      this.reconnectAttempts += 1;
    }
    const step = Math.max(this.reconnectAttempts - 1, 0);
    const delay = Math.min(60_000, 1_000 * 2 ** step) + Math.floor(Math.random() * 1000);
    // The consumer is never told about this drop through onDisconnected (deliberately: the session is
    // still linked), and the status it does see is INITIALIZING for the whole episode. So this is the
    // only signal that a retry loop is running. Fired here rather than in the close handler because
    // this is the one place every scheduled attempt passes through, including the reschedule from the
    // failed-attempt catch below, and it is already past the duplicate-close guard above.
    if (countAttempt) {
      this.host.getOnReconnecting()?.(this.reconnectAttempts, delay, closed);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.intentionalClose) {
        return; // stopped while waiting — abort
      }
      void this.connect().catch(err => {
        // A failed attempt is NOT terminal: the outage may outlast any fixed attempt budget, so
        // schedule the following attempt.
        this.host.logger.warn('Baileys reconnect attempt failed; will retry', {
          attempt: this.reconnectAttempts,
          error: err instanceof Error ? err.message : String(err),
        });
        this.scheduleReconnect();
      });
    }, delay);
  }

  /** Render the raw Baileys QR ref to a PNG data URL, then publish it (mirrors the whatsapp-web.js engine). */
  private async handleQrCode(qr: string): Promise<void> {
    const sock = this.sock;
    const sequence = ++this.qrRenderSequence;
    // A registration refresh retires the previous secret before PNG rendering finishes.
    this.qrCode = null;
    try {
      const rendered = await qrcode.toDataURL(qr);
      // The socket can drop, or the link be accepted, while the QR renders. The handler has already
      // moved the status on, and publishing now would stamp QR_READY on a dead socket until the
      // backoff reconnect, or reopen the pairing guard on a socket that is committed to a restart.
      if (
        sequence !== this.qrRenderSequence ||
        this.intentionalClose ||
        this.sock !== sock ||
        !sock?.ws.isOpen ||
        this.status === EngineStatus.AUTHENTICATING ||
        this.status === EngineStatus.READY ||
        this.status === EngineStatus.FAILED ||
        this.status === EngineStatus.DISCONNECTED ||
        // A live read of creds.me, which an accepted link or a pairing-code request sets mid-render.
        sock.user?.id
      ) {
        return;
      }
      this.qrCode = rendered;
      this.setStatus(EngineStatus.QR_READY);
      this.host.getOnQRCode()?.(this.qrCode);
    } catch (error) {
      this.host.logger.error('Error generating QR code', String(error));
    }
  }

  /**
   * What lives and dies with a connection: the cached call handles, which a later rejectCall() must
   * report as not-found rather than act on a dead socket, and the group metadata, whose changes the
   * socket stops reporting once it is gone.
   */
  private dropConnectionState(): void {
    this.host.liveCalls.clear();
    this.groupMetadata.clear();
    this.host.clearNumberIdCache?.();
    this.resetHeldChats();
  }

  /** Hand on what the socket's event buffer holds while this lifecycle still listens: end() destroys it unheard. */
  private releaseBufferedEvents(sock: WASocket | null | undefined, on: 'transient close' | 'teardown'): boolean {
    if (!sock?.ev?.isBuffering?.()) return false;
    try {
      sock.ev.flush?.();
      // The microtask that settles the chats this flush held back finds the teardown under way, and leaves them.
      if (on === 'teardown') this.settleHeldChats();
    } catch (error) {
      this.host.logger.warn(`Failed to flush buffered Baileys events on ${on}`, {
        sessionId: this.host.config.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  private teardownConnection(): Promise<void> {
    this.releaseBufferedEvents(this.sock, 'teardown');
    this.teardown.abort();
    this.fenceAuthStates();
    this.host.fenceStoredWrites?.();
    this.host.inboundLimiter?.close();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    clearTimeout(this.connectingTimer);
    this.cancelAddressbookRestore();
    this.cancelPairingWindow();
    const sock = this.sock;
    this.sock = null;
    this.detachSocketListeners(sock);
    void sock?.end(undefined);
    this.destroyProxyAgent();
    this.closeFetchDispatcher();
    // Cached call handles die with the socket: drop them so a later rejectCall() reports
    // not-found instead of acting on a closed connection.
    this.dropConnectionState();
    this.setStatus(EngineStatus.DISCONNECTED);
    return Promise.all([this.drainAuthStates(), this.flushUnread()]).then(() => undefined);
  }

  disconnect(): Promise<void> {
    return this.teardownConnection();
  }

  async logout(options: { refusedLink?: boolean } = {}): Promise<void> {
    this.teardown.abort();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    // Capture the exact live socket. Without one the unlink cannot be sent, and an optional-chained
    // send would resolve as though it had been — reporting a confirmed unlink, writing the audit row,
    // and then wiping the on-disk credentials, leaving the device linked server-side with nothing
    // left to retry with. Reachable: a WhatsApp-side logout nulls the socket while the engine stays
    // registered for the whole reconnect backoff.
    const sourceSock = this.sock;
    if (!sourceSock) {
      this.localSocketShutdown(null);
      throw new Error('No live WhatsApp socket — the unlink was not sent');
    }

    // A link the session's binding refused: none of that account's messages, chats or contacts is processed from here on,
    // so nothing of it reaches the session's stores, which are the bound account's. The close its unlink brings is an
    // intentional one by now (aborted above), and its credentials still follow their updates until they are removed.
    if (options.refusedLink) {
      this.detachSocketListeners(sourceSock, ['connection.update', 'creds.update']);
      this.host.fenceStoredWrites();
      this.forgetUnread();
      this.setStatus(EngineStatus.DISCONNECTED);
    }

    let acknowledged = false;
    try {
      // Completion of an engine-native unlink requires a tagged IQ result from WhatsApp — Baileys'
      // own sock.logout() resolves on a WebSocket write flush (NOT an IQ ack) and transmits nothing
      // at all when creds.me is unset, so a resolved promise proves nothing about the unlink. Use
      // the public query() surface against the pinned `remove-companion-device` node instead.
      const b = await this.loadLib();
      // The live credentials, read directly; `creds.account` is checked below, since a pairing-code request sets
      // `creds.me` early.
      const jid = sourceSock.authState?.creds?.me?.id;
      // creds.me alone names no device: a pairing-code request writes it before the code is entered, and only
      // a completed link writes creds.account, which every linked session holds (Baileys attaches it to
      // each prekey message).
      if (!jid || !sourceSock.authState?.creds?.account) {
        // No linked device, so WhatsApp lists none to remove and the 502 that reports the unlink as
        // incomplete would send the operator back to retry it forever. Unless the auth dir holds credentials
        // moved aside as unreadable, whose device may well still be linked.
        if (!(await this.keepsQuarantinedCredentials())) {
          throw new EngineNotReadyError(
            'This session has no linked WhatsApp device, so there is nothing to unlink. It was stopped; start it to link a device, or delete it.',
          );
        }
        // The companion identity is required to address the unlink; without it nothing is sent.
        throw new Error('No linked companion identity — the unlink was not sent');
      }
      const response: unknown = await sourceSock.query(
        {
          tag: 'iq',
          attrs: { to: b.S_WHATSAPP_NET, type: 'set', id: sourceSock.generateMessageTag(), xmlns: 'md' },
          content: [{ tag: 'remove-companion-device', attrs: { jid, reason: 'user_initiated' } }],
        },
        BAILEYS_LOGOUT_ACK_TIMEOUT_MS,
      );
      if (!response) {
        // No answer node: WhatsApp did not acknowledge the unlink request. With the deadline passed to
        // query(), a timeout rejects instead and reaches the catch below; this guards any other empty answer.
        throw new Error('WhatsApp did not acknowledge the unlink request');
      }
      acknowledged = true;

      // Acknowledged. Fence pending inbound work, end/null the captured socket, clear live call
      // handles, and drop to DISCONNECTED before the awaited cleanup so no send/path observes a
      // half-torn-down socket.
      this.localSocketShutdown(sourceSock, { settle: false });
      // A refused link's account wrote nothing to the session's stores (see above): they stay, as what the session
      // kept for its bound account does.
      if (!options.refusedLink) await this.clearStoredAccountState();
      // Wipe the multi-file auth dir so a fresh link starts clean — stale creds would otherwise be
      // reloaded on the next connect() and block re-linking (Baileys retries them, no QR emitted).
      // A removal failure propagates: completion requires cleanup, so the operation is incomplete.
      await this.clearAuthState();
    } catch (err) {
      // EVERY failure exit (missing identity, query rejection/timeout, empty response, OR a later
      // auth removal failure) still stops sourceSock locally so no engine/socket orphan is left in
      // the service map after it evicts the engine on 502. Failure before acknowledgement must NOT
      // remove auth state — the link may still be valid server-side, and the creds are needed to
      // retry. Hand on any buffered events before fencing when WhatsApp did not acknowledge the unlink.
      if (!acknowledged && !options.refusedLink) this.releaseBufferedEvents(sourceSock, 'teardown');
      this.localSocketShutdown(sourceSock, { settle: !options.refusedLink });
      if (!acknowledged && !options.refusedLink) await this.flushUnread();
      // Not a refused link's credentials: kept, they would link that account again at the next start, and an unlink
      // WhatsApp sent it later would clear the session's stores, which are the bound account's. That phone may list the
      // device until it is removed there.
      if (options.refusedLink) {
        await this.clearAuthState().catch((removal: unknown) =>
          this.host.logger.warn('Failed to remove the credentials of a refused link', {
            error: removal instanceof Error ? removal.message : String(removal),
          }),
        );
      }
      throw err;
    }
  }

  /**
   * Whether the auth dir keeps credentials the auth store moved aside because creds.json could not be
   * parsed (`corrupt-*`, see useAtomicMultiFileAuthState). The device they belong to may still be linked.
   * A dir that cannot be listed is answered yes: nothing then proves the session has no linked device.
   */
  private async keepsQuarantinedCredentials(): Promise<boolean> {
    try {
      return (await fs.promises.readdir(this.host.authPath)).some(entry => entry.startsWith('corrupt-'));
    } catch (err) {
      return (err as NodeJS.ErrnoException | null)?.code !== 'ENOENT';
    }
  }

  /**
   * Identity-safe local shutdown of a captured socket: clears the reconnect timer, ends the socket,
   * clears cached live call handles, drops to DISCONNECTED, and nulls `this.sock` ONLY if it still
   * points at the same object (a concurrent reconnect could have swapped in a fresh one). Called at
   * every logout exit so the service's 502 genuinely means "stopped locally, operation incomplete".
   */
  private localSocketShutdown(sourceSock?: WASocket | null, options: { settle?: boolean } = {}): void {
    this.fenceAuthStates();
    this.host.fenceStoredWrites?.();
    this.host.inboundLimiter?.close();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    clearTimeout(this.connectingTimer);
    this.connectingTimer = undefined;
    this.cancelAddressbookRestore();
    this.cancelPairingWindow();
    if (sourceSock) {
      this.detachSocketListeners(sourceSock, [], options);
      try {
        void sourceSock.end(undefined);
      } catch {
        // end() may already have run from Baileys' own close handler: a safe no-op.
      }
    }
    this.destroyProxyAgent();
    this.closeFetchDispatcher();
    // Cached call handles die with the connection — drop them so a later rejectCall() reports
    // not-found (404) instead of acting on a dead socket (mirrors disconnect/destroy).
    this.dropConnectionState();
    if (sourceSock && this.sock === sourceSock) {
      this.sock = null;
    }
    this.setStatus(EngineStatus.DISCONNECTED);
  }

  /**
   * Synchronous teardown for terminal non-logout closes (440 connectionReplaced, 403 forbidden):
   * hands on any buffered events first, aborts any in-flight connect, clears pending timers, detaches
   * socket listeners before ending the dead socket, tears down proxy/dispatcher resources, drops
   * connection-scoped caches, and transitions to FAILED before onError is emitted.
   */
  private teardownTerminalClose(): void {
    this.releaseBufferedEvents(this.sock, 'teardown');
    this.teardown.abort();
    this.fenceAuthStates();
    this.host.fenceStoredWrites?.();
    this.host.inboundLimiter?.close();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    clearTimeout(this.connectingTimer);
    this.connectingTimer = undefined;
    this.cancelAddressbookRestore();
    this.cancelPairingWindow();
    const dead = this.sock;
    this.sock = null;
    this.detachSocketListeners(dead);
    try {
      void dead?.end(undefined);
    } catch {
      // end() may already have run from Baileys' own close handler: a safe no-op.
    }
    this.destroyProxyAgent();
    this.closeFetchDispatcher();
    this.dropConnectionState();
    this.setStatus(EngineStatus.FAILED);
  }

  /**
   * Handle a WhatsApp-originated `loggedOut` (401) close: the credentials were invalidated server-side
   * and re-linking requires a fresh QR/pairing, so the now-dead multi-file auth dir MUST be wiped —
   * otherwise the next connect() reloads the stale creds and Baileys silently retries them instead of
   * emitting a QR, leaving the session stuck (no QR).
   *
   * The status/socket/live-call teardown happens SYNCHRONOUSLY before any await so the session
   * watchdog never processes a READY socket that is already dead. The strict auth removal is then
   * awaited as a tracked cleanup (onCredentialTeardownStarted registers it under the session NAME). On success the engine reports DISCONNECTED + onDisconnected('logged out'); on failure it
   * reports FAILED + onError (terminal — a reconnect with known-invalid auth would loop forever).
   */
  private async handleRemoteLoggedOut(): Promise<void> {
    if (this.remoteLoggedOutHandled) return;
    this.remoteLoggedOutHandled = true;
    this.teardown.abort();
    // Synchronous teardown BEFORE any await.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    clearTimeout(this.connectingTimer);
    this.cancelAddressbookRestore();
    this.cancelPairingWindow();
    this.setStatus(EngineStatus.DISCONNECTED);
    const dead = this.sock;
    this.sock = null;
    // Cached call handles die with the connection: drop them so a later rejectCall() reports
    // not-found (404) instead of acting on a dead socket (mirrors disconnect/logout/destroy).
    this.dropConnectionState();
    // A message still being processed must not recreate a row of the unlinked account after the wipe below.
    this.host.fenceStoredWrites();
    this.host.inboundLimiter?.close();
    this.detachSocketListeners(dead, [], { settle: false });
    try {
      void dead?.end(undefined);
    } catch {
      // end() may already have run from Baileys' own close handler: a safe no-op.
    }
    this.destroyProxyAgent();
    this.closeFetchDispatcher();
    this.fenceAuthStates();

    const cleanup = (async (): Promise<void> => {
      try {
        // The unlinked account's messages and chat states go with it, as they do on an API logout: the
        // next account to link this session must not reply to, forward or retry them, nor inherit its
        // muted, archived and pinned chats.
        await this.clearStoredAccountState();
        await this.clearAuthState();
      } catch (err) {
        // A failed credential removal is terminal: report FAILED + onError instead of looking like a
        // clean disconnect (the credentials did not actually get wiped).
        this.setStatus(EngineStatus.FAILED);
        this.host.getOnError()?.(
          `${LOGOUT_CLEANUP_FAILED_REASON}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      this.host.getOnDisconnected()?.('logged out');
    })();
    // Register the destructive promise the instant it begins (NOT guarded on this engine still being
    // live): the rm targets the session NAME's auth dir and would race a (re)created session under
    // that same name. tracked under the captured name, settled regardless of the outcome.
    this.host.getOnCredentialTeardownStarted()?.(cleanup);
    await cleanup;
  }

  /**
   * Seed the listing with the newest stored message of each chat of the account `phone`. The rows name
   * the account in every spelling it was stored under: its JID in either dialect, and the bare digits of
   * an API send stored before 0.27.0. A send stored before the number was known names no account and does
   * not count. A read that fails, or that takes longer than {@link STORED_PREVIEWS_READ_TIMEOUT_MS}, leaves
   * the listing as it was before chats were seeded: it fills from live traffic, and a late answer is
   * dropped, since the seed is only safe before the socket opens. A read SQLite makes on the main thread
   * blocks the event loop until it ends, so only a failure leaves the listing unseeded there.
   */
  private async seedStoredPreviews(phone: string): Promise<void> {
    const source = this.host.config.storedChatPreviews;
    if (!source) return;
    const limit = resolveNonNegativeIntEnv(
      process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES,
      SESSION_STORE_MAP_CAP_DEFAULT,
    );
    try {
      const rows = await withinBudget(source.latestPerChat(this.host.config.dbSessionId, ownAccountIds(phone), limit));
      this.host.seedStoredPreviews(rows);
    } catch (err) {
      this.host.logger.warn('Could not read the stored chats; the chat list fills as messages arrive', {
        sessionId: this.host.config.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Take up what the chats held unread when the last engine stopped, which nothing delivers again. For an account that was
   * linked by then, as the stored chats are: {@link forgetUnread} drops what an earlier link left.
   */
  private async seedUnread(): Promise<void> {
    const { chatStateStore, sessionId } = this.host.config;
    if (!chatStateStore?.unreadCounts) return;
    try {
      this.host.seedUnread(await withinBudget(chatStateStore.unreadCounts(sessionId)));
    } catch (err) {
      this.host.logger.warn('Could not read the unread counts of the chats; each starts from none', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Write what the chats hold unread before a stop or a handover ends: the next engine, here or elsewhere, reads it. */
  private async flushUnread(): Promise<void> {
    const { chatStateStore, sessionId } = this.host.config;
    const flushed = chatStateStore?.flushUnread?.(sessionId, true);
    this.host.closeUnread?.();
    await withinBudget(Promise.resolve(flushed), UNREAD_FLUSH_WAIT_MS).catch((err: unknown) =>
      this.host.logger.warn('The unread counts were not written before the session went down', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /** Drop the unread counts another link of the session left: the history sync of the new one tells its own. */
  private forgetUnread(): void {
    const { chatStateStore, sessionId } = this.host.config;
    void chatStateStore?.forgetUnread?.(sessionId).catch((err: unknown) =>
      this.host.logger.warn('Could not drop the unread counts of an earlier link', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /**
   * The newest stored message of each chat asked for, of the account linked, which a deletion of the chat is weighed
   * against once the session store dates it ({@link BaileysSessionStore.weighStored}): a session that started with no chat
   * holds none of them. Read like the seed is, and answered with none when no account is known, when the read fails or
   * outlasts the budget (the statements still to run are then dropped), or when the account was unlinked or the engine
   * stopped while it was out: its rows belong to the account it was made for, and a stopped engine writes nothing more.
   */
  async readStoredRows(chatIds: string[]): Promise<StoredChatPreview[]> {
    const source = this.host.config.storedChatPreviews;
    const phone = this.accountPhone;
    if (!source?.latestOf || !phone || !chatIds.length || this.intentionalClose) return [];
    const clears = this.host.accountClears?.();
    let over = false;
    try {
      const rows = await withinBudget(
        source.latestOf(
          this.host.config.dbSessionId,
          ownAccountIds(phone),
          chatIds,
          () => over || this.intentionalClose,
        ),
      );
      return clears === this.host.accountClears?.() && !this.intentionalClose ? rows : [];
    } catch (err) {
      if (this.intentionalClose) return [];
      this.host.logger.warn(
        'Could not read the stored messages to date a chat deletion by; the chat may be listed again after a restart',
        {
          sessionId: this.host.config.sessionId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return [];
    } finally {
      over = true;
    }
  }

  /**
   * Drop the stored messages and chat states of the account being unlinked. A failure does not fail the
   * unlink, whose completion is the credential removal that follows, but it is logged: the rows that
   * survive resurface under the next account to link this session (its chat list picks up the old
   * account's pin, mute and archive flags), and nothing else says why.
   */
  private async clearStoredAccountState(): Promise<void> {
    // First, so nothing kept for that account is written into the store, or handed to the next account, after it.
    this.host.onStoredAccountCleared?.();
    const refused = await this.wipeStoredAccountState().catch((err: unknown) => err);
    if (!refused || !isDatabaseUnavailable(refused)) return;
    // Taken once the clear waited out the writes in flight: what it left is the account's, what comes later the next
    // one's. Those rows read as absent until the clear, kept, runs again up to here once the database answers.
    const before = new Date();
    this.host.config.messageStore?.hideUpTo?.(this.host.config.dbSessionId, before);
    this.host.config.chatStateStore?.hideUpTo?.(this.host.config.sessionId, before);
    this.host.onStoredAccountWipeRefused?.(before);
  }

  /** Delete the stored messages and chat states of the unlinked account, each logged; rejects once both were tried. */
  private async wipeStoredAccountState(): Promise<void> {
    const { messageStore, chatStateStore, dbSessionId, sessionId } = this.host.config;
    let failure: unknown;
    const warn =
      (what: string) =>
      (err: unknown): void => {
        failure ??= err;
        this.host.logger.warn(`Failed to clear the stored ${what} of an unlinked account`, {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      };
    // Logged when it completes too: nothing else dates the moment earlier messages stopped answering a reply.
    const cleared = (what: string) => (): void =>
      this.host.logger.log(`Cleared the stored ${what} of an unlinked account`, { sessionId });
    await messageStore?.clearSession(dbSessionId).then(cleared('messages'), warn('messages'));
    await chatStateStore?.clearSession(sessionId).then(cleared('chat states'), warn('chat states'));
    if (failure !== undefined) throw failure instanceof Error ? failure : new Error('The stores could not be cleared');
  }

  /** Synchronously fence one auth-state instance and track its drain promise until settled. */
  private fenceAuthState(close: (() => Promise<void>) | undefined): void {
    if (!close) return;
    this.authClosers.delete(close);
    let drain: Promise<void>;
    try {
      drain = Promise.resolve(close()).catch(() => undefined);
    } catch {
      return;
    }
    this.authDrains.add(drain);
    void drain.finally(() => this.authDrains.delete(drain));
  }

  /** Synchronously fence every active auth-state instance so no queued or future write touches authPath. */
  private fenceAuthStates(): void {
    for (const close of [...this.authClosers]) {
      this.fenceAuthState(close);
    }
  }

  /** Fence all active auth-state instances and wait for every in-flight write under authPath to finish. */
  private async drainAuthStates(): Promise<void> {
    this.fenceAuthStates();
    if (this.authDrains.size > 0) {
      await Promise.allSettled([...this.authDrains]);
    }
    if (typeof drainAuthFolder === 'function') {
      await drainAuthFolder(this.host.authPath);
    }
  }

  /**
   * Delete this session's on-disk multi-file auth state (`authDir/sessionId`). Required after a terminal
   * logout: Baileys would otherwise reload the now-invalid creds on the next connect() and retry them
   * instead of emitting a fresh QR, leaving re-linking stuck. `force` makes a missing dir a no-op.
   * Logs the outcome and RETHROWS on failure: completion of an engine-native unlink (logout 200) AND
   * the loggedOut close path both require cleanup, so a removal failure must propagate (the operation
   * is incomplete), not be swallowed.
   */
  private async clearAuthState(): Promise<void> {
    await this.drainAuthStates();
    try {
      await fs.promises.rm(this.host.authPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      this.host.logger.log('Cleared Baileys auth state', { authPath: this.host.authPath });
    } catch (err) {
      this.host.logger.warn('Failed to clear Baileys auth state', {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  destroy(): Promise<void> {
    return this.teardownConnection();
  }

  // Baileys has no separate Chromium process to SIGKILL (destroy() already ends the socket
  // synchronously), so a force-destroy is just a destroy.
  forceDestroy(): Promise<void> {
    return this.destroy();
  }

  getStatus(): EngineStatus {
    return this.status;
  }

  /**
   * Cheap local liveness check for the session watchdog. Genuine dead-connection detection is owned
   * by Baileys' built-in keepalive, which surfaces a close event (408) within ~35 s of a silent
   * drop — and the close handler above then drops the status to INITIALIZING for the whole reconnect
   * backoff, so READY + a live socket is sufficient here. Note the status trails the dead transport:
   * Baileys emits that close only after `await ws.close()` resolves, which on a black-holed socket
   * waits out ws's 30 s close timeout, so this reports live for that window too. Acceptable for the
   * watchdog, whose next interval catches it; NOT sufficient for a request guard, which is why
   * requestPairingCode below also tests `ws.isOpen`.
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async probeLiveness(): Promise<boolean> {
    return this.status === EngineStatus.READY && this.sock != null;
  }

  getQRCode(): string | null {
    return this.qrCode;
  }

  /**
   * Gated on QR_READY AND a live WebSocket, not on the socket merely existing: `this.sock` is assigned the
   * moment makeWASocket returns, before the WebSocket is open, and Baileys' sendNode throws a raw Boom 428
   * until it is. QR_READY is set from the post-handshake `connection.update { qr }` event, so it opens the
   * window; it does not close it promptly, which is why the status alone is not enough. Baileys emits its
   * `connection.update { connection: 'close' }` only after `await ws.close()` resolves, and `ws` leaves a
   * black-holed socket in CLOSING for its 30 s close timeout, so the status keeps reading QR_READY for up to
   * half a minute after the connection stopped carrying anything. `ws.isOpen` is the same predicate Baileys'
   * own sendRawMessage tests and the same liveness check handleQrCode makes before publishing. It matters
   * beyond the status code here: requestPairingCode writes `creds.me` and emits `creds.update`, which we
   * persist, BEFORE it sends, so a request in that window leaves the next connect trying to log in as a
   * device that was never registered. The whatsapp-web.js engine needs no equivalent operand: its page and
   * browser death listeners fire handlePuppeteerDeath, which drops the status in the same tick, so there
   * the status is not the stale value it is here.
   */
  async requestPairingCode(phoneNumber: string): Promise<string> {
    if (!this.sock?.ws.isOpen || this.status !== EngineStatus.QR_READY) {
      throw new EngineNotReadyError('Session is not waiting to be linked. Start it and wait for the QR stage.');
    }
    const sock = this.sock;
    const stopped = (): boolean => this.sock !== sock || this.getStatus() !== EngineStatus.QR_READY;
    const notWaiting = (): EngineNotReadyError =>
      new EngineNotReadyError('Session stopped waiting to be linked while the pairing code was requested.');
    let code: string;
    try {
      code = await sock.requestPairingCode(phoneNumber);
    } catch (error) {
      // A stop that closes the socket under the request rejects it (Boom 428) instead of resolving it.
      if (stopped()) throw notWaiting();
      // While companion_hello was in flight, Baileys set creds.me, which stops the patched QR rotation
      // timer if it fires before the RPC rejects. End this registration socket so reconnect starts a
      // fresh QR rotation instead of leaving a stale QR on screen indefinitely.
      if (sock.ws.isOpen) {
        this.host.logger.warn('Pairing code request failed; restarting registration socket for fresh QR rotation', {
          sessionId: this.host.config.sessionId,
          error: error instanceof Error ? error.message : String(error),
          action: 'baileys_pairing_code_failed_restart',
        });
        void sock.end(new Error(PAIRING_CODE_REQUEST_FAILED));
      }
      throw error;
    }
    // A stop, logout or new socket while the code was being sent leaves a code nothing can link any more.
    if (stopped()) throw notWaiting();
    this.armPairingWindow(sock);
    return code;
  }

  getPhoneNumber(): string | null {
    return this.phoneNumber;
  }

  getPushName(): string | null {
    return this.pushName;
  }

  ensureReady(): void {
    if (this.status !== EngineStatus.READY || !this.sock) {
      throw new EngineNotReadyError();
    }
  }

  private setStatus(status: EngineStatus): void {
    if (this.status === status) {
      return;
    }
    // The cached QR belongs to the socket that produced it, so it dies with the QR_READY window.
    // Enforced in the funnel rather than at each exit: every close sub-branch (intentional, 401, 440,
    // 403, transient), the accepted link and every teardown route through here, and the exits that
    // did not clear it by hand kept serving a dead QR over GET /qr for the whole reconnect backoff.
    // Safe after the no-op guard above: a non-null qrCode implies QR_READY, so an unchanged status
    // that is not QR_READY already has a null cache.
    if (status !== EngineStatus.QR_READY) {
      this.qrCode = null;
    }
    this.status = status;
    this.host.getOnStateChanged()?.(status);
  }
}
