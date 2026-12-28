import { createHash, timingSafeEqual } from 'node:crypto';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage } from '@whiskeysockets/baileys';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { MessageMediaGoneError } from '../../common/errors/message-media-gone.error';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import type { InboundTicket, IncomingMessage, MessageMediaFile } from '../interfaces/whatsapp-engine.interface';
import {
  buildIncomingMessageFromBaileys,
  contentTypeOf,
  extractBaileysAlbum,
  extractBaileysBody,
  extractBaileysButtonReply,
  extractBaileysButtons,
  extractBaileysCommerce,
  extractBaileysContext,
  extractBaileysHdCopy,
  isDroppedStatus,
  extractBaileysLocation,
  extractBaileysPoll,
  isBaileysCatalogShare,
  keyParticipant,
  normalizeBaileysContent,
  unopenedInner,
} from './baileys-message-mapper';
import { toUnixSeconds } from './baileys-history';
import {
  capInboundMedia,
  coerceDeclaredSize,
  downloadFailedError,
  fileOverCapError,
  inboundMediaMaxBytes,
  inboundMediaTimeoutMs,
  isDroppedEphemeral,
  isMediaDownloadEnabled,
  runRequestedMediaDownload,
  runUnderGlobalMediaGate,
  withInboundDownloadTimeout,
} from './inbound-media-cap';
import { createSilentLogger } from './baileys-logger';
import type { BaileysEventsHost } from './baileys-event-types';

/**
 * Re-upload requests one socket may leave unanswered. Baileys 7.2.4 `updateMediaMessage` calls
 * `bindWaitForEvent` without a timeout and keeps two listeners on the socket's emitter until the phone
 * answers or the connection closes; Node warns at eleven.
 */
const MAX_UNANSWERED_REUPLOADS = 5;

/**
 * How many of those may be requests for a file, even when both are for the same one. The rest is left to the messages
 * that arrive.
 */
const MAX_UNANSWERED_REQUESTED_REUPLOADS = 2;

const BAILEYS_MEDIA_TYPES = new Set([
  'imageMessage',
  'instantImageMessage',
  'videoMessage',
  'instantVideoMessage',
  'ptvMessage',
  'audioMessage',
  'documentMessage',
  'documentWithCaptionMessage',
  'stickerMessage',
]);

function unwrapMediaContent(
  b: Pick<typeof BaileysLib, 'extractMessageContent' | 'getContentType'> &
    Partial<Pick<typeof BaileysLib, 'normalizeMessageContent'>>,
  message: WAMessage['message'],
): { content: NonNullable<WAMessage['message']>; type: string; node: Record<string, unknown> } | undefined {
  let content = normalizeBaileysContent(message, b.normalizeMessageContent);
  for (let depth = 0; depth < 5 && content; depth++) {
    const extracted = b.extractMessageContent(content) ?? content;
    const next = normalizeBaileysContent(extracted, b.normalizeMessageContent) ?? extracted;
    const type = b.getContentType(next);
    if (type === 'documentWithCaptionMessage') {
      const inner = (next as { documentWithCaptionMessage?: { message?: WAMessage['message'] } })
        .documentWithCaptionMessage?.message;
      if (!inner) {
        content = next;
        break;
      }
      content = inner;
      continue;
    }
    content = next;
    break;
  }
  const type = content ? b.getContentType(content) : undefined;
  if (!content || !type) return undefined;
  const media = content[type];
  if (!media || typeof media !== 'object') return undefined;
  return { content, type, node: media as Record<string, unknown> };
}

function unwrapForMediaDownload(b: Pick<typeof BaileysLib, 'normalizeMessageContent'>, msg: WAMessage): WAMessage {
  const raw = msg.message;
  if (!raw) return msg;
  // Baileys picks the decryption key by the name of the content, and knows none for an instant photo or video. WhatsApp
  // encrypts them as ordinary ones.
  const { instantImageMessage, instantVideoMessage } = normalizeBaileysContent(raw, b.normalizeMessageContent) ?? {};
  if (instantImageMessage) return { ...msg, message: { imageMessage: instantImageMessage } };
  if (instantVideoMessage) return { ...msg, message: { videoMessage: instantVideoMessage } };
  const baileysNormalized = b.normalizeMessageContent(raw) ?? raw;
  if (!unopenedInner(baileysNormalized)) return msg;
  const unwrapped = normalizeBaileysContent(raw, b.normalizeMessageContent);
  return unwrapped && unwrapped !== raw ? { ...msg, message: unwrapped } : msg;
}

/**
 * What stands above the text of a business prompt, or the picture of a product, as content of its own. Nothing for a
 * message that is a file itself.
 */
function headerContentOf(
  content: NonNullable<WAMessage['message']>,
  contentType: string | undefined,
): WAMessage['message'] {
  if (contentType && BAILEYS_MEDIA_TYPES.has(contentType)) return undefined;
  const template = content.templateMessage;
  const prompt = content.interactiveMessage?.header ?? template?.interactiveMessageTemplate?.header;
  const headers = [content.buttonsMessage, template?.hydratedFourRowTemplate, template?.hydratedTemplate, prompt];
  for (const header of headers) {
    if (header?.imageMessage) return { imageMessage: header.imageMessage };
    if (header?.videoMessage) return { videoMessage: header.videoMessage };
    if (header?.documentMessage) return { documentMessage: header.documentMessage };
    if (header?.locationMessage) return { locationMessage: header.locationMessage };
  }
  const picture = (prompt ?? content).productMessage?.product?.productImage;
  return picture ? { imageMessage: picture } : undefined;
}

/**
 * A message as Baileys fetches its file: a file in a header on its own, and so the file of a message that a prompt came
 * with, as Baileys would open the prompt instead. The static address at which WhatsApp keeps the file of its own
 * announcements stands as the URL, since Baileys reads the other two addresses alone.
 */
function asFetched(
  b: Pick<typeof BaileysLib, 'extractMessageContent' | 'getContentType' | 'normalizeMessageContent'>,
  msg: WAMessage,
): WAMessage {
  const content = normalizeBaileysContent(msg.message, b.normalizeMessageContent) ?? {};
  const contentType = contentTypeOf(content, b.getContentType);
  const beside = content.buttonsMessage ?? content.templateMessage ?? content.interactiveMessage;
  const alone =
    headerContentOf(content, contentType) ??
    (beside && contentType ? { [contentType]: content[contentType as keyof typeof content] } : undefined);
  const message = alone ?? msg.message;
  const media = unwrapMediaContent(b, message);
  if (media?.node.staticUrl && !media.node.url && !media.node.directPath) {
    return { ...msg, message: { [media.type]: { ...media.node, url: media.node.staticUrl } } };
  }
  return alone ? { ...msg, message } : msg;
}

function hasNonEmptyBytes(value: unknown): boolean {
  if (!value) return false;
  if (typeof value === 'string') return value.length > 0;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return value.byteLength > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function requireValidFileSha256(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw) && raw.byteLength === 32) return raw;
  if (raw instanceof Uint8Array && raw.byteLength === 32) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  throw new Error('Channel media is missing a valid 32-byte fileSha256; refusing unverified plaintext');
}

function resolveChannelMediaUrls(
  b: Pick<typeof BaileysLib, 'getUrlFromDirectPath' | 'isWhatsAppMediaHost'>,
  node: Record<string, unknown>,
): { primaryUrl: string; fallbackUrl?: string } {
  const urlStr = typeof node.url === 'string' && node.url.length > 0 ? node.url : undefined;
  const directPathStr = typeof node.directPath === 'string' && node.directPath.length > 0 ? node.directPath : undefined;
  let trustedUrl: URL | undefined;
  if (urlStr) {
    try {
      const parsed = new URL(urlStr);
      if (
        parsed.protocol === 'https:' &&
        !parsed.port &&
        !parsed.username &&
        !parsed.password &&
        b.isWhatsAppMediaHost(parsed.hostname)
      ) {
        trustedUrl = parsed;
      }
    } catch {
      trustedUrl = undefined;
    }
  }
  if (directPathStr) {
    const primaryUrl = b.getUrlFromDirectPath(directPathStr, trustedUrl?.host);
    const trustedHref = trustedUrl?.toString();
    return {
      primaryUrl,
      ...(trustedHref && trustedHref !== primaryUrl ? { fallbackUrl: trustedHref } : {}),
    };
  }
  if (trustedUrl) {
    return { primaryUrl: trustedUrl.toString() };
  }
  throw new Error('Channel media address is missing or not a valid WhatsApp media host; not fetched');
}

function isPlaintextChannelMedia(
  b: Pick<typeof BaileysLib, 'extractMessageContent' | 'getContentType' | 'isJidNewsletter'> &
    Partial<Pick<typeof BaileysLib, 'normalizeMessageContent'>>,
  msg: WAMessage,
): { type: string; node: Record<string, unknown> } | undefined {
  if (!msg.key?.remoteJid || typeof b.isJidNewsletter !== 'function' || !b.isJidNewsletter(msg.key.remoteJid)) {
    return undefined;
  }
  const extracted = unwrapMediaContent(b, msg.message);
  if (!extracted || !BAILEYS_MEDIA_TYPES.has(extracted.type)) return undefined;
  // Channels serve plaintext media; forwarded stickers can retain a stale mediaKey without fileEncSha256.
  if (hasNonEmptyBytes(extracted.node.mediaKey) && hasNonEmptyBytes(extracted.node.fileEncSha256)) return undefined;
  return { type: extracted.type, node: extracted.node };
}

/**
 * Whether the media node Baileys' downloadMediaMessage would fetch is served from WhatsApp's media
 * hosts. The address comes from the message as the sender composed it (`url`, or
 * `https://<host of url>` + `directPath`), so anything outside https://*.whatsapp.net on the default
 * port is refused here, before a fetch or a re-upload request is made for it. Baileys checks the host
 * itself since 7.0.2 and takes a `directPath` under a `url` it does not trust to its default host;
 * this check stays in front of it and refuses that message too.
 */
export function isWhatsAppMediaSource(
  b: Pick<typeof BaileysLib, 'extractMessageContent' | 'getContentType'>,
  message: WAMessage['message'],
): boolean {
  const unwrapped = unwrapMediaContent(b, message);
  // Baileys refuses a node like this itself, before any fetch.
  if (!unwrapped) return true;
  const media = unwrapped.node;
  const node = media as { url?: string | null; directPath?: string | null; thumbnailDirectPath?: string | null };
  const thumbnailOnly = 'thumbnailDirectPath' in media && !('url' in media);
  const url = thumbnailOnly ? undefined : node.url;
  const directPath = thumbnailOnly ? node.thumbnailDirectPath : node.directPath;
  let host = 'mmg.whatsapp.net';
  try {
    if (url) {
      const parsedUrl = new URL(url);
      if (parsedUrl.username || parsedUrl.password) return false;
      host = parsedUrl.host;
    }
  } catch {
    // Baileys falls back to its default host for an unparsable url.
  }
  const target = directPath ? `https://${host}${directPath}` : url;
  if (!target) return true;
  try {
    const parsed = new URL(target);
    return (
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      !parsed.username &&
      !parsed.password &&
      (parsed.hostname === 'whatsapp.net' || parsed.hostname.endsWith('.whatsapp.net'))
    );
  } catch {
    return false;
  }
}

/**
 * Whether a media fetch failed because its address expired: the host answers 404 or 410 and the
 * sender's phone has to upload the file again. Baileys 7.2.4 `downloadMediaMessage` reads both
 * `output.statusCode` (Boom) and numeric `status` before calling `reuploadRequest`; this helper
 * remains as a single-retry fallback if a download rejects with 404/410 without retrying.
 */
function isExpiredMediaAddress(error: unknown): boolean {
  const e = error as { status?: unknown; output?: { statusCode?: unknown } } | null | undefined;
  const status = typeof e?.status === 'number' ? e.status : e?.output?.statusCode;
  return status === 404 || status === 410;
}

/** Whether normalized content of this type has a file to download: its own, or one {@link headerContentOf} finds. */
export function hasBaileysFile(
  normalized: WAMessage['message'],
  contentType: string | undefined,
): normalized is NonNullable<WAMessage['message']> {
  if (!normalized) return false;
  const inHeader = headerContentOf(normalized, contentType);
  return inHeader ? !inHeader.locationMessage : !!contentType && BAILEYS_MEDIA_TYPES.has(contentType);
}

/** The media sub-message of normalized content: its mimetype and declared size. */
export function mediaSubMessage(normalized: NonNullable<WAMessage['message']>, contentType: string | undefined) {
  const inner =
    headerContentOf(normalized, contentType) ?? normalized.documentWithCaptionMessage?.message ?? normalized;
  return (
    inner.imageMessage ??
    inner.instantImageMessage ??
    inner.videoMessage ??
    inner.instantVideoMessage ??
    inner.ptvMessage ??
    inner.audioMessage ??
    inner.documentMessage ??
    inner.stickerMessage
  );
}

/** The marker of a file that is not fetched: what its message says of it. */
export function omittedFile(normalized: NonNullable<WAMessage['message']>, contentType: string | undefined) {
  const file = mediaSubMessage(normalized, contentType) as
    { mimetype?: string | null; fileName?: string | null; fileLength?: unknown } | null | undefined;
  return {
    mimetype: file?.mimetype ?? '',
    filename: file?.fileName ?? undefined,
    omitted: true,
    sizeBytes: coerceDeclaredSize(file?.fileLength),
  };
}

/** Whether the session drops `msg` under STORE_EPHEMERAL_MESSAGES=false, by the timer its content carries. */
function dropsAsEphemeral(msg: WAMessage, ephemeralDuration: number | undefined): boolean {
  return isDroppedEphemeral({
    ephemeralDuration,
    fromMe: msg.key.fromMe === true,
    isStatusBroadcast: msg.key.remoteJid === 'status@broadcast',
  });
}

/**
 * Inbound media download, capping, re-upload gating, and neutral message mapping for BaileysEvents.
 */
export class BaileysInboundMedia {
  private readonly unansweredReuploads = new WeakMap<object, { all: number; requested: number }>();
  /** The one slot of the files somebody asks for, see {@link runRequestedMediaDownload}. */
  private readonly requestedLimiter = new ConcurrencyLimiter(1);

  constructor(private readonly host: BaileysEventsHost) {}

  /**
   * Whether processing `msg` downloads its media: the gates of {@link resolveInboundMedia}, read before
   * the processing starts. True when the module is not loaded yet, which cannot happen once a socket
   * delivers messages, so a slot is never missing for a download.
   */
  plannedMediaDownload(b: typeof BaileysLib | undefined, msg: WAMessage): boolean {
    if (!b) return true;
    const normalized = normalizeBaileysContent(msg.message, b.normalizeMessageContent);
    const contentType = contentTypeOf(normalized, b.getContentType);
    return (
      hasBaileysFile(normalized, contentType) &&
      !isDroppedStatus(msg) &&
      !dropsAsEphemeral(msg, extractBaileysContext(normalized ?? {}).ephemeralDuration) &&
      isMediaDownloadEnabled() &&
      omittedFile(normalized, contentType).sizeBytes <= inboundMediaMaxBytes()
    );
  }

  async mapMessage(
    msg: WAMessage,
    contentType: string | undefined,
    opts?: {
      skipMediaDownload?: boolean;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      isFenced?: () => boolean;
    },
  ): Promise<IncomingMessage> {
    const b = await this.host.loadLib();
    const content = msg.message ?? {};
    // Read body/location/media/context off the NORMALIZED content: a disappearing message
    // (ephemeralMessage), a captioned document (documentWithCaptionMessage) and viewOnce/edited wrappers
    // nest the real payload under an inner message, so the raw wrapper exposes none at top level.
    // Identity no-op when unwrapped.
    const normalized = normalizeBaileysContent(content, b.normalizeMessageContent) ?? content;

    // Body: text first, then media caption, then WhatsApp Business interactive shapes (#562).
    const body = extractBaileysBody(normalized);
    const inHeader = headerContentOf(normalized, contentType);
    const location = inHeader?.locationMessage
      ? extractBaileysLocation(inHeader, 'locationMessage')
      : extractBaileysLocation(normalized, contentType);
    // The quote, the disappearing-messages timer, the mentions and the status styling all come from
    // one region of the content (see BaileysMessageContext).
    const context = extractBaileysContext(normalized);
    // A message the session drops under STORE_EPHEMERAL_MESSAGES=false is neither stored nor announced, so its media
    // is not fetched: the marker stands in, as for any download that is skipped.
    const skipMedia = opts?.skipMediaDownload === true || dropsAsEphemeral(msg, context.ephemeralDuration);
    const media = await this.resolveInboundMedia(msg, contentType, content, b, skipMedia, opts);
    // Commerce ids (order token, product id): the generic path sees an empty body and drops them,
    // and they are the only handle a caller has on the order or the product.
    const commerce = extractBaileysCommerce(normalized, contentType);
    // Button / list / native-flow reply ids: body carries the visible label; this is the stable id.
    const button = extractBaileysButtonReply(normalized, contentType);
    // Prompt choices (Sim/Nao, list rows, ...) offered by a business interactive message.
    const buttons = extractBaileysButtons(normalized, contentType);

    return buildIncomingMessageFromBaileys(
      {
        id: msg.key.id ?? '',
        remoteJid: msg.key.remoteJid!,
        fromMe: msg.key.fromMe === true,
        participant: keyParticipant(msg.key),
        body,
        contentType,
        isPtt: normalized.audioMessage?.ptt === true,
        timestamp: toUnixSeconds(msg.messageTimestamp),
        pushName: msg.pushName ?? undefined,
        selfJid: this.host.normalizedSelfJid(),
        media,
        location,
        quotedMessage: context.quotedMessage,
        order: commerce.order,
        product: commerce.product,
        poll: extractBaileysPoll(normalized),
        button,
        buttons,
        isCatalogShare: isBaileysCatalogShare(normalized),
        ephemeralDuration: context.ephemeralDuration,
        mentionedJids: context.mentionedJids,
        isForwarded: context.isForwarded,
        forwardingScore: context.forwardingScore,
        isAiGenerated: msg.is1PBizBotMessage,
        adReferral: context.adReferral,
        backgroundArgb: context.backgroundArgb,
        font: context.font,
        album: extractBaileysAlbum(content),
        hdCopyOf: extractBaileysHdCopy(content),
      },
      jid => this.host.toNeutralJid(jid),
    );
  }

  /**
   * Download inbound media via a stream, accumulating chunks but ABORTING (destroy + discard) once the
   * running total exceeds `maxBytes`. On that abort it resolves `{ overflowBytes }`, the bytes received
   * when the cap tripped; past the wall-clock deadline it resolves null. Uses
   * `downloadMediaMessage(..., 'stream')` (not the raw `downloadContentFromMessage`) so the library's
   * re-upload hook stays wired, and retries an expired address itself when the library does not; for
   * under-cap media the concatenated buffer is byte-identical to the 'buffer' mode it replaces.
   * `requestedMs`, for a file somebody asked for: what is left of its deadline.
   */
  private async downloadInboundMediaCapped(
    msg: WAMessage,
    maxBytes: number,
    requestedMs?: number,
  ): Promise<Buffer | { overflowBytes: number } | null> {
    const requested = requestedMs !== undefined;
    const timeoutMs = requestedMs ?? inboundMediaTimeoutMs();
    // Hold the stream handle in the outer scope so the timeout can destroy it. A genuine
    // download/read error still rejects (propagating to the caller's catch as before).
    let stream: (AsyncIterable<Buffer> & { destroy?: () => void }) | undefined;
    // AbortController cancels the underlying HTTP fetch (Baileys passes `options.signal` to it) and any
    // pending reuploadRequest when the deadline fires, the byte cap trips, or reading stops early.
    const abort = new AbortController();
    const abortReason = (): Error =>
      abort.signal.reason instanceof Error ? abort.signal.reason : new Error('inbound media download aborted');
    // The timeout can fire before the stream exists (an expired-media re-upload wait, a slow response):
    // the abandoned download must then stop on its own instead of buffering outside the limiter.
    let timedOut = false;
    // Settles the gate task at the deadline. Without it the process-wide slot is held until the body
    // settles, and a fetch stuck before the stream exists (an expired-media re-upload the phone never
    // answers waits with no timeout until the socket closes) would keep that slot for hours, starving
    // every other session's media. Freeing it early is safe: nothing is buffered before the stream
    // exists, and a stream that turns up late is destroyed by the `timedOut` check below.
    let releaseSlot: () => void = () => undefined;
    const deadlinePassed = new Promise<Buffer>(resolve => {
      releaseSlot = () => resolve(Buffer.alloc(0));
    });
    const body = async (): Promise<Buffer | { overflowBytes: number }> => {
      if (timedOut || abort.signal.aborted) {
        return Buffer.alloc(0);
      }
      const b = await this.host.loadLib();
      const source = asFetched(b, msg);
      // The address comes from the sender, and so does a re-upload answer (encrypted with the
      // sender's own media key): both are checked before Baileys fetches them.
      const assertWhatsAppSource = (m: WAMessage): WAMessage => {
        if (!isWhatsAppMediaSource(b, m.message)) {
          throw new Error('Inbound media address is not a WhatsApp media host; not fetched');
        }
        return m;
      };
      assertWhatsAppSource(source);
      const sock = this.host.getSocket();
      // A proxied session must not fetch media around its proxy (#859). Baileys reads the dispatcher
      // from the nested `options`; a top-level one is ignored. Read after the socket: once the session
      // is torn down getSocket() throws, and a dispatcher built then would never be closed.
      const dispatcher = this.host.getFetchDispatcher();
      const channelPlaintext = isPlaintextChannelMedia(b, source);
      let expectedSha256: Buffer | undefined;
      try {
        if (channelPlaintext) {
          expectedSha256 = requireValidFileSha256(channelPlaintext.node.fileSha256);
          const { primaryUrl, fallbackUrl } = resolveChannelMediaUrls(b, channelPlaintext.node);
          const openChannelStream = async (targetUrl: string) => {
            const initialHost = new URL(targetUrl).host;
            const isAllowedRedirect = (next: URL): boolean =>
              next.protocol === 'https:' &&
              !next.username &&
              !next.password &&
              !next.port &&
              (next.host === initialHost || b.isWhatsAppMediaHost(next.hostname));
            const httpOpts = {
              ...(dispatcher ? { dispatcher } : {}),
              signal: abort.signal,
              isAllowedRedirect,
            } as Parameters<typeof b.getHttpStream>[1];
            return (await b.getHttpStream(targetUrl, httpOpts)) as AsyncIterable<Buffer> & {
              destroy?: () => void;
            };
          };
          stream = await openChannelStream(primaryUrl).catch(async (error: unknown) => {
            if (!fallbackUrl || timedOut || abort.signal.aborted || !isExpiredMediaAddress(error)) {
              throw error;
            }
            return openChannelStream(fallbackUrl);
          });
        } else {
          const requestReupload = async (m: WAMessage): Promise<WAMessage> => {
            if (abort.signal.aborted) {
              throw abortReason();
            }
            let onAbort: (() => void) | undefined;
            const unanswered = this.unansweredReuploads.get(sock) ?? { all: 0, requested: 0 };
            const full = unanswered.all >= MAX_UNANSWERED_REUPLOADS;
            if (requested && (full || unanswered.requested >= MAX_UNANSWERED_REQUESTED_REUPLOADS)) {
              throw new EngineTransportError(
                `The phone has not answered earlier requests to upload a file again, so this request did not ask it ` +
                  `for the file of message ${msg.key.id}; ask again once it is online`,
              );
            }
            if (full) {
              throw new Error('Too many media re-uploads are unanswered on this connection; not asking again');
            }
            this.unansweredReuploads.set(sock, unanswered);
            unanswered.all += 1;
            if (requested) unanswered.requested += 1;
            const reupload = (async () => sock.updateMediaMessage(unwrapForMediaDownload(b, m)))();
            // Counted until the library gives the request up, whenever that is. Handled here, so a late rejection
            // after abort never goes unhandled.
            const answered = (): void => {
              unanswered.all -= 1;
              if (requested) unanswered.requested -= 1;
            };
            void reupload.then(answered, answered);
            const updated = await new Promise<WAMessage>((resolve, reject) => {
              onAbort = () => reject(abortReason());
              abort.signal.addEventListener('abort', onAbort, { once: true });
              reupload.then(resolve, reject);
            }).finally(() => {
              if (onAbort) abort.signal.removeEventListener('abort', onAbort);
            });
            if (abort.signal.aborted) {
              throw abortReason();
            }
            return assertWhatsAppSource(updated);
          };
          // One request per download, whether Baileys makes it or the expired-address retry below does.
          let reuploaded: Promise<WAMessage> | undefined;
          const reuploadRequest = (m: WAMessage): Promise<WAMessage> => (reuploaded ??= requestReupload(m));
          const fetchStream = async (m: WAMessage) =>
            (await b.downloadMediaMessage(
              unwrapForMediaDownload(b, m),
              'stream',
              { options: { ...(dispatcher ? { dispatcher } : {}), signal: abort.signal } },
              { logger: createSilentLogger(), reuploadRequest },
            )) as AsyncIterable<Buffer> & { destroy?: () => void };
          // Fallback retry if downloadMediaMessage rejected with 404/410 without invoking reuploadRequest.
          stream = await fetchStream(source).catch(async (error: unknown) => {
            if (reuploaded || !isExpiredMediaAddress(error)) throw error;
            return fetchStream(await reuploadRequest(source));
          });
        }
        if (timedOut || abort.signal.aborted) {
          stream.destroy?.();
          return Buffer.alloc(0);
        }

        const chunks: Buffer[] = [];
        let total = 0;
        const sha256 = expectedSha256 ? createHash('sha256') : undefined;
        for await (const chunk of stream) {
          if (timedOut || abort.signal.aborted) {
            break;
          }
          total += chunk.length;
          if (total > maxBytes) {
            abort.abort(new Error('inbound media download exceeded size cap'));
            stream.destroy?.();
            return { overflowBytes: total };
          }
          sha256?.update(chunk);
          chunks.push(chunk);
        }
        if (timedOut || abort.signal.aborted) {
          stream.destroy?.();
          return Buffer.alloc(0);
        }
        if (expectedSha256 && sha256) {
          const actualSha256 = sha256.digest();
          if (!timingSafeEqual(actualSha256, expectedSha256)) {
            throw new Error('Channel media fileSha256 mismatch; refusing unverified plaintext');
          }
        }
        return Buffer.concat(chunks);
      } finally {
        if (!abort.signal.aborted) {
          abort.abort();
        }
      }
    };
    // The wait for the process-wide gate sits inside the deadline below, so a contended gate cannot
    // hold this session's inbound handler longer than MEDIA_DOWNLOAD_TIMEOUT_MS.
    const download = (requested ? runRequestedMediaDownload : runUnderGlobalMediaGate)(() => {
      const run = body();
      // The abandoned body can still reject later (the socket closing under a re-upload wait).
      run.catch(() => undefined);
      return Promise.race([run, deadlinePassed]);
    });

    // A slow/trickling sender never trips the byte cap, so without a deadline it pins a concurrency
    // slot (and, on Baileys, the whole inbound handler) indefinitely. On timeout, abort the signal
    // before destroying the stream so pre-header fetches and pending re-uploads cancel immediately.
    return withInboundDownloadTimeout(download, timeoutMs, () => {
      timedOut = true;
      abort.abort(new Error('inbound media download timed out'));
      stream?.destroy?.();
      releaseSlot();
    });
  }

  /**
   * The file of a message the session keeps, fetched because it was asked for, or an error that says why there is
   * none, where {@link resolveInboundMedia} answers the omitted marker. The wait for a download slot counts toward the
   * deadline, and a download whose turn comes after it is not started, as nobody is left to read it. `declared` is the
   * marker of the message (see {@link mapMessage}): what the sender said of the file.
   */
  async downloadFile(msg: WAMessage, declared: IncomingMessage['media']): Promise<MessageMediaFile> {
    const messageId = msg.key.id ?? '';
    const maxBytes = inboundMediaMaxBytes();
    if ((declared?.sizeBytes ?? 0) > maxBytes) throw fileOverCapError(messageId);
    const timeoutMs = inboundMediaTimeoutMs();
    const deadline = Date.now() + timeoutMs;
    let file: Awaited<ReturnType<BaileysInboundMedia['downloadInboundMediaCapped']>>;
    try {
      file = await withInboundDownloadTimeout(
        this.requestedLimiter.run(async () => {
          const left = deadline - Date.now();
          return left > 0 ? this.downloadInboundMediaCapped(msg, maxBytes, left) : null;
        }),
        timeoutMs,
      );
    } catch (error) {
      // Still expired after the one request to upload it again: the phone has no copy, or a channel has no phone to ask.
      if (isExpiredMediaAddress(error)) throw new MessageMediaGoneError(messageId);
      // The phone was not asked, and the error says why.
      if (error instanceof EngineTransportError) throw error;
      this.host.logger.warn('Download of the file of a stored message failed', {
        msgId: messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw downloadFailedError(messageId);
    }
    if (file && !Buffer.isBuffer(file)) throw fileOverCapError(messageId);
    if (!file?.length) throw downloadFailedError(messageId);
    return { mimetype: declared?.mimetype ?? '', filename: declared?.filename, data: file.toString('base64') };
  }

  /**
   * Resolve the media payload of an inbound message: the omitted marker when the download is skipped
   * or disabled, the same marker when the declared size trips the pre-download gate, otherwise the
   * capped stream-download. Impure by nature (it downloads, logs and reads env), so it stays beside
   * {@link downloadInboundMediaCapped} rather than moving to the pure mapper module.
   *
   * `skipMediaDownload` is a plain boolean so the `||` keeps its short-circuit order:
   * `isMediaDownloadEnabled()` reads `process.env` at call time and must not run when skip is set.
   */
  private async resolveInboundMedia(
    msg: WAMessage,
    contentType: string | undefined,
    content: NonNullable<WAMessage['message']>,
    b: typeof BaileysLib,
    skipMediaDownload: boolean,
    room?: { ticket?: InboundTicket; yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>; isFenced?: () => boolean },
  ): Promise<IncomingMessage['media']> {
    // normalizeBaileysContent unwraps documentWithCaptionMessage / viewOnceMessage / ephemeralMessage /
    // lottieStickerMessage so we reach the inner media sub-message (needed BEFORE download for the
    // declared-size pre-gate).
    const normalizedContent = normalizeBaileysContent(content, b.normalizeMessageContent) ?? content;
    if (!hasBaileysFile(normalizedContent, contentType)) {
      return undefined;
    }
    const { mimetype, filename, sizeBytes: declared } = omittedFile(normalizedContent, contentType);

    // The outbound "sent" echo passes skipMediaDownload: the API caller already holds the media and
    // the REST send path persists it, so re-downloading it here would buy nothing. This is where
    // Baileys deliberately diverges from wwjs, whose echo does download the payload
    // (wwebjs-message-events.ts) because a phone-composed send has no other source for it.
    if (skipMediaDownload || !isMediaDownloadEnabled()) {
      // Emit the omitted marker so the media field is present (webhook/n8n/dashboard contract).
      // mimetype is available pre-download from the message content.
      return { mimetype, filename, omitted: true, sizeBytes: declared };
    }

    const maxBytes = inboundMediaMaxBytes();

    if (declared > maxBytes) {
      // Pre-download gate: an honest over-cap sender's media is never decrypted into heap at all.
      // Baileys does not check the decrypted bytes against the declared size, so a sender can
      // understate it; the streaming abort below is the bound for that case.
      this.host.logger.warn('Inbound media declared size exceeds MEDIA_DOWNLOAD_MAX_BYTES; skipped download', {
        msgId: msg.key.id,
        sizeBytes: declared,
      });
      return { mimetype, filename, omitted: true, sizeBytes: declared };
    }

    try {
      // Where payloads wait for their rows (PostgreSQL), download only into a slot of the session's
      // room, held until the row is written. The inbound limiter slot is given up while waiting, so
      // other chats' messages keep flowing. No room in time: the marker, and nothing downloaded.
      const ticket = room?.ticket;
      if (ticket) {
        const granted = ticket.reserve();
        const yieldSlot = room?.yieldSlot ?? (<R>(fn: () => Promise<R>) => fn());
        if (!(granted === true || (granted !== false && (await yieldSlot(() => granted))))) {
          this.host.logger.warn('No room for inbound media within the wait; emitting the omitted marker', {
            msgId: msg.key.id,
            sizeBytes: declared,
          });
          return { mimetype, filename, omitted: true, sizeBytes: declared };
        }
      }
      // Stream-download with a running-total abort so a sender who understates fileLength still
      // can't materialise an over-cap blob. Bound concurrent media downloads through inboundLimiter
      // here (after ticket.reserve()) so non-media traffic never queues behind downloads.
      const buf = await this.host.inboundLimiter.run(async () => {
        if (ticket?.revoked) return undefined;
        return this.downloadInboundMediaCapped(msg, maxBytes);
      });
      if (buf === undefined) {
        return { mimetype, filename, omitted: true, sizeBytes: declared };
      }
      if (buf === null) {
        // Nothing proves the real size, so report the declared one, as the failure branch below does.
        this.host.logger.warn('Inbound media download passed MEDIA_DOWNLOAD_TIMEOUT_MS; emitting omitted marker', {
          msgId: msg.key.id,
          sizeBytes: declared,
        });
        return { mimetype, filename, omitted: true, sizeBytes: declared };
      }
      if (!Buffer.isBuffer(buf)) {
        // The bytes received are a lower bound above the cap; the declared size passed the pre-gate, so
        // it is smaller and says nothing here.
        const sizeBytes = buf.overflowBytes;
        this.host.logger.warn('Inbound media download exceeded MEDIA_DOWNLOAD_MAX_BYTES; emitting omitted marker', {
          msgId: msg.key.id,
          sizeBytes,
        });
        return { mimetype, filename, omitted: true, sizeBytes };
      }
      // capInboundMedia is the last line (lazy base64, never persist/webhook/broadcast an over-cap
      // blob); the real heap bound is the pre-gate + streaming abort + concurrency limiter.
      return capInboundMedia({
        mimetype,
        filename,
        sizeBytes: buf.byteLength,
        toBase64: () => buf.toString('base64'),
      });
    } catch (err) {
      // A download failure yields the omitted marker, never a propagated throw: the media field stays
      // present, matching the skip/pre-gate/abort exits above. The declared size is the honest number
      // here: the download never completed, so no measured size exists.
      const closed = err instanceof Error && err.message.startsWith('ConcurrencyLimiter closed');
      if (closed && room?.isFenced?.()) {
        return { mimetype, filename, omitted: true, sizeBytes: declared };
      }
      this.host.logger.warn(
        closed
          ? 'Inbound media limiter closed during teardown; emitting the omitted marker'
          : 'Inbound media download failed; emitting the omitted marker',
        {
          ...(closed ? {} : { error: err instanceof Error ? err.message : String(err) }),
          msgId: msg.key.id,
        },
      );
      return { mimetype, filename, omitted: true, sizeBytes: declared };
    }
  }
}
