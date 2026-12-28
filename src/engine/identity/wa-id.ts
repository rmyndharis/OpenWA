/**
 * Engine-neutral WhatsApp identity handling.
 *
 * WhatsApp addresses the same entity through several dialects:
 *   - `<phone>@c.us`           a user, addressed by phone (whatsapp-web.js dialect)
 *   - `<phone>@s.whatsapp.net`  the SAME user, in the raw protocol dialect (Baileys)
 *   - `<lid>@lid`               a user addressed by a privacy id (LID); the number is NOT a phone
 *   - `<id>@g.us`               a group
 *   - `status@broadcast`        the status/stories pseudo-JID
 *   - `<id>@newsletter`         a channel; `<id>@broadcast` a broadcast list
 *   - any of the above may carry a `:<device>` multi-device suffix
 *
 * The engine boundary is an anti-corruption layer: adapters reduce all of that to the NEUTRAL dialect
 * the application layer sees, so app code never has to know which engine produced an id. The neutral
 * dialect is intentionally small:
 *   - `<phone>@c.us`  a user known by phone        (the common case; @s.whatsapp.net folds into this)
 *   - `<id>@g.us`     a group
 *   - `<lid>@lid`     a user known ONLY by privacy id - phone genuinely unknown (a first-class state)
 *   - `status@broadcast` / `<id>@newsletter` / `<id>@broadcast`  special channels
 *   - never `@s.whatsapp.net`, never a `:device` suffix
 *
 * Resolution rule: prefer `@c.us` (resolve a lid to its phone when the mapping is known); fall back to
 * `@lid` only when it can't be resolved. An unresolved lid is NOT pretended to be a phone.
 */

export type WaIdKind = 'user' | 'group' | 'lid' | 'status' | 'newsletter' | 'broadcast' | 'unknown';

/**
 * Domain to kind. `c.us` and `s.whatsapp.net` are one entity in two dialects.
 *
 * `hosted` and `hosted.lid` are two more dialects of the same two entities, not entities of their
 * own: they are the Meta-hosted forms WhatsApp issues and Baileys decodes off the wire
 * (`WAJIDDomains.HOSTED` = 128, `HOSTED_LID` = 129). The user-part is the SAME account either way,
 * which the library states by folding them itself on every inbound message (`cleanMessage`:
 * `<n>@hosted` becomes `<n>@s.whatsapp.net`, `<lid>@hosted.lid` becomes `<lid>@lid`) and by treating
 * `isHostedPnUser` as `isPnUser` throughout its history handling.
 *
 * So they fold here too. A separate kind would split one person's history in two: rows arrive under
 * the plain dialect (Baileys already rewrote them) while a caller filtering by the hosted id we
 * published would match none of them.
 */
const DOMAIN_KINDS = new Map<string, WaIdKind>([
  ['c.us', 'user'],
  ['s.whatsapp.net', 'user'],
  ['lid', 'lid'],
  ['hosted', 'user'],
  ['hosted.lid', 'lid'],
  ['g.us', 'group'],
  ['newsletter', 'newsletter'],
  ['broadcast', 'broadcast'],
]);

export interface ParsedWaId {
  kind: WaIdKind;
  /**
   * The local part with the device suffix and domain stripped (phone digits, lid number, or group id), and of a phone
   * or privacy id the `.0` agent suffix too: WhatsApp Web reads `<n>.0@c.us` as the account `<n>`.
   */
  userPart: string;
  /** The multi-device suffix (`:N`), when present. */
  device?: string;
  /** The original JID, verbatim. */
  raw: string;
}

/**
 * The local part of a JID: domain and `:device` suffix stripped (`628:12@s.whatsapp.net` -> `628`), and of a phone or
 * privacy id the `.0` agent suffix too, as {@link parseWaId} reads it.
 */
export function userPart(jid: string): string {
  const local = jid.split('@')[0].split(':')[0];
  const at = jid.lastIndexOf('@');
  const kind = at === -1 ? undefined : DOMAIN_KINDS.get(jid.slice(at + 1).toLowerCase());
  return kind === 'user' || kind === 'lid' ? withoutAgent(local) : local;
}

/**
 * `local` without the `.0` agent suffix, written once or more, and with a character left in front of it: WhatsApp Web
 * reads `<n>.0` as the account `<n>`, and an id that repeats the suffix names no other. A loop, as a pattern for the
 * repeat would backtrack over every `.0` from every position of a long id.
 */
function withoutAgent(local: string): string {
  let end = local.length;
  while (end > 2 && local.startsWith('.0', end - 2)) end -= 2;
  return local.slice(0, end);
}

/** Classify any WhatsApp JID into its neutral kind + parts, without resolving anything. */
export function parseWaId(jid: string): ParsedWaId {
  const raw = jid;
  const lower = jid.trim().toLowerCase();
  if (lower === 'status@broadcast') {
    return { kind: 'status', userPart: 'status', raw };
  }
  const at = lower.lastIndexOf('@');
  if (at === -1) {
    return { kind: 'unknown', userPart: lower, raw };
  }
  const domain = lower.slice(at + 1);
  const [local, device] = lower.slice(0, at).split(':');
  if (lower.indexOf('@') !== at || !local) {
    return { kind: 'unknown', userPart: '', raw };
  }
  const kind: WaIdKind = DOMAIN_KINDS.get(domain) ?? 'unknown';
  // The `.0` names the account's agent, as `:<n>` names one of its devices; a group id has none.
  const user = kind === 'user' || kind === 'lid' ? withoutAgent(local) : local;
  return { kind, userPart: user, device, raw };
}

/**
 * The user-part of every id that names a person: a phone number or a lid, both digits-only. The
 * floor rules out `0`, `-1` and the empty string, none of which is a WhatsApp id.
 */
const NUMERIC_ID = /^\d{5,}$/;

/**
 * Whether `digits` can be a phone number written with its country code. No country code starts with 0, so digits
 * that do are a number written in national form, and WhatsApp Web builds an account id from 5 to 20 digits only,
 * none starting with 10: country code 1 has no area code starting with 0.
 * The whatsapp-web.js lookups and the LID lookup of either engine do not ask about digits outside that: WhatsApp Web
 * throws on them before it asks anything, and WhatsApp left a LID query for a number with a leading 0 unanswered. A
 * Baileys number check or send still asks, as WhatsApp can answer a number in national form under the linked
 * account's country code.
 */
export function canBePhoneNumber(digits: string): boolean {
  return /^(?!10)[1-9]\d{4,19}$/.test(digits);
}

/**
 * The digits of the number `value` names. Of an id, those of its user part without the `.0` agent suffix WhatsApp Web
 * reads as the account itself (`<n>.0@c.us` is `<n>`, not `<n>0`), and none for an id naming another agent, written
 * WhatsApp Web's way or Baileys', which is not the account (`<n>.1@c.us` and `<n>_1@c.us` are not `<n>1`); of a number
 * written without a server, every digit.
 */
export function phoneDigits(value: string): string {
  const id = value.trim();
  if (!id.includes('@')) return id.replace(/\D/g, '');
  const user = userPart(id).replace(/\.0$/, '');
  return /[._]/.test(user) ? '' : user.replace(/\D/g, '');
}

/**
 * The chat a send addresses, as its row and every key derived from it are filed, and as the engine is handed it: a
 * group, a lid, a channel, a broadcast list or the status broadcast in the neutral lower case WhatsApp writes, a phone
 * id in lower case in its own dialect, and a hosted one, with or without its `:99`, as the account it is a device of.
 * Each loses whatever follows a `:`, as Baileys drops it when it sends, and a phone or privacy id its `.0` agent
 * suffix, which WhatsApp Web reads as the account itself, so the row names the chat the send went to; whatsapp-web.js
 * still refuses with a 400 a send whose account, group or channel WhatsApp Web refuses. Baileys reads a group or a
 * channel by its exact server, so it sent one written `@G.US` as a one-to-one message. An id of no known kind is only
 * trimmed and lower-cased, so it keeps its suffix.
 */
export function sendChatId(chatId: string): string {
  const id = chatId.trim().toLowerCase();
  const { kind, userPart: account } = parseWaId(id);
  if (kind === 'unknown') return id;
  if (kind !== 'user' || id.endsWith('@hosted')) return toNeutralJid(id);
  return `${account}@${id.slice(id.lastIndexOf('@') + 1)}`;
}

/**
 * The pattern WhatsApp Web's wid validator holds the part of an id before its last `@` to, by host, as its build
 * 2.3000.1057109637 ships them. It knows no other host, takes no host in upper case and no surrounding space, and
 * refuses an id by throwing inside the page.
 */
const WHATSAPP_WEB_WID_USERS = new Map<string, RegExp>([
  ['c.us', /^(?:0|(?!10)[1-9]\d{4,19}(?:\.0)?(?::\d{1,2})?)$/],
  ['s.whatsapp.net', /^(?:0|(?!10)[1-9]\d{4,19}(?:\.0)?(?::\d{1,2})?)$/],
  ['lid', /^[1-9]\d{0,14}(?:\.0)?(?::\d{1,2})?$/],
  ['g.us', /^(?:(?!10)[1-9]\d{4,19}-[1-9]\d{9}|[1-9]\d{0,19})$/],
  ['newsletter', /^[1-9]\d{0,19}$/],
  ['broadcast', /^(?:[1-9]\d{0,19}|status|location|chat)$/i],
  ['hosted', /^(?!10)[1-9]\d{4,19}:99$/],
  ['hosted.lid', /^[1-9]\d{0,14}:99$/],
  ['bot', /^[1-9]\d{0,19}(?::0)?$/],
  ['call', /^[0-9a-f]{18,32}$/i],
  ['msgr', /^[1-9]\d{0,19}(?::[1-9]\d{0,2})?$/],
]);

/** Whether WhatsApp Web builds a wid from `id` exactly as written, rather than throwing on it. */
export function whatsappWebBuildsWid(id: string): boolean {
  const at = id.lastIndexOf('@');
  const user = WHATSAPP_WEB_WID_USERS.get(id.slice(at + 1));
  return at > 0 && user !== undefined && user.test(id.slice(0, at));
}

/**
 * Whether `id` has the form of a group id: the group server, and before it what WhatsApp Web builds a group from,
 * `<digits>` or the older `<phone>-<timestamp>`, in any case and with space around it. WhatsApp left a group query for
 * any other id unanswered where it was tried (`0@g.us`, `abc@g.us`), and Baileys sends one to whatever id it is handed.
 */
export function isGroupId(id: string): boolean {
  return chatKind(id) === 'group' && whatsappWebBuildsWid(toNeutralJid(id));
}

/**
 * Whether a string names an individual in a qualified dialect: `<phone>@c.us` (and its raw-protocol
 * twin `@s.whatsapp.net`), `<lid>@lid`, or the Meta-hosted dialect of either. A `:<device>` suffix is fine — {@link parseWaId} strips it.
 *
 * **The domain alone is not enough.** `parseWaId` classifies anything ending in `@c.us` as a user, so
 * a check that stops at the kind accepts `NOT A USER@c.us` and `@c.us`. Those still reach WhatsApp
 * Web's page-side `createWid`, which throws an error the minified bundle reports without a name, and
 * the caller gets the undiagnosable 500 this check exists to prevent — reproduced against a live
 * session. The user-part has to look like a WhatsApp id too (#1220, and #1068 before it).
 */
export function isIndividualWid(value: string): boolean {
  const { kind, userPart } = parseWaId(value.trim());
  // A phone id also has to be a number WhatsApp Web builds an id from; a privacy id is no phone number.
  if (kind === 'user') return canBePhoneNumber(userPart);
  return kind === 'lid' && NUMERIC_ID.test(userPart);
}

/**
 * Whether a string can address an individual participant of a group: an individual WID, or a bare
 * phone number accepted for convenience and qualified by {@link toParticipantWid}. A group id is
 * rejected — a group cannot be a member of a group — as is anything else.
 */
export function isAddressableParticipant(value: string): boolean {
  const trimmed = value.trim();
  return isIndividualWid(trimmed) || canBePhoneNumber(trimmed);
}

/**
 * Qualify a bare number to the neutral `@c.us` dialect, and reduce an individual id to its neutral
 * form (`<phone>@c.us` or `<lid>@lid`: lowercased, `:device` suffix dropped, the `s.whatsapp.net`
 * and hosted dialects folded). {@link isIndividualWid} accepts every one of those variants, so the id
 * handed to the engine has to be the one a group's participant list is keyed by, or a real member is
 * reported as not a member. A lid is not resolved: it stays a lid. Anything else passes through verbatim.
 *
 * Deliberately keyed on the bare-number shape rather than on the absence of `@`: the old rule
 * (`p.includes('@') ? p : p + '@c.us'`) minted an id out of ANY un-domained string, so `abc` became
 * `abc@c.us` — a well-formed id naming nobody.
 */
export function toParticipantWid(value: string): string {
  const trimmed = value.trim();
  if (NUMERIC_ID.test(trimmed)) return `${trimmed}@c.us`;
  return isIndividualWid(trimmed) ? toNeutralJid(trimmed) : trimmed;
}

/**
 * Reduce any WhatsApp JID to the neutral dialect (see the module contract above). `resolvePhone` maps a
 * lid to its phone user-part when the engine knows the mapping; an unresolvable lid is kept as
 * `<lid>@lid`. Idempotent on an already-neutral id. An unrecognized format is passed through unchanged.
 */
export function toNeutralJid(jid: string, resolvePhone?: (jid: string) => string | null): string {
  if (!jid) {
    return jid;
  }
  const parsed = parseWaId(jid);
  switch (parsed.kind) {
    case 'user':
      return `${parsed.userPart}@c.us`;
    case 'group':
      return `${parsed.userPart}@g.us`;
    case 'lid': {
      const phone = resolvePhone?.(jid);
      return phone ? `${phone}@c.us` : `${parsed.userPart}@lid`;
    }
    case 'status':
      return 'status@broadcast';
    case 'newsletter':
      return `${parsed.userPart}@newsletter`;
    case 'broadcast':
      return `${parsed.userPart}@broadcast`;
    default:
      return jid;
  }
}

/**
 * True for a channel/newsletter JID (`<id>@newsletter`). whatsapp-web.js resolves these to a `Channel`,
 * which — unlike a `Chat` — has no per-chat presence (`sendStateTyping`/`sendStateRecording`/`clearState`),
 * `markUnread`, `delete`, or `getLabels`. The wwebjs adapter uses this to skip those Chat-only operations
 * instead of letting `getChatById` hand back a `Channel` that throws `TypeError`. Broadcast lists and
 * `status@broadcast` resolve to a real `Chat` and are intentionally NOT matched here.
 */
export function isChannelJid(jid: string): boolean {
  return parseWaId(jid).kind === 'newsletter';
}

/** User-facing chat kind. The engine-neutral, consumer-visible vocabulary (never raw WaIdKind). */
export type ChatKind = 'individual' | 'group' | 'channel' | 'status' | 'broadcast' | 'unknown';

/**
 * Map any WhatsApp JID to its user-facing chat kind. `lid` folds into `individual` (a lid is a
 * privacy dialect of a user); `newsletter` surfaces as `channel`. Pure wrapper over {@link parseWaId}.
 */
export function chatKind(jid: string): ChatKind {
  switch (parseWaId(jid).kind) {
    case 'user':
    case 'lid':
      return 'individual';
    case 'group':
      return 'group';
    case 'newsletter':
      return 'channel';
    case 'status':
      return 'status';
    case 'broadcast':
      return 'broadcast';
    default:
      return 'unknown';
  }
}

/**
 * A full whatsapp-web.js message id: `<fromMe>_<chat>_<id>`, plus one more segment on some messages (the sender
 * of a group message, or `out` on an own 1:1 message). Captures the direction, the chat and what follows it.
 */
export const SERIALIZED_MESSAGE_ID = /^(true|false)_([^_@]+@[^_@]+)_([^_]+(?:_[^_]+)?)$/;

/**
 * A whatsapp-web.js message id with its chat written as `chat`, for the one case where the same message goes
 * by two ids: a person's chat named by phone number in one and by lid in the other. Anything else comes back
 * unchanged: an id that is not a full serialized one, an id that names a group, a channel or a broadcast, and
 * any id when `chat` does not name a person, names one of the same kind or would not leave a serialized id behind.
 */
export function messageIdInChat(messageId: string, chat: string): string {
  const parts = SERIALIZED_MESSAGE_ID.exec(messageId);
  const person = chat.trim();
  if (!parts || !isIndividualWid(parts[2]) || !isIndividualWid(person)) {
    return messageId;
  }
  // Two lids, or two phone numbers, are two people.
  if (parseWaId(parts[2]).kind === parseWaId(person).kind) return messageId;
  const renamed = `${parts[1]}_${person}_${parts[3]}`;
  return SERIALIZED_MESSAGE_ID.test(renamed) ? renamed : messageId;
}

/**
 * The chat a whatsapp-web.js message was in before WhatsApp moved it from the phone number to the lid: the number its
 * end still names while its id names the lid, so its row can be under the id with that number. Undefined where both
 * name one chat, or not one person's.
 */
export function earlierChatOf(messageId: string, from?: string, to?: string): string | undefined {
  const end = toNeutralJid((messageId.startsWith('true_') ? to : from) ?? '');
  return messageIdInChat(messageId, end) === messageId ? undefined : end;
}

/**
 * A message id less the person's chat it names, which both ids of one message share (see {@link messageIdInChat}). It
 * groups ids and proves nothing: the copies of a broadcast list share it too, each in the chat of its recipient. Any
 * other id is its own.
 */
export function messageIdWithoutChat(messageId: string): string {
  const parts = SERIALIZED_MESSAGE_ID.exec(messageId);
  return parts && isIndividualWid(parts[2]) ? `${parts[1]}__${parts[3]}` : messageId;
}

/** An id that names a person exactly as an engine writes it: digits, an optional device, a person's domain. */
const PERSON_WID = /^\d{5,}(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid|hosted|hosted\.lid)$/;

/** The author a group's whatsapp-web.js message id names in its fourth part, when that part names a person. */
export function authorOfMessageId(messageId: string): string | undefined {
  const parts = SERIALIZED_MESSAGE_ID.exec(messageId);
  const fourth = parts?.[3].split('_')[1];
  return parts && fourth && chatKind(parts[2]) === 'group' && PERSON_WID.test(fourth) ? fourth : undefined;
}

/**
 * A group's whatsapp-web.js message id with its author written as `author`: the same message goes by two ids
 * when one names its author by phone number and the other by lid. Anything else comes back unchanged: an id
 * of a chat that is not a group, an id with no author part, an id that is not a full serialized one, and any
 * id when `author` is not a person's id as an engine writes it.
 */
export function messageIdByAuthor(messageId: string, author: string): string {
  const parts = SERIALIZED_MESSAGE_ID.exec(messageId);
  if (!parts || !authorOfMessageId(messageId) || !PERSON_WID.test(author)) {
    return messageId;
  }
  return `${parts[1]}_${parts[2]}_${parts[3].split('_')[0]}_${author}`;
}

/**
 * The whatsapp-web.js id of the message that `key` names, one sent by the same sender in the same chat as `messageId`.
 * A key a phone wrote can name a person by phone number where the message's own id has the lid, so only the id part is
 * read from it. A key comes back unchanged when it or `messageId` is not a full serialized id.
 */
export function messageIdBeside(messageId: string, key: string): string {
  const own = SERIALIZED_MESSAGE_ID.exec(messageId);
  const named = SERIALIZED_MESSAGE_ID.exec(key);
  if (!own || !named) return key;
  return [own[1], own[2], named[3].split('_')[0], ...own[3].split('_').slice(1)].join('_');
}

const chatsOfPages = new WeakMap<object, string>();

/**
 * Keep the id the engine itself knows a chat by, for the history page read from it. A caller can ask for a
 * person's chat by phone number while the engine holds it under the lid, and the entries of the page do not
 * always say so: a page of deleted messages names the chat as each delete notice did. Held weakly, so it goes
 * with the page.
 */
export function rememberChatOfPage(page: object, chat: string): void {
  chatsOfPages.set(page, chat);
}

/** The id kept by {@link rememberChatOfPage} for a history page, if the engine gave one. */
export function chatOfPage(page: object): string | undefined {
  return chatsOfPages.get(page);
}
