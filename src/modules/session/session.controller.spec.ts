import type { SessionController } from './session.controller';
import { SessionController as SessionControllerClass } from './session.controller';
import { SessionStatus } from './entities/session.entity';
import type { Session } from './entities/session.entity';
import type { SessionService } from './session.service';
import type { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { ChatScopeService } from '../auth/chat-scope.service';
import type { ChatSummary } from '../../engine/interfaces/whatsapp-engine.interface';
import { ApiKeyRole, type ApiKey } from '../auth/entities/api-key.entity';
import { REQUIRED_ROLE_KEY, UNSCOPED_KEY } from '../auth/decorators/auth.decorators';
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ENGINE_NOT_READY_409, SESSION_NOT_STARTED_400 } from '../../common/openapi/engine-status-responses';

// POST /sessions declared a SessionResponseDto in its Swagger metadata but returned the raw
// TypeORM entity, leaking internal columns (config, proxyUrl, proxyType) and the entity-only
// lastActiveAt name. The response must go through the same SessionResponseDto.fromEntity mapping
// as every sibling endpoint.
describe('SessionController — create() response contract', () => {
  const entity: Session = {
    id: 'sess-uuid-1',
    name: 'test-session',
    status: SessionStatus.CREATED,
    phone: null,
    pushName: null,
    config: { engine: 'whatsapp-web.js', webhook: 'https://internal.example/hook' },
    proxyUrl: 'http://user:pass@proxy.internal:8080',
    proxyType: 'http',
    connectedAt: null,
    lastActiveAt: null,
    nodeId: null,
    claimedAt: null,
    nodeUrl: null,
    leaseExpiresAt: null,
    desiredState: null,
    pairedNodeId: null,
    pairedNodeUrl: null,
    pairedCredential: null,
    pairedCredentialAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };

  let sessionService: { create: jest.Mock; engineLoaded: jest.Mock };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    // transformSession reads live engine state for `engineLoaded`; a freshly created session has no
    // engine yet, which is what the response must say.
    sessionService = {
      create: jest.fn().mockResolvedValue({ ...entity }),
      engineLoaded: jest.fn().mockReturnValue(false),
    };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('strips internal entity fields from the response', async () => {
    const result = await controller.create({ name: 'test-session' });

    expect(result).not.toHaveProperty('config');
    expect(result).not.toHaveProperty('proxyUrl');
    expect(result).not.toHaveProperty('lastActiveAt');
  });

  it('keeps every documented SessionResponseDto field', async () => {
    const result = await controller.create({ name: 'test-session' });

    expect(result).toEqual({
      id: entity.id,
      name: entity.name,
      status: entity.status,
      phone: entity.phone,
      pushName: entity.pushName,
      connectedAt: entity.connectedAt,
      lastActive: entity.lastActiveAt,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
      lastError: null,
      restriction: null,
      engineLoaded: false,
    });
  });

  // engineLoaded is live state, not an entity column, so the only thing that can get it wrong
  // is the wiring. Assert both answers come from the service rather than from the row's status.
  it('reports engineLoaded from the live engine map, not from the row status', async () => {
    sessionService.engineLoaded.mockReturnValue(true);

    const result = await controller.create({ name: 'test-session' });

    expect(result.engineLoaded).toBe(true);
    expect(sessionService.engineLoaded).toHaveBeenCalledWith(expect.objectContaining({ id: entity.id }));
  });

  it('still audits the creation with the session id and name', async () => {
    await controller.create({ name: 'test-session' });

    expect(auditService.logInfo).toHaveBeenCalledWith(
      'session_created',
      expect.objectContaining({ sessionId: entity.id, sessionName: entity.name }),
    );
  });
});

// A session proxy is deployment-level egress: setting or clearing one needs an ADMIN key on every
// route that writes it.
describe('SessionController: session proxy writes are ADMIN only', () => {
  const key = (role: ApiKeyRole) => ({ id: 'k', role }) as ApiKey;
  let sessionService: { create: jest.Mock; engineLoaded: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = {
      create: jest.fn().mockResolvedValue({ id: 'sess-uuid-1', name: 'with-proxy', config: {} }),
      engineLoaded: jest.fn().mockReturnValue(false),
    };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      { logInfo: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('PATCH :sessionId/proxy requires the ADMIN role and an unscoped key', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- reading route metadata, not invoking
    const handler = SessionControllerClass.prototype.updateProxy;
    expect(Reflect.getMetadata(REQUIRED_ROLE_KEY, handler)).toBe(ApiKeyRole.ADMIN);
    expect(Reflect.getMetadata(UNSCOPED_KEY, handler)).toBe(true);
  });

  it.each([
    ['an OPERATOR key', key(ApiKeyRole.OPERATOR)],
    ['no key', undefined],
  ])('POST /sessions with proxyUrl from %s is refused before anything is created', async (_, apiKey) => {
    await expect(
      controller.create({ name: 'with-proxy', proxyUrl: 'http://proxy.internal:8080' }, apiKey),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(sessionService.create).not.toHaveBeenCalled();
  });

  it('POST /sessions with proxyUrl from an ADMIN key, or without one from an OPERATOR key, creates', async () => {
    await controller.create({ name: 'with-proxy', proxyUrl: 'http://proxy.internal:8080' }, key(ApiKeyRole.ADMIN));
    await controller.create({ name: 'no-proxy' }, key(ApiKeyRole.OPERATOR));

    expect(sessionService.create).toHaveBeenCalledTimes(2);
  });

  // PATCH :sessionId/proxy and PATCH :sessionId/config refuse a key blocked from them; creating a session must not
  // set what they guard.
  const blocking = (role: ApiKeyRole, ...deniedPermissions: string[]) =>
    ({ id: 'k', role, deniedPermissions }) as unknown as ApiKey;

  it.each([
    ['proxyUrl', ApiKeyRole.ADMIN, 'sessions:proxy', { proxyUrl: 'http://proxy.internal:8080' }],
    ['proxyType', ApiKeyRole.ADMIN, 'sessions:proxy', { proxyType: 'http' as const }],
    ['config', ApiKeyRole.ADMIN, 'sessions:config', { config: { autoRejectCalls: true } }],
    ['config', ApiKeyRole.OPERATOR, 'sessions:config', { config: { reconnectBaseDelay: 12345 } }],
  ])('POST /sessions with %s from an %s key blocked from %s is refused', async (_, role, capability, fields) => {
    await expect(controller.create({ name: 'blocked', ...fields }, blocking(role, capability))).rejects.toMatchObject({
      status: 403,
      message: `API key is blocked from this capability (${capability})`,
    });
    expect(sessionService.create).not.toHaveBeenCalled();
  });

  it('POST /sessions creates for a key blocked from both without either field, and for one without the blocks', async () => {
    await controller.create({ name: 'plain' }, blocking(ApiKeyRole.ADMIN, 'sessions:proxy', 'sessions:config'));
    await controller.create(
      { name: 'with-both', proxyUrl: 'http://proxy.internal:8080', config: { autoRejectCalls: true } },
      blocking(ApiKeyRole.ADMIN, 'messages:send'),
    );

    expect(sessionService.create).toHaveBeenCalledTimes(2);
  });
});

// POST /sessions/:sessionId/logout audits SESSION_LOGGED_OUT only after the service resolves — an
// incomplete engine-backed attempt (502 SESSION_LOGOUT_INCOMPLETE) must NOT record a success
// audit row, and the service's structured rejection must be forwarded verbatim.
describe('SessionController — logout() audit + error forwarding contract', () => {
  const loggedOutEntity: Session = {
    id: 'sess-uuid-1',
    name: 'test-session',
    status: SessionStatus.DISCONNECTED,
    phone: null,
    pushName: null,
    config: {},
    proxyUrl: null,
    proxyType: null,
    connectedAt: null,
    lastActiveAt: null,
    nodeId: null,
    claimedAt: null,
    nodeUrl: null,
    leaseExpiresAt: null,
    desiredState: null,
    pairedNodeId: null,
    pairedNodeUrl: null,
    pairedCredential: null,
    pairedCredentialAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };

  let sessionService: { logout: jest.Mock; engineLoaded: jest.Mock };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = { logout: jest.fn(), engineLoaded: jest.fn().mockReturnValue(false) };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('on a completed engine-backed unlink: returns a row carrying phone:null and writes exactly one SESSION_LOGGED_OUT audit row', async () => {
    sessionService.logout.mockResolvedValue({ ...loggedOutEntity, phone: null });

    const result = await controller.logout('sess-uuid-1');

    expect(result.phone).toBeNull();
    expect(auditService.logInfo).toHaveBeenCalledTimes(1);
    expect(auditService.logInfo).toHaveBeenCalledWith(
      AuditAction.SESSION_LOGGED_OUT,
      expect.objectContaining({ sessionId: loggedOutEntity.id, sessionName: loggedOutEntity.name }),
    );
  });

  it('on an incomplete engine-backed unlink (502): forwards the service rejection verbatim and does NOT write the SESSION_LOGGED_OUT audit row', async () => {
    // The service throws the structured 502 with the stable code; the controller must NOT swallow it
    // and must NOT record a success audit row for an unlink that never completed.
    const incomplete = new BadGatewayException({
      code: 'SESSION_LOGOUT_INCOMPLETE',
      message: 'Session was stopped locally, but the logout operation did not complete.',
    });
    sessionService.logout.mockRejectedValue(incomplete);

    await expect(controller.logout('sess-uuid-1')).rejects.toBe(incomplete);
    expect(auditService.logInfo).not.toHaveBeenCalled();
  });
});

// POST /sessions/:sessionId/start and /stop are thin, but they carry two contracts worth pinning: the
// success audit row is written ONLY after the service resolves (a refused lifecycle change — the
// engine-not-started 400, the foreign-node 409 — must leave no audit trace), and `engineLoaded`
// in the response comes from the live engine map, not from the row's status column.
describe('SessionController — start/stop lifecycle', () => {
  const runningEntity: Session = {
    id: 'sess-uuid-1',
    name: 'test-session',
    status: SessionStatus.READY,
    phone: '628123',
    pushName: null,
    config: {},
    proxyUrl: null,
    proxyType: null,
    connectedAt: new Date('2026-01-01T01:00:00Z'),
    lastActiveAt: null,
    nodeId: null,
    claimedAt: null,
    nodeUrl: null,
    leaseExpiresAt: null,
    desiredState: null,
    pairedNodeId: null,
    pairedNodeUrl: null,
    pairedCredential: null,
    pairedCredentialAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T01:00:00Z'),
  };

  let sessionService: { start: jest.Mock; stop: jest.Mock; forceKill: jest.Mock; engineLoaded: jest.Mock };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = {
      start: jest.fn(),
      stop: jest.fn(),
      forceKill: jest.fn(),
      engineLoaded: jest.fn().mockReturnValue(false),
    };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('start returns the session with engineLoaded read from the live engine map', async () => {
    sessionService.start.mockResolvedValue({ ...runningEntity });
    sessionService.engineLoaded.mockReturnValue(true);

    const result = await controller.start('sess-uuid-1');

    expect(result.status).toBe(SessionStatus.READY);
    expect(result.engineLoaded).toBe(true);
    expect(sessionService.engineLoaded).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-uuid-1' }));
  });

  it('start is an explicit start, which clears an operator stop', async () => {
    sessionService.start.mockResolvedValue({ ...runningEntity });

    await controller.start('sess-uuid-1');

    expect(sessionService.start).toHaveBeenCalledWith('sess-uuid-1', { explicit: true });
  });

  it('start audits SESSION_STARTED once the service has resolved', async () => {
    sessionService.start.mockResolvedValue({ ...runningEntity });

    await controller.start('sess-uuid-1');

    expect(auditService.logInfo).toHaveBeenCalledTimes(1);
    expect(auditService.logInfo).toHaveBeenCalledWith(
      AuditAction.SESSION_STARTED,
      expect.objectContaining({ sessionId: runningEntity.id, sessionName: runningEntity.name }),
    );
  });

  it('start forwards the service’s 400 verbatim and writes no audit row when the engine cannot start', async () => {
    const notStarted = new BadRequestException('Session is not started');
    sessionService.start.mockRejectedValue(notStarted);

    await expect(controller.start('sess-uuid-1')).rejects.toBe(notStarted);
    expect(auditService.logInfo).not.toHaveBeenCalled();
  });

  it('stop returns the stopped session (engineLoaded:false) and audits SESSION_STOPPED', async () => {
    sessionService.stop.mockResolvedValue({ ...runningEntity, status: SessionStatus.DISCONNECTED });

    const result = await controller.stop('sess-uuid-1');

    expect(result.status).toBe(SessionStatus.DISCONNECTED);
    expect(result.engineLoaded).toBe(false);
    expect(auditService.logInfo).toHaveBeenCalledWith(
      AuditAction.SESSION_STOPPED,
      expect.objectContaining({ sessionId: runningEntity.id, sessionName: runningEntity.name }),
    );
  });

  it('stop forwards a refusal verbatim and writes no audit row', async () => {
    const refused = new ConflictException('Another node holds this session');
    sessionService.stop.mockRejectedValue(refused);

    await expect(controller.stop('sess-uuid-1')).rejects.toBe(refused);
    expect(auditService.logInfo).not.toHaveBeenCalled();
  });

  it('forceKill audits SESSION_FORCE_KILLED after the teardown resolves', async () => {
    sessionService.forceKill.mockResolvedValue({ ...runningEntity, status: SessionStatus.DISCONNECTED });

    const result = await controller.forceKill('sess-uuid-1');

    expect(result.engineLoaded).toBe(false);
    expect(auditService.logInfo).toHaveBeenCalledWith(
      AuditAction.SESSION_FORCE_KILLED,
      expect.objectContaining({ sessionId: runningEntity.id, sessionName: runningEntity.name }),
    );
  });

  it('forceKill forwards the not-started 400 verbatim and writes no audit row', async () => {
    const notStarted = new BadRequestException('Session is not started');
    sessionService.forceKill.mockRejectedValue(notStarted);

    await expect(controller.forceKill('sess-uuid-1')).rejects.toBe(notStarted);
    expect(auditService.logInfo).not.toHaveBeenCalled();
  });
});

// Chat mute carries a nullable argument, which is the part worth pinning: `null` is the unmute
// instruction, so a controller that coalesced it away (`?? undefined`, `|| 0`) would silently turn
// every unmute into a mute-until-the-epoch. Both directions are asserted.
describe('SessionController — muteChat', () => {
  let sessionService: { muteChat: jest.Mock };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = { muteChat: jest.fn().mockResolvedValue(undefined) };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('forwards the expiry second to the service', async () => {
    const result = await controller.muteChat('sess-uuid-1', { chatId: '628123@c.us', muteUntil: 1_800_000_000 });

    expect(sessionService.muteChat).toHaveBeenCalledWith('sess-uuid-1', '628123@c.us', 1_800_000_000);
    expect(result).toEqual({ success: true });
  });

  it('forwards a null expiry as null — that is the unmute instruction, not a missing value', async () => {
    await controller.muteChat('sess-uuid-1', { chatId: '628123@c.us', muteUntil: null });

    expect(sessionService.muteChat).toHaveBeenCalledWith('sess-uuid-1', '628123@c.us', null);
  });
});

// A session with no engine answers 400 "Session is not started"; a started one that is not ready answers the 409
// these routes also list. A 400 described as "not ready" sends a client waiting for a session nobody started.
describe('SessionController chat routes document the 400 of a session that is not started', () => {
  const declared = (handler: keyof SessionController): Record<string, { description?: string }> =>
    (Reflect.getMetadata(
      'swagger/apiResponse',
      Object.getOwnPropertyDescriptor(SessionControllerClass.prototype, handler)?.value as object,
    ) ?? {}) as Record<string, { description?: string }>;

  it.each([
    'getGroups',
    'getChats',
    'markChatRead',
    'markChatUnread',
    'clearChatMessages',
    'archiveChat',
    'muteChat',
    'pinChat',
    'deleteChat',
  ] as const)('%s', handler => {
    expect(declared(handler)['400']?.description).toContain(SESSION_NOT_STARTED_400);
    expect(declared(handler)['409']?.description).toBe(ENGINE_NOT_READY_409);
  });
});

describe('SessionController findAll name filter', () => {
  const apiKey = { allowedSessions: ['sess-uuid-1'] } as unknown as ApiKey;
  let sessionService: { findAll: jest.Mock; engineLoaded: jest.Mock; leaseClockNow: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = {
      findAll: jest.fn().mockResolvedValue([]),
      engineLoaded: jest.fn().mockReturnValue(false),
      leaseClockNow: jest.fn().mockResolvedValue(undefined),
    };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      { logInfo: jest.fn() } as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('forwards the name alongside the key allowlist and the window', async () => {
    await expect(controller.findAll(apiKey, '10', '5', 'my-bot')).resolves.toEqual([]);

    expect(sessionService.findAll).toHaveBeenCalledWith(['sess-uuid-1'], { limit: 10, offset: 5, name: 'my-bot' });
  });

  it('leaves the query unfiltered when name is absent', async () => {
    await controller.findAll(apiKey);

    expect(sessionService.findAll).toHaveBeenCalledWith(['sess-uuid-1'], {
      limit: undefined,
      offset: undefined,
      name: undefined,
    });
  });

  // A repeated key arrives as an array and an empty value as ''. Dropping either would return every
  // session to a caller that asked for one, so both are refused before the service is reached.
  it.each([[['a', 'b']], ['']])('rejects name=%p with 400', async name => {
    await expect(controller.findAll(apiKey, undefined, undefined, name)).rejects.toBeInstanceOf(BadRequestException);
    expect(sessionService.findAll).not.toHaveBeenCalled();
  });

  it('passes DB-fetched leaseClockNow into engineLoaded for findAll and findOne', async () => {
    const dbNow = new Date('2026-11-22T12:00:00.000Z');
    const row: Session = {
      id: 'sess-uuid-1',
      name: 'peer-bot',
      status: SessionStatus.READY,
      phone: '628111',
      pushName: 'Peer Bot',
      config: {},
      proxyUrl: null,
      proxyType: null,
      connectedAt: null,
      lastActiveAt: null,
      nodeId: 'peer-node',
      claimedAt: null,
      nodeUrl: 'http://peer:2785',
      leaseExpiresAt: new Date(dbNow.getTime() + 60_000),
      desiredState: null,
      pairedNodeId: null,
      pairedNodeUrl: null,
      pairedCredential: null,
      pairedCredentialAt: null,
      createdAt: dbNow,
      updatedAt: dbNow,
    };
    const svc = {
      findAll: jest.fn().mockResolvedValue([row]),
      findOne: jest.fn().mockResolvedValue(row),
      leaseClockNow: jest.fn().mockResolvedValue(dbNow),
      engineLoaded: jest.fn().mockReturnValue(true),
    };
    const ctrl = new SessionControllerClass(
      svc as unknown as SessionService,
      { logInfo: jest.fn() } as unknown as AuditService,
      new ChatScopeService(),
    );

    const list = await ctrl.findAll(apiKey);
    expect(list[0].engineLoaded).toBe(true);
    expect(svc.leaseClockNow).toHaveBeenCalledTimes(1);
    expect(svc.engineLoaded).toHaveBeenCalledWith(row, dbNow);

    const one = await ctrl.findOne('sess-uuid-1');
    expect(one.engineLoaded).toBe(true);
    expect(svc.leaseClockNow).toHaveBeenCalledTimes(2);
    expect(svc.engineLoaded).toHaveBeenLastCalledWith(row, dbNow);
  });
});

// GET /sessions/stats/overview names no :sessionId, so the guard has nothing to scope it against and the
// key's allowlist handed to the service is the whole fence: without it a key confined to one session reads
// the gateway-wide totals and status distribution.
describe('SessionController getStats scope', () => {
  const stats = {
    total: 1,
    active: 0,
    ready: 1,
    disconnected: 0,
    byStatus: { ready: 1 },
    memoryUsage: { heapUsed: 1, heapTotal: 2, rss: 3 },
  };
  let sessionService: { getStats: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = { getStats: jest.fn().mockResolvedValue(stats) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      { logInfo: jest.fn() } as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it("hands the key's allowedSessions to the service and omits memoryUsage for scoped or non-admin callers", async () => {
    const apiKey = {
      role: ApiKeyRole.ADMIN,
      allowedSessions: ['sess-uuid-1', 'sess-uuid-2'],
    } as unknown as ApiKey;

    await expect(controller.getStats(apiKey)).resolves.toBe(stats);

    expect(sessionService.getStats).toHaveBeenCalledTimes(1);
    expect(sessionService.getStats).toHaveBeenCalledWith(['sess-uuid-1', 'sess-uuid-2'], {
      includeMemoryUsage: false,
    });
  });

  it('includes memoryUsage only for an unscoped ADMIN key', async () => {
    await controller.getStats({ role: ApiKeyRole.ADMIN, allowedSessions: null } as unknown as ApiKey);
    await controller.getStats({ role: ApiKeyRole.ADMIN, allowedSessions: [] } as unknown as ApiKey);
    await controller.getStats({ role: ApiKeyRole.OPERATOR, allowedSessions: null } as unknown as ApiKey);
    await controller.getStats({ role: ApiKeyRole.VIEWER, allowedSessions: null } as unknown as ApiKey);
    await controller.getStats(undefined);

    expect(sessionService.getStats.mock.calls).toEqual([
      [null, { includeMemoryUsage: true }],
      [[], { includeMemoryUsage: true }],
      [null, { includeMemoryUsage: false }],
      [null, { includeMemoryUsage: false }],
      [undefined, { includeMemoryUsage: false }],
    ]);
  });
});

// The pin route forwards a boolean the engine can refuse. The value worth pinning is that the
// engine's `false` reaches the caller: WhatsApp caps pinned chats at three, and a controller that
// hard-coded `{ success: true }` would report a refused pin as done.
describe('SessionController — pinChat', () => {
  let sessionService: { pinChat: jest.Mock };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = { pinChat: jest.fn().mockResolvedValue(true) };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('forwards the chat id and the pin flag', async () => {
    const result = await controller.pinChat('sess-uuid-1', { chatId: '628123@c.us', pin: true });

    expect(sessionService.pinChat).toHaveBeenCalledWith('sess-uuid-1', '628123@c.us', true);
    expect(result).toEqual({ success: true });
  });

  it('surfaces a refused pin as success:false rather than reporting it done', async () => {
    sessionService.pinChat.mockResolvedValue(false);

    await expect(controller.pinChat('sess-uuid-1', { chatId: '628123@c.us', pin: true })).resolves.toEqual({
      success: false,
    });
  });

  it('forwards an unpin as pin:false', async () => {
    await controller.pinChat('sess-uuid-1', { chatId: '628123@c.us', pin: false });

    expect(sessionService.pinChat).toHaveBeenCalledWith('sess-uuid-1', '628123@c.us', false);
  });
});

// The chat-action routes are one line each, so what they can get wrong is the mapping: which request field
// reaches which service argument, and whether the engine's own answer reaches the caller. API spec says
// `success: false` is a real outcome on Baileys, and a route that hard-coded success would report a chat it
// could not archive as archived.
describe('SessionController: chat actions map the request to the service', () => {
  const ID = 'sess-uuid-1';
  const CHAT = '628123@c.us';
  type Mocks = Record<
    | 'sendSeen'
    | 'markUnread'
    | 'clearChatMessages'
    | 'archiveChat'
    | 'deleteChat'
    | 'subscribeToPresence'
    | 'setOnlinePresence'
    | 'sendChatState'
    | 'requestPairingCode',
    jest.Mock
  >;
  let sessionService: Mocks;
  let controller: SessionController;

  beforeEach(() => {
    sessionService = {
      sendSeen: jest.fn().mockResolvedValue(true),
      markUnread: jest.fn().mockResolvedValue(true),
      clearChatMessages: jest.fn().mockResolvedValue(true),
      archiveChat: jest.fn().mockResolvedValue(true),
      deleteChat: jest.fn().mockResolvedValue(true),
      subscribeToPresence: jest.fn().mockResolvedValue(undefined),
      setOnlinePresence: jest.fn().mockResolvedValue(undefined),
      sendChatState: jest.fn().mockResolvedValue(undefined),
      requestPairingCode: jest.fn(),
    };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      { logInfo: jest.fn() } as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  // The service answers true, then false, so a route that hard-codes either one fails.
  it.each<[string, keyof Mocks, (c: SessionController) => Promise<{ success: boolean }>, unknown[]]>([
    [
      'markChatRead',
      'sendSeen',
      c => c.markChatRead(ID, { chatId: CHAT, messageIds: ['A1', 'B2'] }),
      [ID, CHAT, ['A1', 'B2']],
    ],
    ['markChatUnread', 'markUnread', c => c.markChatUnread(ID, { chatId: CHAT }), [ID, CHAT]],
    ['clearChatMessages', 'clearChatMessages', c => c.clearChatMessages(ID, CHAT), [ID, CHAT]],
    ['archiveChat', 'archiveChat', c => c.archiveChat(ID, { chatId: CHAT, archive: false }), [ID, CHAT, false]],
    ['deleteChat', 'deleteChat', c => c.deleteChat(ID, { chatId: CHAT }), [ID, CHAT]],
  ])('%s forwards its request and reports the engine outcome, declined included', async (_route, method, run, args) => {
    await expect(run(controller)).resolves.toEqual({ success: true });
    expect(sessionService[method]).toHaveBeenCalledWith(...args);

    sessionService[method].mockResolvedValue(false);
    await expect(run(controller)).resolves.toEqual({ success: false });
  });

  it('archiveChat forwards archive:true as well', async () => {
    await controller.archiveChat(ID, { chatId: CHAT, archive: true });

    expect(sessionService.archiveChat).toHaveBeenCalledWith(ID, CHAT, true);
  });

  it('markChatRead leaves the message ids undefined when none are sent, which means the newest message', async () => {
    await controller.markChatRead(ID, { chatId: CHAT });

    expect(sessionService.sendSeen).toHaveBeenCalledWith(ID, CHAT, undefined);
  });

  it('subscribeToPresence forwards the chat id and answers success', async () => {
    await expect(controller.subscribeToPresence(ID, { chatId: CHAT })).resolves.toEqual({ success: true });

    expect(sessionService.subscribeToPresence).toHaveBeenCalledWith(ID, CHAT);
  });

  it.each([true, false])('setOnlinePresence forwards available:%s', async available => {
    await expect(controller.setOnlinePresence(ID, { available })).resolves.toEqual({ success: true });

    expect(sessionService.setOnlinePresence).toHaveBeenCalledWith(ID, available);
  });

  it.each(['typing', 'recording', 'paused'] as const)('sendChatState forwards the %s state', async state => {
    await expect(controller.sendChatState(ID, { chatId: CHAT, state })).resolves.toEqual({ success: true });

    expect(sessionService.sendChatState).toHaveBeenCalledWith(ID, CHAT, state);
  });

  it('requestPairingCode asks for a code for the number in the request and returns the answer', async () => {
    const answer = { pairingCode: 'ABCD1234', status: SessionStatus.QR_READY };
    sessionService.requestPairingCode.mockResolvedValue(answer);

    await expect(controller.requestPairingCode(ID, { phoneNumber: '628123456789' })).resolves.toBe(answer);

    expect(sessionService.requestPairingCode).toHaveBeenCalledWith(ID, '628123456789');
  });
});

// Delete, QR and config write their record only after the service resolves, and the content is what makes
// the record usable: the name has to be read before the row is gone, the QR record names the session, and a
// config patch is only meaningful next to the state it merged into.
describe('SessionController: delete, QR and config routes write their record', () => {
  const ID = 'sess-uuid-1';
  let sessionService: {
    findOneForDelete: jest.Mock;
    delete: jest.Mock;
    getQRCode: jest.Mock;
    claimQrAudit: jest.Mock;
    updateConfig: jest.Mock;
  };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = {
      findOneForDelete: jest.fn().mockResolvedValue({ id: ID, name: 'my-bot' }),
      delete: jest.fn().mockResolvedValue(undefined),
      getQRCode: jest.fn(),
      claimQrAudit: jest.fn().mockReturnValue(true),
      updateConfig: jest.fn(),
    };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('delete records SESSION_DELETED with the name it read before the row went', async () => {
    await controller.delete(ID);

    expect(sessionService.delete).toHaveBeenCalledWith(ID);
    expect(auditService.logInfo).toHaveBeenCalledTimes(1);
    expect(auditService.logInfo).toHaveBeenCalledWith(AuditAction.SESSION_DELETED, {
      sessionId: ID,
      sessionName: 'my-bot',
    });
    expect(sessionService.findOneForDelete.mock.invocationCallOrder[0]).toBeLessThan(
      sessionService.delete.mock.invocationCallOrder[0],
    );
  });

  it('delete forwards a refusal verbatim and records nothing', async () => {
    const refused = new ConflictException('Another node holds this session');
    sessionService.delete.mockRejectedValue(refused);

    await expect(controller.delete(ID)).rejects.toBe(refused);
    expect(auditService.logInfo).not.toHaveBeenCalled();
  });

  it('getQRCode returns the code and records SESSION_QR_GENERATED for the session', async () => {
    const qr = { qrCode: 'data:image/png;base64,AAAA', status: SessionStatus.QR_READY };
    sessionService.getQRCode.mockResolvedValue(qr);

    await expect(controller.getQRCode(ID)).resolves.toBe(qr);

    expect(auditService.logInfo).toHaveBeenCalledTimes(1);
    expect(auditService.logInfo).toHaveBeenCalledWith(AuditAction.SESSION_QR_GENERATED, { sessionId: ID });
    expect(sessionService.claimQrAudit).toHaveBeenCalledWith(ID, qr.qrCode, expect.any(String));
  });

  it('getQRCode returns a code already recorded without recording it again', async () => {
    const qr = { qrCode: 'data:image/png;base64,AAAA', status: SessionStatus.QR_READY };
    sessionService.getQRCode.mockResolvedValue(qr);
    sessionService.claimQrAudit.mockReturnValue(false);

    await expect(controller.getQRCode(ID)).resolves.toBe(qr);

    expect(auditService.logInfo).not.toHaveBeenCalled();
  });

  it('getQRCode forwards the not-ready 400 verbatim and records nothing', async () => {
    const notReady = new BadRequestException('QR code not ready');
    sessionService.getQRCode.mockRejectedValue(notReady);

    await expect(controller.getQRCode(ID)).rejects.toBe(notReady);
    expect(auditService.logInfo).not.toHaveBeenCalled();
  });

  it('updateConfig records the resulting config rather than the request', async () => {
    const resulting = { autoRejectCalls: true, maxReconnectAttempts: 5, reconnectBaseDelay: 2000, linkPreview: null };
    sessionService.updateConfig.mockResolvedValue(resulting);

    await expect(controller.updateConfig(ID, { autoRejectCalls: true })).resolves.toBe(resulting);

    expect(sessionService.updateConfig).toHaveBeenCalledWith(ID, { autoRejectCalls: true });
    expect(auditService.logInfo).toHaveBeenCalledTimes(1);
    expect(auditService.logInfo).toHaveBeenCalledWith(AuditAction.SESSION_CONFIG_UPDATED, {
      sessionId: ID,
      metadata: resulting,
    });
  });
});

describe('SessionController — proxy() response contract', () => {
  const proxyProjection = {
    enabled: true,
    proxyType: 'http' as const,
    proxyHost: 'proxy.internal:8080',
    hasCredentials: true,
  };

  let sessionService: { getProxy: jest.Mock; updateProxy: jest.Mock };
  let auditService: { logInfo: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = {
      getProxy: jest.fn().mockResolvedValue(proxyProjection),
      updateProxy: jest.fn().mockResolvedValue(proxyProjection),
    };
    auditService = { logInfo: jest.fn().mockResolvedValue(undefined) };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      auditService as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('getProxy restricts reads to unscoped ADMIN keys matching updateProxy', () => {
    const handler = Object.getOwnPropertyDescriptor(SessionControllerClass.prototype, 'getProxy')!.value as object;
    expect(Reflect.getMetadata(REQUIRED_ROLE_KEY, handler)).toBe(ApiKeyRole.ADMIN);
    expect(Reflect.getMetadata(UNSCOPED_KEY, handler)).toBe(true);
  });

  it('getProxy returns the masked projection without proxyUrl', async () => {
    const result = await controller.getProxy('sess-uuid-1');

    expect(result).toEqual(proxyProjection);
    expect(result).not.toHaveProperty('proxyUrl');
  });

  it('updateProxy audits the masked state, not the request body', async () => {
    await controller.updateProxy('sess-uuid-1', {
      proxyUrl: 'http://user:secret@proxy.internal:8080',
    });

    expect(auditService.logInfo).toHaveBeenCalledWith(
      AuditAction.SESSION_CONFIG_UPDATED,
      expect.objectContaining({
        sessionId: 'sess-uuid-1',
        metadata: {
          proxyEnabled: true,
          proxyType: 'http',
          proxyHost: 'proxy.internal:8080',
        },
      }),
    );
  });
});

// GET /sessions/:sessionId/chats is the one list route a chat-restricted key may use, and it must
// FILTER BEFORE paginating: filtering the page instead hands back a short or empty window while an
// allowed chat sits just past it.
describe('SessionController — GET .../chats filters before paginating', () => {
  const chat = (id: string, timestamp: number): ChatSummary => ({
    id,
    name: id,
    isGroup: id.endsWith('@g.us'),
    kind: id.endsWith('@g.us') ? 'group' : 'individual',
    unreadCount: 0,
    timestamp,
    archived: false,
    pinned: false,
    muted: false,
  });

  let sessionService: { listChats: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = { listChats: jest.fn() };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      { logInfo: jest.fn() } as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('filters the full list before the window (a page-first filter would return nothing here)', async () => {
    // The disallowed chat is NEWEST, so a page of 1 taken before filtering would be all-disallowed.
    sessionService.listChats.mockResolvedValue([chat('999@g.us', 3), chat('123@g.us', 2), chat('123@g.us', 1)]);
    const apiKey = { allowedChats: ['123@g.us'] } as ApiKey;

    const out = await controller.getChats('sess-uuid-1', apiKey, '1', '0');

    expect(out.map(c => c.id)).toEqual(['123@g.us']);
  });

  it('passes the whole list through for an unrestricted key', async () => {
    sessionService.listChats.mockResolvedValue([chat('123@g.us', 3), chat('999@g.us', 2)]);
    const out = await controller.getChats('sess-uuid-1', { allowedChats: null } as ApiKey, undefined, undefined);
    expect(out).toHaveLength(2);
  });
});

// GET /sessions/:sessionId/groups follows the same rule: a restricted key sees only its groups, and
// the window is taken after the filter.
describe('SessionController: GET .../groups filters before paginating', () => {
  const group = (id: string) => ({ id, name: id, linkedParentJID: '777@g.us' });
  let sessionService: { listGroups: jest.Mock };
  let controller: SessionController;

  beforeEach(() => {
    sessionService = { listGroups: jest.fn() };
    controller = new SessionControllerClass(
      sessionService as unknown as SessionService,
      { logInfo: jest.fn() } as unknown as AuditService,
      new ChatScopeService(),
    );
  });

  it('filters the full list before the window, keeping the allowed group as returned', async () => {
    sessionService.listGroups.mockResolvedValue([group('999@g.us'), group('123@g.us'), group('456@g.us')]);
    const apiKey = { allowedChats: ['123@g.us', '456@g.us'] } as ApiKey;

    const out = await controller.getGroups('sess-uuid-1', apiKey, '1', '0');

    expect(out).toEqual([group('123@g.us')]);
  });

  it('pages the whole list for an unrestricted key', async () => {
    sessionService.listGroups.mockResolvedValue([group('1@g.us'), group('2@g.us'), group('3@g.us')]);
    const out = await controller.getGroups('sess-uuid-1', { allowedChats: null } as ApiKey, '2', '1');
    expect(out.map(g => g.id)).toEqual(['2@g.us', '3@g.us']);
  });

  it('caps an unbounded group list at the default limit (1000)', async () => {
    sessionService.listGroups.mockResolvedValue(Array.from({ length: 1500 }, (_, i) => group(`${i}@g.us`)));
    const out = await controller.getGroups('sess-uuid-1', { allowedChats: null } as ApiKey);
    expect(out).toHaveLength(1000);
  });
});

// The engine-init deadline and the whatsapp-web.js auth timeout both answer a start with 504, the
// most common start failure; clients generated from the OpenAPI contract need it declared.
describe('SessionController.start() OpenAPI responses', () => {
  it('declares the 504 an engine start timeout returns', () => {
    const responses = Reflect.getMetadata(
      'swagger/apiResponse',
      Object.getOwnPropertyDescriptor(SessionControllerClass.prototype, 'start')!.value as object,
    ) as Record<string, unknown>;
    expect(Object.keys(responses)).toContain('504');
  });
});

describe('SessionController OpenAPI error responses', () => {
  it.each([
    ['create', '400'],
    ['findAll', '400'],
    ['forceKill', '502'],
  ])('%s declares %s', (method, status) => {
    const responses = Reflect.getMetadata(
      'swagger/apiResponse',
      Object.getOwnPropertyDescriptor(SessionControllerClass.prototype, method)!.value as object,
    ) as Record<string, unknown>;
    expect(Object.keys(responses)).toContain(status);
  });
});

describe('SessionController: the group list takes the offset of its walk', () => {
  it('reads the groups with the offset, so the later pages of a walk share one engine read', async () => {
    const listGroups = jest.fn().mockResolvedValue([]);
    const controller = new SessionControllerClass(
      { listGroups } as unknown as SessionService,
      {} as AuditService,
      new ChatScopeService(),
    );

    await controller.getGroups('s1', undefined, '10', '1000');

    expect(listGroups).toHaveBeenCalledWith('s1', 1000);
  });
});

// getPresence answers a normal 200 with a JSON null body when nothing was reported, so the published
// schema must admit null or a generated client rejects that answer.
describe('SessionController.getPresence() OpenAPI response', () => {
  it('declares the 200 body nullable', () => {
    const responses = Reflect.getMetadata(
      'swagger/apiResponse',
      Object.getOwnPropertyDescriptor(SessionControllerClass.prototype, 'getPresence')!.value as object,
    ) as Record<string, { schema?: { nullable?: boolean } }>;
    expect(responses['200'].schema?.nullable).toBe(true);
  });
});

describe('SessionController.findAll() name filter validation', () => {
  it('rejects empty, repeated, non-string, or NUL name values with 400', async () => {
    const findAll = jest.fn().mockResolvedValue([]);
    const controller = new SessionControllerClass(
      { findAll } as unknown as SessionService,
      {} as AuditService,
      new ChatScopeService(),
    );

    for (const bad of ['', ['a', 'b'], { nested: 'a' }, 'bad\0name']) {
      await expect(controller.findAll(undefined, undefined, undefined, bad as unknown as string)).rejects.toThrow(
        BadRequestException,
      );
    }
    expect(findAll).not.toHaveBeenCalled();
  });
});
