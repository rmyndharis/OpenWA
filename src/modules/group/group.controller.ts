import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiBody, ApiQuery } from '@nestjs/swagger';
import { GroupService } from './group.service';
import {
  CreateGroupDto,
  ParticipantsDto,
  GroupSubjectDto,
  GroupDescriptionDto,
  GroupMemberLabelDto,
  JoinGroupDto,
  GroupSettingsDto,
  MembershipRequestActionDto,
  SetGroupPictureDto,
} from './dto/group.dto';
import { Capability, ChatScoped, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import {
  GroupAckResponseDto,
  GroupInfoDto,
  GroupInviteCodeResponseDto,
  GroupInviteCodeRevokedResponseDto,
  GroupJoinInfoDto,
  GroupJoinedResponseDto,
  GroupMembershipRequestDto,
  GroupPictureResponseDto,
  GroupSettingsResponseDto,
  GroupSummaryDto,
  ParticipantsOperationResponseDto,
} from './dto/group-response.dto';
import {
  ENGINE_NOT_READY_409,
  ENGINE_REFUSED_403,
  GROUP_NOT_FOUND_404,
  MEDIA_TOO_LARGE_413,
  MEDIA_URL_PROXY_503,
  NOBODY_GOT_THROUGH_403,
  SESSION_NOT_STARTED_400,
} from '../../common/openapi/engine-status-responses';
import { IdempotentSend } from '../message/idempotency/idempotent-send.decorator';

// Every Baileys group call maps WhatsApp's own rate-limit and server-timeout answers to 503 as well,
// so each 503 below ends with this sentence; a throttled caller should back off, not retry at once.
const THROTTLED_503 =
  ' On Baileys, also answered when WhatsApp rate-limits or times out the request (code 429 or 408); ' +
  'retry after a pause.';

// On whatsapp-web.js the group writes below are sent in the page, so WhatsApp's own status decides the answer: a rate
// limit (423, 429), a timeout (408) or a server error (5xx) is this 503 and says nothing was changed, where it read as
// missing admin rights.
const WWJS_STATUS_503 =
  ' On whatsapp-web.js, also when WhatsApp answers the change with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): ' +
  'nothing was changed, so retry after a pause.';

// A build of WhatsApp Web that has none of the jobs the page needs to send such a write cannot make it, and the library's
// own call reads the same jobs, so the answer comes before anything is asked of WhatsApp.
const WWJS_NO_WRITE_JOB_501 =
  'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to send the change with. ' +
  'Nothing was asked of WhatsApp: the group is unchanged.';

// The invite code read is sent in the page the same way, so its status decides the answer too.
const WWJS_INVITE_READ_503 =
  ' On whatsapp-web.js, also when WhatsApp answers the read with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): ' +
  'no code was returned, so retry after a pause.';

// The join and the preview of an invite are sent in the page too, so the status WhatsApp gave decides their answer: a
// good invite is no longer read as a bad one when the request was only rate limited, timed out or failed.
const WWJS_INVITE_JOIN_503 =
  ' On whatsapp-web.js, also when WhatsApp answers the join with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): ' +
  'the account joined nothing, so retry after a pause.';
const WWJS_INVITE_PREVIEW_503 =
  ' On whatsapp-web.js, also when WhatsApp answers the preview with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): ' +
  'no group was returned, so retry after a pause. A 500 that carries no text, which the job in the page makes up when ' +
  'its query returns no group and no error, answers 404.';

// The invite code read, the revoke and the join need jobs that sit in a lazy bundle, which the adapter loads when the
// page has none. A load that fails or stays pending says nothing of the build, so it is this 503 and not the 501 of a
// build without the jobs. Nothing was asked of WhatsApp, so the revoke and the join are safe to repeat.
const WWJS_INVITE_BUNDLE_503 =
  " On whatsapp-web.js, also when the page's invite link bundle fails to load or stays pending for ten seconds: " +
  'nothing was asked of WhatsApp, so retry after a pause.';

// The subject, description and picture are the group's info: WhatsApp lets an admin edit them and, unless the group
// restricts its info to admins, any member too. The settings and the invite routes below stay admin-only.
const INFO_EDIT_403 =
  'The engine refused the change: editing the group info takes an admin, or any member of a group whose info is ' +
  'not restricted to admins.';

// Reading an invite code is admin-only, but the groups list returns every group the account
// belongs to whatever its role — so these two statuses apply to ids the caller was just given.
const INVITE_CODE_403 = 'The engine refused the request — admin rights required for this group';
const INVITE_CODE_503 = 'WhatsApp did not answer the invite-code query — retry shortly.' + THROTTLED_503;

// Shared by the four participant writes, whose 200 reports per-participant refusals inside `results` —
// so this 503 has to say, on all four, that it is not one of those.
const PARTICIPANTS_503 =
  'WhatsApp did not answer within the request budget, so no per-participant outcome was read at all. ' +
  'Deliberately not folded into the 200 above — a participant WhatsApp turned down is reported inside ' +
  '`results` and is an answer; an update that never came back is not.' +
  THROTTLED_503 +
  ' On whatsapp-web.js, also when WhatsApp answers the request with a rate limit, a timeout or a server error (408, 423, 429 or 5xx) ' +
  'and nobody was dealt with: retry after a pause.';

// Shared by group creation and the four participant writes: an entry that does not name an individual
// is rejected here rather than handed to the engine, where it produced an unnamed page-side failure.
const PARTICIPANT_ID_400 =
  'A participant does not name an individual. Pass a phone number with its country code, `<phone>@c.us` or ' +
  '`<lid>@lid`; a group id, free text, a number starting with 0 or 10 or holding more than 20 digits, or a ' +
  'privacy id starting with 0 or holding more than 15 digits is rejected.';

// Only the two routes that add people to a group are paced; remove, promote and demote are not.
const PACED_PARTICIPANT_400 =
  PARTICIPANT_ID_400 +
  ' With send pacing on, also answered (without `retryAfterSeconds`) when the request names more new ' +
  "contacts than the whole day's cold-reachout allowance; split it into smaller batches.";

// EngineRegistry.require() answers 400 for a session with no engine; ENGINE_NOT_READY_409 covers only
// an engine that exists but is not ready. The body variant is for routes that also validate a DTO.
const BODY_OR_SESSION_400 = 'The body failed validation, or the session is not started (no engine is running for it).';

// Every route that takes a groupId refuses an id that names no group before an engine is asked.
const NOT_A_GROUP_400 = ' Also answered when the group id in the path does not name a group.';

// Approve and reject take the same ids a participant write does for the requesters they name.
const NAMED_REQUESTER_400 = ' Also answered when a named requester does not name an individual, as a participant must.';

/**
 * Approve and reject act on EVERY pending request when `participants` is absent, so a body that was sent but
 * never became the DTO must not pass for an absent one. The parsers read only application/json and
 * application/x-www-form-urlencoded and leave the body of any other type unread (a `fetch` with a string body
 * and no headers sends text/plain), and a bare `[]` carries no property for the whitelist to refuse. Both
 * reach the handler as an empty object.
 */
function assertActionBodyRead(req: Request): void {
  const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
  if (hasBody && req.is(['application/json', 'application/x-www-form-urlencoded']) === false) {
    throw new BadRequestException(
      'The request body was not read: send it as application/json, or send no body to act on every request',
    );
  }
  if (Array.isArray(req.body)) {
    throw new BadRequestException('The body must be a JSON object such as {"participants": [...]}, not a list');
  }
}

// NOTE: the session→groups LIST lives on the SessionController at GET /sessions/:sessionId/groups (it
// registered first and owns the canonical narrow projection). A bare @Get() here would collide on
// the same path pattern (/sessions/{x}/groups) and be shadowed, so this controller owns only the
// group sub-resource routes (:groupId/...) under the same mount.
@ApiTags('groups')
@Controller('sessions/:sessionId/groups')
export class GroupController {
  constructor(private readonly groupService: GroupService) {}

  // MUST stay above @Get(':groupId'): Nest matches in declaration order, and a literal segment
  // declared after a parameter route is shadowed by it — `join-info` would arrive as a group id.
  @Capability(ApiKeyCapability.GROUPS_INVITE)
  @Get('join-info')
  @ApiOperation({
    summary: 'Preview a group from its invite code, without joining',
    description:
      'Read-only: nothing about the account changes, which is what makes it safe to call on a code ' +
      'from an untrusted source. Supported on both engines.\n\n' +
      'There is no participant LIST — the account is not a member — only a count, and only when ' +
      'WhatsApp discloses one. Fields the engine does not report are omitted rather than defaulted, ' +
      'because whatsapp-web.js returns an untyped object with no guaranteed shape.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiQuery({ name: 'code', description: 'Group invite code (the part after the invite link)' })
  @ApiResponse({ status: 200, description: 'What the invite discloses about the group', type: GroupJoinInfoDto })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. Deliberately not folded into the 404 above — ' +
      'a query that never came back is not the same claim as a group that does not exist.' +
      THROTTLED_503 +
      WWJS_INVITE_PREVIEW_503,
  })
  @ApiResponse({ status: 400, description: 'Session not started, or no code supplied' })
  @ApiResponse({ status: 404, description: 'No such invite — invalid, expired or revoked' })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to preview an invite with. ' +
      'Nothing was asked of WhatsApp: the invite code is not judged.',
  })
  async joinInfo(@Param('sessionId') sessionId: string, @Query('code') code: string, @Req() req?: Request) {
    const rawCode: unknown = req?.query?.code ?? code;
    if (rawCode !== undefined && typeof rawCode !== 'string') {
      throw new BadRequestException('code must be a single string');
    }
    return this.groupService.getGroupJoinInfo(sessionId, code);
  }

  // Chat-fenced on `:groupId`: a key restricted to selected chats reads (and rewrites, below) the
  // settings of a group inside its allowlist and is refused on any other. The roster this route
  // returns is member-visible data the key can already largely infer from the group's own messages.
  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_READ)
  @Get(':groupId')
  @ApiOperation({ summary: 'Get detailed group info' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID (e.g., 120363xxx@g.us)' })
  @ApiResponse({ status: 200, description: 'Group details with participants', type: GroupInfoDto })
  @ApiResponse({
    status: 403,
    description: 'The API key is restricted to selected chats and this group is outside its allowlist.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. Deliberately not folded into the 404 above — ' +
      'a query that never came back is not the same claim as a group that does not exist.' +
      THROTTLED_503,
  })
  @ApiResponse({ status: 404, description: 'Group not found' })
  @ApiResponse({ status: 400, description: SESSION_NOT_STARTED_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async findOne(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    return this.groupService.getGroupInfo(sessionId, groupId);
  }

  @Capability(ApiKeyCapability.GROUPS_INVITE)
  @Post('join')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Join a group via invite code' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: JoinGroupDto })
  @ApiResponse({ status: 200, description: 'Joined the group', type: GroupJoinedResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Invalid or expired invite code, or session is not started. Also answered when the group has an admin approve ' +
      'new members: the invite is good and a request to join was sent, but the account has not joined.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      WWJS_INVITE_JOIN_503 +
      WWJS_INVITE_BUNDLE_503,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to join a group with. ' +
      'Nothing was asked of WhatsApp: the invite code is not judged.',
  })
  async join(@Param('sessionId') sessionId: string, @Body() dto: JoinGroupDto) {
    const groupId = await this.groupService.joinGroupViaInviteCode(sessionId, dto.inviteCode);
    return { success: true, groupId };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_READ)
  @Get(':groupId/settings')
  @ApiOperation({ summary: 'Get group settings (announce / locked / ephemeral timer / member-add mode)' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({ status: 200, description: 'Group settings', type: GroupSettingsResponseDto })
  @ApiResponse({ status: 404, description: 'Group not found' })
  @ApiResponse({
    status: 403,
    description: 'The API key is restricted to selected chats and this group is outside its allowlist.',
  })
  @ApiResponse({
    status: 503,
    description: 'WhatsApp did not answer within the request budget — nothing could be read.' + THROTTLED_503,
  })
  @ApiResponse({ status: 400, description: SESSION_NOT_STARTED_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async getSettings(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    return this.groupService.getGroupSettings(sessionId, groupId);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Put(':groupId/settings')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Update group settings (announce / locked / ephemeral timer / member-add mode)' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  // Stated whole: a body built from the schema would close the group and set every other setting with it.
  @ApiBody({
    type: GroupSettingsDto,
    examples: {
      open: { summary: 'One setting; an omitted one keeps its value', value: { announce: false } },
    },
  })
  @ApiResponse({ status: 200, description: 'Group settings updated', type: GroupAckResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'No setting provided, an unknown body field, or an invalid value: `announce` and `locked` take a boolean, ' +
      '`ephemeralSeconds` an integer of 0 or more, `memberAddMode` `all` or `admins`, and `null` is refused. ' +
      'Also answered when the session is not started (no engine is running for it), or the group id in the path ' +
      'does not name a group.',
  })
  @ApiResponse({ status: 403, description: 'The engine refused the change (the account is not a group admin)' })
  @ApiResponse({ status: 404, description: 'Group not found' })
  @ApiResponse({
    status: 501,
    description:
      'The active engine does not support a requested setting. On whatsapp-web.js, also answered when the WhatsApp ' +
      'Web build the session runs has no job to apply `announce`, `locked` or `memberAddMode` with: nothing was asked ' +
      'of WhatsApp for that setting.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      ' On whatsapp-web.js, also when WhatsApp answers a setting with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): ' +
      'that setting was not applied, or, for a member add mode change, may have been applied in part, and the message ' +
      'names any setting of the same request that was already applied.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async updateSettings(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: GroupSettingsDto,
  ) {
    await this.groupService.updateGroupSettings(sessionId, groupId, dto);
    return { success: true, message: 'Group settings updated' };
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post()
  @RequireRole(ApiKeyRole.OPERATOR)
  @IdempotentSend()
  @ApiOperation({ summary: 'Create a new group' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: CreateGroupDto })
  @ApiResponse({
    status: 201,
    description:
      'Group created. `participantsCount` counts the members WhatsApp put into the group, this account included: a ' +
      'participant it did not add is left out and gets no invitation. Every member may send messages and edit the ' +
      'group info.',
    type: GroupSummaryDto,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: ENGINE_REFUSED_403 })
  @ApiResponse({ status: 400, description: PACED_PARTICIPANT_400 })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp rate-limited the create (code 429, on whatsapp-web.js also 423); nothing was created, so retrying ' +
      'after a pause is safe. On whatsapp-web.js, also when WhatsApp fails to look a participant up, or the ' +
      "page's New group bundle fails to load or stays pending for ten seconds: no create was sent, so retry after a " +
      'pause.',
  })
  @ApiResponse({
    status: 500,
    description:
      'WhatsApp answered the create with a timeout or a server error (code 408 or 5xx), or on whatsapp-web.js the page ' +
      'died or timed out during it. The group may exist, so check before retrying.',
  })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to create a group with. ' +
      'Nothing was asked of WhatsApp.',
  })
  async create(@Param('sessionId') sessionId: string, @Body() dto: CreateGroupDto) {
    return this.groupService.createGroup(sessionId, dto.name, dto.participants);
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post(':groupId/participants')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Add participants to a group' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: ParticipantsDto })
  @ApiResponse({
    status: 200,
    description:
      'Participants processed — `results` carries the per-participant outcome (a partial refusal does not fail the batch; a total refusal is an error)',
    type: ParticipantsOperationResponseDto,
  })
  @ApiResponse({ status: 503, description: PARTICIPANTS_503 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: NOBODY_GOT_THROUGH_403 })
  @ApiResponse({ status: 400, description: PACED_PARTICIPANT_400 + NOT_A_GROUP_400 })
  @HttpCode(HttpStatus.OK)
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async addParticipants(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: ParticipantsDto,
  ) {
    const results = await this.groupService.addParticipants(sessionId, groupId, dto.participants);
    return { success: true, message: 'Participants added', results };
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Delete(':groupId/participants')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Remove participants from a group' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: ParticipantsDto })
  @ApiResponse({
    status: 200,
    description:
      'Participants processed — `results` carries the per-participant outcome (a partial refusal does not fail the batch; a total refusal is an error)',
    type: ParticipantsOperationResponseDto,
  })
  @ApiResponse({ status: 503, description: PARTICIPANTS_503 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: NOBODY_GOT_THROUGH_403 })
  @ApiResponse({ status: 400, description: PARTICIPANT_ID_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async removeParticipants(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: ParticipantsDto,
  ) {
    const results = await this.groupService.removeParticipants(sessionId, groupId, dto.participants);
    return { success: true, message: 'Participants removed', results };
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post(':groupId/participants/promote')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Promote participants to admin' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: ParticipantsDto })
  @ApiResponse({
    status: 200,
    description:
      'Participants processed — `results` carries the per-participant outcome (a partial refusal does not fail the batch; a total refusal is an error)',
    type: ParticipantsOperationResponseDto,
  })
  @ApiResponse({ status: 503, description: PARTICIPANTS_503 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: NOBODY_GOT_THROUGH_403 })
  @HttpCode(HttpStatus.OK)
  @ApiResponse({ status: 400, description: PARTICIPANT_ID_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async promoteParticipants(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: ParticipantsDto,
  ) {
    const results = await this.groupService.promoteParticipants(sessionId, groupId, dto.participants);
    return { success: true, message: 'Participants promoted to admin', results };
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post(':groupId/participants/demote')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Demote participants from admin' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: ParticipantsDto })
  @ApiResponse({
    status: 200,
    description:
      'Participants processed — `results` carries the per-participant outcome (a partial refusal does not fail the batch; a total refusal is an error)',
    type: ParticipantsOperationResponseDto,
  })
  @ApiResponse({ status: 503, description: PARTICIPANTS_503 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: NOBODY_GOT_THROUGH_403 })
  @HttpCode(HttpStatus.OK)
  @ApiResponse({ status: 400, description: PARTICIPANT_ID_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async demoteParticipants(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: ParticipantsDto,
  ) {
    const results = await this.groupService.demoteParticipants(sessionId, groupId, dto.participants);
    return { success: true, message: 'Participants demoted from admin', results };
  }

  @Capability(ApiKeyCapability.GROUPS_READ)
  @Get(':groupId/membership-requests')
  @ApiOperation({
    summary: 'List pending join requests for a group',
    description:
      'The join-approval queue of a group the account administers (join-approval mode on). ' +
      'Admin-only on both engines — a non-admin read is refused. Fields the engine does not ' +
      'report are omitted rather than defaulted.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({ status: 200, description: 'Pending membership requests', type: [GroupMembershipRequestDto] })
  @ApiResponse({
    status: 503,
    description: 'WhatsApp did not answer within the request budget — retry shortly.' + THROTTLED_503,
  })
  @ApiResponse({ status: 400, description: SESSION_NOT_STARTED_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: ENGINE_REFUSED_403 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  async getMembershipRequests(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    return this.groupService.getGroupMembershipRequests(sessionId, groupId);
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post(':groupId/membership-requests/approve')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Approve pending join requests',
    description:
      'Approves the named requesters, or EVERY pending request when the body names none. ' +
      'Approving an empty queue is a no-op that returns an empty results list.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: MembershipRequestActionDto })
  @ApiResponse({
    status: 200,
    description:
      'Requests processed — `results` carries the per-participant outcome (a partial refusal does not fail the batch; a total refusal of NAMED requesters is an error)',
    type: ParticipantsOperationResponseDto,
  })
  @ApiResponse({ status: 503, description: PARTICIPANTS_503 })
  @ApiResponse({ status: 400, description: BODY_OR_SESSION_400 + NOT_A_GROUP_400 + NAMED_REQUESTER_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: NOBODY_GOT_THROUGH_403 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async approveMembershipRequests(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: MembershipRequestActionDto,
    @Req() req: Request,
  ) {
    assertActionBodyRead(req);
    const results = await this.groupService.approveGroupMembershipRequests(sessionId, groupId, dto.participants);
    return { success: true, message: 'Membership requests approved', results };
  }

  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post(':groupId/membership-requests/reject')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reject pending join requests',
    description:
      'Rejects the named requesters, or EVERY pending request when the body names none. ' +
      'Rejecting an empty queue is a no-op that returns an empty results list.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: MembershipRequestActionDto })
  @ApiResponse({
    status: 200,
    description:
      'Requests processed — `results` carries the per-participant outcome (a partial refusal does not fail the batch; a total refusal of NAMED requesters is an error)',
    type: ParticipantsOperationResponseDto,
  })
  @ApiResponse({ status: 503, description: PARTICIPANTS_503 })
  @ApiResponse({ status: 400, description: BODY_OR_SESSION_400 + NOT_A_GROUP_400 + NAMED_REQUESTER_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 403, description: NOBODY_GOT_THROUGH_403 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async rejectMembershipRequests(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: MembershipRequestActionDto,
    @Req() req: Request,
  ) {
    assertActionBodyRead(req);
    const results = await this.groupService.rejectGroupMembershipRequests(sessionId, groupId, dto.participants);
    return { success: true, message: 'Membership requests rejected', results };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Put(':groupId/subject')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Change group name/subject' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: GroupSubjectDto })
  @ApiResponse({ status: 200, description: 'Subject updated', type: GroupAckResponseDto })
  @ApiResponse({ status: 403, description: INFO_EDIT_403 })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      WWJS_STATUS_503,
  })
  @ApiResponse({ status: 400, description: BODY_OR_SESSION_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async setSubject(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: GroupSubjectDto,
  ) {
    await this.groupService.setGroupSubject(sessionId, groupId, dto.subject);
    return { success: true, message: 'Group subject updated' };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Put(':groupId/description')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Change group description' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: GroupDescriptionDto })
  @ApiResponse({ status: 200, description: 'Description updated', type: GroupAckResponseDto })
  @ApiResponse({ status: 403, description: INFO_EDIT_403 })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      WWJS_STATUS_503,
  })
  @ApiResponse({ status: 400, description: BODY_OR_SESSION_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async setDescription(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: GroupDescriptionDto,
  ) {
    await this.groupService.setGroupDescription(sessionId, groupId, dto.description);
    return { success: true, message: 'Group description updated' };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Put(':groupId/member-label')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({
    summary: "Set this account's member label in a group",
    description:
      "Sets the per-group label WhatsApp shows beside this account's name in the group; an empty string clears " +
      'it. Baileys only: whatsapp-web.js has no member-label setter and answers 501.',
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiBody({ type: GroupMemberLabelDto })
  @ApiResponse({
    status: 200,
    description:
      'WhatsApp accepted the label message, which Baileys sends to the group as a protocol message. Group metadata ' +
      'does not carry the label, so it cannot be read back.',
    type: GroupAckResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'The body failed validation (`label` missing, not a string, or longer than 30 UTF-16 code units), the id ' +
      'does not name a group, or the session is not started (no engine is running for it).',
  })
  @ApiResponse({
    status: 403,
    description:
      'WhatsApp refused the label message or the group lookup it depends on, for example because the account is ' +
      'no longer a member of the group',
  })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 501,
    description:
      'Not supported by the active engine: whatsapp-web.js has no member-label setter, so this is Baileys-only.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The label may or may not have been sent; the ' +
      'gateway stopped waiting for the answer.' +
      THROTTLED_503 +
      ' A server error (5xx) that WhatsApp answers the label message with is a 503 as well.',
  })
  async setMemberLabel(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: GroupMemberLabelDto,
  ) {
    await this.groupService.setGroupMemberLabel(sessionId, groupId, dto.label);
    return { success: true, message: 'Group member label sent' };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Post(':groupId/leave')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Leave a group' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({
    status: 200,
    description: 'Left the group. On whatsapp-web.js a group the account has already left answers the same.',
    type: GroupAckResponseDto,
  })
  @HttpCode(HttpStatus.OK)
  @ApiResponse({ status: 403, description: 'WhatsApp refused the request to leave the group' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      WWJS_STATUS_503,
  })
  @ApiResponse({ status: 400, description: SESSION_NOT_STARTED_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async leave(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    await this.groupService.leaveGroup(sessionId, groupId);
    return { success: true, message: 'Left the group' };
  }

  // ========== Gap Quick Wins: Invite Link ==========

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_READ)
  @Get(':groupId/picture')
  @ApiOperation({ summary: "Get the group's picture URL" })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({
    status: 200,
    description: 'Picture URL, or null when the group has none',
    type: GroupPictureResponseDto,
  })
  @ApiResponse({ status: 400, description: 'The id does not name a group, or the session is not active' })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget — nothing could be read. Also answered when WhatsApp ' +
      'rate-limits the lookup, times it out or fails on its side (code 429, 408 or 5xx); retry after a pause.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async getPicture(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    return { url: await this.groupService.getGroupPicture(sessionId, groupId) };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Put(':groupId/picture')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Set the group's picture" })
  @ApiBody({
    type: SetGroupPictureDto,
    examples: { fromUrl: { summary: 'Fetch the image from a URL', value: { url: 'https://example.com/group.jpg' } } },
  })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({ status: 200, description: 'Group picture updated', type: GroupAckResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'The id does not name a group, the session is not active, neither url nor base64 was supplied, ' +
      'the url answers non-2xx, times out or cannot be reached, or the image cannot be read (Baileys ' +
      'refuses an SVG)',
  })
  @ApiResponse({ status: 403, description: INFO_EDIT_403 })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      WWJS_STATUS_503 +
      ' ' +
      MEDIA_URL_PROXY_503,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({ status: 501, description: WWJS_NO_WRITE_JOB_501 })
  async setPicture(
    @Param('sessionId') sessionId: string,
    @Param('groupId') groupId: string,
    @Body() dto: SetGroupPictureDto,
  ) {
    await this.groupService.setGroupPicture(sessionId, groupId, dto);
    return { success: true, message: 'Group picture updated' };
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.GROUPS_MANAGE)
  @Delete(':groupId/picture')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Remove the group's picture" })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({ status: 200, description: 'Group picture removed', type: GroupAckResponseDto })
  @ApiResponse({ status: 400, description: 'The id does not name a group, or the session is not active' })
  @ApiResponse({
    status: 403,
    description:
      INFO_EDIT_403 + ' A group with no picture is not refused: WhatsApp accepts the delete and the route answers 200.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.' +
      THROTTLED_503 +
      ' On whatsapp-web.js, also when WhatsApp answers the delete with a rate limit, a timeout or a server error: ' +
      'nothing was deleted.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to remove a group picture ' +
      'with. Nothing was asked of WhatsApp: the picture is unchanged.',
  })
  async deletePicture(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    await this.groupService.deleteGroupPicture(sessionId, groupId);
    return { success: true, message: 'Group picture removed' };
  }

  // The invite code is a bearer join capability, not read data: it works outside OpenWA and keeps
  // working after the key that fetched it is revoked. OPERATOR, like the QR endpoint.
  @Capability(ApiKeyCapability.GROUPS_INVITE)
  @Get(':groupId/invite-code')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Get group invite code/link' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({ status: 200, description: 'Group invite code', type: GroupInviteCodeResponseDto })
  @ApiResponse({ status: 403, description: INVITE_CODE_403 })
  @ApiResponse({ status: 503, description: INVITE_CODE_503 + WWJS_INVITE_READ_503 + WWJS_INVITE_BUNDLE_503 })
  @ApiResponse({ status: 400, description: SESSION_NOT_STARTED_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to read an invite code ' +
      'with. Nothing was asked of WhatsApp.',
  })
  async getInviteCode(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    const inviteCode = await this.groupService.getGroupInviteCode(sessionId, groupId);
    return {
      inviteCode,
      inviteLink: `https://chat.whatsapp.com/${inviteCode}`,
    };
  }

  @Capability(ApiKeyCapability.GROUPS_INVITE)
  @Post(':groupId/invite-code/revoke')
  @RequireRole(ApiKeyRole.OPERATOR)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke group invite code and generate new one' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiParam({ name: 'groupId', description: 'Group ID' })
  @ApiResponse({ status: 200, description: 'New invite code generated', type: GroupInviteCodeRevokedResponseDto })
  @ApiResponse({ status: 403, description: INVITE_CODE_403 })
  @ApiResponse({
    status: 503,
    description:
      'On Baileys, WhatsApp did not answer the invite-code revocation in time, or rate-limited or timed it out ' +
      '(code 429 or 408); retry after a pause. On whatsapp-web.js, when WhatsApp answers the revoke with a rate ' +
      "limit, a timeout or a server error (408, 423, 429 or 5xx), or when the page's invite link bundle fails to " +
      'load or stays pending for ten seconds (nothing was asked of WhatsApp): the current code is unchanged, so ' +
      'retry after a pause. On whatsapp-web.js a protocol timeout or a page that died mid-call answers 500 ' +
      'instead, since the revoke may ' +
      'already have rotated the code: read the current code before repeating it.',
  })
  @ApiResponse({ status: 400, description: SESSION_NOT_STARTED_400 + NOT_A_GROUP_400 })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({ status: 404, description: GROUP_NOT_FOUND_404 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to reset an invite code. ' +
      'Nothing was asked of WhatsApp: the current code is unchanged.',
  })
  async revokeInviteCode(@Param('sessionId') sessionId: string, @Param('groupId') groupId: string) {
    const newCode = await this.groupService.revokeGroupInviteCode(sessionId, groupId);
    return {
      inviteCode: newCode,
      inviteLink: `https://chat.whatsapp.com/${newCode}`,
      message: 'Invite code revoked and new one generated',
    };
  }
}
