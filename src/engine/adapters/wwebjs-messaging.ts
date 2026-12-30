import { MessageMedia, MessageTypes, type Client, type Message } from 'whatsapp-web.js';
import {
  CustomLinkPreview,
  FoundMessageMedia,
  IncomingMessage,
  LocationInput,
  ContactCard,
  DeliveryStatus,
  MediaInput,
  MessageContact,
  MessageMediaFile,
  MessageReaction,
  MessageReceiptParticipant,
  MessageReceipts,
  MessageResult,
  PollInput,
  Quotable,
} from '../interfaces/whatsapp-engine.interface';
import { MessageWithReactions, SerializedWid, readWid } from '../types/whatsapp-web-js.types';
import { BadRequestException, ForbiddenException, NotImplementedException } from '@nestjs/common';
import { MessageMediaGoneError } from '../../common/errors/message-media-gone.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { loadRemoteMediaBuffer } from '../../common/media/load-remote-media';
import { filenameFromUrl } from '../../common/media/media-url';
import {
  canBePhoneNumber,
  chatKind,
  isChannelJid,
  messageIdInChat,
  parseWaId,
  phoneDigits,
  rememberChatOfPage,
  SERIALIZED_MESSAGE_ID,
  toNeutralJid,
  toParticipantWid,
  userPart,
} from '../identity/wa-id';
import {
  chatHistoryMediaBudgetBytes,
  coerceDeclaredSize,
  downloadFailedError,
  fileOverCapError,
  inboundMediaConcurrency,
  inboundMediaMaxBytes,
  ingestMediaBudgetBytes,
  isMediaDownloadEnabled,
  noFileError,
} from './inbound-media-cap';
import {
  buildIncomingMessageBase,
  chatOf,
  endsOf,
  hasAiMark,
  hasFile,
  isMarkOfOwnAgent,
  mapContactFields,
  assertPollOpen,
  pollOptionNotFoundError,
  wwebjsBody,
} from './message-mapper';
import { buildVCard } from './vcard';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import {
  EngineNotSentError,
  markNothingSent,
  markOutcomeUnknown,
  provesNothingSent,
} from '../../common/errors/engine-not-sent.error';
import { EnginePageError, RecipientLookupUnansweredError } from '../../common/errors/engine-page.error';
import {
  type WwebjsEngineHost,
  endsPageRead,
  navigationsSeen,
  readUntilListed,
  MAX_UNSENT_EDITS_KEPT,
  ownEdits,
  requireClient,
  rethrowIfNavigation,
  throwIfNavigatedSince,
  withPageWrite,
} from './wwebjs-host';
import {
  isRetryableStatus,
  type ChannelAnswer,
  type EvaluatePage,
  type MessageChange,
  type PinAnswer,
  answerChannelPostInPage,
  changeMessageInPage,
  pinInPage,
  settleWriteStatus,
} from './wwebjs-page-writes';
import { isNavigationError, isProtocolTimeout, toCapturedPageError } from './wwebjs-lifecycle';
import { openChat } from './wwebjs-chats';
import { type BundledFunction, ensureBundledFunction } from './wwebjs-bundles';
import { isNotice, isUnlistedContentless } from './wwebjs-message-events';
import { noteVideoLoadTimeout } from './wwebjs-video-load-timeout';
import {
  convertVideoToWebpSticker,
  FfmpegConversionError,
  FfmpegSpawnError,
  runWithVideoStickerLimiter,
} from '../../modules/media/ffmpeg';

/** Upper bound on the per-session resolved-recipient LRU cache ({@link WwebjsMessaging}). */
export const RESOLVED_SEND_IDS_MAX = 5000;
/** TTL for cached phone-to-LID / recipient resolutions before re-probing getNumberId. */
export const RESOLVED_SEND_IDS_TTL_MS = 15 * 60_000;

/**
 * Map a whatsapp-web.js MessageAck integer to the neutral DeliveryStatus.
 * wwebjs: -1 ERROR, 0 PENDING, 1 SERVER (sent), 2 DEVICE (delivered), 3 READ, 4 PLAYED.
 * PLAYED collapses to `read` (preserving prior behaviour, which treated ack>=3 as read).
 */
export function wwebjsAckToDeliveryStatus(ack: number): DeliveryStatus {
  if (ack < 0) return 'failed';
  if (ack >= 3) return 'read';
  if (ack === 2) return 'delivered';
  if (ack === 1) return 'sent';
  return 'pending';
}

/** The place a location message names. One without coordinates names none. */
export function wwebjsLocation(msg: Message): IncomingMessage['location'] {
  const place = msg.type === MessageTypes.LOCATION ? msg.location : undefined;
  if (place?.latitude == null || place.longitude == null) return undefined;
  return {
    latitude: Number(place.latitude),
    longitude: Number(place.longitude),
    description: place.description || undefined,
    address: place.address || undefined,
    url: place.url || undefined,
  };
}

/**
 * Extract call detail from a whatsapp-web.js `call_log` message, or `undefined` for any other type.
 * The public Message wrapper doesn't expose call fields, so we read them off the raw `_data`. An
 * incoming call (`!fromMe`) with no recorded `callDuration` was never answered → missed; an outgoing
 * call is never "missed". Used by getChatHistory, where `call_log` entries actually appear.
 */
export function extractWwebjsCall(msg: Message): { video: boolean; missed: boolean } | undefined {
  if ((msg.type as string) !== 'call_log') return undefined;
  const d = (msg as unknown as { _data?: { isVideoCall?: boolean; callDuration?: number } })._data ?? {};
  return { video: Boolean(d.isVideoCall), missed: !msg.fromMe && !d.callDuration };
}

/**
 * The `media` envelope for a message whose blob is not downloaded: keeps the sender-declared metadata
 * so the `media` field stays present (n8n/dashboard contract) while carrying the `omitted` marker
 * instead of base64. Used when downloads are disabled, the size pre-gate trips, the aggregate history
 * budget is spent, or the download fails/times out.
 */
export function declaredOnlyMedia(msg: Message): IncomingMessage['media'] {
  const data = (msg as unknown as { _data?: { size?: number; mimetype?: string; filename?: string } })._data;
  return {
    mimetype: data?.mimetype ?? '',
    filename: data?.filename || undefined,
    omitted: true,
    sizeBytes: coerceDeclaredSize(data?.size),
  };
}

/** The media size the sender declared; 0 when unknown, which does not pre-gate the download. */
export function declaredMediaSize(msg: Message): number {
  return coerceDeclaredSize((msg as unknown as { _data?: { size?: unknown } })._data?.size);
}

/**
 * Whether the adapter's capInboundMediaFor, with no override, downloads this message's media: its
 * pre-gates, read as the message arrives so the download can be given room first.
 */
export function plannedInboundDownload(msg: Message): boolean {
  return hasFile(msg) && isMediaDownloadEnabled() && declaredMediaSize(msg) <= inboundMediaMaxBytes();
}

/** A give-up of downloadMediaInPage: the page has no media to hand over, and names the exit it took. */
export interface PageMediaUnavailable {
  unavailable: 'no_message' | 'no_media_data' | 'reuploading' | 'not_found';
  /** WhatsApp Web's media stage when the function started. */
  stageAtEntry?: string;
  /** The stage WhatsApp Web's own resolve step left, when the fallback ran. */
  stageAfterResolve?: string;
  /** HTTP status of the direct fetch that ended the attempt. */
  status?: number;
  /** Reason WhatsApp Web's own resolve step was skipped when the page was at the concurrency cap. */
  resolveSkipped?: 'busy';
  /** Milliseconds spent in the page. */
  elapsedMs: number;
}

/**
 * Whether an exit of {@link downloadMediaInPage} proves that WhatsApp no longer has the file. That its server does not
 * (`not_found`) says only that the address in the message expired. WhatsApp Web then has the phone upload the file
 * again, and keeps the stage at `ERROR_MISSING` once the phone answered that it has no copy; at any other stage nobody
 * was asked, or nobody answered. A channel post has no phone to ask, so its expired address is final.
 */
export function isFileGone(exit: PageMediaUnavailable, chatId: string): boolean {
  return (
    exit.unavailable === 'not_found' &&
    (isChannelJid(chatId) || (exit.stageAfterResolve ?? exit.stageAtEntry) === 'ERROR_MISSING')
  );
}

/** A media download as {@link downloadMediaInPage} returns it: `data` is empty when the payload was over the cap. */
export interface PageMediaDownload {
  mimetype: string;
  filename?: string;
  data: string;
  /** Decrypted byte length, measured in the page. */
  sizeBytes: number;
  /** WhatsApp Web's media stage at entry when it was not `RESOLVED`. */
  stageAtEntry?: string;
  /** Which fetch path succeeded when `stageAtEntry` was not `RESOLVED`. */
  via?: 'first_fetch' | 'after_resolve' | 'after_resolve_user_initiated';
}

/**
 * Page-side `Message#downloadMedia()` (whatsapp-web.js 1.34.7): fetches first, resolves only after
 * a failed fetch. It resolves the MMS media type via `WAWebMmsMsgMediaType.getMsgMediaType(msg)`
 * (falling back to `mediaData.type`, `interactiveHeader.mediaType`, or `mimetype` for composite
 * messages like `interactive`, matching `WAWebMediaDownloadMsg`), passes `mimetype` to
 * `downloadAndMaybeDecrypt()` (upstream issue #201908), and checks the decrypted length against
 * `maxBytes`. The size the sender declares is not the size WhatsApp serves, and upstream
 * base64-encodes and ships whatever it decrypts, so an understated `fileLength` brought an
 * arbitrarily large string over the protocol into Node. An over-cap payload comes back with its
 * size and no data. When the direct fetch fails for media WhatsApp Web had not resolved yet, the
 * page's own `msg.downloadMedia()` runs as a bounded-count fallback (at most `maxResolveSteps`
 * active steps on the page at once) before fetching again, which the page then answers with the file it
 * downloaded itself. For a file somebody asked for (`requested`) it also runs when the address of media at
 * `RESOLVED` expired, as that stage outlives the file.
 * whatsapp-web.js 1.34.8 reads the blob from WhatsApp Web's own cache instead
 * (`WWebJS.resolveMediaBlob`), which has no size measure; this keeps the decrypt, which is what
 * lets it measure before encoding.
 */
export async function downloadMediaInPage(args: {
  msgId: string;
  maxBytes: number;
  timeoutMs?: number;
  maxResolveSteps?: number;
  requested?: boolean;
}): Promise<PageMediaDownload | PageMediaUnavailable> {
  type PageMsg = Record<string, unknown> & {
    type?: string;
    mimetype: string;
    filename?: string;
    size?: unknown;
    staticUrl?: string;
    directPath?: unknown;
    encFilehash?: unknown;
    filehash?: unknown;
    mediaKey?: unknown;
    mediaKeyTimestamp?: unknown;
    interactiveHeader?: { mediaType?: string };
    mediaData?: { mediaStage: string; type?: string; size?: unknown };
    deprecatedMms3Url?: unknown;
    mediaObject?: {
      size?: unknown;
      filehash?: string;
      mediaBlob?: { size?: unknown; forceToBlob?: () => Blob };
      entries?: { getEntryByEncFilehash?: (key: object) => { directPath?: unknown } | undefined };
    };
    downloadMedia: (opts: object) => Promise<unknown>;
  };
  const w = window as unknown as {
    require(m: 'WAWebCollections'): {
      Msg: {
        get: (id: string) => PageMsg | undefined;
        getMessagesById: (ids: string[]) => Promise<{ messages?: PageMsg[] } | undefined>;
      };
    };
    require(m: 'WAWebDownloadManager'): {
      downloadManager: { downloadAndMaybeDecrypt: (opts: object) => Promise<ArrayBuffer> };
    };
    require(m: 'WAWebMmsMsgMediaType'): {
      getMsgMediaType?: (msg: PageMsg) => string;
    };
    require(m: 'WAWebMediaInMemoryBlobCache'): {
      InMemoryMediaBlobCache: { get: (filehash?: string) => Blob | undefined };
    };
    WWebJS: { arrayBufferToBase64Async: (buffer: ArrayBuffer) => Promise<string> };
  };
  const collection = w.require('WAWebCollections').Msg;
  const startedAt = Date.now();
  const elapsedMs = (): number => Date.now() - startedAt;
  const msg = collection.get(args.msgId) || (await collection.getMessagesById([args.msgId]))?.messages?.[0];
  if (!msg) return { unavailable: 'no_message', elapsedMs: elapsedMs() };
  if (!msg.mediaData) return { unavailable: 'no_media_data', elapsedMs: elapsedMs() };
  const stageAtEntry = msg.mediaData.mediaStage;
  // REUPLOADING: the media expired and the phone is re-uploading it; it cannot be downloaded now.
  if (stageAtEntry === 'REUPLOADING') {
    return { unavailable: 'reuploading', stageAtEntry, elapsedMs: elapsedMs() };
  }
  const positiveSize = (value: unknown): number => {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const knownOverCapSize = (): number => {
    let maxSeen = 0;
    for (const candidate of [msg.size, msg.mediaData?.size, msg.mediaObject?.size, msg.mediaObject?.mediaBlob?.size]) {
      const size = positiveSize(candidate);
      if (size > maxSeen) maxSeen = size;
    }
    return maxSeen > args.maxBytes ? maxSeen : 0;
  };
  const preResolveSize = knownOverCapSize();
  if (preResolveSize > 0) {
    return { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: preResolveSize, data: '' };
  }
  const controller = new AbortController();
  let overCapSize = 0;
  let timedOut = false;
  let stageAfterResolve: string | undefined;
  let resolveSkipped: 'busy' | undefined;
  let via: 'first_fetch' | 'after_resolve' | 'after_resolve_user_initiated' = 'first_fetch';
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0) {
      const remainingMs = args.timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        timedOut = true;
        controller.abort();
        throw new Error('Inbound media download deadline exceeded before decrypt');
      }
      abortTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, remainingMs);
    }
    const noopQpl = {
      addAnnotations() {
        return this;
      },
      addPoint() {
        return this;
      },
    };
    const validMmsTypes = new Set([
      'image',
      'video',
      'audio',
      'ptt',
      'document',
      'sticker',
      'gif',
      'ptv',
      'product',
      'newsletter-image',
      'newsletter-video',
      'newsletter-audio',
      'newsletter-ptt',
      'newsletter-document',
      'newsletter-sticker',
      'newsletter-gif',
      'newsletter-ptv',
      'newsletter-product',
    ]);
    const isUsableMediaType = (value: unknown): value is string =>
      typeof value === 'string' && validMmsTypes.has(value);
    let mediaType: string | undefined;
    // Only this names a channel post's media `newsletter-*`, the one kind WhatsApp Web downloads without a media key.
    try {
      const resolved = w.require('WAWebMmsMsgMediaType')?.getMsgMediaType?.(msg);
      if (isUsableMediaType(resolved)) mediaType = resolved;
    } catch {
      // Fall back below when WAWebMmsMsgMediaType is unavailable or rejects the message shape.
    }
    if (!mediaType && isUsableMediaType(msg.mediaData.type)) {
      mediaType = msg.mediaData.type;
    }
    if (!mediaType && isUsableMediaType(msg.type)) {
      mediaType = msg.type;
    }
    if (!mediaType && msg.type === 'instant_image') {
      mediaType = 'image';
    } else if (!mediaType && msg.type === 'instant_video') {
      mediaType = 'video';
    } else if (!mediaType) {
      const headerType = msg.interactiveHeader?.mediaType;
      if (typeof headerType === 'string') {
        const lower = headerType.toLowerCase();
        if (lower === 'image' || lower === 'video' || lower === 'document' || lower === 'product') {
          mediaType = lower;
        }
      }
      if (!mediaType && typeof msg.mimetype === 'string') {
        const mime = msg.mimetype.trim().toLowerCase();
        if (mime.startsWith('image/')) mediaType = 'image';
        else if (mime.startsWith('video/')) mediaType = 'video';
        else if (mime.startsWith('audio/')) mediaType = 'audio';
        else if (mime) mediaType = 'document';
      }
    }
    if (!mediaType) {
      mediaType = msg.type;
    }
    const fetchFrom = (address: { directPath: unknown; staticUrl?: string }): Promise<ArrayBuffer> => {
      // Encrypted WhatsApp media carries AES-256-CBC PKCS#7 padding (up to 16 bytes) plus a 10-byte HMAC-SHA256 MAC.
      const wireMaxBytes = msg.mediaKey ? args.maxBytes + 26 : args.maxBytes;
      return w.require('WAWebDownloadManager').downloadManager.downloadAndMaybeDecrypt({
        ...address,
        encFilehash: msg.encFilehash,
        filehash: msg.filehash,
        mediaKey: msg.mediaKey,
        mediaKeyTimestamp: msg.mediaKeyTimestamp,
        type: mediaType,
        mimetype: msg.mimetype,
        signal: controller.signal,
        onProgress: (progress: unknown) => {
          if (!progress || typeof progress !== 'object') return;
          const p = progress as { loaded?: unknown; total?: unknown };
          const total = typeof p.total === 'number' && Number.isFinite(p.total) ? p.total : 0;
          const loaded = typeof p.loaded === 'number' && Number.isFinite(p.loaded) ? p.loaded : 0;
          const observed = Math.max(total, loaded);
          if (observed > wireMaxBytes) {
            overCapSize = observed;
            controller.abort();
          }
        },
        downloadQpl: noopQpl,
      });
    };
    const directFetch = (): Promise<ArrayBuffer> => {
      const { directPath, encFilehash, deprecatedMms3Url, staticUrl } = msg;
      if (!staticUrl) return fetchFrom({ directPath });
      // Where there is a static address the page asks for no other, also once the phone has uploaded the file again. It
      // files the address of that upload here, and leaves the message as it was.
      const filed = msg.mediaObject?.entries?.getEntryByEncFilehash?.({ encFilehash, deprecatedMms3Url })?.directPath;
      let fetched = fetchFrom({ directPath, staticUrl });
      for (const path of new Set([directPath, filed])) {
        if (!path) continue;
        fetched = fetched.catch((error: { status?: number } | null) => {
          if (error?.status !== 404) throw error;
          return fetchFrom({ directPath: path });
        });
      }
      return fetched;
    };
    const stepLimit =
      typeof args.maxResolveSteps === 'number' && Number.isFinite(args.maxResolveSteps) && args.maxResolveSteps >= 1
        ? Math.floor(args.maxResolveSteps)
        : 1;
    const stepWindow = window as unknown as { __openwaInboundResolveSteps?: number };
    const runResolveStep = async (opts: object): Promise<boolean> => {
      if (controller.signal.aborted) {
        return false;
      }
      const active =
        typeof stepWindow.__openwaInboundResolveSteps === 'number' &&
        Number.isFinite(stepWindow.__openwaInboundResolveSteps) &&
        stepWindow.__openwaInboundResolveSteps > 0
          ? stepWindow.__openwaInboundResolveSteps
          : 0;
      if (active >= stepLimit) {
        resolveSkipped = 'busy';
        return false;
      }
      stepWindow.__openwaInboundResolveSteps = active + 1;
      let decremented = false;
      const done = (): void => {
        if (decremented) return;
        decremented = true;
        const nowCount =
          typeof stepWindow.__openwaInboundResolveSteps === 'number' &&
          Number.isFinite(stepWindow.__openwaInboundResolveSteps)
            ? stepWindow.__openwaInboundResolveSteps
            : 0;
        stepWindow.__openwaInboundResolveSteps = nowCount > 1 ? nowCount - 1 : 0;
      };
      let step: Promise<unknown>;
      try {
        step = Promise.resolve(msg.downloadMedia(opts));
      } catch {
        done();
        return true;
      }
      if (controller.signal.aborted) {
        done();
        return true;
      }
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>(resolve => {
        onAbort = () => {
          done();
          resolve();
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      void step.then(done, done);
      try {
        await Promise.race([step, aborted]);
      } catch {
        // Swallow page-step rejections so the bounded direct fetch decides.
      } finally {
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      }
      return true;
    };
    let decrypted: ArrayBuffer;
    try {
      decrypted = await directFetch();
    } catch (firstError) {
      const asksPhone = args.requested && (firstError as { status?: number } | null)?.status === 404;
      if (overCapSize > 0 || timedOut || (stageAtEntry === 'RESOLVED' && !asksPhone)) {
        throw firstError;
      }
      if (!(await runResolveStep({ downloadEvenIfExpensive: true, rmrReason: 1 }))) {
        throw firstError;
      }
      if (timedOut) {
        throw firstError;
      }
      stageAfterResolve = msg.mediaData.mediaStage;
      if (stageAfterResolve === 'REUPLOADING') {
        return { unavailable: 'reuploading', stageAtEntry, stageAfterResolve, elapsedMs: elapsedMs() };
      }
      const postResolveSize = knownOverCapSize();
      if (postResolveSize > 0) {
        return { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: postResolveSize, data: '' };
      }
      try {
        decrypted = await directFetch();
        via = 'after_resolve';
      } catch (secondError) {
        if (args.requested && overCapSize === 0 && !timedOut && stageAfterResolve === 'RESOLVED') {
          // The page resolves a file it still holds itself, and does not ask the phone for it.
          const held =
            w.require('WAWebMediaInMemoryBlobCache').InMemoryMediaBlobCache.get(msg.mediaObject?.filehash) ??
            msg.mediaObject?.mediaBlob?.forceToBlob?.();
          if (held) {
            const data =
              held.size > args.maxBytes ? '' : await w.WWebJS.arrayBufferToBase64Async(await held.arrayBuffer());
            return { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: held.size, data };
          }
        }
        if (overCapSize > 0 || timedOut || stageAfterResolve === 'RESOLVED') {
          throw secondError;
        }
        if (!(await runResolveStep({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true }))) {
          throw secondError;
        }
        if (timedOut) {
          throw secondError;
        }
        stageAfterResolve = msg.mediaData.mediaStage;
        if (stageAfterResolve === 'REUPLOADING') {
          return { unavailable: 'reuploading', stageAtEntry, stageAfterResolve, elapsedMs: elapsedMs() };
        }
        const postControlSize = knownOverCapSize();
        if (postControlSize > 0) {
          return { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: postControlSize, data: '' };
        }
        decrypted = await directFetch();
        via = 'after_resolve_user_initiated';
      }
    }
    if (overCapSize > 0) {
      return { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: overCapSize, data: '' };
    }
    const meta = { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: decrypted.byteLength };
    if (meta.sizeBytes > args.maxBytes) return { ...meta, data: '' };
    return {
      ...meta,
      data: await w.WWebJS.arrayBufferToBase64Async(decrypted),
      ...(stageAtEntry !== 'RESOLVED' ? { stageAtEntry, via } : {}),
    };
  } catch (e) {
    if (overCapSize > 0) {
      return { mimetype: msg.mimetype, filename: msg.filename, sizeBytes: overCapSize, data: '' };
    }
    if (timedOut) {
      const build = (window as unknown as { Debug?: { VERSION?: unknown } }).Debug?.VERSION;
      throw new Error(`Inbound media download timed out after ${args.timeoutMs}ms (WhatsApp Web ${String(build)})`, {
        cause: e,
      });
    }
    if ((e as { status?: number } | null)?.status === 404) {
      return {
        unavailable: 'not_found',
        stageAtEntry,
        ...(stageAfterResolve !== undefined ? { stageAfterResolve } : {}),
        status: 404,
        ...(resolveSkipped !== undefined ? { resolveSkipped } : {}),
        elapsedMs: elapsedMs(),
      };
    }
    // WhatsApp Web's rejection classes are minified, and puppeteer rebuilds a page exception from the class
    // name alone (`t: t`). Name the rejection here, with the build it came from, from whatever it carries:
    // a name and message, the class and a status, or a bare string.
    const thrown = e as
      { name?: string; message?: string; status?: number; constructor?: { name?: string } } | string | null | undefined;
    const part = (value: string | number | null | undefined): string =>
      value === undefined || value === null ? '' : String(value);
    let summary: string;
    if (thrown instanceof Object) {
      const name = part(thrown.name) || (thrown.constructor === Object ? '' : part(thrown.constructor?.name));
      const reason = part(thrown.message) || (thrown.status === undefined ? '' : `status ${part(thrown.status)}`);
      summary = name && reason ? `${name}: ${reason}` : name || reason;
    } else {
      summary = part(thrown);
    }
    const build = (window as unknown as { Debug?: { VERSION?: unknown } }).Debug?.VERSION;
    throw new Error(`${summary || 'unknown rejection'} (WhatsApp Web ${String(build)})`, {
      cause: e,
    });
  } finally {
    if (abortTimer !== undefined) clearTimeout(abortTimer);
  }
}

/** Whether a rejection from {@link downloadMediaInPage} came from its in-page deadline abort. */
export function isPageMediaDownloadTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Inbound media download timed out after \d+ms/.test(message);
}

/**
 * Download a message's media through {@link downloadMediaInPage}, on the page that delivered it. `requested`: somebody
 * asked for the file.
 */
export async function downloadCappedMedia(
  msg: Message,
  maxBytes: number,
  timeoutMs: number,
  requested: boolean,
): Promise<PageMediaDownload | PageMediaUnavailable | undefined> {
  const { pupPage } = (
    msg as unknown as {
      client: { pupPage: { evaluate: <T, A>(fn: (arg: A) => Promise<T>, arg: A) => Promise<T> } };
    }
  ).client;
  return pupPage.evaluate(downloadMediaInPage, {
    msgId: readWid(msg.id) ?? '',
    maxBytes,
    timeoutMs,
    // One more than the slots of the live messages, for the file somebody asked for beside them.
    maxResolveSteps: inboundMediaConcurrency() + 1,
    ...(requested ? { requested } : {}),
  });
}

/**
 * Whether a MediaInput's string `data` is an http(s) URL (to be fetched through the SSRF-guarded
 * loadRemoteMedia) rather than base64. Case-insensitive, matching the Baileys adapter — a mixed-case
 * scheme like `HTTPS://` must still route through the guarded fetch, not be treated as base64.
 */
export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Fetch remote media for sending, with an SSRF host guard, a byte cap, and a timeout.
 * The guard runs BEFORE any network call, so an internal/reserved URL throws `SsrfBlockedError`
 * and no outbound socket is opened. The byte cap (node-fetch `size`) and `AbortSignal` timeout
 * bound memory use and hang time. `unsafeMime` is left at its default (false) to preserve the
 * existing MIME-detection behavior.
 */
export async function loadRemoteMedia(url: string, sessionProxyUrl: string | undefined): Promise<MessageMedia> {
  // Fetch through the SSRF-guarded path: it validates the host, pins a direct or SOCKS connection to
  // the vetted IP (so a DNS rebind can't redirect it to an internal target between check and connect;
  // an HTTP/HTTPS session proxy resolves the name itself, so nothing is pinned there), caps bytes,
  // and validates every redirect hop. We then build the MessageMedia from the returned bytes — NOT via
  // MessageMedia.fromUrl, whose bundled node-fetch performs its own unpinned DNS re-resolution.
  // `sessionProxyUrl` routes the fetch through this session's egress proxy (#1626); the browser's
  // own requests already ride Chromium's --proxy-server, this one is made by the gateway itself.
  const { data, mimetype } = await loadRemoteMediaBuffer(url, sessionProxyUrl);
  return new MessageMedia(mimetype || 'application/octet-stream', data.toString('base64'), filenameFromUrl(url));
}

/**
 * True when a send error is WhatsApp Web's "recipient needs a LID we don't have" failure, a bare
 * Error its own bundle raises when sending to a `@c.us` for a contact WhatsApp has migrated to
 * `@lid`. Matched on WhatsApp Web's error text — there is no structured code; revisit if WhatsApp
 * Web changes it.
 */
export function isNoLidForUserError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('No LID for user');
}

/**
 * True when a send error is the page's "I could not resolve the quoted id" failure, raised only
 * because {@link WwebjsMessaging.quoteOptions} opts out of `ignoreQuoteErrors` (Injected/Utils.js:
 * 197-198). Matched on the text like {@link isNoLidForUserError} — there is no structured code, and
 * puppeteer prefixes its own `Evaluation failed:`, so this is a substring test rather than equality.
 */
export function isQuoteUnresolvedError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('Could not get the quoted message');
}

/** How many entries beyond the limit the chat history looks back over, for the ones it leaves out. */
const HISTORY_LOOKBACK = 500;

/** ffmpeg's own words when its build takes none of the options passed, or cannot open its output. */
const FFMPEG_OWN_OPTIONS =
  /Unrecognized option|Error splitting the argument list|Unknown encoder|Error opening output file/;
/** ffmpeg's own words when the build lacks the webp muxer. */
const FFMPEG_UNUSABLE_OUTPUT =
  /Unknown output format|Requested output format .+ is not a suitable output format|Output formats? .+ not available/;
/** ffmpeg's message when stripping audio leaves no stream (for example an audio-only container declared as video/*). */
const FFMPEG_NO_OUTPUT_STREAM = /Output file(?:\s+#\d+)? does not contain any stream/;

/**
 * Build a MessageMedia from a MediaInput (URL → fetched, base64/Buffer → wrapped).
 *
 * `trustDeclaredType: false` keeps the fetched response's content-type for a remote URL. Use it
 * wherever the mimetype is an INSTRUCTION rather than a label: whatsapp-web.js decides how to
 * convert a sticker from it, and `Util.formatImageToWebpSticker` returns the media untouched when it
 * already says webp. A caller that declares `image/webp` over bytes that are not webp would then
 * have raw bytes shipped as a sticker. The response describes bytes the caller never saw, so for
 * that one decision it is the better source. The declared filename still wins either way — that is
 * a label, and nothing branches on it.
 */
export async function toMessageMedia(
  media: MediaInput,
  sessionProxyUrl: string | undefined,
  opts?: { trustDeclaredType?: boolean; fallbackType?: string },
): Promise<MessageMedia> {
  const normalizeMediaType = (value?: string): string => (value ?? '').split(';', 1)[0].trim().toLowerCase();
  if (typeof media.data === 'string' && isHttpUrl(media.data)) {
    const fetched = await loadRemoteMedia(media.data, sessionProxyUrl);
    // `loadRemoteMedia` derives both fields from the response (content-type, URL basename) because
    // that is all it has. The caller usually knows better, so let an explicit `mimetype`/`filename`
    // win — matching `resolveMediaBuffer` on the Baileys adapter, which already prefers the caller's.
    // `application/octet-stream` is the DTO's own placeholder, not a statement about the bytes.
    if (opts?.trustDeclaredType !== false && media.mimetype && media.mimetype !== 'application/octet-stream') {
      fetched.mimetype = media.mimetype;
    }
    // Sticker path (trustDeclaredType:false): a specific fetched image/video MIME stays authoritative,
    // but a generic/empty fetched MIME carries no information, and the caller's declared
    // image/* or video/* would otherwise be discarded — whatsapp-web.js then rejects the format
    // before running the sticker conversion. Fall back ONLY in that one shape: remote URL +
    // trustDeclaredType:false + generic fetched type + convertible declared type. Canonicalize the
    // value handed downstream (lowercased, params stripped) so a mixed-case or parameterized type is
    // normalized exactly once. A declared image/webp IS accepted here when the fetched response
    // carries no usable MIME — the caller is asserting what the bytes actually are, so trusting it
    // only in the generic-fetched shape can't bypass the sticker conversion the way globally
    // trusting a declared WebP over a specific fetched type would. Arbitrary application/* is
    // rejected (e.g. the DTO's own octet-stream placeholder, or application/pdf).
    const fetchedType = normalizeMediaType(fetched.mimetype);
    const declaredType = normalizeMediaType(media.mimetype);
    const fetchedTypeIsGeneric =
      !fetchedType || fetchedType === 'application/octet-stream' || fetchedType === 'binary/octet-stream';
    const declaredTypeIsConvertible = declaredType.startsWith('image/') || declaredType.startsWith('video/');
    if (opts?.trustDeclaredType === false && fetchedTypeIsGeneric && declaredTypeIsConvertible) {
      fetched.mimetype = declaredType;
    } else if (opts?.trustDeclaredType === false && fetchedType) {
      fetched.mimetype = fetchedType;
    }
    // An image, video or audio route already says what kind of media it carries. When neither the
    // caller nor the host says more (the placeholder over an empty or generic response, the S3
    // default for an object uploaded without a type), WA Web would classify the bytes from that
    // generic type and deliver a photo as a document, so the route's default type stands in.
    const declaredTypeIsUnknown = !declaredType || declaredType === 'application/octet-stream';
    if (opts?.fallbackType && fetchedTypeIsGeneric && declaredTypeIsUnknown) {
      fetched.mimetype = opts.fallbackType;
    }
    if (media.filename) {
      fetched.filename = media.filename;
    }
    return fetched;
  }
  const data = typeof media.data === 'string' ? media.data : media.data.toString('base64');
  const mimetype =
    opts?.trustDeclaredType === false ? normalizeMediaType(media.mimetype) || media.mimetype : media.mimetype;
  return new MessageMedia(mimetype, data, media.filename);
}

/**
 * The chat a delete or an edit reports for a message, by which its stored row is judged beside the chat the caller
 * named. A message from before the move (see {@link chatOf}) can be stored under either name of its chat, so this is
 * the name the caller did not use.
 */
const reportedChat = (message: Message, chatId: string): string => {
  const chat = readWid(message.id.remote);
  if (chat && toNeutralJid(chat) !== toNeutralJid(chatId)) return chat;
  const { from, to } = endsOf(message);
  return message.fromMe ? to : from;
};

/**
 * Whether a message asked for in `chatId` can have gone by `messageId` before WhatsApp moved its chat to the lid, as a
 * row stored then still does: only the chats of persons moved, and the id names the phone number.
 */
const canBeEarlierId = (messageId: string, chatId: string): boolean =>
  chatKind(chatId) === 'individual' && parseWaId(SERIALIZED_MESSAGE_ID.exec(messageId)?.[2] ?? '').kind === 'user';

/**
 * Build the `MessageResult` for a send from whatever whatsapp-web.js hands back.
 *
 * `client.sendMessage()` can RESOLVE with `undefined` instead of throwing, and it collapses two
 * opposite outcomes into that one value (the end of `Client.sendMessage`): the chat could not be resolved so nothing
 * was sent (`if (!chat) return null` in `Client.sendMessage`), or the message went out and only its id could
 * not be read back (`Msg.get` miss, `WWebJS.sendMessage` in `Injected/Utils.js`). Nothing here can tell those apart, so an
 * absent message is reported as a failed send: a false negative is visible and retryable, while
 * claiming delivery for a message that never left is not recoverable. wwebjs's own typings hide the
 * case entirely — `index.d.ts` declares `Promise<Message>`, so `strict` never flagged these reads.
 *
 * A `Message` instance is different: wwebjs only builds one from a real message model, so its presence
 * proves the send happened. An id it cannot read there means "sent, id unknown" and carries the empty
 * sentinel `forwardMessage` already returns — which `saveOutgoingMessage` stores as NULL rather than a
 * fabricated id that a later ack could mis-match.
 */
export function toMessageResult(msg: Message | undefined): MessageResult {
  if (!msg) {
    throw new Error(
      'the engine returned no message for this send, so it may not have been delivered — check the chat before retrying',
    );
  }
  const id = msg.id as unknown as SerializedWid | undefined;
  return { id: readWid(id) ?? '', timestamp: msg.timestamp };
}

/**
 * The mentions as WhatsApp Web's strict id parser takes them: one neutral id per entry. The send DTOs accept an
 * individual id in any spelling (padding, upper case, the `s.whatsapp.net` dialect, a `:device` suffix) and hand it
 * on as typed, and a `message:sending` plugin may rewrite the list after validation. The Baileys adapter folds them
 * at its boundary and so does this one. A lid stays a lid. Only strings inside a list are folded: anything else a
 * plugin returns, an entry that is not a string or a list that is not an array, reaches the library as it would have,
 * rather than becoming a TypeError here.
 */
function neutralMentions(mentions: string[]): string[] {
  if (!Array.isArray(mentions)) return mentions;
  return mentions.map(mention => (typeof mention === 'string' ? toParticipantWid(mention) : mention));
}

/**
 * whatsapp-web.js drops some sends to a channel or a status/broadcast list before it touches the page
 * (`Client.js` sendMessage returns null): a reply, a location or a contact card to any of them, and a
 * poll or a sticker to a status or broadcast list. `toMessageResult` can only read that null as a send
 * that may have gone out, a 500 the send breaker counts, so refuse it up front with a 501. The
 * recipient tests are the library's own, so the two cannot drift. A plain 501, not
 * EngineNotSupportedError: the send methods are supported, and that class marks a whole method
 * unavailable in the capability matrix.
 */
function ensureSendable(chatId: string, shape: 'reply' | 'location' | 'contact card' | 'poll' | 'sticker'): void {
  const channel = /@\w*newsletter\b/.test(chatId);
  if (/@\w*broadcast\b/.test(chatId) || (channel && shape !== 'poll' && shape !== 'sticker')) {
    const to = channel ? 'a channel' : 'a status or broadcast list';
    throw markNothingSent(
      new NotImplementedException(`whatsapp-web.js cannot send a ${shape} to ${to}; nothing was sent.`),
    );
  }
}

/**
 * The answer for a channel post WhatsApp refused, whose code the library throws in this text once it carries
 * scripts/patch-wwebjs-status.js, or undefined for any other failure. The post was turned away, so nothing was sent.
 * The 403 is not an EngineRefusedError, which the send breaker counts: a channel this account may not post to, or one
 * that is gone, says nothing of the account's standing. A rate limit does, and keeps the class the breaker reads.
 */
function refusedChannelPost(err: unknown, channelId: string): Error | undefined {
  const code = /channel post refused: (\S+)/.exec(String(err))?.[1];
  if (!code) return undefined;
  if (!isRetryableStatus(Number(code))) {
    return markNothingSent(new ForbiddenException(`WhatsApp refused the post to channel ${channelId} (${code})`));
  }
  const detail = `WhatsApp answered ${code} to the post to channel ${channelId} and published nothing. Retry after a pause.`;
  return code === '429' ? new EngineThrottledError(detail) : new EngineNotSentError(detail);
}

/**
 * What a send answers 409 when WhatsApp Web reloaded its page after a first attempt had run. The attempt may have
 * left the page, so unlike the reload refusal of a request that sent nothing, it does not say to send it again.
 */
export const PAGE_RELOADED_DURING_SEND_MESSAGE =
  'WhatsApp Web reloaded its page while the message was being sent, and it may or may not have been sent. ' +
  'Check the chat before sending it again.';

/** The same answer when the session left `ready` after that attempt: a disconnect, a stop or a logout. */
export const SESSION_LOST_DURING_SEND_MESSAGE =
  'The session was disconnected or stopped while the message was being sent, and it may or may not have been sent. ' +
  'Check the chat before sending it again.';

/**
 * A not-ready refusal as a send answers it once an attempt has run. The refusal of a request that sent nothing says
 * only that the session is not connected, and the reload one carries a `code` and `retryAfterSeconds` that tell a
 * client to ask again, so here either becomes a plain not-ready 409 that says the message may have been sent. Any
 * other error is returned as it is.
 */
function afterAttempt<T>(error: T): T | EngineNotReadyError {
  if (error instanceof EnginePageReloadingError) return new EngineNotReadyError(PAGE_RELOADED_DURING_SEND_MESSAGE);
  return error instanceof EngineNotReadyError ? new EngineNotReadyError(SESSION_LOST_DURING_SEND_MESSAGE) : error;
}

/**
 * Throw `answer` as the plain not-ready 409 of an attempt that a page reload cut short, and return for any other
 * failure. The attempt may have left the page, so the answer says the outcome is unknown instead of telling the
 * client to ask again (markOutcomeUnknown: a keyed send keeps its `Idempotency-Key`, a paced one its admission), and
 * as a 4xx it does not feed the send breaker, which a reload says nothing about. `since` is {@link navigationsSeen}
 * where the attempt started. A failure counts as the reload as `rethrowIfNavigation` (./wwebjs-host) reads it: the
 * navigation text, or any other failure of a call a navigation was stamped during, but not a dead page, an error this
 * application built or a failure captured inside the page.
 */
export function throwIfCutByReload(host: WwebjsEngineHost, error: unknown, since: number, answer: string): void {
  if (isNavigationError(error, navigationsSeen(host) > since) && !host.isPageTransportError(error)) {
    throw markOutcomeUnknown(new EngineNotReadyError(answer));
  }
}

/** What `Message.forward` runs in the page, which defines it once the screen that picks the chats to forward to loads. */
const FORWARD_ACTION: BundledFunction = {
  module: 'WAWebChatForwardMessage',
  fn: 'forwardMessages',
  loadable: 'WAWebForwardMessageFlowLoadable',
  bundle: 'forward message',
};

/**
 * Messaging operations extracted from WhatsAppWebJsAdapter: the send paths (with the @c.us -> @lid
 * resolution cache), reactions, history, delete and edit. The adapter keeps the public methods as
 * thin forwarders and injects the shared host surface (./wwebjs-host) via closures, so the delegate
 * never touches lifecycle state directly.
 */
export class WwebjsMessaging {
  constructor(private readonly host: WwebjsEngineHost) {}

  /** Post-ensureReady client handle; see {@link requireClient} for a teardown that lands in between. */
  private client(): Client {
    return requireClient(this.host);
  }

  /**
   * The readiness check of a send before anything was handed to the page: its 409 proves nothing was sent, so a
   * keyed send frees its `Idempotency-Key`. Not for a check after a send attempt, which may have left the page.
   */
  private ensureReadyToSend(): void {
    try {
      this.host.ensureReady();
    } catch (error) {
      throw markNothingSent(error);
    }
  }

  /**
   * The readiness check after a send attempt has run: its 409 does not prove the first attempt stayed off the wire,
   * so it carries markOutcomeUnknown, and a paced send keeps its admission as a keyed send keeps its `Idempotency-Key`.
   * A page that is reloading answers what {@link afterAttempt} makes of its refusal.
   */
  private ensureReadyAfterAttempt(): void {
    try {
      this.host.ensureReady();
    } catch (error) {
      throw markOutcomeUnknown(afterAttempt(error));
    }
  }

  /** The reads of this delegate: {@link withPageWrite} says what a dead page and an expired timeout answer. */
  private withPage<T>(context: string, op: () => Promise<T>): Promise<T> {
    return withPageWrite(this.host, context, op);
  }

  /**
   * A read that runs before a reply or forward has sent anything. When the page died under it, or the
   * session went away meanwhile, nothing was sent: report the death, then answer the not-ready 409 a
   * send gets everywhere else, not the plain page error the send breaker counts. Any other failure
   * rethrows unchanged. Not for the send itself, whose failure leaves the outcome unknown.
   */
  private async readBeforeSend<T>(context: string, read: () => Promise<T>): Promise<T> {
    const since = navigationsSeen(this.host);
    try {
      return await read();
    } catch (error) {
      this.host.reportIfPageTransportError(error, context);
      this.ensureReadyToSend();
      // A reload that cut the read short, by what the failure says or by a navigation stamped while it ran, is the
      // retryable 409 every other call gets for it, and nothing was sent.
      if (isNavigationError(error, navigationsSeen(this.host) > since) && !this.host.isPageTransportError(error))
        throw markNothingSent(new EnginePageReloadingError());
      if (isProtocolTimeout(error))
        throw new EngineNotSentError(`WhatsApp Web did not answer the ${context} read in time`);
      throw markNothingSent(error);
    }
  }

  // Cache of resolved individual recipients: `<phone>@c.us` -> the id `sendMessage` accepts (a
  // `<lid>@lid` for a migrated contact, or the confirmed `@c.us` for a non-migrated one), together
  // with when it was resolved. `getNumberId` is a rate-limited WhatsApp Web existence probe that
  // also throws intermittently, so caching confirmed resolutions for RESOLVED_SEND_IDS_TTL_MS keeps
  // ordinary sends from re-probing on each message (#580) while still re-checking recycled numbers.
  // A mid-window migration also self-heals via the retry in `sendResolved`.
  // LRU-bounded at RESOLVED_SEND_IDS_MAX entries so a long-lived session addressing fresh numbers
  // cannot grow memory without bound; evicting an entry also drops it from `unreportedLids`.
  private readonly resolvedSendIds = new Map<string, { id: string; resolvedAt: number }>();
  // The `<phone>@c.us` keys of the cache above whose `@lid` the mapping store has not taken (its write failed):
  // the next send reports the pair again, so a failed write costs one more write, not a fresh probe.
  private readonly unreportedLids = new Set<string>();

  /**
   * Resolve an individual (`@c.us`) recipient to the id whatsapp-web.js will accept. WhatsApp has
   * migrated some contacts to privacy-id addressing, for which `sendMessage` throws `No LID for user`
   * on the phone WID but accepts the `@lid` that `getNumberId` returns (#573). Any server-confirmed
   * resolution (a distinct `@lid` OR a confirmed non-migrated `@c.us`) is cached for
   * RESOLVED_SEND_IDS_TTL_MS so ordinary sends avoid rate-limited round-trips (#580) without pinning
   * recycled numbers for the lifetime of a connection; a `null`/thrown lookup is NOT cached so an
   * unregistered or transiently-flaky contact keeps being retried. Groups/channels and already-`@lid`
   * targets are returned unchanged, and any resolution failure falls back to the previously cached
   * id (if expired) or the original id so a send is never blocked on it.
   */
  async resolveSendId(chatId: string): Promise<string> {
    return (await this.lookupSendId(chatId)).id;
  }

  /**
   * {@link resolveSendId} together with whether the lookup answered. A `getNumberId` that threw says nothing
   * about the recipient: the id is then the expired cached id (if one existed) or the unresolved one, and
   * `failure` is what the lookup threw.
   */
  private async lookupSendId(recipient: string): Promise<{ id: string; answered: boolean; failure?: unknown }> {
    // Every spelling of a phone id (the `s.whatsapp.net` dialect, upper case, a `:device` suffix) names one recipient,
    // resolved and cached in its neutral `<phone>@c.us` form, as the Baileys engine classifies its sends.
    if (parseWaId(recipient).kind !== 'user') {
      return { id: recipient, answered: true };
    }
    const chatId = toNeutralJid(recipient);
    const cached = this.resolvedSendIds.get(chatId);
    if (cached) {
      const age = Date.now() - cached.resolvedAt;
      if (age >= 0 && age < RESOLVED_SEND_IDS_TTL_MS) {
        // Touch recency so active recipients stay in the cache without extending the resolution TTL.
        this.resolvedSendIds.delete(chatId);
        this.resolvedSendIds.set(chatId, cached);
        if (this.unreportedLids.delete(chatId)) void this.reportLid(chatId, cached.id);
        return { id: cached.id, answered: true };
      }
    }
    try {
      const wid = await this.host.getNumberId(chatId);
      if (wid) {
        this.rememberResolvedSendId(chatId, wid);
        if (wid.endsWith('@lid')) void this.reportLid(chatId, wid);
        return { id: wid, answered: true };
      }
      if (cached && this.resolvedSendIds.get(chatId) === cached) {
        this.resolvedSendIds.delete(chatId);
        this.unreportedLids.delete(chatId);
      }
      return { id: chatId, answered: true };
    } catch (failure) {
      return { id: cached ? cached.id : chatId, answered: false, failure };
    }
  }

  /**
   * `result`, naming the id the send was handed (`handedTo`, see sendResolved) when it is not the one the caller
   * wrote, as the chat the message went to (`engineChatId`) and the one its row is filed under (`resolvedChatId`):
   * the number WhatsApp holds the recipient under when it holds it under other digits, or the contact's `@lid`
   * when the lookup answered only that. WhatsApp did not pair the digits written with the lid, and once another
   * source reports the phone it holds for it, a row under them would be in no thread of the contact. Read from the
   * send itself, not from the lookup memory, which another send to the same number may have changed since.
   */
  private resolvedResult(chatId: string, handedTo: string | undefined, result: MessageResult): MessageResult {
    if (!handedTo) return result;
    const engineChatId = toNeutralJid(handedTo);
    return engineChatId === toNeutralJid(chatId) ? result : { ...result, resolvedChatId: engineChatId, engineChatId };
  }

  private rememberResolvedSendId(chatId: string, wid: string): void {
    this.resolvedSendIds.delete(chatId);
    this.resolvedSendIds.set(chatId, { id: wid, resolvedAt: Date.now() });
    this.unreportedLids.delete(chatId);
    while (this.resolvedSendIds.size > RESOLVED_SEND_IDS_MAX) {
      const oldest = this.resolvedSendIds.keys().next().value;
      if (oldest === undefined) break;
      this.resolvedSendIds.delete(oldest);
      this.unreportedLids.delete(oldest);
    }
  }

  /**
   * The answer to a `No LID for user` send whose re-resolution did not answer. The gateway learned nothing
   * about the recipient, so it is not reported unreachable: a reload that cut the lookup short is the
   * not-ready 409 of a send after an attempt ({@link afterAttempt}), and anything else is what it was,
   * WhatsApp Web refusing the send in the page. That is an engine error with an unproven outcome (500), so
   * a keyed send keeps its key taken, but one the send breaker does not count: it says nothing about the
   * account.
   */
  private unansweredLookup(chatId: string, sendError: Error, failure: unknown): Error {
    if (failure instanceof EngineNotReadyError) return markOutcomeUnknown(afterAttempt(failure));
    this.host.logger.warn('Could not re-resolve a recipient after "No LID for user": the lookup did not answer', {
      sessionId: this.host.config.sessionId,
      chatId,
      error: failure instanceof Error ? failure.message : String(failure),
    });
    return new RecipientLookupUnansweredError(
      { name: sendError.name || 'Error', message: sendError.message },
      sendError,
    );
  }

  /**
   * Persist a learned phone -> lid so the message read-path (resolveJidCandidates) can bridge this contact's
   * `@c.us` and `@lid` rows on a pure whatsapp-web.js deployment (#583 R3). Never rejects, and a send does not
   * wait for it: resolution (and the send) must never block/fail on the write. A write the store reports failed
   * (it resolves false, or rejects) is marked for the next send, unless a newer resolution has replaced this one
   * meanwhile.
   *
   * WhatsApp said these digits reach the lid, not that they are the phone it holds for it: a lid already reported
   * with other digits (the number as WhatsApp holds it, by another source) keeps them, so a send to another
   * spelling does not take the lid's chat away from a key scoped to that number.
   */
  private async reportLid(chatId: string, wid: string): Promise<void> {
    const store = this.host.config.lidMappingStore;
    if (!store) return;
    const failed = (): void => {
      if (this.resolvedSendIds.get(chatId)?.id === wid) this.unreportedLids.add(chatId);
    };
    const phone = userPart(chatId);
    await Promise.resolve(store.findPhoneForLid?.(wid))
      .then(reported =>
        reported && reported !== phone ? true : store.remember(userPart(wid), phone, this.host.config.sessionId),
      )
      .then(stored => {
        if (stored === false) failed();
      }, failed);
  }

  /**
   * The send options that attach a quote, or nothing at all when the caller asked for none.
   *
   * `ignoreQuoteErrors` defaults to TRUE in the library (documented and applied in
   * `Client.sendMessage`): with it left alone an id whatsapp-web.js cannot resolve sends the message ANYWAY,
   * unquoted, and reports success. A caller who asked for a reply and received a loose message has
   * no signal that anything went wrong, so this opts out and lets the failure surface.
   *
   * A second, narrower drop is NOT covered by that flag: if the message resolves but `canReplyMsg`
   * is false, `quotedMsgOptions` stays empty and the send proceeds unquoted (Injected/Utils.js:
   * 187-195). That one is upstream behaviour we cannot switch off from here.
   */
  private quoteOptions(quotedMessageId?: string): { quotedMessageId?: string; ignoreQuoteErrors?: boolean } {
    return quotedMessageId ? { quotedMessageId, ignoreQuoteErrors: false } : {};
  }

  /**
   * A send that can quote a message. When the page does not know the quoted id, it is made once more with the id the
   * message goes by now ({@link currentIdOf}). The page refuses a quote before it sends, so nothing goes out twice, and
   * when no such message is found that refusal is the answer, whatever became of the page during the lookup. What a
   * page that reloaded under the send says of a quote is no refusal: it holds no messages yet, and the send may be out
   * (see throwIfCutByReload).
   *
   * The refusal is a bare page error, answered as {@link MessageNotFoundError}: the 404 of the Baileys adapter and of
   * `docs/06` for the same request, and, as a 4xx, no failure for the send breaker, which a caller repeating a stale id
   * would trip otherwise.
   */
  private async sendQuoting(...[to, content, options]: Parameters<Client['sendMessage']>): Promise<Message> {
    const quoted = options?.quotedMessageId;
    if (!quoted) return this.client().sendMessage(to, content, options);
    const send = async (quotedMessageId: string): Promise<Message> => {
      const since = navigationsSeen(this.host);
      try {
        return await this.client().sendMessage(to, content, { ...options, quotedMessageId });
      } catch (error) {
        if (!isQuoteUnresolvedError(error) || navigationsSeen(this.host) > since) throw error;
        throw markNothingSent(new MessageNotFoundError(quoted));
      }
    };
    try {
      return await send(quoted);
    } catch (error) {
      const currentId = error instanceof MessageNotFoundError ? await this.currentIdOf(quoted, to) : undefined;
      if (!currentId) throw error;
      // The session can have stopped under the lookup, before anything was sent.
      this.ensureReadyToSend();
      return send(currentId);
    }
  }

  /**
   * The id a quoted message goes by now, as {@link findByEitherId} finds it: a row stored before WhatsApp moved the
   * chat to the lid names the phone number. A send can quote a message of another chat, so after the chat sent to it is
   * looked for in the one its id names. A lookup that fails finds none.
   */
  private async currentIdOf(quoted: string, to: string): Promise<string | undefined> {
    const named = SERIALIZED_MESSAGE_ID.exec(quoted)?.[2] ?? '';
    if (!canBeEarlierId(quoted, named)) return undefined;
    for (const chatId of new Set([to, named])) {
      try {
        const { message } = await this.findByEitherId(chatId, quoted, 'sendMessage');
        if (message) return readWid(message.id);
      } catch (error) {
        // As for the read before a forward: a page that reads gone ends the session, not the words of a live one.
        await this.host.reportOnceGone?.(error, 'sendMessage');
        this.host.logger.warn('Could not look for a quoted message by the id it goes by now', {
          sessionId: this.host.config.sessionId,
          error: String(error),
        });
      }
    }
    return undefined;
  }

  /**
   * Resolve `chatId` and run `send` against the resolved id. If the send fails with `No LID for user`
   * — the signature of a contact whose cached/resolved id is stale (typically a `@c.us` for a contact
   * that has since migrated to `@lid`) — drop the mapping, re-resolve once, and retry only if the
   * fresh id differs, so a genuinely unreachable recipient surfaces its error instead of looping.
   *
   * When re-resolution cannot help, the recipient is unreachable rather than stale, and the raw
   * `No LID for user` is replaced with {@link RecipientUnreachableError} (400). The bare page-side
   * Error carries no status and no recipient, so letting it through produced an opaque 500 for what
   * is really a caller-visible fact the gateway already established: `getNumberId` returned null.
   * A re-resolution that threw established nothing, so it gets no such verdict and no retry: see
   * {@link unansweredLookup}.
   *
   * The answers given once the first attempt failed with `No LID for user` (a not-ready 409, the unreachable
   * recipient, a quote the retry cannot resolve) carry markOutcomeUnknown: the page can throw after the message is
   * on the wire, so none of them proves the message stayed off it. An answer given before that attempt still
   * carries markNothingSent. An attempt that a page reload cut short, the first or the retry, answers
   * {@link PAGE_RELOADED_DURING_SEND_MESSAGE} the same way (see {@link throwIfCutByReload}).
   */
  private async sendResolved<T>(
    chatId: string,
    send: (to: string) => Promise<T>,
    quotedMessageId?: string,
    handed?: { to?: string },
  ): Promise<T> {
    if (quotedMessageId) ensureSendable(chatId, 'reply');
    // WhatsApp Web builds no id from such digits and throws inside the page, so nothing is sent.
    if (parseWaId(chatId).kind === 'user' && !canBePhoneNumber(phoneDigits(chatId))) {
      throw markNothingSent(
        new RecipientUnreachableError(
          chatId,
          `${chatId} names no WhatsApp account: write the number starting with its country code`,
        ),
      );
    }
    const to = await this.resolveSendId(chatId);
    // The lookup is an await a teardown can land in, and resolveSendId answers a failed lookup with the
    // unresolved id. The reply and forward legs send through the Message's own client, which the host's
    // readiness check on getClient never sees, so a send must not leave for a closing page from here.
    this.ensureReadyToSend();
    const since = navigationsSeen(this.host);
    if (handed) handed.to = to;
    try {
      return await send(to);
    } catch (err) {
      // An answer already (see sendQuoting), read before the checks below: its text names an id as the caller wrote it.
      if (provesNothingSent(err)) throw err;
      // A transport-level failure means the page/browser is gone — report it as a death signal.
      // No-op for ordinary send errors; the retry/throw behavior below is unchanged.
      this.host.reportIfPageTransportError(err, 'sendMessage');
      // A reload that cut the attempt comes first: the page it opened holds neither the quoted message nor the id
      // mapping, so what failed on it is not the quote or the stale id it reads as, and the message may be out.
      throwIfCutByReload(this.host, err, since, PAGE_RELOADED_DURING_SEND_MESSAGE);
      if (parseWaId(chatId).kind !== 'user' || !isNoLidForUserError(err)) {
        throw refusedChannelPost(err, chatId) ?? toCapturedPageError(err);
      }
      this.resolvedSendIds.delete(toNeutralJid(chatId));
      this.unreportedLids.delete(toNeutralJid(chatId));
      const lookup = await this.lookupSendId(chatId);
      const fresh = lookup.id;
      // Same gap as above, and before the comparison: a lookup that failed because the session went away
      // answers the unresolved id, which would read as an unreachable recipient.
      this.ensureReadyAfterAttempt();
      if (!lookup.answered) {
        throw this.unansweredLookup(chatId, err as Error, lookup.failure);
      }
      if (fresh === to) {
        throw markOutcomeUnknown(new RecipientUnreachableError(chatId));
      }
      // The first send threw, but wwjs can throw after the message is already on the wire — so this
      // retry may produce a duplicate. Log it: without this the second copy is invisible.
      this.host.logger.warn('Send retried against a re-resolved id after "No LID for user"; may duplicate', {
        chatId,
        staleId: to,
        freshId: fresh,
      });
      const retrySince = navigationsSeen(this.host);
      if (handed) handed.to = fresh;
      try {
        return await send(fresh);
      } catch (retryErr) {
        // That the retry sent nothing says nothing of the first attempt, which may have left the page.
        if (provesNothingSent(retryErr)) throw markOutcomeUnknown(afterAttempt(retryErr));
        // The page can die during the retry as well; report it exactly as the first attempt does.
        this.host.reportIfPageTransportError(retryErr, 'sendMessage');
        throwIfCutByReload(this.host, retryErr, retrySince, PAGE_RELOADED_DURING_SEND_MESSAGE);
        // The re-resolved id is no better than the stale one — same unreachable recipient, and the
        // raw error would 500 exactly as the first one did.
        if (isNoLidForUserError(retryErr)) {
          throw markOutcomeUnknown(new RecipientUnreachableError(chatId));
        }
        throw toCapturedPageError(retryErr);
      }
    }
  }

  async sendTextMessage(
    chatId: string,
    text: string,
    mentions?: string[],
    options?: { linkPreview?: boolean; customPreview?: CustomLinkPreview } & Quotable,
  ): Promise<MessageResult> {
    this.ensureReadyToSend();
    // wwebjs takes the neutral `<phone>@c.us` / `<lid>@lid` WIDs as mentionedJidList, so each mention is folded to
    // that form (neutralMentions). Omit the options object entirely when none are given to keep today's send behavior.
    //
    // Only an explicit `false` is forwarded. whatsapp-web.js reads the flag as
    // `linkPreview === false ? undefined : true` (in Client.sendMessage), so passing `true` is identical to
    // passing nothing — sending it anyway would add an options object to every plain send for no
    // change in behaviour.
    // whatsapp-web.js takes a BOOLEAN only (index.d.ts) — there is no way to hand it title,
    // description or a thumbnail. Silently dropping the caller's preview would send a message that
    // looks nothing like what they asked for, so it refuses instead.
    if (options?.customPreview) {
      throw markNothingSent(new EngineNotSupportedError('sendTextMessage(customPreview)'));
    }
    const sendOptions: {
      mentions?: string[];
      linkPreview?: boolean;
      quotedMessageId?: string;
      ignoreQuoteErrors?: boolean;
    } = this.quoteOptions(options?.quotedMessageId);
    if (mentions?.length) sendOptions.mentions = neutralMentions(mentions);
    if (options?.linkPreview === false) sendOptions.linkPreview = false;

    const handed: { to?: string } = {};
    const msg = await this.sendResolved(
      chatId,
      to =>
        Object.keys(sendOptions).length ? this.sendQuoting(to, text, sendOptions) : this.client().sendMessage(to, text),
      options?.quotedMessageId,
      handed,
    );
    return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
  }

  async sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media, undefined, 'image/jpeg');
  }

  async sendVideoMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media, undefined, 'video/mp4');
  }

  async sendAudioMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMediaMessage(chatId, media, media.ptt ? { sendAudioAsVoice: true } : undefined, 'audio/mpeg');
  }

  /**
   * Without `sendMediaAsDocument` whatsapp-web.js lets WA Web classify the attachment from its declared
   * mimetype (`Injected/Utils.js` `processMediaData` -> `prepRawMedia`), so an `image/*`, `video/*` or
   * `audio/*` payload posted here reached the recipient as a photo/video/audio bubble — re-encoded and
   * stripped of its filename — instead of a document (#989). Baileys has always forced it via the
   * explicit `document:` content key, so the two engines disagreed on the same request.
   *
   * The flag is withheld for `status@broadcast` and broadcast lists: whatsapp-web.js refuses every
   * `@broadcast` recipient outright once it is set (`Client.js` returns `null`, which `toMessageResult`
   * surfaces as a failed send), so setting it there would turn a working send into an error rather than
   * improve it. Those recipients keep the classification they have today.
   */
  async sendDocumentMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    const kind = chatKind(chatId);
    const asDocument = kind !== 'status' && kind !== 'broadcast';
    return this.sendMediaMessage(chatId, media, asDocument ? { sendMediaAsDocument: true } : undefined);
  }

  private async sendMediaMessage(
    chatId: string,
    media: MediaInput,
    extraOptions?: { sendAudioAsVoice?: boolean; sendMediaAsDocument?: boolean },
    fallbackType?: string,
  ): Promise<MessageResult> {
    this.ensureReadyToSend();
    this.host.ensureNotChannelRecipient(chatId);

    // Build the media once (a remote URL is fetched here); sendResolved may retry the send itself.
    const messageMedia = await toMessageMedia(media, this.host.config.proxy?.url, { fallbackType });
    // A nameless document reaches WA Web as `new File([blob], undefined)` and is labelled literally
    // "undefined". Only documents render a filename, so default just this path — as Baileys does.
    if (extraOptions?.sendMediaAsDocument && !messageMedia.filename) {
      messageMedia.filename = 'file';
    }
    const handed: { to?: string } = {};
    const msg = await this.sendResolved(
      chatId,
      to =>
        this.sendQuoting(to, messageMedia, {
          caption: media.caption,
          ...(media.mentions?.length ? { mentions: neutralMentions(media.mentions) } : {}),
          // sendAudioAsVoice only for audio, sendMediaAsDocument only for documents;
          // {...undefined} contributes no keys.
          ...extraOptions,
          ...this.quoteOptions(media.quotedMessageId),
        }),
      media.quotedMessageId,
      handed,
    ).catch((error: unknown) => {
      noteVideoLoadTimeout(this.host, error, messageMedia.mimetype);
      throw error;
    });

    return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
  }

  async sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult> {
    this.ensureReadyToSend();
    ensureSendable(chatId, 'location');
    // Import Location class dynamically from whatsapp-web.js
    const module = await import('whatsapp-web.js');
    const Location = module.Location || module.default?.Location;

    const loc = new Location(location.latitude, location.longitude, {
      name: location.description || '',
      address: location.address || '',
    });
    const handed: { to?: string } = {};
    const msg = await this.sendResolved(
      chatId,
      to => this.sendQuoting(to, loc, this.quoteOptions(location.quotedMessageId)),
      location.quotedMessageId,
      handed,
    );
    return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
  }

  async sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult> {
    this.ensureReadyToSend();
    ensureSendable(chatId, 'contact card');
    // Shared builder sanitizes name/number (strips CR/LF, digits-only waid) so a crafted contact
    // can't inject extra vCard fields — the previous inline build interpolated raw values.
    const vcard = buildVCard(contact);

    const handed: { to?: string } = {};
    const msg = await this.sendResolved(
      chatId,
      to =>
        this.sendQuoting(to, vcard, {
          parseVCards: true,
          ...this.quoteOptions(contact.quotedMessageId),
        }),
      contact.quotedMessageId,
      handed,
    );
    return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
  }

  async sendStickerMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    this.ensureReadyToSend();
    // Sticker has its own send path (sendMediaAsSticker), not the sendMediaMessage funnel, but it
    // hits the same channel crash: for a channel wwjs drops the sticker form and runs processMediaData
    // with sendToChannel, which still ends at msg.avParams() (in `WWebJS.sendMessage`). Guard it too (#673).
    this.host.ensureNotChannelRecipient(chatId);
    ensureSendable(chatId, 'sticker');
    // Keep the fetched content-type for a remote URL: here the mimetype selects the conversion, and
    // whatsapp-web.js returns the media unconverted once it reads as webp (Util.formatImageToWebpSticker).
    let messageMedia = await toMessageMedia(media, this.host.config.proxy?.url, { trustDeclaredType: false });
    // whatsapp-web.js converts only a type it reads as an image or a video, and throws a bare 'Invalid media format'
    // for anything else before the page send (Util.formatToWebpSticker): a 500 the send breaker counted. Same test as
    // the library's, refused as the 400 Baileys gives.
    const rawType = messageMedia.mimetype ?? '';
    const mediaType = rawType.split(';', 1)[0].trim().toLowerCase();
    if (!mediaType.startsWith('image/') && !mediaType.startsWith('video/')) {
      throw markNothingSent(
        new BadRequestException(
          `A sticker must be an image or a video whatsapp-web.js can convert. Received '${rawType}'.`,
        ),
      );
    }

    // Convert video stickers through our bounded ffmpeg runner before handing them to whatsapp-web.js
    // as image/webp so the library never invokes its unbounded fluent-ffmpeg helper.
    if (mediaType.startsWith('video/')) {
      messageMedia = await this.convertVideoSticker(messageMedia);
    }

    const handed: { to?: string } = {};
    const msg = await this.sendResolved(
      chatId,
      to =>
        this.sendQuoting(to, messageMedia, {
          sendMediaAsSticker: true,
          ...this.quoteOptions(media.quotedMessageId),
          // Same options bag every other media send uses, so the library tags a sticker exactly as it
          // tags an image. Omitted when empty to leave an untagged sticker call unchanged.
          ...(media.mentions?.length ? { mentions: neutralMentions(media.mentions) } : {}),
        }),
      media.quotedMessageId,
      handed,
    );
    return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
  }

  private async convertVideoSticker(media: MessageMedia): Promise<MessageMedia> {
    const base64Data = media.data.replace(/^data:[^,]*;base64,/i, '');
    try {
      return await runWithVideoStickerLimiter(async () => {
        const input = Buffer.from(base64Data, 'base64');
        if (input.length === 0) {
          throw markNothingSent(new BadRequestException('The video sticker payload did not decode to any bytes.'));
        }
        const webp = await convertVideoToWebpSticker(input);
        return new MessageMedia('image/webp', webp.toString('base64'), media.filename);
      });
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw markNothingSent(this.classifyBoundedVideoStickerError(error));
    }
  }

  private classifyBoundedVideoStickerError(error: unknown): Error {
    if (error instanceof Error && error.message === 'ConcurrencyLimiter queue full') {
      return new EngineNotSentError('Video sticker conversion is busy, so nothing was sent. Retry shortly.');
    }
    if (
      error instanceof Error &&
      (error.message === 'ConcurrencyLimiter closed' || error.message === 'Media conversion aborted during shutdown')
    ) {
      return new EngineNotSentError('Video sticker conversion is shutting down, so nothing was sent. Retry shortly.');
    }
    if (error instanceof FfmpegSpawnError) {
      this.host.logger.warn('ffmpeg could not convert a video sticker on this host', {
        sessionId: this.host.config.sessionId,
        reason: error.message.slice(0, 500),
      });
      return new EngineNotSentError(
        'The ffmpeg of this host could not convert the video to a sticker, so nothing was sent. The reason is in the ' +
          'gateway log; a video sticker needs a working ffmpeg on the host.',
      );
    }
    if (error instanceof FfmpegConversionError) {
      const detail = error.detail;
      const reason = detail ? `${error.message}: ${detail}` : error.message;
      const hostFault =
        error.message === 'ffmpeg exited with code null' ||
        (!FFMPEG_NO_OUTPUT_STREAM.test(detail) &&
          (FFMPEG_OWN_OPTIONS.test(detail) || FFMPEG_UNUSABLE_OUTPUT.test(detail)));
      if (hostFault) {
        this.host.logger.warn('ffmpeg could not convert a video sticker on this host', {
          sessionId: this.host.config.sessionId,
          reason: reason.slice(0, 500),
        });
        return new EngineNotSentError(
          'The ffmpeg of this host could not convert the video to a sticker, so nothing was sent. The reason is in the ' +
            'gateway log; a video sticker needs a working ffmpeg on the host.',
        );
      }
      return new BadRequestException(`The video could not be converted to a sticker: ${reason.slice(0, 300)}`);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  async sendPollMessage(chatId: string, poll: PollInput): Promise<MessageResult> {
    this.ensureReadyToSend();
    ensureSendable(chatId, 'poll');
    // Import Poll dynamically like Location; the .default fallback covers builds where the
    // classes land on module.default (a plain `module.Poll` would be undefined there and
    // `new Poll` fails with "not a constructor").
    const module = await import('whatsapp-web.js');
    const Poll = module.Poll || module.default?.Poll;

    // wwebjs's typings mark `messageSecret` as required, but at runtime it is optional (it is
    // only used as a custom poll id), so cast to the constructor's options type to pass just
    // allowMultipleAnswers.
    type PollSendOptions = ConstructorParameters<typeof Poll>[2];
    const pollOptions = { allowMultipleAnswers: poll.allowMultipleAnswers === true } as PollSendOptions;
    const handed: { to?: string } = {};
    const msg = await this.sendResolved(
      chatId,
      to =>
        this.sendQuoting(to, new Poll(poll.name, poll.options, pollOptions), this.quoteOptions(poll.quotedMessageId)),
      poll.quotedMessageId,
      handed,
    );
    return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
  }

  async replyToMessage(chatId: string, quotedMsgId: string, text: string, mentions?: string[]): Promise<MessageResult> {
    this.ensureReadyToSend();
    ensureSendable(chatId, 'reply');
    try {
      // Find the message to quote
      const quotedMsg = await this.readBeforeSend('replyToMessage', () =>
        this.findInFetchWindow(chatId, quotedMsgId, () => this.ensureReadyToSend()),
      ).catch((error: unknown) => {
        if (error instanceof MessageNotFoundError) markNothingSent(error);
        throw error;
      });

      // Reply's send leg hits the same `No LID for user` path as a normal send for a migrated contact,
      // so route it through sendResolved (resolve @c.us->@lid, cache, self-heal). reply(content, chatId)
      // accepts an explicit target (#583 R1).
      // reply(content, chatId, options) takes the same options bag as sendMessage, so a quoted send
      // tags participants exactly as a plain one does. The options argument is omitted entirely when
      // no tags were asked for, keeping an ordinary reply's call shape untouched (same rule as the
      // send path).
      const handed: { to?: string } = {};
      const msg = await this.sendResolved(
        chatId,
        to =>
          mentions?.length
            ? quotedMsg.reply(text, to, { mentions: neutralMentions(mentions) })
            : quotedMsg.reply(text, to),
        undefined,
        handed,
      );
      return this.resolvedResult(chatId, handed.to, toMessageResult(msg));
    } catch (error) {
      this.host.reportIfPageTransportError(error, 'replyToMessage');
      throw error;
    }
  }

  async forwardMessage(fromChatId: string, toChatId: string, messageId: string): Promise<MessageResult> {
    this.ensureReadyToSend();
    try {
      const msgToForward = await this.readBeforeSend('forwardMessage', () =>
        this.findInFetchWindow(fromChatId, messageId, () => this.ensureReadyToSend()),
      ).catch((error: unknown) => {
        if (error instanceof MessageNotFoundError) markNothingSent(error);
        throw error;
      });
      await this.readBeforeSend('forwardMessage', () =>
        ensureBundledFunction(
          this.host,
          'forwardMessage',
          FORWARD_ACTION,
          () => new EngineNotSupportedError('forwardMessage(no forward action on this build)'),
        ),
      );

      // The forward's send leg fails with `No LID for user` for a LID-migrated destination, so resolve
      // it (and self-heal a stale mapping) via sendResolved. Capture the id actually sent to so the
      // id-recovery below reads back from the SAME (resolved) chat, not the raw @c.us (#583 R1).
      // The ids already in that chat are read first, on every attempt, so the recovery below can tell
      // the forwarded copy from an earlier send with the same whole-second timestamp. Only messages
      // WhatsApp Web already holds are read, so this never pages the chat's history in ahead of the
      // send. A read that merely fails never blocks the forward; it only leaves the copy unidentified.
      // The newest timestamp it saw is kept too: a concurrent call on the destination chat can page
      // older history in before the second read, and those messages are older than every one loaded.
      let resolvedTo = toChatId;
      let before = undefined as { ids: Set<string>; newest: number; since: number } | undefined;
      let attempted = false;
      await this.sendResolved(toChatId, async to => {
        resolvedTo = to;
        before = undefined;
        const since = navigationsSeen(this.host);
        try {
          const snapshot = await this.loadedOwnMessages(to);
          before = {
            since,
            ids: new Set(snapshot.map(m => toMessageResult(m).id)),
            newest: snapshot.reduce((newest, m) => Math.max(newest, m.timestamp), 0),
          };
        } catch (error) {
          // A page that died under the read is not a read that merely failed. Chromium stopped from
          // outside rejects this call before any death listener runs, so report it for the check below,
          // but only once the page itself reads gone: a live page whose exception merely says "connection
          // closed" is a read that failed, and the forward goes on.
          await this.host.reportOnceGone?.(error, 'forwardMessage');
          this.host.logger.warn(`Could not read the destination chat before forwarding: ${String(error)}`);
        }
        // The read above is a page round trip a teardown can land in. Its failure only leaves the copy
        // unidentified, unless it shows the page is gone, which this check then refuses. Before the first
        // attempt nothing was forwarded, so that refusal frees a keyed send's key; a retry's may follow a copy.
        if (attempted) this.ensureReadyAfterAttempt();
        else this.ensureReadyToSend();
        attempted = true;
        return msgToForward.forward(to);
      });

      // whatsapp-web.js's forward() returns void, so BEST-EFFORT recover the REAL id of the sent copy by
      // reading it back from the destination chat: the one outgoing message that was not there before
      // the forward, or, when several appeared, the only one marked forwarded. The delivery-ack matcher
      // keys on this id, so a synthetic one would leave the forward stuck at SENT; Baileys already
      // returns the real id. The forward already succeeded here, so recovery must NEVER fail the operation.
      // When the copy can't be identified (no snapshot, or no single candidate, as with two forwards
      // to the same chat at once) we return an explicit-unknown id (empty): message.service then
      // leaves the row's waMessageId unset so no ack can mis-match it. A wrong id is worse: persisting
      // it merges the forward's row into the other message's.
      let copied = true;
      try {
        if (before) {
          const known = before;
          const own = await this.loadedOwnMessages(resolvedTo);
          // WhatsApp Web answers a forward it failed the same way. It adds the copy to the chat before it sends it, so
          // when the chat holds exactly what it held before, on a page that has not reloaded since, nothing was sent.
          copied =
            navigationsSeen(this.host) > known.since ||
            own.length !== known.ids.size ||
            own.some(m => !known.ids.has(toMessageResult(m).id));
          const fresh = own.filter(m => {
            const id = toMessageResult(m).id;
            return id !== '' && !known.ids.has(id) && m.timestamp >= known.newest;
          });
          const forwarded = fresh.filter(m => m.isForwarded);
          const sent = fresh.length === 1 ? fresh[0] : forwarded.length === 1 ? forwarded[0] : undefined;
          if (sent) {
            return this.resolvedResult(toChatId, resolvedTo, toMessageResult(sent));
          }
        }
      } catch (error) {
        // Still surface a dead page even though the send itself succeeded (detection only; the
        // forward's best-effort recovery contract is unchanged).
        this.host.reportIfPageTransportError(error, 'forwardMessage');
        this.host.logger.warn(`Forward succeeded but recovering the sent message id failed: ${String(error)}`);
      }
      if (!copied) {
        const reason = 'the message was not added to the chat, so nothing was sent';
        throw markNothingSent(new EnginePageError({ name: 'ForwardFailed', message: reason }, new Error(reason)));
      }
      return this.resolvedResult(toChatId, resolvedTo, { id: '', timestamp: Math.floor(Date.now() / 1000) });
    } catch (error) {
      this.host.reportIfPageTransportError(error, 'forwardMessage');
      throw error;
    }
  }

  /**
   * The messages this account sent to a chat that WhatsApp Web already holds, forwarded copy included
   * once the send returns. No `limit`: with one, whatsapp-web.js loads earlier history until it has
   * that many, which in a chat this account rarely writes to walks the whole history.
   */
  private async loadedOwnMessages(chatId: string): Promise<Message[]> {
    const chat = await openChat(this.host, 'forwardMessage', chatId);
    return (await chat?.fetchMessages({ fromMe: true })) ?? [];
  }

  async reactToMessage(chatId: string, messageId: string, emoji: string): Promise<void> {
    this.host.ensureReady();
    const since = navigationsSeen(this.host);
    await withPageWrite(this.host, 'reactToMessage', async () => {
      // NOTE: do NOT resolve chatId to @lid here — whatsapp-web.js reacts using the found message's own
      // id, not this chatId, so LID-resolving the lookup gives no send benefit and would miss a message
      // stored under the pre-migration @c.us chat (#583).
      const message = await this.findInFetchWindow(chatId, messageId);
      if (isChannelJid(chatId) && (await this.answerChannelPost(message, { emoji }))) return;
      await (message as MessageWithReactions).react(emoji);
      throwIfNavigatedSince(this.host, since);
    });
    this.host.logger.debug('Reacted to message', { messageId, emoji: emoji || '(removed)' });
  }

  /**
   * Send a reaction or a vote to a channel, and turn what WhatsApp Web answers into a failure of its own kind (see
   * {@link answerChannelPostInPage}). Answers `false` on a build without the function: the library's own call is next.
   */
  private async answerChannelPost(message: Message, answer: ChannelAnswer): Promise<boolean> {
    const since = navigationsSeen(this.host);
    const { pupPage } = this.client() as unknown as { pupPage: EvaluatePage };
    const id = message.id._serialized;
    const result = await pupPage.evaluate(answerChannelPostInPage, id, answer);
    if (result === 'OK' || result === 'legacy') return result === 'OK';
    const what = `the ${'emoji' in answer ? 'reaction to' : 'vote in'} channel post ${id}`;
    if (result === 'unknown') throw this.notFound(since, id);
    if (result === 'NO_SERVER_ID') {
      throw new EngineNotSentError(
        `WhatsApp has not given the post its server id yet: ${what} was not sent. Retry soon.`,
      );
    }
    if (result === undefined || result === 'ERROR_CANCELLED') {
      throw new EngineRefusedError(`WhatsApp Web does not allow ${what}: nothing was sent`);
    }
    throw new EngineTransportError(`WhatsApp did not take ${what} (${result}). Retry after a pause.`);
  }

  async getMessageReactions(chatId: string, messageId: string): Promise<MessageReaction[]> {
    this.host.ensureReady();
    const since = navigationsSeen(this.host);
    const reactions = await this.withPage('getMessageReactions', async () => {
      const message = (await this.findInFetchWindow(chatId, messageId)) as MessageWithReactions;
      const read = message.hasReaction ? await message.getReactions() : [];
      if (!read) throwIfNavigatedSince(this.host, since);
      return read;
    });
    if (!reactions) {
      return [];
    }
    // Map reactions to our interface format
    const result: MessageReaction[] = [];

    for (const r of reactions) {
      result.push({
        emoji: String(r.id),
        senders: (r.senders || []).map(s => ({
          senderId: String(s.senderId),
          emoji: String(s.reaction),
          timestamp: Number(s.timestamp),
        })),
      });
    }
    return result;
  }

  /**
   * Who received, read and played a message this account sent. The message is resolved by its full id from
   * everything WhatsApp Web holds, not from the window the writes search (see findInFetchWindow), so an older message
   * still answers. The chat fence only checks `chatId`, so the message must sit in that chat: one from
   * another chat is a 404, checked before the direction so the answer says nothing about that chat.
   */
  async getMessageReceipts(chatId: string, messageId: string): Promise<MessageReceipts> {
    this.host.ensureReady();
    // getMessageById throws an unnamed page error (a 500) for anything but a full serialized id, so any other
    // shape is answered here, without a page call: no message has one.
    if (!SERIALIZED_MESSAGE_ID.test(messageId)) throw new MessageNotFoundError(messageId, chatId);
    const since = navigationsSeen(this.host);
    const info = await this.withPage('getMessageReceipts', async () => {
      const { message } = await this.findByEitherId(chatId, messageId, 'getMessageReceipts');
      if (!message) throw this.notFound(since, messageId, chatId);
      // getInfo answers null for a received message, which would read as nobody having seen it.
      if (!message.fromMe) {
        throw new EngineRefusedError(
          `message ${messageId} was not sent by this account; only its own messages carry receipts`,
        );
      }
      // getInfo reads through the page of the client that resolved the message: a teardown since is the 409.
      this.host.ensureReady();
      return message.getInfo();
    });
    // Past the checks above, getInfo answers null only for a message WhatsApp Web no longer holds.
    if (!info) throw this.notFound(since, messageId, chatId);

    const mapReceipts = (list?: Array<{ id: SerializedWid | string; t: number }>): MessageReceiptParticipant[] => {
      if (!Array.isArray(list)) return [];
      return list.map(item => ({
        participant: toNeutralJid(readWid(item.id) || ''),
        timestamp: Number(item.t || 0),
      }));
    };

    return {
      delivery: mapReceipts(info.delivery),
      deliveryRemaining: typeof info.deliveryRemaining === 'number' ? info.deliveryRemaining : undefined,
      read: mapReceipts(info.read),
      readRemaining: typeof info.readRemaining === 'number' ? info.readRemaining : undefined,
      played: mapReceipts(info.played),
      playedRemaining: typeof info.playedRemaining === 'number' ? info.playedRemaining : undefined,
    };
  }

  /**
   * One message with a file, found as for the receipts: by its full id, in everything WhatsApp Web holds, so an older
   * one than the writes reach is found too. It is described as the chat history describes it.
   */
  async findMessageMedia(chatId: string, messageId: string): Promise<FoundMessageMedia> {
    this.host.ensureReady();
    // As for the receipts: no message has an id of another shape, and the page answers one with an unnamed error.
    if (!SERIALIZED_MESSAGE_ID.test(messageId)) throw new MessageNotFoundError(messageId, chatId);
    const context = 'findMessageMedia';
    const since = navigationsSeen(this.host);
    const { found, message } = await this.withPage(context, async () => {
      const { message: found, opened } = await this.findByEitherId(chatId, messageId, context);
      if (!found || found.type === MessageTypes.REVOKED) throw this.notFound(since, messageId, chatId);
      if (!hasFile(found)) throw noFileError(messageId);
      // Filed in the chat WhatsApp Web keeps it in, as the chat history does, whichever name of it was asked for.
      const message = await this.describe(found, chatOf(found), since, context);
      message.media = declaredOnlyMedia(found);
      if (found.fromMe && found.ack !== undefined) message.deliveryStatus = wwebjsAckToDeliveryStatus(found.ack);
      if (await this.marksOwnAgent([found], since)) message.isAiGenerated = true;
      // The row is read by the name the caller used, which finds it under the lid only through the pair of the two. The
      // chat WhatsApp Web opens for the number tells it, not the message: the number at its end can be another
      // contact's by now.
      if (
        parseWaId(chatId).kind === 'user' &&
        message.chatId.endsWith('@lid') &&
        !(await this.host.config.lidMappingStore?.findPhoneForLid?.(message.chatId))
      ) {
        const chat = opened ?? (await openChat(this.host, context, chatId))?.id._serialized;
        if (chat === message.chatId) await this.reportLid(toNeutralJid(chatId), message.chatId);
      }
      return { found, message };
    });
    return { message, download: () => this.downloadFound(found, message.chatId, messageId, since) };
  }

  /**
   * A message of the named chat by its id, or by the one it goes by now: a row stored before WhatsApp moved the chat to
   * the contact's lid names it by the phone number. `opened` is the chat WhatsApp Web opens for the name, when it had to
   * be asked: a contact it keeps under the lid can be named by the phone number.
   *
   * Its chat is the one its key names (see {@link chatOf}), and also the one its end names, where earlier versions
   * stored it: the phone number of an older message, the account itself for a post it made in a channel on its phone,
   * the caller for a call in a group. The end of a status is the status feed, so the chat of its author never finds it.
   */
  private async findByEitherId(
    chatId: string,
    messageId: string,
    context: string,
  ): Promise<{ message?: Message; opened?: string }> {
    const isAsked = (id: string | undefined): boolean => Boolean(id) && toNeutralJid(id!) === toNeutralJid(chatId);
    const message = await this.client().getMessageById(messageId);
    const own = message && chatOf(message);
    if (own && (isAsked(own) || isAsked(message.fromMe ? message.to : message.from))) return { message };
    if (!message && !canBeEarlierId(messageId, chatId)) return {};
    // Only a person's chat goes by two names. Opening a chat can read it from WhatsApp again, which can refuse that.
    const isPerson = chatKind(chatId) === 'individual';
    const opened = isPerson ? (await openChat(this.host, context, chatId))?.id._serialized : undefined;
    // A message that names no chat is in none, also when WhatsApp Web opens none for the name.
    if (message) return own && own === opened ? { message, opened } : {};
    const currentId = opened ? messageIdInChat(messageId, opened) : messageId;
    if (currentId === messageId) return {};
    const moved = await this.client().getMessageById(currentId);
    return moved && (await this.isOfNumberIn(moved, messageId)) ? { message: moved, opened } : {};
  }

  /**
   * Whether a message found by the id it goes by since its chat moved to the lid is the one `messageId` names by a phone
   * number. The copies of one broadcast list message can share a key, so that number can be another contact's. A message
   * from before the move has its own at its end; for any other the number reported for the lid tells, when there is one.
   */
  private async isOfNumberIn(message: Message, messageId: string): Promise<boolean> {
    const end = (message.fromMe ? message.to : message.from) ?? '';
    const number =
      parseWaId(end).kind === 'user'
        ? userPart(end)
        : await this.host.config.lidMappingStore?.findPhoneForLid?.(chatOf(message));
    return !number || number === userPart(SERIALIZED_MESSAGE_ID.exec(messageId)?.[2] ?? '');
  }

  /** The file of a message {@link findMessageMedia} found, or why there is none. `since` is where the lookup started. */
  private async downloadFound(
    found: Message,
    chatId: string,
    messageId: string,
    since: number,
  ): Promise<MessageMediaFile> {
    this.host.ensureReady();
    let exit: PageMediaUnavailable | undefined;
    let media: IncomingMessage['media'];
    try {
      media = await this.host.capInboundMediaFor(
        found,
        undefined,
        undefined,
        error => endsPageRead(this.host, error, since),
        unavailable => (exit = unavailable),
      );
    } catch (error) {
      rethrowIfNavigation(this.host, error, since);
      this.host.reportIfPageTransportError(error, 'findMessageMedia');
      throw new EngineTransportError('Transport died during findMessageMedia');
    }
    if (media?.data) return { mimetype: media.mimetype, filename: media.filename, data: media.data };
    if ((media?.sizeBytes ?? 0) > inboundMediaMaxBytes()) throw fileOverCapError(messageId);
    // A page that reloaded, or a session that stopped, leaves no file either and says nothing of the message.
    throwIfNavigatedSince(this.host, since);
    this.host.ensureReady();
    if (exit?.unavailable === 'no_message') throw new MessageNotFoundError(messageId, chatId);
    if (exit?.unavailable === 'no_media_data') throw noFileError(messageId);
    if (exit && isFileGone(exit, chatId)) throw new MessageMediaGoneError(messageId);
    throw exit?.unavailable === 'reuploading' || exit?.unavailable === 'not_found'
      ? new EngineTransportError(
          `The phone has not uploaded the file of message ${messageId} again yet; ask again later`,
        )
      : downloadFailedError(messageId);
  }

  async getChatHistory(
    chatId: string,
    limit: number = 50,
    includeMedia: boolean = false,
    mediaMaxBytes?: number,
    signal?: AbortSignal,
  ): Promise<IncomingMessage[]> {
    this.host.ensureReady();
    // A reload while the page is walked fails every later lookup: the read answers the 409, not a list without them.
    const since = navigationsSeen(this.host);
    // Chat.fetchMessages only caps the page when `limit > 0` (Chat.js), so a 0/negative/NaN limit fails
    // OPEN and returns every loaded message. Substitute the default, as getChannelMessages does.
    const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : 50;
    const isListed = (msg: Message, logger?: WwebjsEngineHost['logger']): boolean =>
      !isNotice(msg, logger) &&
      !isUnlistedContentless(msg, logger) &&
      // As on the live path: the copy of a status is no status of its own.
      !(chatId === 'status@broadcast' && buildIncomingMessageBase(msg).hdCopyOf);
    let chatWid: string | undefined;
    let ownAgent = false;
    const messages = await this.withPage('getChatHistory', async () => {
      const chat = await openChat(this.host, 'getChatHistory', chatId);
      // Unknown chat: getChatById resolves undefined rather than throwing. A chat this account cannot
      // see has no history to return, so yield an empty page instead of dereferencing undefined (a
      // TypeError that would surface as a 500).
      if (!chat) {
        throwIfNavigatedSince(this.host, since);
        return [];
      }
      chatWid = readWid(chat.id);
      const entries = await readUntilListed(
        this.host,
        { since, limit: safeLimit, most: safeLimit + HISTORY_LOOKBACK, signal },
        asked => chat.fetchMessages({ limit: asked }),
        msg => isListed(msg),
      );
      // The library orders by time only what it cuts to the limit. A chat read to its start comes in the order of the
      // page, where a call can stand years after its time.
      const page = entries
        .filter(msg => isListed(msg, this.host.logger))
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-safeLimit);
      ownAgent = await this.marksOwnAgent(page, since);
      return page;
    });
    const results: IncomingMessage[] = [];
    // The chat can be asked for by phone number and held by WhatsApp Web under the lid: say which, for the
    // caller that matches the page to stored rows.
    if (chatWid) rememberChatOfPage(results, chatWid);
    // Aggregate base64 budget across the whole pass: the per-message cap bounds ONE blob, but without
    // an aggregate bound a 100-message history could stack ~100 × 50 MiB into one response. The budget goes
    // to the newest messages first: once the running total crosses it, the older media messages get the
    // declared-only `omitted` marker, with no download.
    // `signal` (client disconnect) stops the loop between messages; partials are returned.
    // The 25 MiB default is sized for ONE HTTP response and is too tight for a caller that ingests
    // into a store instead (mediaMaxBytes — the status seed): two ~10 MiB videos are ~28 MiB of
    // base64 and would strip every later status. Such a caller gets a budget derived from its own
    // per-item cap rather than an exemption — unbounded here would mean a 50-item seed could stack
    // ~650 MiB of base64 on the heap at connect time. The cap is clamped to MEDIA_DOWNLOAD_MAX_BYTES
    // first, as capInboundMediaFor clamps each item, so an override above it cannot inflate the budget.
    let mediaBudget = !includeMedia
      ? Number.POSITIVE_INFINITY
      : mediaMaxBytes === undefined
        ? chatHistoryMediaBudgetBytes()
        : ingestMediaBudgetBytes(Math.min(mediaMaxBytes, inboundMediaMaxBytes()));
    // Sender contacts resolved so far, keyed like Message.getContact() (`author || from`). Each lookup
    // is a page round trip and a history page repeats the same few senders, so resolve each once; a
    // failed lookup is remembered as undefined rather than retried for every later message.
    const senderContacts = new Map<string, MessageContact | undefined>();
    for (const msg of messages.reverse()) {
      if (signal?.aborted) {
        break;
      }
      const out = await this.describe(msg, chatId, since, 'getChatHistory', senderContacts);
      if (ownAgent && msg.fromMe && hasAiMark(msg)) out.isAiGenerated = true;
      if (includeMedia && hasFile(msg)) {
        if (mediaBudget <= 0) {
          out.media = declaredOnlyMedia(msg);
        } else {
          try {
            // Same pre-gate + limiter as live media: a large historical blob shouldn't bloat the
            // response/heap. Callers (the status seed) can tighten the cap below the global default.
            const capped = await this.host.capInboundMediaFor(msg, mediaMaxBytes, undefined, error =>
              endsPageRead(this.host, error, since),
            );
            if (capped) {
              out.media = capped;
              // Only an inlined payload spends budget; an omitted marker carries no base64.
              if (capped.data) {
                mediaBudget -= capped.data.length;
              }
            }
          } catch (error) {
            rethrowIfNavigation(this.host, error, since);
            if (this.host.isPageTransportError(error)) {
              this.host.reportIfPageTransportError(error, 'getChatHistory');
              throw new EngineTransportError('Transport died during getChatHistory');
            }
            this.host.logger.warn(`Failed to download media for ${msg.id._serialized}: ${String(error)}`);
          }
        }
      }
      results.push(out);
    }
    return results.reverse();
  }

  /**
   * Whether the mark on the own messages of a chat among `page` names the account's own AI agent. They have one
   * recipient, asked for only when one of them has the mark.
   */
  private async marksOwnAgent(page: Message[], since: number): Promise<boolean> {
    const marked = page.find(msg => msg.fromMe && hasAiMark(msg));
    if (!marked) return false;
    try {
      return isMarkOfOwnAgent(await this.client().getContactById(marked.to));
    } catch (error) {
      if (error instanceof EngineNotReadyError || endsPageRead(this.host, error, since)) throw error;
      this.host.logger.warn(`Failed to read the recipient of messages marked as AI: ${String(error)}`);
      return false;
    }
  }

  /**
   * A message read from the page, as the chat history lists it: in the chat it was asked for, with the contact of its
   * sender and the call, the location and the quote a live message carries. `senderContacts` keeps the contacts resolved
   * so far.
   */
  private async describe(
    msg: Message,
    chatId: string,
    since: number,
    context: string,
    senderContacts = new Map<string, MessageContact | undefined>(),
  ): Promise<IncomingMessage> {
    // Reuse the shared mapper so history messages carry the same author/contact
    // enrichment as live incoming messages (#223). The mapper defaults chatId to
    // msg.from, which is wrong here (history includes fromMe messages whose `from`
    // is our own number), so override it to the requested chat and recompute the
    // chatId-derived flags (isGroup, isStatusBroadcast, kind) from the real chat.
    const out = buildIncomingMessageBase(msg);
    if (msg.type === MessageTypes.REVOKED) {
      // WhatsApp Web lists a deleted message under the id of the delete notice, not the id the message
      // had, so a consumer holding the original could not match the two. The notice names the original
      // in `protocolMessageKey`; report that id, and keep the entry's own when the key is absent.
      const originalKey = (msg as unknown as { protocolMessageKey?: SerializedWid | string }).protocolMessageKey;
      const originalId = readWid(originalKey);
      if (originalId) {
        out.id = originalId;
      }
    }
    out.chatId = chatId;
    out.isGroup = chatId.endsWith('@g.us');
    out.isStatusBroadcast = chatId === 'status@broadcast';
    out.kind = chatKind(chatId);
    // buildIncomingMessageBase only fills `contact` from the raw payload's synchronous
    // notifyName, which is frequently absent on a history-fetched message object (unlike a
    // freshly delivered one). Without this, a group participant not in the account's own
    // contacts (author-only, no saved name) shows no sender label at all in the chat view,
    // even though the live `message` event handler resolves one via getContact() for the
    // exact same message. Mirror that here so history and live rendering agree.
    // The channel is no sender of a post of the account, whichever end the page gives it (see endsOf).
    const senderId = msg.author || out.from;
    if (!senderContacts.has(senderId)) {
      let resolved: MessageContact | undefined;
      try {
        // An own message can carry a device of the account as its author (`<lid>:<n>@lid`), and
        // whatsapp-web.js throws on the contact of a device id: look up the account itself.
        const contact = await (senderId === (msg.author || msg.from) && !parseWaId(senderId).device
          ? msg.getContact()
          : this.client().getContactById(toNeutralJid(senderId)));
        if (contact) resolved = mapContactFields(contact, process.env.WEBHOOK_CONTACT_DETAILS === 'true');
      } catch (error) {
        // The client of the account lookup is read through the readiness check: a session that stopped is the 409.
        if (error instanceof EngineNotReadyError) throw error;
        rethrowIfNavigation(this.host, error, since);
        if (this.host.isPageTransportError(error)) {
          this.host.reportIfPageTransportError(error, context);
          throw new EngineTransportError(`Transport died during ${context}`);
        }
        this.host.logger.warn(`Failed to resolve contact for history message ${msg.id._serialized}: ${String(error)}`);
      }
      senderContacts.set(senderId, resolved);
    }
    const merged = { ...out.contact, ...senderContacts.get(senderId) };
    if (Object.keys(merged).length > 0) {
      out.contact = merged;
    }
    const call = extractWwebjsCall(msg);
    if (call) out.call = call;
    // Mirror the live handler's location + quoted-message enrichment so history renders identically —
    // buildIncomingMessageBase sets type='location' but no coordinates, and never resolves quotes.
    const location = wwebjsLocation(msg);
    if (location) out.location = location;
    if (msg.hasQuotedMsg) {
      try {
        const quoted = await msg.getQuotedMessage();
        out.quotedMessage = { id: quoted.id._serialized, body: wwebjsBody(quoted) };
      } catch (error) {
        rethrowIfNavigation(this.host, error, since);
        if (this.host.isPageTransportError(error)) {
          this.host.reportIfPageTransportError(error, context);
          throw new EngineTransportError(`Transport died during ${context}`);
        }
        this.host.logger.warn(`Failed to resolve quoted message for ${msg.id._serialized}: ${String(error)}`);
      }
    }
    return out;
  }

  /**
   * Delete, star or unstar a message in the fetch window through the page's own functions, and answer the message
   * (see {@link changeMessageInPage}). A build without them, or a message whose id cannot be read, is the library's own
   * call, which says nothing of a change that did not take place.
   */
  private async changeThroughPage(
    op: 'deleteMessage' | 'starMessage',
    chatId: string,
    messageId: string,
    change: MessageChange,
  ): Promise<Message> {
    const { message, answer } = await withPageWrite(this.host, op, async () => {
      const since = navigationsSeen(this.host);
      const found = await this.findInFetchWindow(chatId, messageId);
      const { pupPage } = this.client() as unknown as { pupPage: EvaluatePage };
      const id = readWid(found.id);
      const done = id === undefined ? 'legacy' : await pupPage.evaluate(changeMessageInPage, id, change);
      if (done === 'unknown') throw this.notFound(since, messageId, chatId);
      if (done === 'legacy') {
        if (change === 'star') await found.star();
        else if (change === 'unstar') await found.unstar();
        else await found.delete(change === 'revoke');
        throwIfNavigatedSince(this.host, since);
      }
      return { message: found, answer: done };
    });
    if (answer === 'refused') {
      throw new EngineRefusedError(`WhatsApp Web does not let this account ${change} message ${messageId}`);
    }
    if (typeof answer === 'object') {
      throw new EngineTransportError(
        `WhatsApp Web did not complete the ${change} of message ${messageId} (${answer.failed})`,
      );
    }
    return message;
  }

  async deleteMessage(
    chatId: string,
    messageId: string,
    forEveryone: boolean = true,
  ): Promise<{ id?: string; engineChatId: string }> {
    this.host.ensureReady();
    // NOTE: do NOT resolve chatId to @lid here - delete operates on the found message's own key, not
    // this chatId, so LID-resolving the lookup gives no benefit and would miss a message stored under
    // the pre-migration @c.us chat (#583).
    const message = await this.changeThroughPage('deleteMessage', chatId, messageId, forEveryone ? 'revoke' : 'delete');
    this.host.logger.debug('Deleted message', { chatId, messageId, forEveryone });
    // The message is found by its serialized id or by the bare key id, but its row is keyed by the serialized one,
    // which is what the caller needs to clear the stored copy, with the chat it is stored under.
    return { id: readWid(message.id), engineChatId: reportedChat(message, chatId) };
  }

  async editMessage(chatId: string, messageId: string, body: string, mentions?: string[]): Promise<MessageResult> {
    this.host.ensureReady();
    // One edit of a message at a time, by its key id: the page does not tell whose edit an event is.
    const key = SERIALIZED_MESSAGE_ID.exec(messageId)?.[3].split('_')[0] ?? messageId;
    return new Promise<MessageResult>((resolve, reject) => {
      ownEdits(this.host).turns.enqueue(key, () =>
        this.editInTurn(chatId, messageId, body, mentions).then(resolve, reject),
      );
    });
  }

  private async editInTurn(
    chatId: string,
    messageId: string,
    body: string,
    mentions?: string[],
  ): Promise<MessageResult> {
    // Same lookup window as react/delete (see findInFetchWindow).
    // NOTE: do NOT resolve chatId to @lid here - edit operates on the found message's own key, not
    // this chatId, so LID-resolving the lookup would miss a message stored under the pre-migration
    // @c.us chat (#583).
    // WhatsApp Web shows the new text before it sends it, so the edit event comes ahead of the outcome. It is kept
    // until the page has answered, and held back only for an edit the page says it did not get out: with no answer
    // the edit may have gone out, and the page shows the new text.
    const own = ownEdits(this.host);
    const announcements: (() => void)[] = [];
    let keptAs: string | undefined;
    // Whether the page said it sent the edit. Unset while it gave no answer, or made no edit at all.
    let sent: boolean | undefined;
    try {
      const edited = await withPageWrite(this.host, 'editMessage', async () => {
        const since = navigationsSeen(this.host);
        const message = await this.findInFetchWindow(chatId, messageId);
        keptAs = readWid(message.id);
        if (keptAs) own.sending.set(keptAs, announcements);
        // An edit REPLACES the content, so tags are re-applied rather than preserved: omitting mentions
        // drops whatever the original carried.
        // No link preview: left on, the library looks one up for a link in the text and throws when WhatsApp Web has
        // none (previews turned off in the account's privacy settings, a failed lookup), so the edit never goes
        // out. One it does find is not passed on in the form WhatsApp Web reads, so the edit went out without it anyway.
        const result = await message.edit(body, {
          linkPreview: false,
          ...(mentions?.length ? { mentions: neutralMentions(mentions) } : {}),
        });
        if (!result) throwIfNavigatedSince(this.host, since);
        return { result, engineChatId: reportedChat(message, chatId) };
      });
      if (!edited.result) {
        // wwebjs RESOLVES null (instead of throwing) for a message WhatsApp Web offers no edit of; surface the
        // refusal, not a phantom success.
        throw new EngineRefusedError(
          `the edit of message ${messageId} was rejected: only the account's own texts and captions that were not ` +
            'forwarded can be edited, for 20 minutes after they were sent (30 days for a channel post)',
        );
      }
      // An edit WhatsApp did not take resolves as well, with the message marked as failed: too old for WhatsApp to
      // take an edit of it, or not sent, which a repeat may do.
      const { isSendFailure, errorCode } =
        (edited.result as unknown as { _data?: { isSendFailure?: unknown; errorCode?: unknown } })._data ?? {};
      sent = isSendFailure !== true;
      if (!sent) {
        if (errorCode === 'EditWindowExpired') {
          throw new EngineRefusedError(`the edit of message ${messageId} was rejected: the message is too old to edit`);
        }
        throw new EngineTransportError(`WhatsApp Web could not send the edit of message ${messageId}`);
      }
      this.host.logger.debug('Edited message', { chatId, messageId });
      return { ...toMessageResult(edited.result), engineChatId: edited.engineChatId };
    } finally {
      if (keptAs) {
        if (own.sending.get(keptAs) === announcements) own.sending.delete(keptAs);
        const shown = announcements.at(-1);
        const unsent = own.unsent.get(keptAs);
        if (shown || sent) own.unsent.delete(keptAs);
        if (sent === false) {
          // The page keeps the new text, so a repeat of this edit may raise no event: the one that is sent announces it.
          if (shown) {
            if (own.unsent.size >= MAX_UNSENT_EDITS_KEPT) own.unsent.delete(own.unsent.keys().next().value as string);
            own.unsent.set(keptAs, shown);
          }
        } else {
          for (const announce of sent && !shown && unsent ? [unsent] : announcements) announce();
        }
      }
    }
  }

  /**
   * Locate a message in the fetch window shared by reply, forward, react, reactions, delete, edit, vote, pin,
   * and star: the newest 100 entries of the chat, then HISTORY_LOOKBACK more, as far back as a chat history of
   * 100 messages lists one.
   *
   * `chatId` is NOT lid-resolved: each action operates on the found message's own key, so resolving
   * would risk missing a message stored under the pre-migration `@c.us` chat. The message is taken by the id it goes
   * by in the opened chat too, as {@link findByEitherId} does.
   *
   * Readiness is checked again before the message is returned: it acts through the client that read it, so
   * a teardown that landed in the lookup would otherwise reach a closing page.
   */
  private async findInFetchWindow(
    chatId: string,
    messageId: string,
    ensureReady: () => void = () => this.host.ensureReady(),
  ): Promise<Message> {
    const since = navigationsSeen(this.host);
    const chat = await openChat(this.host, 'findInFetchWindow', chatId);
    // getChatById RESOLVES undefined for an unknown chat rather than throwing, which is the same
    // client-facing outcome as a message outside the window — a 404, not a TypeError-driven 500.
    if (!chat) throw this.notFound(since, messageId, chatId);
    const currentId = messageIdInChat(messageId, readWid(chat.id) ?? '');
    for (const limit of [100, 100 + HISTORY_LOOKBACK]) {
      const messages = await chat.fetchMessages({ limit });
      const message = messages.find(m => [messageId, currentId].includes(m.id._serialized) || m.id.id === messageId);
      if (message) {
        const moved = currentId !== messageId && message.id._serialized === currentId;
        if (moved && !(await this.isOfNumberIn(message, messageId))) break;
        ensureReady();
        return message;
      }
      if (messages.length < limit) break;
    }
    throw this.notFound(since, messageId, chatId);
  }

  /**
   * The 404 for a message the page does not hold, unless it reloaded since `since`: a document a reload has just opened
   * holds few chats and messages, and that is the retryable 409. The library's own calls answer nothing at all for such
   * a message, also the ones that answer nothing when they are done, so whoever calls them asks the same afterwards.
   */
  private notFound(since: number, messageId: string, chatId?: string): MessageNotFoundError {
    throwIfNavigatedSince(this.host, since);
    return new MessageNotFoundError(messageId, chatId);
  }

  async votePoll(chatId: string, pollMessageId: string, options: string[]): Promise<void> {
    this.host.ensureReady();
    const since = navigationsSeen(this.host);
    // Same window as pin/react/delete, so a poll older than that is unreachable and
    // reported as not-found rather than as a failed vote.
    try {
      await withPageWrite(this.host, 'votePoll', async () => {
        const message = await this.findInFetchWindow(chatId, pollMessageId);
        // vote() matches option TEXTS exactly and silently drops the ones that match nothing. When
        // none match it sends an empty selection, the same as `options: []`, which CLEARS the vote
        // while the route answered 200. Refuse that case with the poll's real options so a typo or a
        // differently-cased text is reported instead of erasing the account's vote. An explicit `[]`
        // is still a deliberate clear. A message with no pollOptions is not a poll; vote() below
        // rejects it with its own error.
        const { pollOptions, _data } = message as unknown as {
          pollOptions?: Array<{ name?: unknown }>;
          _data?: { pollEndTime?: unknown };
        };
        if (!isChannelJid(chatId)) assertPollOpen(pollMessageId, _data?.pollEndTime);
        if (options.length > 0 && Array.isArray(pollOptions)) {
          const names = pollOptions.map(o => o?.name).filter((n): n is string => typeof n === 'string');
          if (!options.some(option => names.includes(option))) throw pollOptionNotFoundError(pollMessageId, names);
        }
        const isChannelPoll = isChannelJid(chatId) && message.type === MessageTypes.POLL_CREATION;
        if (isChannelPoll && (await this.answerChannelPost(message, { options }))) return;
        await (message as unknown as { vote(selected: string[]): Promise<void> }).vote(options);
        throwIfNavigatedSince(this.host, since);
      });
    } catch (error) {
      // vote() throws a BARE STRING (not an Error) when the target is not a poll creation message
      // (Message.js). Left alone that surfaces as an opaque 500; it is a client mistake, so
      // map it to a 400. Anything that is a real Error is a genuine engine fault and propagates.
      if (typeof error === 'string') {
        throw new BadRequestException(`Message ${pollMessageId} is not a poll: ${error}`);
      }
      throw error;
    }
    this.host.logger.debug('Voted on poll', { chatId, pollMessageId, options: options.length });
  }

  /**
   * Pin or unpin a message in the fetch window, through the page's own sender (see {@link pinInPage}): the
   * library's `pin` and `unpin` call it with positional arguments, which only the builds before the sender took an
   * options object answer. A build whose sender still takes them is the library's own call, as it always was.
   */
  private pinThroughPage(op: 'pinMessage' | 'unpinMessage', chatId: string, messageId: string, durationSeconds = 0) {
    const pin = op === 'pinMessage';
    return withPageWrite(this.host, op, async (): Promise<PinAnswer> => {
      const since = navigationsSeen(this.host);
      const message = await this.findInFetchWindow(chatId, messageId);
      const { pupPage } = this.client() as unknown as { pupPage: EvaluatePage };
      let answer = await pupPage.evaluate(pinInPage, message.id._serialized, pin, durationSeconds);
      if (answer === 'legacy') answer = await (pin ? message.pin(durationSeconds) : message.unpin());
      // A document a reload has just opened has no sender and no message either: that is the retryable 409, neither a
      // build without a sender nor a refusal.
      if (answer === 'missing' || answer === false) throwIfNavigatedSince(this.host, since);
      return answer;
    });
  }

  /**
   * Settle a pin or an unpin that the page answered with a status and not a verdict: the read it makes in front of the
   * send was answered with one (a rate limit, a timeout or a server error is the retryable 503, any other status a
   * refusal), or it refused a chat with a contact the account blocked before it sent anything. Returns for any other
   * answer.
   */
  private settlePinStatus(op: 'pin' | 'unpin', messageId: string, answer: PinAnswer): void {
    if (typeof answer !== 'object') return;
    settleWriteStatus(
      answer.status,
      {
        request: `the ${op} of message ${messageId}`,
        nothing: 'changed nothing',
        refused: (status, local) =>
          `the ${op} of message ${messageId} was rejected (${
            local ? 'the chat is with a contact this account blocked, nothing was sent' : `WhatsApp answered ${status}`
          })`,
      },
      answer.local,
    );
  }

  async pinMessage(chatId: string, messageId: string, durationSeconds: number): Promise<void> {
    this.host.ensureReady();
    // The sender answers false for every refusal: a message it cannot resolve, a duration it has no option for, or a
    // send WhatsApp did not take. Surface that as a refusal instead of reporting a pin that never happened.
    const pinned = await this.pinThroughPage('pinMessage', chatId, messageId, durationSeconds);
    // Nothing was sent: the build has no sender this adapter can call.
    if (pinned === 'missing') throw new EngineNotSupportedError('pinMessage(no compatible pin sender on this build)');
    this.settlePinStatus('pin', messageId, pinned);
    if (pinned !== true) {
      throw new EngineRefusedError(
        `the pin of message ${messageId} was rejected: a group may let only its admins pin, and the duration must be 24h, 7d or 30d`,
      );
    }
    this.host.logger.debug('Pinned message', { chatId, messageId, durationSeconds });
  }

  async starMessage(chatId: string, messageId: string, star: boolean): Promise<void> {
    this.host.ensureReady();
    await this.changeThroughPage('starMessage', chatId, messageId, star ? 'star' : 'unstar');
    this.host.logger.debug(star ? 'Starred message' : 'Unstarred message', { chatId, messageId });
  }

  async unpinMessage(chatId: string, messageId: string): Promise<void> {
    this.host.ensureReady();
    // A false answer means WhatsApp did not take the unpin (e.g. not an admin).
    const unpinned = await this.pinThroughPage('unpinMessage', chatId, messageId);
    if (unpinned === 'missing')
      throw new EngineNotSupportedError('unpinMessage(no compatible pin sender on this build)');
    this.settlePinStatus('unpin', messageId, unpinned);
    if (unpinned !== true) {
      throw new EngineRefusedError(
        `the unpin of message ${messageId} was rejected: a group may let only its admins unpin`,
      );
    }
    this.host.logger.debug('Unpinned message', { chatId, messageId });
  }
}
