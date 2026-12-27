import { randomBytes } from 'node:crypto';
import type * as BaileysLib from '@whiskeysockets/baileys';
import type { BinaryNode, GroupMetadata, WAMessage, WASocket } from '@whiskeysockets/baileys';
import {
  Group,
  GroupInfo,
  GroupJoinInfo,
  GroupMemberAddMode,
  GroupMembershipRequest,
  GroupMembershipRequestMethod,
  MediaInput,
  ParticipantOperationResult,
} from '../interfaces/whatsapp-engine.interface';
import { mapBaileysGroup, mapBaileysGroupInfo } from './baileys-group-mapper';
import { GroupNotFoundError } from '../../common/errors/group-not-found.error';
import { assertReadableImage, resolveMediaBuffer } from './baileys-messaging';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { markNothingSent } from '../../common/errors/engine-not-sent.error';
import { InvalidInviteCodeError } from '../../common/errors/invalid-invite-code.error';
import { type createLogger } from '../../common/services/logger.service';
import {
  BAILEYS_QUERY_BUDGET_MS,
  acceptedByWhatsApp,
  confirmedWrite,
  listenForAnswer,
  withQueryDeadline,
} from './baileys-query-deadline';
import { toParticipantWid, userPart } from '../identity/wa-id';
import { assertBuildableId } from './baileys-identity-query';
import { ADDED_BY_PHONE_NUMBER, isRefused } from './participant-outcomes';

/**
 * Group-domain operations extracted from BaileysAdapter. The adapter keeps the public
 * methods as thin forwarders and injects this narrow host surface via closures, so the
 * delegate never touches lifecycle state directly.
 */
export interface BaileysGroupsHost {
  /** This session's egress proxy URL (snapshotted at session start), or undefined when direct. */
  sessionProxyUrl(): string | undefined;
  ensureReady(): void;
  /** Post-ensureReady socket handle — call host.ensureReady() first. */
  getSocket(): WASocket;
  readonly logger: ReturnType<typeof createLogger>;
  toNeutralJid(jid: string): string;
  toEngineJid(jid: string): string;
  normalizedSelfJid(): string;
  /**
   * The digits of the phone number WhatsApp reported for a LID and for no other, or null. A number that was only
   * looked up does not count, nor one reported for two LIDs: a write goes to whoever holds that number.
   */
  phoneOfLid(lid: string): Promise<string | null>;
  /** The LID WhatsApp holds for a phone number, or null when it holds none. Asks WhatsApp. */
  lidOfPhone(phone: string): Promise<string | null>;
  /** Learn lid->pn pairs (write-through to the persistent table); no-ops pairs missing either side. */
  addLidMappings(mappings: { lid?: string; pn?: string }[]): void;
  /** Drop the group's cached metadata, which a group send reuses: its members or settings are changing. */
  forgetGroupMetadata?(groupId: string): void;
  /** Lazily loaded @whiskeysockets/baileys module (ESM-only; loaded on first connect, not at boot). */
  loadLib(): Promise<typeof BaileysLib>;
  /** An id for a change that is about to go out, recorded so that its receipts are skipped. */
  newChangeId(): Promise<string>;
  /** Keep a change that went out, for a device that cannot read it and asks again (see BaileysMessagingHost). */
  rememberOwnChange?(change: WAMessage): void;
}

/**
 * WA error code of a SERVER-refused Baileys query, or undefined for a transport/local failure.
 *
 * A numeric `data` is the whole discriminator, and it is sufficient: `query()` runs
 * `assertNodeErrorFree(result)` before it returns (Socket/socket.js), and that throws
 * `new Boom(text, { data: +errNode.attrs.code })` (WABinary/generic-utils.js). So every refusal
 * that can reach a caller through `query()` already carries its WA code as a number.
 *
 * There used to be a second branch reading `output.statusCode` whenever `data !== undefined`,
 * meant for `extractGroupMetadata`'s error-node throw (Socket/groups.js). It did the opposite of
 * its purpose: Boom's constructor destructures `data = null` (@hapi/boom lib/index.js), so NO
 * Boom ever has `data === undefined` and the guard was always true. Every transport Boom therefore
 * matched — `Boom('Connection Closed', { statusCode: 428 })` returned 428, inside the 4xx window,
 * so a dead socket was reported as `403 admin rights or permissions may be missing`. The branch was
 * also unnecessary: its target throw cannot be reached through `query()`, because a result carrying
 * an `<error>` child has already thrown from assertNodeErrorFree's identical lookup.
 *
 * Only the IQ error channel is decoded here. WhatsApp's w:mex surface reports a refusal as a
 * GraphQL error inside a SUCCESSFUL iq, which never passes through assertNodeErrorFree and carries
 * an object rather than a numeric `data` — see wmexRefusalCode in baileys-channels.ts. Widening this
 * function to accept an object `data` would also swallow promiseTimeout's Boom, which carries
 * `{ stack }` alongside a 4xx DisconnectReason code, so the two channels stay separate.
 */
export function refusedStatusCode(error: unknown): number | undefined {
  const err = error as { data?: unknown } | null | undefined;
  return typeof err?.data === 'number' ? err.data : undefined;
}

/**
 * Run a socket write and map a SERVER refusal (a 4xx-class WA code: admin rights missing, not
 * permitted, not acceptable) to EngineRefusedError — HTTP 403, the same status the whatsapp-web.js
 * adapter gives these causes — instead of letting the raw Boom escape as a 500. Transport/local
 * failures (dropped socket, timeout) propagate untouched: folding them in would report a dead
 * connection as a permissions problem.
 *
 * WA codes 408 and 429 (timed out, rate limited) become EngineTransportError (503) instead: a
 * throttled caller has not been refused, and a retry may succeed. A 429 is the EngineThrottledError
 * subclass, since a throttled request was not applied and a paced write can give its budget back.
 *
 * `notFound`, when given, takes WA code 404 (item-not-found) instead: a caller whose request names a
 * single resource maps it to that resource's not-found error rather than a permissions refusal.
 */
export async function mapServerRefusal<T>(
  operation: string,
  op: () => Promise<T>,
  classify: (error: unknown) => number | undefined = refusedStatusCode,
  notFound?: () => Error,
): Promise<T> {
  try {
    return await op();
  } catch (error) {
    const code = classify(error);
    if (code === 404 && notFound) {
      throw notFound();
    }
    if (code === 429) {
      throw new EngineThrottledError(`${operation} was rate-limited by WhatsApp (code ${code})`);
    }
    if (code === 408) {
      throw new EngineTransportError(`${operation} was timed out by WhatsApp (code ${code})`);
    }
    if (code !== undefined && code >= 400 && code < 500) {
      throw new EngineRefusedError(
        `${operation} was refused by WhatsApp (code ${code}) — admin rights or permissions may be missing`,
      );
    }
    throw error;
  }
}

/**
 * Fold neutral `<phone>@c.us` participant ids back to the engine wire dialect (`@s.whatsapp.net`) before
 * a group write. `@lid` (a first-class addressing mode) and the group id itself are left untouched.
 *
 * A BARE number is qualified first. `toEngineJid` folds only an already-domained user id, so a bare
 * number used to travel verbatim into the participant node — and Baileys' encoder writes an
 * un-domained string as a packed nibble rather than a JID_PAIR, so WhatsApp received an attribute
 * that was not a JID and the write did nothing. The bare form is the documented convenience input on
 * these routes and the service guard accepts it, so it has to be addressable by the time it lands here.
 */
export function toEngineParticipants(participants: string[], toEngineJid: (jid: string) => string): string[] {
  return participants.map(p => toEngineJid(toParticipantWid(p)));
}

/** Somebody a group request is about. Without a `jid` WhatsApp is not asked about them. */
type AskedPerson = { id: string; jid?: string };

/** What the library reads of one person in WhatsApp's answer. The answer to join requests has no phone number. */
type PersonAnswer = { status: string; jid?: string; phoneNumber?: string };

/** The ids to ask WhatsApp about, each once: a LID and a phone number can name the same person. */
const askedAbout = (people: AskedPerson[]): string[] => [...new Set(people.flatMap(({ jid }) => jid ?? []))];

/** The children of `node` with this tag. */
const childNodes = (node: BinaryNode | undefined, tag: string): BinaryNode[] =>
  Array.isArray(node?.content) ? node.content.filter(child => child.tag === tag) : [];

/**
 * The request the library's `groupCreate` and `groupLeave` make, answered with WhatsApp's own node. Both of those drop
 * the `error` WhatsApp puts on an entry it turned down, inside an answer that is otherwise a success.
 */
const askGroupServer = (sock: WASocket, request: BinaryNode): Promise<BinaryNode> =>
  sock.query({
    tag: 'iq',
    attrs: { to: '@g.us', type: 'set', xmlns: 'w:g2' },
    content: [request],
  }) as Promise<BinaryNode>;

/** The neutral method tokens — Baileys' wire tokens are already this vocabulary. */
const MEMBERSHIP_REQUEST_METHODS: readonly GroupMembershipRequestMethod[] = [
  'invite_link',
  'non_admin_add',
  'linked_group_join',
];

/**
 * The lid->phone twins a group roster carries inline (`participant.phoneNumber`, `metadata.ownerPn`).
 *
 * `resolvePhone` (session store) reads only the lid map that 1:1 traffic, message keys, history and
 * directed sends feed, so a member present solely in a group roster (never messaged, not a saved
 * contact) resolves to `null` on `GET /contacts/{lid}/phone`, even though the roster just fetched
 * carries their number (#1510). Harvesting the roster twins makes a fetched group's `@lid` members
 * resolvable thereafter, reusing the same write-through the message-key path uses. Only `@lid`-addressed
 * ids are harvested: a phone-addressed participant has no lid to key, and its `phoneNumber` would
 * otherwise key a bogus phone->phone pair.
 */
export function collectGroupLidTwins(metadata: GroupMetadata): { lid: string; pn: string }[] {
  const twins: { lid: string; pn: string }[] = [];
  for (const p of metadata.participants ?? []) {
    if (p.id?.endsWith('@lid') && p.phoneNumber) {
      twins.push({ lid: p.id, pn: p.phoneNumber });
    }
  }
  if (metadata.owner?.endsWith('@lid') && metadata.ownerPn) {
    twins.push({ lid: metadata.owner, pn: metadata.ownerPn });
  }
  return twins;
}

export class BaileysGroups {
  constructor(
    private readonly host: BaileysGroupsHost,
    private readonly queryBudgetMs: number = BAILEYS_QUERY_BUDGET_MS,
  ) {}

  /** Bound a write whose confirmation the library discards; see baileys-query-deadline.ts. */
  private confirmed<T>(work: Promise<T>, operation: string): Promise<T> {
    return confirmedWrite(work, this.queryBudgetMs, operation);
  }

  /** Post-ensureReady socket handle. */
  private sock(): WASocket {
    return this.host.getSocket();
  }

  /**
   * {@link mapServerRefusal} for a request that names one group: WhatsApp's item-not-found (404)
   * means the group does not exist or is not visible to the account, which getGroupInfo already
   * reads as not-found, so it answers 404 as whatsapp-web.js does rather than a 403 permissions
   * refusal. The w:g2 group IQs are addressed to the group jid, and a leave names only that group.
   */
  private async groupWrite<T>(groupId: string, operation: string, op: () => Promise<T>): Promise<T> {
    try {
      return await mapServerRefusal(operation, op, refusedStatusCode, () => new GroupNotFoundError(groupId));
    } finally {
      // A group write may change who is in the group and how it sends, confirmed or not, so the next send
      // to it reads the group again instead of reusing the participant list cached before.
      this.host.forgetGroupMetadata?.(groupId);
    }
  }

  async getGroups(): Promise<Group[]> {
    this.host.ensureReady();
    // groupFetchAllParticipating yields {} for BOTH an unanswered query and an account with no
    // groups, so the empty list carries no signal — only our own clock separates them, and an
    // empty list is the shape a caller is least able to question.
    let all: Awaited<ReturnType<WASocket['groupFetchAllParticipating']>>;
    try {
      all = await withQueryDeadline(
        this.sock().groupFetchAllParticipating(),
        this.queryBudgetMs,
        'WhatsApp did not answer the group list query in time',
      );
    } catch (err) {
      // A throttle is retryable, as on getGroupInfo. Any other refusal keeps its old shape: folding
      // it into mapServerRefusal's 403 would claim a permissions problem for a plain list read.
      const code = refusedStatusCode(err);
      if (code === 408 || code === 429) {
        throw new EngineTransportError(`WhatsApp rate-limited or timed out the group list query (code ${code})`);
      }
      throw err;
    }
    const self = this.host.normalizedSelfJid();
    return Object.values(all).map(metadata => mapBaileysGroup(metadata, self, jid => this.host.toNeutralJid(jid)));
  }

  async getGroupInfo(groupId: string): Promise<GroupInfo | null> {
    this.host.ensureReady();
    try {
      const metadata = await withQueryDeadline(
        this.sock().groupMetadata(this.host.toEngineJid(groupId)),
        this.queryBudgetMs,
        'WhatsApp did not answer the group metadata query in time',
      );
      // Feed the roster's inline phone twins into the lid map so this group's @lid members become
      // resolvable via GET /contacts/{lid}/phone even if they have never messaged this account (#1510).
      this.host.addLidMappings(collectGroupLidTwins(metadata));
      return mapBaileysGroupInfo(metadata, jid => this.host.toNeutralJid(jid), this.host.normalizedSelfJid());
    } catch (err) {
      // Only a SERVER refusal may become null (→ service 404): the group does not exist or the
      // account cannot see it. Anything else — a dropped socket, a timeout, a protocol error —
      // folded into null makes a dead transport look like a missing group, so it propagates.
      // Every other 4xx answer (a malformed or non-group id) is not-found too, as getGroupJoinInfo reads it.
      const code = refusedStatusCode(err);
      if (code === 408 || code === 429) {
        throw new EngineTransportError(`WhatsApp rate-limited or timed out the group metadata query (code ${code})`);
      }
      if (code !== undefined && code >= 400 && code < 500) {
        this.host.logger.debug('groupMetadata refused; treating as not-found', {
          groupId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null; // not a group / not visible to this account
      }
      throw err;
    }
  }

  /**
   * Deliberately NOT bounded by a deadline, unlike the reads either side of it. Creating a group is
   * the one non-idempotent operation here, and 503 is a status a client that retries a POST replays (the Go SDK
   * does with an Idempotency-Key or a Retry-After, sdk/go/retry.go) — an OpenWA deadline abandons the call without
   * cancelling it, so a slow-but-succeeding create could be issued again and leave duplicate groups. An
   * unanswered query therefore still surfaces opaquely rather than as something retryable, and so
   * does WA code 408: a server timeout does not say whether the group was created.
   */
  async createGroup(name: string, participants: string[]): Promise<Group> {
    let sock: WASocket;
    let engineParticipants: string[];
    try {
      this.host.ensureReady();
      this.assertParticipants(participants);
      const people = await this.namedByPhone(participants);
      engineParticipants = askedAbout(people.map(({ id, jid }) => ({ id, jid: jid ?? id })));
      sock = this.sock();
    } catch (error) {
      throw markNothingSent(error);
    }
    const answer = await mapServerRefusal(
      'Creating the group',
      () =>
        askGroupServer(sock, {
          tag: 'create',
          // The key is what WhatsApp tells a repeat of this create by, in the form the library gives it.
          attrs: { subject: name, key: `3EB0${randomBytes(9).toString('hex').toUpperCase()}` },
          content: engineParticipants.map(jid => ({ tag: 'participant', attrs: { jid } })),
        }),
      error => {
        const code = refusedStatusCode(error);
        return code === 408 ? undefined : code;
      },
    ).catch((error: unknown) => {
      // A server 4xx IQ refusal (excluding 408 timeout) created no group, matching GroupService.contactedNobody.
      throw error instanceof EngineRefusedError ? markNothingSent(error) : error;
    });
    const [group] = childNodes(answer, 'group');
    if (!group?.attrs.id) {
      throw new Error("WhatsApp's answer to the create names no group");
    }
    const metadata = {
      id: group.attrs.id.includes('@') ? group.attrs.id : `${group.attrs.id}@g.us`,
      subject: group.attrs.subject,
      // Everyone asked for is listed: WhatsApp marks who it did not add with an `error`.
      participants: childNodes(group, 'participant')
        .filter(({ attrs }) => !attrs.error)
        .map(({ attrs }) => ({ id: attrs.jid, phoneNumber: attrs.phone_number, admin: attrs.type ?? null })),
    } as GroupMetadata;
    return mapBaileysGroup(metadata, this.host.normalizedSelfJid(), jid => this.host.toNeutralJid(jid));
  }

  async addParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runParticipantsUpdate(groupId, participants, 'add');
  }

  async removeParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runParticipantsUpdate(groupId, participants, 'remove');
  }

  async promoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runParticipantsUpdate(groupId, participants, 'promote');
  }

  async demoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runParticipantsUpdate(groupId, participants, 'demote');
  }

  /**
   * Refuses a malformed participant, as whatsapp-web.js does. A privacy id this session knows no phone for goes, as
   * written, into a removal, a promotion, a demotion or a new group, and WhatsApp is waited on for its answer about it.
   */
  private assertParticipants(participants: string[]): void {
    participants.forEach(id => assertBuildableId(id, toParticipantWid(id)));
  }

  /**
   * WhatsApp takes people into a group by phone number: it refuses a whole add that names one of them by a LID alone.
   * Somebody given as a LID is named by the number behind it, and by nothing when this session does not know that.
   */
  private async namedByPhone(participants: string[]): Promise<AskedPerson[]> {
    const people: AskedPerson[] = [];
    for (const id of participants.map(toParticipantWid)) {
      const phone = id.endsWith('@lid') ? await this.host.phoneOfLid(id) : undefined;
      if (phone === null) people.push({ id });
      else people.push({ id, jid: this.host.toEngineJid(phone ? `${phone}@c.us` : id) });
    }
    return people;
  }

  /**
   * What became of each person, by the id and in the order the caller named them; an answer about somebody under an id
   * nobody was named by comes last. WhatsApp answers with the id the group uses, mostly a LID, and the phone number
   * beside it. In the answer to an add, somebody named by number alone has no account.
   */
  private outcomes(
    people: AskedPerson[],
    answers: PersonAnswer[],
    notAsked: Pick<ParticipantOperationResult, 'status' | 'message'>,
  ): ParticipantOperationResult[] {
    const outcome = (id: string, { status, jid, phoneNumber }: PersonAnswer): ParticipantOperationResult => ({
      id,
      success: status === '200',
      status: !jid && phoneNumber ? 404 : Number.isFinite(Number(status)) ? Number(status) : undefined,
    });
    // An answer that names another LID than the one the caller gave is about another account, whatever its number.
    const ofAnother = (id: string, answered?: string) =>
      id.endsWith('@lid') && !!answered?.endsWith('@lid') && userPart(answered) !== userPart(id);
    const unclaimed = new Set(answers);
    const named = people.map(({ id, jid }) => {
      if (!jid) return { id, success: false, ...notAsked };
      const answer = answers.find(each => (each.jid === jid || each.phoneNumber === jid) && !ofAnother(id, each.jid));
      if (answer) unclaimed.delete(answer);
      return answer && outcome(id, answer);
    });
    const others = [...unclaimed].map(answer =>
      outcome(this.host.toNeutralJid(answer.phoneNumber ?? answer.jid ?? ''), answer),
    );
    // Somebody with no answer of their own is told by one of the others, when there is one, and else said nothing of.
    const told = named.flatMap((result, at) =>
      result ? [result] : others.length ? [] : [{ id: people[at].id, success: false }],
    );
    return [...told, ...others];
  }

  /**
   * Baileys `groupParticipantsUpdate` resolves a per-participant `[{status, jid}]` array where
   * `status` is the server's error attr or '200' (Socket/groups.js) — discarding it turned
   * every not-admin/not-registered/already-member refusal into a reported success. Map the entries
   * verbatim; THROW only when the operation failed for every requested participant (a refusal of
   * the operation itself → HTTP 403) or the server returned no outcome at all.
   *
   * The per-participant array is not the only refusal channel: WhatsApp can reject the IQ itself,
   * and `assertNodeErrorFree` then throws with the WA code on `data`. Every other write in this file
   * routes through {@link mapServerRefusal} for exactly that; this one did not, so a batch-level
   * refusal escaped as an unhandled error (HTTP 500) instead of the 403 its siblings give. The
   * deadline stays INSIDE the mapping so a timeout is still reported as a timeout — `refusedStatusCode`
   * only classifies a numeric `data`, so a transport Boom passes through untouched.
   */
  private async runParticipantsUpdate(
    groupId: string,
    participants: string[],
    action: 'add' | 'remove' | 'promote' | 'demote',
  ): Promise<ParticipantOperationResult[]> {
    this.host.ensureReady();
    this.assertParticipants(participants);
    const people: AskedPerson[] =
      action === 'add'
        ? await this.namedByPhone(participants).catch((error: unknown) => {
            throw markNothingSent(error);
          })
        : participants.map(toParticipantWid).map(id => ({ id, jid: this.host.toEngineJid(id) }));
    const asked = askedAbout(people);
    // An unanswered query yields [], which the empty-results guard below would report as a refusal
    // — a dead transport sold to the caller as a permissions problem.
    const raw = asked.length
      ? await this.groupWrite(groupId, `The participant ${action}`, () =>
          withQueryDeadline(
            this.sock().groupParticipantsUpdate(groupId, asked, action),
            this.queryBudgetMs,
            `WhatsApp did not answer the participant ${action} in time`,
          ),
        )
      : [];
    const results = this.outcomes(people, raw ?? [], { status: 400, message: ADDED_BY_PHONE_NUMBER });
    if (results.length === 0) {
      throw new EngineRefusedError(
        `groupParticipantsUpdate(${action}) returned no per-participant outcome for group ${groupId}`,
      );
    }
    if (results.every(isRefused)) {
      const detail = results.map(r => `${r.id || '?'} (${r.status ?? '?'})`).join(', ');
      throw new EngineRefusedError(
        `${action}Participants failed for all ${results.length} participant(s) in group ${groupId}: ${detail}`,
      );
    }
    return results;
  }

  async leaveGroup(groupId: string): Promise<void> {
    this.host.ensureReady();
    // Wrapped like every other group write in this file. Without it WhatsApp's refusal for an
    // unknown or already-left group reached the client as an opaque 500; its not-found answers 404,
    // as whatsapp-web.js does after resolving the chat.
    await this.groupWrite(groupId, 'Leaving the group', async () => {
      const request = { tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id: groupId } }] };
      const answer = await this.confirmed(askGroupServer(this.sock(), request), 'leaving the group');
      const [group] = childNodes(childNodes(answer, 'leave')[0], 'group');
      if (!group) throw new EngineTransportError('WhatsApp did not confirm leaving the group');
      const code = Number(group.attrs.error ?? 200);
      if (code !== 200) throw Object.assign(new Error(`WhatsApp answered ${code} to the leave`), { data: code });
    });
  }

  async setGroupSubject(groupId: string, subject: string): Promise<void> {
    this.host.ensureReady();
    await this.groupWrite(groupId, 'Setting the group subject', () =>
      this.confirmed(this.sock().groupUpdateSubject(groupId, subject), 'the group subject change'),
    );
  }

  async setGroupDescription(groupId: string, description: string): Promise<void> {
    this.host.ensureReady();
    await this.groupWrite(groupId, 'Setting the group description', () =>
      this.confirmed(this.sock().groupUpdateDescription(groupId, description), 'the group description change'),
    );
  }

  /**
   * Fetching an invite code is admin-only, but every group the account belongs to is listed by
   * getGroups regardless of role — so the refusal lands on ids the caller has just been handed.
   * Both failure shapes are surfaced rather than flattened into a code: a refusal rejects with a
   * Boom carrying the WA code (403, like every other admin-gated group operation), while an
   * answer that carries no code resolves undefined, which coalescing to '' turned into the
   * meaningless link "https://chat.whatsapp.com/" behind a 200.
   */
  async getGroupInviteCode(groupId: string): Promise<string> {
    this.host.ensureReady();
    const code = await this.groupWrite(groupId, 'Fetching the group invite code', () =>
      withQueryDeadline(
        this.sock().groupInviteCode(groupId),
        this.queryBudgetMs,
        'WhatsApp did not answer the group invite-code query in time',
      ),
    );
    if (!code) {
      throw new EngineTransportError('WhatsApp did not answer the group invite-code query');
    }
    return code;
  }

  async revokeGroupInviteCode(groupId: string): Promise<string> {
    this.host.ensureReady();
    // Bounded like the read: a revoke WhatsApp applies after the deadline only mints a code nobody holds,
    // and a retry mints another.
    const code = await this.groupWrite(groupId, 'Revoking the group invite code', () =>
      withQueryDeadline(
        this.sock().groupRevokeInvite(groupId),
        this.queryBudgetMs,
        'WhatsApp did not answer the group invite-code revocation in time',
      ),
    );
    if (!code) {
      throw new EngineTransportError('WhatsApp did not answer the group invite-code revocation');
    }
    return code;
  }

  /**
   * Preview a group from its invite code. Read-only — nothing about membership changes, which is
   * what makes it safe to call on a code from an untrusted source.
   *
   * Unlike whatsapp-web.js this comes back typed (GroupMetadata), so the mapping is direct. The
   * participant LIST is dropped even when present: a preview reports a count, and passing a list
   * through would say more about a group the account has not joined than the other engine can.
   */
  async getGroupJoinInfo(inviteCode: string): Promise<GroupJoinInfo> {
    this.host.ensureReady();
    let meta: Awaited<ReturnType<WASocket['groupGetInviteInfo']>>;
    try {
      meta = await withQueryDeadline(
        this.sock().groupGetInviteInfo(inviteCode),
        this.queryBudgetMs,
        'WhatsApp did not answer the invite-info query in time',
      );
    } catch (error) {
      // Baileys throws a Boom carrying the WA code for an invalid/expired/revoked invite — the
      // route's documented 404 (matching whatsapp-web.js), not a 500. Transport failures propagate.
      const code = refusedStatusCode(error);
      if (code === 408 || code === 429) {
        throw new EngineTransportError(`WhatsApp rate-limited or timed out the invite-info query (code ${code})`);
      }
      if (code !== undefined && code >= 400 && code < 500) {
        throw new GroupNotFoundError(inviteCode);
      }
      throw error;
    }
    if (!meta?.id) {
      throw new GroupNotFoundError(inviteCode);
    }
    const count = typeof meta.size === 'number' ? meta.size : meta.participants?.length;
    return {
      id: this.host.toNeutralJid(meta.id),
      name: String(meta.subject ?? ''),
      ...(meta.desc ? { description: String(meta.desc) } : {}),
      // ownerPn is the phone-dialect twin of a lid owner: prefer it so the neutral id does not
      // depend on whether the lid->pn mapping happens to be learned yet.
      ...((meta.ownerPn ?? meta.owner) ? { owner: this.host.toNeutralJid(meta.ownerPn ?? meta.owner!) } : {}),
      ...(typeof meta.creation === 'number' ? { createdAt: meta.creation } : {}),
      ...(typeof count === 'number' ? { participantCount: count } : {}),
    };
  }

  async joinGroupViaInviteCode(inviteCode: string): Promise<string> {
    this.host.ensureReady();
    // Baileys resolves undefined when the invite is invalid/expired/revoked — no group id surfaces —
    // and rejects with an IQ error (e.g. not-authorized / gone) for the same client-facing cause.
    // Both map to a 400. A transport failure (dropped socket, timeout) is NOT a refused invite:
    // folding it into the 400 makes a dead connection look like a bad code, so it propagates.
    //
    // An unanswered join gets its 503 from the deadline, well before Baileys gives up on it at 60 s.
    let jid: string | undefined;
    try {
      jid = await withQueryDeadline(
        this.sock().groupAcceptInvite(inviteCode),
        this.queryBudgetMs,
        'WhatsApp did not answer the group join in time',
      );
    } catch (error) {
      const code = refusedStatusCode(error);
      if (code === undefined || code < 400 || code >= 500) {
        throw error;
      }
      if (code === 408 || code === 429) {
        throw new EngineTransportError(`WhatsApp rate-limited or timed out the group join (code ${code})`);
      }
      this.host.logger.warn('Group invite refused', { error: String(error) });
      jid = undefined;
    }
    if (!jid) {
      throw new InvalidInviteCodeError();
    }
    // The returned group JID crosses the engine boundary, so it is neutralized like every other emission.
    return this.host.toNeutralJid(jid);
  }

  async setGroupMessagesAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    this.host.ensureReady();
    await this.groupWrite(groupId, 'Setting who may send messages', () =>
      this.confirmed(
        this.sock().groupSettingUpdate(groupId, adminsOnly ? 'announcement' : 'not_announcement'),
        'the who-may-send change',
      ),
    );
  }

  async setGroupInfoAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    this.host.ensureReady();
    await this.groupWrite(groupId, 'Setting who may edit group info', () =>
      this.confirmed(
        this.sock().groupSettingUpdate(groupId, adminsOnly ? 'locked' : 'unlocked'),
        'the who-may-edit change',
      ),
    );
  }

  async setGroupPicture(groupId: string, media: MediaInput): Promise<void> {
    this.host.ensureReady();
    // Same socket call as the own-account picture, addressed at the group JID.
    const { data } = await resolveMediaBuffer(media, this.host.sessionProxyUrl());
    await assertReadableImage(data);
    await this.pictureWrite(groupId, 'Setting the group picture', () =>
      this.confirmed(this.sock().updateProfilePicture(groupId, data), 'the group picture change'),
    );
  }

  async deleteGroupPicture(groupId: string): Promise<void> {
    this.host.ensureReady();
    await this.pictureWrite(groupId, 'Removing the group picture', () =>
      this.confirmed(this.sock().removeProfilePicture(groupId), 'the group picture removal'),
    );
  }

  /**
   * Not groupWrite: the w:profile:picture IQ goes to the server with the group as `target`, so a
   * 404 there is not known to mean the group is gone (on a removal it may mean "no picture"). A
   * refusal is therefore checked against the group metadata, and only a metadata item-not-found (404)
   * answers 404; a group the account left or was removed from (401/403) stays a 403 refusal, as in
   * groupWrite. The extra query is paid on the refusal path alone.
   */
  private async pictureWrite(groupId: string, operation: string, op: () => Promise<void>): Promise<void> {
    try {
      await mapServerRefusal(operation, op);
    } catch (err) {
      if (err instanceof EngineRefusedError) {
        // Inside the chain so a socket torn down meanwhile (sock() throwing) is a failed lookup too.
        const lookupCode = await Promise.resolve()
          .then(() =>
            withQueryDeadline(
              this.sock().groupMetadata(groupId),
              this.queryBudgetMs,
              'WhatsApp did not answer the group metadata query in time',
            ),
          )
          .then(
            () => undefined,
            (lookupErr: unknown) => refusedStatusCode(lookupErr),
          );
        if (lookupCode === 404) throw new GroupNotFoundError(groupId);
      }
      throw err;
    }
  }

  async setGroupMemberAddMode(groupId: string, mode: GroupMemberAddMode): Promise<void> {
    this.host.ensureReady();
    // A dedicated socket call, not a groupSettingUpdate option.
    await this.groupWrite(groupId, 'Setting the member-add mode', () =>
      this.confirmed(
        this.sock().groupMemberAddMode(groupId, mode === 'admins' ? 'admin_add' : 'all_member_add'),
        'the member-add-mode change',
      ),
    );
  }

  async setGroupEphemeral(groupId: string, durationSec: number): Promise<void> {
    this.host.ensureReady();
    await this.groupWrite(groupId, 'Setting the disappearing-message timer', () =>
      this.confirmed(this.sock().groupToggleEphemeral(groupId, durationSec), 'the disappearing-message timer change'),
    );
  }

  /**
   * Not an IQ but a protocol message to the group, relayed here as the library's `updateMemberLabel` does, under an id
   * chosen ahead so that WhatsApp's answer to it is read, and with the reason WhatsApp Web gives for a cleared label. A
   * code of a request here is that of the group lookup the relay depends on.
   */
  async setGroupMemberLabel(groupId: string, label: string): Promise<void> {
    this.host.ensureReady();
    await this.groupWrite(groupId, 'Setting the member label', async () => {
      const { proto } = await this.host.loadLib();
      const messageId = await this.host.newChangeId();
      const sock = this.sock();
      const answer = listenForAnswer(sock, messageId);
      const message = {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
          memberLabel: { label, labelTimestamp: Math.floor(Date.now() / 1000) },
        },
      };
      const relayed = sock.relayMessage(groupId, message, {
        messageId,
        additionalNodes: [
          { tag: 'meta', attrs: { tag_reason: label ? 'user_update' : 'user_delete', appdata: 'member_tag' } },
        ],
      });
      await this.confirmed(relayed, 'the member label change');
      this.host.rememberOwnChange?.({ key: { remoteJid: groupId, fromMe: true, id: messageId }, message });
      await acceptedByWhatsApp(answer, this.queryBudgetMs, 'the member label change');
    });
  }

  async getGroupMembershipRequests(groupId: string): Promise<GroupMembershipRequest[]> {
    this.host.ensureReady();
    const raw = await this.groupWrite(groupId, 'Listing the membership requests', () =>
      withQueryDeadline(
        this.sock().groupRequestParticipantsList(groupId),
        this.queryBudgetMs,
        'WhatsApp did not answer the membership-request list query in time',
      ),
    );
    // Bare wire attrs: engine-dialect `jid`, snake_case `request_method`, stringly `request_time`.
    // Fields that do not parse are omitted rather than defaulted; an entry without a jid carries
    // nothing addressable and is dropped.
    return (raw ?? []).flatMap(attrs => {
      if (!attrs.jid) {
        return [];
      }
      const method = MEMBERSHIP_REQUEST_METHODS.includes(attrs.request_method as GroupMembershipRequestMethod)
        ? (attrs.request_method as GroupMembershipRequestMethod)
        : undefined;
      const requestedAt = Number(attrs.request_time);
      return [
        {
          participantId: this.host.toNeutralJid(attrs.jid),
          ...(method ? { method } : {}),
          ...(Number.isFinite(requestedAt) && requestedAt > 0 ? { requestedAt: Math.floor(requestedAt) } : {}),
        },
      ];
    });
  }

  approveGroupMembershipRequests(groupId: string, participants?: string[]): Promise<ParticipantOperationResult[]> {
    return this.runMembershipRequestsUpdate(groupId, participants, 'approve');
  }

  rejectGroupMembershipRequests(groupId: string, participants?: string[]): Promise<ParticipantOperationResult[]> {
    return this.runMembershipRequestsUpdate(groupId, participants, 'reject');
  }

  /**
   * The id under which `pending` lists this person's request, or undefined when they have none. A row carries its
   * person's other id only when WhatsApp tells it, so that one is looked up. Somebody whose phone number this session
   * does not know, among people listed by theirs, is asked about as given.
   */
  private async listedAs(id: string, pending: Record<string, string>[]): Promise<string | undefined> {
    const jid = this.host.toEngineJid(id);
    const isLid = jid.endsWith('@lid');
    const find = (one: string) => pending.find(row => [row.jid, row.phone_number].includes(one))?.jid;
    const listed = find(jid);
    if (listed || pending.every(row => row.phone_number || row.jid?.endsWith('@lid') === isLid)) return listed;
    if (!isLid) {
      const lid = await this.host.lidOfPhone(id);
      return lid ? find(lid) : undefined;
    }
    const phone = await this.host.phoneOfLid(id);
    if (!phone) return jid;
    // By the number alone: a row that tells another LID for that number is somebody else's request.
    const byPhone = this.host.toEngineJid(`${phone}@c.us`);
    return pending.find(row => row.jid === byPhone)?.jid;
  }

  /**
   * `groupRequestParticipantsUpdate` resolves the same per-jid `[{status, jid}]` shape as the
   * participant writes (status is the server's error attr or '200', Socket/groups.js), and
   * the same guards apply — but only when the caller NAMED requesters. The pending queue is listed
   * first: Baileys has no act-on-all form, so an omitted list takes all of it, and an empty queue is
   * a legitimate no-op that resolves [], not a refusal. A named person who is not in it is a 404 of
   * their own, since WhatsApp can refuse the whole approval that names one, with a server error.
   */
  private async runMembershipRequestsUpdate(
    groupId: string,
    participants: string[] | undefined,
    action: 'approve' | 'reject',
  ): Promise<ParticipantOperationResult[]> {
    this.host.ensureReady();
    if (participants) this.assertParticipants(participants);
    const pending =
      (await this.groupWrite(groupId, `Listing the membership requests to ${action}`, () =>
        withQueryDeadline(
          this.sock().groupRequestParticipantsList(groupId),
          this.queryBudgetMs,
          'WhatsApp did not answer the membership-request list query in time',
        ),
      )) ?? [];
    const people: AskedPerson[] = [];
    if (participants) {
      for (const id of participants.map(toParticipantWid)) people.push({ id, jid: await this.listedAs(id, pending) });
    } else {
      people.push(...pending.flatMap(({ jid }) => (jid ? [{ id: this.host.toNeutralJid(jid), jid }] : [])));
    }
    const asked = askedAbout(people);
    const raw = asked.length
      ? await this.groupWrite(groupId, `Membership-request ${action}`, () =>
          withQueryDeadline(
            this.sock().groupRequestParticipantsUpdate(groupId, asked, action),
            this.queryBudgetMs,
            `WhatsApp did not answer the membership-request ${action} in time`,
          ),
        )
      : [];
    const results = this.outcomes(people, raw ?? [], { status: 404 });
    if (!participants) {
      return results;
    }
    if (results.length === 0) {
      throw new EngineRefusedError(
        `groupRequestParticipantsUpdate(${action}) returned no per-participant outcome for group ${groupId}`,
      );
    }
    if (results.every(r => !r.success)) {
      const detail = results.map(r => `${r.id || '?'} (${r.status ?? '?'})`).join(', ');
      throw new EngineRefusedError(
        `Membership-request ${action} failed for all ${results.length} participant(s) in group ${groupId}: ${detail}`,
      );
    }
    return results;
  }
}
