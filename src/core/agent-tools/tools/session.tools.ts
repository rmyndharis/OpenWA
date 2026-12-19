import { z } from 'zod';
import { ApiKeyRole } from '../../../modules/auth/entities/api-key.entity';
import type { SessionService } from '../../../modules/session/session.service';
import { SessionResponseDto } from '../../../modules/session/dto/session-response.dto';
import {
  MARK_READ_MESSAGE_IDS_MAX,
  MARK_READ_MESSAGE_ID_MESSAGE,
  MARK_READ_MESSAGE_ID_PATTERN,
} from '../../../modules/session/dto/mark-chat-read.dto';
import { chatIdSchema, chatJidSchema } from '../chat-id-schema';
import { listLimitSchema } from '../list-limit-schema';
import { defineTool, sessionIdSchema, type AnyToolDescriptor } from '../tool-descriptor';
import { paginate } from '../../../common/utils/paginate';

const sessionId = sessionIdSchema;

export function sessionTools(session: SessionService): AnyToolDescriptor[] {
  return [
    defineTool({
      name: 'SessionFindAll',
      description:
        'List the WhatsApp sessions this API key may access (id, name, status). Use to discover available sessions before calling session-scoped tools. Supports limit/offset paging and an exact, case-sensitive name filter.',
      tier: 'read',
      inputSchema: z.object({
        limit: listLimitSchema,
        offset: z.number().int().min(0).optional(),
        name: z.string().min(1).max(100).describe('Exact session name (case-sensitive)').optional(),
      }),
      handler: async (input, apiKey) => {
        const ss = await session.findAll(apiKey.allowedSessions, {
          limit: input.limit,
          offset: input.offset,
          name: input.name,
        });
        const now = await session.leaseClockNow?.();
        return ss.map(s =>
          SessionResponseDto.fromEntity(s, now !== undefined ? session.engineLoaded(s, now) : session.engineLoaded(s)),
        );
      },
    }),
    defineTool({
      name: 'SessionFindOne',
      chatScope: 'agnostic',
      description: 'Get one session by its UUID, including connection status and phone number.',
      tier: 'read',
      sessionScoped: true,
      inputSchema: z.object({ sessionId }),
      handler: async input => {
        const s = await session.findOne(input.sessionId);
        const now = await session.leaseClockNow?.();
        return SessionResponseDto.fromEntity(
          s,
          now !== undefined ? session.engineLoaded(s, now) : session.engineLoaded(s),
        );
      },
    }),
    defineTool({
      name: 'SessionGetChats',
      chatScope: 'filtered',
      description:
        'List recent chats for a session (most recent first). Use limit/offset to page through large lists. ' +
        'On Baileys, a chat held under a privacy id (@lid) with no name of its own has name ""; its phone, ' +
        'when present, is the number to show.',
      tier: 'read',
      sessionScoped: true,
      returnsUntrustedContent: true,
      inputSchema: z.object({
        sessionId,
        limit: listLimitSchema,
        offset: z.number().int().min(0).optional(),
      }),
      handler: async (input, apiKey, chatScope) => {
        if (!chatScope?.isRestricted(apiKey)) {
          return session.getChats(input.sessionId, { limit: input.limit, offset: input.offset });
        }
        const visible = await chatScope.filter(
          apiKey,
          await session.listChats(input.sessionId, input.offset),
          chat => chat.id,
        );
        return paginate(visible, input.limit, input.offset);
      },
    }),
    defineTool({
      name: 'SessionGetStats',
      description: 'Aggregate session counts (total, active, ready, disconnected) the key is allowed to see.',
      tier: 'read',
      inputSchema: z.object({}),
      handler: (_input, apiKey) =>
        session.getStats(apiKey.allowedSessions, {
          includeMemoryUsage: apiKey.role === ApiKeyRole.ADMIN && !apiKey.allowedSessions?.length,
        }),
    }),
    defineTool({
      name: 'SessionSubscribePresence',
      chatScope: ['chatId'],
      description:
        "Subscribe to a chat's presence (online / typing / recording). Updates then arrive as " +
        'presence.update events; read the latest with SessionGetPresence. The subscription is lost on ' +
        'a reconnect and must be re-issued. Not available on the whatsapp-web.js engine. Requires ' +
        'OPERATOR role.',
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        chatId: chatJidSchema.describe('Chat JID (e.g. 1234567890@c.us)'),
      }),
      handler: input => session.subscribeToPresence(input.sessionId, input.chatId).then(() => ({ success: true })),
    }),
    defineTool({
      name: 'SessionGetPresence',
      chatScope: ['chatId'],
      description:
        'The last presence reported for a chat, or null when none has been: the chat was never ' +
        'subscribed, or nothing has changed since. observedAt is when the gateway received the report, as an ' +
        'ISO date-time. Subscribe first with SessionSubscribePresence.',
      tier: 'read',
      requiredRole: ApiKeyRole.VIEWER,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        chatId: chatIdSchema.describe('Chat JID (e.g. 1234567890@c.us)'),
      }),
      handler: async input => {
        const presence = await session.getPresence(input.sessionId, input.chatId);
        // The store keeps unix milliseconds; REST answers a date-time (ChatPresenceResponseDto), so both do.
        return presence ? { ...presence, observedAt: new Date(presence.observedAt) } : null;
      },
    }),
    defineTool({
      name: 'SessionMarkChatRead',
      chatScope: ['chatId'],
      description: 'Mark a chat as read (clears unread count). Requires OPERATOR role.',
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        chatId: chatJidSchema.describe('Chat JID (e.g. 1234567890@c.us)'),
        messageIds: z
          // The element rule comes from the DTO rather than being restated here: the REST body
          // rejects a whitespace-only id, and this path reaches the engine without the DTO at all.
          .array(z.string().regex(MARK_READ_MESSAGE_ID_PATTERN, MARK_READ_MESSAGE_ID_MESSAGE))
          .nonempty()
          .max(MARK_READ_MESSAGE_IDS_MAX)
          .optional()
          .describe(
            'Specific message IDs to acknowledge. Baileys acknowledges individual messages, so without ' +
              'this only the newest received message gets a receipt: the one held in memory, else the ' +
              'newest received one the gateway stored.',
          ),
      }),
      handler: input =>
        session.sendSeen(input.sessionId, input.chatId, input.messageIds).then(success => ({ success })),
    }),
    defineTool({
      name: 'SessionMarkChatUnread',
      chatScope: ['chatId'],
      description: 'Mark a chat as unread. Requires OPERATOR role.',
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        chatId: chatJidSchema.describe('Chat JID (e.g. 1234567890@c.us)'),
      }),
      handler: input => session.markUnread(input.sessionId, input.chatId).then(success => ({ success })),
    }),
    defineTool({
      name: 'SessionSendChatState',
      chatScope: ['chatId'],
      description: "Show a typing/recording indicator in a chat, or clear it with 'paused'. Requires OPERATOR role.",
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        chatId: chatJidSchema.describe('Chat JID (e.g. 1234567890@c.us)'),
        state: z
          .enum(['typing', 'recording', 'paused'])
          .describe("'typing' or 'recording' shows the indicator; 'paused' clears it"),
      }),
      handler: input =>
        session.sendChatState(input.sessionId, input.chatId, input.state).then(() => ({ success: true })),
    }),
  ];
}
