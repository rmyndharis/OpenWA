import { BadRequestException } from '@nestjs/common';
import { EditedMessage, IncomingMessage, MessageContact, MessageType } from '../interfaces/whatsapp-engine.interface';
import { readWid, type SerializedWid } from '../types/whatsapp-web-js.types';
import { chatKind, messageIdBeside, toNeutralJid } from '../identity/wa-id';

/**
 * Bounds on an inbound poll, applied by both engines. WhatsApp itself allows 12 options of 100
 * characters under a 255-character question; these sit well above that, so nothing a client can send
 * is cut, while a malformed poll cannot bloat a stored row, a webhook payload or a socket frame. A poll
 * over a bound is truncated, not dropped.
 */
export const POLL_MAX_OPTIONS = 32;
export const POLL_TEXT_MAX_LENGTH = 1024;

/** A poll question or option text, cut to {@link POLL_TEXT_MAX_LENGTH}. */
export function boundPollText(text: string): string {
  return text.slice(0, POLL_TEXT_MAX_LENGTH);
}

/** A poll's options, cut to {@link POLL_MAX_OPTIONS} entries of at most {@link POLL_TEXT_MAX_LENGTH}. */
export function boundPollOptions(options: string[]): string[] {
  return options.slice(0, POLL_MAX_OPTIONS).map(boundPollText);
}

/** Refuse a vote on a poll that has ended (`endsAt`, epoch ms). WhatsApp's own apps send none in a chat or a group. */
export function assertPollOpen(pollMessageId: string, endsAt: unknown): void {
  const end = Number(endsAt);
  if (end > 0 && end <= Date.now()) throw new BadRequestException(`Poll ${pollMessageId} has ended`);
}

/** The 400 of a vote none of whose texts the poll offers, with the texts it does. */
export function pollOptionNotFoundError(pollMessageId: string, validOptions: string[]): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    message: `None of the options match poll ${pollMessageId}; options must be the exact texts: ${validOptions
      .map(option => JSON.stringify(option))
      .join(', ')}`,
    code: 'POLL_OPTION_NOT_FOUND',
    validOptions,
  });
}

/**
 * Map a whatsapp-web.js `MessageTypes` token to the engine-neutral {@link MessageType}, so no
 * consumer outside the adapter sees wwebjs-specific type strings. Notably `chat` -> `text` (aligning
 * incoming with the neutral types outgoing sends already use) and `ptt` -> `voice`. Anything not
 * mapped becomes `unknown`. `text` is what the message says ({@link wwebjsBody}); only a business prompt needs it.
 */
export function mapWwebjsMessageType(raw: string, text?: string): MessageType {
  switch (raw) {
    // Besides plain `chat`, a tapped button, list row, template button or native-flow control: WA Web
    // carries the chosen option's text in the body, and Baileys reports the same replies as `text`
    // (#562). A native-flow answer with no text is dropped before it is mapped (isUnlistedContentless).
    case 'chat':
    case 'buttons_response':
    case 'list_response':
    case 'template_button_reply':
    case 'interactive_response':
    case 'automated_greeting_message': // the greeting of the ad a contact tapped, shown as a text of the business
      return 'text';
    // A business prompt is the text above its buttons or rows. One without a text stays `unknown`, which is better
    // than an empty text.
    case 'interactive':
    case 'list':
    case 'hsm':
      return text ? 'text' : 'unknown';
    case 'image':
    case 'instant_image': // disappears after a day at most, as an instant video does
      return 'image';
    case 'video':
    case 'instant_video':
    case 'ptv': // a round video note, `ptvMessage` on Baileys
      return 'video';
    case 'audio':
      return 'audio';
    case 'ptt':
      return 'voice';
    case 'document':
      return 'document';
    case 'sticker':
      return 'sticker';
    case 'location':
      return 'location';
    case 'vcard':
    case 'multi_vcard':
      return 'contact';
    case 'call_log':
      return 'call';
    case 'poll_creation':
      return 'poll';
    case 'revoked':
      return 'revoked';
    case 'order':
      return 'order';
    case 'product':
      return 'product';
    case 'biz_content_placeholder': // a message WhatsApp withholds from linked devices, `placeholderMessage` on Baileys
      return 'masked';
    default:
      return 'unknown';
  }
}

/**
 * The subset of whatsapp-web.js `Message` fields we read synchronously to build
 * the base of an {@link IncomingMessage}. Declared explicitly so the mapping is
 * unit-testable without constructing a full wwebjs `Message`.
 */
export interface RawMessageFields {
  /**
   * Typed as the raw wid rather than `{ _serialized: string }`: a WA Web build that renamed the field
   * to `$1` (#747) leaves `_serialized` undefined, and the old type made that state unrepresentable —
   * so `$1` could not even be read without a cast, and the unsound `id: string` it fed was `undefined`
   * at runtime on every inbound message. `remote` is the chat WhatsApp Web keeps the message in.
   */
  id: SerializedWid & { remote?: SerializedWid | string };
  from: string;
  to: string;
  body: string;
  type: string;
  timestamp: number;
  fromMe: boolean;
  /** Whether there is a file to download: `body` is then the caption. whatsapp-web.js sets it on every Message. */
  hasMedia?: boolean;
  /** The vCards of a contact message; whatsapp-web.js attaches the list to every Message. */
  vCards?: string[];
  /** Set on group messages: the participant WID that actually sent the message. */
  author?: string;
  /**
   * WIDs @mentioned in the message; whatsapp-web.js attaches this to every Message. Its type says strings, which
   * an event carries, but a message read from the page, as the chat history is, carries the Wid objects.
   */
  mentionedIds?: Array<SerializedWid | string>;
  /** Whether the message was forwarded, and how many times; whatsapp-web.js sets both on every Message. */
  isForwarded?: boolean;
  forwardingScore?: number;
  /** Raw wwebjs payload; `notifyName` carries the sender's push name without an extra lookup. */
  _data?: {
    notifyName?: string;
    /** Where WhatsApp keeps the file of an announcement of its own, in place of a media path. */
    staticUrl?: string;
    /** WhatsApp's mark of automation: `biz_1p` for a business's AI agent, `biz_3p` for another company's bot. */
    bizBotType?: string | null;
    ephemeralDuration?: number;
    /** What ties the message to another one, and that one's id: `HD_IMAGE_DUAL_UPLOAD`, `MEDIA_ALBUM`, ... */
    associationType?: string;
    parentMsgKey?: SerializedWid;
    caption?: string;
    /** What somebody wrote with a live location or with an invite to a group. */
    comment?: string;
    /** The name of a shared product. */
    title?: string;
    /** A prompt of rows to pick, with the text above them. */
    list?: { title?: string; description?: string };
    /** The note a customer wrote with an order, and the name of the order. */
    message?: string;
    orderTitle?: string;
    /** An invite to manage or to follow a channel. */
    newsletterAdminInviteInfo?: { inviteMessage?: string };
    newsletterFollowerInviteInfo?: { inviteMessage?: string };
  };
  /** Set on `order` messages: the placed order's id, and the single-order token that unlocks its items. */
  orderId?: string;
  token?: string;
  /** Set on `product` messages: the shared catalog product. */
  productId?: string;
  pollName?: string;
  pollOptions?: Array<string | { name?: string }>;
  allowMultipleAnswers?: boolean;
  /** Product title / description. whatsapp-web.js exposes these only for a product card. */
  title?: string;
  description?: string;
  /** The catalog owner's JID as the sender's client wrote it (`@s.whatsapp.net`), on a shared product card. */
  businessOwnerJid?: string;
}

/**
 * Whether a message has a file to download. whatsapp-web.js tells it by the media path alone, which the announcements
 * of WhatsApp itself lack: their file is kept at a static address.
 */
export const hasFile = (msg: Pick<RawMessageFields, 'hasMedia' | '_data'>): boolean =>
  Boolean(msg.hasMedia || msg._data?.staticUrl);

/** Kinds whose `body` WhatsApp Web fills with a preview picture (base64). What such a message says is its caption. */
export const PICTURE_BODY_TYPES: ReadonlySet<string> = new Set([
  'image',
  'instant_image',
  'video',
  'instant_video',
  'ptv',
  'document',
  'interactive',
  'location',
]);

/**
 * What a whatsapp-web.js message says. The library reads the caption only of a message with a file to download and
 * hands out the body of any other, which is a picture for some kinds and empty for others, so the text is read here
 * from the field WhatsApp Web keeps it in. An order nobody wrote a note with is its title, and so is a product, as on
 * Baileys. Several contacts shared together carry no body either: WhatsApp Web keeps their vCards in a list, joined
 * here into the one multi-card body Baileys delivers for the same share.
 */
export function wwebjsBody(
  msg: Pick<RawMessageFields, 'type' | 'vCards' | 'hasMedia' | '_data'> & { body?: string },
): string {
  const data = msg._data;
  switch (msg.type) {
    case 'multi_vcard':
      return msg.body || (msg.vCards ?? []).filter(Boolean).join('\n');
    case 'list':
      return data?.list?.description || data?.list?.title || '';
    case 'order':
      return data?.message || data?.orderTitle || '';
    case 'product':
      return data?.caption || data?.title || '';
    case 'groups_v4_invite':
      return data?.comment || '';
    case 'newsletter_admin_invite':
      return data?.newsletterAdminInviteInfo?.inviteMessage || '';
    case 'newsletter_follower_invite':
      return data?.newsletterFollowerInviteInfo?.inviteMessage || '';
  }
  if (msg.hasMedia === false && PICTURE_BODY_TYPES.has(msg.type)) return data?.caption || data?.comment || '';
  return msg.body ?? '';
}

type MessageEnds = Pick<RawMessageFields, 'from' | 'to' | 'fromMe'> & { id?: RawMessageFields['id'] };

/**
 * The chat WhatsApp Web keeps a message in: the one the message's own key names. Its ends say so only where the key
 * names none. WhatsApp left the phone number in those of older messages when it moved a person's chat to the lid, and
 * the copies of a broadcast list message sent from the phone can carry it too.
 */
export const chatOf = (msg: MessageEnds): string => readWid(msg.id?.remote) ?? (msg.fromMe ? msg.to : msg.from);

/**
 * The chat of a message and its two ends: an own message goes from the account to the chat, a received one the other
 * way round. A record can name one of the account's devices as the account's end (`<lid>:<n>@lid`): the neutral id is
 * the account. The chat's end stays as the page gives it, which is how every other event of the chat names it.
 */
export function endsOf(msg: MessageEnds): Pick<IncomingMessage, 'chatId' | 'from' | 'to'> {
  const chatId = chatOf(msg);
  if (!msg.fromMe) return { chatId, from: msg.from, to: toNeutralJid(msg.to) };
  // A post the account made in a channel on another of its devices comes like a received one, from the channel.
  return msg.from === chatId
    ? { chatId, from: toNeutralJid(msg.to), to: msg.from }
    : { chatId, from: toNeutralJid(msg.from), to: msg.to };
}

/** Whether WhatsApp marks a message as written by the AI agent of a business. It labels no `biz_3p` message. */
export function hasAiMark(msg: Pick<RawMessageFields, 'type' | '_data'>): boolean {
  return msg._data?.bizBotType === 'biz_1p' && msg.type !== 'revoked';
}

/**
 * Build the synchronous base of an IncomingMessage from a raw wwebjs message.
 * Async enrichment (media, quoted message, saved-contact name) is layered on by
 * the adapter; this covers the fields available without an await.
 */
export function buildIncomingMessageBase(msg: RawMessageFields): IncomingMessage {
  const { chatId, from, to } = endsOf(msg);
  // A location is its text when it carries one, and its map picture otherwise (docs/29).
  const body = wwebjsBody(msg) || (msg.type === 'location' ? msg.body : '');
  const incoming: IncomingMessage = {
    // Read `$1` before giving up, as the send/ack/status paths do (#762/#765/#773). This runs on the
    // LIVE inbound path (`onMessage`/`onMessageCreate`), so on a renamed build without the build-time
    // backport every arriving message otherwise carries `id: undefined`. The empty sentinel means
    // "received, id unreadable" and is normalized to NULL where it is persisted — never to `''`, which
    // the non-partial (sessionId, waMessageId) unique index would collide the second such message on.
    id: readWid(msg.id) ?? '',
    from,
    to,
    chatId,
    body,
    type: mapWwebjsMessageType(msg.type, body),
    timestamp: msg.timestamp,
    fromMe: msg.fromMe,
    isGroup: chatId.endsWith('@g.us'),
    kind: chatKind(chatId),
    // Flag status/story broadcasts here (the engine-specific `status@broadcast` pseudo-JID stays in
    // the adapter) so engine-neutral code can skip them without matching the literal.
    isStatusBroadcast: msg.to === 'status@broadcast' || chatId === 'status@broadcast',
  };

  // In a group, `from` is the group JID, so `author` is the only way to know the real sender. An own
  // message can name a device of the account there (`<lid>:<n>@lid`): the neutral id is the account.
  // The log of a call somebody made in a group has no author: it names them in its `from`.
  const author = msg.author || (incoming.isGroup && !msg.fromMe && msg.from !== chatId ? msg.from : undefined);
  if (author) {
    incoming.author = toNeutralJid(author);
  }

  // @mentioned WIDs, when present: used for command targeting (e.g. `/tr grant @user`).
  const mentionedIds = (msg.mentionedIds ?? []).flatMap(id => readWid(id) ?? []);
  if (mentionedIds.length > 0) {
    incoming.mentionedIds = mentionedIds;
  }

  // Forwarded content is not the sender's own words; surface that so consumers do not attribute it to them.
  // whatsapp-web.js defaults forwardingScore to 0 when the raw payload carries no score at all, so the
  // same positive-value gate the ephemeralDuration field above uses keeps a real 0 from reading as a signal.
  if (msg.isForwarded === true) {
    incoming.isForwarded = true;
    if (typeof msg.forwardingScore === 'number' && msg.forwardingScore > 0) {
      incoming.forwardingScore = msg.forwardingScore;
    }
  }

  // The mark of an own message is not enough, see isMarkOfOwnAgent.
  if (!msg.fromMe && hasAiMark(msg)) incoming.isAiGenerated = true;

  // Flag senders identified by a WhatsApp privacy id (`@lid`) so engine-neutral code can opt to
  // resolve a phone number without matching the engine-specific JID scheme itself (#263).
  // Read from the ids as reported: the author of a hosted device (`<lid>:99@hosted.lid`) is reported as its lid.
  const senderJid = incoming.author ?? incoming.from;
  if (senderJid.endsWith('@lid')) {
    incoming.isLidSender = true;
  }

  // Push name is available synchronously on the raw payload — no contact lookup needed.
  const pushName = msg._data?.notifyName;
  if (pushName) {
    incoming.contact = { pushName };
  }

  // Ephemeral/disappearing-messages timer, when the chat has one set.
  if (msg._data?.ephemeralDuration && msg._data.ephemeralDuration > 0) {
    incoming.ephemeralDuration = msg._data.ephemeralDuration;
  }

  // The copy a phone sends beside a photo or video: WhatsApp Web keeps it hidden, and the library delivers it.
  const original = readWid(msg._data?.parentMsgKey);
  if (original && String(msg._data?.associationType).endsWith('_DUAL_UPLOAD')) {
    incoming.hdCopyOf = messageIdBeside(incoming.id, original);
  }

  // Commerce ids, keyed off the mapped type so a stray `title` on some other message shape cannot
  // fabricate a product. Without the id neither entry is actionable, so both are then left unset.
  if (incoming.type === 'order' && msg.orderId) {
    incoming.order = { orderId: msg.orderId, ...(msg.token ? { token: msg.token } : {}) };
  } else if (incoming.type === 'product' && msg.productId) {
    incoming.product = {
      productId: msg.productId,
      ...(msg.title ? { title: msg.title } : {}),
      ...(msg.description ? { description: msg.description } : {}),
      ...(msg.businessOwnerJid ? { businessOwnerJid: toNeutralJid(msg.businessOwnerJid) } : {}),
    };
  }

  if (incoming.type === 'poll') {
    // The question is the body of a poll, so it is bounded with the poll.
    incoming.body = boundPollText(incoming.body);
    if (Array.isArray(msg.pollOptions)) {
      const options = msg.pollOptions
        .map(option => (typeof option === 'string' ? option : option?.name))
        .filter((option): option is string => typeof option === 'string');
      if (options.length) {
        incoming.poll = {
          name: boundPollText(msg.pollName ?? msg.body),
          options: boundPollOptions(options),
          allowMultipleAnswers: msg.allowMultipleAnswers === true,
        };
      }
    }
  }

  return incoming;
}

/**
 * Project an engine-neutral message base into the public edit-event contract. Keeping this projection
 * shared prevents the two adapters from drifting on identity, direction, group, type, or filter fields.
 */
export function buildEditedMessage(message: IncomingMessage, hasMedia: boolean): EditedMessage {
  return {
    messageId: message.id,
    chatId: message.chatId,
    body: message.body,
    senderId: message.author ?? message.from,
    from: message.from,
    to: message.to,
    fromMe: message.fromMe,
    isGroup: message.isGroup,
    type: message.type,
    hasMedia,
    ...(message.author ? { author: message.author } : {}),
    ...(message.mentionedIds ? { mentionedIds: message.mentionedIds } : {}),
    timestamp: message.timestamp,
  };
}

/**
 * The subset of whatsapp-web.js `Contact` properties we read synchronously (already on the resolved
 * contact, no network call). Declared explicitly so {@link mapContactFields} is unit-testable without a
 * full wwebjs `Contact`, and so the async getters stay out by construction.
 */
export interface RawContactFields {
  id?: SerializedWid;
  number?: string;
  name?: string;
  pushname?: string;
  shortName?: string;
  type?: string;
  isMyContact?: boolean;
  isWAContact?: boolean;
  isBusiness?: boolean;
  isEnterprise?: boolean;
  verifiedName?: string;
  verifiedLevel?: number;
  isBlocked?: boolean;
  labels?: string[];
  /** Only on the contact of a business whose profile the page gave. */
  businessProfile?: { automatedType?: string };
}

/**
 * Whether the mark of an own message ({@link hasAiMark}) names the account's own AI agent, by the contact it was sent
 * to: WhatsApp Web puts the mark also on what it sends itself to a business that runs the agent. A business whose
 * profile is missing may be one, so its messages stay unflagged.
 */
export function isMarkOfOwnAgent(recipient: RawContactFields): boolean {
  if (!recipient.isBusiness && !recipient.isEnterprise) return true;
  const automatedType = recipient.businessProfile?.automatedType;
  return automatedType !== undefined && automatedType !== '1p_partial';
}

/**
 * Map the synchronous fields of a wwebjs `Contact` to a {@link MessageContact}, copying only the values
 * that are set. No network calls, which on a per-message path would risk rate-limiting.
 *
 * With `full` false (the default) it returns just `name`/`pushName`, the long-standing payload. With
 * `full` true (operator opt-in via `WEBHOOK_CONTACT_DETAILS`) it returns the complete field set.
 */
export function mapContactFields(contact: RawContactFields, full = false): MessageContact {
  const out: MessageContact = {};
  if (contact.name) out.name = contact.name;
  if (contact.pushname) out.pushName = contact.pushname;
  if (!full) return out;
  const id = readWid(contact.id);
  if (id) out.id = id;
  if (contact.number) out.number = contact.number;
  if (contact.shortName) out.shortName = contact.shortName;
  if (contact.type) out.type = contact.type;
  if (contact.isMyContact !== undefined) out.isMyContact = contact.isMyContact;
  if (contact.isWAContact !== undefined) out.isWAContact = contact.isWAContact;
  if (contact.isBusiness !== undefined) out.isBusiness = contact.isBusiness;
  if (contact.isEnterprise !== undefined) out.isEnterprise = contact.isEnterprise;
  if (contact.verifiedName) out.verifiedName = contact.verifiedName;
  if (contact.verifiedLevel !== undefined) out.verifiedLevel = contact.verifiedLevel;
  if (contact.isBlocked !== undefined) out.isBlocked = contact.isBlocked;
  if (contact.labels && contact.labels.length > 0) out.labels = contact.labels;
  return out;
}
