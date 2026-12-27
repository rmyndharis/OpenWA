import { setTimeout as pause } from 'node:timers/promises';
import type { GroupMetadata, WASocket } from '@whiskeysockets/baileys';
import { type createLogger } from '../../common/services/logger.service';
import { chatKind, parseWaId } from '../identity/wa-id';
import { readGroupMetadata, type GroupMetadataCache } from './baileys-group-metadata-cache';
import type { PostedStatus } from './baileys-status';

/** As many messages as Baileys keeps to send again (DEFAULT_RECENT_MESSAGE_CACHE_SIZE in Utils/message-retry-manager.js). */
const REMEMBERED_SENDS = 256;

/**
 * Who may be sent a message again.
 *
 * A device that cannot read a message asks for it by its id, and Baileys 7.2.4 answers whoever asks (GHSA-x2pr-g2wh-m7pq):
 * somebody the message never went to could have a group message or a status sent to them, and the keys in their request
 * replaced the session with them. scripts/patch-baileys-receipts.js asks here first. A one-to-one chat is not looked at:
 * a request there names its own chat, and the message is looked up in that one. Nobody is recorded for a broadcast list,
 * which this device does not send to: only the account itself may ask for a message of one.
 */
export class BaileysResendGuard {
  /** Whom each group message and status went to, the latest {@link REMEMBERED_SENDS} of them. */
  private readonly sentTo = new Map<string, readonly string[]>();
  /** The rosters read for a check, each of which answers every later request for as long as it is kept. */
  private readonly checked = new WeakSet<GroupMetadata>();

  constructor(
    private readonly host: {
      readonly logger: ReturnType<typeof createLogger>;
      toNeutralJid(jid: string): string;
      postedStatus?(id: string): PostedStatus | undefined;
    },
    private readonly rosters: GroupMetadataCache,
    private readonly readAgainAfterMs = 1_000,
  ) {}

  /** The library tells whom a message goes to while it sends it. */
  record(chat: string, id: string, recipients: readonly string[]): void {
    this.sentTo.set(`${chat} ${id}`, recipients);
    if (this.sentTo.size > REMEMBERED_SENDS) this.sentTo.delete(this.sentTo.keys().next().value!);
  }

  /**
   * Which of the messages it names `requester`, a device of the account or of a contact, may have: all of them if it is
   * the account itself or a member of their group, else those that went to it. A member who is missing from the list a
   * message was sent by is the one who cannot read it, so the group is read again before a request is refused.
   */
  async allowed(sock: WASocket, chat: string, ids: string[], requester: string): Promise<string[]> {
    const kind = chatKind(chat);
    if (kind !== 'group' && kind !== 'status' && kind !== 'broadcast') return ids;
    // Whoever is listed by phone number can ask by privacy id, and the other way round.
    const mapping = sock.signalRepository?.lidMapping;
    const twin = await (
      parseWaId(requester).kind === 'lid'
        ? mapping?.getPNForLID(requester)
        : mapping?.getLIDForPN(requester, { useUSync: false })
    )?.catch(() => null);
    const asking = [requester, ...(twin ? [twin] : [])].map(jid => this.host.toNeutralJid(jid));
    const named = (jids: ReadonlyArray<string | null | undefined>): boolean =>
      jids.some(jid => !!jid && asking.includes(this.host.toNeutralJid(jid)));

    if (named([sock.user?.id, sock.user?.lid])) return ids;
    const wentTo = (id: string): readonly string[] =>
      this.sentTo.get(`${chat} ${id}`) ?? (kind === 'status' ? this.host.postedStatus?.(id)?.jids : undefined) ?? [];
    const theirs = ids.filter(id => named(wentTo(id)));
    if (theirs.length === ids.length) return theirs;
    const refused = { chatId: chat, msgIds: ids.filter(id => !theirs.includes(id)), requester };
    try {
      if (kind === 'group' && (await this.isMember(sock, chat, named))) return ids;
      this.host.logger.warn('Refusing to send a message again to somebody it did not go to', refused);
    } catch (error) {
      this.host.logger.warn('Could not read the group to check who asks for a message again; refusing', {
        ...refused,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return theirs;
  }

  private async isMember(sock: WASocket, group: string, named: (jids: string[]) => boolean): Promise<boolean> {
    // A list shorter than the count WhatsApp gives with it, or a community's that names its admins alone, is not whole:
    // it cannot tell who is no member.
    const mayList = ({ participants, isCommunity, isCommunityAnnounce, size }: GroupMetadata): boolean =>
      (size ?? 0) > participants.length ||
      ((!!isCommunity || !!isCommunityAnnounce) && participants.every(({ admin }) => !!admin)) ||
      named(participants.flatMap(({ id, lid, phoneNumber }) => [id, lid ?? '', phoneNumber ?? '']));
    const cached = this.rosters.peek(group);
    if (cached && mayList(cached)) return true;
    if (cached && this.checked.has(cached)) return false;
    if (cached) this.rosters.invalidate(group);
    const read = (): Promise<GroupMetadata> => readGroupMetadata(this.rosters, sock, group);
    // One query that fails must not cost a member the message.
    const roster = await read().catch(() => pause(this.readAgainAfterMs).then(read));
    this.checked.add(roster);
    return mayList(roster);
  }
}
