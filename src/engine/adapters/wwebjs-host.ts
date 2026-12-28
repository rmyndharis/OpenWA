import { type Client, type Message } from 'whatsapp-web.js';
import {
  type EngineEventCallbacks,
  type InboundTicket,
  type IncomingMessage,
} from '../interfaces/whatsapp-engine.interface';
import { type createLogger } from '../../common/services/logger.service';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';
import { type WhatsAppWebJsConfig } from './whatsapp-web-js.adapter';
import { type PageMediaUnavailable } from './wwebjs-messaging';
import { isNavigationError, isProtocolTimeout, toCapturedPageError } from './wwebjs-lifecycle';

/**
 * Shared host surface for the delegates extracted from WhatsAppWebJsAdapter (./wwebjs-groups,
 * ./wwebjs-messaging, ./wwebjs-contacts, …). The adapter keeps the public methods as thin
 * forwarders and builds ONE object literal of these closures, handed to every delegate, so a
 * delegate never touches lifecycle state directly. `config` is exposed for the send-id resolution
 * path, which persists learned phone -> lid pairs (lidMappingStore) under this session's id.
 */
export interface WwebjsEngineHost {
  ensureReady(): void;
  /** The live client; throws EngineNotReadyError when the session is no longer ready or the client is gone. */
  getClient(): Client;
  readonly logger: ReturnType<typeof createLogger>;
  isPageTransportError(error: unknown): boolean;
  reportIfPageTransportError(error: unknown, context: string): void;
  /**
   * For a best-effort read that carries on after a failure: reports a death only once puppeteer's page or
   * browser reads gone (it is given a moment to), never on the error's text alone. Optional so a host built
   * without it keeps the text-free behaviour of simply carrying on.
   */
  reportOnceGone?(error: unknown, context: string): Promise<void>;
  /**
   * Grows with every navigation that replaced the page, for a call to tell that one landed while it ran (see
   * {@link rethrowIfNavigation}). One inside the document counts only until the page is found to have come through it.
   * Optional so a host built without it keeps the text-only reading of a failure.
   */
  navigationCount?(): number;
  ensureNotChannelRecipient(chatId: string): void;
  getNumberId(number: string): Promise<string | null>;
  /**
   * `endsRead`: a download failure it accepts is thrown instead of answered with the omitted marker. `onUnavailable`,
   * set for a file somebody asked for: told why the page had none to hand over, which the marker does not say. Such a
   * download takes none of the slots of the live messages.
   */
  capInboundMediaFor(
    msg: Message,
    maxBytesOverride?: number,
    ticket?: InboundTicket,
    endsRead?: (error: unknown) => boolean,
    onUnavailable?: (exit: PageMediaUnavailable) => void,
  ): Promise<IncomingMessage['media'] | undefined>;
  readonly config: WhatsAppWebJsConfig;
  /** Live callbacks bag — read per event, since initialize() installs it after delegates are built. */
  getCallbacks(): EngineEventCallbacks;
}

/**
 * The client of a send or status path, read after ensureReady() and any awaits since (a recipient lookup, a
 * media fetch). The adapter's getClient already refuses a session that is not ready; this keeps a host that
 * still has no client from handing the send a null typed as a Client, which would die as a TypeError 500 and
 * count toward the send breaker.
 */
export function requireClient(host: WwebjsEngineHost): Client {
  const client = host.getClient() as Client | null | undefined;
  if (!client) throw new EngineNotReadyError();
  return client;
}

/**
 * What the adapter keeps about the edits it sends. WhatsApp Web changes its own copy of a message before it sends the
 * edit, and whatsapp-web.js raises `message_edit` from that change, so the listener keeps the announcement in `sending`
 * while the page sends the edit, and `editMessage` delivers it unless the page says the edit was not sent. The page
 * does not tell whose edit an event is: `turns` lets one edit of a message id run at a time, and an edit of the same
 * message made elsewhere meanwhile is taken for the adapter's own. An event the page raises only after the call
 * returned is not kept.
 */
export interface OwnEdits {
  /** The announcements raised while the page sends an edit of the message, by message id. */
  sending: Map<string, (() => void)[]>;
  /**
   * The announcement of the text the page shows for an edit it did not send, by message id. The page keeps that text,
   * so sending it again raises no event: an edit the page then reports sent, with no event of its own, delivers
   * this one.
   */
  unsent: Map<string, () => void>;
  turns: KeyedMutationQueue;
}

/** How many unsent edits are remembered: each is one closure over an announcement, and one that fails is rare. */
export const MAX_UNSENT_EDITS_KEPT = 1000;

const ownEditsOf = new WeakMap<WwebjsEngineHost, OwnEdits>();

export function ownEdits(host: WwebjsEngineHost): OwnEdits {
  let own = ownEditsOf.get(host);
  if (!own) ownEditsOf.set(host, (own = { sending: new Map(), unsent: new Map(), turns: new KeyedMutationQueue() }));
  return own;
}

/**
 * The count of the latest navigation that replaced the page, or may have, read where a page call starts and handed to
 * {@link rethrowIfNavigation}. It goes back once a navigation is found to have stayed inside the document.
 */
export function navigationsSeen(host: WwebjsEngineHost): number {
  return host.navigationCount?.() ?? 0;
}

/**
 * Answer the retryable 409 the adapter gives inside the navigation window when the error says the page
 * navigated under the call, and return for any other error. A call already in flight when WhatsApp Web
 * reloads dies with Puppeteer's navigation error before the window is stamped, so it would otherwise be a
 * bare 500, or, where a catch folds a failed lookup into "not found", a 404 for a group, contact or label
 * that exists. A navigation is not a death: nothing is reported.
 *
 * `since` is {@link navigationsSeen} where the call started: a navigation stamped after that is the reload whatever
 * the failure says (see isNavigationError), for a call made before the page told of its navigation and held for the
 * new document. Only for a read or a write that converges when repeated: a caller whose repeat could duplicate
 * keeps its own answer and does not come here.
 */
export function rethrowIfNavigation(host: WwebjsEngineHost, error: unknown, since: number): void {
  // The lifecycle never reads a navigation-shaped error as a dead page, so with it this is the navigation test alone;
  // a host that does read one as dead keeps it a death. A page that really died reports through the death listeners.
  if (isNavigationError(error, navigationsSeen(host) > since) && !host.isPageTransportError(error))
    throw new EnginePageReloadingError();
}

/**
 * Whether a failure ends a read that walks a page (history, statuses) rather than leave one item without a field: the
 * page died, or navigated since `since`, which the read's catch answers with the 503 or the 409 of
 * {@link rethrowIfNavigation}. Handed to capInboundMediaFor so a download the page loses reaches that catch.
 */
export function endsPageRead(host: WwebjsEngineHost, error: unknown, since: number): boolean {
  return host.isPageTransportError(error) || isNavigationError(error, navigationsSeen(host) > since);
}

/**
 * Answer the retryable 409 when a navigation was stamped since `since` ({@link navigationsSeen} where the call
 * started), for a page function that answered "no such job" or "no such message" and not with a failure. A document a
 * reload has just opened has not defined its modules yet and holds few messages, so a lookup on it finds none, as on a
 * build that lacks the job, and the 501 that says so is final. Nothing was asked of WhatsApp then, or, where the answer
 * does not tell (a reaction, a vote), something a repeat does not change. Returns when no navigation was stamped, which
 * is a build that really lacks the job.
 */
export function throwIfNavigatedSince(host: WwebjsEngineHost, since: number): void {
  if (navigationsSeen(host) > since) throw new EnginePageReloadingError();
}

/**
 * The newest entries of a chat or a channel, among them `limit` that are listed. The library counts what is left out
 * against its limit, so it is asked for more until enough are listed, there are no more, or `most` were read. Of a page
 * that reloaded in between, fewer than were asked for say nothing: the retryable 409.
 */
export async function readUntilListed<T>(
  host: WwebjsEngineHost,
  { since, limit, most, signal }: { since: number; limit: number; most: number; signal?: AbortSignal },
  read: (limit: number) => Promise<T[]>,
  isListed: (entry: T) => boolean,
): Promise<T[]> {
  let entries: T[] = [];
  let listed = 0;
  for (let asked = limit; ; asked = Math.min(asked * 2, most)) {
    try {
      entries = await read(asked);
    } catch (error) {
      // A larger read only adds to the one before it, which stays the answer as long as the page lives.
      if (asked === limit || endsPageRead(host, error, since)) throw error;
      host.logger.warn(`Failed to read ${asked} entries, answering from fewer: ${String(error)}`);
      break;
    }
    listed = entries.filter(isListed).length;
    if (listed >= limit || entries.length < asked || asked >= most || signal?.aborted) break;
  }
  if (listed < limit) throwIfNavigatedSince(host, since);
  return entries;
}

/**
 * Run a client operation, classifying a dead page/transport as the documented 503 plus an early
 * death signal instead of an opaque 500 under a status that still says READY - the split every
 * chats read already makes (#1081), and a page that navigated under the call as the 409 of
 * {@link rethrowIfNavigation}. Other errors propagate unchanged.
 *
 * Lives here rather than per delegate: ./wwebjs-channels, ./wwebjs-profile and ./wwebjs-status each
 * held a byte-identical private copy, and ./wwebjs-contacts needed a fourth.
 */
export async function withPage<T>(host: WwebjsEngineHost, context: string, op: () => Promise<T>): Promise<T> {
  const since = navigationsSeen(host);
  try {
    return await op();
  } catch (error) {
    rethrowIfNavigation(host, error, since);
    if (host.isPageTransportError(error)) {
      host.reportIfPageTransportError(error, context);
      throw new EngineTransportError(`Transport died during ${context}`);
    }
    throw error;
  }
}

/**
 * {@link withPage} for a read, for a write that converges when repeated, and for the lookups it makes before it
 * writes. A command that outran Puppeteer's protocol budget got no answer either way and is no page death, so it is
 * the 503 the route documents (a read read nothing, a write may or may not have been applied), not the raw timeout as
 * a 500, and nothing is reported: a slow renderer is not a dead one. Every other outcome is withPage's.
 *
 * Not for a read that folds a failure into a verdict (getNumberId answers the typed number when the phone read of
 * a migrated number fails), and not for the write itself when it does not converge (see {@link reportPageDeath}):
 * only the lookup in front of such a write has applied nothing yet.
 */
export async function withPageWrite<T>(host: WwebjsEngineHost, context: string, op: () => Promise<T>): Promise<T> {
  try {
    return await withPage(host, context, op);
  } catch (error) {
    if (isProtocolTimeout(error)) {
      throw new EngineTransportError(`WhatsApp Web did not answer in time during ${context}`);
    }
    throw error;
  }
}

/**
 * {@link withPageWrite} for a read that runs before any write is sent: a dead page or a protocol
 * timeout still answers 503, as {@link EngineNotSentError}, proving nothing reached WhatsApp so
 * paced callers can refund their reachout budget.
 */
export async function readBeforeWrite<T>(host: WwebjsEngineHost, context: string, op: () => Promise<T>): Promise<T> {
  try {
    return await withPageWrite(host, context, op);
  } catch (error) {
    if (
      error instanceof EngineTransportError &&
      !(error instanceof EngineThrottledError) &&
      !(error instanceof EngineNotSentError)
    ) {
      const wrapped = new EngineNotSentError(error.message);
      Object.defineProperty(wrapped, 'cause', {
        value: error,
        writable: true,
        configurable: true,
        enumerable: false,
      });
      throw wrapped;
    }
    throw error;
  }
}

/**
 * The NON-IDEMPOTENT counterpart of {@link withPage}: report a dead page as the same early death
 * signal, then rethrow the error with the caller's status unchanged (a failure WhatsApp Web threw in
 * the page keeps its 500 and only gains its reason, see toCapturedPageError).
 *
 * whatsapp-web.js can throw AFTER the request is already on the wire (see `sendResolved` in
 * ./wwebjs-messaging, which reports and rethrows for exactly this reason), so a transport failure
 * here does NOT prove the status was not posted or the channel not created. `503` is the one status
 * the clients read as proof the gateway declined before acting, and the Go client replays a POST on
 * it, so answering it would have a retrying caller publish the status twice.
 *
 * ./baileys-channels leaves `createChannel` unbounded on the same reasoning, and the message sends
 * keep their `500` rather than a replayable `503`. Use {@link withPage} for reads and for
 * operations that converge when repeated, including DELETE.
 */
export async function reportPageDeath<T>(host: WwebjsEngineHost, context: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    host.reportIfPageTransportError(error, context);
    // A status post runs the same patched Client.sendMessage as a message send, so a failure WhatsApp
    // Web threw in the page reaches the caller with its reason. A no-op for every other error.
    const mapped = toCapturedPageError(error);
    if (mapped !== error) {
      // The mapped error is an HttpException, which Nest does not log, and a status post's own log line
      // (StatusService.recordedPost) carries only the session and kind: this is the line that keeps the
      // full in-page summary.
      host.logger.warn(`WhatsApp Web threw during ${context}`, {
        sessionId: host.config.sessionId,
        cause: (error as Error).message,
      });
    }
    throw mapped;
  }
}
