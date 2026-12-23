import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  MisdirectedException,
  NestInterceptor,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Observable, of } from 'rxjs';
import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { Session } from './entities/session.entity';
import { SessionOwnershipService, normalizeNodeUrl } from './session-ownership.service';
import { credentialState, hasCurrentCredentials } from './session-credential-state';
import { EngineFactory } from '../../engine/engine.factory';
import { SESSION_SCOPED_KEY } from '../auth/decorators/auth.decorators';
import {
  BROWSER_SESSION_COOKIE_NAME,
  DASHBOARD_CSRF_HEADER,
  extractBrowserSessionCookie,
} from '../auth/browser-session.util';
import { presentedApiKey } from '../../common/security/bearer-token';
import {
  DEFAULT_FORWARDED_HOP_MAX_SKEW_MS,
  FORWARDED_HOP_HEADER,
  FORWARDED_HOP_TS_HEADER,
  NODE_PROOF_CHALLENGE_HEADER,
  NODE_PROOF_HEADER,
  extractNodeProofChallenge,
  signForwardedHop,
  signNodeProof,
  verifyForwardedHop,
  verifyNodeProof,
} from '../../common/security/inter-node-proxy-auth';
import { createLogger } from '../../common/services/logger.service';
import { getRequestId } from '../../common/services/request-context';
import { isCanceledStatement, isTransientDbError } from '../../common/utils/db-errors';
import { normalizeIp } from '../../common/utils/ip';
import { BODY_WIDTH_MESSAGES, exceededBodyWidth } from '../../common/validation/body-width';
import { isSharedMainDatabase } from '../../database/main-connection';

/**
 * The request headers a forwarded call carries over. Everything else is this hop's business.
 * content-type is handled alongside the forwarded body (raw wire bytes, form-encoded body, JSON,
 * or omitted on bodyless requests), and x-request-id is propagated from the active request context.
 * idempotency-key travels so the OWNER claims it: the claim is part of the request's meaning, not
 * of this hop.
 */
const FORWARDED_REQUEST_HEADERS = ['x-api-key', 'authorization', 'accept', 'idempotency-key'] as const;

/** The response headers relayed back. Deliberately short: hop-by-hop headers must not leak through. */
const RELAYED_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'x-content-type-options',
  // Tells the client the owner answered from a stored Idempotency-Key response, not a new send.
  'idempotent-replayed',
  // Throttle answers come from the OWNER's counters, so the client must be told what the owner
  // said: without these a forwarded 429 arrives with no indication of when to retry.
  // ProxyAwareThrottlerGuard sets the plain Retry-After that HTTP clients read; the base throttler
  // adds the per-tier Retry-After-<name> and X-RateLimit-* headers. All of them are relayed.
  'retry-after',
  'retry-after-short',
  'retry-after-medium',
  'retry-after-long',
  'x-ratelimit-limit-short',
  'x-ratelimit-remaining-short',
  'x-ratelimit-reset-short',
  'x-ratelimit-limit-medium',
  'x-ratelimit-remaining-medium',
  'x-ratelimit-reset-medium',
  'x-ratelimit-limit-long',
  'x-ratelimit-remaining-long',
  'x-ratelimit-reset-long',
] as const;

/**
 * Connection-stage failure codes: the owner never received the request, so nothing ran there and a
 * retry cannot repeat an action. Any other failure may come after the owner started acting on it.
 */
const NOT_DISPATCHED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Marks a request as already forwarded once. Whatever happens, it is never forwarded again. */
export const FORWARDED_HEADER = FORWARDED_HOP_HEADER;

/**
 * How much of the owner's answer is held whole before it is relayed. An ordinary JSON answer fits, and keeps the
 * all-or-nothing relay: a read that fails midway leaves no status or headers behind. A larger one, a media
 * download above all, is relayed as it arrives, because holding it would put a whole copy in memory for every
 * concurrent download through this node, which the owner itself does not do (it streams stored media).
 */
export const FORWARD_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * What was read ahead, then the rest of the owner's body. The read-ahead is let go as it is sent, so a slow client
 * does not keep it in memory for the whole transfer. The owner's request is cancelled if the relay stops early.
 */
async function* relayBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  held: Uint8Array[],
): AsyncGenerator<Uint8Array> {
  try {
    for (let chunk = held.shift(); chunk; chunk = held.shift()) yield chunk;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) yield chunk.value;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** TTL for cached peer membership proofs before re-probing /api/health/live. */
export const NODE_PROOF_CACHE_TTL_MS = 20_000;
/** Max peer proof entries retained in memory (LRU-bounded). */
export const NODE_PROOF_CACHE_MAX_ENTRIES = 256;
/** Probe timeout cap for inter-node membership proof checks. */
export const NODE_PROOF_TIMEOUT_MS = 3_000;

/** The longest delay a Node timer takes; a longer one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Matches requestContextMiddleware's client-supplied X-Request-ID validation so invalid headers never reach fetch(). */
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

interface ForwardPayload {
  body?: BodyInit;
  contentType?: string;
}

type NodeProofProbeOutcome = 'verified' | 'fallback' | 'unverified' | 'stale';

interface InFlightProofProbe {
  promise: Promise<NodeProofProbeOutcome>;
  invalidated: boolean;
}

function mediaTypeOf(contentType: string | undefined): string | undefined {
  return contentType?.split(';', 1)[0].trim().toLowerCase();
}

function appendFormValue(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined) return;
  if (value === null) {
    params.append(key, '');
    return;
  }
  if (Array.isArray(value)) {
    const allPrimitive = value.every(item => item === null || item === undefined || typeof item !== 'object');
    value.forEach((item, index) => appendFormValue(params, allPrimitive ? `${key}[]` : `${key}[${index}]`, item));
    return;
  }
  if (typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      appendFormValue(params, `${key}[${childKey}]`, childValue);
    }
    return;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    params.append(key, String(value));
  }
}

function serializeFormBody(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body === null || typeof body !== 'object') return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    appendFormValue(params, key, value);
  }
  return params.toString();
}

function prepareForwardPayload(request: Request): ForwardPayload {
  if (['GET', 'HEAD'].includes(request.method)) return {};

  if (request.body !== undefined) {
    const exceeded = exceededBodyWidth(request.body);
    if (exceeded) {
      throw new BadRequestException(BODY_WIDTH_MESSAGES[exceeded]);
    }
  }

  const rawContentType =
    typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined;
  const rawBody = (request as Request & { rawBody?: unknown }).rawBody;

  if (Buffer.isBuffer(rawBody) && rawBody.length > 0) {
    return {
      body: rawBody as unknown as BodyInit,
      contentType: rawContentType,
    };
  }

  if (request.method === 'DELETE') {
    if ((Buffer.isBuffer(rawBody) && rawBody.length === 0) || request.body === undefined || request.body === '') {
      return {};
    }
    const rawContentLength = request.headers['content-length'];
    const contentLength = rawContentLength !== undefined ? Number(rawContentLength) : Number.NaN;
    const hasTransferEncoding = Boolean(request.headers['transfer-encoding']);
    const explicitlyEmptyLength = !hasTransferEncoding && Number.isFinite(contentLength) && contentLength === 0;
    const hasExplicitBodyHeader =
      !explicitlyEmptyLength &&
      (Boolean(rawContentType) || (Number.isFinite(contentLength) && contentLength > 0) || hasTransferEncoding);
    const isEmptyDefaultObject =
      request.body !== null &&
      typeof request.body === 'object' &&
      !Array.isArray(request.body) &&
      Object.keys(request.body as Record<string, unknown>).length === 0;
    if (isEmptyDefaultObject && !hasExplicitBodyHeader) {
      return {};
    }
  }

  const mediaType = mediaTypeOf(rawContentType);
  if (
    !Buffer.isBuffer(rawBody) &&
    (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH')
  ) {
    const rawContentLength = request.headers['content-length'];
    const contentLength = rawContentLength !== undefined ? Number(rawContentLength) : Number.NaN;
    const hasTransferEncoding = Boolean(request.headers['transfer-encoding']);
    const hasUnreadBodyHeaders = (Number.isFinite(contentLength) && contentLength > 0) || hasTransferEncoding;
    const parsedSupportedType = mediaType === 'application/json' || mediaType === 'application/x-www-form-urlencoded';
    if (hasUnreadBodyHeaders && (request.body === undefined || !parsedSupportedType)) {
      throw new BadRequestException(
        'The request body was not read: send it as application/json or application/x-www-form-urlencoded, or send no body',
      );
    }
  }

  if (mediaType === 'application/x-www-form-urlencoded') {
    return {
      body: serializeFormBody(request.body),
      contentType: 'application/x-www-form-urlencoded; charset=utf-8',
    };
  }

  return {
    body: JSON.stringify(request.body ?? {}),
    contentType: 'application/json; charset=utf-8',
  };
}

/**
 * The URL to forward to: ALWAYS the owner's origin (under its NODE_URL path, if it has one),
 * carrying only the request's path and query.
 *
 * The request target is caller-controlled. HTTP/1.1 allows the absolute form
 * (`GET http://elsewhere/api/sessions/x HTTP/1.1`), Express matches the route for it, and
 * `req.originalUrl` then holds that absolute URI — where `new URL(originalUrl, base)` DISCARDS the
 * base entirely. Resolving that way would let an authenticated caller aim this node's forwarder at
 * any origin they choose and receive the response, with the credentials of the call attached: a
 * server-side request forgery that also exfiltrates the API key. Rebuilding from the owner's base
 * makes the origin structurally un-influenceable rather than merely validated.
 *
 * The rebuild carries the path and query only, and it does so through the URL setters rather than
 * `new URL(path, base)`: a `pathname` that begins with `//` (or that a control character re-parses
 * into) is a network-path reference, so `new URL('//elsewhere/x', base)` would resolve its authority
 * from the path and re-open the exact origin hijack this function exists to close. Assigning
 * `target.pathname` / `target.search` on a clone of the owner's origin never reinterprets the value
 * as an authority, so the host stays the owner's for every input. Routing cannot currently deliver
 * such a target (Express does not match a session route whose path starts with `//`), but the origin
 * must be un-influenceable by construction, not by the router's normalization holding.
 */
export function forwardTarget(originalUrl: string, ownerNodeUrl: string): string | undefined {
  let base: URL;
  try {
    base = new URL(ownerNodeUrl);
  } catch {
    return undefined;
  }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username || base.password) {
    return undefined;
  }
  const requested = new URL(originalUrl, base);
  const target = new URL(base.toString());
  let baseEnd = base.pathname.length;
  while (baseEnd > 0 && base.pathname.charCodeAt(baseEnd - 1) === 0x2f) baseEnd--;
  // Joined, not replaced: an owner behind a path-prefixed reverse proxy is reachable only under it.
  target.pathname = base.pathname.slice(0, baseEnd) + requested.pathname;
  target.search = requested.search;
  return target.toString();
}

function markResponseHandled(response: Response): void {
  if (!(response.headersSent || response.writableEnded || response.destroyed)) return;
  // NestJS's RouterExecutionContext calls ExpressAdapter.reply(res, undefined, httpStatusCode)
  // whenever an interceptor completes with of(undefined), which runs res.status(...) and
  // res.send(). Express 5's res.send() throws ERR_HTTP_HEADERS_SENT on 204/304/req.fresh after
  // response.end() has already sent headers.
  const noop = () => response;
  response.status = noop as Response['status'];
  response.send = noop as Response['send'];
}

function sanitizeNodeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.username && !parsed.password) return rawUrl;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '<invalid-url>';
  }
}

/**
 * Routes a session-scoped request to the node hosting the session's engine.
 *
 * The ownership lease records WHERE each session runs; this is the piece that acts on it: a request
 * landing on the wrong node — a load balancer round-robining across replicas knows nothing about
 * session placement — is forwarded to the owner's `nodeUrl` and the owner's response is relayed
 * back. Interceptor rather than middleware so it runs AFTER the API-key guard: a node only spends
 * outbound work on requests that authenticated here first (the owner authenticates them again
 * against its own key store; API keys live in each node's main SQLite file and are not shared).
 *
 * Entirely inert unless the operator configured routing: without NODE_URL on this node the
 * interceptor never even looks up the session, so single-node deployments pay nothing.
 *
 * Deliberate decisions:
 * - A LAPSED owner does not forward: the session is adoptable, and the local node handling the
 *   request (a POST /start claims it here) is the takeover semantic, not an error.
 * - A live owner WITHOUT a nodeUrl cannot be reached; the request proceeds locally. Start, stop and
 *   delete answer 409 "running on another node"; logout, force-kill and every engine route answer
 *   their own 400 for a session not started here (docs/13 lists the answers).
 * - One hop only: a forwarded request is never forwarded again (FORWARDED_HEADER). The marker is
 *   client-settable, so it is verified rather than trusted: a marked request that still lands on a
 *   live non-owner — forged, or ownership moved mid-flight — is refused with a retryable 409
 *   instead of executed against a node with no engine.
 */
@Injectable()
export class SessionProxyInterceptor implements NestInterceptor {
  private readonly logger = createLogger('SessionProxyInterceptor');
  private readonly proofCache = new Map<string, number>();
  private readonly proofInFlight = new Map<string, InFlightProofProbe>();
  private readonly activeProofProbes = new Map<string, Set<InFlightProofProbe>>();

  constructor(
    private readonly reflector: Reflector,
    @InjectRepository(Session, 'data')
    private readonly sessions: Repository<Session>,
    @Optional()
    private readonly ownership?: SessionOwnershipService,
    @Optional()
    private readonly configService?: ConfigService,
    @Optional()
    private readonly engineFactory?: EngineFactory,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http' || !this.ownership) return next.handle();
    // Routing is opt-in per deployment: a node that never announced its own URL is not part of a
    // routed topology, and the per-request ownership lookup would be pure overhead.
    if (!this.ownership.nodeUrl) return next.handle();

    const request = context.switchToHttp().getRequest<Request>();
    const proxySecret = this.resolveProxySecret();
    const proofChallenge = this.isNodeProofProbeRoute(request) ? extractNodeProofChallenge(request.headers) : undefined;
    if (proofChallenge && proxySecret) {
      const normalizedOwnUrl = normalizeNodeUrl(this.ownership.nodeUrl);
      if (normalizedOwnUrl && !/[\r\n\0]/.test(normalizedOwnUrl)) {
        const response = context.switchToHttp().getResponse<Response | undefined>();
        response?.setHeader(
          NODE_PROOF_HEADER,
          signNodeProof({ secret: proxySecret, challenge: proofChallenge, nodeUrl: normalizedOwnUrl }),
        );
        response?.setHeader('Cache-Control', 'no-store');
      }
    }

    const sessionId = this.sessionIdOf(context, request);
    // An import keeps any safe key as a session id, so a non-UUID id can name a routed session. `sessions.id`
    // is varchar on both dialects, so such an id is looked up like any other; only a NUL byte would make
    // PostgreSQL fail the query, and no id carries one.
    if (!sessionId || sessionId.includes('\0')) return next.handle();

    let owner: Pick<Session, 'id' | 'nodeId' | 'nodeUrl' | 'leaseExpiresAt'> | null;
    try {
      owner = await this.ownership.findLiveOwner(sessionId);
    } catch (error) {
      // This lookup is the first statement of every session request on a routed node. A database that cannot serve it
      // for the moment (isTransientDbError: a lost, refused or timed-out connection, a failed host lookup, a lock or a
      // deadlock, a connection limit, a database starting up or shutting down; isCanceledStatement: a statement PostgreSQL canceled
      // on its time limit) has done nothing yet, so it answers the retryable 503 that a start, stop or delete answers
      // for its own checks, which a 500 from here would hide. Any other failure is a fault and stays one.
      if (!(isTransientDbError(error) || isCanceledStatement(error))) throw error;
      this.logger.warn('Could not look up the owner of a session; nothing was routed or run', {
        sessionId,
        action: 'session_owner_lookup_failed',
        error: error instanceof Error ? error.message : String(error),
      });
      throw new ServiceUnavailableException(`Session ${sessionId} could not be routed; nothing was done, retry`);
    }
    const hasLiveOwner = owner?.nodeId != null;

    let targetNodeId: string | undefined;
    let targetNodeUrl: string | undefined;
    let fallbackIfNotDispatched = false;
    let paired: Pick<
      Session,
      'id' | 'pairedNodeId' | 'pairedNodeUrl' | 'pairedCredential' | 'pairedCredentialAt' | 'connectedAt'
    > | null = null;

    if (hasLiveOwner) {
      if (owner!.nodeId === this.ownership.nodeId) return next.handle();
      targetNodeId = owner!.nodeId!;
      targetNodeUrl = owner!.nodeUrl ?? undefined;
    } else if (this.isPairedNodeRoute(request, sessionId)) {
      try {
        paired = await this.ownership.findPairedNode(sessionId);
      } catch (error) {
        if (!(isTransientDbError(error) || isCanceledStatement(error))) throw error;
        this.logger.warn('Could not look up the paired node of a session; nothing was routed or run', {
          sessionId,
          action: 'session_paired_lookup_failed',
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ServiceUnavailableException(`Session ${sessionId} could not be routed; nothing was done, retry`);
      }
      if (!paired?.pairedNodeId || paired.pairedNodeId === this.ownership.nodeId || !paired.pairedNodeUrl) {
        return next.handle();
      }
      targetNodeId = paired.pairedNodeId;
      targetNodeUrl = paired.pairedNodeUrl;
      fallbackIfNotDispatched = true;
    } else {
      return next.handle();
    }

    const locationPhrase = fallbackIfNotDispatched ? 'is hosted on another node' : 'is running on another node';

    // One hop only, never "execute anywhere": the hop marker is client-settable, so a request
    // marked forwarded that still lands on a non-owner (forged header, or ownership moved
    // mid-flight) is refused rather than run here unless this node is the paired target URL and
    // holds local credentials. A retry re-routes against fresh ownership data.
    if (request.headers[FORWARDED_HEADER]) {
      if (fallbackIfNotDispatched) {
        const secret = this.resolveProxySecret();
        if (
          secret &&
          !verifyForwardedHop({
            secret,
            headers: request.headers,
            method: request.method,
            path: request.originalUrl || request.url,
          })
        ) {
          this.logger.warn('Refused forwarded paired-node request with unverified hop headers', {
            sessionId,
            action: 'session_forward_hop_unverified',
            reason: this.hopVerificationFailureReason(request.headers),
          });
          throw new ConflictException(`Session ${sessionId} ${locationPhrase}`);
        }
        if (
          normalizeNodeUrl(targetNodeUrl!) === normalizeNodeUrl(this.ownership.nodeUrl) &&
          hasCurrentCredentials(this.engineFactory, sessionId, paired!)
        ) {
          return next.handle();
        }
        throw new MisdirectedException(`Session ${sessionId} is not hosted on this node; nothing was done`);
      }
      throw new ConflictException(`Session ${sessionId} ${locationPhrase}`);
    }

    if (!targetNodeUrl) return next.handle();

    // Browser sessions are node-local on SQLite (main.sqlite), so forwarding a cookie-only request
    // would fail unauthenticated on the peer. When MAIN_DATABASE_TYPE=postgres, browser_sessions
    // live in the shared PostgreSQL main DB, so the peer validates the same session cookie.
    const sharedMainDb = this.configService ? isSharedMainDatabase(this.configService) : false;
    const isCookieAuthenticated =
      !presentedApiKey(request.headers) &&
      Boolean(
        (request as Request & { browserSessionId?: string }).browserSessionId ||
        extractBrowserSessionCookie(request.headers.cookie),
      );
    if (isCookieAuthenticated && !sharedMainDb) {
      throw new ConflictException(
        `Session ${sessionId} ${locationPhrase}; browser sessions are node-local, so connect directly to that node or authenticate with an API key header.`,
      );
    }

    const response = context.switchToHttp().getResponse<Response>();
    let result: { outcome: 'relayed'; status?: number } | { outcome: 'fallback' };
    if (proxySecret) {
      const probeOutcome = await this.provePairedNode(sessionId, targetNodeId, targetNodeUrl, proxySecret, {
        // Paired-node forwards (POST /start, DELETE on stopped sessions) are low-frequency
        // lifecycle operations and always verify peer membership fresh so a peer restarted with
        // a different secret or wrong NODE_URL is rejected immediately instead of reusing a
        // cached live-owner proof.
        useCache: !fallbackIfNotDispatched,
      });
      if (probeOutcome === 'fallback') {
        if (!fallbackIfNotDispatched) {
          throw new ServiceUnavailableException(
            `Session ${sessionId} is hosted on node '${targetNodeId}', which could not be verified; nothing was done, retry`,
          );
        }
        result = { outcome: 'fallback' };
      } else {
        result = await this.forward(
          request,
          response,
          targetNodeId,
          targetNodeUrl,
          sharedMainDb && isCookieAuthenticated,
          {
            fallbackIfNotDispatched,
          },
        );
      }
    } else {
      result = await this.forward(
        request,
        response,
        targetNodeId,
        targetNodeUrl,
        sharedMainDb && isCookieAuthenticated,
        { fallbackIfNotDispatched },
      );
    }
    if (result.outcome === 'fallback') {
      if (!fallbackIfNotDispatched) {
        throw new ServiceUnavailableException(
          `Session ${sessionId} is hosted on node '${targetNodeId}', which could not be reached; nothing was done, retry`,
        );
      }
      if (request.method.toUpperCase() === 'DELETE') {
        if (paired && credentialState(this.engineFactory, sessionId, paired) === 'current') {
          return next.handle();
        }
        throw new ServiceUnavailableException(
          `Session ${sessionId} has stored credentials on node '${targetNodeId}', which could not be reached; nothing was deleted. Retry once it is back; if it is gone for good, start the session with relink=true on a live node, then delete it, and remove that node's session directory and the old linked device by hand`,
        );
      }
      return next.handle();
    }
    markResponseHandled(response);
    if (
      this.engineFactory &&
      result.status !== undefined &&
      result.status >= 200 &&
      result.status < 300 &&
      this.isSessionDeleteRoute(request, sessionId)
    ) {
      let stillExists = true;
      try {
        if (typeof this.sessions?.exists === 'function') {
          stillExists = await this.sessions.exists({ where: { id: sessionId } });
        }
      } catch {
        stillExists = true;
      }
      if (!stillExists) {
        await this.engineFactory.purgeSessionData(sessionId).catch(error => {
          this.logger.warn('Failed to purge local session data after forwarded delete', {
            sessionId,
            action: 'forwarded_delete_purge_failed',
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    // The response has been written and ended here, and markResponseHandled prevents Nest's
    // trailing ExpressAdapter.reply() from calling res.send() again. Emit undefined rather than
    // completing empty: Nest resolves an interceptor's observable with `lastValueFrom`, which
    // rejects on EMPTY (EmptyError) and logs an ERROR stack for a succeeded forward.
    return of(undefined);
  }

  private parseRouteSegments(request: Request): { method: string; parsed: URL; segments: string[] } | null {
    const method = request.method.toUpperCase();
    let parsed: URL;
    try {
      parsed = new URL(request.originalUrl || request.url || '/', 'http://localhost');
    } catch {
      return null;
    }
    const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
    return { method, parsed, segments };
  }

  private decodeSegment(segment: string): string {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  private isNodeProofProbeRoute(request: Request): boolean {
    const route = this.parseRouteSegments(request);
    if (!route || route.method !== 'GET') return false;
    const path = route.segments.map(segment => segment.toLowerCase()).join('/');
    return path === 'api/health/live' || path === 'health/live';
  }

  /** True for `DELETE .../sessions/:id` itself (never sub-resource deletes like `/labels/:id`). */
  private isSessionDeleteRoute(request: Request, sessionId: string): boolean {
    const route = this.parseRouteSegments(request);
    if (!route || route.method !== 'DELETE') return false;
    const { segments } = route;
    return (
      segments.length >= 2 &&
      segments[segments.length - 2].toLowerCase() === 'sessions' &&
      this.decodeSegment(segments[segments.length - 1]) === sessionId
    );
  }

  /**
   * True for POST /sessions/:id/start (without relink=true) and DELETE /sessions/:id, the two
   * operations that act on a stopped or unowned session's local auth volume and should route to
   * its paired node when reachable.
   */
  private isPairedNodeRoute(request: Request, sessionId: string): boolean {
    const route = this.parseRouteSegments(request);
    if (!route) return false;
    const { method, parsed, segments } = route;
    if (method === 'DELETE') {
      return (
        segments.length >= 2 &&
        segments[segments.length - 2].toLowerCase() === 'sessions' &&
        this.decodeSegment(segments[segments.length - 1]) === sessionId
      );
    }
    if (method !== 'POST') return false;
    const isStart =
      segments.length >= 3 &&
      segments[segments.length - 3].toLowerCase() === 'sessions' &&
      this.decodeSegment(segments[segments.length - 2]) === sessionId &&
      segments[segments.length - 1].toLowerCase() === 'start';
    if (!isStart) return false;
    const relink = parsed.searchParams.get('relink')?.trim().toLowerCase();
    return relink !== 'true' && relink !== '1';
  }

  private sessionIdOf(context: ExecutionContext, request: Request): string | undefined {
    const params = (request.params ?? {}) as Record<string, string | undefined>;
    if (params.sessionId) return params.sessionId;
    const sessionScoped = this.reflector.getAllAndOverride<boolean>(SESSION_SCOPED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    return sessionScoped ? params.id : undefined;
  }

  private async forward(
    request: Request,
    response: Response,
    ownerNodeId: string,
    ownerNodeUrl: string,
    forwardBrowserCookie = false,
    options: { fallbackIfNotDispatched?: boolean } = {},
  ): Promise<{ outcome: 'relayed'; status?: number } | { outcome: 'fallback' }> {
    const timeoutMs = this.configService?.get<number>('session.proxyTimeoutMs', 60_000) ?? 60_000;

    const payload = prepareForwardPayload(request);
    const nodeId = this.ownership?.nodeId ?? '1';
    const proxySecret = this.resolveProxySecret();
    // Client-supplied hop markers and signature headers are never copied from request.headers.
    // Always write our own nodeId and, when SESSION_PROXY_SECRET is set, sign the normalized
    // unprefixed request path (${requested.pathname}${requested.search}) matching what the owner's
    // ProxyAwareThrottlerGuard verifies against req.originalUrl behind a reverse proxy.
    const headers: Record<string, string> = { [FORWARDED_HEADER]: nodeId };
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    if (forwardBrowserCookie) {
      // Forward only the OpenWA browser-session cookie (strip unrelated domain cookies) plus the
      // dashboard CSRF header so mutating cookie-authenticated requests pass ApiKeyGuard on the owner.
      const cookieToken = extractBrowserSessionCookie(request.headers.cookie);
      if (cookieToken) {
        headers['cookie'] = `${BROWSER_SESSION_COOKIE_NAME}=${encodeURIComponent(cookieToken)}`;
      }
      const csrfHeader = request.headers[DASHBOARD_CSRF_HEADER];
      if (typeof csrfHeader === 'string') {
        headers[DASHBOARD_CSRF_HEADER] = csrfHeader;
      }
    }
    const rawHeaderRequestId =
      typeof request.headers['x-request-id'] === 'string' ? request.headers['x-request-id'] : undefined;
    const headerRequestId =
      rawHeaderRequestId && CLIENT_REQUEST_ID_PATTERN.test(rawHeaderRequestId) ? rawHeaderRequestId : undefined;
    const requestId = getRequestId() ?? headerRequestId;
    if (requestId) headers['x-request-id'] = requestId;
    if (payload.contentType) headers['content-type'] = payload.contentType;

    // The owner re-authenticates the forwarded call (allowedIps) and throttles per client IP, so
    // the chain must carry what this hop observed — without it every forwarded call shows up as
    // THIS node's address. Standard proxy behavior: relay the inbound chain, append the immediate
    // peer. The owner only honors the chain when this node is in its TRUSTED_PROXIES (docs/13).
    const inbound = request.headers['x-forwarded-for'];
    const inboundChain = Array.isArray(inbound) ? inbound.join(', ') : inbound;
    const observedPeer = normalizeIp(request.socket?.remoteAddress || request.ip || '');
    if (observedPeer) {
      headers['x-forwarded-for'] = inboundChain ? `${inboundChain}, ${observedPeer}` : observedPeer;
    }

    // Aborted when the time runs out, named like AbortSignal.timeout's reason so a timeout is still told from a broken
    // connection below, and when the client leaves while a large answer is being relayed.
    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new DOMException(`No answer within ${timeoutMs}ms`, 'TimeoutError')),
      Math.min(timeoutMs, MAX_TIMER_MS),
    );
    let target: string | undefined;
    try {
      // Inside the try: a NODE_URL that is not a usable absolute URL makes this throw, and that is
      // an unreachable-owner condition (the 503 below names the node and the setting), not a 500
      // on a request that had nothing wrong with it. Boot validation rejects such a value too.
      const rawPath = request.originalUrl || request.url || '/';
      const validatedTarget = forwardTarget(rawPath, ownerNodeUrl);
      if (!validatedTarget) {
        throw new TypeError('Invalid or unsupported owner node URL');
      }
      const ownerBase = new URL(ownerNodeUrl);
      const requested = new URL(rawPath, ownerBase);
      target = validatedTarget;
      if (proxySecret) {
        Object.assign(
          headers,
          signForwardedHop({
            secret: proxySecret,
            nodeId,
            method: request.method,
            path: `${requested.pathname}${requested.search}`,
          }),
        );
      }
      const upstream = await fetch(target, {
        method: request.method,
        headers,
        body: payload.body,
        signal: abort.signal,
        redirect: 'manual',
      });
      if (
        proxySecret &&
        (upstream.status >= 500 || upstream.status === 401 || upstream.status === 409 || upstream.status === 421)
      ) {
        this.invalidateNodeProof(ownerNodeId, ownerNodeUrl, proxySecret);
      }
      if (options.fallbackIfNotDispatched && upstream.status === 421) {
        await upstream.body?.cancel().catch(() => undefined);
        return { outcome: 'fallback' };
      }
      // Read up to the ceiling before touching the response, so a read that fails midway leaves no
      // relayed status or headers behind on the error answer below.
      const reader = upstream.body?.getReader();
      const held: Uint8Array[] = [];
      let heldBytes = 0;
      let ended = !reader;
      while (reader && !ended && heldBytes <= FORWARD_BUFFER_LIMIT_BYTES) {
        const chunk = await reader.read();
        if (chunk.done) {
          ended = true;
        } else {
          held.push(chunk.value);
          heldBytes += chunk.value.byteLength;
        }
      }

      response.status(upstream.status);
      for (const name of RELAYED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) response.setHeader(name, value);
      }
      response.setHeader('x-openwa-served-by', ownerNodeId);
      if (ended || !reader) {
        const body = Buffer.concat(held);
        if (body.length > 0) response.send(body);
        else response.end();
        return { outcome: 'relayed', status: upstream.status };
      }

      // Too large to hold: the rest is relayed as it arrives, with the reader paused while the client is slow. The time
      // limit covered getting this far; a slow client must not be cut by it, and an owner that stops sending is ended
      // by the dispatcher's own idle limit. The owner's length is kept so a short body cannot pass for the whole one,
      // unless fetch decoded the body, when it no longer describes the bytes.
      clearTimeout(timer);
      if (response.destroyed) {
        // The client left while the answer was being read: only the owner's request is left to let go.
        await reader.cancel().catch(() => undefined);
        return { outcome: 'relayed', status: upstream.status };
      }
      const length = upstream.headers.get('content-length');
      if (length && !upstream.headers.has('content-encoding')) response.setHeader('content-length', length);
      response.once('close', () => abort.abort());
      await pipeline(relayBody(reader, held), response);
      return { outcome: 'relayed', status: upstream.status };
    } catch (error) {
      // Duck-typed rather than `instanceof`: fetch rejects with a DOMException on timeout, and its
      // errors are not guaranteed to share this context's Error class.
      const failure = (error ?? {}) as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
      const code = failure.cause?.code;
      const clientAbortedMidStream =
        response.headersSent && (abort.signal.aborted || failure.code === 'ERR_STREAM_PREMATURE_CLOSE');
      if (proxySecret && !clientAbortedMidStream) {
        this.invalidateNodeProof(ownerNodeId, ownerNodeUrl, proxySecret);
      }
      // The answer had begun (status and bytes are out): nothing honest is left to say, so the connection is cut and a
      // short body cannot pass for the whole one. A client that left is no failure of the owner. The response closing
      // aborts the fetch and the timer is cleared by now, so an aborted signal here can only mean that. It is judged by
      // that state, not by the error: pipeline reports a client that leaves while the next chunk is awaited as an
      // AggregateError, which no check of the error's shape would recognise.
      if (response.headersSent) {
        if (!abort.signal.aborted && failure.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          this.logger.warn(`Forwarding to session owner '${ownerNodeId}' broke after the answer began`, {
            ownerNodeUrl: sanitizeNodeUrlForLog(ownerNodeUrl),
            error: error instanceof Error ? error.message : String(error),
            cause: code,
          });
        }
        response.destroy();
        return { outcome: 'relayed' };
      }
      // fetch reports every network failure as 'fetch failed'; the cause code (a TLS certificate
      // error, a DNS failure) is what tells the operator what went wrong.
      this.logger.warn(`Forwarding to session owner '${ownerNodeId}' failed`, {
        ownerNodeUrl: sanitizeNodeUrlForLog(ownerNodeUrl),
        error: error instanceof Error ? error.message : String(error),
        cause: code,
      });
      if (target === undefined || (typeof code === 'string' && NOT_DISPATCHED_CODES.has(code))) {
        if (options.fallbackIfNotDispatched) {
          return { outcome: 'fallback' };
        }
        // Nothing reached the owner: 503 is the honest, retryable answer.
        response.status(503).json({
          statusCode: 503,
          message:
            `this session is hosted on node '${ownerNodeId}', which could not be reached from this node; ` +
            'check that the owner node is running and its NODE_URL is reachable by peer nodes (not localhost or 127.0.0.1 in multi-node clusters)',
          error: 'Service Unavailable',
        });
        return { outcome: 'relayed', status: 503 };
      }
      // Anything else may have happened after the request was sent (an unlisted error such as a TLS
      // handshake failure happens before it, but cannot be told apart), so the owner may have acted
      // on it. Never 503 here: clients treat 503 as declined-before-acting and replay non-idempotent
      // sends on it.
      const timedOut = failure.name === 'TimeoutError' || failure.name === 'AbortError';
      const status = timedOut ? 504 : 502;
      response.status(status).json({
        statusCode: status,
        message: timedOut
          ? `node '${ownerNodeId}', which hosts this session, did not answer within ${timeoutMs}ms; ` +
            'the request may still have been carried out there'
          : `forwarding to node '${ownerNodeId}', which hosts this session, failed, possibly after the request ` +
            'was sent; it may have been carried out there, check the owner node and its NODE_URL',
        error: timedOut ? 'Gateway Timeout' : 'Bad Gateway',
      });
      return { outcome: 'relayed', status };
    } finally {
      clearTimeout(timer);
    }
  }

  private proofCacheKey(ownerNodeId: string, ownerNodeUrl: string, proxySecret: string): string {
    const normalizedUrl = normalizeNodeUrl(ownerNodeUrl);
    const secretDigest = createHash('sha256').update(proxySecret).digest('hex');
    return JSON.stringify([normalizedUrl, ownerNodeId, secretDigest]);
  }

  private hasCachedNodeProof(key: string): boolean {
    const expiresAt = this.proofCache.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.proofCache.delete(key);
      return false;
    }
    this.proofCache.delete(key);
    this.proofCache.set(key, expiresAt);
    return true;
  }

  private cacheNodeProof(key: string): void {
    this.proofCache.delete(key);
    while (this.proofCache.size >= NODE_PROOF_CACHE_MAX_ENTRIES) {
      const oldest = this.proofCache.keys().next().value;
      if (oldest === undefined) break;
      this.proofCache.delete(oldest);
    }
    this.proofCache.set(key, Date.now() + NODE_PROOF_CACHE_TTL_MS);
  }

  private invalidatePeerProof(key: string): void {
    this.proofCache.delete(key);
    this.proofInFlight.delete(key);
    const active = this.activeProofProbes.get(key);
    if (active) {
      for (const probe of active) {
        probe.invalidated = true;
      }
    }
  }

  private invalidateNodeProof(ownerNodeId: string, ownerNodeUrl: string, proxySecret: string): void {
    this.invalidatePeerProof(this.proofCacheKey(ownerNodeId, ownerNodeUrl, proxySecret));
  }

  private async provePairedNode(
    sessionId: string,
    ownerNodeId: string,
    ownerNodeUrl: string,
    proxySecret: string,
    options: { useCache?: boolean; retried?: boolean } = {},
  ): Promise<'verified' | 'fallback'> {
    const useCache = options.useCache !== false;
    const retried = options.retried === true;
    const normalizedUrl = normalizeNodeUrl(ownerNodeUrl);
    const probeTarget = forwardTarget('/api/health/live', normalizedUrl);
    if (!probeTarget) {
      this.logger.warn(`Paired-node probe target for '${ownerNodeId}' is invalid; falling back`, {
        sessionId,
        ownerNodeId,
        ownerNodeUrl: sanitizeNodeUrlForLog(ownerNodeUrl),
      });
      return 'fallback';
    }

    const cacheKey = this.proofCacheKey(ownerNodeId, normalizedUrl, proxySecret);
    if (useCache && this.hasCachedNodeProof(cacheKey)) {
      return 'verified';
    }

    const unverifiedMessage =
      `Session ${sessionId} could not verify node '${ownerNodeId}'; nothing was done; ` +
      'check that NODE_URL matches the peer node and every node runs this release with the same SESSION_PROXY_SECRET';

    const existingProbe = useCache ? this.proofInFlight.get(cacheKey) : undefined;
    if (existingProbe) {
      const rawOutcome = await existingProbe.promise;
      const outcome = rawOutcome === 'verified' && existingProbe.invalidated ? 'stale' : rawOutcome;
      if (outcome === 'stale') {
        if (!retried) {
          return this.provePairedNode(sessionId, ownerNodeId, ownerNodeUrl, proxySecret, {
            useCache,
            retried: true,
          });
        }
        throw new ServiceUnavailableException(unverifiedMessage);
      }
      if (outcome === 'unverified') {
        throw new ServiceUnavailableException(unverifiedMessage);
      }
      return outcome;
    }

    const probe: InFlightProofProbe = {
      promise: undefined as unknown as Promise<NodeProofProbeOutcome>,
      invalidated: false,
    };
    let activeForKey = this.activeProofProbes.get(cacheKey);
    if (!activeForKey) {
      activeForKey = new Set();
      this.activeProofProbes.set(cacheKey, activeForKey);
    }
    activeForKey.add(probe);

    const probePromise = (async (): Promise<NodeProofProbeOutcome> => {
      const configuredTimeout = this.configService?.get<number>('session.proxyTimeoutMs', 60_000) ?? 60_000;
      const timeoutMs = Math.min(configuredTimeout, NODE_PROOF_TIMEOUT_MS, MAX_TIMER_MS);
      const challenge = randomBytes(32).toString('hex');
      const abort = new AbortController();
      const timer = setTimeout(
        () => abort.abort(new DOMException(`No answer within ${timeoutMs}ms`, 'TimeoutError')),
        timeoutMs,
      );
      try {
        const probeResponse = await fetch(probeTarget, {
          method: 'GET',
          headers: { [NODE_PROOF_CHALLENGE_HEADER]: challenge },
          signal: abort.signal,
          redirect: 'manual',
        });
        await probeResponse.body?.cancel().catch(() => undefined);

        const proof = probeResponse.headers.get(NODE_PROOF_HEADER);
        const valid =
          probeResponse.status === 200 &&
          verifyNodeProof({
            secret: proxySecret,
            challenge,
            nodeUrl: normalizedUrl,
            proof,
          });
        if (!valid) {
          this.invalidatePeerProof(cacheKey);
          this.logger.warn(
            `Paired node '${ownerNodeId}' answered the membership probe without a valid proof; nothing was forwarded`,
            {
              sessionId,
              action: 'paired_node_proof_failed',
              status: probeResponse.status,
              ownerNodeId,
              ownerNodeUrl: sanitizeNodeUrlForLog(normalizedUrl),
            },
          );
          return 'unverified';
        }
        if (probe.invalidated) {
          return 'stale';
        }
        this.cacheNodeProof(cacheKey);
        return 'verified';
      } catch (error) {
        this.invalidatePeerProof(cacheKey);
        const failure = (error ?? {}) as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
        const code =
          typeof failure.cause?.code === 'string'
            ? failure.cause.code
            : typeof failure.code === 'string'
              ? failure.code
              : undefined;
        if (code && NOT_DISPATCHED_CODES.has(code)) {
          this.logger.warn(`Paired node '${ownerNodeId}' could not be reached for membership probe`, {
            sessionId,
            ownerNodeId,
            ownerNodeUrl: sanitizeNodeUrlForLog(normalizedUrl),
            error: error instanceof Error ? error.message : String(error),
            cause: code,
          });
          return 'fallback';
        }
        this.logger.warn(
          `Membership probe to paired node '${ownerNodeId}' failed without a valid proof; nothing was forwarded`,
          {
            sessionId,
            action: 'paired_node_proof_failed',
            ownerNodeId,
            ownerNodeUrl: sanitizeNodeUrlForLog(normalizedUrl),
            error: error instanceof Error ? error.message : String(error),
            cause: code,
          },
        );
        return 'unverified';
      } finally {
        clearTimeout(timer);
      }
    })();

    probe.promise = probePromise;
    if (useCache) {
      this.proofInFlight.set(cacheKey, probe);
    }
    let rawOutcome: NodeProofProbeOutcome;
    try {
      rawOutcome = await probePromise;
    } finally {
      activeForKey.delete(probe);
      if (activeForKey.size === 0 && this.activeProofProbes.get(cacheKey) === activeForKey) {
        this.activeProofProbes.delete(cacheKey);
      }
      if (useCache && this.proofInFlight.get(cacheKey) === probe) {
        this.proofInFlight.delete(cacheKey);
      }
    }
    const outcome = rawOutcome === 'verified' && probe.invalidated ? 'stale' : rawOutcome;
    if (outcome === 'stale') {
      if (!retried) {
        return this.provePairedNode(sessionId, ownerNodeId, ownerNodeUrl, proxySecret, {
          useCache,
          retried: true,
        });
      }
      throw new ServiceUnavailableException(unverifiedMessage);
    }
    if (outcome === 'unverified') {
      throw new ServiceUnavailableException(unverifiedMessage);
    }
    return outcome;
  }

  private resolveProxySecret(): string | undefined {
    const raw = this.configService?.get<unknown>('session.proxySecret');
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
  }

  private hopVerificationFailureReason(headers: Request['headers']): 'skew' | 'signature' {
    let rawTs: string | undefined;
    let count = 0;
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== FORWARDED_HOP_TS_HEADER) continue;
      count++;
      if (count > 1 || typeof value !== 'string') {
        rawTs = undefined;
        break;
      }
      rawTs = value;
    }
    if (rawTs && /^\d+$/.test(rawTs)) {
      const ts = Number(rawTs);
      if (Number.isSafeInteger(ts) && Math.abs(Date.now() - ts) > DEFAULT_FORWARDED_HOP_MAX_SKEW_MS) {
        return 'skew';
      }
    }
    return 'signature';
  }
}
