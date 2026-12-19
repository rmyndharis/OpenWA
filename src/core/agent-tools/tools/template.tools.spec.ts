import { ApiKeyRole } from '../../../modules/auth/entities/api-key.entity';
import { invokeTool } from '../tool-invoker';
import { templateTools } from './template.tools';
import { smartToolResult } from '../../../modules/mcp/tool-result';
import type { TemplateService } from '../../../modules/template/template.service';
import type { AuthService } from '../../../modules/auth/auth.service';

const OPERATOR_KEY = { id: 'k1', role: 'operator', allowedSessions: null };

function makeAuth(
  overrides: { hasPermission?: boolean; key?: Record<string, unknown> } = {},
): Pick<AuthService, 'validateApiKey' | 'hasPermission'> {
  return {
    validateApiKey: jest.fn().mockResolvedValue(overrides.key ?? OPERATOR_KEY),
    hasPermission: jest.fn().mockReturnValue(overrides.hasPermission ?? true),
  };
}

const run = (
  svc: Partial<TemplateService>,
  toolName: string,
  input: unknown,
  auth: Pick<AuthService, 'validateApiKey' | 'hasPermission'> = makeAuth(),
): Promise<unknown> => {
  const tool = templateTools(svc as TemplateService).find(t => t.name === toolName)!;
  return invokeTool(tool, input, 'key', auth as unknown as AuthService);
};

const TEMPLATE = { id: 't1', sessionId: 's1', name: 'welcome', body: 'Hi {{name}}', header: null, footer: null };
const DATES = { createdAt: new Date('2026-12-01T10:00:00Z'), updatedAt: new Date('2026-12-01T11:00:00Z') };
const SESSION_ENTITY = { id: 's1', name: 'main', config: { proxy: { url: 'http://user:pass@proxy.example:8080' } } };

describe('template tools', () => {
  const surface = [
    ['TemplateFindAll', 'read', false],
    ['TemplateFindOne', 'read', false],
    ['TemplateCreate', 'write', false],
    ['TemplateUpdate', 'write', true],
    ['TemplateDelete', 'write', true],
  ] as const;

  // The REST routes ask for OPERATOR on every verb, reads included, and a template belongs to a session, not to a
  // chat. An update replaces stored text and a delete removes the row, so MCP clients must see both as destructive.
  it.each(surface)(
    '%s is a %s tool, destructive=%s, for operators, scoped to the session only',
    (name, tier, destructive) => {
      const tool = templateTools({} as TemplateService).find(t => t.name === name)!;

      expect(tool.tier).toBe(tier);
      expect(tool.destructive === true).toBe(destructive);
      expect(tool.requiredRole).toBe(ApiKeyRole.OPERATOR);
      expect(tool.sessionScoped).toBe(true);
      expect(tool.chatScope).toBeUndefined();
    },
  );

  it.each(surface.map(([name]) => name))(
    '%s refuses a key below the operator role before the service runs',
    async name => {
      const svc = {
        findBySession: jest.fn(),
        findOne: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      };
      const input = { sessionId: 's1', templateId: 't1', name: 'welcome', body: 'hi' };

      await expect(run(svc as never, name, input, makeAuth({ hasPermission: false }))).rejects.toThrow(
        'API key lacks the required role',
      );
      Object.values(svc).forEach(fn => expect(fn).not.toHaveBeenCalled());
    },
  );

  it.each(surface.map(([name]) => name))('%s refuses a key restricted to selected chats', async name => {
    const svc = {
      findBySession: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };
    const input = { sessionId: 's1', templateId: 't1', name: 'welcome', body: 'hi' };
    const restricted = makeAuth({ key: { ...OPERATOR_KEY, allowedChats: ['628111@c.us'] } });

    await expect(run(svc as never, name, input, restricted)).rejects.toThrow('API key is restricted to selected chats');
    Object.values(svc).forEach(fn => expect(fn).not.toHaveBeenCalled());
  });

  // docs/24: a tool answers through the fields its REST twin documents, so nothing the route does not show can leave
  // through MCP. The service returns the entity, whose `session` relation no route loads today.
  it.each([
    ['TemplateFindAll', { sessionId: 's1' }],
    ['TemplateFindOne', { sessionId: 's1', templateId: 't1' }],
    ['TemplateCreate', { sessionId: 's1', name: 'welcome', body: 'hi' }],
    ['TemplateUpdate', { sessionId: 's1', templateId: 't1', body: 'hi' }],
  ])('%s answers with the TemplateResponseDto fields only', async (name, input) => {
    const row = {
      ...TEMPLATE,
      ...DATES,
      type: 'image',
      mediaUrl: 'https://example.com/a.jpg',
      session: SESSION_ENTITY,
    };
    const svc = {
      findBySession: jest.fn().mockResolvedValue([row]),
      findOne: jest.fn().mockResolvedValue(row),
      create: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
    };
    const out = await run(svc, name, input);
    const answered = (Array.isArray(out) ? out[0] : out) as Record<string, unknown>;

    expect(Object.keys(answered).sort()).toEqual([
      'body',
      'createdAt',
      'footer',
      'header',
      'id',
      'mediaUrl',
      'name',
      'sessionId',
      'type',
      'updatedAt',
    ]);
    expect(answered).toMatchObject({ type: 'image', mediaUrl: row.mediaUrl });
    expect(JSON.stringify(out)).not.toContain('proxy');
  });

  it('TemplateFindAll lists the session templates', async () => {
    const findBySession = jest.fn().mockResolvedValue([TEMPLATE]);

    await expect(run({ findBySession }, 'TemplateFindAll', { sessionId: 's1' })).resolves.toEqual([TEMPLATE]);
    expect(findBySession).toHaveBeenCalledWith('s1');
  });

  // A result past MCP_MAX_RESULT_BYTES is cut, so a long list has to be readable a page at a time: the ids that
  // TemplateFindOne, TemplateUpdate and TemplateDelete take come from nowhere else.
  it('TemplateFindAll pages the list with limit and offset', async () => {
    const rows = ['t1', 't2', 't3'].map(id => ({ ...TEMPLATE, id }));
    const findBySession = jest.fn().mockResolvedValue(rows);
    const ids = async (input: object) =>
      ((await run({ findBySession }, 'TemplateFindAll', { sessionId: 's1', ...input })) as { id: string }[]).map(
        t => t.id,
      );

    await expect(ids({ limit: 2 })).resolves.toEqual(['t1', 't2']);
    await expect(ids({ limit: 2, offset: 2 })).resolves.toEqual(['t3']);
    await expect(ids({ offset: 3 })).resolves.toEqual([]);
  });

  it('TemplateFindOne reads one template by id within the session', async () => {
    const findOne = jest.fn().mockResolvedValue(TEMPLATE);

    await expect(run({ findOne }, 'TemplateFindOne', { sessionId: 's1', templateId: 't1' })).resolves.toEqual(TEMPLATE);
    expect(findOne).toHaveBeenCalledWith('s1', 't1');
  });

  it('TemplateCreate hands the service the fields of the REST body', async () => {
    const create = jest.fn().mockResolvedValue(TEMPLATE);

    await run({ create }, 'TemplateCreate', {
      sessionId: 's1',
      name: 'welcome',
      body: 'Hi {{name}}',
      header: 'Shop',
      footer: 'STOP to opt out',
    });

    expect(create).toHaveBeenCalledWith('s1', {
      name: 'welcome',
      body: 'Hi {{name}}',
      header: 'Shop',
      footer: 'STOP to opt out',
    });
  });

  it('TemplateCreate needs a name and a body, as the REST body does', () => {
    const tool = templateTools({} as TemplateService).find(t => t.name === 'TemplateCreate')!;

    expect(tool.inputSchema.safeParse({ sessionId: 's1', name: 'welcome', body: 'hi' }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ sessionId: 's1', body: 'hi' }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ sessionId: 's1', name: 'welcome' }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ sessionId: 's1', name: '', body: 'hi' }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ sessionId: 's1', name: 'welcome', body: '' }).success).toBe(false);
  });

  it('TemplateUpdate forwards only the fields the caller sent', async () => {
    const update = jest.fn().mockResolvedValue(TEMPLATE);

    await run({ update }, 'TemplateUpdate', { sessionId: 's1', templateId: 't1', body: 'Hello {{name}}' });

    expect(update).toHaveBeenCalledWith('s1', 't1', { body: 'Hello {{name}}' });
    const [, , sent] = update.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(sent.name).toBeUndefined();
    expect(sent.header).toBeUndefined();
    expect(sent.footer).toBeUndefined();
  });

  // The REST route clears header and footer on an explicit null and refuses a null name or body (both pinned in
  // template.dto.spec.ts), so the tool takes null where the route does and nowhere else.
  it('TemplateUpdate passes an explicit null header and footer through, which clears them', async () => {
    const update = jest.fn().mockResolvedValue(TEMPLATE);

    await run({ update }, 'TemplateUpdate', { sessionId: 's1', templateId: 't1', header: null, footer: null });

    expect(update).toHaveBeenCalledWith('s1', 't1', { header: null, footer: null });
    const [, , sent] = update.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(sent.header).toBeNull();
    expect(sent.footer).toBeNull();
  });

  it.each(['name', 'body'])('TemplateUpdate refuses a null %s, which would reach a NOT NULL column', field => {
    const tool = templateTools({} as TemplateService).find(t => t.name === 'TemplateUpdate')!;

    expect(tool.inputSchema.safeParse({ sessionId: 's1', templateId: 't1', [field]: null }).success).toBe(false);
  });

  // The REST body takes a null header or footer as none (@IsOptional skips null), and a client that writes every
  // optional field as null must not be refused by the tool alone.
  it('TemplateCreate takes a null header and footer as none, as the REST body does', async () => {
    const create = jest.fn().mockResolvedValue(TEMPLATE);

    await run({ create }, 'TemplateCreate', {
      sessionId: 's1',
      name: 'welcome',
      body: 'hi',
      header: null,
      footer: null,
    });

    expect(create).toHaveBeenCalledTimes(1);
    const [, sent] = create.mock.calls[0] as [string, Record<string, unknown>];
    expect(sent.header).toBeUndefined();
    expect(sent.footer).toBeUndefined();
  });

  // delete() resolves void. A write tool must map that to an object result: the MCP mount formats results with
  // smartToolResult, and an undefined one threw there after the write had already run.
  it('TemplateDelete resolves an object result the MCP mount can format', async () => {
    const del = jest.fn().mockResolvedValue(undefined);

    const out = await run({ delete: del }, 'TemplateDelete', { sessionId: 's1', templateId: 't1' });

    expect(del).toHaveBeenCalledWith('s1', 't1');
    expect(out).toEqual({ success: true });
    expect(smartToolResult(out as object).content[0]).toEqual({ type: 'text', text: '{"success":true}' });
  });
});
