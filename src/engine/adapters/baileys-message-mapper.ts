import { createHash } from 'node:crypto';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { Chat, proto, WAMessage } from '@whiskeysockets/baileys';
import {
  AdReferral,
  DeliveryStatus,
  EventResponseKind,
  IncomingMessage,
  MessageType,
} from '../interfaces/whatsapp-engine.interface';
import { chatKind, parseWaId, toNeutralJid } from '../identity/wa-id';
import { boundPollOptions, boundPollText } from './message-mapper';

/**
 * Content types that change or annotate another message and carry nothing of their own: a poll vote,
 * an in-chat pin, a keep-in-chat toggle, an album header (its photos arrive as their own messages), an
 * encrypted reaction, an event RSVP, an encrypted edit, a comment on a message, an option added to a poll, a
 * note that someone shared a status on (WhatsApp shows none) and a notice of a chat's sharing settings. Mapped,
 * they would surface as a bodyless `unknown` message, so the live and history paths drop them instead. The live
 * path first reads an encrypted edit or reaction it holds the secret for (baileys-secret-payload.ts),
 * and drops only what it cannot read.
 */
export const BAILEYS_NON_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'pollUpdateMessage',
  'pinInChatMessage',
  'keepInChatMessage',
  'albumMessage',
  'encReactionMessage',
  'encEventResponseMessage',
  'secretEncryptedMessage',
  'encCommentMessage',
  'commentMessage',
  'pollAddOptionMessage',
  'statusNotificationMessage',
  'limitSharingMessage',
  'acp2SettingMessage',
  // A scheduled message still sealed. Baileys hands it over again under the same id, with its content, once WhatsApp
  // sends the key; a stored placeholder would make that delivery a duplicate.
  'conditionalRevealMessage',
]);

/**
 * Whether a message has no content of its own: one of the types above, or the answer to a business's request to call,
 * which WhatsApp Web shows nowhere.
 */
export function hasNoContentOfItsOwn(content: proto.IMessage | null | undefined, type: string | undefined): boolean {
  return (
    (type !== undefined && BAILEYS_NON_CONTENT_TYPES.has(type)) ||
    content?.interactiveResponseMessage?.nativeFlowResponseMessage?.name === 'call_permission_request'
  );
}

const FAST_RATCHET_DISTRIBUTION = 'fastRatchetKeySenderKeyDistributionMessage';

/** `ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE`: a client asks a bot to greet it. */
const REQUEST_WELCOME_MESSAGE = 18 as proto.Message.ProtocolMessage.Type;

/**
 * Top-level Message keys that carry no user content: sender-key distributions (Signal traffic every group participant
 * emits on its first write or a key rotation), the root key of a group and the root secret of a chat, history-sync
 * notices, and `call`, which Baileys makes a message of when a group call rings, besides the `call` event that reports
 * it. `messageContextInfo` rides along on real content too, so on its own it is not enough to call a message noise (see
 * {@link isNoiseOnly}).
 */
export const PROTOCOL_NOISE_KEYS: ReadonlySet<string> = new Set([
  'senderKeyDistributionMessage',
  FAST_RATCHET_DISTRIBUTION,
  'groupRootKeyShare',
  'rootSecretDistributeMessage',
  'messageContextInfo',
  'messageHistoryNotice',
  'messageHistoryBundle',
  'call',
]);

/** The helpers of the loaded library that name the content a message carries. */
export type ContentTypeLib = Pick<typeof BaileysLib, 'normalizeMessageContent' | 'getContentType'>;
/** What {@link countedMessageKind} asks of the library: its own tests of a real message and of the chat it files one under. */
export type CountedMessageLib = ContentTypeLib &
  Pick<typeof BaileysLib, 'isRealMessage' | 'getChatId' | 'jidNormalizedUser'>;

/**
 * Whether a normalized message is made of protocol noise alone, which nothing announces. `messageContextInfo` is also
 * carried by real content and by a type newer than the bundled proto, so a message of that key alone is not noise,
 * unless `ciphertextStub` says part of its stanza failed to decrypt: what survived of that is dropped whatever it holds,
 * so that a redelivery carrying the real body is not skipped as a duplicate.
 */
export function isNoiseOnly(content: object | null | undefined, ciphertextStub = false): boolean {
  const keys = Object.keys(content ?? {});
  return (
    keys.every(key => PROTOCOL_NOISE_KEYS.has(key)) &&
    (ciphertextStub || keys.some(key => key !== 'messageContextInfo'))
  );
}

/**
 * The `FutureProofMessage` envelopes around ordinary content that WhatsApp Web opens (WAWebFutureproofProtoUtils and its
 * sticker parser) and Baileys' `normalizeMessageContent` does not.
 */
export const UNOPENED_WRAPPERS = [
  'lottieStickerMessage',
  'groupMentionedMessage',
  'spoilerMessage',
  'botInvokeMessage',
  'botForwardedMessage',
  'botGroupParticipantMessage',
  'questionMessage',
  'questionReplyMessage',
  'newsletterAdminProfileMessage',
  'newsletterAdminProfileStatusMessage',
  'newsletterScheduledMessage',
  'audioStickerPackMessage',
] as const;

/** The content inside the first of `UNOPENED_WRAPPERS` a normalized message carries. */
export const unopenedInner = (content: proto.IMessage | null | undefined): proto.IMessage | undefined =>
  UNOPENED_WRAPPERS.map(name => content?.[name]?.message).find(Boolean) ?? undefined;

/**
 * Unwrap a Baileys message's protobuf envelopes, including those Baileys leaves closed ({@link UNOPENED_WRAPPERS}).
 * Bounded to five passes like Baileys' own `normalizeMessageContent`.
 */
export function normalizeBaileysContent(
  message: proto.IMessage | null | undefined,
  normalizeMessageContent?: ContentTypeLib['normalizeMessageContent'],
): proto.IMessage | undefined {
  let current: proto.IMessage | undefined = message ?? undefined;
  for (let depth = 0; depth < 5 && current; depth++) {
    const normalized: proto.IMessage = normalizeMessageContent?.(current) ?? current;
    const inner = unopenedInner(normalized);
    if (!inner) return normalized;
    current = inner;
  }
  return current;
}

/**
 * The key of the content a normalized message carries, as Baileys' `getContentType` names it, except that the noise keys
 * are passed over. Baileys passes over the plain sender-key distribution by name, but the fast-ratchet one contains
 * `Message` too, and Baileys merges the decrypted parts of a stanza in the order the stanza lists them: a real message
 * whose parts merged with it first would be typed by it, announced as `unknown` and judged by the wrong key.
 */
export function contentTypeOf(
  content: proto.IMessage | null | undefined,
  getContentType: ContentTypeLib['getContentType'],
): string | undefined {
  const type = getContentType(content ?? undefined);
  if (type === undefined || !PROTOCOL_NOISE_KEYS.has(type)) return type;
  const rest = Object.entries(content ?? {}).filter(([key]) => !PROTOCOL_NOISE_KEYS.has(key));
  return getContentType(Object.fromEntries(rest));
}

/**
 * The message without a fast-ratchet sender-key distribution merged into it, or the message itself when it holds none.
 * Baileys applies a distribution while it decrypts the stanza and never reads this key again, but its own readers of a
 * message (the media download, the quote of a reply) type it by the first key that contains `Message`, which a
 * distribution merged in before the content is, as {@link contentTypeOf} passes over it for the adapter's own readers.
 * Only this key goes: `messageContextInfo` carries the secret that later edits, reactions and votes are read with, and
 * the plain distribution is passed over by Baileys already. A copy, so the message Baileys holds is left as it is.
 */
export function withoutFastRatchetDistribution<T extends { message?: proto.IMessage | null } | null | undefined>(
  msg: T,
): T {
  const content = msg?.message;
  if (!msg || !content || !Object.hasOwn(content, FAST_RATCHET_DISTRIBUTION)) return msg;
  const rest = Object.entries(content).filter(([key]) => key !== FAST_RATCHET_DISTRIBUTION);
  return { ...msg, message: Object.fromEntries(rest) };
}

/**
 * Whether a normalized message is none of its own: protocol noise alone, one that {@link hasNoContentOfItsOwn}, or a
 * request for a bot's greeting, which the library counts because it does not open the `botInvokeMessage` around it. The
 * live path and the history capture drop such a message, and every list that has to agree with them asks this.
 */
export function isNonContent(
  content: proto.IMessage | null | undefined,
  getContentType: ContentTypeLib['getContentType'],
): boolean {
  return (
    isNoiseOnly(content) ||
    content?.protocolMessage?.type === REQUEST_WELCOME_MESSAGE ||
    hasNoContentOfItsOwn(content, contentTypeOf(content, getContentType))
  );
}

/**
 * A live chat update without what a message that is none of its own put in it: its unread count, its time and the
 * message itself. Baileys counts whatever is not a plain reaction, edit, delete or poll vote as a received message, so
 * a contact's encrypted edit or reaction, a pin, a keep-in-chat toggle, an album header, an event RSVP, an encrypted
 * comment or a lone fast-ratchet sender-key distribution listed the chat unread with nothing new to read, and, by its
 * time, brought back a chat WhatsApp had deleted, which only a message of its own may do. Only an update that counts
 * exactly one message is recognised here: Baileys' event buffer adds the counts of one flush and keeps the last message
 * alone, so any other count may hold a message of its own, and is settled with the messages of its flush instead
 * ({@link withoutNonContentOnlyFlush}). For the same reason the message has to be one Baileys counts, received and with
 * no stub type: after a contact's text, the account's own pin or edit in the same flush leaves the text's count of one
 * beside a message that was never counted. The account's own message carries no count at all, so an own count in the
 * update belongs to something else and leaves it whole.
 *
 * Whatever else the update carries (a timer, a name, a mute, a pin, `archived`) is still the chat's. `undefined` says
 * nothing is left of it but its id, which a store that has never seen the chat would take for a chat of its own.
 *
 * An unread mark set on the phone, or its undo, that Baileys delivers in the same flush just before such a message, as
 * after a reconnect, is folded into the message's count (a read adds its zero). The stamp of the action tells it, so it is
 * what is left of the count.
 */
export function withoutNonContentMessage(
  update: Partial<Chat>,
  lib: ContentTypeLib | undefined,
): Partial<Chat> | undefined {
  const last = nonContentLast(update, lib);
  if (!last || (last.key?.fromMe === true ? Object.hasOwn(update, 'unreadCount') : update.unreadCount !== 1)) {
    return update;
  }
  return withoutMessageParts(update, false);
}

/**
 * The app-state action that set a field of a chat update, as the patched library records it under a registered symbol
 * per field (scripts/patch-baileys-sync-actions.js): when it was made (epoch ms) and the value it set.
 */
export function syncActionOf(record: Partial<Chat>, field: string): { at?: unknown; value?: unknown } | undefined {
  return (record as Record<symbol, { at?: unknown; value?: unknown } | undefined>)[
    Symbol.for(`openwa.sync-action.${field}`)
  ];
}

/**
 * The update without its message and its time, and without its count unless `keepCount`; undefined when only its id is
 * left. A mark or its undo that the count had taken in, or that a read of the message cancelled with it, is still told.
 */
function withoutMessageParts(update: Partial<Chat>, keepCount: boolean): Partial<Chat> | undefined {
  const rest = { ...update };
  if (!keepCount) delete rest.unreadCount;
  const action = syncActionOf(update, 'unreadCount');
  if (action && !Object.hasOwn(rest, 'unreadCount')) rest.unreadCount = action.value as Chat['unreadCount'];
  delete rest.conversationTimestamp;
  delete rest.messages;
  return Object.keys(rest).every(key => key === 'id' || key === 'conditional') ? undefined : rest;
}

/**
 * Whether a live chat update ends in a message that is none of its own from a contact and does not count exactly one
 * message. The library's event buffer adds the counts of a flush, lowers the sum for a message the account read on
 * another device (the count is gone when it reaches zero) and replaces it for an unread mark, so the count cannot say
 * whether the chat holds a message of its own. The buffer emits the chat updates of a flush before its messages, so the
 * answer comes with the messages ({@link countedMessageKind}), and the update is held until they have been seen.
 */
export function mayHoldOnlyNonContent(update: Partial<Chat>, lib: ContentTypeLib | undefined): boolean {
  const last = nonContentLast(update, lib);
  return !!last && last.key?.fromMe !== true && update.unreadCount !== 1;
}

/**
 * The update of a flush that counted no message of its own for the chat, only `noContent` of them that are none of
 * their own (see {@link mayHoldOnlyNonContent}): without the message and the time, which would date the chat or bring
 * back one WhatsApp deleted, and without the count when the messages explain it. They add one each and a read on
 * another device only lowers the sum, so a count from 1 to `noContent` is theirs. One that is not stays: a mark set on
 * the phone (below zero, or cancelled), more than they add up to, or the zero of a read.
 */
export function withoutNonContentOnlyFlush(
  update: Partial<Chat>,
  lib: ContentTypeLib | undefined,
  noContent: number,
): Partial<Chat> | undefined {
  const last = nonContentLast(update, lib);
  if (!last || last.key?.fromMe === true) return update;
  const count = update.unreadCount;
  return withoutMessageParts(update, !(typeof count === 'number' && count >= 1 && count <= noContent));
}

/**
 * Whether a history chunk or an upsert of a chat ends in a message that is none of its own from a contact and counts
 * more than one message: the chunk's count is its own plus one for each such message merged into it, and
 * {@link withoutMergedNonContentMessage} cannot tell from the chunk alone how many were merged. Held as a live update is.
 */
export function mayCountSeveralNonContent(update: Partial<Chat>, lib: ContentTypeLib | undefined): boolean {
  const last = nonContentLast(update, lib);
  return !!last && last.key?.fromMe !== true && (update.unreadCount ?? 0) >= 2;
}

/**
 * How the library's unread count takes a message of a flush: undefined when it does not count it (the account's own,
 * one with a stub type, or one the library does not take for a real message, such as a plain reaction or a poll vote),
 * otherwise whether it is none of its own, as {@link withoutNonContentMessage} reads it.
 */
export function countedMessageKind(message: WAMessage, lib: CountedMessageLib): 'content' | 'noContent' | undefined {
  if (message.key.fromMe || message.messageStubType || !message.message || !lib.isRealMessage(message))
    return undefined;
  // A comment decrypted by the library replaces its encrypted original under the same key, and is dropped as it is.
  if (message.commentMetadata) return 'noContent';
  return isNonContent(normalizeBaileysContent(message.message, lib.normalizeMessageContent), lib.getContentType)
    ? 'noContent'
    : 'content';
}

/** The chat the library files a message under, as its chat update names it; undefined for a key it cannot file. */
export function countedChatId(key: WAMessage['key'], lib: CountedMessageLib): string | undefined {
  try {
    return lib.jidNormalizedUser(lib.getChatId(key)) || undefined;
  } catch {
    return undefined; // the library throws for such a key before it counts the message
  }
}

/** The time {@link withoutMergedNonContentMessage} took out of a chat, by the chat it returned. */
const droppedMessageTimes = new WeakMap<object, number>();

/**
 * A chat of a history chunk or an upsert, without the time and message of a last message that is none of its own. While
 * the library's event buffer holds such a chat, it merges a chat update into it: the update's message, its time and its
 * count added to the chunk's. The chat then reached the store with a time that is the message's, which brings back a
 * chat WhatsApp deleted, and with the message as its last. The time is taken out only when it is the message's: a chunk
 * newer than a message that came before it keeps its own, which stays.
 *
 * As for a live update ({@link withoutNonContentMessage}), only a chat that counts exactly `count` messages is
 * recognised, one by default: a received message leaves a count of one, one of the account's own leaves none. A larger
 * count may hold a message of its own, and a deleted chat that lost its time would drop the count of a text of the same
 * flush, which is recorded only afterwards and brings the chat back with none. So a chunk that held a count of its own,
 * or that a text was merged into as well, is left as it is: it keeps the time and message of the last update merged
 * into it. The lifecycle passes the number of messages of the flush that are none of their own when they are every
 * message counted for the chat ({@link mayCountSeveralNonContent}).
 *
 * The count stays whatever it is: it is the chunk's count plus the count of every update merged into it, and nothing in
 * the chat says whether the chunk held a count to add to (the library replaces one that is not a number), so the
 * message's count cannot be told from the rest. A pin merged into a chunk therefore still raises that chat's count by
 * one, and two of them by two.
 *
 * The time that was taken out is the only time the phone gave a chat the session may know nothing else of, which is
 * listed at the epoch without it. The filter cannot see the session, so it names the time ({@link droppedMessageTime})
 * and the session store gives it back to a chat that is not deleted and holds no time of its own.
 */
export function withoutMergedNonContentMessage(
  chat: Partial<Chat>,
  lib: ContentTypeLib | undefined,
  count = 1,
): Partial<Chat> {
  const last = nonContentLast(chat, lib);
  if (!last || (last.key?.fromMe === true ? (chat.unreadCount ?? 0) > 0 : chat.unreadCount !== count)) return chat;
  const rest = { ...chat };
  delete rest.messages;
  if (last.messageTimestamp != null && Number(rest.conversationTimestamp) === Number(last.messageTimestamp)) {
    droppedMessageTimes.set(rest, Number(rest.conversationTimestamp));
    delete rest.conversationTimestamp;
  }
  return rest;
}

/**
 * The time a chat returned by {@link withoutMergedNonContentMessage} lost because it was only that of its last message,
 * which is none of its own; undefined for any other chat. A copy of the returned chat names none, so a chat handed on in
 * another shape keeps the time out, as the filter leaves it.
 */
export function droppedMessageTime(chat: object): number | undefined {
  return droppedMessageTimes.get(chat);
}

/** The last message of a chat or chat update when it is none of its own and has content and no stub type. */
function nonContentLast(chat: Partial<Chat>, lib: ContentTypeLib | undefined): proto.IWebMessageInfo | undefined {
  const last = chat.messages?.[0]?.message;
  if (!lib || !last?.message || last.messageStubType) return undefined;
  return isNonContent(normalizeBaileysContent(last.message, lib.normalizeMessageContent), lib.getContentType)
    ? last
    : undefined;
}

/**
 * Map Baileys' `EventResponseMessage.EventResponseType` (UNKNOWN=0, GOING=1, NOT_GOING=2, MAYBE=3)
 * to the neutral RSVP kind. Matched by number so the mapper needs no runtime proto import.
 */
export function mapBaileysEventResponseType(type: number | null | undefined): EventResponseKind {
  switch (type) {
    case 1:
      return 'going';
    case 2:
      return 'not_going';
    case 3:
      return 'maybe';
    default:
      return 'unknown';
  }
}

/**
 * Map a Baileys message content-type token (from `getContentType`) to the engine-neutral
 * {@link MessageType}. `audioMessage` splits on the `ptt` flag into `voice` vs `audio`,
 * mirroring the wwjs `ptt -> voice` mapping. Anything unmapped becomes `unknown`.
 *
 * Note: Baileys surfaces phone calls through the dedicated `call` socket event (a `WACallEvent`),
 * never as a message content type returned by `getContentType`, so `call`-typed messages are
 * intentionally not produced on this engine — unlike the wwjs adapter, which sources call detail
 * from the gated `getChatHistory` path.
 */
export function mapBaileysMessageType(
  contentType: string | undefined,
  isPtt = false,
  isCatalogShare = false,
): MessageType {
  switch (contentType) {
    case 'conversation':
    case 'extendedTextMessage':
      return 'text';
    // An instant photo or video, which disappears after a day at most, is an ImageMessage or VideoMessage under a
    // content key of its own, and so is a round video note.
    case 'imageMessage':
    case 'instantImageMessage':
      return 'image';
    case 'videoMessage':
    case 'instantVideoMessage':
    case 'ptvMessage':
      return 'video';
    case 'audioMessage':
      return isPtt ? 'voice' : 'audio';
    case 'documentMessage':
    case 'documentWithCaptionMessage':
      return 'document';
    case 'stickerMessage':
      return 'sticker';
    case 'locationMessage':
    case 'liveLocationMessage':
      return 'location';
    case 'contactMessage':
    case 'contactsArrayMessage':
      return 'contact';
    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3':
    case 'pollCreationMessageV4':
    case 'pollCreationMessageV5':
    case 'pollCreationMessageV6':
      // Native polls; WhatsApp bumps the content key across versions, all map to the same neutral type.
      // V4 to V6 are read from the pinned library's proto schema (see pollCreationOf).
      return 'poll';
    case 'interactiveMessage':
    case 'buttonsMessage':
    case 'templateMessage':
    case 'listMessage':
    case 'interactiveResponseMessage':
    case 'buttonsResponseMessage':
    case 'templateButtonReplyMessage':
    case 'listResponseMessage':
      // WhatsApp Business interactive shapes (OTP/verification codes, button/template prompts) and
      // the replies when a user taps one. They carry display text that {@link extractBaileysBody}
      // flattens into `body`, so they surface as `text` instead of being dropped as `unknown` with
      // an empty body (#562). Prompt messages also populate {@link IncomingMessage.buttons}; replies
      // populate {@link IncomingMessage.button}.
      return 'text';
    case 'orderMessage':
      return 'order';
    case 'productMessage':
      // A shared product card — or, with the `catalog` arm set instead of `product`, a share of the
      // whole catalog (there is no `catalogMessage` content type). A catalog share carries no
      // product id, so it stays `unknown` rather than a `product` with nothing to act on; its title
      // still reaches `body` via {@link extractBaileysBody}.
      return isCatalogShare ? 'unknown' : 'product';
    case 'placeholderMessage':
      // Meta masks high-security business messages (enterprise OTPs, banking alerts) on linked/
      // companion devices — which Baileys is — delivering a bodyless `placeholderMessage` (its only
      // PlaceholderType is MASK_LINKED_DEVICES). The text is withheld by design and never arrives on
      // this device (a resend cannot recover it), so surface it as its own `masked` type rather than
      // an indistinguishable `unknown` empty bubble, so clients can explain it (#574).
      return 'masked';
    default:
      return 'unknown';
  }
}

/**
 * The inbound message-content subset the body extractor reads. Declared structurally (not
 * `proto.IMessage`) so body extraction is unit-testable with plain objects and stays decoupled from
 * the Baileys proto shape — mirroring the rationale for {@link BaileysIncomingFields}.
 */
export interface BaileysBodyContent {
  conversation?: string | null;
  extendedTextMessage?: { text?: string | null } | null;
  imageMessage?: { caption?: string | null } | null;
  videoMessage?: { caption?: string | null } | null;
  instantImageMessage?: { caption?: string | null } | null;
  instantVideoMessage?: { caption?: string | null } | null;
  documentMessage?: { caption?: string | null } | null;
  interactiveMessage?: { body?: { text?: string | null } | null } | null;
  buttonsMessage?: { contentText?: string | null } | null;
  templateMessage?: {
    hydratedTemplate?: { hydratedContentText?: string | null } | null;
    hydratedFourRowTemplate?: { hydratedContentText?: string | null } | null;
    /** A template can hold an interactive message instead, which is what WhatsApp Web shows of it. */
    interactiveMessageTemplate?: { body?: { text?: string | null } | null } | null;
  } | null;
  interactiveResponseMessage?: { body?: { text?: string | null } | null } | null;
  /** A business list prompt's description (or title when description is absent). */
  listMessage?: { description?: string | null; title?: string | null } | null;
  /** A poll's question; the wire bumps the content key across versions, all carry `name`. */
  pollCreationMessage?: { name?: string | null } | null;
  pollCreationMessageV2?: { name?: string | null } | null;
  pollCreationMessageV3?: { name?: string | null } | null;
  pollCreationMessageV5?: { name?: string | null } | null;
  pollCreationMessageV6?: { name?: string | null } | null;
  /** A wrapper whose inner message carries the poll under one of the keys above. */
  pollCreationMessageV4?: { message?: PollCreationKeys<{ name?: string | null }> | null } | null;
  /** A shared WhatsApp event; only its display name is surfaced as text. */
  eventMessage?: { name?: string | null } | null;
  /** The user tapping a business message button: which visible label they pressed. */
  buttonsResponseMessage?: { selectedDisplayText?: string | null } | null;
  templateButtonReplyMessage?: { selectedDisplayText?: string | null } | null;
  /** The user picking a row from a business list message. */
  listResponseMessage?: { title?: string | null } | null;
  /** A single shared contact card. */
  contactMessage?: { vcard?: string | null } | null;
  /** Several contact cards shared together; each carries its own vCard. */
  contactsArrayMessage?: { contacts?: Array<{ vcard?: string | null }> | null } | null;
  /** A placed order: the customer's note, else the order's own title. */
  orderMessage?: { message?: string | null; orderTitle?: string | null } | null;
  /** What somebody wrote with a live location, or with an invite to a group or to manage or follow a channel. */
  liveLocationMessage?: { caption?: string | null } | null;
  groupInviteMessage?: { caption?: string | null } | null;
  newsletterAdminInviteMessage?: { caption?: string | null } | null;
  newsletterFollowerInviteMessageV2?: { caption?: string | null } | null;
  /** A shared product card: the accompanying text, else the product's — or the catalog's — title. */
  productMessage?: {
    body?: string | null;
    product?: { title?: string | null } | null;
    catalog?: { title?: string | null } | null;
  } | null;
}

/** A poll's question as it reaches the body, bounded like the poll's own copy of it. */
const pollQuestion = (name: string | null | undefined): string | undefined =>
  name == null ? undefined : boundPollText(name);

/** The content keys that carry a PollCreationMessage directly. */
interface PollCreationKeys<P> {
  pollCreationMessage?: P | null;
  pollCreationMessageV2?: P | null;
  pollCreationMessageV3?: P | null;
  pollCreationMessageV5?: P | null;
  pollCreationMessageV6?: P | null;
}

/**
 * The poll a message carries under one of {@link PollCreationKeys}. `pollCreationMessageV4` is a
 * FutureProofMessage that the library's normalizeMessageContent does not open, so callers read its
 * inner message with this once, one level down. V4 to V6 (V5 and V6 are a PollCreationMessage with
 * more fields) are handled from the proto schema of the pinned library; no inbound message under any
 * of these keys has been captured from a live account.
 */
const pollCreationOf = <P>(content: PollCreationKeys<P> | null | undefined): P | undefined =>
  content?.pollCreationMessage ??
  content?.pollCreationMessageV2 ??
  content?.pollCreationMessageV3 ??
  content?.pollCreationMessageV5 ??
  content?.pollCreationMessageV6 ??
  undefined;

/**
 * Extract the display text of an inbound Baileys message: plain text first, then a media caption,
 * then the WhatsApp Business interactive shapes (interactive / buttons / template / interactive-
 * response) whose text was previously dropped — the OTP/verification text businesses send via these
 * shapes (#562), then the text-shaped non-conversation content whose display text whatsapp-web.js
 * already exposes as `body` and Baileys used to drop silently: a poll's question, a shared event's
 * name, which button label the user tapped, a list row's title, and a shared contact card's
 * vCard(s). Multiple vCards from a `contactsArrayMessage` are newline-joined; RFC 6350 allows
 * concatenated vCards in one stream, so this is a single valid multi-card body, not string mangling.
 * Then what somebody wrote with a live location or an invite, and with an order or a product.
 * Returns `''` when the message carries no extractable text. Pass the NORMALIZED content
 * (ephemeral/viewOnce/documentWithCaption wrappers already unwrapped), as the adapter does.
 */
export function extractBaileysBody(content: BaileysBodyContent): string {
  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.instantImageMessage?.caption ??
    content.instantVideoMessage?.caption ??
    content.documentMessage?.caption ??
    content.interactiveMessage?.body?.text ??
    content.buttonsMessage?.contentText ??
    (content.templateMessage?.hydratedTemplate?.hydratedContentText ||
      content.templateMessage?.hydratedFourRowTemplate?.hydratedContentText ||
      content.templateMessage?.interactiveMessageTemplate?.body?.text) ??
    content.interactiveResponseMessage?.body?.text ??
    (content.listMessage?.description || content.listMessage?.title) ??
    pollQuestion(content.pollCreationMessage?.name) ??
    pollQuestion(content.pollCreationMessageV2?.name) ??
    pollQuestion(content.pollCreationMessageV3?.name) ??
    pollQuestion(content.pollCreationMessageV5?.name) ??
    pollQuestion(content.pollCreationMessageV6?.name) ??
    pollQuestion(pollCreationOf(content.pollCreationMessageV4?.message)?.name) ??
    content.eventMessage?.name ??
    content.buttonsResponseMessage?.selectedDisplayText ??
    content.templateButtonReplyMessage?.selectedDisplayText ??
    content.listResponseMessage?.title ??
    content.contactMessage?.vcard ??
    extractContactsArrayVcards(content.contactsArrayMessage) ??
    content.liveLocationMessage?.caption ??
    content.groupInviteMessage?.caption ??
    content.newsletterAdminInviteMessage?.caption ??
    content.newsletterFollowerInviteMessageV2?.caption ??
    (content.orderMessage?.message || content.orderMessage?.orderTitle) ??
    (content.productMessage?.body ||
      content.productMessage?.product?.title ||
      content.productMessage?.catalog?.title) ??
    ''
  );
}

/**
 * The envelopes Baileys' `normalizeMessageContent` opens (Utils/messages.js), in its order: a disappearing
 * chat's, a view-once item's, a captioned document's, an edit's and a few more, then those it leaves closed.
 * Read here for code that has no handle on the library, the chat preview recorded synchronously by the
 * session store.
 */
const CONTENT_WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'documentWithCaptionMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'editedMessage',
  'associatedChildMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'audioStickerMessage',
  ...UNOPENED_WRAPPERS,
] as const;

/**
 * The text a message is announced with ({@link extractBaileysBody}, else the label of a native-flow reply
 * that carries it only in its params), read inside its envelopes as `normalizeMessageContent` would open
 * them, at most five deep like the library. `''` when it carries none.
 */
export function baileysMessageText(message: unknown): string {
  let content = message as Record<string, { message?: unknown } | null | undefined> | null | undefined;
  for (let depth = 0; depth < 5 && content; depth++) {
    const wrapper = CONTENT_WRAPPERS.find(name => content?.[name]);
    if (!wrapper) break;
    content = content[wrapper]?.message as typeof content;
  }
  if (!content) return '';
  return extractBaileysBody(content) || extractBaileysButtonReply(content, 'interactiveResponseMessage')?.text || '';
}

/**
 * Write edited text into the slot a message carries its text in, which is where
 * {@link extractBaileysBody} reads it back: the text itself, or the caption of a photo, video or
 * document. Everything else the content holds (media keys, thumbnail, link preview) is kept, as
 * WhatsApp Web keeps it (an edit changes the message's body or caption in place), so the edited
 * message is still a valid message of its original type when it is quoted or forwarded. Returns
 * false, changing nothing, when the content has no such slot.
 * Pass the NORMALIZED content: it is a reference into the message, so the write lands there.
 */
export function setBaileysText(
  content: Pick<
    BaileysBodyContent,
    | 'conversation'
    | 'extendedTextMessage'
    | 'imageMessage'
    | 'videoMessage'
    | 'instantImageMessage'
    | 'instantVideoMessage'
    | 'documentMessage'
  >,
  text: string,
): boolean {
  if (typeof content.conversation === 'string') {
    content.conversation = text;
    return true;
  }
  if (content.extendedTextMessage) {
    content.extendedTextMessage.text = text;
    return true;
  }
  const media =
    content.imageMessage ??
    content.videoMessage ??
    content.instantImageMessage ??
    content.instantVideoMessage ??
    content.documentMessage;
  if (media) {
    media.caption = text;
    return true;
  }
  return false;
}

/**
 * Joins the vCards of a `contactsArrayMessage` into one string, in the order they were shared.
 * Returns `undefined` (not `''`) when there are no vCards to join, so it composes with `??` in
 * {@link extractBaileysBody} the same way every other optional-field lookup there does.
 */
function extractContactsArrayVcards(
  contactsArrayMessage: BaileysBodyContent['contactsArrayMessage'],
): string | undefined {
  const vcards = (contactsArrayMessage?.contacts ?? [])
    .map(contact => contact.vcard)
    .filter((vcard): vcard is string => !!vcard);

  return vcards.length > 0 ? vcards.join('\n') : undefined;
}

/**
 * The inbound message-content subset the commerce extractor reads. Declared structurally, as
 * {@link BaileysBodyContent} is.
 */
export interface BaileysCommerceContent {
  orderMessage?: { orderId?: string | null; token?: string | null } | null;
  productMessage?: {
    businessOwnerJid?: string | null;
    product?: { productId?: string | null; title?: string | null; description?: string | null } | null;
    /** Set instead of `product` when the whole catalog was shared — see {@link isBaileysCatalogShare}. */
    catalog?: { title?: string | null } | null;
  } | null;
}

/** Both commerce shapes an inbound message can carry; each arm is set only for its content type. */
export interface BaileysCommerce {
  order?: IncomingMessage['order'];
  product?: IncomingMessage['product'];
}

/**
 * Extract the ids a commerce message carries: an order's `orderId`/`token` (the correlation handle
 * for its line items) and a shared product's `productId` (what the catalog routes take). Both are
 * dropped by the generic path, which sees only an empty body.
 *
 * An order or product without its id yields nothing: a client cannot act on either, and an entry
 * with an empty id would look actionable while failing at the API. Pass the NORMALIZED content, as
 * the adapter does — a commerce message in a disappearing chat nests under `ephemeralMessage`.
 */
export function extractBaileysCommerce(
  content: BaileysCommerceContent,
  contentType: string | undefined,
): BaileysCommerce {
  if (contentType === 'orderMessage') {
    const orderId = content.orderMessage?.orderId;
    if (!orderId) {
      return {};
    }
    return { order: { orderId, token: content.orderMessage?.token ?? undefined } };
  }

  if (contentType === 'productMessage') {
    const snapshot = content.productMessage?.product;
    return snapshot?.productId
      ? {
          product: {
            productId: snapshot.productId,
            title: snapshot.title ?? undefined,
            description: snapshot.description ?? undefined,
            businessOwnerJid: content.productMessage?.businessOwnerJid ?? undefined,
          },
        }
      : {};
  }

  return {};
}

/**
 * The inbound message-content subset the button-reply extractor reads. Declared structurally, as
 * {@link BaileysBodyContent} is.
 */
export interface BaileysButtonReplyContent {
  buttonsResponseMessage?: {
    selectedButtonId?: string | null;
    selectedDisplayText?: string | null;
  } | null;
  templateButtonReplyMessage?: {
    selectedId?: string | null;
    selectedDisplayText?: string | null;
  } | null;
  listResponseMessage?: {
    title?: string | null;
    singleSelectReply?: { selectedRowId?: string | null } | null;
  } | null;
  interactiveResponseMessage?: {
    body?: { text?: string | null } | null;
    nativeFlowResponseMessage?: {
      name?: string | null;
      paramsJson?: string | null;
    } | null;
  } | null;
}

/**
 * Extract the stable id (and visible label) when the sender tapped a business button, template
 * quick-reply, list row, or native-flow control. Returns `undefined` when the content is not a
 * reply shape, or when WhatsApp omitted the id a caller would act on. Pass the NORMALIZED content,
 * as the adapter does: a reply in a disappearing chat nests under `ephemeralMessage`.
 */
export function extractBaileysButtonReply(
  content: BaileysButtonReplyContent,
  contentType: string | undefined,
): IncomingMessage['button'] {
  if (contentType === 'buttonsResponseMessage') {
    const id = content.buttonsResponseMessage?.selectedButtonId;
    if (!id) {
      return undefined;
    }
    return {
      id,
      text: content.buttonsResponseMessage?.selectedDisplayText ?? undefined,
    };
  }

  if (contentType === 'templateButtonReplyMessage') {
    const id = content.templateButtonReplyMessage?.selectedId;
    if (!id) {
      return undefined;
    }
    return {
      id,
      text: content.templateButtonReplyMessage?.selectedDisplayText ?? undefined,
    };
  }

  if (contentType === 'listResponseMessage') {
    const id = content.listResponseMessage?.singleSelectReply?.selectedRowId;
    if (!id) {
      return undefined;
    }
    return {
      id,
      text: content.listResponseMessage?.title ?? undefined,
    };
  }

  if (contentType === 'interactiveResponseMessage') {
    const flow = content.interactiveResponseMessage?.nativeFlowResponseMessage;
    // Replies must carry a stable id: a display-text-only params payload is not actionable.
    const fromParams = parseNativeFlowButtonParams(flow?.paramsJson, { requireId: true });
    if (fromParams) {
      return fromParams;
    }
    // Some clients echo only the body text without a native-flow params payload; without an id the
    // reply is not actionable, so leave `button` unset and keep the text in `body`.
    return undefined;
  }

  return undefined;
}

/**
 * One hydrated template button as WhatsApp sends it. `index` is the proto field
 * (`proto.IHydratedTemplateButton.index`); URL/call CTAs are parsed so they can be dropped, not
 * published as clickable ids.
 */
interface BaileysHydratedTemplateButton {
  index?: number | null;
  quickReplyButton?: { id?: string | null; displayText?: string | null } | null;
  urlButton?: { url?: string | null; displayText?: string | null } | null;
  callButton?: { phoneNumber?: string | null; displayText?: string | null } | null;
}

/** The buttons of a native flow, in an interactive message or in the template that holds one. */
interface BaileysNativeFlowPrompt {
  nativeFlowMessage?: {
    buttons?: Array<{
      name?: string | null;
      buttonParamsJson?: string | null;
    } | null> | null;
  } | null;
}

/**
 * The inbound message-content subset the prompt-buttons extractor reads. Declared structurally, as
 * {@link BaileysBodyContent} is.
 */
export interface BaileysButtonsPromptContent {
  buttonsMessage?: {
    buttons?: Array<{
      buttonId?: string | null;
      buttonText?: { displayText?: string | null } | null;
      /**
       * Present on a NATIVE_FLOW button. Only `name` is read, to decide whether the button can be
       * answered at all; the params of a classic button's reply come from `buttonId`/`buttonText`
       * beside it, not from this block.
       */
      nativeFlowInfo?: { name?: string | null } | null;
    } | null> | null;
  } | null;
  interactiveMessage?: BaileysNativeFlowPrompt | null;
  templateMessage?: {
    hydratedTemplate?: {
      hydratedButtons?: Array<BaileysHydratedTemplateButton | null> | null;
    } | null;
    hydratedFourRowTemplate?: {
      hydratedButtons?: Array<BaileysHydratedTemplateButton | null> | null;
    } | null;
    interactiveMessageTemplate?: BaileysNativeFlowPrompt | null;
  } | null;
  listMessage?: {
    sections?: Array<{
      rows?: Array<{
        rowId?: string | null;
        title?: string | null;
      } | null> | null;
    } | null> | null;
  } | null;
}

/**
 * WhatsApp's own ceilings are 3 reply buttons or 10 list rows. A slightly higher shared cap
 * covers every prompt arm (including native-flow) without letting a malformed `listMessage` with
 * thousands of rows reach persisted `metadata`, webhooks, WS clients, or `GET /messages`.
 */
export const BUTTONS_MAX_ENTRIES = 20;
/** Length cap applied to both `id` and `text` so a single choice cannot bloat a row. */
export const BUTTON_TEXT_MAX_LENGTH = 256;

/** Native-flow button `name`s that can be answered with a structured reply. CTA names are dropped. */
const CLICKABLE_NATIVE_FLOW_NAMES = new Set(['quick_reply', 'button_click']);

/**
 * One clickable choice, carrying the proto index a template reply must echo. Not published on
 * {@link IncomingMessage.buttons}: callers send `id` (and optional `text`) and the click path
 * looks the index up.
 */
export interface BaileysClickableChoice {
  id: string;
  text: string;
  /**
   * `proto.IHydratedTemplateButton.index` when the prompt declares one, otherwise the choice's
   * position. Undefined only for a hydrated template that numbers some of its buttons and not this
   * one: the reply then omits `selectedIndex` rather than inventing a number that belongs to a
   * different button. Every other prompt shape numbers by position, so it is always set there.
   */
  index?: number;
}

/**
 * Extract the choices offered by an inbound business prompt (buttons / native-flow quick replies /
 * template hydrated quick-replies / list rows). URL/call CTAs and other native-flow names are
 * omitted: they are not clickable, and publishing them in the same array `ClickButtonDto.buttonId`
 * points at would make every webhook consumer treat a URL as a button id. Returns `undefined` when
 * the content is not a prompt shape or carries no usable choices. Pass the NORMALIZED content, as
 * the adapter does.
 */
export function extractBaileysButtons(
  content: BaileysButtonsPromptContent,
  contentType: string | undefined,
): IncomingMessage['buttons'] {
  const choices = extractBaileysClickableButtons(content, contentType);
  return choices?.map(({ id, text }) => ({ id, text }));
}

const BUTTON_PROMPT_CONTENT_TYPES = new Set(['buttonsMessage', 'templateMessage', 'listMessage', 'interactiveMessage']);

export type BaileysButtonClickError = 'not_a_prompt' | 'unknown_button';

/**
 * The Baileys `sendMessage` content a button-click send relays, plus the resolved visible label.
 * Declared structurally so it stays unit-testable without importing WAProto.
 */
export interface BaileysButtonClickPayload {
  id: string;
  text: string;
  /**
   * Index into template hydrated buttons when the prompt is a template; otherwise the choice's
   * position. Absent for a choice a numbered template left unnumbered, see {@link BaileysClickableChoice}.
   */
  index?: number;
  /** `AnyMessageContent` fragment: `{buttonReply,type}` or `{listReply}`. */
  content: Record<string, unknown>;
}

/**
 * Resolve a click against a stored business prompt: validate the content type and button id, fill
 * in the display text when the caller omitted it, and build the `sendMessage` content WhatsApp
 * expects for that prompt shape. CTA url/call entries are not clickable, only quick-reply style
 * choices and list rows. When several choices share an id, a caller-supplied `text` disambiguates
 * (a list reusing `rowId` across sections).
 */
export function resolveBaileysButtonClick(
  content: BaileysButtonsPromptContent,
  contentType: string | undefined,
  buttonId: string,
  text?: string,
): { ok: true; payload: BaileysButtonClickPayload } | { ok: false; error: BaileysButtonClickError } {
  if (!contentType || !BUTTON_PROMPT_CONTENT_TYPES.has(contentType)) {
    return { ok: false, error: 'not_a_prompt' };
  }

  const choices = extractBaileysClickableButtons(content, contentType);
  if (!choices || choices.length === 0) {
    return { ok: false, error: 'not_a_prompt' };
  }

  const trimmedId = buttonId.trim();
  const trimmedText = text?.trim();
  // Prefer an (id, text) match so a list that reuses a rowId across sections answers with the
  // row whose title the caller sent, not the first duplicate. Fall back to the first id match
  // when text is omitted.
  let matchIndex = trimmedText
    ? choices.findIndex(choice => choice.id === trimmedId && choice.text === trimmedText)
    : -1;
  if (matchIndex < 0) {
    matchIndex = choices.findIndex(choice => choice.id === trimmedId);
  }
  if (matchIndex < 0) {
    return { ok: false, error: 'unknown_button' };
  }

  const match = choices[matchIndex];
  const resolvedText = (trimmedText || match.text || trimmedId).trim();
  const selectedIndex = match.index;
  const payload: BaileysButtonClickPayload = {
    id: trimmedId,
    text: resolvedText,
    index: selectedIndex,
    content: toBaileysButtonClickContent(contentType, trimmedId, resolvedText, selectedIndex),
  };
  return { ok: true, payload };
}

/**
 * Choices that can be answered with a structured reply. URL/call CTAs and other native-flow names
 * are excluded: the WhatsApp client opens CTAs locally and there is no reply shape to fake.
 * {@link extractBaileysButtons} is a projection of this list, so the published `buttons[]` and the
 * click allowlist cannot disagree.
 */
export function extractBaileysClickableButtons(
  content: BaileysButtonsPromptContent,
  contentType: string | undefined,
): BaileysClickableChoice[] | undefined {
  if (contentType === 'buttonsMessage') {
    return collectChoices(
      (content.buttonsMessage?.buttons ?? []).map((button, position) => {
        const text = button?.buttonText?.displayText?.trim();
        if (!text) return undefined;
        // A button in this envelope can still be a native-flow CTA (open a URL, dial a number), and
        // those cannot be answered with a reply. Keyed off the presence of nativeFlowInfo rather
        // than the type enum, which reaches us as a number or as its string name depending on how
        // the message was decoded, and which a CTA may omit entirely.
        const flow = button?.nativeFlowInfo;
        if (flow && !CLICKABLE_NATIVE_FLOW_NAMES.has(flow.name ?? '')) {
          return undefined;
        }
        const id = button?.buttonId?.trim() || text;
        return { id, text, index: position };
      }),
    );
  }

  const template = contentType === 'templateMessage' ? content.templateMessage : undefined;
  const hydratedButtons =
    template?.hydratedTemplate?.hydratedButtons ?? template?.hydratedFourRowTemplate?.hydratedButtons;

  if (contentType === 'interactiveMessage' || (template?.interactiveMessageTemplate && !hydratedButtons?.length)) {
    const prompt = template ? template.interactiveMessageTemplate : content.interactiveMessage;
    return collectChoices(
      (prompt?.nativeFlowMessage?.buttons ?? []).map((button, position) => {
        const name = button?.name ?? 'quick_reply';
        if (!CLICKABLE_NATIVE_FLOW_NAMES.has(name)) {
          return undefined;
        }
        const parsed = parseNativeFlowButtonParams(button?.buttonParamsJson);
        if (!parsed) return undefined;
        const label = (parsed.text ?? parsed.id).trim();
        if (!label) return undefined;
        return { id: parsed.id.trim() || label, text: label, index: position };
      }),
    );
  }

  if (contentType === 'templateMessage') {
    const hydrated = hydratedButtons ?? [];
    // One index namespace per prompt. `selectedIndex` goes back to the business bot verbatim, and a
    // hydrated template numbers its buttons itself, so the array position is only a stand-in for a
    // template that carries no numbering at all. Falling back per entry mixed the two inside one
    // prompt, where a position can collide with another button's declared index and answer the bot
    // with a number belonging to a different choice.
    //
    // An entry the template left unnumbered is still offered, with no index of its own: the field
    // has explicit presence on the wire, so the reply carries the id and the label and simply omits
    // `selectedIndex`. Dropping the choice instead would hide a button the user can see and tap in
    // WhatsApp, and refuse it through the click route, which is a worse answer than one honest
    // reply that names itself by id. The unnumbered case includes a template whose only numbered
    // button is a url or call CTA, which is never offered here in the first place.
    const numbered = hydrated.some(entry => typeof entry?.index === 'number');
    return collectChoices(
      hydrated.map((entry, position) => {
        const quick = entry?.quickReplyButton;
        if (!quick?.displayText?.trim()) return undefined;
        const label = quick.displayText.trim();
        const protoIndex = numbered ? entry?.index : position;
        return {
          id: quick.id?.trim() || label,
          text: label,
          index: typeof protoIndex === 'number' ? protoIndex : undefined,
        };
      }),
    );
  }

  if (contentType === 'listMessage') {
    const rows = (content.listMessage?.sections ?? []).flatMap(section => section?.rows ?? []);
    return collectChoices(
      rows.map((row, position) => {
        const text = row?.title?.trim();
        if (!text) return undefined;
        return { id: row?.rowId?.trim() || text, text, index: position };
      }),
    );
  }

  return undefined;
}

function collectChoices(entries: Array<BaileysClickableChoice | undefined>): BaileysClickableChoice[] | undefined {
  const choices: BaileysClickableChoice[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    // The id goes back to the business bot verbatim on a click, so it is never rewritten: an id past
    // the cap is dropped (WhatsApp caps row ids far below it), while a long label is only trimmed.
    const id = entry.id;
    const text = entry.text.slice(0, BUTTON_TEXT_MAX_LENGTH);
    if (!id || id.length > BUTTON_TEXT_MAX_LENGTH || !text) continue;
    choices.push({ id, text, index: entry.index });
    if (choices.length >= BUTTONS_MAX_ENTRIES) break;
  }
  return choices.length > 0 ? choices : undefined;
}

/**
 * Map a resolved click onto Baileys' `sendMessage` helpers (`buttonReply` / `listReply`). A quick reply of a native-flow
 * `interactiveMessage` takes the template `buttonReply` shape, as WhatsApp Web sends it; that is unverified against a
 * live business native-flow prompt.
 */
export function toBaileysButtonClickContent(
  contentType: string,
  buttonId: string,
  text: string,
  index: number | undefined,
): Record<string, unknown> {
  switch (contentType) {
    case 'buttonsMessage':
      return {
        buttonReply: { displayText: text, id: buttonId, index },
        type: 'plain',
      };
    case 'listMessage':
      return {
        listReply: {
          title: text,
          listType: 1, // SINGLE_SELECT
          singleSelectReply: { selectedRowId: buttonId },
        },
      };
    case 'templateMessage':
    case 'interactiveMessage':
    default:
      return {
        buttonReply: { displayText: text, id: buttonId, index },
        type: 'template',
      };
  }
}

/**
 * Reads `id` / `button_id` (and optional display text) out of a native-flow `paramsJson` /
 * `buttonParamsJson` string. Returns `undefined` when the JSON is absent, malformed, or carries
 * neither an id nor a visible label. Pass `requireId: true` for reply parsing so a display-text-only
 * payload does not become a synthetic id.
 */
function parseNativeFlowButtonParams(
  paramsJson: string | null | undefined,
  opts?: { requireId?: boolean },
): IncomingMessage['button'] {
  if (!paramsJson) {
    return undefined;
  }
  try {
    const params = JSON.parse(paramsJson) as Record<string, unknown>;
    const text = pickNonEmptyString(params, ['display_text', 'displayText', 'title']);
    const id = pickNonEmptyString(params, ['id', 'button_id', 'buttonId']);
    if (id) {
      return { id, text: text ?? undefined };
    }
    if (opts?.requireId) {
      return undefined;
    }
    // Prompt buttons sometimes carry only the visible label in paramsJson.
    if (text) {
      return { id: text, text };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function pickNonEmptyString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * A catalog share arrives as a `productMessage` too, carrying the `catalog` arm instead of
 * `product` (there is no `catalogMessage` content type). It names a whole catalog and carries no
 * product id, so it must not surface as a `product` with no product — see
 * {@link mapBaileysMessageType}.
 */
export function isBaileysCatalogShare(content: BaileysCommerceContent): boolean {
  return !content.productMessage?.product?.productId && content.productMessage?.catalog != null;
}

/**
 * The inbound message-content subset the location extractor reads. Declared structurally (not
 * `proto.IMessage`) for the same reason as {@link BaileysBodyContent}. The live variant carries
 * only the two coordinates on purpose: `proto.Message.ILiveLocationMessage` has no `name`/`address`
 * — only `ILocationMessage` does — which is why those two are sourced from the static variant.
 */
export interface BaileysLocationContent {
  locationMessage?: {
    degreesLatitude?: number | null;
    degreesLongitude?: number | null;
    name?: string | null;
    address?: string | null;
  } | null;
  liveLocationMessage?: { degreesLatitude?: number | null; degreesLongitude?: number | null } | null;
}

/**
 * Extract the coordinates of a location message, static or live. Returns `undefined` for any other
 * content type, and for a location content type without them. Pass the NORMALIZED
 * content (an ephemeral/disappearing-chat location nests under the wrapper, so the raw
 * `content.locationMessage` is undefined and the coordinates would be silently dropped).
 */
export function extractBaileysLocation(
  content: BaileysLocationContent,
  contentType: string | undefined,
): IncomingMessage['location'] {
  if (contentType !== 'locationMessage' && contentType !== 'liveLocationMessage') {
    return undefined;
  }
  const lm = content.locationMessage ?? content.liveLocationMessage;
  if (lm?.degreesLatitude == null || lm.degreesLongitude == null) {
    return undefined;
  }
  const staticLm = content.locationMessage; // only ILocationMessage has name/address
  return {
    latitude: lm.degreesLatitude,
    longitude: lm.degreesLongitude,
    description: staticLm?.name ?? undefined,
    address: staticLm?.address ?? undefined,
  };
}

/**
 * A content sub-message that may carry a `contextInfo` — the quote, the disappearing-messages timer
 * and the mention list all ride there, on whichever sub-message the payload happens to be.
 * `quotedMessage` is `unknown` rather than `Record<string, unknown>`: `proto.IContextInfo.quotedMessage`
 * is `proto.IMessage | null`, an interface with no index signature, so it is not assignable to a
 * record type.
 */
interface BaileysContextCarrier {
  contextInfo?:
    | ({
        stanzaId?: string | null;
        quotedMessage?: unknown;
        expiration?: number | null;
        mentionedJid?: string[] | null;
        isForwarded?: boolean | null;
        forwardingScore?: number | null;
      } & BaileysAdContext)
    | null;
}

/**
 * The Click-to-WhatsApp ad fields of a `contextInfo` that {@link extractBaileysAdReferral} reads: the string and
 * boolean members of `externalAdReply` and the conversion fields beside it. The binary members (`thumbnail`,
 * `ctwaPayload`, `conversionData`) are deliberately not declared, so nothing here can carry bytes onward.
 */
interface BaileysAdContext {
  externalAdReply?: {
    sourceType?: string | null;
    sourceId?: string | null;
    sourceUrl?: string | null;
    sourceApp?: string | null;
    title?: string | null;
    body?: string | null;
    /** proto `ExternalAdReplyInfo.MediaType`: 0 NONE, 1 IMAGE, 2 VIDEO. */
    mediaType?: number | null;
    thumbnailUrl?: string | null;
    ctwaClid?: string | null;
    greetingMessageBody?: string | null;
    automatedGreetingMessageShown?: boolean | null;
    showAdAttribution?: boolean | null;
  } | null;
  conversionSource?: string | null;
  entryPointConversionSource?: string | null;
  entryPointConversionApp?: string | null;
  entryPointConversionExternalSource?: string | null;
  entryPointConversionExternalMedium?: string | null;
}

/**
 * The inbound message-content subset the context extractor reads: every sub-message that can carry a
 * `contextInfo`, plus the extended-text styling fields. Declared structurally, as {@link BaileysBodyContent} is.
 */
export interface BaileysContextContent {
  extendedTextMessage?: (BaileysContextCarrier & { backgroundArgb?: number | null; font?: number | null }) | null;
  imageMessage?: BaileysContextCarrier | null;
  videoMessage?: BaileysContextCarrier | null;
  ptvMessage?: BaileysContextCarrier | null;
  audioMessage?: BaileysContextCarrier | null;
  documentMessage?: BaileysContextCarrier | null;
  stickerMessage?: BaileysContextCarrier | null;
  locationMessage?: BaileysContextCarrier | null;
  // Interactive replies carry `contextInfo` on their own sub-message (the original prompt they
  // answer), so the quote/mentions/timer extractors must look there too.
  buttonsResponseMessage?: BaileysContextCarrier | null;
  templateButtonReplyMessage?: BaileysContextCarrier | null;
  listResponseMessage?: BaileysContextCarrier | null;
  interactiveResponseMessage?: BaileysContextCarrier | null;
  /** Content types that carry a `contextInfo` of their own and have no extractor beyond it. */
  contactMessage?: BaileysContextCarrier | null;
  contactsArrayMessage?: BaileysContextCarrier | null;
  liveLocationMessage?: BaileysContextCarrier | null;
  pollCreationMessage?: BaileysContextCarrier | null;
  pollCreationMessageV2?: BaileysContextCarrier | null;
  pollCreationMessageV3?: BaileysContextCarrier | null;
  pollCreationMessageV5?: BaileysContextCarrier | null;
  pollCreationMessageV6?: BaileysContextCarrier | null;
  /** A poll wrapper; the poll inside it carries the `contextInfo`. */
  pollCreationMessageV4?: { message?: object | null } | null;
}

/** Everything the context region of an inbound message yields — not just the quote. */
export interface BaileysMessageContext {
  /** The quoted (replied-to) message, when `contextInfo` carries both a quote and its stanza id. */
  quotedMessage?: IncomingMessage['quotedMessage'];
  /** Disappearing-messages timer from `contextInfo.expiration`. */
  ephemeralDuration?: number;
  /** @mentioned JIDs from `contextInfo.mentionedJid`. */
  mentionedJids?: string[];
  /** `contextInfo.isForwarded` / `forwardingScore`: set when the sender forwarded the message. */
  isForwarded?: boolean;
  forwardingScore?: number;
  /** Click-to-WhatsApp ad attribution from `contextInfo`; see {@link extractBaileysAdReferral}. */
  adReferral?: AdReferral;
  /** Styling of an extended-text (status) message: proto `backgroundArgb` (fixed32 ARGB). */
  backgroundArgb?: number;
  /** Styling of an extended-text (status) message: proto `font` (WhatsApp font index). */
  font?: number;
}

/** proto `ExternalAdReplyInfo.MediaType` to the neutral name; NONE and unknown values map to nothing. */
const AD_MEDIA_TYPES: Readonly<Record<number, AdReferral['mediaType']>> = { 1: 'image', 2: 'video' };

/** A non-empty string, else undefined: proto strings arrive as `''` or `null` when unset. */
const textOf = (value: string | null | undefined): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** A boolean WhatsApp set, else undefined. */
const flagOf = (value: boolean | null | undefined): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

/**
 * The Click-to-WhatsApp ad attribution of a `contextInfo`, or undefined when it carries none. WhatsApp attaches it to
 * the message a contact sends by tapping a Meta ad, usually only the first one of the conversation. A promoted
 * Facebook post's Send-message button attaches the same fields with `sourceType` `post` (and `conversionSource`
 * `FB_Post`), and yields a referral too.
 *
 * It is read only on a clear signal: `externalAdReply.sourceType === 'ad'`, an `externalAdReply.sourceId` or
 * `ctwaClid`, or a `conversionSource`. `externalAdReply` also carries ordinary rich link previews, which have none of
 * these, so a preview never yields a referral. A message that carries only the `entryPointConversion*` fields, as the
 * later messages of an ad conversation can, yields none either. Only strings and booleans are copied: the thumbnail
 * bytes and the opaque `ctwaPayload` / `conversionData` blobs are never read.
 */
export function extractBaileysAdReferral(contextInfo: BaileysAdContext | null | undefined): AdReferral | undefined {
  if (!contextInfo) return undefined;
  const ad = contextInfo.externalAdReply ?? undefined;
  const conversionSource = textOf(contextInfo.conversionSource);
  const isAd = ad?.sourceType === 'ad' || !!textOf(ad?.sourceId) || !!textOf(ad?.ctwaClid) || !!conversionSource;
  if (!isAd) return undefined;

  const referral: AdReferral = {
    sourceType: textOf(ad?.sourceType),
    sourceId: textOf(ad?.sourceId),
    sourceUrl: textOf(ad?.sourceUrl),
    sourceApp: textOf(ad?.sourceApp),
    title: textOf(ad?.title),
    body: textOf(ad?.body),
    mediaType: typeof ad?.mediaType === 'number' ? AD_MEDIA_TYPES[ad.mediaType] : undefined,
    thumbnailUrl: textOf(ad?.thumbnailUrl),
    ctwaClid: textOf(ad?.ctwaClid),
    greetingMessageBody: textOf(ad?.greetingMessageBody),
    automatedGreetingMessageShown: flagOf(ad?.automatedGreetingMessageShown),
    showAdAttribution: flagOf(ad?.showAdAttribution),
    conversionSource,
    entryPointConversionSource: textOf(contextInfo.entryPointConversionSource),
    entryPointConversionApp: textOf(contextInfo.entryPointConversionApp),
    entryPointConversionExternalSource: textOf(contextInfo.entryPointConversionExternalSource),
    entryPointConversionExternalMedium: textOf(contextInfo.entryPointConversionExternalMedium),
  };
  // Drop the members WhatsApp did not send, so the payload carries only keys with a value.
  return Object.fromEntries(Object.entries(referral).filter(([, value]) => value !== undefined));
}

/**
 * Extract the quoted message, the disappearing-messages timer, the mention list and the extended-text
 * styling from an inbound message's content. Pass the NORMALIZED content: a live disappearing message
 * arrives wrapped in `ephemeralMessage` (also viewOnce / documentWithCaption), whose inner content
 * carries the `contextInfo`. The raw wrapper exposes none at top level, so both the quote and the
 * timer (`contextInfo.expiration`) would be missed if the raw content were passed here.
 */
export function extractBaileysContext(content: BaileysContextContent): BaileysMessageContext {
  const subForContext =
    content.extendedTextMessage ??
    content.imageMessage ??
    content.videoMessage ??
    content.ptvMessage ??
    content.audioMessage ??
    content.documentMessage ??
    content.stickerMessage ??
    content.locationMessage ??
    content.buttonsResponseMessage ??
    content.templateButtonReplyMessage ??
    content.listResponseMessage ??
    content.interactiveResponseMessage;
  // A text status's styling rides on the extended-text content (proto backgroundArgb/font) —
  // surface it so the store/viewer can render the story the way it was posted.
  const extText = content.extendedTextMessage;
  // A reply can be a poll, contact card, live location, order or event as well, and WhatsApp stamps the
  // timer on every message in a disappearing chat, so any content node answers when the carriers above
  // have none. A V4 poll's node is one level down, inside its wrapper.
  const contexts = Object.values(content)
    .concat(Object.values(content.pollCreationMessageV4?.message ?? {}))
    .map(node => (node as BaileysContextCarrier | null | undefined)?.contextInfo);
  const contextInfo = subForContext?.contextInfo ?? contexts.find(info => info != null);
  const expiration =
    contextInfo?.expiration ??
    contexts.map(info => info?.expiration).find((e): e is number => typeof e === 'number' && e > 0);

  const context: BaileysMessageContext = {
    ephemeralDuration: expiration ?? undefined,
    mentionedJids: contextInfo?.mentionedJid ?? undefined,
    isForwarded: contextInfo?.isForwarded === true ? true : undefined,
    forwardingScore: typeof contextInfo?.forwardingScore === 'number' ? contextInfo.forwardingScore : undefined,
    adReferral: extractBaileysAdReferral(contextInfo),
    backgroundArgb: typeof extText?.backgroundArgb === 'number' ? extText.backgroundArgb : undefined,
    font: typeof extText?.font === 'number' ? extText.font : undefined,
  };

  if (contextInfo?.quotedMessage && contextInfo.stanzaId) {
    // The quote's body is the text the quoted message is announced with ({@link baileysMessageText}), so a
    // quoted contact card, poll, interactive shape or native-flow reply carries its text instead of an empty
    // string. That matches wwjs, whose quote is a full Message and shows the same body it would show unquoted.
    context.quotedMessage = { id: contextInfo.stanzaId, body: baileysMessageText(contextInfo.quotedMessage) };
  }

  return context;
}

/**
 * Map a Baileys delivery status (`proto.WebMessageInfo.Status`, numeric) to the engine-neutral
 * {@link DeliveryStatus}. Returns `null` for an absent/unknown status so the adapter skips emitting
 * an ack. PLAYED collapses to `read`, matching the wwjs adapter.
 */
export function mapBaileysStatus(status: number | null | undefined): DeliveryStatus | null {
  switch (status) {
    case 0:
      return 'failed'; // ERROR
    case 1:
      return 'pending'; // PENDING
    case 2:
      return 'sent'; // SERVER_ACK
    case 3:
      return 'delivered'; // DELIVERY_ACK
    case 4:
      return 'read'; // READ
    case 5:
      return 'read'; // PLAYED
    default:
      return null;
  }
}

/** An option of a poll, with the hash an image poll gives it. */
export interface BaileysPollOption {
  name: string;
  imageHash?: string;
}

/** `PollContentType.IMAGE`: a number on a live message, its name on one read back from the store. */
const IMAGE_POLL: unknown[] = [2, 'IMAGE'];

/**
 * The hashes a vote can name an option by, as hex, the one to vote with first: that of its text, or in an image poll
 * the one the poll gives it (`PollVoteOptions` in the library's Types/Message.d.ts).
 */
export function pollOptionHashes({ name, imageHash }: BaileysPollOption): string[] {
  const textHash = createHash('sha256').update(name).digest('hex');
  return imageHash ? [imageHash, textHash] : [textHash];
}

/** Extract un-truncated poll question, raw options and how many a voter may select (0: any) from normalized content. */
export function extractBaileysRawPoll(
  content: proto.IMessage | null | undefined,
): { name: string; options: BaileysPollOption[]; selectableCount: number } | undefined {
  const poll = pollCreationOf(content) ?? pollCreationOf(content?.pollCreationMessageV4?.message);
  if (!poll) return undefined;
  const isImagePoll = IMAGE_POLL.includes(poll.pollContentType);
  const options = (poll.options ?? []).flatMap(({ optionName, optionHash }): BaileysPollOption[] => {
    if (typeof optionName !== 'string') return [];
    const imageHash = isImagePoll ? /^[\da-f]{64}$/.exec(optionHash ?? '')?.[0] : undefined;
    return [{ name: optionName, ...(imageHash ? { imageHash } : {}) }];
  });
  if (!options.length) return undefined;
  return { name: poll.name ?? '', options, selectableCount: poll.selectableOptionsCount ?? 0 };
}

/** Extract native poll versions from content already normalized by Baileys. */
export function extractBaileysPoll(content: proto.IMessage): IncomingMessage['poll'] {
  const raw = extractBaileysRawPoll(content);
  if (!raw) return undefined;
  return {
    name: boundPollText(raw.name),
    options: boundPollOptions(raw.options.map(option => option.name)),
    allowMultipleAnswers: raw.selectableCount !== 1,
  };
}

/**
 * The subset of a Baileys `WAMessage` the adapter reads (after proto extraction) to build the
 * base of an {@link IncomingMessage}. Declared explicitly so the neutral-shape logic is
 * unit-testable without constructing a full proto message — mirrors wwjs `RawMessageFields`.
 */
export interface BaileysIncomingFields {
  id: string;
  /** The chat JID (`key.remoteJid`): a contact, a `@g.us` group, `status@broadcast`, or a broadcast list. */
  remoteJid: string;
  fromMe: boolean;
  /** Sender in a group, status or broadcast list (`key.participant`); `remoteJid` names the chat. */
  participant?: string;
  body: string;
  /** Result of `getContentType(msg.message)`. */
  contentType: string | undefined;
  /** `audioMessage.ptt === true` — distinguishes a voice note from an audio file. */
  isPtt?: boolean;
  timestamp: number;
  pushName?: string;
  /** The account's own normalized JID, for from/to on outgoing messages. */
  selfJid?: string;
  /** Pre-extracted media: mimetype + base64 data (+ optional filename). Populated by the adapter. */
  media?: IncomingMessage['media'];
  /** Pre-extracted location. Populated by the adapter for `locationMessage`. */
  location?: IncomingMessage['location'];
  /** Pre-extracted quoted message context. Populated by the adapter when `contextInfo` is present. */
  quotedMessage?: IncomingMessage['quotedMessage'];
  /** Pre-extracted commerce ids. Populated by the adapter for `orderMessage` / `productMessage`. */
  order?: IncomingMessage['order'];
  product?: IncomingMessage['product'];
  poll?: IncomingMessage['poll'];
  /** Pre-extracted button/list reply. Populated by the adapter when the user tapped a control. */
  button?: IncomingMessage['button'];
  /** Pre-extracted prompt choices. Populated by the adapter for business button/list prompts. */
  buttons?: IncomingMessage['buttons'];
  /** A `productMessage` that shares the whole catalog rather than one product — see `isBaileysCatalogShare`. */
  isCatalogShare?: boolean;
  /** Ephemeral/disappearing-messages timer from `contextInfo.expiration` on the Baileys message. */
  ephemeralDuration?: number;
  /** @mentioned engine JIDs from `contextInfo.mentionedJid`; normalized and surfaced as `mentionedIds`. */
  mentionedJids?: string[];
  /** Forwarded flag and count from `contextInfo`; surfaced as `isForwarded` / `forwardingScore`. */
  isForwarded?: boolean;
  forwardingScore?: number;
  /** `is1PBizBotMessage` of the record, which scripts/patch-baileys-ai-mark.js sets on a live message too. */
  isAiGenerated?: boolean | null;
  /** Click-to-WhatsApp ad attribution; see {@link extractBaileysAdReferral}. */
  adReferral?: AdReferral;
  /** Styling of an extended-text (status) message: proto `backgroundArgb` (fixed32 ARGB). */
  backgroundArgb?: number;
  /** Styling of an extended-text (status) message: proto `font` (WhatsApp font index). */
  font?: number;
  /** The album a photo or video belongs to; see {@link extractBaileysAlbum}. */
  album?: IncomingMessage['album'];
  /** The message a copy copies; see {@link extractBaileysHdCopy}. */
  hdCopyOf?: string;
}

/**
 * The chat a message belongs to, from its raw key: `remoteJid`, except for a broadcast-list message
 * the account received, which belongs to the 1:1 chat with its sender (`participant`). Mirrors
 * Baileys' own `getChatId` (Utils/process-message.js), which files the chat list the same way, but
 * falls back to the list instead of throwing when the key names no participant.
 */
export function baileysChatJid(remoteJid: string, participant: string | null | undefined, fromMe: boolean): string {
  const isList = remoteJid.endsWith('@broadcast') && remoteJid !== 'status@broadcast';
  return isList && !fromMe && participant ? participant : remoteJid;
}

/**
 * Whether a stored key belongs to the chat `chatId` names: the chat the message is reported under
 * ({@link baileysChatJid}), or the raw `remoteJid`, which a client may still hold for a list message.
 * Both sides go through `neutral`, so the dialects of one chat compare equal.
 */
export function storedKeyInChat(
  key: { remoteJid?: string | null; participant?: string | null; fromMe?: boolean | null },
  chatId: string,
  neutral: (jid: string) => string,
): boolean {
  const raw = key.remoteJid ?? '';
  const want = neutral(chatId);
  return neutral(raw) === want || neutral(baileysChatJid(raw, key.participant, key.fromMe === true)) === want;
}

/** Match a stored LID/phone alias only through a reported persisted pairing. */
export async function storedKeyInChatPersisted(
  key: { remoteJid?: string | null; participant?: string | null; fromMe?: boolean | null },
  chatId: string,
  resolveLid?: (jid: string) => Promise<string | null>,
): Promise<boolean> {
  if (storedKeyInChat(key, chatId, toNeutralJid)) return true;
  if (!resolveLid) return false;
  const want = parseWaId(chatId);
  for (const raw of [key.remoteJid ?? '', baileysChatJid(key.remoteJid ?? '', key.participant, key.fromMe === true)]) {
    const stored = parseWaId(raw);
    if (!((stored.kind === 'lid' && want.kind === 'user') || (stored.kind === 'user' && want.kind === 'lid'))) continue;
    const lid = stored.kind === 'lid' ? raw : chatId;
    const phone = stored.kind === 'user' ? stored.userPart : want.userPart;
    if ((await resolveLid(lid).catch(() => null)) === phone) return true;
  }
  return false;
}

/**
 * The participant a live key names, or undefined when it names none. Baileys passes every live key
 * through cleanMessage, which writes jidNormalizedUser(participant) back, and that is '' for the absent
 * participant of a 1:1 chat. `??` keeps the empty string, which then reads as a sender that is nobody.
 */
export function keyParticipant(key: { participant?: string | null }): string | undefined {
  return key.participant ? key.participant : undefined;
}

/** `proto.MessageAssociation.AssociationType` values: what ties one message to another. */
const MEDIA_ALBUM_ASSOCIATION = 1;
/**
 * Every `*_DUAL_UPLOAD`: the copy a phone sends beside a photo or video, in HD, in another encoding or in the original
 * quality, which WhatsApp never shows as a message. 26 is AVIF_IMAGE_DUAL_UPLOAD, which the bundled proto does not name.
 */
const HD_COPY_ASSOCIATIONS = [5, 10, 19, 21, 22, 23, 24, 25, 26];

/** The message, then each message its envelopes wrap, outermost first. */
function* envelopes(message: proto.IMessage | null | undefined): Generator<proto.IMessage> {
  let node = message as Record<string, { message?: unknown } | null | undefined> | null | undefined;
  for (let depth = 0; depth <= 5 && node; depth++) {
    yield node;
    const wrapper = CONTENT_WRAPPERS.find(name => node?.[name]);
    node = wrapper ? (node[wrapper]?.message as typeof node) : undefined;
  }
}

/**
 * The id the first association of one of `types` names, looked for on the message and on each envelope around its
 * content: a disappearing chat's envelope puts an HD copy's association one level inside it, beside the copy's own
 * wrapper, where neither the raw nor the normalized message carries it.
 */
function associationParent(message: proto.IMessage | null | undefined, types: number[]): string | undefined {
  for (const node of envelopes(message)) {
    const association = node.messageContextInfo?.messageAssociation;
    const id = association?.parentMessageKey?.id;
    if (id && types.includes(Number(association.associationType))) return id;
  }
  return undefined;
}

/** Whether a message is an album header, inside any envelope: it announces the album's photos and holds none. */
export function isBaileysAlbumHeader(message: proto.IMessage | null | undefined): boolean {
  for (const node of envelopes(message)) if (node.albumMessage) return true;
  return false;
}

/**
 * The album a photo or video belongs to: its MEDIA_ALBUM association to the album's header. The association names no
 * place in the album.
 */
export function extractBaileysAlbum(message: proto.IMessage | null | undefined): IncomingMessage['album'] {
  const id = associationParent(message, [MEDIA_ALBUM_ASSOCIATION]);
  return id ? { id } : undefined;
}

/** The id of the message a copy copies, from its association (see `hdCopyOf`). */
export function extractBaileysHdCopy(message: proto.IMessage | null | undefined): string | undefined {
  return associationParent(message, HD_COPY_ASSOCIATIONS);
}

/** Whether the session drops a status post: the account's own, and the copy sent beside a contact's photo or video. */
export function isDroppedStatus({ key, message }: Pick<WAMessage, 'key' | 'message'>): boolean {
  return key.remoteJid === 'status@broadcast' && (key.fromMe === true || extractBaileysHdCopy(message) !== undefined);
}

/**
 * Build a neutral {@link IncomingMessage} from extracted Baileys fields. The chat is `remoteJid`
 * (Baileys reports the conversation directly), except that a received broadcast-list message is filed
 * under its sender's chat (see {@link baileysChatJid}); `fromMe` only flips from/to. The group sender,
 * the poster of a status broadcast and the sender of a broadcast-list message all live in
 * `participant` (exposed as `author`).
 */
export function buildIncomingMessageFromBaileys(
  fields: BaileysIncomingFields,
  // Canonicalizes the emitted JIDs (from/to/chatId/author) to the neutral @c.us convention. Defaults
  // to identity so the pure-shape behaviour (and its tests) is unchanged; the adapter supplies the
  // session-store-backed normalizer that resolves @lid / @s.whatsapp.net.
  normalizeJid: (jid: string) => string = jid => jid,
): IncomingMessage {
  const rawChatId = fields.remoteJid;
  const isGroup = rawChatId.endsWith('@g.us');
  const isStatusBroadcast = rawChatId === 'status@broadcast';
  const chatId = normalizeJid(baileysChatJid(rawChatId, fields.participant, fields.fromMe));
  const self = normalizeJid(fields.selfJid ?? '');

  const incoming: IncomingMessage = {
    id: fields.id,
    from: fields.fromMe ? self : chatId,
    to: fields.fromMe ? chatId : self,
    chatId,
    // Native-flow replies sometimes put the visible label only in paramsJson (surfaced on `button`),
    // not in `interactiveResponseMessage.body`, so prefer an explicit body, else the button label.
    body: fields.body || fields.button?.text || '',
    type: mapBaileysMessageType(fields.contentType, fields.isPtt, fields.isCatalogShare),
    timestamp: fields.timestamp,
    fromMe: fields.fromMe,
    isGroup,
    kind: chatKind(chatId),
    isStatusBroadcast,
  };

  // The sender behind a group message, the poster behind a status broadcast and the sender behind a
  // broadcast-list message all live in `participant` (exposed as `author`). Without the status arm,
  // buildIncomingStatus can only resolve the poster to the pseudo-JID itself and drops every Baileys
  // status; the list arm keeps `author` on a list message too, where it repeats the chat's sender
  // (or names the account, for a list message it sent).
  if ((isGroup || rawChatId.endsWith('@broadcast')) && fields.participant) {
    incoming.author = normalizeJid(fields.participant);
  }

  // The lid check uses the RAW sender (participant in a group, else the chat JID) before normalization.
  const senderJid = fields.participant ? fields.participant : rawChatId;
  if (!fields.fromMe && senderJid.endsWith('@lid')) {
    incoming.isLidSender = true;
  }

  if (fields.pushName) {
    incoming.contact = { pushName: fields.pushName };
  }

  // Extended-text (status) styling: proto ARGB → the #RRGGBB the API/outbound DTOs speak.
  if (fields.backgroundArgb !== undefined && Number.isFinite(fields.backgroundArgb)) {
    incoming.backgroundColor = `#${(fields.backgroundArgb & 0xffffff).toString(16).padStart(6, '0')}`;
  }
  if (fields.font !== undefined) {
    incoming.font = fields.font;
  }

  if (fields.media) {
    incoming.media = fields.media;
  }

  if (fields.poll) incoming.poll = fields.poll;

  if (fields.album) incoming.album = fields.album;

  if (fields.hdCopyOf) incoming.hdCopyOf = fields.hdCopyOf;

  if (fields.adReferral) incoming.adReferral = fields.adReferral;

  if (fields.isAiGenerated) incoming.isAiGenerated = true;

  if (fields.location) {
    incoming.location = fields.location;
  }

  if (fields.quotedMessage) {
    incoming.quotedMessage = fields.quotedMessage;
  }

  if (fields.order) {
    incoming.order = fields.order;
  }

  if (fields.product) {
    // The catalog owner goes through the same normalizer as every other JID on the payload, so an
    // order/product never emits `@s.whatsapp.net` or `@lid` next to `@c.us` fields in one object.
    const { businessOwnerJid } = fields.product;
    incoming.product = businessOwnerJid
      ? { ...fields.product, businessOwnerJid: normalizeJid(businessOwnerJid) }
      : fields.product;
  }

  if (fields.button) {
    incoming.button = fields.button;
  }

  if (fields.buttons) {
    incoming.buttons = fields.buttons;
  }

  // Ephemeral/disappearing-messages timer, when the chat has one set.
  if (fields.ephemeralDuration && fields.ephemeralDuration > 0) {
    incoming.ephemeralDuration = fields.ephemeralDuration;
  }

  // @mentioned WIDs, normalized to the neutral convention — parity with the wwjs adapter
  // (message-mapper.ts:90), consumed by command targeting and the `mentions` webhook filter.
  if (fields.mentionedJids && fields.mentionedJids.length > 0) {
    incoming.mentionedIds = fields.mentionedJids.map(normalizeJid);
  }

  // Parity with the wwjs mapper: mark forwarded content so it is not attributed to the sender, gated
  // on a positive score the same way ephemeralDuration is, above.
  if (fields.isForwarded === true) {
    incoming.isForwarded = true;
    if (typeof fields.forwardingScore === 'number' && fields.forwardingScore > 0) {
      incoming.forwardingScore = fields.forwardingScore;
    }
  }

  return incoming;
}
