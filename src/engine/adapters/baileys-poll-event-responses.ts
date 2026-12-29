import { createHash } from 'node:crypto';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import type { EventResponseEvent, PollVoteEvent } from '../interfaces/whatsapp-engine.interface';
import {
  extractBaileysRawPoll,
  keyParticipant,
  mapBaileysEventResponseType,
  normalizeBaileysContent,
} from './baileys-message-mapper';
import { boundPollOptions, boundPollText } from './message-mapper';
import { toUnixSeconds, type BaileysTimestamp } from './baileys-history';
import { parseBaileysNumber } from './baileys-number';
import { bytesOf, hasSecretPayloadBounds, messageSecretOf } from './baileys-secret-payload';
import { isEphemeralStorageEnabled } from './inbound-media-cap';
import { chatKind, parseWaId } from '../identity/wa-id';
import {
  DELETED_FOR_EVERYONE_LIMIT,
  StoreUnreadable,
  decryptionSenderFormsFor,
  differentWaIds,
  keepUnreadFor,
  keptBehindFor,
  keyChatIds,
  librarySecretFor,
  ownBareJidsFor,
  toEditUnixSeconds,
  type BaileysEventResponse,
  type BaileysEventsHost,
  type BaileysMessageUpdate,
  type InboundOutcome,
  type Redelivery,
} from './baileys-event-types';
import type { BaileysChangeGuard } from './baileys-change-guard';

/**
 * Poll vote decryption/reporting and WhatsApp event RSVP handling for BaileysEvents.
 */
export class BaileysPollEventResponses {
  /**
   * What became of the answer the library decrypted for an RSVP, by the RSVP's id, until its own message arrives: held
   * while its event had a change kept (not announced from the update; the message is kept when it arrives, to be read
   * after the kept change, see keptBehindFor, even once that change left), or announced (the message is not kept, even
   * behind a change kept since, or the answer would go out twice). Bounded as deletedForEveryone is.
   */
  private readonly decryptedResponses = new Map<string, 'held' | 'announced'>();

  // The keys of stored messages the library failed to read (see noteUnreadStoredMessage).
  private readonly unreadKeys = new WeakSet<WAMessageKey>();

  constructor(
    private readonly host: BaileysEventsHost,
    private readonly guard: BaileysChangeGuard,
  ) {}

  /**
   * The library read a stored message through the store, and the read failed. For an RSVP, it reads the event with the
   * key the RSVP itself carries before the RSVP reaches this delegate, so that very key marks the RSVP it could not
   * decrypt, which is kept then (see processInboundMessage) and no other.
   */
  noteUnreadStoredMessage(key: WAMessageKey): void {
    this.unreadKeys.add(key);
  }

  /**
   * Handle decrypted RSVPs emitted by Baileys under `messages.update` (`update.eventResponses`).
   */
  handleUpdateEventResponses(
    eventKey: BaileysMessageUpdate['key'],
    responses: BaileysEventResponse[] | null | undefined,
  ): void {
    if (!responses?.length) return;
    // An RSVP of an event with a change kept is read after it, from its own message (see decryptedResponses).
    const held = !!eventKey?.id && this.host.isChangeKept?.(eventKey.id) === true;
    for (const rsvp of responses) {
      const responseId = rsvp.eventResponseMessageKey?.id;
      if (responseId) {
        this.decryptedResponses.set(responseId, held ? 'held' : 'announced');
        if (this.decryptedResponses.size > DELETED_FOR_EVERYONE_LIMIT) {
          const [oldest] = this.decryptedResponses.keys();
          this.decryptedResponses.delete(oldest);
        }
        if (held) continue;
      }
      void this.emitEventResponse(eventKey, rsvp).catch(err =>
        this.host.logger.warn('Failed to report an event response', {
          msgId: eventKey?.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  /**
   * Handle an inbound `encEventResponseMessage`: either redelivered after a store failure, marked unread
   * by the library's failed lookup, held behind a kept change of its event, or decrypted directly when
   * its sender marked the event key `fromMe`.
   */
  async handleEncEventResponse(
    b: typeof BaileysLib,
    msg: WAMessage,
    normalizedRoot: WAMessage['message'],
    opts: { generation: number; redelivery?: Redelivery; out?: InboundOutcome },
  ): Promise<void> {
    const eventKey = normalizedRoot?.encEventResponseMessage?.eventCreationMessageKey;
    if (opts.redelivery) {
      await this.readKeptEventResponse(b, msg, normalizedRoot, opts);
    } else if (eventKey && this.unreadKeys.has(eventKey)) {
      keepUnreadFor(
        this.host,
        msg,
        opts,
        new Error('The event an RSVP answers could not be read from the store'),
        eventKey.id ?? undefined,
      );
    } else {
      // Read after a kept change of its event, from this message, unless the update announced its answer (see
      // decryptedResponses).
      const decrypted = msg.key.id ? this.decryptedResponses.get(msg.key.id) : undefined;
      if (msg.key.id) this.decryptedResponses.delete(msg.key.id);
      if (decrypted === 'announced' && opts.out) opts.out.done = true;
      const kept = decrypted !== 'announced' && keptBehindFor(this.host, msg, eventKey?.id, opts, decrypted === 'held');
      // A key its sender calls fromMe on an event the account did not post: the library asks the store for it
      // that way and is refused a message the account received (see getMessage in baileys-lifecycle), so it is
      // read here (see readKeptEventResponse). Baileys 7.1 rewrites the key of another account's answer to the
      // account's side, so this is a key as its sender wrote it; an answer to the account's own event is the
      // library's to read, and readKeptEventResponse leaves it.
      if (!kept && decrypted === undefined && eventKey?.fromMe) {
        await this.readKeptEventResponse(b, msg, normalizedRoot, opts);
      }
    }
  }

  /**
   * Report a poll vote. The adapter reads it itself with the library's `decryptPollVote` and the secret of
   * the stored poll creation message, and names each selected option by the SHA-256 of its text, as
   * WhatsApp Web does for every kind of poll. A vote it cannot read is skipped; the caller drops the
   * message either way.
   */
  async processPollVote(
    b: typeof BaileysLib,
    msg: WAMessage,
    remoteJid: string,
    chatJid: string,
    content: WAMessage['message'],
    generation: number,
    opts: { redelivery?: Redelivery; clears?: number; out?: InboundOutcome } = {},
  ): Promise<void> {
    try {
      const pollUpdate = content?.pollUpdateMessage;
      const targetId = pollUpdate?.pollCreationMessageKey?.id;
      const encPayload = bytesOf(pollUpdate?.vote?.encPayload);
      const encIv = bytesOf(pollUpdate?.vote?.encIv);
      if (
        !targetId ||
        !encPayload ||
        !encIv ||
        !hasSecretPayloadBounds(encIv, encPayload, { allowEmptyPlaintext: true })
      ) {
        this.host.logger.debug('Cannot read poll vote: missing creation key or ciphertext', {
          action: 'baileys_poll_vote_unreadable',
          msgId: msg.key.id ?? 'unknown',
          targetId: targetId ?? 'unknown',
        });
        return;
      }

      let original: Awaited<ReturnType<BaileysChangeGuard['readTarget']>>;
      const clears = this.host.accountClears?.();
      try {
        original = await this.guard.readTarget(targetId, 'reading the poll a vote targets', true);
      } catch (error) {
        if (!(error instanceof StoreUnreadable)) throw error;
        // The poll could not be read: the vote is kept to be read once the store answers, not dropped for good. Across
        // a stop or another teardown too, which leaves the account linked, but not once an unlink cleared it.
        if (clears === this.host.accountClears?.()) keepUnreadFor(this.host, msg, opts, error.cause, targetId);
        return;
      }
      if (generation !== this.guard.getStoredWriteGeneration()) return;
      const secret = messageSecretOf(original?.message);
      const normalizedPoll = original?.message
        ? (normalizeBaileysContent(original.message, b.normalizeMessageContent) ?? original.message)
        : undefined;
      const rawPoll = extractBaileysRawPoll(normalizedPoll);
      if (
        !original ||
        !secret ||
        !hasSecretPayloadBounds(encIv, encPayload, { secret, allowEmptyPlaintext: true }) ||
        !rawPoll
      ) {
        this.host.logger.debug('Cannot read poll vote: target poll is missing, not a poll, or has no secret', {
          action: 'baileys_poll_vote_unreadable',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return;
      }

      const read = (
        pollKey: WAMessageKey,
        voteKey: WAMessageKey,
      ): BaileysLib.proto.Message.IPollVoteMessage | undefined =>
        this.decryptPollVoteWithCandidates(
          b,
          { encPayload, encIv },
          { pollMsgId: targetId, pollEncKey: secret },
          pollKey,
          voteKey,
        );
      const decrypted =
        read(original.key, msg.key) ??
        read(await this.withSenderTwin(original.key), await this.withSenderTwin(msg.key));
      if (generation !== this.guard.getStoredWriteGeneration()) return;
      if (!decrypted) {
        this.host.logger.debug('A poll vote did not authenticate against its poll', {
          action: 'baileys_poll_vote_unauthentic',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return;
      }

      // A poll the account sent to a broadcast list is filed under the list, which no chat can match, so
      // readsAsForeign lets every vote through. Each recipient votes from its 1:1 chat, and only that is exempt.
      const ownListPoll = original.key.fromMe === true && !!original.key.remoteJid?.endsWith('@broadcast');
      if (
        this.guard.readsAsForeign(original.key, msg.key, false, 'reaction') ||
        (ownListPoll && chatKind(remoteJid) !== 'individual')
      ) {
        this.host.logger.warn('Dropping a poll vote sent in a chat other than its poll', {
          action: 'baileys_poll_vote_cross_chat',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return;
      }

      const selectedOptions = this.resolvePollVoteOptions(rawPoll.options, decrypted.selectedOptions);
      if (!selectedOptions) {
        this.host.logger.debug('Skipping poll vote carrying an unrecognized option hash', {
          action: 'baileys_poll_vote_unknown_option',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return;
      }

      const timestampMs = this.toPollVoteTimestampMs(pollUpdate?.senderTimestampMs, msg.messageTimestamp);
      const voterRaw = keyParticipant(msg.key) ?? (msg.key.fromMe === true ? this.host.normalizedSelfJid() : remoteJid);
      const voterId = this.host.toNeutralJid(voterRaw);
      if (!voterId) {
        this.host.logger.debug('Skipping poll vote with empty voter id', {
          action: 'baileys_poll_vote_empty_voter',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return;
      }
      const pollName = rawPoll.name ? boundPollText(rawPoll.name) : '';
      const event: PollVoteEvent = {
        pollMessageId: targetId,
        chatId: this.host.toNeutralJid(chatJid),
        voterId,
        selectedOptions,
        ...(pollName ? { pollName } : {}),
        timestamp: Math.floor(timestampMs / 1000),
        timestampMs,
      };
      this.guard.announceWhenHandedOn(
        targetId,
        undefined,
        () => {
          if (opts.redelivery) opts.redelivery.announced = true;
          if (opts.out) opts.out.done = true;
          this.host.getOnPollVote()?.(event);
        },
        false,
        opts.redelivery,
        { msg, clears: opts.clears, out: opts.out },
      );
    } catch (error) {
      this.host.logger.debug('Could not process poll vote', {
        action: 'baileys_poll_vote_failed',
        msgId: msg.key.id ?? 'unknown',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * An RSVP kept because the library could not read the event it answers (see noteUnreadStoredMessage), handed back,
   * or one whose key calls the event its sender's own: decrypted here with the event's stored secret, the creator by
   * phone number and the responder by the key's author as the library derives them, save that the creator of an event
   * its sender calls its own is looked for in the stored event's author too. Live, an answer to an event the account
   * posted is the library's to read, and is left to it. Then reported as an RSVP the library decrypted is
   * (emitEventResponse). A store that still fails hands its failure back; an event it does not hold, or a
   * response that does not read, is dropped as the library drops it.
   */
  private async readKeptEventResponse(
    b: typeof BaileysLib,
    msg: WAMessage,
    content: WAMessage['message'],
    opts: { generation: number; redelivery?: Redelivery; out?: InboundOutcome },
  ): Promise<void> {
    const encrypted = content?.encEventResponseMessage;
    const eventKey = encrypted?.eventCreationMessageKey;
    const encPayload = bytesOf(encrypted?.encPayload);
    const encIv = bytesOf(encrypted?.encIv);
    if (!eventKey?.id || !encPayload || !encIv) return;
    const clears = this.host.accountClears?.();
    let stored: WAMessage | null;
    try {
      stored = await this.guard.readStoredMessage(eventKey.id, 'reading the event an RSVP answers', true);
    } catch (error) {
      if (error instanceof StoreUnreadable) {
        if (clears === this.host.accountClears?.()) keepUnreadFor(this.host, msg, opts, error.cause, eventKey.id);
        return;
      }
      throw error;
    }
    const eventEncKey = messageSecretOf(stored?.message);
    const socket = this.host.getSocketOrNull();
    const meId = socket?.user?.id;
    if (!stored || !eventEncKey || !meId) {
      this.host.logger.debug('Cannot read a kept RSVP: its event is not stored, or has no secret', {
        action: 'baileys_event_response_unreadable',
        msgId: msg.key.id ?? 'unknown',
        eventId: eventKey.id,
      });
      return;
    }
    try {
      const me = b.jidNormalizedUser(meId);
      const author = async (jid: string): Promise<string> => {
        const pn = b.isLidUser(jid) ? ((await socket?.signalRepository?.lidMapping?.getPNForLID(jid)) ?? jid) : jid;
        return b.getKeyAuthor({ remoteJid: b.jidNormalizedUser(pn), fromMe: me === pn }, me);
      };
      // The creator as the library derives it, from the key as the RSVP's sender sees it.
      const named = await author(eventKey.participant || eventKey.remoteJid || '');
      // Live, the library reads an event the account posted, and decrypts the RSVP itself when it takes the account for
      // its creator: a key its sender calls fromMe names the account whatever chat it carries (getKeyAuthor), and
      // Baileys 7.1 rewrites the key of another account's answer to that form.
      if (!opts.redelivery && stored.key.fromMe === true && (eventKey.fromMe || named === me)) return;
      // A key its sender calls fromMe names the creator only by a participant, and its remoteJid is the other party or
      // the group: the stored event's author is tried first, in each form it is known by.
      const creators = eventKey.fromMe
        ? new Set([
            ...(await Promise.all(
              decryptionSenderFormsFor(this.host, stored.key, ownBareJidsFor(this.host)).map(author),
            )),
            named,
          ])
        : [named];
      const responderJid = b.getKeyAuthor(msg.key, me);
      let response: ReturnType<typeof b.decryptEventResponse> | undefined;
      let failure: unknown;
      for (const eventCreatorJid of creators) {
        try {
          response = b.decryptEventResponse(
            { encPayload, encIv },
            { eventEncKey, eventCreatorJid, eventMsgId: eventKey.id, responderJid },
          );
          break;
        } catch (error) {
          // Not this creator: AES-GCM authentication did not verify.
          failure = error;
        }
      }
      if (!response) throw failure;
      await this.emitEventResponse(
        eventKey,
        { eventResponseMessageKey: msg.key, senderTimestampMs: response.timestampMs, response },
        opts,
      );
    } catch (error) {
      this.host.logger.debug('Could not read a kept RSVP', {
        action: 'baileys_event_response_failed',
        msgId: msg.key.id ?? 'unknown',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * An RSVP to a WhatsApp event. Baileys decrypts it itself while processing the inbound
   * `encEventResponseMessage` (whose upsert the live path drops as non-content), with the event
   * creation message's `messageSecret`: the one it keeps itself (see librarySecretFor), or the one
   * of the stored event, which the socket's getMessage answers. It re-emits the plaintext as a
   * `messages.update` of the CREATION message's key. An RSVP to an event neither holds never
   * arrives here. Decryption authenticates the responder, since the key is derived from their jid.
   */
  private async emitEventResponse(
    eventKey: BaileysMessageUpdate['key'],
    rsvp: BaileysEventResponse,
    // A handed-back RSVP: announced only while no teardown came since its redelivery began (see redeliverInbound).
    redelivered?: { generation: number; redelivery?: Redelivery; out?: InboundOutcome },
  ): Promise<void> {
    const callback = this.host.getOnEventResponse();
    const envelope = rsvp.eventResponseMessageKey;
    if (!callback || !eventKey?.id || !eventKey.remoteJid || !envelope?.id) return;
    const generation = redelivered?.generation ?? this.guard.getStoredWriteGeneration();
    if (generation !== this.guard.getStoredWriteGeneration()) return;
    // Learned before any id below is canonicalized, as an inbound message does, so a guest answering
    // for the first time is not reported by lid once and by phone number afterwards.
    this.host.recordKeyLidMappings(envelope);
    // Baileys decrypts an RSVP against whichever stored event its creation key names and compares no
    // chats, so a member of two groups can answer in one an event posted in the other. The answer is
    // reported for the chat it arrived in, so one sent outside its event's chat is dropped, as an edit,
    // revoke or reaction aimed at a message of another chat is. Fails open like those: a store that
    // cannot be read, or ids that cannot be compared, report the RSVP as before.
    const stored = await this.guard.readStoredMessage(eventKey.id, 'reading the event an RSVP answers');
    // The session dropped the event with its disappearing-messages chat, but the library still reads the answers to it.
    if (!stored && !isEphemeralStorageEnabled()) {
      const { remoteJid, remoteJidAlt } = envelope;
      const key = { ...eventKey, remoteJid, remoteJidAlt: envelope.fromMe ? undefined : remoteJidAlt };
      if ((await librarySecretFor(this.host, await this.host.loadLib(), key)) === null) return;
    }
    if (generation !== this.guard.getStoredWriteGeneration()) return;
    if (stored && differentWaIds(keyChatIds(stored.key), keyChatIds(envelope), jid => this.host.toNeutralJid(jid))) {
      this.host.logger.warn('Dropping an event response sent in a chat other than its event', {
        msgId: eventKey.id,
        responseMessageId: envelope.id,
        remoteJid: envelope.remoteJid,
      });
      return;
    }
    const fromMe = envelope.fromMe === true;
    // The creation key is the guest's view of the event (in a 1:1 chat its remoteJid is this
    // account), so the chat comes from the RSVP's own key, which Baileys has put on our side.
    const chatJid = envelope.remoteJid ?? eventKey.remoteJid;
    // Same rule as a reaction: a 1:1 key names the chat partner, so the account's own answer is
    // attributed to the account; group keys carry the responder as `participant`.
    const responder = keyParticipant(envelope) ?? (fromMe ? this.host.normalizedSelfJid() : chatJid);
    if (!responder) return;
    const event: EventResponseEvent = {
      eventMessageId: eventKey.id,
      chatId: this.host.toNeutralJid(chatJid),
      responderId: this.host.toNeutralJid(responder),
      fromMe,
      response: mapBaileysEventResponseType(rsvp.response?.response),
      responseMessageId: envelope.id,
      timestamp: toEditUnixSeconds(rsvp.senderTimestampMs ?? rsvp.response?.timestampMs, Math.floor(Date.now() / 1000)),
    };
    const guests = rsvp.response?.extraGuestCount;
    if (typeof guests === 'number' && Number.isFinite(guests)) event.extraGuestCount = guests;
    // Named from the session's own contact store, like the sender of message.received, so an
    // attendance list can be built from the RSVPs alone without a network read per answer.
    const known = this.host.findContact(responder);
    if (known?.name || known?.pushName) {
      event.contact = {
        ...(known.name ? { name: known.name } : {}),
        ...(known.pushName ? { pushName: known.pushName } : {}),
      };
    }
    if (stored?.message) {
      const b = await this.host.loadLib();
      if (generation !== this.guard.getStoredWriteGeneration()) return;
      const name = normalizeBaileysContent(stored.message, b.normalizeMessageContent)?.eventMessage?.name;
      if (name) event.eventName = name;
    }
    if (redelivered?.redelivery) {
      // As announceWhenHandedOn: out only while the engine is READY, else kept for the session's next engine.
      if (this.host.isReady?.() === false) {
        redelivered.redelivery.held = true;
        return;
      }
      redelivered.redelivery.announced = true;
    }
    if (redelivered?.out) redelivered.out.done = true;
    callback(event);
  }

  /**
   * The key of a poll or of a vote with the other id the library knows its sender by. A vote is encrypted for the ids the
   * voter's device goes by, and the session can know the others alone: the library does not tell of every pair it learns.
   */
  private async withSenderTwin(key: WAMessageKey): Promise<WAMessageKey> {
    const sender = keyParticipant(key) ?? key.remoteJid ?? '';
    const mapping = this.host.getSocketOrNull()?.signalRepository?.lidMapping;
    const twin =
      (await (parseWaId(sender).kind === 'lid'
        ? mapping?.getPNForLID(sender)
        : mapping?.getLIDForPN(sender, { useUSync: false }))) ?? undefined;
    return { ...key, participantAlt: twin ?? key.participantAlt, remoteJidAlt: twin ?? key.remoteJidAlt };
  }

  private decryptPollVoteWithCandidates(
    b: typeof BaileysLib,
    vote: { encPayload: Buffer; encIv: Buffer },
    ctx: { pollMsgId: string; pollEncKey: Buffer },
    pollKey: WAMessageKey,
    voteKey: WAMessageKey,
  ): BaileysLib.proto.Message.IPollVoteMessage | undefined {
    const own = ownBareJidsFor(this.host);
    const creators = decryptionSenderFormsFor(this.host, pollKey, own);
    const voters = decryptionSenderFormsFor(this.host, voteKey, own);
    for (const pollCreatorJid of creators) {
      for (const voterJid of voters) {
        try {
          return b.decryptPollVote(vote, { ...ctx, pollCreatorJid, voterJid });
        } catch {
          // Not this JID pair or secret: AES-GCM authentication did not verify.
        }
      }
    }
    return undefined;
  }

  private resolvePollVoteOptions(
    rawOptions: readonly string[],
    selectedHashes: Uint8Array[] | null | undefined,
  ): string[] | undefined {
    if (!selectedHashes?.length) return [];
    const byHash = new Map<string, string>();
    for (const option of rawOptions) {
      const digest = createHash('sha256').update(option).digest('hex');
      if (!byHash.has(digest)) byHash.set(digest, option);
    }
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const bytes of selectedHashes) {
      const hex = Buffer.from(bytes).toString('hex');
      const matched = byHash.get(hex);
      if (matched === undefined) return undefined;
      if (seen.has(hex)) continue;
      seen.add(hex);
      resolved.push(matched);
    }
    return boundPollOptions(resolved);
  }

  private toPollVoteTimestampMs(
    senderTimestampMs: BaileysTimestamp | { toNumber?: () => number } | bigint,
    fallbackSeconds: BaileysTimestamp,
  ): number {
    const ms = parseBaileysNumber(senderTimestampMs);
    if (ms !== undefined && ms > 0) return Math.floor(ms);
    const msgSeconds = toUnixSeconds(fallbackSeconds);
    return msgSeconds > 0 ? msgSeconds * 1000 : Date.now();
  }
}
