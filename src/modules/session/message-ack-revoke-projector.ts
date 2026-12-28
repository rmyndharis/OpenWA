import { AsyncResource } from 'node:async_hooks';
import { type FindOneOptions, type FindOptionsWhere, In, Not, Repository } from 'typeorm';
import { warmFind } from '../../database/off-thread-reads';
import { Message, MessageStatus } from '../message/entities/message.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EventsGateway } from '../events/events.gateway';
import { WebhookService } from '../webhook/webhook.service';
import { HookManager } from '../../core/hooks';
import { LoggerService } from '../../common/services/logger.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { earlierChatOf, messageIdInChat } from '../../engine/identity/wa-id';
import {
  DeliveryStatus,
  IWhatsAppEngine,
  MessageReceiptEvent,
  RevokedMessage,
} from '../../engine/interfaces/whatsapp-engine.interface';
import {
  ackStatusTransitionFrom,
  deliveryStatusToAck,
  deliveryStatusToMessageStatus,
} from '../message/message-status.util';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { REVOKED_ROW_PATCH } from './message-row.mapper';
import { revokeSourceFor } from './message-row-judgement';
import {
  receiptTargetsForeignRow,
  receiptTargetsForeignRowPersisted,
  type MutationSource,
  type StoredMessageRef,
} from './message-mutation-guard';
import {
  MessageMutationProjector,
  ownRowVerdict,
  type StoredRowVerdict,
  unreadRowError,
} from './message-mutation-projector';
import type { AckSlot, RevokeSlot } from './message-change-park';
import { InboundTurnCoordinator } from './inbound-turn-coordinator';
import { MessageRecoveryPark } from './message-recovery-park';
import { StatusInboundProjector } from './status-inbound-projector';
import { SessionOwnershipService, nodeOwnsSession } from './session-ownership.service';
import { ACK_RECONCILE_DELAY_MS, outboxPredicateFor, type InFlightEntry } from './message-projector-types';

/**
 * Projects delivery acknowledgements, recipient receipts, and message revocations onto stored
 * message rows, pending webhook outbox copies, and live event channels.
 */
export class MessageAckRevokeProjector {
  private readonly ackReconcileTimers = new Map<
    string,
    Set<{ timer: ReturnType<typeof setTimeout>; engine: IWhatsAppEngine }>
  >();

  /**
   * The row each delete through the API was handed to `message:persisted` with, '' once it is kept: it is recorded
   * under each id of its message it knows, and both can find one row.
   */
  private readonly announcedRows = new WeakMap<MutationSource, string>();

  constructor(
    private readonly messageRepository: Repository<Message>,
    private readonly engines: EngineRegistry,
    private readonly eventsGateway: EventsGateway,
    private readonly webhookService: WebhookService,
    private readonly hookManager: HookManager,
    private readonly logger: LoggerService,
    private readonly turns: InboundTurnCoordinator,
    private readonly mutationProjector: MessageMutationProjector,
    private readonly recoveryPark: MessageRecoveryPark,
    private readonly statusProjector: StatusInboundProjector,
    private readonly markedEdited: Map<string, Set<string>>,
    private readonly lidMappingStore?: LidMappingStoreService,
    private readonly ownership?: SessionOwnershipService,
  ) {}

  clearAllAckReconcileTimers(): void {
    for (const sessionId of [...this.ackReconcileTimers.keys()]) {
      this.clearAckReconcileTimers(sessionId);
    }
  }

  clearAckReconcileTimers(sessionId: string, engine?: IWhatsAppEngine): void {
    const set = this.ackReconcileTimers.get(sessionId);
    if (!set) return;
    for (const entry of [...set]) {
      if (engine && entry.engine !== engine) continue;
      clearTimeout(entry.timer);
      set.delete(entry);
    }
    if (set.size === 0) this.ackReconcileTimers.delete(sessionId);
  }

  private isOwnedLive(id: string, engine: IWhatsAppEngine): boolean {
    return this.engines.isLive(id, engine) && nodeOwnsSession(this.ownership, id);
  }

  /** Engine callback body for delivery/read acks, lifted out of initializeEngine. */
  handleMessageAck(
    id: string,
    engine: IWhatsAppEngine,
    messageId: string,
    status: DeliveryStatus,
    chatId?: string,
    earlierChatId?: string,
  ): void {
    if (!this.isOwnedLive(id, engine)) return;
    this.logger.debug(`Message ack: ${messageId} -> ${status}`, {
      sessionId: id,
      messageId,
      status,
      action: 'message_ack',
    });

    // Reflect real delivery state on the stored message (#220): delivered/read/failed advance the
    // stored status; pending/sent carry no upgrade (it's already SENT, visibly "not delivered").
    // The UPDATE is guarded to the allowed prior statuses so delivery state only ADVANCES: an
    // out-of-order/late ack cannot downgrade a higher status, which also makes these
    // fire-and-forget writes race-safe at the DB level.
    const messageStatus = deliveryStatusToMessageStatus(status);
    const inFlight = this.turns.inboundInFlight.get(`${id}:${messageId}`);
    // Baileys relays a peer's receipt under the peer's chat with every id it lists, unchecked, so a receipt that
    // names a chat is held to the message it names before it changes or announces anything. An id that embeds its
    // chat, as whatsapp-web.js serializes them, cannot name another chat's message.
    const receiptChat = chatId && !messageId.includes('@') ? chatId : undefined;
    if (receiptChat && inFlight?.ref && receiptTargetsForeignRow(inFlight.ref, receiptChat)) {
      this.logForeignReceipt(id, messageId, receiptChat);
      return;
    }
    // Every device confirms a message on its own, the account's included, whose receipt says `sent`: one that was off
    // does so long after the message was delivered or read. Below what is known, a status is no news of the message. Nor
    // is a failure once somebody has it: WhatsApp then refused a copy sent again to one device.
    const isBehind = (reached: MessageStatus): boolean =>
      ackStatusTransitionFrom(reached).includes(messageStatus ?? MessageStatus.SENT);
    const chat = receiptChat ?? '';
    const parked = inFlight?.acks?.get(chat);
    if (parked && isBehind(parked)) return;
    if (messageStatus && inFlight) {
      // A message not written yet (its commit waits behind an earlier one of the chat) keeps the
      // furthest ack per chat for when its row lands; the UPDATEs below would match nothing.
      const acks = (inFlight.acks ??= new Map<string, MessageStatus>());
      if (!parked || ackStatusTransitionFrom(messageStatus).includes(parked)) acks.set(chat, messageStatus);
    }

    const logNoop = (): void =>
      this.logger.debug(`Message ack ${messageId}: no status row advanced to ${messageStatus} (${status})`, {
        sessionId: id,
        messageId,
        status,
        action: 'message_ack_noop',
      });

    // Kept with the message's changes, which advance it once the database answers: the row is read naming no chat, and
    // the receipt judged against it as receiptVerdict judges one (advanceKeptAcks).
    const keepAck = (error: unknown): Promise<void> | undefined => {
      if (!messageStatus) return undefined;
      const judge = { kind: 'reaction', chatId: '', callerChatId: earlierChatId } as const;
      const acks: AckSlot = { judge, acks: new Map([[chat, messageStatus]]) };
      return this.recoveryPark.parkChange(id, messageId, { acks }, error);
    };
    const onAckError = (err: unknown): Promise<void> | void =>
      isDatabaseUnavailable(err)
        ? keepAck(err)
        : this.logger.error(`Failed to advance ack for ${messageId}`, String(err));

    // The send's row takes the id only once its SENT write, which the database refused, runs again: the ack is kept
    // with the message's changes, which run after that write, on its first try or on its retry.
    const keepForSend = (): Promise<void> | undefined =>
      this.recoveryPark.rowPending(id, messageId)
        ? keepAck(new Error('The row of the send is not written yet'))
        : undefined;
    const advance = (first: () => Promise<number>, retry: () => Promise<number> = first): Promise<void> =>
      first()
        .then(affected => {
          if (affected > 0) return;
          const kept = keepForSend();
          if (kept) return kept;
          // affected:0 means the send's 2nd save (which writes waMessageId) most likely hasn't committed
          // yet, so the row isn't matchable. Each ack is one-shot (WhatsApp won't necessarily resend),
          // so retry ONCE after a short delay to close that race rather than leave it stuck at SENT.
          if (!this.isOwnedLive(id, engine)) return;
          let set = this.ackReconcileTimers.get(id);
          if (!set) this.ackReconcileTimers.set(id, (set = new Set()));
          const entry = {
            engine,
            timer: setTimeout(() => {
              const activeSet = this.ackReconcileTimers.get(id);
              activeSet?.delete(entry);
              if (activeSet?.size === 0) this.ackReconcileTimers.delete(id);
              if (!this.isOwnedLive(id, engine)) return;
              void retry()
                .then(retried => {
                  if (retried === 0 && this.isOwnedLive(id, engine)) return keepForSend() ?? logNoop();
                })
                .catch(onAckError);
            }, ACK_RECONCILE_DELAY_MS),
          };
          entry.timer.unref?.();
          set.add(entry);
        })
        .catch(onAckError);

    // One ack payload, emitted identically over the socket and the webhook so a client coded
    // against either channel sees the same shape. `id` mirrors the field every other message.*
    // event carries (and the idempotency-key resolver reads). `ack` is a deprecated legacy field
    // kept for backward compatibility; new consumers should read the neutral `status`. `chatId`
    // rides along when the engine's update names the chat, so a webhook `chatId` condition scopes
    // ack and failure events to that chat instead of suppressing them outright.
    const ackPayload = {
      id: messageId,
      messageId,
      status,
      ack: deliveryStatusToAck(status),
      ...(chatId ? { chatId } : {}),
    };

    const announce = (): void => {
      // Push the live delivery/read tick to the dashboard over the websocket.
      this.eventsGateway.emitMessageAck(id, ackPayload);

      // Dispatch the delivery/read receipt to webhooks (#155). Outgoing `message.sent` is handled
      // solely by `onMessageCreate`, so the ack path deliberately does NOT emit `message.sent`.
      void this.webhookService.dispatch(id, 'message.ack', ackPayload);

      // Surface delivery failures actively so consumers don't have to poll for them (#220). Use a
      // distinct object (not the shared ackPayload) so this separate event can't be perturbed by an
      // in-place payload mutation in the concurrent message.ack dispatch's webhook:before hook.
      if (status === 'failed') {
        void this.webhookService.dispatch(id, 'message.failed', { ...ackPayload });
      }

      // Notify plugins of the delivery/read receipt. The `message:ack` hook event was declared in
      // the HookEvent union but never emitted, so any plugin registered for it silently never fired.
      // Fire-and-forget: an ack is a notification with nothing downstream to cancel, so the hook's
      // `continue` flag is moot. Delivery failures surface here as status `failed`; `message:failed`
      // stays reserved for send-time send failures, which carry a distinct `{ error, input }` payload.
      void this.hookManager.execute(
        'message:ack',
        { messageId, status, ack: deliveryStatusToAck(status) },
        { sessionId: id, source: 'Engine' },
      );
    };

    if (!receiptChat) {
      // The row of a message from before its chat moved to the lid can be under the id that names the number.
      const waMessageId = earlierChatId ? In([messageId, messageIdInChat(messageId, earlierChatId)]) : messageId;
      if (messageStatus) {
        void advance(() => this.advanceAck(id, messageId, messageStatus, { sessionId: id, waMessageId }));
      }
      this.announceBehindMessage(id, messageId, announce);
      return;
    }
    this.mutationProjector.enqueueMessageMutation(id, messageId, async () => {
      if (!this.isOwnedLive(id, engine)) return;
      let verdict: Awaited<ReturnType<MessageAckRevokeProjector['receiptVerdict']>>;
      try {
        verdict = await this.receiptVerdict(id, messageId, receiptChat, isBehind, inFlight);
      } catch (error) {
        // The row could not be read: the receipt goes out, and its status is kept to be judged once the database answers.
        if (!this.isOwnedLive(id, engine)) return;
        this.announceBehindMessage(id, messageId, announce);
        return keepAck(error);
      }
      if (verdict === 'foreign' || verdict === 'behind' || !this.isOwnedLive(id, engine)) return;
      this.announceBehindMessage(id, messageId, announce);
      if (!messageStatus) return;
      const target = messageStatus;
      // A row the verdict did not see is advanced by the retry, which judges it again once it is written, and for a
      // message still in flight by its insert, with the status parked above, which the insert judges by its chat too.
      const judged = async (): Promise<number> => {
        const retryVerdict = await this.receiptVerdict(id, messageId, receiptChat, isBehind, inFlight);
        if (retryVerdict !== 'stored' || !this.isOwnedLive(id, engine)) return 0;
        return this.advanceAck(id, messageId, target);
      };
      await advance(
        verdict === 'stored' ? () => this.advanceAck(id, messageId, target) : () => Promise.resolve(0),
        judged,
      );
    });
  }

  /**
   * What the stored row says of a receipt naming `chatId`: absent, the row it may advance, one whose status `isBehind`
   * finds past the receipt's, or one it is not a receipt of.
   * Without a row, a message still in flight (`inFlight`, or the entry held now) is judged by the chat it will be
   * written under, and is absent unless that proves the receipt foreign.
   * A row that cannot be read for a reason of its own reads as absent, so the receipt goes out and its retry judges
   * again; one the database could not answer for rejects, so the caller keeps the receipt's status for when it does.
   */
  private async receiptVerdict(
    id: string,
    messageId: string,
    chatId: string,
    isBehind: (reached: MessageStatus) => boolean,
    inFlight?: InFlightEntry,
  ): Promise<'absent' | 'stored' | 'behind' | 'foreign'> {
    try {
      const options: FindOneOptions<Message> = {
        where: { sessionId: id, waMessageId: messageId },
        select: { chatId: true, direction: true, author: true, engineRef: true, status: true },
      };
      await warmFind(this.messageRepository, options);
      const row = await this.messageRepository.findOne(options);
      const ref = row ?? (this.turns.inboundInFlight.get(`${id}:${messageId}`) ?? inFlight)?.ref;
      if (!ref) return 'absent';
      const foreign = await receiptTargetsForeignRowPersisted(
        ref,
        chatId,
        this.lidMappingStore ? jid => this.lidMappingStore!.findPhoneForLid(jid) : undefined,
      );
      if (!foreign) return !row ? 'absent' : isBehind(row.status) ? 'behind' : 'stored';
      this.logForeignReceipt(id, messageId, chatId);
      return 'foreign';
    } catch (error) {
      if (isDatabaseUnavailable(error)) throw error;
      return 'absent';
    }
  }

  private logForeignReceipt(id: string, messageId: string, chatId: string): void {
    this.logger.warn('Dropping a receipt that names a message of another chat or one the account received', {
      sessionId: id,
      messageId,
      chatId,
      action: 'message_ack_foreign_chat',
    });
  }

  /**
   * Engine callback body for one recipient's receipt (Baileys group and status messages). Nothing is
   * stored: the event is forwarded as is, over the socket and the webhook with the same shape. `id`
   * mirrors the other message.* events (and is what the idempotency-key resolver reads); `chatId` lets
   * webhook chatId filters scope it.
   */
  handleMessageReceipt(id: string, engine: IWhatsAppEngine, event: MessageReceiptEvent): void {
    if (!this.isOwnedLive(id, engine)) return;
    const payload = {
      id: event.messageId,
      messageId: event.messageId,
      chatId: event.chatId,
      participant: event.participant,
      status: event.status,
      timestamp: event.timestamp,
    };
    this.eventsGateway.emitMessageReceipt(id, payload);
    void this.webhookService.dispatch(id, 'message.receipt', payload);
  }

  /**
   * Tell an ack of a message once the message itself was announced. message.sent carries no status, so an ack told
   * before it reaches whoever learns of the message from that event (a webhook, the dashboard's open chat) with
   * nothing to attach to. One for a message still being fetched, hooked or written waits until that is done; any other
   * goes out at once. A receipt, one per recipient, is not kept here and goes out as it comes: kept, the receipts of a
   * large group would leave as one burst.
   */
  private announceBehindMessage(id: string, messageId: string, announce: () => void): void {
    const entry = this.turns.inboundInFlight.get(`${id}:${messageId}`);
    if (!entry) return announce();
    // In the async context the ack came in: the commit of a message a hook sent runs inside that hook, where the hooks
    // of the ack would count as re-entrant and be skipped.
    const tell = AsyncResource.bind(() => {
      // On ownership, as the clear of a delete is: an engine replaced meanwhile must not cost the message its ack.
      if (nodeOwnsSession(this.ownership, id)) return announce();
      this.logger.warn('Dropping an ack kept behind its message because this node no longer owns the session', {
        sessionId: id,
        messageId,
        action: 'message_ack_announce_dropped',
      });
    });
    (entry.announceAfter ??= []).push(tell);
  }

  /**
   * Advance a stored message's delivery status, returning the rows changed. Scoped by sessionId:
   * waMessageId is unique per account/chat, not global, so an ack on one session must never advance a
   * same-id row in another session. The In() guard makes the UPDATE forward-only (a late/out-of-order
   * ack can't downgrade) and idempotent on retry.
   */
  private async advanceAck(
    id: string,
    messageId: string,
    messageStatus: MessageStatus,
    target: FindOptionsWhere<Message> = { sessionId: id, waMessageId: messageId },
  ): Promise<number> {
    await warmFind(this.messageRepository, { where: target });
    const result = await this.messageRepository.update(
      { ...target, status: In(ackStatusTransitionFrom(messageStatus)) },
      { status: messageStatus },
    );
    return result.affected ?? 0;
  }

  /**
   * Advance the row by the receipts kept for it, judged by the message's claim: each receipt by the receipt rule
   * against the message as it was in flight, or, kept with no such ref (a receipt that came while the send's SENT write
   * waited), against the row read. A row that cannot be read throws, so the receipts are kept; none is written to a row
   * of another chat.
   */
  async advanceKeptAcks(sessionId: string, waMessageId: string, slot: AckSlot): Promise<void> {
    const verdict = slot.own
      ? ownRowVerdict(slot.own)
      : await this.mutationProjector.storedRowVerdict(sessionId, waMessageId, slot.judge);
    if (verdict.unread) throw unreadRowError(verdict);
    if (!verdict.exists || verdict.reason) return;
    const status = await this.furthestParkedAck(slot.ref ?? verdict.row, slot.acks);
    if (status) {
      await this.advanceAck(sessionId, waMessageId, status, verdict.rowId ? { id: verdict.rowId } : undefined);
    }
  }

  /**
   * The furthest of the acks kept for a message in flight whose receipt named its chat, or no chat: one that is no
   * receipt of the message (through the lid directory, as {@link receiptVerdict} judges a written row) is left out. The
   * queued receipt judgement already logged it.
   */
  private async furthestParkedAck(
    ref: StoredMessageRef | undefined,
    acks: Map<string, MessageStatus>,
  ): Promise<MessageStatus | undefined> {
    const resolveLid = this.lidMappingStore ? (jid: string) => this.lidMappingStore!.findPhoneForLid(jid) : undefined;
    let furthest: MessageStatus | undefined;
    for (const [chat, status] of acks) {
      if (chat && ref && (await receiptTargetsForeignRowPersisted(ref, chat, resolveLid))) continue;
      if (!furthest || ackStatusTransitionFrom(status).includes(furthest)) furthest = status;
    }
    return furthest;
  }

  /** Engine callback body for revocations, lifted out of initializeEngine. */
  handleMessageRevoked(
    id: string,
    engine: IWhatsAppEngine,
    message: RevokedMessage,
    actor?: { fromMe: boolean; participant?: string; admin?: boolean },
  ): void {
    if (!this.isOwnedLive(id, engine)) return;
    this.logger.debug(`Message revoked: ${message.id}`, {
      sessionId: id,
      messageId: message.id,
      action: 'message_revoked',
    });

    // Clear the stored message (best-effort; the message may not be in the DB). The
    // dashboard renders the localized "message deleted" text, so no display string is
    // persisted here.
    //
    // Match on `revokedId` (the ORIGINAL deleted message's id) when present: on wwebjs
    // `message.id` is the revocation notification, which never matches a stored row.
    // `revokedId` falls back to `id` (Baileys, where the two are the same).
    const revokedWaMessageId = message.revokedId ?? message.id;
    const earlierChatId = earlierChatOf(revokedWaMessageId, message.from, message.to);
    // A story is not a row of `messages`: the status store drops it, and the rest of the revoke goes on as for any chat.
    if (message.chatId === 'status@broadcast') this.statusProjector.removeDeletedStory(id, revokedWaMessageId, actor);
    const source: MutationSource | undefined = actor
      ? { kind: 'revoke', chatId: message.chatId, fromMe: actor.fromMe, author: actor.participant, admin: actor.admin }
      : undefined;
    // Once message.revoked has been announced below, fence the queued row clear and outbox copy
    // withdrawal on cluster ownership rather than engine object identity: a same-node engine
    // replacement (reconnect or watchdog recycle) must still clear the row, while lease loss to a
    // peer still fences the write.
    const isOwned = (): boolean => nodeOwnsSession(this.ownership, id);
    const apply = (): void => {
      const { announcedRevokes } = this.mutationProjector;
      const by: MutationSource = { ...source, kind: 'revoke', chatId: message.chatId, callerChatId: earlierChatId };
      const announced = { sessionId: id, messageId: revokedWaMessageId, source: by };
      announcedRevokes.add(announced);
      const ids = [revokedWaMessageId];
      // The row of a message from before its chat moved to the lid can be under the id that names the number.
      if (earlierChatId) ids.push(messageIdInChat(revokedWaMessageId, earlierChatId));
      void Promise.all(ids.map(messageId => this.recordRevoke(id, messageId, source, true, isOwned))).finally(() =>
        announcedRevokes.delete(announced),
      );

      // Notify consumers regardless of whether the row existed: webhook (message.revoked
      // is a declared event) + the real-time dashboard stream.
      const revokedPayload = message as unknown as Record<string, unknown>;
      void this.webhookService.dispatch(id, 'message.revoked', revokedPayload);
      this.eventsGateway.emitMessageRevoked(id, revokedPayload);
    };
    // whatsapp-web.js reports only what WhatsApp Web itself accepted, so it passes no actor and is applied at
    // once (waiting only for a row kept to be written): its ids name the chat, so no row of another chat can hold the
    // id. An engine that applies no validation to a revoke says who made it, and the stored row says whose message it
    // names: a revoke the row proves foreign is dropped, announcement included.
    if (!source) {
      apply();
      return;
    }
    void this.turns.changeInFlight(id, revokedWaMessageId, source, (needsRow, inFlight) => {
      if (!this.isOwnedLive(id, engine)) return;
      if (inFlight && !needsRow) {
        this.turns.holdRevoked(id, inFlight);
        inFlight.revokeAnnounced = true;
      }
      void this.mutationProjector.storedRowVerdict(id, revokedWaMessageId, source).then(verdict => {
        if (!this.isOwnedLive(id, engine)) return;
        if (verdict.reason || (needsRow && !verdict.exists)) {
          if (verdict.reason) {
            this.logger.warn('Dropping a revoke aimed at a message of another chat or sender', {
              sessionId: id,
              messageId: revokedWaMessageId,
              reason: verdict.reason,
            });
          }
          return;
        }
        apply();
      });
    });
  }

  /**
   * Clear a revoked message's stored row, on the message's mutation chain so a reaction or edit queued
   * before it cannot write content back afterwards. Used by the engine's revoke event, by the REST
   * delete, and by a delivery that came deleted and lost its insert. Best-effort like every stored-message
   * mutation: never rejects, and resolves once the write has run.
   *
   * With `source`, the caller has not had the stored row judge the revoke yet: the message still arriving
   * is taken back only if the revoke agrees with it, and the row is cleared only if the revoke is not
   * foreign to it. Without one, the revoke was judged by the caller (the engine's revoke event is).
   */
  recordRevoke(
    sessionId: string,
    waMessageId: string,
    source?: MutationSource,
    announced = false,
    isLive?: () => boolean,
  ): Promise<void> {
    let stored: Promise<void> | undefined;
    const pending = this.turns.changeInFlight(sessionId, waMessageId, source, (needsRow, entry) => {
      if (isLive && !isLive()) return;
      if (entry && !needsRow) {
        this.turns.holdRevoked(sessionId, entry);
        if (announced) entry.revokeAnnounced = true;
      }
      stored = new Promise(resolve =>
        this.mutationProjector.enqueueMessageMutation(sessionId, waMessageId, () =>
          this.revokeRow(sessionId, waMessageId, true, source, announced, isLive).finally(resolve),
        ),
      );
    });
    return Promise.resolve(pending).then(() => stored);
  }

  /**
   * Clear a revoked message's row (see {@link applyRevoke}); what the database refuses is kept and written once it
   * answers (see ParkedChange). Must run on the message's mutation chain. Never rejects.
   */
  private async revokeRow(
    sessionId: string,
    waMessageId: string,
    notify = true,
    source?: MutationSource,
    announced = false,
    isLive?: () => boolean,
  ): Promise<void> {
    if (isLive && !isLive()) return;
    // An undefined condition is DROPPED from the where-clause, which would clear every row of the session.
    if (!waMessageId) return;
    const slot: RevokeSlot = { source, announced, notify };
    try {
      await this.applyRevoke(sessionId, waMessageId, slot, true, isLive);
      if (isLive && !isLive()) return;
      await this.recoveryPark.settleParked(sessionId, waMessageId, { revoke: slot });
    } catch (err) {
      if (isLive && !isLive()) return;
      // Written after the record under the other id, which nothing but this tells it of once the process restarted.
      if (source && this.announcedRows.has(source)) slot.unrevokedOnly = true;
      else if (source) this.announcedRows.set(source, '');
      await this.recoveryPark.parkChange(sessionId, waMessageId, { revoke: slot }, err);
    }
  }

  /** Withdraw the delivery copies of a revoked message: an engine revoke closes them, a delete through the API redacts. */
  async revokeCopies(
    sessionId: string,
    waMessageId: string,
    slot: RevokeSlot,
    verdict?: StoredRowVerdict,
  ): Promise<void> {
    const filed = verdict?.moved && verdict.row ? revokeSourceFor(verdict.row) : undefined;
    const ours = Boolean(verdict?.exists && !verdict.reason);
    const predicate = slot.source ? outboxPredicateFor(this.lidMappingStore, slot.source, ours, filed) : undefined;
    const kind = slot.announced ? 'close' : 'redact';
    for (const id of await this.mutationProjector.copyIdsOf(sessionId, waMessageId, slot.source, verdict)) {
      await this.webhookService.changeMessageCopies?.(sessionId, id, { kind }, predicate);
    }
  }

  /**
   * Apply {@link REVOKED_ROW_PATCH}, then hand the cleared row to `message:persisted` so a plugin index keyed by row id
   * drops the content too. The row is the table's one under the id, which another chat's message may hold: one that
   * the slot's `judge` (else its `source`) proves foreign is left alone. A revoke with neither was judged by its
   * caller (the engine's revoke event without an actor).
   *
   * The delivery copies go first (engine revokes close them, REST deletes redact them), each judged by its own
   * payload, so a database that stops answering between the two never leaves a cleared row whose deliveries still
   * carry the content, and a spoofed cross-chat revoke cannot withdraw another chat's delivery; a payload that names no
   * chat goes only when the stored row was read as the message's. A revoke kept since its copies went runs that step
   * again once the row is cleared, for the deliveries made while it was kept. A row that cannot be read is never
   * cleared: the copies go, judged by their payloads, and the read's error is thrown, as is any database failure, for
   * the caller to keep the revoke and try again. `announce` says the engine is still live. Must run on the message's
   * chain.
   */
  async applyRevoke(
    sessionId: string,
    waMessageId: string,
    slot: RevokeSlot,
    announce: boolean,
    isLive?: () => boolean,
  ): Promise<void> {
    if (isLive && !isLive()) return;
    const judgeBy = slot.judge ?? slot.source;
    // Its copies went in an earlier attempt, and it was kept since: a delivery or edit event of the message made
    // meanwhile still holds the content, and goes too once the row is cleared.
    const keptSinceCopies = slot.outboxSettled === true;
    const judge = async (): Promise<StoredRowVerdict | undefined> => {
      const judged = judgeBy && (await this.mutationProjector.storedRowVerdict(sessionId, waMessageId, judgeBy));
      if (judged?.reason) {
        this.logger.warn('Dropping a revoke aimed at a message of another chat or sender', {
          sessionId,
          messageId: waMessageId,
          reason: judged.reason,
        });
      }
      return judged;
    };
    // One with no claim (whatsapp-web.js names no actor) is not judged, yet it waits for a row kept to be written as a
    // judged one does: cleared now, it would find no row, and the row would land later with the text.
    let verdict = slot.own
      ? ownRowVerdict(slot.own)
      : judgeBy
        ? await judge()
        : this.recoveryPark.rowPending(sessionId, waMessageId)
          ? { exists: false, reason: null, unread: true, error: new Error('The row of the message is not written yet') }
          : undefined;
    if (isLive && !isLive()) return;
    if (verdict?.reason) return;
    if (verdict?.unread) {
      if (!slot.outboxSettled) {
        await this.revokeCopies(sessionId, waMessageId, slot, verdict);
        slot.outboxSettled = true;
      }
      throw unreadRowError(verdict);
    }
    // Again once the row is read: a payload of a moved message carries the chat a handler filed it under, and only the
    // row tells of deliveries under another id of the message.
    if (!slot.outboxSettled || verdict?.moved || (verdict?.storedId ?? waMessageId) !== waMessageId) {
      await this.revokeCopies(sessionId, waMessageId, slot, verdict);
      slot.outboxSettled = true;
    }
    if (isLive && !isLive()) return;
    // A row stored under the id while the deliveries went (none was there to judge) is judged before it is cleared.
    if (verdict && !verdict.exists) {
      verdict = await judge();
      if (isLive && !isLive()) return;
      if (verdict?.reason) return;
      if (verdict?.unread) throw unreadRowError(verdict);
    }
    // The row judged is cleared by its key, and with none found only the message's own row can take it.
    let target =
      (judgeBy || slot.own) && verdict
        ? await this.mutationProjector.writeTarget(sessionId, waMessageId, judgeBy!, verdict)
        : { sessionId, waMessageId };
    if (isLive && !isLive()) return;
    if (!target) return;
    const clear = async (where: FindOptionsWhere<Message>) => {
      await warmFind(this.messageRepository, { where });
      if (isLive && !isLive()) return undefined;
      const unrevoked = slot.unrevokedOnly ? { ...where, type: Not('revoked') } : where;
      return this.messageRepository.update(unrevoked, REVOKED_ROW_PATCH);
    };
    let result = await clear(target);
    if (isLive && !isLive()) return;
    // A row stored since the last judge that the condition did not take is judged as a read judges it, and cleared by
    // its key: the condition cannot name a lid the lid store refuses only because its bound forgot a failed write of it.
    if (!result?.affected && judgeBy && verdict && !verdict.exists) {
      const stored = await judge();
      if (isLive && !isLive()) return;
      if (stored?.unread) throw unreadRowError(stored);
      if (stored?.rowId && !stored.reason) {
        target = { id: stored.rowId };
        result = await clear(target);
      }
    }
    if (isLive && !isLive()) return;
    if (keptSinceCopies) await this.revokeCopies(sessionId, waMessageId, slot, verdict);
    this.markedEdited.get(sessionId)?.delete(waMessageId);
    if (!result?.affected || !slot.notify || !announce) return;
    const row = await this.messageRepository.findOne({ where: target }).catch(() => null);
    if (!row || (isLive && !isLive())) return;
    if (slot.source) {
      if (this.announcedRows.get(slot.source) === row.id) return;
      this.announcedRows.set(slot.source, row.id);
    }
    void this.hookManager
      .execute('message:persisted', { sessionId, message: row }, { sessionId, source: 'SessionService' })
      .catch(() => undefined);
  }
}
