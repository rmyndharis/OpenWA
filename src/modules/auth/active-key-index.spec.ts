import { createHash, createHmac } from 'crypto';
import { Repository } from 'typeorm';
import { AUTH_INDEX_INVALIDATION_CHANNEL, ActiveKeyIndex } from './active-key-index';
import type { CacheService } from '../../common/cache/cache.service';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import type { BrowserSession } from './entities/browser-session.entity';

const sha = (key: string) => createHash('sha256').update(key).digest('hex');

type Row = Pick<ApiKey, 'keyHash' | 'allowedIps' | 'expiresAt'> &
  Partial<Pick<ApiKey, 'id' | 'role' | 'allowedSessions' | 'allowedChats' | 'deniedPermissions'>>;

const indexOver = (rows: Row[] | (() => Promise<Row[]>)) => {
  const find = jest.fn(typeof rows === 'function' ? rows : () => Promise.resolve(rows));
  const index = new ActiveKeyIndex({ find } as unknown as Repository<ApiKey>);
  return { index, find };
};

const row = (key: string, extra: Partial<Row> = {}): Row => ({
  keyHash: sha(key),
  allowedIps: null,
  expiresAt: null,
  ...extra,
});

describe('ActiveKeyIndex', () => {
  // It runs for a request nothing has authenticated or throttled yet, so callers cannot make it read in a loop.
  it('refresh() forces at most one reload a second', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { index, find } = indexOver([row('k1')]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    (index as unknown as { destroyed: boolean }).destroyed = false;
    find.mockClear();
    try {
      await index.refresh();
      now.mockReturnValue(1_000_999);
      await index.refresh();
      expect(find).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_001_000);
      await index.refresh();
      expect(find).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  // The import guard waits on this: the view it then reads has every key written before it asked.
  it('refresh() resolves with a view that holds a key written while an earlier load was running', async () => {
    const rows: Row[] = [row('k1')];
    let release!: () => void;
    let loads = 0;
    const { index } = indexOver(async () => {
      const snapshot = [...rows];
      if (loads++ === 1) await new Promise<void>(resolve => (release = resolve));
      return snapshot;
    });
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    (index as unknown as { destroyed: boolean }).destroyed = false;
    index.refreshSoon();
    rows.push(row('k2'));
    const refreshed = index.refresh();
    release();
    await refreshed;

    expect(index.recognise({ 'x-api-key': 'k2' }, '192.0.2.1')).toBe(sha('k2'));
  });

  const pepper = process.env.API_KEY_PEPPER;
  afterEach(() => {
    if (pepper === undefined) delete process.env.API_KEY_PEPPER;
    else process.env.API_KEY_PEPPER = pepper;
    jest.useRealTimers();
  });

  it('recognises an active key from X-API-Key or a Bearer token, trimmed', async () => {
    const { index, find } = indexOver([row('k1')]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();

    expect(find).toHaveBeenCalledWith(expect.objectContaining({ where: { isActive: true } }));
    expect(index.recognise({ 'x-api-key': ' k1 ' }, '192.0.2.1')).toBe(sha('k1'));
    expect(index.recognise({ authorization: 'Bearer k1' }, '192.0.2.1')).toBe(sha('k1'));
    expect(index.recognise({ 'x-api-key': 'nope' }, '192.0.2.1')).toBeUndefined();
    expect(index.recognise({}, '192.0.2.1')).toBeUndefined();
  });

  it('names as an unrestricted admin only an admin key that no session or chat restriction limits', async () => {
    const { index } = indexOver([
      row('admin', { role: ApiKeyRole.ADMIN }),
      row('operator', { role: ApiKeyRole.OPERATOR }),
      row('viewer', { role: ApiKeyRole.VIEWER }),
      row('one-session', { role: ApiKeyRole.ADMIN, allowedSessions: ['s1'] }),
      row('one-chat', { role: ApiKeyRole.ADMIN, allowedChats: ['628@c.us'] }),
      row('empty-lists', { role: ApiKeyRole.ADMIN, allowedSessions: [], allowedChats: [] }),
    ]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    const asked = (key: string) => index.isUnrestrictedAdmin({ 'x-api-key': key }, '192.0.2.1');

    expect(['admin', 'empty-lists'].map(asked)).toEqual([true, true]);
    expect(['operator', 'viewer', 'one-session', 'one-chat', 'nope'].map(asked)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    // Still a recognised key for the body budget, whatever its role.
    expect(index.recognise({ 'x-api-key': 'viewer' }, '192.0.2.1')).toBe(sha('viewer'));
  });

  // The restore route refuses a key with any blocked capability, a name this release does not know included.
  it('does not name an admin key with a blocked capability, which the restore route refuses', async () => {
    const { index, find } = indexOver([
      row('blocks-one', { role: ApiKeyRole.ADMIN, deniedPermissions: ['messages:send'] as never }),
      row('blocks-unknown', { role: ApiKeyRole.ADMIN, deniedPermissions: ['future:cap'] as never }),
      // simple-array reads a stored '' back as [], which blocks nothing.
      row('blocks-nothing', { role: ApiKeyRole.ADMIN, deniedPermissions: [] }),
    ]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    const asked = (key: string) => index.isUnrestrictedAdmin({ 'x-api-key': key }, '192.0.2.1');

    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ deniedPermissions: true }) as never }),
    );
    expect(['blocks-one', 'blocks-unknown', 'blocks-nothing'].map(asked)).toEqual([false, false, true]);
  });

  it('reads X-API-Key before the Bearer token, as the guard does', async () => {
    const { index } = indexOver([row('k1')]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    expect(index.recognise({ 'x-api-key': 'nope', authorization: 'Bearer k1' }, '192.0.2.1')).toBeUndefined();
  });

  it('hashes with the pepper when one is set', async () => {
    process.env.API_KEY_PEPPER = 'pepper';
    const peppered = createHmac('sha256', 'pepper').update('k1').digest('hex');
    const { index } = indexOver([{ keyHash: peppered, allowedIps: null, expiresAt: null }]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    expect(index.recognise({ 'x-api-key': 'k1' }, '192.0.2.1')).toBe(peppered);
  });

  it('ignores an expired key and one used from outside its allowed addresses', async () => {
    const { index } = indexOver([
      row('old', { expiresAt: new Date(Date.now() - 1000) }),
      row('fenced', { allowedIps: ['10.0.0.0/8'] }),
    ]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    expect(index.recognise({ 'x-api-key': 'old' }, '192.0.2.1')).toBeUndefined();
    expect(index.recognise({ 'x-api-key': 'fenced' }, '192.0.2.1')).toBeUndefined();
    expect(index.recognise({ 'x-api-key': 'fenced' }, '10.1.2.3')).toBe(sha('fenced'));
  });

  it('treats a stored expiry that reads back as an invalid date as expired, as validateApiKey does', async () => {
    const { index } = indexOver([row('garbled', { expiresAt: new Date('2020-W01-1') })]);
    await index.onApplicationBootstrap();
    index.onModuleDestroy();
    expect(index.recognise({ 'x-api-key': 'garbled' }, '192.0.2.1')).toBeUndefined();
  });

  it('keeps the previous view when a refresh fails', async () => {
    let fail = false;
    const { index } = indexOver(() => (fail ? Promise.reject(new Error('db down')) : Promise.resolve([row('k1')])));
    await index.onApplicationBootstrap();
    fail = true;
    index.refreshSoon();
    await (index as unknown as { loading: Promise<void> }).loading;
    index.onModuleDestroy();
    expect(index.recognise({ 'x-api-key': 'k1' }, '192.0.2.1')).toBe(sha('k1'));
  });

  it('recovers and populates the index when an initial bootstrap read fails transiently', async () => {
    let attempts = 0;
    const { index } = indexOver(() => {
      attempts++;
      if (attempts === 1) return Promise.reject(new Error('transient bootstrap db connection error'));
      return Promise.resolve([row('k-bootstrap')]);
    });

    // Initial bootstrap load fails transiently; index stays empty without throwing
    await index.onApplicationBootstrap();
    expect(index.recognise({ 'x-api-key': 'k-bootstrap' }, '192.0.2.1')).toBeUndefined();

    // Extra refresh (e.g. from seedApiKey bootstrap resilience) attempts reload
    index.refreshSoon();
    await (index as unknown as { loading: Promise<void> }).loading;
    index.onModuleDestroy();

    // Now populated successfully
    expect(index.recognise({ 'x-api-key': 'k-bootstrap' }, '192.0.2.1')).toBe(sha('k-bootstrap'));
  });

  it('runs one more load when asked to refresh during a load, and none after destroy', async () => {
    let rows = [row('k1')];
    const { index, find } = indexOver(() => Promise.resolve(rows));
    await index.onApplicationBootstrap();
    expect(find).toHaveBeenCalledTimes(1);

    rows = [row('k2')];
    index.refreshSoon();
    index.refreshSoon();
    index.refreshSoon();
    await (index as unknown as { loading: Promise<void> }).loading;
    expect(find).toHaveBeenCalledTimes(3);
    expect(index.recognise({ 'x-api-key': 'k2' }, '192.0.2.1')).toBe(sha('k2'));
    expect(index.recognise({ 'x-api-key': 'k1' }, '192.0.2.1')).toBeUndefined();

    index.onModuleDestroy();
    index.refreshSoon();
    expect(find).toHaveBeenCalledTimes(3);
  });

  it('never drops a refresh requested as the running load finishes', async () => {
    // A write's continuation can run in any microtask around the end of the running load; each
    // depth must still get the load after the one in flight.
    for (let depth = 0; depth < 8; depth++) {
      let calls = 0;
      const { index, find } = indexOver(() => {
        calls++;
        if (calls === 2) {
          let hop: Promise<void> = Promise.resolve();
          for (let i = 0; i < depth; i++) hop = hop.then(() => undefined);
          void hop.then(() => index.refreshSoon());
        }
        return Promise.resolve([row('k1')]);
      });
      await index.onApplicationBootstrap();
      index.refreshSoon();
      await new Promise(resolve => setImmediate(resolve));
      index.onModuleDestroy();
      expect({ depth, loads: find.mock.calls.length }).toEqual({ depth, loads: 3 });
    }
  });

  it('refreshes on an interval until destroyed', async () => {
    jest.useFakeTimers();
    const { index, find } = indexOver([row('k1')]);
    await index.onApplicationBootstrap();
    expect(find).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(30_000);
    expect(find).toHaveBeenCalledTimes(2);

    index.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('recognises active browser session cookies for pre-body-parser keyed classification except on header-only paths', async () => {
    const keyRow = { id: 'key-1', ...row('k1', { allowedIps: ['10.0.0.1'] }) };
    const sessionToken = 'browser-session-tok-1';
    const sessionRepo = {
      find: jest.fn().mockResolvedValue([
        {
          tokenHash: sha(sessionToken),
          apiKeyId: 'key-1',
          expiresAt: new Date(Date.now() + 60_000),
          revokedAt: null,
        },
      ]),
    };
    const keyRepo = { find: jest.fn().mockResolvedValue([keyRow]) };
    const IndexCtor = ActiveKeyIndex as unknown as new (...args: unknown[]) => ActiveKeyIndex;
    const index = new IndexCtor(keyRepo, sessionRepo);
    await index.onApplicationBootstrap();
    try {
      expect(index.recognise({ cookie: `openwa_session=${sessionToken}` }, '10.0.0.1', '/api/infra/import-data')).toBe(
        sha('k1'),
      );
      expect(
        index.recognise({ cookie: `openwa_session=${sessionToken}` }, '10.0.0.99', '/api/infra/import-data'),
      ).toBeUndefined();
      expect(index.recognise({ cookie: `openwa_session=${sessionToken}` }, '10.0.0.1', '/mcp')).toBeUndefined();
      expect(index.recognise({ cookie: `openwa_session=${sessionToken}` }, '10.0.0.1', '/api/metrics')).toBeUndefined();
      expect(
        index.recognise({ cookie: `openwa_session=${sessionToken}` }, '10.0.0.1', '/api/admin/queues'),
      ).toBeUndefined();
      // Header precedence: invalid or whitespace-only X-API-Key does not fall back to a valid cookie.
      expect(
        index.recognise(
          { 'x-api-key': 'wrong', cookie: `openwa_session=${sessionToken}` },
          '10.0.0.1',
          '/api/sessions',
        ),
      ).toBeUndefined();
      expect(
        index.recognise({ 'x-api-key': '   ', cookie: `openwa_session=${sessionToken}` }, '10.0.0.1', '/api/sessions'),
      ).toBeUndefined();
      // ActiveKeyIndex.load() filters out expired rows at query time (expiresAt > now).
      const findCalls = sessionRepo.find.mock.calls as Array<Array<{ where?: { expiresAt?: unknown } }>>;
      expect(findCalls[0]?.[0]?.where?.expiresAt).toBeDefined();
    } finally {
      index.onModuleDestroy();
    }
  });

  it('subscribes and awaits awaitSubscribed() before the initial DB SELECT on shared Postgres + Redis', async () => {
    const order: string[] = [];
    const keyRepo = {
      manager: { connection: { options: { type: 'postgres' } } },
      find: jest.fn().mockImplementation(() => {
        order.push('db.find');
        return Promise.resolve([row('k1', { id: 'key-1' })]);
      }),
    };
    const sessionRepo = {
      find: jest.fn().mockResolvedValue([]),
    };
    const unsubscribe = jest.fn();
    let resolveAwaitSubscribed!: (ok: boolean) => void;
    const cacheService = {
      isEnabled: jest.fn().mockReturnValue(true),
      subscribe: jest.fn().mockImplementation((channel: string) => {
        order.push(`subscribe:${channel}`);
        return unsubscribe;
      }),
      awaitSubscribed: jest.fn().mockImplementation((channel: string) => {
        order.push(`awaitSubscribed:start:${channel}`);
        return new Promise<boolean>(resolve => {
          resolveAwaitSubscribed = ok => {
            order.push(`awaitSubscribed:done:${channel}`);
            resolve(ok);
          };
        });
      }),
      publish: jest.fn().mockResolvedValue(true),
    };

    const index = new ActiveKeyIndex(
      keyRepo as unknown as Repository<ApiKey>,
      sessionRepo as unknown as Repository<BrowserSession>,
      cacheService as unknown as CacheService,
    );

    const boot = index.onApplicationBootstrap();
    await Promise.resolve();
    // Initial SELECT must NOT start before awaitSubscribed resolves
    expect(keyRepo.find).not.toHaveBeenCalled();

    resolveAwaitSubscribed(true);
    await boot;
    index.onModuleDestroy();

    expect(order).toEqual([
      `subscribe:${AUTH_INDEX_INVALIDATION_CHANNEL}`,
      `awaitSubscribed:start:${AUTH_INDEX_INVALIDATION_CHANNEL}`,
      `awaitSubscribed:done:${AUTH_INDEX_INVALIDATION_CHANNEL}`,
      'db.find',
    ]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('immediately evicts multiple session token hashes via evictTokenHashes locally and on remote invalidations', async () => {
    const keyRow = { id: 'key-1', ...row('k1') };
    const tokA = 'cap-evicted-a';
    const tokB = 'cap-evicted-b';
    const tokKeep = 'cap-kept-c';
    const hashA = sha(tokA);
    const hashB = sha(tokB);
    const hashKeep = sha(tokKeep);

    let sessionRows = [
      { tokenHash: hashA, apiKeyId: 'key-1', expiresAt: new Date(Date.now() + 60_000), revokedAt: null },
      { tokenHash: hashB, apiKeyId: 'key-1', expiresAt: new Date(Date.now() + 60_000), revokedAt: null },
      { tokenHash: hashKeep, apiKeyId: 'key-1', expiresAt: new Date(Date.now() + 60_000), revokedAt: null },
    ];
    let releaseReload: (() => void) | undefined;
    const keyRepo = {
      manager: { connection: { options: { type: 'postgres' } } },
      find: jest.fn().mockImplementation(async () => {
        if (releaseReload) {
          await new Promise<void>(resolve => {
            const done = releaseReload;
            releaseReload = undefined;
            setTimeout(() => {
              done?.();
              resolve();
            }, 0);
          });
        }
        return [keyRow];
      }),
    };
    const sessionRepo = {
      find: jest.fn().mockImplementation(() => Promise.resolve(sessionRows)),
    };

    let subscriberCb: ((message: string) => void) | undefined;
    const cacheService = {
      isEnabled: jest.fn().mockReturnValue(true),
      subscribe: jest.fn().mockImplementation((_channel: string, cb: (msg: string) => void) => {
        subscriberCb = cb;
        return jest.fn();
      }),
      awaitSubscribed: jest.fn().mockResolvedValue(true),
      publish: jest.fn().mockResolvedValue(true),
    };

    const index = new ActiveKeyIndex(
      keyRepo as unknown as Repository<ApiKey>,
      sessionRepo as unknown as Repository<BrowserSession>,
      cacheService as unknown as CacheService,
    );
    await index.onApplicationBootstrap();
    try {
      expect(index.recognise({ cookie: `openwa_session=${tokA}` }, '10.0.0.1', '/api/sessions')).toBe(sha('k1'));
      expect(index.recognise({ cookie: `openwa_session=${tokB}` }, '10.0.0.1', '/api/sessions')).toBe(sha('k1'));
      expect(index.recognise({ cookie: `openwa_session=${tokKeep}` }, '10.0.0.1', '/api/sessions')).toBe(sha('k1'));

      // Block reload completion so we prove immediate eviction happened before the DB reload finishes
      let holdReload!: () => void;
      keyRepo.find.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            holdReload = () => resolve([keyRow]);
          }),
      );
      sessionRows = [sessionRows[2]];

      // Remote peer broadcasts evictTokenHashes for tokA and tokB
      subscriberCb?.(
        JSON.stringify({
          origin: 'peer-replica',
          reason: 'browser_session',
          evictTokenHashes: [hashA, hashB],
        }),
      );

      // Evicted synchronously before the background DB reload completes; kept session remains recognised
      expect(index.recognise({ cookie: `openwa_session=${tokA}` }, '10.0.0.1', '/api/sessions')).toBeUndefined();
      expect(index.recognise({ cookie: `openwa_session=${tokB}` }, '10.0.0.1', '/api/sessions')).toBeUndefined();
      expect(index.recognise({ cookie: `openwa_session=${tokKeep}` }, '10.0.0.1', '/api/sessions')).toBe(sha('k1'));
      expect(cacheService.publish).not.toHaveBeenCalled();

      holdReload();
      await (index as unknown as { loading?: Promise<void> }).loading;

      // Local invalidate() also immediately evicts and publishes evictTokenHashes
      index.invalidate({ reason: 'browser_session', evictTokenHashes: [hashKeep] });
      expect(index.recognise({ cookie: `openwa_session=${tokKeep}` }, '10.0.0.1', '/api/sessions')).toBeUndefined();
      expect(cacheService.publish).toHaveBeenCalledWith(
        AUTH_INDEX_INVALIDATION_CHANNEL,
        expect.stringContaining(`"evictTokenHashes":["${hashKeep}"]`),
      );
    } finally {
      index.onModuleDestroy();
    }
  });

  it('does not let an in-flight load() resurrect a key evicted by invalidate() while the DB read was pending', async () => {
    const adminRow = row('k-admin', { id: 'key-admin', role: ApiKeyRole.ADMIN });
    const otherRow = row('k-other', { id: 'key-other', role: ApiKeyRole.VIEWER });
    let dbRows: Row[] = [adminRow, otherRow];
    let releaseStaleLoad!: (rows: Row[]) => void;
    let loadCalls = 0;

    const { index, find } = indexOver(() => {
      loadCalls++;
      if (loadCalls === 2) {
        const staleSnapshot = [...dbRows];
        return new Promise<Row[]>(resolve => {
          releaseStaleLoad = () => resolve(staleSnapshot);
        });
      }
      return Promise.resolve([...dbRows]);
    });

    await index.onApplicationBootstrap();
    try {
      expect(index.isUnrestrictedAdmin({ 'x-api-key': 'k-admin' }, '192.0.2.1')).toBe(true);

      // Start background load #2 which reads stale pre-revocation state.
      index.refreshSoon();
      await Promise.resolve();

      // Revoke k-admin in DB and call invalidate() while load #2 is still awaiting DB.
      dbRows = [otherRow];
      index.invalidate({ reason: 'api_key', evictApiKeyId: 'key-admin' });
      expect(index.recognise({ 'x-api-key': 'k-admin' }, '192.0.2.1')).toBeUndefined();

      // Stale load #2 resolves with k-admin still present: it must NOT resurrect k-admin, and must trigger load #3.
      releaseStaleLoad([adminRow, otherRow]);
      await (index as unknown as { loading?: Promise<void> }).loading;

      expect(find).toHaveBeenCalledTimes(3);
      expect(index.recognise({ 'x-api-key': 'k-admin' }, '192.0.2.1')).toBeUndefined();
      expect(index.isUnrestrictedAdmin({ 'x-api-key': 'k-admin' }, '192.0.2.1')).toBe(false);
      expect(index.recognise({ 'x-api-key': 'k-other' }, '192.0.2.1')).toBe(sha('k-other'));
    } finally {
      index.onModuleDestroy();
    }
  });

  it('does not let an in-flight browserSessionRepository read resurrect a session evicted via remote invalidation', async () => {
    const keyRow = { id: 'key-1', ...row('k1') };
    const tokRevoked = 'sess-revoked';
    const tokAlive = 'sess-alive';
    const hashRevoked = sha(tokRevoked);
    const hashAlive = sha(tokAlive);

    let liveSessions = [
      { tokenHash: hashRevoked, apiKeyId: 'key-1', expiresAt: new Date(Date.now() + 60_000), revokedAt: null },
      { tokenHash: hashAlive, apiKeyId: 'key-1', expiresAt: new Date(Date.now() + 60_000), revokedAt: null },
    ];
    let releaseStaleSessions!: () => void;
    let sessionFindCalls = 0;

    const keyRepo = {
      manager: { connection: { options: { type: 'postgres' } } },
      find: jest.fn(() => Promise.resolve([keyRow])),
    };
    const sessionRepo = {
      find: jest.fn(() => {
        sessionFindCalls++;
        if (sessionFindCalls === 2) {
          const stale = [...liveSessions];
          return new Promise(resolve => {
            releaseStaleSessions = () => resolve(stale);
          });
        }
        return Promise.resolve([...liveSessions]);
      }),
    };

    let subscriberCb: ((message: string) => void) | undefined;
    const cacheService = {
      isEnabled: jest.fn().mockReturnValue(true),
      subscribe: jest.fn((_channel: string, cb: (msg: string) => void) => {
        subscriberCb = cb;
        return jest.fn();
      }),
      awaitSubscribed: jest.fn().mockResolvedValue(true),
      publish: jest.fn().mockResolvedValue(true),
    };

    const index = new ActiveKeyIndex(
      keyRepo as unknown as Repository<ApiKey>,
      sessionRepo as unknown as Repository<BrowserSession>,
      cacheService as unknown as CacheService,
    );
    await index.onApplicationBootstrap();
    try {
      // Trigger reload #2 and wait until it is paused inside browserSessionRepository.find().
      index.refreshSoon();
      await Promise.resolve();
      await Promise.resolve();
      expect(sessionFindCalls).toBe(2);

      // Peer replica revokes tokRevoked and broadcasts invalidation while sessionRepo.find() is in flight.
      liveSessions = [liveSessions[1]];
      subscriberCb?.(
        JSON.stringify({
          origin: 'peer-replica',
          reason: 'browser_session',
          evictTokenHash: hashRevoked,
        }),
      );
      expect(index.recognise({ cookie: `openwa_session=${tokRevoked}` }, '10.0.0.1', '/api/sessions')).toBeUndefined();

      // Release stale session query; tokRevoked must stay evicted while follow-up load #3 refreshes cleanly.
      releaseStaleSessions();
      await (index as unknown as { loading?: Promise<void> }).loading;

      expect(sessionFindCalls).toBe(3);
      expect(index.recognise({ cookie: `openwa_session=${tokRevoked}` }, '10.0.0.1', '/api/sessions')).toBeUndefined();
      expect(index.recognise({ cookie: `openwa_session=${tokAlive}` }, '10.0.0.1', '/api/sessions')).toBe(sha('k1'));
    } finally {
      index.onModuleDestroy();
    }
  });
});
