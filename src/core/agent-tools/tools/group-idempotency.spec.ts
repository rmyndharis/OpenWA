import { BadRequestException, NotImplementedException, UnprocessableEntityException } from '@nestjs/common';
import { z } from 'zod';
import { invokeTool } from '../tool-invoker';
import { groupTools } from './group.tools';
import type { AnyToolDescriptor } from '../tool-descriptor';
import type { AuthService } from '../../../modules/auth/auth.service';
import type { GroupService } from '../../../modules/group/group.service';
import type { SessionService } from '../../../modules/session/session.service';
import {
  hashSendRequest,
  type SendIdempotencyService,
} from '../../../modules/message/idempotency/send-idempotency.service';

function makeStore() {
  const claim = jest.fn().mockResolvedValue({ kind: 'claimed', id: 'row-1' });
  const complete = jest.fn().mockResolvedValue(undefined);
  const release = jest.fn().mockResolvedValue(undefined);
  const markFailed = jest.fn().mockResolvedValue(undefined);
  return {
    claim,
    complete,
    release,
    markFailed,
    store: { claim, complete, release, markFailed } as unknown as SendIdempotencyService,
  };
}

function makeAuth(): Pick<AuthService, 'validateApiKey' | 'hasPermission'> {
  return {
    validateApiKey: jest.fn().mockResolvedValue({ id: 'k1', allowedSessions: null }),
    hasPermission: jest.fn().mockReturnValue(true),
  };
}

const sessionStub = { findOne: jest.fn().mockResolvedValue({ id: 's1' }) } as unknown as SessionService;
const find = (group: Partial<GroupService>, store?: SendIdempotencyService): AnyToolDescriptor =>
  groupTools(group as GroupService, sessionStub, store).find(t => t.name === 'GroupCreate')!;
const run = (tool: AnyToolDescriptor, input: unknown) =>
  invokeTool(tool, input, 'key', makeAuth() as unknown as AuthService);

describe('idempotencyKey on GroupCreate', () => {
  it('publishes an optional pattern-bound idempotencyKey on GroupCreate only', () => {
    const withKey: string[] = [];
    for (const tool of groupTools({} as GroupService, sessionStub)) {
      const schema = z.toJSONSchema(tool.inputSchema, { io: 'input' }) as {
        properties: Record<string, { type?: string; maxLength?: number; pattern?: string }>;
        required?: string[];
      };
      if (!('idempotencyKey' in schema.properties)) continue;
      withKey.push(tool.name);
      expect(schema.properties.idempotencyKey).toMatchObject({ type: 'string', maxLength: 255 });
      expect(schema.properties.idempotencyKey.pattern).toBeDefined();
      expect(schema.required ?? []).not.toContain('idempotencyKey');
    }
    expect(withKey).toEqual(['GroupCreate']);
  });

  it('refuses a key when the idempotency store is unavailable instead of creating unclaimed', async () => {
    const createGroup = jest.fn();
    const tool = find({ createGroup });

    await expect(
      tool.handler(
        { sessionId: 's1', name: 'Ops', participants: ['628111@c.us'], idempotencyKey: 'k1' } as never,
        {
          id: 'k1',
        } as never,
      ),
    ).rejects.toBeInstanceOf(NotImplementedException);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('claims without the key, creates the group once, and replays on retry', async () => {
    const { claim, complete, store } = makeStore();
    const created = { id: '120363@g.us', name: 'Ops' };
    const createGroup = jest.fn().mockResolvedValue(created);
    const input = { sessionId: 's1', name: 'Ops', participants: ['628111@c.us'] };
    claim
      .mockResolvedValueOnce({ kind: 'claimed', id: 'row-1' })
      .mockResolvedValueOnce({ kind: 'replay', body: created });

    const tool = find({ createGroup }, store);
    await expect(run(tool, { ...input, idempotencyKey: 'grp-1' })).resolves.toEqual(created);
    await expect(run(tool, { ...input, idempotencyKey: 'grp-1' })).resolves.toEqual(created);

    expect(claim).toHaveBeenCalledWith({
      sessionId: 's1',
      apiKeyId: 'k1',
      key: 'grp-1',
      route: 'mcp:GroupCreate',
      requestHash: hashSendRequest('mcp:GroupCreate', input),
    });
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(createGroup).toHaveBeenCalledWith('s1', 'Ops', ['628111@c.us']);
    expect(complete).toHaveBeenCalledWith('row-1', created);
  });

  it('rejects a reused key with mismatched arguments and malformed keys', async () => {
    const { claim, store } = makeStore();
    claim.mockResolvedValue({ kind: 'mismatch' });
    const createGroup = jest.fn();

    await expect(
      run(find({ createGroup }, store), {
        sessionId: 's1',
        name: 'Other',
        participants: ['628111@c.us'],
        idempotencyKey: 'grp-1',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      run(find({ createGroup }, store), {
        sessionId: 's1',
        name: 'Ops',
        participants: ['628111@c.us'],
        idempotencyKey: 'has space',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(createGroup).not.toHaveBeenCalled();
  });
});
