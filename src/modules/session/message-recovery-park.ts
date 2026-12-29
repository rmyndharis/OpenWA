import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { Message, MessageStatus } from '../message/entities/message.entity';
import { Session } from './entities/session.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { captureSessionWrites } from '../../common/utils/session-write-scope';
import { SessionOwnershipService, nodeOwnsOrUncontested, nodeOwnsSession } from './session-ownership.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { ChatMediaArchiveService } from '../chat-media/chat-media-archive.service';
import { BaileysMessageStoreService } from '../../engine/adapters/baileys-message-store.service';
import { ChatStateStoreService, type KeptChatStateWrite } from '../../engine/adapters/baileys-chat-state-store.service';
import { WebhookService } from '../webhook/webhook.service';
import { HookManager } from '../../core/hooks';
import { LoggerService } from '../../common/services/logger.service';
import { isUniqueViolation } from '../../common/utils/db-errors';
import { ackStatusTransitionFrom } from '../message/message-status.util';
import { handsBackInbound } from '../../engine/interfaces/inbound-redelivery';
import { messageIdWithoutChat, userPart } from '../../engine/identity/wa-id';
import { IncomingMessage, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import {
  ParkedChange,
  journalChange,
  restoredChange,
  slotNames,
  type AckSlot,
  type ChangeSlots,
  type EditSlot,
  type OwnRow,
  type ParkedChangeSteps,
  type RevokeSlot,
} from './message-change-park';
import { RecoveryQueue, receivedRowKey, sendRerunKey, type RecoveryLoss } from '../../common/utils/recovery-queue';
import {
  KeptInbound,
  ReceivedRow,
  journalKeptInbound,
  journalReceivedRow,
  keptInboundKey,
  restoredKeptInbound,
  restoredReceivedRow,
  KeptHistory,
  journalKeptHistory,
  restoredKeptHistory,
  type KeptHistorySteps,
  type KeptInboundKind,
  type KeptInboundSteps,
  type ReceivedRowSteps,
} from './received-row';
import {
  mutationTargetsForeignRow,
  mutationTargetsForeignRowPersisted,
  type MutationSource,
} from './message-mutation-guard';
import { revokeSourceFor } from './message-row-judgement';
import type { StoredRowVerdict } from './message-mutation-projector';
import { StatusInboundProjector } from './status-inbound-projector';
import {
  FORGOTTEN_AT_UNLINK,
  KEPT_INBOUND_LOSS,
  PARKED_CHANGES_SHUTDOWN_PASS_MS,
  PARKED_VARIANTS_MAX,
  persistedRow,
  refOfSource,
  unlinkedAt,
  type ForwardEcho,
  type InsertOutcome,
} from './message-projector-types';

/** Whether a record holds a received status, or its poster's delete of it: the session's own, not the engine's. */
const isStory = (kept: KeptInbound): boolean => kept.kind === 'story' || kept.kind === 'story-removal';

/**
 * What the changes kept of a message are found by, whichever of its ids they name: a whatsapp-web.js id names the chat,
 * which moves from the phone number to the lid. The copies of a list message share it, one in the chat of each
 * recipient.
 */
const messageKey = (sessionId: string, waMessageId: string): string =>
  `${sessionId}:${messageIdWithoutChat(waMessageId)}`;

/** Late-bound collaborator operations invoked by recovery passes and parked-change replay. */
export interface RecoveryParkRuntime {
  applyRevoke(sessionId: string, waMessageId: string, slot: RevokeSlot, announce: boolean): Promise<void>;
  revokeCopies(sessionId: string, waMessageId: string, slot: RevokeSlot, verdict?: StoredRowVerdict): Promise<void>;
  advanceKeptAcks(sessionId: string, waMessageId: string, slot: AckSlot): Promise<void>;
  writeEdit(sessionId: string, waMessageId: string, slot: EditSlot, announce: boolean): Promise<unknown>;
  changeCopies(sessionId: string, waMessageId: string, body: string, source: MutationSource): Promise<void>;
  storeReactions(
    sessionId: string,
    waMessageId: string,
    changes: Record<string, string>,
    judge: MutationSource,
    own?: OwnRow,
  ): Promise<void>;
  replaceForwardPlaceholderOnce(sessionId: string, echo: ForwardEcho, source: MutationSource): Promise<void>;
  takeOverRequestedRow(
    sessionId: string,
    delivered: Message,
    claim: MutationSource,
  ): Promise<InsertOutcome | undefined>;
  storeHistory(sessionId: string, messages: IncomingMessage[], isLive: () => boolean): Promise<IncomingMessage[]>;
  enqueueMessageMutation(sessionId: string, waMessageId: string, work: () => Promise<void>): void;
  getChatMediaArchive(): ChatMediaArchiveService | undefined;
}

/**
 * Owns recovery queue codecs and parked records for database-refused message rows, inbound copies,
 * history batches, and message changes (revokes, edits, reactions, acks).
 */
export class MessageRecoveryPark {
  // The records kept for each message (see messageKey), oldest first: more than one when the claims of its kept changes
  // disagree or name it by another id.
  private readonly parkedFor = new Map<string, ParkedChange[]>();
  // The changes of each message being parked now: they hold its deliveries as kept ones do until their records are final.
  private readonly parking = new Map<string, ChangeSlots[]>();
  // Serializes keepChange and settleParked per message, whichever of its ids they name, so concurrent callers (such as
  // off-chain acks and on-chain revokes) cannot interleave across claimsAgree awaits and mix slots into one
  // ParkedChange.
  private readonly parkChains = new Map<string, Promise<void>>();
  private parkSeq = 0;
  private lastPass = false;

  // How many kept history batches hold each message, by session and message id: a change of one waits for its row.
  private readonly historyRows = new Map<string, number>();
  private readonly forgottenHistoryRecords = new WeakSet<KeptHistory>();
  private historySeq = 0;

  private readonly parkSteps: ParkedChangeSteps = {
    // On the message's chain too: a newer change must not come between the read of a delivery and its write.
    outbox: change => this.onChain(change.sessionId, change.waMessageId, () => this.parkedOutboxSteps(change)),
    pending: change =>
      this.rowPending(change.sessionId, change.waMessageId) ||
      (change.deferred === true &&
        !nodeOwnsSession(this.ownership, change.sessionId) &&
        Boolean(this.ownership?.mayHoldUnderPreviousId?.(change.sessionId))),
    apply: change =>
      this.onChain(change.sessionId, change.waMessageId, async () => {
        // Right after a restart (especially with AUTO_START_SESSIONS=false) or after a voluntary
        // stop/forceKill that released the claim, this process has not claimed the session in memory.
        // Unless this node involuntarily lost its lease to another node, judge ownership against
        // whether another node currently holds a live lease; a failed DB check throws so the queue
        // keeps waiting instead of dropping the record.
        const owned = nodeOwnsSession(this.ownership, change.sessionId)
          ? true
          : await nodeOwnsOrUncontested(this.ownership, change.sessionId);
        const later = !owned && change.restored && Boolean(this.ownership?.mayHoldUnderPreviousId?.(change.sessionId));
        if (later) change.deferred = true;
        else delete change.deferred;
        return this.runSlots(change.sessionId, change.waMessageId, change.slots, {
          // One the journal restored announces its row whether or not the engine runs yet: the one it came from is
          // gone, and the plugins it reaches are back before it is tried.
          announce:
            change.restored || (change.engine !== undefined && this.engines.isLive(change.sessionId, change.engine)),
          owned,
          later,
        });
      }).finally(() => this.holdCopies(change.sessionId, change.waMessageId)),
    released: (change, reason) => this.releaseParked(change, reason),
  };

  private readonly rowSteps: ReceivedRowSteps = {
    store: row => this.storeReceivedRow(row),
    released: (row, reason) => {
      if (!reason) return;
      this.logger.error(
        'A received message the database refused could not be kept any longer and is not stored',
        undefined,
        {
          sessionId: row.sessionId,
          messageId: row.row.waMessageId as string | undefined,
          reason,
          action: 'message_row_lost',
        },
      );
    },
  };

  private readonly inboundSteps: KeptInboundSteps = {
    redeliver: async kept => {
      // The stores are shared services: an unlinked account is cleared whether or not an engine runs here, and a chat's
      // flags replayed, behind an older write of the same chat.
      if (kept.kind === 'wipe') return this.clearUnlinked(kept);
      if (kept.kind === 'chat-state') {
        if (this.keptBefore(kept)) return false;
        await this.chatStateStore?.replayWrite(JSON.parse(kept.raw) as KeptChatStateWrite);
        return true;
      }
      // A status is the session's own: stored or removed whatever engine runs, behind an older record of the same story.
      if (isStory(kept)) return this.keptBefore(kept) ? false : this.statusProjector.applyKeptStory(kept);
      // A row's own: replaced on the message's chain, as a live echo replaces it, whatever engine runs.
      if (kept.kind === 'forward') {
        const { echo, source } = JSON.parse(kept.raw) as { echo: ForwardEcho; source: MutationSource };
        await new Promise<void>((resolve, reject) =>
          this.runtime.enqueueMessageMutation(kept.sessionId, echo.waMessageId, () =>
            this.runtime.replaceForwardPlaceholderOnce(kept.sessionId, echo, source).then(resolve, reject),
          ),
        );
        return true;
      }
      const engine = this.engines.get(kept.sessionId);
      // Kept until the session's engine runs here again (after a restart, or a reconnect), and behind its message or an
      // older change of it still kept (one that failed for a reason of its own), so they land in the order they came in.
      if (!engine || !handsBackInbound(engine) || this.waitsForItsMessage(kept)) return false;
      if (kept.kind === 'message') {
        const now = userPart(engine.getPhoneNumber?.() ?? '');
        // Kept for the account that received it: held while the session runs another number, until its age bound.
        if (kept.account && now && now !== kept.account) return false;
        return engine.redeliverInbound(kept.raw);
      }
      // A change of a copy comes after the copy and the older changes kept of it (waitsForItsMessage), so a delete wins
      // over an edit in either order: an edit finds nothing to set in a blank copy.
      if (kept.kind !== 'copy') return engine.restoreStoredChange(kept.raw);
      // A copy waits for its row and the changes kept of its message, and is written blank when the row says revoked:
      // a revoke that landed while it was kept found no copy to clear, and its mark did not outlive a restart.
      const { sessionId, messageId } = kept;
      if (this.rowPending(sessionId, messageId) || this.changePending(sessionId, messageId)) return false;
      const revoked = await this.messageRepository.exists({
        where: { sessionId, waMessageId: messageId, type: 'revoked' },
      });
      return engine.restoreStoredCopy(kept.raw, revoked, kept.since);
    },
    released: (kept, reason) => {
      if (!reason) return;
      const [message, action] = KEPT_INBOUND_LOSS[kept.kind];
      this.logger.error(message, undefined, {
        sessionId: kept.sessionId,
        messageId: kept.kind === 'message' ? kept.messageId : kept.targetId,
        reason,
        action,
      });
    },
  };

  private readonly historySteps: KeptHistorySteps = {
    store: async kept => {
      // Stored as the sync stores it: insert-or-ignore, so a row written meanwhile stands. Nothing goes back to the
      // engine: the chat previews the sync clears are its own, and the next message of the chat refreshes them.
      const HISTORY_CHUNK = 400;
      const sessionRepo = this.sessionRepository;
      const isLive = (): boolean =>
        !this.forgottenHistoryRecords.has(kept) && this.recovery.get('history', kept.key) === kept;
      if (kept.messages.length === 0) return true;
      if (!isLive()) return false;
      for (let i = 0; i < kept.messages.length; i += HISTORY_CHUNK) {
        if (!isLive()) return false;
        if (
          typeof sessionRepo?.exists === 'function' &&
          !(await sessionRepo.exists({ where: { id: kept.sessionId } }))
        ) {
          return true;
        }
        if (!isLive()) return false;
        await this.runtime.storeHistory(kept.sessionId, kept.messages.slice(i, i + HISTORY_CHUNK), isLive);
      }
      return isLive();
    },
    released: (kept, reason) => {
      this.forgottenHistoryRecords.add(kept);
      for (const message of kept.messages) {
        const key = `${kept.sessionId}:${message.id}`;
        const held = (this.historyRows.get(key) ?? 1) - 1;
        if (held > 0) this.historyRows.set(key, held);
        else this.historyRows.delete(key);
      }
      if (!reason) return;
      this.logger.error(
        'History messages the database refused could not be kept any longer and are not stored',
        undefined,
        {
          sessionId: kept.sessionId,
          count: kept.messages.length,
          reason,
          action: 'history_messages_lost',
        },
      );
    },
  };

  constructor(
    readonly recovery: RecoveryQueue,
    private readonly messageRepository: Repository<Message>,
    private readonly engines: EngineRegistry,
    private readonly webhookService: WebhookService,
    private readonly hookManager: HookManager,
    private readonly logger: LoggerService,
    private readonly statusProjector: StatusInboundProjector,
    private readonly configService: ConfigService | undefined,
    private readonly lidMappingStore: LidMappingStoreService | undefined,
    private readonly ownership: SessionOwnershipService | undefined,
    private readonly baileysMessageStore: BaileysMessageStoreService | undefined,
    private readonly chatStateStore: ChatStateStoreService | undefined,
    private readonly runtime: RecoveryParkRuntime,
    private readonly sessionRepositoryArg?: Repository<Session>,
  ) {}

  private get sessionRepository(): Repository<Session> | undefined {
    if (this.sessionRepositoryArg) return this.sessionRepositoryArg;
    const manager = this.messageRepository.manager;
    if (!manager || typeof manager.getRepository !== 'function') return undefined;
    try {
      return manager.getRepository(Session);
    } catch {
      return undefined;
    }
  }

  /** Register recovery journal codecs and chat-state refused-write listeners after all collaborators exist. */
  registerCodecs(): void {
    // A chat's pin, mute, archive or deletion mark the database refused is kept here and replayed once it answers.
    this.chatStateStore?.onRefusedWrite(write => {
      const key = keptInboundKey(write.sessionId, write.chatId, 'chat-state', String(write.at));
      this.keepInbound(key, write.sessionId, write.chatId, JSON.stringify(write), 'chat-state', write.chatId);
    });
    this.chatStateStore?.askHeldElsewhere(
      async id => !!this.ownership && (this.ownership.hasLostLease(id) || (await this.ownership.isHeldByOtherNode(id))),
    );
    // A received row the database refused comes back before anything is tried, and holds the changes of its message;
    // so does a message the engine could not read for a stored message it could not read, to be handed back to it.
    this.recovery.register('receive', {
      encode: record =>
        record instanceof ReceivedRow
          ? journalReceivedRow(record)
          : record instanceof KeptInbound
            ? journalKeptInbound(record)
            : undefined,
      decode: (key, value) => {
        const inbound = restoredKeptInbound(value);
        if (inbound) {
          const { sessionId, messageId, raw, kind, targetId, since, account, keptAtTeardown } = inbound;
          // Before any read of the stores: what the last process hid of an unlinked account stays hidden here.
          if (kind === 'wipe') this.hideUnlinked(sessionId, raw);
          const record = new KeptInbound(key, sessionId, messageId, raw, kind, targetId, since, this.inboundSteps);
          record.restored = true;
          if (account) record.account = account;
          if (keptAtTeardown) record.keptAtTeardown = true;
          return record;
        }
        const restored = restoredReceivedRow(value);
        return restored
          ? new ReceivedRow(key, restored.sessionId, restored.row, restored.direction, restored.since, this.rowSteps)
          : undefined;
      },
    });
    // History batches the database refused come back too, each holding the changes of its messages.
    this.recovery.register('history', {
      encode: record => (record instanceof KeptHistory ? journalKeptHistory(record) : undefined),
      decode: (key, value) => {
        const restored = restoredKeptHistory(value);
        if (!restored) return undefined;
        for (const message of restored.messages) {
          const id = `${restored.sessionId}:${message.id}`;
          this.historyRows.set(id, (this.historyRows.get(id) ?? 0) + 1);
        }
        return new KeptHistory(key, restored.sessionId, restored.messages, restored.since, this.historySteps);
      },
    });
    // What the last process kept of these changes comes back before anything is tried, its deliveries held again.
    this.recovery.register('change', {
      encode: record => journalChange(record as ParkedChange),
      decode: (key, value) => this.restoreChange(key, value),
    });
  }

  /**
   * Whether the row of a message is kept to be written (a send's SENT write, a received row, a history batch holding it),
   * so a change waits for it.
   */
  rowPending(sessionId: string, waMessageId: string): boolean {
    return (
      this.recovery.get('send', sendRerunKey(sessionId, waMessageId)) !== undefined ||
      this.recovery.get('receive', receivedRowKey(sessionId, waMessageId)) !== undefined ||
      this.historyRows.has(`${sessionId}:${waMessageId}`)
    );
  }

  /** Whether a change of a message is kept to be written, under a record of its own. */
  changePending(sessionId: string, waMessageId: string): boolean {
    const key = messageKey(sessionId, waMessageId);
    return Boolean(this.parkedFor.get(key)?.length) || this.parking.has(key);
  }

  /**
   * Keep a message the engine could not read because a stored message it needs could not be read (the database
   * failing), or a message cut short by a teardown, to hand it back to the engine once ready (see KeptInbound).
   */
  keepUnreadInbound(
    sessionId: string,
    kept: { messageId: string; raw: string; targetId?: string; account?: string; teardown?: true },
  ): void {
    const { messageId, raw, targetId, account } = kept;
    // Kept behind a message a teardown cut short, a change lasts as long: a delete given up before it is no delete.
    const teardown = kept.teardown ?? (targetId ? this.keptMessage(sessionId, targetId)?.keptAtTeardown : undefined);
    const key = keptInboundKey(sessionId, messageId, 'message');
    this.keepInbound(key, sessionId, messageId, raw, 'message', targetId, account, teardown);
  }

  /** Keep a batch of history messages the database refused, to store it once it answers (see KeptHistory). */
  keepHistory(sessionId: string, messages: IncomingMessage[], error: unknown): void {
    this.logger.warn('Keeping history messages the database refused, to store them once it answers', {
      sessionId,
      count: messages.length,
      error: error instanceof Error ? error.message : 'the database could not answer',
      action: 'history_messages_kept',
    });
    for (const message of messages) {
      const id = `${sessionId}:${message.id}`;
      this.historyRows.set(id, (this.historyRows.get(id) ?? 0) + 1);
    }
    const key = `${sessionId}:history:${Date.now()}:${this.historySeq++}`;
    this.recovery.park(key, new KeptHistory(key, sessionId, messages, Date.now(), this.historySteps));
  }

  /** Keep the engine's copy of a message the database refused, to write it once it answers (see KeptInbound). */
  keepStoredCopy(sessionId: string, kept: { messageId: string; raw: string }): void {
    const key = keptInboundKey(sessionId, kept.messageId, 'copy');
    this.keepInbound(key, sessionId, kept.messageId, kept.raw, 'copy', kept.messageId);
  }

  /**
   * Replace the copy kept for `messageId` with the one `revise` makes of it, once the engine knows more of the message
   * than it did when the copy was kept (see keepStoredCopy). The copy goes on with its tries and keeps the time it was
   * kept. A copy that landed, or one an unlink dropped, is not kept again.
   */
  reviseStoredCopy(sessionId: string, messageId: string, revise: (raw: string) => string): void {
    const key = keptInboundKey(sessionId, messageId, 'copy');
    const kept = this.recovery.get('receive', key);
    if (!(kept instanceof KeptInbound)) return;
    const raw = revise(kept.raw);
    if (raw === kept.raw) return;
    this.recovery.replace(
      key,
      new KeptInbound(key, sessionId, kept.messageId, raw, 'copy', kept.targetId, kept.since, this.inboundSteps),
    );
  }

  /** Keep the clear of what an unlinked account left in the engine's stores, refused by the database (see KeptInbound). */
  keepStoredWipe(sessionId: string, kept: { raw: string }): void {
    this.hideUnlinked(sessionId, kept.raw);
    this.keepInbound(keptInboundKey(sessionId, '', 'wipe'), sessionId, '', kept.raw, 'wipe', undefined);
  }

  /** Hide what an unlinked account wrote up to its unlink in the stores, until its kept clear lands. */
  private hideUnlinked(sessionId: string, raw: string): void {
    const before = unlinkedAt(raw);
    if (!before) return;
    this.baileysMessageStore?.hideUpTo(sessionId, before);
    this.chatStateStore?.hideUpTo(sessionId, before);
  }

  /** The kept clear of an unlinked account, run against the stores up to its unlink; throws while the database fails. */
  private async clearUnlinked(kept: KeptInbound): Promise<boolean> {
    const before = unlinkedAt(kept.raw);
    if (!before) throw new Error('The kept clear of an unlinked account names no time');
    try {
      await this.baileysMessageStore?.clearSession(kept.sessionId, before);
      await this.chatStateStore?.clearSession(kept.sessionId, before);
    } catch (error) {
      this.logger.warn('Failed to clear the stored messages and chat states of an unlinked account', {
        sessionId: kept.sessionId,
        error: error instanceof Error ? error.message : String(error),
        action: 'baileys_clear_retry_failed',
      });
      throw error;
    }
    return true;
  }

  /** Keep an edit or delete of the engine's copy of a message the database refused, to apply it once it answers. */
  keepStoredChange(
    sessionId: string,
    kept: { messageId: string; changeId: string; raw: string; kind: 'blank' | 'text' | 'remove' | 'server-id' },
  ): void {
    const { kind } = kept;
    const key = keptInboundKey(sessionId, kept.messageId, kind, kept.changeId);
    this.keepInbound(key, sessionId, kept.changeId, kept.raw, kind, kept.messageId);
  }

  keepInbound(
    key: string,
    sessionId: string,
    messageId: string,
    raw: string,
    kind: KeptInboundKind,
    targetId: string | undefined,
    account?: string,
    keptAtTeardown?: boolean,
  ): void {
    const record = new KeptInbound(key, sessionId, messageId, raw, kind, targetId, Date.now(), this.inboundSteps);
    if (account) record.account = account;
    if (keptAtTeardown) record.keptAtTeardown = true;
    this.recovery.park(key, record);
  }

  /**
   * Drop what is kept to hand back to the engine of an account the session unlinked (see keepUnreadInbound,
   * keepStoredCopy): its store was cleared, and the next account to link the session must get none of it.
   */
  forgetKeptInbound(sessionId: string): void {
    // The history of that account goes with it.
    for (const record of [...this.recovery.records('history')]) {
      if (record.sessionId === sessionId) this.recovery.settle('history', (record as KeptHistory).key);
    }
    for (const record of [...this.recovery.records('receive')]) {
      // A pending clear of an account unlinked before stays: it is what keeps that account from the next one. So do the
      // session's statuses, which are not the engine's.
      if (record instanceof KeptInbound && record.sessionId === sessionId && FORGOTTEN_AT_UNLINK.has(record.kind)) {
        this.recovery.settle('receive', record.key);
      }
    }
  }

  /** Whether the engine's copy of `messageId` is kept to be written (see keepStoredCopy). */
  isStoredCopyKept(sessionId: string, messageId: string): boolean {
    return this.recovery.get('receive', keptInboundKey(sessionId, messageId, 'copy')) !== undefined;
  }

  /** Whether a message that changes `targetId` is kept to be handed back (see keepUnreadInbound). */
  isChangeKept(sessionId: string, targetId: string): boolean {
    for (const record of this.recovery.records('receive')) {
      if (record instanceof KeptInbound && record.sessionId === sessionId && record.targetId === targetId) return true;
    }
    return false;
  }

  /** Whether message `messageId` itself is kept to be handed back, not only a change of it (see keepUnreadInbound). */
  isMessageKept(sessionId: string, messageId: string): boolean {
    return this.keptMessage(sessionId, messageId) !== undefined;
  }

  /**
   * Whether a change of the same message as `kept` was kept before it, and is still kept. A status and the engine's copy
   * of it carry one id, but wait for nothing of each other: the copy waits for the engine, the status for the database.
   */
  private keptBefore(kept: KeptInbound): boolean {
    if (!kept.targetId) return false;
    const story = isStory(kept);
    for (const record of this.recovery.records('receive')) {
      if (record === kept) return false;
      if (
        record instanceof KeptInbound &&
        record.sessionId === kept.sessionId &&
        record.targetId === kept.targetId &&
        isStory(record) === story
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether what is kept for the engine waits for another record of its message: the engine's copy goes first, then the
   * message itself, then its changes in the order they were kept. A change is no older for being kept before its message,
   * as when an edit overtook it: read before it, the edit would find nothing to change.
   */
  private waitsForItsMessage(kept: KeptInbound): boolean {
    if (!kept.targetId) return false;
    const first =
      this.recovery.get('receive', keptInboundKey(kept.sessionId, kept.targetId, 'copy')) ??
      this.keptMessage(kept.sessionId, kept.targetId);
    return first ? first !== kept : this.keptBefore(kept);
  }

  /** The record of message `messageId` itself, if it is kept: a change goes by an id its sender picks, that one too. */
  private keptMessage(sessionId: string, messageId: string): KeptInbound | undefined {
    const record = this.recovery.get('receive', keptInboundKey(sessionId, messageId, 'message'));
    return record instanceof KeptInbound && (record.targetId ?? messageId) === messageId ? record : undefined;
  }

  /** Keep a message's row the database refused, to store it once it answers (see ReceivedRow). */
  keepReceivedRow(sessionId: string, row: Message, direction: 'incoming' | 'outgoing', error: unknown): void {
    const data = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined));
    const key = receivedRowKey(sessionId, row.waMessageId ?? row.id);
    this.logger.warn('Keeping a received message the database refused, to store it once it answers', {
      sessionId,
      messageId: row.waMessageId,
      error: error instanceof Error ? error.message : String(error),
      action: 'message_row_kept',
    });
    this.recovery.park(key, new ReceivedRow(key, sessionId, data, direction, Date.now(), this.rowSteps));
  }

  /**
   * One more try of a kept received row: inserted under the same dedup oracle as a live insert, so a row another
   * writer stored meanwhile (a re-delivery, a commit that landed before its error) ends it with nothing written, unless
   * a request for the file of the message wrote that row, which takes this one's content. `message:persisted` runs once
   * for the row that lands. Throws while the database refuses it.
   */
  private async storeReceivedRow(record: ReceivedRow): Promise<boolean> {
    const { sessionId, direction } = record;
    const sessionRepo = this.sessionRepository;
    // Stamped when it arrived, as a live insert is, not when the database answers: the message list orders by it.
    const row = { ...record.row, createdAt: new Date(record.since) };
    const connection = this.messageRepository.manager?.connection;
    const writes = captureSessionWrites(connection ?? this.messageRepository, sessionId);
    let stored: Message;
    try {
      const result = await writes
        .write(async () => {
          if (typeof sessionRepo?.exists === 'function' && !(await sessionRepo.exists({ where: { id: sessionId } }))) {
            return null;
          }
          return this.messageRepository.insert(row);
        })
        .finally(() => writes.close());
      if (!result) return true;
      stored = Object.assign(
        this.messageRepository.create(row as Partial<Message>),
        result.identifiers[0] ?? {},
        result.generatedMaps?.[0] ?? {},
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      stored = this.messageRepository.create(row as Partial<Message>);
      const claim: MutationSource = { ...revokeSourceFor(stored.engineRef ?? stored), kind: 'edit' };
      const outcome = await this.runtime.takeOverRequestedRow(sessionId, stored, claim);
      if (outcome?.landed === 'failed') throw outcome.error;
      if (outcome?.landed !== 'yes') return true;
    }
    const handOver = (message: Message): void =>
      void this.hookManager
        .execute(
          'message:persisted',
          { sessionId, message: persistedRow(message) },
          { sessionId, source: 'SessionService' },
        )
        .catch(() => undefined);
    // At shutdown the plugins may not wait for another read, and the engines that change a row are gone.
    if (this.lastPass) handOver(stored);
    else {
      // As the row stands, and in the message's turn: a change that reached it since the insert has been handed over
      // already, and one that comes during the read is handed over after it. Not waited for: a request for the file of
      // the message can hold the turn.
      this.runtime.enqueueMessageMutation(sessionId, stored.waMessageId ?? stored.id, async () => {
        const current = await this.messageRepository.findOneBy({ id: stored.id }).catch(() => stored);
        // Gone when its session or its chat was removed since.
        if (current) handOver(current);
      });
    }
    if (direction === 'incoming' || this.configService?.get<boolean>('chatMedia.archiveOutbound', false) === true) {
      void this.runtime
        .getChatMediaArchive()
        ?.archive(stored)
        .catch(() => undefined);
    }
    return true;
  }

  /**
   * At shutdown, once the engines are gone: one bounded pass over the session rows, changes and chat removals the
   * database refused. What is left stays in the journal for the next start, and the loss of what it does not hold is
   * logged (`message_change_lost` for a change).
   */
  settleParkedChanges(budgetMs = PARKED_CHANGES_SHUTDOWN_PASS_MS): Promise<void> {
    this.lastPass = true;
    // The kept webhook dispatches get their own pass, in the delivery service's shutdown drain. A chat removal tried
    // past this pass would count the database closing under it against itself.
    return this.recovery.drain(budgetMs, ['session', 'send', 'receive', 'history', 'change', 'purge', 'spelling']);
  }

  /** Run the kept changes now: a test's clock, and a request that finds the database back, do not wait for the timer. */
  retryParkedChanges(): Promise<void> {
    return this.recovery.flush();
  }

  /**
   * Keep changes of a message the database refused (see ParkedChange), merged into what is kept for it already, kind by
   * kind: with a kept one whose claim agrees (a newer edit or reaction of a sender replaces it, a revoke stays once kept,
   * though an engine revoke replaces a delete through the API, as it withdraws more), else beside the others, in a record
   * of its own if need be. Each is judged against the row when it is tried, so a change of another chat or sender
   * neither applies nor cancels a kept one. Past {@link PARKED_VARIANTS_MAX} of a kind, the oldest is lost.
   */
  async parkChange(
    sessionId: string,
    waMessageId: string,
    slots: ChangeSlots,
    error: unknown,
    engine = this.engines.get(sessionId),
  ): Promise<void> {
    if (!waMessageId || !slotNames(slots).length) return;
    const key = messageKey(sessionId, waMessageId);
    const parking = this.parking.get(key) ?? [];
    this.parking.set(key, parking);
    parking.push(slots);
    this.holdCopies(sessionId, waMessageId);
    try {
      await this.serializePark(sessionId, waMessageId, () =>
        this.keepChange(sessionId, waMessageId, slots, error, engine),
      );
    } finally {
      parking.splice(parking.indexOf(slots), 1);
      if (!parking.length) this.parking.delete(key);
      this.holdCopies(sessionId, waMessageId);
    }
  }

  /** Serialize park mutations for one message across async claim checks so revoke and content slots never mix. */
  private serializePark(sessionId: string, waMessageId: string, work: () => Promise<void>): Promise<void> {
    const chainKey = messageKey(sessionId, waMessageId);
    const prior = this.parkChains.get(chainKey) ?? Promise.resolve();
    const run = prior.catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    this.parkChains.set(chainKey, tail);
    void tail.finally(() => {
      if (this.parkChains.get(chainKey) === tail) {
        this.parkChains.delete(chainKey);
      }
    });
    return run;
  }

  /** Keep a change in the records of its message (see parkChange), which holds the message's deliveries meanwhile. */
  private async keepChange(
    sessionId: string,
    waMessageId: string,
    slots: ChangeSlots,
    error: unknown,
    engine: IWhatsAppEngine | undefined,
  ): Promise<void> {
    const key = messageKey(sessionId, waMessageId);
    const records = this.parkedFor.get(key) ?? [];
    // A change shares a record only with those of its own id: a message can have a row under each.
    const own = (): ParkedChange[] => records.filter(record => record.waMessageId === waMessageId);
    const touched = new Set<ParkedChange>();
    // A revoke never shares a record with content: the bounds may then give up the content, never the revoke.
    const content = (record: ParkedChange): boolean =>
      Boolean(record.slots.edit || record.slots.reactions?.size || record.slots.acks);
    /**
     * The record a change of a kind goes to: one whose kept change agrees with it, else one without that kind that a
     * revoke and content do not then share. A newly constructed record is returned unattached (`created: true`) and
     * pushed into `records` only after its slot is populated, so an empty ParkedChange is never exposed across awaits.
     */
    const recordFor = async (
      keptOf: (record: ParkedChange) => MutationSource | false | undefined,
      by: MutationSource | undefined,
      kind: string,
      sender?: string,
    ): Promise<{ record: ParkedChange; agrees: boolean; created: boolean }> => {
      for (const record of own()) {
        if (!records.includes(record)) continue;
        const kept = keptOf(record);
        if (kept !== false && (await this.claimsAgree(kept, by)) && records.includes(record)) {
          return { record, agrees: true, created: false };
        }
      }
      this.boundVariants(own(), keptOf, kind, sender);
      const free = own().find(
        record => keptOf(record) === false && (kind === 'revoke' ? !content(record) : !record.slots.revoke),
      );
      if (free) return { record: free, agrees: false, created: false };
      const record = new ParkedChange(
        sessionId,
        waMessageId,
        engine,
        Date.now(),
        this.parkSteps,
        `${sessionId}:${waMessageId}#${++this.parkSeq}`,
      );
      return { record, agrees: false, created: true };
    };
    if (slots.revoke) {
      const by = slots.revoke.judge ?? slots.revoke.source;
      // What it supersedes goes now, as for a revoke that lands: an edit or a reaction whose claim agrees with it.
      await this.supersedeKept(records, waMessageId, { revoke: slots.revoke });
      const { record, agrees, created } = await recordFor(
        r => (r.slots.revoke ? (r.slots.revoke.judge ?? r.slots.revoke.source) : false),
        by,
        'revoke',
      );
      const kept = record.slots.revoke;
      if (!agrees || !kept || (slots.revoke.announced && !kept.announced)) record.slots.revoke = slots.revoke;
      if (created) records.push(record);
      touched.add(record);
    }
    // A revoke kept whose claim agrees with an edit or a reaction wins over it: such a change is not kept beside it.
    const revoked = async (by: MutationSource | undefined): Promise<boolean> => {
      for (const record of own()) {
        if (!records.includes(record)) continue;
        const { revoke } = record.slots;
        if (revoke && (await this.claimsAgree(revoke.judge ?? revoke.source, by)) && records.includes(record)) {
          return true;
        }
      }
      return false;
    };
    if (slots.edit && !(await revoked(slots.edit.judge))) {
      const { record, created } = await recordFor(
        r => Boolean(r.slots.edit) && r.slots.edit!.judge,
        slots.edit.judge,
        'edit',
      );
      record.slots.edit = slots.edit;
      if (created) records.push(record);
      touched.add(record);
    }
    for (const [sender, reaction] of slots.reactions ?? []) {
      if (await revoked(reaction.judge)) continue;
      const { record, created } = await recordFor(
        r => r.slots.reactions?.has(sender) === true && r.slots.reactions.get(sender)!.judge,
        reaction.judge,
        'reactions',
        sender,
      );
      (record.slots.reactions ??= new Map()).set(sender, reaction);
      if (created) records.push(record);
      touched.add(record);
    }
    if (slots.acks?.acks.size) {
      const { record, created } = await recordFor(
        r => Boolean(r.slots.acks) && r.slots.acks!.judge,
        slots.acks.judge,
        'acks',
      );
      const acks = (record.slots.acks ??= { ...slots.acks, acks: new Map<string, MessageStatus>() }).acks;
      for (const [chat, status] of slots.acks.acks) {
        const parked = acks.get(chat);
        if (!parked || ackStatusTransitionFrom(status).includes(parked)) acks.set(chat, status);
      }
      if (created) records.push(record);
      touched.add(record);
    }
    this.logger.warn('Keeping changes the database refused, to write them once it answers', {
      sessionId,
      messageId: waMessageId,
      slots: slotNames(slots),
      error: error instanceof Error ? error.message : String(error),
      action: 'message_change_parked',
    });
    const parked: ParkedChange[] = [];
    for (const record of touched) {
      if (record.empty()) continue;
      if (!records.includes(record)) records.push(record);
      if (engine) record.engine = engine;
      record.measure();
      parked.push(record);
    }
    // A record let go while the claims were judged may have taken the list out of the map.
    if (records.length) this.parkedFor.set(key, records);
    else this.parkedFor.delete(key);
    for (const record of parked) this.recovery.park(record.key, record);
    // Tried after this one, an older change kept under the other id would win.
    await this.supersedeKept(records, waMessageId, slots, true);
  }

  /** A change the journal kept across a restart, back among the message's records and holding its deliveries. */
  private restoreChange(key: string, value: unknown): ParkedChange | undefined {
    const restored = restoredChange(value);
    if (!restored) return undefined;
    const { sessionId, waMessageId, since, slots } = restored;
    const record = new ParkedChange(sessionId, waMessageId, undefined, since, this.parkSteps, key);
    Object.assign(record.slots, slots);
    record.restored = true;
    record.measure();
    const message = messageKey(sessionId, waMessageId);
    this.parkedFor.set(message, [...(this.parkedFor.get(message) ?? []), record]);
    const seq = Number(key.slice(key.lastIndexOf('#') + 1));
    if (Number.isInteger(seq)) this.parkSeq = Math.max(this.parkSeq, seq);
    this.holdCopies(sessionId, waMessageId);
    return record;
  }

  private readonly resolveLid = (jid: string): Promise<string | null> =>
    this.lidMappingStore?.findPhoneForLid(jid) ?? Promise.resolve(null);

  /** Whether a change claimed by `by` agrees with one kept under `kept`: no claim, or one the rule does not prove foreign. */
  private async claimsAgree(kept: MutationSource | undefined, by: MutationSource | undefined): Promise<boolean> {
    if (!kept || !by) return true;
    return (await mutationTargetsForeignRowPersisted(refOfSource(kept), by, this.resolveLid)) === null;
  }

  /**
   * Whether a change of `waMessageId` claimed by `by` agrees with one `record` keeps under `kept` (see claimsAgree).
   * Under another id, only where it names the chat of the kept one itself: the number on file for a lid can be another
   * contact's, whose copy of a list message is found by the same key.
   */
  private async agrees(
    record: ParkedChange,
    kept: MutationSource | undefined,
    waMessageId: string,
    by: MutationSource | undefined,
  ): Promise<boolean> {
    if (record.waMessageId === waMessageId) return this.claimsAgree(kept, by);
    return Boolean(kept && by) && mutationTargetsForeignRow(refOfSource(kept!), by!) === null;
  }

  /** Make room for one more change of a kind whose claim agrees with none kept: the oldest past the bound is lost. */
  private boundVariants(
    records: ParkedChange[],
    keptOf: (record: ParkedChange) => MutationSource | false | undefined,
    kind: string,
    sender?: string,
  ): void {
    const holding = records.filter(record => keptOf(record) !== false);
    for (const record of holding.slice(0, Math.max(0, holding.length - PARKED_VARIANTS_MAX + 1))) {
      this.logger.error(
        'Too many changes of one message whose claims disagree are kept; the oldest is lost',
        undefined,
        {
          sessionId: record.sessionId,
          messageId: record.waMessageId,
          slots: [kind],
          reason: 'conflict',
          action: 'message_change_lost',
        },
      );
      if (kind === 'revoke') delete record.slots.revoke;
      else if (kind === 'edit') delete record.slots.edit;
      else if (kind === 'acks') delete record.slots.acks;
      else if (sender !== undefined) {
        record.slots.reactions?.delete(sender);
        if (record.slots.reactions && !record.slots.reactions.size) delete record.slots.reactions;
      } else {
        record.slots.reactions?.clear();
      }
      if (record.empty()) this.recovery.settle('change', record.key);
      else {
        record.measure();
        this.recovery.remeasure('change', record.key);
      }
    }
  }

  /**
   * A change of the message landed: what is kept for it that the change supersedes is let go. An edit supersedes a kept
   * edit, a reaction the same sender's, and a revoke the kept edit and reactions, each only where the kept one's claim
   * agrees with it, so a change of another chat neither applies nor cancels a kept one. A kept revoke stays.
   */
  async settleParked(sessionId: string, waMessageId: string, landed: ChangeSlots): Promise<void> {
    const key = messageKey(sessionId, waMessageId);
    if (!this.parkedFor.get(key)?.length && !this.parking.has(key) && !this.parkChains.has(key)) return;
    await this.serializePark(sessionId, waMessageId, async () => {
      const records = this.parkedFor.get(key);
      if (!records?.length) return;
      await this.supersedeKept(records, waMessageId, landed);
      this.holdCopies(sessionId, waMessageId);
    });
  }

  /**
   * Let go of what `landed`, a change of `waMessageId`, supersedes in `records` (see settleParked); a record left empty
   * leaves the queue. An edit or a reaction kept under another id takes what `landed` says instead, as the message can
   * have a row under each. `elsewhere` looks at those alone, for a change that is kept itself.
   */
  private async supersedeKept(
    records: ParkedChange[],
    waMessageId: string,
    landed: ChangeSlots,
    elsewhere = false,
  ): Promise<void> {
    const by = landed.revoke?.judge ?? landed.revoke?.source ?? landed.edit?.judge;
    for (const record of [...records]) {
      const other = record.waMessageId !== waMessageId;
      if (!records.includes(record) || (elsewhere && !other)) continue;
      const kept = record.slots;
      let taken = false;
      if (
        (landed.edit || landed.revoke) &&
        kept.edit &&
        (await this.agrees(record, kept.edit.judge, waMessageId, by))
      ) {
        if (!records.includes(record)) continue;
        taken = true;
        // Its copies and its row are owed the newer text, whatever it wrote of its own.
        if (other && !landed.revoke)
          kept.edit = { ...kept.edit, body: landed.edit?.body, outboxSettled: undefined, textChanged: undefined };
        else delete kept.edit;
      }
      for (const [sender, reaction] of [...(kept.reactions ?? [])]) {
        const landedReaction = landed.reactions?.get(sender);
        if (
          (landedReaction || landed.revoke) &&
          (await this.agrees(record, reaction.judge, waMessageId, landedReaction?.judge ?? by))
        ) {
          if (!records.includes(record)) break;
          taken = true;
          if (other && landedReaction) kept.reactions?.set(sender, { ...reaction, value: landedReaction.value });
          else kept.reactions?.delete(sender);
        }
      }
      if (!taken || !records.includes(record)) continue;
      if (kept.reactions && !kept.reactions.size) delete kept.reactions;
      if (record.empty()) this.recovery.settle('change', record.key);
      else {
        record.measure();
        this.recovery.remeasure('change', record.key);
      }
    }
  }

  /**
   * Hold the message's deliveries on this node while any of its kept records may still withdraw or rewrite their copies
   * (a revoke, an edit with its text); a reaction or a receipt leaves them as they are.
   */
  private holdCopies(sessionId: string, waMessageId: string): void {
    const key = messageKey(sessionId, waMessageId);
    // A change still being parked holds them too: a record it supersedes may leave before its own is listed.
    const kept = [...(this.parkedFor.get(key) ?? []).map(({ slots }) => slots), ...(this.parking.get(key) ?? [])];
    // A kept revoke holds the message's edit events too, which it withdraws as well.
    const held = kept.some(slots => slots.revoke)
      ? 'revoke'
      : kept.some(slots => slots.edit?.body !== undefined)
        ? 'copies'
        : false;
    this.webhookService.holdMessage?.(sessionId, waMessageId, held);
  }

  /** A kept change left the queue: its deliveries are let go unless another record holds them, and a loss is logged. */
  private releaseParked(change: ParkedChange, reason?: RecoveryLoss): void {
    const key = messageKey(change.sessionId, change.waMessageId);
    const records = this.parkedFor.get(key) ?? [];
    if (records.includes(change)) records.splice(records.indexOf(change), 1);
    if (!records.length) this.parkedFor.delete(key);
    this.holdCopies(change.sessionId, change.waMessageId);
    if (!reason) return;
    this.logger.error('A change the database refused could not be kept any longer and is lost', undefined, {
      sessionId: change.sessionId,
      messageId: change.waMessageId,
      slots: slotNames(change.slots),
      reason,
      action: 'message_change_lost',
    });
  }

  /** Run `work` on the message's mutation chain, after what is queued there, and hand back its outcome or error. */
  private onChain<T>(sessionId: string, waMessageId: string, work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) =>
      this.runtime.enqueueMessageMutation(sessionId, waMessageId, () => work().then(resolve, reject)),
    );
  }

  /**
   * The outbox steps of a kept change, before any kept change writes a row: the delivery copies of a revoked message
   * are withdrawn and those of an edited one rewritten, judged by their payloads alone (the row is asked only for the
   * id it is stored under). The row step repeats them with what the row says (the chat a handler filed a moved message
   * under).
   */
  private async parkedOutboxSteps(change: ParkedChange): Promise<void> {
    const { sessionId, waMessageId, slots } = change;
    const { edit } = slots;
    if (slots.revoke && !slots.revoke.outboxSettled) {
      await this.runtime.revokeCopies(sessionId, waMessageId, slots.revoke);
      slots.revoke.outboxSettled = true;
    } else if (edit?.body !== undefined && edit.judge && !edit.outboxSettled) {
      const owned = nodeOwnsSession(this.ownership, sessionId)
        ? true
        : await nodeOwnsOrUncontested(this.ownership, sessionId);
      if (!owned) return;
      await this.runtime.changeCopies(sessionId, waMessageId, edit.body, edit.judge);
      edit.outboxSettled = true;
    }
  }

  /**
   * Write kept or held changes to the row they are judged against, dropping each slot that settles: the revoke first,
   * then the edit, the reactions and the receipts. Throws when the database fails or the row cannot be read, with the
   * slots not yet settled left in `slots`. `announce` says the engine that took the changes is still live; `owned`
   * that this node still owns the session: an edit or a reaction kept past a takeover is dropped (the new owner may
   * have a newer one, and the row has no version to order them), a revoke and receipts always apply. Must run on the
   * message's chain.
   */
  async runSlots(
    sessionId: string,
    waMessageId: string,
    slots: ChangeSlots,
    opts: { announce: boolean; owned: boolean; later?: boolean },
  ): Promise<void> {
    if (slots.revoke) {
      await this.runtime.applyRevoke(sessionId, waMessageId, slots.revoke, opts.announce);
      delete slots.revoke;
    }
    if (!opts.owned && !opts.later && (slots.edit || slots.reactions?.size)) {
      this.logger.error('A kept change of a session this node no longer owns is dropped', undefined, {
        sessionId,
        messageId: waMessageId,
        slots: slotNames({ edit: slots.edit, reactions: slots.reactions }),
        reason: 'ownership',
        action: 'message_change_lost',
      });
      delete slots.edit;
      delete slots.reactions;
    }
    if (opts.owned && slots.edit) {
      await this.runtime.writeEdit(sessionId, waMessageId, slots.edit, opts.announce);
      delete slots.edit;
    }
    // One write for the reactions judged alike (those held for a message in flight are), one per judgement else.
    while (opts.owned && slots.reactions?.size) {
      const [, first] = slots.reactions.entries().next().value!;
      const alike = [...slots.reactions].filter(
        ([, r]) => r.judge.chatId === first.judge.chatId && r.own?.rowId === first.own?.rowId,
      );
      const changes = Object.fromEntries(alike.map(([sender, r]) => [sender, r.value]));
      await this.runtime.storeReactions(sessionId, waMessageId, changes, first.judge, first.own);
      for (const [sender, r] of alike) {
        if (slots.reactions.get(sender) === r) slots.reactions.delete(sender);
      }
    }
    if (slots.reactions && !slots.reactions.size) delete slots.reactions;
    if (slots.acks) {
      // Snapshot before awaiting the DB write: an off-chain parkChange() (for example from the ack
      // reconcile timer or a receipt without a chat id) can merge a further status or another chat key
      // into slot.acks while advanceKeptAcks is in flight. Delete only entries still matching the snapshot.
      const slot = slots.acks;
      const snapshot = new Map(slot.acks);
      await this.runtime.advanceKeptAcks(sessionId, waMessageId, { ...slot, acks: snapshot });
      for (const [chat, status] of snapshot) {
        if (slot.acks.get(chat) === status) slot.acks.delete(chat);
      }
      if (slot.acks.size === 0 && slots.acks === slot) delete slots.acks;
    }
  }

  /** {@link runSlots} for changes not kept yet: what the database refuses is kept to try again. */
  async runOrPark(
    sessionId: string,
    waMessageId: string,
    slots: ChangeSlots,
    announce: boolean,
    engine?: IWhatsAppEngine,
  ): Promise<void> {
    try {
      const owned =
        slots.edit || slots.reactions?.size
          ? nodeOwnsSession(this.ownership, sessionId)
            ? true
            : await nodeOwnsOrUncontested(this.ownership, sessionId)
          : true;
      await this.runSlots(sessionId, waMessageId, slots, { announce, owned });
    } catch (err) {
      await this.parkChange(sessionId, waMessageId, slots, err, engine);
    }
  }
}
