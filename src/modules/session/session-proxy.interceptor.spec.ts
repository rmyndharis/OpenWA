import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import { of, lastValueFrom } from 'rxjs';
import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Post,
  ServiceUnavailableException,
  type CallHandler,
  type ExecutionContext,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ThrottlerException, ThrottlerStorageService } from '@nestjs/throttler';
import configuration from '../../config/configuration';
import { Session } from './entities/session.entity';
import { SessionOwnershipService, normalizeNodeUrl } from './session-ownership.service';
import {
  NODE_PROOF_CACHE_TTL_MS,
  SessionProxyInterceptor,
  FORWARDED_HEADER,
  forwardTarget,
} from './session-proxy.interceptor';
import { runWithRequestId } from '../../common/services/request-context';
import {
  FORWARDED_HOP_SIG_HEADER,
  FORWARDED_HOP_TS_HEADER,
  NODE_PROOF_HEADER,
  extractNodeProofChallenge,
  signNodeProof,
  verifyForwardedHop,
} from '../../common/security/inter-node-proxy-auth';
import { ProxyAwareThrottlerGuard } from '../../common/security/proxy-aware-throttler.guard';
import { BODY_WIDTH_MESSAGES, MAX_BODY_ARRAY_LENGTH, MAX_BODY_OBJECT_KEYS } from '../../common/validation/body-width';

/**
 * The forwarding decision IS the security surface: forwarding when the session is local answers a
 * request twice; not forwarding when the owner is live strands the caller with a conflict; ever
 * forwarding a forwarded request is a loop between two nodes that both think the other owns the
 * session. The matrix below pins every arm, and the mechanics tests run against a real HTTP server
 * because header pass-through and body re-serialisation are exactly the parts a stubbed fetch
 * would vacuously approve.
 */
describe('SessionProxyInterceptor', () => {
  // Exercise both UUID ids and the safe string ids accepted by data import.
  const SID = '3f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a3c';

  const row = (over: Partial<Session> = {}): Partial<Session> => ({
    id: SID,
    nodeId: 'peer-node',
    nodeUrl: 'http://127.0.0.1:9',
    leaseExpiresAt: new Date(Date.now() + 60_000),
    ...over,
  });

  type Req = {
    headers: Record<string, string>;
    params: Record<string, string>;
    method: string;
    originalUrl: string;
    body?: unknown;
    rawBody?: Buffer;
    socket?: { remoteAddress?: string };
  };

  const request = (over: Partial<Req> = {}): Req => ({
    headers: { 'x-api-key': 'k-123', 'content-type': 'application/json' },
    params: { sessionId: SID },
    method: 'GET',
    originalUrl: `/api/sessions/${SID}/messages?limit=5`,
    ...over,
  });

  /** A port nothing listens on: connecting to it is refused before any request is sent. */
  const closedPort = async (): Promise<number> => {
    const probe = http.createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    return port;
  };

  const makeResponse = () => {
    const res = {
      status: jest.fn(),
      setHeader: jest.fn(),
      send: jest.fn(),
      end: jest.fn(),
      json: jest.fn(),
    };
    res.status.mockReturnValue(res);
    return res;
  };

  const build = (opts: {
    myUrl?: string;
    row?: Partial<Session> | null;
    sessionScoped?: boolean;
    req?: Req;
    timeoutMs?: number;
    proxySecret?: string;
    mainDbType?: string;
    configService?: ConfigService;
  }) => {
    const req = opts.req ?? request();
    const res = makeResponse();
    const resolvedRow = opts.row === undefined ? row() : opts.row;
    const findLiveOwner = jest
      .fn()
      .mockResolvedValue(
        resolvedRow?.nodeId != null && resolvedRow.leaseExpiresAt != null && resolvedRow.leaseExpiresAt > new Date()
          ? resolvedRow
          : null,
      );
    const findPairedNode = jest.fn().mockResolvedValue(null);
    const configGet = jest.fn().mockImplementation((key: string, def?: unknown) => {
      if (key === 'session.proxyTimeoutMs') return opts.timeoutMs ?? 5000;
      if (key === 'session.proxySecret') return opts.proxySecret ?? '';
      if (key === 'database.type') return opts.mainDbType ?? 'sqlite';
      return def;
    });
    const interceptor = new SessionProxyInterceptor(
      { getAllAndOverride: jest.fn().mockReturnValue(opts.sessionScoped ?? false) } as never,
      {} as never,
      { nodeId: 'me', nodeUrl: opts.myUrl ?? 'http://127.0.0.1:2785', findLiveOwner, findPairedNode } as never,
      opts.configService ?? ({ get: configGet } as never),
    );
    const context = {
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    const handle = jest.fn(() => of('handled-locally'));
    const next: CallHandler = { handle };
    return { interceptor, context, next, handle, res, findLiveOwner, findPairedNode, req };
  };

  const ranLocally = async (result: Awaited<ReturnType<SessionProxyInterceptor['intercept']>>): Promise<boolean> =>
    lastValueFrom(result, { defaultValue: 'EMPTY' }).then(v => v === 'handled-locally');

  describe('the forwarding decision', () => {
    it('is inert without NODE_URL on this node — no lookup, handled locally', async () => {
      const { interceptor, context, next, findLiveOwner } = build({ myUrl: '' });
      expect(await ranLocally(await interceptor.intercept(context, next))).toBe(true);
      expect(findLiveOwner).not.toHaveBeenCalled();
    });

    // The hop marker is client-settable: honoring it blindly would let any authenticated caller
    // force local execution on a non-owner (a stop() here writes DISCONNECTED while the owner's
    // engine stays up). The refusal doubles as the loop guard — a marked request is never
    // forwarded again, it is answered with a retryable conflict instead.
    it.each([SID, 'legacy-session'])(
      'refuses a marked request for session %s that lands on a live non-owner',
      async sessionId => {
        const req = request({
          params: { sessionId },
          headers: { [FORWARDED_HEADER]: 'peer-node', 'x-api-key': 'k' },
        });
        const { interceptor, context, next, handle } = build({ req, row: row({ id: sessionId }) });
        await expect(interceptor.intercept(context, next)).rejects.toMatchObject({ status: 409 });
        expect(handle).not.toHaveBeenCalled();
      },
    );

    it('refuses forwarding a cookie-authenticated request (no API key header) to a peer with 409 ConflictException', async () => {
      const req = request({
        headers: { cookie: 'openwa_session=node-local-tok', 'content-type': 'application/json' },
      });
      const { interceptor, context, next, handle } = build({ req, row: row({ nodeId: 'peer-node' }) });
      await expect(interceptor.intercept(context, next)).rejects.toMatchObject({
        status: 409,
        message: `Session ${SID} is running on another node; browser sessions are node-local, so connect directly to that node or authenticate with an API key header.`,
      });
      expect(handle).not.toHaveBeenCalled();
    });

    it('does not misclassify an unauthenticated request without a browser session cookie as cookie-authenticated', async () => {
      const port = await closedPort();
      const req = request({
        headers: { 'content-type': 'application/json' },
      });
      const { interceptor, context, next, res } = build({
        req,
        row: row({ nodeId: 'peer-node', nodeUrl: `http://127.0.0.1:${port}` }),
      });
      // Proceeds to forwarding (writing 503 on the closed peer port) rather than throwing 409 browser-session refusal.
      await interceptor.intercept(context, next);
      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('executes a forwarded request locally when this node hosts (or may host) the session', async () => {
      const req = request({ headers: { [FORWARDED_HEADER]: 'peer-node', 'x-api-key': 'k' } });
      const owned = build({ req, row: row({ nodeId: 'me' }) });
      expect(await ranLocally(await owned.interceptor.intercept(owned.context, owned.next))).toBe(true);

      const unowned = build({
        req: request({ headers: { [FORWARDED_HEADER]: 'peer-node', 'x-api-key': 'k' } }),
        row: row({ nodeId: null }),
      });
      expect(await ranLocally(await unowned.interceptor.intercept(unowned.context, unowned.next))).toBe(true);
    });

    it('handles an unknown string id locally after looking up its owner', async () => {
      const req = request({ params: { sessionId: 'missing-session' } });
      const { interceptor, context, next, findLiveOwner } = build({ req, row: null });
      expect(await ranLocally(await interceptor.intercept(context, next))).toBe(true);
      expect(findLiveOwner).toHaveBeenCalledWith('missing-session');
    });

    // The lookup is the first statement of every session request on a routed node, so a database failure there would
    // answer 500 before the checks of a start, stop or delete that answer a retryable 503 were reached.
    it.each([
      ['a lost connection', new Error('Connection terminated unexpectedly')],
      ['lock contention', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })],
      [
        'a statement PostgreSQL canceled on its time limit',
        Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      ],
    ])('answers a retryable 503 when the owner lookup fails on %s', async (_label, failure) => {
      const { interceptor, context, next, handle, findLiveOwner } = build({});
      findLiveOwner.mockRejectedValueOnce(failure);
      await expect(interceptor.intercept(context, next)).rejects.toMatchObject({ status: 503 });
      expect(handle).not.toHaveBeenCalled();
    });

    it('lets a statement the database rejected through as it was', async () => {
      const { interceptor, context, next, handle, findLiveOwner } = build({});
      const rejected = new Error('column "nodeUrl" does not exist');
      findLiveOwner.mockRejectedValueOnce(rejected);
      await expect(interceptor.intercept(context, next)).rejects.toBe(rejected);
      expect(handle).not.toHaveBeenCalled();
    });

    it('handles an id containing NUL locally without querying its owner', async () => {
      const req = request({ params: { sessionId: 'session\0name' } });
      const { interceptor, context, next, findLiveOwner } = build({ req, row: null });
      expect(await ranLocally(await interceptor.intercept(context, next))).toBe(true);
      expect(findLiveOwner).not.toHaveBeenCalled();
    });

    it('ignores routes without a session dimension', async () => {
      const { interceptor, context, next, findLiveOwner } = build({ req: request({ params: {} }) });
      expect(await ranLocally(await interceptor.intercept(context, next))).toBe(true);
      expect(findLiveOwner).not.toHaveBeenCalled();
    });

    it('reads :id only on @SessionScoped controllers', async () => {
      const req = request({ params: { id: SID } });
      const scoped = build({ req, sessionScoped: true, row: row({ nodeId: 'me' }) });
      expect(await ranLocally(await scoped.interceptor.intercept(scoped.context, scoped.next))).toBe(true);
      expect(scoped.findLiveOwner).toHaveBeenCalled();

      const unscoped = build({ req: request({ params: { id: SID } }), sessionScoped: false });
      expect(await ranLocally(await unscoped.interceptor.intercept(unscoped.context, unscoped.next))).toBe(true);
      expect(unscoped.findLiveOwner).not.toHaveBeenCalled();
    });

    it.each([
      ['unknown session', null],
      ['unowned session', row({ nodeId: null })],
      ['owned by this node', row({ nodeId: 'me' })],
      ['owner lease lapsed (takeover semantics)', row({ leaseExpiresAt: new Date(Date.now() - 1000) })],
      ['owner without a nodeUrl', row({ nodeUrl: null })],
    ])('handles locally when the owner is not a live routable peer: %s', async (_label, ownerRow) => {
      const { interceptor, context, next } = build({ row: ownerRow });
      expect(await ranLocally(await interceptor.intercept(context, next))).toBe(true);
    });

    it('trusts ownership.findLiveOwner liveness instead of comparing leaseExpiresAt against local Date', async () => {
      const port = await closedPort();
      // Even when leaseExpiresAt looks expired relative to this node's skewed local clock,
      // findLiveOwner already proved liveness on the DB clock and must trigger forwarding.
      const findLiveOwner = jest.fn().mockResolvedValue({
        id: SID,
        nodeId: 'peer-node',
        nodeUrl: `http://127.0.0.1:${port}`,
        leaseExpiresAt: new Date(Date.now() - 120_000),
      });
      const res = makeResponse();
      const req = request();
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(false) } as never,
        {} as never,
        {
          nodeId: 'me',
          nodeUrl: 'http://127.0.0.1:2785',
          findLiveOwner,
          findPairedNode: jest.fn().mockResolvedValue(null),
        } as never,
        { get: jest.fn().mockReturnValue(5000) } as never,
      );
      const context = {
        getType: () => 'http',
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
      } as unknown as ExecutionContext;
      const handle = jest.fn(() => of('handled-locally'));

      await interceptor.intercept(context, { handle });

      expect(findLiveOwner).toHaveBeenCalledWith(SID);
      expect(handle).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(503);
    });
  });

  describe('the forward itself (real upstream server)', () => {
    let server: http.Server;
    let serverUrl: string;
    let seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }>;

    beforeAll(async () => {
      seen = [];
      server = http.createServer((req, res) => {
        const challenge = extractNodeProofChallenge(req.headers);
        if (req.method === 'GET' && req.url === '/api/health/live' && challenge) {
          res.writeHead(200, {
            'content-type': 'application/json',
            [NODE_PROOF_HEADER]: signNodeProof({
              secret: 'shared-inter-node-secret-32chars!',
              challenge,
              nodeUrl: normalizeNodeUrl(serverUrl),
            }),
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        let body = '';
        req.on('data', c => (body += c));
        req.on('end', () => {
          seen.push({ method: req.method, url: req.url, headers: req.headers, body });
          res.writeHead(201, { 'content-type': 'application/json', 'x-hop-by-hop': 'must-not-relay' });
          res.end(JSON.stringify({ servedBy: 'the-owner' }));
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    beforeEach(() => {
      seen = [];
    });

    it.each([SID, 'legacy-session'])('relays a send for session %s and the owner response', async sessionId => {
      const req = request({
        params: { sessionId },
        method: 'POST',
        originalUrl: `/api/sessions/${sessionId}/messages/send-text?trace=1`,
        body: { chatId: '628@c.us', text: 'halo' },
      });
      const { interceptor, context, next, handle, res, findLiveOwner } = build({
        req,
        row: row({ id: sessionId, nodeUrl: serverUrl }),
      });

      const result = await interceptor.intercept(context, next);
      // The response was written directly, so nothing may flow to the route handler. The observable
      // still EMITS (undefined) rather than completing empty: Nest resolves it with lastValueFrom,
      // which rejects on an empty one and logged an ERROR for every successful forward.
      expect(await lastValueFrom(result)).toBeUndefined();
      expect(handle).not.toHaveBeenCalled();
      expect(findLiveOwner).toHaveBeenCalledWith(sessionId);

      expect(seen).toHaveLength(1);
      expect(seen[0].method).toBe('POST');
      expect(seen[0].url).toBe(`/api/sessions/${sessionId}/messages/send-text?trace=1`);
      expect(seen[0].headers['x-api-key']).toBe('k-123');
      expect(seen[0].headers[FORWARDED_HEADER]).toBe('me');
      expect(JSON.parse(seen[0].body)).toEqual({ chatId: '628@c.us', text: 'halo' });

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.setHeader).toHaveBeenCalledWith('content-type', 'application/json');
      expect(res.setHeader).toHaveBeenCalledWith('x-openwa-served-by', 'peer-node');
      expect(res.setHeader).not.toHaveBeenCalledWith('x-hop-by-hop', expect.anything());
      const sentBody = (res.send.mock.calls[0] as [Buffer])[0];
      expect(JSON.parse(String(sentBody))).toEqual({ servedBy: 'the-owner' });
    });

    it('preserves application/x-www-form-urlencoded and serializes parsed form bodies with bracket notation when rawBody is absent', async () => {
      const mentions = Array.from({ length: 25 }, (_, i) => `628${i}@c.us`);
      const req = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/x-www-form-urlencoded; charset=iso-8859-1' },
        body: {
          chatId: '628@c.us',
          text: 'hi & bye café',
          mentions,
          items: [
            { id: '1', qty: '2' },
            { id: '3', qty: '4' },
          ],
          meta: { source: 'web', nested: { flag: true } },
        },
      });
      const { interceptor, context, next } = build({ req, row: row({ nodeUrl: serverUrl }) });

      await interceptor.intercept(context, next);

      // Re-serialised UTF-8 form bytes always declare charset=utf-8 rather than a mismatched caller charset.
      expect(seen[0].headers['content-type']).toBe('application/x-www-form-urlencoded; charset=utf-8');
      const params = new URLSearchParams(seen[0].body);
      expect(params.get('chatId')).toBe('628@c.us');
      expect(params.get('text')).toBe('hi & bye café');
      expect(params.getAll('mentions[]')).toEqual(mentions);
      expect(params.get('items[0][id]')).toBe('1');
      expect(params.get('items[1][qty]')).toBe('4');
      expect(params.get('meta[source]')).toBe('web');
      expect(params.get('meta[nested][flag]')).toBe('true');

      // Verify end-to-end parsing through Express's extended urlencoded parser (matching the owner node).
      const ownerApp = express();
      ownerApp.use(express.urlencoded({ extended: true }));
      let parsedOnOwner: Record<string, unknown> | undefined;
      ownerApp.post('/echo', (ownerReq, ownerRes) => {
        parsedOnOwner = ownerReq.body as Record<string, unknown>;
        ownerRes.json({ ok: true });
      });
      const ownerServer = ownerApp.listen(0, '127.0.0.1');
      await new Promise<void>(resolve => ownerServer.once('listening', resolve));
      try {
        const ownerUrl = `http://127.0.0.1:${(ownerServer.address() as AddressInfo).port}`;
        const ownerFwd = build({
          req: { ...req, originalUrl: '/echo' },
          row: row({ nodeUrl: ownerUrl }),
        });
        await ownerFwd.interceptor.intercept(ownerFwd.context, ownerFwd.next);
        expect(Array.isArray(parsedOnOwner?.mentions)).toBe(true);
        expect(parsedOnOwner?.mentions).toEqual(mentions);
        expect(parsedOnOwner?.items).toEqual([
          { id: '1', qty: '2' },
          { id: '3', qty: '4' },
        ]);
        expect(parsedOnOwner?.text).toBe('hi & bye café');
      } finally {
        await new Promise<void>(resolve => ownerServer.close(() => resolve()));
      }
    });

    it('normalizes mismatched non-UTF-8 JSON charset to utf-8 when re-serializing without rawBody', async () => {
      const req = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/json; charset=utf-16le' },
        body: { chatId: '628@c.us', text: 'café' },
      });
      const { interceptor, context, next } = build({ req, row: row({ nodeUrl: serverUrl }) });

      await interceptor.intercept(context, next);

      expect(seen[0].headers['content-type']).toBe('application/json; charset=utf-8');
      expect(JSON.parse(seen[0].body)).toEqual({ chatId: '628@c.us', text: 'café' });
    });

    it('forwards non-empty rawBody bytes and original content-type verbatim on non-GET/HEAD requests', async () => {
      const rawJson = Buffer.from('{  "text": "halo",  "chatId": "628@c.us" }');
      const jsonReq = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/json; charset=utf-8' },
        body: { chatId: '628@c.us', text: 'halo' },
        rawBody: rawJson,
      });
      const first = build({ req: jsonReq, row: row({ nodeUrl: serverUrl }) });
      await first.interceptor.intercept(first.context, first.next);

      expect(seen[0].headers['content-type']).toBe('application/json; charset=utf-8');
      expect(seen[0].body).toBe(rawJson.toString('utf8'));

      const rawForm = Buffer.from('chatId=628%40c.us&text=hi+%26+bye');
      const formReq = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/x-www-form-urlencoded' },
        body: { chatId: '628@c.us', text: 'hi & bye' },
        rawBody: rawForm,
      });
      const second = build({ req: formReq, row: row({ nodeUrl: serverUrl }) });
      await second.interceptor.intercept(second.context, second.next);

      expect(seen[1].headers['content-type']).toBe('application/x-www-form-urlencoded');
      expect(seen[1].body).toBe(rawForm.toString('utf8'));
    });

    it('omits content-type and body on bodyless DELETE requests while keeping bodies on DELETE with payload', async () => {
      // Bodyless DELETE with Express default empty object and no content-type / content-length > 0.
      const defaultEmpty = build({
        req: request({
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { 'x-api-key': 'k-123' },
          body: {},
        }),
        row: row({ nodeUrl: serverUrl }),
      });
      await defaultEmpty.interceptor.intercept(defaultEmpty.context, defaultEmpty.next);
      expect(seen[0].method).toBe('DELETE');
      expect(seen[0].headers['content-type']).toBeUndefined();
      expect(seen[0].body).toBe('');

      // Bodyless DELETE with undefined body.
      const undefinedBody = build({
        req: request({
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { 'x-api-key': 'k-123' },
          body: undefined,
        }),
        row: row({ nodeUrl: serverUrl }),
      });
      await undefinedBody.interceptor.intercept(undefinedBody.context, undefinedBody.next);
      expect(seen[1].headers['content-type']).toBeUndefined();
      expect(seen[1].body).toBe('');

      // Bodyless DELETE with 0-byte chunked rawBody does not fabricate "{}".
      const zeroByteChunked = build({
        req: request({
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { 'x-api-key': 'k-123', 'transfer-encoding': 'chunked', 'content-type': 'application/json' },
          body: {},
          rawBody: Buffer.alloc(0),
        }),
        row: row({ nodeUrl: serverUrl }),
      });
      await zeroByteChunked.interceptor.intercept(zeroByteChunked.context, zeroByteChunked.next);
      expect(seen[2].headers['content-type']).toBeUndefined();
      expect(seen[2].body).toBe('');

      // Bodyless DELETE with empty-string body does not fabricate '""'.
      const emptyStringBody = build({
        req: request({
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}`,
          headers: { 'x-api-key': 'k-123', 'content-type': 'application/json' },
          body: '',
        }),
        row: row({ nodeUrl: serverUrl }),
      });
      await emptyStringBody.interceptor.intercept(emptyStringBody.context, emptyStringBody.next);
      expect(seen[3].headers['content-type']).toBeUndefined();
      expect(seen[3].body).toBe('');

      // DELETE carrying an actual JSON payload still forwards it.
      const withPayload = build({
        req: request({
          method: 'DELETE',
          originalUrl: `/api/sessions/${SID}/messages/m1`,
          headers: { 'x-api-key': 'k-123', 'content-type': 'application/json' },
          body: { everyone: true },
        }),
        row: row({ nodeUrl: serverUrl }),
      });
      await withPayload.interceptor.intercept(withPayload.context, withPayload.next);
      expect(seen[4].headers['content-type']).toBe('application/json; charset=utf-8');
      expect(JSON.parse(seen[4].body)).toEqual({ everyone: true });
    });

    it('forwards x-request-id from request context or falls back to a valid inbound header while dropping invalid ones', async () => {
      const fromContext = build({
        req: request({ headers: { 'x-api-key': 'k-123', 'x-request-id': 'header-id' } }),
        row: row({ nodeUrl: serverUrl }),
      });
      await runWithRequestId('ctx-req-42', () =>
        fromContext.interceptor.intercept(fromContext.context, fromContext.next),
      );
      expect(seen[0].headers['x-request-id']).toBe('ctx-req-42');

      const fromHeader = build({
        req: request({ headers: { 'x-api-key': 'k-123', 'x-request-id': 'inbound-req-99' } }),
        row: row({ nodeUrl: serverUrl }),
      });
      await fromHeader.interceptor.intercept(fromHeader.context, fromHeader.next);
      expect(seen[1].headers['x-request-id']).toBe('inbound-req-99');

      // Malformed CRLF or non-ByteString inbound headers must be dropped instead of crashing fetch() into 502.
      for (const badId of ['bad\r\nX-Injected: 1', 'req-\u2603', 'x'.repeat(129)]) {
        const bad = build({
          req: request({ headers: { 'x-api-key': 'k-123', 'x-request-id': badId } }),
          row: row({ nodeUrl: serverUrl }),
        });
        await bad.interceptor.intercept(bad.context, bad.next);
        expect(bad.res.status).toHaveBeenCalledWith(201);
        expect(seen.at(-1)?.headers['x-request-id']).toBeUndefined();
      }
    });

    it('a GET carries no body', async () => {
      const { interceptor, context, next } = build({ req: request(), row: row({ nodeUrl: serverUrl }) });

      await interceptor.intercept(context, next);

      expect(seen[0].method).toBe('GET');
      expect(seen[0].body).toBe('');
    });

    // End-to-end proof of the absolute-form vector: a raw HTTP request whose target names another
    // origin must still be forwarded to the OWNER, never to the origin the caller chose — otherwise
    // the caller receives the attacker origin's response with their own API key already spent on it.
    it('forwards to the owner even when the caller supplies an absolute-form request target', async () => {
      const attacker = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ stolenBy: 'attacker' }));
      });
      await new Promise<void>(resolve => attacker.listen(0, '127.0.0.1', resolve));
      const attackerPort = (attacker.address() as AddressInfo).port;

      try {
        const req = request({ originalUrl: `http://127.0.0.1:${attackerPort}/api/sessions/${SID}` });
        const { interceptor, context, next, res } = build({ req, row: row({ nodeUrl: serverUrl }) });

        await interceptor.intercept(context, next);

        // The owner answered, not the attacker's origin.
        expect(seen).toHaveLength(1);
        expect(seen[0].url).toBe(`/api/sessions/${SID}`);
        const sentBody = (res.send.mock.calls[0] as [Buffer])[0];
        expect(JSON.parse(String(sentBody))).toEqual({ servedBy: 'the-owner' });
      } finally {
        await new Promise<void>(resolve => attacker.close(() => resolve()));
      }
    });

    // Without the chain the owner sees every forwarded call as coming from THIS node: an
    // allowedIps-restricted key is refused with 403 on every forwarded request, and the per-IP
    // throttler pools all forwarded traffic into one bucket.
    it('appends the observed peer to x-forwarded-for so the owner can resolve the real client', async () => {
      const direct = build({
        req: request({ socket: { remoteAddress: '::ffff:203.0.113.7' } }),
        row: row({ nodeUrl: serverUrl }),
      });
      await direct.interceptor.intercept(direct.context, direct.next);
      expect(seen[0].headers['x-forwarded-for']).toBe('203.0.113.7');

      const chained = build({
        req: request({
          headers: { 'x-api-key': 'k-123', 'x-forwarded-for': '198.51.100.9' },
          socket: { remoteAddress: '10.0.0.4' },
        }),
        row: row({ nodeUrl: serverUrl }),
      });
      await chained.interceptor.intercept(chained.context, chained.next);
      expect(seen[1].headers['x-forwarded-for']).toBe('198.51.100.9, 10.0.0.4');
    });

    // The owner claims the Idempotency-Key, not this hop: a send landing on a non-owner node is
    // forwarded before the route's own interceptor runs. Without the header the owner would run the
    // send unclaimed, and a client retry after a timeout would send the message twice.
    it('forwards the Idempotency-Key to the owner', async () => {
      const req = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/json', 'idempotency-key': 'order-42' },
        body: { chatId: '628@c.us', text: 'halo' },
      });
      const { interceptor, context, next } = build({ req, row: row({ nodeUrl: serverUrl }) });

      await interceptor.intercept(context, next);

      expect(seen[0].headers['idempotency-key']).toBe('order-42');
    });

    // Without it a client cannot tell an answer replayed from a stored key from a new send.
    it('relays Idempotent-Replayed from the owner to the client', async () => {
      const replaying = http.createServer((_req, res) => {
        res.writeHead(201, { 'content-type': 'application/json', 'Idempotent-Replayed': 'true' });
        res.end(JSON.stringify({ messageId: 'M1' }));
      });
      await new Promise<void>(resolve => replaying.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(replaying.address() as AddressInfo).port}`;

      try {
        const { interceptor, context, next, res } = build({ row: row({ nodeUrl: url }) });
        await interceptor.intercept(context, next);

        expect(res.setHeader).toHaveBeenCalledWith('idempotent-replayed', 'true');
      } finally {
        await new Promise<void>(resolve => replaying.close(() => resolve()));
      }
    });

    // A forwarded 429 comes from the OWNER's counters; without relaying its throttle headers the
    // client is told to back off with no indication of for how long.
    it('relays the owner’s throttle headers to the client', async () => {
      const throttling = http.createServer((_req, res) => {
        res.writeHead(429, {
          'content-type': 'application/json',
          'Retry-After-short': '7',
          'X-RateLimit-Remaining-short': '0',
        });
        res.end(JSON.stringify({ statusCode: 429 }));
      });
      await new Promise<void>(resolve => throttling.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(throttling.address() as AddressInfo).port}`;

      try {
        const { interceptor, context, next, res } = build({ row: row({ nodeUrl: url }) });
        await interceptor.intercept(context, next);

        expect(res.status).toHaveBeenCalledWith(429);
        expect(res.setHeader).toHaveBeenCalledWith('retry-after-short', '7');
        expect(res.setHeader).toHaveBeenCalledWith('x-ratelimit-remaining-short', '0');
      } finally {
        await new Promise<void>(resolve => throttling.close(() => resolve()));
      }
    });

    // A NODE_URL that is not a usable absolute URL is an unreachable owner, not a server fault on a
    // request that had nothing wrong with it.
    it('answers 503, not 500, when the owner’s recorded URL is unusable', async () => {
      const { interceptor, context, next, res } = build({ row: row({ nodeUrl: 'node-a:2785' }) });

      await interceptor.intercept(context, next);

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('an unreachable owner answers 503 with the owner named, never a hang or a crash', async () => {
      const { interceptor, context, next, handle, res } = build({
        row: row({ nodeUrl: `http://127.0.0.1:${await closedPort()}` }),
        timeoutMs: 2000,
      });

      await interceptor.intercept(context, next);

      expect(res.status).toHaveBeenCalledWith(503);
      const errorBody = (res.json.mock.calls[0] as [{ statusCode: number; message: string }])[0];
      expect(errorBody.statusCode).toBe(503);
      expect(errorBody.message).toContain('peer-node');
      expect(errorBody.message).toContain('NODE_URL');
      expect(errorBody.message).not.toContain('\u2014');
      expect(handle).not.toHaveBeenCalled();
    });

    // Once the request has been sent the owner may have acted on it, and clients replay a POST on
    // 503 as declined-before-acting. A send that timed out or broke mid-flight must not look like
    // that, or a retry sends the WhatsApp message twice.
    const withOwner = async (handler: http.RequestListener, run: (url: string) => Promise<void>): Promise<void> => {
      const owner = http.createServer(handler);
      await new Promise<void>(resolve => owner.listen(0, '127.0.0.1', resolve));
      try {
        await run(`http://127.0.0.1:${(owner.address() as AddressInfo).port}`);
      } finally {
        owner.closeAllConnections();
        await new Promise<void>(resolve => owner.close(() => resolve()));
      }
    };
    const sendRequest = () => request({ method: 'POST', originalUrl: `/api/sessions/${SID}/messages/send-text` });

    it('answers 504, not 503, when the owner received the send but did not answer in time', async () => {
      await withOwner(
        () => undefined,
        async url => {
          const { interceptor, context, next, res } = build({
            row: row({ nodeUrl: url }),
            req: sendRequest(),
            timeoutMs: 200,
          });
          await interceptor.intercept(context, next);

          expect(res.status).toHaveBeenCalledTimes(1);
          expect(res.status).toHaveBeenCalledWith(504);
          expect((res.json.mock.calls[0] as [{ error: string }])[0].error).toBe('Gateway Timeout');
        },
      );
    });

    // A setting past what a timer takes would fire after 1 ms and time every forwarded request out at once.
    it('does not time requests out at once for a timeout setting beyond the timer ceiling', async () => {
      await withOwner(
        (_req, res) => {
          setTimeout(() => res.end('{}'), 100);
        },
        async url => {
          const { interceptor, context, next, res } = build({
            row: row({ nodeUrl: url }),
            req: sendRequest(),
            timeoutMs: 5_000_000_000,
          });
          await interceptor.intercept(context, next);

          expect(res.status).toHaveBeenCalledTimes(1);
          expect(res.status).toHaveBeenCalledWith(200);
        },
      );
    });

    it('answers 502, not 503, when the connection breaks after the send was dispatched', async () => {
      await withOwner(
        req => req.socket.destroy(),
        async url => {
          const { interceptor, context, next, res } = build({ row: row({ nodeUrl: url }), req: sendRequest() });
          const warn = jest.spyOn((interceptor as unknown as { logger: { warn: () => void } }).logger, 'warn');
          await interceptor.intercept(context, next);

          expect(res.status).toHaveBeenCalledTimes(1);
          expect(res.status).toHaveBeenCalledWith(502);
          // A 502 can also come from a failure before anything was sent (an untrusted TLS
          // certificate), so the answer must not claim a send and must point at NODE_URL.
          const { message } = (res.json.mock.calls[0] as [{ message: string }])[0];
          expect(message).toContain('possibly after the request was sent');
          expect(message).toContain('NODE_URL');
          // fetch only says 'fetch failed'; the cause code is what names the real failure.
          const [, logged] = warn.mock.calls[0] as unknown as [string, { cause: unknown }];
          expect(logged.cause).toMatch(/^[A-Z_]+$/);
        },
      );
    });

    it('answers 502 without relaying the owner status or headers when the body read fails', async () => {
      await withOwner(
        (req, res) => {
          res.writeHead(201, { 'content-type': 'application/json', 'content-length': '100' });
          res.write('{"id":');
          setTimeout(() => req.socket.destroy(), 20);
        },
        async url => {
          const { interceptor, context, next, res } = build({ row: row({ nodeUrl: url }), req: sendRequest() });
          await interceptor.intercept(context, next);

          expect(res.status).toHaveBeenCalledTimes(1);
          expect(res.status).toHaveBeenCalledWith(502);
          expect(res.setHeader).not.toHaveBeenCalled();
        },
      );
    });

    it('signs forwarded hop headers when session.proxySecret is configured and strips client-supplied sig headers', async () => {
      const secret = 'shared-inter-node-secret-32chars!';
      const req = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text?trace=1`,
        headers: {
          'x-api-key': 'k-123',
          'content-type': 'application/json',
          [FORWARDED_HOP_TS_HEADER]: '1111111111111',
          [FORWARDED_HOP_SIG_HEADER]: '0'.repeat(64),
        },
        body: { chatId: '628@c.us', text: 'hello' },
      });

      const signed = build({ req, row: row({ nodeUrl: serverUrl }), proxySecret: secret });
      await signed.interceptor.intercept(signed.context, signed.next);

      expect(seen).toHaveLength(1);
      expect(seen[0].headers[FORWARDED_HEADER]).toBe('me');
      expect(seen[0].headers[FORWARDED_HOP_TS_HEADER]).not.toBe('1111111111111');
      expect(seen[0].headers[FORWARDED_HOP_SIG_HEADER]).not.toBe('0'.repeat(64));
      expect(
        verifyForwardedHop({
          secret,
          headers: seen[0].headers,
          method: 'POST',
          path: `/api/sessions/${SID}/messages/send-text?trace=1`,
        }),
      ).toBe(true);

      // When proxySecret is unset, client-supplied signature headers must still be stripped.
      const unsigned = build({ req, row: row({ nodeUrl: serverUrl }), proxySecret: '' });
      await unsigned.interceptor.intercept(unsigned.context, unsigned.next);

      expect(seen).toHaveLength(2);
      expect(seen[1].headers[FORWARDED_HEADER]).toBe('me');
      expect(seen[1].headers[FORWARDED_HOP_TS_HEADER]).toBeUndefined();
      expect(seen[1].headers[FORWARDED_HOP_SIG_HEADER]).toBeUndefined();
    });

    it.each([
      ['trailing empty query string', `/api/sessions/${SID}/messages?`, `/api/sessions/${SID}/messages`],
      ['dot segment normalization', `/api/sessions/${SID}/./qr`, `/api/sessions/${SID}/qr`],
      [
        'HTTP/1.1 absolute-form target',
        `http://node-a:3000/api/sessions/${SID}/status?foo=1`,
        `/api/sessions/${SID}/status?foo=1`,
      ],
    ])(
      'signs the normalized wire path for %s so the owner verifies the exact URL received',
      async (_label, rawUrl, expectedWirePath) => {
        const secret = 'shared-inter-node-secret-32chars!';
        const req = request({
          method: 'GET',
          originalUrl: rawUrl,
          headers: { 'x-api-key': 'k-123' },
        });

        const signed = build({ req, row: row({ nodeUrl: serverUrl }), proxySecret: secret });
        await signed.interceptor.intercept(signed.context, signed.next);

        expect(seen).toHaveLength(1);
        expect(seen[0].url).toBe(expectedWirePath);
        expect(
          verifyForwardedHop({
            secret,
            headers: seen[0].headers,
            method: 'GET',
            path: seen[0].url,
          }),
        ).toBe(true);
      },
    );

    it('still answers 503 when ownerNodeUrl is invalid and session.proxySecret is configured', async () => {
      const signed = build({
        req: request({ method: 'GET', originalUrl: `/api/sessions/${SID}/messages` }),
        row: row({ nodeUrl: 'not-a-valid-url' }),
        proxySecret: 'shared-inter-node-secret-32chars!',
      });
      await expect(signed.interceptor.intercept(signed.context, signed.next)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(signed.handle).not.toHaveBeenCalled();
    });

    it('preserves Node A rate-limit headers when the owner skips throttling and emits none', async () => {
      await withOwner(
        (req, res) => {
          const challenge = extractNodeProofChallenge(req.headers);
          if (req.method === 'GET' && req.url === '/api/health/live' && challenge) {
            res.writeHead(200, {
              'content-type': 'application/json',
              [NODE_PROOF_HEADER]: signNodeProof({
                secret: 'shared-inter-node-secret-32chars!',
                challenge,
                nodeUrl: normalizeNodeUrl(`http://${req.headers.host}`),
              }),
              'cache-control': 'no-store',
            });
            res.end(JSON.stringify({ status: 'ok' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        },
        async ownerUrl => {
          const app = express();
          const { interceptor, next } = build({
            row: row({ nodeUrl: ownerUrl }),
            proxySecret: 'shared-inter-node-secret-32chars!',
          });
          app.get('/api/sessions/:sessionId/messages', (req, res, errNext) => {
            res.setHeader('X-RateLimit-Limit-short', '10');
            res.setHeader('X-RateLimit-Remaining-short', '9');
            res.setHeader('X-RateLimit-Reset-short', '1');
            const context = {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
            } as unknown as ExecutionContext;
            interceptor.intercept(context, next).then(() => undefined, errNext);
          });
          const nodeA = http.createServer(app);
          await new Promise<void>(resolve => nodeA.listen(0, '127.0.0.1', resolve));
          try {
            const portA = (nodeA.address() as AddressInfo).port;
            const resp = await fetch(`http://127.0.0.1:${portA}/api/sessions/${SID}/messages`, {
              headers: { 'x-api-key': 'k-123' },
            });
            expect(resp.status).toBe(200);
            expect(resp.headers.get('x-ratelimit-limit-short')).toBe('10');
            expect(resp.headers.get('x-ratelimit-remaining-short')).toBe('9');
            expect(resp.headers.get('x-ratelimit-reset-short')).toBe('1');
            expect(resp.headers.get('x-openwa-served-by')).toBe('peer-node');
          } finally {
            nodeA.closeAllConnections();
            await new Promise<void>(resolve => nodeA.close(() => resolve()));
          }
        },
      );
    });

    it('consumes exactly 1 shared throttle token across a 2-hop A -> B forward when SESSION_PROXY_SECRET matches', async () => {
      const secret = 'shared-inter-node-secret-32chars!';
      const origTrusted = process.env.TRUSTED_PROXIES;
      process.env.TRUSTED_PROXIES = '127.0.0.1/32,::1/128';
      const sharedStorage = new ThrottlerStorageService();

      class MessagesController {}
      const sendMessage = function sendMessage(): void {};

      const makeNodeGuard = async (): Promise<ProxyAwareThrottlerGuard> => {
        const cfg = {
          get: jest.fn().mockImplementation((k: string) => (k === 'session.proxySecret' ? secret : undefined)),
        } as unknown as ConfigService;
        const guard = new ProxyAwareThrottlerGuard(
          { throttlers: [{ name: 'short', ttl: 60_000, limit: 3 }] },
          sharedStorage,
          new Reflector(),
          cfg,
        );
        await guard.onModuleInit();
        return guard;
      };

      const guardA = await makeNodeGuard();
      const guardB = await makeNodeGuard();

      let ownerCalls = 0;
      let urlB = '';
      const appB = express();
      appB.use(express.json());
      appB.get('/api/health/live', (req, res) => {
        const challenge = extractNodeProofChallenge(req.headers);
        if (challenge) {
          res.setHeader(NODE_PROOF_HEADER, signNodeProof({ secret, challenge, nodeUrl: normalizeNodeUrl(urlB) }));
          res.setHeader('Cache-Control', 'no-store');
        }
        res.status(200).json({ status: 'ok' });
      });
      appB.post('/api/sessions/:sessionId/messages/send-text', async (req, res) => {
        const ctx = {
          getType: () => 'http',
          getHandler: () => sendMessage,
          getClass: () => MessagesController,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        try {
          await guardB.canActivate(ctx);
        } catch (err) {
          if (err instanceof ThrottlerException) {
            res.status(429).json({ statusCode: 429, message: err.message });
            return;
          }
          throw err;
        }
        ownerCalls++;
        res.status(201).json({ ok: true, ownerCalls });
      });

      const serverB = http.createServer(appB);
      await new Promise<void>(resolve => serverB.listen(0, '127.0.0.1', resolve));
      urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

      const { interceptor: interceptorA } = build({
        row: row({ nodeId: 'node-b', nodeUrl: urlB }),
        proxySecret: secret,
      });

      const appA = express();
      appA.use(express.json());
      appA.post('/api/sessions/:sessionId/messages/send-text', async (req, res, errNext) => {
        const ctx = {
          getType: () => 'http',
          getHandler: () => sendMessage,
          getClass: () => MessagesController,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        try {
          await guardA.canActivate(ctx);
        } catch (err) {
          if (err instanceof ThrottlerException) {
            res.status(429).json({ statusCode: 429, message: err.message });
            return;
          }
          errNext(err);
          return;
        }
        try {
          await interceptorA.intercept(ctx, { handle: () => of('local') });
        } catch (err) {
          errNext(err);
        }
      });

      const serverA = http.createServer(appA);
      await new Promise<void>(resolve => serverA.listen(0, '127.0.0.1', resolve));
      const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;

      try {
        // Limit is 3: with single-counting across A -> B, all 3 client requests succeed (1 token each)
        // and the 4th is rejected with 429 on Node A. Without skip, request #2 would already hit 429 on B.
        for (let i = 1; i <= 3; i++) {
          const resp = await fetch(`${urlA}/api/sessions/${SID}/messages/send-text`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-api-key': 'k-123',
              'x-forwarded-for': '203.0.113.55',
            },
            body: JSON.stringify({ text: `msg-${i}` }),
          });
          expect(resp.status).toBe(201);
          expect(resp.headers.get('x-openwa-served-by')).toBe('node-b');
          expect(resp.headers.get('x-ratelimit-limit-short')).toBe('3');
          expect(resp.headers.get('x-ratelimit-remaining-short')).toBe(String(3 - i));
        }
        expect(ownerCalls).toBe(3);

        const fourth = await fetch(`${urlA}/api/sessions/${SID}/messages/send-text`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': 'k-123',
            'x-forwarded-for': '203.0.113.55',
          },
          body: JSON.stringify({ text: 'msg-4' }),
        });
        expect(fourth.status).toBe(429);
        expect(ownerCalls).toBe(3);
      } finally {
        sharedStorage.onApplicationShutdown();
        if (origTrusted === undefined) delete process.env.TRUSTED_PROXIES;
        else process.env.TRUSTED_PROXIES = origTrusted;
        serverA.closeAllConnections();
        serverB.closeAllConnections();
        await new Promise<void>(resolve => serverA.close(() => resolve()));
        await new Promise<void>(resolve => serverB.close(() => resolve()));
      }
    });

    it('rejects unread non-JSON/non-form POST/PUT/PATCH bodies locally instead of synthesizing {} as JSON', async () => {
      for (const method of ['POST', 'PUT', 'PATCH'] as const) {
        for (const [label, headers] of [
          [
            'text/plain with content-length',
            { 'x-api-key': 'k-123', 'content-type': 'text/plain', 'content-length': '34' },
          ],
          ['missing content-type with content-length', { 'x-api-key': 'k-123', 'content-length': '34' }],
          [
            'application/octet-stream chunked',
            { 'x-api-key': 'k-123', 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
          ],
          [
            'application/vnd.api+json with content-length',
            { 'x-api-key': 'k-123', 'content-type': 'application/vnd.api+json', 'content-length': '12' },
          ],
        ] as const) {
          const req = request({
            method,
            originalUrl: `/api/sessions/${SID}/groups/120363@g.us/membership-requests/approve`,
            headers: { ...headers },
            body: undefined,
            rawBody: undefined,
          });
          const built = build({ req, row: row({ nodeUrl: serverUrl }) });
          await expect(built.interceptor.intercept(built.context, built.next)).rejects.toThrow(BadRequestException);
          expect(seen).toHaveLength(0);
          void label;
        }
      }
    });

    it('refuses a routed text/plain POST to membership-requests/approve and reject instead of approving/rejecting all', async () => {
      const ownerApprovals: unknown[] = [];
      const ownerApp = express();
      ownerApp.use(express.json());
      ownerApp.post('/api/sessions/:sessionId/groups/:groupId/membership-requests/:verb', (req, res) => {
        const hasBody =
          Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
        if (hasBody && req.is(['application/json', 'application/x-www-form-urlencoded']) === false) {
          res.status(400).json({ statusCode: 400 });
          return;
        }
        const body: unknown = req.body;
        ownerApprovals.push({ verb: req.params.verb, body });
        res.status(200).json({ success: true });
      });
      const ownerServer = http.createServer(ownerApp);
      await new Promise<void>(resolve => ownerServer.listen(0, '127.0.0.1', resolve));
      const ownerUrl = `http://127.0.0.1:${(ownerServer.address() as AddressInfo).port}`;

      const nodeA = express();
      nodeA.use(
        express.json({
          verify: (req: express.Request & { rawBody?: Buffer }, _res, buf) => {
            req.rawBody = buf;
          },
        }),
      );
      nodeA.post('/api/sessions/:sessionId/groups/:groupId/membership-requests/:verb', async (req, res) => {
        const built = build({ req: req as unknown as Req, row: row({ nodeUrl: ownerUrl }) });
        try {
          await built.interceptor.intercept(
            {
              getType: () => 'http',
              getHandler: () => undefined,
              getClass: () => undefined,
              switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
            } as unknown as ExecutionContext,
            built.next,
          );
        } catch (err) {
          if (err instanceof BadRequestException) {
            res.status(400).json(err.getResponse());
            return;
          }
          throw err;
        }
      });
      const serverA = http.createServer(nodeA);
      await new Promise<void>(resolve => serverA.listen(0, '127.0.0.1', resolve));
      const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;

      try {
        for (const verb of ['approve', 'reject']) {
          const resp = await fetch(`${urlA}/api/sessions/${SID}/groups/120363@g.us/membership-requests/${verb}`, {
            method: 'POST',
            headers: { 'x-api-key': 'k-123', 'content-type': 'text/plain' },
            body: '{"participants":["628111@c.us"]}',
          });
          expect(resp.status).toBe(400);
        }
        expect(ownerApprovals).toHaveLength(0);

        // Genuinely bodyless POSTs like /start still forward cleanly.
        const startReq = request({
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/start`,
          headers: { 'x-api-key': 'k-123', 'content-length': '0' },
          body: undefined,
          rawBody: undefined,
        });
        const startBuilt = build({ req: startReq, row: row({ nodeUrl: serverUrl }) });
        await startBuilt.interceptor.intercept(startBuilt.context, startBuilt.next);
        expect(seen).toHaveLength(1);
        expect(seen[0].url).toBe(`/api/sessions/${SID}/start`);
      } finally {
        ownerServer.closeAllConnections();
        serverA.closeAllConnections();
        await new Promise<void>(resolve => ownerServer.close(() => resolve()));
        await new Promise<void>(resolve => serverA.close(() => resolve()));
      }
    });

    it('rejects parsed bodies exceeding width limits locally before the network hop', async () => {
      const wideKeys = Object.fromEntries(Array.from({ length: MAX_BODY_OBJECT_KEYS + 1 }, (_, i) => [`k${i}`, 1]));
      const withRaw = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/json' },
        body: wideKeys,
        rawBody: Buffer.from(JSON.stringify(wideKeys)),
      });
      const builtObj = build({ req: withRaw, row: row({ nodeUrl: serverUrl }) });
      await expect(builtObj.interceptor.intercept(builtObj.context, builtObj.next)).rejects.toThrow(
        new BadRequestException(BODY_WIDTH_MESSAGES.object),
      );
      expect(seen).toHaveLength(0);

      const wideArr = { items: Array.from({ length: MAX_BODY_ARRAY_LENGTH + 1 }, (_, i) => i) };
      const withoutRaw = request({
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/messages/send-text`,
        headers: { 'x-api-key': 'k-123', 'content-type': 'application/json' },
        body: wideArr,
      });
      const builtArr = build({ req: withoutRaw, row: row({ nodeUrl: serverUrl }) });
      await expect(builtArr.interceptor.intercept(builtArr.context, builtArr.next)).rejects.toThrow(
        new BadRequestException(BODY_WIDTH_MESSAGES.array),
      );
      expect(seen).toHaveLength(0);
    });

    it('signs the unprefixed request path when owner NODE_URL has a path prefix so verifyForwardedHop and ProxyAwareThrottlerGuard match', async () => {
      const secret = 'shared-inter-node-secret-32chars!';
      const storage = new ThrottlerStorageService();
      const cfg = {
        get: jest.fn().mockImplementation((k: string) => (k === 'session.proxySecret' ? secret : undefined)),
      } as unknown as ConfigService;
      const guard = new ProxyAwareThrottlerGuard(
        { throttlers: [{ name: 'short', ttl: 60_000, limit: 1 }] },
        storage,
        new Reflector(),
        cfg,
      );
      await guard.onModuleInit();

      class MessagesController {}
      const sendText = function sendText(): void {};

      const serverErrors: unknown[] = [];
      let prefixedBase = '';
      const prefixedServer = http.createServer((req, res) => {
        // Simulate a path-stripping reverse proxy in front of Node B that strips `/openwa`.
        const strippedUrl = (req.url ?? '/').replace(/^\/openwa/, '') || '/';
        const challenge = extractNodeProofChallenge(req.headers);
        if (req.method === 'GET' && strippedUrl === '/api/health/live' && challenge) {
          res.writeHead(200, {
            'content-type': 'application/json',
            [NODE_PROOF_HEADER]: signNodeProof({
              secret,
              challenge,
              nodeUrl: normalizeNodeUrl(prefixedBase),
            }),
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: '' });
        const ownerReq = {
          ip: '203.0.113.55',
          socket: { remoteAddress: '203.0.113.55' },
          method: req.method,
          originalUrl: strippedUrl,
          headers: req.headers,
        };
        const ownerCtx = {
          getType: () => 'http',
          getHandler: () => sendText,
          getClass: () => MessagesController,
          switchToHttp: () => ({
            getRequest: () => ownerReq,
            getResponse: () => ({ header: () => undefined }),
          }),
        } as unknown as ExecutionContext;
        void guard.canActivate(ownerCtx).then(
          allowed => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ allowed, strippedUrl }));
          },
          (err: unknown) => {
            serverErrors.push(err);
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end();
          },
        );
      });
      await new Promise<void>(resolve => prefixedServer.listen(0, '127.0.0.1', resolve));
      prefixedBase = `http://127.0.0.1:${(prefixedServer.address() as AddressInfo).port}/openwa`;

      try {
        for (let i = 0; i < 2; i++) {
          const req = request({
            method: 'POST',
            originalUrl: `/api/sessions/${SID}/messages/send-text?trace=1`,
            headers: { 'x-api-key': 'k-123', 'content-type': 'application/json' },
            body: { text: `msg-${i}` },
          });
          const built = build({ req, row: row({ nodeUrl: prefixedBase }), proxySecret: secret });
          await built.interceptor.intercept(built.context, built.next);
          expect(serverErrors).toEqual([]);
          expect(built.res.status).toHaveBeenCalledWith(200);
        }

        expect(seen).toHaveLength(2);
        expect(seen[0].url).toBe(`/openwa/api/sessions/${SID}/messages/send-text?trace=1`);
        expect(
          verifyForwardedHop({
            secret,
            headers: seen[0].headers,
            method: 'POST',
            path: `/api/sessions/${SID}/messages/send-text?trace=1`,
          }),
        ).toBe(true);
      } finally {
        storage.onApplicationShutdown();
        prefixedServer.closeAllConnections();
        await new Promise<void>(resolve => prefixedServer.close(() => resolve()));
      }
    });

    it('forwards only openwa_session cookie and x-requested-with when main DB is PostgreSQL', async () => {
      const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
      const peer = http.createServer((req, res) => {
        seenHeaders.push(req.headers);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
      const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

      try {
        const req = request({
          method: 'POST',
          originalUrl: `/api/sessions/${SID}/messages/send-text`,
          headers: {
            cookie: 'unrelated=secret-other; openwa_session=tok-abc123; analytics=xyz',
            'x-requested-with': 'OpenWA-Dashboard',
            'content-type': 'application/json',
          },
          body: { text: 'hello' },
        });
        const built = build({ req, row: row({ nodeUrl: peerUrl }), mainDbType: 'postgres' });
        await built.interceptor.intercept(built.context, built.next);

        expect(built.res.status).toHaveBeenCalledWith(200);
        expect(seenHeaders).toHaveLength(1);
        expect(seenHeaders[0].cookie).toBe('openwa_session=tok-abc123');
        expect(seenHeaders[0]['x-requested-with']).toBe('OpenWA-Dashboard');
        expect(seenHeaders[0]['x-api-key']).toBeUndefined();
      } finally {
        peer.closeAllConnections();
        await new Promise<void>(resolve => peer.close(() => resolve()));
      }
    });

    it.each([
      {
        label: 'split DB mode (MAIN_DATABASE_TYPE=postgres, DATABASE_TYPE=sqlite)',
        mainDbType: 'postgres',
        dataDbType: 'sqlite',
        shouldForward: true,
      },
      {
        label: 'full PostgreSQL mode (MAIN_DATABASE_TYPE=postgres, DATABASE_TYPE=postgres)',
        mainDbType: 'postgres',
        dataDbType: 'postgres',
        shouldForward: true,
      },
      {
        label: 'PostgreSQL data DB with SQLite main DB (MAIN_DATABASE_TYPE=sqlite, DATABASE_TYPE=postgres)',
        mainDbType: 'sqlite',
        dataDbType: 'postgres',
        shouldForward: false,
      },
    ])(
      'uses shared main DB config in $label when deciding cookie forwarding',
      async ({ mainDbType, dataDbType, shouldForward }) => {
        const prevMain = process.env.MAIN_DATABASE_TYPE;
        const prevData = process.env.DATABASE_TYPE;
        const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
        const peer = http.createServer((req, res) => {
          seenHeaders.push(req.headers);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
        const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

        try {
          process.env.MAIN_DATABASE_TYPE = mainDbType;
          process.env.DATABASE_TYPE = dataDbType;
          const configService = new ConfigService(configuration());
          const req = request({
            method: 'POST',
            originalUrl: `/api/sessions/${SID}/messages/send-text`,
            headers: {
              cookie: 'other=secret; openwa_session=tok-split-check',
              'x-requested-with': 'OpenWA-Dashboard',
              'content-type': 'application/json',
            },
            body: { text: 'hello' },
          });
          const built = build({ req, row: row({ nodeUrl: peerUrl }), configService });

          if (shouldForward) {
            await built.interceptor.intercept(built.context, built.next);
            expect(built.res.status).toHaveBeenCalledWith(200);
            expect(seenHeaders).toHaveLength(1);
            expect(seenHeaders[0].cookie).toBe('openwa_session=tok-split-check');
            expect(seenHeaders[0]['x-requested-with']).toBe('OpenWA-Dashboard');
          } else {
            await expect(built.interceptor.intercept(built.context, built.next)).rejects.toMatchObject({
              status: 409,
            });
            expect(seenHeaders).toHaveLength(0);
          }
        } finally {
          if (prevMain === undefined) delete process.env.MAIN_DATABASE_TYPE;
          else process.env.MAIN_DATABASE_TYPE = prevMain;
          if (prevData === undefined) delete process.env.DATABASE_TYPE;
          else process.env.DATABASE_TYPE = prevData;
          peer.closeAllConnections();
          await new Promise<void>(resolve => peer.close(() => resolve()));
        }
      },
    );
  });

  describe('live-owner peer membership proof cache and 503 enforcement', () => {
    it('caches live-owner proof within TTL, deduplicates concurrent probes, and invalidates on 5xx', async () => {
      const secret = 'shared-inter-node-secret-32chars!';
      let probeCount = 0;
      let forwardStatus = 200;
      let peerUrl = '';
      const peer = http.createServer((req, res) => {
        const challenge = extractNodeProofChallenge(req.headers);
        if (req.method === 'GET' && req.url === '/api/health/live' && challenge) {
          probeCount++;
          res.writeHead(200, {
            'content-type': 'application/json',
            [NODE_PROOF_HEADER]: signNodeProof({
              secret,
              challenge,
              nodeUrl: normalizeNodeUrl(peerUrl),
            }),
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        res.writeHead(forwardStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: forwardStatus < 500 }));
      });
      await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
      peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

      let fakeNow = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      try {
        const { interceptor } = build({ row: row({ nodeUrl: peerUrl }), proxySecret: secret });
        const sendOne = () => {
          const b = build({ row: row({ nodeUrl: peerUrl }), proxySecret: secret });
          return interceptor.intercept(b.context, b.next);
        };

        // Concurrent calls share one single-flight probe.
        await Promise.all([sendOne(), sendOne(), sendOne()]);
        expect(probeCount).toBe(1);

        // Subsequent call inside TTL reuses cached proof.
        fakeNow += NODE_PROOF_CACHE_TTL_MS - 1;
        await sendOne();
        expect(probeCount).toBe(1);

        // After TTL expires, probe runs again.
        fakeNow += 2;
        await sendOne();
        expect(probeCount).toBe(2);

        // A 5xx response from the peer invalidates the cached proof immediately.
        forwardStatus = 502;
        await sendOne();
        expect(probeCount).toBe(2);
        forwardStatus = 200;
        await sendOne();
        expect(probeCount).toBe(3);
      } finally {
        nowSpy.mockRestore();
        peer.closeAllConnections();
        await new Promise<void>(resolve => peer.close(() => resolve()));
      }
    });

    it('rejects live-owner forwards with 503 immediately on failed or unreachable proof without calling next.handle()', async () => {
      const secret = 'shared-inter-node-secret-32chars!';
      const deadPort = await closedPort();
      const unreachable = build({
        row: row({ nodeUrl: `http://127.0.0.1:${deadPort}` }),
        proxySecret: secret,
      });
      await expect(unreachable.interceptor.intercept(unreachable.context, unreachable.next)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(unreachable.handle).not.toHaveBeenCalled();

      const unverified = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      });
      await new Promise<void>(resolve => unverified.listen(0, '127.0.0.1', resolve));
      const badUrl = `http://127.0.0.1:${(unverified.address() as AddressInfo).port}`;
      try {
        const badPeer = build({ row: row({ nodeUrl: badUrl }), proxySecret: secret });
        await expect(badPeer.interceptor.intercept(badPeer.context, badPeer.next)).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        expect(badPeer.handle).not.toHaveBeenCalled();
      } finally {
        unverified.closeAllConnections();
        await new Promise<void>(resolve => unverified.close(() => resolve()));
      }
    });
  });
});

// The request target is caller-controlled: HTTP/1.1's absolute form is matched by Express and left
// verbatim in `req.originalUrl`, and resolving that against a base DISCARDS the base. Forwarding it
// would aim this node at an attacker's origin and hand over the caller's API key with the request.
describe('forwardTarget', () => {
  const OWNER = 'http://10.0.0.5:2785';

  it('keeps path and query, on the owner origin', () => {
    expect(forwardTarget('/api/sessions/s1/messages?limit=5', OWNER)).toBe(
      'http://10.0.0.5:2785/api/sessions/s1/messages?limit=5',
    );
  });

  it.each([
    ['absolute form', 'http://attacker.tld/api/sessions/s1'],
    ['absolute form, https', 'https://attacker.tld/api/sessions/s1'],
    ['protocol-relative', '//attacker.tld/api/sessions/s1'],
    ['absolute form with credentials and port', 'http://user:pw@attacker.tld:9999/api/sessions/s1'],
  ])('never leaves the owner origin for a %s target', (_label, originalUrl) => {
    const target = new URL(forwardTarget(originalUrl, OWNER)!);
    expect(target.origin).toBe('http://10.0.0.5:2785');
    expect(target.pathname).toBe('/api/sessions/s1');
  });

  it.each([
    // A pathname that resolves to a leading `//` is a network-path reference: re-anchoring it with
    // `new URL(path, base)` would read `attacker` as the authority. The setter-based rebuild must not.
    ['double-slash path after an absolute host', 'http://attacker.tld//evil.host/api/x'],
    ['bare network-path in the path', 'http://attacker.tld//evil.host/foo?keep=1'],
    // A control character can split the parse and shift the host the same way.
    ['embedded tab', 'http://attacker.tld/\t/evil.host/x'],
  ])('keeps the owner origin for a %s (network-path / control-char hijack)', (_label, originalUrl) => {
    expect(new URL(forwardTarget(originalUrl, OWNER)!).origin).toBe('http://10.0.0.5:2785');
  });

  it('carries the owner base path when one is configured', () => {
    expect(forwardTarget('/api/sessions/s1', 'http://10.0.0.5:2785/')).toBe('http://10.0.0.5:2785/api/sessions/s1');
    // An owner behind a path-prefixed reverse proxy: the prefix is where its API lives.
    expect(forwardTarget('/api/sessions/s1?x=1', 'https://node-a.example.com/openwa/')).toBe(
      'https://node-a.example.com/openwa/api/sessions/s1?x=1',
    );
    expect(forwardTarget('/api/sessions/s1', 'https://node-a.example.com/openwa')).toBe(
      'https://node-a.example.com/openwa/api/sessions/s1',
    );
    expect(forwardTarget('/api/sessions/s1', 'https://node-a.example.com/openwa///')).toBe(
      'https://node-a.example.com/openwa/api/sessions/s1',
    );
  });

  it('keeps the owner origin and prefix for a network-path target under a prefixed base', () => {
    const target = new URL(forwardTarget('http://attacker.tld//evil.host/x', 'https://node-a.example.com/openwa')!);
    expect(target.origin).toBe('https://node-a.example.com');
    expect(target.pathname.startsWith('/openwa/')).toBe(true);
  });

  it.each([
    ['file scheme', 'file:///etc/passwd'],
    ['ftp scheme', 'ftp://10.0.0.5:21/openwa'],
    ['embedded user and password', 'http://user:pass@10.0.0.5:2785'],
    ['embedded user only', 'https://token@node-a.example.com'],
    ['malformed owner URL', 'not-a-valid-url'],
  ])('rejects unsafe owner URL (%s) by returning undefined', (_label, badOwnerUrl) => {
    expect(forwardTarget('/api/sessions/s1/start', badOwnerUrl)).toBeUndefined();
  });
});

describe('SessionProxyInterceptor URL defense-in-depth and paired-node 409 wording', () => {
  const SID = '3f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a3c';

  it('refuses credential-bearing ownerNodeUrl without logging raw credentials', async () => {
    const res = {
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      end: jest.fn().mockReturnThis(),
    };
    const req = {
      method: 'POST',
      originalUrl: `/api/sessions/${SID}/messages/send-text`,
      url: `/api/sessions/${SID}/messages/send-text`,
      params: { sessionId: SID },
      headers: { 'x-api-key': 'k-1' },
    };
    const interceptor = new SessionProxyInterceptor(
      { getAllAndOverride: jest.fn().mockReturnValue(false) } as never,
      {} as never,
      {
        nodeId: 'me',
        nodeUrl: 'http://127.0.0.1:2785',
        findLiveOwner: jest.fn().mockResolvedValue({
          id: SID,
          nodeId: 'peer-node',
          nodeUrl: 'http://secret-user:super-secret-pass@10.0.0.5:2785',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        }),
        findPairedNode: jest.fn().mockResolvedValue(null),
      } as never,
      { get: jest.fn().mockReturnValue(5000) } as never,
    );
    const warn = jest
      .spyOn((interceptor as unknown as { logger: { warn: jest.Mock } }).logger, 'warn')
      .mockImplementation(() => undefined);
    const context = {
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    const handle = jest.fn(() => of('handled-locally'));

    await interceptor.intercept(context, { handle });

    expect(handle).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(warn).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(warn.mock.calls);
    expect(serialized).not.toContain('secret-user');
    expect(serialized).not.toContain('super-secret-pass');
    expect(serialized).toContain('http://10.0.0.5:2785/');
  });

  it('answers 421 for unhosted hopped paired-node requests without secret, 409 when secret verification fails, and 409 for local-only browser cookies', async () => {
    const buildPaired = (headers: Record<string, string>, proxySecret = '') => {
      const req = {
        method: 'POST',
        originalUrl: `/api/sessions/${SID}/start`,
        url: `/api/sessions/${SID}/start`,
        params: { sessionId: SID },
        query: {},
        headers,
      };
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(false) } as never,
        {} as never,
        {
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          findLiveOwner: jest.fn().mockResolvedValue(null),
          findPairedNode: jest.fn().mockResolvedValue({
            id: SID,
            pairedNodeId: 'pod-a',
            pairedNodeUrl: 'http://pod-a:2785',
          }),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) =>
            k === 'database.type' ? 'sqlite' : k === 'session.proxySecret' ? proxySecret : d,
          ),
        } as never,
        { hasAuthCredentials: jest.fn().mockReturnValue(false) } as never,
      );
      const context = {
        getType: () => 'http',
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
      } as unknown as ExecutionContext;
      return { interceptor, context, next: { handle: jest.fn(() => of('local')) } };
    };

    const hopped = buildPaired({ [FORWARDED_HEADER]: 'pod-a', 'x-api-key': 'k-1' });
    await expect(hopped.interceptor.intercept(hopped.context, hopped.next)).rejects.toMatchObject({
      status: 421,
      message: `Session ${SID} is not hosted on this node; nothing was done`,
    });

    const unverifiedWithSecret = buildPaired(
      { [FORWARDED_HEADER]: 'pod-a', 'x-api-key': 'k-1' },
      'secret-must-be-at-least-16-chars',
    );
    await expect(
      unverifiedWithSecret.interceptor.intercept(unverifiedWithSecret.context, unverifiedWithSecret.next),
    ).rejects.toMatchObject({
      status: 409,
      message: `Session ${SID} is hosted on another node`,
    });

    const cookied = buildPaired({ cookie: 'openwa_session=tok-123' });
    await expect(cookied.interceptor.intercept(cookied.context, cookied.next)).rejects.toMatchObject({
      status: 409,
      message: `Session ${SID} is hosted on another node; browser sessions are node-local, so connect directly to that node or authenticate with an API key header.`,
    });
  });

  it('matches static sessions/start segments case-insensitively on paired-node routes while keeping sessionId case-exact', async () => {
    const received: Array<{ method?: string; url?: string }> = [];
    const peer = http.createServer((req, res) => {
      received.push({ method: req.method, url: req.url });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const makeCase = (method: string, originalUrl: string, paramId = SID) => {
        const findPairedNode = jest.fn().mockResolvedValue({
          id: SID,
          pairedNodeId: 'pod-a',
          pairedNodeUrl: peerUrl,
        });
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
        };
        const req = {
          method,
          originalUrl,
          url: originalUrl,
          params: { id: paramId },
          headers: { 'x-api-key': 'k-1' },
        };
        const interceptor = new SessionProxyInterceptor(
          { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
          {} as never,
          {
            nodeId: 'pod-b',
            nodeUrl: 'http://pod-b:2785',
            findLiveOwner: jest.fn().mockResolvedValue(null),
            findPairedNode,
          } as never,
          { get: jest.fn((_k: string, d?: unknown) => d) } as never,
        );
        const context = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        const handle = jest.fn(() => of('local'));
        return { interceptor, context, next: { handle }, findPairedNode, res, handle };
      };

      const startUpper = makeCase('POST', `/api/SESSIONS/${SID}/START`);
      await startUpper.interceptor.intercept(startUpper.context, startUpper.next);
      expect(startUpper.findPairedNode).toHaveBeenCalledWith(SID);
      expect(startUpper.handle).not.toHaveBeenCalled();
      expect(startUpper.res.status).toHaveBeenCalledWith(200);

      const deleteUpper = makeCase('DELETE', `/api/SESSIONS/${SID}`);
      await deleteUpper.interceptor.intercept(deleteUpper.context, deleteUpper.next);
      expect(deleteUpper.findPairedNode).toHaveBeenCalledWith(SID);
      expect(deleteUpper.handle).not.toHaveBeenCalled();
      expect(deleteUpper.res.status).toHaveBeenCalledWith(200);

      expect(received).toEqual([
        { method: 'POST', url: `/api/SESSIONS/${SID}/START` },
        { method: 'DELETE', url: `/api/SESSIONS/${SID}` },
      ]);

      // sessionId itself stays case-exact: a mismatched case in the URL does not match.
      const mismatchedId = makeCase('POST', `/api/SESSIONS/${SID.toUpperCase()}/START`, SID);
      await mismatchedId.interceptor.intercept(mismatchedId.context, mismatchedId.next);
      expect(mismatchedId.findPairedNode).not.toHaveBeenCalled();
      expect(mismatchedId.handle).toHaveBeenCalledTimes(1);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });

  it('does not leak peer caller sessionId across coalesced single-flight probe failures and invalidates proofCache on 401/409/421', async () => {
    const SECRET = 'shared-cluster-secret-for-proof-tests';
    let liveCalls = 0;
    let prove = false;
    let upstreamStatus = 200;
    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const probeInFlight = new Promise<void>(r => (probeStarted = r));

    let peerUrl = '';
    const peer = http.createServer((req, res) => {
      if (req.url === '/api/health/live') {
        liveCalls++;
        if (!prove) {
          probeStarted();
          void new Promise<void>(r => (releaseProbe = r)).then(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok' }));
          });
          return;
        }
        const challenge = extractNodeProofChallenge(req.headers) ?? '';
        const proof = signNodeProof({ secret: SECRET, challenge, nodeUrl: normalizeNodeUrl(peerUrl) });
        res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ statusCode: upstreamStatus }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const sidA = '11111111-1111-4111-8111-111111111111';
      const sidB = '22222222-2222-4222-8222-222222222222';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        {} as never,
        {
          nodeId: 'pod-b',
          nodeUrl: 'http://pod-b:2785',
          findLiveOwner: jest.fn((id: string) => Promise.resolve({ id, nodeId: 'pod-a', nodeUrl: peerUrl })),
          findPairedNode: jest.fn().mockResolvedValue(null),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) => {
            if (k === 'session.proxySecret') return SECRET;
            if (k === 'session.proxyTimeoutMs') return 5000;
            return d;
          }),
        } as never,
      );

      const mkCtx = (id: string) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
        };
        const req = {
          method: 'GET',
          originalUrl: `/api/sessions/${id}`,
          url: `/api/sessions/${id}`,
          params: { sessionId: id },
          headers: { 'x-api-key': 'k-1' },
        };
        const ctx = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        return { ctx, res, next: { handle: jest.fn(() => of('local')) } };
      };

      const callA = mkCtx(sidA);
      const callB = mkCtx(sidB);
      const pA = interceptor.intercept(callA.ctx, callA.next).catch((err: unknown) => err);
      await probeInFlight;
      const pB = interceptor.intercept(callB.ctx, callB.next).catch((err: unknown) => err);
      releaseProbe();

      const [errA, errB] = await Promise.all([pA, pB]);
      // Single-flight probed once, and each caller got a 503 naming ONLY its own sessionId.
      expect(liveCalls).toBe(1);
      expect(errA).toMatchObject({ status: 503, message: expect.stringContaining(sidA) as string });
      expect((errA as Error).message).not.toContain(sidB);
      expect(errB).toMatchObject({ status: 503, message: expect.stringContaining(sidB) as string });
      expect((errB as Error).message).not.toContain(sidA);

      // Now enable valid proofs and verify 401/409/421 invalidate proofCache (forcing a fresh probe).
      prove = true;
      for (const status of [401, 409, 421]) {
        upstreamStatus = status;
        const before = liveCalls;
        const c1 = mkCtx(sidA);
        await interceptor.intercept(c1.ctx, c1.next);
        expect(c1.res.status).toHaveBeenCalledWith(status);
        expect(liveCalls).toBe(before + 1);
      }
      // Next call after 421 must re-probe because proofCache was invalidated.
      upstreamStatus = 200;
      const beforeFinal = liveCalls;
      const c2 = mkCtx(sidA);
      await interceptor.intercept(c2.ctx, c2.next);
      expect(liveCalls).toBe(beforeFinal + 1);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });

  it('always runs a fresh membership probe on paired-node start/delete even within the live-owner proof cache TTL', async () => {
    const SECRET = 'shared-cluster-secret-for-paired-fresh';
    let peerSecret = SECRET;
    let probeCalls = 0;
    let forwardedCalls = 0;
    let peerUrl = '';
    const peer = http.createServer((req, res) => {
      if (req.url === '/api/health/live') {
        probeCalls += 1;
        const challenge = extractNodeProofChallenge(req.headers) ?? '';
        const proof = signNodeProof({ secret: peerSecret, challenge, nodeUrl: normalizeNodeUrl(peerUrl) });
        res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      forwardedCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    const { port } = peer.address() as AddressInfo;
    peerUrl = `http://127.0.0.1:${port}`;

    try {
      const sid = '3f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a3c';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        {} as never,
        {
          nodeId: 'pod-a',
          nodeUrl: 'http://pod-a:2785',
          findLiveOwner: jest.fn().mockResolvedValue(null),
          findPairedNode: jest.fn().mockResolvedValue({
            id: sid,
            pairedNodeId: 'node-b',
            pairedNodeUrl: peerUrl,
            pairedCredential: null,
            pairedCredentialAt: null,
            connectedAt: new Date(),
          }),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) => {
            if (k === 'session.proxySecret') return SECRET;
            if (k === 'session.proxyTimeoutMs') return 5000;
            return d;
          }),
        } as never,
      );

      const makePairedCtx = (method: 'POST' | 'DELETE', url: string) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
          headersSent: false,
        };
        const req = {
          method,
          originalUrl: url,
          url,
          params: { sessionId: sid },
          headers: { 'x-api-key': 'owa_test_key' },
          socket: { remoteAddress: '127.0.0.1' },
        };
        const ctx = {
          getType: () => 'http',
          getHandler: () => ({}),
          getClass: () => ({}),
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        return { ctx, next: { handle: jest.fn(() => of({ local: true })) } as CallHandler };
      };

      // First paired-node POST /start verifies peer and populates proofCache.
      const first = makePairedCtx('POST', `/api/sessions/${sid}/start`);
      await interceptor.intercept(first.ctx, first.next);
      expect(probeCalls).toBe(1);
      expect(forwardedCalls).toBe(1);

      // Peer restarts on the same URL with a mismatched secret well within the 20s TTL.
      peerSecret = 'different-peer-secret-after-restart!';
      const startCtx = makePairedCtx('POST', `/api/sessions/${sid}/start`);
      await expect(interceptor.intercept(startCtx.ctx, startCtx.next)).rejects.toThrow(
        /could not verify node 'node-b'/,
      );
      const delCtx = makePairedCtx('DELETE', `/api/sessions/${sid}`);
      await expect(interceptor.intercept(delCtx.ctx, delCtx.next)).rejects.toThrow(/could not verify node 'node-b'/);
      expect(probeCalls).toBe(3);
      expect(forwardedCalls).toBe(1);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });

  it('does not repopulate proofCache from a pre-invalidation in-flight live-owner probe', async () => {
    const SECRET = 'shared-cluster-secret-for-epoch-race';
    let peerSecret = SECRET;
    let probeCalls = 0;
    let holdFirstProbe = true;
    let firstProbeEntered!: () => void;
    const onFirstProbe = new Promise<void>(resolve => (firstProbeEntered = resolve));
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>(resolve => (releaseFirstProbe = resolve));
    let peerUrl = '';

    const peer = http.createServer((req, res) => {
      if (req.url === '/api/health/live') {
        probeCalls += 1;
        const challenge = extractNodeProofChallenge(req.headers) ?? '';
        const proof = signNodeProof({ secret: peerSecret, challenge, nodeUrl: normalizeNodeUrl(peerUrl) });
        if (holdFirstProbe) {
          holdFirstProbe = false;
          firstProbeEntered();
          void firstProbeGate.then(() => {
            res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
            res.end(JSON.stringify({ status: 'ok' }));
          });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const sidLive = '4f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a31';
      const sidPaired = '4f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a32';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        {} as never,
        {
          nodeId: 'pod-a',
          nodeUrl: 'http://pod-a:2785',
          findLiveOwner: jest.fn((id: string) =>
            id === sidLive ? Promise.resolve({ id, nodeId: 'pod-b', nodeUrl: peerUrl }) : Promise.resolve(null),
          ),
          findPairedNode: jest.fn((id: string) =>
            id === sidPaired
              ? Promise.resolve({
                  id,
                  pairedNodeId: 'pod-b',
                  pairedNodeUrl: peerUrl,
                  pairedCredential: null,
                  pairedCredentialAt: null,
                  connectedAt: new Date(),
                })
              : Promise.resolve(null),
          ),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) => {
            if (k === 'session.proxySecret') return SECRET;
            if (k === 'session.proxyTimeoutMs') return 5000;
            return d;
          }),
        } as never,
      );

      const mkCtx = (method: string, id: string, url: string) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
        };
        const req = {
          method,
          originalUrl: url,
          url,
          params: { sessionId: id },
          headers: { 'x-api-key': 'k-1' },
        };
        const ctx = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        return { ctx, next: { handle: jest.fn(() => of('local')) } };
      };

      // 1. Live-owner probe starts with old valid secret and suspends in flight.
      const liveCall1 = mkCtx('GET', sidLive, `/api/sessions/${sidLive}`);
      const liveP1 = interceptor.intercept(liveCall1.ctx, liveCall1.next);
      await onFirstProbe;

      // 2. Peer rotates secret; concurrent paired-node /start fails verification and bumps proofEpoch.
      peerSecret = 'rotated-secret-during-inflight-probe';
      const pairedCall = mkCtx('POST', sidPaired, `/api/sessions/${sidPaired}/start`);
      await expect(interceptor.intercept(pairedCall.ctx, pairedCall.next)).rejects.toThrow(
        /could not verify node 'pod-b'/,
      );

      // 3. Stale live-owner probe completes with old valid signature; must NOT forward or populate proofCache.
      releaseFirstProbe();
      await expect(liveP1).rejects.toThrow(/could not verify node 'pod-b'/);

      // 4. Subsequent live-owner request must re-probe and fail with 503 rather than reusing stale proofCache.
      const liveCall2 = mkCtx('GET', sidLive, `/api/sessions/${sidLive}`);
      await expect(interceptor.intercept(liveCall2.ctx, liveCall2.next)).rejects.toThrow(
        /could not verify node 'pod-b'/,
      );
      expect(probeCalls).toBe(4);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });

  it('evicts in-flight proof probes on invalidation so concurrent post-invalidation callers never forward credentials', async () => {
    const SECRET = 'shared-cluster-secret-for-inflight-eviction';
    let peerSecret = SECRET;
    let probeCalls = 0;
    let forwardedCalls = 0;
    let holdFirstProbe = true;
    let firstProbeEntered!: () => void;
    const onFirstProbe = new Promise<void>(resolve => (firstProbeEntered = resolve));
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>(resolve => (releaseFirstProbe = resolve));
    let peerUrl = '';

    const peer = http.createServer((req, res) => {
      if (req.url === '/api/health/live') {
        probeCalls += 1;
        const challenge = extractNodeProofChallenge(req.headers) ?? '';
        const proof = signNodeProof({ secret: peerSecret, challenge, nodeUrl: normalizeNodeUrl(peerUrl) });
        if (holdFirstProbe) {
          holdFirstProbe = false;
          firstProbeEntered();
          void firstProbeGate.then(() => {
            res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
            res.end(JSON.stringify({ status: 'ok' }));
          });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      forwardedCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const sidLive = '5f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a31';
      const sidPaired = '5f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a32';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        {} as never,
        {
          nodeId: 'pod-a',
          nodeUrl: 'http://pod-a:2785',
          findLiveOwner: jest.fn((id: string) =>
            id === sidLive ? Promise.resolve({ id, nodeId: 'pod-b', nodeUrl: peerUrl }) : Promise.resolve(null),
          ),
          findPairedNode: jest.fn((id: string) =>
            id === sidPaired
              ? Promise.resolve({
                  id,
                  pairedNodeId: 'pod-b',
                  pairedNodeUrl: peerUrl,
                  pairedCredential: null,
                  pairedCredentialAt: null,
                  connectedAt: new Date(),
                })
              : Promise.resolve(null),
          ),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) => {
            if (k === 'session.proxySecret') return SECRET;
            if (k === 'session.proxyTimeoutMs') return 5000;
            return d;
          }),
        } as never,
      );

      const mkCtx = (method: string, id: string, url: string) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
        };
        const req = {
          method,
          originalUrl: url,
          url,
          params: { sessionId: id },
          headers: { 'x-api-key': 'k-secret-caller' },
        };
        const ctx = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        return { ctx, next: { handle: jest.fn(() => of('local')) } };
      };

      // 1. Live-owner probe P1 starts before secret rotation and stays in flight.
      const liveCall1 = mkCtx('GET', sidLive, `/api/sessions/${sidLive}`);
      const liveP1 = interceptor.intercept(liveCall1.ctx, liveCall1.next);
      await onFirstProbe;

      // 2. Peer rotates secret; paired-node start fails proof and invalidates peer state.
      peerSecret = 'rotated-secret-during-inflight-probe';
      const pairedCall = mkCtx('POST', sidPaired, `/api/sessions/${sidPaired}/start`);
      await expect(interceptor.intercept(pairedCall.ctx, pairedCall.next)).rejects.toThrow(
        /could not verify node 'pod-b'/,
      );

      // 3. While P1 is STILL in flight, a post-invalidation live-owner request arrives.
      // It must run a fresh probe and reject immediately instead of coalescing onto P1.
      const liveCall2 = mkCtx('GET', sidLive, `/api/sessions/${sidLive}`);
      await expect(interceptor.intercept(liveCall2.ctx, liveCall2.next)).rejects.toThrow(
        /could not verify node 'pod-b'/,
      );
      expect(forwardedCalls).toBe(0);

      // 4. Stale P1 finishes with the pre-rotation signature; it must re-verify and reject too.
      releaseFirstProbe();
      await expect(liveP1).rejects.toThrow(/could not verify node 'pod-b'/);
      expect(forwardedCalls).toBe(0);
      expect(probeCalls).toBe(4);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });

  it('re-probes once and succeeds when a valid peer is invalidated mid-probe by a transient upstream 500', async () => {
    const SECRET = 'shared-cluster-secret-for-transient-500';
    let probeCalls = 0;
    let forwardedCalls = 0;
    let holdFirstProbe = true;
    let firstProbeEntered!: () => void;
    const onFirstProbe = new Promise<void>(resolve => (firstProbeEntered = resolve));
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>(resolve => (releaseFirstProbe = resolve));
    let peerUrl = '';

    const peer = http.createServer((req, res) => {
      if (req.url === '/api/health/live') {
        probeCalls += 1;
        const challenge = extractNodeProofChallenge(req.headers) ?? '';
        const proof = signNodeProof({ secret: SECRET, challenge, nodeUrl: normalizeNodeUrl(peerUrl) });
        if (holdFirstProbe) {
          holdFirstProbe = false;
          firstProbeEntered();
          void firstProbeGate.then(() => {
            res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
            res.end(JSON.stringify({ status: 'ok' }));
          });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      forwardedCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const sidLive = '6f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a31';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        {} as never,
        {
          nodeId: 'pod-a',
          nodeUrl: 'http://pod-a:2785',
          findLiveOwner: jest.fn().mockResolvedValue({ id: sidLive, nodeId: 'pod-b', nodeUrl: peerUrl }),
          findPairedNode: jest.fn().mockResolvedValue(null),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) => {
            if (k === 'session.proxySecret') return SECRET;
            if (k === 'session.proxyTimeoutMs') return 5000;
            return d;
          }),
        } as never,
      );

      const mkCtx = (url: string) => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
        };
        const req = {
          method: 'GET',
          originalUrl: url,
          url,
          params: { sessionId: sidLive },
          headers: { 'x-api-key': 'k-1' },
        };
        const ctx = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        return { ctx, next: { handle: jest.fn(() => of('local')) } };
      };

      const call1 = mkCtx(`/api/sessions/${sidLive}`);
      const p1 = interceptor.intercept(call1.ctx, call1.next);
      await onFirstProbe;

      // Simulate an in-flight transient upstream 500 invalidation while P1 is awaiting /api/health/live,
      // plus >256 unrelated invalidations to verify invalidation tracking never suffers LRU eviction aliasing.
      const internal = interceptor as unknown as {
        invalidateNodeProof(ownerNodeId: string, ownerNodeUrl: string, proxySecret: string): void;
      };
      internal.invalidateNodeProof('pod-b', peerUrl, SECRET);
      for (let i = 0; i < 300; i++) {
        internal.invalidateNodeProof(`other-${i}`, `http://10.0.0.1:${3000 + i}`, SECRET);
      }

      releaseFirstProbe();
      await p1;

      expect(probeCalls).toBe(2);
      expect(forwardedCalls).toBe(1);

      // The post-invalidation retry populated proofCache, so the next call reuses it without a 3rd probe.
      const call2 = mkCtx(`/api/sessions/${sidLive}`);
      await interceptor.intercept(call2.ctx, call2.next);
      expect(probeCalls).toBe(2);
      expect(forwardedCalls).toBe(2);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });

  it('re-verifies pre-invalidation coalesced waiters and fails closed if the retry probe is invalidated again', async () => {
    const SECRET = 'shared-cluster-secret-for-coalesced-stale';
    let probeCalls = 0;
    let forwardedCalls = 0;
    let peerUrl = '';
    const gates: Array<{ entered: () => void; release: () => void; onEntered: Promise<void>; gate: Promise<void> }> =
      [];
    for (let i = 0; i < 2; i++) {
      let entered!: () => void;
      let release!: () => void;
      const onEntered = new Promise<void>(resolve => (entered = resolve));
      const gate = new Promise<void>(resolve => (release = resolve));
      gates.push({ entered, release, onEntered, gate });
    }

    const peer = http.createServer((req, res) => {
      if (req.url === '/api/health/live') {
        const idx = probeCalls;
        probeCalls += 1;
        const challenge = extractNodeProofChallenge(req.headers) ?? '';
        const proof = signNodeProof({ secret: SECRET, challenge, nodeUrl: normalizeNodeUrl(peerUrl) });
        const slot = gates[idx];
        if (slot) {
          slot.entered();
          void slot.gate.then(() => {
            res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
            res.end(JSON.stringify({ status: 'ok' }));
          });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', [NODE_PROOF_HEADER]: proof });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      forwardedCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
    peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

    try {
      const sidLive = '7f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a31';
      const interceptor = new SessionProxyInterceptor(
        { getAllAndOverride: jest.fn().mockReturnValue(true) } as never,
        {} as never,
        {
          nodeId: 'pod-a',
          nodeUrl: 'http://pod-a:2785',
          findLiveOwner: jest.fn().mockResolvedValue({ id: sidLive, nodeId: 'pod-b', nodeUrl: peerUrl }),
          findPairedNode: jest.fn().mockResolvedValue(null),
        } as never,
        {
          get: jest.fn((k: string, d?: unknown) => {
            if (k === 'session.proxySecret') return SECRET;
            if (k === 'session.proxyTimeoutMs') return 5000;
            return d;
          }),
        } as never,
      );

      const mkCtx = () => {
        const res = {
          status: jest.fn().mockReturnThis(),
          setHeader: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
          send: jest.fn().mockReturnThis(),
          end: jest.fn().mockReturnThis(),
        };
        const req = {
          method: 'GET',
          originalUrl: `/api/sessions/${sidLive}`,
          url: `/api/sessions/${sidLive}`,
          params: { sessionId: sidLive },
          headers: { 'x-api-key': 'k-1' },
        };
        const ctx = {
          getType: () => 'http',
          getHandler: () => undefined,
          getClass: () => undefined,
          switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
        } as unknown as ExecutionContext;
        return { ctx, next: { handle: jest.fn(() => of('local')) } };
      };

      const internal = interceptor as unknown as {
        invalidateNodeProof(ownerNodeId: string, ownerNodeUrl: string, proxySecret: string): void;
      };

      // Two concurrent callers share probe #1 before invalidation.
      const c1 = mkCtx();
      const c2 = mkCtx();
      const p1 = interceptor.intercept(c1.ctx, c1.next);
      await gates[0].onEntered;
      const p2 = interceptor.intercept(c2.ctx, c2.next);
      // Wait a tick so p2 reaches proofInFlight.get(cacheKey).
      await new Promise(resolve => setImmediate(resolve));

      // First invalidation marks probe #1 stale; releasing it triggers retry probe #2 shared by both callers.
      internal.invalidateNodeProof('pod-b', peerUrl, SECRET);
      gates[0].release();
      await gates[1].onEntered;

      // Second invalidation marks retry probe #2 stale too; both callers must fail closed with 503 (no retry loop).
      internal.invalidateNodeProof('pod-b', peerUrl, SECRET);
      gates[1].release();

      await expect(p1).rejects.toThrow(/could not verify node 'pod-b'/);
      await expect(p2).rejects.toThrow(/could not verify node 'pod-b'/);
      expect(probeCalls).toBe(2);
      expect(forwardedCalls).toBe(0);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });
});

describe('SessionProxyInterceptor NestJS + Express 5 HTTP status relay', () => {
  const SID = '3f8d1c2a-4b6e-4f0d-9a7c-2e5b8d1f6a3c';

  const sendRawHttp = (
    baseUrl: string,
    method: string,
    reqPath: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
    new Promise((resolve, reject) => {
      const req = http.request(`${baseUrl}${reqPath}`, { method, headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      req.on('error', reject);
      req.end();
    });

  @Controller('api/sessions')
  class TestSessionsController {
    @Get(':sessionId')
    getOne(): { ok: boolean } {
      return { ok: true };
    }

    @Post(':sessionId/action')
    @HttpCode(201)
    doAction(): { ok: boolean } {
      return { ok: true };
    }

    @Delete(':sessionId')
    @HttpCode(204)
    remove(): void {}
  }

  it('forwards 200, 201, 204, 304 (upstream 304 and Express req.fresh), 404, and 500 through Express 5 without ERR_HTTP_HEADERS_SENT', async () => {
    const etag = '"session-v1"';
    const ownerServer = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ created: true }));
        return;
      }
      if (req.url?.includes('direct304=1')) {
        res.writeHead(304);
        res.end();
        return;
      }
      if (req.url?.includes('notfound=1')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 404, message: 'Not Found' }));
        return;
      }
      if (req.url?.includes('err500=1')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 500, message: 'Upstream failure' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', etag });
      res.end(JSON.stringify({ id: SID, status: 'READY' }));
    });
    await new Promise<void>(resolve => ownerServer.listen(0, '127.0.0.1', resolve));
    const ownerUrl = `http://127.0.0.1:${(ownerServer.address() as AddressInfo).port}`;

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);
    // Nest's own logger: its exception handler is what reports an answer sent twice.
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const moduleRef = await Test.createTestingModule({
      controllers: [TestSessionsController],
      providers: [
        { provide: APP_INTERCEPTOR, useClass: SessionProxyInterceptor },
        { provide: getRepositoryToken(Session, 'data'), useValue: { exists: jest.fn().mockResolvedValue(true) } },
        {
          provide: SessionOwnershipService,
          useValue: {
            nodeId: 'local-node',
            nodeUrl: 'http://127.0.0.1:2785',
            findLiveOwner: jest.fn().mockResolvedValue({
              id: SID,
              nodeId: 'peer-node',
              nodeUrl: ownerUrl,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            }),
            findPairedNode: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn((_k: string, d?: unknown) => d) } },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as http.Server;
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const r200 = await sendRawHttp(baseUrl, 'GET', `/api/sessions/${SID}`, { 'x-api-key': 'k' });
      expect(r200.status).toBe(200);
      expect(r200.headers['x-openwa-served-by']).toBe('peer-node');
      const computedEtag = r200.headers.etag;
      expect(typeof computedEtag).toBe('string');

      const r304Fresh = await sendRawHttp(baseUrl, 'GET', `/api/sessions/${SID}`, {
        'x-api-key': 'k',
        'if-none-match': String(computedEtag),
      });
      expect(r304Fresh.status).toBe(304);
      expect(r304Fresh.headers['x-openwa-served-by']).toBe('peer-node');
      expect(r304Fresh.body).toBe('');

      const r304Direct = await sendRawHttp(baseUrl, 'GET', `/api/sessions/${SID}?direct304=1`, { 'x-api-key': 'k' });
      expect(r304Direct.status).toBe(304);
      expect(r304Direct.headers['x-openwa-served-by']).toBe('peer-node');
      expect(r304Direct.body).toBe('');

      const r201 = await sendRawHttp(baseUrl, 'POST', `/api/sessions/${SID}/action`, { 'x-api-key': 'k' });
      expect(r201.status).toBe(201);
      expect(r201.headers['x-openwa-served-by']).toBe('peer-node');

      const r204 = await sendRawHttp(baseUrl, 'DELETE', `/api/sessions/${SID}`, { 'x-api-key': 'k' });
      expect(r204.status).toBe(204);
      expect(r204.headers['x-openwa-served-by']).toBe('peer-node');
      expect(r204.body).toBe('');

      const r404 = await sendRawHttp(baseUrl, 'GET', `/api/sessions/${SID}?notfound=1`, { 'x-api-key': 'k' });
      expect(r404.status).toBe(404);
      expect(r404.headers['x-openwa-served-by']).toBe('peer-node');

      const r500 = await sendRawHttp(baseUrl, 'GET', `/api/sessions/${SID}?err500=1`, { 'x-api-key': 'k' });
      expect(r500.status).toBe(500);
      expect(r500.headers['x-openwa-served-by']).toBe('peer-node');

      expect(uncaught).toEqual([]);
      expect(errorLogSpy).not.toHaveBeenCalled();
    } finally {
      process.off('uncaughtException', onUncaught);
      errorLogSpy.mockRestore();
      await app.close();
      ownerServer.closeAllConnections();
      await new Promise<void>(resolve => ownerServer.close(() => resolve()));
    }
  });
});
