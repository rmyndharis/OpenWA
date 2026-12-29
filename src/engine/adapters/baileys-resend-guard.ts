import { setTimeout as pause } from 'node:timers/promises';
import type { GroupMetadata, WASocket } from '@whiskeysockets/baileys';
import { hasUnknownOutcome } from '../../common/errors/engine-not-sent.error';
import { type createLogger } from '../../common/services/logger.service';
import { chatKind, parseWaId } from '../identity/wa-id';
import { readGroupMetadata, type GroupMetadataCache } from './baileys-group-metadata-cache';
import { isFailedWrite } from './baileys-query-deadline';
import type { PostedStatus } from './baileys-status';

/** As many messages as Baileys keeps to send again (DEFAULT_RECENT_MESSAGE_CACHE_SIZE in Utils/message-retry-manager.js). */
const REMEMBERED_SENDS = 256;

/** As many deletions as the session keeps changes to send again. */
const REMEMBERED_DELETIONS = 1000;

/** Nearly every message is confirmed and few are asked for again, so these push each other out much sooner. */
const REMEMBERED_RECEIPTS = 5000;

/** Who asked for a group message or a status again, and what became of the copies. */
interface Asked {
  /** Whose phones asked, by neutral id, with the account among them. */
  readonly phones: Set<string>;
  /** The devices of the account that asked. */
  readonly own: Set<string>;
  /** The devices that were given a copy. */
  readonly devices: Set<string>;
  /** What WhatsApp refused since, by the device where it names one. */
  readonly refused: Set<string | symbol>;
}

/** Set a key as the newest of a map that keeps its latest `limit`. */
function setNewest<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

/** Whether a group's list names all of its members: not one shorter than its count, or a community's of admins alone. */
const isWhole = ({ participants, isCommunity, isCommunityAnnounce, size }: GroupMetadata): boolean =>
  (size ?? 0) <= participants.length &&
  !((isCommunity || isCommunityAnnounce) && participants.every(({ admin }) => !!admin));

/**
 * Who may be sent a message again.
 *
 * A device that cannot read a message asks for it by its id, and so can somebody the message never went to
 * (GHSA-x2pr-g2wh-m7pq). Baileys 7.3.1 checks who asks, but after a restart it gives a status to anybody, and it refuses
 * a member the list of their group leaves out. scripts/patch-baileys-receipts.js asks here first, and the answer given
 * here takes the place of the library's. A one-to-one chat is not looked at: a request there names its own chat, and the
 * message is looked up in that one. Nobody is recorded for a broadcast list, which this device does not send to: only the
 * account itself may ask for a message of one.
 */
export class BaileysResendGuard {
  /** Whom each group message and status went to, the latest {@link REMEMBERED_SENDS} of them. */
  private readonly sentTo = new Map<string, readonly string[]>();
  /** Who asked for each group message or status again, the latest {@link REMEMBERED_SENDS} of them. */
  private readonly askedBy = new Map<string, Asked>();
  /** The group messages and statuses somebody other than the account confirmed. */
  private readonly received = new Map<string, true>();
  /** Whether the deletions for everyone of a message or a status that went out stand, by its id. */
  private readonly deletions = new Map<string, Promise<boolean>>();
  /** The rosters read for a check, each of which answers every later request for as long as it is kept. */
  private readonly checked = new WeakSet<GroupMetadata>();

  constructor(
    private readonly host: {
      readonly logger: ReturnType<typeof createLogger>;
      toNeutralJid(jid: string): string;
      postedStatus?(id: string): PostedStatus | undefined;
      isWithdrawn?(id: string): Promise<boolean>;
    },
    private readonly rosters: GroupMetadataCache,
    private readonly readAgainAfterMs = 1_000,
  ) {}

  /** The library tells whom a message goes to while it sends it. */
  record(chat: string, id: string, recipients: readonly string[]): void {
    setNewest(this.sentTo, `${chat} ${id}`, recipients, REMEMBERED_SENDS);
  }

  /** Whether the account sent this message to this group, or posted this status, lately. */
  wasSent(chat: string, id: string): boolean {
    return this.sentTo.has(`${chat} ${id}`);
  }

  /** Somebody other than the account confirmed this group message or status. */
  noteReceived(chat: string, id: string): void {
    setNewest(this.received, `${chat} ${id}`, true, REMEMBERED_RECEIPTS);
  }

  /** WhatsApp refused something under this id. For the copy one device of a group was sent it names the device. */
  noteRefused(chat: string, id: string, device?: string): void {
    this.askedBy.get(`${chat} ${id}`)?.refused.add(device ?? Symbol());
  }

  /**
   * Whether what WhatsApp refused under this id is the copy for one device: somebody has this group message or status, or a
   * device asked for it again, which WhatsApp had passed on by then. Once every phone it went to asked, every device but
   * the account's own that did was refused its copy and nobody confirmed the message, nobody may have it, and the refusal
   * is one of the message after all.
   */
  isOneCopy(chat: string, id: string): boolean {
    const message = `${chat} ${id}`;
    if (this.received.has(message)) return true;
    const asked = this.askedBy.get(message);
    if (!asked?.devices.size) return false;
    const { phones, own, devices, refused } = asked;
    // One that names no device, as for a status, can be of any of them.
    if (refused.size < devices.size && [...devices].some(by => !refused.has(by) && !own.has(by))) return true;
    let to = this.wentTo(chat, id);
    // Sent before a restart, or too long ago to be remembered: the members of the group, while their list is kept.
    const roster = to.length ? undefined : this.rosters.peek(chat);
    if (roster && isWhole(roster)) to = roster.participants.map(member => member.id);
    return !(to.length && to.every(jid => phones.has(this.host.toNeutralJid(jid))));
  }

  /**
   * A deletion of this message or status for everyone goes out: it is given to nobody any more, unless WhatsApp turns the
   * deletion down, or it never left.
   */
  withdraw(id: string, deletion: Promise<unknown>): void {
    const earlier = this.deletions.get(id);
    const stands = deletion.then(
      () => true,
      async (error: unknown) => hasUnknownOutcome(error) || isFailedWrite(error) || !!(await earlier),
    );
    setNewest(this.deletions, id, stands, REMEMBERED_DELETIONS);
  }

  /** Whether a deletion of it for everyone stands, once the answer to one that is out came, or its time is up. */
  async isWithdrawn(id: string): Promise<boolean> {
    return (await this.deletions.get(id)) ?? false;
  }

  /** Whom a group message or a status went to, as far as that is known. */
  private wentTo(chat: string, id: string): readonly string[] {
    return (
      this.sentTo.get(`${chat} ${id}`) ??
      (chatKind(chat) === 'status' ? this.host.postedStatus?.(id)?.jids : undefined) ??
      []
    );
  }

  /**
   * Which of the messages it names `requester`, a device of the account or of a contact, may have: all of them if it is
   * the account itself or a member of their group, else those that went to it. A member who is missing from the list a
   * message was sent by is the one who cannot read it, so the group is read again before a request is refused.
   */
  async allowed(sock: WASocket, chat: string, ids: string[], requester: string): Promise<string[]> {
    const theirs = await this.entitled(sock, chat, await this.notWithdrawn(ids), requester);
    // One may have been deleted while the group was read.
    const given = await this.notWithdrawn(theirs);
    for (const id of given) {
      const asked = this.askedBy.get(`${chat} ${id}`);
      asked?.devices.add(requester);
      asked?.refused.delete(requester); // another copy goes out to it
    }
    return given;
  }

  /** What was deleted for everyone is given to nobody any more, and nor is an edit, which holds the text of its message. */
  private async notWithdrawn(ids: string[]): Promise<string[]> {
    const gone = await Promise.all(ids.map(async id => this.host.isWithdrawn?.(id)));
    return ids.filter((_id, at) => !gone[at]);
  }

  private async entitled(sock: WASocket, chat: string, asked: string[], requester: string): Promise<string[]> {
    const kind = chatKind(chat);
    if (!asked.length || (kind !== 'group' && kind !== 'status' && kind !== 'broadcast')) return asked;
    // Whoever is listed by phone number can ask by privacy id, and the other way round.
    const mapping = sock.signalRepository?.lidMapping;
    const twin = await (
      parseWaId(requester).kind === 'lid'
        ? mapping?.getPNForLID(requester)
        : mapping?.getLIDForPN(requester, { useUSync: false })
    )?.catch(() => null);
    const neutral = (jids: ReadonlyArray<string | null | undefined>): string[] =>
      jids.flatMap(jid => (jid ? [this.host.toNeutralJid(jid)] : []));
    const own = neutral([sock.user?.id, sock.user?.lid]);
    const asking = neutral([requester, twin]);
    const isOwn = own.some(jid => asking.includes(jid));
    for (const id of asked) {
      const message = `${chat} ${id}`;
      const by: Asked = this.askedBy.get(message) ?? {
        phones: new Set(own),
        own: new Set(),
        devices: new Set(),
        refused: new Set(),
      };
      if (!Number(parseWaId(requester).device)) asking.forEach(phone => by.phones.add(phone));
      if (isOwn) by.own.add(requester);
      setNewest(this.askedBy, message, by, REMEMBERED_SENDS);
    }
    const named = (jids: ReadonlyArray<string>): boolean => neutral(jids).some(jid => asking.includes(jid));

    if (isOwn) return asked;
    const theirs = asked.filter(id => named(this.wentTo(chat, id)));
    if (theirs.length === asked.length) return theirs;
    const refused = { chatId: chat, msgIds: asked.filter(id => !theirs.includes(id)), requester };
    try {
      if (kind === 'group' && (await this.isMember(sock, chat, named))) return asked;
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
    // An incomplete roster does not establish membership. Require a named member, or an existing recipient.
    const mayList = (roster: GroupMetadata): boolean =>
      named(roster.participants.flatMap(({ id, lid, phoneNumber }) => [id, lid ?? '', phoneNumber ?? '']));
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
