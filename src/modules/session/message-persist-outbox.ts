import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EntityManager, QueryDeepPartialEntity, Repository } from 'typeorm';
import {
  Message,
  MessageDirection,
  MessageStatus,
  isRequestedRow,
  type MessageEngineRef,
} from '../message/entities/message.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EventsGateway } from '../events/events.gateway';
import { type PreparedWebhookDelivery, WebhookService } from '../webhook/webhook.service';
import { editedMessagePayload } from '../webhook/webhook-outbox.service';
import { HookManager } from '../../core/hooks';
import { LoggerService } from '../../common/services/logger.service';
import { SessionLidResolver } from './session-lid-resolver.service';
import { ChatMediaArchiveService } from '../chat-media/chat-media-archive.service';
import { AutomationRulesService } from '../automation/automation-rules.service';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { warmFind } from '../../database/off-thread-reads';
import { awaitNoOpenTransaction } from '../../common/utils/shared-connection';
import { captureSessionWrites } from '../../common/utils/session-write-scope';
import { isTransientDbError, isUniqueViolation } from '../../common/utils/db-errors';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { resolveFeatureFlags } from '../../config/feature-flags';
import { mergeSentMetadata, updateMessageMetadata } from '../message/message-metadata';
import { buildMessageMetadata, storableWaMessageId } from './message-row.mapper';
import { keptInboundKey } from './received-row';
import { unpaired, type MutationSource } from './message-mutation-guard';
import { MessageMutationProjector, unreadRowError } from './message-mutation-projector';
import {
  InboundOutcome,
  InboundReceipt,
  IncomingMessage,
  IWhatsAppEngine,
} from '../../engine/interfaces/whatsapp-engine.interface';
import { isMessagePayload } from '../../core/hooks/hook-results';
import { deferred } from './inbound-room';
import { InboundTurn, InboundTurnCoordinator } from './inbound-turn-coordinator';
import { StatusInboundProjector } from './status-inbound-projector';
import { MessageRecoveryPark } from './message-recovery-park';
import { MessageAckRevokeProjector } from './message-ack-revoke-projector';
import { SessionOwnershipService, nodeOwnsOrUncontested, nodeOwnsSession } from './session-ownership.service';
import {
  PERSIST_RETRY_DELAY_MS,
  applyHeldChanges,
  asFiled,
  claimOf,
  deletedPlaceholder,
  endsRewritten,
  engineIdentityOf,
  engineRefFor,
  heldSlots,
  identityOf,
  messageOrLastHeld,
  ownCopiesPredicate,
  persistedRow,
  quoteOf,
  refOf,
  sameInFlightSnapshot,
  snapshotInFlight,
  withChangesMadeInFlight,
  type EngineEnvelope,
  type EngineIdentity,
  type ForwardEcho,
  type InFlightEntry,
  type InFlightMutationSnapshot,
  type InboundMessageData,
  type InboundPersistOutcome,
  type InsertOutcome,
} from './message-projector-types';

/**
 * Persists inbound messages and own-send echoes under the UNIQUE dedup oracle, commits their
 * webhook outbox deliveries atomically when supported, reconciles post-prepare and retirement
 * mutations, replaces forward placeholders, and dispatches downstream events.
 */
export class MessagePersistOutbox {
  constructor(
    private readonly messageRepository: Repository<Message>,
    private readonly engines: EngineRegistry,
    private readonly eventsGateway: EventsGateway,
    private readonly webhookService: WebhookService,
    private readonly hookManager: HookManager,
    private readonly lidResolver: SessionLidResolver,
    private readonly logger: LoggerService,
    private readonly turns: InboundTurnCoordinator,
    private readonly statusProjector: StatusInboundProjector,
    private readonly mutationProjector: MessageMutationProjector,
    private readonly recoveryPark: MessageRecoveryPark,
    private readonly ackRevoke: MessageAckRevokeProjector,
    private readonly markedEdited: Map<string, Set<string>>,
    private readonly getChatMediaArchive: () => ChatMediaArchiveService | undefined,
    private readonly onTouchLastActive: (id: string, engine: IWhatsAppEngine) => void,
    private readonly onSettleOnRetire: (
      id: string,
      event: 'message.received' | 'message.sent',
      message: InboundMessageData,
      entry: InFlightEntry,
      outcome: InsertOutcome,
      prepared: PreparedWebhookDelivery[] | undefined,
      identity: EngineIdentity,
    ) => Promise<void>,
    private readonly configService?: ConfigService,
    private readonly automationRules?: AutomationRulesService,
    private readonly lidMappingStore?: LidMappingStoreService,
    private readonly ownership?: SessionOwnershipService,
  ) {}

  private isOwnedLive(id: string, engine: IWhatsAppEngine): boolean {
    return this.engines.isLive(id, engine) && nodeOwnsSession(this.ownership, id);
  }

  /** Receive an inbound message through hooks, per-chat turn ordering, persist, and dispatch. */
  receiveInbound(
    id: string,
    engine: IWhatsAppEngine,
    message: IncomingMessage,
    turn?: InboundTurn,
  ): InboundReceipt | undefined {
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping inbound message for retired or unowned engine', {
        sessionId: id,
        ...(message.id ? { messageId: message.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'inbound_message_dropped',
      });
      return;
    }
    if (message.isStatusBroadcast) {
      const ingest = this.statusProjector.ingestInboundStatus(id, engine, message);
      this.turns.trackCommit(id, ingest);
      // The status store holds the payload until the ingest settles.
      turn?.holdUntil(ingest);
      // Its own table takes the status whatever the id, and a story is never a row of `messages`: one
      // that finds a message there under its id reuses that id. Only an engine that keeps its own copy of
      // a message reads the outcome, so the lookup is made when it is asked for, and once.
      let judged: Promise<InboundOutcome | undefined> | undefined;
      const judge = (): Promise<InboundOutcome | undefined> => ingest.then(() => this.judgeRepeat(id, message));
      return {
        get settled(): Promise<InboundOutcome | undefined> {
          return (judged ??= judge());
        },
      };
    }
    if (this.shouldSkipEphemeralMessage(id, message)) return;
    this.logger.debug(`Message received from ${message.from}`, {
      sessionId: id,
      messageId: message.id,
      from: message.from,
      action: 'message_received',
    });
    this.onTouchLastActive(id, engine);
    // Convert IncomingMessage to plain object for dispatch. One delivered deleted reaches the hooks with no content,
    // whatever text the engine handed over with it.
    const messageData = message.type === 'revoked' ? deletedPlaceholder(message) : { ...message };
    // What an engine says of the edit it applied is for the session alone: no hook, row or consumer sees it.
    delete messageData.originalBody;
    const engineIdentity = engineIdentityOf(message);
    // Tracks what the chain's current copy lends a quote, so one taken mid-chain carries an earlier
    // handler's rewrite.
    const inFlightKey = `${id}:${message.id}`;
    const inFlight = turn
      ? Object.assign(turn.entry, { ref: turn.entry.ref ?? refOf(messageData) })
      : this.turns.trackInFlight(inFlightKey, messageData);
    const delivery = {
      entry: inFlight,
      body: message.originalBody ?? message.body,
      edited: message.originalBody !== undefined,
    };
    const quoteOwner = {};

    const onFailure = (err: unknown): null => {
      this.logger.error(`onMessage handler failed for ${id}`, String(err));
      return null;
    };
    // Execute hook for message received - plugins can modify or stop processing. The hook chain and
    // sender resolution run concurrently across messages; the catch is attached now so a failure
    // while the commit waits its turn is never an unhandled rejection.
    const prepared = this.turns
      .startHookChain(id, engine, turn, messageData, delivery, quoteOwner, current => {
        const identity = identityOf(current);
        // A plugin can replace the image without changing the message identity.
        const eligible =
          current.ordinaryImageEligible === true &&
          current.type === 'image' &&
          current.kind === 'individual' &&
          current.fromMe === false &&
          current.isGroup === false &&
          current.ephemeralDuration == null &&
          !delivery.edited &&
          this.hookManager.hasHooks('message:received') === false;
        // The message the chain last held: the one it was handed, then each rewrite it accepted.
        let held = current;
        return this.hookManager
          .execute('message:received', current, {
            sessionId: id,
            source: 'Engine',
            accept: data => {
              if (!isMessagePayload(data)) return false;
              held = data;
              if (delivery.entry.quoteOwner === quoteOwner) delivery.entry.quote = quoteOf(data);
              return true;
            },
          })
          .then(({ data }) => {
            let result = messageOrLastHeld(this.logger, id, 'message:received', data, held, identity);
            if (!eligible && Object.hasOwn(result, 'ordinaryImageEligible')) {
              result = { ...result };
              delete result.ordinaryImageEligible;
            }
            return this.prepareInboundMessage(id, result);
          });
      })
      .catch(onFailure);
    const outcome = deferred<InboundOutcome | undefined>();
    this.turns.commitInTurn(id, message, turn, async () => {
      try {
        const finalMessage = await prepared;
        if (finalMessage) {
          outcome.resolve(await this.commitInboundMessage(id, engine, finalMessage, delivery.entry, engineIdentity));
        }
      } catch (err) {
        onFailure(err);
      } finally {
        outcome.resolve(undefined); // no effect once settled above
        this.turns.clearQuote(delivery.entry, quoteOwner);
        if (!turn) this.turns.untrackInFlight(inFlightKey, inFlight);
      }
    });
    return { settled: outcome.promise };
  }

  /** Receive an own-send echo through hooks, per-chat turn ordering, persist, and dispatch. */
  receiveOwnSendEcho(id: string, engine: IWhatsAppEngine, message: IncomingMessage, turn?: InboundTurn): void {
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping own-send echo for retired or unowned engine', {
        sessionId: id,
        ...(message.id ? { messageId: message.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'outbound_echo_dropped',
      });
      return;
    }
    // `message_create` fires for every message the account creates, including sends composed on a
    // linked phone, which the `message`/`onMessage` event never delivers. Incoming messages are
    // already handled by `onMessage`, so only outgoing (`fromMe`) ones produce `message.sent` here.
    if (!message.fromMe) return;

    // Status/Story posts are account-created but not real conversations; don't emit `message.sent`
    // for them. The adapter flags these (the engine-specific pseudo-JID stays out of this layer).
    if (message.isStatusBroadcast) return;

    this.logger.debug(`Message sent to ${message.to}`, {
      sessionId: id,
      messageId: message.id,
      to: message.to,
      action: 'message_sent',
    });
    this.onTouchLastActive(id, engine);
    // As on the inbound path, one delivered deleted reaches the hooks with no content.
    const messageData = message.type === 'revoked' ? deletedPlaceholder(message) : { ...message };
    delete messageData.originalBody;
    const engineIdentity = engineIdentityOf(message);

    const onFailure = (err: unknown): null => {
      this.logger.error(`onMessageCreate handler failed for ${id}`, String(err));
      return null;
    };
    // The commit may wait behind a slow earlier message of the chat; a revoke, edit or ack of this
    // send landing meanwhile is recorded here and applied once the row is written. Like the inbound
    // path, the entry follows the chain's rewrites, so a quote carries what the row will hold.
    const inFlightKey = `${id}:${message.id}`;
    const inFlight = turn
      ? Object.assign(turn.entry, { ref: turn.entry.ref ?? refOf(messageData) })
      : this.turns.trackInFlight(inFlightKey, messageData);
    const delivery = {
      entry: inFlight,
      body: message.originalBody ?? message.body,
      edited: message.originalBody !== undefined,
    };
    const quoteOwner = {};
    // Execute hook for message sent - plugins can modify or stop processing. Like the inbound path,
    // the hook chain runs concurrently and the commit waits its turn on the chat's queue.
    const prepared = this.turns
      .startHookChain(id, engine, turn, messageData, delivery, quoteOwner, async current => {
        await this.hookManager?.waitForPendingEchoOriginSends?.(id);
        if (current.id && this.hookManager?.consumeEchoOrigin?.(id, current.id)) {
          this.logger.warn(`Hook re-entrancy blocked: message:sent echo suppressed for ${current.id} (session: ${id})`);
          return current;
        }
        const identity = identityOf(current);
        let held = current;
        const { data } = await this.hookManager.execute('message:sent', current, {
          sessionId: id,
          source: 'Engine',
          accept: data => {
            if (!isMessagePayload(data)) return false;
            held = data;
            if (delivery.entry.quoteOwner === quoteOwner) delivery.entry.quote = quoteOf(data);
            return true;
          },
        });
        return messageOrLastHeld(this.logger, id, 'message:sent', data, held, identity);
      })
      .catch(onFailure);
    this.turns.commitInTurn(id, message, turn, async () => {
      try {
        const finalMessage = await prepared;
        if (finalMessage) {
          await this.commitOwnSendEcho(id, engine, finalMessage, delivery.entry, engineIdentity);
        }
      } catch (err) {
        onFailure(err);
      } finally {
        this.turns.clearQuote(delivery.entry, quoteOwner);
        if (!turn) this.turns.untrackInFlight(inFlightKey, inFlight);
      }
    });
  }

  /** Operator opt-out gate for disappearing messages: true when the message must be skipped entirely. */
  private shouldSkipEphemeralMessage(id: string, message: IncomingMessage): boolean {
    // Ephemeral/disappearing messages: skip persist + dispatch when the operator opted out.
    // A message is ephemeral when its chat has a disappearing-messages timer (ephemeralDuration > 0).
    if (
      !resolveFeatureFlags(this.configService).storeEphemeralMessages &&
      message.ephemeralDuration &&
      message.ephemeralDuration > 0
    ) {
      this.logger.debug('Skipping ephemeral message', {
        sessionId: id,
        messageId: message.id,
        chatId: message.chatId,
        ephemeralDuration: message.ephemeralDuration,
      });
      return true;
    }
    return false;
  }

  /** Post-hook continuation of `handleInboundMessage` that may run concurrently: resolve the sender. */
  private async prepareInboundMessage(id: string, finalMessage: InboundMessageData): Promise<InboundMessageData> {
    // `continue: false` is deliberately NOT read here. It means "stop the handler chain", which
    // HookManager has already done: the plugins after the one that returned it never ran. It
    // does not mean "this message never happened".
    //
    // Honouring it here used to skip everything below: the message was never written to the
    // messages table, never dispatched to webhooks, and never emitted over the websocket. An
    // auto-reply plugin returning `false` for its ordinary purpose (keeping other bots from
    // answering the same message) silently erased the customer's message from the operator's
    // own history, leaving a thread of bot replies answering nothing. Nothing in the hook
    // contract (`HookResult.continue`, docs/19) or the webhook contract (`message.received`
    // fires when "an inbound message arrives", docs/06) hinted at that, and a sandboxed
    // marketplace plugin could swallow a session's entire inbound traffic with no trace.
    //
    // The message has already arrived at WhatsApp. A plugin can stop other plugins from acting
    // on it; it cannot make the gateway forget it. Pre-action hooks are where a veto belongs:
    // `message:sending` blocks a send that has not happened yet (core/hooks/sending-gate.ts).

    // Persist the incoming message so the dashboard chats view can render history.
    const incoming: IncomingMessage = finalMessage;

    // Inline @lid -> phone resolution (#263), opt-in via RESOLVE_LID_TO_PHONE. Best-effort:
    // attaches senderPhone (digits or null) before persist/dispatch so webhook/ws consumers
    // get it in a single pass. Only for privacy-id senders, so no lookup for normal numbers.
    if (resolveFeatureFlags(this.configService).resolveLidToPhone && incoming.isLidSender && !incoming.fromMe) {
      incoming.senderPhone = await this.lidResolver.resolveSenderPhone(id, incoming.author ?? incoming.from);
    }
    return finalMessage;
  }

  /** Per-chat, in-order stage of `handleInboundMessage`: persist, then dispatch. */
  private async commitInboundMessage(
    id: string,
    engine: IWhatsAppEngine,
    finalMessage: InboundMessageData,
    entry: InFlightEntry,
    identity: EngineEnvelope,
  ): Promise<InboundOutcome | undefined> {
    const outcome = await this.persistInboundMessage(id, engine, finalMessage, entry, identity);
    if (outcome === 'repeat') return this.judgeRepeat(id, finalMessage, identity);
    if (outcome) await this.dispatchInboundMessage(id, finalMessage, outcome, entry);
    return undefined;
  }

  /**
   * Whether a message the insert refused as a repeat is another message than the one holding its id.
   * A re-fire of the same message is not, but an id reused from another chat, another side of the
   * conversation or another author of a group is: the engine is told, so its copy under that id does
   * not stand in for the stored message. Judged by the rule that refuses a change aimed at the row, so
   * what that rule would refuse to edit is not this message, with the message as the engine reported it
   * (`identity`). A row that cannot be read, or that does not prove a difference, says nothing and the engine
   * keeps its copy. So does a row from before engine refs were kept that the message as a hook filed it
   * (`message`) does not prove different: the engine would otherwise drop its copy of a message moved back then.
   */
  private async judgeRepeat(
    id: string,
    message: InboundMessageData,
    identity: EngineIdentity = message,
  ): Promise<InboundOutcome | undefined> {
    const reason = await this.mutationProjector.foreignRowReason(
      id,
      storableWaMessageId(message.id) ?? '',
      asFiled(claimOf(identity), message),
    );
    if (!reason) return undefined;
    this.logger.warn('Dropping a message that reuses the id of a different stored message', {
      sessionId: id,
      messageId: message.id,
      reason,
      action: 'message_id_reused',
    });
    return { conflict: true };
  }

  /**
   * Build the inbound row and insert it under the UNIQUE dedup oracle. Returns the row plus whether
   * the insert landed, 'repeat' when the id already has a row (an engine re-fire, or another message
   * under the same id), or null when the pipeline must stop (stale engine).
   */
  private async persistInboundMessage(
    id: string,
    engine: IWhatsAppEngine,
    incoming: IncomingMessage,
    entry: InFlightEntry,
    identity: EngineEnvelope,
  ): Promise<InboundPersistOutcome | 'repeat' | null> {
    const metadata = buildMessageMetadata(incoming);

    const chatName = incoming.contact?.pushName ?? incoming.contact?.name ?? undefined;

    const dbMessage = this.messageRepository.create({
      sessionId: id,
      waMessageId: storableWaMessageId(incoming.id),
      chatId: incoming.chatId,
      chatName,
      // Group poster (participant JID): `from` is the group JID, so this is the stable
      // sender identity the chat view keys attribution runs/colors on. Undefined for 1:1.
      author: incoming.author,
      from: incoming.from,
      to: incoming.to,
      body: incoming.body,
      type: incoming.type,
      direction: incoming.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
      timestamp: incoming.timestamp,
      status: MessageStatus.SENT,
      metadata,
      engineRef: engineRefFor(refOf(identity), refOf(incoming), endsRewritten(identity, incoming)),
    });

    // The hook chain above is async; a delete()/teardown can retire this engine while it
    // awaits. Re-check liveness so a late continuation can't persist an orphan messages row
    // (the row has no FK, so a session-delete cleanup would never reap it) or dispatch for a
    // session that no longer exists. Mirrors the synchronous isLiveEngine gate at entry.
    await this.turns.waitForInFlightChanges(id, incoming.id);
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping inbound message persist before insert because engine retired or ownership was lost', {
        sessionId: id,
        ...(incoming.id ? { messageId: incoming.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'inbound_persist_dropped',
      });
      return null;
    }
    let insertedCleared = applyHeldChanges(dbMessage, entry);

    let prepared: PreparedWebhookDelivery[] | undefined;
    let preparedSnapshot: InFlightMutationSnapshot | undefined;
    let lookupFailed = false;
    if (this.canTransactWithOutbox()) {
      const prep = await this.prepareTransactionalDeliveries(
        id,
        engine,
        'message.received',
        incoming,
        entry,
        dbMessage,
        insertedCleared,
      );
      if (prep.stale) {
        this.logger.warn(
          'Dropping inbound message persist during outbox prepare because engine retired or ownership was lost',
          {
            sessionId: id,
            ...(incoming.id ? { messageId: incoming.id } : {}),
            reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
            action: 'inbound_prepare_dropped',
          },
        );
        return null;
      }
      insertedCleared = prep.insertedCleared;
      lookupFailed = prep.failed;
      if (!lookupFailed) {
        prepared = prep.prepared;
        preparedSnapshot = prep.snapshot;
      }
    }

    // De-duplicate at the source: the engine can re-fire `message` for one inbound message
    // (#464). UNIQUE(sessionId, waMessageId) makes the insert the atomic dedup oracle: a
    // near-simultaneous re-fire loses the race and is skipped here, so persist + webhook + WS
    // happen exactly once. When a transactional DataSource and webhook outbox are wired, the
    // message row and its pending outbox rows commit in one database transaction. Fail-open: a
    // non-conflict DB error still dispatches, so a real message is never dropped by a DB fault.
    // Nor by webhooks that could not be read: the engine delivers a message once, so its row is
    // inserted all the same, with no outbox row, and the live dispatch reads the webhooks again.
    const deliveries = lookupFailed ? [] : prepared;
    const claim = claimOf(identity);
    const outcome = await this.storeDelivery(id, engine, dbMessage, 'incoming', claim, entry, deliveries, async () => {
      await this.turns.waitForInFlightChanges(id, incoming.id);
      insertedCleared = applyHeldChanges(dbMessage, entry) || insertedCleared;
    });
    await this.turns.waitForInFlightChanges(id, incoming.id);
    const engineMessage = { ...identity, id: incoming.id };
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Engine retired or ownership lost after inbound insert; settling without live dispatch', {
        sessionId: id,
        ...(incoming.id ? { messageId: incoming.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        landed: outcome.landed,
        action: 'inbound_post_insert_retired',
      });
      await this.onSettleOnRetire(id, 'message.received', incoming, entry, outcome, prepared, identity);
      return null;
    }
    if (outcome.landed === 'yes') {
      this.applyChangesMadeInFlight(id, engineMessage, entry, insertedCleared, undefined, false, dbMessage);
      if (prepared !== undefined && !outcome.rowOnly) {
        return {
          dbMessage,
          persisted: true,
          prepared,
          openedDeliveries: outcome.openedDeliveries ?? [],
          preparedCommitted: true,
          preparedSnapshot,
        };
      }
      return { dbMessage, persisted: true };
    }
    if (outcome.landed === 'stale') {
      this.logger.warn('Dropping inbound message after stale insert outcome', {
        sessionId: id,
        ...(incoming.id ? { messageId: incoming.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'inbound_insert_stale_dropped',
      });
      return null;
    }
    // A duplicate on the first attempt is a re-fire, whose original already persisted and dispatched, or a row
    // another writer stored meanwhile (a history sync, an import): that row still takes a change held for the
    // message, which found no row when it arrived. It clears only a row not cleared already, so a re-fire does not
    // announce the row its original cleared once more. A duplicate on the retry is ambiguous: the first attempt
    // may have committed before its error, in which case nothing dispatched yet, so dispatch fail-open (without
    // the row-bound hook), and that row still has to take a revoke or edit that arrived in flight. So does the row
    // of an insert that failed, when its commit landed before the error and the row stored alone after it failed too.
    // A row the database refused is kept to be stored once it answers, before the changes held for it are tried.
    if (outcome.landed === 'failed') this.recoveryPark.keepReceivedRow(id, dbMessage, 'incoming', outcome.error);
    if (outcome.landed === 'dup' || outcome.landed === 'failed') {
      const firstAttemptDup = outcome.landed === 'dup' && !outcome.retried;
      this.applyChangesMadeInFlight(id, engineMessage, entry, false, claim, firstAttemptDup);
    }
    // A delivery that came deleted clears the row it lost to, as a revoke does, once the row proves to be the message.
    if (outcome.landed === 'dup' && incoming.type === 'revoked') {
      void this.ackRevoke.recordRevoke(id, incoming.id, claim);
    }
    // The row a request for the file of this message wrote meanwhile stands for no delivery: this is the first one.
    if (outcome.landed === 'dup' && !outcome.retried && !outcome.requested) return 'repeat';
    const retriedDup = outcome.landed === 'dup' && outcome.retried;
    return {
      dbMessage,
      persisted: false,
      ...(retriedDup ? { prepared, preparedSnapshot } : {}),
      retriedDup,
    };
  }

  /**
   * An engine that retired around the insert announces nothing, yet the changes held for the message are
   * still written to the row the insert may have left, as on a live engine but with no `message:persisted`:
   * a revoke clears it, and what is pending in the outbox for the message is closed (engine revoke) or
   * redacted (a delete through the API), so the sweep cannot deliver the content after teardown; an edit
   * or a reaction is written to it, and an edit to its pending outbox rows too, so the sweep does not
   * deliver the text from before an edit that was announced already. A revoke wins over an edit. A receipt
   * kept for the message advances its status, which the receipt's own retry misses when the commit came later.
   *
   * Whatever the insert reported: a commit can land and still report its failure, or the engine retire
   * before the next attempt asks, and the outcome then names no row although one is there. Each write holds
   * the stored row (and `revokeRow` each outbox row) to the chat and sender of the message as the engine
   * reported them (`identity`), as on a live engine, so a row of another chat under the same id is left alone, and
   * nothing is found when no commit landed.
   */
  async settleOnRetire(
    id: string,
    event: 'message.received' | 'message.sent',
    message: InboundMessageData,
    entry: InFlightEntry,
    outcome: InsertOutcome,
    prepared: PreparedWebhookDelivery[] | undefined,
    identity: EngineIdentity,
  ): Promise<void> {
    const edited = entry?.editedBody !== undefined || entry?.edited === true;
    if (!entry?.revoked && !edited && !entry?.reactions && !entry?.acks?.size) return;
    const claim = claimOf(identity);
    // The outbox rows of this commit: those it opened, or, when it reported an error, the prepared ones if the
    // row it would have written is there.
    let committed = outcome.landed === 'yes' ? outcome.openedDeliveries : undefined;
    if (!committed && !entry.revoked && edited && prepared?.length && (outcome.landed !== 'dup' || outcome.retried)) {
      const verdict = await this.mutationProjector.storedRowVerdict(id, message.id, claim);
      if (verdict.exists && !verdict.reason) committed = prepared;
    }
    // A delete through the API still announces the message, as deleted, and an edit as edited: the rows are judged
    // again by their webhooks' filters, which a change of the payload alone would not do. Null for an engine revoke.
    const final = withChangesMadeInFlight(message, entry);
    if (final && committed?.length && (entry.revoked || edited)) {
      let allowReconcile = true;
      if (!entry.revoked && edited) {
        try {
          allowReconcile = nodeOwnsSession(this.ownership, id) ? true : await nodeOwnsOrUncontested(this.ownership, id);
        } catch (err) {
          this.logger.warn(
            'Skipping retired outbox edit reconciliation because session ownership could not be verified',
            {
              sessionId: id,
              messageId: message.id,
              error: err instanceof Error ? err.message : String(err),
            },
          );
          allowReconcile = false;
        }
      }
      if (allowReconcile) {
        // The prepared rows may never have been written (the row can be the send path's): correct them, open none.
        const openNew = outcome.landed === 'yes';
        await this.webhookService.reconcilePreparedDeliveries?.(committed, id, event, final, committed, openNew);
      }
    }
    // Judged by the message as the engine reported it, which its row keeps when a handler filed it elsewhere.
    const engineOf = this.engines.get(id);
    await new Promise<void>(resolve =>
      this.mutationProjector.enqueueMessageMutation(id, message.id, async () => {
        try {
          // A row that could not be read may be another chat's, as in applyChangesMadeInFlight: the changes are kept
          // until a read tells, and written then, with nothing announced for the retired engine.
          const slots = heldSlots(entry, identity, false);
          const verdict = await this.mutationProjector.storedRowVerdict(id, message.id, claim);
          if (!slots || verdict.reason || (!verdict.exists && !verdict.unread)) return;
          if (verdict.unread)
            return this.recoveryPark.parkChange(id, message.id, slots, unreadRowError(verdict), engineOf);
          await this.recoveryPark.runOrPark(id, message.id, slots, false, engineOf);
        } finally {
          resolve();
        }
      }),
    );
  }

  /** Dispatch a message event, with what the engine reported of the message when a handler filed it elsewhere. */
  private dispatchMessage(
    id: string,
    event: string,
    data: Record<string, unknown>,
    engineRef: MessageEngineRef | null,
  ): void {
    void (engineRef
      ? this.webhookService.dispatch(id, event, data, { engineRef })
      : this.webhookService.dispatch(id, event, data));
  }

  /**
   * True when both a transaction-capable DataSource and the composable webhook outbox methods are
   * present (always true in production; false only in unit tests that stub repositories/webhooks).
   */
  private canTransactWithOutbox(): boolean {
    const connection = this.messageRepository.manager?.connection;
    return (
      typeof connection?.transaction === 'function' &&
      typeof this.webhookService.prepareDeliveries === 'function' &&
      typeof this.webhookService.openPreparedDeliveries === 'function' &&
      typeof this.webhookService.reconcilePreparedDeliveries === 'function' &&
      typeof this.webhookService.dispatchPreparedDeliveries === 'function'
    );
  }

  /**
   * Read-only pre-transaction preparation for transactional message + webhook outbox commits.
   * Runs strictly before opening any DB transaction so zero non-DB awaits (LID lookups, webhook
   * reads, filter evaluation) occur while holding a transaction or SQLite's shared connection.
   *
   * Propagates lookup errors (`throwOnLookupError: true`) with one transient retry instead of
   * silently degrading to 0 webhooks. A lookup that still fails is reported as `failed`, never thrown:
   * the caller stores the row without deliveries and leaves the announcement to the live dispatch.
   * Tracks in-flight mutation state by value so pre-edited messages are prepared only once.
   */
  private async prepareTransactionalDeliveries(
    id: string,
    engine: IWhatsAppEngine,
    event: 'message.received' | 'message.sent',
    message: InboundMessageData,
    entry: InFlightEntry,
    dbMessage: Message,
    insertedCleared: boolean,
  ): Promise<{
    prepared: PreparedWebhookDelivery[];
    snapshot: InFlightMutationSnapshot;
    insertedCleared: boolean;
    stale: boolean;
    failed: boolean;
  }> {
    const prepareStrict = async (
      payload: Record<string, unknown>,
    ): Promise<{ deliveries: PreparedWebhookDelivery[]; stale: boolean; failed: boolean }> => {
      const label = `Failed to load webhooks before persisting ${event} for message ${message.id}`;
      try {
        const deliveries = await this.webhookService.prepareDeliveries(id, event, payload, {
          throwOnLookupError: true,
          engineRef: dbMessage.engineRef ?? null,
        });
        return { deliveries, stale: false, failed: false };
      } catch (err) {
        if (!isTransientDbError(err)) {
          this.logger.error(label, String(err));
          return { deliveries: [], stale: false, failed: true };
        }
        this.logger.warn(`${label}, retrying once`, { sessionId: id, error: String(err) });
      }
      await new Promise(resolve => setTimeout(resolve, PERSIST_RETRY_DELAY_MS));
      if (!this.isOwnedLive(id, engine)) {
        return { deliveries: [], stale: true, failed: false };
      }
      try {
        const deliveries = await this.webhookService.prepareDeliveries(id, event, payload, {
          throwOnLookupError: true,
          engineRef: dbMessage.engineRef ?? null,
        });
        return { deliveries, stale: false, failed: false };
      } catch (err) {
        this.logger.error(label, String(err));
        return { deliveries: [], stale: false, failed: true };
      }
    };

    const snapBefore = snapshotInFlight(entry);
    const preAnnounced = withChangesMadeInFlight(message, entry);
    if (!preAnnounced) {
      return { prepared: [], snapshot: snapBefore, insertedCleared, stale: false, failed: false };
    }
    const first = await prepareStrict(preAnnounced);
    if (first.stale) {
      return { prepared: [], snapshot: snapBefore, insertedCleared, stale: true, failed: false };
    }
    let prepared = first.deliveries;
    let snapshot = snapBefore;

    await this.turns.waitForInFlightChanges(id, message.id);
    if (!this.isOwnedLive(id, engine)) {
      return { prepared: [], snapshot, insertedCleared, stale: true, failed: false };
    }
    insertedCleared = applyHeldChanges(dbMessage, entry) || insertedCleared;
    // The row is inserted without deliveries: it has taken the changes that arrived during the lookup.
    if (first.failed) return { prepared: [], snapshot, insertedCleared, stale: false, failed: true };
    const snapAfter = snapshotInFlight(entry);
    if (!sameInFlightSnapshot(snapBefore, snapAfter)) {
      snapshot = snapAfter;
      const afterPrepare = withChangesMadeInFlight(message, entry);
      if (!afterPrepare) {
        return { prepared: [], snapshot, insertedCleared, stale: false, failed: false };
      }
      const second = await prepareStrict(afterPrepare);
      if (second.stale) {
        return { prepared: [], snapshot, insertedCleared, stale: true, failed: false };
      }
      prepared = second.deliveries;
      await this.turns.waitForInFlightChanges(id, message.id);
      if (!this.isOwnedLive(id, engine)) {
        return { prepared: [], snapshot, insertedCleared, stale: true, failed: false };
      }
      insertedCleared = applyHeldChanges(dbMessage, entry) || insertedCleared;
      if (second.failed) return { prepared: [], snapshot, insertedCleared, stale: false, failed: true };
      const finalSnap = snapshotInFlight(entry);
      if (!withChangesMadeInFlight(message, entry)) {
        return { prepared: [], snapshot: finalSnap, insertedCleared, stale: false, failed: false };
      }
    }
    return { prepared, snapshot, insertedCleared, stale: false, failed: false };
  }

  /**
   * Conflict-ignoring insert of one `messages` row inside an active EntityManager. Returns the
   * committed PK/timestamp metadata if the row was newly inserted, or null if a row already holds
   * its UNIQUE(sessionId, waMessageId) key or the primary key its caller chose for it, without
   * throwing a unique error that would abort a PostgreSQL transaction or roll back SQLite's shared
   * connection.
   */
  private async insertMessageOrIgnore(
    manager: EntityManager,
    dbMessage: Message,
  ): Promise<{ id?: string; createdAt?: Date } | null> {
    const supportsReturning = manager.connection?.driver?.isReturningSqlSupported?.('insert') === true;
    if (supportsReturning) {
      const result = await manager
        .createQueryBuilder()
        .insert()
        .into(Message)
        .values({ ...dbMessage } as unknown as QueryDeepPartialEntity<Message>)
        .orIgnore()
        .returning(['id', 'createdAt'])
        .updateEntity(false)
        .execute();
      const row = Array.isArray(result.raw)
        ? (result.raw[0] as { id?: string; createdAt?: Date } | undefined)
        : undefined;
      return row ?? null;
    }
    const candidateId = dbMessage.id ?? randomUUID();
    // A key chosen ahead of the insert is shared by the attempts at it (see insertWithRetry): the row may be
    // there already, and the read-back below could not tell that row from one written now.
    if (dbMessage.id && (await manager.existsBy(Message, { id: candidateId }))) return null;
    await manager
      .createQueryBuilder()
      .insert()
      .into(Message)
      .values({ ...dbMessage, id: candidateId } as unknown as QueryDeepPartialEntity<Message>)
      .orIgnore()
      .updateEntity(false)
      .execute();
    const row = await manager.findOne(Message, {
      where: { id: candidateId },
      select: { id: true, createdAt: true },
    });
    if (!row) return null;
    return { id: row.id, createdAt: row.createdAt };
  }

  /**
   * Insert a message row under the UNIQUE(sessionId, waMessageId) dedup oracle. When `prepared` is
   * supplied, the conflict-ignoring message insert and prepared webhook outbox rows commit together
   * inside one database transaction (guarded by `awaitNoOpenTransaction` on SQLite's shared
   * connection), returning only the newly inserted outbox deliveries so pre-existing keys are never
   * double-dispatched. Without `prepared` (unit-mocked repositories/services), falls back to a bare
   * `insert()`. A transient failure is retried once after {@link PERSIST_RETRY_DELAY_MS}, re-checking
   * that the engine is still live so a retired session never gets an orphan row. On success the
   * DB-generated columns are merged onto `dbMessage`.
   *
   * A transaction of row and outbox rows that fails for good is followed, while the engine is still
   * live, by one insert of the row alone: no engine delivers the message again, so a fault of the
   * outbox half must not cost the row.
   * The prepared deliveries are dropped then (`rowOnly`) and the caller's live dispatch reads the
   * webhooks itself. A row that insert finds stored means the transaction landed before its error
   * surfaced: the caller is told `dup` after a retry, which it already takes as that case.
   *
   * Either later attempt (the retry, the row alone) follows a wait or a failure during which a revoke
   * or edit may have reached the message. `takeHeldChanges` is called before each, for the caller to
   * write those onto `dbMessage` (`applyHeldChanges`): the attempt does not write the row, nor
   * hand it to `message:persisted` and the media archive, with text that was taken back before the
   * attempt began. A change that arrives during the attempt itself reaches the row after it, as on a
   * first attempt.
   */
  private async insertWithRetry(
    id: string,
    engine: IWhatsAppEngine,
    dbMessage: Message,
    direction: 'incoming' | 'outgoing',
    prepared?: readonly PreparedWebhookDelivery[],
    takeHeldChanges?: () => Promise<void>,
  ): Promise<InsertOutcome> {
    const label = `Failed to save ${direction} message ${dbMessage.waMessageId} to database`;
    // A message whose id the engine could not read is stored with no waMessageId, which the unique index
    // exempts: nothing would stop an attempt that follows a commit that landed before its error from storing
    // it again. Its attempts share one primary key instead, so the later one finds that row.
    if (!dbMessage.waMessageId) dbMessage.id ??= randomUUID();
    // Whether the latest attempt got as far as the transaction of row and outbox rows.
    let transacted = false;
    const insert = async (retried: boolean, deliveries = prepared): Promise<InsertOutcome> => {
      transacted = false;
      // Registered with the session's write scope, so a delete drains an insert already under way before it
      // removes the session's rows; the row has no foreign key to refuse one that lands afterwards.
      const connection = this.messageRepository.manager?.connection;
      const writes = captureSessionWrites(connection ?? this.messageRepository, id);
      if (deliveries !== undefined && connection) {
        let insertedMeta: { id?: string; createdAt?: Date } | null = null;
        let openedDeliveries: PreparedWebhookDelivery[] = [];
        await writes
          .write(async () => {
            if (!(await awaitNoOpenTransaction(connection))) {
              throw new Error('Timed out waiting for the message database transaction');
            }
            if (deliveries.length > 0) {
              transacted = true;
              await connection.transaction(async manager => {
                insertedMeta = await this.insertMessageOrIgnore(manager, dbMessage);
                if (!insertedMeta) return;
                openedDeliveries = (await this.webhookService.openPreparedDeliveries(deliveries, manager)) ?? [];
              });
            } else {
              insertedMeta = await this.insertMessageOrIgnore(this.messageRepository.manager, dbMessage);
            }
          })
          .finally(() => writes.close());
        if (!insertedMeta) return { landed: 'dup', retried };
        Object.assign(dbMessage, insertedMeta);
        return { landed: 'yes', openedDeliveries };
      }
      const result = await writes
        .write(() => this.messageRepository.insert(dbMessage as unknown as QueryDeepPartialEntity<Message>))
        .finally(() => writes.close());
      // `insert()` (not `save()`) does NOT merge DB-generated columns (@PrimaryGeneratedColumn,
      // @CreateDateColumn) back onto the entity instance, so merge them explicitly here before
      // the `message:persisted` emit.
      Object.assign(dbMessage, result.identifiers[0] ?? {}, result.generatedMaps?.[0] ?? {});
      return { landed: 'yes' };
    };
    // An insert that failed for good. One that never reached the transaction (it waited in vain for
    // another one to end, or its session is being deleted) has nothing the row alone would do better.
    const failed = async (err: unknown): Promise<InsertOutcome> => {
      if (!transacted) {
        this.logger.error(label, String(err));
        return { landed: 'failed', error: err };
      }
      await takeHeldChanges?.();
      // As before the retry: an engine retired meanwhile gets no row, which nothing would announce.
      if (!this.isOwnedLive(id, engine)) return { landed: 'stale' };
      this.logger.warn(`${label} with its webhook outbox rows, storing it alone`, {
        sessionId: id,
        error: String(err),
      });
      try {
        const alone = await insert(true, []);
        return alone.landed === 'yes' ? { landed: 'yes', rowOnly: true } : alone;
      } catch (aloneErr) {
        this.logger.error(label, String(aloneErr));
        return { landed: 'failed', error: aloneErr };
      }
    };
    try {
      return await insert(false);
    } catch (err) {
      if (isUniqueViolation(err)) return { landed: 'dup', retried: false };
      if (!isTransientDbError(err)) return failed(err);
      this.logger.warn(`${label}, retrying once`, { sessionId: id, error: String(err) });
    }
    await new Promise(resolve => setTimeout(resolve, PERSIST_RETRY_DELAY_MS));
    await takeHeldChanges?.();
    if (!this.isOwnedLive(id, engine)) return { landed: 'stale' };
    try {
      return await insert(true);
    } catch (err) {
      if (isUniqueViolation(err)) return { landed: 'dup', retried: true };
      return failed(err);
    }
  }

  /**
   * Store the row of a delivery: inserted (see {@link insertWithRetry}), or written onto the row a request for the file
   * of the message wrote meanwhile (see {@link takeOverRequestedRow}).
   */
  private async storeDelivery(
    id: string,
    engine: IWhatsAppEngine,
    dbMessage: Message,
    direction: 'incoming' | 'outgoing',
    claim: MutationSource,
    entry: InFlightEntry,
    prepared: readonly PreparedWebhookDelivery[] | undefined,
    takeHeldChanges: () => Promise<void>,
  ): Promise<InsertOutcome> {
    const outcome = await this.insertWithRetry(id, engine, dbMessage, direction, prepared, takeHeldChanges);
    if (outcome.landed !== 'dup' || !this.isOwnedLive(id, engine)) return outcome;
    const taken = await this.takeOverRequestedRow(id, dbMessage, claim, outcome.retried, takeHeldChanges, prepared);
    // An edit the row took before the message came is announced with it, as one made on its way is.
    if (taken && dbMessage.metadata?.edited) {
      entry.edited = true;
      entry.editedBody ??= dbMessage.body;
    }
    return taken ?? outcome;
  }

  /**
   * The row a request for the file of a message wrote (see MessageProjector.storeOnRequest) stands for no delivery of
   * it. The first delivery that loses its insert to that row is written onto it, as the insert would have written it,
   * and goes on as stored. What reached the row since stays: its file, its reactions, its status and a later edit. A
   * delivery that came deleted, or meets a row deleted since, writes nothing here.
   *
   * Undefined when the row is no such row (any more), or proves to be another message, whose own delivery is still to
   * come. In the message's turn, so none of its changes falls between the read of the row and the write. An ordinary
   * repeat waits for no turn.
   */
  async takeOverRequestedRow(
    id: string,
    delivered: Message,
    claim: MutationSource,
    retried = false,
    takeHeldChanges?: () => Promise<void>,
    prepared?: readonly PreparedWebhookDelivery[],
  ): Promise<InsertOutcome | undefined> {
    const { waMessageId } = delivered;
    // A message with no id loses its insert to its own row alone, stored before an error.
    if (!waMessageId) return undefined;
    const requested = { sessionId: id, waMessageId, engineRef: isRequestedRow() };
    const isRequested = async (): Promise<boolean> => {
      const look = { where: requested, select: { id: true } };
      await warmFind(this.messageRepository, look);
      return Boolean(await this.messageRepository.findOne(look));
    };
    try {
      if (!(await isRequested())) return undefined;
    } catch (error) {
      // A row that is kept is tried again.
      if (!takeHeldChanges) return { landed: 'failed', error };
      this.logger.warn('Could not read whether a stored message was written for a request, retrying once', {
        sessionId: id,
        messageId: waMessageId,
        error: String(error),
      });
      await new Promise(resolve => setTimeout(resolve, PERSIST_RETRY_DELAY_MS));
      // Unread again, it is the repeat that nearly every such delivery is, and a repeat is not announced twice.
      const unread = (again: unknown): false => {
        this.logger.warn('Took a message for a repeat, as its stored row could not be read', {
          sessionId: id,
          messageId: waMessageId,
          error: String(again),
        });
        return false;
      };
      if (!(await isRequested().catch(unread))) return undefined;
    }
    const resolveLid = this.lidMappingStore ? (jid: string) => this.lidMappingStore!.findPhoneForLid(jid) : undefined;
    try {
      return await this.mutationProjector.inMessageTurn(
        id,
        waMessageId,
        async (): Promise<InsertOutcome | undefined> => {
          await takeHeldChanges?.();
          const { row, rowId, reason, unread, error } = await this.mutationProjector.storedRowVerdict(
            id,
            waMessageId,
            claim,
          );
          if (unread) return { landed: 'failed', error };
          // Named by a lid in one and by a number in the other, it may be the message: announced, never written over.
          const named = reason === 'author' ? [row?.author, claim.author] : [row?.chatId, claim.chatId];
          if (reason && !(await unpaired(named[0], named[1], resolveLid))) return undefined;
          const openedDeliveries =
            !reason && rowId && delivered.type !== 'revoked'
              ? await this.writeOntoRow(id, rowId, delivered, !takeHeldChanges, prepared)
              : undefined;
          if (openedDeliveries) return { landed: 'yes', openedDeliveries };
          const { affected } = await this.messageRepository.update(requested, { engineRef: null });
          // Another delivery, or the API send of the message, took the row while this one waited.
          if (!affected && (await this.messageRepository.existsBy({ sessionId: id, waMessageId }))) return undefined;
          return { landed: 'dup', retried, requested: true };
        },
      );
    } catch (error) {
      return { landed: 'failed', error };
    }
  }

  /**
   * The write of {@link takeOverRequestedRow}, in one transaction with the outbox rows of `prepared`, as an insert
   * commits them. Undefined when the row is gone, deleted or taken by now, else the deliveries it opened, and
   * `delivered` is the row. One statement writes all of it and takes the note away, as the API send of the message can
   * take the row at any moment, to merge what it stored onto it (see MessageSendService.settleEchoTwin).
   *
   * `retry`: the message comes as the database refused it, and the text of an edited row stays, as an
   * edit the message came with is kept beside it and written after it. `delivered` has the text that stays also when the
   * write fails, as it is announced all the same.
   */
  private async writeOntoRow(
    sessionId: string,
    rowId: string,
    delivered: Message,
    retry: boolean,
    prepared: readonly PreparedWebhookDelivery[] = [],
  ): Promise<PreparedWebhookDelivery[] | undefined> {
    const { chatId, chatName, author, from, to, type, direction } = delivered;
    const engineRef = delivered.engineRef ?? null;
    const { connection } = this.messageRepository.manager;
    const writes = captureSessionWrites(connection, sessionId);
    try {
      return await writes.write(async () => {
        // Ahead of the transaction, which reads the row, with a file maybe, on the main thread.
        await warmFind(this.messageRepository, { where: { id: rowId } });
        const stored = await this.messageRepository.findOneBy({ id: rowId });
        if (stored?.metadata?.edited && (retry || !delivered.metadata?.edited)) {
          delivered.body = stored.body;
          delivered.metadata = { ...delivered.metadata, edited: true };
        }
        if (!(await awaitNoOpenTransaction(connection))) {
          throw new Error('Timed out waiting for the message database transaction');
        }
        let openedDeliveries: PreparedWebhookDelivery[] = [];
        const row = await connection.transaction(async manager => {
          const repository = manager.getRepository(Message);
          const metadata = await updateMessageMetadata(
            repository,
            { id: rowId, engineRef: isRequestedRow() },
            current => {
              const { reactions, edited } = current;
              const media = current.media as { data?: string; archived?: boolean } | undefined;
              // A hook may have taken the rest out of the message.
              const kept = { ...(media?.data || media?.archived ? { media } : {}), reactions, edited };
              return mergeSentMetadata(kept, delivered.metadata ?? {});
            },
            { chatId, chatName, author, from, to, body: delivered.body, type, direction, engineRef },
          );
          if (!metadata) return null;
          const taken = await repository.findOneByOrFail({ id: rowId });
          if (prepared.length > 0) {
            // They were made before the edit of the row was known, and the sweep sends them as they stand here.
            if (taken.metadata?.edited) {
              for (const item of prepared) {
                item.baseData = editedMessagePayload(item.baseData, taken.body);
                item.outboxRow.payload = item.baseData;
              }
            }
            openedDeliveries = (await this.webhookService.openPreparedDeliveries(prepared, manager)) ?? [];
          }
          return taken;
        });
        // A read of the row carries no engine ref.
        if (row) Object.assign(delivered, row, { engineRef });
        return row ? openedDeliveries : undefined;
      });
    } finally {
      writes.close();
    }
  }

  /**
   * Write a revoke, edit, reaction or ack that arrived before the message's row existed onto the row
   * just inserted: its own write matched no row then. Queued on the message's mutation chain, so it
   * lands after any edit already queued, and a revoke wins over the rest. A change arriving after the
   * insert finds the row itself. Reactions are only stored here; their event already went out. A row
   * inserted cleared is cleared again, in case a change raced the insert, without announcing it:
   * `message:persisted` already carried it cleared. Where the insert lost, a pending revoke announces the
   * row it clears, which an earlier revoke may have cleared and announced already, and a revoke event still
   * waiting for its own row read when the insert lands announces it once more: a consumer may see the
   * cleared row more than once under the same id.
   *
   * `lostInsert`, set when the delivery's insert lost to a row under the id or failed, says what the delivery
   * claims to be. A row under the id may be the message itself (an attempt committed before its error) or
   * another message's (an id reused from another chat): the changes go to it only if it is the message. The
   * judgement is the first step of the slot taken on the chain here, not a read ahead of it, so a change
   * of the message that arrives while the row is read queues behind the write instead of being
   * overwritten by it. A row that cannot be read, and a write the database refuses, keep the changes to be
   * judged and written once it answers (see ParkedChange); none is written to a row nobody could read.
   *
   * `message` is the delivery as the engine reported it: a change held for it was judged against that, and its
   * row keeps it as its engine ref when a handler filed the row under another chat, side or author. A row from
   * before engine refs were kept is judged by its own columns: a message of the chat a handler filed the delivery
   * under may hold the same id there.
   */
  private applyChangesMadeInFlight(
    id: string,
    message: Pick<IncomingMessage, 'id' | 'chatId' | 'fromMe' | 'author'>,
    pending: InFlightEntry,
    insertedCleared = false,
    lostInsert?: MutationSource,
    unrevokedOnly = false,
    inserted?: Pick<Message, 'id'>,
  ): void {
    const waMessageId = message.id;
    // The row this commit inserted is the message's own: its changes go to it by its key, with no read.
    const own = lostInsert ? undefined : { rowId: inserted?.id };
    const slots = heldSlots(pending, message, !insertedCleared, unrevokedOnly, own);
    if (!slots) return;
    const engine = this.engines.get(id);
    this.mutationProjector.enqueueMessageMutation(id, waMessageId, async () => {
      if (lostInsert) {
        const verdict = await this.mutationProjector.storedRowVerdict(id, waMessageId, lostInsert);
        if (verdict.reason) {
          this.logger.warn('Not applying the changes of a message to the stored message that holds its id', {
            sessionId: id,
            messageId: waMessageId,
            reason: verdict.reason,
          });
          return;
        }
        // A row that cannot be read may be the message's (an attempt that committed before its error) or another
        // chat's: nothing is written to it, and nothing is dropped, until a read tells which.
        if (verdict.unread)
          return this.recoveryPark.parkChange(id, waMessageId, slots, unreadRowError(verdict), engine);
        // No row: the commit did not land, and nothing is left to change.
        if (!verdict.exists) return;
      }
      const announce = engine !== undefined && this.isOwnedLive(id, engine);
      await this.recoveryPark.runOrPark(id, waMessageId, slots, announce, engine);
    });
  }

  /**
   * A forward of a message the gateway holds no row for stores a placeholder of type 'forward', the only writer of
   * that type, because the send path has nothing but the engine id to go on. When that row takes the id first, the
   * own-send echo, which carries the forwarded type, caption and media marker, loses its insert and lands here: its
   * content replaces the placeholder and the row is announced again. Status is left alone, an ack may have advanced
   * it, and so is an edit that reached the message while its insert was running. Must run on the message's mutation
   * chain. Never rejects.
   */
  private async replaceForwardPlaceholder(
    id: string,
    echoRow: Message,
    source: MutationSource,
    entry: InFlightEntry,
  ): Promise<void> {
    const { waMessageId, type, metadata } = echoRow;
    const echo: ForwardEcho = { waMessageId, type, body: entry.editedBody ?? echoRow.body, metadata };
    if (!waMessageId || type === 'revoked') return;
    try {
      await this.replaceForwardPlaceholderOnce(id, echo, source);
    } catch (err) {
      // Kept rather than lost: the row would stay a bodyless forward for good. Guarded by the type, so it runs late safely.
      if (isDatabaseUnavailable(err)) {
        const key = keptInboundKey(id, waMessageId, 'forward');
        return this.recoveryPark.keepInbound(
          key,
          id,
          waMessageId,
          JSON.stringify({ echo, source }),
          'forward',
          waMessageId,
        );
      }
      this.logger.error(`Failed to replace the forward placeholder of ${waMessageId}`, String(err));
    }
  }

  /** One try of a forward placeholder's replace (see replaceForwardPlaceholder); throws when the database fails. */
  async replaceForwardPlaceholderOnce(id: string, echo: ForwardEcho, source: MutationSource): Promise<void> {
    const { waMessageId, type, body, metadata } = echo;
    const placeholder = await this.messageRepository.findOne({
      where: { sessionId: id, waMessageId, type: 'forward' },
      select: { id: true },
    });
    if (!placeholder) return;
    const reason = await this.mutationProjector.foreignRowReason(id, waMessageId, source);
    if (reason) {
      this.logger.warn('Not replacing the forward placeholder with a message that is not the one it holds', {
        sessionId: id,
        messageId: waMessageId,
        reason,
      });
      return;
    }
    // Before the type flips, so a merge that fails leaves the placeholder as it was, not a typed row without its media.
    // The placeholder read above, by its key, so a row stored under the id since is not the one replaced.
    if (metadata) {
      await updateMessageMetadata(this.messageRepository, { id: placeholder.id }, current =>
        mergeSentMetadata(current, metadata),
      );
    }
    const replaced = await this.messageRepository.update({ id: placeholder.id, type: 'forward' }, { type, body });
    if (replaced?.affected) await this.announceChangedRow(id, waMessageId);
  }

  /**
   * Hand a stored row whose text an edit changed to `message:persisted` again, as `revokeRow` does for a
   * cleared one, so a plugin keeping a copy keyed by the row id follows the edit. Re-read, so the payload carries
   * the edited marker. Never rejects.
   */
  async announceChangedRow(sessionId: string, waMessageId: string): Promise<void> {
    try {
      const row = await this.messageRepository.findOne({ where: { sessionId, waMessageId } });
      if (!row) return;
      void this.hookManager
        .execute('message:persisted', { sessionId, message: row }, { sessionId, source: 'SessionService' })
        .catch(() => undefined);
    } catch (err) {
      this.logger.warn('Failed to read an edited message for message:persisted', {
        sessionId,
        messageId: waMessageId,
        error: String(err),
      });
    }
  }

  /** Fan an accepted inbound message out: `message:persisted` plugin hook, webhook, websocket emit. */
  private async dispatchInboundMessage(
    id: string,
    finalMessage: InboundMessageData,
    outcome: InboundPersistOutcome,
    entry: InFlightEntry,
  ): Promise<void> {
    const { dbMessage, persisted, prepared, openedDeliveries, preparedCommitted, preparedSnapshot, retriedDup } =
      outcome;
    // Fire-and-forget: a plugin handler must never break the receive path. Both engine adapters
    // (wwjs `message` and Baileys `upsert`) converge on this persist, so one emit covers inbound.
    // The built-in FTS search provider is DB-synced and does NOT consume this; it exists for
    // plugin providers (Spec 2) + general use.
    // Gate ONLY the hook on `persisted`: on a non-unique insert error (transient SQLITE_BUSY /
    // lock-timeout / connection drop) the row was never stored and `dbMessage.id` is undefined,
    // so emitting `message:persisted` would hand plugins an id-less payload for a row that isn't
    // in the DB. The webhook/WS dispatch below stays fail-open: a real inbound message must
    // never be dropped on a transient DB failure; only the hook requires a durable row.
    if (persisted) {
      void this.hookManager
        .execute(
          'message:persisted',
          { sessionId: id, message: persistedRow(dbMessage, entry) },
          { sessionId: id, source: 'SessionService' },
        )
        .catch(() => undefined);

      // Fire-and-forget for the same reason as the hook above: the receive path must not wait on
      // storage. Gated on `persisted` because the archive updates the row by id, and on a failed
      // insert there is no row to point at the file. A no-op unless archiving is enabled.
      void this.getChatMediaArchive()
        ?.archive(dbMessage)
        .catch(() => undefined);
    }

    const engineRef = dbMessage.engineRef ?? null;
    const announced = withChangesMadeInFlight(finalMessage, entry);
    const currentSnap = snapshotInFlight(entry);
    if (!announced) {
      if (preparedCommitted && openedDeliveries?.length) {
        await this.webhookService.cancelPreparedDeliveries?.(openedDeliveries);
      } else if (retriedDup) {
        await this.webhookService.closePendingDeliveriesForMessage?.(
          id,
          finalMessage.id,
          ownCopiesPredicate(this.lidMappingStore, finalMessage, engineRef),
        );
      }
      return;
    }
    // Dispatch to webhooks with potentially modified message (fire-and-forget so HTTP/retries never
    // stall the per-chat commit queue).
    if (preparedCommitted) {
      if (preparedSnapshot && sameInFlightSnapshot(preparedSnapshot, currentSnap)) {
        if (prepared && prepared.length > 0) void this.webhookService.dispatchPreparedDeliveries(prepared);
      } else {
        const reconciled = await this.webhookService.reconcilePreparedDeliveries(
          prepared ?? [],
          id,
          'message.received',
          announced,
          openedDeliveries,
          undefined,
          engineRef,
        );
        if (reconciled.length > 0) void this.webhookService.dispatchPreparedDeliveries(reconciled);
      }
    } else if (retriedDup && prepared !== undefined) {
      if (preparedSnapshot && sameInFlightSnapshot(preparedSnapshot, currentSnap)) {
        if (prepared.length > 0) {
          await this.webhookService.openPreparedDeliveries(prepared);
          void this.webhookService.dispatchPreparedDeliveries(prepared);
        }
      } else {
        const reconciled = await this.webhookService.reconcilePreparedDeliveries(
          prepared,
          id,
          'message.received',
          announced,
          undefined,
          undefined,
          engineRef,
        );
        if (reconciled.length > 0) void this.webhookService.dispatchPreparedDeliveries(reconciled);
      }
    } else {
      this.dispatchMessage(id, 'message.received', announced, engineRef);
    }
    // Autoreply rules ride the same at-most-once dispatch (the insert oracle above dedupes engine
    // re-fires) and stay fail-open like the webhook: a broken rule must never break the receive path.
    void this.automationRules?.evaluateInbound(id, announced).catch(() => undefined);
    // Emit real-time event to WebSocket clients
    this.eventsGateway.emitMessage(id, announced);
  }

  /** Per-chat, in-order stage of `handleOwnSendEcho`: persist, then dispatch `message.sent`. */
  private async commitOwnSendEcho(
    id: string,
    engine: IWhatsAppEngine,
    finalMessage: InboundMessageData,
    entry: InFlightEntry,
    identity: EngineEnvelope,
  ): Promise<void> {
    // `continue: false` is not read here, for the same reason as the message:received path
    // above: the send has already happened, so a plugin can stop the handler chain but cannot
    // un-send it. Skipping the persist below dropped the operator's own outgoing message from
    // history and from `message.sent` webhooks.

    // Persist the outgoing message so local history reflects sends composed on a linked phone
    // (message_create is the ONLY event those produce). It also fires for API-originated sends,
    // which the REST send path persists itself; the UNIQUE(sessionId, waMessageId) index is
    // the atomic dedup oracle between the two writers: the loser skips its insert, and
    // persistSentState additionally drops its redundant PENDING row when the echo won. The
    // webhook/WS dispatch below is identical whether the insert won, lost, or failed: the
    // message.sent contract is unchanged.
    await this.turns.waitForInFlightChanges(id, finalMessage.id);
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping own-send echo commit because engine retired or ownership was lost', {
        sessionId: id,
        ...(finalMessage.id ? { messageId: finalMessage.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'outbound_echo_commit_dropped',
      });
      return;
    }
    const outgoing: IncomingMessage = finalMessage;
    const metadata = buildMessageMetadata(outgoing, true);

    // The ephemeral opt-out gates STORAGE only (mirrors onMessage); the live dispatch below
    // is today's contract and stays.
    const mayPersist =
      resolveFeatureFlags(this.configService).storeEphemeralMessages ||
      !(outgoing.ephemeralDuration && outgoing.ephemeralDuration > 0);

    // An echo row is outgoing and keeps no author whatever a hook says: only its chat, `from` and `to` can differ.
    const engineRef = engineRefFor(
      { chatId: identity.chatId, direction: MessageDirection.OUTGOING },
      { chatId: outgoing.chatId, direction: MessageDirection.OUTGOING },
      endsRewritten(identity, outgoing),
    );
    let rowMarked = false;
    let prepared: PreparedWebhookDelivery[] | undefined;
    let openedDeliveries: PreparedWebhookDelivery[] | undefined;
    let preparedSnapshot: InFlightMutationSnapshot | undefined;
    let preparedCommitted = false;
    let dupPrepared = false;
    let retriedDup = false;
    if (mayPersist) {
      const dbMessage = this.messageRepository.create({
        sessionId: id,
        waMessageId: storableWaMessageId(outgoing.id),
        chatId: outgoing.chatId,
        from: outgoing.from,
        to: outgoing.to,
        body: outgoing.body,
        type: outgoing.type,
        direction: MessageDirection.OUTGOING,
        timestamp: outgoing.timestamp,
        status: MessageStatus.SENT,
        metadata,
        engineRef,
      });
      // The hook chain above is async; a delete()/teardown can retire this engine while it
      // awaits. Re-check liveness so a late continuation can't persist an orphan row
      // (mirrors onMessage).
      if (!this.isOwnedLive(id, engine)) {
        this.logger.warn('Dropping own-send echo persist before insert because engine retired or ownership was lost', {
          sessionId: id,
          ...(outgoing.id ? { messageId: outgoing.id } : {}),
          reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
          action: 'outbound_echo_persist_dropped',
        });
        return;
      }
      let insertedCleared = applyHeldChanges(dbMessage, entry);
      let lookupFailed = false;
      if (this.canTransactWithOutbox()) {
        const prep = await this.prepareTransactionalDeliveries(
          id,
          engine,
          'message.sent',
          outgoing,
          entry,
          dbMessage,
          insertedCleared,
        );
        if (prep.stale) {
          this.logger.warn(
            'Dropping own-send echo persist during outbox prepare because engine retired or ownership was lost',
            {
              sessionId: id,
              ...(outgoing.id ? { messageId: outgoing.id } : {}),
              reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
              action: 'outbound_echo_prepare_dropped',
            },
          );
          return;
        }
        insertedCleared = prep.insertedCleared;
        lookupFailed = prep.failed;
        if (!lookupFailed) {
          prepared = prep.prepared;
          preparedSnapshot = prep.snapshot;
        }
      }
      // A unique violation means the REST send path already persisted this API-originated
      // send: the dedup oracle working as intended, not an error. Any other failure (after the
      // one transient retry) fails open, so a real send is never dropped on a DB fault. Webhooks
      // that could not be read do not cost the row either: it is inserted with no outbox row, as
      // on the inbound path, and the live dispatch below reads them again.
      const deliveries = lookupFailed ? [] : prepared;
      const claim = claimOf(identity);
      const outcome = await this.storeDelivery(
        id,
        engine,
        dbMessage,
        'outgoing',
        claim,
        entry,
        deliveries,
        async () => {
          await this.turns.waitForInFlightChanges(id, outgoing.id);
          insertedCleared = applyHeldChanges(dbMessage, entry) || insertedCleared;
        },
      );
      await this.turns.waitForInFlightChanges(id, outgoing.id);
      const engineMessage = { ...identity, id: outgoing.id };
      if (!this.isOwnedLive(id, engine)) {
        this.logger.warn(
          'Engine retired or ownership lost after own-send echo insert; settling without live dispatch',
          {
            sessionId: id,
            ...(outgoing.id ? { messageId: outgoing.id } : {}),
            reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
            landed: outcome.landed,
            action: 'outbound_echo_post_insert_retired',
          },
        );
        await this.onSettleOnRetire(id, 'message.sent', outgoing, entry, outcome, prepared, identity);
        return;
      }
      if (outcome.landed === 'stale') {
        this.logger.warn('Dropping own-send echo after stale insert outcome', {
          sessionId: id,
          ...(outgoing.id ? { messageId: outgoing.id } : {}),
          reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
          action: 'outbound_echo_insert_stale_dropped',
        });
        return;
      }
      // The REST writer may have won either attempt; its row still takes the echo's pending changes.
      if (outcome.landed === 'dup') {
        retriedDup = outcome.retried;
        dupPrepared = prepared !== undefined;
        this.applyChangesMadeInFlight(id, engineMessage, entry, false, claim);
        // A delivery that came deleted clears that row, as a revoke does, once the row proves to be the message.
        if (outgoing.type === 'revoked') void this.ackRevoke.recordRevoke(id, outgoing.id, claim);
        // That row may be older than this delivery and edited since, the edit still being written: announced once the
        // changes queued for the message have run, with the mark they left.
        rowMarked = await new Promise<boolean>(resolve =>
          this.mutationProjector.enqueueMessageMutation(id, outgoing.id, async () => {
            await this.replaceForwardPlaceholder(id, dbMessage, claim, entry);
            const marked = this.markedEdited.get(id)?.has(outgoing.id) === true;
            const foreign = marked && (await this.mutationProjector.foreignRowReason(id, outgoing.id, claim));
            resolve(marked && !foreign);
          }),
        );
      }
      if (outcome.landed === 'yes') {
        if (prepared !== undefined && !outcome.rowOnly) {
          openedDeliveries = outcome.openedDeliveries ?? [];
          preparedCommitted = true;
        }
        // The id had no row, so a mark remembered for it was of a row removed since. An edit of the row a request for
        // the file wrote is among the changes below, which remember it again.
        this.markedEdited.get(id)?.delete(outgoing.id);
        this.applyChangesMadeInFlight(id, engineMessage, entry, insertedCleared, undefined, false, dbMessage);
        // Fire-and-forget, mirroring onMessage: plugin providers (search etc.) see phone-
        // composed sends exactly like API sends.
        void this.hookManager
          .execute(
            'message:persisted',
            { sessionId: id, message: persistedRow(dbMessage, entry) },
            { sessionId: id, source: 'SessionService' },
          )
          .catch(() => undefined);

        // Archive this send's media, mirroring onMessage. This is the ONLY path a phone-composed
        // send takes, so the REST-side chokepoint would never see it. Opt-in twice over
        // (CHAT_MEDIA_ARCHIVE_ENABLED + _OUTBOUND) and a no-op otherwise; archive() itself
        // refuses a row that is already archived, so the REST writer racing us costs at most one
        // duplicate file write, which archive() deletes because the first pointer wins.
        if (this.configService?.get<boolean>('chatMedia.archiveOutbound', false) === true) {
          void this.getChatMediaArchive()
            ?.archive(dbMessage)
            .catch(() => undefined);
        }
      }
      // A commit can land before its error and the row stored alone after it fail: that row, if it is the
      // message's, still takes the changes that arrived in flight.
      if (outcome.landed === 'failed') {
        this.recoveryPark.keepReceivedRow(id, dbMessage, 'outgoing', outcome.error);
        this.applyChangesMadeInFlight(id, engineMessage, entry, false, claim);
      }
    }

    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping own-send echo dispatch because engine retired or ownership was lost', {
        sessionId: id,
        ...(finalMessage.id ? { messageId: finalMessage.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'outbound_echo_dispatch_dropped',
      });
      if (preparedCommitted && openedDeliveries?.length) {
        if (entry?.revokeAnnounced) {
          await this.webhookService.cancelPreparedDeliveries?.(openedDeliveries);
        } else if (entry?.revoked) {
          await this.webhookService.reconcilePreparedDeliveries?.(
            openedDeliveries,
            id,
            'message.sent',
            deletedPlaceholder(outgoing),
            openedDeliveries,
            undefined,
            engineRef,
          );
        }
      } else if (retriedDup) {
        const predicate = ownCopiesPredicate(this.lidMappingStore, finalMessage, engineRef);
        if (entry?.revokeAnnounced) {
          await this.webhookService.closePendingDeliveriesForMessage?.(id, finalMessage.id, predicate);
        } else if (entry?.revoked) {
          await this.webhookService.redactPendingDeliveriesForMessage?.(id, finalMessage.id, predicate);
        }
      }
      return;
    }
    const sent = withChangesMadeInFlight(finalMessage, entry, rowMarked);
    const currentSnap = snapshotInFlight(entry, rowMarked);
    if (!sent) {
      if (preparedCommitted && openedDeliveries?.length) {
        await this.webhookService.cancelPreparedDeliveries?.(openedDeliveries);
      } else if (retriedDup) {
        await this.webhookService.closePendingDeliveriesForMessage?.(
          id,
          finalMessage.id,
          ownCopiesPredicate(this.lidMappingStore, finalMessage, engineRef),
        );
      }
      return;
    }
    if (preparedCommitted) {
      if (preparedSnapshot && sameInFlightSnapshot(preparedSnapshot, currentSnap)) {
        if (prepared && prepared.length > 0) void this.webhookService.dispatchPreparedDeliveries(prepared);
      } else {
        const reconciled = await this.webhookService.reconcilePreparedDeliveries(
          prepared ?? [],
          id,
          'message.sent',
          sent,
          openedDeliveries,
          undefined,
          engineRef,
        );
        if (reconciled.length > 0) void this.webhookService.dispatchPreparedDeliveries(reconciled);
      }
    } else if (dupPrepared && prepared !== undefined) {
      if (preparedSnapshot && sameInFlightSnapshot(preparedSnapshot, currentSnap)) {
        if (prepared.length > 0) {
          await this.webhookService.openPreparedDeliveries(prepared);
          void this.webhookService.dispatchPreparedDeliveries(prepared);
        }
      } else if (retriedDup) {
        const reconciled = await this.webhookService.reconcilePreparedDeliveries(
          prepared,
          id,
          'message.sent',
          sent,
          undefined,
          undefined,
          engineRef,
        );
        if (reconciled.length > 0) void this.webhookService.dispatchPreparedDeliveries(reconciled);
      } else {
        this.dispatchMessage(id, 'message.sent', sent, engineRef);
      }
    } else {
      this.dispatchMessage(id, 'message.sent', sent, engineRef);
    }
    // Emit real-time event to WebSocket clients (as message.sent, not message.received)
    this.eventsGateway.emitMessageSent(id, sent);
  }
}
