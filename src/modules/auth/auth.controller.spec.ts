import 'reflect-metadata';
import type { Request } from 'express';
import { AuthController } from './auth.controller';
import { UNSCOPED_KEY } from './decorators/auth.decorators';
import { AuditAction } from '../audit/entities/audit-log.entity';
import type { ApiKey } from './entities/api-key.entity';
import { ApiKeyCapability } from './api-key-permissions';
import type { AuthService } from './auth.service';
import type { AuditService } from '../audit/audit.service';
import { BadRequestException } from '@nestjs/common';
import { ALLOWED_IPS_MAX } from './dto/api-key.dto';

// Key-lifecycle routes carry no session dimension, so the guard's allowedSessions fence can never
// bite on them — the class-level @RequireUnscopedKey marker is what keeps a session-scoped ADMIN
// key from minting or widening credentials here. Lock that the marker stays on the controller.
describe('AuthController — scoped-key confinement marker', () => {
  it('requires unscoped keys at the class level', () => {
    expect(Reflect.getMetadata(UNSCOPED_KEY, AuthController)).toBe(true);
  });
});

// Every route that loads a key by id answers 404 for an unknown one, and every route with a body
// answers 400 on validation: the contract must say so, or a generated client has no case for them.
describe('AuthController OpenAPI error responses', () => {
  const declared = (handler: keyof AuthController) =>
    Object.keys(
      (Reflect.getMetadata(
        'swagger/apiResponse',
        Object.getOwnPropertyDescriptor(AuthController.prototype, handler)?.value as object,
      ) ?? {}) as Record<string, unknown>,
    );

  it.each(['findOne', 'update', 'delete', 'revoke'] as const)('declares 404 on %s', handler => {
    expect(declared(handler)).toContain('404');
  });

  it.each(['create', 'update'] as const)('declares 400 on %s', handler => {
    expect(declared(handler)).toContain('400');
  });
});

// API-key lifecycle operations (create / delete / revoke) must leave an audit trail — they were
// previously unrecorded. These assert the controller emits the matching audit action with the acting
// admin key, the resolved client IP, and the target key in metadata.
describe('AuthController — API-key lifecycle audit logging', () => {
  const actor = { id: 'admin-key', name: 'admin' } as unknown as ApiKey;
  const makeReq = (): Request =>
    ({ method: 'POST', path: '/auth/api-keys', clientIp: '203.0.113.7' }) as unknown as Request;

  let authService: {
    createApiKey: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    revoke: jest.Mock;
  };
  let auditService: { logInfo: jest.Mock; logWarn: jest.Mock };
  let controller: AuthController;

  beforeEach(() => {
    const createdKey = {
      id: 'k1',
      name: 'new-key',
      role: 'user',
      keyPrefix: 'ow_',
      isActive: true,
      usageCount: 0,
      createdAt: new Date(),
    };
    authService = {
      createApiKey: jest.fn().mockResolvedValue({ apiKey: createdKey, rawKey: 'raw-secret' }),
      findOne: jest.fn().mockResolvedValue({
        id: 'k1',
        name: 'target-key',
        role: 'viewer',
        allowedIps: null,
        allowedSessions: null,
        expiresAt: null,
      }),
      update: jest.fn().mockResolvedValue({ ...createdKey, role: 'admin' }),
      delete: jest.fn().mockResolvedValue(undefined),
      revoke: jest.fn().mockResolvedValue({ ...createdKey, isActive: false }),
    };
    auditService = { logInfo: jest.fn().mockResolvedValue(null), logWarn: jest.fn().mockResolvedValue(null) };
    controller = new AuthController(authService as unknown as AuthService, auditService as unknown as AuditService);
  });

  const lastContextFor = (
    action: AuditAction,
  ):
    | {
        apiKey?: ApiKey;
        ipAddress?: string;
        metadata?: {
          targetKeyId?: string;
          role?: string;
          scope?: unknown;
          before?: { role?: string };
          after?: { role?: string };
        };
      }
    | undefined => {
    const calls = auditService.logInfo.mock.calls as Array<
      [
        AuditAction,
        {
          apiKey?: ApiKey;
          ipAddress?: string;
          metadata?: {
            targetKeyId?: string;
            role?: string;
            scope?: unknown;
            before?: { role?: string };
            after?: { role?: string };
          };
        },
      ]
    >;
    return calls.find(c => c[0] === action)?.[1];
  };

  it('logs API_KEY_CREATED on create, with the acting key, IP, and target id', async () => {
    await controller.create({ name: 'new-key' }, makeReq(), actor);
    const ctx = lastContextFor(AuditAction.API_KEY_CREATED);
    expect(ctx).toBeDefined();
    expect(ctx?.apiKey).toBe(actor);
    expect(ctx?.ipAddress).toBe('203.0.113.7');
    expect(ctx?.metadata?.targetKeyId).toBe('k1');
    expect(JSON.stringify(auditService.logInfo.mock.calls)).not.toContain('raw-secret');
  });

  it('inherits every capability blocked on the acting key when creating a key', async () => {
    const restrictedActor = {
      ...actor,
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
    } as ApiKey;

    await controller.create(
      { name: 'new-key', deniedPermissions: [ApiKeyCapability.SESSIONS_CREATE] },
      makeReq(),
      restrictedActor,
    );

    expect(authService.createApiKey).toHaveBeenCalledWith({
      name: 'new-key',
      deniedPermissions: [ApiKeyCapability.SESSIONS_CREATE, ApiKeyCapability.MESSAGES_READ],
    });
  });

  it("records the created key's full authorization scope on API_KEY_CREATED", async () => {
    const expiresAt = new Date('2027-01-01T00:00:00Z');
    authService.createApiKey.mockResolvedValue({
      apiKey: {
        id: 'k2',
        name: 'scoped',
        role: 'operator',
        allowedIps: ['10.0.0.1'],
        allowedSessions: ['s1'],
        allowedChats: ['628123@c.us'],
        expiresAt,
      },
      rawKey: 'raw-secret',
    });
    await controller.create({ name: 'scoped' }, makeReq(), actor);
    const metadata = lastContextFor(AuditAction.API_KEY_CREATED)?.metadata;
    expect(metadata?.role).toBe('operator');
    expect(metadata?.scope).toEqual({
      role: 'operator',
      allowedIps: ['10.0.0.1'],
      allowedSessions: ['s1'],
      allowedChats: ['628123@c.us'],
      expiresAt,
    });
  });

  it('logs API_KEY_DELETED on delete', async () => {
    await controller.delete('k1', makeReq(), actor);
    expect(authService.delete).toHaveBeenCalledWith('k1');
    expect(lastContextFor(AuditAction.API_KEY_DELETED)?.metadata?.targetKeyId).toBe('k1');
  });

  it('logs API_KEY_UPDATED with before/after authorization state', async () => {
    await controller.update('k1', { role: 'admin' } as never, makeReq(), actor);
    const ctx = lastContextFor(AuditAction.API_KEY_UPDATED);
    expect(ctx?.apiKey).toBe(actor);
    expect(ctx?.metadata?.targetKeyId).toBe('k1');
    expect(ctx?.metadata?.before?.role).toBe('viewer');
    expect(ctx?.metadata?.after?.role).toBe('admin');
  });

  it('refuses a restricted update of a key that lacks one of its blocks, rather than adding it', async () => {
    const restrictedActor = { ...actor, deniedPermissions: [ApiKeyCapability.MESSAGES_READ] } as ApiKey;
    authService.findOne.mockResolvedValueOnce({ id: 'k1', deniedPermissions: [ApiKeyCapability.SESSIONS_CREATE] });

    await expect(controller.update('k1', { name: 'renamed' }, makeReq(), restrictedActor)).rejects.toThrow(
      'may change only keys that block everything it blocks',
    );
    expect(authService.update).not.toHaveBeenCalled();
  });

  it('refuses a restricted update that drops one of its blocks from the target', async () => {
    const restrictedActor = { ...actor, deniedPermissions: [ApiKeyCapability.MESSAGES_READ] } as ApiKey;
    authService.findOne.mockResolvedValueOnce({ id: 'k1', deniedPermissions: [ApiKeyCapability.MESSAGES_READ] });

    await expect(controller.update('k1', { deniedPermissions: [] }, makeReq(), restrictedActor)).rejects.toThrow(
      'must keep those blocks',
    );
    expect(authService.update).not.toHaveBeenCalled();
  });

  it('passes a restricted update of a key that carries every block through unchanged', async () => {
    const restrictedActor = { ...actor, deniedPermissions: [ApiKeyCapability.MESSAGES_READ] } as ApiKey;
    authService.findOne.mockResolvedValueOnce({
      id: 'k1',
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ, ApiKeyCapability.SESSIONS_CREATE],
    });

    await controller.update('k1', { name: 'renamed' }, makeReq(), restrictedActor);

    expect(authService.update).toHaveBeenCalledWith('k1', { name: 'renamed' });
  });

  it('does not let a capability-restricted key change its own blocked capabilities', async () => {
    const restrictedActor = {
      ...actor,
      id: 'k1',
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
    } as ApiKey;
    authService.findOne.mockResolvedValueOnce(restrictedActor);

    await expect(controller.update('k1', { deniedPermissions: [] }, makeReq(), restrictedActor)).rejects.toThrow(
      'cannot change its own blocked capabilities',
    );
    expect(authService.update).not.toHaveBeenCalled();
  });

  it('logs API_KEY_REVOKED on revoke', async () => {
    await controller.revoke('k1', makeReq(), actor);
    expect(lastContextFor(AuditAction.API_KEY_REVOKED)?.metadata?.targetKeyId).toBe('k1');
  });

  describe('a capability-restricted key removing a key', () => {
    const restrictedActor = { ...actor, deniedPermissions: [ApiKeyCapability.MESSAGES_READ] } as ApiKey;

    it.each(['revoke', 'delete'] as const)('refuses to %s a key that lacks one of its blocks', async action => {
      authService.findOne.mockResolvedValueOnce({ id: 'k1', deniedPermissions: [ApiKeyCapability.SESSIONS_CREATE] });

      await expect(controller[action]('k1', makeReq(), restrictedActor)).rejects.toThrow(
        'may revoke or delete only keys that carry all of its own restrictions',
      );
      expect(authService[action]).not.toHaveBeenCalled();
      expect(auditService.logInfo).not.toHaveBeenCalled();
    });

    it.each(['revoke', 'delete'] as const)('may %s a key that carries every block', async action => {
      authService.findOne.mockResolvedValueOnce({
        id: 'k1',
        deniedPermissions: [ApiKeyCapability.MESSAGES_READ, ApiKeyCapability.SESSIONS_CREATE],
      });

      await controller[action]('k1', makeReq(), restrictedActor);

      expect(authService[action]).toHaveBeenCalledWith('k1');
    });

    it.each(['revoke', 'delete'] as const)('may %s itself', async action => {
      const self = { ...restrictedActor, id: 'k1' };
      authService.findOne.mockResolvedValueOnce(self);

      await controller[action]('k1', makeReq(), self);

      expect(authService[action]).toHaveBeenCalledWith('k1');
    });

    it.each(['revoke', 'delete'] as const)('refuses to %s a key outside its own IP list or expiry', async action => {
      const confined = {
        ...restrictedActor,
        allowedIps: ['203.0.113.0/24'],
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      } as ApiKey;
      const blocks = { id: 'k1', deniedPermissions: [ApiKeyCapability.MESSAGES_READ] };

      // No IP list at all, then no expiry at all.
      authService.findOne.mockResolvedValueOnce({ ...blocks, allowedIps: null, expiresAt: new Date('2029-01-01') });
      await expect(controller[action]('k1', makeReq(), confined)).rejects.toThrow('may revoke or delete only keys');
      authService.findOne.mockResolvedValueOnce({ ...blocks, allowedIps: ['203.0.113.9'], expiresAt: null });
      await expect(controller[action]('k1', makeReq(), confined)).rejects.toThrow('may revoke or delete only keys');
      expect(authService[action]).not.toHaveBeenCalled();

      authService.findOne.mockResolvedValueOnce({
        ...blocks,
        allowedIps: ['203.0.113.9'],
        expiresAt: new Date('2029-01-01'),
      });
      await controller[action]('k1', makeReq(), confined);
      expect(authService[action]).toHaveBeenCalledWith('k1');
    });
  });

  // A refusal of the fence is a refused request of a stored key, which the guard records for every other route; the
  // row names the target, never the request body.
  describe('a fence refusal in the audit log', () => {
    const restrictedActor = {
      ...actor,
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
      allowedIps: ['203.0.113.0/24'],
    } as ApiKey;
    const refused = (message: string, targetKeyId?: string) =>
      expect(auditService.logWarn).toHaveBeenCalledWith(AuditAction.API_KEY_AUTH_FAILED, {
        apiKey: restrictedActor,
        ipAddress: '203.0.113.7',
        method: 'POST',
        path: '/auth/api-keys',
        errorMessage: expect.stringContaining(message) as unknown,
        ...(targetKeyId ? { metadata: { targetKeyId } } : {}),
      });

    it('records a refused create', async () => {
      await expect(
        controller.create({ name: 'new-key', allowedIps: ['198.51.100.1'] }, makeReq(), restrictedActor),
      ).rejects.toThrow('limited to an IP list');

      refused('limited to an IP list');
    });

    it('records a refused update, naming its target', async () => {
      authService.findOne.mockResolvedValueOnce({ id: 'k1', deniedPermissions: [ApiKeyCapability.SESSIONS_CREATE] });

      await expect(controller.update('k1', { name: 'renamed' }, makeReq(), restrictedActor)).rejects.toThrow(
        'block everything it blocks',
      );

      refused('block everything it blocks', 'k1');
    });

    it.each(['revoke', 'delete'] as const)('records a refused %s, naming its target', async action => {
      authService.findOne.mockResolvedValueOnce({ id: 'k1', deniedPermissions: [ApiKeyCapability.SESSIONS_CREATE] });

      await expect(controller[action]('k1', makeReq(), restrictedActor)).rejects.toThrow('revoke or delete only');

      refused('revoke or delete only', 'k1');
    });

    it('records nothing for an action inside the fence', async () => {
      authService.findOne.mockResolvedValueOnce({
        id: 'k1',
        deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
        allowedIps: ['203.0.113.9'],
      });

      await controller.revoke('k1', makeReq(), restrictedActor);

      expect(auditService.logWarn).not.toHaveBeenCalled();
    });
  });

  describe('a capability-restricted key that is also limited by IP list and expiry', () => {
    const confined = {
      ...actor,
      id: 'delegate',
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
      allowedIps: ['203.0.113.0/24', '198.51.100.7'],
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    } as ApiKey;
    const within = {
      id: 'k1',
      deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
      allowedIps: ['203.0.113.9'],
      expiresAt: new Date('2029-06-01T00:00:00.000Z'),
    };

    it('gives a key it creates its own IP list and expiry when the request names none', async () => {
      await controller.create({ name: 'new-key' }, makeReq(), confined);

      expect(authService.createApiKey).toHaveBeenCalledWith({
        name: 'new-key',
        deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
        allowedIps: ['203.0.113.0/24', '198.51.100.7'],
        expiresAt: '2030-01-01T00:00:00.000Z',
      });
    });

    // A key holds at most ALLOWED_IPS_MAX entries. One stored before that bound keeps working, but a key created
    // under it takes no more than a request could name.
    it('answers 400 for a key that would take an IP list longer than a key may hold', async () => {
      const own = Array.from({ length: ALLOWED_IPS_MAX + 1 }, (_, i) => `10.0.${i >> 8}.${i & 255}`);
      const legacy = { ...confined, allowedIps: own } as ApiKey;

      await expect(controller.create({ name: 'new-key' }, makeReq(), legacy)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(authService.createApiKey).not.toHaveBeenCalled();

      await controller.create({ name: 'new-key', allowedIps: ['10.0.0.1'] }, makeReq(), legacy);
      expect(authService.createApiKey).toHaveBeenCalledWith(expect.objectContaining({ allowedIps: ['10.0.0.1'] }));

      const atBound = { ...confined, allowedIps: own.slice(0, ALLOWED_IPS_MAX) } as ApiKey;
      await controller.create({ name: 'new-key' }, makeReq(), atBound);
      expect(authService.createApiKey).toHaveBeenLastCalledWith(
        expect.objectContaining({ allowedIps: own.slice(0, ALLOWED_IPS_MAX) }),
      );
    });

    // The refusal of a request past the key's own limits is audited; the length of its list does not hide one.
    it('refuses a later expiry with 403 whatever the length of the IP list it would take', async () => {
      for (const length of [ALLOWED_IPS_MAX, ALLOWED_IPS_MAX + 1]) {
        const own = Array.from({ length }, (_, i) => `10.0.${i >> 8}.${i & 255}`);
        const holder = { ...confined, allowedIps: own } as ApiKey;

        await expect(
          controller.create({ name: 'new-key', expiresAt: '2031-01-01T00:00:00.000Z' }, makeReq(), holder),
        ).rejects.toThrow('expire no later than it does');
        expect(auditService.logWarn).toHaveBeenLastCalledWith(
          AuditAction.API_KEY_AUTH_FAILED,
          expect.objectContaining({ apiKey: holder }),
        );
      }
      expect(authService.createApiKey).not.toHaveBeenCalled();
    });

    it('creates a key limited to part of its IP list and an earlier expiry as asked', async () => {
      await controller.create(
        { name: 'new-key', allowedIps: ['203.0.113.128/25'], expiresAt: '2029-01-01T00:00:00.000Z' },
        makeReq(),
        confined,
      );

      expect(authService.createApiKey).toHaveBeenCalledWith({
        name: 'new-key',
        deniedPermissions: [ApiKeyCapability.MESSAGES_READ],
        allowedIps: ['203.0.113.128/25'],
        expiresAt: '2029-01-01T00:00:00.000Z',
      });
    });

    it.each([
      ['an address outside its list', { allowedIps: ['203.0.113.9', '192.0.2.1'] }, 'addresses within that list'],
      ['a range wider than its list', { allowedIps: ['203.0.0.0/16'] }, 'addresses within that list'],
      ['a later expiry', { expiresAt: '2030-01-01T00:00:00.001Z' }, 'expire no later than it does'],
    ])('refuses to create a key with %s', async (_what, fields, message) => {
      await expect(controller.create({ name: 'new-key', ...fields }, makeReq(), confined)).rejects.toThrow(message);
      expect(authService.createApiKey).not.toHaveBeenCalled();
    });

    it.each([
      ['clears its own IP list', { allowedIps: [] }, 'addresses within that list'],
      [
        'adds an address to its own IP list',
        { allowedIps: ['203.0.113.0/24', '192.0.2.1'] },
        'addresses within that list',
      ],
      ['clears its own expiry', { expiresAt: '' }, 'expire no later than it does'],
      ['extends its own expiry', { expiresAt: '2031-01-01T00:00:00.000Z' }, 'expire no later than it does'],
    ])('refuses an update that %s', async (_what, dto, message) => {
      authService.findOne.mockResolvedValueOnce(confined);

      await expect(controller.update('delegate', dto, makeReq(), confined)).rejects.toThrow(message);
      expect(authService.update).not.toHaveBeenCalled();
    });

    it('lets it narrow its own IP list and shorten its own expiry', async () => {
      authService.findOne.mockResolvedValueOnce(confined);
      const dto = { allowedIps: ['198.51.100.7'], expiresAt: '2029-01-01T00:00:00.000Z' };

      await controller.update('delegate', dto, makeReq(), confined);

      expect(authService.update).toHaveBeenCalledWith('delegate', dto);
    });

    it.each([
      ['has no IP list', { ...within, allowedIps: null }, 'addresses within that list'],
      ['allows an address outside its list', { ...within, allowedIps: ['192.0.2.1'] }, 'addresses within that list'],
      ['never expires', { ...within, expiresAt: null }, 'expire no later than it does'],
      ['expires later', { ...within, expiresAt: new Date('2031-01-01') }, 'expire no later than it does'],
    ])('refuses to rename a key that %s', async (_what, target, message) => {
      authService.findOne.mockResolvedValueOnce(target);

      await expect(controller.update('k1', { name: 'renamed' }, makeReq(), confined)).rejects.toThrow(message);
      expect(authService.update).not.toHaveBeenCalled();
    });

    it.each([
      ['clears the IP list', { allowedIps: [] }, 'addresses within that list'],
      ['widens the IP list', { allowedIps: ['0.0.0.0/0'] }, 'addresses within that list'],
      ['clears the expiry', { expiresAt: '' }, 'expire no later than it does'],
      ['extends the expiry past its own', { expiresAt: '2030-06-01T00:00:00.000Z' }, 'expire no later than it does'],
    ])('refuses an update of a key within its limits that %s', async (_what, dto, message) => {
      authService.findOne.mockResolvedValueOnce(within);

      await expect(controller.update('k1', dto, makeReq(), confined)).rejects.toThrow(message);
      expect(authService.update).not.toHaveBeenCalled();
    });

    it('passes an update that keeps a key within its limits', async () => {
      authService.findOne.mockResolvedValueOnce(within);
      const dto = { name: 'renamed', allowedIps: ['198.51.100.7'], expiresAt: '2030-01-01T00:00:00.000Z' };

      await controller.update('k1', dto, makeReq(), confined);

      expect(authService.update).toHaveBeenCalledWith('k1', dto);
    });

    it('counts an entry of its own list as inside it even when the entry is not a readable address', async () => {
      // A list stored before entries were validated can hold one. The key still inherits and keeps it.
      const legacy = { ...confined, allowedIps: ['203.0.113.0/24', 'office-vpn'] } as ApiKey;
      authService.findOne.mockResolvedValueOnce(legacy);

      await controller.update('delegate', { name: 'renamed' }, makeReq(), legacy);

      expect(authService.update).toHaveBeenCalledWith('delegate', { name: 'renamed' });
    });

    it('reads a stored expiry that cannot be parsed as already past', async () => {
      authService.findOne.mockResolvedValueOnce({ ...within, expiresAt: new Date('not-a-date') });

      await controller.update('k1', { name: 'renamed' }, makeReq(), confined);

      expect(authService.update).toHaveBeenCalledWith('k1', { name: 'renamed' });
    });

    it("reads each entry of a key's IP list and of its own at most twice", async () => {
      // Each read of an entry calls isIP once.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const net = require('net') as { isIP: (input: string) => number };
      const isIP = net.isIP;
      let reads = 0;
      net.isIP = input => {
        reads++;
        return isIP(input);
      };
      // Each requested address lies within the last entry of the key's own list only.
      const ownIps = [...Array.from({ length: 99 }, (_, i) => `198.18.${i >> 8}.${i & 255}`), '10.0.0.0/8'];
      const allowedIps = Array.from({ length: 100 }, (_, i) => `10.0.${i >> 8}.${i & 255}`);
      const actor = { ...confined, allowedIps: ownIps } as ApiKey;
      try {
        await controller.create({ name: 'new-key', allowedIps }, makeReq(), actor);
        expect(authService.createApiKey).toHaveBeenCalledWith(expect.objectContaining({ allowedIps }));
        expect(reads).toBeGreaterThanOrEqual(ownIps.length + allowedIps.length);
        expect(reads).toBeLessThanOrEqual(2 * (ownIps.length + allowedIps.length));

        await expect(
          controller.create({ name: 'new-key', allowedIps: [...allowedIps, '192.0.2.1'] }, makeReq(), actor),
        ).rejects.toThrow('addresses within that list');
        expect(authService.createApiKey).toHaveBeenCalledTimes(1);
      } finally {
        net.isIP = isIP;
      }
    });
  });

  // The fence is the delegation fence of a capability-restricted key. A key that blocks no capability is the
  // operator's own: its IP list and expiry are hygiene, and it has to mint keys for clients elsewhere.
  describe('a key that blocks no capability, limited by IP list and expiry', () => {
    const owner = {
      ...actor,
      id: 'owner',
      allowedIps: ['203.0.113.7'],
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    } as ApiKey;

    it('creates a key without either, as asked', async () => {
      await controller.create({ name: 'new-key' }, makeReq(), owner);

      expect(authService.createApiKey).toHaveBeenCalledWith({ name: 'new-key' });
    });

    it('clears its own IP list and expiry', async () => {
      authService.findOne.mockResolvedValueOnce(owner);
      const dto = { allowedIps: [], expiresAt: '' };

      await controller.update('owner', dto, makeReq(), owner);

      expect(authService.update).toHaveBeenCalledWith('owner', dto);
    });

    it.each(['revoke', 'delete'] as const)('may %s a key that has neither', async action => {
      await controller[action]('k1', makeReq(), owner);

      expect(authService[action]).toHaveBeenCalledWith('k1');
    });
  });
});

// A key stored before expiresAt was validated can hold an unparseable expiry, which SQLite reads back as
// an Invalid Date. The gateway refuses such a key as expired, so every response must report it as expired
// too, not serialize the expiry as null (no expiry) and leave the key looking active.
describe('AuthController: unparseable stored expiry', () => {
  const stored = {
    id: 'k1',
    name: 'legacy',
    keyPrefix: 'ow_',
    role: 'user',
    isActive: true,
    usageCount: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    expiresAt: new Date('2026-W40-1'),
  } as unknown as ApiKey;
  const epoch = '1970-01-01T00:00:00.000Z';
  const makeReq = (): Request => ({ method: 'PUT', path: '/auth/api-keys/k1' }) as unknown as Request;

  let authService: Record<'createApiKey' | 'findAll' | 'findOne' | 'update' | 'revoke', jest.Mock>;
  let auditService: { logInfo: jest.Mock };
  let controller: AuthController;

  beforeEach(() => {
    authService = {
      createApiKey: jest.fn().mockResolvedValue({ apiKey: stored, rawKey: 'raw' }),
      findAll: jest.fn().mockResolvedValue([stored]),
      findOne: jest.fn().mockResolvedValue(stored),
      update: jest.fn().mockResolvedValue(stored),
      revoke: jest.fn().mockResolvedValue(stored),
    };
    auditService = { logInfo: jest.fn().mockResolvedValue(null) };
    controller = new AuthController(authService as unknown as AuthService, auditService as unknown as AuditService);
  });

  it('records the expiry as a past instant in the audited scope', async () => {
    await controller.create({ name: 'legacy' }, makeReq());
    await controller.update('k1', {}, makeReq());
    const [created, updated] = (
      JSON.parse(JSON.stringify(auditService.logInfo.mock.calls.map(call => (call as unknown[])[1]))) as {
        metadata: Record<string, { expiresAt: string | null }>;
      }[]
    ).map(ctx => ctx.metadata);
    expect(created.scope.expiresAt).toBe(epoch);
    expect(updated.before.expiresAt).toBe(epoch);
    expect(updated.after.expiresAt).toBe(epoch);
  });

  it('reports the expiry as a past instant in every key response', async () => {
    const responses = [
      await controller.create({ name: 'legacy' }, makeReq()),
      ...(await controller.findAll()),
      await controller.findOne('k1'),
      await controller.update('k1', {}, makeReq()),
      await controller.revoke('k1', makeReq()),
    ];
    for (const res of responses) {
      expect((JSON.parse(JSON.stringify(res)) as { expiresAt?: string }).expiresAt).toBe(epoch);
    }
  });

  it('passes a valid expiry and an unset one through unchanged', async () => {
    const expiresAt = new Date('2027-01-01T00:00:00Z');
    authService.findOne.mockResolvedValueOnce({ ...stored, expiresAt });
    expect((await controller.findOne('k1')).expiresAt).toBe(expiresAt);
    authService.findOne.mockResolvedValueOnce({ ...stored, expiresAt: null });
    expect((await controller.findOne('k1')).expiresAt).toBeUndefined();
  });
});
