import { Repository } from 'typeorm';
import { Message } from '../message/entities/message.entity';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';
import { awaitNoOpenTransaction } from '../../common/utils/shared-connection';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { LoggerService } from '../../common/services/logger.service';
import { SessionOwnershipService, nodeOwnsSession } from './session-ownership.service';
import { IWhatsAppEngine, IncomingMessage, InboundTicket } from '../../engine/interfaces/whatsapp-engine.interface';
import { deferred, InboundRoom, roomState, type RoomState } from './inbound-room';
import { judgeStoredRow } from './message-row-judgement';
import {
  mutationTargetsForeignRow,
  mutationTargetsForeignRowPersisted,
  type MutationSource,
} from './message-mutation-guard';
import {
  arrive,
  claimOf,
  deletedPlaceholder,
  quoteOf,
  refOf,
  type InFlightDelivery,
  type InFlightEntry,
  type InboundMessageData,
} from './message-projector-types';

/**
 * A message admitted on arrival (PostgreSQL only): its place in the chat's hook and commit order, its
 * claim on the session's room when it downloads media, and its in-flight entry, so a change that
 * targets it before its emit is kept for its row.
 */
export class InboundTurn implements InboundTicket {
  state: 'pending' | 'emitted' | 'dropped' = 'pending';
  /** The commit to run in the chat's turn, or null when the message will not be emitted. */
  readonly outcome = deferred<(() => Promise<void>) | null>();
  readonly emitted = deferred<void>();
  /** Resolved once every earlier message of the chat was emitted or dropped: the hook may start. */
  readonly hookGate = deferred<void>();
  private preparing?: Promise<void>;

  constructor(
    readonly engine: IWhatsAppEngine,
    public entry: InFlightEntry,
    private readonly room?: InboundRoom,
    readonly s?: RoomState,
    readonly messageId?: string,
  ) {}

  get revoked(): boolean {
    return this.entry.revoked === true;
  }

  /** A cross-form repeat inherits changes only once its directory comparison has finished. */
  prepareIdentity(pending: Promise<void>): void {
    this.preparing = Promise.race([pending, this.outcome.promise.then(() => undefined)]);
  }

  // A message revoked before its download needs none: its row is stored cleared.
  reserve(): boolean | Promise<boolean> {
    if (!this.s || !this.room || this.state === 'dropped') return false;
    if (this.preparing) {
      const preparing = this.preparing;
      return preparing.then(() => {
        if (this.preparing === preparing) this.preparing = undefined;
        return this.reserve();
      });
    }
    if (this.entry.revoked) return this.giveUp();
    return this.s.granted || this.room.wait(this.s).then(granted => granted && !this.entry.revoked);
  }

  /** Leave the room's queue, if still in it: once admitted, the claim passes the slot straight on. */
  giveUp(): false {
    if (this.s && !this.s.granted) {
      this.s.abandoned = true;
      this.s.grant.resolve(false);
    }
    return false;
  }

  holdUntil(p: Promise<unknown>): void {
    this.s?.holds.push(p.catch(() => undefined));
  }

  emit(job: () => Promise<void>): void {
    if (this.state !== 'pending') return;
    this.state = 'emitted';
    this.emitted.resolve();
    this.outcome.resolve(job);
  }

  drop(): void {
    if (this.state !== 'pending') return;
    this.state = 'dropped';
    this.outcome.resolve(null);
    this.emitted.resolve();
    this.giveUp();
  }
}

/**
 * Coordinates per-chat hook/commit arrival ordering, PostgreSQL inbound admission rooms/tickets,
 * and in-flight message tracking while hook chains or cross-form identity lookups are underway.
 */
export class InboundTurnCoordinator {
  // Serializes the insert and dispatch of each chat's messages, by `${sessionId}:${chatId}`: hook
  // chains finish in any order, but a chat's rows, websocket events and webhooks follow arrival.
  readonly chatCommits: KeyedMutationQueue;

  // PostgreSQL only: a chat's `message:received` / `message:sent` chains start in arrival order, each
  // once every earlier admitted message of the chat was emitted or dropped (see admitInbound).
  private readonly chatEmits: KeyedMutationQueue;

  // Per session, not per engine: a replaced engine's payloads still waiting for their rows keep
  // counting, so a reconnect cannot multiply the room.
  readonly rooms = new Map<string, InboundRoom>();

  // Admitted messages not yet committed, by session, so retiring an engine can release its own.
  readonly tickets = new Map<string, Set<InboundTurn>>();

  // Accepted inbound commits and status ingests currently running per session, drained boundedly on stop/shutdown.
  private readonly inFlightCommits = new Map<string, Set<Promise<void>>>();

  // Messages not yet written, by `${sessionId}:${waMessageId}`: inbound ones from the start of their
  // `message:received` chain, own-send echoes from the start of their `message:sent` chain, each until
  // its commit (which may wait behind earlier messages of the chat) ends. A handler that quotes the
  // message reads it from here, and a revoke, edit or ack landing meanwhile finds no row to update: it
  // is recorded here and applied once the row is written (see applyChangesMadeInFlight).
  // On PostgreSQL the entry exists from the message's arrival (admitInbound), before its emit.
  readonly inboundInFlight = new Map<string, InFlightEntry>();

  constructor(
    private readonly messageRepository: Repository<Message>,
    private readonly engines: EngineRegistry,
    private readonly logger: LoggerService,
    private readonly lidMappingStore?: LidMappingStoreService,
    private readonly ownership?: SessionOwnershipService,
  ) {
    this.chatCommits = new KeyedMutationQueue((key, err) => {
      this.logger.error(`Unexpected failure committing a message: ${key}`, String(err));
    });
    this.chatEmits = new KeyedMutationQueue((key, err) => {
      this.logger.error(`Unexpected failure ordering a message: ${key}`, String(err));
    });
  }

  private isOwnedLive(id: string, engine: IWhatsAppEngine): boolean {
    return this.engines.isLive(id, engine) && nodeOwnsSession(this.ownership, id);
  }

  resolveTurn(ticket?: InboundTicket): InboundTurn | undefined {
    return ticket instanceof InboundTurn ? ticket : undefined;
  }

  onEngineRetire(id: string, engine: IWhatsAppEngine): void {
    for (const t of this.tickets.get(id) ?? []) {
      if (t.engine === engine) {
        if (t.state === 'pending') {
          this.logger.warn('Dropping pending inbound turn on engine retirement', {
            sessionId: id,
            ...(t.messageId ? { messageId: t.messageId } : {}),
            reason: 'engine_retired',
            action: 'inbound_turn_dropped',
          });
        }
        t.drop();
      }
    }
    this.deleteRoomIfIdle(id);
  }

  /**
   * Admit a message as it arrives (see EngineEventCallbacks.admitInbound), synchronously, in arrival
   * order. The engine passes the ticket to its emit or drops it. Each admitted message of a chat
   * starts its hook chain and is committed in this order, and changes that target it before its emit
   * are recorded on its in-flight entry. One that downloads media asks the session's room for a slot
   * now, granted in arrival order and held until its row is written.
   */
  admitInbound(
    id: string,
    engine: IWhatsAppEngine,
    a: { id: string; chatId: string; needsRoom: boolean; status: boolean; fromMe?: boolean; author?: string },
  ): InboundTicket | undefined {
    if (!this.isOwnedLive(id, engine)) {
      this.logger.warn('Dropping inbound admission for retired or unowned engine', {
        sessionId: id,
        ...(a.id ? { messageId: a.id } : {}),
        reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
        action: 'inbound_admit_dropped',
      });
      return undefined;
    }
    const key = a.status || !a.id ? null : `${id}:${a.id}`;
    let entry: InFlightEntry = {};
    if (key) {
      entry = this.inboundInFlight.get(key) ?? entry;
      this.inboundInFlight.set(key, entry);
      // From the arrival, so a change that reaches the message while it downloads media is held to the rule
      // of the row it will become. Only when the engine says whose message it is: a guessed direction
      // would refuse the account's own change.
      if (a.fromMe !== undefined) entry.ref ??= refOf({ chatId: a.chatId, fromMe: a.fromMe, author: a.author });
    }
    entry.holders = (entry.holders ?? 0) + 1;
    const room = a.needsRoom ? this.room(id) : undefined;
    const source: MutationSource = { kind: 'edit', chatId: a.chatId, fromMe: a.fromMe, author: a.author };
    const separate = entry.ref && mutationTargetsForeignRow(entry.ref, source) !== null;
    const scoped: InFlightEntry = separate
      ? { ref: a.fromMe === undefined ? undefined : refOf({ chatId: a.chatId, fromMe: a.fromMe, author: a.author }) }
      : entry;
    const t = new InboundTurn(engine, scoped, room, room && roomState(), a.id || undefined);
    let set = this.tickets.get(id);
    if (!set) this.tickets.set(id, (set = new Set()));
    set.add(t);
    const finish = (): void => {
      if (entry.holders) entry.holders--;
      if (key && !entry.holders && this.inboundInFlight.get(key) === entry) this.inboundInFlight.delete(key);
      if (!entry.holders) this.announceHeld(entry);
      set.delete(t);
      if (!set.size && this.tickets.get(id) === set) this.tickets.delete(id);
      t.s?.done.resolve();
    };
    if (a.status) {
      void t.outcome.promise.then(finish);
    } else {
      const chatKey = `${id}:${a.chatId}`;
      this.chatEmits.enqueue(chatKey, () => {
        t.hookGate.resolve();
        return t.emitted.promise;
      });
      this.chatCommits.enqueue(chatKey, async () => {
        try {
          const job = await t.outcome.promise;
          if (job) await job();
        } finally {
          finish();
        }
      });
    }
    if (room && t.s) {
      void room.request(t.s).then(() => {
        if (!this.engines.has(id)) this.deleteRoomIfIdle(id);
      });
    }
    if (key && separate && this.lidMappingStore) {
      const pending = this.changeInFlight(id, a.id, source, (needsRow, shared) => {
        if (!this.isOwnedLive(id, engine) || t.state === 'dropped') {
          this.logger.warn('Dropping in-flight identity resolution for retired or dropped inbound turn', {
            sessionId: id,
            ...(a.id ? { messageId: a.id } : {}),
            reason:
              t.state === 'dropped'
                ? 'turn_dropped'
                : this.engines.isLive(id, engine)
                  ? 'ownership_lost'
                  : 'engine_retired',
            action: 'inbound_identity_dropped',
          });
          return;
        }
        if (shared && !needsRow) {
          t.entry = shared;
          if (shared.revoked) t.giveUp();
        }
      });
      // A revoke queued during the directory read must reach the ticket before its download starts.
      if (pending) t.prepareIdentity(pending.then(() => this.waitForInFlightChanges(id, a.id)));
    }
    return t;
  }

  private room(id: string): InboundRoom {
    let room = this.rooms.get(id);
    if (!room) this.rooms.set(id, (room = new InboundRoom()));
    return room;
  }

  deleteRoomIfIdle(id: string): void {
    if (this.rooms.get(id)?.idle) this.rooms.delete(id);
  }

  /**
   * Start a message's hook chain: at once without a turn. With one, once every earlier admitted
   * message of the chat was emitted or dropped, so hooks start in arrival order. A message revoked
   * before then skips its hooks, as its content is gone, and an edit made before then reaches them.
   * A delivery of content checks for a stored tombstone before either hook; one that came deleted
   * reaches them cleared. An unavailable database keeps the delivery, as the storage path does.
   */
  startHookChain(
    id: string,
    engine: IWhatsAppEngine,
    turn: InboundTurn | undefined,
    messageData: InboundMessageData,
    delivery: InFlightDelivery,
    quoteOwner: object,
    run: (message: InboundMessageData) => Promise<InboundMessageData>,
  ): Promise<InboundMessageData | null> {
    const checked = async (): Promise<InboundMessageData | null> => {
      let data = messageData;
      if (data.id && data.type !== 'revoked') {
        try {
          const connection = this.messageRepository.manager?.connection;
          if (connection && !(await awaitNoOpenTransaction(connection))) {
            throw new Error('Timed out waiting for the message database transaction');
          }
          // The unique message key bounds this read. A tombstone outlives this projector and any engine copy.
          const row = await this.messageRepository.findOne({
            where: { sessionId: id, waMessageId: data.id, type: 'revoked' },
            select: { type: true, chatId: true, direction: true, author: true, engineRef: true, from: true, to: true },
          });
          if (
            row?.type === 'revoked' &&
            !(
              await judgeStoredRow(
                row,
                data.id,
                claimOf(data),
                this.lidMappingStore ? jid => this.lidMappingStore!.findPhoneForLid(jid) : undefined,
              )
            ).reason
          ) {
            data = deletedPlaceholder(data);
          }
        } catch (error) {
          // Preserve the receive path's fail-open behavior when storage is unavailable.
          this.logger.warn('Failed to read the stored message before its hooks; keeping the delivery', {
            sessionId: id,
            messageId: data.id,
            error: String(error),
          });
        }
      }
      if (!this.isOwnedLive(id, engine)) {
        this.logger.warn('Dropping inbound hook chain for retired or unowned engine', {
          sessionId: id,
          ...(data.id ? { messageId: data.id } : {}),
          reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
          action: 'inbound_hook_dropped',
        });
        return null;
      }
      let result: Promise<InboundMessageData> | null = null;
      const preparing = this.changeInFlight(id, data.id, claimOf(data), (needsRow, pending) => {
        if (!this.isOwnedLive(id, engine)) {
          this.logger.warn('Dropping inbound hook preparation for retired or unowned engine', {
            sessionId: id,
            ...(data.id ? { messageId: data.id } : {}),
            reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
            action: 'inbound_hook_prepare_dropped',
          });
          return;
        }
        // A reused id from another identity keeps its own scalar changes, never the first delivery's.
        delivery.entry = pending && !needsRow ? pending : { ref: refOf(data) };
        arrive(delivery.entry, delivery);
        const skipHooks = turn && delivery.entry.revoked && messageData.type !== 'revoked';
        if (data.type === 'revoked') this.holdRevoked(id, delivery.entry);
        if (pending && !needsRow) {
          if (pending.revoked) data = deletedPlaceholder(data);
          else if (pending.editedBody !== undefined) data.body = pending.editedBody;
          if (skipHooks) {
            result = Promise.resolve(data);
            return;
          }
          pending.quote = quoteOf(data);
          pending.quoteOwner = quoteOwner;
        }
        // Start the hook in this preparation turn, but never make preparation wait for the hook.
        result = run(data);
      });
      if (preparing) await preparing;
      return result;
    };
    if (!turn) return checked();
    return turn.hookGate.promise.then(async () => {
      await this.waitForInFlightChanges(id, messageData.id);
      if (!this.isOwnedLive(id, engine)) {
        this.logger.warn('Dropping queued inbound hook chain for retired or unowned engine', {
          sessionId: id,
          ...(messageData.id ? { messageId: messageData.id } : {}),
          reason: this.engines.isLive(id, engine) ? 'ownership_lost' : 'engine_retired',
          action: 'inbound_hook_gate_dropped',
        });
        return null;
      }
      return checked();
    });
  }

  /** Track an accepted inbound commit or status ingest promise so stop/shutdown can drain it boundedly. */
  trackCommit(sessionId: string, promise: Promise<unknown>): void {
    let set = this.inFlightCommits.get(sessionId);
    if (!set) this.inFlightCommits.set(sessionId, (set = new Set()));
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    );
    set.add(tracked);
    void tracked.finally(() => {
      set.delete(tracked);
      if (set.size === 0 && this.inFlightCommits.get(sessionId) === set) {
        this.inFlightCommits.delete(sessionId);
      }
    });
  }

  /** Whether an inbound commit of `sessionId` is in flight. */
  hasSessionCommits(sessionId: string): boolean {
    return this.inFlightCommits.has(sessionId);
  }

  /** Wait up to `timeoutMs` for all in-flight inbound commits of `sessionId` to settle. */
  drainSessionCommits(sessionId: string, timeoutMs: number): Promise<boolean> {
    return this.drainCommits(() => [...(this.inFlightCommits.get(sessionId) ?? [])], timeoutMs, sessionId);
  }

  /** Wait up to `timeoutMs` for all in-flight inbound commits across all sessions to settle. */
  drainAllCommits(timeoutMs: number): Promise<boolean> {
    return this.drainCommits(() => {
      const all: Promise<void>[] = [];
      for (const set of this.inFlightCommits.values()) all.push(...set);
      return all;
    }, timeoutMs);
  }

  private async drainCommits(
    getPending: () => Promise<void>[],
    timeoutMs: number,
    sessionId?: string,
  ): Promise<boolean> {
    let pending = getPending();
    if (pending.length === 0) return true;
    if (timeoutMs <= 0) {
      this.logger.warn('Timed out draining in-flight inbound commits before engine retirement', {
        ...(sessionId ? { sessionId } : {}),
        pendingCount: pending.length,
        timeoutMs,
        action: 'inbound_drain_timeout',
      });
      return false;
    }
    const deadline = Date.now() + timeoutMs;
    while (pending.length > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.logger.warn('Timed out draining in-flight inbound commits before engine retirement', {
          ...(sessionId ? { sessionId } : {}),
          pendingCount: pending.length,
          timeoutMs,
          action: 'inbound_drain_timeout',
        });
        return false;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled) {
        this.logger.warn('Timed out draining in-flight inbound commits before engine retirement', {
          ...(sessionId ? { sessionId } : {}),
          pendingCount: getPending().length,
          timeoutMs,
          action: 'inbound_drain_timeout',
        });
        return false;
      }
      pending = getPending();
    }
    return true;
  }

  /** Queue a message's commit on its chat, or hand it to the turn admitInbound already queued. */
  commitInTurn(id: string, message: IncomingMessage, turn: InboundTurn | undefined, job: () => Promise<void>): void {
    if (turn) {
      if (turn.state !== 'pending') {
        if (turn.state === 'dropped') {
          this.logger.warn('Dropping inbound commit for an already-dropped turn', {
            sessionId: id,
            ...(message.id ? { messageId: message.id } : {}),
            reason: 'turn_dropped',
            action: 'inbound_commit_dropped',
          });
        }
        return;
      }
      let resolveTracked!: () => void;
      this.trackCommit(
        id,
        new Promise<void>(resolve => {
          resolveTracked = resolve;
        }),
      );
      turn.emit(async () => {
        try {
          await job();
        } finally {
          resolveTracked();
        }
      });
      return;
    }
    let resolveTracked!: () => void;
    this.trackCommit(
      id,
      new Promise<void>(resolve => {
        resolveTracked = resolve;
      }),
    );
    this.chatCommits.enqueue(this.chatCommitKey(id, message), async () => {
      try {
        await job();
      } finally {
        resolveTracked();
      }
    });
  }

  /** Record a message as not yet written; a re-fire of the same id keeps the changes recorded so far. */
  trackInFlight(key: string, message: InboundMessageData): InFlightEntry {
    // A message whose id the engine could not read is registered under no key: the empty id would be shared by
    // every such message, and a revoke or ack that names no message would reach all of them.
    if (!message.id) return { ref: refOf(message) };
    const inFlight = this.inboundInFlight.get(key) ?? {
      // The first delivery of an id says whose message it is: a repeat sent from another chat must not
      // take that over from it, or a change aimed through the repeat would be judged by the wrong rule.
      ref: refOf(message),
    };
    // Repeats can commit through different chat spellings, so none may forget the others' changes.
    // A new entry lends no unchecked quote; a repeat keeps only the previous checked quote.
    inFlight.holders = (inFlight.holders ?? 0) + 1;
    this.inboundInFlight.set(key, inFlight);
    return inFlight;
  }

  /** Drop the entry once every delivery sharing it has committed. */
  untrackInFlight(key: string, inFlight: InFlightEntry): void {
    if (inFlight.holders) inFlight.holders--;
    if (!inFlight.holders && this.inboundInFlight.get(key) === inFlight) this.inboundInFlight.delete(key);
    if (!inFlight.holders) this.announceHeld(inFlight);
  }

  /** Every delivery of the message is done, announced or not: what waited to be told after it goes out now. */
  private announceHeld(entry: InFlightEntry): void {
    for (const announce of entry.announceAfter?.splice(0) ?? []) {
      try {
        announce();
      } catch (err) {
        this.logger.error('Failed to announce a change held behind its message', String(err));
      }
    }
  }

  clearQuote(entry: InFlightEntry, owner: object): void {
    if (entry.quoteOwner !== owner) return;
    delete entry.quote;
    delete entry.quoteOwner;
  }

  /**
   * Key of the per-chat commit queue. A slow hook chain for one message must not let a later message
   * of the same chat be stored and announced first, so the insert and dispatch of every message in a
   * chat (inbound and own-send echo alike) run in arrival order. Keyed on the engine's chatId, not
   * on a hook's rewrite.
   */
  private chatCommitKey(id: string, message: IncomingMessage): string {
    return `${id}:${message.chatId}`;
  }

  /**
   * The inbound message a `message:received` chain is carrying, as the chain last rewrote it, from the
   * moment the chain starts until the message's row is written; undefined otherwise. The row does not
   * exist while the chain runs, so a handler that replies to the message finds nothing to quote in the
   * table.
   */
  inFlightInbound(sessionId: string, waMessageId: string): Pick<IncomingMessage, 'chatId' | 'body'> | undefined {
    const entry = waMessageId ? this.inboundInFlight.get(`${sessionId}:${waMessageId}`) : undefined;
    // Admitted but not emitted yet: nobody can have heard of it, so it has nothing to lend.
    if (!entry?.quote) return undefined;
    // A revoked message lends no text, as its cleared row would not; the chatId still scopes the quote.
    return entry.revoked ? { chatId: entry.quote.chatId, body: '' } : entry.quote;
  }

  /** Whether a message of one of these chats is still in its hook chain, or waits to be written after it. */
  hasMessageInFlight(sessionId: string, chatIds: readonly string[]): boolean {
    for (const [key, { quote }] of this.inboundInFlight) {
      if (quote && chatIds.includes(quote.chatId) && key.startsWith(`${sessionId}:`)) return true;
    }
    return false;
  }

  /** Take back a message not written yet: its row is stored cleared, and media waiting for room needs none. */
  holdRevoked(sessionId: string, entry: InFlightEntry): void {
    entry.revoked = true;
    for (const t of this.tickets.get(sessionId) ?? []) if (t.entry === entry) t.giveUp();
  }

  /**
   * Keep changes in arrival order while a cross-form identity waits for a reported directory pairing.
   * This chain only prepares changes; it never waits for a row write or for the message's commit.
   * Exact identities retain their synchronous path until a preceding change needs that lookup.
   */
  changeInFlight(
    id: string,
    messageId: string,
    source: MutationSource | undefined,
    ready: (needsRow: boolean, entry?: InFlightEntry) => void,
  ): void | Promise<void> {
    const key = `${id}:${messageId}`;
    const entry = this.inboundInFlight.get(key);
    const foreign = entry?.ref && source?.chatId ? mutationTargetsForeignRow(entry.ref, source) : null;
    if (!entry?.changes?.pending && (!foreign || !this.lidMappingStore)) {
      ready(foreign !== null, entry);
      return;
    }
    const changes = (entry!.changes ??= {});
    const ref = entry!.ref;
    const engine = this.engines.get(id);
    const pending = (changes.pending ?? Promise.resolve())
      .then(async () => {
        if (this.engines.get(id) !== engine) {
          this.logger.warn('Dropping in-flight change lookup for retired engine', {
            sessionId: id,
            ...(messageId ? { messageId } : {}),
            reason: 'engine_retired',
            action: 'inbound_change_dropped',
          });
          return;
        }
        const current = this.inboundInFlight.get(key);
        if (current?.changes !== changes || current.ref !== ref) return;
        const reason =
          current.ref && source?.chatId
            ? await mutationTargetsForeignRowPersisted(
                current.ref,
                source,
                this.lidMappingStore ? jid => this.lidMappingStore!.findPhoneForLid(jid) : undefined,
              )
            : null;
        // A repeated delivery may replace the entry while the lookup awaits; only its shared identity
        // and change chain may inherit the result. A new engine must never inherit an old callback.
        const target = this.inboundInFlight.get(key);
        if (this.engines.get(id) !== engine || target?.changes !== changes || target.ref !== ref) {
          if (this.engines.get(id) !== engine) {
            this.logger.warn('Dropping completed in-flight change lookup for retired engine', {
              sessionId: id,
              ...(messageId ? { messageId } : {}),
              reason: 'engine_retired',
              action: 'inbound_change_dropped',
            });
          }
          return;
        }
        ready(reason !== null, target);
      })
      .catch(err => {
        this.logger.warn('Unable to prepare a change for an arriving message', { error: String(err) });
      });
    changes.pending = pending;
    void pending.finally(() => {
      if (changes.pending === pending) delete changes.pending;
    });
    return pending;
  }

  /** Drain only identity checks already queued for this message, including changes arriving during a check. */
  waitForInFlightChanges(id: string, messageId: string): Promise<void> | undefined {
    const key = `${id}:${messageId}`;
    if (!this.inboundInFlight.get(key)?.changes?.pending) return;
    return (async () => {
      let pending: Promise<void> | undefined;
      while ((pending = this.inboundInFlight.get(key)?.changes?.pending)) await pending;
    })();
  }
}
