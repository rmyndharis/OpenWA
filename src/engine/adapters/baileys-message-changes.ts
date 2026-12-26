import type * as BaileysLib from '@whiskeysockets/baileys';
import type { WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import type {
  EditedMessage,
  InboundTicket,
  MessageType,
  ReactionEvent,
  RevokedMessage,
} from '../interfaces/whatsapp-engine.interface';
import {
  baileysChatJid,
  buildIncomingMessageFromBaileys,
  extractBaileysBody,
  keyParticipant,
  normalizeBaileysContent,
} from './baileys-message-mapper';
import { buildEditedMessage } from './message-mapper';
import { toUnixSeconds } from './baileys-history';
import { bytesOf, decryptSecretPayload, messageSecretOf } from './baileys-secret-payload';
import { BAILEYS_QUERY_BUDGET_MS, withQueryDeadline } from './baileys-query-deadline';
import { isChannelJid, parseWaId, userPart } from '../identity/wa-id';
import {
  StoreUnreadable,
  decryptionSenderFormsFor,
  differentWaIds,
  librarySecretFor,
  namingServerId,
  ownBareJidsFor,
  sameDelivery,
  toEditUnixSeconds,
  type BaileysEventsHost,
  type GroupMember,
  type InboundOutcome,
  type Redelivery,
  type StoredChange,
} from './baileys-event-types';
import type { BaileysChangeGuard } from './baileys-change-guard';

/**
 * Inbound message modification handling for BaileysEvents: revokes, edits, reactions,
 * encrypted modifications, group admin delete adjudication, preview updates, history revokes,
 * and stored-change restoration.
 */
export class BaileysMessageChanges {
  constructor(
    private readonly host: BaileysEventsHost,
    private readonly guard: BaileysChangeGuard,
  ) {}

  /**
   * Apply a history delete to the raw cache without announcing a live message event. A group delete of someone
   * else's message is applied as an admin's without reading the roster: it says who is an admin now, not when a
   * delete synced from history was made, and refusing a former admin's delete would keep the withdrawn text.
   */
  async applyHistoryRevoke(target: WAMessageKey, envelope: WAMessageKey): Promise<WAMessageKey | undefined> {
    if (!target.id) return undefined;
    const generation = this.guard.getStoredWriteGeneration();
    const found = await this.guard.readTarget(target.id, 'checking what a history revoke targets');
    if (generation !== this.guard.getStoredWriteGeneration()) return undefined;
    const original = found?.key ?? target;
    const resolve = await this.guard.reportedPhones(original, envelope);
    if (generation !== this.guard.getStoredWriteGeneration()) return undefined;
    if (!this.guard.mayChange(original, envelope, true, resolve)) return undefined;
    if (found) this.guard.markDeletedForEveryone(target.id, found.key.fromMe === true);
    // A blank needs no library; waiting for it here would let a store wipe pass between the check above and the change.
    this.guard.changeStoredMessage(
      this.host.getLoadedLib?.(),
      target.id,
      envelope.id,
      { kind: 'blank', envelope, anyAuthor: true },
      resolve,
    );
    return original;
  }

  /**
   * A change of a stored copy the store refused (see keepStoredChange), applied once it answers, judged against the copy
   * then. A copy the store does not hold takes nothing. Throws while the store still refuses, so the caller keeps it.
   */
  async restoreStoredChange(messageId: string, change: StoredChange): Promise<void> {
    if (change.kind === 'server-id') {
      await this.host.updateStoredMessage(messageId, namingServerId(change.serverId));
      return;
    }
    if (change.kind === 'remove') {
      await this.host.removeStoredMessage(messageId, stored => sameDelivery(stored.key, change.envelope));
      return;
    }
    const stored = await this.host.getStoredMessage(messageId);
    if (!stored) return;
    const b = await this.host.loadLib();
    const resolve = await this.guard.reportedPhones(stored.key, change.envelope);
    await this.host.updateStoredMessage(messageId, this.guard.storedChangeOf(b, change, resolve));
  }

  /**
   * Read an edit or a reaction WhatsApp sent encrypted under the secret of the message it changes (see
   * baileys-secret-payload.ts). The secret comes from the target's stored copy, from the copy still
   * being processed, or, for a message neither holds, from the library (see librarySecretFor), and the
   * pair of ids it is keyed by from that target's author and this message's
   * sender, so a payload only authenticates when the sender really is who the key says. The result is
   * the plain message to route as if it had arrived that way, and every guard of that path applies to
   * it: its author and chat are checked against the stored target afterwards. Anything that cannot be
   * read (an event edit, no secret, a payload that does not authenticate) answers undefined and
   * stays dropped. Never throws.
   */
  async revealEncryptedModification(
    b: typeof BaileysLib,
    msg: WAMessage,
    content: WAMessage['message'],
    contentType: string,
    generation: number,
  ): Promise<
    | { content: NonNullable<WAMessage['message']>; contentType: 'protocolMessage' | 'reactionMessage' }
    | { unread: unknown }
    | undefined
  > {
    try {
      const isEdit = contentType === 'secretEncryptedMessage';
      const encrypted = isEdit ? content?.secretEncryptedMessage : content?.encReactionMessage;
      const targetKey = encrypted?.targetMessageKey;
      const targetId = targetKey?.id;
      const payload = bytesOf(encrypted?.encPayload);
      const iv = bytesOf(encrypted?.encIv);
      if (!encrypted || !targetKey || !targetId || !payload || !iv) return undefined;
      if (isEdit) {
        // An edit of an event arrives the same way and is not read here. The enum is a number on a live
        // message and its name on one read back from the store.
        const type = (encrypted as { secretEncType?: unknown }).secretEncType;
        const editType = b.proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT;
        if (type !== editType && type !== 'MESSAGE_EDIT') return undefined;
      }
      let original: Awaited<ReturnType<BaileysChangeGuard['readTarget']>>;
      try {
        original = await this.guard.readTarget(
          targetId,
          'reading the message an encrypted edit or reaction targets',
          true,
        );
      } catch (error) {
        if (error instanceof StoreUnreadable) return { unread: error.cause };
        throw error;
      }
      if (generation !== this.guard.getStoredWriteGeneration()) return undefined;
      // Without a copy to compare it with, an edit is read only as one of its sender's own message, in this chat.
      const { remoteJid, remoteJidAlt, fromMe } = msg.key;
      const target: WAMessageKey = original?.key ?? {
        ...(isEdit ? msg.key : { ...targetKey, remoteJid, remoteJidAlt: fromMe ? undefined : remoteJidAlt }),
        id: targetId,
      };
      const secret = original ? messageSecretOf(original.message) : await librarySecretFor(this.host, b, target);
      if (generation !== this.guard.getStoredWriteGeneration()) return undefined;
      if (!secret) {
        this.host.logger.debug('Cannot read an encrypted edit or reaction: the message it targets is not stored', {
          action: 'baileys_encrypted_unreadable',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return undefined;
      }
      const own = ownBareJidsFor(this.host);
      const plaintext = decryptSecretPayload({
        kind: isEdit ? 'edit' : 'reaction',
        secret,
        iv,
        payload,
        targetId,
        targetAuthors: decryptionSenderFormsFor(this.host, target, own),
        modifiers: decryptionSenderFormsFor(this.host, msg.key, own),
      });
      if (!plaintext) {
        this.host.logger.debug('An encrypted edit or reaction did not authenticate against its target', {
          action: 'baileys_encrypted_unauthentic',
          msgId: msg.key.id ?? 'unknown',
          targetId,
        });
        return undefined;
      }
      if (isEdit) {
        const protocolMessage = b.proto.Message.decode(plaintext).protocolMessage;
        // The decrypted message must name the target the secret was taken from, and be an edit.
        if (
          protocolMessage?.type !== b.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
          protocolMessage.key?.id !== targetId
        ) {
          return undefined;
        }
        return { content: { protocolMessage }, contentType: 'protocolMessage' };
      }
      const reaction = b.proto.Message.ReactionMessage.decode(plaintext);
      return {
        content: { reactionMessage: { key: targetKey, text: reaction.text ?? '' } },
        contentType: 'reactionMessage',
      };
    } catch (error) {
      this.host.logger.debug('Could not read an encrypted edit or reaction', {
        action: 'baileys_encrypted_failed',
        msgId: msg.key.id ?? 'unknown',
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  async processMessageChange(
    b: typeof BaileysLib,
    msg: WAMessage,
    normalizedRoot: WAMessage['message'],
    contentType: string,
    opts: {
      generation: number;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      releasePreparation: () => void;
      redelivery?: Redelivery;
      clears?: number;
      out?: InboundOutcome;
    },
  ): Promise<void> {
    const remoteJid = msg.key.remoteJid!;
    const protocolType = normalizedRoot?.protocolMessage?.type;
    const reaction = contentType === 'reactionMessage';
    const revoke = !reaction && protocolType === b.proto.Message.ProtocolMessage.Type.REVOKE;
    const edit = !reaction && protocolType === b.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT;
    const targetId = normalizedRoot?.protocolMessage?.key?.id ?? normalizedRoot?.reactionMessage?.key?.id;
    let parked = false;
    const inbound = {
      ...opts,
      releasePreparation: () => {
        parked = true;
        opts.releasePreparation();
      },
    };
    const group = remoteJid.endsWith('@g.us');
    // A group delete a member sent counts as an admin's unless the roster shows they are none; then it is held to its
    // author, as a one-to-one delete is, unless every copy of its target this adapter knows reads as theirs.
    const verdict =
      revoke && group && msg.key.fromMe !== true
        ? await this.judgeGroupDelete(remoteJid, targetId, msg.key)
        : undefined;
    const admin = verdict?.admin;
    const own = verdict?.own === true;
    if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
    if (
      (reaction || revoke || edit) &&
      (await this.guard.targetsForeignMessage(
        targetId,
        msg.key,
        edit || (revoke && (!group || (admin === false && !own))),
        reaction ? 'reaction' : undefined,
        inbound,
      ))
    )
      return;
    if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
    const apply = () => this.applyMessageChange(b, msg, normalizedRoot, contentType, { ...opts, admin, own });
    // Waiting for an original must not occupy the preparation queue. Once it answers, take a new
    // turn before the remaining directory reads, so mixed change kinds still reach callbacks in order.
    if (parked) await this.guard.prepareMessageChange(targetId, { ...opts, ticket: undefined }, apply);
    else await apply();
  }

  private async applyMessageChange(
    b: typeof BaileysLib,
    msg: WAMessage,
    normalizedRoot: WAMessage['message'],
    contentType: string,
    opts: {
      generation: number;
      ticket?: InboundTicket;
      yieldSlot?: <R>(fn: () => Promise<R>) => Promise<R>;
      /** For a group delete a member sent, whether the roster shows them an admin (see judgeGroupDelete). */
      admin?: boolean;
      /** Whether every copy of the target this adapter knows reads as the sender's (see judgeGroupDelete). */
      own?: boolean;
      redelivery?: Redelivery;
      clears?: number;
      out?: InboundOutcome;
    },
  ): Promise<void> {
    const remoteJid = msg.key.remoteJid!;
    const chatJid = baileysChatJid(remoteJid, msg.key.participant, msg.key.fromMe === true);
    // --- protocolMessage REVOKE: don't emit onMessage ---
    if (contentType === 'protocolMessage') {
      const pm = normalizedRoot?.protocolMessage;
      if (pm?.type === b.proto.Message.ProtocolMessage.Type.REVOKE) {
        const from = msg.key.fromMe === true ? this.host.normalizedSelfJid() : chatJid;
        const to = msg.key.fromMe === true ? chatJid : this.host.normalizedSelfJid();
        const revoked: RevokedMessage = {
          id: pm.key?.id ?? '',
          // The REVOKE protocolMessage's key points at the ORIGINAL deleted message,
          // so `id` already IS the original here. Mirror it into `revokedId` so that
          // field is the reliable cross-engine handle (wwebjs sets it separately).
          revokedId: pm.key?.id ?? undefined,
          chatId: this.host.toNeutralJid(chatJid),
          from: this.host.toNeutralJid(from),
          to: this.host.toNeutralJid(to),
          type: 'revoked',
          body: '',
          timestamp: toUnixSeconds(msg.messageTimestamp),
        };
        // A member the roster shows is no admin deletes only their own message: the group exemption is off for them,
        // except for copies this adapter reads as theirs, whose ids may not be comparable. The chat preview may hold
        // another copy (a history-synced message is never stored here), so it follows the roster alone.
        const anyAuthor = opts.admin !== false || opts.own === true;
        const previewAny = opts.admin !== false;
        // While the target is still being processed, the store change waits for it and lands after
        // this delete is announced, and a repeat delivery may already hold the content in the store:
        // record the delete now, checked against the target's own key.
        const target = this.guard.inboundInFlight.get(revoked.id);
        if (target && this.guard.mayChange(target.key, msg.key, anyAuthor)) {
          this.guard.markDeletedForEveryone(revoked.id, target.key.fromMe === true);
        }
        // The stored copy keeps its key, so a late re-delivery is still recognised and a delete
        // for me can still address it, but loses its content, so nothing can quote or resend it.
        const storedKey = (await this.guard.readTarget(revoked.id, 'reading a delete target'))?.key ?? target?.key;
        const resolveStored = await this.guard.reportedPhones(storedKey, target?.key, msg.key);
        if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
        const currentTarget = this.guard.inboundInFlight.get(revoked.id) ?? target;
        if (currentTarget && this.guard.mayChange(currentTarget.key, msg.key, anyAuthor, resolveStored)) {
          this.guard.markDeletedForEveryone(revoked.id, currentTarget.key.fromMe === true);
        }
        const storedChatJid =
          storedKey?.remoteJid && this.guard.mayChange(storedKey, msg.key, anyAuthor, resolveStored)
            ? baileysChatJid(storedKey.remoteJid, storedKey.participant, storedKey.fromMe === true)
            : undefined;
        // An own message, or a status posted here, whose text the library still holds is given to nobody any more. One an
        // admin deleted that the store does not hold (a disappearing one, an evicted one) is known by where it went.
        const ownTarget = storedKey
          ? storedChatJid && storedKey.fromMe === true
          : previewAny && remoteJid.endsWith('@g.us') && this.host.wasSent?.(remoteJid, revoked.id);
        if (msg.key.fromMe === true || ownTarget) this.guard.markDeletedForEveryone(revoked.id);
        await this.recordPreviewChange(
          chatJid,
          revoked.id,
          '',
          'revoked',
          opts.generation,
          msg.key,
          previewAny,
          resolveStored,
          storedChatJid,
        );
        if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
        this.guard.changeStoredMessage(
          b,
          pm.key?.id,
          msg.key.id,
          { kind: 'blank', envelope: msg.key, anyAuthor },
          resolveStored,
        );
        // The payload of a status post's delete names no sender (its chat is the status chat), and the stored copy
        // judged above may be gone, which lets any delete through: the session holds it to the poster of the story.
        const sender = remoteJid === 'status@broadcast' ? keyParticipant(msg.key) : undefined;
        // Who sent a group delete, and what the roster said of them, for the session to judge the row it names.
        const member =
          msg.key.fromMe !== true && msg.key.participant && remoteJid.endsWith('@g.us')
            ? { participant: this.host.toNeutralJid(msg.key.participant), admin: opts.admin }
            : {};
        // Behind the reactions and edits of the message that wait for its emit, never for the message itself:
        // the delete keeps it from being emitted, and they were made before it.
        this.guard.announceWhenHandedOn(
          revoked.id,
          opts.ticket,
          () => {
            if (opts.redelivery) opts.redelivery.announced = true;
            if (opts.out) opts.out.done = true;
            this.host.getOnMessageRevoked()?.(revoked, {
              fromMe: msg.key.fromMe === true,
              ...member,
              ...(sender ? { participant: this.host.toNeutralJid(sender) } : {}),
            });
          },
          true,
          opts.redelivery,
          { msg, clears: opts.clears, out: opts.out },
        );
        return;
      }
      if (pm?.type === b.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) {
        // MESSAGE_EDIT wraps the message's latest content. Normalize that INNER content separately
        // so captions, type, PTT, media presence and mentions describe the edited value rather than
        // the outer protocol envelope.
        const normalizedEdited = normalizeBaileysContent(pm.editedMessage, b.normalizeMessageContent) ?? {};
        const editedContentType = b.getContentType(normalizedEdited);
        const editedSubMessage =
          normalizedEdited.extendedTextMessage ??
          normalizedEdited.imageMessage ??
          normalizedEdited.videoMessage ??
          normalizedEdited.audioMessage ??
          normalizedEdited.documentMessage ??
          normalizedEdited.stickerMessage ??
          normalizedEdited.locationMessage;
        const contextInfo = editedSubMessage?.contextInfo;
        const base = buildIncomingMessageFromBaileys(
          {
            id: pm.key?.id ?? '',
            remoteJid,
            fromMe: msg.key.fromMe === true,
            participant: keyParticipant(msg.key),
            body: extractBaileysBody(normalizedEdited),
            contentType: editedContentType,
            isPtt: normalizedEdited.audioMessage?.ptt === true,
            timestamp: toEditUnixSeconds(pm.timestampMs, msg.messageTimestamp),
            selfJid: this.host.normalizedSelfJid(),
            mentionedJids: contextInfo?.mentionedJid ?? undefined,
          },
          jid => this.host.toNeutralJid(jid),
        );
        const hasMedia =
          editedContentType === 'imageMessage' ||
          editedContentType === 'videoMessage' ||
          editedContentType === 'audioMessage' ||
          editedContentType === 'documentMessage' ||
          editedContentType === 'documentWithCaptionMessage' ||
          editedContentType === 'stickerMessage';
        const edited: EditedMessage = buildEditedMessage(base, hasMedia);
        const target = this.guard.inboundInFlight.get(edited.messageId);
        if (target && this.guard.mayChange(target.key, msg.key, false)) {
          this.guard.recordInFlightEdit(edited.messageId, msg.key, edited.body);
        }
        const read = await this.guard.readTarget(edited.messageId, 'reading an edit target');
        const storedKey = read?.key ?? target?.key;
        const resolveStored = await this.guard.reportedPhones(storedKey, target?.key, msg.key);
        if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
        // Handed back after the delete of its message, which may have left no row to refuse it by: its text is told nobody.
        if (read && !read.message) return;
        const currentTarget = this.guard.inboundInFlight.get(edited.messageId);
        if (currentTarget && this.guard.mayChange(currentTarget.key, msg.key, false, resolveStored)) {
          this.guard.recordInFlightEdit(edited.messageId, msg.key, edited.body, resolveStored);
        } else if (this.guard.editedWhileInFlight.get(edited.messageId)?.envelope === msg.key) {
          this.guard.editedWhileInFlight.delete(edited.messageId);
        }
        const storedChatJid =
          storedKey?.remoteJid && this.guard.mayChange(storedKey, msg.key, false, resolveStored)
            ? baileysChatJid(storedKey.remoteJid, storedKey.participant, storedKey.fromMe === true)
            : undefined;
        await this.recordPreviewChange(
          chatJid,
          edited.messageId,
          edited.body,
          undefined,
          opts.generation,
          msg.key,
          false,
          resolveStored,
          storedChatJid,
        );
        if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
        this.guard.changeStoredMessage(
          b,
          edited.messageId,
          msg.key.id,
          { kind: 'text', envelope: msg.key, anyAuthor: false, body: edited.body },
          resolveStored,
        );
        this.guard.announceWhenHandedOn(
          edited.messageId,
          opts.ticket,
          () => {
            if (opts.redelivery) opts.redelivery.announced = true;
            if (opts.out) opts.out.done = true;
            this.host.getOnMessageEdited()?.(edited);
          },
          false,
          opts.redelivery,
          { msg, clears: opts.clears, out: opts.out },
        );
        return;
      }
      // Other protocol messages (ephemeral, history sync, etc.): skip silently.
      return;
    }

    // --- reactionMessage: don't emit onMessage ---
    if (contentType === 'reactionMessage') {
      const rm = normalizedRoot?.reactionMessage;
      if (opts.generation !== this.guard.getStoredWriteGeneration()) return;
      const event: ReactionEvent = {
        messageId: rm?.key?.id ?? '',
        chatId: this.host.toNeutralJid(chatJid),
        reaction: rm?.text ?? '',
        // A 1:1 key names the chat partner, not the author: for a reaction the account made from
        // its phone (fromMe) the reactor is the account itself. Group and status keys carry the
        // author as `participant`, own reactions included, which the edit branch reads the same way.
        senderId: this.host.toNeutralJid(
          keyParticipant(msg.key) ?? (msg.key.fromMe === true ? this.host.normalizedSelfJid() : remoteJid),
        ),
      };
      this.guard.announceWhenHandedOn(
        rm?.key?.id,
        opts.ticket,
        () => {
          if (opts.redelivery) opts.redelivery.announced = true;
          if (opts.out) opts.out.done = true;
          this.host.getOnMessageReaction()?.(event);
        },
        false,
        opts.redelivery,
        { msg, clears: opts.clears, out: opts.out },
      );
      return;
    }
  }

  private async recordPreviewChange(
    chatId: string,
    messageId: string,
    body: string,
    type: MessageType | undefined,
    generation: number,
    envelope: WAMessageKey,
    isDelete: boolean,
    resolveStored: (jid: string) => string | null,
    storedChatId?: string,
  ): Promise<void> {
    if (generation !== this.guard.getStoredWriteGeneration()) return;
    const pendingLids = new Set<string>();
    const acceptFor = (
      targetChatId: string,
      resolve: (jid: string) => string | null,
    ): ((key: WAMessageKey) => boolean) => {
      const baseAccept = this.previewAuthor(envelope, isDelete, resolve);
      const targetNeutral = this.host.toNeutralJid(targetChatId);
      const targetKind = parseWaId(targetChatId).kind;
      return key => {
        if (targetKind === 'user' && key.remoteJid && parseWaId(key.remoteJid).kind === 'lid') {
          const phone = resolve(key.remoteJid);
          if (!phone) {
            pendingLids.add(key.remoteJid);
            return false;
          }
          if (`${phone}@c.us` !== targetNeutral) return false;
        }
        return baseAccept(key);
      };
    };
    this.host.recordMessageEdit(chatId, messageId, body, type, acceptFor(chatId, resolveStored));
    if (storedChatId && storedChatId !== chatId) {
      this.host.recordMessageEdit(storedChatId, messageId, body, type, acceptFor(storedChatId, resolveStored));
    }
    if (parseWaId(chatId).kind === 'lid') {
      const phone = await this.host.findPersistedLidPhone?.(chatId).catch(() => null);
      if (generation !== this.guard.getStoredWriteGeneration()) return;
      if (phone) {
        const phoneChatId = `${phone}@s.whatsapp.net`;
        this.host.recordMessageEdit(phoneChatId, messageId, body, type, acceptFor(phoneChatId, resolveStored));
      }
    } else if (pendingLids.size > 0) {
      const targetPhone = userPart(this.host.toNeutralJid(chatId));
      for (const lidChatId of pendingLids) {
        const phone = await this.host.findPersistedLidPhone?.(lidChatId).catch(() => null);
        if (generation !== this.guard.getStoredWriteGeneration()) return;
        if (phone && phone === targetPhone) {
          const resolveWithLid = (jid: string): string | null =>
            userPart(jid) === userPart(lidChatId) ? phone : resolveStored(jid);
          this.host.recordMessageEdit(lidChatId, messageId, body, type, acceptFor(lidChatId, resolveWithLid));
        }
      }
    }
  }

  /**
   * Whether an edit or delete sent under `envelope` may change the chat preview of the message keyed
   * `key`. The preview is that chat's own, so only the author is judged: the account's message changes
   * only by the account, a group member's only by that member, and a group delete (`isDelete`) comes from
   * anyone, as an admin may delete, unless the roster shows its sender is no admin (see judgeGroupDelete),
   * where the caller passes `isDelete` false. A channel post changes by any admin of the channel (see
   * readsAsForeign). The change may name a message the store does not hold (a
   * history-synced or an evicted one), which targetsForeignMessage then lets through for the session to
   * judge; the preview is judged here instead. Ids that cannot be compared (a lid nothing resolves, against a
   * phone) are not called different, as in readsAsForeign.
   */
  private previewAuthor(
    envelope: WAMessageKey,
    isDelete: boolean,
    resolve: (jid: string) => string | null,
  ): (key: WAMessageKey) => boolean {
    return key => {
      if (isDelete && parseWaId(key.remoteJid ?? '').kind === 'group') return true;
      if (isChannelJid(key.remoteJid ?? '')) return true;
      if ((key.fromMe === true) !== (envelope.fromMe === true)) return false;
      if (key.fromMe === true || !key.participant) return true;
      const authors = [key.participant, key.participantAlt];
      const senders = [envelope.participant, envelope.participantAlt];
      return !differentWaIds(authors, senders, this.guard.authorNeutral(authors, senders, resolve));
    };
  }

  /**
   * What this adapter can tell of who sent a group delete. `admin`: whether the group's roster shows them an admin, who
   * alone may delete someone else's message there, as WhatsApp clients honour it; undefined when it cannot say (no
   * roster, a failed or late read, a sender it does not list), and the delete then counts as an admin's, as it always
   * has. `own`: whether every copy of the message the delete names that this adapter knows, stored or being
   * processed, reads as the sender's. Those copies are then judged without the author check, in ids that cannot be
   * compared too. It says nothing of the session's row, which may be another member's under a reused id, so the
   * roster verdict goes on to the session whenever it is read.
   *
   * The roster is read only where it decides something: not for a settled message every copy of which reads as the
   * sender's. A settled message waits for the cached group metadata, or a query within BAILEYS_QUERY_BUDGET_MS. One
   * still being processed here, or held by the session for its row, whoever's it reads as, can be announced at any
   * moment, and its delete has to be recorded before that (see markDeletedForEveryone), so it takes the cached
   * metadata as it stands and never waits: with none (not read yet, expired, or switched off) the roster cannot say.
   * A delivery that reuses the id of a stored message of another chat or sender does not count as such a message.
   * A roster that has not seen a promotion yet refuses that admin's delete, and the message is kept.
   */
  private async judgeGroupDelete(
    groupJid: string,
    targetId: string | null | undefined,
    envelope: WAMessageKey,
  ): Promise<{ admin?: boolean; own: boolean } | undefined> {
    if (!targetId) return undefined;
    // The copy being processed is taken before the store is read, as readTarget does: one that settles while the read
    // is out has left the map, and may have been stored after the read began.
    const before = this.guard.inboundInFlight.get(targetId);
    const stored = await this.guard.readStoredMessage(targetId, 'checking whose message a group delete names');
    const after = this.guard.inboundInFlight.get(targetId);
    const copies = [before?.key, stored?.key, after?.key].filter((key): key is WAMessageKey => !!key);
    // A sender known by a lid and an author known by a number are taken for one person unless the gateway holds a
    // reported pairing for the lid that names another number: with one, the copy is not theirs and the roster is read.
    const resolve = await this.guard.reportedPhones(...copies, envelope);
    const own =
      copies.length > 0 && copies.every(key => !this.guard.readsAsForeign(key, envelope, true, undefined, resolve));
    // A delivery that reuses the id of a stored message of another chat or sender is stopped as a repeat before it
    // downloads or emits anything (see processInboundMessage), so it does not make that stored message one to judge
    // from the cache alone.
    const live = [before, after].filter(
      entry => entry && !(stored && this.guard.namesAnotherMessage(stored.key, entry.key)),
    );
    const held = live.length > 0 || this.guard.outcomesPending.has(targetId);
    if (own && !held) return { own };
    try {
      let members: GroupMember[] | null | undefined;
      if (held) members = this.host.peekGroupMembers?.(groupJid);
      else {
        const read = this.host.readGroupMembers?.(groupJid);
        if (!read) return { own };
        members = await withQueryDeadline(
          read,
          BAILEYS_QUERY_BUDGET_MS,
          'WhatsApp did not answer the group metadata query in time',
        );
      }
      const neutral = (jid: string): string => this.host.toNeutralJid(jid);
      const sender = [envelope.participant, envelope.participantAlt].filter((jid): jid is string => !!jid).map(neutral);
      return { own, admin: members?.find(member => member.ids.some(jid => sender.includes(neutral(jid))))?.admin };
    } catch (err) {
      this.host.logger.warn('Could not read the group roster to check a delete; applying it', {
        groupId: groupJid,
        msgId: envelope.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return { own };
    }
  }
}
