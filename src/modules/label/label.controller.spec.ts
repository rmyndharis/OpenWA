import { ExecutionContext, NotImplementedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { LabelController } from './label.controller';
import type { LabelService } from './label.service';
import { ChatScopeService } from '../auth/chat-scope.service';
import { ApiKeyRole, type ApiKey } from '../auth/entities/api-key.entity';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyGuard } from '../auth/guards/api-key.guard';

describe('LabelController - GET :labelId/chats for a chat-restricted key', () => {
  const getChatsByLabel = jest.fn();
  const controller = new LabelController({ getChatsByLabel } as unknown as LabelService, new ChatScopeService());
  const chats = [{ id: '999@g.us' }, { id: '123@g.us' }, { id: '62811@c.us' }];

  beforeEach(() => getChatsByLabel.mockReset());

  it('returns only the chats inside the key allowlist', async () => {
    getChatsByLabel.mockResolvedValue(chats);
    const out = await controller.getChatsByLabel('s1', 'l1', { allowedChats: ['123@g.us'] } as ApiKey);
    expect(getChatsByLabel).toHaveBeenCalledWith('s1', 'l1');
    expect(out).toEqual([{ id: '123@g.us' }]);
  });

  it('passes every chat through for an unrestricted key', async () => {
    getChatsByLabel.mockResolvedValue(chats);
    await expect(controller.getChatsByLabel('s1', 'l1', { allowedChats: null } as ApiKey)).resolves.toEqual(chats);
  });

  it('lets an engine refusal through unchanged', async () => {
    getChatsByLabel.mockRejectedValue(new NotImplementedException('no label query'));
    await expect(controller.getChatsByLabel('s1', 'l1', { allowedChats: ['123@g.us'] } as ApiKey)).rejects.toThrow(
      NotImplementedException,
    );
  });
});

// Each row of a label's chats carries the chat's last message, the payload the session chat list answers, so the route
// needs what that list needs (chats:read and messages:read) besides labels:read. Run through the real guard and the
// controller's own metadata.
describe('LabelController - GET :labelId/chats against the capability blocklist', () => {
  const guardFor = (deniedPermissions: ApiKeyCapability[]) => {
    const key = {
      id: 'k1',
      role: ApiKeyRole.OPERATOR,
      allowedIps: null,
      allowedSessions: null,
      allowedChats: null,
      deniedPermissions,
      isActive: true,
    } as unknown as ApiKey;
    return new ApiKeyGuard(
      { validateApiKey: jest.fn().mockResolvedValue(key), hasPermission: jest.fn().mockReturnValue(true) } as never,
      new Reflector(),
      { get: jest.fn().mockReturnValue([]) } as never as ConfigService,
      { logWarn: jest.fn().mockResolvedValue(null) } as never,
      new ChatScopeService(),
    );
  };
  const labelChats = (): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { 'x-api-key': 'k' },
          params: { sessionId: 's1', labelId: '1' },
          ip: '127.0.0.1',
          socket: { remoteAddress: '127.0.0.1' },
          query: {},
          path: '/api/sessions/s1/labels/1/chats',
        }),
      }),
      getHandler: () => Object.getOwnPropertyDescriptor(LabelController.prototype, 'getChatsByLabel')!.value as object,
      getClass: () => LabelController,
    }) as unknown as ExecutionContext;

  it.each([ApiKeyCapability.CHATS_READ, ApiKeyCapability.MESSAGES_READ, ApiKeyCapability.LABELS_READ])(
    'refuses a key blocked from %s',
    async capability => {
      await expect(guardFor([capability]).canActivate(labelChats())).rejects.toThrow(
        `API key is blocked from this capability (${capability})`,
      );
    },
  );

  it('admits a key that blocks none of them', async () => {
    await expect(guardFor([]).canActivate(labelChats())).resolves.toBe(true);
    await expect(guardFor([ApiKeyCapability.MESSAGES_SEND]).canActivate(labelChats())).resolves.toBe(true);
  });
});

// Every label route reaches the engine through EngineRegistry.require(), which answers 400 for a
// session with no live engine; clients generated from the OpenAPI contract need it declared.
describe('LabelController OpenAPI error responses', () => {
  it.each([
    'findAll',
    'findOne',
    'getChatsByLabel',
    'upsertLabel',
    'deleteLabel',
    'getChatLabels',
    'addLabelToChat',
    'removeLabelFromChat',
  ])('%s declares 400', method => {
    const responses = Reflect.getMetadata(
      'swagger/apiResponse',
      Object.getOwnPropertyDescriptor(LabelController.prototype, method)!.value as object,
    ) as Record<string, unknown>;
    expect(Object.keys(responses)).toContain('400');
  });
});
