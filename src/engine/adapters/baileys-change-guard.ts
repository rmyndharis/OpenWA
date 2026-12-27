import { KeyedMutationQueue } from '../../common/utils/keyed-mutation-queue';
import { isDatabaseUnavailable } from '../../common/utils/recovery-queue';
import { MAX_TIMER_MS } from '../../common/services/shutdown-budget';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import type { InboundReceipt, InboundTicket } from '../interfaces/whatsapp-engine.interface';
import { keyParticipant, normalizeBaileysContent, setBaileysText } from './baileys-message-mapper';
import { inboundMediaTimeoutMs } from './inbound-media-cap';
import { isChannelJid, parseWaId, userPart } from '../identity/wa-id';
import {
  CHANGES_PARKED_LIMIT,
  DELETED_FOR_EVERYONE_LIMIT,
  OUTCOME_HOLD_MS,
  StoreUnreadable,
  differentWaIds,
  keepCutFor,
  keptTargetId,
  keyChatIds,
  sameDelivery,
  type AuthoredChange,
  type AwaitingEmitEntry,
  type BaileysEventsHost,
  type InboundInFlightEntry,
  type InboundOutcome,
  type OutcomeHoldEntry,
  type PendingEditEntry,
  type Redelivery,
} from './baileys-event-types';

/**
 * Shared fencing, in-flight message tracking, per-message change preparation queue,
 * outcome holds, foreign-target checks, and stored-copy mutation guards for BaileysEvents.
 */
export class BaileysChangeGuard {
  /**
   * Inbound messages still being processed, by id, with the key and content of the latest delivery, so
   * an edit or delete of one waits for its store write, a delete can be checked against its target
   * meanwhile, and an encrypted edit finds the secret of an original that is not stored yet.
   */
  readonly inboundInFlight = new Map<string, InboundInFlightEntry>();

  /**
   * Ids of messages deleted for everyone, oldest first. The stored copy is emptied too, but that can
   * land late: a delete can overtake the original while it downloads its media, and a repeat delivery
   * can be stored after the delete was applied. Whatever the store holds meanwhile, a message named
   * here is never quoted, forwarded or reacted to, nor stored with its content. Bounded, because the
   * windows it covers close once the original's processing settles, and the store has caught up then.
   * `true` for one of the account's own, which is not sent again either: a contact picks the id of what they send, so
   * their delete of it takes back no message of the account.
   */
  readonly deletedForEveryone = new Map<string, boolean>();

  /**
   * The latest edit of a message still being processed, by id, with the key it was sent under. The
   * edit is announced first and finds no row or preview to change, and a repeat delivery can be stored
   * after the edit was applied, so the original is stored and announced with this text instead, and
   * a quote or forward meanwhile carries it too (see pendingEditOf). `afterOtherText` says an earlier
   * edit had another text, so one of them changed the text even if this one restores it. Dropped once
   * the message's processing settles, and bounded like deletedForEveryone, which wins over it.
   */
  readonly editedWhileInFlight = new Map<string, PendingEditEntry>();

  /**
   * The deliveries of an id handed to onMessage that have no outcome yet, by id: how many, and a promise
   * that settles when the last of them has one (or is let go of after OUTCOME_HOLD_MS). The stored copy
   * of such an id may be a duplicate the session is about to call another message's (the real one lives
   * in its table only), so it cannot judge a change that reads as foreign to it yet: that change waits
   * on `ended` and is judged again (see targetsForeignMessage). A hold begins when the delivery is
   * handed on. A change that arrives while the delivery is still being processed (limiter wait, repeat
   * check, media download) waits for that processing to end first.
   */
  readonly outcomesPending = new Map<string, OutcomeHoldEntry>();

  /**
   * Reactions, edits and deletes that reached a message still being processed where nothing is admitted before
   * the emit (SQLite), by its id, in the order they arrived, with the timer that lets them go if the message is
   * never handed on. The session holds no entry for such a message until it is emitted, so a reaction announced
   * earlier is stored nowhere and an edit leaves no marker: they are announced right after the emit instead (see
   * announceWhenHandedOn).
   */
  readonly changesAwaitingEmit = new Map<string, AwaitingEmitEntry>();

  /**
   * The write of the history batch that brought each message, by message id, until it settles. The message has no row and
   * no chat preview before that, so an edit or a reaction handed on earlier would be lost on both.
   */
  private readonly historyWrites = new Map<string, Promise<void>>();

  /** Changes moved out of changesAwaitingEmit when fenced, kept right after their target ends in handOverChanges. */
  private readonly cutChanges = new Map<string, Array<{ msg: WAMessage; clears?: number; untoldDelete: boolean }>>();

  /** How many changes wait for a delivery, its outcome or a history batch (see parkUntil); the rest are judged at once. */
  changesParked = 0;

  /**
   * How many changes wait in changesAwaitingEmit; the rest are announced at once. Counted apart from the parks,
   * so changes waiting for their message cannot make a change that has to wait for an outcome be dropped.
   */
  changesAwaiting = 0;

  /** Up to 64 preparations keep per-message order across directory reads; later arrivals wait for room. */
  readonly messageChanges = new KeyedMutationQueue();
  changesPreparing = 0;
  private preparationRoom?: { ready: Promise<void>; release: () => void };

  /**
   * What fenceStoredWrites runs to end the preparations still under way, one entry per preparation until it has
   * ended. Each settles the promises that preparation waits on itself: racing them against a promise the adapter
   * keeps for good would leave a reaction on it for every change, for as long as the account stays linked.
   */
  readonly preparationRetirements = new Set<() => void>();

  /**
   * How many conflicting copies of an id have been removed from the store, oldest id first and bounded
   * like deletedForEveryone. A read of the store that was out while one went may have returned that
   * copy, which is not what the store holds any more (see targetsForeignMessage). Counted per id: a
   * copy removed under another id says nothing of the one a change was judged against.
   */
  readonly copyRemovals = new Map<string, number>();

  /**
   * Bumped by fenceStoredWrites at every teardown: a stop, a destroy, a terminal close and an unlink. A
   * message stores its copy only while the generation it arrived under is current: one still processing
   * when the store is wiped (a media download outlives the socket, and the limiter queue is unbounded)
   * must not recreate a row of the unlinked account afterwards. What a teardown overtook once it was out
   * is kept by the unlink count instead (see BaileysEventsHost.accountClears), as only an unlink ends
   * the account.
   */
  private storeGeneration = 0;

  constructor(private readonly host: BaileysEventsHost) {}

  getStoredWriteGeneration(): number {
    return this.storeGeneration;
  }

  /** Drop the store writes of every message that arrived before now; call before wiping the store. */
  fenceStoredWrites(): void {
    this.storeGeneration++;
    for (const [messageId, waiting] of this.changesAwaitingEmit) {
      clearTimeout(waiting.timer);
      const parked = waiting.announce.flatMap(({ announce, change, deletes }) =>
        change ? [{ msg: change.msg, clears: change.clears, untoldDelete: deletes && !!announce }] : [],
      );
      if (parked.length) {
        const existing = this.cutChanges.get(messageId);
        if (existing) existing.push(...parked);
        else this.cutChanges.set(messageId, parked);
      }
    }
    this.changesAwaitingEmit.clear();
    this.changesAwaiting = 0;
    const pendingOutcomes = [...this.outcomesPending.values()];
    this.outcomesPending.clear();
    for (const entry of pendingOutcomes) {
      for (const timer of entry.timers) clearTimeout(timer);
      entry.timers.clear();
      entry.free();
    }
    const retirements = [...this.preparationRetirements];
    this.preparationRetirements.clear();
    for (const retire of retirements) retire();
    this.wakePreparationWaiters();
  }

  /** Whether a delete for everyone of this message was accepted (see deletedForEveryone). */
  wasDeletedForEveryone(messageId: string): boolean {
    return this.deletedForEveryone.has(messageId);
  }

  /** Whether it was, as a message of the account's own (see deletedForEveryone). */
  wasOwnTakenBack(messageId: string): boolean {
    return this.deletedForEveryone.get(messageId) === true;
  }

  /** Record an accepted delete for everyone of this message (see deletedForEveryone). */
  markDeletedForEveryone(messageId: string, own = true): void {
    this.deletedForEveryone.set(messageId, own || this.wasOwnTakenBack(messageId));
    if (this.deletedForEveryone.size > DELETED_FOR_EVERYONE_LIMIT) {
      const [oldest] = this.deletedForEveryone.keys();
      this.deletedForEveryone.delete(oldest);
    }
  }

  /**
   * The text of an edit announced while this message is still being processed, when that edit may
   * change `target`, the key of the copy about to be quoted or forwarded. The stored copy catches up
   * once the processing settles, but a repeat delivery can already be stored with the old text.
   */
  pendingEditOf(messageId: string, target: WAMessageKey): string | undefined {
    const edit = this.inboundInFlight.has(messageId) ? this.editedWhileInFlight.get(messageId) : undefined;
    return edit && this.mayChange(target, edit.envelope, false, edit.resolve) ? edit.body : undefined;
  }

  /** Record the latest edit of an in-flight message, bounded by DELETED_FOR_EVERYONE_LIMIT. */
  recordInFlightEdit(
    messageId: string,
    envelope: WAMessageKey,
    body: string,
    resolve?: (jid: string) => string | null,
  ): void {
    const earlier = this.editedWhileInFlight.get(messageId);
    const afterOtherText = !!earlier && (earlier.afterOtherText || earlier.body !== body);
    this.editedWhileInFlight.delete(messageId); // re-inserted as the newest
    this.editedWhileInFlight.set(messageId, { envelope, body, afterOtherText, resolve });
    if (this.editedWhileInFlight.size > DELETED_FOR_EVERYONE_LIMIT) {
      const [oldest] = this.editedWhileInFlight.keys();
      this.editedWhileInFlight.delete(oldest);
    }
  }

  /**
   * Whether two keys of one id provably name different messages: another chat, another side of the
   * conversation, or (outside the account's own messages) another sender. Fails open, like
   * {@link differentWaIds}: ids that cannot be compared are the same message.
   */
  namesAnotherMessage(first: WAMessageKey, key: WAMessageKey): boolean {
    const neutral = (jid: string): string => this.host.toNeutralJid(jid);
    return (
      (first.fromMe === true) !== (key.fromMe === true) ||
      differentWaIds(keyChatIds(first), keyChatIds(key), neutral) ||
      (key.fromMe !== true &&
        differentWaIds([first.participant, first.participantAlt], [key.participant, key.participantAlt], neutral))
    );
  }

  /** Have the changes of these messages wait for `write`, which stores the history batch they came in. */
  holdForHistory(messages: WAMessage[], write: Promise<void>): Promise<void> {
    // One edited before the link is named by that edit alone.
    const ids = messages.flatMap(msg => (msg.key && keptTargetId(this.host.getLoadedLib?.(), msg)) ?? []);
    for (const id of ids) this.historyWrites.set(id, write);
    const release = (): void => {
      for (const id of ids) if (this.historyWrites.get(id) === write) this.historyWrites.delete(id);
    };
    void write.then(release, release);
    return write;
  }

  /** Preparation runs without a media permit; full-queue waiters provide backpressure without blocking its head. */
  async prepareMessageChange(
    messageId: string | null | undefined,
    opts: { generation: number; ticket?: InboundTicket; yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R> },
    work: (releasePreparation: () => void, yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>) => Promise<void>,
  ): Promise<void> {
    if (opts.generation !== this.storeGeneration) return;
    if (!messageId) {
      if (opts.generation === this.storeGeneration) await work(() => undefined, opts.yieldSlot);
      return;
    }
    opts.ticket?.drop();
    const run = async (): Promise<void> => {
      if (opts.generation !== this.storeGeneration) return;
      while (this.changesPreparing >= CHANGES_PARKED_LIMIT) {
        if (!this.preparationRoom) {
          let release!: () => void;
          const ready = new Promise<void>(resolve => {
            release = resolve;
          });
          this.preparationRoom = { ready, release };
        }
        await this.preparationRoom.ready;
        if (opts.generation !== this.storeGeneration) return;
      }
      this.changesPreparing++;
      let retired = false;
      let finish!: () => void;
      let fail!: (error: unknown) => void;
      const done = new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      let releasePreparation!: () => void;
      const released = new Promise<void>(resolve => {
        releasePreparation = resolve;
      });
      // Once retired (or fenced), detached work must never invoke opts.yieldSlot after the
      // surrounding inboundLimiter.run() has already exited, or it would double-release the slot.
      const gatedYieldSlot = opts.yieldSlot
        ? <R>(fn: () => Promise<R>): Promise<R> => {
            if (retired || opts.generation !== this.storeGeneration) return fn();
            return opts.yieldSlot!(fn);
          }
        : undefined;
      this.messageChanges.enqueue(messageId, async () => {
        const preparing = (async () => {
          if (!retired && opts.generation === this.storeGeneration) {
            await work(releasePreparation, gatedYieldSlot);
          }
        })().then(finish, fail);
        try {
          await Promise.race([preparing, released]);
        } finally {
          this.changesPreparing--;
          this.wakePreparationWaiters();
        }
      });
      const retire = (): void => {
        retired = true;
        releasePreparation();
        finish();
      };
      this.preparationRetirements.add(retire);
      try {
        await done;
      } finally {
        retired = true;
        this.preparationRetirements.delete(retire);
      }
    };
    await (opts.yieldSlot ? opts.yieldSlot(run) : run());
  }

  /** Wake the arrivals waiting for room; each looks again for room, and whether its store was fenced meanwhile. */
  private wakePreparationWaiters(): void {
    const room = this.preparationRoom;
    this.preparationRoom = undefined;
    room?.release();
  }

  /**
   * Announce a reaction, an edit or a delete of message `id`. With a ticket the session holds the message from
   * its arrival and keeps the change for its row, so it is announced at once; the session drops both when a teardown cuts
   * the message, so the change stays here until the message is out, to be kept behind it. Without one the session knows
   * nothing of a message before its emit, so a change that reaches a message still being processed is announced
   * right after the emit instead, in the order the changes arrived, when the session holds the message. A delete
   * (`behindChangesOnly`) never waits for the message: it waits only behind the changes already waiting, so they
   * are announced in the order they arrived. A change waits at most the three media deadlines a change aimed at a
   * delivery in flight waits (see targetsForeignMessage), and no more than CHANGES_PARKED_LIMIT wait at once, the
   * limit of those changes. A kept change handed back (`redelivery`) waits for nothing: one that would is marked held
   * and not announced, so the session keeps it and hands it back once its message is out.
   */
  announceWhenHandedOn(
    messageId: string | null | undefined,
    ticket: InboundTicket | undefined,
    announce: () => void,
    behindChangesOnly = false,
    redelivery?: Redelivery,
    change?: { msg: WAMessage; clears?: number; out?: InboundOutcome },
  ): void {
    if (ticket) announce();
    const waiting = messageId ? this.changesAwaitingEmit.get(messageId) : undefined;
    const waits = !!waiting || (!behindChangesOnly && !!messageId && this.inboundInFlight.has(messageId));
    // A handed-back change goes out only while the engine is READY: one that left it without a fence (a logout WhatsApp
    // did not acknowledge) is evicted all the same, so the change waits for the session's next engine.
    if (redelivery && this.host.isReady?.() === false) {
      redelivery.held = true;
      return;
    }
    if (!messageId || !waits || this.changesAwaiting >= CHANGES_PARKED_LIMIT) {
      if (!ticket) announce();
      return;
    }
    if (redelivery) {
      redelivery.held = true;
      return;
    }
    if (change?.out) change.out.done = true;
    this.changesAwaiting++;
    const entry = { announce: ticket ? undefined : announce, change, deletes: behindChangesOnly };
    if (waiting) {
      waiting.announce.push(entry);
      return;
    }
    const timer = setTimeout(
      () => this.handOverChanges(messageId),
      Math.min(3 * inboundMediaTimeoutMs(), MAX_TIMER_MS),
    );
    timer.unref();
    this.changesAwaitingEmit.set(messageId, { announce: [entry], timer, generation: this.storeGeneration });
  }

  /**
   * Hand the session an ack of message `id`. An ack is told once, and where nothing is admitted before the emit the
   * session has no row to advance for a message still being processed (one the phone sent, while its media is
   * fetched): there the ack follows the message, like a reaction or an edit.
   */
  announceAck(messageId: string, announce: () => void): void {
    if (this.host.getAdmitInbound?.()) announce();
    else this.announceWhenHandedOn(messageId, undefined, announce);
  }

  /** Announce, in order, what waited for message `id` to be handed on (see announceWhenHandedOn). */
  handOverChanges(messageId: string | null | undefined): void {
    const cut = messageId ? this.cutChanges.get(messageId) : undefined;
    if (messageId && cut) {
      this.cutChanges.delete(messageId);
      for (const item of cut) {
        // A message deleted by now is not kept: nor is the text of an edit of it, or what the session was told of.
        if (this.wasDeletedForEveryone(messageId) && !item.untoldDelete) continue;
        keepCutFor(this.host, item.msg, { clears: item.clears });
      }
    }
    const waiting = messageId ? this.changesAwaitingEmit.get(messageId) : undefined;
    if (!messageId || !waiting) return;
    this.changesAwaitingEmit.delete(messageId);
    clearTimeout(waiting.timer);
    this.changesAwaiting -= waiting.announce.length;
    if (waiting.generation !== this.storeGeneration) return;
    for (const entry of waiting.announce) {
      try {
        entry.announce?.();
      } catch (err) {
        this.host.logger.warn('Failed to announce a change that waited for its message', {
          msgId: messageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Act on what the session made of a message handed to onMessage, once it says. A delivery that
   * reuses the id of a different message the session holds was dropped there as a duplicate, yet its
   * copy was stored under that id before the emit, and would stand in for the real message when a
   * later edit, delete or reaction of it is judged. Detached: it never delays inbound handling, and
   * nothing it does can fail it, whatever the callback returns or rejects with.
   */
  watchOutcome(key: WAMessageKey, receipt: void | InboundReceipt, generation: number): void {
    const id = key.id;
    if (!id || !receipt?.settled) return;
    const clears = this.host.accountClears?.();
    // The session holds no entry for a status post, so it judges no change aimed at one: only a message
    // it holds can stand in for the stored copy there.
    const release =
      key.remoteJid === 'status@broadcast' || generation !== this.storeGeneration ? undefined : this.holdOutcome(id);
    void Promise.resolve(receipt.settled)
      .then(result =>
        result?.conflict === true && generation === this.storeGeneration && clears === this.host.accountClears?.()
          ? this.dropConflictingCopy(key, id, clears)
          : undefined,
      )
      .catch((err: unknown) =>
        this.host.logger.warn('Could not act on what the session made of a message', {
          msgId: id,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      .finally(() => release?.());
  }

  /**
   * Count a delivery of `id` as awaiting the session's outcome, until the returned function is called
   * or OUTCOME_HOLD_MS passes, whichever is first, so a receipt that never settles (a hook that never
   * returns) cannot keep the id held for the life of the adapter. Ending twice counts once. The changes
   * parked for the id wake once its last delivery's hold has ended.
   */
  private holdOutcome(id: string): () => void {
    let hold = this.outcomesPending.get(id);
    if (!hold) {
      let free!: () => void;
      const ended = new Promise<void>(resolve => (free = resolve));
      hold = { count: 0, ended, free, timers: new Set() };
      this.outcomesPending.set(id, hold);
    }
    const entry = hold;
    entry.count++;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      entry.timers.delete(timer);
      if (--entry.count > 0) return;
      if (this.outcomesPending.get(id) === entry) this.outcomesPending.delete(id);
      entry.free();
    };
    const timer = setTimeout(end, OUTCOME_HOLD_MS);
    timer.unref();
    entry.timers.add(timer);
    return end;
  }

  /**
   * Remove the copy a conflicting delivery stored, so the real message's later changes are judged
   * against nothing wrong. Only a copy that still carries this delivery's own key goes: the store is
   * read when the delete runs, behind every write of the id queued before it. Settles once the delete
   * has run, so the id stays held until then; never rejects.
   */
  private async dropConflictingCopy(
    key: WAMessageKey,
    id: string,
    clears = this.host.accountClears?.(),
  ): Promise<void> {
    this.host.logger.warn('Dropping the stored copy of a message that reuses the id of another message', {
      msgId: id,
      remoteJid: key.remoteJid,
    });
    try {
      await this.host.removeStoredMessage(id, stored => sameDelivery(stored.key, key));
    } catch (err) {
      // Kept rather than lost: the wrong copy would judge the real message's changes, and be quoted or forwarded as it.
      // Not for one an unlink overtook, which goes with the account.
      if (isDatabaseUnavailable(err) && clears === this.host.accountClears?.() && this.host.keepStoredChange) {
        this.host.logger.warn('Keeping the removal of a conflicting stored copy, to run it once the store answers', {
          msgId: id,
          action: 'baileys_copy_change_kept',
        });
        this.host.keepStoredChange(id, `remove:${keyParticipant(key) ?? key.remoteJid ?? ''}`, {
          kind: 'remove',
          envelope: key,
          anyAuthor: false,
        });
      } else {
        this.host.logger.warn('Failed to remove the stored copy of a conflicting message', {
          msgId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Counted even when the removal failed: the session said this delivery is not the message the id names.
    const removed = this.removalsOf(id) + 1;
    this.copyRemovals.delete(id); // re-inserted as the newest
    this.copyRemovals.set(id, removed);
    if (this.copyRemovals.size > DELETED_FOR_EVERYONE_LIMIT) {
      const [oldest] = this.copyRemovals.keys();
      this.copyRemovals.delete(oldest);
    }
  }

  /** How many conflicting copies of `id` have been removed (see copyRemovals). */
  private removalsOf(id: string): number {
    return this.copyRemovals.get(id) ?? 0;
  }

  /**
   * What an edit, revoke or reaction targets: the stored copy, or the one still being processed. The
   * in-flight copy is taken BEFORE the store is read, because an original that finishes while the read is
   * out has left the map and may have been written after the read began, which would find it in neither.
   * `processing` settles once that copy's processing has, and is set only when the copy is the in-flight one.
   */
  async readTarget(
    messageId: string,
    purpose: string,
    strict = false,
  ): Promise<{ key: WAMessageKey; message: WAMessage['message']; processing?: Promise<void> } | null> {
    const processing = this.inboundInFlight.get(messageId);
    let stored: WAMessage | null;
    try {
      stored = await this.readStoredMessage(messageId, purpose, strict);
    } catch (error) {
      // A store that failed still leaves the copy of a message being processed now, which reads as well.
      if (!(processing ?? this.inboundInFlight.get(messageId))) throw error;
      stored = null;
    }
    if (stored) return { key: stored.key, message: stored.message };
    const inFlight = processing ?? this.inboundInFlight.get(messageId);
    return inFlight ? { key: inFlight.key, message: inFlight.message, processing: inFlight.done } : null;
  }

  /**
   * The stored copy of a message id, or null when the store cannot answer.
   *
   * Deliberately fail-open: a locked database or a row whose JSON no longer parses must not be read
   * as "this was never sent". The caller's only other outcome is the catch above, which drops the
   * message outright, and Baileys acks the node before it emits the upsert, so WhatsApp does not
   * send it again. A repeat is absorbed where it matters: the webhook carries the same idempotency
   * key and the insert oracle holds the row to one. A WebSocket subscriber does see the frame twice,
   * which is the price paid here deliberately, because a message nobody ever hears about cannot be
   * recovered at all. The persist side of the same store is already written this way.
   */
  async readStoredMessage(messageId: string, purpose: string, strict = false): Promise<WAMessage | null> {
    try {
      const stored = (await this.host.getStoredMessage(messageId)) ?? null;
      // Not written yet: its copy, refused by the store, is kept to be written, and reads as a failed read until it is.
      if (!stored && strict && this.host.isStoredCopyKept?.(messageId)) {
        throw new StoreUnreadable(new Error('The stored copy of the message is not written yet'));
      }
      return stored;
    } catch (err) {
      if (err instanceof StoreUnreadable) throw err;
      // A reader that decrypts with the stored message's secret cannot go on without it: the failure is handed on, so
      // the message is kept to be read once the store answers rather than dropped as if its target were not stored.
      if (strict) throw new StoreUnreadable(err);
      this.host.logger.warn(`Could not read the message store while ${purpose}`, {
        msgId: messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Whether an edit, revoke or reaction names a stored message it cannot touch: one in another chat,
   * or, with `checkAuthor`, one somebody else sent. WhatsApp clients ignore such a message, but Baileys
   * emits it as-is, so a contact who knows an id could rewrite or erase that message. The projector
   * judges the stored row it would change as well, by the same rule (see mutationTargetsForeignRow) and
   * also for messages older than the store read here; this check keeps the adapter's own handling of the
   * event off a message it proves foreign. A message still being processed is checked against the key it
   * arrived under. Fails open: with no original at all, or ids that cannot be compared (see
   * {@link differentWaIds}), the event goes through as it always has.
   *
   * The copy a change reads as foreign to may be a duplicate of a message the session holds under
   * another chat, which only the session can say once it has stored the message and answered. Such a
   * change is not handed on to be judged there, since the adapter acts on it before the session does
   * (the preview, the stored copy, the delete record): it waits for the delivery to be processed, and
   * then for the answer to its id (see parkUntil), and is judged again. A conflicting copy has been
   * removed by then, so the real author's change finds nothing to contradict it, and a copy that stays
   * is the message the change is foreign to. One still held when the wait ends is dropped.
   *
   * A reaction to a message the account sent to a broadcast list is exempt: Baileys files the
   * own-device copy under the list jid (`<id>@broadcast`), while each recipient reacts from their 1:1
   * chat, so no chat can ever match it. A list message the account received is filed under the list
   * jid too, but Baileys shows it in the 1:1 chat with its sender (getChatId in process-message.js), so
   * a reaction to it may also come from that sender's chat, whose other-dialect id Baileys puts in
   * remoteJidAlt. Edits and revokes stay strict.
   *
   * A change of a message that came with a history batch is judged once the batch is written (see historyWrites).
   */
  async targetsForeignMessage(
    targetId: string | null | undefined,
    key: WAMessageKey,
    checkAuthor: boolean,
    kind?: 'reaction',
    inbound?: {
      generation?: number;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      releasePreparation?: () => void;
    },
  ): Promise<boolean> {
    if (!targetId) return false;
    const historyWrite = this.historyWrites.get(targetId);
    if (historyWrite) await this.parkUntil(historyWrite, 3 * inboundMediaTimeoutMs(), inbound);
    // The key a wait was for (the delivery in flight, or the copy the change read as foreign to), and the
    // removals of this id counted when it began.
    let waitedFor: { key: WAMessageKey; removals: number } | undefined;
    // When the wait for the id's hold runs out, however many deliveries hold it in turn.
    let heldUntil: number | undefined;
    let reread = false;
    for (;;) {
      if (inbound?.generation !== undefined && inbound.generation !== this.storeGeneration) return true;
      const removals = this.removalsOf(targetId);
      // A message still being processed has no stored copy yet, but the projector may already hold it
      // (PostgreSQL), so its own key is checked instead.
      const found = await this.readTarget(targetId, 'checking what an edit, revoke or reaction targets');
      if (inbound?.generation !== undefined && inbound.generation !== this.storeGeneration) return true;
      // Without a stored copy the key the wait was for stands (a delivery that may never have been stored: no
      // store, a failed write; or a copy gone since), unless a conflicting copy went since the wait for it
      // began: then that delivery was not the message the id names, and nothing says which one is.
      const removedSince = waitedFor !== undefined && this.removalsOf(targetId) !== waitedFor.removals;
      const original =
        found && !found.processing ? found.key : removedSince ? undefined : (found?.key ?? waitedFor?.key);
      if (!original || !this.readsAsForeign(original, key, checkAuthor, kind)) return false;
      const processing = found?.processing;
      const hold = this.outcomesPending.get(targetId);
      if (hold) {
        // The session has not said yet whether the delivery that stored this copy is the message it holds
        // under the id or a duplicate of another one, so the copy cannot judge the change. Parked until it
        // has, when a conflicting copy is gone and the real author's change is judged by what remains. The
        // key it was judged by is remembered either way: a copy that is gone by then, wiped or unreadable
        // and not removed as a conflict, leaves that key to stand.
        waitedFor ??= { key: original, removals };
        heldUntil ??= Date.now() + OUTCOME_HOLD_MS;
        const left = heldUntil - Date.now();
        if (left > 0 && (await this.parkUntil(hold.ended, left, inbound))) continue;
      } else if (!waitedFor && processing && original.remoteJid !== 'status@broadcast' && original.fromMe !== true) {
        // No copy is stored yet, only the key of the delivery being processed, and the real message may be
        // one the store never held (the session has it by row), so this key cannot say which of the two the
        // change names. Judged again once the delivery has been stored and handed on, which is when the
        // hold and the removal of a conflicting copy answer it. Only a delivery the session reports on
        // counts: a status post is held by no entry there, and an own send gets no receipt.
        waitedFor = { key: original, removals };
        if (await this.parkUntil(processing, 3 * inboundMediaTimeoutMs(), inbound)) continue;
      }
      if (inbound?.generation !== undefined && inbound.generation !== this.storeGeneration) return true;
      // A conflicting copy went while the store was read, and the read may have returned it: it ends the
      // hold only once removed, so the read is the one that can no longer be told from the real copy. Read
      // again, with the copy gone, rather than drop the real author's change against it.
      if (!reread && this.removalsOf(targetId) !== removals) {
        reread = true;
        continue;
      }
      this.host.logger.warn('Dropping an edit, revoke or reaction aimed at a message from another chat or author', {
        msgId: key.id ?? 'unknown',
        targetId,
        remoteJid: key.remoteJid,
      });
      return true;
    }
  }

  /**
   * Park a change until `until` settles or `limitMs` passes, whichever is first: a delivery's processing
   * (at most three media download deadlines: a wait for room in the session, then the download), the
   * hold on an id's outcome or the write of a history batch. Never more than CHANGES_PARKED_LIMIT changes
   * at once. Resolves true once it did wait, false when it was not parked.
   * A parked change holds nothing the delivery needs. It gives up its inbound slot, which the delivery
   * may have to take back after waiting for room, and its place in its chat's order, which a change
   * never uses (it is not announced as a message), so it neither starves the delivery nor holds back the
   * messages that follow it in the chat.
   */
  private async parkUntil(
    until: Promise<void>,
    limitMs: number,
    inbound?: {
      generation?: number;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      releasePreparation?: () => void;
    },
  ): Promise<boolean> {
    if (inbound?.generation !== undefined && inbound.generation !== this.storeGeneration) return false;
    if (this.changesParked >= CHANGES_PARKED_LIMIT) return false;
    this.changesParked++;
    try {
      inbound?.releasePreparation?.();
      if (!inbound?.releasePreparation) inbound?.ticket?.drop();
      const wait = (): Promise<void> =>
        new Promise<void>(resolve => {
          let wake: (() => void) | null = resolve;
          // Whichever comes first; the reaction left on a promise that never settles holds nothing.
          const end = (): void => {
            clearTimeout(timer);
            wake?.();
            wake = null;
          };
          const timer = setTimeout(end, limitMs);
          timer.unref();
          until.then(end, end);
        });
      await (inbound?.yieldSlot ? inbound.yieldSlot(wait) : wait());
      return true;
    } finally {
      this.changesParked--;
    }
  }

  /**
   * How {@link differentWaIds} writes the two ids of one author comparison. `resolve` maps a lid to the phone number the
   * gateway holds a reported pairing for. A pairing bridges a lid and a phone number, so a lid is resolved only against
   * a side that carries no lid: with the other side known by a number, a lid that is provably another person's reads as
   * such. Two lids are compared as they are, whatever the table says of either, because resolving one of them would
   * turn it into a number that the other, a lid with no number beside it, may still be (see differentWaIds). A lid the
   * table cannot map stays unresolved, and the comparison fails open on it.
   */
  authorNeutral(
    a: Array<string | null | undefined>,
    b: Array<string | null | undefined>,
    resolve?: (jid: string) => string | null,
  ): (jid: string) => string {
    const hasLid = (jids: Array<string | null | undefined>): boolean =>
      jids.some(jid => !!jid && parseWaId(jid).kind === 'lid');
    const bridge = resolve && !(hasLid(a) && hasLid(b)) ? resolve : undefined;
    return jid => {
      const phone = bridge && parseWaId(jid).kind === 'lid' ? bridge(jid) : null;
      return phone ? `${phone}@c.us` : this.host.toNeutralJid(jid);
    };
  }

  /**
   * Whether a change arriving under `key` names a message other than the one `original` is. The chats are compared as
   * the adapter writes them; `resolve` serves the comparison of the authors (see authorNeutral), since a group delete,
   * the one change judged with it, names a group. The author of a channel post is not compared: any admin may change
   * any post of the channel, and WhatsApp's server alone delivers the change.
   */
  readsAsForeign(
    original: WAMessageKey,
    key: WAMessageKey,
    checkAuthor: boolean,
    kind?: 'reaction',
    resolve?: (jid: string) => string | null,
  ): boolean {
    const broadcast = kind === 'reaction' && !!original.remoteJid?.endsWith('@broadcast');
    if (broadcast && original.fromMe === true) return false;
    const originalChats = keyChatIds(original);
    if (broadcast && original.remoteJid !== 'status@broadcast') originalChats.push(original.participant);
    const neutral = (jid: string): string => this.host.toNeutralJid(jid);
    const authors = [original.participant, original.participantAlt];
    const senders = [key.participant, key.participantAlt];
    return (
      differentWaIds(originalChats, keyChatIds(key), neutral) ||
      (checkAuthor &&
        !isChannelJid(original.remoteJid ?? '') &&
        ((original.fromMe === true) !== (key.fromMe === true) ||
          (key.fromMe !== true && differentWaIds(authors, senders, this.authorNeutral(authors, senders, resolve)))))
    );
  }

  /**
   * Apply an edit or a delete for everyone to the stored copy of the message it targets, which is
   * what a later quote or forward reads and what a retry resend falls back to. WhatsApp delivers the
   * change after the message, but the message can still be downloading its media, or waiting for a
   * limiter slot, when the change is processed, and a change written first would be overwritten by
   * the original. So the write waits for the original's own processing, which has called put() by
   * the time it settles, and the store queues the change behind that put. With nothing in flight the
   * change reaches the store at once: this is called before the change is announced, so a read by
   * whoever hears of it waits for the write, as a read of a just-announced message waits for its put.
   * Detached and best-effort, like the put.
   */
  changeStoredMessage(
    b: typeof BaileysLib | undefined,
    messageId: string | null | undefined,
    changeId: string | null | undefined,
    change: AuthoredChange,
    resolve?: (jid: string) => string | null,
  ): void {
    if (!messageId) return;
    const generation = this.storeGeneration;
    const clears = this.host.accountClears?.();
    // Kept rather than lost: a delete the copy misses leaves the taken-back text in it, to quote, forward or resend. One
    // a stop or another teardown overtook too, for the session's next engine to apply, as the account stays linked; not
    // one an unlink overtook, which goes with the account. True once kept.
    const keep = (error?: unknown): boolean => {
      if (clears !== this.host.accountClears?.()) return false;
      this.host.logger.warn('Keeping an edit or delete of a stored copy, to apply it once the store answers', {
        msgId: messageId,
        kind: change.kind,
        ...(error instanceof Error ? { error: error.message } : {}),
        action: 'baileys_copy_change_kept',
      });
      this.host.keepStoredChange?.(messageId, changeId || messageId, change);
      return true;
    };
    // A copy kept to be written is not in the store yet: the change applies after it lands, not to nothing now.
    if (this.host.isStoredCopyKept?.(messageId)) {
      keep();
      return;
    }
    const apply = async (): Promise<void> => {
      // Torn down while the change waited for its message: this engine writes nothing more.
      if (generation !== this.storeGeneration) {
        keep();
        return;
      }
      const changed = this.storedChangeOf(b, change, resolve);
      let fenced = false;
      await this.host.updateStoredMessage(messageId, stored => {
        if (generation === this.storeGeneration) return changed(stored);
        fenced = true;
        return null;
      });
      if (fenced) keep();
    };
    const inFlight = this.inboundInFlight.get(messageId)?.done;
    void (inFlight ? inFlight.then(apply) : apply()).catch(err => {
      if (isDatabaseUnavailable(err) && keep(err)) return;
      this.host.logger.warn('Failed to apply an edit or delete to the message store', {
        msgId: messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** What a change does to a stored copy it may change: null, leaving the copy as it is, for one it may not. */
  storedChangeOf(
    b: typeof BaileysLib | undefined,
    change: AuthoredChange,
    resolve?: (jid: string) => string | null,
  ): (stored: WAMessage) => WAMessage | null {
    return stored => {
      if (!this.mayChange(stored.key, change.envelope, change.anyAuthor, resolve)) return null;
      if (change.kind === 'blank') return { ...stored, message: null };
      const content = b && normalizeBaileysContent(stored.message, b.normalizeMessageContent);
      return content && setBaileysText(content, change.body ?? '') ? stored : null;
    };
  }

  /**
   * The phone number the gateway holds a reported pairing for, by lid, over the lids that the keys name as their chat or
   * participant. A pairing it holds only as a display lookup is not reported and maps nothing. Never rejects: a lookup
   * that fails maps nothing.
   */
  async reportedPhones(...keys: Array<WAMessageKey | undefined>): Promise<(jid: string) => string | null> {
    const lids = new Set(
      keys
        .flatMap(key => [key?.remoteJid, key?.participant])
        .filter((jid): jid is string => !!jid && parseWaId(jid).kind === 'lid'),
    );
    const pairs = new Map<string, string>();
    await Promise.all(
      [...lids].map(async lid => {
        const phone = await this.host.findPersistedLidPhone?.(lid).catch(() => null);
        if (phone) pairs.set(userPart(lid), phone);
      }),
    );
    return jid => pairs.get(userPart(jid)) ?? null;
  }

  /**
   * Whether an edit or delete sent under `envelope` may change the stored message `target`. Baileys
   * checks neither the chat nor the sender of either (Utils/process-message.js), so the stored copy
   * changes only for one from the same chat and from the message's author. A group admin may delete
   * anyone's message, so a group delete (`isDelete`) skips the author check; the caller passes `isDelete`
   * false for one whose sender the roster shows is no admin, unless every copy it judges reads as the sender's
   * (see judgeGroupDelete). A change of a channel post skips it too (see readsAsForeign).
   * Compare raw identities and incoming alt pairs. A stored LID/phone pair matches only through a
   * reported directory lookup (`resolve`); own-message senderAlt is not proof of the recipient's phone.
   */
  mayChange(
    target: WAMessageKey,
    envelope: WAMessageKey,
    isDelete: boolean,
    resolve?: (jid: string) => string | null,
  ): boolean {
    const neutral = (jids: Array<string | null | undefined>): string[] =>
      jids.filter((jid): jid is string => !!jid).map(jid => this.host.toNeutralJid(jid));
    const chat = (key: WAMessageKey): string[] => neutral([key.remoteJid, key.fromMe ? undefined : key.remoteJidAlt]);
    const author = (key: WAMessageKey): string[] =>
      key.fromMe === true ? ['fromMe'] : key.participant ? neutral([key.participant, key.participantAlt]) : chat(key);
    const overlap = (a: string[], b: string[]): boolean => {
      if (parseWaId(a[0] ?? '').kind === 'lid' && parseWaId(b[0] ?? '').kind === 'lid' && a[0] !== b[0]) return false;
      return a.some(left =>
        b.some(right => {
          if (left === right) return true;
          const l = parseWaId(left).kind;
          const r = parseWaId(right).kind;
          return (
            (l === 'lid' && r === 'user' && resolve?.(left) === userPart(right)) ||
            (r === 'lid' && l === 'user' && resolve?.(right) === userPart(left))
          );
        }),
      );
    };
    if (!overlap(chat(target), chat(envelope))) return false;
    const inGroup = chat(target).some(jid => parseWaId(jid).kind === 'group');
    return isChannelJid(target.remoteJid ?? '') || (isDelete && inGroup) || overlap(author(target), author(envelope));
  }
}
