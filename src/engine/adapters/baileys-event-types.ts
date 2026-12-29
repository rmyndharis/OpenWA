import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage, WAMessageKey, WASocket } from '@whiskeysockets/baileys';
import type { Dispatcher } from 'undici';
import type { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { type createLogger } from '../../common/services/logger.service';
import { Contact, EngineEventCallbacks, MessageType, PresenceState } from '../interfaces/whatsapp-engine.interface';
import { keyParticipant, normalizeBaileysContent } from './baileys-message-mapper';
import { parseBaileysNumber, toUnixSeconds, type BaileysTimestamp } from './baileys-history';
import { bytesOf, senderForms, withoutDevice } from './baileys-secret-payload';
import type { BaileysSessionStore } from './baileys-session-store';
import { isDroppedEphemeral } from './inbound-media-cap';
import { parseWaId, userPart } from '../identity/wa-id';

/** How many ids the record of deletes for everyone keeps before it forgets the oldest. */
export const DELETED_FOR_EVERYONE_LIMIT = 5_000;

/** How many server ids of acknowledged channel posts are kept before the oldest is forgotten. */
export const SERVER_ID_LIMIT = 500;

/** Max changes parked or preparing concurrently before falling back to immediate evaluation. */
export const CHANGES_PARKED_LIMIT = 64;

/** How long an id stays held for the session's outcome; a receipt not settled by then is let go. */
export const OUTCOME_HOLD_MS = 5 * 60_000;

/** The slice of Baileys' PresenceData this adapter reads. */
export interface RawPresence {
  lastKnownPresence?: PresenceState;
  lastSeen?: number;
  groupOnlineCount?: number;
}

/** A group member as the roster shows them: every id form they are listed under, and whether they are an admin. */
export interface GroupMember {
  ids: string[];
  admin: boolean;
}

/**
 * A change of the stored copy of a message, as data, so one the store refused can be kept and applied once it answers:
 * a delete blanks the copy, an edit sets its text, a removal drops a copy a conflicting delivery stored (`envelope` is
 * that delivery's key). Each is judged against the copy when it is applied, as `mayChange` judges it (`anyAuthor` is
 * its delete exemption), a removal by the key the copy still carries. The server id of a channel post (`server-id`) is
 * no author's change: the copy takes it as it is.
 */
export type StoredChange = AuthoredChange | { kind: 'server-id'; serverId: string };

/** A change of the stored copy of a message that a delivery made: judged against the copy as `mayChange` judges it. */
export interface AuthoredChange {
  kind: 'blank' | 'text' | 'remove';
  envelope: WAMessageKey;
  anyAuthor: boolean;
  body?: string;
}

/**
 * A kept message being handed back (see BaileysEvents.redeliverInbound): `unread`, the store failure that kept it from
 * being read again; `announced`, set as what it carries (a vote, an RSVP, a change of a message) goes out; `held`, set
 * when that would have to wait for the message it changes, still being processed (see announceWhenHandedOn).
 */
export interface Redelivery {
  unread?: unknown;
  announced?: boolean;
  held?: boolean;
}

/** The subset of a Baileys `messages.update` entry this adapter reads. */
export interface BaileysMessageUpdate {
  key?: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null; participant?: string | null };
  update?: {
    status?: number | null;
    eventResponses?: BaileysEventResponse[] | null;
    /** A channel post's key as WhatsApp's acknowledgement completes it, with the server id a delete needs. */
    key?: { server_id?: string | null } | null;
  };
}

/** A decrypted RSVP as Baileys re-emits it under `update.eventResponses`. */
export interface BaileysEventResponse {
  eventResponseMessageKey?: WAMessageKey | null;
  senderTimestampMs?: number | { toNumber(): number } | null;
  response?: {
    response?: number | null;
    timestampMs?: number | { toNumber(): number } | null;
    extraGuestCount?: number | null;
  } | null;
}

/** State tracked while an inbound message is still being processed. */
export interface InboundInFlightEntry {
  key: WAMessageKey;
  message: WAMessage['message'];
  done: Promise<void>;
  timestamp: number;
  order: number;
}

/** Latest edit received while the target message is still being processed. */
export interface PendingEditEntry {
  envelope: WAMessageKey;
  body: string;
  afterOtherText: boolean;
  resolve?: (jid: string) => string | null;
}

/** Active outcome-hold state for an inbound message id awaiting session settlement. */
export interface OutcomeHoldEntry {
  count: number;
  ended: Promise<void>;
  free: () => void;
  timers: Set<ReturnType<typeof setTimeout>>;
}

/** Tracks whether an inbound message went out or was handed elsewhere before a teardown fenced it. */
export interface InboundOutcome {
  done?: boolean;
}

/** Changes queued to be announced right after an in-flight message is emitted. */
export interface AwaitingEmitEntry {
  announce: Array<{
    /** Absent for a change the session was told of at once (see announceWhenHandedOn). */
    announce?: () => void;
    change?: { msg: WAMessage; clears?: number; out?: InboundOutcome };
    /** Whether the change is a delete for everyone. */
    deletes: boolean;
  }>;
  timer: ReturnType<typeof setTimeout>;
  generation: number;
}

/** A read of the store that failed, handed on by a reader that cannot go on without what it would have read. */
export class StoreUnreadable extends Error {
  constructor(readonly cause: unknown) {
    super('The message store could not be read');
  }
}

export interface BaileysEventsHost {
  /** Live socket handle for media re-upload requests (inbound media download). */
  getSocket(): WASocket;
  /** Raw socket handle, null before connect; rejectCall must tell "not connected" apart from a live socket. */
  getSocketOrNull(): WASocket | null;
  readonly logger: ReturnType<typeof createLogger>;
  toNeutralJid(jid: string): string;
  normalizedSelfJid(): string;
  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  loadLib(): Promise<typeof BaileysLib>;
  /** Session proxy dispatcher for the media download; undefined = direct. */
  getFetchDispatcher(): Dispatcher | undefined;
  /** The adapter's inbound media download gate (shared so the bound holds across all inbound paths). */
  readonly inboundLimiter: ConcurrencyLimiter;
  /** Learn any lid->pn pair a message key carries (also writes through to the persistent table). */
  recordKeyLidMappings(
    key: Pick<WAMessageKey, 'remoteJid' | 'remoteJidAlt' | 'participant' | 'participantAlt' | 'fromMe'>,
  ): void;
  /**
   * Seed the chat's last-message preview + sort time from an inbound message. `withhold` keeps its text out of the
   * preview, for a message the session drops (see isDroppedEphemeral): its key, time and place in the order still count.
   */
  recordMessage(msg: WAMessage, type?: MessageType, order?: number, withhold?: boolean): void;
  /** Reserve a message's place in the observed order on arrival, ahead of any limiter, store or media wait. */
  nextMessageOrder?(): number;
  /** Note a message the chat received ahead of that, and whether it counts as unread. Answers whether it is new. */
  noteInbound?: BaileysSessionStore['noteInbound'];
  /**
   * Another device of the account read message `messageId` of the chat, or played it, while the ones `received` tells
   * are still being processed (see BaileysEvents.receivedInFlight): the chat's unread count goes down.
   */
  readElsewhere?: BaileysSessionStore['readElsewhere'];
  /** Count a message the chat received that Baileys counts for no chat. */
  countUnread?(message: WAMessage): void;
  /** Apply a message edit to the chat preview, when `accept` (if given) accepts the key the preview holds. */
  recordMessageEdit(
    chatId: string,
    messageId: string,
    text: string,
    type?: MessageType,
    accept?: (key: WAMessageKey) => boolean,
  ): void;
  findPersistedLidPhone?(jid: string): Promise<string | null>;
  /** Persist an inbound message to the store; undefined when no store is configured. */
  putStoredMessage(msg: WAMessage): Promise<void> | undefined;
  /** Rewrite a stored message in place (see BaileysMessageStore.update); undefined without a store. */
  updateStoredMessage(messageId: string, change: (stored: WAMessage) => WAMessage | null): Promise<void> | undefined;
  /** Rewrite the copy of a message the session keeps to be written once the database answers (see putStoredMessage). */
  reviseKeptCopy?(messageId: string, revise: (raw: string) => string): void;
  /**
   * True exactly once for the id of a message this session sent through the API, whose library echo
   * is arriving; false for anything the session did not send (see OwnSendRegistry).
   */
  consumeOwnSend(id: string | null | undefined): boolean;
  /** Whether `id` is that of a change this session sent (see newChangeId in BaileysMessagingHost), not of a message. */
  isOwnChange?(id: string | null | undefined): boolean;
  /** Whether the account sent this group message, or posted this status, lately (see BaileysResendGuard.wasSent). */
  wasSent?(chat: string, id: string): boolean;
  /** Somebody other than the account confirmed this group message or status (see BaileysResendGuard.noteReceived). */
  noteReceived?(chat: string, id: string): void;
  /** Whether what WhatsApp refused under this id is the copy for one device (see BaileysResendGuard.isOneCopy). */
  isOneCopy?(chat: string, id: string): boolean;
  /** Delete a stored message while `shouldRemove` accepts the copy held then; undefined without a store. */
  removeStoredMessage(messageId: string, shouldRemove: (stored: WAMessage) => boolean): Promise<void> | undefined;
  /** A message this session already delivered or sent, from the persistent store; undefined without a store. */
  getStoredMessage(messageId: string): Promise<WAMessage | null> | undefined;
  /**
   * Keep a message whose stored target could not be read (the store failed, not answered that it holds none), or a
   * message cut short by a teardown, for the session to hand back once ready (see BaileysEvents.redeliverInbound);
   * undefined without a session.
   */
  keepUnreadInbound?(msg: WAMessage, targetId?: string, teardown?: boolean): void;
  /** Whether the session keeps a message that changes `targetId` (see keepUnreadInbound); undefined without a session. */
  isChangeKept?(targetId: string): boolean;
  /** Whether the session keeps message `messageId` itself, not only a change of it; undefined without a session. */
  isMessageKept?(messageId: string): boolean;
  /** Whether the session keeps the copy of `messageId` the store refused, to write it once it answers. */
  isStoredCopyKept?(messageId: string): boolean;
  /**
   * How many times the account was unlinked and its stored state cleared. A write the store refused, or a read it could
   * not answer, is kept only while this has not moved since it began: a stop, a replaced connection or a destroy leave
   * the account linked, an unlink does not.
   */
  accountClears?(): number;
  /** Whether the engine is READY now: a handed-back change goes out only then (see announceWhenHandedOn). */
  isReady?(): boolean;
  /**
   * Keep a change of the stored copy of `messageId` the store refused (`changeId` names the message that made it), for
   * the session to hand back once the store answers (see BaileysEvents.restoreStoredChange); undefined without one.
   */
  keepStoredChange?(messageId: string, changeId: string, change: StoredChange): void;
  /** The currently-registered admitInbound callback, if any (assigned at initialize()). */
  getAdmitInbound?(): EngineEventCallbacks['admitInbound'];
  /** The Baileys module once loaded (it is, before any socket exists), without waiting for it. */
  getLoadedLib?(): typeof BaileysLib | undefined;
  /** The currently-registered onMessage callback, if any (assigned at initialize()). */
  getOnMessage(): EngineEventCallbacks['onMessage'];
  /** The currently-registered onMessageCreate callback, if any (assigned at initialize()). */
  getOnMessageCreate(): EngineEventCallbacks['onMessageCreate'];
  /** The currently-registered onMessageRevoked callback, if any (assigned at initialize()). */
  getOnMessageRevoked(): EngineEventCallbacks['onMessageRevoked'];
  /** The currently-registered onMessageEdited callback, if any (assigned at initialize()). */
  getOnMessageEdited(): EngineEventCallbacks['onMessageEdited'];
  /** The currently-registered onMessageReaction callback, if any (assigned at initialize()). */
  getOnMessageReaction(): EngineEventCallbacks['onMessageReaction'];
  /** The currently-registered onMessageAck callback, if any (assigned at initialize()). */
  getOnMessageAck(): EngineEventCallbacks['onMessageAck'];
  /** The currently-registered onMessageReceipt callback, if any (assigned at initialize()). */
  getOnMessageReceipt(): EngineEventCallbacks['onMessageReceipt'];
  /**
   * The members of a group, one list per member holding every id form the roster gives them (`id`, `lid`,
   * `phoneNumber`), from the cached metadata when it is fresh. Null when the roster cannot be read. Without it
   * a group message keeps no aggregate ack.
   */
  readGroupRoster?(groupId: string): Promise<string[][] | null>;
  /**
   * The same members, each with whether the roster shows them an admin. Null when the roster cannot be read; a group
   * delete of someone else's message is then applied as an admin's.
   */
  readGroupMembers?(groupId: string): Promise<GroupMember[] | null>;
  /**
   * The same members from the cached group metadata alone: never a query, so it answers at once, and null when the
   * cache holds none (nothing read yet, expired, or switched off by `BAILEYS_GROUP_METADATA_CACHE_TTL_MS=0`).
   */
  peekGroupMembers?(groupId: string): GroupMember[] | null;
  /** The phone user part the session knows for a lid, or null; no network read. */
  resolvePhone?(jid: string): string | null;
  /** The same from pairs WhatsApp reported alone, without the numbers that were only looked up. */
  resolveConfirmedPhone?(jid: string): string | null;
  /** The lid jid the session knows for a phone jid or lid, or null; no network read. */
  lidOf?(jid: string): string | null;
  /** The currently-registered onGroupEvent callback, if any (assigned at initialize()). */
  getOnGroupEvent(): EngineEventCallbacks['onGroupEvent'];
  /** The currently-registered onEventResponse callback, if any (assigned at initialize()). */
  getOnEventResponse(): EngineEventCallbacks['onEventResponse'];
  /** The currently-registered onPollVote callback, if any (assigned at initialize()). */
  getOnPollVote(): EngineEventCallbacks['onPollVote'];
  /** A contact from the session's own store, by any id dialect; no network read. */
  findContact(contactId: string): Contact | null;
  /** The currently-registered onCall callback, if any (assigned at initialize()). */
  getOnCall(): EngineEventCallbacks['onCall'];
  /** The currently-registered onPresenceUpdate callback, if any (assigned at initialize()). */
  getOnPresenceUpdate(): EngineEventCallbacks['onPresenceUpdate'];
  /** The currently-registered onCallOutcome callback, if any (assigned at initialize()). */
  getOnCallOutcome(): EngineEventCallbacks['onCallOutcome'];
}

/**
 * Whether two ids provably name different chats or people. Each side is a jid plus the other-dialect twin WhatsApp may
 * send beside it (`remoteJidAlt`, `participantAlt`), compared as `toNeutralJid` writes them, so a lid that function
 * resolves matches its phone number. The adapter's own resolves only the account's lid. A side that carries a phone
 * number of its own is compared by it: a lid sent with its sender's number differs from another number exactly as that
 * number would, so a contact whose number changed, sending its lid and the new number against a message kept under the
 * old number only, reads as somebody else, as the same change sent by number does. A lid with no number beside it that
 * `toNeutralJid` cannot resolve may still be the phone number on the other side, so that pair is never called
 * different, and neither is a side with no id: a caller that drops on a mismatch fails open there, which still lets a
 * sender known only by such a lid through.
 */
export function differentWaIds(
  a: ReadonlyArray<string | null | undefined>,
  b: ReadonlyArray<string | null | undefined>,
  toNeutralJid: (jid: string) => string,
): boolean {
  const x = a.filter((j): j is string => !!j).map(toNeutralJid);
  const y = b.filter((j): j is string => !!j).map(toNeutralJid);
  if (!x.length || !y.length || x.some(j => y.includes(j))) return false;
  const lidGap = (p: string[], q: string[]): boolean =>
    p.some(j => j.endsWith('@lid')) &&
    !p.some(j => j.endsWith('@c.us')) &&
    !q.some(j => j.endsWith('@lid')) &&
    q.some(j => j.endsWith('@c.us'));
  return !lidGap(x, y) && !lidGap(y, x);
}

/**
 * The ids a message key names its chat by, for {@link differentWaIds}. On a key of the account's own
 * message Baileys fills `remoteJidAlt` from the sender's addressing, which is the account itself rather
 * than the chat, so it is left out there (as mayChange and recordKeyLidMappings leave it out).
 */
export function keyChatIds(key: {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  fromMe?: boolean | null;
}): Array<string | null | undefined> {
  return [key.remoteJid, key.fromMe === true ? undefined : key.remoteJidAlt];
}

/** A message as the session keeps it to hand back (see keepUnreadInbound): JSON, its content in the protocol's JSON form. */
export const keptInboundRaw = (b: typeof BaileysLib, msg: WAMessage): string =>
  JSON.stringify(msg, b.BufferJSON.replacer);

/**
 * A kept message read back as it arrived: its content revived into the protocol's own classes, so its bytes, enums and
 * 64-bit numbers read as they did live rather than as the strings the JSON form holds.
 */
export function revivedInbound(b: typeof BaileysLib, raw: string): WAMessage {
  const msg = JSON.parse(raw, b.BufferJSON.reviver) as WAMessage;
  if (msg.message) msg.message = b.proto.Message.fromObject(msg.message);
  return msg;
}

/** What gives the stored copy of a channel post its server id: null for a copy that already names it. */
export const namingServerId =
  (serverId: string) =>
  (stored: WAMessage): WAMessage | null =>
    stored.key.server_id === serverId ? null : { ...stored, key: { ...stored.key, server_id: serverId } };

/** Whether a stored copy still carries the key of a delivery: its chat, its sender and its direction. */
export const sameDelivery = (stored: WAMessageKey | null | undefined, key: WAMessageKey): boolean =>
  stored?.remoteJid === key.remoteJid &&
  keyParticipant(stored ?? {}) === keyParticipant(key) &&
  (stored?.fromMe === true) === (key.fromMe === true);

/** Protocol-message edit timestamps are milliseconds; the enclosing message timestamp is seconds. */
export function toEditUnixSeconds(timestampMs: BaileysTimestamp, fallback: BaileysTimestamp): number {
  const milliseconds = parseBaileysNumber(timestampMs);
  return milliseconds !== undefined ? Math.floor(milliseconds / 1000) : toUnixSeconds(fallback);
}

/**
 * Matches any jid of this account, in either dialect and from any of its devices (user parts are
 * compared). Answers false for everything while the account's own id is unknown. A lid matches only the
 * credentials' own `user.lid`: identity is not derived from the session's lid mapping, so credentials
 * without one match no lid, and a caller that must still recognise the account's lid checks the reported
 * pairs itself (see readMemberRoster).
 */
export function selfMatcherFor(host: BaileysEventsHost): (jid: string | null | undefined) => boolean {
  const selfJid = host.normalizedSelfJid();
  if (!selfJid) {
    return () => false;
  }
  const phone = userPart(selfJid);
  const lid = host.getSocketOrNull()?.user?.lid;
  const lidUser = lid ? userPart(lid) : undefined;
  return (jid: string | null | undefined): boolean => {
    if (!jid) return false;
    const { kind, userPart: user } = parseWaId(jid);
    if (kind === 'user') return user === phone;
    return kind === 'lid' && user === lidUser;
  };
}

/** The account's own bare phone and lid jids (device suffix stripped) from the active socket user. */
export function ownBareJidsFor(host: BaileysEventsHost): string[] {
  const user = host.getSocketOrNull()?.user;
  return [user?.id, user?.lid].filter((jid): jid is string => !!jid).map(withoutDevice);
}

/**
 * The id forms to try for one party of a payload encrypted under a message secret: `senderForms`, with
 * each lid also tried as its session-known phone number (`toNeutralJid` for the account's own lid or
 * `host.resolvePhone` for a contact) and each phone form also tried as its session-known lid
 * (`host.lidOf`). A message written under phone addressing can be edited, reacted to or voted on under
 * lid addressing (or vice versa), even when the key omits `remoteJidAlt` or `participantAlt`.
 */
export function decryptionSenderFormsFor(host: BaileysEventsHost, key: WAMessageKey, own: readonly string[]): string[] {
  const expanded = senderForms(key, own).flatMap(jid => {
    const { kind } = parseWaId(jid);
    if (kind === 'lid') {
      const neutral = host.toNeutralJid(jid);
      const phone = neutral.endsWith('@c.us') ? userPart(neutral) : host.resolvePhone?.(jid);
      return phone ? [jid, `${userPart(phone)}@s.whatsapp.net`] : [jid];
    }
    if (kind === 'user') {
      const lid = host.lidOf?.(jid);
      return lid ? [jid, `${userPart(lid)}@lid`] : [jid];
    }
    return [jid];
  });
  return [...new Set(expanded)];
}

/**
 * The secret of a message the session's store does not hold. The library files one for every message it is handed, those
 * of a history sync included, under the chat and the author until the message is deleted, so a key that names another
 * author finds none. Null for a disappearing message the session drops, whose encrypted changes are not told.
 */
export async function librarySecretFor(
  host: BaileysEventsHost,
  b: typeof BaileysLib,
  key: WAMessageKey,
): Promise<Buffer | null | undefined> {
  const socket = host.getSocketOrNull();
  const chat = key.remoteJid;
  if (!socket || !chat) return undefined;
  const remoteJidAlt = key.fromMe ? undefined : key.remoteJidAlt;
  const chats = new Set([chat, ...decryptionSenderFormsFor(host, { remoteJid: chat, remoteJidAlt }, [])]);
  const authors = decryptionSenderFormsFor(host, key, ownBareJidsFor(host));
  const ids = [...chats].flatMap(remoteJid =>
    authors.flatMap(participant => b.getMessageSecretKeyId({ ...key, remoteJid, participant }, socket.user?.id) ?? []),
  );
  const records = await socket.authState.keys.get('message-secret', ids);
  const record = ids.map(id => records[id]).find(Boolean);
  if (!record) return undefined;
  // Only a message that disappears has an end, and a status.
  const dropped = isDroppedEphemeral({
    ephemeralDuration: record.expiresAtS,
    fromMe: key.fromMe === true,
    isStatusBroadcast: chat === 'status@broadcast',
  });
  return dropped ? null : bytesOf(record.secret);
}

/**
 * A message whose stored target could not be read: kept for the session to hand back once the store answers, or, when
 * it is such a message handed back, the failure noted for redeliverInbound to throw.
 */
export function keepUnreadFor(
  host: BaileysEventsHost,
  msg: WAMessage,
  opts: { redelivery?: Redelivery; out?: InboundOutcome },
  error: unknown,
  targetId: string | undefined,
): void {
  if (opts.redelivery) {
    opts.redelivery.unread = error;
    if (opts.out) opts.out.done = true;
    return;
  }
  if (opts.out?.done) return;
  if (opts.out) opts.out.done = true;
  host.logger.warn('Keeping a message whose stored target could not be read, to read it once the store answers', {
    msgId: msg.key.id ?? 'unknown',
    targetId: targetId ?? 'unknown',
    error: error instanceof Error ? error.message : String(error),
    action: 'baileys_inbound_kept',
  });
  host.keepUnreadInbound?.(msg, targetId);
}

/**
 * Whether an edit, reaction, poll vote or RSVP is kept behind a change of the same message the session keeps (see
 * keepUnreadInbound): applied now, it would be undone by the older one handed back after it (a vote or an RSVP
 * replaces the voter's last one). Handed back itself, it comes after that one, in the order both arrived in. `held`
 * keeps one whose answer was held for such a change (see decryptedResponses), and a delete of a message that is itself
 * kept (see isMessageKept), without asking what the session keeps by now.
 */
export function keptBehindFor(
  host: BaileysEventsHost,
  msg: WAMessage,
  targetId: string | null | undefined,
  opts: { redelivery?: unknown; out?: InboundOutcome },
  held = false,
): boolean {
  if (opts.redelivery || !targetId || (!held && host.isChangeKept?.(targetId) !== true)) return false;
  if (opts.out) opts.out.done = true;
  host.logger.warn('Keeping a change of a message behind one of it that is kept, to land after it', {
    msgId: msg.key.id ?? 'unknown',
    targetId,
    action: 'baileys_inbound_kept_behind',
  });
  host.keepUnreadInbound?.(msg, targetId);
  return true;
}

/** The message a kept message waits behind once handed back: the one it changes, else its own. */
export function keptTargetId(b: typeof BaileysLib | undefined, msg: WAMessage): string | undefined {
  const content = normalizeBaileysContent(msg.message, b?.normalizeMessageContent);
  return (
    content?.protocolMessage?.key?.id ??
    content?.reactionMessage?.key?.id ??
    content?.secretEncryptedMessage?.targetMessageKey?.id ??
    content?.encReactionMessage?.targetMessageKey?.id ??
    content?.pollUpdateMessage?.pollCreationMessageKey?.id ??
    content?.encEventResponseMessage?.eventCreationMessageKey?.id ??
    msg.key.id ??
    undefined
  );
}

/** A message a teardown cut before it went out: kept for the session's next engine, read then as on arrival. */
export function keepCutFor(
  host: BaileysEventsHost,
  msg: WAMessage,
  opts: { redelivery?: Redelivery; clears?: number; out?: InboundOutcome },
): void {
  if (opts.redelivery) return;
  if (opts.clears !== host.accountClears?.()) return;
  if (opts.out) opts.out.done = true;
  const targetId = keptTargetId(host.getLoadedLib?.(), msg);
  host.logger.debug("Keeping a message a teardown cut short, for the session's next engine", {
    msgId: msg.key.id ?? 'unknown',
    ...(targetId ? { targetId } : {}),
    action: 'baileys_inbound_kept_at_teardown',
  });
  host.keepUnreadInbound?.(msg, targetId, true);
}
