import { z } from 'zod';
import { ApiKeyRole } from '../../../modules/auth/entities/api-key.entity';
import type { GroupService } from '../../../modules/group/group.service';
import type { SessionService } from '../../../modules/session/session.service';
import {
  GROUP_DESCRIPTION_MAX_LENGTH,
  GROUP_NAME_MAX_LENGTH,
  GROUP_PARTICIPANTS_MAX,
} from '../../../modules/group/dto/group.dto';
import { CHAT_ID_MAX_LENGTH } from '../../../modules/message/dto/send-message.dto';
import { listLimitSchema } from '../list-limit-schema';
import { defineTool, sessionIdSchema, type AnyToolDescriptor } from '../tool-descriptor';
import { paginate } from '../../../common/utils/paginate';
import type { SendIdempotencyService } from '../../../modules/message/idempotency/send-idempotency.service';
import { idempotencyKeySchema, withSendIdempotency } from './message.tools';

const sessionId = sessionIdSchema;
const participantSchema = z.string().min(1).max(CHAT_ID_MAX_LENGTH);

export function groupTools(
  group: GroupService,
  session: Pick<SessionService, 'findOne'>,
  idempotency?: SendIdempotencyService,
): AnyToolDescriptor[] {
  return [
    defineTool({
      name: 'GroupFindAll',
      chatScope: 'filtered',
      description:
        'List all groups the session is a member of. Each entry has id and name, plus participantsCount, isAdmin and ' +
        'linkedParentJID (the parent community, or null) when the engine reports them. Use limit/offset to page.',
      tier: 'read',
      sessionScoped: true,
      returnsUntrustedContent: true,
      inputSchema: z.object({
        sessionId,
        limit: listLimitSchema,
        offset: z.number().int().min(0).optional(),
      }),
      handler: async (input, apiKey, chatScope) => {
        // GroupService answers 400 'Session is not started' for any session without an engine, an unknown id
        // included. REST lists groups through SessionService, which answers 404 for an unknown one first.
        await session.findOne(input.sessionId);
        if (!chatScope?.isRestricted(apiKey)) {
          return group.getGroups(input.sessionId, { limit: input.limit, offset: input.offset });
        }
        const groups = await group.listGroups(input.sessionId, input.offset);
        const visible = await chatScope.filter(apiKey, groups, item => item.id);
        return paginate(visible, input.limit, input.offset);
      },
    }),
    defineTool({
      name: 'GroupFindOne',
      chatScope: ['groupId'],
      description: 'Get detailed info for a specific group including participants list.',
      tier: 'read',
      sessionScoped: true,
      returnsUntrustedContent: true,
      inputSchema: z.object({
        sessionId,
        groupId: z.string().min(1).describe('Group JID (e.g. 120363xxx@g.us)'),
      }),
      handler: input => group.getGroupInfo(input.sessionId, input.groupId),
    }),
    defineTool({
      name: 'GroupGetInviteCode',
      description:
        'Get the invite code and link for a group. Requires OPERATOR role and write-tier MCP access ' +
        '(MCP_READONLY=false): the code is a transferable join capability, not plain read data.',
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        groupId: z.string().min(1).describe('Group JID (e.g. 120363xxx@g.us)'),
      }),
      handler: async input => {
        const inviteCode = await group.getGroupInviteCode(input.sessionId, input.groupId);
        return { inviteCode, inviteLink: `https://chat.whatsapp.com/${inviteCode}` };
      },
    }),
    withSendIdempotency(
      defineTool({
        name: 'GroupCreate',
        description:
          'Create a new WhatsApp group with a name and initial participants. ' +
          'A participant whose privacy settings refuse the add is left out and not invited. Requires OPERATOR role.',
        tier: 'write',
        requiredRole: ApiKeyRole.OPERATOR,
        sessionScoped: true,
        inputSchema: z.object({
          sessionId,
          name: z.string().min(1).max(GROUP_NAME_MAX_LENGTH).describe('Group subject/name'),
          participants: z
            .array(participantSchema)
            .min(1)
            .max(GROUP_PARTICIPANTS_MAX)
            .describe('Participant WhatsApp JIDs (e.g. 628123456789@c.us)'),
          idempotencyKey: idempotencyKeySchema,
        }),
        handler: input => group.createGroup(input.sessionId, input.name, input.participants),
      }),
      idempotency,
    ),
    defineTool({
      name: 'GroupAddParticipants',
      description:
        'Add participants to an existing group. The returned `results` carry the per-participant outcome (a partial refusal does not fail the batch). Requires OPERATOR role.',
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        groupId: z.string().min(1).max(CHAT_ID_MAX_LENGTH).describe('Group JID (e.g. 120363xxx@g.us)'),
        participants: z
          .array(participantSchema)
          .min(1)
          .max(GROUP_PARTICIPANTS_MAX)
          .describe('Participant WhatsApp JIDs to add'),
      }),
      handler: async input => {
        const results = await group.addParticipants(input.sessionId, input.groupId, input.participants);
        // Derive the verdict from the per-participant outcomes instead of asserting it: a batch in
        // which every participant was refused (not registered, already a member) must not report
        // success to an agent that only reads the top-level fields.
        const added = results.filter(r => r.success).length;
        return {
          success: added > 0,
          message:
            added === results.length
              ? 'Participants added'
              : `${added}/${results.length} participants added; see results for per-participant outcomes`,
          results,
        };
      },
    }),
    defineTool({
      name: 'GroupSetSubject',
      chatScope: ['groupId'],
      description: 'Change the group name/subject. Requires OPERATOR role.',
      tier: 'write',
      destructive: true,
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        groupId: z.string().min(1).max(CHAT_ID_MAX_LENGTH).describe('Group JID (e.g. 120363xxx@g.us)'),
        subject: z.string().min(1).max(GROUP_NAME_MAX_LENGTH).describe('New group subject/name'),
      }),
      handler: async input => {
        await group.setGroupSubject(input.sessionId, input.groupId, input.subject);
        return { success: true, message: 'Group subject updated' };
      },
    }),
    defineTool({
      name: 'GroupSetDescription',
      chatScope: ['groupId'],
      description: 'Change the group description. Pass empty string to clear it. Requires OPERATOR role.',
      tier: 'write',
      destructive: true,
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        groupId: z.string().min(1).max(CHAT_ID_MAX_LENGTH).describe('Group JID (e.g. 120363xxx@g.us)'),
        description: z
          .string()
          .max(GROUP_DESCRIPTION_MAX_LENGTH)
          .describe('New group description (may be empty to clear)'),
      }),
      handler: async input => {
        await group.setGroupDescription(input.sessionId, input.groupId, input.description);
        return { success: true, message: 'Group description updated' };
      },
    }),
  ];
}
