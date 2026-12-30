import { assertBuildableId, queryLidPhone } from './baileys-identity-query';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import type { StoredChange } from './baileys-events';
import type { OwnChatWriteField } from './baileys-session-store';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type {
  AnyMessageContent,
  MiscMessageGenerationOptions,
  WAMediaUploadFunction,
  WAMessage,
  WAMessageKey,
  WASocket,
} from '@whiskeysockets/baileys';
import { generateSafeLinkPreview } from './safe-link-preview';
import {
  AlbumProgress,
  CallLinkType,
  CustomLinkPreview,
  ChatState,
  ContactCard,
  EngineEventCallbacks,
  FoundMessageMedia,
  IncomingMessage,
  LocationInput,
  MediaInput,
  MessageMediaFile,
  MessageResult,
  MessageType,
  PollInput,
  InteractiveButton,
  Product,
  Quotable,
} from '../interfaces/whatsapp-engine.interface';
import { wmexRefusalCode } from './baileys-channels';
import { refusedStatusCode, toEngineParticipants } from './baileys-groups';
import { findSelfParticipant } from './baileys-group-mapper';
import { buildVCard, stripLineBreaks } from './vcard';
import {
  BAILEYS_NON_CONTENT_TYPES,
  PROTOCOL_NOISE_KEYS,
  baileysChatJid,
  contentTypeOf,
  extractBaileysContext,
  extractBaileysRawPoll,
  isBaileysAlbumHeader,
  isBaileysCatalogShare,
  mapBaileysMessageType,
  mapBaileysStatus,
  normalizeBaileysContent,
  UNOPENED_WRAPPERS,
  resolveBaileysButtonClick,
  setBaileysText,
  storedKeyInChatPersisted,
  withoutFastRatchetDistribution,
} from './baileys-message-mapper';
import { assertPollOpen, pollOptionNotFoundError } from './message-mapper';
import { messageSecretOf } from './baileys-secret-payload';
import { LINK_PREVIEW_THUMBNAIL_MAX_BYTES, loadRemoteMediaBuffer } from '../../common/media/load-remote-media';
import { filenameFromUrl } from '../../common/media/media-url';
import {
  BadRequestException,
  InternalServerErrorException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { hasBaileysFile } from './baileys-inbound-media';
import { inboundMediaMaxBytes, noFileError } from './inbound-media-cap';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import { type createLogger } from '../../common/services/logger.service';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import {
  EngineNotSentError,
  markNeverWritten,
  markNothingSent,
  markOutcomeUnknown,
  provesNothingSent,
} from '../../common/errors/engine-not-sent.error';
import {
  canBePhoneNumber,
  isChannelJid,
  parseWaId,
  phoneDigits,
  sendChatId,
  toNeutralJid,
  userPart,
  whatsappWebBuildsWid,
} from '../identity/wa-id';
import {
  BAILEYS_QUERY_BUDGET_MS,
  acceptedByWhatsApp,
  confirmedWrite,
  guardLookup,
  isUnansweredQuery,
  listenForAnswer,
  withQueryDeadline,
} from './baileys-query-deadline';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { describeAudio, describeVideo } from './baileys-audio-probe';

/**
 * Messaging-domain operations extracted from BaileysAdapter. The adapter keeps the public
 * methods as thin forwarders and injects this narrow host surface via closures, so the
 * delegate never touches lifecycle state directly.
 */
export interface BaileysMessagingHost {
  /** This session's egress proxy URL (snapshotted at session start), or undefined when direct. */
  sessionProxyUrl(): string | undefined;
  ensureReady(): void;
  /** Post-ensureReady socket handle — call host.ensureReady() first. */
  getSocket(): WASocket;
  /** The live socket, or null once a stop or logout has torn it down. */
  getSocketOrNull(): WASocket | null;
  readonly logger: ReturnType<typeof createLogger>;
  toNeutralJid(jid: string): string;
  toEngineJid(jid: string): string;
  findPersistedLidPhone?(jid: string): Promise<string | null>;
  normalizedSelfJid(): string;
  /** The chat's cached disappearing-messages timer (#473), or undefined when none is known. */
  getEphemeralExpiration(chatId: string): number | undefined;
  /** Baileys timestamps are `number | Long`; normalize to unix seconds. */
  toUnixSeconds(ts: number | string | { toNumber(): number } | null | undefined): number;
  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  loadLib(): Promise<typeof BaileysLib>;
  /** Persist a just-sent message to the store; undefined when no store is configured. */
  putStoredMessage(msg: WAMessage): Promise<void> | undefined;
  /** Make a just-sent message the chat's last-message preview and sort time (its echo is skipped). */
  recordMessage(msg: WAMessage, type?: MessageType): void;
  /** Replace the chat preview's text when the message is still the chat's last one (edit, or '' once deleted). */
  recordMessageEdit(chatId: string, messageId: string, text: string, type?: MessageType): void;
  /** Record the id of a message this session just sent, so its library echo is recognised as ours. */
  rememberOwnSend(id: string | null | undefined): void;
  /** An id for a change that is about to go out, recorded so that its library echo and its receipts are skipped. */
  newChangeId(): Promise<string>;
  /** Keep a change that went out, for a device that cannot read it and asks again: the store holds messages alone. */
  rememberOwnChange?(change: WAMessage): void;
  /** Announce a change WhatsApp accepted, as one the account makes on another device is announced. */
  announceOwnChange(change: WAMessage): void;
  /** Look up a previously-seen message from the store (the reply/forward/react/delete handle). */
  getStoredMessage(messageId: string): Promise<WAMessage | null> | undefined;
  /** Rewrite a stored message in place (see BaileysMessageStore.update); undefined without a store. */
  updateStoredMessage(messageId: string, change: (stored: WAMessage) => WAMessage | null): Promise<void> | undefined;
  /** Keep a change of a stored copy the store refused, to apply once it answers (see BaileysEventsHost). */
  keepStoredChange?(messageId: string, changeId: string, change: StoredChange): void;
  /** How many times the account was unlinked and its stored state cleared (see BaileysEventsHost). */
  accountClears?(): number;
  /** A star or a delete-for-me of a message of the chat keyed to `jid` is about to go out (see BaileysContactsHost). */
  noteOwnChatWrite?(jid: string, field: OwnChatWriteField): void;
  /** Whether this message was deleted for everyone, even where the stored copy does not show it yet. */
  wasDeletedForEveryone(messageId: string): boolean;
  /** Record a delete for everyone this session just made (see wasDeletedForEveryone). */
  markDeletedForEveryone(messageId: string): void;
  /** Give this message to nobody any more, unless its deletion fails (see BaileysResendGuard.withdraw). */
  withdraw?(messageId: string, deletion: Promise<unknown>): void;
  /** The text of an edit of this message the stored copy with key `target` does not show yet, if any. */
  pendingEditOf(messageId: string, target: WAMessageKey): string | undefined;
  /** Remember a lid<->phone pair the socket resolved, so later reads do not have to ask again. */
  recordLidMapping(lid: string, pn: string, isReported?: boolean): void;
  /** The currently-registered onMessageCreate callback, if any (assigned at initialize()). */
  getOnMessageCreate(): EngineEventCallbacks['onMessageCreate'];
  /** Map a WAMessage to its neutral shape (the adapter's inbound mapper). */
  mapMessage(
    msg: WAMessage,
    contentType: string | undefined,
    opts?: { skipMediaDownload?: boolean },
  ): Promise<IncomingMessage>;
  /** Download the file of a stored message (see BaileysInboundMedia.downloadFile). */
  downloadFile(msg: WAMessage, declared: IncomingMessage['media']): Promise<MessageMediaFile>;
}

/** RIFF….WEBP magic. Sniffed from the bytes, because the declared label may be the DTO's placeholder. */
function isWebpBuffer(data: Buffer): boolean {
  return (
    data.length > 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

/**
 * Sticker payloads must BE WebP, not merely be called WebP.
 *
 * Baileys stamps the label unconditionally — `prepareWAMessageMedia` applies
 * `if (!uploadData.mimetype) uploadData.mimetype = MIMETYPE_MAP[mediaType]` with
 * `MIMETYPE_MAP.sticker = 'image/webp'` (Utils/messages.js) — and transcodes nothing. So
 * a PNG handed over here is published as a stickerMessage whose declared type contradicts its bytes,
 * and the send still reports success. whatsapp-web.js has no such gap: `sendMediaAsSticker: true`
 * routes through `Util.formatToWebpSticker`, which converts `image/*` and throws for anything else.
 *
 * An input that is already WebP is passed through BYTE-IDENTICAL: re-encoding an existing sticker
 * would strip the WebP EXIF sticker-pack metadata and change its size.
 *
 * `{ animated: true }` is not optional — without it sharp silently keeps only the first frame, which
 * would reintroduce the same quiet-corruption this function exists to remove.
 */
/**
 * Load the deferred `sharp` binary, mapping a LOAD failure to a 500 rather than the decode path's 400.
 * A native-binary load failure (older CPU, stripped/musl image, missing prebuilt) is a host capability
 * gap: a valid PNG would hit it too, so reporting it as a 400 tells the caller their image is malformed.
 * Every caller loads it before anything is written, so the 500 carries markNothingSent.
 */
export async function loadSharp() {
  try {
    return (await import('sharp')).default;
  } catch (error) {
    throw markNothingSent(
      new InternalServerErrorException(
        `Sticker conversion is unavailable: sharp could not load (${error instanceof Error ? error.message : String(error)}).`,
      ),
    );
  }
}

/**
 * Refuse SVG input process-wide. OpenWA never needs it, yet a sticker and the thumbnail of every outbound
 * image hand caller-supplied bytes to sharp, which autodetects SVG and parses it with librsvg: a native
 * decoder with a memory-safety record that is the largest attack surface on those two routes. The block is
 * libvips state shared by every importer of sharp, Baileys included, so it has to be set before the first
 * decode and not by the first sticker. Best effort: a sharp that cannot load has nothing to block, and the
 * routes that need it report that themselves (see loadSharp).
 */
export async function blockSvgDecoding(): Promise<void> {
  try {
    (await import('sharp')).default.block({ operation: ['VipsForeignLoadSvg'] });
  } catch {
    // sharp could not load, so there is no decoder to block.
  }
}

/**
 * Refuse a picture the image decoder cannot read, before Baileys hands it to that decoder: its own
 * conversion rejects such a file with an error nothing maps, which reached the client as a 500. An SVG is
 * one since blockSvgDecoding, and so is a file that is no image at all. Only the header is read. A sharp
 * that cannot load is left to the library, which reports that itself. The 400 is raised before anything
 * reaches WhatsApp, so it carries markNothingSent.
 */
/**
 * Conservative input pixel cap (~50 MP) passed to sharp to block decompression bombs (tiny encoded
 * files that expand to multi-hundred-MB raw pixel buffers) while allowing high-resolution photos
 * and normal animated stickers.
 */
export const IMAGE_MAX_INPUT_PIXELS = 50_000_000;

export async function assertReadableImage(data: Buffer): Promise<void> {
  const sharp = await import('sharp').then(
    module => module.default,
    () => undefined,
  );
  if (!sharp) return;
  try {
    await sharp(data, { limitInputPixels: IMAGE_MAX_INPUT_PIXELS }).metadata();
  } catch (error) {
    throw markNothingSent(
      new BadRequestException(
        `The picture could not be read as an image (SVG is not accepted): ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

/**
 * Animation frames a sticker conversion accepts: a 10-second animation at 50 fps. Each frame is
 * resized and encoded at 512x512 (a few ms apiece), so cost is linear in the frame count, and a
 * GIF of 1x1 frames packs tens of thousands of them into well under a megabyte.
 */
export const MAX_STICKER_FRAMES = 500;

/**
 * Image conversions (stickers and link preview images) running at once, process-wide. Each sharp call
 * (a sticker's frame scan, then the pipeline) holds a libuv threadpool worker (4 by default) for its
 * whole run, and that pool also serves fs, dns.lookup, crypto and zlib.
 */
const IMAGE_CONVERSION_MAX_QUEUED = 16;

const imageConversions = new ConcurrencyLimiter(2, IMAGE_CONVERSION_MAX_QUEUED);

/**
 * Re-encode a link preview image as the JPEG Baileys labels it (it stamps image/jpeg on any input),
 * fitted inside 1280x1280 without enlarging and turned upright by its EXIF orientation, so a
 * multi-megabyte original is not what every recipient downloads. JPEG has no alpha, so transparency
 * becomes white rather than libvips' default black. The decode reads the whole file, which refuses a
 * truncated or corrupt one that a header read lets through.
 */
async function toPreviewJpeg(data: Buffer): Promise<Buffer> {
  // A sharp that cannot load uploads the original as it is, as before this re-encode existed.
  const sharp = await loadSharp().catch(() => undefined);
  if (!sharp) return data;
  try {
    return await imageConversions.run(() =>
      sharp(data, { limitInputPixels: IMAGE_MAX_INPUT_PIXELS })
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer(),
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'ConcurrencyLimiter queue full') {
      throw markNothingSent(new ServiceUnavailableException('Image conversion queue is full; retry shortly'));
    }
    throw markNothingSent(
      new BadRequestException(
        `The picture could not be read as an image (SVG is not accepted): ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

async function toWebpSticker(data: Buffer, mimetype: string): Promise<Buffer> {
  if (isWebpBuffer(data)) {
    return data;
  }
  const mediaType = mimetype.split(';', 1)[0].trim().toLowerCase();
  if (!mediaType.startsWith('image/')) {
    // Deliberately a 400 rather than EngineNotSupportedError: the capability IS supported, this
    // particular payload cannot become a sticker. A 501 would report the wrong thing and would also
    // make the row look unavailable to the parity gate's throw-scan. Like every refusal here it comes
    // before anything reaches WhatsApp, so it carries markNothingSent.
    throw markNothingSent(
      new BadRequestException(
        `A sticker must be a WebP image, or an image this gateway can convert to one. Received '${mimetype}'.`,
      ),
    );
  }
  // Imported lazily so an unusable `sharp` (a native binary that will not build or load on an older
  // CPU, a stripped image) degrades ONLY this one Baileys sticker route instead of killing the whole
  // gateway at boot. `sharp` sits at the top of a module the built-in engine loads unconditionally, so
  // an eager import made a single optional capability a hard boot requirement on both engines. Same
  // deferral the adapters already use for the engine libraries themselves.
  const sharp = await loadSharp();
  try {
    const image = sharp(data, { animated: true, limitInputPixels: IMAGE_MAX_INPUT_PIXELS });
    return await imageConversions.run(async () => {
      // Counting frames only scans the file, so an oversized animation is refused before any decode.
      // The scan still runs on the threadpool and grows faster than the frame count, so it holds the
      // same slot as the pipeline.
      const { pages = 1 } = await image.metadata();
      if (pages > MAX_STICKER_FRAMES) {
        throw markNothingSent(
          new BadRequestException(
            `The sticker animation has ${pages} frames; at most ${MAX_STICKER_FRAMES} can be converted.`,
          ),
        );
      }
      return image
        .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp()
        .toBuffer();
    });
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    if (error instanceof Error && error.message === 'ConcurrencyLimiter queue full') {
      throw markNothingSent(new ServiceUnavailableException('Image conversion queue is full; retry shortly'));
    }
    // Bytes that do not decode as the image they claim to be. Refuse before the socket rather than
    // ship them mislabelled: that is the whole point.
    throw markNothingSent(
      new BadRequestException(
        `The sticker image could not be converted to WebP: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

/** Fetched Content-Types that say nothing about the bytes (a missing header reads as ''). */
const GENERIC_FETCHED_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

/**
 * Resolve a MediaInput's data (Buffer | base64 string | http(s) URL) to bytes + mimetype, and to the name the URL gives.
 *
 * `sessionProxyUrl` is this session's egress proxy, which the URL fetch leaves through (#1626). It
 * is required, not optional, so a new call site cannot fetch direct on a proxied session by omission.
 *
 * `fallbackType` is the kind's default (image/jpeg, video/mp4, audio/mpeg, application/octet-stream for a
 * document), used for a URL whose type neither the caller nor the host names. A document needs one too:
 * Baileys labels a document with an empty type as application/pdf.
 *
 * `maxBytes` lowers the media cap for this one blob (a photo of an album with little of its total left): a URL is
 * capped while it streams, and a Buffer or base64 by its decoded size.
 */
export async function resolveMediaBuffer(
  media: MediaInput,
  sessionProxyUrl: string | undefined,
  fallbackType?: string,
  opts: { maxBytes?: number } = {},
): Promise<{ data: Buffer; mimetype: string; filename?: string }> {
  const { maxBytes } = opts;
  const refuseOver = (bytes: number) => {
    if (maxBytes !== undefined && bytes > maxBytes) {
      throw markNothingSent(new PayloadTooLargeException(`Media exceeds the ${maxBytes}-byte limit`));
    }
  };
  if (Buffer.isBuffer(media.data)) {
    refuseOver(media.data.length);
    return { data: media.data, mimetype: media.mimetype };
  }
  if (/^https?:\/\//i.test(media.data)) {
    const fetched = await (maxBytes === undefined
      ? loadRemoteMediaBuffer(media.data, sessionProxyUrl)
      : loadRemoteMediaBuffer(media.data, sessionProxyUrl, { maxBytes }));
    // A generic placeholder mimetype (buildMediaInput's 'application/octet-stream' default when the
    // caller supplied none) carries no real signal, so the fetched Content-Type decides. That header
    // is taken as the host sent it, not sniffed from the bytes, so a missing or generic one is no
    // better than the placeholder and the kind's default stands in. This serves URL-based sends where
    // the caller has no mimetype to pass through the conversation-send facade (e.g. chatwoot-adapter
    // outbound relay).
    const callerMimetype = media.mimetype && media.mimetype !== 'application/octet-stream' ? media.mimetype : null;
    const unknown = fallbackType !== undefined && GENERIC_FETCHED_TYPES.has(fetched.mimetype.toLowerCase());
    return {
      data: fetched.data,
      mimetype: callerMimetype ?? (unknown ? fallbackType : fetched.mimetype),
      filename: filenameFromUrl(media.data),
    };
  }
  refuseOver(Buffer.byteLength(media.data, 'base64'));
  return { data: Buffer.from(media.data, 'base64'), mimetype: media.mimetype };
}

/** Baileys' DisconnectReason.connectionClosed, read without loading the library. */
const CONNECTION_CLOSED = 428;

/** What Baileys says, before writing anything, of a message it could encrypt for no device of the recipient. */
export const ALL_ENCRYPTIONS_FAILED = 'All encryptions failed';

/**
 * What a send answers 409 when its socket was replaced or stopped while the message was being written. The frame may
 * already be on the wire, so unlike the refusal of a send that sent nothing, it does not say to send it again.
 */
export const CONNECTION_LOST_DURING_SEND_MESSAGE =
  'The WhatsApp connection was replaced or stopped while the message was being sent, and it may or may not have ' +
  'been sent. Check the chat before sending it again.';

/** The same window for a status post, which is written to status@broadcast and takes no idempotency key. */
export const CONNECTION_LOST_DURING_STATUS_POST =
  'The WhatsApp connection was replaced or stopped while the status was being posted, and it may or may not have ' +
  'been published. Check your status before posting it again.';

/** The same window for the revoke of a status. */
export const CONNECTION_LOST_DURING_STATUS_REVOKE =
  'The WhatsApp connection was replaced or stopped while the status was being revoked, and it may or may not have ' +
  'been removed. Check your status before deleting it again.';

/** The same window for a reaction to a message, an edit, a delete, a pin or a vote, which is a change to a message. */
export const CONNECTION_LOST_DURING_MESSAGE_CHANGE =
  'The WhatsApp connection was replaced or stopped while the change was being written, and it may or may not have ' +
  'been applied. Check the chat before repeating it.';

/** How long after it was sent WhatsApp applies an edit of a message. */
const EDIT_WINDOW_SECONDS = 20 * 60;

/** How long after it was sent WhatsApp deletes a message for everyone. */
const REVOKE_WINDOW_SECONDS = 2.5 * 24 * 60 * 60;

/**
 * Give a WhatsApp throttle or timeout answer (WA code 429 or 408) its retryable 503 instead of letting
 * the raw Boom surface as a 500. `sendMessage` awaits several IQs before it relays the message (group
 * roster, devices, sessions) and nothing after the relay awaits a result, so a numeric code here is a
 * query WhatsApp turned away: a 429 provably sent nothing.
 *
 * A connection that closed under the send is the other provable case, as long as the message stanza
 * stays the last thing a send awaits (baileys-send-stanza-last.spec.ts pins that against the library):
 * Baileys refuses a write on a socket that is not open with `Boom('Connection Closed', 428)` before
 * encoding anything, and a query still pending when the WebSocket closes rejects with the bare close
 * code. Either way nothing reached WhatsApp, so it is EngineNotSentError, which a retry may repeat.
 * Every other failure keeps its answer: a write the socket itself failed may have left. Two are known to come before the
 * write (markNeverWritten): one with a code, the 408 included, which is WhatsApp's no to a lookup, such as the 403 or
 * 404 for a group the account has left, and a message that could be encrypted for no device.
 *
 * A query WhatsApp never answered (isUnansweredQuery) is EngineNotSentError too: every query a send makes is one of those
 * awaited before the stanza is written, so the lookup of the recipient's devices, keys or group members failed and
 * nothing went out.
 */
export function mapSendRefusal(error: unknown): unknown {
  if (isUnansweredQuery(error)) {
    return new EngineNotSentError('WhatsApp did not answer a lookup of the recipient the send depends on');
  }
  const code = refusedStatusCode(error);
  if (code === 429) return new EngineThrottledError('WhatsApp rate-limited the send (code 429)');
  if (code === 408) {
    return markNeverWritten(new EngineTransportError('WhatsApp timed out a query the send depends on (code 408)'));
  }
  const boom = error as { isBoom?: unknown; message?: unknown; output?: { statusCode?: unknown } } | null;
  if (typeof error === 'number' || (boom?.isBoom === true && boom.output?.statusCode === CONNECTION_CLOSED)) {
    return new EngineNotSentError('The WhatsApp connection closed before the message was sent');
  }
  return code !== undefined || boom?.message === ALL_ENCRYPTIONS_FAILED ? markNeverWritten(error) : error;
}

/**
 * The failure of a send whose socket the session replaced or dropped while the send ran (a reconnect, a stop or a
 * logout); `mapped` is the same failure as the send maps it on a socket still in place. Baileys `end()` removes the
 * close listeners before it closes the socket, so a lookup still pending rejects only at the library's 60 s query
 * timeout, often after the swap. A failure that proves the write was never reached keeps its answer, so a keyed send
 * frees its Idempotency-Key; any other may follow the write and is the not-ready 409 that says `lost`.
 */
export function failureAfterSwap(error: unknown, mapped: unknown, lost: string): unknown {
  // An upload that failed on a socket since replaced or stopped still sent nothing: the write was never reached.
  if (provesNothingSent(error)) return markNothingSent(new EngineNotReadyError());
  // A throttle turned the request away before it ran, as it does on a socket still in place.
  if (provesNothingSent(mapped) || mapped instanceof EngineThrottledError) return mapped;
  return markOutcomeUnknown(new EngineNotReadyError(lost));
}

/** Baileys' message for a channel acknowledgement that carried an error: the Boom's status is WhatsApp's code. */
export const CHANNEL_CHANGE_REJECTED = 'Server rejected the message';

/** What Baileys says, before writing anything, of a channel delete or reaction that names no server id for the post. */
export const CHANNEL_DELETE_NEEDS_SERVER_ID = 'Channel deletes require the original server ID';
export const CHANNEL_REACTION_NEEDS_SERVER_ID = 'Channel reactions require the original server ID';

/**
 * The failure of a channel message edit, delete or reaction. Since Baileys 7.1 one waits for WhatsApp's acknowledgement AFTER
 * writing the change (`newsletterMutation`), so a connection that closed and an acknowledgement that never came prove
 * nothing either way. What the acknowledgement says is WhatsApp's verdict, and a refused change was not applied.
 * Baileys also turns a change away unwritten, with a 409 of its own, while an earlier change of the same message
 * still waits for its acknowledgement.
 */
export function mapChannelChangeFailure(error: unknown): unknown {
  if (isUnansweredQuery(error)) return mapSendRefusal(error);
  const boom = error as { isBoom?: unknown; message?: unknown; output?: { statusCode?: unknown } } | null;
  const status = boom?.isBoom === true ? boom.output?.statusCode : undefined;
  const rejected = boom?.message === CHANNEL_CHANGE_REJECTED && typeof status === 'number';
  if (status === 409 && !rejected) {
    return new EngineNotSentError(
      'An earlier change of this channel message is still waiting for WhatsApp to confirm it',
    );
  }
  const text = typeof boom?.message === 'string' ? boom.message : '';
  if (
    status === 400 &&
    (text.startsWith(CHANNEL_DELETE_NEEDS_SERVER_ID) || text.startsWith(CHANNEL_REACTION_NEEDS_SERVER_ID))
  ) {
    return new EngineNotSentError(
      "The gateway does not hold this channel post's server id, which a delete or a reaction needs and WhatsApp sends " +
        'with its acknowledgement of the post. Retry shortly after posting; a post made before the gateway kept the ' +
        'id cannot be deleted or reacted to from here',
    );
  }
  const code = refusedStatusCode(error) ?? (rejected ? status : undefined);
  if (code === 429) return new EngineThrottledError('WhatsApp rate-limited the channel message change (code 429)');
  if (code !== undefined && code !== 408 && (rejected || (code >= 400 && code < 500))) {
    return new EngineRefusedError(`WhatsApp refused the channel message change (code ${code})`);
  }
  if (typeof error === 'number' || status === CONNECTION_CLOSED || status === 408 || code === 408) {
    return new EngineTransportError('WhatsApp did not confirm the channel message change, which may have been applied');
  }
  return error;
}

/**
 * The `upload` option of a send. Baileys awaits the upload while it builds the message, before `relayMessage` hands
 * anything to WhatsApp, and it spreads the caller's options last, so this stands in for its own. A failure of it (the
 * media host refusing every attempt) therefore sent nothing, and the error carries markNothingSent: a keyed send frees
 * its Idempotency-Key, a paced one gives its admission back, and the send breaker does not count it. The send's refusal
 * mapping still runs on the error, so a throttle, a closed connection or a media query WhatsApp never answered
 * (isUnansweredQuery: not sent) answers as it does anywhere else, and a WhatsApp 408 code stays unproven as elsewhere.
 */
export function uploadBeforeRelay(sock: WASocket): WAMediaUploadFunction {
  return async (filePath, options) => {
    try {
      return await sock.waUploadToServer(filePath, options);
    } catch (error) {
      throw markNothingSent(error);
    }
  };
}

/** Max cached positive onWhatsApp recipient resolutions per session (LRU evicted at cap). */
const NUMBER_ID_CACHE_MAX_ENTRIES = 5000;
/** Positive TTL for cached onWhatsApp recipient resolutions used on outbound sends. */
const NUMBER_ID_CACHE_TTL_MS = 15 * 60_000;
/** Max phone/LID pairs a session remembers having asked WhatsApp about; past it the one asked about longest ago goes. */
const LID_CONFIRMATION_MAX_ENTRIES = 5000;
/** Max confirmations waiting their turn behind the one whose query is out. */
const LID_CONFIRMATION_MAX_QUEUED = 1000;
/** How long a pair is not asked about again after a send asked, whatever the answer was. */
const LID_CONFIRMATION_TTL_MS = 15 * 60_000;

function isInvalidRecipientSendError(error: unknown): boolean {
  if (error instanceof RecipientUnreachableError) return true;
  const code = refusedStatusCode(error);
  if (code === 400 || code === 404) return true;
  const err = error as { status?: unknown; statusCode?: unknown; output?: { statusCode?: unknown } } | null | undefined;
  const status = err?.output?.statusCode ?? err?.statusCode ?? err?.status;
  return status === 400 || status === 404;
}

/** Where a send went, for the sends that must follow it: the album's photos go where its header went. */
interface SendRoute {
  jid: string;
  renamed: RenamedRecipient;
}

/**
 * What send() reports when the number check answered another number than the one addressed: that number as a
 * neutral phone id, and the jid the message went to (its LID when one is known).
 */
interface RenamedRecipient {
  phone?: string;
  jid?: string;
  /** The jid the message went to, whatever the number check answered: a phone or a LID. */
  to?: string;
}

const FORWARD_MESSAGE_WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'associatedChildMessage',
  'pollCreationOptionImageMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'audioStickerMessage',
  ...UNOPENED_WRAPPERS,
] as const;

/**
 * Strip non-content protocol keys (`PROTOCOL_NOISE_KEYS`) from a copy of `message` at top level
 * and inside standard protobuf wrappers, without mutating the stored original. Returns `message`
 * unchanged when none are present.
 */
function stripForwardProtocolKeys(message: WAMessage['message'], depth = 0): WAMessage['message'] {
  if (!message || typeof message !== 'object' || depth > 5) return message;
  const record = message as Record<string, unknown>;
  let changed = false;
  for (const key of PROTOCOL_NOISE_KEYS) {
    if (Object.hasOwn(record, key)) {
      changed = true;
      break;
    }
  }
  let copy: Record<string, unknown> | undefined;
  for (const wrapper of FORWARD_MESSAGE_WRAPPERS) {
    const wrapped = record[wrapper] as { message?: WAMessage['message'] } | null | undefined;
    if (wrapped && typeof wrapped === 'object' && wrapped.message) {
      const cleaned = stripForwardProtocolKeys(wrapped.message, depth + 1);
      if (cleaned !== wrapped.message) {
        changed = true;
        copy ??= { ...record };
        copy[wrapper] = { ...wrapped, message: cleaned };
      }
    }
  }
  if (!changed) return message;
  const out = copy ?? { ...record };
  for (const key of PROTOCOL_NOISE_KEYS) {
    delete out[key];
  }
  return out;
}

export class BaileysMessaging {
  // Positive-only LRU + TTL cache of canonical phone digits -> neutral JID for outbound sends.
  private readonly numberIdCache = new Map<string, { numberId: string; storedAt: number }>();
  // Coalesces concurrent send-path onWhatsApp lookups for the same canonical phone digits.
  private readonly numberIdInFlight = new Map<string, Promise<string | null>>();
  // Generation fence bumped on clearNumberIdCache() so stale in-flight lookups cannot repopulate.
  private numberIdCacheGeneration = 0;
  // Phone/LID pairs a send asked WhatsApp to confirm, keyed `<lid>:<phone>`, each with its last ask, oldest ask first.
  private readonly lidConfirmations = new Map<string, { at: number }>();
  // One confirmation query at a time, so a run of sends to cold contacts cannot fire a burst of them.
  private readonly lidConfirmationGate = new ConcurrencyLimiter(1, LID_CONFIRMATION_MAX_QUEUED);
  // Until when no pair is asked about: WhatsApp rate-limited a confirmation query.
  private lidConfirmationPausedUntil = 0;

  constructor(
    private readonly host: BaileysMessagingHost,
    private readonly queryBudgetMs: number = BAILEYS_QUERY_BUDGET_MS,
  ) {}

  /**
   * Drop cached send-path recipient number-id resolutions and fence any in-flight lookups. The pairs a send asked
   * about go with them: the socket that was to answer is gone, so the next send asks again.
   */
  clearNumberIdCache(): void {
    this.numberIdCacheGeneration++;
    this.numberIdCache.clear();
    this.numberIdInFlight.clear();
    this.lidConfirmations.clear();
  }

  private resolveNumberIdCached(jid: string, sock: WASocket): Promise<string | null> {
    const key = userPart(this.host.toEngineJid(jid));
    if (!key) return this.getNumberId(jid);
    const cached = this.numberIdCache.get(key);
    if (cached) {
      const elapsed = Date.now() - cached.storedAt;
      if (elapsed >= 0 && elapsed < NUMBER_ID_CACHE_TTL_MS) {
        // LRU touch: move to most-recently-used position.
        this.numberIdCache.delete(key);
        this.numberIdCache.set(key, cached);
        return Promise.resolve(cached.numberId);
      }
      this.numberIdCache.delete(key);
    }
    const joined = this.numberIdInFlight.get(key);
    if (joined) return joined;
    const generation = this.numberIdCacheGeneration;
    const pending = this.getNumberId(jid).then(
      numberId => {
        if (this.numberIdInFlight.get(key) === pending) {
          this.numberIdInFlight.delete(key);
        }
        // Cache only positive resolutions when neither the cache generation nor the socket changed.
        if (numberId !== null && generation === this.numberIdCacheGeneration && this.host.getSocketOrNull() === sock) {
          this.storeNumberIdCache(key, numberId);
        }
        return numberId;
      },
      (error: unknown) => {
        if (this.numberIdInFlight.get(key) === pending) {
          this.numberIdInFlight.delete(key);
        }
        throw error;
      },
    );
    this.numberIdInFlight.set(key, pending);
    return pending;
  }

  private storeNumberIdCache(key: string, numberId: string): void {
    this.numberIdCache.delete(key);
    this.numberIdCache.set(key, { numberId, storedAt: Date.now() });
    while (this.numberIdCache.size > NUMBER_ID_CACHE_MAX_ENTRIES) {
      const oldest = this.numberIdCache.keys().next().value;
      if (oldest === undefined) break;
      this.numberIdCache.delete(oldest);
    }
  }

  /** Bound a write whose confirmation the library discards; see baileys-query-deadline.ts. */
  private confirmed<T>(work: Promise<T>, operation: string): Promise<T> {
    return confirmedWrite(work, this.queryBudgetMs, operation);
  }

  /**
   * Baileys sets no deadline on a media upload. A direct session uploads through Node's global agent, whose
   * 5 s idle timeout ends a stalled upload; a session proxy's agent has none, so a proxy that holds the tunnel
   * open and stops answering kept the send waiting for good. A request timeout replaces the agent's, so only a
   * proxied session gets one: it would lengthen the direct session's bound.
   */
  private uploadTimeoutMs(): number | undefined {
    return this.host.sessionProxyUrl() ? this.queryBudgetMs : undefined;
  }

  /**
   * Post-ensureReady socket handle. Read before the write, so its 409 (the socket torn down, or replaced since
   * `expected` was read) carries markNothingSent.
   */
  private sock(expected?: WASocket): WASocket {
    let socket: WASocket;
    try {
      this.host.ensureReady();
      socket = this.host.getSocket();
    } catch (error) {
      throw markNothingSent(error);
    }
    if (expected && socket !== expected) throw markNothingSent(new EngineNotReadyError());
    return socket;
  }

  /** The readiness check that opens a send: nothing is written yet, so its 409 carries markNothingSent. */
  private ensureReadyToSend(expected?: WASocket): WASocket {
    return this.sock(expected);
  }

  /**
   * The thumbnail fields of a custom preview that carries an image. The bytes come from the caller's
   * base64 or from the SSRF-guarded loader with a thumbnail-sized cap, never as a URL handed to
   * Baileys, which would fetch it with its own unguarded client. They are re-encoded by toPreviewJpeg,
   * and Baileys derives the inline jpegThumbnail and the dimensions from that JPEG. Uploading it as a
   * 'thumbnail-link' is what Baileys' own preview generator does, and the uploaded
   * `highQualityThumbnail` is what WhatsApp renders as the large card.
   *
   * A refused host, a failed fetch, an oversized body or bytes that do not decode as an image throw:
   * swallowing them would hide a missing SSRF_ALLOWED_HOSTS entry behind a 200. Only a failed WhatsApp
   * upload sends the text without the image, with a warning in the log.
   */
  private async previewThumbnail(
    preview: CustomLinkPreview,
    expected?: WASocket,
  ): Promise<{ jpegThumbnail?: Buffer; highQualityThumbnail?: BaileysLib.proto.Message.IImageMessage }> {
    let data: Buffer;
    if (preview.thumbnailBase64) {
      data = Buffer.from(preview.thumbnailBase64, 'base64');
    } else if (preview.thumbnailUrl) {
      ({ data } = await loadRemoteMediaBuffer(preview.thumbnailUrl, this.host.sessionProxyUrl(), {
        maxBytes: LINK_PREVIEW_THUMBNAIL_MAX_BYTES,
      }));
    } else {
      return {};
    }
    await assertReadableImage(data);
    const image = await toPreviewJpeg(data);
    const lib = await this.host.loadLib();
    const sock = this.sock(expected);
    try {
      const { imageMessage } = await lib.prepareWAMessageMedia(
        { image },
        {
          upload: sock.waUploadToServer,
          mediaTypeOverride: 'thumbnail-link',
          mediaUploadTimeoutMs: this.uploadTimeoutMs(),
        },
      );
      this.sock(sock);
      if (!imageMessage) return {};
      return {
        ...(imageMessage.jpegThumbnail ? { jpegThumbnail: Buffer.from(imageMessage.jpegThumbnail) } : {}),
        highQualityThumbnail: imageMessage,
      };
    } catch (error) {
      this.sock(sock);
      if (error instanceof EngineNotReadyError) throw markNothingSent(error);
      this.host.logger.warn('Link preview image upload failed; sending the preview without it', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  async sendTextMessage(
    chatId: string,
    text: string,
    mentions?: string[],
    sendOptions?: { linkPreview?: boolean; customPreview?: CustomLinkPreview } & Quotable,
  ): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    const jid = await this.toDeliverableJid(chatId, socket);
    // Baileys spreads the caller's options LAST (messages-send.js), so `getUrlInfo` here
    // replaces its hardcoded one — which delegates to a package carrying an unfixed SSRF advisory
    // (see safe-link-preview.ts). Passed on every text send so that generator is never reachable,
    // not only when a preview was asked for.
    const options = {
      ...(this.withEphemeral(jid) ?? {}),
      getUrlInfo: (text: string) => generateSafeLinkPreview(text, { sessionProxyUrl: this.host.sessionProxyUrl() }),
      // Merged rather than assigned: getUrlInfo above must survive, or the library's own vulnerable
      // preview generator becomes reachable again on quoted sends only.
      ...((await this.quoteOption(sendOptions?.quotedMessageId, socket)) ?? {}),
    };
    // `linkPreview: null` is Baileys' explicit "no preview": with the key absent it instead calls the
    // configured generator (Utils/messages.js), which for us means a blocking outbound fetch
    // of every URL in the text (up to 3s each, no cache) before the message can go out.
    //
    // Previews are therefore OPT-IN on this engine: only `linkPreview: true` leaves the key absent.
    // That keeps the documented engine default ("Baileys builds none") true, and keeps a bulk
    // campaign whose template carries a slow or dead URL from stalling on every single message.
    // getUrlInfo above is still passed unconditionally, so the library's vulnerable generator stays
    // unreachable on the paths that do generate.
    //
    // Built by send() only once the recipient has passed its check, so a number that is not on WhatsApp
    // costs no preview image fetch, conversion or upload, and its 400 is not hidden behind an image error.
    const content = async () => ({
      text,
      ...this.withMentions(mentions),
      ...(sendOptions?.linkPreview === true ? {} : { linkPreview: null }),
      // A caller-supplied preview short-circuits generation entirely: with the key present Baileys
      // never calls getUrlInfo, so the page is not fetched and the metadata is used verbatim. Its
      // image, when one is given, is fetched and uploaded by previewThumbnail.
      ...(sendOptions?.customPreview
        ? {
            linkPreview: {
              'matched-text': sendOptions.customPreview.url,
              'canonical-url': sendOptions.customPreview.url,
              title: sendOptions.customPreview.title,
              ...(sendOptions.customPreview.description ? { description: sendOptions.customPreview.description } : {}),
              ...(await this.previewThumbnail(sendOptions.customPreview, socket)),
            },
          }
        : {}),
    });
    const renamed: RenamedRecipient = {};
    const sent = await this.send(jid, content, options, socket, true, renamed);
    if (sent) {
      void this.host.putStoredMessage(sent)?.catch(err =>
        this.host.logger.warn('Failed to persist sent message to store', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      this.host.recordMessage(sent, 'text');
      // Parity with the wwjs engine's message_create → message.sent (see emitOwnSendEcho).
      void this.emitOwnSendEcho(sent);
      this.confirmLidAfterSend(renamed.phone ?? chatId, renamed.jid ?? jid, socket);
    }
    return {
      id: sent?.key?.id ?? '',
      timestamp: this.host.toUnixSeconds(sent?.messageTimestamp),
      ...(renamed.phone ? { resolvedChatId: renamed.phone } : {}),
      ...this.deliveredChat(chatId, renamed.to ?? jid),
    };
  }

  async checkNumberExists(number: string): Promise<boolean> {
    return (await this.getNumberId(number)) !== null;
  }

  async getNumberId(number: string): Promise<string | null> {
    this.host.ensureReady();
    // An id of another kind names no phone, nor does a phone id with no number in it or naming an agent other than
    // `.0`, and Baileys would ask WhatsApp about its digits as a phone number.
    if (number.includes('@') && (parseWaId(number).kind !== 'user' || !phoneDigits(number))) return null;
    // Baileys asks about everything before the `@`, which keeps the `.0` agent suffix as part of the number.
    const asked = number.includes('@') ? `${phoneDigits(number)}@s.whatsapp.net` : number;
    const results = await guardLookup(
      withQueryDeadline(
        this.sock().onWhatsApp(asked),
        this.queryBudgetMs,
        'WhatsApp did not answer the number-check query in time',
      ),
      'The number check',
    );
    // onWhatsApp has no else branch after `if (results)`, so it resolves undefined for a usync answer
    // that is not a result. An empty ARRAY is a real answer; undefined is the absence of one, and coalescing the two
    // turns "we never heard back" into "this number is not on WhatsApp", which the caller then
    // acts on. The two are distinguishable here, so they are distinguished.
    if (results === undefined) {
      throw new EngineTransportError('WhatsApp did not answer the number-check query');
    }
    const hit = results[0];
    // Baileys returns a raw `<phone>@s.whatsapp.net`; neutralize it before it crosses the engine
    // boundary so the value matches whatsapp-web.js (`<phone>@c.us`) and the IWhatsAppEngine contract
    // (no raw `@s.whatsapp.net` in a neutral field). It also round-trips back to a send on either engine.
    return hit?.exists ? this.host.toNeutralJid(hit.jid) : null;
  }

  async sendChatState(chatId: string, state: ChatState): Promise<void> {
    this.host.ensureReady();
    const presence = state === 'typing' ? 'composing' : state === 'recording' ? 'recording' : 'paused';
    try {
      const jid = await this.toDeliverableJid(chatId);
      this.assertNamedRecipient(jid);
      // A phone id WhatsApp Web builds no account from (a number in national form) names nobody typing can be shown
      // to: a chat state addressed to it reaches no account. A send asks WhatsApp which number it is; this does not.
      if (parseWaId(chatId).kind === 'user' && !whatsappWebBuildsWid(toNeutralJid(chatId))) return;
      await this.sock().sendPresenceUpdate(presence, jid);
    } catch (error) {
      // An id a send refuses as malformed is refused here as well, as on whatsapp-web.js: it is the caller's 400 and no
      // failure of presence, and the typing a send simulates first must not hold that send's own refusal.
      if (error instanceof BadRequestException) throw error;
      // Presence is best-effort — a failure here must never surface as a 500 on the direct typing
      // endpoint or MCP tool (mirrors the whatsapp-web.js adapter; #583 R4). A migrated contact can
      // yield `No LID for user` on the presence path even when the actual send succeeds.
      this.host.logger.warn(`Could not set chat state '${state}' for ${chatId} (best-effort)`, {
        error: String(error),
      });
    }
  }

  /**
   * Publish the account's own GLOBAL presence — the no-jid form of sendPresenceUpdate, which
   * addresses the whole account rather than a chat (`<presence>`, not a per-chat `<chatstate>`).
   * Not best-effort, unlike sendChatState: the caller asked for a specific visibility, so a
   * failure surfaces instead of leaving the account silently online (#871).
   */
  async setOnlinePresence(available: boolean): Promise<void> {
    this.host.ensureReady();
    await this.sock().sendPresenceUpdate(available ? 'available' : 'unavailable');
  }

  /**
   * Subscribe to a chat's presence. Unlike sendChatState this is NOT best-effort: the caller asked
   * for a subscription, and silently swallowing a failure would leave them waiting for updates that
   * can never arrive. A failure surfaces so the caller can retry or stop expecting them.
   */
  async subscribeToPresence(chatId: string): Promise<void> {
    this.host.ensureReady();
    // The library asks WhatsApp for the LID of a phone id before it subscribes, and WhatsApp left that unanswered
    // for every id tried that WhatsApp Web builds no account from. For a leading 0, `00@c.us` or `1@c.us` the request
    // was held for a minute and then reported a subscription to nobody; for a number written with a `+` it failed
    // when the lookup before it had waited out its 30 seconds. A subscription takes the id as it is, with no number
    // check that could read another number from it. `0@c.us` is WhatsApp's own account, and is answered.
    if (parseWaId(chatId).kind === 'user' && !whatsappWebBuildsWid(toNeutralJid(chatId))) {
      throw new BadRequestException(
        `${chatId} is not an id WhatsApp accepts: a phone id is the number with its country code in digits, as in 628123456789@c.us`,
      );
    }
    await this.sock().presenceSubscribe(await this.toDeliverableJid(chatId));
  }

  /**
   * Send a native product card (#905). Baileys has no catalog-lookup-then-send helper, so the
   * adapter resolves the Product first; here it becomes a {product} message whose snapshot is
   * priced in thousandths (priceAmount1000) and whose image is handed to Baileys as a URL upload.
   * The card needs an image — a product whose catalog entry has none cannot be sent this way.
   */
  async sendProductMessage(
    chatId: string,
    product: Product,
    body?: string,
    expected?: WASocket,
  ): Promise<MessageResult> {
    const socket = this.ensureReadyToSend(expected);
    this.assertRecipientForm(chatId);
    if (!product.imageUrl) {
      throw markNothingSent(
        new BadRequestException(`Product ${product.id} has no image — a product card requires one`),
      );
    }
    if (!/^https?:\/\//i.test(product.imageUrl)) {
      throw markNothingSent(new BadRequestException(`Product ${product.id} imageUrl must be an http(s) URL`));
    }
    // Pre-fetch via loadRemoteMediaBuffer so session proxy, SSRF guard, timeout, and size cap apply
    // consistently (including on @newsletter recipients) instead of passing a raw URL to Baileys.
    const { data: productImage } = await loadRemoteMediaBuffer(product.imageUrl, this.host.sessionProxyUrl());
    await assertReadableImage(productImage);
    const content: AnyMessageContent = {
      product: {
        productId: product.id,
        title: product.name,
        description: product.description,
        currencyCode: product.currency,
        priceAmount1000: product.price === undefined ? undefined : Math.round(product.price * 1000),
        retailerId: product.retailerId,
        url: product.url || undefined,
        productImage,
      },
      businessOwnerJid: this.host.toEngineJid(this.host.normalizedSelfJid()),
      body,
    };
    return this.sendContent(chatId, content, undefined, socket);
  }

  async sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    const { data, mimetype } = await resolveMediaBuffer(media, this.host.sessionProxyUrl(), 'image/jpeg');
    await assertReadableImage(data);
    return this.sendContent(
      chatId,
      {
        image: data,
        caption: media.caption,
        mimetype,
        ...this.withMentions(media.mentions),
      },
      await this.quoteOption(media.quotedMessageId, socket),
      socket,
    );
  }

  async sendVideoMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    const { data, mimetype } = await resolveMediaBuffer(media, this.host.sessionProxyUrl(), 'video/mp4');
    return this.sendContent(
      chatId,
      // Built by send() once the recipient has passed its check, so a send that is refused costs no ffmpeg run.
      async () => ({
        video: data,
        caption: media.caption,
        mimetype,
        // Made outside Baileys, which would otherwise run ffmpeg on the file itself (see describeVideo).
        ...(await describeVideo(data)),
        ...this.withMentions(media.mentions),
      }),
      await this.quoteOption(media.quotedMessageId, socket),
      socket,
    );
  }

  async sendAudioMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    const { data, mimetype } = await resolveMediaBuffer(media, this.host.sessionProxyUrl(), 'audio/mpeg');
    const ptt = media.ptt ?? false;
    return this.sendContent(
      chatId,
      // Audio carries no caption, so a mention here tags the recipient through contextInfo without
      // visible @text. It is still forwarded: the route accepts `mentions` (SendAudioMessageDto
      // extends SendMediaMessageDto) and whatsapp-web.js sends it, so dropping it here made the same
      // request notify participants on one engine and silently not on the other.
      // The duration and a voice note's waveform come from describeAudio, never from Baileys, which
      // would read the file in this process. Built by send() once the recipient has passed its check.
      async () => ({
        audio: data,
        mimetype,
        ptt,
        ...(await describeAudio(data, ptt)),
        ...this.withMentions(media.mentions),
      }),
      await this.quoteOption(media.quotedMessageId, socket),
      socket,
    );
  }

  async sendDocumentMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    const { data, mimetype, filename } = await resolveMediaBuffer(
      media,
      this.host.sessionProxyUrl(),
      'application/octet-stream',
    );
    return this.sendContent(
      chatId,
      {
        document: data,
        mimetype,
        fileName: media.filename || filename || 'file',
        caption: media.caption,
        ...this.withMentions(media.mentions),
      },
      await this.quoteOption(media.quotedMessageId, socket),
      socket,
    );
  }

  /**
   * A header announcing the photos, then each photo with the header's key as its parent, which groups them into one
   * album. Each goes through {@link sendContent}, so it gets what every other send gets.
   */
  async sendAlbumMessage(chatId: string, media: MediaInput[], progress: AlbumProgress): Promise<{ albumId: string }> {
    const socket = this.ensureReadyToSend();
    // Albums are proven for chats only. A channel is sent another way, and a status posted without its audience
    // reaches only the account's own devices.
    const { kind } = parseWaId(chatId);
    if (kind === 'newsletter' || kind === 'status' || kind === 'broadcast') {
      throw markNothingSent(
        new BadRequestException('send-album goes to a contact or a group, not a channel, status or broadcast list'),
      );
    }
    this.assertRecipientForm(chatId);
    const photos = await this.resolveAlbumPhotos(media);
    const header: { sent?: WAMessage; route?: SendRoute } = {};
    const announcement = { album: { expectedImageCount: photos.length, expectedVideoCount: 0 } };
    await this.sendContent(chatId, announcement, undefined, socket, {
      onSent: (sent, route) => Object.assign(header, { sent, route }),
    });
    const parentKey = header.sent?.key;
    const albumId = parentKey?.id;
    if (!albumId) throw new EngineTransportError('WhatsApp returned no album header, so no photo was sent');
    for (const [index, photo] of photos.entries()) {
      await progress.beforeTile(index, albumId);
      const result = await this.sendContent(
        chatId,
        {
          image: photo.data,
          mimetype: photo.mimetype,
          caption: photo.caption,
          ...this.withMentions(photo.mentions),
          albumParentKey: parentKey,
        },
        undefined,
        socket,
        // The album's key names the header's chat: a lookup answering otherwise now would send a photo outside it.
        { route: header.route, album: { id: albumId, index } },
      );
      await progress.tileSent(index, result);
    }
    return { albumId };
  }

  /**
   * Every photo of an album, fetched or decoded, and checked to be a readable image, before anything goes out: a
   * bad one then sends nothing instead of leaving the album short. Taken one at a time against what is left of the
   * album's total, so no more than that total is ever held.
   */
  private async resolveAlbumPhotos(
    media: MediaInput[],
  ): Promise<Array<{ data: Buffer; mimetype: string; caption?: string; mentions?: string[] }>> {
    const perPhoto = inboundMediaMaxBytes();
    const total = 2 * perPhoto;
    let left = total;
    const photos: Array<{ data: Buffer; mimetype: string; caption?: string; mentions?: string[] }> = [];
    for (const [index, item] of media.entries()) {
      const maxBytes = Math.min(perPhoto, left);
      const tooLarge = () =>
        markNothingSent(
          new PayloadTooLargeException(
            `Album photo ${index + 1} does not fit: each photo may be up to ${perPhoto} bytes, ` +
              `and all of them up to ${total} bytes together`,
          ),
        );
      const { data, mimetype } = await resolveMediaBuffer(item, this.host.sessionProxyUrl(), 'image/jpeg', {
        maxBytes,
      }).catch((error: unknown) => {
        throw error instanceof PayloadTooLargeException ? tooLarge() : error;
      });
      if (data.length > maxBytes) throw tooLarge();
      if (!mimetype.toLowerCase().startsWith('image/')) {
        throw markNothingSent(new BadRequestException(`Album photo ${index + 1} is not an image (${mimetype})`));
      }
      await assertReadableImage(data);
      left -= data.length;
      photos.push({ data, mimetype, caption: item.caption, mentions: item.mentions });
    }
    return photos;
  }

  async createCallLink(type: CallLinkType, startTime: number): Promise<string> {
    this.host.ensureReady();
    const lib = await this.host.loadLib();
    // The socket resolves only the bare `token` attribute of the `link_create` node; the finished
    // link is that token behind one of the library's two exported prefixes. Note the audio prefix
    // WhatsApp itself uses is `/voice/`, which is also what whatsapp-web.js calls the same thing.
    //
    // No timeoutMs is passed: without it the library's wait resolves nothing after its own 60 s, which
    // would read as "no link". The wrap below is the deadline, but its 503 is rethrown as a 500:
    // minting is non-idempotent and the deadline does not cancel the query, so a client replaying a
    // 503 could create a second link. Same rule as createGroup and the whatsapp-web.js call link.
    let token: string | undefined;
    try {
      token = await this.confirmed(
        this.sock().createCallLink(type, { startTime: Math.floor(startTime / 1000) }),
        'the call link',
      );
    } catch (err) {
      if (err instanceof EngineTransportError) {
        throw new Error(err.message, { cause: err });
      }
      const code = refusedStatusCode(err);
      if (code === 429) {
        throw new EngineThrottledError(`Creating the call link was rate-limited by WhatsApp (code ${code})`);
      }
      if (code !== undefined && code >= 400 && code < 500 && code !== 408) {
        throw new EngineRefusedError(`Creating the call link was refused by WhatsApp (code ${code})`);
      }
      throw err;
    }
    if (!token) {
      // A prefix with nothing after it is a dead link that looks like a real one — the caller would
      // hand it to a user and only find out then.
      throw new EngineRefusedError('WhatsApp did not return a call link');
    }
    return `${type === 'video' ? lib.CALL_VIDEO_PREFIX : lib.CALL_AUDIO_PREFIX}${token}`;
  }

  async sendStickerMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    const { data, mimetype } = await resolveMediaBuffer(media, this.host.sessionProxyUrl());
    // A sticker has neither text nor caption, but stickerMessage carries a contextInfo like every
    // other content type, so a mention still tags the participant. The route accepts the field
    // (send-sticker shares SendMediaMessageDto) and docs/06 lists it among the media sends that
    // take one, so dropping it here left a documented capability doing nothing.
    return this.sendContent(
      chatId,
      { sticker: await toWebpSticker(data, mimetype), ...this.withMentions(media.mentions) },
      await this.quoteOption(media.quotedMessageId, socket),
      socket,
    );
  }

  async sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    return this.sendContent(
      chatId,
      {
        location: {
          degreesLatitude: location.latitude,
          degreesLongitude: location.longitude,
          name: location.description,
          address: location.address,
        },
      },
      await this.quoteOption(location.quotedMessageId, socket),
      socket,
    );
  }

  async sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    return this.sendContent(
      chatId,
      {
        // A single card is built from the entry alone, so the entry carries the name the bubble shows.
        contacts: {
          displayName: contact.name,
          contacts: [{ displayName: stripLineBreaks(contact.name), vcard: buildVCard(contact) }],
        },
      },
      await this.quoteOption(contact.quotedMessageId, socket),
      socket,
    );
  }

  async sendInteractiveMessage(chatId: string, text: string, buttons: InteractiveButton[]): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    if (!['user', 'lid'].includes(parseWaId(chatId).kind)) {
      throw markNothingSent(new BadRequestException('Interactive messages are supported only in individual chats.'));
    }
    // A copy action can accompany quick replies as a copy card, rather than mixing CTA and reply
    // buttons (which WhatsApp Web refuses). The body retains the code for devices that cannot display it.
    const copy = buttons.find(button => button.type === 'cta_copy');
    const hasReplies = buttons.some(button => button.type === 'quick_reply');
    const nativeFlow =
      copy && hasReplies
        ? {
            limitedTimeOffer: { text: copy.text, copyCode: copy.code },
            buttons: buttons.filter(button => button.type !== 'cta_copy'),
          }
        : { buttons };
    return this.sendContent(chatId, { interactive: { body: text, nativeFlow } }, undefined, socket);
  }

  async sendPollMessage(chatId: string, poll: PollInput): Promise<MessageResult> {
    const socket = this.ensureReadyToSend();
    this.assertRecipientForm(chatId);
    // selectableCount 1 = single choice; 0 = no limit, which is how WhatsApp expresses
    // "allow multiple answers". Baileys generates the poll's messageSecret itself.
    return this.sendContent(
      chatId,
      {
        poll: {
          name: poll.name,
          values: poll.options,
          selectableCount: poll.allowMultipleAnswers ? 0 : 1,
        },
      },
      await this.quoteOption(poll.quotedMessageId, socket),
      socket,
    );
  }

  async replyToMessage(
    chatId: string,
    quotedMsgId: string,
    text: string,
    mentions?: string[],
    options?: { quotedChatId?: string },
  ): Promise<MessageResult> {
    this.ensureReadyToSend();
    const socket = this.sock();
    const quoted = await this.requireStored(quotedMsgId);
    // The one requireStored path that had no chat check. whatsapp-web.js resolves the quote by
    // fetching from the named chat and 404s when the id is not in it, so the same request replied
    // across conversations here and was refused there. The library encodes the foreign chat into
    // contextInfo rather than rejecting it (Utils/messages.js), so the adapter is the only guard.
    // NOT applied to quoteOption: cross-chat quoting on the send-* routes is deliberate and
    // published in docs/06.
    await this.assertStoredInChat(quoted, options?.quotedChatId ?? chatId, quotedMsgId, socket);
    return this.sendContent(chatId, { text, ...this.withMentions(mentions) }, { quoted }, socket);
  }

  /**
   * Send a structured button/list reply against a stored business prompt.
   *
   * Classic prompts (`buttonsMessage` / `templateMessage` / `listMessage`) go through Baileys'
   * `buttonReply` / `listReply` helpers via {@link sendContent}, so the send inherits
   * `withEphemeral`, the store put and the own-send echo. Native-flow `interactiveMessage` takes the
   * template `buttonReply` shape, as WhatsApp Web sends it, which is unverified against a live business
   * native-flow prompt.
   */
  async clickButton(chatId: string, messageId: string, buttonId: string, text?: string): Promise<MessageResult> {
    this.ensureReadyToSend();
    const socket = this.sock();
    const quoted = await this.requireStored(messageId);
    await this.assertStoredInChat(quoted, chatId, messageId, socket);

    let b: Awaited<ReturnType<typeof this.host.loadLib>>;
    try {
      b = await this.host.loadLib();
    } catch (error) {
      throw markNothingSent(error);
    }
    const normalized = normalizeBaileysContent(quoted.message, b.normalizeMessageContent) ?? {};
    const contentType = b.getContentType(normalized);
    const resolved = resolveBaileysButtonClick(normalized, contentType, buttonId, text);
    if (!resolved.ok) {
      if (resolved.error === 'unknown_button') {
        throw markNothingSent(
          new BadRequestException(`buttonId "${buttonId}" is not among the clickable choices on message ${messageId}`),
        );
      }
      throw markNothingSent(
        new BadRequestException(
          `message ${messageId} is not a WhatsApp Business button/list prompt that can be clicked`,
        ),
      );
    }

    const result = await this.sendContent(chatId, resolved.payload.content as AnyMessageContent, { quoted }, socket);
    return { ...result, body: resolved.payload.text };
  }

  async forwardMessage(fromChatId: string, toChatId: string, messageId: string): Promise<MessageResult> {
    this.ensureReadyToSend();
    const socket = this.sock();
    const stored = await this.requireStored(messageId);
    // fromChatId was accepted and then ignored, so a message id from ANY chat forwarded successfully
    // while whatsapp-web.js answered 404 for the same request (it fetches from the named chat and
    // fails when the id is not in it). Same check the star and react paths already apply.
    await this.assertStoredInChat(stored, fromChatId, messageId, socket);
    const cleanedMessage = stripForwardProtocolKeys(stored.message);
    const { normalizeMessageContent } = await this.host.loadLib();
    if (!Object.keys(normalizeBaileysContent(cleanedMessage, normalizeMessageContent) ?? {}).length) {
      throw markNothingSent(new BadRequestException(`message ${messageId} holds no content to forward`));
    }
    const forward = cleanedMessage === stored.message ? stored : { ...stored, message: cleanedMessage };
    return this.sendContent(toChatId, { forward }, undefined, socket);
  }

  async reactToMessage(chatId: string, messageId: string, emoji: string): Promise<void> {
    this.host.ensureReady();
    const socket = this.sock();
    const target = await this.requireStored(messageId);
    await this.assertStoredInChat(target, chatId, messageId, socket);
    // Resolved like any other send: a lid-migrated contact rejects PN-addressed sends (ack 463).
    const sent = await this.send(
      await this.toDeliverableJid(chatId, socket),
      { react: { text: emoji, key: target.key } },
      undefined,
      socket,
    );
    if (sent) this.host.announceOwnChange(sent);
  }

  async votePoll(chatId: string, pollMessageId: string, options: string[]): Promise<void> {
    this.host.ensureReady();
    const socket = this.sock();
    const { kind } = parseWaId(chatId);
    if (kind === 'newsletter' || kind === 'status' || kind === 'broadcast') {
      throw new EngineNotSupportedError('votePoll(a poll outside a one-to-one chat or a group)');
    }
    const target = await this.requireStored(pollMessageId);
    await this.assertStoredInChat(target, chatId, pollMessageId, socket);
    const { normalizeMessageContent } = await this.host.loadLib();
    const poll = extractBaileysRawPoll(normalizeBaileysContent(target.message, normalizeMessageContent));
    // What a vote is encrypted with. A poll that came without one takes no vote.
    const messageSecret = messageSecretOf(target.message);
    if (!poll || messageSecret?.length !== 32) {
      throw new BadRequestException(`Message ${pollMessageId} is not a poll that can be voted on`);
    }
    assertPollOpen(pollMessageId, poll.endsAt);
    // A vote names its options by their texts, so two of one text are one choice.
    const chosen = new Set(poll.options.filter(option => option && options.includes(option)));
    // Sent, the empty selection would take the vote back, as an empty list asks for.
    if (options.length > 0 && chosen.size === 0) throw pollOptionNotFoundError(pollMessageId, poll.options);
    // The library would send them all.
    if (poll.selectableCount > 0 && chosen.size > poll.selectableCount) {
      throw new BadRequestException(
        `Poll ${pollMessageId} lets a voter select ${poll.selectableCount} option(s) at most, not ${chosen.size}`,
      );
    }
    const jid = await this.toDeliverableJid(chatId, socket);
    const sent = await this.send(
      jid,
      {
        pollVote: {
          // The key has to name the chat the vote goes to. The stored one can name the broadcast list the poll came
          // from, or the account itself (remoteJidAlt) beside a contact who goes by another id here: the library
          // refuses such a vote, or encrypts it so that nobody can read it. Only a group names the author beside it.
          key: { ...target.key, remoteJid: jid, participant: kind === 'group' ? target.key.participant : undefined },
          selectedOptions: [...chosen],
          messageSecret,
        },
      },
      undefined,
      socket,
    );
    if (sent) this.host.announceOwnChange(sent);
  }

  async deleteMessage(chatId: string, messageId: string, forEveryone = true): Promise<{ engineChatId: string }> {
    this.host.ensureReady();
    const socket = this.sock();
    const clears = this.host.accountClears?.();
    // A message already deleted for everyone can still be deleted for me: that clears its placeholder.
    const target = await this.requireStored(messageId, true);
    await this.assertStoredInChat(target, chatId, messageId, socket);
    // Only the sender, or an admin of the group or the channel, can delete a message for everyone, and only within 2.5
    // days (a channel post has a longer window). Recipients ignore any other revoke, so it would report a deletion that
    // never happened. WhatsApp Web deletes such a message for the account alone instead, and so does this. A group whose
    // member list shows no row for the account proves nothing either way, so the revoke still goes out there.
    // Whichever branch runs, the text leaves this account's view, so clear the preview immediately.
    const chatJid = target.key.remoteJid ?? chatId;
    // The preview of a received broadcast-list message is kept in its sender's chat, and its events report it there.
    const previewJid = baileysChatJid(chatJid, target.key.participant, target.key.fromMe === true);
    if (
      forEveryone &&
      (chatJid.endsWith('@newsletter') || !this.sentLongerAgoThan(REVOKE_WINDOW_SECONDS, target)) &&
      (target.key.fromMe === true || (await this.selfIsAdmin(target.key.remoteJid, socket)) !== false)
    ) {
      const deletion = this.send(
        await this.toDeliverableJid(chatId, socket),
        { delete: target.key },
        undefined,
        socket,
      );
      this.host.withdraw?.(messageId, deletion);
      const sent = await deletion;
      this.host.recordMessageEdit(previewJid, messageId, '', 'revoked');
      // Clear the stored copy before the delete is announced. Record the deletion first so it
      // survives a failed store write or a repeat delivery of the original.
      this.host.markDeletedForEveryone(messageId);
      await this.changeStored(
        messageId,
        sent?.key?.id,
        stored => ({ ...stored, message: null }),
        {
          kind: 'blank',
          envelope: target.key,
          anyAuthor: true,
        },
        clears,
      );
      if (sent) this.host.announceOwnChange(sent);
      return { engineChatId: this.host.toNeutralJid(previewJid) };
    }
    // Delete-for-me (revoke on this device only): Baileys exposes it as a chat modification, not a
    // sendMessage. The stored message timestamp (epoch seconds) is part of the payload.
    // Indexed by the chat the message is stored in: for a lid-keyed chat that is its lid, which the
    // @c.us id the listing publishes does not fold to.
    const indexJid = this.host.toEngineJid(chatJid);
    const sock = this.sock(socket);
    this.host.noteOwnChatWrite?.(indexJid, 'deleteForMe');
    await this.confirmed(
      sock.chatModify(
        {
          deleteForMe: {
            deleteMedia: true,
            key: target.key,
            timestamp: this.host.toUnixSeconds(target.messageTimestamp),
          },
        },
        indexJid,
      ),
      'the delete-for-me',
    );
    this.host.recordMessageEdit(previewJid, messageId, '', 'revoked');
    return { engineChatId: this.host.toNeutralJid(previewJid) };
  }

  /** Whether a message is that old by now; one stored without its time is not taken to be. */
  private sentLongerAgoThan(seconds: number, message: WAMessage): boolean {
    const sentAt = this.host.toUnixSeconds(message.messageTimestamp);
    return sentAt > 0 && Date.now() / 1000 - sentAt > seconds;
  }

  /**
   * Whether the account is an admin of this group or channel, the owner of a channel included: false for any other
   * chat (or one WhatsApp refuses metadata for, such as a group the account left or was removed from), and
   * undefined when no participant row of a group can be identified as the account.
   */
  private async selfIsAdmin(jid: string | null | undefined, socket?: WASocket): Promise<boolean | undefined> {
    if (jid && isChannelJid(jid)) {
      const channel = await this.metadataOf('channel', sock => sock.newsletterMetadata('jid', jid), socket);
      return /^(admin|owner)$/i.test(channel?.viewer_metadata?.role ?? '');
    }
    if (!jid?.endsWith('@g.us')) return false;
    const group = await this.metadataOf('group', sock => sock.groupMetadata(jid), socket);
    if (!group) return false;
    const self = findSelfParticipant(group, this.host.normalizedSelfJid(), id => this.host.toNeutralJid(id));
    return self === undefined ? undefined : self.admin === 'admin' || self.admin === 'superadmin';
  }

  /** The metadata of a group or channel a change is about to be sent to; undefined when WhatsApp refuses them. */
  private async metadataOf<T>(
    kind: 'group' | 'channel',
    query: (sock: WASocket) => Promise<T>,
    socket?: WASocket,
  ): Promise<T | undefined> {
    const sock = this.sock(socket);
    let metadata: T;
    try {
      metadata = await withQueryDeadline(
        query(sock),
        this.queryBudgetMs,
        `WhatsApp did not answer the ${kind} metadata query in time`,
      );
    } catch (error) {
      // A stop, logout, or reconnect while the lookup was out sent nothing: surface the 409.
      this.sock(sock);
      if (error instanceof EngineNotReadyError || error instanceof EngineThrottledError) {
        throw markNothingSent(error);
      }
      const code = wmexRefusalCode(error);
      if (code === 429) {
        throw markNothingSent(
          new EngineThrottledError(`The ${kind} metadata query was rate-limited by WhatsApp (code 429)`),
        );
      }
      // Of a channel any refusal reads so, as in BaileysChannels.lookup: one that names no code comes as a 400.
      const refused = kind === 'channel' && code !== undefined && code >= 400 && code < 500 && code !== 408;
      if (refused || code === 401 || code === 403 || code === 404) {
        this.host.logger.warn(`WhatsApp refused to describe the ${kind}, so the account is taken for no admin of it`, {
          code,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
      if (error instanceof EngineTransportError) {
        throw new EngineNotSentError(error.message);
      }
      throw new EngineNotSentError(
        `The ${kind} metadata query could not be answered by WhatsApp${typeof code === 'number' ? ` (code ${code})` : ''}`,
      );
    }
    this.sock(sock);
    return metadata;
  }

  async editMessage(chatId: string, messageId: string, body: string, mentions?: string[]): Promise<MessageResult> {
    this.host.ensureReady();
    const socket = this.sock();
    const clears = this.host.accountClears?.();
    const target = await this.requireStored(messageId);
    // The chat check comes first so a message from another chat answers not-found whichever side
    // sent it; checking fromMe first would tell an inbound message there from an own one.
    await this.assertStoredInChat(target, chatId, messageId, socket);
    // Only the account's own messages are editable: WhatsApp refuses the edit of an inbound message
    // but the send would still resolve, dressing the refusal up as success (and the service layer
    // would then "update" the stored body). Refuse first — mirrors the wwjs null-edit guard.
    if (target.key.fromMe !== true) {
      throw new EngineRefusedError(
        `the edit of message ${messageId} was rejected — only the account's own messages can be edited`,
      );
    }
    // WhatsApp edits a text or the caption of a photo, video or document: the slots setBaileysText writes. The
    // edit of anything else resolved all the same, and the stored body took the new text while recipients kept
    // the original. whatsapp-web.js refuses it from the page.
    const b = await this.host.loadLib();
    const content = normalizeBaileysContent(target.message, b.normalizeMessageContent);
    if (
      typeof content?.conversation !== 'string' &&
      !(content?.extendedTextMessage ?? content?.imageMessage ?? content?.videoMessage ?? content?.documentMessage)
    ) {
      throw new EngineRefusedError(
        `the edit of message ${messageId} was rejected: only a text or a caption can be edited`,
      );
    }
    const inChannel = target.key.remoteJid?.endsWith('@newsletter');
    // WhatsApp acknowledges these edits like any other, and recipients drop them.
    if (!inChannel) {
      if (extractBaileysContext(content).isForwarded) {
        throw new EngineRefusedError(
          `the edit of message ${messageId} was rejected: a forwarded message cannot be edited`,
        );
      }
      if (this.sentLongerAgoThan(EDIT_WINDOW_SECONDS, target)) {
        throw new EngineRefusedError(
          `the edit of message ${messageId} was rejected: a message can be edited for 20 minutes after it was sent`,
        );
      }
    }
    // An edit keeps the original message id, so it is neither re-persisted nor echoed as a new send.
    // The destination is resolved like any other send: a lid-migrated contact rejects PN-addressed
    // sends with ack error 463 (see toDeliverableJid).
    const jid = await this.toDeliverableJid(chatId, socket);
    // WhatsApp Web takes a new caption only from content of the message's own kind: a text leaves a photo with no
    // caption at all. The library makes such content of a message to forward, without uploading the file again. A
    // channel publishes the edited post anew, so there the file goes with it.
    const kind = (['imageMessage', 'videoMessage', 'documentMessage'] as const).find(name => content?.[name]);
    const media = kind && { [kind]: { ...(inChannel ? content?.[kind] : {}), caption: body } };
    // Same guard as sendContent: an edit carries text, so without it the library would fetch
    // every URL in the new body through its own vulnerable generator.
    // Tags are applied to the inner message's contextInfo BEFORE the library wraps it in the
    // protocolMessage edit envelope, so an edit can re-tag participants. An edit REPLACES the
    // content, so omitting mentions drops whatever tags the original carried.
    const editContent = {
      ...(media ? { forward: { key: target.key, message: media } } : { text: body }),
      ...this.withMentions(mentions),
      edit: target.key,
    };
    const sent = await this.send(jid, this.previewSafe(editContent), this.previewSafeOptions(editContent), socket);
    // Update the preview and raw copy before the edit is announced.
    this.host.recordMessageEdit(target.key.remoteJid ?? chatId, messageId, body);
    await this.changeStored(
      messageId,
      sent?.key?.id,
      stored => {
        const content = normalizeBaileysContent(stored.message, b.normalizeMessageContent);
        return content && setBaileysText(content, body) ? stored : null;
      },
      { kind: 'text', envelope: target.key, anyAuthor: false, body },
      clears,
    );
    if (sent) this.host.announceOwnChange(sent);
    // Both fields describe the EDITED MESSAGE, not the protocol envelope that carried the edit.
    // That envelope has an id and a send time of its own; answering with either would name something
    // no route can address and no stored row is keyed by, and would disagree with the
    // whatsapp-web.js engine, which re-reads the message and reports the original of both. An edit
    // does not move a message in the chat, so its timestamp is still the one it was sent at.
    return {
      id: messageId,
      timestamp: this.host.toUnixSeconds(target.messageTimestamp),
      engineChatId: this.host.toNeutralJid(target.key.remoteJid ?? chatId),
    };
  }

  /**
   * Build the `{ mentions }` slice of a Baileys message content, de-normalizing neutral `@c.us` WIDs to
   * the engine dialect. Returns an empty object when none are given so the content is byte-identical to
   * the pre-#530 send (no stray `mentions` key). The text must still contain the `@<number>` token for
   * WhatsApp to render the tag — that is the caller's responsibility.
   */
  private withMentions(mentions?: string[]): { mentions?: string[] } {
    return mentions?.length ? { mentions: toEngineParticipants(mentions, jid => this.host.toEngineJid(jid)) } : {};
  }

  /**
   * Resolve a 1:1 phone-dialect chat id (`@c.us` / `@s.whatsapp.net`) to the contact's `@lid` when the
   * mapping is known. WhatsApp rejects PN-addressed 1:1 sends to LID-migrated accounts with ack error
   * 463 ("missing tctoken" — the privacy token is stored and honored under the LID), while the very
   * same send addressed to the LID delivers (verified live). Unmapped phone ids still need the
   * canonical Baileys domain; the library does not rewrite a neutral @c.us destination.
   */
  private async toDeliverableJid(chatId: string, expected?: WASocket): Promise<string> {
    const sock = this.sock(expected);
    this.assertRecipientForm(chatId);
    const { kind, userPart: user } = parseWaId(chatId);
    if (kind === 'lid') return `${user}@lid`;
    // Baileys reads a group by its exact server, and relays one written `@G.US` as a one-to-one chat.
    if (kind === 'group') return `${user}@g.us`;
    // A channel, a broadcast list or an id on another host, as the id was checked.
    if (kind !== 'user') return sendChatId(chatId);
    const pn = this.host.toEngineJid(chatId);
    // WhatsApp leaves the LID query unanswered for digits that can be no phone number, holding the caller for the
    // whole budget; the recipient check that follows answers for them at once.
    if (!canBePhoneNumber(phoneDigits(chatId))) return pn;
    try {
      const lid = await withQueryDeadline(
        Promise.resolve(sock.signalRepository?.lidMapping?.getLIDForPN(pn)),
        this.queryBudgetMs,
        'WhatsApp did not answer the recipient LID lookup in time',
      );
      this.sock(sock);
      // Record what the socket just told us. This resolution is the one place a cold contact's lid
      // becomes known before any message arrives, and without writing it back the session store
      // still believes the two ids are unrelated — which makes an ownership check comparing the
      // stored key's lid against a phone-dialect chatId reject a message that IS in that chat.
      if (lid) this.host.recordLidMapping(`${userPart(lid)}@lid`, pn, false);
      return lid ? `${userPart(lid)}@lid` : pn;
    } catch (error) {
      this.sock(sock);
      if (error instanceof EngineNotReadyError) {
        throw markNothingSent(error);
      }
      if (error instanceof EngineTransportError) throw new EngineNotSentError(error.message);
      return pn; // LID resolution is best-effort; the phone destination must still be canonical.
    }
  }

  /**
   * Refuses a recipient for the form of its id alone, with a 400 that proves nothing was sent. Nothing is asked of
   * WhatsApp for it, so a send runs it before what it looks up for its content: the media it carries, the product it
   * shows, the message its `quotedMessageId` names. A request that cannot go out costs no download and no catalog
   * read, and is answered for its id rather than for a link that could not be read or a message that was not found.
   * A reply, a forward, a button click and a reaction are keyed to a stored message and answer for that one first.
   */
  assertRecipientForm(chatId: string): void {
    const { kind, userPart: user } = parseWaId(chatId);
    // An id that is no phone number goes to WhatsApp as it is handed on. A send to a group starts with a query for
    // its members, and one to a privacy id, a broadcast list or a server nobody knows with one for the devices behind
    // it; WhatsApp left a group query unanswered for a malformed id (`0@g.us`, `abc@g.us`).
    if (kind !== 'user') {
      assertBuildableId(chatId);
      return;
    }
    const digits = phoneDigits(chatId);
    // A phone id written with anything but its digits. WhatsApp left the LID query unanswered for a number with its
    // country code written so (a `+`, a hyphen, parentheses, a stray letter): a send was held for a minute and then
    // failed. And the recipient check asks about the digits alone, which a letter, a digit of another script or a sign
    // that is no separator can make another number, in whatever form the number is written. A separator cannot: a
    // dash, a slash, a space, or a mark nobody sees that a pasted number carries.
    if (digits && digits !== user && (canBePhoneNumber(digits) || /[^\d\s+()/\p{Pd}\p{Cf}]/u.test(user))) {
      throw markNothingSent(
        new BadRequestException(
          `${chatId} is not an id WhatsApp accepts: a phone id is the number with its country code in digits, as in 628123456789@c.us`,
        ),
      );
    }
    this.assertNamedRecipient(chatId);
  }

  /**
   * Refuses, with a 400 that proves nothing was sent, a phone `jid` that names no account: one with no number in it,
   * or naming an agent other than `.0`, leaves the registered-recipient check of a send nothing to ask about. An id of
   * any other kind was held to WhatsApp Web's id rule when it was resolved ({@link toDeliverableJid}).
   */
  private assertNamedRecipient(jid: string): void {
    if (parseWaId(jid).kind === 'user' && !phoneDigits(jid)) {
      throw markNothingSent(new BadRequestException(`Recipient ${jid} is not a valid WhatsApp id`));
    }
  }

  /**
   * After a send addressed to a phone id went out to the contact's LID, ask WhatsApp which LID it holds for that
   * phone, and record the pair as reported only when the answer names the LID the send used. The phone is the one
   * the number check answered when that is not the one the caller wrote. The resolution above
   * read Baileys' own mapping, which is display data, and the send going through proves nothing about the pair:
   * until it is reported, the row stored under the phone id is not part of the chat listed under the LID. Runs
   * after the send and off its path, so a query WhatsApp refuses, throttles or never answers costs the send nothing.
   * A rate-limited query stops the asking for LID_CONFIRMATION_TTL_MS, for every contact of the session.
   */
  private confirmLidAfterSend(chatId: string, jid: string, expected?: WASocket): void {
    const { kind, userPart: phone } = parseWaId(chatId);
    const { kind: sentTo, userPart: lid } = parseWaId(jid);
    if (kind !== 'user' || sentTo !== 'lid') return;
    const now = Date.now();
    // Not entered below either: a contact skipped while WhatsApp is turning the query away is asked about later.
    if (now < this.lidConfirmationPausedUntil) return;
    const pair = `${lid}:${phone}`;
    const asked = this.lidConfirmations.get(pair);
    if (asked && now - asked.at < LID_CONFIRMATION_TTL_MS) return;
    const ask = { at: now };
    // Entered anew, so the map stays ordered by the last ask and the cap drops the pair asked about longest ago.
    this.lidConfirmations.delete(pair);
    this.lidConfirmations.set(pair, ask);
    if (this.lidConfirmations.size > LID_CONFIRMATION_MAX_ENTRIES) {
      const [oldest] = this.lidConfirmations.keys();
      this.lidConfirmations.delete(oldest);
    }
    void this.lidConfirmationGate
      .run(async () => {
        // The pair was asked about again while this ask waited, or forgotten with its socket: the turn is not its own.
        if (this.lidConfirmations.get(pair) !== ask) return;
        // It waited behind the query WhatsApp rate-limited.
        if (Date.now() < this.lidConfirmationPausedUntil) return;
        const socket = this.sock(expected);
        // Bounded like the query: a read that never came back would keep every later confirmation waiting.
        const reported = await withQueryDeadline(
          Promise.resolve(this.host.findPersistedLidPhone?.(`${lid}@lid`)),
          this.queryBudgetMs,
          'The phone the LID is reported with was not read in time',
        );
        if (reported === phone) return;
        const library = await this.host.loadLib();
        this.sock(socket);
        const confirmed = await queryLidPhone(socket, library, phone, lid, this.queryBudgetMs).catch(
          (error: unknown) => {
            // Set while the gate is still held: asking about the next contact would add to what WhatsApp is refusing.
            if (error instanceof EngineThrottledError) {
              this.lidConfirmationPausedUntil = Date.now() + LID_CONFIRMATION_TTL_MS;
            }
            throw error;
          },
        );
        // A socket replaced or stopped since the query left must not record what the old one was told.
        this.sock(socket);
        if (confirmed) this.host.recordLidMapping(`${lid}@lid`, `${phone}@s.whatsapp.net`);
      })
      .catch((error: unknown) =>
        this.host.logger.warn('Could not confirm the LID a send went out to; the pair stays display data', {
          error: String(error),
        }),
      );
  }

  /**
   * Fold the chat's known disappearing-messages timer into Baileys' send options so outbound messages
   * honor the chat's ephemeral setting (#473). Returns `options` unchanged when no positive timer is
   * cached: omitting `ephemeralExpiration` reproduces today's behavior (Baileys' send guard is truthy),
   * so an unknown / boot-window / stale-empty cache never forces a message to disappear. React/delete/status do
   * not route through here, so they are excluded by construction (reactions are NOT excluded by Baileys' guard).
   */
  private withEphemeral(
    chatId: string,
    options?: MiscMessageGenerationOptions,
  ): MiscMessageGenerationOptions | undefined {
    const ephemeralExpiration = this.host.getEphemeralExpiration(chatId);
    if (ephemeralExpiration === undefined) {
      return options;
    }
    return { ...options, ephemeralExpiration };
  }

  /** Send a Baileys content object and shape the result like the other sends. */
  /**
   * Keep the library's own preview generator unreachable, and keep it from firing at all.
   *
   * `generateWAMessageContent` calls the generator whenever the content carries `text` and no
   * explicit `linkPreview` (Utils/messages.js), and the default generator delegates to
   * `link-preview-js`, which carries an unfixed SSRF advisory. sendTextMessage guards both halves
   * itself; every OTHER text-bearing send goes through here, and used to guard neither, so a reply
   * or an edit containing a URL made the gateway fetch it through the vulnerable path.
   *
   * `linkPreview: null` is Baileys' explicit "no preview", which matches the documented engine
   * default. A caller that set one already keeps it.
   */
  private previewSafe(content: AnyMessageContent): AnyMessageContent {
    if (!('text' in content) || 'linkPreview' in content) return content;
    return { ...content, linkPreview: null };
  }

  /**
   * Options carrying the vetted generator, so the library's own is never selected. Added only for
   * text-bearing content: media sends never reach the generator.
   */
  private previewSafeOptions(content: AnyMessageContent, options?: MiscMessageGenerationOptions) {
    if (!('text' in content)) return options;
    return {
      ...(options ?? {}),
      getUrlInfo: (text: string) => generateSafeLinkPreview(text, { sessionProxyUrl: this.host.sessionProxyUrl() }),
    };
  }

  private async sendContent(
    chatId: string,
    content: AnyMessageContent | (() => Promise<AnyMessageContent>),
    options?: MiscMessageGenerationOptions,
    expected?: WASocket,
    extra: {
      onSent?: (sent: WAMessage, route: SendRoute) => void;
      /** Send where an earlier send went, with no new lookup or recipient check. */
      route?: SendRoute;
      album?: IncomingMessage['album'];
    } = {},
  ): Promise<MessageResult> {
    if (expected) this.sock(expected);
    const b = await this.host.loadLib();
    if (expected) this.sock(expected);
    const jid = extra.route?.jid ?? (await this.toDeliverableJid(chatId, expected));
    // A function builds content that costs work (see send()). What it builds passes the same preview guard, so a
    // text-bearing content made that way cannot reach the library's own link preview generator either: its
    // `linkPreview: null` makes the library skip the generator, and the vetted `getUrlInfo` option is not needed.
    const safe =
      typeof content === 'function' ? async () => this.previewSafe(await content()) : this.previewSafe(content);
    const ephemeral = this.withEphemeral(jid, options);
    const merged = typeof safe === 'function' ? ephemeral : this.previewSafeOptions(safe, ephemeral);
    const renamed: RenamedRecipient = { ...extra.route?.renamed };
    const sent = await this.send(jid, safe, merged, expected, true, renamed, extra.route !== undefined);
    if (sent) {
      extra.onSent?.(sent, { jid: renamed.to ?? jid, renamed });
      void this.host.putStoredMessage(sent)?.catch(err =>
        this.host.logger.warn('Failed to persist sent message to store', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      // Preview metadata must not turn a completed send into a retryable failure.
      let type: MessageType | undefined;
      let contentType: string | undefined;
      try {
        if (sent.message) {
          const normalized = normalizeBaileysContent(sent.message, b.normalizeMessageContent) ?? sent.message;
          contentType = b.getContentType(normalized);
          type = mapBaileysMessageType(
            contentType,
            normalized.audioMessage?.ptt === true,
            isBaileysCatalogShare(normalized),
          );
        }
      } catch (error) {
        this.host.logger.warn('Failed to classify sent message preview', { error: String(error) });
      }
      // An album header and the like only points at other messages: a received one is neither previewed nor
      // announced (see BAILEYS_NON_CONTENT_TYPES), and neither is one this session sends.
      if (!contentType || !BAILEYS_NON_CONTENT_TYPES.has(contentType)) {
        this.host.recordMessage(sent, type);
        // wwjs fires `message_create` for its own API sends, which SessionService turns into `message.sent`.
        // Baileys' own socket-sends echo back only as a `type:'append'` upsert, which handleMessagesUpsert
        // skips by the id send() recorded, so that event never fired for API sends. Emit the outbound
        // "created" callback here for parity: best-effort,
        // and off the response path. No media re-download: the API caller already holds the
        // payload and the REST send path persists it (wwjs, by contrast, does download it on its echo).
        void this.emitOwnSendEcho(sent, extra.album);
      }
      this.confirmLidAfterSend(renamed.phone ?? chatId, renamed.jid ?? jid, expected);
    }
    return {
      id: sent?.key?.id ?? '',
      timestamp: this.host.toUnixSeconds(sent?.messageTimestamp),
      ...(renamed.phone ? { resolvedChatId: renamed.phone } : {}),
      ...this.deliveredChat(chatId, renamed.to ?? jid),
    };
  }

  /** The chat a send went to, when it is not the one the caller named (the contact's LID, or the number resolved). */
  private deliveredChat(chatId: string, jid: string): Pick<MessageResult, 'engineChatId'> {
    const engineChatId = this.host.toNeutralJid(jid);
    return engineChatId === this.host.toNeutralJid(chatId) ? {} : { engineChatId };
  }

  /**
   * Every send goes through here. Content message ids are recorded before the library echoes
   * them back. Baileys re-emits each own send through `messages.upsert` tagged `append`, the
   * same tag WhatsApp uses to replay what the account typed on its phone while the gateway was
   * down, and the id is the only thing that tells the two apart (see handleMessagesUpsert). The
   * record is synchronous on the send's own continuation, ahead of the library's buffered echo.
   *
   * A send that fails after a stop or logout has torn its socket down is not ready (409), the same as
   * one interrupted before it reached the socket; a failure on a socket still in place propagates. A swap
   * found before sock.sendMessage is called sent nothing, so that 409 carries markNothingSent, as does the 400
   * for a recipient WhatsApp reports unregistered; one found after the write was attempted carries
   * markOutcomeUnknown, since the frame may already be on the wire, unless the failure proves the write was never
   * reached (failureAfterSwap). The send is not moved to the new socket: a logout followed by a relink to another
   * account looks the same.
   *
   * A reaction, edit, delete, pin or vote returns once WhatsApp accepted it (acceptedByWhatsApp). The library hands
   * over its echo of the change before that answer is in, so the echo is skipped and the caller announces the change.
   *
   * `content` may be a function, for content that costs work to build (a link preview image): it is
   * called after the recipient check, and its own errors are not send refusals.
   *
   * `renamed` is filled when the number check answered another number than `jid` names (WhatsApp holds some
   * numbers under other digits than people type): the message goes to that number, or to its LID, and a caller
   * that stores the message files it there.
   */
  private async send(
    jid: string,
    content: Parameters<WASocket['sendMessage']>[1] | (() => Promise<Parameters<WASocket['sendMessage']>[1]>),
    options?: Parameters<WASocket['sendMessage']>[2],
    expected?: WASocket,
    applyEphemeral = false,
    renamed?: RenamedRecipient,
    recipientChecked = false,
  ): Promise<WAMessage | undefined> {
    const sock = this.sock(expected);
    this.assertNamedRecipient(jid);
    const recipient = parseWaId(jid);
    let numberIdCacheKey: string | undefined;
    let resolvedCacheKey: string | undefined;
    if (recipient.kind === 'user' && !recipientChecked) {
      numberIdCacheKey = userPart(this.host.toEngineJid(jid));
      let numberId: string | null;
      try {
        numberId = await this.resolveNumberIdCached(jid, sock);
      } catch (error) {
        this.sock(sock);
        if (error instanceof EngineNotReadyError || error instanceof EngineThrottledError) {
          throw markNothingSent(error);
        }
        throw new EngineNotSentError(`WhatsApp could not check the recipient before send: ${String(error)}`);
      }
      this.sock(sock);
      if (!numberId) {
        throw markNothingSent(
          new RecipientUnreachableError(jid, `WhatsApp reports recipient ${jid} is not registered`),
        );
      }
      const canonical = this.host.toEngineJid(numberId);
      resolvedCacheKey = userPart(canonical);
      if (canonical !== jid) {
        jid = await this.toDeliverableJid(numberId, sock);
        if (applyEphemeral) options = this.withEphemeral(jid, options);
        if (renamed && parseWaId(numberId).kind === 'user') Object.assign(renamed, { phone: numberId, jid });
        if (renamed) renamed.to = jid;
      }
    }
    const message = typeof content === 'function' ? await content() : content;
    const mediaUploadTimeoutMs = this.uploadTimeoutMs();
    // Of these changes of a channel post the library reads the answer itself (mapChannelChangeFailure).
    const channelChange =
      jid.endsWith('@newsletter') && ('edit' in message || 'delete' in message || 'react' in message);
    const change =
      'react' in message || 'delete' in message || 'edit' in message || 'pin' in message || 'pollVote' in message;
    const messageId = change ? await this.host.newChangeId() : undefined;
    this.sock(sock);
    const answer = messageId && !channelChange ? listenForAnswer(sock, messageId) : undefined;
    const lost = change ? CONNECTION_LOST_DURING_MESSAGE_CHANGE : CONNECTION_LOST_DURING_SEND_MESSAGE;
    const sendOptions = {
      ...options,
      ...(messageId ? { messageId } : {}),
      upload: uploadBeforeRelay(sock),
      ...(mediaUploadTimeoutMs ? { mediaUploadTimeoutMs } : {}),
    };
    let sent: WAMessage | undefined;
    try {
      sent = await sock.sendMessage(jid, message, sendOptions);
    } catch (error) {
      if (isInvalidRecipientSendError(error)) {
        if (numberIdCacheKey) {
          this.numberIdCache.delete(numberIdCacheKey);
          this.numberIdInFlight.delete(numberIdCacheKey);
        }
        if (resolvedCacheKey && resolvedCacheKey !== numberIdCacheKey) {
          this.numberIdCache.delete(resolvedCacheKey);
          this.numberIdInFlight.delete(resolvedCacheKey);
        }
      }
      const mapped = channelChange ? mapChannelChangeFailure(error) : mapSendRefusal(error);
      if (this.host.getSocketOrNull() === sock) throw mapped;
      throw failureAfterSwap(error, mapped, lost);
    }
    if (!change) this.host.rememberOwnSend(sent?.key?.id);
    else if (sent) this.host.rememberOwnChange?.(sent);
    if (answer) {
      await acceptedByWhatsApp(answer, this.queryBudgetMs, 'the message change', () =>
        this.host.getSocketOrNull() === sock ? undefined : new EngineNotReadyError(lost),
      );
    }
    return sent;
  }

  /**
   * Emit the engine-neutral "message created" callback for a message this session just sent via the API,
   * so downstream `message.sent` webhook/WS/hook delivery matches the whatsapp-web.js engine. Best-effort:
   * a mapping failure must never fail the send that already succeeded.
   */
  private async emitOwnSendEcho(sent: WAMessage, album?: IncomingMessage['album']): Promise<void> {
    const onMessageCreate = this.host.getOnMessageCreate();
    if (!onMessageCreate) return;
    try {
      const b = await this.host.loadLib();
      if (!sent.message || !sent.key?.remoteJid) return;
      const normalizedRoot = normalizeBaileysContent(sent.message, b.normalizeMessageContent) ?? sent.message;
      const contentType = b.getContentType(normalizedRoot);
      // protocol / reaction / empty own messages carry no neutral "sent" content.
      if (!contentType || contentType === 'protocolMessage' || contentType === 'reactionMessage') return;
      const neutral = await this.host.mapMessage(sent, contentType, { skipMediaDownload: true });
      onMessageCreate(album ? { ...neutral, album } : neutral);
    } catch (err) {
      this.host.logger.warn('Failed to emit own-send echo', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Turn an optional quoted-message id into Baileys' `quoted` send option.
   *
   * Baileys quotes by full stored message, never by id, so an id has to be resolved first — and an
   * id we cannot resolve is a hard failure rather than a silent unquoted send: the caller asked for
   * a reply, and a plain message delivered under that name is the wrong result reported as success.
   */
  private async quoteOption(
    quotedMessageId?: string,
    expected?: WASocket,
  ): Promise<MiscMessageGenerationOptions | undefined> {
    if (!quotedMessageId) return undefined;
    if (expected) this.sock(expected);
    const quoted = await this.requireStored(quotedMessageId);
    if (expected) this.sock(expected);
    return { quoted };
  }

  /**
   * Resolve a previously-seen message from the store, or throw a clear not-found error.
   *
   * A message deleted for everyone is kept with its content removed, and is not found here unless
   * `allowDeleted`: quoting it would hand WhatsApp the deleted content again (Baileys copies the
   * quoted message into the reply's contextInfo), and there is nothing left to forward, react to or
   * edit. A message the session knows was deleted is treated the same while its stored copy still
   * holds the content, as it can when the delete overtook the original's own store write. An edit
   * that overtook it the same way is applied to a copy, so a quote or forward carries the edited text.
   *
   * An album header this session sent is stored too, so a recipient that could not decrypt it can ask
   * for it again. It holds no content, so it is not found here, as a received header, never stored, is not.
   */
  private async requireStored(messageId: string, allowDeleted = false): Promise<WAMessage> {
    // Every lookup/clone below runs strictly before any WhatsApp write, so any DB/parse/loader failure
    // proves nothing was sent.
    try {
      // A row an earlier version wrote may still hold a fast-ratchet distribution, which Baileys would quote and click by.
      const found = withoutFastRatchetDistribution(await this.host.getStoredMessage(messageId));
      const deleted = !found?.message || this.host.wasDeletedForEveryone(messageId);
      if (!found?.key || (deleted && !allowDeleted)) {
        // Every caller looks the message up before it writes anything, so nothing was sent.
        throw markNothingSent(new MessageNotFoundError(messageId));
      }
      if (isBaileysAlbumHeader(found.message)) throw markNothingSent(new MessageNotFoundError(messageId));
      if (!found.message) return found;
      const edited = deleted ? undefined : this.host.pendingEditOf(messageId, found.key);
      const { proto, normalizeMessageContent } = await this.host.loadLib();
      // The store keeps the message as JSON, where the library's encoder takes the name of an enum value for 0.
      const message = proto.Message.fromObject(found.message);
      if (edited !== undefined) {
        const content = normalizeBaileysContent(message, normalizeMessageContent);
        if (content) setBaileysText(content, edited);
      }
      return { ...found, message };
    } catch (error) {
      throw markNothingSent(error);
    }
  }

  /**
   * Apply a change this session just made to the stored copy. The change already went out, so a store that cannot
   * answer keeps it (`kept`, the same change as data) to apply once it does: a delete the copy missed would leave the
   * taken-back text in it to quote, forward or resend.
   */
  private async changeStored(
    messageId: string,
    changeId: string | null | undefined,
    change: (stored: WAMessage) => WAMessage | null,
    kept: StoredChange,
    clears = this.host.accountClears?.(),
  ): Promise<void> {
    if (clears !== this.host.accountClears?.()) return;
    try {
      await this.host.updateStoredMessage(messageId, change);
    } catch (err) {
      if (isDatabaseUnavailable(err) && clears === this.host.accountClears?.() && this.host.keepStoredChange) {
        this.host.logger.warn('Keeping an edit or delete of a stored copy, to apply it once the store answers', {
          msgId: messageId,
          kind: kept.kind,
          error: err instanceof Error ? err.message : String(err),
          action: 'baileys_copy_change_kept',
        });
        return this.host.keepStoredChange(messageId, changeId || `${messageId}:${kept.kind}`, kept);
      }
      this.host.logger.warn('Failed to apply an edit or delete to the message store', {
        msgId: messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The stored key must belong to the requested chat — acting with another chat's key is a
   * not-found here, not a cross-chat write (a pin sent into chat A referencing chat B's message, or
   * a star indexed under the wrong conversation, would report success). Both sides are neutralized
   * so @c.us/@s.whatsapp.net (and a known lid<->pn twin) compare equal, and a received broadcast-list
   * message is found under the sender chat it is reported in. Every caller checks before it writes, so
   * the not-found carries markNothingSent (the lid query it may run writes no message).
   */
  private async assertStoredInChat(
    target: WAMessage,
    chatId: string,
    messageId: string,
    socket: WASocket,
  ): Promise<void> {
    this.sock(socket);
    const persisted = await storedKeyInChatPersisted(
      target.key,
      chatId,
      this.host.findPersistedLidPhone?.bind(this.host),
    );
    this.sock(socket);
    if (persisted) return;
    const requested = parseWaId(chatId);
    const stored = parseWaId(
      baileysChatJid(target.key.remoteJid ?? '', target.key.participant, target.key.fromMe === true),
    );
    if ((requested.kind === 'user' && stored.kind === 'lid') || (requested.kind === 'lid' && stored.kind === 'user')) {
      const phone = requested.kind === 'user' ? requested.userPart : stored.userPart;
      const lid = requested.kind === 'lid' ? requested.userPart : stored.userPart;
      if (typeof socket.executeUSyncQuery === 'function') {
        let library: Awaited<ReturnType<typeof this.host.loadLib>>;
        try {
          library = await this.host.loadLib();
        } catch (error) {
          throw markNothingSent(error);
        }
        this.sock(socket);
        let confirmed: boolean;
        try {
          confirmed = await queryLidPhone(socket, library, phone, lid, this.queryBudgetMs);
        } catch (error) {
          this.sock(socket);
          // A read before any write, so no message went out whatever stopped it. A rate limit keeps its own
          // class, which already says so.
          if (error instanceof EngineTransportError && !(error instanceof EngineThrottledError)) {
            throw new EngineNotSentError(error.message);
          }
          throw markNothingSent(error);
        }
        this.sock(socket);
        if (confirmed) {
          this.host.recordLidMapping(`${lid}@lid`, `${phone}@s.whatsapp.net`);
          return;
        }
      }
    }
    throw markNothingSent(new MessageNotFoundError(messageId, chatId));
  }

  /** One message with a file, found where every action on a message finds it: in the messages this session keeps. */
  async findMessageMedia(chatId: string, messageId: string): Promise<FoundMessageMedia> {
    this.host.ensureReady();
    const socket = this.sock();
    const stored = await this.requireStored(messageId);
    await this.assertStoredInChat(stored, chatId, messageId, socket);
    const { getContentType, normalizeMessageContent } = await this.host.loadLib();
    const content = normalizeBaileysContent(stored.message, normalizeMessageContent);
    const contentType = contentTypeOf(content, getContentType);
    if (!hasBaileysFile(content, contentType)) throw noFileError(messageId);
    const message = await this.host.mapMessage(stored, contentType, { skipMediaDownload: true });
    if (message.fromMe) message.deliveryStatus = mapBaileysStatus(stored.status) ?? undefined;
    const download = async (): Promise<MessageMediaFile> => {
      this.host.ensureReady();
      try {
        return await this.host.downloadFile(stored, message.media);
      } catch (error) {
        // A connection that closed or was replaced ends a download too, and says nothing of the message.
        this.sock(socket);
        throw error;
      }
    };
    return { message, download };
  }

  async starMessage(chatId: string, messageId: string, star: boolean): Promise<void> {
    this.host.ensureReady();
    const socket = this.sock();
    const target = await this.requireStored(messageId);
    await this.assertStoredInChat(target, chatId, messageId, socket);
    // fromMe is load-bearing: the same message id addresses a different message depending on
    // direction, so omitting it would star the wrong side of the conversation.
    // chatModify keys the star app-state index by the raw jid (no jidNormalizedUser, unlike the send
    // path), so it takes the chat the message is stored in, folded to the engine form: a neutral @c.us,
    // or the phone jid of a chat keyed by the contact's lid, would index a phantom chat and the star
    // would silently apply to nothing.
    const indexJid = this.host.toEngineJid(target.key.remoteJid ?? chatId);
    const sock = this.sock(socket);
    this.host.noteOwnChatWrite?.(indexJid, 'star');
    await this.confirmed(
      sock.chatModify(
        { star: { messages: [{ id: target.key.id!, fromMe: target.key.fromMe ?? false }], star } },
        indexJid,
      ),
      'the star change',
    );
  }

  /**
   * Pin/unpin a message IN THE CHAT. Deliberately not `chatModify({pin})` — that pins the chat
   * itself in the chat list, a different feature that happens to share the word.
   */
  async pinMessage(chatId: string, messageId: string, durationSeconds: number): Promise<void> {
    this.host.ensureReady();
    const socket = this.sock();
    const target = await this.requireStored(messageId);
    await this.assertStoredInChat(target, chatId, messageId, socket);
    // Read the enum through the LAZY loader rather than a static import. @whiskeysockets/baileys is
    // pure ESM and every other site in this codebase defers it to first connect; a module-scope
    // require would drag ~590 modules into boot even for whatsapp-web.js-only processes.
    const { proto } = await this.host.loadLib();
    await this.send(
      await this.toDeliverableJid(chatId, socket),
      {
        pin: target.key,
        type: proto.PinInChat.Type.PIN_FOR_ALL,
        // WhatsApp recognises only these three windows; the DTO rejects anything else before we
        // get here, so the cast documents the contract rather than widening it.
        time: durationSeconds as 86400 | 604800 | 2592000,
      },
      undefined,
      socket,
    );
  }

  async unpinMessage(chatId: string, messageId: string): Promise<void> {
    this.host.ensureReady();
    const socket = this.sock();
    const target = await this.requireStored(messageId);
    await this.assertStoredInChat(target, chatId, messageId, socket);
    const { proto } = await this.host.loadLib();
    // `time` is meaningless for an unpin and is omitted rather than sent as a dummy value.
    await this.send(
      await this.toDeliverableJid(chatId, socket),
      {
        pin: target.key,
        type: proto.PinInChat.Type.UNPIN_FOR_ALL,
      },
      undefined,
      socket,
    );
  }
}
