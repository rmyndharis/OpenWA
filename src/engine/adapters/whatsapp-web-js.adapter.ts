import { type Client, type Message } from 'whatsapp-web.js';
import {
  CallLinkType,
  IWhatsAppEngine,
  EngineStatus,
  EngineEventCallbacks,
  MessageResult,
  MediaInput,
  FoundMessageMedia,
  IncomingMessage,
  InboundTicket,
  Contact,
  Group,
  GroupInfo,
  GroupMemberAddMode,
  GroupMembershipRequest,
  ParticipantOperationResult,
  LocationInput,
  PollInput,
  ContactCard,
  MessageReaction,
  MessageReceipts,
  Label,
  Channel,
  ChannelMessage,
  Status,
  StatusPostOptions,
  StatusResult,
  Catalog,
  Product,
  ProductQueryOptions,
  CatalogProductCreate,
  PaginatedProducts,
  ChatSummary,
  ChatState,
  LabelInput,
  CustomLinkPreview,
  GroupJoinInfo,
} from '../interfaces/whatsapp-engine.interface';
import { BadRequestException } from '@nestjs/common';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { isChannelJid, sendChatId, toParticipantWid, whatsappWebBuildsWid } from '../identity/wa-id';
import { LidMappingStore } from '../identity/lid-mapping-store.service';
import { createLogger } from '../../common/services/logger.service';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { ChannelMediaNotSupportedError } from '../../common/errors/channel-media-not-supported.error';
import { markNothingSent } from '../../common/errors/engine-not-sent.error';
import { WwebjsGroups } from './wwebjs-groups';
import { type WwebjsEngineHost } from './wwebjs-host';
import { registerWwebjsMessageEvents } from './wwebjs-message-events';
import {
  WwebjsMessaging,
  declaredMediaSize,
  declaredOnlyMedia,
  downloadCappedMedia,
  isPageMediaDownloadTimeout,
  type PageMediaDownload,
  type PageMediaUnavailable,
} from './wwebjs-messaging';
import { WwebjsContacts } from './wwebjs-contacts';
import { WwebjsProfile } from './wwebjs-profile';
import { WwebjsLabels } from './wwebjs-labels';
import { WwebjsChannels } from './wwebjs-channels';
import { WwebjsStatus } from './wwebjs-status';
import { WwebjsChats } from './wwebjs-chats';
import { WwebjsCatalog } from './wwebjs-catalog';
import { registerWwebjsGroupEvents } from './wwebjs-group-events';
import { registerWwebjsChatEvents } from './wwebjs-chat-events';
import { WwebjsOnboardingWatcher } from './wwebjs-onboarding';
import { WwebjsLifecycle } from './wwebjs-lifecycle';
import { WwebjsReadyReconcile } from './wwebjs-reconcile';
import { WwebjsStuckAuth } from './wwebjs-stuck-auth';
import { WwebjsCalls } from './wwebjs-calls';
import {
  capInboundMedia,
  inboundMediaConcurrency,
  inboundMediaMaxBytes,
  inboundMediaTimeoutMs,
  isMediaDownloadEnabled,
  runRequestedMediaDownload,
  runUnderGlobalMediaGate,
  withInboundDownloadTimeout,
} from './inbound-media-cap';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { readWid } from '../types/whatsapp-web-js.types';
import { incrementInboundMediaDownload, type InboundMediaDownloadOutcome } from './wwebjs-inbound-media-metrics';

export interface WhatsAppWebJsConfig {
  sessionId: string;
  sessionDataPath: string;
  puppeteer?: {
    headless?: boolean;
    args?: string[];
    executablePath?: string;
    /** Per-CDP-command budget handed to Puppeteer. Must be positive — see wwebjs-lifecycle. */
    protocolTimeoutMs?: number;
  };
  // Phase 3: Proxy per session
  proxy?: {
    url: string;
    type: 'http' | 'https' | 'socks4' | 'socks5';
  };
  // Shared lid<->phone table. Threaded in so the wwjs engine can persist the `phone -> lid` pairs it
  // learns while resolving sends, letting the message read-path bridge `@c.us`/`@lid` rows (#583 R3).
  lidMappingStore?: LidMappingStore;
}

/**
 * `id` as WhatsApp Web is handed it: trimmed and in lower case, the way the gateway reads an id everywhere else. The
 * page builds a wid from every id and throws on one its validator refuses, inside a minified bundle, so the throw
 * reached the caller as a 500 naming only a minified error, and on a send it counted toward the send breaker. Such an
 * id is refused here, before anything reaches WhatsApp.
 */
function pageId(id: string): string {
  const handed = id.trim().toLowerCase();
  if (!whatsappWebBuildsWid(handed)) throw unbuildableId(id, handed);
  return handed;
}

/**
 * {@link pageId} for the chat a send, or an action on a chat or one of its messages, addresses, in the form a send files
 * it ({@link sendChatId}): an id such as `<n>:abc@c.us`, `<n>.0.0@c.us` or a hosted one without its `:99` reaches the
 * chat it names, as on Baileys, so an action on a message takes the id its send was addressed with. Group, channel and
 * contact routes keep {@link pageId}.
 */
function chatPageId(id: string): string {
  const handed = sendChatId(id);
  if (!whatsappWebBuildsWid(handed)) throw unbuildableId(id, handed);
  return handed;
}

/**
 * {@link pageId} for the people of a list (mentions, participants), in the form the delegates hand them on. A list or
 * an entry that is no string is the delegates' to hand on untouched.
 */
function checkPageIds(ids: unknown): void {
  if (!Array.isArray(ids)) return;
  for (const id of ids as unknown[]) {
    if (typeof id !== 'string') continue;
    const handed = toParticipantWid(id);
    if (!whatsappWebBuildsWid(handed)) throw unbuildableId(id, handed);
  }
}

/** The refusal of `id`, which names the phone id form only when `handed`, the id as the page gets it, is a phone id. */
function unbuildableId(id: string, handed: string): BadRequestException {
  const at = handed.lastIndexOf('@');
  const phone = at >= 0 && ['c.us', 's.whatsapp.net'].includes(handed.slice(at + 1).toLowerCase());
  const hint = phone ? ': a phone id is the number with its country code in digits, as in 628123456789@c.us' : '';
  return markNothingSent(new BadRequestException(`${id} is not an id WhatsApp accepts${hint}`));
}

// WhatsApp Web version resolution (the #488 auto-resolve) lives in a dependency-free module so infra
// status can import it without loading whatsapp-web.js (engine lazy-loading). The lifecycle delegate
// imports resolveWebVersionPin for use in initialize().

export class WhatsAppWebJsAdapter implements IWhatsAppEngine {
  readonly contactPhoneLookupPersistence = 'seed' as const;

  private readonly logger = createLogger('WhatsAppWebJsAdapter');
  // Bound concurrent inbound media downloads: each one holds the whole decrypted file in the browser
  // page and, when within the cap, its base64 in Node, so an unbounded burst could stack many multi-MB
  // allocations.
  // The queue is UNBOUNDED. A cap equal to the active slots made admission a constant
  // (active + queued) whatever the batch size, so a burst lost the media of everything past the
  // eighth — the same defect repaired on the Baileys side. Parking costs one held Message per
  // waiting download, and only the download runs inside the limiter: each message awaits its own
  // capInboundMediaFor, so a parked one delays itself and a text message never enters the gate.
  private readonly inboundLimiter = new ConcurrencyLimiter(inboundMediaConcurrency());
  /** The one slot of the files somebody asks for, see {@link runRequestedMediaDownload}. */
  private readonly requestedLimiter = new ConcurrencyLimiter(1);
  private readonly warnedMediaFailureBuilds = new Set<string>();

  private callbacks: EngineEventCallbacks = {};
  private readonly host: WwebjsEngineHost;
  private readonly groups: WwebjsGroups;
  private readonly messaging: WwebjsMessaging;
  private readonly contacts: WwebjsContacts;
  private readonly profile: WwebjsProfile;
  private readonly labels: WwebjsLabels;
  private readonly channels: WwebjsChannels;
  private readonly statuses: WwebjsStatus;
  private readonly chats: WwebjsChats;
  private readonly catalog: WwebjsCatalog;
  private readonly lifecycle: WwebjsLifecycle;
  private readonly reconcile: WwebjsReadyReconcile;
  private readonly stuckAuth: WwebjsStuckAuth;
  private readonly calls: WwebjsCalls;
  private readonly onboardingWatcher: WwebjsOnboardingWatcher;

  // Connection-lifecycle state is owned by the lifecycle delegate (./wwebjs-lifecycle); these
  // accessors alias it by reference so the host closures below, and a spec poking `adapter.client`,
  // `adapter.status` or `adapter.tearingDown` through a cast, all see the delegate's state.
  private get client(): Client | null {
    return this.lifecycle.client;
  }
  private set client(value: Client | null) {
    this.lifecycle.client = value;
  }
  private get status(): EngineStatus {
    return this.lifecycle.status;
  }
  private set status(value: EngineStatus) {
    this.lifecycle.status = value;
  }
  private get qrCode(): string | null {
    return this.lifecycle.qrCode;
  }
  private get tearingDown(): boolean {
    return this.lifecycle.tearingDown;
  }
  private set tearingDown(value: boolean) {
    this.lifecycle.tearingDown = value;
  }
  private get logoutInitiated(): boolean {
    return this.lifecycle.logoutInitiated;
  }
  private set logoutInitiated(value: boolean) {
    this.lifecycle.logoutInitiated = value;
  }
  private get disconnectReported(): boolean {
    return this.lifecycle.disconnectReported;
  }
  private set disconnectReported(value: boolean) {
    this.lifecycle.disconnectReported = value;
  }

  constructor(private readonly config: WhatsAppWebJsConfig) {
    // API-surface clusters live in ./wwebjs-* delegates; the public methods below forward to them.
    // The host is one object literal shared by every delegate, and closures (not a `this` reference)
    // keep the delegates' surface exactly this narrow. Built in the constructor, not as a field
    // initializer: `config` is a parameter property, which field initializers read before assignment.
    this.host = {
      ensureReady: () => this.ensureReady(),
      // A delegate reads the client after ensureReady() and often after awaits of its own (a recipient
      // lookup, a media fetch, a chat lookup). A teardown in that gap leaves the client set but closing,
      // or nulls it, so readiness is checked again here: the retryable 409 instead of a closed-target or
      // TypeError 500 that a send also counts toward the send breaker.
      getClient: () => {
        this.ensureReady();
        return this.client!;
      },
      logger: this.logger,
      isPageTransportError: error => this.isPageTransportError(error),
      reportIfPageTransportError: (error, context) => this.reportIfPageTransportError(error, context),
      reportOnceGone: (error, context) => this.lifecycle.reportOnceGone(error, context),
      navigationCount: () => this.lifecycle.latestReload(),
      ensureNotChannelRecipient: chatId => this.ensureNotChannelRecipient(chatId),
      // The raw answer, `@lid` included: the send resolver addresses a migrated contact by it, while the
      // public getNumberId reports the neutral phone id.
      getNumberId: number => this.contacts.lookupNumberId(number),
      capInboundMediaFor: (msg, maxBytesOverride, ticket, endsRead, onUnavailable) =>
        this.capInboundMediaFor(msg, maxBytesOverride, ticket, endsRead, onUnavailable),
      config: this.config,
      getCallbacks: () => this.callbacks,
    };
    this.groups = new WwebjsGroups(this.host);
    this.messaging = new WwebjsMessaging(this.host);
    this.contacts = new WwebjsContacts(this.host);
    this.profile = new WwebjsProfile(this.host);
    this.labels = new WwebjsLabels(this.host);
    this.channels = new WwebjsChannels(this.host);
    this.statuses = new WwebjsStatus(this.host);
    this.chats = new WwebjsChats(this.host, this.messaging);
    this.catalog = new WwebjsCatalog(this.host);
    // Lifecycle collaborators, each with its own narrow host slice of closures. Constructed before
    // the lifecycle delegate, whose host closes over them; every closure reads adapter state live,
    // so construction order carries no initialization requirements.
    this.reconcile = new WwebjsReadyReconcile({
      logger: this.logger,
      config: this.config,
      getClient: () => this.client,
      getStatus: () => this.status,
      setStatus: status => this.lifecycle.setStatus(status),
      getCallbacks: () => this.callbacks,
      markReadyFromClientInfo: () => this.lifecycle.markReadyFromClientInfo(),
      stampedNavigations: () => this.lifecycle.stampedNavigations(),
      closeRecoveredEpisode: navigationsBefore => this.lifecycle.closeRecoveredEpisode(navigationsBefore),
      wasFreshPairing: () => this.lifecycle.qrShown,
      recoverFromStuckAuth: () => this.recoverFromStuckAuth(),
    });
    this.stuckAuth = new WwebjsStuckAuth({
      logger: this.logger,
      config: this.config,
      getClient: () => this.client,
      setClient: client => (this.lifecycle.client = client),
      setStatus: status => this.lifecycle.setStatus(status),
      isTearingDown: () => this.tearingDown,
      isDisconnectReported: () => this.disconnectReported,
      markCredentialTeardownStarted: () => this.lifecycle.markCredentialTeardownStarted(),
      clearTimersAndTransientState: () => this.lifecycle.clearTimersAndTransientState(),
      getCallbacks: () => this.callbacks,
    });
    this.calls = new WwebjsCalls({
      logger: this.logger,
      isTearingDown: () => this.tearingDown,
      getCallbacks: () => this.callbacks,
    });
    this.onboardingWatcher = new WwebjsOnboardingWatcher({
      logger: this.logger,
      config: this.config,
      getClient: () => this.client,
      getStatus: () => this.status,
      setStatus: status => this.lifecycle.setStatus(status),
      isTearingDown: () => this.tearingDown,
      isDisconnectReported: () => this.disconnectReported,
      getCallbacks: () => this.callbacks,
    });
    this.lifecycle = new WwebjsLifecycle({
      logger: this.logger,
      config: this.config,
      getCallbacks: () => this.callbacks,
      scheduleReadyReconcile: () => this.reconcile.scheduleReadyReconcile(),
      clearReadyReconcile: () => this.reconcile.clearReadyReconcile(),
      startOnboardingWatcher: () => this.onboardingWatcher.startOnboardingWatcher(),
      clearOnboardingWatcher: () => this.onboardingWatcher.clearOnboardingWatcher(),
      clearLiveCalls: () => this.calls.clearLiveCalls(),
      clearLocalAuth: () => this.clearLocalAuth(),
      attachDomainEvents: client => this.attachDomainEvents(client),
    });
  }

  /**
   * Download inbound media safely: (1) pre-gate on the sender-declared size and skip the download
   * entirely when it exceeds the cap, (2) let downloadMediaInPage fetch directly first under the
   * size cap and deadline, falling back to WhatsApp Web's own resolve step only after a failed
   * fetch for unresolved media (capped in active page steps) before fetching again, and (3) run
   * the download through the concurrency limiter for backpressure.
   * Resolves an envelope whenever it has one to build: the payload, or the declared-only marker when
   * no blob is available. With a ticket (PostgreSQL), the download waits for a slot of the session's
   * room first, and that slot is still held until the page download settles in case a WhatsApp Web
   * build ignores `signal` or a fallback resolve step stalls. A read that walks a page (history,
   * statuses) passes `endsRead`: a download failure it accepts, a page that died, is thrown for the
   * read to answer, where live delivery emits the message with the marker. A caller that has to say why
   * no file came passes `onUnavailable`, told the exit the page took.
   */
  private async capInboundMediaFor(
    msg: Message,
    maxBytesOverride?: number,
    ticket?: InboundTicket,
    endsRead?: (error: unknown) => boolean,
    onUnavailable?: (exit: PageMediaUnavailable) => void,
  ): Promise<IncomingMessage['media'] | undefined> {
    if (!isMediaDownloadEnabled()) {
      return declaredOnlyMedia(msg);
    }
    // Read the id once, through readWid: a bare `_serialized` read yields undefined on the WA Web build
    // that renamed it to `$1` (#747), which is the same build whose page-side rename makes these
    // downloads fail. The warnings below are the diagnostic for it, so they must carry a real id.
    const msgId = readWid(msg.id);
    // An override (the status seed's STATUS_MEDIA_MAX_BYTES) only tightens the global cap: a larger one
    // would let a download the cap below always drops run anyway, past the memory guard it exists for.
    const maxBytes = Math.min(maxBytesOverride ?? Number.POSITIVE_INFINITY, inboundMediaMaxBytes());
    const declared = declaredMediaSize(msg);
    if (declared > maxBytes) {
      incrementInboundMediaDownload('omitted_cap');
      this.logger.warn('Inbound media declared size exceeds the cap; skipped download', {
        msgId,
        sizeBytes: declared,
        maxBytes,
      });
      return declaredOnlyMedia(msg);
    }
    if (ticket) {
      const granted = ticket.reserve();
      if (!(granted === true || (granted !== false && (await granted)))) {
        incrementInboundMediaDownload('omitted_timeout');
        this.logger.warn('No room for inbound media within the wait; emitting the omitted marker', { msgId });
        return declaredOnlyMedia(msg);
      }
    }
    // The page download aborts on deadline via AbortController, yet freeing the slot before settlement
    // would still admit a fresh download if a WhatsApp Web build ignores `signal` and keeps materialising
    // the abandoned buffer in heap, letting in-flight downloads exceed inboundMediaConcurrency(). Keep
    // the slot held until the page download settles; the caller still unblocks on the timeout race and
    // emits the message without media. boundedReady adopts the timeout-bounded race (a Promise resolving
    // a Promise flattens), so awaiting it unblocks the caller once the task is admitted AND the
    // deadline-or-download settles, yielding the media or null on timeout.
    type Download = PageMediaDownload | null;
    let resolveBounded: (value: Download | PromiseLike<Download>) => void = () => undefined;
    const boundedReady = new Promise<Download>(resolve => {
      resolveBounded = resolve;
    });
    // Set when the caller's wait below expires. A task still queued at that point has nobody left to
    // read its result, so once admitted it gives the slot straight back instead of pulling a full
    // base64 blob over CDP and holding the slot for it: after a burst, that backlog is what made
    // later messages miss their own deadline. A download that already started is unaffected.
    const timeoutMs = inboundMediaTimeoutMs();
    const deadlineAt = Date.now() + timeoutMs;
    let abandoned = false;
    let timedOut = false;
    let outcomeRecorded = false;
    const recordOutcome = (outcome: InboundMediaDownloadOutcome): void => {
      if (outcomeRecorded) return;
      outcomeRecorded = true;
      incrementInboundMediaDownload(outcome);
    };
    const downloadInSlot = (): Promise<void> => {
      if (abandoned) {
        resolveBounded(null);
        return Promise.resolve();
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        recordOutcome('omitted_timeout');
        if (!timedOut) {
          timedOut = true;
          this.logger.warn(
            'Inbound media did not arrive within MEDIA_DOWNLOAD_TIMEOUT_MS; emitting message without media',
            {
              msgId,
            },
          );
        }
        resolveBounded(null);
        return Promise.resolve();
      }
      // The page download is async, so a page-side throw (a detached target, a WA Web field rename) arrives
      // as a rejection, which boundedReady adopts and rethrows past the only exit that builds the marker,
      // leaving every call site to emit with no media field at all. It is the same "no usable media"
      // outcome as the timeout below, so it takes the same null sentinel.
      const download = downloadCappedMedia(msg, maxBytes, remainingMs, onUnavailable !== undefined)
        .then((result): Download => {
          // The page answers an unavailable exit (or undefined if an unserialisable value came back) when
          // it has no media to hand over, so the warning names the exit instead of leaving a generic marker.
          if (!result || 'unavailable' in result) {
            if (result) onUnavailable?.(result);
            recordOutcome('omitted_error');
            this.logger.warn('Inbound media download returned nothing; emitting the omitted marker', {
              msgId,
              fromMe: Boolean(msg.fromMe),
              exit: result ? result.unavailable : 'no_answer',
              ...(result?.stageAtEntry !== undefined ? { stageAtEntry: result.stageAtEntry } : {}),
              ...(result?.stageAfterResolve !== undefined ? { stageAfterResolve: result.stageAfterResolve } : {}),
              ...(result?.status !== undefined ? { status: result.status } : {}),
              ...(result?.resolveSkipped !== undefined ? { resolveSkipped: result.resolveSkipped } : {}),
              ...(result ? { elapsedMs: result.elapsedMs } : {}),
            });
            return null;
          }
          return result;
        })
        .catch((error: unknown) => {
          if (endsRead?.(error)) throw error;
          if (isPageMediaDownloadTimeout(error)) {
            recordOutcome('omitted_timeout');
            if (!timedOut) {
              timedOut = true;
              this.logger.warn(
                'Inbound media download timed out (MEDIA_DOWNLOAD_TIMEOUT_MS); emitting message without media',
                {
                  msgId,
                },
              );
            }
            return null;
          }
          recordOutcome('omitted_error');
          this.logger.warn('Inbound media download failed; emitting the omitted marker', {
            msgId,
            error: String(error),
          });
          this.warnOncePerBuildMediaFailure(error, msgId);
          return null;
        });
      resolveBounded(
        withInboundDownloadTimeout(download, remainingMs, () => {
          recordOutcome('omitted_timeout');
          if (!timedOut) {
            timedOut = true;
            this.logger.warn(
              'Inbound media download timed out (MEDIA_DOWNLOAD_TIMEOUT_MS); emitting message without media',
              {
                msgId,
              },
            );
          }
        }),
      );
      // Keep the slot occupied until the underlying download truly settles, not the timeout race.
      return download.then(
        () => undefined,
        () => undefined,
      );
    };
    // Per-session slot first, then the process-wide one, so a session parks at most its own
    // INBOUND_MEDIA_CONCURRENCY waiters on the shared gate. Both are held until the download settles, save that a file
    // asked for keeps the one slot of the process to its deadline: a frozen page would refuse those of every session.
    const slotHeld = onUnavailable
      ? this.requestedLimiter.run(async () => {
          let settled: Promise<void> | undefined;
          await runRequestedMediaDownload(() => {
            settled = downloadInSlot();
            return Promise.allSettled([boundedReady]);
          });
          await settled;
        })
      : this.inboundLimiter.run(() => runUnderGlobalMediaGate(downloadInSlot));
    // The payload can reach Node after the wait below gave up on it: keep the room until it settles.
    ticket?.holdUntil(slotHeld);
    // Defensive only, and deliberately kept. `run()` rejects on a full queue (gone, since the queue is
    // unbounded) or on close(), which nothing calls on this limiter; the task itself swallows both
    // download outcomes. So nothing is expected here, yet an unhandled rejection from a
    // fire-and-forget promise is not an acceptable way to find that out.
    void slotHeld.catch((error: unknown) => {
      recordOutcome('omitted_error');
      this.logger.warn('Inbound media slot holder rejected unexpectedly; emitting message without media', {
        msgId,
        error: String(error),
      });
      resolveBounded(null);
    });
    // The caller's wait spans the QUEUE as well as the download, and BOTH are unbounded: the queue by
    // design now, and the wait for a slot because a slot is held until its download really settles,
    // which a hung page never does. The inner race only starts once this message is admitted, so it
    // cannot cover the waiting. Without a bound here, a burst behind stuck slots parks forever and
    // those messages are never emitted AT ALL.
    const media = await withInboundDownloadTimeout(boundedReady, timeoutMs, () => {
      abandoned = true;
      recordOutcome('omitted_timeout');
      if (!timedOut) {
        timedOut = true;
        this.logger.warn(
          'Inbound media did not arrive within MEDIA_DOWNLOAD_TIMEOUT_MS; emitting message without media',
          {
            msgId,
          },
        );
      }
    });
    if (!media) {
      recordOutcome('omitted_error');
      return declaredOnlyMedia(msg);
    }
    // An over-cap payload arrives without data, carrying the size the page measured. Anything that did
    // arrive is counted here as received, so a page that sends more than the cap is still caught.
    const capped = capInboundMedia({
      mimetype: media.mimetype,
      filename: media.filename || undefined,
      sizeBytes: media.data ? Buffer.byteLength(media.data, 'base64') : media.sizeBytes,
      toBase64: () => media.data,
      maxBytes,
    });
    if (capped.omitted) {
      recordOutcome('omitted_cap');
      this.logger.warn('Inbound media exceeds MEDIA_DOWNLOAD_MAX_BYTES; dropped payload, kept envelope', {
        msgId,
        sizeBytes: capped.sizeBytes,
      });
    } else {
      recordOutcome('ok');
      if (media.stageAtEntry) {
        this.logger.debug('Inbound media fetched while WhatsApp Web had not resolved it', {
          msgId,
          fromMe: Boolean(msg.fromMe),
          stageAtEntry: media.stageAtEntry,
          via: media.via ?? 'first_fetch',
        });
      }
    }
    return capped;
  }

  private warnOncePerBuildMediaFailure(error: unknown, msgId: string | undefined): void {
    const text = error instanceof Error ? error.message : String(error);
    const match = /\(WhatsApp Web ([^)]+)\)(?:\r?\n|$)/.exec(text);
    const rawBuild = match?.[1]?.trim();
    const build = rawBuild && rawBuild !== 'undefined' ? rawBuild : 'unknown';
    if (this.warnedMediaFailureBuilds.has(build)) return;
    this.warnedMediaFailureBuilds.add(build);
    this.logger.warn(
      `Inbound media downloads are failing on WhatsApp Web build ${build}; check openwa_inbound_media_downloads_total{outcome="omitted_error"} for rate`,
      {
        sessionId: this.config.sessionId,
        action: 'inbound_media_download_build_failure',
        build,
        msgId,
        error: text,
      },
    );
  }

  // ----- Lifecycle (./wwebjs-lifecycle and its sibling collaborators) -----

  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    return this.lifecycle.initialize();
  }

  private isPageTransportError(error: unknown): boolean {
    return this.lifecycle.isPageTransportError(error);
  }

  private reportIfPageTransportError(error: unknown, context: string): void {
    this.lifecycle.reportIfPageTransportError(error, context);
  }

  async disconnect(): Promise<void> {
    return this.lifecycle.disconnect();
  }

  async logout(options?: { refusedLink?: boolean }): Promise<void> {
    return this.lifecycle.logout(options);
  }

  async destroy(): Promise<void> {
    return this.lifecycle.destroy();
  }

  async forceDestroy(): Promise<void> {
    return this.lifecycle.forceDestroy();
  }

  getStatus(): EngineStatus {
    return this.lifecycle.getStatus();
  }

  async probeLiveness(): Promise<boolean> {
    return this.lifecycle.probeLiveness();
  }

  getQRCode(): string | null {
    return this.lifecycle.getQRCode();
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    return this.lifecycle.requestPairingCode(phoneNumber);
  }

  getPhoneNumber(): string | null {
    return this.lifecycle.getPhoneNumber();
  }

  getPushName(): string | null {
    return this.lifecycle.getPushName();
  }

  private recoverFromStuckAuth(): Promise<void> {
    return this.stuckAuth.recoverFromStuckAuth();
  }

  private clearLocalAuth(): Promise<void> {
    return this.stuckAuth.clearLocalAuth();
  }

  /**
   * Register the message/group/call domain events on a freshly built client — the one seam the
   * lifecycle's setupEventHandlers() uses for everything that is pure payload mapping. The
   * connection-state events (qr/authenticated/ready/disconnected/auth_failure) stay in the
   * lifecycle module: they drive the latches these registrars never touch.
   */
  private attachDomainEvents(client: Client): void {
    registerWwebjsMessageEvents(client, this.host);
    registerWwebjsGroupEvents(client, this.host);
    registerWwebjsChatEvents(client, this.host);
    client.on('call', call => this.calls.handleIncomingCall(call));
  }

  createChannel(name: string, description?: string): Promise<Channel> {
    return this.channels.createChannel(name, description);
  }

  async deleteChannel(channelId: string): Promise<void> {
    return this.channels.deleteChannel(pageId(channelId));
  }

  async muteChannel(channelId: string, mute: boolean): Promise<void> {
    return this.channels.muteChannel(pageId(channelId), mute);
  }

  async demoteChannelAdmin(channelId: string, userId: string): Promise<void> {
    return this.channels.demoteChannelAdmin(pageId(channelId), pageId(userId));
  }

  async transferChannelOwnership(channelId: string, newOwnerId: string): Promise<void> {
    return this.channels.transferChannelOwnership(pageId(channelId), pageId(newOwnerId));
  }

  getChatsByLabel(labelId: string): Promise<ChatSummary[]> {
    return this.labels.getChatsByLabel(labelId);
  }

  /**
   * whatsapp-web.js 1.34.8 can read labels and assign them, but cannot create, rename, recolour or
   * delete one — `index.d.ts` exposes getLabels / getLabelById / getChatLabels / getChatsByLabelId /
   * addOrRemoveLabels and nothing that edits the label itself.
   */
  // eslint-disable-next-line @typescript-eslint/require-await, @typescript-eslint/no-unused-vars
  async upsertLabel(_label: LabelInput): Promise<void> {
    throw new EngineNotSupportedError('upsertLabel');
  }

  // eslint-disable-next-line @typescript-eslint/require-await, @typescript-eslint/no-unused-vars
  async deleteLabel(_labelId: string): Promise<void> {
    throw new EngineNotSupportedError('deleteLabel');
  }

  /**
   * whatsapp-web.js exposes no way to observe another party's presence: WAWebPresenceChatAction
   * offers only sendPresenceAvailable/sendPresenceUnavailable, which publish the ACCOUNT's own
   * presence, and the library surfaces no presence event at all.
   */
  // eslint-disable-next-line @typescript-eslint/require-await, @typescript-eslint/no-unused-vars
  async subscribeToPresence(_chatId: string): Promise<void> {
    throw new EngineNotSupportedError('subscribeToPresence');
  }

  createCallLink(type: CallLinkType, startTime: number): Promise<string> {
    return this.profile.createCallLink(type, startTime);
  }

  /** Always EngineNotSupportedError (HTTP 501): a rejection did not stop a live call ringing. See
   *  ./wwebjs-calls. */
  async rejectCall(callId: string): Promise<void> {
    return this.calls.rejectCall(callId);
  }

  async sendTextMessage(
    chatId: string,
    text: string,
    mentions?: string[],
    options?: { linkPreview?: boolean; customPreview?: CustomLinkPreview },
  ): Promise<MessageResult> {
    checkPageIds(mentions);
    return this.messaging.sendTextMessage(chatPageId(chatId), text, mentions, options);
  }

  async sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    checkPageIds(media.mentions);
    return this.messaging.sendImageMessage(chatPageId(chatId), media);
  }

  async sendVideoMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    checkPageIds(media.mentions);
    return this.messaging.sendVideoMessage(chatPageId(chatId), media);
  }

  async sendAudioMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    checkPageIds(media.mentions);
    return this.messaging.sendAudioMessage(chatPageId(chatId), media);
  }

  async sendDocumentMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    checkPageIds(media.mentions);
    return this.messaging.sendDocumentMessage(chatPageId(chatId), media);
  }

  getContacts(): Promise<Contact[]> {
    return this.contacts.getContacts();
  }

  async getContactById(contactId: string): Promise<Contact | null> {
    return this.contacts.getContactById(pageId(contactId));
  }

  getNumberId(number: string): Promise<string | null> {
    return this.contacts.getNumberId(number);
  }

  checkNumberExists(number: string): Promise<boolean> {
    return this.contacts.checkNumberExists(number);
  }

  resolveContactPhone(contactId: string): Promise<string | null> {
    return this.contacts.resolveContactPhone(contactId);
  }

  getContactLid(number: string): Promise<string | null> {
    return this.contacts.getContactLid(number);
  }

  getGroups(): Promise<Group[]> {
    return this.groups.getGroups();
  }

  // ============= Phase 3: Extended Messaging =============

  async sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult> {
    return this.messaging.sendLocationMessage(chatPageId(chatId), location);
  }

  async sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult> {
    return this.messaging.sendContactMessage(chatPageId(chatId), contact);
  }

  async sendStickerMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    checkPageIds(media.mentions);
    return this.messaging.sendStickerMessage(chatPageId(chatId), media);
  }

  async sendPollMessage(chatId: string, poll: PollInput): Promise<MessageResult> {
    return this.messaging.sendPollMessage(chatPageId(chatId), poll);
  }

  async replyToMessage(chatId: string, quotedMsgId: string, text: string, mentions?: string[]): Promise<MessageResult> {
    checkPageIds(mentions);
    return this.messaging.replyToMessage(chatPageId(chatId), quotedMsgId, text, mentions);
  }

  async forwardMessage(fromChatId: string, toChatId: string, messageId: string): Promise<MessageResult> {
    return this.messaging.forwardMessage(chatPageId(fromChatId), chatPageId(toChatId), messageId);
  }

  // ============= Phase 3: Group Management =============

  async getGroupInfo(groupId: string): Promise<GroupInfo | null> {
    return this.groups.getGroupInfo(pageId(groupId));
  }

  async createGroup(name: string, participants: string[]): Promise<Group> {
    checkPageIds(participants);
    return this.groups.createGroup(name, participants);
  }

  async addParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    checkPageIds(participants);
    return this.groups.addParticipants(pageId(groupId), participants);
  }

  async removeParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    checkPageIds(participants);
    return this.groups.removeParticipants(pageId(groupId), participants);
  }

  async promoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    checkPageIds(participants);
    return this.groups.promoteParticipants(pageId(groupId), participants);
  }

  async demoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    checkPageIds(participants);
    return this.groups.demoteParticipants(pageId(groupId), participants);
  }

  async leaveGroup(groupId: string): Promise<void> {
    return this.groups.leaveGroup(pageId(groupId));
  }

  async setGroupSubject(groupId: string, subject: string): Promise<void> {
    return this.groups.setGroupSubject(pageId(groupId), subject);
  }

  async setGroupDescription(groupId: string, description: string): Promise<void> {
    return this.groups.setGroupDescription(pageId(groupId), description);
  }

  // Reactions (Phase 3)
  async reactToMessage(chatId: string, messageId: string, emoji: string): Promise<void> {
    return this.messaging.reactToMessage(chatPageId(chatId), messageId, emoji);
  }

  async getMessageReactions(chatId: string, messageId: string): Promise<MessageReaction[]> {
    return this.messaging.getMessageReactions(chatPageId(chatId), messageId);
  }

  async getMessageReceipts(chatId: string, messageId: string): Promise<MessageReceipts> {
    return this.messaging.getMessageReceipts(chatPageId(chatId), messageId);
  }

  async findMessageMedia(chatId: string, messageId: string): Promise<FoundMessageMedia> {
    return this.messaging.findMessageMedia(chatPageId(chatId), messageId);
  }

  // Labels (Phase 3) - WhatsApp Business only
  getLabels(): Promise<Label[]> {
    return this.labels.getLabels();
  }

  getLabelById(labelId: string): Promise<Label | null> {
    return this.labels.getLabelById(labelId);
  }

  async getChatLabels(chatId: string): Promise<Label[]> {
    return this.labels.getChatLabels(chatPageId(chatId));
  }

  async addLabelToChat(chatId: string, labelId: string): Promise<void> {
    return this.labels.addLabelToChat(chatPageId(chatId), labelId);
  }

  async removeLabelFromChat(chatId: string, labelId: string): Promise<void> {
    return this.labels.removeLabelFromChat(chatPageId(chatId), labelId);
  }

  // Channels/Newsletter (Phase 3)
  getSubscribedChannels(): Promise<Channel[]> {
    return this.channels.getSubscribedChannels();
  }

  async getChannelById(channelId: string): Promise<Channel | null> {
    return this.channels.getChannelById(pageId(channelId));
  }

  subscribeToChannel(_inviteCode: string): Promise<Channel> {
    return this.channels.subscribeToChannel(_inviteCode);
  }

  async unsubscribeFromChannel(channelId: string): Promise<void> {
    return this.channels.unsubscribeFromChannel(pageId(channelId));
  }

  async getChannelMessages(channelId: string, limit: number = 50): Promise<ChannelMessage[]> {
    return this.channels.getChannelMessages(pageId(channelId), limit);
  }

  // ========== Gap Quick Wins Implementation ==========

  async getChatHistory(
    chatId: string,
    limit: number = 50,
    includeMedia: boolean = false,
    mediaMaxBytes?: number,
    signal?: AbortSignal,
  ): Promise<IncomingMessage[]> {
    return this.messaging.getChatHistory(chatPageId(chatId), limit, includeMedia, mediaMaxBytes, signal);
  }

  async starMessage(chatId: string, messageId: string, star: boolean): Promise<void> {
    return this.messaging.starMessage(chatPageId(chatId), messageId, star);
  }

  async pinMessage(chatId: string, messageId: string, durationSeconds: number): Promise<void> {
    return this.messaging.pinMessage(chatPageId(chatId), messageId, durationSeconds);
  }

  async votePoll(chatId: string, pollMessageId: string, options: string[]): Promise<void> {
    return this.messaging.votePoll(chatPageId(chatId), pollMessageId, options);
  }

  // whatsapp-web.js 1.34.8 has no album send.
  // eslint-disable-next-line @typescript-eslint/require-await
  async sendAlbumMessage(): Promise<{ albumId: string }> {
    throw markNothingSent(new EngineNotSupportedError('sendAlbumMessage'));
  }

  // whatsapp-web.js has no reliable outgoing interactive message path.
  // eslint-disable-next-line @typescript-eslint/require-await
  async sendInteractiveMessage(): Promise<MessageResult> {
    throw markNothingSent(new EngineNotSupportedError('sendInteractiveMessage'));
  }

  // whatsapp-web.js has no interactive button-reply send path.
  // eslint-disable-next-line @typescript-eslint/require-await
  async clickButton(): Promise<MessageResult> {
    throw markNothingSent(new EngineNotSupportedError('clickButton'));
  }

  async unpinMessage(chatId: string, messageId: string): Promise<void> {
    return this.messaging.unpinMessage(chatPageId(chatId), messageId);
  }

  async deleteMessage(
    chatId: string,
    messageId: string,
    forEveryone: boolean = true,
  ): Promise<{ id?: string; engineChatId: string }> {
    return this.messaging.deleteMessage(chatPageId(chatId), messageId, forEveryone);
  }

  // Edit Message
  async editMessage(chatId: string, messageId: string, body: string, mentions?: string[]): Promise<MessageResult> {
    checkPageIds(mentions);
    return this.messaging.editMessage(chatPageId(chatId), messageId, body, mentions);
  }

  // Get Profile Picture
  async getProfilePicture(contactId: string): Promise<string | null> {
    return this.contacts.getProfilePicture(pageId(contactId));
  }

  // Block Contact
  async blockContact(contactId: string): Promise<void> {
    return this.contacts.blockContact(pageId(contactId));
  }

  async upsertContact(contactId: string, firstName: string, lastName?: string): Promise<void> {
    return this.contacts.upsertContact(pageId(contactId), firstName, lastName);
  }

  async deleteContact(contactId: string): Promise<void> {
    return this.contacts.deleteContact(pageId(contactId));
  }

  // Unblock Contact
  async unblockContact(contactId: string): Promise<void> {
    return this.contacts.unblockContact(pageId(contactId));
  }

  getBlockedContacts(): Promise<string[]> {
    return this.contacts.getBlockedContacts();
  }

  // ========== Profile (own account) ==========

  setProfileName(name: string): Promise<void> {
    return this.profile.setProfileName(name);
  }

  setProfileStatus(status: string): Promise<void> {
    return this.profile.setProfileStatus(status);
  }

  deleteProfilePicture(): Promise<void> {
    return this.profile.deleteProfilePicture();
  }

  setProfilePicture(media: MediaInput): Promise<void> {
    return this.profile.setProfilePicture(media);
  }

  // Get Group Invite Code
  async getGroupInviteCode(groupId: string): Promise<string> {
    return this.groups.getGroupInviteCode(pageId(groupId));
  }

  // Revoke Group Invite Code
  async revokeGroupInviteCode(groupId: string): Promise<string> {
    return this.groups.revokeGroupInviteCode(pageId(groupId));
  }

  // Join Group via Invite Code
  getGroupJoinInfo(inviteCode: string): Promise<GroupJoinInfo> {
    return this.groups.getGroupJoinInfo(inviteCode);
  }

  joinGroupViaInviteCode(inviteCode: string): Promise<string> {
    return this.groups.joinGroupViaInviteCode(inviteCode);
  }

  // Set "only admins can send messages" (announce)
  async setGroupMessagesAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    return this.groups.setGroupMessagesAdminsOnly(pageId(groupId), adminsOnly);
  }

  // Set "only admins can edit group info" (locked/restrict)
  async setGroupInfoAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    return this.groups.setGroupInfoAdminsOnly(pageId(groupId), adminsOnly);
  }

  async setGroupMemberAddMode(groupId: string, mode: GroupMemberAddMode): Promise<void> {
    return this.groups.setGroupMemberAddMode(pageId(groupId), mode);
  }

  async setGroupPicture(groupId: string, media: MediaInput): Promise<void> {
    return this.groups.setGroupPicture(pageId(groupId), media);
  }

  async deleteGroupPicture(groupId: string): Promise<void> {
    return this.groups.deleteGroupPicture(pageId(groupId));
  }

  setGroupEphemeral(groupId: string, durationSec: number): Promise<void> {
    return this.groups.setGroupEphemeral(groupId, durationSec);
  }

  setGroupMemberLabel(groupId: string, label: string): Promise<void> {
    return this.groups.setGroupMemberLabel(groupId, label);
  }

  async getGroupMembershipRequests(groupId: string): Promise<GroupMembershipRequest[]> {
    return this.groups.getGroupMembershipRequests(pageId(groupId));
  }

  async approveGroupMembershipRequests(
    groupId: string,
    participants?: string[],
  ): Promise<ParticipantOperationResult[]> {
    checkPageIds(participants);
    return this.groups.approveGroupMembershipRequests(pageId(groupId), participants);
  }

  async rejectGroupMembershipRequests(groupId: string, participants?: string[]): Promise<ParticipantOperationResult[]> {
    checkPageIds(participants);
    return this.groups.rejectGroupMembershipRequests(pageId(groupId), participants);
  }

  // ========== Status/Stories (Phase 3) ==========

  getContactStatuses(): Promise<Status[]> {
    return this.statuses.getContactStatuses();
  }

  async getContactStatus(contactId: string): Promise<Status[]> {
    return this.statuses.getContactStatus(pageId(contactId));
  }

  postTextStatus(text: string, options: StatusPostOptions): Promise<StatusResult> {
    return this.statuses.postTextStatus(text, options);
  }

  postImageStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.statuses.postImageStatus(media, options);
  }

  postVideoStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.statuses.postVideoStatus(media, options);
  }

  postVoiceStatus(media: MediaInput, options: StatusPostOptions): Promise<StatusResult> {
    return this.statuses.postVoiceStatus(media, options);
  }

  deleteStatus(statusId: string): Promise<void> {
    return this.statuses.deleteStatus(statusId);
  }

  // ========== Catalog (Phase 3) ==========
  // whatsapp-web.js has no Catalog API at all (no Client.getCatalog/getProducts/getProduct symbol in
  // index.d.ts). These used to be phantom stubs — a warn log plus null/empty results — so the API
  // reported "no catalog" / "no products" for a capability that never ran. Honest 501s instead,
  // matching sendProduct/sendCatalog below.

  getCatalog(): Promise<Catalog | null> {
    return this.catalog.getCatalog();
  }

  getProducts(_options?: ProductQueryOptions): Promise<PaginatedProducts> {
    return this.catalog.getProducts(_options);
  }

  getProduct(_productId: string): Promise<Product | null> {
    return this.catalog.getProduct(_productId);
  }

  getCatalogCollections(): Promise<never> {
    return Promise.reject(new EngineNotSupportedError('getCatalogCollections'));
  }

  createCatalogCollection(): Promise<never> {
    return Promise.reject(new EngineNotSupportedError('createCatalogCollection'));
  }

  createProduct(input: CatalogProductCreate): Promise<Product> {
    return this.catalog.createProduct(input);
  }
  updateProduct(productId: string, input: Omit<CatalogProductCreate, 'originCountryCode'>): Promise<Product> {
    return this.catalog.updateProduct(productId, input);
  }
  deleteProduct(productId: string): Promise<void> {
    return this.catalog.deleteProduct(productId);
  }
  sendProduct(_chatId: string, _productId: string, _body?: string): Promise<MessageResult> {
    return this.catalog.sendProduct(_chatId, _productId, _body);
  }

  sendCatalog(_chatId: string, _body?: string): Promise<MessageResult> {
    return this.catalog.sendCatalog(_chatId, _body);
  }

  getChats(): Promise<ChatSummary[]> {
    return this.chats.getChats();
  }

  // messageIds is dropped on purpose: whatsapp-web.js exposes only a chat-level sendSeen, which
  // already marks every message in the chat.
  async sendSeen(chatId: string): Promise<boolean> {
    return this.chats.sendSeen(chatPageId(chatId));
  }

  async muteChat(chatId: string, muteUntil: number | null): Promise<void> {
    return this.chats.muteChat(chatPageId(chatId), muteUntil);
  }

  async pinChat(chatId: string, pin: boolean): Promise<boolean> {
    return this.chats.pinChat(chatPageId(chatId), pin);
  }

  async archiveChat(chatId: string, archive: boolean): Promise<boolean> {
    return this.chats.archiveChat(chatPageId(chatId), archive);
  }

  async clearChatMessages(chatId: string): Promise<boolean> {
    return this.chats.clearChatMessages(chatPageId(chatId));
  }

  async markUnread(chatId: string): Promise<boolean> {
    return this.chats.markUnread(chatPageId(chatId));
  }

  async deleteChat(chatId: string): Promise<boolean> {
    return this.chats.deleteChat(chatPageId(chatId));
  }

  async sendChatState(chatId: string, state: ChatState): Promise<void> {
    return this.chats.sendChatState(chatPageId(chatId), state);
  }

  setOnlinePresence(available: boolean): Promise<void> {
    return this.chats.setOnlinePresence(available);
  }

  private ensureReady(): void {
    if (this.status !== EngineStatus.READY || !this.client) {
      // Typed so the global filter returns 409 Conflict ("session not connected")
      // instead of a 500 when an engine op is attempted while the session is
      // disconnected / reconnecting / still initializing (#100).
      throw new EngineNotReadyError();
    }
    // Post-READY navigation window: window.WWebJS is gone until the re-inject completes, so every
    // delegate evaluate would die as a raw TypeError 500 (and five raw send failures latch the send
    // breaker for its 15-minute cooldown). Answer the same retryable 409 the pre-READY states get,
    // naming the reload so the operator can tell this state from a plain disconnect (#1081). Past the
    // window the same holds for a reloaded page a liveness probe has read without its helpers.
    if (this.lifecycle.isInNavigationReinjectWindow() || this.lifecycle.isPageWithoutHelpers()) {
      throw new EnginePageReloadingError();
    }
  }

  private ensureNotChannelRecipient(chatId: string): void {
    // whatsapp-web.js crashes building a channel media message (`msg.avParams is not a function`,
    // upstream wwebjs#201823 — WA Web removed Msg.avParams). Text→channel works; media does not.
    // Fail fast with a typed 501 instead of surfacing the raw TypeError as a 500 (#673).
    if (isChannelJid(chatId)) {
      throw markNothingSent(new ChannelMediaNotSupportedError());
    }
  }
}
