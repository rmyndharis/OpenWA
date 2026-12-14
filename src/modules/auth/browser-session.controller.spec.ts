import 'reflect-metadata';
import { EventEmitter } from 'events';
import type { ModuleRef } from '@nestjs/core';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { BrowserSession } from './entities/browser-session.entity';
import { AuthService } from './auth.service';
import { BrowserSessionService } from './browser-session.service';
import { BrowserSessionController } from './browser-session.controller';
import { extractBrowserSessionCookie } from './browser-session.util';
import type { EngineFactory } from '../../engine/engine.factory';
import { EventsGateway } from '../events/events.gateway';
import { AuditService } from '../audit/audit.service';
import { AuditAction, AuditLog } from '../audit/entities/audit-log.entity';
import { ApiKeyUsageTracker } from './api-key-usage-tracker.service';

interface MockResponse extends EventEmitter {
  setHeader: jest.Mock;
}

function createEmitterResponse(): MockResponse {
  const emitter = new EventEmitter() as MockResponse;
  emitter.setHeader = jest.fn();
  return emitter;
}

describe('BrowserSessionController replacement session ordering', () => {
  const loginRequest = (cookie?: string) =>
    ({
      method: 'POST',
      path: '/api/auth/session',
      secure: true,
      socket: { remoteAddress: '198.51.100.7' },
      headers: {
        'x-api-key': 'ow_raw_secret',
        'user-agent': 'Mozilla/5.0 (test browser)',
        ...(cookie ? { cookie: `openwa_session=${cookie}` } : {}),
      },
    }) as unknown as Request;

  const logoutRequest = (cookie?: string) =>
    ({
      method: 'DELETE',
      path: '/api/auth/session',
      secure: true,
      socket: { remoteAddress: '203.0.113.9' },
      headers: {
        host: 'wa.example.com',
        origin: 'https://wa.example.com',
        'sec-fetch-site': 'same-origin',
        'x-requested-with': 'OpenWA-Dashboard',
        'user-agent': 'Mozilla/5.0 (test browser)',
        ...(cookie ? { cookie: `openwa_session=${cookie}` } : {}),
      },
    }) as unknown as Request;

  it('creates the replacement session and sets Set-Cookie before revoking the prior cookie, and defers WS eviction until response finish', async () => {
    const order: string[] = [];
    const createSession = jest.fn(() => {
      order.push('createSession');
      return Promise.resolve({
        token: 'replacement-token',
        session: { id: 'bs-new' },
        ttlMs: 3600_000,
      });
    });
    const revokeByToken = jest.fn((token: string, opts?: { evictSockets?: boolean }) => {
      order.push(`revokeByToken:${token}:evict=${String(opts?.evictSockets)}`);
      return Promise.resolve({ id: 'bs-prior', apiKeyId: 'k-prior' });
    });
    const evictSessionSockets = jest.fn((id: string, reason: string) => {
      order.push(`evictSessionSockets:${id}:${reason}`);
    });
    const logInfo = jest.fn((action: AuditAction) => {
      order.push(`audit:${action}`);
      return Promise.resolve(null);
    });
    const controller = new BrowserSessionController(
      { createSession, revokeByToken, evictSessionSockets } as unknown as BrowserSessionService,
      { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory,
      { get: () => [] } as unknown as ConfigService,
      { logInfo } as unknown as AuditService,
      { findAuthorizationStates: jest.fn(() => Promise.resolve([])) } as unknown as AuthService,
    );

    const res = createEmitterResponse();
    res.setHeader.mockImplementation((name: string) => {
      order.push(`setHeader:${name}`);
    });

    const body = await controller.createSession(
      { id: 'k-admin', role: ApiKeyRole.ADMIN } as ApiKey,
      loginRequest('prior-cookie-token'),
      res as unknown as Response,
    );

    expect(body).toMatchObject({ valid: true, apiKeyId: 'k-admin' });
    // Before HTTP response finishes flushing, replacement session and Set-Cookie exist, prior DB row is revoked,
    // and WebSocket eviction has NOT fired yet.
    expect(order).toEqual([
      'createSession',
      `audit:${AuditAction.BROWSER_SESSION_CREATED}`,
      'setHeader:Set-Cookie',
      'setHeader:Cache-Control',
      'revokeByToken:prior-cookie-token:evict=false',
      `audit:${AuditAction.BROWSER_SESSION_ENDED}`,
    ]);
    expect(evictSessionSockets).not.toHaveBeenCalled();

    // Flushing the response triggers prior-session socket eviction exactly once (even when close follows finish).
    res.emit('finish');
    res.emit('close');
    expect(evictSessionSockets).toHaveBeenCalledTimes(1);
    expect(evictSessionSockets).toHaveBeenCalledWith('bs-prior', 'logged_out');
  });

  it('evicts the superseded session sockets once when the response closes before finish', async () => {
    const evictSessionSockets = jest.fn();
    const controller = new BrowserSessionController(
      {
        createSession: jest.fn().mockResolvedValue({
          token: 'replacement-token',
          session: { id: 'bs-new' },
          ttlMs: 3600_000,
        }),
        revokeByToken: jest.fn().mockResolvedValue({ id: 'bs-prior', apiKeyId: 'k-prior' }),
        evictSessionSockets,
      } as unknown as BrowserSessionService,
      { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory,
      { get: () => [] } as unknown as ConfigService,
      { logInfo: jest.fn().mockResolvedValue(null) } as unknown as AuditService,
      { findAuthorizationStates: jest.fn(() => Promise.resolve([])) } as unknown as AuthService,
    );

    const res = createEmitterResponse();
    await controller.createSession(
      { id: 'k-admin', role: ApiKeyRole.ADMIN } as ApiKey,
      loginRequest('prior-cookie-token'),
      res as unknown as Response,
    );

    expect(evictSessionSockets).not.toHaveBeenCalled();
    res.emit('close');
    res.emit('finish');
    expect(evictSessionSockets).toHaveBeenCalledTimes(1);
    expect(evictSessionSockets).toHaveBeenCalledWith('bs-prior', 'logged_out');
  });

  it('does not revoke the prior cookie or set Set-Cookie when creating the replacement session fails', async () => {
    const revokeByToken = jest.fn();
    const evictSessionSockets = jest.fn();
    const controller = new BrowserSessionController(
      {
        createSession: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
        revokeByToken,
        evictSessionSockets,
      } as unknown as BrowserSessionService,
      { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory,
      { get: () => [] } as unknown as ConfigService,
      { logInfo: jest.fn() } as unknown as AuditService,
      { findAuthorizationStates: jest.fn(() => Promise.resolve([])) } as unknown as AuthService,
    );

    const res = createEmitterResponse();
    await expect(
      controller.createSession(
        { id: 'k-admin', role: ApiKeyRole.ADMIN } as ApiKey,
        loginRequest('prior-cookie-token'),
        res as unknown as Response,
      ),
    ).rejects.toThrow('SQLITE_BUSY');

    expect(res.setHeader).not.toHaveBeenCalled();
    expect(revokeByToken).not.toHaveBeenCalled();
    expect(evictSessionSockets).not.toHaveBeenCalled();
  });

  it('keeps the replacement login successful if revoking the superseded session fails after Set-Cookie is set', async () => {
    const controller = new BrowserSessionController(
      {
        createSession: jest.fn().mockResolvedValue({
          token: 'replacement-token',
          session: { id: 'bs-new' },
          ttlMs: 3600_000,
        }),
        revokeByToken: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
        evictSessionSockets: jest.fn(),
      } as unknown as BrowserSessionService,
      { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory,
      { get: () => [] } as unknown as ConfigService,
      { logInfo: jest.fn().mockResolvedValue(null) } as unknown as AuditService,
      { findAuthorizationStates: jest.fn(() => Promise.resolve([])) } as unknown as AuthService,
    );
    const warn = jest
      .spyOn((controller as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);

    const res = createEmitterResponse();
    const result = await controller.createSession(
      { id: 'k-admin', role: ApiKeyRole.ADMIN } as ApiKey,
      loginRequest('prior-cookie-token'),
      res as unknown as Response,
    );

    expect(result).toMatchObject({ valid: true, apiKeyId: 'k-admin' });
    expect(res.setHeader).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining('openwa_session=replacement-token;'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('superseded browser session'),
      expect.objectContaining({ error: 'SQLITE_BUSY' }),
    );
  });

  it('evicts prior session sockets immediately if the response closes while revokeAndAudit is awaiting', async () => {
    const evictSessionSockets = jest.fn();
    let releaseRevoke!: (value: { id: string; apiKeyId: string }) => void;
    const revokeByToken = jest.fn(
      () =>
        new Promise<{ id: string; apiKeyId: string }>(resolve => {
          releaseRevoke = resolve;
        }),
    );
    const controller = new BrowserSessionController(
      {
        createSession: jest.fn().mockResolvedValue({
          token: 'replacement-token',
          session: { id: 'bs-new' },
          ttlMs: 3600_000,
        }),
        revokeByToken,
        evictSessionSockets,
      } as unknown as BrowserSessionService,
      { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory,
      { get: () => [] } as unknown as ConfigService,
      { logInfo: jest.fn().mockResolvedValue(null) } as unknown as AuditService,
      { findAuthorizationStates: jest.fn(() => Promise.resolve([])) } as unknown as AuthService,
    );

    const res = Object.assign(createEmitterResponse(), { destroyed: false, writableFinished: false });
    const pending = controller.createSession(
      { id: 'k-admin', role: ApiKeyRole.ADMIN } as ApiKey,
      loginRequest('prior-cookie-token'),
      res as unknown as Response,
    );

    // Wait until revokeByToken is in flight, then abort the response before it resolves.
    await new Promise(resolve => setImmediate(resolve));
    res.destroyed = true;
    res.emit('close');
    releaseRevoke({ id: 'bs-old', apiKeyId: 'k-admin' });
    await pending;

    expect(evictSessionSockets).toHaveBeenCalledTimes(1);
    expect(evictSessionSockets).toHaveBeenCalledWith('bs-old', 'logged_out');
    expect(res.listenerCount('finish')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  describe('SQLite integration with EventsGateway eviction', () => {
    let ds: DataSource;
    let service: BrowserSessionService;
    let controller: BrowserSessionController;
    let evictBrowserSession: jest.Mock;
    let admin: ApiKey;

    beforeEach(async () => {
      ds = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [ApiKey, BrowserSession, AuditLog],
        synchronize: true,
      });
      await ds.initialize();

      evictBrowserSession = jest.fn();
      const moduleRef = {
        get: jest.fn((token: unknown) => {
          if (token === EventsGateway) return { evictBrowserSession, evictApiKey: jest.fn() };
          return undefined;
        }),
      } as unknown as ModuleRef;
      const keys = ds.getRepository(ApiKey);
      const authService = new AuthService(keys, new ApiKeyUsageTracker(keys), moduleRef);
      service = new BrowserSessionService(ds.getRepository(BrowserSession), authService, moduleRef);
      controller = new BrowserSessionController(
        service,
        { getCurrentEngine: () => 'baileys' } as unknown as EngineFactory,
        { get: () => [] } as unknown as ConfigService,
        new AuditService(ds.getRepository(AuditLog)),
        authService,
      );
      admin = (await authService.createApiKey({ name: 'Admin Key', role: ApiKeyRole.ADMIN })).apiKey;
    });

    afterEach(async () => {
      service.onModuleDestroy();
      if (ds?.isInitialized) await ds.destroy();
    });

    it('defers EventsGateway.evictBrowserSession until finish on replacement login, but evicts immediately on DELETE logout', async () => {
      const firstRes = createEmitterResponse();
      await controller.createSession(admin, loginRequest(), firstRes as unknown as Response);
      const firstCookie = extractBrowserSessionCookie(
        (firstRes.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;
      const [firstSession] = await ds.getRepository(BrowserSession).find();

      const secondRes = createEmitterResponse();
      await controller.createSession(admin, loginRequest(firstCookie), secondRes as unknown as Response);
      const secondCookie = extractBrowserSessionCookie(
        (secondRes.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      // Replacement cookie validates immediately, prior cookie is already revoked in DB, and WS eviction waits for finish.
      await expect(service.validateSessionToken(secondCookie, '198.51.100.7')).resolves.toMatchObject({
        apiKey: { id: admin.id },
      });
      await expect(service.validateSessionToken(firstCookie, '198.51.100.7')).rejects.toThrow('revoked');
      expect(evictBrowserSession).not.toHaveBeenCalled();

      secondRes.emit('finish');
      expect(evictBrowserSession).toHaveBeenCalledTimes(1);
      expect(evictBrowserSession).toHaveBeenCalledWith(firstSession.id, 'logged_out');

      // Explicit DELETE /auth/session evicts sockets immediately without waiting for response finish.
      evictBrowserSession.mockClear();
      const logoutRes = createEmitterResponse();
      await controller.deleteSession(logoutRequest(secondCookie), logoutRes as unknown as Response);
      expect(evictBrowserSession).toHaveBeenCalledTimes(1);
    });

    it('replaces the oldest session at the per-key cap without premature WS eviction, dropped audit rows, or evicting unrelated live sessions', async () => {
      Object.defineProperty(service, 'maxSessionsPerKey', { value: 2 });

      const res1 = createEmitterResponse();
      await controller.createSession(admin, loginRequest(), res1 as unknown as Response);
      const cookie1 = extractBrowserSessionCookie(
        (res1.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      const res2 = createEmitterResponse();
      await controller.createSession(admin, loginRequest(), res2 as unknown as Response);
      const cookie2 = extractBrowserSessionCookie(
        (res2.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      const [session1] = await ds.getRepository(BrowserSession).find({ order: { createdAt: 'ASC', id: 'ASC' } });
      evictBrowserSession.mockClear();

      // At per-key cap (2), replace the oldest session (cookie1).
      const res3 = createEmitterResponse();
      await controller.createSession(admin, loginRequest(cookie1), res3 as unknown as Response);
      const cookie3 = extractBrowserSessionCookie(
        (res3.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      // Prior session WS eviction must wait for response finish; unrelated live session (cookie2) must remain valid.
      expect(evictBrowserSession).not.toHaveBeenCalled();
      await expect(service.validateSessionToken(cookie2, '198.51.100.7')).resolves.toMatchObject({
        apiKey: { id: admin.id },
      });
      await expect(service.validateSessionToken(cookie3, '198.51.100.7')).resolves.toMatchObject({
        apiKey: { id: admin.id },
      });
      await expect(service.validateSessionToken(cookie1, '198.51.100.7')).rejects.toThrow('revoked');

      // Audit row for ending session1 must be recorded (not lost to premature cap eviction).
      const endedRows = await ds.getRepository(AuditLog).find({ where: { action: AuditAction.BROWSER_SESSION_ENDED } });
      expect(endedRows).toHaveLength(1);
      expect(endedRows[0].metadata).toEqual({ browserSessionId: session1.id });

      // Flushing the replacement response evicts only the superseded session once.
      res3.emit('finish');
      expect(evictBrowserSession).toHaveBeenCalledTimes(1);
      expect(evictBrowserSession).toHaveBeenCalledWith(session1.id, 'logged_out');

      // Active session count stays at the cap (2).
      const activeRows = (await ds.getRepository(BrowserSession).find()).filter(row => row.revokedAt === null);
      expect(activeRows).toHaveLength(2);
    });

    it('replaces a cross-key session at the global cap without evicting an unrelated live session', async () => {
      Object.defineProperty(service, 'maxSessionsGlobal', { value: 2 });
      const keys = ds.getRepository(ApiKey);
      const otherAuth = new AuthService(keys, new ApiKeyUsageTracker(keys), {
        get: () => undefined,
      } as unknown as ModuleRef);
      const operator = (await otherAuth.createApiKey({ name: 'Operator Key', role: ApiKeyRole.OPERATOR })).apiKey;

      const res1 = createEmitterResponse();
      await controller.createSession(admin, loginRequest(), res1 as unknown as Response);
      const adminCookie = extractBrowserSessionCookie(
        (res1.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      const res2 = createEmitterResponse();
      await controller.createSession(operator, loginRequest(), res2 as unknown as Response);
      const opCookie = extractBrowserSessionCookie(
        (res2.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      const [adminSession] = await ds.getRepository(BrowserSession).find({ where: { apiKeyId: admin.id } });
      evictBrowserSession.mockClear();

      // At global cap (2), operator signs in over admin's cookie.
      const res3 = createEmitterResponse();
      await controller.createSession(operator, loginRequest(adminCookie), res3 as unknown as Response);
      const opCookie2 = extractBrowserSessionCookie(
        (res3.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      expect(evictBrowserSession).not.toHaveBeenCalled();
      await expect(service.validateSessionToken(opCookie, '198.51.100.7')).resolves.toBeDefined();
      await expect(service.validateSessionToken(opCookie2, '198.51.100.7')).resolves.toBeDefined();
      await expect(service.validateSessionToken(adminCookie, '198.51.100.7')).rejects.toThrow('revoked');

      const endedRows = await ds.getRepository(AuditLog).find({ where: { action: AuditAction.BROWSER_SESSION_ENDED } });
      expect(endedRows).toHaveLength(1);
      expect(endedRows[0]).toMatchObject({ apiKeyId: admin.id, metadata: { browserSessionId: adminSession.id } });

      res3.emit('finish');
      expect(evictBrowserSession).toHaveBeenCalledTimes(1);
      expect(evictBrowserSession).toHaveBeenCalledWith(adminSession.id, 'logged_out');
    });

    it('still enforces the per-key cap when a login presents an unknown cookie token', async () => {
      Object.defineProperty(service, 'maxSessionsPerKey', { value: 2 });

      const res1 = createEmitterResponse();
      await controller.createSession(admin, loginRequest(), res1 as unknown as Response);
      const cookie1 = extractBrowserSessionCookie(
        (res1.setHeader.mock.calls as string[][]).find(([name]) => name === 'Set-Cookie')?.[1],
      )!;

      const res2 = createEmitterResponse();
      await controller.createSession(admin, loginRequest(), res2 as unknown as Response);

      // Unknown cookie cannot bypass the cap: oldest active session (cookie1) is evicted.
      const res3 = createEmitterResponse();
      await controller.createSession(admin, loginRequest('not-a-real-session-token'), res3 as unknown as Response);

      await expect(service.validateSessionToken(cookie1, '198.51.100.7')).rejects.toThrow('revoked');
      const activeRows = (await ds.getRepository(BrowserSession).find()).filter(row => row.revokedAt === null);
      expect(activeRows).toHaveLength(2);
    });
  });
});
