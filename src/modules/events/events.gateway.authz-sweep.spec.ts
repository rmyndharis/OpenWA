import 'reflect-metadata';
import { DataSource, Repository } from 'typeorm';
import type { ModuleRef } from '@nestjs/core';
import type { ConfigService } from '@nestjs/config';
import type { Socket } from 'socket.io';
import { ApiKey, ApiKeyRole } from '../auth/entities/api-key.entity';
import { AuthService } from '../auth/auth.service';
import { ApiKeyUsageTracker } from '../auth/api-key-usage-tracker.service';
import { AuditService } from '../audit/audit.service';
import { EventsGateway } from './events.gateway';
import type { WSErrorResponse, WSSubscribedResponse } from './dto/ws-messages.dto';

/**
 * The gateway's periodic re-validation of the keys behind its live sockets, against a REAL
 * better-sqlite3 api_keys table and the real AuthService/ApiKeyUsageTracker.
 *
 * A stub cannot carry this: the sweep's whole risk is a fingerprint that moves for a column the
 * authentication hot path rewrites on its own (lastUsedAt, usageCount, updatedAt), which would
 * disconnect every live client once a minute. Only a real table, written by the real tracker,
 * proves it does not. The changes that never reach this process, a key deleted, revoked, expired or
 * narrowed by a direct write to this node's main database, are expressed the same way: straight to
 * the table.
 */
describe('EventsGateway API-key authorization sweep', () => {
  const CLIENT_IP = '203.0.113.5';

  let ds: DataSource;
  let repo: Repository<ApiKey>;
  let service: AuthService;
  let gateway: EventsGateway;

  interface MockSocket {
    id: string;
    handshake: {
      headers: Record<string, string>;
      query: Record<string, string>;
      auth: { apiKey?: string };
      address: string;
    };
    data: Record<string, unknown>;
    emit: jest.Mock;
    disconnect: jest.Mock;
    join: jest.Mock;
    leave: jest.Mock;
    rooms: Set<string>;
    disconnected: boolean;
  }

  const makeSocket = (apiKey: string, id = 'sock-1'): MockSocket => {
    const sock: MockSocket = {
      id,
      handshake: { headers: {}, query: {}, auth: { apiKey }, address: CLIENT_IP },
      data: {},
      emit: jest.fn(),
      // Socket.IO flips `disconnected` synchronously on disconnect(); the gateway reads it.
      disconnect: jest.fn(() => {
        sock.disconnected = true;
      }),
      join: jest.fn(),
      leave: jest.fn(),
      rooms: new Set<string>(),
      disconnected: false,
    };
    return sock;
  };

  const asSocket = (s: MockSocket): Socket => s as unknown as Socket;

  const connect = async (rawKey: string, id = 'sock-1'): Promise<MockSocket> => {
    const sock = makeSocket(rawKey, id);
    await gateway.handleConnection(asSocket(sock));
    expect(sock.disconnect).not.toHaveBeenCalled();
    return sock;
  };

  const subscribe = async (sock: MockSocket, sessionId: string, events: string[], requestId = 'r1') =>
    (await gateway.handleMessage(asSocket(sock), {
      type: 'subscribe',
      sessionId,
      events,
      requestId,
    })) as WSSubscribedResponse | WSErrorResponse;

  const sweep = (now?: number): Promise<void> =>
    (gateway as unknown as { sweepApiKeyAuthorization: (now?: number) => Promise<void> }).sweepApiKeyAuthorization(now);

  const evictionMessage = (sock: MockSocket): string | undefined =>
    sock.emit.mock.calls.map(([, frame]) => frame as WSErrorResponse).find(frame => frame?.code === 'UNAUTHORIZED')
      ?.message;

  beforeAll(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [ApiKey], synchronize: true });
    await ds.initialize();
    repo = ds.getRepository(ApiKey);
  });

  afterAll(async () => {
    await ds.destroy();
  });

  beforeEach(async () => {
    await repo.clear();
    const moduleRef = { get: () => gateway } as unknown as ModuleRef;
    service = new AuthService(repo, new ApiKeyUsageTracker(repo), moduleRef);
    gateway = new EventsGateway(
      service,
      { logWarn: jest.fn().mockResolvedValue(null) } as unknown as AuditService,
      { get: (_key: string, fallback?: unknown) => fallback } as unknown as ConfigService,
    );
  });

  it('evicts nobody when only the usage statistics moved', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'usage probe', role: ApiKeyRole.VIEWER });
    const sock = await connect(rawKey);

    // What the authentication hot path writes on its own, for every key in use.
    await repo.update({ id: apiKey.id }, { lastUsedAt: new Date(Date.now() + 5_000), usageCount: 99 });
    await service.validateApiKey(rawKey, CLIENT_IP);

    await sweep();

    expect(sock.disconnect).not.toHaveBeenCalled();
  });

  it('evicts nobody for a rename or a reordered allowlist', async () => {
    const { apiKey, rawKey } = await service.createApiKey({
      name: 'scoped key',
      allowedSessions: ['sess-b', 'sess-a'],
      allowedIps: [CLIENT_IP, '198.51.100.9'],
    });
    const sock = await connect(rawKey);

    await service.update(apiKey.id, {
      name: 'renamed key',
      allowedSessions: ['sess-a', 'sess-b'],
      allowedIps: ['198.51.100.9', CLIENT_IP],
    });

    expect(sock.disconnect).not.toHaveBeenCalled();
    await sweep();
    expect(sock.disconnect).not.toHaveBeenCalled();
  });

  it('evicts with the deleted reason when the row is gone', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'doomed key' });
    const sock = await connect(rawKey);

    await repo.delete({ id: apiKey.id });
    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key has been deleted');
  });

  it('evicts with the revoked reason when the row went inactive elsewhere', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'revoked key' });
    const sock = await connect(rawKey);

    await repo.update({ id: apiKey.id }, { isActive: false });
    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key has been revoked');
  });

  it('evicts with the expired reason once the stored expiry has passed', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'expiring key' });
    const sock = await connect(rawKey);

    // An expiry change also moves the authorization fingerprint; the client must still be told the
    // reason that actually applies.
    await repo.update({ id: apiKey.id }, { expiresAt: new Date(Date.now() - 1_000) });
    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key has expired');
  });

  it('keeps a socket whose key has no expiry or a future one', async () => {
    const open = await connect((await service.createApiKey({ name: 'no expiry' })).rawKey, 'sock-1');
    const future = await service.createApiKey({
      name: 'future expiry',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const later = await connect(future.rawKey, 'sock-2');

    await sweep();

    expect(open.disconnect).not.toHaveBeenCalled();
    expect(later.disconnect).not.toHaveBeenCalled();
  });

  it('evicts a socket when its stored expiry becomes invalid', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'invalid expiry' });
    const sock = await connect(rawKey);

    await repo.query('UPDATE api_keys SET expiresAt = ? WHERE id = ?', ['not-a-date', apiKey.id]);
    const current = await repo.findOneByOrFail({ id: apiKey.id });
    expect(current.expiresAt).toBeInstanceOf(Date);
    expect(Number.isFinite(current.expiresAt!.getTime())).toBe(false);
    await expect(service.validateApiKey(rawKey, CLIENT_IP)).rejects.toThrow('API key has expired');

    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key has expired');
  });

  it('evicts on the snapshot expiry when the api_keys table cannot be read', async () => {
    const { rawKey } = await service.createApiKey({
      name: 'expiring key',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const sock = await connect(rawKey);
    jest.spyOn(service, 'findAuthorizationStates').mockRejectedValue(new Error('database is locked'));

    await sweep(Date.now() + 7_200_000);

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key has expired');
  });

  it('immediately refuses and disconnects a socket that subscribes after an unseen authorization widening', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'scoped key', allowedSessions: ['sess-a'] });
    const sock = await connect(rawKey);

    // Widened by a write this process never saw: subscribe rejects immediately instead of granting
    // rooms under an authorization different from the connect-time snapshot.
    await repo.update({ id: apiKey.id }, { allowedSessions: null });
    const res = (await subscribe(sock, '*', ['*'])) as WSErrorResponse;

    expect(res.type).toBe('error');
    expect(res.code).toBe('UNAUTHORIZED');
    expect(res.message).toBe('API key authorization changed; please reconnect');
    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(sock.join).not.toHaveBeenCalled();
  });

  it('evicts when the key was narrowed by a write this process never saw', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'narrowed key' });
    const sock = await connect(rawKey);

    await repo.update({ id: apiKey.id }, { allowedSessions: ['sess-1'] });
    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key authorization changed; please reconnect');
  });

  it('evicts a socket that connected while its key was being revoked', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'racing key' });
    // The revoke commits (and evicts, finding nothing) after this socket validated and before it is
    // registered: without the sweep its snapshot stays authoritative for the life of the connection.
    const validate = jest.spyOn(service, 'validateApiKey').mockImplementationOnce(async (raw, ip) => {
      const key = await AuthService.prototype.validateApiKey.call(service, raw, ip);
      await repo.update({ id: apiKey.id }, { isActive: false });
      gateway.evictApiKey(apiKey.id, 'revoked');
      return key;
    });
    const sock = await connect(rawKey);
    validate.mockRestore();

    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key has been revoked');
  });

  it('immediately refuses and disconnects on subscribe when the key was narrowed by an unseen write', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'wildcard key' });
    const sock = await connect(rawKey);
    await subscribe(sock, '*', ['*']);

    // Narrowed elsewhere. Re-subscribing within the new scope immediately refuses and evicts the
    // socket so earlier wildcard rooms cannot linger until the periodic sweep.
    await repo.update({ id: apiKey.id }, { allowedSessions: ['sess-1'] });
    const res = (await subscribe(sock, 'sess-1', ['message.received'], 'r2')) as WSErrorResponse;

    expect(res.type).toBe('error');
    expect(res.code).toBe('UNAUTHORIZED');
    expect(res.message).toBe('API key authorization changed; please reconnect');
    expect(sock.disconnect).toHaveBeenCalledWith(true);
  });

  it('joins no room when the socket is evicted while its subscribe is in flight', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'in flight key' });
    const sock = await connect(rawKey);
    jest.spyOn(service, 'validateApiKey').mockImplementationOnce(async (raw, ip) => {
      const key = await AuthService.prototype.validateApiKey.call(service, raw, ip);
      gateway.evictApiKey(apiKey.id, 'revoked'); // an operator revoke landing on the same tick
      return key;
    });

    const res = (await subscribe(sock, 'sess-1', ['message.received'])) as WSErrorResponse;

    expect(res.code).toBe('UNAUTHORIZED');
    expect(sock.join).not.toHaveBeenCalled();
  });

  it('still evicts synchronously on an operator-driven change, before any sweep', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'demoted key' });
    const sock = await connect(rawKey);

    await service.update(apiKey.id, { role: ApiKeyRole.VIEWER });

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key authorization changed; please reconnect');
  });

  it('reads nothing when no socket is connected', async () => {
    const read = jest.spyOn(service, 'findAuthorizationStates');
    await sweep();
    expect(read).not.toHaveBeenCalled();
  });

  it('evicts only the stale socket when another socket under the same key already holds the current authorization', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'shared key' });
    const staleSock = await connect(rawKey, 'sock-stale');

    // Narrow the key directly in DB, then connect a fresh socket carrying the updated snapshot.
    await repo.update({ id: apiKey.id }, { allowedSessions: ['sess-1'] });
    const freshSock = await connect(rawKey, 'sock-fresh');

    await sweep();

    expect(staleSock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(staleSock)).toBe('API key authorization changed; please reconnect');
    expect(freshSock.disconnect).not.toHaveBeenCalled();
  });

  it('disconnects only the socket that subscribed under divergent authorization while keeping a sibling socket connected', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'scoped key', allowedSessions: ['sess-a'] });
    const divergentSock = await connect(rawKey, 'sock-divergent');
    const cleanSock = await connect(rawKey, 'sock-clean');

    await repo.update({ id: apiKey.id }, { allowedSessions: null });
    const res = (await subscribe(divergentSock, '*', ['*'])) as WSErrorResponse;
    expect(res.code).toBe('UNAUTHORIZED');
    expect(divergentSock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(divergentSock)).toBe('API key authorization changed; please reconnect');

    await repo.update({ id: apiKey.id }, { allowedSessions: ['sess-a'] });
    await sweep();

    expect(cleanSock.disconnect).not.toHaveBeenCalled();
  });

  it('evicts idle sockets on silent database authorization changes without any subscribe frame', async () => {
    const { apiKey, rawKey } = await service.createApiKey({ name: 'silent-change key', role: ApiKeyRole.ADMIN });
    const sock = await connect(rawKey, 'sock-idle');

    await repo.update({ id: apiKey.id }, { role: ApiKeyRole.VIEWER });
    await sweep();

    expect(sock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(sock)).toBe('API key authorization changed; please reconnect');
  });

  it('evicts only the socket whose connect-time snapshot expired when the key expiry was extended for a newer socket', async () => {
    const now = Date.now();
    const { apiKey, rawKey } = await service.createApiKey({
      name: 'extended expiry key',
      expiresAt: new Date(now + 60_000).toISOString(),
    });
    const oldSock = await connect(rawKey, 'sock-old-exp');

    await repo.update({ id: apiKey.id }, { expiresAt: new Date(now + 3_600_000) });
    const freshSock = await connect(rawKey, 'sock-new-exp');

    // Even when DB is unreachable, offline snapshot expiry disconnects only oldSock and spares freshSock.
    jest.spyOn(service, 'findAuthorizationStates').mockRejectedValueOnce(new Error('database is locked'));
    await sweep(now + 120_000);

    expect(oldSock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(oldSock)).toBe('API key has expired');
    expect(freshSock.disconnect).not.toHaveBeenCalled();

    // Once DB is reachable again and the live key itself expires, every remaining socket is evicted.
    await repo.update({ id: apiKey.id }, { expiresAt: new Date(now + 100_000) });
    await sweep(now + 120_000);
    expect(freshSock.disconnect).toHaveBeenCalledWith(true);
    expect(evictionMessage(freshSock)).toBe('API key has expired');
  });
});
