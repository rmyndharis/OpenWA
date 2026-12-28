import { randomUUID } from 'crypto';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { Injectable, OnModuleDestroy, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Session } from './entities/session.entity';
import { Message } from '../message/entities/message.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';
import { SessionLidResolver } from './session-lid-resolver.service';
import { SessionOwnershipService, nodeOwnsSession } from './session-ownership.service';
import { MessageMutationProjector, ownRowVerdict, unreadRowError } from './message-mutation-projector';
import type { OwnRow } from './message-change-park';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import {
  HeldWriteError,
  RecoveryQueue,
  isDatabaseUnavailable,
  recoveryQueueOptions,
} from '../../common/utils/recovery-queue';
import type { KeptInboundKind } from './received-row';
import { resolveWebhookReconcilerOptions } from '../webhook/webhook-reconciler.service';
import type { MutationSource } from './message-mutation-guard';
import { persistHistoryMessages } from './message-history-projector';
import { StatusStoreService } from '../status-store/status-store.service';
import { ChatMediaArchiveService } from '../chat-media/chat-media-archive.service';
import { AutomationRulesService } from '../automation/automation-rules.service';
import {
  IWhatsAppEngine,
  DeliveryStatus,
  MessageReceiptEvent,
  IncomingMessage,
  InboundReceipt,
  InboundTicket,
  ReactionEvent,
  EditedMessage,
  RevokedMessage,
} from '../../engine/interfaces/whatsapp-engine.interface';
import { BaileysMessageStoreService } from '../../engine/adapters/baileys-message-store.service';
import { ChatStateStoreService } from '../../engine/adapters/baileys-chat-state-store.service';
import type { InboundRoom } from './inbound-room';
import { createLogger } from '../../common/services/logger.service';
import { EventsGateway } from '../events/events.gateway';
import { type PreparedWebhookDelivery, WebhookService } from '../webhook/webhook.service';
import { HookManager } from '../../core/hooks';
import {
  LAST_ACTIVE_WRITE_WINDOW_MS,
  MESSAGE_IDS_KEPT_PER_SESSION,
  claimOf,
  holdEdit,
  noteMessageId,
  type EngineIdentity,
  type InFlightEntry,
  type InboundMessageData,
  type InsertOutcome,
} from './message-projector-types';
import { InboundTurn, InboundTurnCoordinator } from './inbound-turn-coordinator';
import { StatusInboundProjector } from './status-inbound-projector';
import { MessageRecoveryPark } from './message-recovery-park';
import { MessageAckRevokeProjector } from './message-ack-revoke-projector';
import { MessagePersistOutbox } from './message-persist-outbox';

export {
  ACK_RECONCILE_DELAY_MS,
  LAST_ACTIVE_WRITE_WINDOW_MS,
  PARKED_CHANGES_MAX,
  PARKED_CHANGES_SHUTDOWN_PASS_MS,
  PARKED_CHANGE_MAX_AGE_MS,
  PARKED_VARIANTS_MAX,
  PERSIST_RETRY_DELAY_MS,
} from './message-projector-types';

/**
 * Projects engine message events into the `messages` table and out to webhooks/WebSocket.
 *
 * This is the data path for messages: inbound arrivals, own-send echoes, delivery acks, revokes,
 * reactions, edits, and the pre-connection history backfill. It is deliberately separate from
 * SessionEngineLifecycle, which owns the session *lifecycle* (start/stop/delete/reconnect). The two
 * share only the engine identity guard (a late event from a superseded engine must never mutate a
 * session that now belongs to a different one, or to none), which both read from EngineRegistry.
 *
 * Every entry point takes the captured `(sessionId, engine)` pair its engine callback closed over,
 * so those staleness checks behave exactly as they did while this code sat inline in
 * initializeEngine.
 */
@Injectable()
export class MessageProjector implements OnModuleDestroy {
  private readonly logger = createLogger('MessageProjector');

  // Serializes stored-message mutations per `${sessionId}:${waMessageId}`. Reactions perform a
  // read-modify-write and rapid edits must remain latest-write-wins; sharing one chain also preserves
  // order when different mutation kinds for the same message arrive together.
  private readonly messageMutations = new KeyedMutationQueue((key, err) => {
    // Both current mutation implementations contain their own contextual error handling. Keep a
    // final guard here so a future implementation cannot leak a rejected fire-and-forget promise
    // or permanently block the message's later mutations.
    this.logger.error(`Unexpected failure applying message mutation: ${key}`, String(err));
  });

  // Live references to InboundTurnCoordinator state, kept on MessageProjector for direct inspection.
  private readonly chatCommits: KeyedMutationQueue;
  private readonly rooms: Map<string, InboundRoom>;
  private readonly tickets: Map<string, Set<InboundTurn>>;
  private readonly inboundInFlight: Map<string, InFlightEntry>;

  // Ids whose row was marked edited, by session, while it has an engine: an own message delivered again loses its
  // insert to that row, and is announced with the mark without reading it (see commitOwnSendEcho). Never stored; past
  // MESSAGE_IDS_KEPT_PER_SESSION the oldest is forgotten, and a repeat of it goes out unmarked.
  private readonly markedEdited = new Map<string, Set<string>>();

  // The row a request for the file of a message wrote (see storeOnRequest), by session and message id. Nothing was
  // announced for such a row, so a live delivery of the message that was still on its way, its file being downloaded or
  // its hooks running, loses its insert to it without being the repeat such a loss stands for (see
  // MessagePersistOutbox.takeOverRequestedRow). Kept while the session restarts, as an engine hands over again what the
  // stop cut short.
  private readonly storedOnRequest = new Map<string, Map<string, string>>();

  // When each engine last stamped its session's lastActiveAt. By engine, not session, so a replacement engine stamps
  // with its first message and an entry goes with its engine.
  private readonly lastActiveStamped = new WeakMap<IWhatsAppEngine, number>();

  // What runs for a session whose row is gone, for a collaborator this module cannot reach without a cycle.
  private readonly forgetListeners = new Set<(sessionId: string) => void>();

  // Plain TypeScript collaborators instantiated per projector instance.
  private readonly turns: InboundTurnCoordinator;
  private readonly statusProjector: StatusInboundProjector;
  private readonly recoveryPark: MessageRecoveryPark;
  private readonly mutationProjector: MessageMutationProjector;
  private readonly ackRevoke: MessageAckRevokeProjector;
  private readonly persistOutbox: MessagePersistOutbox;

  constructor(
    @InjectRepository(Message, 'data')
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    private readonly engines: EngineRegistry,
    private readonly eventsGateway: EventsGateway,
    private readonly webhookService: WebhookService,
    private readonly hookManager: HookManager,
    private readonly statusStore: StatusStoreService,
    private readonly lidResolver: SessionLidResolver,
    @Optional()
    private readonly configService?: ConfigService,
    // Optional so the projector can still be constructed standalone (specs, and any wiring that
    // predates the archive). Absent simply means inbound media is not archived.
    @Optional()
    private readonly chatMediaArchive?: ChatMediaArchiveService,
    // Optional for the same reason. Absent simply means no autoreply rules are evaluated.
    @Optional()
    private readonly automationRules?: AutomationRulesService,
    @Optional() private readonly lidMappingStore?: LidMappingStoreService,
    @Optional() private readonly ownership?: SessionOwnershipService,
    // The Baileys stores, shared services: the clear of an unlinked account runs against them, with no engine.
    @Optional() private readonly baileysMessageStore?: BaileysMessageStoreService,
    @Optional() private readonly chatStateStore?: ChatStateStoreService,
  ) {
    // The queue the delivery service keeps its refused dispatches in, so a pass withdraws or rewrites what a kept change
    // touches before the events it touches go out; one of its own where none is wired (a projector built standalone).
    const shared = this.webhookService.recoveryQueue?.();
    const recovery =
      shared instanceof RecoveryQueue
        ? shared
        : new RecoveryQueue(
            recoveryQueueOptions(
              this.messageRepository.manager?.connection?.options?.type === 'postgres',
              resolveWebhookReconcilerOptions().graceMs,
            ),
          );
    this.webhookService.setSessionOwnership?.(sessionId => nodeOwnsSession(this.ownership, sessionId));

    this.turns = new InboundTurnCoordinator(
      this.messageRepository,
      this.engines,
      this.logger,
      this.lidMappingStore,
      this.ownership,
    );
    this.chatCommits = this.turns.chatCommits;
    this.rooms = this.turns.rooms;
    this.tickets = this.turns.tickets;
    this.inboundInFlight = this.turns.inboundInFlight;

    this.statusProjector = new StatusInboundProjector(
      this.engines,
      this.statusStore,
      this.eventsGateway,
      this.webhookService,
      this.logger,
      recovery,
      (key, sessionId, messageId, raw, kind, targetId) =>
        this.recoveryPark.keepInbound(key, sessionId, messageId, raw, kind, targetId),
      this.ownership,
    );

    this.recoveryPark = new MessageRecoveryPark(
      recovery,
      this.messageRepository,
      this.engines,
      this.webhookService,
      this.hookManager,
      this.logger,
      this.statusProjector,
      this.configService,
      this.lidMappingStore,
      this.ownership,
      this.baileysMessageStore,
      this.chatStateStore,
      {
        applyRevoke: (sessionId, waMessageId, slot, announce) =>
          this.ackRevoke.applyRevoke(sessionId, waMessageId, slot, announce),
        revokeCopies: (sessionId, waMessageId, slot, verdict) =>
          this.ackRevoke.revokeCopies(sessionId, waMessageId, slot, verdict),
        advanceKeptAcks: (sessionId, waMessageId, slot) => this.ackRevoke.advanceKeptAcks(sessionId, waMessageId, slot),
        writeEdit: (sessionId, waMessageId, slot, announce) =>
          this.mutationProjector.writeEdit(sessionId, waMessageId, slot, announce),
        storeReactions: (sessionId, waMessageId, changes, judge, own) =>
          this.storeReactions(sessionId, waMessageId, changes, judge, own),
        replaceForwardPlaceholderOnce: (sessionId, echo, source) =>
          this.persistOutbox.replaceForwardPlaceholderOnce(sessionId, echo, source),
        takeOverRequestedRow: (sessionId, delivered, claim) =>
          this.persistOutbox.takeOverRequestedRow(sessionId, delivered, claim),
        storeHistory: (sessionId, messages, isLive) => this.storeHistory(sessionId, messages, isLive),
        enqueueMessageMutation: (sessionId, waMessageId, work) =>
          this.enqueueMessageMutation(sessionId, waMessageId, work),
        getChatMediaArchive: () => this.chatMediaArchive,
      },
    );

    this.mutationProjector = new MessageMutationProjector(
      this.messageRepository,
      this.eventsGateway,
      this.webhookService,
      this.messageMutations,
      this.logger,
      (sessionId, waMessageId) => noteMessageId(this.markedEdited, sessionId, waMessageId),
      this.lidMappingStore ? jid => this.lidMappingStore!.findPhoneForLid(jid) : undefined,
      (sessionId, waMessageId) => this.persistOutbox.announceChangedRow(sessionId, waMessageId),
      (sessionId, waMessageId, slots, error) => this.recoveryPark.parkChange(sessionId, waMessageId, slots, error),
      (sessionId, waMessageId, slots) => this.recoveryPark.settleParked(sessionId, waMessageId, slots),
      this.lidMappingStore ? phone => this.lidMappingStore!.findLidsForPhone(phone) : undefined,
      this.lidMappingStore ? () => this.lidMappingStore!.rowVetoes() : undefined,
      (sessionId, waMessageId) => this.recoveryPark.rowPending(sessionId, waMessageId),
      this.ownership,
    );

    this.ackRevoke = new MessageAckRevokeProjector(
      this.messageRepository,
      this.engines,
      this.eventsGateway,
      this.webhookService,
      this.hookManager,
      this.logger,
      this.turns,
      this.mutationProjector,
      this.recoveryPark,
      this.statusProjector,
      this.markedEdited,
      this.lidMappingStore,
      this.ownership,
    );

    this.persistOutbox = new MessagePersistOutbox(
      this.messageRepository,
      this.engines,
      this.eventsGateway,
      this.webhookService,
      this.hookManager,
      this.lidResolver,
      this.logger,
      this.turns,
      this.statusProjector,
      this.mutationProjector,
      this.recoveryPark,
      this.ackRevoke,
      this.markedEdited,
      this.storedOnRequest,
      () => this.chatMediaArchive,
      (id, engine) => this.touchLastActive(id, engine),
      (id, event, message, entry, outcome, prepared, identity) =>
        this.settleOnRetire(id, event, message, entry, outcome, prepared, identity),
      this.configService,
      this.automationRules,
      this.lidMappingStore,
      this.ownership,
    );

    this.recoveryPark.registerCodecs();

    this.engines.onRetire((id, engine) => {
      this.turns.onEngineRetire(id, engine);
      this.ackRevoke.clearAckReconcileTimers(id, engine);
      if (!this.engines.has(id)) this.markedEdited.delete(id);
    });
  }

  onModuleDestroy(): void {
    this.ackRevoke.clearAllAckReconcileTimers();
  }

  /**
   * Keep a message the engine could not read because a stored message it needs could not be read (the database
   * failing), or a message cut short by a teardown, to hand it back to the engine once ready (see KeptInbound).
   */
  keepUnreadInbound(
    sessionId: string,
    kept: { messageId: string; raw: string; targetId?: string; account?: string; teardown?: true },
  ): void {
    this.recoveryPark.keepUnreadInbound(sessionId, kept);
  }

  /** Keep the engine's copy of a message the database refused, to write it once it answers (see KeptInbound). */
  keepStoredCopy(sessionId: string, kept: { messageId: string; raw: string }): void {
    this.recoveryPark.keepStoredCopy(sessionId, kept);
  }

  /**
   * Replace the copy kept for `messageId` with the one `revise` makes of it, once the engine knows more of the message
   * than it did when the copy was kept (see keepStoredCopy).
   */
  reviseStoredCopy(sessionId: string, messageId: string, revise: (raw: string) => string): void {
    this.recoveryPark.reviseStoredCopy(sessionId, messageId, revise);
  }

  /** Keep the clear of what an unlinked account left in the engine's stores, refused by the database (see KeptInbound). */
  keepStoredWipe(sessionId: string, kept: { raw: string }): void {
    this.recoveryPark.keepStoredWipe(sessionId, kept);
  }

  /** Keep an edit or delete of the engine's copy of a message the database refused, to apply it once it answers. */
  keepStoredChange(
    sessionId: string,
    kept: { messageId: string; changeId: string; raw: string; kind: 'blank' | 'text' | 'remove' | 'server-id' },
  ): void {
    this.recoveryPark.keepStoredChange(sessionId, kept);
  }

  private keepInbound(
    key: string,
    sessionId: string,
    messageId: string,
    raw: string,
    kind: KeptInboundKind,
    targetId: string | undefined,
    account?: string,
    keptAtTeardown?: boolean,
  ): void {
    this.recoveryPark.keepInbound(key, sessionId, messageId, raw, kind, targetId, account, keptAtTeardown);
  }

  /**
   * Drop what is kept to hand back to the engine of an account the session unlinked (see keepUnreadInbound,
   * keepStoredCopy): its store was cleared, and the next account to link the session must get none of it.
   */
  forgetKeptInbound(sessionId: string): void {
    this.recoveryPark.forgetKeptInbound(sessionId);
  }

  /** Whether the engine's copy of `messageId` is kept to be written (see keepStoredCopy). */
  isStoredCopyKept(sessionId: string, messageId: string): boolean {
    return this.recoveryPark.isStoredCopyKept(sessionId, messageId);
  }

  /** Whether a message that changes `targetId` is kept to be handed back (see keepUnreadInbound). */
  isChangeKept(sessionId: string, targetId: string): boolean {
    return this.recoveryPark.isChangeKept(sessionId, targetId);
  }

  /** Whether message `messageId` itself is kept to be handed back (see keepUnreadInbound). */
  isMessageKept(sessionId: string, messageId: string): boolean {
    return this.recoveryPark.isMessageKept(sessionId, messageId);
  }

  /** Run `listener` for each session whose row is gone (see forgetSession). */
  onForgetSession(listener: (sessionId: string) => void): void {
    this.forgetListeners.add(listener);
  }

  /** Drop per-session in-memory state held by collaborators when a session row is removed. */
  forgetSession(sessionId: string): void {
    const drops: Array<() => void> = [
      () => this.automationRules?.forgetSession(sessionId),
      () => this.ackRevoke.clearAckReconcileTimers(sessionId),
      () => this.recoveryPark.recovery.forget(sessionId),
      // An engine's retirement drops these, but a session deleted with no engine, or while an edit was being written,
      // has none to retire after the mark is made.
      () => this.markedEdited.delete(sessionId),
      () => this.storedOnRequest.delete(sessionId),
      () => this.baileysMessageStore?.forgetSession(sessionId),
      () => this.chatStateStore?.forgetSession(sessionId),
      () => this.webhookService.forgetSession?.(sessionId),
      ...[...this.forgetListeners].map(listener => () => listener(sessionId)),
    ];
    // The row is gone already: a step that throws must not turn the delete that ran this into a failure, nor keep the
    // steps after it from dropping what they hold.
    for (const drop of drops) {
      try {
        drop();
      } catch (error) {
        this.logger.warn('A collaborator failed to drop what it kept for a deleted session', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * At shutdown, once the engines are gone: one bounded pass over the session rows, changes and chat removals the
   * database refused.
   */
  settleParkedChanges(budgetMs?: number): Promise<void> {
    return this.recoveryPark.settleParkedChanges(budgetMs);
  }

  /** The queue this process keeps what the database refused in, shared with the send path's SENT writes. */
  recoveryQueue(): RecoveryQueue {
    return this.recoveryPark.recovery;
  }

  /** Run the kept changes now: a test's clock, and the shutdown pass, do not wait for the timer. */
  retryParkedChanges(): Promise<void> {
    return this.recoveryPark.retryParkedChanges();
  }

  /** Stamp the session's last-active time, at most once per {@link LAST_ACTIVE_WRITE_WINDOW_MS} for this engine. */
  private touchLastActive(id: string, engine: IWhatsAppEngine): void {
    const now = Date.now();
    const stamped = this.lastActiveStamped.get(engine);
    // A clock set back re-arms the stamp instead of silencing it until the old time comes round again.
    if (stamped !== undefined && now >= stamped && now - stamped < LAST_ACTIVE_WRITE_WINDOW_MS) return;
    this.lastActiveStamped.set(engine, now);
    // A write that fails leaves the next message to try again, not the rest of the window without a stamp.
    // Fence on nodeId when cluster ownership is active so a lapsed-lease replica never updates a peer's row.
    const nodeId = this.ownership?.nodeId;
    void this.sessionRepository.update(nodeId ? { id, nodeId } : id, { lastActiveAt: new Date(now) }).catch(() => {
      if (this.lastActiveStamped.get(engine) === now) this.lastActiveStamped.delete(engine);
    });
  }

  /**
   * Whether the engines hold each inbound message from its arrival until its row is written. Only
   * PostgreSQL needs it: a downloaded payload waits in memory for its asynchronous insert, while
   * better-sqlite3 writes synchronously, so the backlog drains within the arrival's own task.
   */
  get holdsInbound(): boolean {
    return this.messageRepository.manager?.connection?.options?.type === 'postgres';
  }

  /** Admit a message as it arrives (see EngineEventCallbacks.admitInbound), synchronously, in arrival order. */
  admitInbound(
    id: string,
    engine: IWhatsAppEngine,
    a: { id: string; chatId: string; needsRoom: boolean; status: boolean; fromMe?: boolean; author?: string },
  ): InboundTicket | undefined {
    return this.turns.admitInbound(id, engine, a);
  }

  /**
   * Engine callback body, lifted out of initializeEngine so the wiring table stays readable. With a
   * ticket (PostgreSQL), the hook chain starts in the chat's arrival order and the commit takes the
   * turn admitInbound reserved; whatever path returns early drops the ticket.
   */
  handleInboundMessage(
    id: string,
    engine: IWhatsAppEngine,
    message: IncomingMessage,
    ticket?: InboundTicket,
  ): InboundReceipt | undefined {
    const turn = this.turns.resolveTurn(ticket);
    try {
      return this.persistOutbox.receiveInbound(id, engine, message, turn);
    } finally {
      turn?.drop();
    }
  }

  /** Whether an accepted inbound commit of `sessionId` is still running. */
  hasInboundCommits(sessionId: string): boolean {
    return this.turns.hasSessionCommits(sessionId);
  }

  /** Wait up to `timeoutMs` for accepted inbound commits of `sessionId` to finish before engine retirement. */
  drainInboundCommits(sessionId: string, timeoutMs: number): Promise<boolean> {
    return this.turns.drainSessionCommits(sessionId, timeoutMs);
  }

  /** Wait up to `timeoutMs` for accepted inbound commits across all sessions to finish before shutdown eviction. */
  drainAllInboundCommits(timeoutMs: number): Promise<boolean> {
    return this.turns.drainAllCommits(timeoutMs);
  }

  /**
   * The inbound message a `message:received` chain is carrying, as the chain last rewrote it, from the
   * moment the chain starts until the message's row is written; undefined otherwise.
   */
  inFlightInbound(sessionId: string, waMessageId: string): Pick<IncomingMessage, 'chatId' | 'body'> | undefined {
    return this.turns.inFlightInbound(sessionId, waMessageId);
  }

  /** Whether a message of one of these chats is still in its hook chain, or waits to be written after it. */
  hasMessageInFlight(sessionId: string, chatIds: readonly string[]): boolean {
    return this.turns.hasMessageInFlight(sessionId, chatIds);
  }

  private removeDeletedStory(id: string, statusId: string, actor?: { participant?: string }): void {
    this.statusProjector.removeDeletedStory(id, statusId, actor);
  }

  private settleOnRetire(
    id: string,
    event: 'message.received' | 'message.sent',
    message: InboundMessageData,
    entry: InFlightEntry,
    outcome: InsertOutcome,
    prepared: PreparedWebhookDelivery[] | undefined,
    identity: EngineIdentity,
  ): Promise<void> {
    return this.persistOutbox.settleOnRetire(id, event, message, entry, outcome, prepared, identity);
  }

  /** Merge reactions into the row's metadata, withdrawing a sender's on ''. Must run on the mutation chain. */
  private async storeReactions(
    sessionId: string,
    waMessageId: string,
    changes: Record<string, string>,
    judge: MutationSource,
    own?: OwnRow,
  ): Promise<void> {
    if (own) {
      await this.mutationProjector.writeJudgedReactions(sessionId, waMessageId, changes, judge, ownRowVerdict(own));
    } else {
      await this.mutationProjector.writeReactions(sessionId, waMessageId, changes, judge);
    }
  }

  /** Clear a revoked message's stored row, on the message's mutation chain. */
  recordRevoke(sessionId: string, waMessageId: string, source?: MutationSource, announced?: boolean): Promise<void> {
    return this.ackRevoke.recordRevoke(sessionId, waMessageId, source, announced);
  }

  /** Engine callback body, lifted out of initializeEngine so the wiring table stays readable. */
  handleOwnSendEcho(id: string, engine: IWhatsAppEngine, message: IncomingMessage, ticket?: InboundTicket): void {
    const turn = this.turns.resolveTurn(ticket);
    try {
      this.persistOutbox.receiveOwnSendEcho(id, engine, message, turn);
    } finally {
      turn?.drop();
    }
  }

  /** Engine callback body, lifted out of initializeEngine so the wiring table stays readable. */
  handleMessageAck(
    id: string,
    engine: IWhatsAppEngine,
    messageId: string,
    status: DeliveryStatus,
    chatId?: string,
    earlierChatId?: string,
  ): void {
    this.ackRevoke.handleMessageAck(id, engine, messageId, status, chatId, earlierChatId);
  }

  /** Engine callback body for one recipient's receipt (Baileys group and status messages). */
  handleMessageReceipt(id: string, engine: IWhatsAppEngine, event: MessageReceiptEvent): void {
    this.ackRevoke.handleMessageReceipt(id, engine, event);
  }

  /** Engine callback body, lifted out of initializeEngine so the wiring table stays readable. */
  handleMessageRevoked(
    id: string,
    engine: IWhatsAppEngine,
    message: RevokedMessage,
    actor?: { fromMe: boolean; participant?: string; admin?: boolean },
  ): void {
    this.ackRevoke.handleMessageRevoked(id, engine, message, actor);
  }

  /** History backfill persist, extracted to message-history-projector.ts (stateless function). */
  async persistHistoryMessages(
    id: string,
    engine: IWhatsAppEngine,
    messages: IncomingMessage[],
    canKeep?: () => boolean,
  ): Promise<IncomingMessage[]> {
    const isOwnedLive = (): boolean => this.engines.isLive(id, engine) && nodeOwnsSession(this.ownership, id);
    if (!isOwnedLive()) return [];
    try {
      return await this.storeHistory(id, messages, isOwnedLive);
    } catch (error) {
      // Kept rather than lost: no later sync sends these messages again.
      if (!isDatabaseUnavailable(error)) throw error;
      if (!(canKeep ? canKeep() : isOwnedLive())) return [];
      this.recoveryPark.keepHistory(id, messages, error);
      return [];
    }
  }

  /**
   * Store one message of the chat history whose file was asked for, as a history sync stores it: nothing is announced.
   * What keeps the row from being written is thrown, where a sync keeps the message to store it later, as a request can
   * be made again.
   */
  async storeOnRequest(id: string, engine: IWhatsAppEngine, message: IncomingMessage): Promise<void> {
    const isOwnedLive = (): boolean => this.engines.isLive(id, engine) && nodeOwnsSession(this.ownership, id);
    if (await this.messageRepository.existsBy({ sessionId: id, waMessageId: message.id })) return;
    // The end of a session drops what is noted for it, so nothing is noted after it.
    if (!isOwnedLive()) throw new EngineNotReadyError();
    // By its key: should this write fail, the row another writer stores later is not taken for this one.
    const rowId = randomUUID();
    const noted = this.storedOnRequest.get(id) ?? new Map<string, string>();
    this.storedOnRequest.set(id, noted.set(message.id, rowId));
    if (noted.size > MESSAGE_IDS_KEPT_PER_SESSION) noted.delete(noted.keys().next().value!);
    try {
      await this.storeHistory(id, [message], isOwnedLive, rowId);
    } catch (error) {
      if (!(error instanceof HeldWriteError)) throw error;
      throw new ServiceUnavailableException(
        `Message ${message.id} was not stored: a restore of the database is running. Retry once it has ended.`,
      );
    }
    // An engine retired meanwhile can have left no row.
    if (!isOwnedLive()) throw new EngineNotReadyError();
  }

  /** The row a request wrote for this message holds what its API send stored: no delivery is written onto it any more. */
  releaseRequestedRow(id: string, waMessageId: string): void {
    this.storedOnRequest.get(id)?.delete(waMessageId);
  }

  private storeHistory(
    id: string,
    messages: IncomingMessage[],
    isLive: () => boolean,
    rowId?: string,
  ): Promise<IncomingMessage[]> {
    return persistHistoryMessages(
      this.messageRepository,
      this.configService,
      id,
      messages,
      this.logger,
      isLive,
      row => {
        if (!isLive()) return;
        void this.hookManager
          .execute('message:persisted', { sessionId: id, message: row }, { sessionId: id, source: 'SessionService' })
          .catch(() => undefined);
      },
      this.lidMappingStore ? jid => this.lidMappingStore!.findPhoneForLid(jid) : undefined,
      rowId,
    );
  }

  /** Reaction apply, queued on the per-message mutation chain (see MessageMutationProjector). */
  applyReactionQueued(id: string, event: ReactionEvent, stillLive?: () => boolean, canKeep?: () => boolean): void {
    const isLive = (): boolean => (stillLive ? stillLive() : true) && nodeOwnsSession(this.ownership, id);
    if (!isLive()) return;
    void this.turns.changeInFlight(
      id,
      event.messageId,
      { kind: 'reaction', chatId: event.chatId },
      (needsRow, entry) => {
        if (!isLive()) return;
        if (entry && !needsRow) (entry.reactions ??= {})[event.senderId] = event.reaction ?? '';
        this.mutationProjector.applyReactionQueued(id, event, needsRow, isLive, canKeep);
      },
    );
  }

  /** Edit apply, queued on the per-message mutation chain. */
  applyMessageEditQueued(id: string, message: EditedMessage, stillLive?: () => boolean, canKeep?: () => boolean): void {
    const isLive = (): boolean => (stillLive ? stillLive() : true) && nodeOwnsSession(this.ownership, id);
    if (!isLive()) return;
    const source = { kind: 'edit', chatId: message.chatId, fromMe: message.fromMe, author: message.author } as const;
    void this.turns.changeInFlight(id, message.messageId, source, (needsRow, entry) => {
      if (!isLive()) return;
      // Deleted before its row was written, for everyone or through a REST delete for this account only: the row will
      // be stored cleared, so the edit is neither held nor announced. Once the row exists, applyMessageEdit refuses a
      // revoked one itself.
      if (entry && !needsRow && entry.revoked) return;
      if (entry && !needsRow) holdEdit(entry, message.body);
      this.mutationProjector.applyMessageEditQueued(id, message, needsRow, isLive, canKeep);
    });
  }

  /** Queue a message-scoped mutation. A failed operation is isolated so later events still run. */
  enqueueMessageMutation(id: string, messageId: string, work: () => Promise<void>): void {
    this.mutationProjector.enqueueMessageMutation(id, messageId, work);
  }

  /** Whether a message the engine found is another one than the row under its id is of, as a repeat is judged. */
  async isAnotherMessage(id: string, message: IncomingMessage, callerChatId: string): Promise<boolean> {
    const source = { ...claimOf(message), callerChatId };
    const verdict = await this.mutationProjector.storedRowVerdict(id, message.id, source);
    if (verdict.unread) throw unreadRowError(verdict);
    return verdict.reason !== null;
  }

  /** Run `work` in the message's turn: an edit, a reaction or a deletion that comes meanwhile waits for its end. */
  inMessageTurn<T>(id: string, messageId: string, work: () => Promise<T>): Promise<T> {
    return this.mutationProjector.inMessageTurn(id, messageId, work);
  }

  /** Stored-row update for a REST outbound edit, on the same mutation chain (see MessageMutationProjector). */
  recordOutboundMessageEdit(
    sessionId: string,
    messageId: string,
    body: string,
    source?: MutationSource,
  ): Promise<void> {
    let stored: Promise<void> | undefined;
    const pending = this.turns.changeInFlight(sessionId, messageId, source, (needsRow, entry) => {
      if (entry && !needsRow) {
        holdEdit(entry, body);
        entry.edited = true;
      }
      stored = this.mutationProjector.recordOutboundMessageEdit(sessionId, messageId, body, source);
    });
    return Promise.resolve(pending).then(() => stored);
  }
}
