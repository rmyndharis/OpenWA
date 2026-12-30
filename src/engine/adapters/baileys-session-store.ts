import type { Chat, Contact as BaileysContact, proto, WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import { ChatSummary, ChatUpdateEvent, Contact, MessageType } from '../interfaces/whatsapp-engine.interface';
import { chatKind, parseWaId, toNeutralJid as canonicalizeWaId, userPart } from '../identity/wa-id';
import type { LidMappingStore } from '../identity/lid-mapping-store.service';
import {
  mergeTwinStates,
  type ChatStateField,
  type ChatStateStore,
  type ChatStateValue,
  type UnreadCount,
} from './baileys-chat-state-store.service';
import { resolveNonNegativeIntEnv } from '../../config/configuration';
import { baileysChatJid, baileysMessageText, droppedMessageTime, syncActionOf } from './baileys-message-mapper';
import { toUnixSeconds, type BaileysTimestamp } from './baileys-history';
import type { StoredChatPreview } from './baileys-stored-chat-previews.service';

/** A message of a chat that shows something, by the time it was stamped. */
interface ShownMessage {
  id: string;
  timestamp: number;
}

interface LastMessage {
  key: WAMessageKey;
  timestamp: number;
  text: string;
  /**
   * The messages that show something among the stored rows this entry stands for, under any spelling of the chat, and
   * the one heard live under a spelling only the mapping table pairs with it. The entry is the newest stored row, which
   * can be one that shows nothing ({@link BaileysSessionStore.withUnshown}) or a send a deletion named, above an older
   * message of the other spelling that it did not. An entry carries them, so that a cap that evicts it takes them too.
   */
  beneath?: ShownMessage[];
  type?: MessageType;
  /** The session dropped this message (STORE_EPHEMERAL_MESSAGES=false): no text of it is kept, an edit's included. */
  withheld?: true;
  /** Where the message stands in the order this session observed them, which settles a tie in `timestamp`. */
  order: number;
}

/** A message the session holds of a chat, as a deletion of the chat is weighed against it. */
interface HeldMessage {
  id?: string | null;
  timestamp: number;
  /** No text and no media, in a type the gateway cannot read: see {@link BaileysSessionStore.withUnshown}. */
  unshown: boolean;
}

// Default per-map entry cap, matching the other per-session bounds (LID_MAPPING_CACHE_MAX,
// BAILEYS_MESSAGE_STORE_LIMIT, the session lidPhoneCache — all 5000). Every read below has a defined
// miss path, so an eviction only costs a re-resolution/re-read, never data loss.
export const SESSION_STORE_MAP_CAP_DEFAULT = 5000;

/**
 * How long the session waits for the replay of its own mark-read write after the write returned: longer than the 30 s
 * after which Baileys' event buffer delivers whatever it holds (BUFFER_TIMEOUT_MS in Utils/event-buffer.js), so a replay
 * the buffer held has arrived by then. A note nothing consumed lapses with it.
 */
const READ_ECHO_WINDOW_MS = 35_000;

/**
 * How far after the start of a write the stamp of its echo can be. The library stamps the patch when `chatModify` is
 * called, in the tick the write is noted in, with this machine's clock, and the echo carries that stamp however late it
 * comes (behind another patch of its collection, or a slow link, or a resync that fetches a patch the server applied
 * and never acknowledged).
 */
const OWN_ECHO_STAMP_MS = 1_000;

/**
 * What the gateway writes of a chat: the field of the chat update its mute, archive, pin or read mark sets, or its
 * clear, star, delete-for-me or deletion, which set none.
 */
export type OwnChatWriteField =
  'muteEndTime' | 'archived' | 'pinned' | 'unreadCount' | 'clear' | 'star' | 'deleteForMe' | 'deletion';

const ownWriteKey = (field: string, jid: string): string => `${field}:${jid}`;

/** How many of the latest writes of one field of one chat keep their start time. */
const OWN_WRITES_KEPT = 8;

/**
 * A first-sync update as the account's state: without its condition, a function the chat record must not keep, and a
 * timed mute that has run out read as no mute, which holds no row (see persistChatState).
 */
function asFirstSyncState(update: Partial<Chat>, muted: boolean): Partial<Chat> {
  const plain: Partial<Chat> & { conditional?: unknown } = { ...update };
  delete plain.conditional;
  if (Object.hasOwn(plain, 'muteEndTime') && !muted) plain.muteEndTime = null;
  return plain;
}

/**
 * Whether a chat update is the pair Baileys writes for a message when the account unarchives on a new message
 * (`archived` and `readOnly`, both false) and nothing else but the id. An app-state archive carries no `readOnly`.
 */
function unarchivesOnly(update: Partial<Chat>): boolean {
  return (
    update.archived === false &&
    update.readOnly === false &&
    Object.keys(update).every(key => key === 'id' || key === 'conditional' || key === 'archived' || key === 'readOnly')
  );
}

/**
 * The newest message a stored chat row stands for that shows something: the row itself, or the one it carries when the
 * row is of a message that shows nothing (no text, in a type the gateway cannot read).
 */
function shownOf(row: StoredChatPreview): ShownMessage | undefined {
  if (row.shown) return row.shown;
  return row.type === 'unknown' && !row.body ? undefined : { id: row.id, timestamp: row.timestamp };
}

/**
 * Insertion-ordered Map with an LRU cap, the same discipline as LidMappingStoreService: a read or
 * write re-inserts the key at the most-recent end, and a set evicts the least-recently-used entry
 * while over `max`. `max = 0` means unbounded.
 *
 * `pinned` marks entries eviction may never take. It exists for the contacts map, where two
 * populations share one structure: the account's own address book, which the operator curated and
 * which the API reports, and a much larger stream of peers seen once in a group or a broadcast.
 * Without it the second evicts the first.
 *
 * The cap then governs the UNPINNED population alone, which is the one that grows from peer traffic.
 * Counting the whole map instead would make a full address book evict each new peer in the same call
 * that inserted it, so peers would stop being cached at all once the saved set reached the cap. The
 * pinned side is bounded by the account's own contact list rather than by this number.
 */
class LruMap<K, V> {
  private readonly map = new Map<K, V>();

  /**
   * Unpinned keys in LRU order (oldest first), allocated only when `pinned` is configured so
   * eviction picks the least-recently-used unpinned entry in O(1) without scanning pinned head entries.
   */
  private readonly evictable?: Set<K>;

  /** Entries the predicate does not protect. The cap is measured against exactly these. */
  private unpinned = 0;

  constructor(
    private readonly max: number,
    private readonly pinned?: (value: V) => boolean,
    private readonly evicted?: (key: K, value: V) => void,
  ) {
    if (pinned) {
      this.evictable = new Set<K>();
    }
  }

  private isPinned(value: V): boolean {
    return this.pinned ? this.pinned(value) : false;
  }

  /** Remove a key while keeping {@link unpinned} honest. No-op for a key that is not held. */
  private drop(key: K): void {
    if (!this.map.has(key)) {
      return;
    }
    if (this.evictable) {
      if (this.evictable.delete(key)) {
        this.unpinned--;
      }
    } else if (!this.isPinned(this.map.get(key) as V)) {
      this.unpinned--;
    }
    this.map.delete(key);
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get size(): number {
    return this.map.size;
  }

  delete(key: K): void {
    this.drop(key);
  }

  clear(): void {
    this.map.clear();
    this.evictable?.clear();
    this.unpinned = 0;
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) {
      return undefined;
    }
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    if (this.evictable?.delete(key)) {
      this.evictable.add(key);
    }
    return value;
  }

  set(key: K, value: V): void {
    this.drop(key);
    this.map.set(key, value);
    if (!this.isPinned(value)) {
      this.unpinned++;
      this.evictable?.add(key);
    }
    if (!this.max) {
      return;
    }
    while (this.unpinned > this.max) {
      const victim = this.oldestEvictable();
      if (victim === undefined) {
        break; // unreachable while unpinned > 0, and a safe stop if it ever is not
      }
      const value = this.map.get(victim) as V;
      this.drop(victim);
      this.evicted?.(victim, value);
    }
  }

  /**
   * The least-recently-used entry an eviction may take, or undefined when every entry is pinned.
   * Without a `pinned` predicate this is the map head; with one it is the head of {@link evictable}.
   */
  private oldestEvictable(): K | undefined {
    if (!this.evictable) {
      return this.map.keys().next().value;
    }
    return this.evictable.values().next().value;
  }

  /**
   * LIVE iterator, not a snapshot. {@link get} re-inserts a hit to keep recency order, so a loop
   * whose body reads this map through any path is handed the same entry forever. Copy first
   * (`[...map.values()]`) whenever the body can reach back into the map.
   */
  values(): IterableIterator<V> {
    return this.map.values();
  }

  /** LIVE iterator with the same caveat as {@link values}. */
  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }
}

/**
 * How a chat deletion is dated: `at` (epoch ms) is the time a message must pass to be newer than it. A message stamped
 * with the whole second of `at` is told apart by the order it was observed in (see
 * {@link BaileysSessionStore.nextMessageOrder}), a later one being newer, which `ordered` allows: it does not once the
 * deletion came a second or more after the newest message it covered, as no message of that second is newer. `covered`
 * holds the ids of the messages the deletion named, which it covered whatever time their sender's clock stamped them.
 */
interface DeletionDating {
  at: number;
  /**
   * When the app state says the deletion was made (epoch ms), against which the actions of the chat are dated. None for a
   * deletion dated on arrival, and for one whose action carried no time: there is no time to tell an action against.
   */
  madeAt?: number;
  ordered: boolean;
  covered: ReadonlySet<string>;
}

const NO_MESSAGE_IDS: ReadonlySet<string> = new Set();

/**
 * A chat deletion this process saw, shared by every key the chat's state can sit under. `order` is the
 * observation order when it arrived.
 */
interface DeletionMark extends DeletionDating {
  order: number;
  /** The keys the mark is written under in the chat-state store. */
  stateKeys: string[];
  /**
   * The time this session stamped the newest message a deletion of the chat named, 0 when none: it dates its own sends
   * by its own clock, so that can be later than the phone's date of the deletion ({@link removeChats}). A deletion
   * applied again carries the time of the mark standing for the chat, which may be an earlier deletion's.
   */
  named: number;
  /** Set once a message newer than the deletion re-created the chat: nothing of it is deleted any more. */
  cleared: boolean;
  /**
   * Set with `cleared`: the date a message of the chat that is not newer than it is held against from then on, as the
   * floor of the chat's messages. It is the deletion's own date, but for one below the time of the message that
   * re-created the chat, which a second shared with the deletion, or a later send it named, would put at or under it.
   */
  floor?: number;
  /**
   * Set once a state an app-state action made after the deletion re-created the chat, which holds no message since: the
   * mark stands as the floor of its messages, and the updates of its state that follow apply.
   */
  recreated: boolean;
}

/** The time up to which a message belongs to the chat the mark deleted: its date, or the later send it named. */
const deletedTime = (mark: DeletionMark): number => Math.max(mark.at, mark.named);

/**
 * Whether a persisted row holds the floor of a chat a message re-created and nothing else: no deletion, no mute,
 * archive or pin. It proves no chat by itself, and a chat with a row of it alone lists nothing for the row. A default
 * that an update restated does not make it more: the unarchive every message brings lands on such a row.
 */
const holdsOnlyFloor = (row: ChatStateValue | undefined): boolean =>
  !!row && row.deletionFloor != null && row.deletedAt == null && !row.archived && !row.pinned && !row.muteEndTime;

/**
 * Whether a row's deletion is one a state an app-state action made since has re-created the chat from: the date in
 * both columns, which only that re-creation writes ({@link BaileysSessionStore.stillDeleted}). The state itself can
 * be reset later, and one written onto a deletion row the cache no longer held says nothing.
 */
const stateRecreation = (row: ChatStateValue | undefined): boolean =>
  !!row?.deletedAt && row.deletionFloor === row.deletedAt;

/** Whether a chat under this state key can be told under a second spelling, its phone or its lid. */
const canBeTwinned = (key: string): boolean => {
  const { kind } = parseWaId(key);
  return kind === 'user' || kind === 'lid';
};

/**
 * A chat deletion as WhatsApp's app state dates it (scripts/patch-baileys-sync-actions.js): `bound` is the newest
 * message it covered and `at` when it was made, both epoch ms. A message after `bound`, or a change of the chat after
 * `at`, belongs to the chat as it was re-created since. `ordered` and `covered` are those of {@link DeletionDating}.
 * `applied` is set on a deletion reported as a change once an update that followed it applied it ahead of its own event.
 */
export interface ChatDeletionDate {
  bound: number;
  at?: number;
  ordered: boolean;
  covered?: ReadonlySet<string>;
  applied?: boolean;
}

/** An action of WhatsApp's app-state sync as the patched library reports it (`openwa.sync-action`). */
export interface SyncedAction {
  /** The action's index type: `deleteChat`, `mute`, `archive`, ... */
  type?: string;
  /** The chat it acts on, for a chat's action. */
  id?: string;
  /** When it was made (epoch ms), 0 when the action carries no time. */
  at?: number;
  /** For a deletion, the messages it covered; its timestamps are epoch seconds and `messages` names the newest ones. */
  messageRange?: {
    lastMessageTimestamp?: number | { toNumber(): number } | null;
    lastSystemMessageTimestamp?: number | { toNumber(): number } | null;
    messages?: ({ key?: { id?: string | null } | null } | null)[] | null;
  } | null;
  /** Part of the sync after a link, the account's state rather than a change. */
  initial?: boolean;
  /**
   * A mute, archive, pin or read that cleared what it concerns (an unmute, unarchive, unpin or read): what a deletion
   * itself leaves, so that one dated after a deletion is no sign the chat exists again. Absent for any other action, and
   * from a library whose report does not say.
   */
  reset?: boolean;
  /** The action was taken back, as WhatsApp does with the one of a contact deleted on the phone. */
  removed?: boolean;
}

/** The later of two datings of one chat's deletions: its time and whether it is ordered, the ids named by both. */
function laterDeletion(a: DeletionDating | undefined, b: DeletionDating): DeletionDating {
  if (!a) return b;
  const latest = a.at === b.at ? undefined : a.at > b.at ? a : b;
  return {
    at: Math.max(a.at, b.at),
    // Dated by the later one made, and by none when either has no such time to be told against.
    madeAt: a.madeAt !== undefined && b.madeAt !== undefined ? Math.max(a.madeAt, b.madeAt) : undefined,
    ordered: latest ? latest.ordered : a.ordered || b.ordered,
    covered: a.covered.size || b.covered.size ? new Set([...a.covered, ...b.covered]) : NO_MESSAGE_IDS,
  };
}

/**
 * The later of two dates the app state gave deletions of one chat: it keys a deletion by its chat and by whether its media
 * went with it, so the account can hold two, and a sync replays them in no order of their own. The messages either one
 * named are covered by the chat's deletion, whichever is the later.
 */
function laterDate(held: ChatDeletionDate | undefined, next: ChatDeletionDate): ChatDeletionDate {
  if (!held) return next;
  const nextIsLater =
    held.at !== undefined && next.at !== undefined && held.at !== next.at
      ? next.at > held.at
      : next.bound >= held.bound;
  const [later, earlier] = nextIsLater ? [next, held] : [held, next];
  if (!later.covered && !earlier.covered) return later;
  return { ...later, covered: new Set([...(later.covered ?? []), ...(earlier.covered ?? [])]) };
}

/**
 * When an app-state action made a field of the update (epoch ms), if the field still holds what the action set. The event
 * buffer merges the updates of one chat, and a later update that is no action replaces the value of a field and leaves
 * the stamp of the action that set it before: the field is then the message's own, the count it brings for one.
 */
function actionTimeOf(record: Partial<Chat>, field: string): number | undefined {
  const action = syncActionOf(record, field);
  return typeof action?.at === 'number' && action.at > 0 && action.value === (record as Record<string, unknown>)[field]
    ? action.at
    : undefined;
}

/** The app-state actions that set a mute, archive or pin, which the event buffer can release for a chat nobody holds. */
const STATE_ACTIONS = new Set(['mute', 'archive', 'pin_v1']);

/**
 * The app-state actions that change a chat in place, so the chat existed when they were made, each with the write of this
 * gateway whose echo it is when the gateway made it ({@link BaileysSessionStore.noteOwnChatWrite}).
 */
const CHAT_ACTION_WRITES: Readonly<Record<string, OwnChatWriteField>> = {
  mute: 'muteEndTime',
  archive: 'archived',
  markChatAsRead: 'unreadCount',
  pin_v1: 'pinned',
  clearChat: 'clear',
  deleteMessageForMe: 'deleteForMe',
  star: 'star',
};
const CHAT_ACTIONS: ReadonlySet<string> = new Set(Object.keys(CHAT_ACTION_WRITES));

/**
 * A contact as this store holds it. `title` is what a history sync titled the contact's chat by, the saved name for most
 * and the profile name for others: it stands in for the push name while none is known.
 */
type StoredContact = BaileysContact & { title?: string };

/** The former names kept of a contact, see {@link BaileysSessionStore.noteFormerName}. */
const FORMER_NAMES_MAX = 10;

/** The keys the contact of a phone number (digits) can be filed under, none for an unknown number. */
const numberKeys = (phone: string | null | undefined): string[] =>
  phone ? [`${phone}@s.whatsapp.net`, `${phone}@c.us`] : [];

/** Digits and no letter: a phone number, also with its digits masked. */
const isNumberText = (text: string): boolean => /\p{Nd}/u.test(text) && !/\p{L}/u.test(text);

/** A projected contact with the raw store key it came from, so twins can be folded deterministically. */
interface ContactTwin {
  contact: Contact;
  rawId: string;
}

/** True for a store key in the phone dialect, i.e. the twin that carries a phone number of its own. */
function isPhoneKeyed(rawId: string): boolean {
  return rawId.endsWith('@s.whatsapp.net') || rawId.endsWith('@c.us');
}

/**
 * Fold two store entries that project to the same person into one row.
 *
 * Neither side is more correct by position: the store is LRU-ordered, so iteration order tracks
 * traffic, and letting it decide meant `GET /contacts` answered with whichever twin had been quiet
 * and dropped a pushname the other had just learned, flipping back later. So a field absent on one
 * side is filled from the other, and for a field both carry the phone-dialect twin wins, which is
 * the entry {@link BaileysSessionStore.findContact} already answers with for the same id. When
 * neither or both are phone-keyed, the lower raw key wins: arbitrary, but stable across calls.
 */
function mergeContactTwins(a: ContactTwin, b: ContactTwin): ContactTwin {
  const aWins = isPhoneKeyed(a.rawId) !== isPhoneKeyed(b.rawId) ? isPhoneKeyed(a.rawId) : a.rawId <= b.rawId;
  const [primary, secondary] = aWins ? [a, b] : [b, a];
  return {
    rawId: primary.rawId,
    contact: {
      id: primary.contact.id,
      name: primary.contact.name ?? secondary.contact.name,
      pushName: primary.contact.pushName ?? secondary.contact.pushName,
      number: primary.contact.number || secondary.contact.number,
      isMyContact: primary.contact.isMyContact || secondary.contact.isMyContact,
      isBlocked: primary.contact.isBlocked || secondary.contact.isBlocked,
      profilePicUrl: primary.contact.profilePicUrl ?? secondary.contact.profilePicUrl,
    },
  };
}

/**
 * Per-session, in-memory snapshot of Baileys contacts + chats, fed from `sock.ev` events and mapped to
 * the neutral `Contact`/`ChatSummary` on read. Holds no socket, pure data. Baileys has no fetch-all,
 * and `messaging-history.set` arrives only on the first link: once the account has synced, WhatsApp
 * skips history sync on every later connect (see BaileysHistory.hydrateNames). A new engine (a process
 * restart, a session stop and start, a reconnect the gateway runs itself) therefore starts with no
 * chats. It is seeded once, before its first socket opens, with the newest message the gateway stored
 * for each chat ({@link seedStoredPreviews}), which lists every chat with a stored message and gives a
 * group, otherwise known only from the names hydrateNames re-fetches on every open, its time and
 * preview, and with what each chat held unread ({@link seedUnread}). A chat with a persisted mute, archive
 * or pin (ChatStateStore) is listed from that row, and a chat with none of these comes back with its next
 * message, since Baileys emits `chats.update` for every real message. Contacts are rebuilt from the
 * address-book snapshot instead.
 *
 * Every map is LRU-bounded (`BAILEYS_SESSION_STORE_MAX_ENTRIES`, default 5000 per map, 0 = unbounded)
 * because contacts/chats/lastMessages/lidToPn all grow from peer-controlled traffic — without a cap a
 * chatty account leaks one entry per distinct peer ever seen. On the contacts map that cap governs the
 * peers ALONE: a contact carrying a saved name is pinned and never evicted, because it comes from the
 * account's own address book rather than from traffic, and that side is bounded by the address book
 * instead (see LruMap's `pinned`). Miss paths after an eviction:
 * `lidToPn` falls back to the contacts map and then the persisted cross-session lid->phone table (all
 * writes are written through), `lastMessage` reads null (callers treat it as "nothing known"),
 * `getEphemeralExpiration` falls back to `Chat.ephemeralExpiration` then undefined (never forces a
 * timer), and contact/name lookups degrade to the raw user-part. `ephemeralByChat` is keyed under both
 * the raw and neutral JID (two entries per chat), so its cap is doubled to cover the same number of
 * chats.
 */
/** Where a message stands among those of its chat: by the second WhatsApp dates it, then by the order they came in. */
interface Position {
  at: number;
  order: number;
}

/**
 * What a chat holds unread under one spelling of it: messages by their ids, and a number of others `kept` whose ids are
 * not known, from before this process, told by a history chunk or let go since ({@link Place}). `keptTo` dates the newest
 * of those as far as it is known (epoch seconds), and a message as old as `chunkTo` is one of those the chunk counted.
 * `marked` is where a mark set by hand stands among the messages, if the chat has one: the count of the chat takes its
 * place in the listing for as long as one of those that came after it is unread. `madeAt` is the time of the action that
 * set it (epoch ms), if that is known, which a deletion is held against. `deleted` is the end of the range of a
 * deletion that did not remove the chat, or of a clear, and the messages it named: what it covered is gone. Its last
 * second is covered as a whole, unless the deletion is `ordered` ({@link DeletionDating}).
 */
interface Tally {
  unread: Map<string, Position>;
  kept: number;
  keptTo: number;
  chunkTo?: number;
  marked?: Position & { madeAt?: number };
  deleted?: { to: number; named?: ReadonlySet<string>; ordered?: boolean };
}

/**
 * What is known of a message received: the record it was counted on and where it stands, or that it was read before it
 * came. One a chat update named, as the last of its flush, comes after the others (`isNamed`).
 */
interface Place {
  chat?: string;
  position?: Position;
  isNamed?: boolean;
  isRead?: boolean;
}

/** A message of a flush: whether it is one the chat has to read, and whether it was read in the flush it came in. */
export interface FlushedMessage {
  message: WAMessage;
  counts: boolean;
  isRead: boolean;
}

/**
 * A chat record as this store keeps it. `markCovered` says the record carried an unread mark set by hand when a
 * message's count replaced it: Baileys reports the mark as a negative count and a new message as a positive one, on
 * the same field, while the account still holds the mark.
 */
type StoredChat = Chat & { markCovered?: boolean };

const unreadIn = ({ unread, kept }: Tally): number => unread.size + kept;

const isAfter = (a: Position, b: Position): boolean => a.at > b.at || (a.at === b.at && a.order > b.order);
const newestOf = (positions: Position[]): Position => positions.reduce((a, b) => (isAfter(b, a) ? b : a));

const nowInSeconds = (): number => Math.floor(Date.now() / 1000);

/** Take the messages up to a position off a tally, or all of them. */
const readIn = (tally: Tally, upTo: Position = { at: Infinity, order: 0 }): void => {
  for (const [id, position] of tally.unread) if (!isAfter(position, upTo)) tally.unread.delete(id);
  if (tally.keptTo <= upTo.at) tally.kept = 0;
};

/** Whether something is unread that came after the mark set by hand. */
const isCovered = ({ unread, kept, keptTo, marked }: Tally): boolean =>
  !!marked &&
  ((kept > 0 && isAfter({ at: keptTo, order: 0 }, marked)) ||
    [...unread.values()].some(position => isAfter(position, marked)));

/** Whether a message went with a deletion or a clear. */
const isGone = ({ to, named, ordered }: NonNullable<Tally['deleted']>, messageId: string, at: number): boolean =>
  at < to || (at === to && !ordered) || !!named?.has(messageId);

/** What a record shows of a tally: the count, or -1 for a mark that nothing unread came after. */
const countOf = (tally: Tally): Pick<StoredChat, 'unreadCount' | 'markCovered'> => {
  const markCovered = isCovered(tally);
  return { unreadCount: tally.marked && !markCovered ? -1 : unreadIn(tally), markCovered };
};

/** Another device read messages of the chat, and took a mark back with the last of those that came after it. */
const readAway =
  (read: (tally: Tally) => void) =>
  (tally: Tally): void => {
    const wasCovered = isCovered(tally);
    read(tally);
    if (wasCovered && !isCovered(tally)) tally.marked = undefined;
  };

const isMarkedRecord = (chat: StoredChat): boolean => (chat.unreadCount ?? 0) < 0 || chat.markCovered === true;

/**
 * The part of a chat's persisted state a `chat.update` reports, with the state fields some write has carried: a history
 * chunk tells the state at pairing, so it fills only the others (see persistChatState).
 */
type ReportedState = Pick<ChatStateValue, 'muteEndTime' | 'archived'> & { observed: readonly ChatStateField[] };

const NO_REPORTED_STATE: ReportedState = { muteEndTime: null, archived: false, observed: [] };
/** A deleted chat's state, which the reset writes in full. */
const DELETED_STATE: ReportedState = {
  muteEndTime: null,
  archived: false,
  observed: ['muteEndTime', 'archived', 'pinned'],
};

/**
 * Reads the newest message stored of each chat named, under the spelling it is named by, and of none the table holds no
 * row of. A phone chat is named in both dialects its rows are filed in, and by each lid and phone the session pairs with it.
 */
export type StoredChatReader = (chatIds: string[]) => Promise<StoredChatPreview[]>;

export class BaileysSessionStore {
  private readonly contacts: LruMap<string, StoredContact>;
  /** Saved names a contact no longer has, by its id and its number ({@link noteFormerName}). */
  private readonly formerNames: LruMap<string, string[]>;
  private readonly chats: LruMap<string, StoredChat>;
  private readonly lastMessages: LruMap<string, LastMessage>;
  /**
   * The newest stored message of each chat, under the same keys as {@link lastMessages}, seeded once
   * per engine ({@link seedStoredPreviews}). Read by the listing and by {@link newestInboundId}, and kept
   * current by edits and deletes, never read by a chat write or a receipt: those key to a message this
   * process saw, else to the stored lookup, which spells a lid-migrated chat by its lid (#1891, #1901).
   */
  private readonly storedPreviews: LruMap<string, LastMessage>;
  /**
   * The newest message each chat RECEIVED, kept apart from the preview because a read receipt can
   * only acknowledge a message the other side sent: Baileys drops an own key from the receipt, so
   * answering with the preview after an API reply sent nothing while the route reported success.
   * An evicted entry reads null, which the receipt path answers as "nothing known".
   */
  private readonly lastInbound: LruMap<string, { key: WAMessageKey; timestamp: number; order: number; unshown?: true }>;
  /**
   * The newest message each chat holds that shows something, as live traffic brought it, kept beside the preview because
   * the preview can be a message that shows none (no text, of a type the gateway cannot read). One a deletion of the chat
   * did not name lists the chat, whatever such messages stand above it ({@link withUnshown}). What the stored rows show is
   * carried by the entries that stand for them ({@link LastMessage.beneath}), not kept here: an entry per chat read from
   * the table would crowd out the ones live messages left.
   */
  private readonly lastShown: LruMap<string, ShownMessage>;
  private messageOrder = 0;
  /** By the keys of {@link chats}. A message can come before the chat update that lists its chat, and waits here for it. */
  private readonly tallies: LruMap<string, Tally>;
  /** What is known of the messages received lately, by id. Bounded also where the maps of chats are not. */
  private readonly places: LruMap<string, Place>;
  private arrivals = 0;
  private isUnreadClosed = false;
  private readonly lidToPn: LruMap<string, string>;
  /** Display-only lid->pn pairs learned from unconfirmed sources; excluded from chat state routing and twins. */
  private readonly displayLidToPn: LruMap<string, string>;
  /** The lid keys {@link lidToPn} maps to each phone (digits), kept with it: read for each message, without a walk. */
  private readonly lidsOfPhone = new Map<string, Set<string>>();
  /**
   * Per-chat disappearing-messages timer (seconds) learned from inbound messages (#473), the reliable
   * source for it: `Chat.ephemeralExpiration` (from `chats.*`/history sync) is empirically absent for a
   * long-standing timer after a reconnect (observed live: 0 of 159 cached chats carried it). Keyed by
   * both the raw and neutral JID so an outbound send addressed in either dialect (phone `@c.us` /
   * `@s.whatsapp.net` or `@lid`) resolves to the same entry. See {@link extractEphemeralDuration} for
   * which message field is read.
   */
  private readonly ephemeralByChat: LruMap<string, number>;
  /**
   * When the timer {@link ephemeralByChat} holds was set, as the chat update that applied it reported it
   * (`ephemeralSettingTimestamp`, epoch seconds), under the same keys. Kept across a deletion like the timer.
   */
  private readonly timerSetAt: LruMap<string, number>;
  /**
   * The chat deletions this process saw, under every spelling. The chat-state store writes the mark on its
   * own queue, so a message recorded before the write lands is judged against this copy, and a mark a newer
   * message cleared stays cleared here while the store's forget is still on its way.
   */
  private readonly deletionMarks: LruMap<string, DeletionMark>;
  /**
   * The newest app-state change of each chat other than a deletion (epoch ms), by state key ({@link removeChats}). A
   * reset ({@link SyncedAction.reset}) is none, nor is the echo of a write of this gateway.
   */
  private readonly actedAt: LruMap<string, number>;
  /** The chats the app state brought a mute, archive or pin of, by state key: a state the library may release without the chat. */
  private readonly stateActed: LruMap<string, true>;
  /** The dates of the deletions the app state reported as changes, by chat id, until their `chats.delete` comes. */
  private readonly liveDeletions: LruMap<string, ChatDeletionDate>;
  /**
   * The dates of deletions made before the link of a chat the session held nothing of then, by chat id: none was applied,
   * but a mute, archive or pin of that chat an older action made may still come in a later flush ({@link removeChats}),
   * on a later socket too. They are kept in this store alone, so a restart or an engine built anew starts without them,
   * and forgotten when the device is linked again ({@link setLinkedAt}).
   */
  private readonly bygoneDeletions: LruMap<string, ChatDeletionDate>;
  /** The deletions that are the account's state, applied when the resync that brought them ends. */
  private syncedDeletions = new Map<string, ChatDeletionDate>();
  /**
   * Chat updates refused in their deletion's own second, by the id of the message each announces, with that
   * deletion. The update a new message brings can come before the message is recorded, and only the record
   * tells whether the message came after the deletion (see {@link recordMessage}).
   */
  private readonly heldChatUpdates: LruMap<string, { mark: DeletionMark; chatId: string; update: Partial<Chat> }>;
  /**
   * The chats whose mark-read write the session has confirmed while Baileys' event buffer holds its replay, by the jid
   * the write was keyed to, with the time (epoch ms) until which that replay is awaited. See {@link expectReadEcho}.
   */
  private readonly readEchoes: LruMap<string, number>;
  /**
   * What the gateway wrote of a chat, by the field and the jid the write was keyed to, and by the chat's state key
   * ({@link ownWriteKey}), with the times (epoch ms) the latest writes started, which their echoes carry as their stamp.
   * See {@link noteOwnChatWrite}.
   */
  private readonly ownWrites: LruMap<string, number[]>;
  /**
   * Each chat's mute and archive as its last change left them, by state key, set when the change arrives: the
   * chat-state store writes on its own queue, so a second change before the first landed would otherwise be compared
   * with the state from before both.
   */
  private readonly reportedStates: LruMap<string, ReportedState>;
  /** In-flight (lid -> { phone, isReported }) writes to lidStore, coalescing concurrent burst duplicates without stale TTL suppression. */
  private readonly inFlightLidWrites = new Map<string, { phone: string; isReported: boolean }>();
  /** When WhatsApp linked this device, epoch ms (see {@link setLinkedAt}). */
  linkedAt?: number;

  /**
   * @param lidStore       optional persisted, cross-session lid->phone table that backs resolution beyond
   *                       this session's in-memory map (survives restarts, shared across sessions).
   * @param sessionId      recorded on rows this session writes to the persisted tables (a lid row's owner).
   * @param chatStateStore optional persisted per-session mute/archive/pin and unread count, so those chat fields
   *                       survive a reconnect Baileys cannot resync (it only re-emits mutations newer than the
   *                       persisted app-state version, never an already-applied one).
   * @param onChatUpdate   told a chat's mute and archive state once a live change of either is written.
   * @param readStored     optional read of the newest message the gateway stored of each chat asked for: what a chat the
   *                       session holds no message of is weighed against once a deletion of it is dated ({@link weighStored}).
   */
  constructor(
    private readonly lidStore?: LidMappingStore,
    private readonly sessionId?: string,
    private readonly chatStateStore?: ChatStateStore,
    private readonly onChatUpdate?: (event: ChatUpdateEvent) => void,
    private readonly readStored?: StoredChatReader,
    private readonly accountClears?: () => number,
  ) {
    // Mirrors LidMappingStoreService: a finite default, 0 opts back into unbounded, garbage falls back.
    const maxEntries = resolveNonNegativeIntEnv(
      process.env.BAILEYS_SESSION_STORE_MAX_ENTRIES,
      SESSION_STORE_MAP_CAP_DEFAULT,
    );
    // A saved name only ever arrives from the account's own app-state address book, never from peer
    // traffic, so pinning on it keeps the curated set out of reach of the peers this session happens
    // to observe. The pinned population is bounded by the account's own contact list.
    this.contacts = new LruMap(maxEntries, contact => Boolean(contact.name));
    this.formerNames = new LruMap(maxEntries);
    this.chats = new LruMap(maxEntries);
    this.tallies = new LruMap(maxEntries);
    this.places = new LruMap(maxEntries || SESSION_STORE_MAP_CAP_DEFAULT, undefined, (id, place) =>
      this.letGo(id, place),
    );
    this.lastMessages = new LruMap(maxEntries);
    this.storedPreviews = new LruMap(maxEntries);
    this.lastInbound = new LruMap(maxEntries);
    this.lastShown = new LruMap(maxEntries);
    this.lidToPn = new LruMap(maxEntries, undefined, (lid, pn) => this.unindexLid(lid, pn));
    this.displayLidToPn = new LruMap(maxEntries);
    // Double-keyed (raw + neutral JID per chat), so it needs two slots per chat to cover the same span.
    this.ephemeralByChat = new LruMap(maxEntries * 2);
    this.timerSetAt = new LruMap(maxEntries * 2);
    this.deletionMarks = new LruMap(maxEntries);
    this.actedAt = new LruMap(maxEntries);
    this.stateActed = new LruMap(maxEntries);
    this.liveDeletions = new LruMap(maxEntries);
    this.bygoneDeletions = new LruMap(maxEntries);
    this.heldChatUpdates = new LruMap(maxEntries);
    this.readEchoes = new LruMap(maxEntries);
    this.ownWrites = new LruMap(maxEntries);
    this.reportedStates = new LruMap(maxEntries);
  }

  upsertContacts(records: Partial<StoredContact>[] = []): void {
    for (const r of records) {
      // History-sync / app-state rows sometimes key the person as `lid` and leave `id` empty.
      const id = r.id ?? r.lid;
      if (!id) {
        continue;
      }
      // Groups/newsletters/status arrive in the same history-sync contact array as people; they
      // are not address-book entries and must not occupy the contact cap or GET /contacts.
      const kind = parseWaId(id).kind;
      if (kind === 'group' || kind === 'newsletter' || kind === 'broadcast' || kind === 'status') {
        continue;
      }
      const existing: StoredContact = this.contacts.get(id) ?? { id };
      const merged: StoredContact = { id: existing.id };
      this.assignDefined(merged, existing);
      this.assignDefined(merged, { ...r, id });
      // A history chunk titles a privacy-id chat by the id's own digits when it has no name: that is no name, so it is
      // stored as none and replaces none the contact already holds, whichever of the four fields it came in.
      for (const field of ['name', 'verifiedName', 'notify', 'title'] as const) {
        const incoming = r[field];
        if (!incoming || !this.isLidIdentityLabel(id, incoming)) continue;
        const held = existing[field];
        if (held === undefined) delete merged[field];
        else merged[field] = held;
      }
      this.contacts.set(id, merged);
      // Capture a lid->phone pair from the merged record (lid + phone can arrive in separate updates).
      // `phoneNumber` is the authoritative PN field; fall back to `id` itself only when it's already
      // in the phone dialect (a lid-only contact's `id` is `<lid>@lid`, which is not a usable phone).
      // A record keyed by its lid carries the lid side in `id` and usually has no `lid` field.
      // A name-only update carries no new pair and must not write an older merged phone over the shared table, nor must
      // the `phoneNumber` of a phone-keyed record, which only repeats the id.
      const phone = merged.phoneNumber ?? (merged.id.endsWith('@s.whatsapp.net') ? merged.id : undefined);
      const lid = merged.lid ?? (parseWaId(merged.id).kind === 'lid' ? merged.id : undefined);
      if (lid && phone && (r.lid !== undefined || (r.phoneNumber !== undefined && kind !== 'user'))) {
        const reported = r.phoneNumber !== undefined || kind === 'user';
        this.mapLid(lid, phone, reported);
        this.persistLidMapping(lid, phone, reported);
      }
      if (existing.name && r.name && merged.name !== existing.name) this.noteFormerName(id, existing.name);
    }
  }

  /**
   * Remember a saved name the contact `id` was renamed from or deleted with: a history title that repeats it is out of
   * date ({@link currentTitle}). The first ones are kept, as WhatsApp sends titles only when a device is linked.
   */
  private noteFormerName(id: string, name: string): void {
    const number = this.resolvePhone(id);
    for (const key of new Set([id, ...(number ? [`${number}@s.whatsapp.net`] : [])])) {
      this.addFormerNames(key, [name.trim()]);
    }
  }

  private addFormerNames(key: string, names: string[]): void {
    const held = this.formerNames.get(key) ?? [];
    const all = [...new Set([...held, ...names])].slice(0, FORMER_NAMES_MAX);
    if (all.length > held.length) this.formerNames.set(key, all);
  }

  /**
   * List the chats the gateway stored messages of, each with its newest one as the preview, as the live
   * previews would have had them before the engine started. Called once, before the first socket opens,
   * so no message, edit or delete can come between the read and this. A live preview of the same chat
   * outranks one of these when it is as new (see {@link listChats}). The key carries no addressing of
   * the chat: it serves the listing and the edit and delete checks only.
   *
   * The name a contact's newest stored message came with is its pushname, which live traffic records
   * the same way (`contacts.update` brings `notify` with every message), so an unsaved contact is
   * listed by name rather than by its digits; upsertContacts leaves a group's posters out. A name saved
   * in the address book still wins over it.
   *
   * Oldest first: a chat stored under two spellings of one id (`@c.us` and `@s.whatsapp.net`) ends with
   * the newer row, and a cap evicts the oldest chats' entries and names, not the newest.
   */
  seedStoredPreviews(rows: StoredChatPreview[]): void {
    const oldestFirst = [...rows].sort((a, b) => a.timestamp - b.timestamp);
    this.upsertContacts(oldestFirst.flatMap(r => (r.name ? [{ id: this.toEngineJid(r.chatId), notify: r.name }] : [])));
    // Every row counts, not only the one that ends up as the preview: the older spelling of a chat can hold the message
    // that shows something while the newer one holds a message that shows nothing.
    const shownOfChat = new Map<string, ShownMessage[]>();
    for (const r of oldestFirst) {
      const key = this.toEngineJid(r.chatId);
      const participant = r.author ? this.toEngineJid(r.author) : undefined;
      const shown = shownOf(r);
      const beneath = shown ? [...(shownOfChat.get(key) ?? []), shown] : shownOfChat.get(key);
      if (beneath) shownOfChat.set(key, beneath);
      this.storedPreviews.set(key, {
        key: { remoteJid: key, id: r.id, fromMe: r.fromMe, ...(participant ? { participant } : {}) },
        timestamp: r.timestamp,
        // A deleted message's row keeps no text.
        text: r.body ?? '',
        type: r.type,
        order: 0,
        ...(beneath ? { beneath } : {}),
      });
    }
  }

  /**
   * Take up what each chat held unread when the last engine stopped, on a record under the spelling it was counted
   * under, where the next message, read or mark finds it as it would have without the restart. Called once, after
   * {@link seedStoredPreviews}. The chat with the newest stored message last, so a cap evicts the oldest.
   */
  seedUnread(counts: UnreadCount[]): void {
    const dated = counts.map(count => ({
      ...count,
      at: this.newestAcrossTwins(this.storedPreviews, count.chatId)?.timestamp ?? 0,
    }));
    for (const { chatId: id, unreadCount: value, at } of dated.sort((a, b) => a.at - b.at)) {
      const kept = value < 0 ? Math.floor(-value / 2) : value;
      const markCovered = value < 0 && value % 2 === 0;
      const tally: Tally = { unread: new Map(), kept, keptTo: at || nowInSeconds() };
      if (value < 0) tally.marked = { at: markCovered ? 0 : kept ? tally.keptTo : at, order: 0 };
      this.tallies.set(id, tally);
      this.chats.set(id, { id, ...countOf(tally) });
    }
  }

  /**
   * Hand what the chat's record holds unread to the persisted store, which writes it with the others a few seconds from
   * now. Not once the account was unlinked: the rows then written would be the next one's. Nor for the statuses, which
   * expire unread: a restart lists their chat with the next one.
   */
  private noteUnread(key: string): void {
    if (this.sessionId && !this.accountClears?.() && !this.isUnreadClosed && chatKind(key) !== 'status') {
      this.chatStateStore?.rememberUnread?.(this.sessionId, key, this.unreadOf(key));
    }
  }

  /** The session stopped, and another node may count by now: note nothing more, as for a read that ends only then. */
  closeUnread(): void {
    this.isUnreadClosed = true;
  }

  /** What a key holds unread as one number, the way the persisted store keeps it ({@link ChatState.unreadCount}). */
  private unreadOf(key: string): number {
    const chat = this.chats.get(key);
    const tally = this.tallies.get(key);
    const count = tally && chat ? unreadIn(tally) : Math.max(chat?.unreadCount ?? 0, 0);
    if (!chat || !isMarkedRecord(chat)) return count;
    return chat.markCovered ? -2 * count : -2 * count - 1;
  }

  /** Keep a message of the chat that shows something, when it is the newest the session knows of them. */
  private noteShown(key: string, id: string, timestamp: number): void {
    const held = this.lastShown.get(key);
    if (!held || held.timestamp < timestamp) this.lastShown.set(key, { id, timestamp });
  }

  /**
   * Copy own enumerable fields whose value is not `undefined`. History-sync contacts always include
   * `name: displayName || name || username || undefined`, and a later `{ ...existing, ...partial }`
   * spread would wipe a saved address-book name that arrived first via `contacts.upsert`.
   *
   * So a name is never cleared here, not by the `name: undefined` of a contact event either: the app-state sync also
   * writes it for a contact it holds no name of. A contact deleted on the phone is told by the action that was taken
   * back ({@link noteSyncAction}).
   */
  private assignDefined(target: StoredContact, source: Partial<StoredContact>): void {
    for (const key of Object.keys(source) as (keyof StoredContact)[]) {
      const value = source[key];
      if (value !== undefined) {
        (target as unknown as Record<string, unknown>)[key] = value;
      }
    }
  }

  /**
   * `history`: the records come from a history sync, whose mute and archive are kept but not reported as changes. So
   * is a first-sync update the event buffer released without its chat (scripts/patch-baileys-event-buffer.js), which
   * still carries Baileys' `conditional`: the account's state when it was linked, which lists no chat either. So is an
   * update app-state actions made before the link brought ({@link setBeforeLink}); merged with any other change, only
   * that change is reported.
   */
  upsertChats(records: Partial<Chat>[] = [], history = false): void {
    // A phone's twins come from a walk of every lid mapping, and a history chunk or an app-state sync can carry thousands
    // of chats with a timer or a state alone: their twins read one index of the mappings, built once for the batch (the
    // loop adds none).
    let lidIndex = records.some(c => Object.hasOwn(c, 'ephemeralExpiration')) ? this.lidKeysByPhone() : undefined;
    if (!lidIndex && this.chatStateStore && this.sessionId) {
      let stateUpdates = 0;
      for (const c of records) {
        if (Object.hasOwn(c, 'muteEndTime') || Object.hasOwn(c, 'archived') || Object.hasOwn(c, 'pinned')) {
          if (++stateUpdates >= 2) {
            lidIndex = this.lidKeysByPhone();
            break;
          }
        }
      }
    }
    for (const record of records) {
      const setBeforeLink = this.setBeforeLink(record);
      const firstSync =
        typeof (record as { conditional?: unknown }).conditional === 'function' ||
        (setBeforeLink.length > 0 &&
          Object.keys(record).every(f => f === 'id' || f === 'conditional' || setBeforeLink.includes(f)));
      const plain = firstSync ? asFirstSyncState(record, this.isMuted(record.muteEndTime)) : record;
      const arrived = this.withoutStaleTimer(plain, lidIndex);
      const source = history ? 'history' : firstSync ? 'firstSync' : 'live';
      if (!arrived.id) {
        continue;
      }
      // A chat WhatsApp deleted takes no update until a message re-creates it: Baileys applies an own
      // write locally (a mute or pin is sent without a message), and a reconnect resyncs a deletion before
      // an archive or pin made ahead of it. Kept, either would show on the chat a later message re-creates.
      const timestamp = this.toUnixSeconds(arrived.conversationTimestamp);
      const messageId = arrived.messages?.[0]?.message?.key?.id ?? undefined;
      const weighed = this.applyDroppedDeletion(arrived, lidIndex);
      if (this.stillDeleted(arrived.id, timestamp, undefined, messageId, arrived)) {
        // A state an action made after the deletion, which the event buffer merged into the update of a message the
        // deletion covers, is the chat's re-creation without that message: it is applied alone.
        const acted = this.actionPartOf(arrived);
        if (acted) this.upsertChats([acted], history);
        // Except its disappearing timer, which WhatsApp keeps across a deletion, as this store does: a timer
        // turned off while the chat is deleted comes with no message. A held update's timer is applied now.
        this.applyChatTimer(arrived.id, arrived, history, lidIndex);
        // The update of a message from the deletion's own second waits for that message's record, which may be newer.
        const mark = messageId ? this.deletionMark(this.markKeys(arrived.id)) : undefined;
        if (messageId && mark?.ordered && !mark.covered.has(messageId) && timestamp === Math.floor(mark.at / 1000)) {
          this.heldChatUpdates.set(messageId, { mark, chatId: arrived.id, update: arrived });
        }
        continue;
      }
      // What an older action set, in an update that a newer one makes the chat's re-creation, was reset by the deletion.
      const r = this.withoutStatesBeforeDeletion(arrived, weighed);
      if (!r?.id) continue;
      // The only time the phone gave a chunk's chat was that of a last message that is none of its own, which the filter
      // took out so that it cannot date a chat or bring back a deleted one. The deleted chat was refused above; a chat
      // that holds no time of its own takes it, as it would be listed at the epoch otherwise.
      const messageTime = droppedMessageTime(record);
      const dated =
        messageTime !== undefined && !this.holdsTime(r.id, lidIndex) ? { ...r, conversationTimestamp: messageTime } : r;
      // An update that names no time and no message proves no chat: a pin, mute, archive, read mark or timer synced
      // under the other spelling of a chat listed under one would be a second row at the epoch, so it goes to that
      // chat. The pair Baileys adds to the update of a counted message, and to a plain reaction to the account's own
      // message, when the account unarchives on a new message, creates no record for a chat listed under no spelling;
      // whatever state it carries still goes to a chat that has a persisted row, which a contact's message unarchives.
      const namesNoChat =
        !this.isListed(r.id) &&
        !this.toUnixSeconds(dated.conversationTimestamp) &&
        !dated.messages?.length &&
        Object.keys(dated).some(field => field !== 'id' && field !== 'conditional');
      if (namesNoChat) lidIndex ??= this.lidKeysByPhone();
      const key = namesNoChat
        ? (this.listedTwin(r.id, lidIndex) ?? (firstSync || unarchivesOnly(dated) ? undefined : r.id))
        : r.id;
      if (!key) {
        this.persistChatState(r.id, dated, lidIndex, source, setBeforeLink);
        continue;
      }
      const existing: StoredChat = this.chats.get(key) ?? { id: key };
      const applied = this.withoutReadEcho(dated, existing);
      const unread = this.unreadAfter(existing, applied, history);
      this.chats.set(key, { ...existing, ...applied, id: key, ...unread });
      if (Object.hasOwn(unread, 'unreadCount')) this.noteUnread(key);
      // A change made after the link, which the event buffer merged into the chat of a history chunk, is a change and
      // not the state the chunk tells. The chunk tells the other fields first, so the change is reported over the
      // chat's whole state, and the fields it changed are then found told.
      const changed = history ? this.changedSinceLink(applied) : [];
      if (changed.length) {
        const told: Partial<Chat> = { ...applied };
        const live: Partial<Chat> = { id: r.id };
        for (const field of changed) {
          delete told[field];
          Object.assign(live, { [field]: applied[field] });
        }
        this.persistChatState(r.id, told, lidIndex, source, setBeforeLink);
        this.persistChatState(r.id, live, lidIndex, 'live');
      } else {
        this.persistChatState(r.id, applied, lidIndex, source, setBeforeLink);
      }
      this.applyChatTimer(r.id, applied, history, lidIndex);
    }
  }

  /**
   * What an update leaves of the chat's unread count and of a mark set by hand beneath it. The session counts the messages
   * itself as they come ({@link placeInbound}), so the count Baileys tells with a message says nothing more: it takes in
   * what is none to read and a message delivered again on another socket, and takes one off for each receipt of the same
   * message. That of a history chunk stands for the messages up to the chunk's newest. The account's own action, a mark
   * set by hand or its undo, can come in one update with a message: what was received since it was made stays. A mark
   * leaves the count as it is, and is remembered for the read that undoes it. The `undefined` Baileys writes where a sync
   * cancelled a mark is a count of zero; a chat decoded from a history sync answers `null` from its prototype when the
   * wire held none, so only one the update carries itself is one.
   */
  private unreadAfter(
    existing: StoredChat,
    update: Partial<Chat>,
    history: boolean,
  ): Pick<StoredChat, 'unreadCount' | 'markCovered'> {
    const isTold = Object.hasOwn(update, 'unreadCount');
    const action = syncActionOf(update, 'unreadCount');
    const actedAt = typeof action?.at === 'number' && action.at > 0 ? action.at : undefined;
    if (!isTold && actedAt === undefined) return {};
    const id = existing.id!;
    const count = update.unreadCount ?? 0;
    const tally = this.tallyOf(id, existing);
    const newest = Math.max(
      this.toUnixSeconds(update.messages?.[0]?.message?.messageTimestamp),
      this.toUnixSeconds(update.conversationTimestamp),
    );
    // Statuses are viewed one by one and expire unread, so their chat keeps the count of the last flush.
    if (count > 0 && !history && chatKind(id) === 'status') {
      Object.assign(tally, { unread: new Map(), kept: count, keptTo: newest });
      return countOf(tally);
    }
    if (actedAt !== undefined) {
      if (Number(action!.value ?? 0) >= 0) this.undoMark(id, tally, actedAt);
      // One this gateway set is dated by its own clock, which can be ahead of WhatsApp's: it stays where it was listed.
      else if (this.writingOwn(id, 'unreadCount', actedAt)) tally.marked ??= this.markOver(id, tally);
      else tally.marked = { at: Math.floor(actedAt / 1000), order: ++this.arrivals };
      if (tally.marked) tally.marked.madeAt = actedAt;
    }
    const isActionAlone = actedAt !== undefined && (!isTold || Number(action!.value ?? 0) === count);
    if (isActionAlone) return countOf(tally);
    if (count < 0) {
      tally.marked = this.markOver(id, tally);
    } else if (history) {
      // A chunk says nothing of a mark, which is the app state's: that tells of its undo by itself.
      this.takeChunk(tally, count, newest || undefined);
    } else if (!count) {
      tally.marked = undefined;
      readIn(tally);
    } else {
      // It names the last message of its flush, which it may not have counted. The others come by themselves.
      const last = update.messages?.[0]?.message;
      if (last?.key?.id && !last.messageStubType && !this.places.has(last.key.id)) {
        this.countOne(id, last as WAMessage, true);
      }
    }
    return countOf(tally);
  }

  /** Where a mark stands that is newer than all the chat holds. */
  private markOver(id: string, { unread, keptTo }: Tally): Position {
    const newest = [...unread.values()].reduce((at, position) => Math.max(at, position.at), keptTo);
    return { at: Math.max(newest, this.lastInbound.get(id)?.timestamp ?? 0), order: ++this.arrivals };
  }

  /**
   * An app-state action took back the mark of a chat, which it has under every spelling of it. The account read the chat
   * with it, up to the second before it: of a message of its own second it is not known which came first, and the receipt
   * of that read names those it covered. A write of this gateway reads nothing here, as the read that made it did.
   */
  private undoMark(id: string, tally: Tally, actedAt: number): void {
    const upTo = { at: Math.floor(actedAt / 1000) - 1, order: Infinity };
    const read = (each: Tally): void => {
      each.marked = undefined;
      if (!this.writingOwn(id, 'unreadCount', actedAt)) readIn(each, upTo);
    };
    read(tally);
    for (const twin of new Set(this.ownTwins(id))) if (twin !== id) this.recount(twin, read);
  }

  /** Count a message the chat received under a key, unless it was counted before. Answers where it stands. */
  private countOne(key: string, { key: sent, messageTimestamp }: WAMessage, isNamed = false): Position | undefined {
    if (sent.fromMe || !sent.id) return undefined;
    const tally = this.tallyOf(key);
    const counted = this.positionOf(key, sent.id, false);
    if (counted && !(this.places.get(sent.id)?.isNamed && tally.unread.has(sent.id))) return counted;
    const position = { at: this.toUnixSeconds(messageTimestamp), order: ++this.arrivals };
    if (tally.deleted && isGone(tally.deleted, sent.id, position.at)) return undefined;
    // Nor is one of the last second of a deletion that removed the chat, once another message has re-created the chat.
    const mark = this.deletionMarkOf(key);
    if (mark && !mark.ordered && position.at <= Math.floor(mark.at / 1000)) return undefined;
    if (!counted && tally.kept && position.at <= (tally.chunkTo ?? -1)) tally.kept--;
    tally.unread.set(sent.id, position);
    this.places.set(sent.id, { chat: key, position, isNamed });
    return position;
  }

  /**
   * A history chunk tells how many messages are unread up to its newest: the last of those known by id, and others that
   * came before them. It says nothing of what is newer, nor, where it tells no time, that any of those known was read. The
   * messages whose ids are not known can be newer too, as after a restart in the middle of a sync, and can be those it
   * counts: the higher of both counts stays.
   */
  private takeChunk(tally: Tally, count: number, newest: number | undefined): void {
    if (newest !== undefined && newest <= (tally.deleted?.to ?? -1)) return;
    const known = [...tally.unread]
      .filter(([, { at }]) => newest === undefined || at <= newest)
      .sort(([, a], [, b]) => (isAfter(a, b) ? 1 : -1));
    const others = Math.max(count - known.length, 0);
    if (newest !== undefined) {
      for (const [id] of known.slice(0, Math.max(known.length - count, 0))) tally.unread.delete(id);
    }
    if (tally.kept && (newest === undefined || tally.keptTo > newest)) {
      tally.kept = Math.max(tally.kept, others);
      return;
    }
    const keptTo = known.length ? known[0][1].at : (newest ?? nowInSeconds());
    Object.assign(tally, { kept: others, keptTo, chunkTo: newest });
  }

  private tallyOf(key: string, chat = this.chats.get(key)): Tally {
    const held = this.tallies.get(key);
    if (held) return held;
    const kept = Math.max(chat?.unreadCount ?? 0, 0);
    const newest = Math.max(...[this.storedPreviews, this.lastInbound].map(map => map.get(key)?.timestamp ?? 0));
    const tally: Tally = { unread: new Map(), kept, keptTo: kept && (newest || nowInSeconds()) };
    if (chat && isMarkedRecord(chat)) tally.marked = { at: chat.markCovered ? 0 : newest, order: 0 };
    this.tallies.set(key, tally);
    return tally;
  }

  /** Change what a chat holds unread under a key, and show it on its record, if there is one. */
  private recount(key: string, change: (tally: Tally) => void): void {
    const chat = this.chats.get(key);
    if (!chat && !this.tallies.has(key)) return;
    const tally = this.tallyOf(key, chat);
    const before = this.unreadOf(key);
    change(tally);
    if (!chat) return;
    this.chats.set(key, { ...chat, ...countOf(tally) });
    if (this.unreadOf(key) !== before) this.noteUnread(key);
  }

  /** The place of an unread message is needed for a newer one: it stays counted, as one whose id is not known. */
  private letGo(messageId: string, { chat, position }: Place): void {
    const tally = chat && position ? this.tallies.get(chat) : undefined;
    if (!tally?.unread.delete(messageId)) return;
    tally.keptTo = tally.kept ? Math.max(tally.keptTo, position!.at) : position!.at;
    tally.kept++;
  }

  /**
   * Count the messages of one flush that their chats have to read, each once however often it is delivered. One that a
   * receipt of the same flush, or an earlier one, says was read leaves none before it unread. A message the phone
   * `handedOver` for one that came without its content brings no chat update of its own, and neither does one whose chat
   * update the event buffer dropped with a deletion made before it, whether that removed the chat or not.
   */
  placeInbound(messages: FlushedMessage[], handedOver: boolean): void {
    const read: Array<[string, Position]> = [];
    for (const { message, counts, isRead } of messages) {
      const { key: sent, messageTimestamp } = message;
      const key = this.toEngineJid(baileysChatJid(sent.remoteJid ?? '', sent.participant, false));
      if (!sent.id || !key || sent.fromMe || chatKind(key) === 'status') continue;
      const known = this.places.get(sent.id);
      if (!counts) {
        if (!known) this.places.set(sent.id, { isRead });
        continue;
      }
      let position = this.positionOf(key, sent.id, false);
      if (!position || known?.isNamed) {
        const isDeleted =
          !this.chats.has(key) && !!(this.tallies.get(key)?.deleted ?? this.deletionMark(this.markKeys(key)));
        // It can belong to the chat that was deleted.
        if (this.stillDeleted(key, this.toUnixSeconds(messageTimestamp), undefined, sent.id)) continue;
        if (handedOver || isDeleted) {
          this.upsertChats([{ id: key, conversationTimestamp: messageTimestamp, messages: [{ message }] }]);
        }
        this.tallyOf(key);
        this.recount(key, () => (position = this.countOne(key, message)));
      }
      if (position && (isRead || known?.isRead)) read.push([key, position]);
    }
    for (const [key, position] of read) this.readRecords(key, position, true);
  }

  /**
   * The other spelling a chat is listed under ({@link listChats}): its most recently active record, else one with a
   * preview, else the state key of a persisted state, a row that holds the floor of a deletion alone excepted. A phone
   * mapped to more than one lid is no one chat's ({@link timerKeys}).
   */
  private listedTwin(chatId: string, lidIndex?: Map<string, string[]>): string | undefined {
    const twins = [...this.timerKeys(chatId, lidIndex)].filter(key => key !== chatId);
    const time = (key: string) => this.toUnixSeconds(this.chats.get(key)?.conversationTimestamp);
    const state = this.stateKey(chatId);
    const persisted = state !== chatId && this.sessionId ? this.chatStateStore?.get(this.sessionId, state) : undefined;
    return (
      twins.filter(key => this.chats.has(key)).sort((a, b) => time(b) - time(a))[0] ??
      twins.find(key => this.lastMessages.has(key) || this.storedPreviews.has(key)) ??
      (persisted && !holdsOnlyFloor(persisted) ? state : undefined)
    );
  }

  /** Whether a record of the chat, under any spelling of it, carries a time. A recorded message dates the listing itself. */
  private holdsTime(chatId: string, lidIndex?: Map<string, string[]>): boolean {
    return this.chatTwins(chatId, lidIndex).some(
      key => this.toUnixSeconds(this.chats.get(key)?.conversationTimestamp) > 0,
    );
  }

  /**
   * The update without the zero Baileys replays for the session's own mark-read write, when that zero came after the
   * read had returned (see {@link expectReadEcho}) and would wipe a count the write never covered: it was raised after
   * the read reset the counts, and the write's range stops short of it. The first count the chat reports after the
   * write stands for the replay, whichever it is: a zero ends the wait here, and a count the library added the replay
   * to (it sums the counts of one flush) is the replay already. Whatever else the update carries still applies. The key
   * is taken out of a copy, never set to `undefined`, which is how a cancelled mark reads.
   */
  private withoutReadEcho(r: Partial<Chat>, existing: StoredChat): Partial<Chat> {
    const id = r.id;
    if (!id || !this.readEchoes.size || !Object.hasOwn(r, 'unreadCount')) return r;
    const until = this.readEchoes.get(id);
    if (until === undefined) return r;
    this.readEchoes.delete(id);
    if (until <= Date.now() || r.unreadCount !== 0 || (existing.unreadCount ?? 0) <= 0) return r;
    const kept = { ...r };
    delete kept.unreadCount;
    return kept;
  }

  /**
   * A timer the chat itself reports (Baileys emits the EPHEMERAL_SETTING change as chats.update) is
   * newer than the one learned from messages, and turning the timer off produces no stamped message
   * that could clear it. Own key only, as in persistChatState: history-sync proto defaults are not news.
   * Every twin: own sends cache the timer under the phone spelling of a chat Baileys keys by its lid,
   * and a twin chat record would otherwise serve the old timer from the getEphemeralExpiration fallback.
   * Only the cache and twin records that exist are written: no record is created and nothing persisted.
   */
  private applyChatTimer(chatId: string, r: Partial<Chat>, history: boolean, lidIndex?: Map<string, string[]>): void {
    if (!Object.hasOwn(r, 'ephemeralExpiration')) return;
    const exp = r.ephemeralExpiration;
    // A live update's time can come from a contact's clock: one after the message that carried it must not outrank the
    // changes made since, which in a backlog are older than now.
    const now = Math.floor(Date.now() / 1000);
    const heardAt = Math.min(now, (!history && this.toUnixSeconds(r.conversationTimestamp)) || now);
    const setAt = Math.min(this.toUnixSeconds(r.ephemeralSettingTimestamp), heardAt);
    for (const key of this.timerKeys(chatId, lidIndex)) {
      if (typeof exp === 'number' && exp > 0) {
        this.ephemeralByChat.set(key, exp);
      } else {
        this.ephemeralByChat.delete(key);
      }
      if (setAt) this.timerSetAt.set(key, setAt);
      const twin = key === chatId ? undefined : this.chats.get(key);
      if (twin) this.chats.set(key, { ...twin, ephemeralExpiration: exp });
    }
  }

  /**
   * The keys a chat's timer is cached, compared and read under: every twin, raw and neutral. A phone the cache
   * maps to more than one lid (a recycled number) belongs to no one chat, and through it one holder's timer would
   * be read, compared and written as the other's, so then only the chat's own spellings are used.
   */
  private timerKeys(chatId: string, lidIndex?: Map<string, string[]>): Set<string> {
    return new Set(this.ownTwins(chatId, lidIndex).flatMap(k => [k, this.toNeutralJid(k)]));
  }

  /**
   * Every spelling of the chat ({@link chatTwins}), but only its own for a chat whose phone the cache maps to more than
   * one lid: the phone and the other lid are other chats, whose state, messages and deletions are none of this one's.
   */
  private ownTwins(chatId: string, lidIndex?: Map<string, string[]>): string[] {
    const twins = this.chatTwins(chatId, lidIndex);
    if (!this.phoneOfManyLids(twins)) return twins;
    const own = parseWaId(chatId);
    return twins.filter(k => {
      const id = parseWaId(k);
      return id.kind === own.kind && id.userPart === own.userPart;
    });
  }

  /** Whether the cache maps the phone among a chat's twins (its own number, or its lid's) to more than one lid. */
  private phoneOfManyLids(twins: string[]): boolean {
    const phone = twins.find(k => parseWaId(k).kind === 'user');
    return !!phone && this.mapsManyLids(userPart(phone));
  }

  /**
   * The update without its timer when it reports a setting older than the one applied for the chat: a history
   * record snapshotted before the timer changed can arrive after the change, also once the chat is deleted. An
   * update that names no setting time is taken as before, unless its timer is the one Baileys copied off the message
   * it carries: {@link recordEphemeralFromMessage} takes that one from the message, whose own time says whether it is
   * old. A copy, so the library's event payload is untouched.
   */
  private withoutStaleTimer(r: Partial<Chat>, lidIndex?: Map<string, string[]>): Partial<Chat> {
    const setAt = this.toUnixSeconds(r.ephemeralSettingTimestamp);
    if (!r.id || !Object.hasOwn(r, 'ephemeralExpiration')) return r;
    const stale = setAt
      ? [...this.timerKeys(r.id, lidIndex)].some(k => (this.timerSetAt.get(k) ?? 0) > setAt)
      : r.messages?.some(
          ({ message }) => message && this.extractEphemeralDuration(message as WAMessage) === r.ephemeralExpiration,
        );
    if (!stale) return r;
    const kept = { ...r };
    delete kept.ephemeralExpiration;
    delete kept.ephemeralSettingTimestamp;
    return kept;
  }

  /**
   * Drop chats Baileys reports deleted (`chats.delete`: an API delete replayed locally, or one made on
   * the phone), with their preview and last inbound message, under every spelling: the id comes from
   * the app-state index, which need not be the twin the chat or its messages are keyed under. The
   * persisted mute/archive/pin is reset and the row marks the deletion ({@link chatDeletedAt}): WhatsApp
   * keeps nothing of the chat while the gateway keeps its stored messages, and a write keyed to one of
   * them comes back from Baileys as an update of the chat, which would list it again.
   *
   * A deletion the app state reported ({@link noteSyncAction}) is dated by the newest message it covered, so a
   * message sent after that one re-creates the chat; any other is dated on arrival. The row, and {@link chatDeletedAt}
   * with it, goes by the later of that date and the time this session stamped a message the deletion named. A message
   * with no text, of a type the gateway cannot read, that the deletion did not name and that came before it was made
   * counts as one it named, unless the chat holds a message that shows something ({@link withUnshown}). A chat that holds
   * a message the deletion did not cover, or whose state changed after the deletion was made and before it was applied,
   * is left as it is: the deletion did not cover it, though what it covered is gone from the phone, which a message
   * keeps as the floor of the chat's messages ({@link keepFloorOfUnapplied}). A state change that reaches the store after
   * the deletion was applied re-creates the chat ({@link stillDeleted}).
   * `quiet` leaves out the cleared mute or archive a deletion otherwise reports: one that is the account's
   * state ({@link settleSyncedDeletions}) changes nothing a client was told, nor does one made before this
   * device was linked ({@link madeBeforeLink}).
   */
  removeChats(
    ids: string[] = [],
    dateOf = (id: string) => this.takeLiveDeletion(id),
    quiet = false,
    stored?: ReadonlyMap<string, LastMessage>,
    // A phone's twins come from a walk of every lid mapping, which a batch of chats reads from one index instead.
    lidIndex = ids.length ? this.lidKeysByPhone() : undefined,
  ): void {
    const now = Date.now();
    const dates = new Map(
      ids.map(id => [id, this.withUnshown(dateOf(id), this.heldMessages(id, stored, lidIndex))] as const),
    );
    // A deletion made before this device was linked, of a chat the session holds nothing of, has nothing to hide:
    // a late-synced collection replays every one the account ever made, and a row for each would only fill the table.
    const bygone = (id: string) =>
      this.madeBeforeLink(dates.get(id)?.at, id, 'deletion') &&
      !this.holds(id, stored, lidIndex) &&
      !this.hasStateAction(id, lidIndex);
    const dated = new Map<string, ChatDeletionDate>();
    ids = ids.filter(id => {
      const date = dates.get(id);
      const used = date ? this.usedSince(id, date, stored, lidIndex) : null;
      if (date && used) {
        if (used === 'message') this.keepFloorOfUnapplied(id, date, stored, lidIndex);
        this.resetStatesBefore(id, date.at, lidIndex, quiet || this.madeBeforeLink(date.at, id, 'deletion'));
        this.readDeleted(id, date, lidIndex);
        return false;
      }
      if (date) dated.set(id, date);
      if (!bygone(id)) return true;
      // Not applied, but kept for a mute, archive or pin of the chat that an older action made and a later flush brings.
      if (date) this.bygoneDeletions.set(id, date);
      return false;
    });
    // A deletion applied now is the chat's latest: an older one kept for it must not date it back.
    for (const id of ids) for (const twin of this.ownTwins(id, lidIndex)) this.bygoneDeletions.delete(twin);
    // A deletion that came with no date is dated on arrival, and a later message of that second is newer.
    const arrival: DeletionDating = { at: now, ordered: true, covered: NO_MESSAGE_IDS };
    const datingOf = (id: string): DeletionDating => {
      const date = dates.get(id);
      return date
        ? { at: date.bound, madeAt: date.at, ordered: date.ordered, covered: date.covered ?? NO_MESSAGE_IDS }
        : arrival;
    };
    const keys = new Set(ids.flatMap(id => this.ownTwins(id, lidIndex)));
    const listed = new Set([...keys].filter(key => this.isListed(key)));
    // The end of a deletion's range counts the messages the phone itself received or sent: one a linked device sent, as
    // this gateway does, is named in the range but can be newer than that end. A message the deletion named is the deleted
    // chat's, so the chat is deleted as of that send, in the row and in the mark alike. While this process holds the
    // mark, a message of a contact is told by its time against the deletion's own date ({@link stillDeleted}); the mark
    // read back from the store after a restart carries the later time alone, which then dates it.
    const namedAt = new Map<string, number>();
    for (const id of ids) {
      const covered = datingOf(id).covered;
      if (!covered.size) continue;
      const stateKey = this.stateKey(id);
      for (const twin of this.ownTwins(id, lidIndex)) {
        for (const held of [this.lastMessages.get(twin), this.storedPreviews.get(twin), stored?.get(twin)]) {
          if (held?.key.id && covered.has(held.key.id)) {
            namedAt.set(stateKey, Math.max(namedAt.get(stateKey) ?? 0, held.timestamp * 1000));
          }
        }
      }
    }
    for (const key of keys) {
      this.chats.delete(key);
      this.tallies.delete(key);
      this.lastMessages.delete(key);
      this.storedPreviews.delete(key);
      this.lastInbound.delete(key);
      this.noteUnread(key);
    }
    // The messages the table stores of these chats are weighed once they are read ({@link weighStored}), against what is
    // left of them in memory now.
    if (!stored) this.weighStored(dated, quiet, lidIndex);
    if (keys.size && this.chatStateStore && this.sessionId) {
      // Each chat folds its own twins: one event can delete several chats.
      const twinsOf = new Map<string, Set<string>>();
      const datingByKey = new Map<string, DeletionDating>();
      const reported = new Set<string>();
      for (const id of ids) {
        const key = this.stateKey(id);
        twinsOf.set(key, new Set([...(twinsOf.get(key) ?? []), ...this.ownTwins(id, lidIndex)]));
        datingByKey.set(key, laterDeletion(datingByKey.get(key), datingOf(id)));
        if (!quiet && !this.madeBeforeLink(dates.get(id)?.at, id, 'deletion')) reported.add(key);
      }
      // A muted or archived chat reads as neither once deleted (the reset below), which a client holding it is told,
      // under each spelling it was listed under, else its state key, as a chat listed by its persisted state is.
      const told = new Set<string>();
      const clearedBy = new Map<string, string[]>();
      for (const [key, twins] of twinsOf) {
        if (!reported.has(key)) continue;
        const before = this.reportedState(key, [...twins]);
        if (!before.archived && !this.isMuted(before.muteEndTime)) continue;
        const spellings = [...new Set([key, ...twins])].filter(k => listed.has(k));
        const named = (spellings.length ? spellings : [key]).map(k => this.toNeutralJid(k));
        clearedBy.set(
          key,
          [...new Set(named)].filter(id => !told.has(id)),
        );
        for (const id of named) told.add(id);
      }
      // One mark per chat, so a message re-creating one chat of the event leaves the others deleted. Entries
      // whose spellings meet are one chat, named by its lid and its phone before the two resolve alike, and
      // dated by the later of their deletions.
      const marks = new Map<string, DeletionMark>();
      // The spellings each of those marks stands under, so one that meets a mark takes them up without a walk of all.
      const keysOf = new Map<DeletionMark, Set<string>>();
      for (const [key, twins] of twinsOf) {
        const spellings = new Set([key, ...twins, ...[...twins].map(twin => this.stateKey(twin))]);
        const met = new Set([...spellings].flatMap(k => marks.get(k) ?? []));
        const stateKeys = [key, ...[...met].flatMap(m => m.stateKeys)];
        // The mark standing for the chat counts as one of its deletions: an older one applied after it, as its own event,
        // must not date the chat back. It keeps the time of the send it carries as well: the same deletion applied again,
        // as its own event after the update that applied it first, finds no message held under the id it named any more,
        // and a later deletion of the chat takes it up too, whichever deletion the standing mark belongs to.
        const standing = [...spellings].flatMap(k => {
          const held = this.deletionMarks.get(k);
          return held && !held.cleared ? held : [];
        });
        const dating = [...met, ...standing].reduce<DeletionDating>(laterDeletion, datingByKey.get(key) ?? arrival);
        const named = Math.max(namedAt.get(key) ?? 0, ...[...met, ...standing].map(m => m.named));
        // A deletion the standing one is as late as keeps its place among the messages this session observed: one it saw
        // since is newer than both, in the second they were made.
        const order = Math.min(
          this.messageOrder,
          ...[...met, ...standing].filter(m => m.at === dating.at).map(m => m.order),
        );
        const mark: DeletionMark = { ...dating, order, stateKeys, named, cleared: false, recreated: false };
        // The marks it meets are one with it: every spelling they stood under moves to the new one.
        for (const m of met) for (const k of keysOf.get(m) ?? []) spellings.add(k);
        for (const k of spellings) marks.set(k, mark);
        for (const m of met) keysOf.delete(m);
        keysOf.set(mark, spellings);
      }
      for (const [k, mark] of marks) {
        this.deletionMarks.set(k, mark);
        // The persisted state is reset below, so a change once a message re-creates the chat starts from none.
        this.reportedStates.set(k, DELETED_STATE);
      }
      const onChatUpdate = this.onChatUpdate;
      // Reported once the reset lands, like a change; a failed reset still surfaces as it did.
      const report =
        onChatUpdate && clearedBy.size
          ? (key: string) => {
              for (const chatId of clearedBy.get(key) ?? []) onChatUpdate({ chatId, muted: false, archived: false });
            }
          : undefined;
      void this.markDeleted(
        this.chatStateStore,
        this.sessionId,
        ids,
        keys,
        twinsOf,
        key => {
          const mark = marks.get(key);
          return mark ? deletedTime(mark) : now;
        },
        report,
      );
      // With the deletion, not seconds later: a process that ends meanwhile must not leave the count to the next chat.
      void this.chatStateStore.flushUnread?.(this.sessionId);
    }
  }

  /**
   * The marked row is written under the chat's state key, folding the rows of the known twins onto it,
   * queued ahead of any later write. The in-memory mappings can lack the lid or phone twin after a
   * restart, and a delete is never retried, so the twins only the mapping table pairs are forgotten
   * after: a row there would outlive the deletion and put the chat back in the listing.
   *
   * Each row carries its chat's deletion date ({@link removeChats}). A library without
   * scripts/patch-baileys-sync-actions.js reports a deletion by ids alone, so it is dated on arrival: one
   * synced on a reconnect is then dated later than it happened, a message delivered in the same reconnect
   * counts as older, and the chat stays unlisted, its writes declined, until the next one.
   */
  private async markDeleted(
    store: ChatStateStore,
    sessionId: string,
    ids: string[],
    keys: Set<string>,
    twinsOf: Map<string, Set<string>>,
    deletedAtOf: (key: string) => number,
    reported?: (key: string) => void,
  ): Promise<void> {
    const clearCount = this.accountClears?.() ?? 0;
    const keyOf = new Map(ids.map(id => [id, this.stateKey(id)]));
    const marked = Promise.all(
      [...twinsOf].map(([key, twins]) => {
        const folded = store.fold(
          sessionId,
          key,
          [...twins].filter(k => !twinsOf.has(k)),
          { muteEndTime: null, archived: false, pinned: false, deletedAt: deletedAtOf(key), deletionFloor: null },
        );
        // Told as this chat's own row lands, not once the mapping table has been read and the other chats written: a
        // change of the chat after the deletion is told when its write lands behind this one, and must come after it.
        if (reported)
          void folded.then(
            () => {
              if ((this.accountClears?.() ?? 0) === clearCount) reported(key);
            },
            () => {
              if ((this.accountClears?.() ?? 0) === clearCount) reported(key);
            },
          );
        return folded;
      }),
    );
    const extra = await this.persistedExtraKeys(ids);
    await marked;
    if ((this.accountClears?.() ?? 0) !== clearCount) return;
    const missed = [...extra].filter(k => !keys.has(k) && !twinsOf.has(k));
    if (!missed.length) return;
    // A lid mapped to its phone while the table was read moves the chat's state key to the phone the table names: the
    // writes of the chat since went there, folding the deletion's row in ({@link keepFloor}, {@link persistChatState}).
    // The row is folded there rather than forgotten, so it keeps what they wrote, and when nothing was written it takes
    // the deletion over what the phone held before.
    const moved = new Map<string, string>();
    for (const [id, was] of keyOf) {
      const key = this.stateKey(id);
      if (key !== was && missed.includes(key)) moved.set(key, was);
    }
    await Promise.all([
      store.forget(
        sessionId,
        missed.filter(k => !moved.has(k)),
      ),
      ...[...moved].map(([key, was]) => store.fold(sessionId, key, [was], {}, false)),
    ]);
  }

  /**
   * Take in an action of the app-state sync (scripts/patch-baileys-sync-actions.js). A deletion is dated by
   * the newest message it covered, a system message included, else when it was made: one reported as a change waits for its
   * `chats.delete`, one of the sync after a link for the end of its resync, where Baileys emits nothing. Any
   * other change of a chat is noted with its time. One that was taken back says nothing of a chat: of these only a
   * contact's means something, that it was deleted from the address book, which leaves the name it gave itself.
   */
  noteSyncAction(action: SyncedAction): void {
    const { id, type } = action ?? {};
    if (!id || !type) return;
    if (action.removed) {
      const contact = type === 'contact' || type === 'lid_contact' ? this.contacts.get(id) : undefined;
      if (!contact?.name) return;
      this.contacts.set(id, { ...contact, name: undefined });
      this.noteFormerName(id, contact.name);
      return;
    }
    const at = typeof action.at === 'number' && action.at > 0 ? action.at : undefined;
    if (type === 'deleteChat') {
      const range = action.messageRange;
      const last = Math.max(
        this.toUnixSeconds(range?.lastMessageTimestamp),
        this.toUnixSeconds(range?.lastSystemMessageTimestamp),
      );
      const bound = last ? last * 1000 : at;
      if (bound === undefined) return;
      // No message of the newest covered second is newer than a deletion made a second or more after it.
      const ordered = !(last && at !== undefined && Math.floor(at / 1000) > last);
      const named = (range?.messages ?? []).flatMap(message => message?.key?.id ?? []);
      const covered = named.length ? new Set(named) : undefined;
      const dates = action.initial ? this.syncedDeletions : this.liveDeletions;
      dates.set(id, laterDate(dates.get(id), { bound, at, ordered, covered }));
      return;
    }
    if (!CHAT_ACTIONS.has(type)) return;
    // The route that clears a chat here reads what it cleared itself.
    if (type === 'clearChat' && at && !action.initial && !this.writingOwn(id, 'clear', at)) {
      this.dropUnread(id, { to: Math.floor(at / 1000) - 1 });
    }
    const key = this.stateKey(id);
    if (STATE_ACTIONS.has(type)) this.stateActed.set(key, true);
    // The echo of a write of this gateway is no change the account made of the chat, and nor is a reset: the chat a
    // deletion removed holds none of the state it clears, which the phone may write along with the deletion.
    if (
      at &&
      !action.reset &&
      (this.actedAt.get(key) ?? 0) < at &&
      !this.writingOwn(id, CHAT_ACTION_WRITES[type], at)
    ) {
      this.actedAt.set(key, at);
    }
  }

  /**
   * Apply the deletions that are the account's state ({@link noteSyncAction}), quietly, to the chats this
   * session holds, or holds a mute, archive or pin of that the library releases once the history completes (see
   * {@link hasStateAction}): the resync that brought them ended, or the socket did. A chat it holds nothing of has
   * nothing to hide in memory: its deletion is kept for a state of the chat that a collection synced later may bring
   * ({@link applyDroppedDeletion}) until it is applied, and weighed against the messages the table stores of it
   * ({@link weighStored}), which a restart lists the chat by. Each is weighed against every change of its chat that
   * resync reported, a later one meaning the chat was re-created since ({@link removeChats}).
   */
  settleSyncedDeletions(): void {
    const dates = this.syncedDeletions;
    if (!dates.size) return;
    this.syncedDeletions = new Map();
    const lidIndex = this.lidKeysByPhone();
    const held = [...dates.keys()].filter(
      id => this.holds(id, undefined, lidIndex) || this.hasStateAction(id, lidIndex),
    );
    const heldIds = new Set(held);
    const kept = new Map<string, ChatDeletionDate>();
    for (const [id, date] of dates) {
      if (heldIds.has(id)) continue;
      this.bygoneDeletions.set(id, date);
      kept.set(id, date);
    }
    this.removeChats(held, id => dates.get(id), true, undefined, lidIndex);
    this.weighStored(kept, true, lidIndex);
  }

  /**
   * Weigh dated deletions against the newest message the table stores of each chat. A session that started with no chat
   * (a first link seeds none of the stored messages) holds none of them, and the next restart seeds them again and lists
   * a chat by the newest, unless the row the deletion left is dated at least as late: the end of a deletion
   * ({@link noteSyncAction}) is older than a message of the gateway's own that the phone named, and a chat the session
   * held nothing of was kept in memory alone. Once the newest message stored under any spelling of each chat is read, the
   * ones the session's mappings pair and the ones only the mapping table does, the deletion is applied again with it among
   * the messages the session holds ({@link removeChats}): a message the deletion named dates the row, and a chat the
   * table holds a message of is given one. Applying a deletion twice is what the mark standing for the chat is for. Only
   * the newest message is looked at (and, when it shows nothing, the newest that shows something), as the listing seeds
   * it, so a message the deletion did not cover that sits behind a newer one it did cover is not seen.
   *
   * A chat re-created while the table was read is left as it is: it was given a record, a message of the second the
   * deletion ended in was observed after it, or an update waits for its message under the mark that stands for the chat.
   * So is every chat when the read fails, outlasts its budget, or is cut short by an unlink or a stop: each keeps the row
   * its first application gave it, and a chat the session holds nothing of, whose deletion was only kept, has none.
   */
  private weighStored(
    deletions: ReadonlyMap<string, ChatDeletionDate>,
    quiet: boolean,
    mappings?: Map<string, string[]>,
  ): void {
    const read = this.readStored;
    if (!read || !deletions.size || !this.chatStateStore || !this.sessionId) return;
    const lidIndex = mappings ?? this.lidKeysByPhone();
    // What the session holds as the deletions were applied: a record that comes after it, or a message of the deletion's
    // second observed after it, is the chat re-created while the table is read.
    const startOrder = this.messageOrder;
    const recordsAtStart = new Set([...this.chats.entries()].map(([key]) => key));
    const ids = [...deletions.keys()];
    void (async () => {
      const spellings = await this.persistedSpellings(ids, lidIndex);
      // A send is filed under the dialect it was addressed in, so a phone chat is asked for under both.
      const chatIds = [
        ...new Set(
          ids
            .flatMap(id => [...this.chatTwins(id, lidIndex), ...(spellings.get(id) ?? [])])
            .flatMap(k => [k, this.toNeutralJid(k)]),
        ),
      ];
      let rows: StoredChatPreview[];
      try {
        rows = await read(chatIds);
      } catch {
        // The table cannot be read: the date the row already has stands.
        return;
      }
      const newest = new Map<string, LastMessage>();
      // A message that shows something counts for the chat whichever spelling it is filed under, so the entry kept for the
      // chat, its newest row, carries it ({@link seedStoredPreviews}).
      const shownOfChat = new Map<string, ShownMessage[]>();
      for (const r of rows) {
        const key = this.toEngineJid(r.chatId);
        const shown = shownOf(r);
        if (shown) shownOfChat.set(key, [...(shownOfChat.get(key) ?? []), shown]);
        if ((newest.get(key)?.timestamp ?? -1) > r.timestamp) continue;
        newest.set(key, {
          key: { remoteJid: key, id: r.id, fromMe: r.fromMe },
          timestamp: r.timestamp,
          text: r.body ?? '',
          type: r.type,
          order: 0,
        });
      }
      // A chat the session's mappings do not pair with its other spelling has the rows of that one stand for it.
      for (const [id, others] of spellings) {
        const own = this.toEngineJid(id);
        for (const other of others) {
          const live = this.lastShown.get(other);
          const carried = [...(shownOfChat.get(other) ?? []), ...(live ? [live] : [])];
          if (carried.length) shownOfChat.set(own, [...(shownOfChat.get(own) ?? []), ...carried]);
          const row = newest.get(other);
          if (!row || (newest.get(own)?.timestamp ?? -1) >= row.timestamp) continue;
          newest.set(own, row);
        }
      }
      for (const [key, beneath] of shownOfChat) {
        const top = newest.get(key);
        if (top) newest.set(key, { ...top, beneath });
      }
      const lidIndexNow = this.lidKeysByPhone();
      // An update waits for the message it announces only while the mark that refused it stands for its chat
      // ({@link recordMessage}); a mark made now would drop it.
      const waiting = new Set(
        [...this.heldChatUpdates.values()]
          .filter(held => this.deletionMark(this.markKeys(held.chatId)) === held.mark)
          .flatMap(held => this.chatTwins(held.chatId, lidIndexNow)),
      );
      const weighed = ids.filter(id => {
        const date = deletions.get(id);
        const twins = this.chatTwins(id, lidIndexNow);
        if (!date || !twins.some(k => newest.has(k))) return false;
        // Re-created while the table was read. A message of it newer than the deletion is weighed by the deletion itself
        // ({@link usedSince}); a record, an update that waits for its message, and a message of the second the deletion
        // ended in that was observed since ({@link stillDeleted}) are not.
        const endSecond = Math.floor(date.bound / 1000);
        return !twins.some(k => {
          const last = this.lastMessages.get(k);
          return (
            (this.chats.has(k) && !recordsAtStart.has(k)) ||
            waiting.has(k) ||
            (date.ordered && !!last && last.order > startOrder && last.timestamp === endSecond)
          );
        });
      });
      if (weighed.length) this.removeChats(weighed, id => deletions.get(id), quiet, newest, lidIndexNow);
    })();
  }

  /**
   * The other spelling of each chat that only the mapping table pairs it with, for the chats the session's own mappings do
   * not pair: the phone of a lid chat, the lids of a phone chat ({@link markDeleted} forgets the rows under them the same
   * way). A table that cannot be read leaves the spellings the session knows.
   */
  /** Batch-lookup persisted cross-dialect keys for markDeleted. */
  private async persistedExtraKeys(ids: string[]): Promise<Set<string>> {
    const lidIds: string[] = [];
    const userParts: string[] = [];
    for (const id of ids) {
      const parsed = parseWaId(id);
      if (parsed.kind === 'lid') lidIds.push(id);
      else if (parsed.kind === 'user') userParts.push(parsed.userPart);
    }
    const { phonesByLid, lidsByPhone } = await this.batchPersistedLidLookups(lidIds, userParts);
    const extra = new Set<string>();
    for (const id of lidIds) {
      const phone = phonesByLid.get(userPart(id));
      if (phone && !this.mapsManyLids(userPart(phone))) extra.add(`${userPart(phone)}@s.whatsapp.net`);
    }
    for (const phone of userParts) {
      const lids = lidsByPhone.get(phone) ?? [];
      if (lids.length === 1 && !this.mapsManyLids(phone)) extra.add(`${lids[0]}@lid`);
    }
    return extra;
  }

  private async batchPersistedLidLookups(
    lidJids: string[],
    phoneParts: string[],
  ): Promise<{ phonesByLid: Map<string, string | null>; lidsByPhone: Map<string, string[]> }> {
    const phonesByLid = new Map<string, string | null>();
    const lidsByPhone = new Map<string, string[]>();
    const uniqueLids = [...new Set(lidJids.map(userPart))];
    const uniquePhones = [...new Set(phoneParts)];
    const store = this.lidStore;
    if (!store) return { phonesByLid, lidsByPhone };

    const lidTask =
      uniqueLids.length === 0
        ? Promise.resolve()
        : store.phonesForLidsPersisted
          ? store
              .phonesForLidsPersisted(uniqueLids)
              .then(map => {
                for (const lid of uniqueLids) phonesByLid.set(lid, map[lid] ?? null);
              })
              .catch(() => undefined)
          : Promise.all(
              lidJids.map(async jid => {
                try {
                  const phone = (await store.findPhoneForLid?.(jid)) ?? null;
                  phonesByLid.set(userPart(jid), phone);
                } catch {
                  // The table cannot be read; fall back to the session cache.
                }
              }),
            );

    const phoneTask =
      uniquePhones.length === 0
        ? Promise.resolve()
        : store.lidsForPhonesPersisted
          ? store
              .lidsForPhonesPersisted(uniquePhones)
              .then(map => {
                for (const phone of uniquePhones) lidsByPhone.set(phone, map[phone] ?? []);
              })
              .catch(() => undefined)
          : Promise.all(
              uniquePhones.map(async phone => {
                try {
                  const lids = (await store.findLidsForPhone?.(phone)) ?? [];
                  lidsByPhone.set(phone, lids);
                } catch {
                  // The table cannot be read; fall back to the session cache.
                }
              }),
            );

    await Promise.all([lidTask, phoneTask]);
    return { phonesByLid, lidsByPhone };
  }

  private async persistedSpellings(ids: string[], lidIndex: Map<string, string[]>): Promise<Map<string, string[]>> {
    const needLidPhone: string[] = [];
    const needPhoneLids: string[] = [];
    for (const id of ids) {
      const parsed = parseWaId(id);
      if (parsed.kind === 'lid' && !this.resolveConfirmedPhone(id)) {
        needLidPhone.push(id);
      } else if (parsed.kind === 'user' && !this.chatTwins(id, lidIndex).some(k => parseWaId(k).kind === 'lid')) {
        needPhoneLids.push(parsed.userPart);
      }
    }
    const { phonesByLid, lidsByPhone } = await this.batchPersistedLidLookups(needLidPhone, needPhoneLids);
    const result = new Map<string, string[]>();
    for (const id of ids) {
      const parsed = parseWaId(id);
      if (parsed.kind === 'lid' && !this.resolveConfirmedPhone(id)) {
        const phone = phonesByLid.get(parsed.userPart);
        if (phone && !this.mapsManyLids(userPart(phone))) result.set(id, [`${userPart(phone)}@s.whatsapp.net`]);
      } else if (parsed.kind === 'user' && !this.chatTwins(id, lidIndex).some(k => parseWaId(k).kind === 'lid')) {
        const lids = lidsByPhone.get(parsed.userPart) ?? [];
        // A phone the table maps to more than one lid is no one holder's chat ({@link markDeleted}).
        if (lids.length === 1)
          result.set(
            id,
            lids.map(lid => `${lid}@lid`),
          );
      }
    }
    return result;
  }

  /**
   * The deletion with the messages the phone is not known to hold counted among the ones it named: a message with no text,
   * of a type the gateway cannot read, that came after the end of the deletion and before it was made. The app state names
   * the messages the phone holds after that end, so one it does not name is taken to be one the phone never had, which
   * the gateway keeps all the same. A message of any other kind leaves the chat listed, as does one from after the
   * deletion was made, and so does one that shows something and that the deletion did not name, wherever it stands among
   * the messages of no text: those are left as they are then. A deletion that names no time it was made at is taken as it is.
   */
  private withUnshown(date: ChatDeletionDate | undefined, held: HeldMessage[]): ChatDeletionDate | undefined {
    const madeAt = date?.at;
    if (!date || madeAt === undefined) return date;
    const named = (m: HeldMessage) => !!m.id && date.covered?.has(m.id) === true;
    if (held.some(m => !m.unshown && !named(m) && m.timestamp * 1000 > date.bound)) return date;
    const unshown = held.flatMap(m =>
      m.unshown && m.id && !named(m) && m.timestamp * 1000 > date.bound && m.timestamp * 1000 <= madeAt ? m.id : [],
    );
    return unshown.length ? { ...date, covered: new Set([...(date.covered ?? []), ...unshown]) } : date;
  }

  /**
   * The messages the session holds of a chat under any spelling of it, and the ones `stored` stands for: the newest of
   * each kind it keeps, and the newest of them that shows something. What the stored rows behind an entry show is read
   * by {@link usedSince}, which a chat that holds one the deletion did not name is left to.
   */
  private heldMessages(
    id: string,
    stored?: ReadonlyMap<string, LastMessage>,
    lidIndex?: Map<string, string[]>,
  ): HeldMessage[] {
    const of = (m: LastMessage | undefined): HeldMessage[] =>
      m ? [{ id: m.key.id, timestamp: m.timestamp, unshown: m.type === 'unknown' && !m.text }] : [];
    const twins = this.ownTwins(id, lidIndex);
    return twins.flatMap(k => {
      const inbound = this.lastInbound.get(k);
      const shown = this.lastShown.get(k);
      return [
        ...of(this.lastMessages.get(k)),
        ...of(this.seededPreview(k, twins)),
        ...of(stored?.get(k)),
        ...(inbound ? [{ id: inbound.key.id, timestamp: inbound.timestamp, unshown: inbound.unshown === true }] : []),
        ...(shown ? [{ id: shown.id, timestamp: shown.timestamp, unshown: false }] : []),
      ];
    });
  }

  /**
   * The newest message a restart seeded for a spelling of a chat, unless this process has since heard one under any
   * spelling that shows something and is as new: that one is what the chat is gone by, as it would be had the process
   * not restarted, and the seeded one sits behind it, where a message the deletion did not name is not looked at.
   */
  private seededPreview(key: string, twins: string[]): LastMessage | undefined {
    const seeded = this.storedPreviews.get(key);
    if (!seeded) return undefined;
    const above = twins.some(twin => {
      const live = this.lastMessages.get(twin);
      return live !== undefined && !(live.type === 'unknown' && !live.text) && live.timestamp >= seeded.timestamp;
    });
    return above ? undefined : seeded;
  }

  /**
   * The socket that brought the app-state actions is gone. The deletions of a sync after a link still
   * running are applied (`settle`, not on a refused link, of whose account nothing is kept), and the dates
   * of deletions whose `chats.delete` its event buffer held are dropped: they would date another one. Those
   * kept for a chat the session holds nothing of stay in this store, as the collection that brings a state of it can
   * come on a later socket of the same link ({@link setLinkedAt}); a restart or an engine built anew loses them.
   */
  endSyncActions(settle: boolean): void {
    if (settle) this.settleSyncedDeletions();
    this.syncedDeletions = new Map();
    this.liveDeletions.clear();
  }

  /**
   * Whether the session holds anything of the chat: a record, a message or preview, or a persisted state, a row that
   * holds the floor of a deletion alone excepted. `stored` stands for the newest messages the table holds, which the
   * session did not seed ({@link weighStored}).
   */
  private holds(id: string, stored?: ReadonlyMap<string, LastMessage>, lidIndex?: Map<string, string[]>): boolean {
    const twins = this.ownTwins(id, lidIndex);
    if (
      twins.some(
        k => this.chats.has(k) || this.lastMessages.has(k) || this.storedPreviews.has(k) || stored?.has(k) === true,
      )
    ) {
      return true;
    }
    const state = this.chatState(id, twins, lidIndex);
    return state !== undefined && !holdsOnlyFloor(state);
  }

  /**
   * Whether the app state brought a mute, archive or pin of the chat. The event buffer holds such a state of a chat the
   * history does not carry and releases it later, for the session to keep as the account's state: it would list the
   * chat the account deleted, so the deletion is applied to hide it.
   */
  private hasStateAction(id: string, lidIndex?: Map<string, string[]>): boolean {
    return this.actionKeys(this.ownTwins(id, lidIndex)).some(k => this.stateActed.has(k));
  }

  /**
   * The keys an app-state action of a chat can have been noted under ({@link noteSyncAction}): its state key, and each
   * spelling of it as well, since the mapping of a lid to its phone can arrive in the middle of a sync and move the
   * state key of an action noted by the lid before it.
   */
  private actionKeys(twins: string[]): string[] {
    return [...new Set(twins.flatMap(k => [k, this.stateKey(k)]))];
  }

  /**
   * The fields of a chat update that still hold what an app-state action made before this device was linked set
   * ({@link syncActionOf}): the account's state. A field another update changed in the event buffer holds a value of
   * its own, which no longer matches the action's.
   */
  private setBeforeLink(record: Partial<Chat>): string[] {
    return Object.keys(record).filter(field => {
      const action = syncActionOf(record, field);
      return (
        action !== undefined &&
        this.madeBeforeLink(action.at, record.id, field) &&
        action.value === (record as Record<string, unknown>)[field]
      );
    });
  }

  /**
   * The mute, archive and pin of a record that still hold what an app-state action made after this device was linked
   * set: a change, however the record arrived ({@link setBeforeLink} is its counterpart).
   */
  private changedSinceLink(record: Partial<Chat>): ('muteEndTime' | 'archived' | 'pinned')[] {
    return (['muteEndTime', 'archived', 'pinned'] as const).filter(field => {
      const action = syncActionOf(record, field);
      return (
        typeof action?.at === 'number' &&
        action.at > 0 &&
        !this.madeBeforeLink(action.at, record.id, field) &&
        action.value === record[field]
      );
    });
  }

  /**
   * Whether an app-state action made before WhatsApp linked this device is dated `at`: the account's state, which a
   * collection first synced after the link's own sync (its key arrived late, or the wait for it timed out) replays as
   * live changes. Unknown either way, it is a change. `field` is what the action set: a chat update field, or `deletion`.
   */
  private madeBeforeLink(at: unknown, chatId: string | null | undefined, field: string): boolean {
    if (typeof at !== 'number' || at <= 0 || this.linkedAt === undefined || at >= this.linkedAt) return false;
    // The echo of a write of this gateway is dated by its own clock, which the phone's link time can be ahead of.
    return !this.writingOwn(chatId, field, at);
  }

  /**
   * Whether an action on this field of the chat, dated `at`, is the echo of a write of this gateway. The library dates the
   * echo when the write is made, by this machine's clock, and the echo carries that time however late it comes, so it is
   * the action dated within {@link OWN_ECHO_STAMP_MS} of the time a write started. An action of the account is dated by
   * the phone's clock and carries such a time by chance alone, whatever its distance from the write: the write's own
   * resync brings in the account's pending actions of the field, which are no echo. Read by the keys the write was noted
   * under, which an echo carries exactly: the one it is keyed to, and the state key of the chat, which a spelling of it
   * other than the one written to resolves to. That key is shared by the chats of a phone that two lids hold, where the
   * other holder's action is no echo.
   */
  private writingOwn(chatId: string | null | undefined, field: string, at: number): boolean {
    if (!chatId || !this.ownWrites.size) return false;
    const echoOf = (key: string): boolean =>
      this.ownWrites.get(ownWriteKey(field, key))?.some(start => at >= start && at <= start + OWN_ECHO_STAMP_MS) ??
      false;
    if (echoOf(chatId)) return true;
    const state = this.stateKey(chatId);
    return state !== chatId && echoOf(state) && !this.phoneOfManyLids([state]);
  }

  /**
   * The event buffer takes an update that follows a chat's deletion in one flush for the chat's re-creation, and drops
   * the deletion, whose date this store still holds ({@link noteSyncAction}); it does so for an update of the very id
   * the deletion names, and keeps the deletion for any other spelling of the chat, whose own event then dates it. A
   * deletion {@link removeChats} dropped, of a chat the session held nothing of, waits under any spelling for the
   * state of the chat a later flush brings, the latest of the spellings' deletions dating it. An update that only
   * app-state actions made, none of them setting a state after the deletion was made ({@link newestAction}),
   * re-creates nothing, and neither does that of a message the deletion covered: the deletion is applied, as though
   * its `chats.delete` had come. A deletion reported as a change is applied by the first such update, and its date
   * stays for its own event, which the buffer can still send after an update it released ahead of its window and which
   * applies it once more, to the mark that update left; a waiting one is dropped once the session holds something of
   * the chat, which then is no longer the one it deleted. An update made of the echoes of the gateway's own writes
   * alone applies it as well.
   *
   * Answers when the deletion it weighed was made, if any: what an action made at or before that time set was reset by
   * it, whether or not it was applied, which the update that goes on to re-create the chat must not bring back
   * ({@link withoutStatesBeforeDeletion}). A deletion reported as a change is weighed for any update of its chat, one a
   * message made as well.
   */
  private applyDroppedDeletion(r: Partial<Chat>, lidIndex?: Map<string, string[]>): number | undefined {
    if (!r.id || (!this.liveDeletions.size && !this.bygoneDeletions.size)) return undefined;
    const newest = this.newestAction(r);
    const live = this.liveDeletions.get(r.id);
    if (live) {
      const at = this.toUnixSeconds(r.conversationTimestamp);
      const isNamed = !!live.covered?.has(r.messages?.[0]?.message?.key?.id ?? '');
      // One that tells no time re-creates nothing either, but where it counts messages that came with it.
      const isOlder = at ? at * 1000 <= live.bound : !((r.unreadCount ?? 0) > 0);
      const isBefore = newest === undefined ? isNamed || isOlder : (live.at ?? -1) >= newest;
      if (!live.applied && isBefore) {
        live.applied = true;
        this.removeChats([r.id], () => live);
      } else if (!live.applied && at * 1000 > live.bound) {
        this.keepFloorOfUnapplied(r.id, live, undefined, lidIndex, { key: r.id, at });
        this.resetStatesBefore(r.id, live.at, lidIndex, this.madeBeforeLink(live.at, r.id, 'deletion'));
        this.readDeleted(r.id, live, lidIndex);
      }
      return live.at;
    }
    // A kept deletion is looked up under every spelling of the chat, a walk of the lid mappings for a phone: it is spent
    // on the updates an action made alone.
    if (newest === undefined) return undefined;
    const twins = this.ownTwins(r.id, lidIndex);
    let kept: { id: string; date: ChatDeletionDate } | undefined;
    for (const id of twins) {
      const date = this.bygoneDeletions.get(id);
      if (date && (!kept || (date.at ?? 0) > (kept.date.at ?? 0))) kept = { id, date };
    }
    if (!kept) return undefined;
    const { id, date } = kept;
    if (date.at === undefined || date.at < newest) return date.at;
    for (const twin of twins) this.bygoneDeletions.delete(twin);
    if (!this.holds(id)) this.removeChats([id], () => date);
    return date.at;
  }

  /**
   * An update that is of no message of its own, as of a pin, re-creates nothing, and the filter leaves nothing of it: a
   * deletion the event buffer dropped for it is applied all the same.
   */
  weighDeletion(id: string): void {
    this.applyDroppedDeletion({ id });
  }

  /**
   * What a deletion covered is gone from a chat that it does not remove, as the chat was used after it: none of it is
   * unread, however late it comes, and a mark made before the deletion went with it.
   */
  private readDeleted(id: string, date: ChatDeletionDate, lidIndex?: Map<string, string[]>): void {
    const named = date.covered?.size ? date.covered : undefined;
    this.dropUnread(id, { to: Math.floor(date.bound / 1000), named, ordered: date.ordered && !!named }, lidIndex);
    for (const key of new Set(this.ownTwins(id, lidIndex))) {
      this.recount(key, tally => {
        const markedAt = tally.marked && (tally.marked.madeAt ?? tally.marked.at * 1000);
        if (markedAt !== undefined && markedAt <= (date.at ?? Infinity)) tally.marked = undefined;
      });
    }
  }

  /** The messages the account deleted, with the chat or by clearing it, are not unread, however late they come. */
  private dropUnread(id: string, deleted: NonNullable<Tally['deleted']>, lidIndex?: Map<string, string[]>): void {
    for (const key of new Set(this.ownTwins(id, lidIndex))) {
      this.tallyOf(key);
      this.recount(key, tally => {
        for (const [messageId, { at }] of tally.unread) {
          if (isGone(deleted, messageId, at)) tally.unread.delete(messageId);
        }
        if (tally.keptTo <= deleted.to) tally.kept = 0;
        if (deleted.to >= (tally.deleted?.to ?? 0)) tally.deleted = deleted;
      });
    }
  }

  /**
   * The update without the fields an app-state action set at or before the chat's deletion was made, and the update's own
   * fields when none is left. The deletion reset a mute, archive or pin, and an action made before it was made on a chat
   * that no longer exists: it must not show on the chat a state made since re-created, however late the flush that brings
   * it, nor ahead of that state in the same update ({@link stillDeleted}). The deletion is the latest of the one the mark
   * standing for the chat, cleared or not, holds the made time of and `weighed`, which {@link applyDroppedDeletion}
   * answers. A field no action dated, or that a message changed since its action set it, is the message's own and stays,
   * an unread count without the stamp of the mark or its undo ({@link unreadAfter}).
   */
  private withoutStatesBeforeDeletion(r: Partial<Chat>, weighed: number | undefined): Partial<Chat> | undefined {
    const stamps = Object.keys(r).flatMap(field => {
      const at = field === 'id' || field === 'conditional' ? undefined : actionTimeOf(r, field);
      return at !== undefined ? [[field, at] as const] : [];
    });
    const markedAt = Number(syncActionOf(r, 'unreadCount')?.at ?? Infinity);
    if ((!stamps.length && markedAt === Infinity) || !r.id) return r;
    const madeAt = Math.max(weighed ?? 0, this.deletionMark(this.markKeys(r.id))?.madeAt ?? 0);
    const stale = stamps.filter(([, at]) => at <= madeAt).map(([field]) => field);
    if (!stale.length && markedAt > madeAt) return r;
    const kept: Partial<Chat> & Record<symbol, unknown> = { ...r };
    for (const field of stale) delete kept[field as keyof Chat];
    if (markedAt <= madeAt) delete kept[Symbol.for('openwa.sync-action.unreadCount')];
    return Object.keys(kept).some(field => field !== 'id' && field !== 'conditional') ? kept : undefined;
  }

  /**
   * The time of the newest state an app-state action set in the update, when actions set every field of it: what the
   * account changed, and not a message or a count the library merged in ({@link actionTimeOf}). A field that is the echo
   * of a write of this gateway ({@link writingOwn}) is left out, as the account changed nothing by it, and so is one a
   * reset: a mute, archive, pin or read cleared is what a deletion leaves, which a phone may write with it, dated after
   * it, and proves no chat. An update made of such fields alone answers 0, no time any change of a chat is later than.
   */
  private newestAction(r: Partial<Chat>): number | undefined {
    const fields = Object.keys(r).filter(field => field !== 'id' && field !== 'conditional');
    if (!fields.length) return undefined;
    let newest = 0;
    for (const field of fields) {
      const at = actionTimeOf(r, field);
      if (at === undefined) return undefined;
      if ((r as Record<string, unknown>)[field] && !this.writingOwn(r.id, field, at)) newest = Math.max(newest, at);
    }
    return newest;
  }

  /**
   * The fields of an update that app-state actions set, each still holding what its action set, apart from the others,
   * which a message or a count the event buffer merged in made. Undefined unless the update is both.
   */
  private actionPartOf(r: Partial<Chat>): Partial<Chat> | undefined {
    const fields = Object.keys(r).filter(field => field !== 'id' && field !== 'conditional');
    const acted = fields.filter(field => actionTimeOf(r, field) !== undefined);
    if (!r.id || !acted.length || acted.length === fields.length) return undefined;
    const part: Partial<Chat> = { id: r.id };
    for (const field of acted) {
      Object.assign(part, { [field]: r[field as keyof Chat] });
      Object.assign(part, { [Symbol.for(`openwa.sync-action.${field}`)]: syncActionOf(r, field) });
    }
    return part;
  }

  /**
   * Whether an update of a chat the mark deleted is a state an app-state action set after the deletion was made,
   * which a flush later than the deletion's can bring: the action was made on a chat that existed, as a message newer
   * than the deletion is sent to one. The echo of a write of this gateway is no such state, nor is a reset.
   */
  private actedSince(mark: DeletionMark, update: Partial<Chat> | undefined): boolean {
    if (!update || mark.madeAt === undefined) return false;
    const acted = this.newestAction(update);
    return acted !== undefined && acted > mark.madeAt;
  }

  /** The date the app state gave a deletion reported as a change, taken by the event of that deletion: used once. */
  private takeLiveDeletion(id: string): ChatDeletionDate | undefined {
    const date = this.liveDeletions.get(id);
    if (date) this.liveDeletions.delete(id);
    return date;
  }

  /**
   * How the chat was used after a dated deletion, so that it did not cover the chat as it is: a message of it held here
   * is newer than the newest one the deletion covered, or a change of it was made after the deletion. Null when it was not.
   */
  private usedSince(
    id: string,
    date: ChatDeletionDate,
    stored?: ReadonlyMap<string, LastMessage>,
    lidIndex?: Map<string, string[]>,
  ): 'message' | 'state' | null {
    const twins = this.ownTwins(id, lidIndex);
    // A message the deletion named is covered, though it can be newer than the end of its range: the range ends at the
    // newest message the phone itself received or sent, and names the ones a linked device sent.
    // The newest message of a contact too: a covered send newer than the end takes the preview, though the contact's is
    // newer than the deletion. So is what the stored rows behind an entry show ({@link LastMessage.beneath}), which a
    // covered send of the other spelling of the chat can stand above.
    const newest = Math.max(
      0,
      ...twins.flatMap(k => {
        const seeded = this.seededPreview(k, twins);
        return [
          ...[this.lastMessages.get(k), seeded, this.lastInbound.get(k), stored?.get(k)].map(m =>
            !m || (m.key.id && date.covered?.has(m.key.id)) ? 0 : m.timestamp,
          ),
          ...[seeded, stored?.get(k)].flatMap(m =>
            (m?.beneath ?? []).map(shown => (date.covered?.has(shown.id) ? 0 : shown.timestamp)),
          ),
        ];
      }),
    );
    if (newest * 1000 > date.bound) return 'message';
    // One that is still being processed is not recorded: the chat's record names the last, and its count holds the others.
    const isNewer = (messageId: string | null | undefined, at: number): boolean =>
      at * 1000 > date.bound && !date.covered?.has(messageId ?? '');
    const isUnderWay = twins.some(k => {
      const last = this.chats.get(k)?.messages?.[0]?.message;
      return (
        isNewer(last?.key?.id, this.toUnixSeconds(last?.messageTimestamp)) ||
        [...(this.tallies.get(k)?.unread ?? [])].some(([messageId, { at }]) => isNewer(messageId, at))
      );
    });
    if (isUnderWay) return 'message';
    const at = date.at;
    return at !== undefined && this.actionKeys(twins).some(k => (this.actedAt.get(k) ?? 0) > at) ? 'state' : null;
  }

  /**
   * The date (epoch ms) at or before which a message of the chat is the deleted chat's, null when the chat was never
   * deleted: when WhatsApp deleted it, as this process saw it or, failing that, as the chat's persisted state under any
   * spelling holds it, and once a message has re-created the chat, the floor that deletion left
   * ({@link recreatedAtOf}). A message sent at or before it belongs to the deleted chat, whether or not a state an
   * app-state action made after the deletion has made the chat exist again in this process: it holds no message since,
   * and the date remains the floor of its messages, on its row too. A contact's message is told by the deletion's own
   * date, which can be earlier than this one when the deletion named a later send of this session's own
   * ({@link removeChats}). The time an action is told against is the one the app state gave for the deletion, and is
   * not persisted: after a restart only the date is, and a state made after the deletion neither re-creates the chat
   * nor lists it again, as the deletions kept for a state that a collection syncs late are lost too
   * ({@link bygoneDeletions}).
   */
  chatDeletedAt(chatId: string): number | null {
    const recordIds = this.chatTwins(chatId);
    const keys = this.stateKeys(chatId, recordIds);
    const st = this.chatState(chatId, recordIds);
    return this.deletedAtOf(keys, st?.deletedAt) ?? this.recreatedAtOf(keys, st?.deletionFloor);
  }

  /** The deletion the readers go by: this process's own record of it when there is one, else the persisted mark. */
  private deletedAtOf(keys: string[], persisted: number | null | undefined): number | null {
    const mark = this.deletionMark(keys);
    if (mark) return mark.cleared ? null : deletedTime(mark);
    return persisted ?? null;
  }

  /**
   * The date of a deletion a message has re-created the chat since, as this process saw it or, failing that, as the
   * chat's persisted state holds it: the floor of the chat's messages under every spelling, which a message of
   * another spelling that sits at or before it is held to be the deleted chat's. Only a chat that can be told under a
   * second spelling has one, and not a phone the cache maps to more than one lid, which belongs to no one chat
   * ({@link timerKeys}): the floor of one holder's deletion is none of the other's. Each holder's lid holds its own
   * ({@link floorKeys}).
   */
  private recreatedAtOf(keys: string[], persisted: number | null | undefined): number | null {
    const own = this.floorKeys(keys);
    if (!own.length || !canBeTwinned(own[0])) return null;
    const mark = this.deletionMark(own);
    const floor = own === keys ? persisted : this.persistedFloor(own[0]);
    return mark ? (mark.cleared ? (mark.floor ?? deletedTime(mark)) : null) : (floor ?? null);
  }

  /**
   * The keys whose marks and rows hold the floor of a chat: all of them, but for a lid whose phone is mapped to more than
   * one lid only its own, as the phone's are shared by the holders, and none for such a phone itself.
   */
  private floorKeys(keys: string[]): string[] {
    if (!this.phoneOfManyLids(keys)) return keys;
    return parseWaId(keys[0]).kind === 'lid' ? [keys[0]] : [];
  }

  /** The floor the persisted row under this very key holds. */
  private persistedFloor(key: string | undefined): number | null | undefined {
    return key && this.sessionId ? this.chatStateStore?.get(this.sessionId, key)?.deletionFloor : undefined;
  }

  /**
   * The date of the deletion of a chat that a state an app-state action made after it has re-created without a message,
   * the floor of its messages: as the mark this process holds tells it, else as a persisted row holding a state beside
   * the date does ({@link stateRecreation}). Null for any other chat.
   */
  private stateRecreatedAt(keys: string[]): number | null {
    const mark = this.deletionMark(keys);
    if (mark) return mark.recreated && !mark.cleared ? deletedTime(mark) : null;
    const store = this.chatStateStore;
    const sid = this.sessionId;
    const row = store && sid ? mergeTwinStates(keys.flatMap(k => store.get(sid, k) ?? [])) : undefined;
    return row?.deletedAt && this.recreatedByState(keys, row) ? row.deletedAt : null;
  }

  /**
   * Whether a state action re-created the chat since its deletion, as its rows say ({@link stateRecreation}): a holder of
   * a reassigned number by its own row, as the phone's is shared ({@link floorKeys}).
   */
  private recreatedByState(keys: string[], merged: ChatStateValue | undefined): boolean {
    const own = this.floorKeys(keys);
    if (own === keys || !own.length) return stateRecreation(merged);
    return stateRecreation(this.sessionId ? this.chatStateStore?.get(this.sessionId, own[0]) : undefined);
  }

  /** The mark of the chat's latest deletion: two stand when the lid and the phone were not paired as it was made. */
  private deletionMark(keys: string[]): DeletionMark | undefined {
    let latest: DeletionMark | undefined;
    for (const key of keys) {
      const mark = this.deletionMarks.get(key);
      if (mark && (!latest || mark.at > latest.at || (mark.at === latest.at && mark.order > latest.order))) {
        latest = mark;
      }
    }
    return latest;
  }

  /**
   * Whether the chat is marked deleted for a message or chat update dated `timestamp` (epoch seconds, 0
   * for none). A message newer than the deletion re-creates the chat on WhatsApp, as a new chat: the answer is false,
   * and the date stays as the floor of the chat's messages, in the mark and on the row ({@link keepFloor}), which the
   * listing holds against the rows of the chat's other spellings ({@link toNeutralChat}). So does a state an app-state
   * action set after the deletion was made (`update` is the chat update carrying it, see {@link actedSince}), as far as
   * the chat's state goes: the answer is false for it and for the updates of the chat's state that follow, a reset
   * among them, but the mark and its row stay, as the floor of the messages the chat has none newer than (see
   * {@link chatDeletedAt}). The state is told by a mark this process holds, which carries the time the deletion was
   * made; a row read back after a restart holds the deletion's date alone and refuses by time. Only the rows a mark can
   * sit under are read, the state key and the lids the jid and the persisted table name: an empty index skips the scan
   * of this session's mappings, too slow to run for each of the thousands of messages a first sync records.
   */
  private stillDeleted(
    jid: string,
    timestamp: number,
    order?: number,
    messageId?: string,
    update?: Partial<Chat>,
  ): boolean {
    const store = this.chatStateStore;
    const sid = this.sessionId;
    if (!store || !sid) return false;
    const lookup = this.markKeys(jid);
    const mark = this.deletionMarkOf(jid, lookup);
    if (mark) {
      // A message the deletion named belongs to the chat it deleted, whatever time it carries and whenever it comes.
      if (messageId && mark.covered.has(messageId)) return true;
      if (mark.cleared) return this.beforeDeletionSecond(lookup, timestamp, Math.min(mark.at, mark.floor ?? mark.at));
      // A live message observed after the deletion is newer than it, also within the deletion's own second.
      const observedAfter =
        mark.ordered && order !== undefined && order > mark.order && timestamp === Math.floor(mark.at / 1000);
      if (timestamp * 1000 <= mark.at && !observedAfter) {
        // A state the account made after the deletion was made on a chat that existed. The chat holds no message since,
        // so the mark stays as the floor of its messages, and the updates of its state that follow, a reset among them,
        // apply to it: one of a message at or before the deletion does not.
        if (!mark.recreated && this.actedSince(mark, update)) {
          mark.recreated = true;
          // Kept on the row too, behind the deletion's own write under whichever of its keys it went: a restart reads
          // the chat by that pair. A holder of a reassigned number keeps both dates on its own row, which a later write
          // of the phone's row cannot part.
          const key = this.stateKey(jid);
          const shared = this.sharedPhoneOf(jid);
          const date = deletedTime(mark);
          void store.fold(
            sid,
            key,
            mark.stateKeys.filter(k => k !== key && k !== shared),
            shared ? { deletedAt: date, deletionFloor: date } : { deletionFloor: date },
          );
        }
        return !mark.recreated || timestamp !== 0 || !!messageId;
      }
      mark.cleared = true;
      mark.floor = Math.min(deletedTime(mark), timestamp * 1000 - 1);
      // Named rather than read back: the mark may not have reached the store yet, and the writes queue behind it.
      this.keepFloor(store, sid, jid, [...new Set([...mark.stateKeys, ...lookup])], mark.floor, mark.recreated);
      return false;
    }
    const rows = lookup.flatMap(k => {
      const value = store.get(sid, k);
      return value ? [{ k, value }] : [];
    });
    const merged = mergeTwinStates(rows.map(r => r.value));
    const deletedAt = merged?.deletedAt;
    if (!deletedAt) {
      const own = this.floorKeys(lookup);
      return this.beforeDeletionSecond(
        lookup,
        timestamp,
        own === lookup ? merged?.deletionFloor : this.persistedFloor(own[0]),
      );
    }
    // The mark resets the state it writes, so a state beside the date is one a state action made after the deletion
    // re-created the chat with, which a restart left in its row alone: the updates of its state that follow apply, as
    // they do while the mark stands, and a message keeps it.
    const stated = this.recreatedByState(lookup, merged);
    if (timestamp * 1000 <= deletedAt) return !stated || timestamp !== 0 || !!messageId;
    // A lid whose phone is mapped to more than one lid takes the floor of its own row's deletion alone: the one it reads
    // under the phone may be another holder's.
    const own = this.floorKeys(lookup);
    const floor = own === lookup || !own.length ? deletedAt : (rows.find(r => r.k === own[0])?.value.deletedAt ?? null);
    this.keepFloor(
      store,
      sid,
      jid,
      rows.map(r => r.k),
      floor,
      stated,
    );
    return false;
  }

  /**
   * Whether something dated `timestamp` (epoch seconds, 0 for none) falls in a second that ends at or before the deletion
   * `date` (epoch ms) of a chat that a message has since re-created: it is the deleted conversation's whenever it comes,
   * as a history record or a late delivery. The second the deletion falls in is left out, which a message after the
   * deletion can share. Not for a phone the cache maps to more than one lid ({@link floorKeys}): its chats are the
   * holders' own, and the date is one holder's.
   */
  private beforeDeletionSecond(keys: string[], timestamp: number, date: number | null | undefined): boolean {
    return !!date && timestamp !== 0 && timestamp * 1000 + 999 <= date && this.floorKeys(keys).length > 0;
  }

  /**
   * A message re-created a chat a deletion of the date `floor` had removed. Its rows no longer hold the deletion, and
   * the date stays as the floor of the chat's messages, on the row under its state key ({@link recreatedAtOf}). A chat
   * that holds the state an app-state action made since keeps it, its rows folded onto that key; any other starts
   * clean, whatever its spellings' rows held, and its one row holds the floor alone. A group or a channel, which has no
   * other spelling, keeps it too: an update from before the deletion is refused after a restart as well
   * ({@link beforeDeletionSecond}).
   */
  private keepFloor(
    store: ChatStateStore,
    sid: string,
    jid: string,
    keys: string[],
    floor: number | null,
    keepState: boolean,
  ): void {
    const key = this.stateKey(jid);
    // The phone row of a lid whose phone is mapped to more than one lid is read by every holder, and keeps its state.
    // A deletion on it goes only when this process saw it made of this holder's chat, while the two spellings were one:
    // its mark is then the lid's own. Otherwise it may be the other holder's, and stays.
    const shared = this.sharedPhoneOf(jid);
    if (shared) {
      keys = keys.filter(k => k !== shared);
      const own = this.deletionMarks.get(key);
      // Queued behind the deletion's own write, so neither a write still waiting nor a row the cache dropped is missed.
      if (own && own === this.deletionMarks.get(shared)) {
        void store.remember(sid, shared, { deletedAt: null, deletionFloor: null }, false);
      }
    }
    if (keepState) {
      void store.fold(
        sid,
        key,
        keys.filter(k => k !== key),
        { deletedAt: null, deletionFloor: floor },
      );
      return;
    }
    void store.forget(sid, keys);
    // The row clears the date itself: a forget the table refused must not leave the chat deleted after a restart.
    void store.remember(sid, key, { deletedAt: null, deletionFloor: floor });
  }

  /**
   * A deletion this session knows of and does not apply, as the chat holds a message from after the range it covered
   * ({@link usedSince}, {@link applyDroppedDeletion}). What it covered is gone from the phone all the same. When a
   * spelling of the contact holds something, and nothing but what the deletion removed, it would stay listed beside the
   * spelling the later message re-created the chat under ({@link toNeutralChat}): the end of the range, or the time of
   * the latest send the deletion named when that is later, is then kept as the floor of the chat's messages, as when a
   * message re-created a chat the deletion removed ({@link keepFloor}), and held below the earliest of the messages since
   * that this session holds for the chat. `current` is the spelling known to hold the later message, and when it is. Not for a chat that
   * cannot be told under two spellings, nor for a deletion made before the device was linked, which a late-synced
   * collection replays for chats this gateway never held, nor for a chat that stands deleted. The floor an earlier
   * deletion of the chat left is never lowered, and the mark that holds it, which is read before the row, takes this
   * one's too.
   */
  private keepFloorOfUnapplied(
    id: string,
    date: ChatDeletionDate,
    stored?: ReadonlyMap<string, LastMessage>,
    lidIndex?: Map<string, string[]>,
    current?: { key: string; at: number },
  ): void {
    const store = this.chatStateStore;
    const sid = this.sessionId;
    const key = this.stateKey(id);
    if (!store || !sid || !canBeTwinned(key) || this.madeBeforeLink(date.at, id, 'deletion')) return;
    const twins = this.ownTwins(id, lidIndex);
    const mark = this.deletionMark(this.markKeys(id));
    const held = this.chatState(id, twins, lidIndex);
    if (held?.deletedAt || (mark && !mark.cleared)) return;
    let stale = false;
    let named = 0;
    let cap = current ? current.at * 1000 - 1 : Infinity;
    for (const k of twins) {
      const times = this.heldTimes(k, date, stored);
      named = Math.max(named, times.named * 1000);
      if (times.fresh * 1000 > date.bound) cap = Math.min(cap, times.since * 1000 - 1);
      else if (k !== current?.key && (times.fresh || times.named)) stale = true;
    }
    if (!stale) return;
    const floor = Math.min(Math.max(date.bound, named), cap);
    // The row can be behind a write still queued, which the mark holds the value of.
    const standing = Math.max(held?.deletionFloor ?? 0, mark?.floor ?? 0);
    if (mark) {
      mark.at = Math.max(mark.at, floor);
      mark.floor = Math.max(mark.floor ?? 0, floor);
    }
    if (standing < floor) void store.remember(sid, key, { deletionFloor: floor });
  }

  /**
   * A deletion this session does not apply, as the chat was used after it ({@link usedSince}), was still made on the chat:
   * a mute, archive or pin an app-state action set at or before `madeAt` is gone from the chat the phone shows, and is
   * reset here too. Told by the time of the action that set each field, which the chat's records carry while this
   * process holds them ({@link actionTimeOf}): a state whose action time is not known, as after a restart, stays.
   * `quiet` reports nothing, for a deletion that is the account's state ({@link removeChats}).
   */
  private resetStatesBefore(
    id: string,
    madeAt: number | undefined,
    lidIndex: Map<string, string[]> | undefined,
    quiet: boolean,
  ): void {
    if (madeAt === undefined) return;
    const records = this.ownTwins(id, lidIndex).flatMap(k => this.chats.get(k) ?? []);
    const reset: Partial<Chat> = {};
    for (const field of ['muteEndTime', 'archived', 'pinned'] as const) {
      const times = records.flatMap(c => (c[field] ? (actionTimeOf(c, field) ?? []) : []));
      if (times.length && Math.max(...times) <= madeAt)
        Object.assign(reset, { [field]: field === 'archived' ? false : null });
    }
    if (!Object.keys(reset).length) return;
    for (const c of records) this.chats.set(c.id!, { ...c, ...reset });
    // A first-sync write changes a row that exists and reports nothing.
    this.persistChatState(id, { id, ...reset }, lidIndex, quiet ? 'firstSync' : 'live');
  }

  /**
   * What a spelling of a chat holds, as the times (epoch seconds) of the newest message the deletion did not name, of the
   * earliest of them after the range it covered, and of the newest one it did name. The chat record's time counts unless
   * a send the deletion named explains it: the record is dated by the chat's latest message, which a named send can be,
   * and its message names the time only when it is dated by it, as a later update that carries a time alone leaves the
   * message of an earlier one in the record. The newest message of a contact is read apart from the newest message of the
   * chat, which a named send can stand above.
   */
  private heldTimes(
    key: string,
    date: ChatDeletionDate,
    stored?: ReadonlyMap<string, LastMessage>,
  ): { fresh: number; since: number; named: number } {
    let fresh = 0;
    let since = Infinity;
    let named = 0;
    const take = (id: string | null | undefined, timestamp: number) => {
      if (id && date.covered?.has(id)) {
        named = Math.max(named, timestamp);
        return;
      }
      fresh = Math.max(fresh, timestamp);
      if (timestamp * 1000 > date.bound) since = Math.min(since, timestamp);
    };
    const rows = [this.storedPreviews.get(key), stored?.get(key)];
    for (const m of [this.lastMessages.get(key), this.lastInbound.get(key), ...rows])
      if (m) take(m.key.id, m.timestamp);
    for (const m of rows) for (const shown of m?.beneath ?? []) take(shown.id, shown.timestamp);
    const record = this.chats.get(key);
    const recorded = this.toUnixSeconds(record?.conversationTimestamp);
    if (recorded > named) {
      const own = record?.messages?.[0]?.message;
      take(this.toUnixSeconds(own?.messageTimestamp) === recorded ? own?.key?.id : undefined, recorded);
    }
    return { fresh, since, named };
  }

  /** Whether the chat's standing deletion named the message: it is the deleted chat's, whatever time it carries. */
  private deletionCovers(jid: string, messageId: string): boolean {
    const mark = messageId ? this.deletionMark(this.markKeys(jid)) : undefined;
    return !!mark && !mark.cleared && mark.covered.has(messageId);
  }

  /**
   * The mark of the chat's own deletion. A lid whose phone is mapped to more than one lid reads a mark under the phone as
   * it reads the phone's row, which another holder's chat shares: a message of this chat re-creates this chat alone.
   */
  private deletionMarkOf(jid: string, lookup = this.markKeys(jid)): DeletionMark | undefined {
    return this.deletionMark(this.sharedPhoneOf(jid) ? [lookup[0]] : lookup);
  }

  /** The keys a deletion of the chat can be marked under: its state key and the lids its rows can sit under. */
  private markKeys(jid: string): string[] {
    return this.stateKeys(jid, [jid]);
  }

  addLidMappings(mappings: { lid?: string; pn?: string }[] = [], isReported = true): void {
    for (const m of mappings) {
      if (m.lid && m.pn) {
        this.mapLid(m.lid, m.pn, isReported);
        this.persistLidMapping(m.lid, m.pn, isReported);
      }
    }
  }

  /** Map a lid key to its phone in {@link lidToPn} (confirmed) or {@link displayLidToPn} (unreported display-only). */
  private mapLid(lid: string, pn: string, isReported = true): void {
    // A person who moves to another number takes the former names of the old one along.
    const left = userPart(this.lidToPn.get(lid) ?? this.displayLidToPn.get(lid) ?? pn);
    if (left !== userPart(pn)) {
      this.addFormerNames(`${userPart(lid)}@lid`, this.formerNames.get(`${left}@s.whatsapp.net`) ?? []);
    }
    if (!isReported) {
      if (!this.lidToPn.has(lid)) this.displayLidToPn.set(lid, pn);
      return;
    }
    this.displayLidToPn.delete(lid);
    const before = this.lidToPn.get(lid);
    if (before !== undefined) this.unindexLid(lid, before);
    this.lidToPn.set(lid, pn);
    const phone = userPart(pn);
    this.lidsOfPhone.set(phone, (this.lidsOfPhone.get(phone) ?? new Set<string>()).add(lid));
  }

  private unindexLid(lid: string, pn: string): void {
    const phone = userPart(pn);
    const lids = this.lidsOfPhone.get(phone);
    lids?.delete(lid);
    if (lids && !lids.size) this.lidsOfPhone.delete(phone);
  }

  /**
   * Whether the phone (digits) is mapped to more than one lid, by this session's mappings or the persisted table, as
   * {@link phoneOfManyLids} finds it: a reassigned number, whose holders' chats are each their own.
   */
  mapsManyLids(phone: string): boolean {
    const lids = new Set([...(this.lidsOfPhone.get(phone) ?? [])].map(lid => userPart(lid)));
    for (const lid of this.lidStore?.lidsForPhone(phone) ?? []) lids.add(lid);
    return lids.size > 1;
  }

  /** The phone key of a lid chat whose phone is mapped to more than one lid ({@link mapsManyLids}), else undefined. */
  private sharedPhoneOf(jid: string): string | undefined {
    return this.stateKeyOf(jid).shared;
  }

  /**
   * Learn lid->pn mappings from an inbound message key (#362). Baileys v7 replaced the 6.7.x
   * `senderLid`/`senderPn`/`participantLid`/`participantPn` fields with `remoteJidAlt` (DM) and
   * `participantAlt` (group) — the "Alt" is always the other dialect of the same field
   * (`remoteJid`/`participant`): if one side is `@lid`, the Alt is the phone JID, and vice versa. This
   * is still the only place a fresh `@lid` sender's number is revealed on the message key itself; the
   * pairs flow through addLidMappings, so they also write through to the persistent table.
   */
  recordKeyLidMappings(
    key: Pick<WAMessageKey, 'remoteJid' | 'remoteJidAlt' | 'participant' | 'participantAlt' | 'fromMe'>,
  ): void {
    // On a status or broadcast-list message `remoteJidAlt` is the SENDER's other dialect (Baileys fills
    // it for every non-group chat), so it pairs with `participant`, not with the `@broadcast` id.
    const broadcast = key.remoteJid?.endsWith('@broadcast');
    this.addLidMappings([
      // Own-message remoteJid can name the recipient while senderAlt still names this account.
      key.fromMe === true ? {} : this.lidPnPair(broadcast ? key.participant : key.remoteJid, key.remoteJidAlt),
      this.lidPnPair(key.participant, key.participantAlt),
    ]);
  }

  /**
   * Sorts a JID and its WhatsApp-supplied "Alt" counterpart into { lid, pn } by @lid suffix. The pn side
   * must be a user id: anything else (a group, a list) would be persisted as that lid's phone number.
   */
  private lidPnPair(jid?: string | null, alt?: string | null): { lid?: string; pn?: string } {
    if (!jid || !alt) {
      return {};
    }
    const [lid, pn] = jid.endsWith('@lid') ? [jid, alt] : alt.endsWith('@lid') ? [alt, jid] : [];
    return lid && pn && parseWaId(pn).kind === 'user' ? { lid, pn } : {};
  }

  /** Write a learned lid->phone pair through to the persistent table (bare digits, fire-and-forget). */
  private persistLidMapping(lidJid: string, pnJid: string, isReported: boolean): void {
    if (!this.lidStore) return;
    const lid = userPart(lidJid);
    const phone = userPart(pnJid);
    const active = this.inFlightLidWrites.get(lid);
    if (active && active.phone === phone && (active.isReported === isReported || active.isReported)) {
      return;
    }
    const entry = { phone, isReported };
    const pending = isReported
      ? this.lidStore.remember(lid, phone, this.sessionId)
      : this.lidStore.rememberIfUnknown?.(lid, phone, this.sessionId);
    if (pending && typeof (pending as PromiseLike<unknown>).then === 'function') {
      this.inFlightLidWrites.set(lid, entry);
      const cleanup = (): void => {
        if (this.inFlightLidWrites.get(lid) === entry) {
          this.inFlightLidWrites.delete(lid);
        }
      };
      void Promise.resolve(pending).then(cleanup, cleanup);
    }
  }

  /**
   * The next place in the observed order. A live message takes its place on arrival, before the media
   * download and the store reads that can let a later one finish first; history, which has none, records 0.
   */
  nextMessageOrder(): number {
    return ++this.messageOrder;
  }

  recordMessage(msg: WAMessage, type?: MessageType, order = this.nextMessageOrder(), withhold = false): void {
    const chatId = msg.key?.remoteJid;
    if (!chatId || !msg.key) {
      return;
    }
    // Learn the chat's disappearing-messages timer from the message itself (#473). This runs before the
    // newest-message guard so every inbound refreshes it; the timer is cached under both the raw and
    // neutral JID so an outbound send addressed in either dialect (phone or @lid) finds it.
    this.recordEphemeralFromMessage(chatId, msg);
    // A received broadcast-list message previews in its sender's chat, where Baileys lists it.
    const key = this.toEngineJid(baileysChatJid(chatId, msg.key.participant, msg.key.fromMe === true));
    const timestamp = this.toUnixSeconds(msg.messageTimestamp);
    // Recorded either way: the readers skip a message from before the deletion, and a newer one clears it.
    const messageId = msg.key.id ?? '';
    // A message the deletion named belongs to the chat it deleted: it previews nothing, whatever time it carries.
    if (this.deletionCovers(key, messageId)) return;
    this.stillDeleted(key, timestamp, order, messageId);
    const held = this.heldChatUpdates.get(messageId);
    if (held) {
      this.heldChatUpdates.delete(messageId);
      // Its chat update came first and was refused; the message came after that deletion, so the chat takes it,
      // beneath what was written to the chat since, as though it had been applied when it came. Not once the
      // chat was deleted again: the message belongs to the conversation that deletion removed.
      const { mark, chatId, update } = held;
      if (mark.cleared && order > mark.order && this.deletionMark(this.markKeys(chatId)) === mark) {
        if (this.chatTwins(chatId).some(k => this.chats.has(k))) {
          const existing: StoredChat = this.chats.get(chatId) ?? { id: chatId };
          // What an action made before the deletion set was reset by it, as it is for an update that goes through upsertChats.
          const current = this.withoutStatesBeforeDeletion(update, undefined) ?? { id: chatId };
          const applied = this.withoutReadEcho(this.withoutStaleTimer(current), existing);
          const { unreadCount, ...rest } = applied;
          const isCounted = (unreadCount ?? 0) > 0;
          this.chats.set(chatId, { ...(isCounted ? rest : applied), ...existing });
          this.noteUnread(chatId);
          // A read or a mark the chat took since is newer than the message, which adds to a count alone.
          const counts = !Object.hasOwn(existing, 'unreadCount') || (existing.unreadCount ?? 0) > 0;
          if (counts && isCounted) this.placeInbound([{ message: msg, counts, isRead: false }], false);
          this.persistChatState(chatId, applied);
        } else {
          this.upsertChats([update]);
        }
      }
    }
    // A message with no text, of a type the gateway cannot read, shows nothing of the chat ({@link withUnshown}).
    const unshown = type === 'unknown' && !baileysMessageText(msg.message);
    if (!unshown && messageId) this.noteShown(key, messageId, timestamp);
    // A message that adds none (it shows nothing, or has no id) keeps what the chat showed as recent as its own entries,
    // so a cap takes both or neither.
    else this.lastShown.get(key);
    if (!msg.key.fromMe) {
      const inbound = this.lastInbound.get(key);
      if (
        !inbound ||
        inbound.timestamp < timestamp ||
        (inbound.timestamp === timestamp && this.followsOther(msg, order, inbound))
      ) {
        this.lastInbound.set(key, { key: msg.key, timestamp, order, ...(unshown ? { unshown } : {}) });
      }
    }
    const existing = this.lastMessages.get(key);
    if (
      existing &&
      (existing.timestamp > timestamp || (existing.timestamp === timestamp && !this.followsOther(msg, order, existing)))
    ) {
      return; // keep the newest
    }
    // The text the message was announced with: inside a disappearing chat's or a view-once envelope, and a
    // photo's, video's or document's caption. A deleted message previews nothing, whatever it held, and neither does
    // one the session drops: its key, time and place in the order still decide which message is newest.
    const text = type === 'revoked' || withhold ? '' : baileysMessageText(msg.message);
    this.lastMessages.set(key, { key: msg.key, timestamp, text, type, order, ...(withhold ? { withheld: true } : {}) });
  }

  /**
   * Whether a message sent in the same second as `other` came after it. Timestamps have a resolution of
   * a second, so two messages of a burst tie; the order they were observed in decides, and a repeat of
   * the same message (a redelivery) is no later than itself.
   */
  private followsOther(msg: WAMessage, order: number, other: { key: WAMessageKey; order: number }): boolean {
    return !!msg.key.id && other.key.id !== msg.key.id && order > other.order;
  }

  /**
   * Refresh the chat preview when (and only when) the edited message is still the latest message in
   * that chat. Editing an older message must not replace the preview or reorder the conversation. The
   * preview is checked under `chatId` and its engine form and, when `accept` is given for a phone chat,
   * under any lid chat whose preview is this message; a caller that knows other twins passes each one.
   * `accept`, when given, judges the key the preview holds: a change it refuses leaves the preview alone.
   */
  recordMessageEdit(
    chatId: string,
    messageId: string,
    text: string,
    type?: MessageType,
    accept?: (key: WAMessageKey) => boolean,
  ): void {
    if (!messageId) return;
    const targets = new Set([chatId, this.toEngineJid(chatId)]);
    if (accept && parseWaId(chatId).kind === 'user') {
      // Only a preview whose own message sits in a lid chat: `accept` judges the chat of exactly those, and a
      // received broadcast-list message previews under its sender's lid with the list as its remoteJid.
      for (const [key, existing] of [...this.lastMessages.entries(), ...this.storedPreviews.entries()]) {
        if (
          existing.key.id === messageId &&
          parseWaId(key).kind === 'lid' &&
          parseWaId(existing.key.remoteJid ?? '').kind === 'lid'
        ) {
          targets.add(key);
        }
      }
    }
    for (const previews of [this.lastMessages, this.storedPreviews]) {
      for (const key of targets) {
        const existing = previews.get(key);
        // A delete is final: an edit that reaches the preview afterwards must not bring the deleted text back.
        if (existing?.type === 'revoked' && type !== 'revoked') continue;
        if (existing?.key.id === messageId && (!accept || accept(existing.key)))
          previews.set(key, { ...existing, text: existing.withheld ? '' : text, type: type ?? existing.type });
      }
    }
  }

  /**
   * The key a chat's preview is kept under, for an id in any dialect. One conversation reaches this
   * store as `<phone>@c.us` (the API and the listing), `<phone>@s.whatsapp.net` and `<lid>@lid`
   * (Baileys, which addresses a lid-migrated contact by its lid and sends to whatever it is given).
   * Keying each spelling separately left an API send or an inbound message on a twin the chat row
   * never reads, so the chat showed no preview and chat actions found no history. The chat record
   * decides: the twin Baileys keyed the chat under wins, then a twin that already holds a preview,
   * and a chat known under neither falls back to the engine dialect.
   */
  private chatKey(jid: string): string {
    if (this.chats.has(jid)) return jid;
    const twins = this.chatTwins(jid);
    return twins.find(k => this.chats.has(k)) ?? twins.find(k => this.lastMessages.has(k)) ?? this.toEngineJid(jid);
  }

  /** Whether the listing holds a chat under this very key: its record, or its newest message (live or stored). */
  private isListed(key: string): boolean {
    return this.chats.has(key) || this.lastMessages.has(key) || this.storedPreviews.has(key);
  }

  /**
   * The `<lid>@lid` this session knows for a 1:1 chat or a person, under any spelling of it, or null
   * when none is known (and always for a group). WhatsApp keys a lid-migrated contact's chat by its lid.
   */
  lidOf(jid: string): string | null {
    for (const twin of this.chatTwins(jid)) {
      const parsed = parseWaId(twin);
      if (parsed.kind === 'lid') return `${parsed.userPart}@lid`;
    }
    return null;
  }

  /**
   * Every spelling of one chat this session can connect: the id, its engine form, and its lid or phone twin.
   * `lidIndex` ({@link lidKeysByPhone}) answers a phone's mapped lids in place of a walk of every mapping.
   */
  chatTwins(jid: string, lidIndex?: Map<string, string[]>): string[] {
    const parsed = parseWaId(jid);
    const twins = [jid, this.toEngineJid(jid)];
    if (parsed.kind === 'lid') {
      twins.push(`${parsed.userPart}@lid`);
      const phone = this.resolveConfirmedPhone(jid);
      if (phone) twins.push(`${phone}@s.whatsapp.net`);
    } else if (parsed.kind === 'user') {
      const mapped = lidIndex ? lidIndex.get(parsed.userPart) : this.lidsOfPhone.get(parsed.userPart);
      if (mapped) twins.push(...mapped);
      for (const lid of this.lidStore?.lidsForPhone(parsed.userPart) ?? []) twins.push(`${lid}@lid`);
    }
    return twins;
  }

  /**
   * Cache a positive disappearing-messages timer learned from an inbound message under both the raw chat
   * JID and its neutral form, so {@link getEphemeralExpiration} hits regardless of which dialect the caller
   * sends to. A non-positive/absent value means "no live timer on this message" and is left untouched (a
   * single non-ephemeral message must not clear a known timer; WhatsApp keeps stamping it while on).
   * A message no newer than the chat's last timer change (`ephemeralSettingTimestamp`, on any twin) is
   * skipped: it carries the old timer, and a reconnect flush or history sync records it after the change. So is a
   * newer one that names an older setting: its sender had not received the change yet.
   * A deleted chat has no record to carry that time, so the change time {@link applyChatTimer} kept counts too.
   */
  private recordEphemeralFromMessage(chatId: string, msg: WAMessage): void {
    const duration = this.extractEphemeralDuration(msg);
    if (duration === undefined) {
      return;
    }
    const setAt = Math.max(
      ...[this.chatKey(chatId), ...this.chatTwins(chatId)].flatMap(k => [
        this.toUnixSeconds(this.chats.get(k)?.ephemeralSettingTimestamp),
        this.timerSetAt.get(k) ?? 0,
        this.timerSetAt.get(this.toNeutralJid(k)) ?? 0,
      ]),
    );
    if (setAt > 0 && this.toUnixSeconds(msg.messageTimestamp) <= setAt) {
      return;
    }
    const toldAt = this.toUnixSeconds(this.timerContext(msg.message)?.ephemeralSettingTimestamp);
    if (toldAt > 0 && toldAt < setAt) {
      return;
    }
    this.ephemeralByChat.set(chatId, duration);
    this.ephemeralByChat.set(this.toNeutralJid(chatId), duration);
  }

  /**
   * Best-effort read of a message's disappearing timer (seconds). `WebMessageInfo.ephemeralDuration` is
   * populated on history-synced messages but is typically ABSENT on a live 1:1 `messages.upsert`, so fall
   * back to the per-message `contextInfo.expiration` WhatsApp stamps on every message in a disappearing
   * chat — read after unwrapping the ephemeral / view-once / document-with-caption envelope. Exposed so
   * the history-backfill mapper can populate the same signal the live path uses, without duplicating the
   * extraction.
   */
  extractEphemeralDuration(msg: WAMessage): number | undefined {
    const fromInfo = msg.ephemeralDuration;
    if (typeof fromInfo === 'number' && fromInfo > 0) {
      return fromInfo;
    }
    return this.timerContext(msg.message)?.expiration ?? undefined;
  }

  /** Walk a message's content (unwrapping known envelopes) and return the first `contextInfo` with a positive `expiration`. */
  private timerContext(content: WAMessage['message'], depth = 0): proto.IContextInfo | undefined {
    if (!content || typeof content !== 'object' || depth > 4) {
      return undefined;
    }
    const nodes = content as Record<
      string,
      { contextInfo?: proto.IContextInfo; message?: WAMessage['message'] } | undefined
    >;
    for (const node of Object.values(nodes)) {
      const context = node?.contextInfo;
      if (typeof context?.expiration === 'number' && context.expiration > 0) {
        return context;
      }
      if (node?.message) {
        const nested = this.timerContext(node.message, depth + 1);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
    return undefined;
  }

  listContacts(): Contact[] {
    // GET /contacts is the address book, not "everyone this session has ever seen". Baileys
    // documents `name` as the one YOU saved; `notify` is only the pushname they set themselves.
    //
    // Deduplicated by neutral id: entries whose raw keys spell one id (a `:device` suffix, the
    // hosted dialect) fold into one row. A person held under both a `@lid` and a phone entry keeps
    // two rows, since the neutral id leaves a lid a lid (`toNeutralJid` resolves nothing);
    // the lid row still carries the phone number when one is known.
    //
    // The iteration is over a SNAPSHOT, and must stay that way: `toNeutralContact` resolves a lid
    // through `resolvePhone`, which reads this very map, and a read moves the entry to the
    // most-recent end. Iterating the live map therefore hands the same entry back forever, a
    // synchronous loop that wedges the process rather than answering the request.
    const byId = new Map<string, ContactTwin>();
    for (const c of [...this.contacts.values()]) {
      if (!c.name) continue;
      const twin: ContactTwin = { contact: this.toNeutralContact(c), rawId: c.id };
      const existing = byId.get(twin.contact.id);
      byId.set(twin.contact.id, existing ? mergeContactTwins(existing, twin) : twin);
    }
    return [...byId.values()].map(t => t.contact);
  }

  findContact(id: string): Contact | null {
    const parsed = parseWaId(id);
    const keys = [id, this.toEngineJid(id)];
    if (parsed.kind === 'lid') {
      keys.push(`${parsed.userPart}@lid`);
    }
    if (parsed.kind === 'user') {
      keys.push(`${parsed.userPart}@s.whatsapp.net`, `${parsed.userPart}@c.us`);
    }
    // One person can occupy two entries, one keyed by `@lid` and one by the phone dialect, and only
    // one of them carries the saved name. Prefer the named one: the nameless twin answers
    // `isMyContact: false` and no display name for somebody the account has saved.
    let unnamed: StoredContact | undefined;
    for (const key of keys) {
      const direct = this.contacts.get(key);
      if (!direct) continue;
      if (direct.name) return this.toNeutralContact(direct);
      unnamed ??= direct;
    }
    if (parsed.kind !== 'user' && parsed.kind !== 'lid') {
      return unnamed ? this.toNeutralContact(unnamed) : null;
    }
    // The twin is keyed under the OTHER dialect, so a direct hit cannot reach it; the scan below
    // can, through `lid`/`phoneNumber`. Run it even when a direct hit was found, as long as that hit
    // was nameless, and keep the nameless one only if the scan turns up nothing better.
    const want = parsed.userPart;
    for (const c of this.contacts.values()) {
      const phone = c.phoneNumber
        ? userPart(c.phoneNumber)
        : c.id.endsWith('@s.whatsapp.net') || c.id.endsWith('@c.us')
          ? userPart(c.id)
          : '';
      const lid = c.lid ? userPart(c.lid) : c.id.endsWith('@lid') ? userPart(c.id) : '';
      // Digits are only comparable within one kind: a lid and a phone number can read the same.
      if ((parsed.kind === 'user' ? phone : lid) !== want) continue;
      if (c.name) return this.toNeutralContact(c);
      unnamed ??= c;
    }
    return unnamed ? this.toNeutralContact(unnamed) : null;
  }

  /**
   * One row per neutral chat id. A contact WhatsApp migrated to a lid can hold two records, one keyed by
   * phone and one by lid (Baileys files an update under whichever id its source carried, and a record
   * created before the lid->phone mapping was learned stays where it is). The neutral id keeps a lid a
   * lid ({@link toNeutralJid}), so those are two rows, `<phone>@c.us` and `<lid>@lid`, as the contact
   * listing keeps the two identities apart. Records that do project to one id fold: the phone-keyed
   * record is primary and a field it lacks comes from the other. The preview is the newest message filed
   * under any key that projects to the row, live or stored, indexed in one pass rather than a twin scan
   * per chat. Stored ones are read last and hold no observed order, so a live one of the same second wins.
   *
   * Every loop is over a SNAPSHOT: projecting an id resolves a lid through maps whose read moves the
   * entry to the most-recent end, so a live iterator would hand the same entry back forever.
   */
  listChats(): ChatSummary[] {
    const lidIndex = this.lidsByPhone();
    const previews = new Map<string, LastMessage>();
    const messages = [...this.lastMessages.entries(), ...this.storedPreviews.entries()];
    for (const [key, m] of messages) {
      const id = this.toNeutralJid(key);
      const seen = previews.get(id);
      if (!seen || m.timestamp > seen.timestamp || (m.timestamp === seen.timestamp && m.order > seen.order)) {
        previews.set(id, m);
      }
    }
    const byId = new Map<string, Chat[]>();
    for (const c of [...this.chats.values()]) {
      const id = this.toNeutralJid(c.id!);
      byId.set(id, [...(byId.get(id) ?? []), c]);
    }
    // A message proves the raw conversation exists even before its chat record reaches this process, but not one of the
    // conversation a deletion removed, in a chat that a state an action made since has re-created without a message.
    const stateChats = this.chatStateStore && this.sessionId ? this.chatStateStore.chatIds(this.sessionId) : [];
    const restored =
      [...this.deletionMarks.values()].some(mark => mark.recreated && !mark.cleared) ||
      stateChats.some(chatId => this.stateRecreatedAt([chatId]) !== null);
    for (const [key, message] of messages) {
      const id = this.toNeutralJid(key);
      if (byId.has(id)) continue;
      // A phone the cache maps to several lids is no one chat's: the mark may be the other holder's ({@link floorKeys}).
      const at = restored ? this.stateRecreatedAt(this.floorKeys(this.markKeys(key))) : null;
      if (at !== null && message.timestamp * 1000 <= at) continue;
      byId.set(id, [{ id: key }]);
    }
    // A new engine starts with no chats (see the class comment), but a chat with a persisted state is
    // known to exist, unless the row marks its deletion or holds nothing but the floor of one a message re-created.
    // So it is listed before its next message arrives.
    // The row sits under the chat's state key, the phone of a chat that can be listed under its lid, whose
    // row reads it: listed under any spelling, the chat takes no second row for it.
    if (this.chatStateStore && this.sessionId) {
      for (const chatId of stateChats) {
        const id = this.toNeutralJid(chatId);
        if (byId.has(id) || this.chatTwins(chatId, lidIndex).some(key => byId.has(this.toNeutralJid(key)))) continue;
        if (holdsOnlyFloor(this.chatStateStore.get(this.sessionId, chatId))) continue;
        byId.set(id, [{ id: chatId }]);
      }
    }
    return [...byId].flatMap(([id, records]) => this.toNeutralChat(id, records, previews.get(id), lidIndex) ?? []);
  }

  /**
   * The id the chat is keyed under, for an app-state write addressed with any spelling of it (the
   * listing's @c.us id of a lid-keyed chat resolves to the lid). Baileys indexes the patch by this jid
   * and replays it locally under the same id, so any other spelling names a chat the phone does not
   * hold and lands the echo on a second record.
   */
  chatJid(chatId: string): string {
    return this.chatKey(chatId);
  }

  /** The chat's newest message, with `jid`, the id the chat itself is keyed under. */
  lastMessage(chatId: string): { key: WAMessageKey; timestamp: number; jid: string } | null {
    const m = this.newestAcrossTwins(this.lastMessages, chatId);
    return m ? { key: m.key, timestamp: m.timestamp, jid: this.chatJid(chatId) } : null;
  }

  /** The newest message the chat received (not one this account sent), or null when none is known. */
  lastInboundMessage(chatId: string): { key: WAMessageKey; timestamp: number } | null {
    const m = this.newestAcrossTwins(this.lastInbound, chatId);
    return m ? { key: m.key, timestamp: m.timestamp } : null;
  }

  /** The id of that message, or of the newest one stored before this process when that is newer and the chat received it. */
  newestInboundId(chatId: string): string | undefined {
    const recorded = this.newestAcrossTwins(this.lastInbound, chatId);
    const stored = this.newestAcrossTwins(this.storedPreviews, chatId);
    const newest = stored && stored.timestamp > (recorded?.timestamp ?? 0) ? stored : recorded;
    return newest && !newest.key.fromMe ? (newest.key.id ?? undefined) : undefined;
  }

  /**
   * Whether a message of `received` would be the newest the chat has received once recorded: one of the chat under
   * any spelling of it that follows the newest recorded, by timestamp and, within a second, by the order observed
   * (the rule {@link recordMessage} applies). A repeat delivery of the newest recorded does not.
   */
  followsLastInbound(
    chatId: string,
    received: ReadonlyArray<{ chatJid: string; id: string; timestamp: number; order: number }>,
  ): boolean {
    const newest = this.newestAcrossTwins(this.lastInbound, chatId);
    const chats = new Set([this.chatKey(chatId), ...this.chatTwins(chatId)]);
    return received.some(
      m =>
        chats.has(this.toEngineJid(m.chatJid)) &&
        m.id !== newest?.key.id &&
        (!newest || m.timestamp > newest.timestamp || (m.timestamp === newest.timestamp && m.order > newest.order)),
    );
  }

  /**
   * Whether the chat carries an unread mark set by hand, which WhatsApp syncs as a negative count, also when the
   * count of a message received since has taken its place in the record.
   */
  isMarkedUnread(chatId: string): boolean {
    return this.recordsOf(chatId).some(isMarkedRecord);
  }

  /**
   * The session read the chat: its count of unread messages goes back to zero under every record the
   * chat is filed as. Baileys raises the count with each message received and lowers it for no receipt
   * this session sends, so a chat read through the gateway stayed listed as unread. A mark set by hand
   * (see {@link isMarkedUnread}) is not a count and is left alone; `marks` clears the marks instead, and
   * nothing else, once the write that undoes them was confirmed: Baileys then clears the mark on the record
   * that write was keyed to, and a twin record that kept it would have every later read undo the mark again.
   * A message that arrived while the write was out has a count, which the write did not cover. A count that had
   * replaced a mark gives the mark back when it is reset: the chat is marked unread until the write undoes it.
   */
  clearUnread(chatId: string, marks = false): void {
    for (const key of new Set(this.chatTwins(chatId))) {
      const chat = this.chats.get(key);
      if (marks && chat && isMarkedRecord(chat)) this.recount(key, tally => (tally.marked = undefined));
      // Also without a record: the row can hold a count the start could not read, or one of a chat the cap dropped.
      this.noteUnread(key);
    }
    if (!marks) this.readRecords(chatId, undefined, false);
  }

  /** The records of a chat under every spelling of it, the most recently active last. */
  private recordsOf(chatId: string): StoredChat[] {
    return [...new Set(this.chatTwins(chatId))]
      .flatMap(key => this.chats.get(key) ?? [])
      .sort((a, b) => this.toUnixSeconds(a.conversationTimestamp) - this.toUnixSeconds(b.conversationTimestamp));
  }

  /**
   * The chat was read up to a position, or whole, under every spelling of it. A mark set by hand beneath the count stays,
   * and is what a record shows without it, unless another device read the last of the messages: the mark is older than
   * those.
   */
  private readRecords(chatId: string, upTo: Position | undefined, elsewhere: boolean): void {
    for (const key of new Set(this.chatTwins(chatId))) {
      if (!this.tallies.has(key) && !this.chats.get(key)?.unreadCount) continue;
      const read = (tally: Tally): void => readIn(tally, upTo);
      this.recount(key, elsewhere ? readAway(read) : read);
    }
  }

  /**
   * Where a message the chat received stands. Of those without a place, the newest one stored before this process and, for
   * a read (`isRead`), the newest one recorded are known by their time.
   */
  private positionOf(chatId: string, messageId: string, isRead = true): Position | undefined {
    const place = this.places.get(messageId);
    if (place?.position) return this.chatTwins(chatId).includes(place.chat!) ? place.position : undefined;
    const recorded = isRead ? this.newestAcrossTwins(this.lastInbound, chatId) : undefined;
    const newest = [recorded, this.newestAcrossTwins(this.storedPreviews, chatId)].find(m => m?.key.id === messageId);
    return newest && { at: newest.timestamp, order: 0 };
  }

  /**
   * The session read or cleared the chat up to the newest of the messages `ids`, and not what came after it. One that
   * named none was of the whole chat (`isWhole`): what came before this process went with it.
   */
  readUpTo(chatId: string, ids: string[], isWhole = false): void {
    const positions = ids.flatMap(id => this.positionOf(chatId, id) ?? []);
    if (positions.length) this.readRecords(chatId, newestOf(positions), false);
    if (isWhole) for (const key of new Set(this.chatTwins(chatId))) this.recount(key, tally => (tally.kept = 0));
  }

  /**
   * Another device of the account read messages the chat received. WhatsApp tells of it by that device's receipt alone:
   * it writes a read mark to the app state only for a chat marked unread by hand. So the count goes down here, to what
   * came after the newest of them. Of the messages from before this process it is known how many were unread and not
   * which, so each that is named takes one off, once, but for a voice note played there: its read came in a receipt of its
   * own.
   */
  readElsewhere(chatId: string, read: ReadonlyArray<{ id: string; isPlayed?: boolean }>): void {
    let older = 0;
    const positions: Position[] = [];
    for (const { id, isPlayed } of read) {
      const known = this.places.get(id);
      const position = this.positionOf(chatId, id);
      if (position) positions.push(position);
      else if (!known && !isPlayed) older++;
      // Also of one still to come, as the second delivery of one that could not be decrypted is.
      if (!known?.position) this.places.set(id, { isRead: true });
    }
    if (positions.length) this.readRecords(chatId, newestOf(positions), true);
    for (const { id: key } of older ? this.recordsOf(chatId) : []) {
      const taken = Math.min(this.tallyOf(key!).kept, older);
      if (!taken) continue;
      older -= taken;
      this.recount(
        key!,
        readAway(tally => (tally.kept -= taken)),
      );
    }
  }

  /**
   * The session confirmed a mark-read write keyed `jid` while Baileys' event buffer holds the replay of that write: the
   * zero it carries reaches {@link upsertChats} after the read has returned, and a count raised before the write's resync
   * opened the buffer would be wiped by it. Noted until the replay is due (the first count the chat reports next) or
   * {@link READ_ECHO_WINDOW_MS} has passed. A write with no replay held is not noted: its zero was applied before the
   * read returned, where {@link keepUnread} repairs it.
   */
  expectReadEcho(jid: string): void {
    this.readEchoes.set(jid, Date.now() + READ_ECHO_WINDOW_MS);
  }

  /**
   * The gateway is about to write the mute, archive, pin, read mark, clear, star, delete-for-me or deletion of the chat
   * `jid` is keyed to. The library dates the echo of such a write by this machine's clock, while the link time is the
   * phone's: where the phone's clock is ahead, a write made in the first moments after the link is dated before it, and an
   * action made before the link is the account's state, which reports nothing. The chat's action of that `field` dated
   * as the write is, which is its echo, counts as made after the link; any other action of the chat stays the account's
   * state or change as its date says. The echo is no change the account made of the chat either ({@link writingOwn}).
   */
  noteOwnChatWrite(jid: string, field: OwnChatWriteField): void {
    const now = Date.now();
    for (const key of new Set([jid, this.stateKey(jid)])) {
      const id = ownWriteKey(field, key);
      this.ownWrites.set(id, [...(this.ownWrites.get(id)?.slice(1 - OWN_WRITES_KEPT) ?? []), now]);
    }
  }

  /**
   * The chat reported a count that never reaches {@link upsertChats}: the filter for a message that is none of its own
   * took it out, and the library had summed the held replay into it. That count is the replay, so the wait is over.
   */
  endReadEcho(jid: string): void {
    this.readEchoes.delete(jid);
  }

  /** Forget every note: the socket that held the replays is gone, and its event buffer with them. */
  dropReadEchoes(): void {
    this.readEchoes.clear();
    this.inFlightLidWrites.clear();
  }

  /**
   * List the chat unread again, after a message the read did not name had been counted. Baileys replays an
   * own write to the app state as a chat update with a count of zero, on the record the write was keyed to,
   * which is also the record such a message may have been counted on. Where every record of the chat reads zero,
   * one is set on the most recently active, the record the listing takes the count from, to 1: how many such
   * messages the zero wiped is not known. A record that holds a count or a mark is left as it is.
   */
  keepUnread(chatId: string): void {
    const records = this.recordsOf(chatId);
    const latest = records.at(-1);
    if (!latest || records.some(chat => chat.unreadCount)) return;
    const keptTo = this.toUnixSeconds(latest.conversationTimestamp);
    this.recount(latest.id!, tally => Object.assign(tally, { kept: 1, keptTo }));
  }

  /**
   * The newest entry `map` holds for a chat under any of its spellings. A message recorded under the
   * contact's lid before the lid->phone mapping was learned stays on the lid twin while the chat key
   * moves to the phone-keyed chat record, so reading the chat key alone would lose it.
   */
  private newestAcrossTwins<T extends { timestamp: number; order: number }>(
    map: LruMap<string, T>,
    chatId: string,
  ): T | undefined {
    let newest: T | undefined;
    for (const k of [this.chatKey(chatId), ...this.chatTwins(chatId)]) {
      const v = map.get(k);
      if (
        v &&
        (!newest || v.timestamp > newest.timestamp || (v.timestamp === newest.timestamp && v.order > newest.order))
      ) {
        newest = v;
      }
    }
    return newest;
  }

  /**
   * The chat's disappearing-messages timer in seconds (#473), or `undefined` when no timer is known.
   * Only a positive value is returned: `0` / `null` / absent all mean "no known timer", so the caller
   * omits the per-message `ephemeralExpiration` and reproduces today's send behavior (Baileys' own send
   * guard is truthy). This keeps a stale-empty or boot-window cache from ever forcing a message to
   * disappear. Folds a neutral `@c.us` id to the engine dialect first, like the other chat lookups.
   */
  getEphemeralExpiration(chatId: string): number | undefined {
    // A phone the cache maps to more than one lid (a recycled number) names no one chat, so a send addressed to
    // it alone carries no timer: what its keys hold was written for whichever holder came first.
    const shared = this.phoneOfManyLids(this.chatTwins(chatId));
    if (shared && parseWaId(chatId).kind === 'user') return undefined;
    // Prefer the timer learned from inbound messages (reliably present); try the raw, engine, and
    // neutral keys so an @lid-keyed entry and a phone-dialect send target resolve to the same value.
    const fromMessage = [chatId, this.toEngineJid(chatId), ...this.timerKeys(chatId)]
      .map(key => this.ephemeralByChat.get(key))
      .find(value => typeof value === 'number' && value > 0);
    if (typeof fromMessage === 'number' && fromMessage > 0) {
      return fromMessage;
    }
    // Fallback to the chat object's own timer for sessions/engines that do surface it on `chats.*`.
    const chat =
      this.chats.get(chatId) ??
      this.chats.get(this.toEngineJid(chatId)) ??
      this.chats.get(this.toNeutralJid(chatId)) ??
      (shared ? undefined : this.chats.get(this.chatKey(chatId)));
    const exp = chat?.ephemeralExpiration;
    return typeof exp === 'number' && exp > 0 ? exp : undefined;
  }

  /**
   * Resolve a JID's phone digits using only reported/confirmed pairs (symmetric with `lidStore.lidsForPhone`),
   * so unreported display-only cache entries never misdirect chat twins, chat state, or deletion marks.
   */
  resolveConfirmedPhone(id: string): string | null {
    const parsed = parseWaId(id);
    if (parsed.kind === 'user') {
      return parsed.userPart;
    }
    if (parsed.kind === 'lid') {
      const lidJid = `${parsed.userPart}@lid`;
      const pn = this.lidToPn.get(lidJid) ?? this.lidToPn.get(id);
      if (pn) {
        return userPart(pn);
      }
      const contactPhone = (this.contacts.get(lidJid) ?? this.contacts.get(id))?.phoneNumber;
      if (contactPhone) {
        return userPart(contactPhone);
      }
      return this.lidStore?.resolveLid(lidJid) ?? null;
    }
    return null;
  }

  resolvePhone(id: string): string | null {
    const parsed = parseWaId(id);
    // A user id (@c.us / @s.whatsapp.net) already carries the phone as its user-part. The @c.us case
    // matters once inbound ids are canonicalized: a resolved-lid sender arrives as <phone>@c.us.
    if (parsed.kind === 'user') {
      return parsed.userPart;
    }
    if (parsed.kind === 'lid') {
      // Look up by the device-stripped lid; mappings/contacts are keyed without a :device suffix.
      const lidJid = `${parsed.userPart}@lid`;
      const pn =
        this.lidToPn.get(lidJid) ??
        this.lidToPn.get(id) ??
        this.displayLidToPn.get(lidJid) ??
        this.displayLidToPn.get(id);
      if (pn) {
        return userPart(pn);
      }
      const contactPhone = (this.contacts.get(lidJid) ?? this.contacts.get(id))?.phoneNumber;
      if (contactPhone) {
        return userPart(contactPhone);
      }
      // Fall back to the persistent, cross-session table (in-memory cache, keyed by bare lid digits).
      // `null` means a cached negative (known-unresolved); `undefined` means never seen - both -> null.
      return this.lidStore?.getCached(parsed.userPart) ?? null;
    }
    return null;
  }

  /**
   * Normalize identity without deriving it from a display cache. A LID stays a LID; persisted,
   * reported mappings bridge it to phone grants and filters at the application boundary.
   */
  toNeutralJid(jid: string): string {
    return canonicalizeWaId(jid);
  }

  /**
   * Fold an app-facing neutral id back to the engine's raw dialect. The contacts / chats / lastMessages
   * maps are keyed by Baileys' raw `@s.whatsapp.net`, but the app now hands us the neutral `@c.us`
   * (contact/chat ids are emitted neutral), so map lookups must fold first. The outbound group-participant
   * ops fold for the same reason: only `@s.whatsapp.net` encodes to the single-byte protocol token, whereas
   * a raw `c.us` server suffix would go on the wire as an unknown string. Groups/lids/others share the
   * dialect, so they pass in the lower case WhatsApp writes them in.
   */
  toEngineJid(jid: string): string {
    const parsed = parseWaId(jid);
    if (parsed.kind === 'user') return `${parsed.userPart}@s.whatsapp.net`;
    // Rebuilt from its parts, which read a `.0` agent suffix as the account itself; a device suffix stays.
    if (parsed.kind === 'lid') return `${parsed.userPart}${parsed.device ? `:${parsed.device}` : ''}@lid`;
    // WhatsApp writes every id in lower case, and Baileys compares servers exactly (`server === 'g.us'`).
    return jid.toLowerCase();
  }

  private toNeutralContact(c: StoredContact): Contact {
    // The id keeps a lid as a lid (`toNeutralJid` resolves nothing). The number is the record's own
    // `phoneNumber`, else the phone `resolvePhone` knows for the lid, so a lid-keyed entry
    // the account has saved still carries its number. An unresolved lid answers '', the honest
    // answer there: a lid's digits are not a phone number.
    const id = this.toNeutralJid(c.id);
    const number = c.phoneNumber ? userPart(c.phoneNumber) : (this.resolvePhone(c.id) ?? '');
    return {
      id,
      name: c.name ?? c.verifiedName,
      pushName: c.notify ?? this.titleOf(c, number),
      number,
      // Baileys distinguishes the two names: `name` is documented as the one YOU saved on your
      // WhatsApp, `notify` as the pushname the contact set themselves. Reporting true for everyone
      // told an automation that every chat partner was in the addressbook, which is what
      // whatsapp-web.js reports honestly from the Contact model.
      isMyContact: Boolean(c.name),
      isBlocked: false, // best-effort: blocklist state is not tracked in this slice
      // A `picture` notification stores the marker 'changed' or 'removed' in imgUrl, not a URL.
      profilePicUrl: c.imgUrl && /^https?:\/\//i.test(c.imgUrl) ? c.imgUrl : undefined,
    };
  }

  /**
   * Project the records that share neutral `id` (usually one) into a row. `last` is the newest preview
   * filed under any of their keys. Null for a chat WhatsApp deleted that neither a message nor, in this process, a
   * state an app-state action made after the deletion has re-created since.
   */
  private toNeutralChat(
    id: string,
    records: Chat[],
    last: LastMessage | undefined,
    lidIndex: Map<string, string[]>,
  ): ChatSummary | null {
    // Chat.id is nullable on Baileys' own type (it's the raw proto.IConversation field), but
    // upsertChats() only ever stores a record under a truthy r.id, so every value in `this.chats`
    // is provably keyed by a real id. Phone-keyed first, then the lower raw id: stable across calls.
    const [c, ...others] = [...records].sort((a, b) =>
      isPhoneKeyed(a.id!) !== isPhoneKeyed(b.id!) ? (isPhoneKeyed(a.id!) ? -1 : 1) : a.id! < b.id! ? -1 : 1,
    );
    const rawId = c.id!;
    // Mute/archive/pin come from the persisted store when it has this chat (it survives a reconnect
    // Baileys cannot resync), else from the primary's live record. A `null` muteEndTime means unmuted.
    const recordIds = records.map(r => r.id!);
    const st = this.chatState(rawId, recordIds, lidIndex);
    const stateKeys = this.stateKeys(rawId, recordIds, lidIndex);
    const deletedAt = this.deletedAtOf(stateKeys, st?.deletedAt);
    // A message newer than the deletion re-creates the chat, and so does a state an app-state action made after it, in
    // this process: that chat is listed, but a message sent before the deletion, delivered late, is the deleted chat's
    // and previews nothing. Without such a state a record carrying no message is a state update, and proves no chat.
    const mark = this.deletionMark(stateKeys);
    const floor =
      deletedAt !== null && (mark ? mark.recreated : this.recreatedByState(stateKeys, st)) ? deletedAt : null;
    const recreatedAt = deletedAt === null ? this.recreatedAtOf(stateKeys, st?.deletionFloor) : null;
    // A chat a message re-created, whose own record shows a time since the deletion while the message is not recorded
    // yet, or was never stored, previews nothing of what the deletion removed.
    const showsSince = (at: number) => records.some(r => this.toUnixSeconds(r.conversationTimestamp) * 1000 > at);
    const preview =
      last &&
      ((floor !== null && last.timestamp * 1000 <= floor) ||
        (recreatedAt !== null && last.timestamp * 1000 <= recreatedAt && showsSince(recreatedAt)))
        ? undefined
        : last;
    const active = () =>
      Math.max(preview?.timestamp ?? 0, ...records.map(r => this.toUnixSeconds(r.conversationTimestamp)));
    if (deletedAt && floor === null && active() * 1000 <= deletedAt) return null;
    // A message re-created the chat under one spelling of it: a row of another that holds nothing since the deletion
    // is what the deleted conversation left there, or a state alone, and lists nothing while the chat's other spelling
    // holds a message since. A chat listed under one spelling alone lists with what it holds, and so does one whose
    // message is not stored.
    if (recreatedAt !== null && active() * 1000 <= recreatedAt && this.heldSince(rawId, recreatedAt, lidIndex)) {
      return null;
    }
    const phone = parseWaId(id).kind === 'lid' ? (this.resolvePhone(id) ?? undefined) : undefined;
    return {
      id,
      // A title that is only the privacy id's own digits is not a name. The phone, when known, is
      // `phone` so the client can format it the way WhatsApp does, instead of listing the @lid.
      name: this.chatDisplayName(rawId, [c, ...others], [rawId, id, ...stateKeys], phone),
      ...(phone ? { phone } : {}),
      isGroup: rawId.endsWith('@g.us'),
      kind: chatKind(id),
      // From the most recently active record that has one: new messages to a lid-migrated contact
      // count on the lid record while the phone one keeps a stale 0.
      unreadCount:
        [c, ...others]
          .filter(r => r.unreadCount != null)
          .sort((a, b) => this.toUnixSeconds(b.conversationTimestamp) - this.toUnixSeconds(a.conversationTimestamp))[0]
          ?.unreadCount ?? 0,
      timestamp:
        preview?.timestamp ??
        (Math.max(...records.map(r => this.toUnixSeconds(r.conversationTimestamp))) ||
          (floor !== null ? this.stateDatedAt(records, st) : 0)),
      lastMessage: preview?.text,
      lastMessageType: preview?.type,
      // A key without a direction is a received message, as the history and the unread count read it.
      lastMessageFromMe: preview ? preview.key.fromMe === true : undefined,
      archived: st ? st.archived : (c.archived ?? false),
      // Baileys reports a pin as an ORDER, not a flag: 0/absent means unpinned.
      pinned: st ? st.pinned : Boolean(c.pinned),
      muted: this.isMuted(st ? st.muteEndTime : c.muteEndTime),
      muteExpiration: this.muteExpirationMs(st ? st.muteEndTime : c.muteEndTime),
    };
  }

  /**
   * When a chat a state re-created, which holds no message, last had its state set (epoch seconds): by the newest action
   * of its records' mute, archive and pin ({@link actionTimeOf}), else by when its row was last written, as after a
   * restart, which keeps no action's time.
   */
  private stateDatedAt(records: Chat[], st: ChatStateValue | undefined): number {
    const acted = records.flatMap(r =>
      (['muteEndTime', 'archived', 'pinned'] as const).flatMap(field =>
        r[field] ? (actionTimeOf(r, field) ?? []) : [],
      ),
    );
    return Math.floor(Math.max(0, ...acted, ...(acted.length ? [] : [st?.updatedAt ?? 0])) / 1000);
  }

  /**
   * Whether the chat holds a message, or a record carrying a time, dated after `floor` (epoch ms) under any spelling of
   * it: the live chat a message re-created, whose other spelling's older row is left out. The row asked about holds
   * nothing after it, or it would not be asked.
   */
  private heldSince(rawId: string, floor: number, lidIndex: Map<string, string[]>): boolean {
    return this.ownTwins(rawId, lidIndex).some(
      key =>
        Math.max(
          this.lastMessages.get(key)?.timestamp ?? 0,
          this.storedPreviews.get(key)?.timestamp ?? 0,
          this.toUnixSeconds(this.chats.get(key)?.conversationTimestamp),
        ) *
          1000 >
        floor,
    );
  }

  /**
   * Whether a Baileys `muteEndTime` is still in the future.
   *
   * The value arrives in two units. An app-state `chatModify({ mute })` write echoes the epoch
   * MILLISECONDS this gateway passed (measured in `chat-mute.spec.ts`, documented in `mute-chat.dto.ts`).
   * A history-sync `Conversation.muteEndTime` is a Long in the proto's own unit, seconds like the
   * `conversationTimestamp` beside it. So it is normalised by magnitude: below 1e12 is seconds (an
   * epoch-ms stamp below 1e12 is a date before 2001-09) and is scaled to ms. The current state survives a
   * reconnect via {@link persistChatState}, because Baileys re-emits only app-state mutations newer than
   * the persisted version, never an already-applied mute. A negative value is WhatsApp's "Always"
   * sentinel (-1, the value WhatsApp Web sends too), a mute with no end.
   */
  private isMuted(muteEndTime: number | { toNumber(): number } | null | undefined): boolean {
    const raw = this.toUnixSeconds(muteEndTime);
    if (!raw) return false;
    if (raw < 0) return true;
    const endMs = raw < 1e12 ? raw * 1000 : raw;
    return endMs > Date.now();
  }

  /**
   * The expiry instant (epoch ms) for {@link ChatSummary.muteExpiration}, or undefined when the chat
   * is not muted. Same normalisation as {@link isMuted}, so the two agree: a value only survives here
   * when it is still in the future. A mute with no end reads 0, the contract's "muted indefinitely".
   */
  private muteExpirationMs(muteEndTime: number | { toNumber(): number } | null | undefined): number | undefined {
    const raw = this.toUnixSeconds(muteEndTime);
    if (!raw) return undefined;
    if (raw < 0) return 0;
    const endMs = raw < 1e12 ? raw * 1000 : raw;
    return endMs > Date.now() ? endMs : undefined;
  }

  /**
   * Write mute/archive/pin through to the persisted store when a chat update carries them. Own-key
   * presence, not truthiness, is the trigger: a history-sync or name-hydration partial that omits these
   * keys must not overwrite persisted state, and a live unmute arrives as `muteEndTime: null` (an own
   * key) that must persist as null. It has to be an OWN key: history sync hands over decoded
   * `proto.Conversation` instances, whose prototype defaults all three fields to null, so the `in`
   * operator would read every history chunk as a reset to unpinned, unarchived and unmuted. A no-op
   * when this session has no store wired (unit tests, wwjs).
   *
   * A mute or archive a live change brings (`source`) is reported once its write lands, so a listing read on the event
   * already shows it (see {@link reportChatUpdate}). A history chunk is not reported, and tells the state at pairing,
   * older than any app-state action, so it fills only the fields no write since then has carried (see
   * {@link setLinkedAt}). A first-sync update is the account's state when it was linked, neither reported nor creating
   * a row to hold a default: one per chat the account ever muted, pinned or archived would list them all. So are the
   * fields of a live change that an app-state action made before the link set (`setBeforeLink`), which the event
   * buffer merged into it: kept, and not counted as the change reported.
   */
  private persistChatState(
    id: string,
    r: Partial<Chat>,
    lidIndex?: Map<string, string[]>,
    source: 'live' | 'history' | 'firstSync' = 'live',
    setBeforeLink: string[] = [],
  ): void {
    if (!this.chatStateStore || !this.sessionId) return;
    const patch: Partial<ChatStateValue> = {};
    if (Object.hasOwn(r, 'muteEndTime')) patch.muteEndTime = this.normalizeMuteEndTime(r.muteEndTime);
    if (Object.hasOwn(r, 'archived')) patch.archived = Boolean(r.archived);
    if (Object.hasOwn(r, 'pinned')) patch.pinned = Boolean(r.pinned);
    if (!Object.keys(patch).length) return;
    // A row still filed under a lid twin is folded onto the state key here, on a real change, never
    // on a read: the store picks the newest row from the table, so a twin the cache happens to hold
    // cannot overwrite a newer row it does not.
    const key = this.stateKey(id);
    const twins = this.stateTwins([id], key, lidIndex);
    // Only an app-state action (the update holds the state fields alone) may create a row to hold a
    // default, like an unpin that must outweigh a pin on a twin row. A message carries `archived:
    // false` when the account unarchives on new messages, and a history chat carries its other fields
    // too; a default in either creating a row would leave one row per chat ever messaged.
    const create =
      source !== 'firstSync' && Object.keys(r).every(f => f === 'id' || f === 'conditional' || Object.hasOwn(patch, f));
    const before = this.reportedState(key, twins);
    if (source === 'history') for (const field of before.observed) delete patch[field];
    if (!Object.keys(patch).length) return;
    const after: ReportedState = {
      muteEndTime: Object.hasOwn(patch, 'muteEndTime') ? (patch.muteEndTime ?? null) : before.muteEndTime,
      archived: patch.archived ?? before.archived,
      observed: [...new Set([...before.observed, ...(Object.keys(patch) as ChatStateField[])])],
    };
    this.reportedStates.set(key, after);
    for (const twin of twins) this.reportedStates.delete(twin);
    const written = twins.length
      ? this.chatStateStore.fold(this.sessionId, key, twins, patch, create)
      : this.chatStateStore.remember(this.sessionId, key, patch, create);
    // The row of a twin the fold takes up goes, and with it the count kept under that spelling.
    for (const twin of twins) if (this.chats.get(twin)?.unreadCount) this.noteUnread(twin);
    if (source !== 'live') return;
    const from: ReportedState = {
      ...before,
      ...(setBeforeLink.includes('muteEndTime') ? { muteEndTime: after.muteEndTime } : {}),
      ...(setBeforeLink.includes('archived') ? { archived: after.archived } : {}),
    };
    this.reportChatUpdate(this.reportedIds(id, key, twins), from, after, written);
  }

  /**
   * The ids a chat's report names: each spelling the chat is listed under, as its listing row and its messages name
   * it, else the spelling the update named.
   */
  private reportedIds(id: string, key: string, twins: string[]): string[] {
    const listed = [...new Set([id, key, ...twins])].filter(k => this.isListed(k));
    return [...new Set((listed.length ? listed : [key]).map(k => this.toNeutralJid(k)))];
  }

  /**
   * The mute and archive a chat's last change left, under its state key or a twin, else as its persisted rows hold
   * them, merged as a listing reads them, else none.
   */
  private reportedState(key: string, twins: string[]): ReportedState {
    for (const k of [key, ...twins]) {
      const reported = this.reportedStates.get(k);
      if (reported) return reported;
    }
    const store = this.chatStateStore;
    const sid = this.sessionId;
    const rows = store && sid ? [key, ...twins].flatMap(k => store.get(sid, k) ?? []) : [];
    const persisted = mergeTwinStates(rows);
    if (!persisted) return NO_REPORTED_STATE;
    // A row written before this device was linked holds what an earlier link saw: this link's history is newer.
    const at = this.linkedAt;
    const seen = at === undefined ? persisted : mergeTwinStates(rows.filter(r => (r.updatedAt ?? at) >= at));
    return { muteEndTime: persisted.muteEndTime, archived: persisted.archived, observed: seen?.observed ?? [] };
  }

  /**
   * When WhatsApp linked this device, epoch ms, read from the credentials once the socket opens. A chat state persisted
   * before it was written by an earlier link of the session (its credentials lost and the account linked again), so
   * this link's history sync may tell it.
   */
  setLinkedAt(at: number | undefined): void {
    // The deletions kept for a chat's state a late collection brings are those of the account this link synced.
    if (at !== this.linkedAt) {
      this.bygoneDeletions.clear();
    }
    this.linkedAt = at;
  }

  /**
   * Hands on the chat's state once `written` settles, when the change shows in the listing's fields: a timed mute that
   * has run out reads unmuted, so replacing it with an unmute changes nothing a client sees. A failed write is
   * reported too: the chat record already carries the change, and the listing falls back to it.
   */
  private reportChatUpdate(ids: string[], before: ReportedState, after: ReportedState, written: Promise<void>): void {
    const onChatUpdate = this.onChatUpdate;
    if (!onChatUpdate) return;
    const muted = this.isMuted(after.muteEndTime);
    const muteExpiration = this.muteExpirationMs(after.muteEndTime);
    if (
      muted === this.isMuted(before.muteEndTime) &&
      muteExpiration === this.muteExpirationMs(before.muteEndTime) &&
      after.archived === before.archived
    ) {
      return;
    }
    const state = { muted, ...(muteExpiration === undefined ? {} : { muteExpiration }), archived: after.archived };
    const report = () => {
      for (const chatId of ids) onChatUpdate({ chatId, ...state });
    };
    void written.then(report, report);
  }

  /**
   * The one key a chat's persisted state lives under, whatever spelling the update carried: the phone
   * JID once the lid resolves, else the device-stripped lid, and anything else (a group) as is.
   * WhatsApp syncs a lid-migrated contact's pin, mute and archive under the lid while the chat record
   * may be keyed by phone, so keying the row by the raw id split one chat's state across two rows and
   * the listing read the one that never changed. A lid whose phone is mapped to more than one lid keeps its own key:
   * the phone is no one holder's chat ({@link timerKeys}).
   */
  private stateKey(id: string): string {
    return this.stateKeyOf(id).key;
  }

  /** The chat's state key, with the phone key a lid whose phone is mapped to more than one lid shares ({@link stateKeys}). */
  private stateKeyOf(id: string): { key: string; shared?: string } {
    const parsed = parseWaId(id);
    if (parsed.kind !== 'lid') return { key: this.toEngineJid(id) };
    const phone = this.resolveConfirmedPhone(id);
    if (!phone) return { key: `${parsed.userPart}@lid` };
    return this.mapsManyLids(phone)
      ? { key: `${parsed.userPart}@lid`, shared: `${phone}@s.whatsapp.net` }
      : { key: `${phone}@s.whatsapp.net` };
  }

  /**
   * The chat's persisted state. A row may still sit under a lid twin of the state key: written before
   * the mapping was learned, or by an earlier version that keyed rows by the raw id. The rows merge
   * field by field, as the fold does (see {@link mergeTwinStates}). A read never writes: the twin rows
   * are folded onto the state key on the chat's next change (see {@link persistChatState}). `recordIds`
   * are the raw ids of every chat record merged into the row, whose lids are twins too.
   */
  private chatState(rawId: string, recordIds: string[], lidIndex?: Map<string, string[]>): ChatStateValue | undefined {
    const store = this.chatStateStore;
    const sid = this.sessionId;
    if (!store || !sid) return undefined;
    return mergeTwinStates(this.stateKeys(rawId, recordIds, lidIndex).flatMap(k => store.get(sid, k) ?? []));
  }

  /**
   * The chat's state key and the lid twins its state rows can sit under (see {@link stateTwins}). A lid whose phone is
   * mapped to more than one lid reads the phone's row after its own: what was written there before the phone was known
   * to have a second lid, when the two spellings were one chat.
   */
  private stateKeys(rawId: string, recordIds: string[], lidIndex?: Map<string, string[]>): string[] {
    const { key, shared } = this.stateKeyOf(rawId);
    return shared ? [key, shared] : [key, ...this.stateTwins(recordIds, key, lidIndex)];
  }

  /**
   * The lid spellings of a phone-keyed state key: the lids among the chat's own record ids, and the
   * ones this session's mappings and the persisted table pair with the phone. The own lids matter when
   * only the contact record resolves them, which neither mapping source holds. None for a phone mapped to more than
   * one lid: each lid's rows are its holder's ({@link stateKey}).
   */
  private stateTwins(rawIds: string[], key: string, lidIndex?: Map<string, string[]>): string[] {
    const parsed = parseWaId(key);
    if (parsed.kind !== 'user' || this.mapsManyLids(parsed.userPart)) return [];
    const twins = new Set<string>();
    const mapped = lidIndex ? lidIndex.get(parsed.userPart) : this.lidsOfPhone.get(parsed.userPart);
    for (const lid of mapped ?? []) twins.add(`${userPart(lid)}@lid`);
    for (const lid of this.lidStore?.lidsForPhone(parsed.userPart) ?? []) twins.add(`${lid}@lid`);
    for (const rawId of rawIds) {
      const raw = parseWaId(rawId);
      if (raw.kind === 'lid') twins.add(`${raw.userPart}@lid`);
    }
    return [...twins];
  }

  /**
   * Project the incrementally maintained {@link lidsOfPhone} index as a Map of phone digits to lid
   * arrays (raw when `normalize` is false, `<digits>@lid` when true), avoiding an O(N) walk over `lidToPn`.
   */
  private lidKeysByPhone(normalize = false): Map<string, string[]> {
    const index = new Map<string, string[]>();
    for (const [phone, lids] of this.lidsOfPhone) {
      const list: string[] = [];
      for (const lid of lids) {
        list.push(normalize ? `${userPart(lid)}@lid` : lid);
      }
      index.set(phone, list);
    }
    return index;
  }

  /** Phone digits to the normalized lid JIDs this session maps to them, derived from {@link lidsOfPhone}. */
  private lidsByPhone(): Map<string, string[]> {
    return this.lidKeysByPhone(true);
  }

  /**
   * Normalise a raw muteEndTime to canonical epoch ms, or null (0/absent = unmuted). A mute with no end
   * keeps the -1 sentinel rather than scaling it. See {@link isMuted}.
   */
  private normalizeMuteEndTime(v: number | { toNumber(): number } | null | undefined): number | null {
    const n = this.toUnixSeconds(v);
    if (!n) return null;
    if (n < 0) return -1;
    return n < 1e12 ? n * 1000 : n;
  }

  /**
   * Best-known display name for a chat id when Baileys gave the chat no title (#369). Prefers the saved
   * contact name, then verifiedName, then pushName (`notify`), the first of them that is a real name; for
   * a @lid chat it also tries the contact saved under `phone`, the number the row lists. A phone-keyed
   * chat with no name falls back to its digits. A privacy id does not: those digits are not a phone
   * number, and the listing carries the mapped number separately. The title a history sync gave the contact
   * comes last, and for a privacy id whose number is not known the masked number WhatsApp sent for it.
   */
  private resolveContactName(id: string, phone?: string): string {
    const direct = this.contactDisplayName(id, id, phone);
    if (direct) {
      return direct;
    }
    if (parseWaId(id).kind !== 'lid') {
      return userPart(id);
    }
    if (!phone) {
      const title = this.realName(id, this.currentTitle(this.contacts.get(id)?.title, id));
      return title && isNumberText(title) ? title : '';
    }
    return (
      numberKeys(phone)
        .map(key => this.contactDisplayName(key, id, phone))
        .find(Boolean) ?? ''
    );
  }

  /**
   * The chat title to list. For a person, the saved address-book name wins over the chat record's
   * name, as WhatsApp titles the chat: the record holds the title it had when the device was linked, which can be the
   * profile name, and WhatsApp sends no later one for a person. A group or channel keeps its own title. Without a saved
   * name, a real chat-record name stands, else the contact's, else nothing for a privacy id. `keys` are the spellings of
   * the chat's id ({@link stateKeys}).
   */
  private chatDisplayName(
    id: string,
    records: Array<{ name?: string | null }>,
    keys: string[],
    phone?: string,
  ): string {
    const saved = this.savedContactName(id, keys, phone);
    if (saved) return saved;
    for (const record of records) {
      const name = this.realName(id, this.currentTitle(record.name, id, phone));
      if (name) return name;
    }
    return this.resolveContactName(id, phone);
  }

  /**
   * The saved address-book name of a 1:1 chat, behind the `phone` a privacy id lists or under any of the spellings `keys`
   * of its id. The contact of a number names every chat of that number, before a contact saved under a lid of it:
   * WhatsApp Web copies its name to each lid paired with the number, and takes a lid that a newer one replaced for an
   * account that is no longer active.
   */
  private savedContactName(id: string, keys: string[], phone?: string): string | undefined {
    for (const key of [...numberKeys(phone), ...keys]) {
      const name = this.realName(id, this.contacts.get(key)?.name);
      if (name) return name;
    }
    return undefined;
  }

  /** `name` trimmed, or undefined when it is blank or only the privacy id itself: neither is a name. */
  private realName(id: string, name: string | null | undefined): string | undefined {
    const trimmed = name?.trim();
    return trimmed && !this.isLidIdentityLabel(id, trimmed) ? trimmed : undefined;
  }

  /** True when the label is only the privacy id itself (`2714…` or `2714…@lid`), which is no name. */
  private isLidIdentityLabel(id: string, name: string): boolean {
    const parsed = parseWaId(id);
    if (parsed.kind !== 'lid') return false;
    const trimmed = name.trim();
    return trimmed === parsed.userPart || trimmed === `${parsed.userPart}@lid`;
  }

  /** The first of the saved, verified and push names and the title of the contact filed under `key` that names chat `id`. */
  private contactDisplayName(key: string, id: string, phone?: string): string | undefined {
    const c = this.contacts.get(key);
    return c
      ? [c.name, c.verifiedName, c.notify, this.titleOf(c, phone)].map(name => this.realName(id, name)).find(Boolean)
      : undefined;
  }

  /**
   * The history title of a contact whose number is `phone`, when it is a name. Under a privacy id it can be the number
   * with its digits masked: WhatsApp sends that as the chat's `displayName` (`MASKED_PHONE_NUMBER` in WhatsApp Web),
   * which Baileys takes for the name.
   */
  private titleOf(c: StoredContact, phone?: string): string | undefined {
    const title = this.currentTitle(c.title, c.id, phone);
    return title && parseWaId(c.id).kind === 'lid' && isNumberText(title) ? undefined : title;
  }

  /**
   * `title`, unless it repeats a saved name that the contact of `id`, or one of its number, no longer has. Asked when the
   * title is read, as the number behind a privacy id can be learned after the contact was changed.
   */
  private currentTitle(title: string | null | undefined, id: string, phone?: string): string | undefined {
    const name = title?.trim();
    if (!name) return undefined;
    const number = phone ?? (parseWaId(id).kind === 'user' ? userPart(id) : undefined);
    const keys = [id, this.toNeutralJid(id), ...(number ? this.chatTwins(`${number}@s.whatsapp.net`) : [])];
    return keys.some(key => this.formerNames.get(key)?.includes(name)) ? undefined : name;
  }

  private toUnixSeconds(ts: BaileysTimestamp): number {
    return toUnixSeconds(ts, 0);
  }
}
