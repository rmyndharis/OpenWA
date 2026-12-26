import { Injectable, BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { GroupMemberAddMode, IWhatsAppEngine, MediaInput } from '../../engine/interfaces/whatsapp-engine.interface';
import { resolveMediaBody } from '../message/media-cap.util';
import { clientFacingSsrfError } from '../../common/media/client-facing-ssrf-error';
import { isGroupId, toNeutralJid } from '../../engine/identity/wa-id';
import { isAddressableParticipant } from '../../engine/identity/wa-id';
import { SetGroupPictureDto } from './dto/group.dto';
import { paginate, ListOptions } from '../../common/utils/paginate';
import { SendPacingService } from '../message/send-pacing.service';
import { createLogger } from '../../common/services/logger.service';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { markNothingSent, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { markEngineSendFailure } from '../../common/errors/engine-send-failure';
import { handOverSend } from '../message/idempotency/run-idempotent-send';

/**
 * Whether a failed paced write provably contacted nobody, so its reserved budget can go back: a
 * client or refusal status (400 bad input, 403 refused, 404 no such group, 409 not ready), a 501
 * for an operation the engine lacks, a 503 WhatsApp rate limit (EngineThrottledError), which
 * WhatsApp turned away before it ran, or an error that proves nothing was handed to WhatsApp
 * (provesNothingSent, such as the 503 of a page that did not load the bundle a write needs).
 * Anything else (a 503 deadline that abandoned an IQ still in flight, a dropped socket, a dead page)
 * leaves the outcome unknown, and WhatsApp may already have added the participants, so the batch
 * stays charged.
 */
function contactedNobody(error: unknown): boolean {
  if (provesNothingSent(error)) return true;
  return (
    error instanceof HttpException &&
    (error.getStatus() < 500 || error instanceof EngineNotSupportedError || error instanceof EngineThrottledError)
  );
}

/**
 * Owns engine access for group operations. Controllers depend on this service instead of
 * reaching for the raw `IWhatsAppEngine` via `sessionService.getEngine`, so the "session not
 * started" guard and group-level business rules (e.g. not-found mapping) live in one place.
 */
@Injectable()
export class GroupService {
  private readonly logger = createLogger('GroupService');

  constructor(
    private readonly engines: EngineRegistry,
    private readonly pacing: SendPacingService,
  ) {}

  private getEngine(sessionId: string): IWhatsAppEngine {
    // EngineRegistry.require()'s default is this exact 400 "Session is not started".
    return this.engines.require(sessionId);
  }

  /**
   * Reject participant ids WhatsApp cannot act on, before they reach an engine.
   *
   * This lives in the service rather than in ParticipantsDto because the MCP agent tools
   * (src/core/agent-tools/tools/group.tools.ts) call createGroup and addParticipants directly with a
   * plain `z.array(z.string())`, so a DTO-only check would leave that path unguarded. Mirrors
   * ContactService.assertAddressable.
   *
   * Runs before pacing on the two paced writes: a batch that can never reach WhatsApp must not draw
   * on the cold-reachout budget on its way to a 400.
   */
  private assertAddressableParticipants(participants: string[]): void {
    const invalid = participants.filter(p => !isAddressableParticipant(p));
    if (invalid.length) {
      throw new BadRequestException(
        `Not an individual participant id: ${invalid.join(', ')} — pass a phone number with its country code, <phone>@c.us or <lid>@lid`,
      );
    }
  }

  /**
   * Every group before a caller applies authorization and pagination. `offset` is the window the caller
   * is about to take: a later page reuses the list its walk's first page read (see ListingMemo). A write
   * below that may change the list drops it, even when it fails, since its outcome may be unknown.
   */
  listGroups(sessionId: string, offset?: number) {
    const engine = this.getEngine(sessionId);
    return this.engines.groupListings.read(sessionId, offset, () => engine.getGroups());
  }

  getGroups(sessionId: string, opts: ListOptions = {}) {
    // getEngine throws synchronously (sync 400 guard); the engine returns the full set and we
    // bound the HTTP response window via paginate().
    return this.listGroups(sessionId, opts.offset).then(groups => paginate(groups, opts.limit, opts.offset));
  }

  async getGroupInfo(sessionId: string, groupId: string) {
    const target = this.groupTarget(groupId);
    const group = await this.getEngine(sessionId).getGroupInfo(target);
    if (!group) {
      throw new NotFoundException(`Group ${groupId} not found`);
    }
    return group;
  }

  /**
   * Creating a group invites every listed participant in the same call, so it carries the same
   * reachout cost as adding them one by one — and is paced accordingly.
   */
  async createGroup(sessionId: string, name: string, participants: string[]) {
    this.assertAddressableParticipants(participants);
    const engine = this.getEngine(sessionId);
    const reservation = await this.pacing.assertReachoutAllowed(sessionId, participants).catch((error: unknown) => {
      throw markNothingSent(error);
    });
    try {
      await handOverSend();
      return await engine.createGroup(name, participants).finally(() => this.engines.groupListings.drop(sessionId));
    } catch (error) {
      // A refusal invited nobody, so the reserved budget goes back, as does a 501 for a whatsapp-web.js build
      // without the create job or a 503 for a page that did not load its bundle. An outcome-unknown failure stays
      // charged.
      if (contactedNobody(error)) this.pacing.refundGroupReachouts(sessionId, reservation);
      throw provesNothingSent(error) || error instanceof EngineNotSupportedError ? error : markEngineSendFailure(error);
    }
  }

  /**
   * Paced: putting the account in front of people who did not ask for it, in bulk, is the most
   * ban-associated action this product performs. Each participant the account has no history with
   * draws on the same cold-reachout budget a first message does.
   */
  async addParticipants(sessionId: string, groupId: string, participants: string[]) {
    const group = this.groupTarget(groupId);
    this.assertAddressableParticipants(participants);
    const reservation = await this.pacing.assertReachoutAllowed(sessionId, participants).catch((error: unknown) => {
      throw markNothingSent(error);
    });
    try {
      return await this.getEngine(sessionId)
        .addParticipants(group, participants)
        .finally(() => this.engines.groupListings.drop(sessionId));
    } catch (error) {
      // A refused add contacted nobody. Per-participant failures an engine reports without throwing
      // stay charged: the batch was attempted. So does an outcome-unknown failure.
      if (contactedNobody(error)) this.pacing.refundGroupReachouts(sessionId, reservation);
      throw error;
    }
  }

  removeParticipants(sessionId: string, groupId: string, participants: string[]) {
    const group = this.groupTarget(groupId);
    this.assertAddressableParticipants(participants);
    return this.getEngine(sessionId)
      .removeParticipants(group, participants)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  promoteParticipants(sessionId: string, groupId: string, participants: string[]) {
    const group = this.groupTarget(groupId);
    this.assertAddressableParticipants(participants);
    return this.getEngine(sessionId)
      .promoteParticipants(group, participants)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  demoteParticipants(sessionId: string, groupId: string, participants: string[]) {
    const group = this.groupTarget(groupId);
    this.assertAddressableParticipants(participants);
    return this.getEngine(sessionId)
      .demoteParticipants(group, participants)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  getGroupMembershipRequests(sessionId: string, groupId: string) {
    const group = this.groupTarget(groupId);
    return this.getEngine(sessionId).getGroupMembershipRequests(group);
  }

  /**
   * Deliberately NOT paced, unlike addParticipants: the people here asked for the contact
   * themselves, so approving (or rejecting) them draws nothing from the cold-reachout budget.
   * `participants` omitted means every pending request — so the shape guard is conditional, not
   * skipped: these routes take the same participant ids as the writes above, and whatsapp-web.js
   * feeds a named requester straight to `requesterIds.map(createWid)`.
   */
  approveGroupMembershipRequests(sessionId: string, groupId: string, participants?: string[]) {
    const group = this.groupTarget(groupId);
    if (participants) this.assertAddressableParticipants(participants);
    return this.getEngine(sessionId)
      .approveGroupMembershipRequests(group, participants)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  rejectGroupMembershipRequests(sessionId: string, groupId: string, participants?: string[]) {
    const group = this.groupTarget(groupId);
    if (participants) this.assertAddressableParticipants(participants);
    return this.getEngine(sessionId).rejectGroupMembershipRequests(group, participants);
  }

  setGroupSubject(sessionId: string, groupId: string, subject: string) {
    const group = this.groupTarget(groupId);
    return this.getEngine(sessionId)
      .setGroupSubject(group, subject)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  setGroupDescription(sessionId: string, groupId: string, description: string) {
    const group = this.groupTarget(groupId);
    return this.getEngine(sessionId).setGroupDescription(group, description);
  }

  setGroupMemberLabel(sessionId: string, groupId: string, label: string): Promise<void> {
    this.assertGroupId(groupId);
    // Baileys relays the label as a group message only to a jid whose domain is exactly `g.us`; any
    // other spelling the check accepts (`120363@G.US`, a trailing space) went out as a 1:1 message.
    return this.getEngine(sessionId).setGroupMemberLabel(toNeutralJid(groupId), label);
  }

  leaveGroup(sessionId: string, groupId: string) {
    const group = this.groupTarget(groupId);
    return this.getEngine(sessionId)
      .leaveGroup(group)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  getGroupInviteCode(sessionId: string, groupId: string) {
    const group = this.groupTarget(groupId);
    return this.getEngine(sessionId).getGroupInviteCode(group);
  }

  revokeGroupInviteCode(sessionId: string, groupId: string) {
    const group = this.groupTarget(groupId);
    return this.getEngine(sessionId).revokeGroupInviteCode(group);
  }

  /**
   * Preview a group from an invite code. The code is required rather than optional-with-a-default:
   * an empty one would reach the engine and come back as a confusing not-found instead of the
   * client error it is.
   */
  getGroupJoinInfo(sessionId: string, inviteCode: string) {
    const code = this.requireInviteCode(inviteCode);
    return this.getEngine(sessionId).getGroupJoinInfo(code);
  }

  /** Same rule as the preview, so a code that previews also joins. */
  joinGroupViaInviteCode(sessionId: string, inviteCode: string) {
    const code = this.requireInviteCode(inviteCode);
    return this.getEngine(sessionId)
      .joinGroupViaInviteCode(code)
      .finally(() => this.engines.groupListings.drop(sessionId));
  }

  private requireInviteCode(inviteCode: string): string {
    const code = inviteCode?.trim();
    if (!code) {
      throw new BadRequestException('An invite code is required');
    }
    return code;
  }

  /**
   * Refuse an id that does not name a group before it reaches an engine.
   *
   * These three routes reuse the ACCOUNT's profile-picture primitives, and Baileys omits the `target`
   * attribute whenever the jid it is handed is the account's own — so a 1:1 id passed where a group id
   * belongs replaced or permanently deleted the account's own avatar and answered 200, while
   * whatsapp-web.js refused the same input through requireGroupChat. Guarded here rather than in either
   * adapter so both engines agree, and so no engine ever sees the wrong kind of id.
   *
   * The member label uses it too: Baileys relays that label as a message to whatever jid it is given, so
   * a 1:1 id would send a group protocol message to a person.
   *
   * One `@` only: the kind is read after the last one, while Baileys reads the domain after the first, so
   * `628123456789@c.us@g.us` passed here as a group and Baileys relayed it on its 1:1 path.
   *
   * The id has to be one WhatsApp Web's id rule builds a group from as well, `<digits>@g.us` or the older
   * `<phone>-<timestamp>@g.us`. WhatsApp left a query for any other unanswered where it was tried (`0@g.us`,
   * `abc@g.us`), so on Baileys the request waited out its 30 seconds and ended in 503, where whatsapp-web.js refused
   * the id.
   */
  private assertGroupId(groupId: string): void {
    if (!isGroupId(groupId)) {
      throw new BadRequestException(`${groupId} is not a group id`);
    }
  }

  /**
   * The group a route names, as `<id>@g.us`, or a 400 when the id names no group. Baileys addresses a group query to
   * whatever jid it is handed, so a person's id would be sent a group request, and whatsapp-web.js only finds out
   * after a page call; a spelling with another case or surrounding space is made canonical here for both. It runs
   * before the session's engine is looked up, as the check of the picture routes does.
   */
  private groupTarget(groupId: string): string {
    this.assertGroupId(groupId);
    return toNeutralJid(groupId);
  }

  /** Read the group's picture URL, or null when it has none. Groups reuse the profile-picture read. */
  getGroupPicture(sessionId: string, groupId: string): Promise<string | null> {
    this.assertGroupId(groupId);
    return this.getEngine(sessionId).getProfilePicture(toNeutralJid(groupId));
  }

  setGroupPicture(sessionId: string, groupId: string, dto: SetGroupPictureDto): Promise<void> {
    this.assertGroupId(groupId);
    // base64 wins over url when both are present, mirroring setProfilePicture.
    const media: MediaInput = resolveMediaBody(dto, {
      fallbackMimetype: 'image/jpeg',
      requireMimetypeForBase64: true,
      checkUrl: true,
    });
    return this.getEngine(sessionId)
      .setGroupPicture(toNeutralJid(groupId), media)
      .catch((error: unknown) => {
        throw clientFacingSsrfError(error);
      });
  }

  deleteGroupPicture(sessionId: string, groupId: string): Promise<void> {
    this.assertGroupId(groupId);
    return this.getEngine(sessionId).deleteGroupPicture(toNeutralJid(groupId));
  }

  /** Read the group's announce/locked/ephemeral/member-add settings; 404s (via getGroupInfo) when unknown. */
  async getGroupSettings(sessionId: string, groupId: string) {
    const group = await this.getGroupInfo(sessionId, groupId);
    return {
      announce: group.announce,
      locked: group.locked,
      ...(group.ephemeralSeconds !== undefined ? { ephemeralSeconds: group.ephemeralSeconds } : {}),
      ...(group.memberAddMode !== undefined ? { memberAddMode: group.memberAddMode } : {}),
    };
  }

  /**
   * Apply the given settings; each present field maps to one engine call, absent fields stay
   * untouched. An empty patch is a client error. EngineNotSupportedError (e.g. ephemeralSeconds on
   * the wwjs engine) propagates as 501.
   *
   * Ordering matters: ephemeralSeconds is applied FIRST because it is the only field with a
   * deterministic per-engine refusal (wwjs always 501s it). Applying announce/locked first would
   * leave a silently half-applied patch behind when the ephemeral call then throws.
   *
   * A failure on the FIRST applied field propagates unchanged (nothing was applied, so the patch
   * simply failed, except for a 503: a WhatsApp timeout can still land the change). A failure on a
   * LATER field means the group is now in a mixed state, so the
   * error names the failed field and the ones already applied — the caller can reconcile instead
   * of guessing which subset took effect. The wrapped error keeps the underlying HTTP status, and
   * carries the underlying message only for an HTTP error; any other failure is logged here and
   * reported as an internal error.
   */
  async updateGroupSettings(
    sessionId: string,
    groupId: string,
    settings: { announce?: boolean; locked?: boolean; ephemeralSeconds?: number; memberAddMode?: GroupMemberAddMode },
  ) {
    const { announce, locked, ephemeralSeconds, memberAddMode } = settings;
    if (
      announce === undefined &&
      locked === undefined &&
      ephemeralSeconds === undefined &&
      memberAddMode === undefined
    ) {
      throw new BadRequestException(
        'At least one of announce, locked, ephemeralSeconds, memberAddMode must be provided',
      );
    }
    const group = this.groupTarget(groupId);
    const engine = this.getEngine(sessionId);
    const steps: Array<[field: string, apply: () => Promise<unknown>]> = [];
    if (ephemeralSeconds !== undefined) {
      steps.push(['ephemeralSeconds', () => engine.setGroupEphemeral(group, ephemeralSeconds)]);
    }
    // After ephemeralSeconds, per the ordering rule above: this field is supported on both engines,
    // so it carries no deterministic refusal and must not displace the one field that does.
    if (memberAddMode !== undefined) {
      steps.push(['memberAddMode', () => engine.setGroupMemberAddMode(group, memberAddMode)]);
    }
    if (announce !== undefined) {
      steps.push(['announce', () => engine.setGroupMessagesAdminsOnly(group, announce)]);
    }
    if (locked !== undefined) {
      steps.push(['locked', () => engine.setGroupInfoAdminsOnly(group, locked)]);
    }

    const applied: string[] = [];
    for (const [field, apply] of steps) {
      try {
        await apply();
        applied.push(field);
      } catch (error) {
        if (applied.length === 0) throw error;
        const status = error instanceof HttpException ? error.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
        let detail = 'internal error';
        if (error instanceof HttpException) {
          detail = error.message;
        } else {
          this.logger.error(
            'Group settings step failed after a partial apply',
            error instanceof Error ? error.stack : String(error),
            { sessionId, groupId, field, applied: applied.join(',') },
          );
        }
        throw new HttpException(
          `Group settings only partially applied: '${field}' failed (${detail}); already applied: ${applied.join(
            ', ',
          )}`,
          status,
        );
      }
    }
  }
}
