import { MessageDirection, type MessageEngineRef } from '../message/entities/message.entity';
import {
  SERIALIZED_MESSAGE_ID,
  isChannelJid,
  messageIdInChat,
  parseWaId,
  toNeutralJid,
} from '../../engine/identity/wa-id';
import { type ContactDirectory, resolveJidCandidates } from '../../engine/identity/jid-candidates';

/** What a stored row says about whose message it is and where it lives. */
export interface StoredMessageRef {
  chatId: string;
  direction: MessageDirection;
  author?: string | null;
  /** What the engine reported, on a row a message hook filed under another chat, direction or author. */
  engineRef?: MessageEngineRef | null;
}

/**
 * Every ref a change is judged by, foreign only when each says so: the row's own columns, or the engine's ref of a row
 * a hook moved, never what the hook filed it under, and both on the row of an API send delivered to another chat than
 * the one its caller addressed.
 */
const judgedRefs = (row: StoredMessageRef): StoredMessageRef[] =>
  row.engineRef ? (row.engineRef.addressed ? [row.engineRef, row] : [row.engineRef]) : [row];

/** What an inbound edit, revoke or reaction says about who made it and where. */
export interface MutationSource {
  kind: 'edit' | 'revoke' | 'reaction';
  chatId: string;
  /** Whether the account itself made the change, from its phone; undefined when the engine does not say. */
  fromMe?: boolean;
  /** For a group edit, the participant who wrote the message being edited; for a group revoke, who sent it. */
  author?: string;
  /** For a group revoke a member sent, whether the group's roster shows them an admin; undefined when unknown. */
  admin?: boolean;
  /**
   * For a delete or edit through the API, the chat its caller named when `chatId` is the one the engine reported:
   * the engine found the message there too, so a row stored under either chat may take the change. So may one stored
   * before WhatsApp moved the chat to the lid, for a live change whose message still names the number at its end.
   */
  callerChatId?: string;
  /**
   * For a message delivered again, how a message hook filed it when it filed it elsewhere: a row stored before engine
   * refs were kept says only where a hook filed it, so it may take the change as that too.
   */
  filedAs?: Pick<MutationSource, 'chatId' | 'fromMe' | 'author'>;
}

/**
 * What two spellings of one phone number share: its digits, without a '+', spaces or dashes, and without
 * the mobile marker digit that a Brazilian (`55` + area + `9`), Mexican (`521`) or Argentine (`549`) number
 * is written with in one spelling and without in the other. A send is stored under the number WhatsApp
 * resolved, but a row written by an earlier release keeps the chat id as its caller wrote it, so the stored
 * form and the one the engine reports can still differ in either direction.
 */
export function phoneKey(local: string): string {
  return local
    .replace(/\D/g, '')
    .replace(/^55(\d{2})9(\d{8})$/, '55$1$2')
    .replace(/^521(\d{10})$/, '52$1')
    .replace(/^549(\d+)$/, '54$1');
}

/**
 * Every spelling of a phone number that {@link phoneKey} folds into one: its digits as written, and its other
 * spelling where it is a Brazilian, Mexican or Argentine number, with the mobile marker digit or without it.
 * A number none of the three rules covers is only itself, and what holds no digit is no number at all.
 */
export function phoneSpellings(local: string): string[] {
  const digits = local.replace(/\D/g, '');
  const key = phoneKey(digits);
  const marked = key
    .replace(/^55(\d{2})(\d{8})$/, (_match, area: string, line: string) => `55${area}9${line}`)
    .replace(/^52(\d{10})$/, '521$1')
    .replace(/^54(\d+)$/, '549$1');
  // A spelling has to fold back into the same number: taking the marker off twice would name another one.
  return [...new Set([digits, key, marked])].filter(spelling => spelling !== '' && phoneKey(spelling) === key);
}

/**
 * Every id a writer may store for the entity `jid` names, as {@link provablyDifferent} takes it: a phone in each user
 * dialect and each spelling {@link phoneKey} folds into it, with the lids reported for it, and a lid in both lid
 * dialects with the phone reported for it (other lids of that phone are other people). A group or any other id is
 * itself and its neutral form.
 */
export async function storedSpellings(jid: string, directory?: ContactDirectory): Promise<string[]> {
  const lid = parseWaId(jid).kind === 'lid';
  const ids = new Set([jid, ...(await resolveJidCandidates(jid, directory))]);
  for (const id of [...ids]) {
    const parsed = parseWaId(id);
    if (parsed.kind !== 'user') continue;
    for (const spelling of phoneSpellings(parsed.userPart)) {
      for (const other of await resolveJidCandidates(`${spelling}@c.us`, lid ? undefined : directory)) ids.add(other);
    }
  }
  for (const id of [...ids]) {
    const parsed = parseWaId(id);
    if (parsed.kind === 'user') ids.add(`${parsed.userPart}@hosted`);
    if (parsed.kind === 'lid') ids.add(`${parsed.userPart}@hosted.lid`);
  }
  return [...ids];
}

/**
 * The ids a message a change names can be stored under, its own first. A whatsapp-web.js id names the chat, and when
 * WhatsApp moved a person's chat from the phone number to the lid, WhatsApp Web renamed it in the ids of the messages
 * too, while a row keeps the one it was stored under: the id is also taken in the chats the change names, or under the
 * number on file for the lid when they name none. A change that names a number has the message's own, and the one on
 * file can be another contact's, whose copy of a list message has the same key. An id that names no person's chat is
 * the only one, with nothing looked up.
 */
export async function storedMessageIds(
  waMessageId: string,
  source?: MutationSource,
  resolveLid?: (jid: string) => Promise<string | null>,
): Promise<string[]> {
  if (!source) return [waMessageId];
  const chat = SERIALIZED_MESSAGE_ID.exec(waMessageId)?.[2];
  const chats = [source.chatId, source.callerChatId].map(id => toNeutralJid(id ?? ''));
  if (chat?.endsWith('@lid') && !chats.some(id => id.endsWith('@c.us'))) {
    const phone = await resolveLid?.(chat);
    if (phone) chats.push(`${phone}@c.us`);
  }
  return [...new Set([waMessageId, ...chats.map(id => messageIdInChat(waMessageId, id))])];
}

/**
 * The entity an id names, whatever its dialect: a phone (`@c.us`, `@s.whatsapp.net`, hosted, a `:device`
 * form or a bare number, which is how the send routes may have stored it), a lid, a group or a list.
 * Null for an id this cannot place, which proves nothing.
 */
function entityOf(jid: string): { kind: string; id: string } | null {
  const parsed = parseWaId(jid);
  if (parsed.kind === 'user') return { kind: 'user', id: phoneKey(parsed.userPart) };
  if (parsed.kind !== 'unknown') return { kind: parsed.kind, id: parsed.userPart };
  return !jid.includes('@') && /^\+?\d[\d -]*$/.test(jid.trim()) ? { kind: 'user', id: phoneKey(jid) } : null;
}

const isPerson = (kind: string): boolean => kind === 'user' || kind === 'lid';

/**
 * A message the account sent to a broadcast list, or posted as a status, is filed under the list or the
 * status chat, while each recipient or viewer reacts from their own one-to-one chat: no chat can ever
 * match it. The engine adapters exempt exactly this case for a reaction, and so does the guard.
 */
function isOwnBroadcast(row: StoredMessageRef): boolean {
  const kind = entityOf(row.chatId)?.kind;
  return row.direction === MessageDirection.OUTGOING && (kind === 'broadcast' || kind === 'status');
}

/**
 * A message received through a contact's broadcast list was filed under the list id by earlier versions
 * (its row says `<id>@broadcast`, incoming), though the dashboard and the engines show it in the one-to-one
 * chat with its sender. A change to it names the sender's chat, which is the chat of that message as well,
 * for as long as the row keeps the list id.
 */
function receivedThroughList(
  row: StoredMessageRef,
  chatId: string,
  resolveLid?: (jid: string) => string | null,
): boolean {
  return (
    row.direction === MessageDirection.INCOMING &&
    entityOf(row.chatId)?.kind === 'broadcast' &&
    !provablyDifferent(row.author, chatId, resolveLid)
  );
}

/**
 * Whether two ids provably name different chats or people, compared by the entity they name rather than
 * by dialect or spelling. A LID and phone match only through a reported directory pairing.
 */
export function provablyDifferent(
  a?: string | null,
  b?: string | null,
  resolveLid?: (jid: string) => string | null,
): boolean {
  if (!a || !b || a === b) return false;
  const left = entityOf(a);
  const right = entityOf(b);
  if (!left || !right) return false;
  if (left.kind === right.kind) return left.id !== right.id;
  if (!isPerson(left.kind) || !isPerson(right.kind)) return true;
  const lid = left.kind === 'lid' ? a : b;
  const phone = left.kind === 'user' ? left.id : right.id;
  const mapped = resolveLid?.(lid);
  return !mapped || phoneKey(mapped) !== phone;
}

/**
 * Whether two ids differ only as a lid and a phone number with no reported pairing do: {@link provablyDifferent} keeps
 * them apart, though they may name one contact.
 */
export async function unpaired(
  a?: string | null,
  b?: string | null,
  resolveLid?: (jid: string) => Promise<string | null>,
): Promise<boolean> {
  const lid = [a, b].find(jid => jid && entityOf(jid)?.kind === 'lid');
  const phone = [a, b].find(jid => jid && entityOf(jid)?.kind === 'user');
  return Boolean(lid && phone && !(await resolveLid?.(lid)));
}

/**
 * Why a change must not touch the stored row it names, or null when it may.
 *
 * Baileys applies no validation to an edit, a revoke or a reaction: it hands over whatever a participant
 * sent, naming any message id the sender knows. The engine adapter checks it against its own message
 * store, which holds the newest few thousand messages and never a history-synced one, so for an older
 * message only this row can tell. WhatsApp clients ignore a change made by somebody other than the
 * author, so applying it would make the gateway's record say what no client shows.
 *
 *  - `chat`: a message id belongs to one chat. A reaction to a message the account sent to a broadcast
 *    list or posted as a status is the exception: its recipients react from their own chats. So is any
 *    change to a received list message that an earlier version filed under the list, from its sender's chat.
 *  - `direction`: an edit, and a revoke in a one-to-one chat, come from the author only, so a change
 *    made by the counterparty cannot name a message the account sent, nor the reverse. Group revokes are
 *    exempt, since an admin may delete anyone's message, and so is any change of a channel post: every admin of the
 *    channel may make it, and WhatsApp's server alone delivers it.
 *  - `author`: a group edit comes from the participant who wrote the message, and so does a group revoke
 *    by a member the group's roster shows is no admin: it cannot name a message the account sent, nor one
 *    another member wrote. A lid and a phone number with no reported pairing prove nothing here.
 *
 * A row a message hook filed under another chat, direction or author is judged by its `engineRef`, so the hook
 * neither keeps a change from reaching it nor lets one naming the chat it chose through. The row of an API send
 * delivered to another chat than its caller addressed (`engineRef.addressed`) is judged by both: its columns are the
 * caller's. A change that names a `callerChatId` is foreign only when that chat proves it so as well, and on a row
 * without an `engineRef` the same holds for a `filedAs`.
 */
export function mutationTargetsForeignRow(
  row: StoredMessageRef,
  source: MutationSource,
  resolveLid?: (jid: string) => string | null,
): 'chat' | 'direction' | 'author' | null {
  const named = source.callerChatId ? [source, { ...source, chatId: source.callerChatId }] : [source];
  if (!row.engineRef && source.filedAs) named.push({ ...source, ...source.filedAs });
  const reasons = judgedRefs(row).flatMap(ref => named.map(change => foreignReason(ref, change, resolveLid)));
  return reasons.includes(null) ? null : reasons[0];
}

function foreignReason(
  row: StoredMessageRef,
  source: MutationSource,
  resolveLid?: (jid: string) => string | null,
): 'chat' | 'direction' | 'author' | null {
  const listed =
    (source.kind === 'reaction' && isOwnBroadcast(row)) || receivedThroughList(row, source.chatId, resolveLid);
  if (!listed && provablyDifferent(row.chatId, source.chatId, resolveLid)) return 'chat';
  const group = source.chatId.endsWith('@g.us') || row.chatId.endsWith('@g.us');
  const authorOnly = !isChannelJid(row.chatId) && (source.kind === 'edit' || (source.kind === 'revoke' && !group));
  if (authorOnly && source.fromMe !== undefined) {
    const expected = source.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING;
    if (row.direction && row.direction !== expected) return 'direction';
  }
  if (
    source.kind === 'edit' &&
    group &&
    source.fromMe === false &&
    provablyDifferent(row.author, source.author, resolveLid)
  ) {
    return 'author';
  }
  if (
    source.kind === 'revoke' &&
    group &&
    source.fromMe === false &&
    source.admin === false &&
    (row.direction === MessageDirection.OUTGOING || differentWhenPaired(row.author, source.author, resolveLid))
  ) {
    return 'author';
  }
  return null;
}

/** Resolve only cross-dialect comparisons through reported directory data; distinct LIDs stay distinct. */
export async function mutationTargetsForeignRowPersisted(
  row: StoredMessageRef,
  source: MutationSource,
  resolveLid?: (jid: string) => Promise<string | null>,
): Promise<'chat' | 'direction' | 'author' | null> {
  if (!resolveLid) return mutationTargetsForeignRow(row, source);
  const phones = new Map<string, string | null>();
  await Promise.all(
    [
      ...new Set([
        ...judgedRefs(row).flatMap(ref => [ref.chatId, ref.author]),
        source.chatId,
        source.callerChatId,
        source.author,
        source.filedAs?.chatId,
        source.filedAs?.author,
      ]),
    ].map(async jid => {
      if (jid && parseWaId(jid).kind === 'lid') phones.set(jid, await resolveLid(jid).catch(() => null));
    }),
  );
  return mutationTargetsForeignRow(row, source, jid => phones.get(jid) ?? null);
}

/**
 * Whether a delivery or read receipt naming `chatId` provably belongs to another message than the stored row it
 * names: the row is of another chat, or of a message the account received, which takes no receipt. Baileys relays a
 * peer's receipt under the peer's own chat with every id the stanza lists, and checks none of them against that chat,
 * so a receipt from one chat could otherwise move another chat's message.
 *
 * A receipt for a message the account sent to a broadcast list comes from each recipient's own chat, so it is not
 * foreign. A lid and a phone with no reported pairing prove nothing either. A receipt only ever moves delivery state
 * forward, and refusing it would leave the account's messages to a lid-addressed contact at sent. A row a message
 * hook moved is judged by its `engineRef`, and the row of an API send delivered to another chat by that and its own
 * columns.
 */
export function receiptTargetsForeignRow(
  row: StoredMessageRef,
  chatId: string,
  resolveLid?: (jid: string) => string | null,
): boolean {
  return judgedRefs(row).every(
    ref =>
      ref.direction === MessageDirection.INCOMING ||
      (!isOwnBroadcast(ref) && differentWhenPaired(ref.chatId, chatId, resolveLid)),
  );
}

/** {@link provablyDifferent}, except that a lid and a phone number with no reported pairing prove nothing. */
function differentWhenPaired(
  a?: string | null,
  b?: string | null,
  resolveLid?: (jid: string) => string | null,
): boolean {
  const left = a ? entityOf(a) : null;
  const right = b ? entityOf(b) : null;
  if (left && right && left.kind !== right.kind && isPerson(left.kind) && isPerson(right.kind)) {
    if (!resolveLid?.(left.kind === 'lid' ? a! : b!)) return false;
  }
  return provablyDifferent(a, b, resolveLid);
}

/** {@link receiptTargetsForeignRow} with the lids it compares resolved through reported directory data. */
export async function receiptTargetsForeignRowPersisted(
  row: StoredMessageRef,
  chatId: string,
  resolveLid?: (jid: string) => Promise<string | null>,
): Promise<boolean> {
  if (!resolveLid) return receiptTargetsForeignRow(row, chatId);
  const phones = new Map<string, string | null>();
  await Promise.all(
    [...new Set([...judgedRefs(row).flatMap(ref => [ref.chatId, ref.author]), chatId])].map(async jid => {
      if (jid && parseWaId(jid).kind === 'lid') phones.set(jid, await resolveLid(jid).catch(() => null));
    }),
  );
  return receiptTargetsForeignRow(row, chatId, jid => phones.get(jid) ?? null);
}
