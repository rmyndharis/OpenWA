import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { chatKind } from '../../engine/identity/wa-id';
import { Message, MessageDirection, MessageStatus, type MessageEngineRef } from '../message/entities/message.entity';
import { REVOKED_ROW_PATCH } from './message-row.mapper';
import { outboxPayloadPredicate, revokeSourceFor } from './message-row-judgement';
import { slotNames, type ChangeSlots, type OwnRow } from './message-change-park';
import { RECOVERY_MAX_AGE_MS, RECOVERY_MAX_RECORDS } from '../../common/utils/recovery-queue';
import type { KeptInboundKind } from './received-row';
import type { MutationSource, StoredMessageRef } from './message-mutation-guard';
import type { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import type { PreparedWebhookDelivery } from '../webhook/webhook.service';
import { isMessagePayload } from '../../core/hooks/hook-results';
import type { LoggerService } from '../../common/services/logger.service';

/**
 * Delay before retrying an ack UPDATE that matched 0 rows. A fast delivered/read ack can arrive before
 * the send's 2nd save (which writes waMessageId) has committed, so the first UPDATE finds no row. One
 * retry after this delay closes that race; the forward-only transition guard keeps it idempotent.
 */
export const ACK_RECONCILE_DELAY_MS = 750;

/**
 * Delay before the single retry of a message insert that failed transiently (lock contention, a
 * dropped connection, a pool timeout). The engine delivers each message once, so without the retry
 * one busy moment loses the row for good.
 */
export const PERSIST_RETRY_DELAY_MS = 300;

/**
 * The most often one engine stamps its session's `lastActiveAt`. Its readers (the session response, the dashboard,
 * the data export) need nothing near per-message precision, so a write per message cost a row version per message
 * on the one session row for nothing. `lastActive` can therefore lag the latest message by up to this long.
 */
export const LAST_ACTIVE_WRITE_WINDOW_MS = 30_000;

/** How many message ids a session remembers for one purpose (see markedEdited). */
export const MESSAGE_IDS_KEPT_PER_SESSION = 500;

/** Bounds of the changes kept while the database refuses them: per message id, and for how long one with content stays. */
export const PARKED_CHANGES_MAX = RECOVERY_MAX_RECORDS.change;
export const PARKED_CHANGE_MAX_AGE_MS = RECOVERY_MAX_AGE_MS;
/** Changes of one kind kept for one message whose claims disagree, each judged against the row when it is tried. */
export const PARKED_VARIANTS_MAX = 4;

/** The one pass the kept changes get at shutdown, once the engines are gone (a stage of shutdown-budget.ts). */
export const PARKED_CHANGES_SHUTDOWN_PASS_MS = 1_000;

/**
 * Value snapshot of the in-flight mutation fields that affect `withChangesMadeInFlight()`.
 * Used to detect post-prepare edits or revokes without relying on object reference identity.
 */
export interface InFlightMutationSnapshot {
  revoked: boolean;
  revokeAnnounced: boolean;
  editedBody: string | undefined;
  edited: boolean;
  rowMarked: boolean;
}

export const snapshotInFlight = (entry: InFlightEntry, rowMarked = false): InFlightMutationSnapshot => ({
  revoked: entry?.revoked === true,
  revokeAnnounced: entry?.revokeAnnounced === true,
  editedBody: entry?.editedBody,
  edited: entry?.edited === true,
  rowMarked,
});

export const sameInFlightSnapshot = (a: InFlightMutationSnapshot, b: InFlightMutationSnapshot): boolean =>
  a.revoked === b.revoked &&
  a.revokeAnnounced === b.revokeAnnounced &&
  a.editedBody === b.editedBody &&
  a.edited === b.edited &&
  a.rowMarked === b.rowMarked;

/** What replaces a forward placeholder: the echo of the send, as the row it lost its insert with holds it. */
export interface ForwardEcho {
  waMessageId: string;
  type: Message['type'];
  body: Message['body'];
  metadata: Message['metadata'];
}

/** The time a kept clear of an unlinked account runs up to, or undefined for a record that names none. */
export function unlinkedAt(raw: string): Date | undefined {
  try {
    const at = new Date((JSON.parse(raw) as { before?: unknown }).before as string);
    return Number.isNaN(at.getTime()) ? undefined : at;
  } catch {
    return undefined;
  }
}

/** What an unlink drops of what is kept for the engine of the account it unlinked (see forgetKeptInbound). */
export const FORGOTTEN_AT_UNLINK: ReadonlySet<KeptInboundKind> = new Set([
  'message',
  'copy',
  'blank',
  'text',
  'remove',
  'server-id',
  'chat-state',
]);

/** The log line and action of each kind of kept inbound record given up. */
export const KEPT_INBOUND_LOSS: Readonly<Record<KeptInboundKind, [string, string]>> = {
  message: ["A received message kept for the session's engine could not be kept any longer", 'message_inbound_lost'],
  copy: ['The stored copy of a message the database refused could not be kept any longer', 'message_copy_lost'],
  blank: [
    'A delete of the stored copy of a message could not be kept any longer: its deleted text may survive in the copy',
    'message_copy_blank_lost',
  ],
  text: ['An edit of the stored copy of a message could not be kept any longer', 'message_copy_edit_lost'],
  remove: [
    'The removal of a stored copy a conflicting message left could not be kept any longer: the copy stays',
    'message_copy_remove_lost',
  ],
  'server-id': [
    'The server id of a channel post could not be kept any longer: a delete of the post may be refused once the session engine is built again or the gateway restarts',
    'message_copy_server_id_lost',
  ],
  story: [
    'A received status the database refused could not be kept any longer: it is not stored or announced',
    'status_ingest_lost',
  ],
  forward: [
    'The replace of a forward placeholder could not be kept any longer: the row stays a forward with no content',
    'message_forward_replace_lost',
  ],
  'story-removal': [
    'A status its poster deleted could not be removed: it stays listed until it expires',
    'status_removal_lost',
  ],
  'chat-state': [
    "A chat's pin, mute, archive or deletion mark the database refused could not be kept any longer",
    'chat_state_write_lost',
  ],
  wipe: [
    'What an unlinked account left in the stored messages and chat states could not be cleared: the next account may see it',
    'message_store_wipe_lost',
  ],
};

/** The ref a change claims, as the rule reads a row: so a later change can be told consistent with a kept one. */
export const refOfSource = (source: MutationSource): StoredMessageRef => ({
  chatId: source.chatId,
  direction:
    source.fromMe === undefined ? undefined! : source.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
  author: source.author,
});

/**
 * How a message insert ended: `yes` the row landed (with `openedDeliveries` holding the subset of
 * prepared outbox rows newly inserted in the transaction, or `rowOnly` when that transaction failed
 * and the row was then stored without any of them), `dup` a unique violation (`retried` says
 * whether it came from a later attempt, when an earlier one may have committed before its error),
 * `failed` a non-conflict error, `stale` the engine was retired while the retry waited. `requested`: a request
 * for the file of the message wrote the row it lost to, which stands for no delivery.
 */
export type InsertOutcome =
  | { landed: 'yes'; openedDeliveries?: PreparedWebhookDelivery[]; rowOnly?: true }
  | { landed: 'failed'; error?: unknown }
  | { landed: 'stale' }
  | { landed: 'dup'; retried: boolean; requested?: true };

/** Persist-stage outcome threaded into the inbound dispatch stage (was closure state in the hook continuation). */
export interface InboundPersistOutcome {
  dbMessage: Message;
  persisted: boolean;
  prepared?: PreparedWebhookDelivery[];
  openedDeliveries?: PreparedWebhookDelivery[];
  preparedCommitted?: boolean;
  preparedSnapshot?: InFlightMutationSnapshot;
  retriedDup?: boolean;
}

/**
 * Type of the `{ ...message }` copy the `message:received` hook returns (was the closure-inferred
 * spread type in handleInboundMessage). Kept as an object type rather than the IncomingMessage
 * interface so it stays assignable to the Record<string, unknown> dispatch/emit params (interfaces
 * carry no implicit index signature).
 */
export type InboundMessageData = { [K in keyof IncomingMessage]: IncomingMessage[K] };

/**
 * What a quote of a message says. The body of a location is its map picture on whatsapp-web.js (a base64 JPEG or PNG),
 * and rows of earlier versions hold the preview of other kinds there: nothing anybody wrote. A hook can also leave a
 * body that is no text.
 */
export const quotedText = ({ type, body }: { type?: string; body?: unknown }): string =>
  typeof body !== 'string' || (type !== 'text' && /^(\/9j\/|iVBORw0KGgo)[\w+/]*=*$/.test(body)) ? '' : body;

export const quoteOf = (m: Pick<IncomingMessage, 'chatId' | 'body' | 'type'>) => ({
  chatId: m.chatId,
  body: quotedText(m),
});

/**
 * What a hook chain cannot take from a message, by leaving it out of a rewrite, returning it as null or removing
 * it from the object it was handed: which message it is, who sent it, when and as what, which its row cannot be
 * written without; what kind of chat it is in, which webhook filters judge it by; and the chat's disappearing
 * timer, which decides whether an own send is stored at all. Each with the type the engine reports it in: a value
 * of another type (an object for the sender) is none either, as the row could not take it.
 */
export const FIELDS_KEPT_FROM_ENGINE = {
  id: 'string',
  chatId: 'string',
  from: 'string',
  to: 'string',
  fromMe: 'boolean',
  timestamp: 'number',
  type: 'string',
  author: 'string',
  isGroup: 'boolean',
  kind: 'string',
  isLidSender: 'boolean',
  ephemeralDuration: 'number',
} as const satisfies Partial<Record<keyof IncomingMessage, 'string' | 'number' | 'boolean'>>;

export const KEPT_FIELDS = Object.keys(FIELDS_KEPT_FROM_ENGINE) as Array<keyof typeof FIELDS_KEPT_FROM_ENGINE>;

/** Those fields as the engine reported them. Read before the hook chain, which may change the object it is handed. */
export const identityOf = (message: InboundMessageData): Partial<IncomingMessage> =>
  Object.fromEntries(KEPT_FIELDS.map(field => [field, message[field]]));

/** A deleted message as hooks and consumers see it: nothing of its content survives, as in REVOKED_ROW_PATCH. */
export const deletedPlaceholder = (message: InboundMessageData): InboundMessageData => {
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const {
    media,
    quotedMessage,
    call,
    buttons,
    button,
    location,
    order,
    product,
    poll,
    mentionedIds,
    isForwarded,
    forwardingScore,
    adReferral,
    isAiGenerated,
    ordinaryImageEligible,
    ...kept
  } = message;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  return { ...kept, body: '', type: 'revoked' };
};

/** Where a message lives and who wrote it: what a change aimed at it is held to (see mutationTargetsForeignRow). */
export const refOf = (m: Pick<IncomingMessage, 'chatId' | 'fromMe' | 'author'>): StoredMessageRef => ({
  chatId: m.chatId,
  direction: m.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
  author: m.author,
});

/** A message's chat, side and author as the engine reported them, copied before a hook can change the message. */
export type EngineIdentity = Pick<IncomingMessage, 'chatId' | 'fromMe' | 'author'>;

/** {@link EngineIdentity} with the engine's `from` and `to`, which a hook may rewrite too. */
export type EngineEnvelope = EngineIdentity & Pick<IncomingMessage, 'from' | 'to'>;

export const engineIdentityOf = (m: EngineEnvelope): EngineEnvelope => ({
  chatId: m.chatId,
  fromMe: m.fromMe,
  author: m.author,
  from: m.from,
  to: m.to,
});

export const endsRewritten = (engine: EngineEnvelope, filed: Pick<IncomingMessage, 'from' | 'to'>): boolean =>
  engine.from !== filed.from || engine.to !== filed.to;

/**
 * A delivery's claim as the engine reported it, with how a hook `filed` it when that differs (MutationSource.filedAs).
 * Only for telling the engine whether its copy stands for the stored row: no write may follow a filed claim, as the
 * chat a hook filed a delivery under may hold another message under the same id.
 */
export const asFiled = (claim: MutationSource, filed: EngineIdentity): MutationSource =>
  filed.chatId === claim.chatId && filed.fromMe === claim.fromMe && filed.author === claim.author
    ? claim
    : { ...claim, filedAs: { chatId: filed.chatId, fromMe: filed.fromMe, author: filed.author } };

/** The engine ref a row filed as `filed` keeps (see Message.engineRef): null when the hooks kept what the engine said. */
export const engineRefFor = (
  engine: StoredMessageRef,
  filed: StoredMessageRef,
  ends: boolean,
): MessageEngineRef | null =>
  !ends &&
  engine.chatId === filed.chatId &&
  engine.direction === filed.direction &&
  (engine.author ?? null) === (filed.author ?? null)
    ? null
    : { chatId: engine.chatId, direction: engine.direction, author: engine.author ?? null };

/**
 * A row as `message:persisted` hands it over: the engine ref of a moved message stays in the gateway. A change that
 * reached the message (`entry`) since its row was written may have been handed over already, so it is in this one too.
 */
export const persistedRow = (row: Message, entry?: InFlightEntry): Message => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { engineRef, ...rest } = row;
  if (entry) applyHeldChanges(rest, entry);
  return rest;
};

/** What a delivery claims to be, as the rule that refuses a change aimed at a stored row reads it. */
export const claimOf = (m: Pick<IncomingMessage, 'chatId' | 'fromMe' | 'author'>): MutationSource => ({
  kind: 'edit',
  chatId: m.chatId,
  fromMe: m.fromMe,
  author: m.author,
});

/** A message not yet written, and the changes that reached it meanwhile (see inboundInFlight). */
export interface InFlightEntry {
  // What a quote of it may lend, as the hook chain last left it. Never the message itself: a repeat
  // delivery shares the entry, and its payload must not outlive the slot that accounts for it.
  // Unset while the message is admitted but not yet emitted (see admitInbound).
  quote?: Pick<IncomingMessage, 'chatId' | 'body'>;
  // Only the active delivery that supplied the checked quote may replace or clear it.
  quoteOwner?: object;
  // Where the message lives and who wrote it, so a change recorded for it meanwhile is held to the same
  // chat, direction and author rule as the row it will become (see mutationTargetsForeignRow).
  ref?: StoredMessageRef;
  revoked?: boolean;
  // Set when the revoke came from the engine, so message.revoked went out for it.
  revokeAnnounced?: boolean;
  editedBody?: string;
  // The text the message arrived with, which an edit is compared with: one that repeats the text so far changes
  // nothing. Unset while the message is admitted but not yet emitted.
  body?: string;
  // An edit held for the message or applied by the engine changed its text, or was asked for: the row it lands on is
  // marked edited.
  edited?: boolean;
  // The furthest ack kept for the row per chat its receipt named ('' when it named none), so one naming another chat
  // cannot displace one naming this message's: the insert advances the row by those its chat proves to be the row's.
  acks?: Map<string, MessageStatus>;
  // Latest reaction per sender; '' means the sender withdrew theirs.
  reactions?: Record<string, string>;
  // Deliveries sharing the entry: a repeat keeps what was recorded for the first one.
  holders?: number;
  // Shared by repeat deliveries while an identity comparison waits for the directory.
  changes?: { pending?: Promise<void> };
  // Its acks, told once its deliveries are done, in the order they came (see announceBehindMessage).
  announceAfter?: Array<() => void>;
}

/** Scalar arrival data and the changes this delivery's identity may inherit. */
export interface InFlightDelivery {
  entry: InFlightEntry;
  body: string;
  edited: boolean;
}

/**
 * The engine handed the message over: an edit held until now is compared with the text it arrived with. One the
 * engine applied itself changed that text, though a later one may have restored it (it names the arrival text only
 * then, so it can equal the body), and marks the row the same way.
 */
export function arrive(entry: InFlightEntry, arrival: Pick<InFlightDelivery, 'body' | 'edited'>): void {
  entry.body = arrival.body;
  if (arrival.edited || (entry.editedBody !== undefined && entry.editedBody !== entry.body)) {
    entry.edited = true;
  }
}

/** Keep an edit for the row of a message not written yet. One that repeats the text so far changes nothing. */
export function holdEdit(entry: InFlightEntry, body: string): void {
  const soFar = entry.editedBody ?? entry.body;
  if (soFar !== undefined && body !== soFar) entry.edited = true;
  entry.editedBody = body;
}

/**
 * A revoke or edit can arrive while a message waits for its hook or insert: write
 * the row as the change leaves it, so `message:persisted` and the media archive never see content
 * that was taken back. A change landing during the insert is still applied after it. A message
 * delivered deleted is written cleared on either database, as the history sync stores one, and takes
 * no edit. Returns whether the row is written cleared.
 */
export function applyHeldChanges(dbMessage: Message, entry: InFlightEntry): boolean {
  if (dbMessage.type === 'revoked') {
    Object.assign(dbMessage, REVOKED_ROW_PATCH);
    return true;
  }
  if (entry?.revoked) Object.assign(dbMessage, REVOKED_ROW_PATCH);
  else {
    if (entry?.editedBody !== undefined) dbMessage.body = entry.editedBody;
    if (entry?.edited) dbMessage.metadata = { ...dbMessage.metadata, edited: true };
  }
  return entry?.revoked === true;
}

/**
 * The message as a revoke or edit that arrived while it was in flight left it, for its announcement:
 * null once the engine revoked it (message.revoked already went out, so the deleted content is not
 * announced after it), the revoked placeholder when only the REST delete did (a delete-for-me emits no
 * engine revoke, and the message still exists for its sender) or when it was delivered deleted, the edited
 * body when edited (message.edited already went out with it), plus `edited: true` when the row is marked
 * for it or already was (`rowMarked`): a consumer that held no copy of the message could not apply that
 * event. The stored row takes the same changes in `applyChangesMadeInFlight`. One delivered deleted
 * is stored cleared and takes no edit (`applyHeldChanges`), and clears the row it lost its insert to
 * when that row is the message.
 */
export function withChangesMadeInFlight(
  message: InboundMessageData,
  pending: InFlightEntry,
  rowMarked = false,
): (InboundMessageData & { edited?: true }) | null {
  if (pending?.revokeAnnounced) return null;
  // No edit held for it, and no mark.
  if (pending?.revoked || message.type === 'revoked') return deletedPlaceholder(message);
  const edited = rowMarked || pending?.edited;
  if (message.ordinaryImageEligible && (edited || pending?.editedBody !== undefined)) {
    message = { ...message };
    delete message.ordinaryImageEligible;
  }
  // An edit the engine applied before the hand-over is in the body already.
  if (pending?.editedBody === undefined) return edited ? { ...message, edited: true as const } : message;
  return { ...message, body: pending.editedBody, ...(edited ? { edited: true as const } : {}) };
}

/**
 * The changes held on a message's in-flight entry, as slots judged by what the commit computed: the revoke by the
 * message as the engine reported it (`message`), the rest by its claim. `notify` hands a row the revoke clears to
 * `message:persisted` (not when it was inserted cleared); `unrevokedOnly` clears only a row not cleared already.
 */
export function heldSlots(
  pending: InFlightEntry,
  message: Pick<IncomingMessage, 'chatId' | 'fromMe' | 'author'>,
  notify: boolean,
  unrevokedOnly = false,
  own?: OwnRow,
): ChangeSlots | undefined {
  const claim = claimOf(message);
  const slots: ChangeSlots = {};
  if (pending.revoked) {
    slots.revoke = {
      source: revokeSourceFor(refOf(message)),
      judge: claim,
      own,
      announced: pending.revokeAnnounced === true,
      notify,
      unrevokedOnly,
    };
  } else {
    if (pending.editedBody !== undefined || pending.edited) {
      slots.edit = {
        body: pending.editedBody,
        judge: claim,
        own,
        mark: pending.edited ? 'always' : 'never',
        announceText: notify,
      };
    }
    if (pending.reactions) {
      const judge: MutationSource = { kind: 'reaction', chatId: message.chatId };
      slots.reactions = new Map(
        Object.entries(pending.reactions).map(([sender, value]) => [sender, { value, judge, own }]),
      );
    }
  }
  if (pending.acks?.size) slots.acks = { judge: claim, own, ref: pending.ref, acks: new Map(pending.acks) };
  return slotNames(slots).length ? slots : undefined;
}

/**
 * The message a `message:received` / `message:sent` hook chain handed back, or a copy of `held`, the
 * message the chain last held, when it is not one: null, a primitive, or an object without the string
 * `id` and `chatId` every row and dispatch keys on. HookManager already skips such a result per handler
 * ({@link isMessagePayload}), keeping an earlier handler's rewrite; this is the last guard, for a
 * handler that damaged the object it was handed. A plugin returning `data: null` to mean "I consumed
 * it" used to throw below and erase the message from history, webhooks and the websocket. A plugin may
 * rewrite a message; it cannot make the gateway forget it.
 *
 * `held` is the message the chain was handed or the last rewrite it accepted, as the chain left it,
 * never the engine's message as it arrived: text or media an earlier handler took out stays out
 * whatever a later one does to the object.
 *
 * Either way, one of {@link FIELDS_KEPT_FROM_ENGINE} the chain left without a value of its type (a
 * redaction returning the id, the chat and a new text, or a handler clearing it on the object it was
 * handed, or putting an object where a string belongs) takes the one in `identity`, read before the
 * chain ran. A value of its type the chain did set stays as it is, false, zero and the empty string
 * included, and content it dropped is not put back.
 */
export function messageOrLastHeld(
  logger: LoggerService,
  id: string,
  event: 'message:received' | 'message:sent',
  data: unknown,
  held: IncomingMessage,
  identity: Partial<IncomingMessage>,
): InboundMessageData {
  let result = data as Partial<IncomingMessage>;
  if (!isMessagePayload(result)) {
    logger.warn(`A ${event} hook left a payload that is not a message; keeping the last one the chain held`, {
      sessionId: id,
      messageId: identity.id,
      received: data === null ? 'null' : typeof data,
      action: 'hook_message_discarded',
    });
    result = { ...held };
    delete result.originalBody;
  }
  // What the engine said of the chat holds for that chat alone: a message the chain moved to another one is
  // classified by the chat it ends up in, as the engine's mapper classifies the chat of a message.
  const chatId = typeof result.chatId === 'string' ? result.chatId : identity.chatId;
  const moved = chatId !== undefined && chatId !== identity.chatId;
  const engine = moved ? { ...identity, kind: chatKind(chatId), isGroup: chatKind(chatId) === 'group' } : identity;
  // Only those are touched, so a message that carries them all is passed on as it came, key order included.
  const kept: Record<string, unknown> = { ...result };
  for (const field of KEPT_FIELDS) {
    const value = result[field];
    if (typeof value === FIELDS_KEPT_FROM_ENGINE[field]) continue;
    // Missing, null or of another type: the engine's value, and where it has none, nothing of another type.
    if (engine[field] != null) kept[field] = engine[field];
    else if (value != null) delete kept[field];
  }
  return kept as InboundMessageData;
}

/**
 * Build a payload ownership predicate for pending webhook outbox rows matching `source`, using
 * the same foreign-row rule applied to stored `messages` rows. A payload carries the message as a handler
 * filed it: `filed`, the row's own ref once its engine ref accepted the change, also matches.
 */
export function outboxPredicateFor(
  lidMappingStore: LidMappingStoreService | undefined,
  source: MutationSource,
  allowUnverifiedFallback = false,
  filed?: MutationSource,
): (payload: Record<string, unknown>) => Promise<boolean> {
  const resolveLid = lidMappingStore ? (jid: string) => lidMappingStore.findPhoneForLid(jid) : undefined;
  return outboxPayloadPredicate(source, resolveLid, allowUnverifiedFallback, filed);
}

/**
 * The copies a delivery of this message opened: by what the engine reported when a handler filed it elsewhere (the
 * copies keep it), and by the filed message too, as a copy from before engine refs were kept carries only that.
 */
export function ownCopiesPredicate(
  lidMappingStore: LidMappingStoreService | undefined,
  message: Pick<IncomingMessage, 'chatId' | 'fromMe' | 'author'>,
  engineRef?: MessageEngineRef | null,
): ReturnType<typeof outboxPayloadPredicate> {
  const filed = revokeSourceFor(refOf(message));
  return engineRef
    ? outboxPredicateFor(lidMappingStore, revokeSourceFor(engineRef), false, filed)
    : outboxPredicateFor(lidMappingStore, filed);
}

/** Remember a message id of a session; past MESSAGE_IDS_KEPT_PER_SESSION the oldest is forgotten. */
export function noteMessageId(noted: Map<string, Set<string>>, sessionId: string, waMessageId: string): void {
  let ids = noted.get(sessionId);
  if (!ids) noted.set(sessionId, (ids = new Set()));
  ids.add(waMessageId);
  if (ids.size > MESSAGE_IDS_KEPT_PER_SESSION) ids.delete(ids.values().next().value!);
}
