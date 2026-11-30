import { EditedMessage, IncomingMessage, MessageContact, MessageType } from '../interfaces/whatsapp-engine.interface';
import { readWid, type SerializedWid } from '../types/whatsapp-web-js.types';
import { chatKind } from '../identity/wa-id';
import { BUTTON_TEXT_MAX_LENGTH, BUTTONS_MAX_ENTRIES } from './baileys-message-mapper';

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

/**
 * Map a whatsapp-web.js `MessageTypes` token to the engine-neutral {@link MessageType}, so no
 * consumer outside the adapter sees wwebjs-specific type strings. Notably `chat` -> `text` (aligning
 * incoming with the neutral types outgoing sends already use) and `ptt` -> `voice`. Anything not
 * mapped becomes `unknown`.
 */
export function mapWwebjsMessageType(raw: string): MessageType {
  switch (raw) {
    // Besides plain `chat`, a tapped button, list row or template button: WA Web carries the chosen
    // option's text in the body, and Baileys reports the same replies as `text` (#562). `hsm` and
    // `interactive` prompts are left out: their body can be empty, and an empty text is worse than
    // `unknown`.
    case 'chat':
    case 'buttons_response':
    case 'list_response':
    case 'template_button_reply':
      return 'text';
    case 'image':
      return 'image';
    case 'video':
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
   * at runtime on every inbound message.
   */
  id: SerializedWid;
  from: string;
  to: string;
  body: string;
  type: string;
  timestamp: number;
  fromMe: boolean;
  /** The vCards of a contact message; whatsapp-web.js attaches the list to every Message. */
  vCards?: string[];
  /** Set on group messages: the participant WID that actually sent the message. */
  author?: string;
  /** WIDs @mentioned in the message; whatsapp-web.js attaches this to every Message. */
  mentionedIds?: string[];
  /** Whether the message was forwarded, and how many times; whatsapp-web.js sets both on every Message. */
  isForwarded?: boolean;
  forwardingScore?: number;
  /** Raw wwebjs payload; `notifyName` carries the sender's push name without an extra lookup. */
  _data?: {
    notifyName?: string;
    ephemeralDuration?: number;
    /** Set on a business list prompt. WA Web leaves `body` empty and keeps the text here. */
    list?: {
      title?: string;
      description?: string;
      sections?: Array<{ rows?: Array<{ rowId?: string; title?: string }> }>;
    };
    /** Set on a business reply-button prompt. */
    dynamicReplyButtons?: Array<{ buttonId?: string; buttonText?: { displayText?: string } }>;
    /** Set when a list row was tapped. */
    listResponse?: { singleSelectReply?: { selectedRowId?: string } };
    /** Set when a reply button was tapped. */
    selectedButtonId?: string;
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
  /** The catalog owner's JID, on a shared product card. */
  businessOwnerJid?: string;
}

/**
 * The choices a business prompt offers, under the caps Baileys applies to the same field. An id past
 * the cap is dropped rather than rewritten, because it goes back to the bot verbatim.
 */
function extractWwebjsButtons(data: RawMessageFields['_data']): IncomingMessage['buttons'] {
  const rows = (data?.list?.sections ?? []).flatMap(section => section.rows ?? []);
  const candidates = [
    ...rows.map(row => ({ id: row.rowId, text: row.title })),
    ...(data?.dynamicReplyButtons ?? []).map(button => ({ id: button.buttonId, text: button.buttonText?.displayText })),
  ];
  const buttons = candidates
    .filter((c): c is { id: string; text: string } => !!c.id && !!c.text && c.id.length <= BUTTON_TEXT_MAX_LENGTH)
    .slice(0, BUTTONS_MAX_ENTRIES)
    .map(c => ({ id: c.id, text: c.text.slice(0, BUTTON_TEXT_MAX_LENGTH) }));
  return buttons.length > 0 ? buttons : undefined;
}

/**
 * The body of a whatsapp-web.js message. Several contacts shared together carry none: WhatsApp Web keeps
 * their vCards in a list, joined here into the one multi-card body Baileys delivers for the same share.
 */
export function wwebjsBody(msg: Pick<RawMessageFields, 'body' | 'type' | 'vCards'>): string {
  if (msg.type !== 'multi_vcard' || msg.body) return msg.body;
  return (msg.vCards ?? []).filter(Boolean).join('\n');
}

/**
 * Build the synchronous base of an IncomingMessage from a raw wwebjs message.
 * Async enrichment (media, quoted message, saved-contact name) is layered on by
 * the adapter; this covers the fields available without an await.
 */
export function buildIncomingMessageBase(msg: RawMessageFields): IncomingMessage {
  // For an outgoing (fromMe) message `from` is the account's own JID and `to` is the conversation;
  // for an incoming message it's the reverse. So the chat is `to` when fromMe, else `from`.
  const chatId = msg.fromMe ? msg.to : msg.from;
  const incoming: IncomingMessage = {
    // Read `$1` before giving up, as the send/ack/status paths do (#762/#765/#773). This runs on the
    // LIVE inbound path (`onMessage`/`onMessageCreate`), so on a renamed build without the build-time
    // backport every arriving message otherwise carries `id: undefined`. The empty sentinel means
    // "received, id unreadable" and is normalized to NULL where it is persisted — never to `''`, which
    // the non-partial (sessionId, waMessageId) unique index would collide the second such message on.
    id: readWid(msg.id) ?? '',
    from: msg.from,
    to: msg.to,
    chatId,
    body: wwebjsBody(msg) || msg._data?.list?.description || msg._data?.list?.title || msg.body,
    type: mapWwebjsMessageType(msg.type),
    timestamp: msg.timestamp,
    fromMe: msg.fromMe,
    isGroup: chatId.endsWith('@g.us'),
    kind: chatKind(chatId),
    // Flag status/story broadcasts here (the engine-specific `status@broadcast` pseudo-JID stays in
    // the adapter) so engine-neutral code can skip them without matching the literal.
    isStatusBroadcast: msg.to === 'status@broadcast' || chatId === 'status@broadcast',
  };

  // In a group, `from` is the group JID, so `author` is the only way to know the real sender.
  if (msg.author) {
    incoming.author = msg.author;
  }

  // @mentioned WIDs, when present — used for command targeting (e.g. `/tr grant @user`).
  if (msg.mentionedIds && msg.mentionedIds.length > 0) {
    incoming.mentionedIds = msg.mentionedIds;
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

  // Flag senders identified by a WhatsApp privacy id (`@lid`) so engine-neutral code can opt to
  // resolve a phone number without matching the engine-specific JID scheme itself (#263).
  const senderJid = msg.author ?? msg.from;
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

  const buttons = extractWwebjsButtons(msg._data);
  if (buttons) {
    incoming.buttons = buttons;
  }
  const chosenId = msg._data?.listResponse?.singleSelectReply?.selectedRowId ?? msg._data?.selectedButtonId;
  if (chosenId) {
    incoming.button = { id: chosenId, ...(msg.body ? { text: msg.body } : {}) };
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
      ...(msg.businessOwnerJid ? { businessOwnerJid: msg.businessOwnerJid } : {}),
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
