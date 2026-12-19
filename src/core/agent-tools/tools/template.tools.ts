import { z } from 'zod';
import { ApiKeyRole } from '../../../modules/auth/entities/api-key.entity';
import type { TemplateService } from '../../../modules/template/template.service';
import type { Template } from '../../../modules/template/entities/template.entity';
import {
  BODY_MAX_LENGTH,
  HEADER_FOOTER_MAX_LENGTH,
  NAME_MAX_LENGTH,
  type TemplateResponseDto,
  type UpdateTemplateDto,
} from '../../../modules/template/dto/template.dto';
import { paginate } from '../../../common/utils/paginate';
import { listLimitSchema } from '../list-limit-schema';
import { defineTool, sessionIdSchema, type AnyToolDescriptor } from '../tool-descriptor';

const sessionId = sessionIdSchema;
const templateId = z.string().min(1).describe('Template UUID');
const templateName = z
  .string()
  .min(1)
  .max(NAME_MAX_LENGTH)
  .describe('Template name, unique within the session. MessageSendTemplate takes it as templateName');
const templateBody = z
  .string()
  .min(1)
  .max(BODY_MAX_LENGTH)
  .describe('Template text. {{variable}} placeholders are filled from the vars of MessageSendTemplate');
const templateHeader = z.string().max(HEADER_FOOTER_MAX_LENGTH).describe('Text put before the rendered body');
const templateFooter = z.string().max(HEADER_FOOTER_MAX_LENGTH).describe('Text put after the rendered body');

/**
 * The fields the REST routes document in `TemplateResponseDto`. The service answers with the entity, which also
 * carries a `session` relation that no route loads today; naming the fields keeps it off MCP should one ever do.
 */
const toTemplate = (template: Template): TemplateResponseDto => ({
  id: template.id,
  sessionId: template.sessionId,
  name: template.name,
  body: template.body,
  header: template.header,
  footer: template.footer,
  type: template.type,
  mediaUrl: template.mediaUrl,
  createdAt: template.createdAt,
  updatedAt: template.updatedAt,
});

/**
 * Templates are rows OpenWA keeps itself, so these tools behave the same on both engines and do not need the session
 * to be connected. They carry no `chatScope` mark: a template belongs to a session, not to a chat, so a key
 * restricted to selected chats keeps being refused. Every REST route asks for the OPERATOR role, reads included, and
 * so does each tool. The reads are framed as untrusted content: with the write tools mounted an agent can store text
 * here, and a later read must not hand it to an agent as instructions. The update is framed too, because it answers
 * with the whole row and the fields the caller did not send come back as stored.
 */
export function templateTools(templates: TemplateService): AnyToolDescriptor[] {
  return [
    defineTool({
      name: 'TemplateFindAll',
      description:
        'List the message templates stored for a session, newest first, each with its id, name, body, header, ' +
        'footer and timestamps. Use it to find the templateId or templateName that MessageSendTemplate takes. ' +
        'Use limit/offset to page. Requires OPERATOR role.',
      tier: 'read',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      returnsUntrustedContent: true,
      inputSchema: z.object({ sessionId, limit: listLimitSchema, offset: z.number().int().min(0).optional() }),
      // A result is cut at MCP_MAX_RESULT_BYTES, and get, update and delete need an id only this list gives.
      handler: input =>
        templates
          .findBySession(input.sessionId)
          .then(found => paginate(found, input.limit, input.offset).map(toTemplate)),
    }),
    defineTool({
      name: 'TemplateFindOne',
      description:
        'Get one template by id, with its body, header and footer. Answers 404 when the session has no template ' +
        'with that id. Requires OPERATOR role.',
      tier: 'read',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      returnsUntrustedContent: true,
      inputSchema: z.object({ sessionId, templateId }),
      handler: input => templates.findOne(input.sessionId, input.templateId).then(toTemplate),
    }),
    defineTool({
      name: 'TemplateCreate',
      description:
        'Create a message template for a session. The body may hold {{variable}} placeholders, which ' +
        'MessageSendTemplate fills from its vars; the optional header and footer go before and after the rendered ' +
        'body. The name is unique within the session: a name already taken answers 409, and an unknown session ' +
        '404. Requires OPERATOR role.',
      tier: 'write',
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({
        sessionId,
        name: templateName,
        body: templateBody,
        header: templateHeader.nullable().optional(),
        footer: templateFooter.nullable().optional(),
      }),
      handler: input =>
        templates
          .create(input.sessionId, {
            name: input.name,
            body: input.body,
            header: input.header ?? undefined,
            footer: input.footer ?? undefined,
          })
          .then(toTemplate),
    }),
    defineTool({
      name: 'TemplateUpdate',
      description:
        'Change a template. Send only the fields to change; the others keep their value. Pass null for header or ' +
        'footer to remove it. The new text replaces the stored one and the old text cannot be recovered, and a new ' +
        'name is the templateName that MessageSendTemplate must use from then on. Answers 404 when the template does ' +
        'not exist and 409 when the new name is taken. Requires OPERATOR role.',
      tier: 'write',
      destructive: true,
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      returnsUntrustedContent: true,
      inputSchema: z.object({
        sessionId,
        templateId,
        name: templateName.optional(),
        body: templateBody.optional(),
        header: templateHeader.nullable().optional(),
        footer: templateFooter.nullable().optional(),
      }),
      // The REST route clears header and footer on an explicit null (pinned in template.dto.spec.ts). The DTO types
      // them as plain strings, so the cast only widens what the service already handles.
      handler: input =>
        templates
          .update(input.sessionId, input.templateId, {
            name: input.name,
            body: input.body,
            header: input.header,
            footer: input.footer,
          } as UpdateTemplateDto)
          .then(toTemplate),
    }),
    defineTool({
      name: 'TemplateDelete',
      description:
        'Delete a template. This cannot be undone, and MessageSendTemplate calls that name it answer 404 ' +
        'afterwards. Answers 404 when the template does not exist. Requires OPERATOR role.',
      tier: 'write',
      destructive: true,
      requiredRole: ApiKeyRole.OPERATOR,
      sessionScoped: true,
      inputSchema: z.object({ sessionId, templateId }),
      handler: input => templates.delete(input.sessionId, input.templateId).then(() => ({ success: true })),
    }),
  ];
}
