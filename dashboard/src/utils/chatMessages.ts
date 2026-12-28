import type { ChatMessage, EngineHistoryMessage, MessageType } from '../services/api';
import { mediaKindFromMime, type BulkMediaKind } from './bulkMedia.ts';
import { MENTION_CLOSE, MENTION_OPEN } from './messageFormatter.ts';

export type { EngineHistoryMessage };

// Message types whose history rows carry media. History is fetched WITHOUT media (footprint), so such
// a row arrives with no payload — surface it as the omitted placeholder (📎 Media) instead of an empty
// bubble. The DB copy of a recent message still wins in mergeChatMessages, so its real media is kept.
export const HISTORY_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'sticker', 'document']);
const OMITTED_MEDIA: MessageMedia = { mimetype: '', omitted: true };

// Normalize an engine history message into the shape the thread renders. The engine history carries
// no delivery state, so a row known only from it has no `status` and draws no tick; real status for
// current-session messages comes from the DB copy and live websocket acks.
export function mapEngineHistoryMessage(h: EngineHistoryMessage): ChatMessageView {
  return {
    id: h.id,
    waMessageId: h.id,
    chatId: h.chatId,
    chatName: h.contact?.pushName ?? h.contact?.name,
    author: h.author,
    from: h.from,
    to: h.to,
    body: h.body ?? '',
    type: h.type as MessageType,
    direction: h.fromMe ? 'outgoing' : 'incoming',
    timestamp: h.timestamp,
    createdAt: new Date((h.timestamp ?? 0) * 1000).toISOString(),
    metadata: (() => {
      const metadata: ChatMessageView['metadata'] = {};
      if (h.media) {
        metadata.media = h.media;
      } else if (HISTORY_MEDIA_TYPES.has(h.type)) {
        metadata.media = OMITTED_MEDIA;
      }
      if (h.hdCopyOf) metadata.hdCopyOf = h.hdCopyOf;
      if (h.quotedMessage) metadata.quotedMessage = h.quotedMessage;
      if (h.call) metadata.call = h.call;
      if (h.poll) metadata.poll = h.poll;
      return Object.keys(metadata).length > 0 ? metadata : undefined;
    })(),
  };
}

const msgKey = (m: ChatMessageView): string => m.waMessageId ?? m.id;
const msgTime = (m: ChatMessageView): number =>
  typeof m.timestamp === 'number' ? m.timestamp : Math.floor(Date.parse(m.createdAt) / 1000) || 0;

// WhatsApp Web lists a message deleted for everyone under the id of the delete notice, not the id the
// message had, so its history entry never pairs with the stored row by id and the thread drew the
// deleted message twice. Such an entry IS the stored `revoked` row with the same direction, sender and
// timestamp (measured on a live session: only the id differs). It is matched one to one and left out,
// so the stored row, with its real status, is the one kept. A history-only deleted message has no
// stored row to match and stays. The sender decides only where it can tell two messages apart, for a message received
// in a group or as a status: an own message is the account's on both sides and a one-to-one chat has one other party,
// and either can be named by its lid on one side and its phone number on the other (the stored row of an own message
// keeps no author, while its entry can carry one).
const PERSON_CHAT = /@(?:c\.us|lid)$/;
function withoutStoredTwins(history: ChatMessageView[], db: ChatMessageView[]): ChatMessageView[] {
  const historyKeys = new Set(history.map(msgKey));
  const storedKeys = new Set(db.map(msgKey));
  const unpaired = db.filter(s => s.type === 'revoked' && !historyKeys.has(msgKey(s)));
  const leftOut = new Set<string>();
  return history.filter(h => {
    const key = msgKey(h);
    if (leftOut.has(key)) return false;
    if (h.type !== 'revoked' || storedKeys.has(key) || typeof h.timestamp !== 'number') return true;
    const sender = h.author ?? h.from;
    const twin = unpaired.findIndex(
      s =>
        s.direction === h.direction &&
        s.timestamp === h.timestamp &&
        (h.direction === 'outgoing' || PERSON_CHAT.test(h.chatId) || (s.author ?? s.from) === sender),
    );
    if (twin === -1) return true;
    unpaired.splice(twin, 1);
    leftOut.add(key);
    return false;
  });
}

// A whatsapp-web.js message id is `<fromMe>_<chat>_<stanza>`, plus the author on a group message or `out` on
// an own 1:1 one. A person's chat, and an author, can be named by phone number in one id and by lid in
// another id of the same message; the direction and the stanza are what the two share. Undefined for an id
// in any other form, a stanza that holds an underscore included: its last part would pass for a fourth one.
const SERIALIZED_MESSAGE_ID = /^(true|false)_([^_@]+@([^_@]+))_([^_]+)(?:_(?:out|[^_@]+@[^_@]+))?$/;
const stanzaKey = (m: ChatMessageView): string | undefined => {
  const parts = SERIALIZED_MESSAGE_ID.exec(msgKey(m));
  return parts ? `${parts[1]}_${parts[4]}` : undefined;
};

// A history entry that names a person's chat in the other id form than its stored row is put under the stored row's
// id, so the two merge as any pair with one id does: WhatsApp Web renamed the chat in the ids of older messages when it
// moved the chat to the contact's lid, and a stored row keeps the id it was stored under. A deleted message's entry is
// put there when the author differs that way too (measured live: the party that deleted the message addressed the chat
// by phone number, the stored row has the lid), so the row is shown deleted even if the delete never reached it. A
// stored row the page lists under its own id is accounted for, and nothing else is taken for it.
function underStoredKeys(history: ChatMessageView[], db: ChatMessageView[]): ChatMessageView[] {
  const storedKeys = new Set(db.map(msgKey));
  const listedKeys = new Set(history.map(msgKey));
  const storedByStanza = new Map<string, string>();
  for (const s of db) {
    const stanza = stanzaKey(s);
    if (stanza && !listedKeys.has(msgKey(s))) storedByStanza.set(stanza, msgKey(s));
  }
  // Decided per id, not per entry: a page that lists one message twice lists that message, deleted or not.
  const moved = new Map<string, string>();
  for (const h of history) {
    const key = msgKey(h);
    if ((h.type !== 'revoked' && !PERSON_CHAT.test(h.chatId)) || storedKeys.has(key)) continue;
    const stanza = stanzaKey(h);
    const storedKey = stanza && storedByStanza.get(stanza);
    if (storedKey) moved.set(key, storedKey);
  }
  return history.map(h => {
    const storedKey = moved.get(msgKey(h));
    return storedKey ? { ...h, waMessageId: storedKey } : h;
  });
}

/**
 * Whether a body is a picture (a base64 JPEG or PNG) and no text: the map of a location on whatsapp-web.js, and in rows
 * stored before 0.42.1 the preview of a business prompt or of a file.
 */
export const isPictureBody = (body: string | null | undefined): boolean =>
  /^(\/9j\/|iVBORw0KGgo)[\w+/]*=*$/.test(body ?? '');

// Merge persisted DB messages with engine history into one ascending thread. The engine fills the
// backfill (history from before the gateway captured anything); the DB copy wins on conflict so the
// real delivery status survives. Deduped by the wweb.js serialized id (engine `id` == DB `waMessageId`).
export function mergeChatMessages(db: ChatMessageView[], history: ChatMessageView[]): ChatMessageView[] {
  const byId = new Map<string, ChatMessageView>();
  for (const m of [...withoutStoredTwins(underStoredKeys(history, db), db), ...db]) {
    // Suppress HD duplicate copies so a single HD photo is not drawn twice in the thread.
    if (m.metadata?.hdCopyOf) continue;
    const key = msgKey(m);
    const hist = byId.get(key);
    // The DB copy wins (authoritative status) — but a legacy row has no stable sender id, so
    // salvage the engine-history copy's author or two same-named participants collapse into one
    // attribution run in the chat view.
    let merged = hist?.author && !m.author ? { ...m, author: hist.author } : m;
    if (m.type === 'poll' && !m.metadata?.poll && hist?.metadata?.poll) {
      merged = { ...merged, metadata: { ...merged.metadata, poll: hist.metadata.poll } };
    }
    // A message without a file that was stored without its text, or with a picture for it, takes the one the engine
    // reads now.
    if (hist?.body && m.type !== 'text' && !m.metadata?.media && (!m.body || isPictureBody(m.body))) {
      merged = { ...merged, body: hist.body };
    }
    // A row that an earlier version stored without its file offers it as a history row does: the gateway can fetch it.
    if (m.waMessageId && !m.metadata?.media && HISTORY_MEDIA_TYPES.has(m.type)) {
      merged = { ...merged, metadata: { ...merged.metadata, media: OMITTED_MEDIA } };
    }
    const quoted = m.metadata?.quotedMessage;
    if (quoted && isPictureBody(quoted.body)) {
      const quotedMessage = { ...quoted, body: hist?.metadata?.quotedMessage?.body ?? '' };
      merged = { ...merged, metadata: { ...merged.metadata, quotedMessage } };
    }
    if (m.type === 'revoked' || hist?.type === 'revoked') {
      merged = { ...merged, type: 'revoked', body: '', metadata: undefined };
    }
    byId.set(key, merged);
  }
  const sorted = [...byId.values()].sort((a, b) => msgTime(a) - msgTime(b) || a.createdAt.localeCompare(b.createdAt));
  return capMediaPayloads(sorted);
}

/**
 * Upper bound on base64 media payloads held in ONE chat slice at a time. A slice lives in the
 * React Query cache with staleTime: Infinity, so every image/video/voice note that arrives while
 * the chat is open would otherwise pin its full base64 string in heap for the whole session —
 * scrolling through a media-rich chat grows the tab unboundedly. Past the cap the OLDEST
 * payloads and archived previews are replaced by the omitted marker, which renders
 * the same 📎 placeholder as a history row fetched without media; the newest `keep` stay
 * renderable (thread + lightbox). Count-based (not byte-based): payloads are bounded upstream
 * by the backend's media size cap.
 *
 * The cap bounds the RENDERED set, not the fetch window: useChatMessages pages, so a thread scrolled
 * back far enough holds several 100-row pages and the older payloads inside the scrollable window
 * fall back to the 📎 placeholder, whose download button still works. Do not scale `keep` with the
 * page count to close that gap — the rendered set is exactly where a payload costs a second `data:`
 * URI copy and a decoded bitmap, so scaling removes the bound this exists to enforce.
 */
export const MEDIA_PAYLOAD_CACHE_LIMIT = 100;

/**
 * What the file of a message is drawn as. The type of the message says so, but for a text or a product with a file above
 * it, whose own kind does.
 */
export function fileKindOf({ type, metadata }: Pick<ChatMessageView, 'type' | 'metadata'>): BulkMediaKind {
  switch (type) {
    case 'image':
    case 'sticker':
      return 'image';
    case 'audio':
    case 'voice':
      return 'audio';
    case 'video':
    case 'document':
      return type;
    default: {
      const mimetype = metadata?.media?.mimetype ?? '';
      const kind = mediaKindFromMime(mimetype);
      // A picture some browsers do not draw is worth more as a document, which saves it.
      return kind === 'image' && !/^image\/(jpe?g|png|gif|webp)\b/i.test(mimetype) ? 'document' : kind;
    }
  }
}

/**
 * Enforce MEDIA_PAYLOAD_CACHE_LIMIT on an ascending message list, stripping the oldest payloads
 * first. Returns the input array untouched when already under the cap (stable reference — no
 * downstream re-render), otherwise a new array; entries are copied, never mutated.
 */
export function capMediaPayloads(list: ChatMessageView[], keep = MEDIA_PAYLOAD_CACHE_LIMIT): ChatMessageView[] {
  let payloadCount = 0;
  const retainsMedia = (message: ChatMessageView): boolean => {
    const media = message.metadata?.media;
    // An archived marker previews only while its copy exists (mediaPath, as ChatThread checks); retention nulls it.
    return Boolean(media?.data || (media?.archived && message.mediaPath && fileKindOf(message) !== 'document'));
  };
  for (const m of list) if (retainsMedia(m)) payloadCount++;
  if (payloadCount <= keep) return list;

  const next = list.slice();
  let toStrip = payloadCount - keep;
  for (let i = 0; i < next.length && toStrip > 0; i++) {
    const media = next[i].metadata?.media;
    if (!media || !retainsMedia(next[i])) continue;
    next[i] = {
      ...next[i],
      metadata: { ...next[i].metadata, media: { ...media, data: undefined, archived: undefined, omitted: true } },
    };
    toStrip--;
  }
  return next;
}

/**
 * Stable identity of a group message's sender, for attribution runs and sender colors: the
 * participant JID (`author`) when present, falling back to the display name on legacy rows. Keying
 * on this — not the name alone — keeps two participants who share a pushName from collapsing into
 * one run with one color.
 */
export const senderKey = (m: Pick<ChatMessage, 'author' | 'chatName'>): string | undefined => m.author ?? m.chatName;

/**
 * Maps a group participant's numeric id (the local part of their `author` JID, `:device` suffix
 * stripped) to their resolved display name — built from every message in the thread that carries
 * both. An @mention in a message body is just "@<digits>" (WhatsApp never sends a resolved name in
 * the text itself), and those digits are the same id a mentioned participant's OWN messages carry
 * as `author` — so any thread where the mentioned person has posted at least once already has
 * everything needed to resolve the mention, with no separate contact lookup.
 */
export function buildMentionNameMap(messages: Pick<ChatMessage, 'author' | 'chatName'>[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (!m.author || !m.chatName) continue;
    const local = m.author.split('@')[0].split(':')[0];
    // A push name is sender-controlled: strip the span delimiters so a name cannot close its own
    // mention early and hand its tail back to Linkify and the format parser. Backticks go too:
    // parseMessageBody peels code before it sees a mention span, so one in the name would pair
    // with another backtick and split the span the same way.
    const name = m.chatName.replace(MENTION_DELIMITERS, '').replace(/`/g, '').trim();
    // Rows are ascending by time, so the last write is the participant's current push name.
    if (name && !blankMentionName(name) && /^\d+$/.test(local)) map.set(local, name);
  }
  return map;
}

const MENTION_DELIMITERS = new RegExp(`[${MENTION_OPEN}${MENTION_CLOSE}]`, 'g');

/**
 * Drop any span delimiter already present in raw message text. Only resolveMentions may place one:
 * parseMessageBody reads every MENTION_OPEN...MENTION_CLOSE pair as a mention, so a body that
 * carries them itself would lose its formatting and links inside the pair.
 */
export const stripMentionDelimiters = (text: string): string => text.replace(MENTION_DELIMITERS, '');

// Characters that render as nothing yet survive `.trim()`: format controls (zero-width space, soft
// hyphen, word joiner, bidi marks), combining marks, the Hangul fillers and the blank braille
// pattern. A push name made only of these would render as a bare "@".
const INVISIBLE = /[\p{Cf}\p{M}\u115F\u1160\u3164\uFFA0\u2800]/gu;

function blankMentionName(name: string): boolean {
  return name.replace(INVISIBLE, '').trim() === '';
}

// The left boundary is the start of the text or whitespace, optionally followed by a run of opening
// punctuation or format openers (`*_~`), so `*@digits*` resolves into a bold mention the way
// WhatsApp renders it while a `_@digits` or `(@digits` inside a URL does not.
const MENTION_TOKEN = /((?:^|\s)[([{"'*_~]*)@(\d{7,})/gu;

// parseMessageBody peels code after this runs, so a mention inside a code span or block is left as
// digits here: rewriting it would split the span and render its backticks literally.
const CODE_SEGMENT = /(```[\s\S]*?```|`[^`]*`)/;

/**
 * Replace "@<digits>" mention tokens with "@<FirstName>" wherever the digits match a known
 * participant (see buildMentionNameMap). An unmatched token is left exactly as WhatsApp sent it —
 * the same fallback WhatsApp's own official clients show for a participant they can't resolve
 * either, rather than guessing. First name only, matching WhatsApp's own mention convention (a
 * bare "@FirstName Last Name" reads as the mention swallowing following prose).
 *
 * The resolved name is wrapped in MENTION_OPEN/MENTION_CLOSE (private-use-area delimiters
 * messageFormatter.ts's parseMessageBody recognizes as a `mention` node), not spliced in as plain
 * text: a push name is set freely by any WhatsApp user, and MessageBody renders that node as a
 * real <bdi> element outside Linkify's ignoreTags-respected walk, so the name can never become a
 * clickable link (character-stripping alone does not stop linkify-react auto-linking a bare word
 * like "localhost").
 *
 * The left boundary only fires at the start of the text or after whitespace, optionally through
 * a run of opening punctuation or format markers. It never fires after `/` or a word, so a URL
 * with the same digits is left untouched, and digits inside a code span are never rewritten (this
 * runs on the raw body, before parseMessageBody splits out code spans). Right after a closing
 * backtick a bare "@digits" is left as it is, while an opener run such as `*@digits*` or
 * `(@digits` still starts a mention: the span has already been split off, so it cannot break.
 */
export function resolveMentions(raw: string, names: Map<string, string>): string {
  const text = stripMentionDelimiters(raw);
  if (names.size === 0 || !text.includes('@')) return text;
  return text
    .split(CODE_SEGMENT)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(MENTION_TOKEN, (full: string, prefix: string, digits: string) => {
            // A bare `^` only counts at the start of the whole text, not right after a closing
            // backtick; `^` followed by an opener run does (see above).
            if (i > 0 && prefix === '') return full;
            // The first word that renders as something: a name like "\u3164 Bob" is not blank as a
            // whole, but its first word alone would show as a bare "@".
            const first = names
              .get(digits)
              ?.split(' ')
              .find(word => !blankMentionName(word));
            return first ? `${prefix}${MENTION_OPEN}@${first}${MENTION_CLOSE}` : full;
          }),
    )
    .join('');
}

// ChatMessageView extends ChatMessage with the view-only fields the chat page renders.
// Lifted from Chats.tsx so hooks/utils can share the same shape.
export type MessageMedia = {
  mimetype: string;
  filename?: string;
  data?: string;
  omitted?: boolean;
  sizeBytes?: number;
  /**
   * Set alongside `omitted` when MESSAGE_INLINE_MEDIA=archive dropped the inline copy because the
   * chat-media archive holds the bytes, the media route serves them, so the thread previews inline.
   */
  archived?: boolean;
};

// Allowlisted passive media MIME essences that may be embedded directly in inline `data:` URIs.
// Matches backend INERT_MEDIA_MIMETYPE so active document/markup types (such as text/html or
// image/svg+xml) are downgraded to inert application/octet-stream.
const INERT_MEDIA_MIMETYPE =
  /^(image\/(jpeg|png|gif|webp|bmp)|video\/(mp4|webm|quicktime|3gpp)|audio\/(mpeg|mp4|ogg|aac|wav|webm))$/;

/** Return the normalized MIME essence if it is safe passive media, else `application/octet-stream`. */
export function inertMediaMimetype(mimetype?: string): string {
  const essence = (mimetype ?? '').split(';')[0].trim().toLowerCase();
  return INERT_MEDIA_MIMETYPE.test(essence) ? essence : 'application/octet-stream';
}

export const getMediaSrc = (media?: MessageMedia): string => {
  if (!media || !media.data) return '';
  if (/^https?:\/\//i.test(media.data)) {
    return media.data;
  }
  if (/^data:/i.test(media.data)) {
    const comma = media.data.indexOf(',');
    if (comma === -1) return '';
    const header = media.data.slice(5, comma);
    const payload = media.data.slice(comma + 1);
    const isBase64 = /;base64$/i.test(header.trim());
    const safeMime = inertMediaMimetype(header);
    return `data:${safeMime}${isBase64 ? ';base64' : ''},${payload}`;
  }
  return `data:${inertMediaMimetype(media.mimetype)};base64,${media.data}`;
};

function decodeBase64(raw: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(raw.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Decode an inline media payload (raw base64 or `data:` URI) into an inert `application/octet-stream` Blob. */
export function inlineMediaToBlob(media?: MessageMedia): Blob | null {
  if (!media?.data || /^https?:\/\//i.test(media.data)) return null;
  if (/^data:/i.test(media.data)) {
    const comma = media.data.indexOf(',');
    if (comma === -1) return null;
    const header = media.data.slice(5, comma);
    const payload = media.data.slice(comma + 1);
    if (/;base64$/i.test(header.trim())) {
      const bytes = decodeBase64(payload);
      return bytes ? new Blob([bytes], { type: 'application/octet-stream' }) : null;
    }
    let decoded = payload;
    try {
      decoded = decodeURIComponent(payload);
    } catch {
      // Keep raw payload when percent-decoding fails so the download still delivers inert bytes.
    }
    const bytes = new TextEncoder().encode(decoded);
    return new Blob([bytes], { type: 'application/octet-stream' });
  }
  const bytes = decodeBase64(media.data);
  return bytes ? new Blob([bytes], { type: 'application/octet-stream' }) : null;
}

/**
 * A message's time in epoch seconds as the thread dates it, for its clock and its day separators: the WhatsApp
 * timestamp, else when the gateway stored it.
 */
export const timestampOf = (msg: ChatMessageView): number =>
  msg.timestamp || Math.floor(new Date(msg.createdAt).getTime() / 1000);

/**
 * Whether the thread has anything to draw for a row. An `unknown` row with no text, media, quote or
 * prompt buttons would be a bubble holding a sender and a time and nothing else, so it is left out of
 * the thread and of everything that asks which row is last.
 */
export function isRenderableMessage(msg: ChatMessageView): boolean {
  if (msg.metadata?.hdCopyOf) return false;
  if (msg.type !== 'unknown') return true;
  const mediaInfo = msg.metadata?.media;
  if (mediaInfo?.omitted || Boolean(mediaInfo && getMediaSrc(mediaInfo))) return true;
  if (msg.body && (!mediaInfo || msg.body !== mediaInfo.filename)) return true;
  if (msg.metadata?.quotedMessage) return true;
  if (msg.direction !== 'outgoing' && (msg.metadata?.buttons?.length ?? 0) > 0) return true;
  return false;
}

export interface ChatMessageView extends Omit<ChatMessage, 'status'> {
  /** Absent on a row known only from the engine history, which carries no delivery state. */
  status?: ChatMessage['status'];
  /** Shown without its file, as the read of that was refused: it is asked for again (see askAboutSends). */
  awaitsFile?: boolean;
  metadata?: {
    media?: MessageMedia;
    quotedMessage?: { id: string; body: string };
    reactions?: Record<string, string>;
    edited?: boolean;
    call?: { video: boolean; missed: boolean };
    buttons?: Array<{ id: string; text: string }>;
    poll?: { name: string; options: string[]; allowMultipleAnswers: boolean };
    hdCopyOf?: string;
  };
}

/**
 * Metadata for a live `message.received` / `message.sent` WS payload. Prompt `buttons` arrive
 * top-level on that event (the history route never populates them) and are folded here so the
 * thread renders from `metadata.buttons`, matching persisted DB rows. So is `edited`, set on a
 * message edited before the gateway stored it, whose `message.edited` came while no thread held it.
 */
export function liveMessageMetadata(msg: {
  media?: MessageMedia;
  quotedMessage?: { id: string; body: string };
  call?: { video: boolean; missed: boolean };
  buttons?: Array<{ id: string; text: string }>;
  poll?: { name: string; options: string[]; allowMultipleAnswers: boolean };
  edited?: boolean;
  hdCopyOf?: string;
  metadata?: ChatMessageView['metadata'];
}): ChatMessageView['metadata'] {
  if (msg.metadata) {
    if (msg.edited || msg.hdCopyOf) {
      return {
        ...msg.metadata,
        ...(msg.edited ? { edited: true } : {}),
        ...(msg.hdCopyOf ? { hdCopyOf: msg.hdCopyOf } : {}),
      };
    }
    return msg.metadata;
  }
  const metadata: NonNullable<ChatMessageView['metadata']> = {};
  if (msg.edited) metadata.edited = true;
  if (msg.hdCopyOf) metadata.hdCopyOf = msg.hdCopyOf;
  if (msg.media) metadata.media = msg.media;
  if (msg.quotedMessage) metadata.quotedMessage = msg.quotedMessage;
  if (msg.call) metadata.call = msg.call;
  if (msg.poll) metadata.poll = msg.poll;
  if (msg.buttons?.length) metadata.buttons = msg.buttons;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

// Delivery ticks only ADVANCE, never regress. Live websocket events (incl. a replayed message.sent on
// reconnect) and engine acks can arrive out of order, so a late/duplicate lower status must not visually
// downgrade a row already shown as delivered/read. Mirrors the backend transition rules: a message reported as failed
// moves on once its recipient has it, and a failure takes nothing back from one that arrived.
const DELIVERY_RANK: Record<string, number> = { pending: 0, sent: 1, failed: 2, delivered: 3, read: 4 };
export function mergeDeliveryStatus(
  current: ChatMessageView['status'] | undefined,
  incoming: ChatMessageView['status'] | undefined,
): ChatMessageView['status'] | undefined {
  if (!incoming) return current;
  if (!current) return incoming;
  if (!(incoming in DELIVERY_RANK)) return current; // unknown status — ignore
  if (!(current in DELIVERY_RANK)) return incoming;
  return DELIVERY_RANK[incoming] >= DELIVERY_RANK[current] ? incoming : current;
}

/**
 * The reaction map to store after a `message.reaction` event.
 *
 * The gateway OMITS `reactions` when it holds no stored copy of the message to snapshot from — an
 * ephemeral message, or one that predates the session going live. Absent means "unknown", so the map
 * already on screen survives, including the optimistic reaction the local user just added under the
 * `me` key. An empty object is a different claim: every reaction was withdrawn, and that must clear
 * the badge. `??` draws that line where `||` would not, which is the whole reason this is a named
 * function rather than an inline expression — the socket layer carries the absence through
 * deliberately (useWebSocket.ts) and flattening it anywhere in between makes this dead code.
 */
export function mergeReactionSnapshot(
  existing: Record<string, string> | undefined,
  incoming: Record<string, string> | undefined,
): Record<string, string> | undefined {
  return incoming ?? existing;
}

/** Extract bare phone digits from a session phone value or JID, or null when absent/non-numeric. */
export function normalizeSessionPhone(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}

/**
 * Whether a reaction map key belongs to the current session: `'me'` or an exact match on the
 * session's normalized phone local-part (with optional numeric `:device` suffix) and either no
 * domain, `@c.us`, or `@s.whatsapp.net`. Never performs substring matching and never matches
 * `@lid` or `@g.us`.
 */
export function isOwnReactionSender(sender: string, sessionPhone?: string | null): boolean {
  if (sender === 'me') return true;
  const digits = normalizeSessionPhone(sessionPhone);
  if (!digits) return false;
  const at = sender.indexOf('@');
  const local = at === -1 ? sender : sender.slice(0, at);
  const domain = at === -1 ? '' : sender.slice(at + 1).toLowerCase();
  if (at !== -1 && domain !== 'c.us' && domain !== 's.whatsapp.net') return false;
  const colon = local.indexOf(':');
  if (colon === -1) return local === digits;
  const phonePart = local.slice(0, colon);
  const devicePart = local.slice(colon + 1);
  return phonePart === digits && /^\d+$/.test(devicePart);
}

/** Canonical reaction map key for the local session (`<digits>@c.us`, or `'me'` when phone is unknown). */
export function ownReactionKey(sessionPhone?: string | null): string {
  const digits = normalizeSessionPhone(sessionPhone);
  return digits ? `${digits}@c.us` : 'me';
}

/** Return `''` if the session already reacted with `emoji` (toggle off), otherwise `emoji`. */
export function toggleOwnReaction(
  reactions: Record<string, string> | undefined,
  emoji: string,
  sessionPhone?: string | null,
): string {
  for (const [sender, emo] of Object.entries(reactions ?? {})) {
    if (isOwnReactionSender(sender, sessionPhone) && emo === emoji) return '';
  }
  return emoji;
}

/**
 * Return an updated reaction map with all existing own-sender entries (`'me'` and `<phone>@...`)
 * removed, and `ownReactionKey(sessionPhone)` set to `emoji` when `emoji` is non-empty.
 */
export function applyOwnReaction(
  reactions: Record<string, string> | undefined,
  emoji: string,
  sessionPhone?: string | null,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [sender, emo] of Object.entries(reactions ?? {})) {
    if (!isOwnReactionSender(sender, sessionPhone)) next[sender] = emo;
  }
  if (emoji !== '') next[ownReactionKey(sessionPhone)] = emoji;
  return next;
}

/**
 * Merge two metadata bags field-by-field. The incoming copy wins per field only when it actually
 * carries a value — a live `message.sent` echo is built as `{media, quotedMessage, call}` with
 * undefined leaves, and a wholesale `incoming ?? existing` swap would wipe the optimistic bubble's
 * quote/call. Media has one extra rule: an incoming marker WITHOUT the payload (a Baileys API-send
 * echo and the media-less history fetch both emit `{media: {omitted: true}}` with no `data`) must
 * not clobber an existing copy holding the real base64 — the optimistic send bubble is
 * the only copy with the payload until a refetch, and the cache is staleTime: Infinity.
 */
function mergeMessageMetadata(
  existing: ChatMessageView['metadata'],
  incoming: ChatMessageView['metadata'],
): ChatMessageView['metadata'] {
  if (!incoming) return existing;
  if (!existing) return incoming;
  const media = (() => {
    if (!incoming.media) return existing.media;
    if (!existing.media) return incoming.media;
    if (existing.media.data && !incoming.media.data) return existing.media;
    // Nor may it take the mark of a file that the gateway's archive holds.
    if (existing.media.archived && !incoming.media.archived && !incoming.media.data) return existing.media;
    return incoming.media;
  })();
  const merged: NonNullable<ChatMessageView['metadata']> = {};
  if (existing.edited || incoming.edited) merged.edited = true;
  if (media) merged.media = media;
  const quotedMessage = incoming.quotedMessage ?? existing.quotedMessage;
  if (quotedMessage) merged.quotedMessage = quotedMessage;
  const reactions = incoming.reactions ?? existing.reactions;
  if (reactions) merged.reactions = reactions;
  const call = incoming.call ?? existing.call;
  if (call) merged.call = call;
  const buttons = incoming.buttons ?? existing.buttons;
  if (buttons?.length) merged.buttons = buttons;
  const poll = incoming.poll ?? existing.poll;
  if (poll) merged.poll = poll;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Append `incoming` to `list`. If an entry with the same identity exists, replace it in place.
 * Identity uses the same `waMessageId ?? id` key as mergeChatMessages — a DB row (id=UUID,
 * waMessageId=WA id) and a live WS message (id=WA id) for the same WhatsApp message must dedupe,
 * not double-add. On replace, the delivery status only advances (a replayed lower `sent` echo can't
 * downgrade a delivered/read row) and metadata is merged per field (a payload-less echo can't erase
 * the existing media/quote — see mergeMessageMetadata). The result is run through capMediaPayloads
 * so a long session of incoming media can't grow the cached slice's base64 heap without bound.
 * Returns a new array — does not mutate the input.
 *
 * Requires an ASCENDING (oldest-first) `list` — the cap strips from the front, so a caller holding
 * a `createdAt DESC` page would need to reverse it first, not call this directly on server order.
 */
export function mergeOrAppend(list: ChatMessageView[], incoming: ChatMessageView): ChatMessageView[] {
  const idx = list.findIndex(m => msgKey(m) === msgKey(incoming));
  if (idx === -1) {
    const message = incoming.type === 'revoked' ? { ...incoming, body: '', metadata: undefined } : incoming;
    return capMediaPayloads([...list, message]);
  }
  const existing = list[idx];
  const next = list.slice();
  next[idx] = {
    ...incoming,
    // An echo that lacks the stable sender id must not erase the one already cached.
    author: incoming.author ?? existing.author,
    // Nor the path of its file in the archive, which only a stored row names: null there says the copy is gone.
    mediaPath: incoming.mediaPath === undefined ? existing.mediaPath : incoming.mediaPath,
    awaitsFile: incoming.awaitsFile ?? existing.awaitsFile,
    status: mergeDeliveryStatus(existing.status, incoming.status) ?? incoming.status,
    metadata: mergeMessageMetadata(existing.metadata, incoming.metadata),
  };
  if (existing.type === 'revoked' || incoming.type === 'revoked') {
    next[idx] = { ...next[idx], type: 'revoked', body: '', metadata: undefined };
  }
  return capMediaPayloads(next);
}

/**
 * Apply a partial patch to the entry whose id matches. No-op if not found.
 */
export function updateMessageById(
  list: ChatMessageView[],
  id: string,
  patch: Partial<ChatMessageView>,
): ChatMessageView[] {
  const idx = list.findIndex(m => m.id === id);
  if (idx === -1) return list;
  const next = list.slice();
  next[idx] = { ...next[idx], ...patch };
  return next;
}

/**
 * Filter out the entry with the matching id. No-op if not found.
 */
export function removeMessageById(list: ChatMessageView[], id: string): ChatMessageView[] {
  if (!list.some(m => m.id === id)) return list;
  return list.filter(m => m.id !== id);
}

/**
 * Whether an id is that of the message `messageId` names, within one thread. A person's chat can be named by phone
 * number in one id of a message and by lid in the other (see underStoredKeys).
 */
export const isIdOf = (messageId: string): ((id: string) => boolean) => {
  const named = SERIALIZED_MESSAGE_ID.exec(messageId);
  const otherForm = named && { 'c.us': 'lid', lid: 'c.us' }[named[3]];
  return id => {
    if (id === messageId) return true;
    const own = otherForm ? SERIALIZED_MESSAGE_ID.exec(id) : null;
    return own !== null && own[1] === named?.[1] && own[3] === otherForm && own[4] === named[4];
  };
};

const byExactId =
  (messageId: string) =>
  (m: ChatMessageView): boolean =>
    m.id === messageId || m.waMessageId === messageId;

/**
 * Does this row of a thread carry the given WhatsApp identity, under either of the two ids it can be keyed by? An event
 * names a message by the id it has now, so a row stored under the other form of that id is meant too.
 */
export const byMessageId = (messageId: string): ((m: ChatMessageView) => boolean) => {
  const isExact = byExactId(messageId);
  const isId = isIdOf(messageId);
  return m => isExact(m) || (m.waMessageId != null && isId(m.waMessageId));
};

/**
 * {@link byMessageId} for the thread of the chat `chatId`, which the message may not belong to: the copies of a message
 * sent to several people differ in nothing but the chat they name. The other form of the id counts in the chat the id
 * names, and any other thread has to hold the id itself.
 */
export const byMessageIdIn = (chatId: string, messageId: string): ((m: ChatMessageView) => boolean) =>
  SERIALIZED_MESSAGE_ID.exec(messageId)?.[2] === chatId ? byMessageId(messageId) : byExactId(messageId);

/**
 * The row of a thread an edit or a reaction of `messageId` changes. The gateway writes those to one row: where it holds
 * one under each form of the id, to the row under that very id. The two can be on different pages, so this is asked of
 * the whole thread and never of a page.
 */
export const byRowOf = (thread: ChatMessageView[], messageId: string): ((m: ChatMessageView) => boolean) =>
  thread.filter(byMessageId(messageId)).length > 1 ? byExactId(messageId) : byMessageId(messageId);

/**
 * Patch every row a WhatsApp identity names, leaving the array untouched when none match.
 *
 * Every match is patched, not just the first: a paged cache can hold the persisted row and its live
 * copy on different pages (see findRevokedIndex for why the two are keyed differently), and
 * patching only the one the merged view preferred would leave the other stale.
 */
export function patchMatchingMessage(
  list: ChatMessageView[],
  message: string | ((m: ChatMessageView) => boolean),
  patch: (message: ChatMessageView) => ChatMessageView,
): ChatMessageView[] {
  const isMatch = typeof message === 'string' ? byMessageId(message) : message;
  let changed = false;
  const next = list.map(m => {
    if (!isMatch(m)) return m;
    const patched = patch(m);
    if (patched !== m) changed = true;
    return patched;
  });
  return changed ? next : list;
}

/**
 * Locate the message a `message.revoked` event refers to. Returns -1 if it isn't cached.
 *
 * The event carries two candidate ids: `id`, and `revokedId` — the ORIGINAL deleted message, which
 * whatsapp-web.js resolves separately because its revoke event can carry an id of its own that never
 * matches a stored row. Baileys sets the two identically, and wwebjs leaves `revokedId` undefined
 * when the original isn't in its local store.
 *
 * Both candidates are tried rather than preferring `revokedId` (the `revokedId ?? id` shape the
 * backend uses to key its own UPDATE): matching either id is a superset that stays correct whichever
 * of the two the cached row was stored under, so it cannot regress the Baileys path. Each candidate
 * is checked against both the DB row id and `waMessageId` — a live WS message and its persisted copy
 * are keyed differently. `revokedId` is guarded because an undefined one would otherwise match a row
 * whose `waMessageId` is also undefined.
 */
export function findRevokedIndex(list: ChatMessageView[], event: { id: string; revokedId?: string }): number {
  const byId = byMessageId(event.id);
  const byRevokedId = event.revokedId !== undefined ? byMessageId(event.revokedId) : undefined;
  return list.findIndex(m => byId(m) || (byRevokedId?.(m) ?? false));
}

/**
 * Replace the displayed body of a cached WhatsApp message after a `message.edited` event. Both id
 * candidates are matched, for the reason given on findRevokedIndex. Returns the original array on
 * a miss, and when the event repeats the text the message already has: the gateway announces such an
 * event but stores no edited marker for it, so labelling it here would show what a reload does not.
 */
export function applyMessageEdit(
  list: ChatMessageView[],
  event: { messageId: string; body: string },
  isEdited = byRowOf(list, event.messageId),
): ChatMessageView[] {
  if (!event.messageId) return list;
  const idx = list.findIndex(isEdited);
  if (idx === -1 || list[idx].type === 'revoked' || list[idx].body === event.body) return list;
  const next = list.slice();
  next[idx] = { ...next[idx], body: event.body, metadata: { ...next[idx].metadata, edited: true } };
  return next;
}

/**
 * The ids a read of a chat should name on an engine that acknowledges messages one by one: the incoming messages
 * of the thread that no read has acknowledged yet, at most `max` of the newest, oldest first. An id the gateway
 * would refuse (whitespace, or longer than 128 characters) is left out, since one of them fails the whole read.
 */
export function unacknowledgedIncomingIds(
  thread: ChatMessageView[],
  acknowledged: ReadonlySet<string>,
  max: number,
): string[] {
  const ids: string[] = [];
  for (let i = thread.length - 1; i >= 0 && ids.length < max; i--) {
    const { direction, waMessageId } = thread[i];
    if (direction === 'incoming' && waMessageId && /^\S{1,128}$/.test(waMessageId) && !acknowledged.has(waMessageId)) {
      ids.push(waMessageId);
    }
  }
  return ids.reverse();
}
