import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WACallEvent, WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import type { InboundTicket, IncomingMessage, MessageMediaFile } from '../interfaces/whatsapp-engine.interface';
import {
  baileysChatJid,
  contentTypeOf,
  hasNoContentOfItsOwn,
  isDroppedStatus,
  isNoiseOnly,
  isNonContent,
  mapBaileysStatus,
  normalizeBaileysContent,
  setBaileysText,
  withoutFastRatchetDistribution,
} from './baileys-message-mapper';
import { toUnixSeconds } from './baileys-history';
import { admitInboundSafely, isDroppedEphemeral } from './inbound-media-cap';
import { chatKind, parseWaId, userPart } from '../identity/wa-id';
import {
  CHANGES_PARKED_LIMIT,
  DELETED_FOR_EVERYONE_LIMIT,
  SERVER_ID_LIMIT,
  differentWaIds,
  keepCutFor,
  keepUnreadFor,
  keptBehindFor,
  keptInboundRaw,
  keyChatIds,
  namingServerId,
  revivedInbound,
  selfMatcherFor,
  type BaileysEventsHost,
  type BaileysMessageUpdate,
  type GroupMember,
  type InboundOutcome,
  type RawPresence,
  type Redelivery,
  type StoredChange,
} from './baileys-event-types';
import { BaileysInboundMedia, isWhatsAppMediaSource } from './baileys-inbound-media';
import { BaileysCallEvents, type LiveCallHandle, type LiveCallMap } from './baileys-call-events';
import { BaileysGroupPresenceEvents } from './baileys-group-presence-events';
import { BaileysChangeGuard } from './baileys-change-guard';
import { BaileysMessageChanges } from './baileys-message-changes';
import { BaileysPollEventResponses } from './baileys-poll-event-responses';

export { differentWaIds, keyChatIds, isWhatsAppMediaSource, keptInboundRaw, revivedInbound };
export type { GroupMember, StoredChange, BaileysEventsHost };

/** Only explicit negatives on a direct, unwrapped image count. Proto defaults are not evidence. */
function ordinaryImage(msg: WAMessage): boolean {
  const root = msg.message;
  const image = root?.imageMessage;
  const info = image?.contextInfo;
  return (
    !!image &&
    Object.hasOwn(msg.key, 'fromMe') &&
    msg.key.fromMe === false &&
    typeof msg.key.id === 'string' &&
    msg.key.id.length > 0 &&
    typeof msg.key.remoteJid === 'string' &&
    /^\d+@(s\.whatsapp\.net|lid)$/.test(msg.key.remoteJid) &&
    (msg.broadcast == null || msg.broadcast === false) &&
    msg.key.participant == null &&
    msg.participant == null &&
    msg.isGroupHistoryMessage !== true &&
    msg.groupHistoryIndividualMessageInfo == null &&
    msg.groupHistoryBundleInfo == null &&
    msg.targetMessageId == null &&
    msg.clearMedia !== true &&
    msg.futureproofData == null &&
    msg.revokeMessageTimestamp == null &&
    msg.quarantinedMessage == null &&
    msg.messageStubType == null &&
    msg.keepInChat == null &&
    msg.ephemeralStartTimestamp == null &&
    msg.ephemeralExpirationTimestamp == null &&
    msg.ephemeralOffToOn == null &&
    msg.ephemeralOutOfSync == null &&
    (msg.ephemeralDuration == null || msg.ephemeralDuration === 0) &&
    !!root &&
    Object.keys(root).length === 1 &&
    Object.hasOwn(root, 'imageMessage') &&
    Object.hasOwn(image, 'viewOnce') &&
    image.viewOnce === false &&
    (image.mimetype === 'image/jpeg' || image.mimetype === 'image/png') &&
    Object.hasOwn(image, 'contextInfo') &&
    !!info &&
    Object.hasOwn(info, 'expiration') &&
    info.expiration === 0 &&
    info.afterReadDuration == null &&
    info.pairedMediaType == null &&
    info.isSpoiler == null &&
    info.disappearingMode == null &&
    info.ephemeralSettingTimestamp == null &&
    info.ephemeralSharedSecret == null
  );
}

/** Wire value of `proto.WebMessageInfo.StubType.CIPHERTEXT`, set when part of a stanza failed to decrypt. */
const CIPHERTEXT_STUB_TYPE = 2 as BaileysLib.proto.WebMessageInfo.StubType;

/**
 * Inbound event handling extracted from BaileysAdapter: socket event orchestration
 * (messages/groups/calls/presence/receipts), inbound message admission and dispatch,
 * and delegation to focused collaborators for media capping, call lifecycle, group/presence
 * events, poll/event responses, change guarding, and message modifications.
 */
export class BaileysEvents {
  /** How many ids the record of deletes for everyone keeps before it forgets the oldest. */
  static readonly DELETED_FOR_EVERYONE_LIMIT = DELETED_FOR_EVERYONE_LIMIT;

  /** How many server ids of acknowledged channel posts are kept before the oldest is forgotten. */
  static readonly SERVER_ID_LIMIT = SERVER_ID_LIMIT;

  private static readonly CHANGES_PARKED_LIMIT = CHANGES_PARKED_LIMIT;

  /** The server id the acknowledgement of each channel post named, by message id (see {@link withServerId}). */
  private readonly serverIds = new Map<string, string>();

  private readonly guard: BaileysChangeGuard;
  private readonly media: BaileysInboundMedia;
  private readonly calls: BaileysCallEvents;
  private readonly groupPresence: BaileysGroupPresenceEvents;
  private readonly changes: BaileysMessageChanges;
  private readonly pollEvents: BaileysPollEventResponses;

  constructor(private readonly host: BaileysEventsHost) {
    this.guard = new BaileysChangeGuard(this.host);
    this.media = new BaileysInboundMedia(this.host);
    this.calls = new BaileysCallEvents(this.host);
    this.groupPresence = new BaileysGroupPresenceEvents(this.host, this.guard);
    this.changes = new BaileysMessageChanges(this.host, this.guard);
    this.pollEvents = new BaileysPollEventResponses(this.host, this.guard);
  }

  /**
   * Live incoming calls by call id, holding the raw `from` JID sock.rejectCall() needs.
   * Readonly reference owned by the call-events collaborator; lifecycle clears it on teardown.
   */
  get liveCalls(): LiveCallMap<LiveCallHandle> {
    return this.calls.liveCalls;
  }

  private get inboundInFlight() {
    return this.guard.inboundInFlight;
  }

  private get editedWhileInFlight() {
    return this.guard.editedWhileInFlight;
  }

  private get copyRemovals() {
    return this.guard.copyRemovals;
  }

  private get outcomesPending() {
    return this.guard.outcomesPending;
  }

  private get changesParked() {
    return this.guard.changesParked;
  }

  private get changesAwaiting() {
    return this.guard.changesAwaiting;
  }

  private get changesAwaitingEmit() {
    return this.guard.changesAwaitingEmit;
  }

  private get changesPreparing() {
    return this.guard.changesPreparing;
  }

  private get messageChanges() {
    return this.guard.messageChanges;
  }

  private get preparationRetirements() {
    return this.guard.preparationRetirements;
  }

  getStoredWriteGeneration(): number {
    return this.guard.getStoredWriteGeneration();
  }

  /** Drop the store writes of every message that arrived before now; call before wiping the store. */
  fenceStoredWrites(): void {
    this.guard.fenceStoredWrites();
    this.groupPresence.clearGroupAcks();
  }

  /** Whether a delete for everyone of this message was accepted. */
  wasDeletedForEveryone(messageId: string): boolean {
    return this.guard.wasDeletedForEveryone(messageId);
  }

  /** Whether one was accepted of a message of the account's own (see deletedForEveryone in the guard). */
  wasOwnTakenBack(messageId: string): boolean {
    return this.guard.wasOwnTakenBack(messageId);
  }

  /** The text of an edit announced while this message is still being processed, if it may change `target`. */
  pendingEditOf(messageId: string, target: WAMessageKey): string | undefined {
    return this.guard.pendingEditOf(messageId, target);
  }

  /** Record an accepted delete for everyone of this message. */
  markDeletedForEveryone(messageId: string): void {
    this.guard.markDeletedForEveryone(messageId);
  }

  /** Have the changes of these messages wait for `write`, which stores the history batch they came in. */
  holdForHistory(messages: WAMessage[], write: Promise<void>): Promise<void> {
    return this.guard.holdForHistory(messages, write);
  }

  /** Apply a history delete to the raw cache without announcing a live message event. */
  applyHistoryRevoke(target: WAMessageKey, envelope: WAMessageKey): Promise<WAMessageKey | undefined> {
    return this.changes.applyHistoryRevoke(target, envelope);
  }

  /**
   * A message kept because the stored message it needs could not be read, or because a teardown cut processing short
   * (see keepUnreadInbound), handed back once ready: processed as it would have been on arrival. Returns false when
   * a live copy of the same id is already in flight, when a stop or another teardown cut the processing before what it
   * carries went out, when the engine left READY before it could, or when it would have to wait for the message it
   * changes (still being processed); throws when a needed stored target still cannot be read; true otherwise (and
   * replays any delivery/read ack merged into a phone-typed message).
   */
  async redeliverInbound(msg: WAMessage): Promise<boolean> {
    if (msg.key.id && this.inboundInFlight.has(msg.key.id)) return false;
    const ack = this.mergedAck(msg);
    const generation = this.guard.getStoredWriteGeneration();
    const clears = this.host.accountClears?.();
    const redelivery: Redelivery = {};
    await this.processInboundMessage(msg, { generation, redelivery });
    if (redelivery.unread !== undefined) {
      throw redelivery.unread instanceof Error ? redelivery.unread : new Error('The message store could not be read');
    }
    if (clears !== this.host.accountClears?.()) return true;
    if (redelivery.held) return false;
    const done = generation === this.guard.getStoredWriteGeneration() || redelivery.announced === true;
    if (done && ack) this.handleMessagesUpdate([ack]);
    return done;
  }

  /** Note a stored message key the library failed to read while decrypting an RSVP. */
  noteUnreadStoredMessage(key: WAMessageKey): void {
    this.pollEvents.noteUnreadStoredMessage(key);
  }

  /** Apply a kept stored-copy change once the store answers again. */
  restoreStoredChange(messageId: string, change: StoredChange): Promise<void> {
    return this.changes.restoreStoredChange(messageId, change);
  }

  handleMessagesUpsert(event: { messages: WAMessage[]; type: string }): void {
    for (const rawMsg of event.messages) {
      if (!rawMsg.message || !rawMsg.key?.remoteJid) {
        continue; // protocol/empty messages carry no neutral content
      }
      // Baileys 7.1 upserts a comment again once it decrypted it, under the same id and marked with the message it
      // comments on. The encrypted copy is dropped as non-content (BAILEYS_NON_CONTENT_TYPES), and so is this one.
      if (rawMsg.commentMetadata) continue;
      const msg = this.withOwnStatusDirection(rawMsg);
      // A receipt that arrives while this message's own upsert is still in Baileys' event buffer is merged
      // into the upsert and raised as no message-receipt.update, which the echo skip below would then drop
      // with the rest of the echo.
      if (msg.userReceipt?.length) {
        this.handleMessageReceiptUpdate(msg.userReceipt.map(receipt => ({ key: msg.key, receipt })));
      }
      // The same buffer merges a 1:1 delivery or read ack, or a rejection by the server, into the upsert as
      // `status` and raises no messages.update. What a message carries before any ack (PENDING on an echo,
      // SERVER_ACK on one the phone typed) maps to pending or sent and is not one.
      const mergedAck = this.mergedAck(msg);
      // Baileys echoes every message this session sends through the API back through this same
      // path, tagged 'append', and sendContent() already emits onMessageCreate for those via
      // emitOwnSendEcho(). WhatsApp replays what the account typed on its phone while the gateway
      // was down through the same tag (`node.attrs.offline ? 'append' : 'notify'` in Baileys'
      // messages-recv), and those the session has never seen. Skip only what this session sent, so
      // the echo cannot fire onMessageCreate twice and the phone's outage-window sends still land
      // as outgoing messages.
      if (msg.key.fromMe === true && this.host.consumeOwnSend(msg.key.id)) {
        // The send returned about 100 ms ago (the buffer holds the upsert that long), so the message
        // already has its row, or its entry in the projector.
        if (mergedAck) this.handleMessagesUpdate([mergedAck]);
        // A channel post's acknowledgement merged into this echo names its server id, and no update follows it.
        if (msg.key.id && msg.key.server_id) this.keepServerId(msg.key.id, msg.key.server_id);
        this.host.logger.debug('Skipping the echo of a message this session sent', {
          msgId: msg.key.id ?? 'unknown',
          type: event.type,
        });
        continue;
      }
      // An id names one message of one chat and one sender. A delivery that reuses the id of a message
      // still being processed under another chat or sender is not a repeat of it: let through, it would
      // take the id first (the row, the stored copy, and the key a delete of the first is judged by).
      const firstKey = msg.key.id ? this.inboundInFlight.get(msg.key.id)?.key : undefined;
      if (firstKey && this.guard.namesAnotherMessage(firstKey, msg.key)) {
        this.host.logger.warn('Dropping a message that reuses the id of one still being processed', {
          msgId: msg.key.id ?? 'unknown',
          remoteJid: msg.key.remoteJid,
        });
        continue;
      }
      // Media download concurrency is bounded inside BaileysInboundMedia.resolveInboundMedia so
      // non-media messages (text, edits, revokes, reactions) are never head-of-line blocked behind
      // slow downloads. The catch below is a safety net so unexpected errors still emit without media.
      const generation = this.guard.getStoredWriteGeneration();
      const clears = this.host.accountClears?.();
      const out: InboundOutcome = {};
      const order = this.host.nextMessageOrder?.();
      // Where the session holds a message until its row is written (PostgreSQL), admit it now, in
      // arrival order: its chat's order, and a slot of the session's room when it downloads media.
      // Admission can already normalize wrappers to budget media. Inspect the original envelope first.
      const ordinaryImageEligible = event.type === 'notify' && ordinaryImage(rawMsg);
      const ticket = this.admitInbound(msg);
      const processed = this.processInboundMessage(msg, {
        generation,
        order,
        ticket,
        clears,
        out,
        ordinaryImageEligible,
      }).catch((error: unknown) => {
        if (generation !== this.guard.getStoredWriteGeneration()) {
          return keepCutFor(this.host, msg, { clears });
        }
        this.host.logger.warn('Inbound message processing failed; emitting message without media', {
          msgId: msg.key?.id ?? 'unknown',
          error: String(error),
        });
        return this.processInboundMessage(msg, { generation, order, skipMedia: true, ticket, clears, out });
      });
      // The room stays held until the processing settles too, and a message never emitted drops its turn.
      ticket?.holdUntil(processed);
      void processed.finally(() => ticket?.drop());
      // A message the phone typed is created by that processing, and an ack that reached the projector
      // first would find nothing to advance, so it waits until the message was handed on.
      if (mergedAck) {
        void processed.then(() => {
          if (generation === this.guard.getStoredWriteGeneration()) this.handleMessagesUpdate([mergedAck]);
        });
      }
      const id = msg.key.id;
      if (id) {
        // A repeat delivery can arrive while the first is still downloading and finish before it, so
        // a change waits for every delivery in flight, not only the latest.
        const tracked = {
          key: msg.key,
          message: msg.message,
          done: Promise.all([this.inboundInFlight.get(id)?.done, processed]).then(() => undefined),
          timestamp: toUnixSeconds(msg.messageTimestamp),
          order: order ?? 0,
        };
        this.inboundInFlight.set(id, tracked);
        void tracked.done.finally(() => {
          if (this.inboundInFlight.get(id) !== tracked) return;
          this.inboundInFlight.delete(id);
          // The edit's store write was chained behind this, so the store carries it (or a newer one) now.
          this.editedWhileInFlight.delete(id);
          // A change that came in after the message was handed on, while it still counted as in flight.
          this.guard.handOverChanges(id);
        });
      }
    }
  }

  /**
   * The messages the account received that this session is still processing (a download, the queue for a slot) and
   * Baileys has counted as unread already, which it does when the message arrives and not once it is recorded: where
   * each belongs, and its place in the order observed. What Baileys takes for no message (a reaction, an edit sent as
   * a protocol message) is not listed, nor what this session drops as no message of its own (see
   * isNonContent), which would otherwise keep a chat unread until the next read.
   */
  receivedInFlight(): Array<{ chatJid: string; id: string; timestamp: number; order: number }> {
    const b = this.host.getLoadedLib?.();
    const received = [];
    for (const [id, { key, message, timestamp, order }] of this.inboundInFlight) {
      if (key.fromMe === true || !key.remoteJid) continue;
      if (b) {
        const content = normalizeBaileysContent(message, b.normalizeMessageContent);
        if (!b.isRealMessage({ key, message }) || isNonContent(content, b.getContentType)) continue;
      }
      received.push({ chatJid: baileysChatJid(key.remoteJid, key.participant, false), id, timestamp, order });
    }
    return received;
  }

  /** Whether processing `msg` downloads its media (checked before processing starts). */
  plannedMediaDownload(b: typeof BaileysLib | undefined, msg: WAMessage): boolean {
    return this.media.plannedMediaDownload(b, msg);
  }

  /** Diagnostic: log a contacts event's size and sample records. */
  logContactEvent(
    event: string,
    records: Array<{
      id?: string;
      name?: string;
      notify?: string;
      verifiedName?: string;
      lid?: string;
      jid?: string;
    }> = [],
  ): void {
    this.groupPresence.logContactEvent(event, records);
  }

  handleMessagesUpdate(updates: BaileysMessageUpdate[]): void {
    const isSelf = selfMatcherFor(this.host);
    for (const u of updates) {
      const status = mapBaileysStatus(u.update?.status);
      // An ack is a receipt somebody else gave for a message the account sent. Baileys raises the same update for one of
      // the account's own devices: keyed fromMe: false in a one-to-one chat, and fromMe: true elsewhere, without the
      // chat where the receipt names the device by phone number, and with it where it names the device by its lid.
      // WhatsApp tells of a channel's other readers by a number of views, never by a receipt. A refusal is no receipt.
      const chat = u.key?.remoteJid;
      const ownDevice =
        u.key?.fromMe === false ||
        (!chat && status !== 'failed') ||
        ((status === 'delivered' || status === 'read') &&
          (isSelf(u.key?.participant) || chatKind(chat ?? '') === 'channel'));
      // One for a change this session made names the change, an id no client was given: the route said what became of it.
      if (status && u.key?.id && !ownDevice && !this.host.isOwnChange?.(u.key.id)) {
        // Canonicalize the update's chat exactly as the inbound mapper does, so an ack's chatId
        // matches the chatId of the message events it accompanies.
        const chatId = chat ? this.host.toNeutralJid(chat) : undefined;
        const id = u.key.id;
        const announce = (): void =>
          this.guard.announceAck(id, () => this.host.getOnMessageAck()?.(id, status, chatId));
        if (status === 'failed' && chat && this.host.isOneCopy) {
          // A device that could not read a group message or a status was sent a copy of its own, under the same id. The
          // receipts of the same batch, which may say that somebody has the message, are handed over after this.
          queueMicrotask(() => {
            if (!this.host.isOneCopy?.(chat, id)) announce();
          });
        } else announce();
      }
      // The library keeps a channel post's server id for this socket only, and a delete needs it.
      const serverId = u.update?.key?.server_id;
      if (serverId && u.key?.id) this.keepServerId(u.key.id, serverId);
      this.pollEvents.handleUpdateEventResponses(u.key, u.update?.eventResponses);
    }
  }

  /**
   * `msg` with the server id an acknowledgement named for its id, when its own copy carries none. The acknowledgement
   * of a channel post can be handled before the send that made the post returns, while there is no stored copy for
   * {@link keepServerId} to change: the copy stored then takes the id from here.
   */
  withServerId(msg: WAMessage): WAMessage {
    const serverId = msg.key?.id ? this.serverIds.get(msg.key.id) : undefined;
    return serverId && !msg.key.server_id ? { ...msg, key: { ...msg.key, server_id: serverId } } : msg;
  }

  handleMessageReceiptUpdate(
    updates: Array<{
      key?: { id?: string | null; remoteJid?: string | null; fromMe?: boolean | null };
      receipt?: {
        userJid?: string | null;
        receiptTimestamp?: number | { toNumber(): number } | null;
        readTimestamp?: number | { toNumber(): number } | null;
        playedTimestamp?: number | { toNumber(): number } | null;
      };
    }>,
  ): void {
    this.groupPresence.handleMessageReceiptUpdate(updates);
  }

  handleGroupParticipantsUpdate(event: {
    id?: string;
    author?: string;
    authorPn?: string;
    participants?: unknown[];
    action?: string;
  }): void {
    this.groupPresence.handleGroupParticipantsUpdate(event);
  }

  handleGroupsUpsert(
    groups: Array<{ id?: string; author?: string; authorPn?: string; owner?: string; ownerPn?: string }>,
  ): void {
    this.groupPresence.handleGroupsUpsert(groups);
  }

  handleGroupJoinRequest(event: {
    id?: string;
    author?: string;
    authorPn?: string;
    participant?: string;
    participantPn?: string;
    action?: string;
    method?: string;
  }): void {
    this.groupPresence.handleGroupJoinRequest(event);
  }

  handleGroupsUpdate(
    updates: Array<{
      id?: string;
      subject?: string;
      desc?: string;
      announce?: boolean;
      restrict?: boolean;
      author?: string;
      authorPn?: string;
      participants?: unknown;
      creation?: unknown;
      subjectTime?: unknown;
      owner?: unknown;
      size?: unknown;
    }>,
  ): void {
    this.groupPresence.handleGroupsUpdate(updates);
  }

  handleCallEvents(calls: WACallEvent[]): void {
    this.calls.handleCallEvents(calls);
  }

  handlePresenceUpdate(update: { id?: string; presences?: Record<string, RawPresence> }): void {
    this.groupPresence.handlePresenceUpdate(update);
  }

  rejectCall(callId: string): Promise<void> {
    return this.calls.rejectCall(callId);
  }

  mapMessage(
    msg: WAMessage,
    contentType: string | undefined,
    opts?: {
      skipMediaDownload?: boolean;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      isFenced?: () => boolean;
    },
  ): Promise<IncomingMessage> {
    return this.media.mapMessage(msg, contentType, opts);
  }

  downloadFile(msg: WAMessage, declared: IncomingMessage['media']): Promise<MessageMediaFile> {
    return this.media.downloadFile(msg, declared);
  }

  /**
   * Marks a `status@broadcast` delivery posted by this account as `fromMe: true` on a shallow copy when
   * Baileys left `fromMe` off (its broadcast decoder compares `participant` only against the phone jid,
   * not the account's lid). Recognises `selfMatcherFor()` (`user.id` and `user.lid`) plus a lid whose phone
   * number the session already resolved; on `status@broadcast` Baileys also writes the sender's alternate
   * dialect to `remoteJidAlt`. Never mutates Baileys' message or key.
   */
  private withOwnStatusDirection(msg: WAMessage): WAMessage {
    if (msg.key.fromMe === true || msg.key.remoteJid !== 'status@broadcast') return msg;
    const isSelf = selfMatcherFor(this.host);
    const ownPhone = userPart(this.host.normalizedSelfJid());
    const isOwn = (jid: string | null | undefined): boolean =>
      !!jid &&
      (isSelf(jid) || (ownPhone !== '' && parseWaId(jid).kind === 'lid' && this.host.resolvePhone?.(jid) === ownPhone));
    if (![msg.key.participant, msg.key.participantAlt, msg.key.remoteJidAlt].some(isOwn)) return msg;
    return { ...msg, key: { ...msg.key, fromMe: true } };
  }

  /** The ack Baileys' event buffer merged into the upsert of a message the account sent, as an update. */
  private mergedAck(msg: WAMessage): BaileysMessageUpdate | undefined {
    if (msg.key.fromMe !== true) return undefined;
    const status = mapBaileysStatus(msg.status);
    // A delivery or read ack is a 1:1 event (groups and statuses report receipts instead); the server
    // rejecting a message is reported for every kind of chat.
    const reported =
      status === 'failed' ||
      ((status === 'delivered' || status === 'read') && chatKind(msg.key.remoteJid!) === 'individual');
    return reported ? { key: msg.key, update: { status: msg.status } } : undefined;
  }

  /** Admit a live message (see EngineEventCallbacks.admitInbound); undefined where nothing is held. */
  private admitInbound(msg: WAMessage): InboundTicket | undefined {
    const admit = this.host.getAdmitInbound?.();
    if (!admit) return undefined;
    return admitInboundSafely(
      () => {
        // Learned before the chat id is canonicalized, as processInboundMessage does without a ticket.
        this.host.recordKeyLidMappings(msg.key);
        const remoteJid = msg.key.remoteJid!;
        const behindChat = (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@broadcast')) && msg.key.participant;
        return admit({
          id: msg.key.id ?? '',
          chatId: this.host.toNeutralJid(baileysChatJid(remoteJid, msg.key.participant, msg.key.fromMe === true)),
          status: remoteJid === 'status@broadcast',
          needsRoom: this.plannedMediaDownload(this.host.getLoadedLib?.(), msg),
          fromMe: msg.key.fromMe === true,
          // As the mapper sets it, so a change that arrives before the emit is held to the same rule.
          ...(behindChat ? { author: this.host.toNeutralJid(msg.key.participant!) } : {}),
        });
      },
      error =>
        this.host.logger.error(
          `Could not admit inbound message ${msg.key.id ?? 'unknown'}; processing it without room for media`,
          String(error),
        ),
    );
  }

  /** Thin forwarder to the per-message change preparation queue. */
  private prepareMessageChange(
    messageId: string | null | undefined,
    opts: { generation: number; ticket?: InboundTicket; yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R> },
    work: (releasePreparation: () => void, yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>) => Promise<void>,
  ): Promise<void> {
    return this.guard.prepareMessageChange(messageId, opts, work);
  }

  private async processInboundMessage(
    msg: WAMessage,
    opts: {
      generation: number;
      order?: number;
      ordinaryImageEligible?: boolean;
      skipMedia?: boolean;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      // Set for a message kept because its stored target could not be read, handed back (see redeliverInbound).
      redelivery?: Redelivery;
      clears?: number;
      out?: InboundOutcome;
    },
  ): Promise<void> {
    const clears = opts.clears ?? this.host.accountClears?.();
    const out: InboundOutcome = opts.out ?? {};
    const stepOpts = { ...opts, clears, out };
    try {
      const b = await this.host.loadLib();
      if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
      const remoteJid = msg.key.remoteJid!;
      // The chat the events below report: a received broadcast-list message belongs to its sender's
      // chat. Store lookups and the foreign-message checks keep the raw key, which is what is stored.
      const chatJid = baileysChatJid(remoteJid, msg.key.participant, msg.key.fromMe === true);
      // Learn any lid->pn pair the key carries BEFORE canonicalizing ids below, so a fresh @lid
      // sender resolves to its phone in this message and for later contact lookups (#362).
      if (!opts.ticket) this.host.recordKeyLidMappings(msg.key);
      // Normalize ONCE so the true inner type drives routing here AND mapMessage.
      const normalizedRoot = normalizeBaileysContent(msg.message, b.normalizeMessageContent);
      const contentType = contentTypeOf(normalizedRoot, b.getContentType);
      // A contact's edit, and a reaction in some chats, arrive encrypted under the secret of the message
      // they change. Read with the stored original's secret inside the target message's queue so changes
      // of one message are applied in arrival order.
      if (contentType === 'secretEncryptedMessage' || contentType === 'encReactionMessage') {
        const encrypted =
          contentType === 'secretEncryptedMessage'
            ? normalizedRoot?.secretEncryptedMessage
            : normalizedRoot?.encReactionMessage;
        let handled = false;
        await this.prepareMessageChange(
          encrypted?.targetMessageKey?.id,
          stepOpts,
          async (releasePreparation, yieldSlot) => {
            if (keptBehindFor(this.host, msg, encrypted?.targetMessageKey?.id, stepOpts)) {
              handled = true;
              return;
            }
            const clearCount = this.host.accountClears?.();
            const revealed = await this.changes.revealEncryptedModification(
              b,
              msg,
              normalizedRoot,
              contentType,
              opts.generation,
            );
            if (!revealed) return;
            // The target could not be read: kept to be read once the store answers, not dropped for good. Across a
            // stop or another teardown too, which leaves the account linked, but not once an unlink cleared it.
            if ('unread' in revealed) {
              if (clearCount !== this.host.accountClears?.()) return;
              handled = true;
              return keepUnreadFor(
                this.host,
                msg,
                stepOpts,
                revealed.unread,
                encrypted?.targetMessageKey?.id ?? undefined,
              );
            }
            if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
            handled = true;
            await this.changes.processMessageChange(b, msg, revealed.content, revealed.contentType, {
              ...stepOpts,
              yieldSlot,
              releasePreparation,
            });
          },
        );
        if (handled || opts.generation !== this.guard.getStoredWriteGeneration()) return;
      }

      if (contentType === 'protocolMessage' || contentType === 'reactionMessage') {
        const targetId = normalizedRoot?.protocolMessage?.key?.id ?? normalizedRoot?.reactionMessage?.key?.id;
        const overwrites =
          contentType === 'reactionMessage' ||
          normalizedRoot?.protocolMessage?.type === b.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT;
        await this.prepareMessageChange(targetId, stepOpts, async (releasePreparation, yieldSlot) => {
          // A delete is held for no change: it lands now, and one handed back after it finds the row deleted. The message
          // itself, handed back after its delete, would be a new one: that delete goes behind it, also while WhatsApp
          // delivers the message again, as another stop can cut that delivery too.
          const deletesKept = !overwrites && !!targetId && this.host.isMessageKept?.(targetId) === true;
          if ((overwrites || deletesKept) && keptBehindFor(this.host, msg, targetId, stepOpts, deletesKept)) return;
          await this.changes.processMessageChange(b, msg, normalizedRoot, contentType, {
            ...stepOpts,
            yieldSlot,
            releasePreparation,
          });
        });
        return;
      }

      // --- a vote, a pin, an album header and the like: don't emit onMessage ---
      if (hasNoContentOfItsOwn(normalizedRoot, contentType)) {
        if (contentType === 'pollUpdateMessage') {
          const pollId = normalizedRoot?.pollUpdateMessage?.pollCreationMessageKey?.id;
          await this.prepareMessageChange(pollId, stepOpts, async () => {
            if (keptBehindFor(this.host, msg, pollId, stepOpts)) return;
            await this.pollEvents.processPollVote(
              b,
              msg,
              remoteJid,
              chatJid,
              normalizedRoot,
              opts.generation,
              stepOpts,
            );
          });
        }
        if (contentType === 'encEventResponseMessage') {
          await this.pollEvents.handleEncEventResponse(b, msg, normalizedRoot, stepOpts);
        }
        this.host.logger.debug('Dropping a message that carries no content of its own', {
          action: 'baileys_drop_non_content',
          msgId: msg.key.id,
          remoteJid,
          contentType,
        });
        return;
      }

      // --- contentless protocol traffic: don't emit onMessage ---
      // A stanza with a CIPHERTEXT stub lost part of its payload to a decryption failure; if what
      // survived holds only protocol noise (even a lone messageContextInfo), drop it before storing
      // so a redelivery carrying the real body is not skipped as a duplicate.
      const ciphertextStub = msg.messageStubType === CIPHERTEXT_STUB_TYPE;
      if (isNoiseOnly(normalizedRoot, ciphertextStub)) {
        this.host.logger.debug('Dropping contentless protocol message', {
          action: 'baileys_drop_protocol_noise',
          msgId: msg.key.id,
          remoteJid,
          keys: Object.keys(normalizedRoot ?? {}),
          ...(ciphertextStub ? { ciphertextStub: true } : {}),
        });
        return;
      }

      // --- Normal message: enrich + emit ---
      msg = withoutFastRatchetDistribution(msg);
      const storedId = msg.key.id ?? null;
      if (storedId !== null && (await this.guard.readStoredMessage(storedId, 'checking for a repeat delivery'))) {
        this.host.logger.debug('Skipping a re-delivered message this session already recorded', {
          msgId: storedId,
        });
        return;
      }
      if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
      // Such a status post reaches the projector and is dropped there: skipping media download avoids
      // fetching a full-size story nobody consumes while still recording the message for dedup.
      const incoming = await this.mapMessage(msg, contentType, {
        skipMediaDownload: opts.skipMedia || isDroppedStatus(msg),
        ticket: opts.ticket,
        yieldSlot: opts.yieldSlot,
        isFenced: () => opts.generation !== this.guard.getStoredWriteGeneration(),
      });
      if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
      if (incoming.type === 'unknown') {
        this.host.logger.debug('Keeping a message of a kind the gateway does not map', {
          action: 'baileys_keep_unmapped',
          msgId: storedId,
          remoteJid,
          keys: Object.keys(normalizedRoot ?? {}),
        });
      }
      // Stored before it is announced: a message deleted for everyone or edited while it was being
      // processed is stored as the change leaves it, and a delete wins over an edit.
      const deleted = storedId !== null && this.guard.wasDeletedForEveryone(storedId);
      const edit = storedId !== null && !deleted ? this.editedWhileInFlight.get(storedId) : undefined;
      const editedBody =
        edit && this.guard.mayChange(msg.key, edit.envelope, false, edit.resolve) ? edit.body : undefined;
      let toStore = deleted ? { ...msg, message: null } : msg;
      if (editedBody !== undefined) {
        // A copy, so the edit reaches neither Baileys' object nor anyone else holding it.
        toStore = JSON.parse(JSON.stringify(msg, b.BufferJSON.replacer), b.BufferJSON.reviver) as WAMessage;
        const content = normalizeBaileysContent(toStore.message, b.normalizeMessageContent);
        if (content) setBaileysText(content, editedBody);
        if (editedBody !== incoming.body || edit?.afterOtherText) incoming.originalBody = incoming.body;
        incoming.body = editedBody;
      }
      if (opts.ordinaryImageEligible && incoming.type === 'image' && !deleted && editedBody === undefined) {
        incoming.ordinaryImageEligible = true;
      }
      const dropped = isDroppedEphemeral(incoming);
      if (opts.generation === this.guard.getStoredWriteGeneration() && !dropped) {
        void this.host.putStoredMessage(toStore)?.catch(err =>
          this.host.logger.warn('Failed to persist message to store', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      if (!deleted || opts.ticket?.revoked) {
        const emit = msg.key.fromMe === true ? this.host.getOnMessageCreate() : this.host.getOnMessage();
        out.done = true;
        // The ticket goes along only where one was issued, so elsewhere the call is unchanged.
        const receipt = opts.ticket ? emit?.(incoming, opts.ticket) : emit?.(incoming);
        this.guard.watchOutcome(msg.key, receipt, opts.generation);
      } else {
        out.done = true;
      }
      this.host.recordMessage(msg, deleted ? 'revoked' : incoming.type, opts.order, dropped);
      if (deleted) {
        this.host.recordMessageEdit(chatJid, storedId, '', 'revoked');
      } else if (editedBody !== undefined && storedId !== null) {
        this.host.recordMessageEdit(chatJid, storedId, editedBody);
      }
    } catch (err) {
      if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
      this.host.logger.error(
        `Unhandled error processing inbound message (id=${msg.key?.id ?? 'unknown'}); dropping`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      // Cut by a teardown before it went out: kept for the session's next engine, ahead of the changes that waited for it.
      // Not once it was deleted for everyone, which that engine would not know.
      const id = msg.key?.id;
      const deleted = !!id && this.guard.wasDeletedForEveryone(id);
      if (!out.done && !deleted && opts.generation !== this.guard.getStoredWriteGeneration()) {
        keepCutFor(this.host, msg, stepOpts);
      }
      // Emitted by now, or never to be: what waited for this message goes to the session in the same turn, so
      // it reaches the message before its row is written.
      this.guard.handOverChanges(msg.key?.id);
    }
  }

  /** Keep the server id WhatsApp gave a channel post on its stored copy, so a delete can name it after a reconnect. */
  private keepServerId(messageId: string, serverId: string): void {
    this.serverIds.delete(messageId);
    this.serverIds.set(messageId, serverId);
    if (this.serverIds.size > BaileysEvents.SERVER_ID_LIMIT) {
      const [oldest] = this.serverIds.keys();
      this.serverIds.delete(oldest);
    }
    const clears = this.host.accountClears?.();
    const kept = this.host.updateStoredMessage(messageId, namingServerId(serverId));
    void kept?.catch((err: unknown) => {
      // A row the database could not rewrite is kept to be written once it answers, as a delete or an edit of the copy
      // is: a delete of the post needs the id after a reconnect or a restart, when only the row holds it. Not for one an
      // unlink overtook, which goes with the account.
      if (isDatabaseUnavailable(err) && clears === this.host.accountClears?.() && this.host.keepStoredChange) {
        this.host.logger.warn('Keeping the server id of a channel post, to write it once the store answers', {
          msgId: messageId,
          error: err instanceof Error ? err.message : String(err),
          action: 'baileys_copy_change_kept',
        });
        this.host.keepStoredChange(messageId, 'server-id', { kind: 'server-id', serverId });
        return;
      }
      this.host.logger.warn('Failed to keep the server id of a channel post', {
        msgId: messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    // A copy the store refused is kept to be written later, with no stored one to change: it takes the id too, for an
    // adapter that never saw this acknowledgement (after a restart, or a replaced connection) to write it with.
    const lib = this.host.getLoadedLib?.();
    if (!lib) return;
    this.host.reviseKeptCopy?.(messageId, raw => {
      try {
        const copy = revivedInbound(lib, raw);
        return copy.key.server_id ? raw : keptInboundRaw(lib, { ...copy, key: { ...copy.key, server_id: serverId } });
      } catch (err) {
        // A copy that cannot be read stays as it is: the updates after this one in the batch still need handling.
        this.host.logger.warn('Failed to add the server id of a channel post to its kept copy', {
          msgId: messageId,
          error: err instanceof Error ? err.message : String(err),
        });
        return raw;
      }
    });
  }
}
