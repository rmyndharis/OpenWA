import type {
  GroupEvent,
  MessageReceiptEvent,
  MessageReceiptStatus,
  ParticipantPresence,
  PresenceState,
} from '../interfaces/whatsapp-engine.interface';
import { toUnixSeconds } from './baileys-history';
import type { BaileysChangeGuard } from './baileys-change-guard';
import { GroupAckAggregator } from './baileys-group-ack';
import { chatKind, parseWaId, userPart, type ChatKind } from '../identity/wa-id';
import { selfMatcherFor, type BaileysEventsHost, type RawPresence } from './baileys-event-types';

/**
 * The states Baileys can report. Checked rather than trusted: the value crosses a library boundary
 * and lands straight in a public webhook payload, so an unknown state added upstream must be dropped
 * here rather than published as if this gateway understood it.
 */
const PRESENCE_STATES: ReadonlySet<PresenceState> = new Set<PresenceState>([
  'available',
  'unavailable',
  'composing',
  'recording',
  'paused',
]);

/**
 * The chats a per-recipient receipt is reported for: the two Baileys raises message-receipt.update for, and the
 * only ones message.receipt is documented for. A 1:1 chat reports through messages.update instead.
 */
const RECEIPT_CHAT_KINDS: ReadonlySet<ChatKind> = new Set<ChatKind>(['group', 'status']);

/**
 * Group, presence, contact diagnostic, and group/status receipt event handling for BaileysEvents.
 */
export class BaileysGroupPresenceEvents {
  /**
   * Turns the per-member receipts of a group message into the `delivered` and `read` acks Baileys never raises
   * for one (its 1:1 status update does not fire for a group).
   */
  private readonly groupAcks = new GroupAckAggregator({
    readRoster: groupId => this.readMemberRoster(groupId),
    resolvePhone: jid => this.host.resolvePhone?.(jid) ?? null,
    report: (messageId, status, chatId) =>
      this.guard.announceAck(messageId, () => this.host.getOnMessageAck()?.(messageId, status, chatId)),
    warn: (message, context) => this.host.logger.warn(message, context),
  });

  constructor(
    private readonly host: BaileysEventsHost,
    private readonly guard: BaileysChangeGuard,
  ) {}

  clearGroupAcks(): void {
    this.groupAcks.clear();
  }

  /** Diagnostic: log a contacts event's size + whether records carry names/lids (and a small sample). */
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
    const list = records ?? [];
    this.host.logger.debug('Baileys contacts event', {
      action: 'baileys_contacts',
      event,
      count: list.length,
      withName: list.filter(r => r.name || r.notify || r.verifiedName).length,
      withLid: list.filter(r => r.lid).length,
      sample: list.slice(0, 3).map(r => ({ id: r.id, name: r.name, notify: r.notify, lid: r.lid, jid: r.jid })),
    });
  }

  /**
   * Baileys `message-receipt.update`: per-participant receipts. Baileys 7.3.1 emits this event for
   * 1:1 chats (carrying `receiptTimestamp`, `readTimestamp`, and `playedTimestamp` alongside
   * `messages.update`) as well as for group and status messages. Only receipts for messages this
   * account sent in group and status chats are reported here (1:1 receipts are handled via
   * `messages.update`); receipts from the account's own linked devices are dropped. The event
   * buffer can merge several receipts of one participant into one entry, so each timestamp the entry
   * carries becomes its own event. For group and status messages, Baileys 7.3.1 still files a
   * `played` receipt under `readTimestamp`, so a played voice note in those chats reports `read`.
   * A group message's receipts also feed {@link GroupAckAggregator}, which reports the `delivered`
   * and `read` acks Baileys raises for no group message.
   */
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
    const onReceipt = this.host.getOnMessageReceipt();
    if (!onReceipt && !this.host.getOnMessageAck()) {
      return;
    }
    const isSelf = selfMatcherFor(this.host);
    for (const { key, receipt } of Array.isArray(updates) ? updates : []) {
      if (
        !key?.id ||
        !key.remoteJid ||
        key.fromMe !== true ||
        !RECEIPT_CHAT_KINDS.has(chatKind(key.remoteJid)) ||
        !receipt?.userJid ||
        isSelf(receipt.userJid) ||
        // A receipt of a change this session made, which is no message a client knows.
        this.host.isOwnChange?.(key.id)
      ) {
        continue;
      }
      const stamps: Array<[MessageReceiptStatus, typeof receipt.receiptTimestamp]> = [
        ['delivered', receipt.receiptTimestamp],
        ['read', receipt.readTimestamp],
        ['played', receipt.playedTimestamp],
      ];
      for (const [status, ts] of stamps) {
        if (ts == null) continue;
        this.host.noteReceived?.(key.remoteJid, key.id);
        const event: MessageReceiptEvent = {
          messageId: key.id,
          chatId: this.host.toNeutralJid(key.remoteJid),
          participant: this.host.toNeutralJid(receipt.userJid),
          status,
          timestamp: toUnixSeconds(ts),
        };
        onReceipt?.(event);
        const generation = this.guard.getStoredWriteGeneration();
        void this.groupAcks
          .record(event, () => this.guard.getStoredWriteGeneration() === generation)
          .catch(error => {
            if (this.guard.getStoredWriteGeneration() !== generation) return;
            this.host.logger.warn('Following the acks of a group message failed', {
              messageId: event.messageId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
    }
  }

  /**
   * Baileys `group-participants.update`: a membership change. Only add/remove map to the neutral
   * join/leave kinds; promote/demote (and 'modify', a phone-number-change rewrite) change no
   * membership and are skipped. The event carries no timestamp, so it is stamped at receipt.
   */
  handleGroupParticipantsUpdate(event: {
    id?: string;
    author?: string;
    authorPn?: string;
    participants?: unknown[];
    action?: string;
  }): void {
    const kind = event.action === 'add' ? 'join' : event.action === 'remove' ? 'leave' : undefined;
    if (!kind || !event.id) {
      return;
    }
    const entries = Array.isArray(event.participants) ? event.participants : [];
    const participantIds = entries
      .map(entry => this.toNeutralGroupParticipantId(entry))
      .filter((jid): jid is string => jid !== null);
    const groupId = this.host.toNeutralJid(event.id);
    // Before anything that can throw: a roster read under way began before this change and does not show it.
    this.groupAcks.membershipChanged(groupId);
    const payload: GroupEvent = {
      kind,
      groupId,
      participantIds,
      timestamp: Math.floor(Date.now() / 1000),
    };
    // authorPn is the phone-dialect twin of a lid author: prefer it so the neutral actor id does
    // not depend on whether the lid->pn mapping happens to be learned yet.
    const actor = event.authorPn ?? event.author;
    if (actor) {
      payload.actorId = this.host.toNeutralJid(actor);
    }
    this.host.getOnGroupEvent()?.(payload);
    if (kind === 'leave') this.forgetLeavers(groupId, entries);
  }

  /**
   * Baileys `groups.upsert`: this session was added to or joined a group. Baileys turns the w:gp2
   * `create` notification into this event and a content-less GROUP_CREATE stub, never into
   * `group-participants.update`. It drops the notification's type and reason, so a new group, an add
   * to an existing group and an invite-link join all arrive alike. Each entry is reported as a join of
   * this session's own id through the participants path, which owns the id guard, the authorPn
   * preference and the receipt timestamp. The entry lists the whole group, so members added with the
   * session are not reported.
   */
  handleGroupsUpsert(
    groups: Array<{ id?: string; author?: string; authorPn?: string; owner?: string; ownerPn?: string }>,
  ): void {
    const selfJid = this.host.normalizedSelfJid();
    if (!selfJid) {
      return; // no own id to report as the joining participant
    }
    // With credentials that carry no `user.lid`, selfMatcherFor matches no lid, so a group this session
    // created that names it by lid alone is reported as a join of itself.
    const isSelf = selfMatcherFor(this.host);
    for (const group of Array.isArray(groups) ? groups : []) {
      // Live, whatsapp-web.js emits no group.join when the session created the group, so that entry is
      // skipped. The acting participant alone does not identify it: an invite-link join may name the
      // joining session there, so the session must also be the group's owner.
      if (
        !group ||
        ((isSelf(group.authorPn) || isSelf(group.author)) && (isSelf(group.ownerPn) || isSelf(group.owner)))
      ) {
        continue;
      }
      this.handleGroupParticipantsUpdate({
        id: group.id,
        author: group.author,
        authorPn: group.authorPn,
        action: 'add',
        participants: [selfJid],
      });
    }
  }

  /**
   * Baileys `group.join-request`: someone asked to join a group the account admins (join-approval
   * on). Only action 'created' maps to the neutral join_request kind; the wwebjs event has no
   * revoke/reject counterpart, so only the shared signal is surfaced. Upstream scope caveat: Baileys 7.3.1
   * emits this event only from the NON_ADMIN_ADD stub (172); the direct self-request stub (144) is
   * unhandled with an upstream TODO (Utils/process-message.js), so an invite-link self-request
   * may produce no event on this engine, though the REST list endpoint still sees it. The pn twins are
   * preferred over lids for the same reason as everywhere else. The event carries no timestamp, so
   * it is stamped at receipt.
   */
  handleGroupJoinRequest(event: {
    id?: string;
    author?: string;
    authorPn?: string;
    participant?: string;
    participantPn?: string;
    action?: string;
    method?: string;
  }): void {
    if (event.action !== 'created' || !event.id) {
      return;
    }
    const participant = event.participantPn ?? event.participant;
    if (!participant) {
      return; // nothing addressable to report
    }
    const payload: GroupEvent = {
      kind: 'join_request',
      groupId: this.host.toNeutralJid(event.id),
      participantIds: [this.host.toNeutralJid(participant)],
      timestamp: Math.floor(Date.now() / 1000),
    };
    const actor = event.authorPn ?? event.author;
    if (actor) {
      payload.actorId = this.host.toNeutralJid(actor);
    }
    this.host.getOnGroupEvent()?.(payload);
  }

  /**
   * Baileys `groups.update`: partial group metadata. Each entry becomes one neutral 'update'
   * GroupEvent with `changes` filled from whichever of subject/desc/announce/restrict it carries
   * (desc -> description, restrict -> locked). Entries about fields the neutral shape does not model
   * (inviteCode, memberAddMode, joinApprovalMode, ...) still emit with empty changes for parity with
   * the wwebjs adapter, which emits uninterpretable updates the same way rather than dropping them.
   *
   * The same event also carries FULL metadata snapshots: groupFetchAllParticipating() emits its
   * entire result set through it (Socket/groups.js `sock.ev.emit('groups.update', ...)`), and
   * this adapter calls that on every connect (hydrateNames) and every REST getGroups(). Real deltas
   * (Utils/process-message.js emitGroupUpdate) carry only `{id, ...oneChangedField, author?}`;
   * snapshots are recognized by their full-metadata markers (participants/creation/subjectTime/
   * owner/size) and skipped, otherwise every reconnect / GET /groups would flood consumers with
   * bogus group.update webhooks whose `changes` were fabricated from the snapshot.
   */
  handleGroupsUpdate(
    updates: Array<{
      id?: string;
      subject?: string;
      desc?: string;
      announce?: boolean;
      restrict?: boolean;
      author?: string;
      authorPn?: string;
      // Full-snapshot markers (extractGroupMetadata); the values are unused, presence is the signal.
      participants?: unknown;
      creation?: unknown;
      subjectTime?: unknown;
      owner?: unknown;
      size?: unknown;
    }>,
  ): void {
    for (const update of Array.isArray(updates) ? updates : []) {
      if (!update?.id) {
        continue;
      }
      // Skip full-metadata snapshots (see the docblock): only real deltas become GroupEvents.
      if ('participants' in update || 'creation' in update || 'subjectTime' in update || 'owner' in update) {
        continue;
      }
      const changes: NonNullable<GroupEvent['changes']> = {};
      if (typeof update.subject === 'string') changes.subject = update.subject;
      if (typeof update.desc === 'string') changes.description = update.desc;
      if (typeof update.announce === 'boolean') changes.announce = update.announce;
      if (typeof update.restrict === 'boolean') changes.locked = update.restrict;
      const payload: GroupEvent = {
        kind: 'update',
        groupId: this.host.toNeutralJid(update.id),
        participantIds: [],
        changes,
        timestamp: Math.floor(Date.now() / 1000),
      };
      const actor = update.authorPn ?? update.author;
      if (actor) {
        payload.actorId = this.host.toNeutralJid(actor);
      }
      this.host.getOnGroupEvent()?.(payload);
    }
  }

  /**
   * Map Baileys' `presence.update` onto the neutral event.
   *
   * The payload is a per-participant map even for a 1:1 chat, where it holds the one contact, so
   * the shape is preserved rather than flattened, and a group reports everyone WhatsApp mentioned.
   * Ids are neutralized on both the chat and each participant, so a consumer never sees a raw
   * `@s.whatsapp.net` or a lid that the phone-dialect side of the API would not accept back.
   *
   * `lastSeen` is absent far more often than not: WhatsApp withholds it whenever the contact's
   * privacy settings do, which is the default for most accounts. That is not an error and is not
   * substituted with a guess.
   */
  handlePresenceUpdate(update: { id?: string; presences?: Record<string, RawPresence> }): void {
    const report = this.host.getOnPresenceUpdate();
    if (!report || !update?.id || !update.presences) return;

    const participants: ParticipantPresence[] = [];
    for (const [participant, data] of Object.entries(update.presences)) {
      const state = data?.lastKnownPresence;
      // An entry with no state says nothing; forwarding it as a guessed 'unavailable' would report
      // a contact offline on the strength of a malformed payload.
      if (!state || !PRESENCE_STATES.has(state)) continue;
      participants.push({
        id: this.host.toNeutralJid(participant),
        state,
        ...(typeof data.lastSeen === 'number' && Number.isFinite(data.lastSeen) ? { lastSeen: data.lastSeen } : {}),
      });
    }
    if (participants.length === 0) return;

    const groupOnlineCount = Object.values(update.presences).find(
      p => typeof p?.groupOnlineCount === 'number',
    )?.groupOnlineCount;
    this.host.getOnPresenceUpdate()?.({
      chatId: this.host.toNeutralJid(update.id),
      participants,
      ...(typeof groupOnlineCount === 'number' ? { groupOnlineCount } : {}),
    });
  }

  /**
   * The members of a group other than this account, or null when the roster is unavailable. A row is this
   * account's when any of its ids is, or when a lid in it is one the session knows the account's phone number
   * for ({@link selfMatcherFor} matches a lid only against the credentials' own `user.lid`, so credentials without
   * one leave a lid-only row with nothing else to be recognised by).
   */
  private async readMemberRoster(groupId: string): Promise<string[][] | null> {
    const generation = this.guard.getStoredWriteGeneration();
    const roster = await this.host.readGroupRoster?.(groupId);
    if (!roster || this.guard.getStoredWriteGeneration() !== generation) return null;
    const isSelf = selfMatcherFor(this.host);
    const ownPhone = userPart(this.host.normalizedSelfJid());
    const isOwnLid = (jid: string): boolean =>
      ownPhone !== '' && parseWaId(jid).kind === 'lid' && this.host.resolvePhone?.(jid) === ownPhone;
    return roster.filter(forms => !forms.some(jid => isSelf(jid) || isOwnLid(jid)));
  }

  /**
   * A member who left is no longer waited for by the group messages whose acks are being followed. Done after
   * the group event is out, which a failure here must not hold back.
   */
  private forgetLeavers(groupId: string, entries: unknown[]): void {
    try {
      this.groupAcks.forget(
        groupId,
        entries.flatMap(entry => this.groupParticipantForms(entry)),
      );
    } catch (error) {
      this.host.logger.warn('Dropping a departed member from the group acks failed', {
        groupId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Every id form one `group-participants.update` entry carries (its `id`, `lid` and `phoneNumber`). */
  private groupParticipantForms(entry: unknown): string[] {
    if (typeof entry === 'string') return entry ? [entry] : [];
    if (!entry || typeof entry !== 'object') return [];
    const e = entry as { phoneNumber?: unknown; id?: unknown; lid?: unknown };
    return [e.id, e.lid, e.phoneNumber].filter((v): v is string => typeof v === 'string' && v.length > 0);
  }

  /**
   * Coerce one `group-participants.update` entry to a neutral user id. Since Baileys v7 the entries
   * are parsed JSON objects (`{ id, phoneNumber?, lid?, ... }`, see Socket/messages-recv.js), not
   * plain JID strings: prefer the phone JID when present (a lid `id` with a known phone resolves to
   * the same neutral @c.us via the mapping, but the inline phoneNumber needs no lookup), then the
   * bare id, then the lid. Plain-string entries (the pre-v7 shape) pass through the same normalizer.
   */
  private toNeutralGroupParticipantId(entry: unknown): string | null {
    if (typeof entry === 'string') {
      return entry ? this.host.toNeutralJid(entry) : null;
    }
    if (entry && typeof entry === 'object') {
      const e = entry as { phoneNumber?: unknown; id?: unknown; lid?: unknown };
      const jid = [e.phoneNumber, e.id, e.lid].find((v): v is string => typeof v === 'string' && v.length > 0);
      return jid ? this.host.toNeutralJid(jid) : null;
    }
    return null;
  }
}
