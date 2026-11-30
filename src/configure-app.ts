import { BadRequestException, INestApplication, Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import helmet from 'helmet';
import { Request, Response, NextFunction, json, urlencoded } from 'express';
import { randomBytes } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { extname, join } from 'path';
import { DASHBOARD_DIST, dashboardServingEnabled, dashboardBuildPresent } from './app.module';
import {
  createInflightBodyBudget,
  parseBodyLimitBytes,
  resolveInflightBodyBudgetBytes,
} from './config/inflight-body-budget';
import { ActiveKeyIndex } from './modules/auth/active-key-index';
import { refuseUnrestorableImport, refuseUnrestorableImportBody } from './modules/infra/import-body-guard';
import { requestContextMiddleware } from './common/middleware/request-context.middleware';
import { requestMetricsBoundaryMiddleware } from './common/middleware/request-metrics.middleware';
import { createLogger } from './common/services/logger.service';
import { ShutdownService } from './common/services/shutdown.service';
import { sharedConnectionHeld } from './common/utils/shared-connection';
import { injectDashboardCspNonce } from './config/dashboard-csp';
import { resolveCorsPolicy, isUpgradeInsecureRequestsEnabled, resolveBodyLimit } from './config/bootstrap-security';
import { resolveRequestTimeoutMs } from './config/http-timeouts';
import { parseTrustedProxies, resolveClientIp } from './common/utils/ip';
import {
  BODY_NESTING_MESSAGE,
  exceedsBodyNesting,
  exceedsJsonNesting,
  isUtf8Charset,
} from './common/validation/body-nesting';

/** Where the bundled dashboard documents come from, and whether to serve them at all. */
export interface DashboardSource {
  distDir: string;
  enabled: boolean;
}

export interface ConfigureAppOptions {
  /**
   * Defaults to what app.module resolved at import time. An e2e overrides it to point the REAL
   * document handler at a fixture directory: the path is a module constant derived from __dirname,
   * so without this seam a suite could only re-implement the handler, and a divergence between the
   * copy and the original would pass.
   */
  dashboard?: DashboardSource;
  /** Defaults to MAX_HELD_BODY_REQUESTS; a suite lowers it so that a handful of connections fill it. */
  maxHeldBodyRequests?: number;
}

/**
 * Requests with a body a data restore holds at once. Each keeps its socket and stream buffer (tens of KiB) until the
 * restore ends or REQUEST_TIMEOUT_MS cuts it, and is held ahead of authentication and the in-flight budget, so a
 * client could otherwise open as many as it liked; a blocked event loop accepted no more than the listen backlog.
 */
export const MAX_HELD_BODY_REQUESTS = 256;

/** The request-body caps this applied, so the caller can log them. */
export interface AppliedBodyCaps {
  bodyLimit: string;
  inflightBudgetBytes: number;
}

/**
 * Everything the production HTTP surface installs on the Express app: the request metrics boundary,
 * request context, the CSP nonce, helmet, the SPA document handler, CORS, the encoded-NUL refusal, the
 * teardown refusal, the hold on request bodies during a restore, the in-flight body budget, the body parsers, the
 * nesting-depth refusal and the trailing-slash DELETE refusal.
 *
 * It lives here rather than inside bootstrap() so the e2e lane can run the SAME stack. main.ts
 * boots on import, so a suite cannot import it; the whole stack was therefore executed by nothing,
 * and the one suite that needed the document handler carried its own copy of it.
 *
 * ORDER IS LOAD-BEARING. The budget must precede the parsers (a refused connection must not buffer
 * a byte), and the nonce must precede helmet (the CSP directive reads res.locals.cspNonce). Request
 * context, helmet and CORS must precede both: the budget answers its 503/415 itself and a parser
 * error skips every later non-error middleware, so a rejection registered ahead of them reaches a
 * cross-origin browser as an opaque network error, without the request id.
 */
export function configureApp(app: INestApplication, options: ConfigureAppOptions = {}): AppliedBodyCaps {
  const dashboard: DashboardSource = options.dashboard ?? {
    distDir: DASHBOARD_DIST,
    enabled: dashboardServingEnabled && dashboardBuildPresent,
  };

  // First, so the HTTP RED series count every API response, the ones the middleware below answers itself
  // included (the shutdown 503, the %00 refusal, the in-flight budget, parser and nesting errors).
  app.use('/api', requestMetricsBoundaryMiddleware);

  // Assign a request id to every inbound request (X-Request-ID), echo it on the response, and run
  // the whole downstream chain inside its scope so every log line + audit row carries it.
  app.use(requestContextMiddleware);

  // Give every response a CSP nonce. A bundled dashboard document receives its own value in a meta
  // element below; plugin config UIs copy it only onto inline scripts in their opaque sandboxed iframe.
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.locals.cspNonce = randomBytes(18).toString('base64url');
    next();
  });

  // Enhanced Security Headers
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // The dashboard bundles its fonts, so no third-party style or font origin is allowed. The Bull Board
          // UI (/api/admin/queues) links IBM Plex from Google Fonts; that stylesheet is blocked and it falls
          // back to system fonts.
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'", (_req, res) => `'nonce-${(res as Response).locals.cspNonce as string}'`],
          // `blob:` is needed for the outgoing image-attachment preview, which the dashboard renders
          // from a URL.createObjectURL(file) blob before the message is sent (Chats.tsx).
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          // Chat media (voice notes, video) is served to the dashboard as data: URIs. Without an
          // explicit media-src, <audio>/<video> fall back to default-src 'self' and are blocked.
          // Mirror imgSrc so audio/video render the same way images already do.
          mediaSrc: ["'self'", 'data:', 'blob:', 'https:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          // Auto-upgrade HTTP→HTTPS in production, unless CSP_UPGRADE_INSECURE_REQUESTS opts out for an
          // HTTP-only private-network deployment (otherwise the browser forces the dashboard to https). (#611)
          upgradeInsecureRequests: isUpgradeInsecureRequestsEnabled(
            process.env.CSP_UPGRADE_INSECURE_REQUESTS,
            process.env.NODE_ENV,
          )
            ? []
            : null,
        },
      },
      hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true,
      },
      noSniff: true,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      // Disable for API usage
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // Serve SPA documents dynamically so the nonce embedded in this exact document matches its CSP
  // response header. A shared cookie is deliberately avoided: a second dashboard tab could overwrite
  // it and make the first tab's srcdoc scripts fail CSP. Assets and Nest-owned routes fall through.
  if (dashboard.enabled && existsSync(join(dashboard.distDir, 'index.html'))) {
    const dashboardIndex = readFileSync(join(dashboard.distDir, 'index.html'), 'utf8');
    app.use((req: Request, res: Response, next: NextFunction) => {
      // Lowercased because routing matches these prefixes case-insensitively.
      const path = req.path.toLowerCase();
      const excluded =
        path.startsWith('/api/') ||
        path === '/api' ||
        path.startsWith('/socket.io/') ||
        path === '/socket.io' ||
        path.startsWith('/mcp/') ||
        path === '/mcp' ||
        path.startsWith('/assets/');
      const documentRequest =
        req.method === 'GET' &&
        !excluded &&
        ((req.headers.accept ?? '').includes('text/html') || extname(req.path) === '');
      if (!documentRequest) return next();

      res.setHeader('Cache-Control', 'no-store');
      res.type('html').send(injectDashboardCspNonce(dashboardIndex, res.locals.cspNonce as string));
    });
  }

  // CORS Configuration (#221 hardening)
  const corsPolicy = resolveCorsPolicy(process.env.CORS_ORIGINS, process.env.NODE_ENV);
  if (process.env.NODE_ENV === 'production' && corsPolicy.origins.length === 0 && !corsPolicy.allowAnyOrigin) {
    createLogger('Bootstrap').warn(
      'No explicit CORS_ORIGINS in production (wildcard "*" is refused): cross-origin browser ' +
        'requests will be blocked. Set CORS_ORIGINS to your dashboard origin(s).',
    );
  }
  app.enableCors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Allow requests with no origin (mobile apps, Postman, server-to-server)
      if (!origin) return callback(null, true);

      if (corsPolicy.allowAnyOrigin || corsPolicy.origins.includes(origin)) {
        callback(null, true);
      } else {
        // Deny WITHOUT throwing. Throwing here surfaced as a 500 Internal Server Error (#250).
        // Returning false simply omits the CORS headers: the browser blocks a true cross-origin
        // request itself (correct), while same-origin requests — e.g. the bundled dashboard served
        // through the proxy, which the browser never subjects to CORS — keep working. A genuine
        // cross-origin dashboard still needs its origin in CORS_ORIGINS.
        callback(null, false);
      }
    },
    credentials: corsPolicy.credentials,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    // Idempotency-Key is the opt-in retry guard on the send routes (SendIdempotencyInterceptor);
    // X-Requested-With is the dashboard CSRF defense header for cookie-authenticated mutations.
    allowedHeaders: [
      'Content-Type',
      'X-API-Key',
      'Authorization',
      'X-Request-ID',
      'Idempotency-Key',
      'X-Requested-With',
    ],
    // The throttlers are named (short/medium/long, plus ingress-ip on ingress), so @nestjs/throttler
    // suffixes every rate-limit header with the throttler name; IngressService emits the per-instance
    // bucket's headers under the same `-instance` suffix. Expose the suffixed names so browser clients
    // can actually read them, plus the plain `Retry-After` (added by the guard, or by IngressService
    // for the instance bucket), which is not CORS-safelisted either.
    exposedHeaders: [
      'X-RateLimit-Limit-short',
      'X-RateLimit-Remaining-short',
      'X-RateLimit-Reset-short',
      'X-RateLimit-Limit-medium',
      'X-RateLimit-Remaining-medium',
      'X-RateLimit-Reset-medium',
      'X-RateLimit-Limit-long',
      'X-RateLimit-Remaining-long',
      'X-RateLimit-Reset-long',
      'X-RateLimit-Limit-instance',
      'X-RateLimit-Remaining-instance',
      'X-RateLimit-Reset-instance',
      'X-RateLimit-Limit-ingress-ip',
      'X-RateLimit-Remaining-ingress-ip',
      'X-RateLimit-Reset-ingress-ip',
      'Retry-After',
      'Retry-After-short',
      'Retry-After-medium',
      'Retry-After-long',
      'Retry-After-instance',
      'Retry-After-ingress-ip',
      // Marks a send answered from a stored Idempotency-Key response rather than sent again.
      'Idempotent-Replayed',
    ],
    maxAge: 86400, // 24 hours
  });

  // Express decodes %00 in a path parameter or the query to U+0000, which PostgreSQL rejects in every text
  // parameter, so the lookup behind the route failed with 500 (on the public ingress route too, which
  // resolves its instance before anything else). No route takes one. After CORS, so a browser can read it.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!req.originalUrl.includes('%00')) return next();
    res.status(400).json({ statusCode: 400, message: 'URL must not contain an encoded NUL', error: 'Bad Request' });
  });

  // Providers some test modules lack. Looked up through ModuleRef: a failed app.get() aborts the
  // process instead of throwing.
  const optional = <T>(token: Type<T>): T | undefined => {
    try {
      return app.get(ModuleRef).get(token, { strict: false });
    } catch {
      return undefined;
    }
  };

  // Once the shutdown grace has elapsed, teardown runs every destroy hook before the listener
  // closes, and a request admitted then would run against services being torn down. Refuse new
  // requests from that point; admitted ones run until teardown ends and are then cut by the HTTP close
  // (forceCloseConnections in main.ts). Socket.IO answers its handshake ahead of Express, so a new
  // event-stream client is admitted until that close. The health probes stay answered so
  // readiness keeps reporting its draining state. Ahead of the budget, so no body is read.
  const shutdown = optional(ShutdownService);
  const refuseDuringTeardown = (req: Request, res: Response, next: NextFunction): void => {
    if (!shutdown?.isTearingDown()) return next();
    const path = req.path.toLowerCase();
    if (path === '/api/health' || path.startsWith('/api/health/')) return next();
    res.status(503).set('Connection', 'close').json({
      statusCode: 503,
      message: 'Server is shutting down',
      error: 'Service Unavailable',
    });
  };
  app.use(refuseDuringTeardown);

  // While a SQLite restore holds the data connection, a request with a body waits here with its body unread, so
  // Node reads no more of it than its stream buffer, as it did while a restore held the event loop. Parked after
  // the in-flight budget, an unread body would be cut as stalled and would hold its reservation. A client that left
  // meanwhile is not passed on: its body is gone, and the budget would never release what it charged for it. One
  // let through once teardown has begun is refused like any other. Past MAX_HELD_BODY_REQUESTS a request is refused
  // as the budget refuses one, its body never read; a request let through or abandoned gives its place back.
  const maxHeldBodyRequests = options.maxHeldBodyRequests ?? MAX_HELD_BODY_REQUESTS;
  let heldBodyRequests = 0;
  app.use((req: Request, res: Response, next: NextFunction) => {
    const bodyIndicated =
      req.headers['transfer-encoding'] !== undefined || !Number.isNaN(Number(req.headers['content-length']));
    const released = bodyIndicated ? sharedConnectionHeld() : undefined;
    if (!released) return next();
    if (heldBodyRequests >= maxHeldBodyRequests) {
      res.status(503).set('Retry-After', '5').set('Connection', 'close').json({
        statusCode: 503,
        message: 'Too many requests are waiting for a data restore to end; retry later',
        error: 'Service Unavailable',
      });
      return;
    }
    heldBodyRequests++;
    let holding = true;
    const giveBack = (): void => {
      if (holding) heldBodyRequests--;
      holding = false;
    };
    req.once('close', giveBack);
    void released.then(() => {
      giveBack();
      if (req.destroyed || req.socket.destroyed) return;
      refuseDuringTeardown(req, res, next);
    });
  });

  // Aggregate in-flight body budget (DoS hardening): once too many body bytes are being buffered
  // across ALL connections, new requests get 503 + Retry-After without their body being read.
  // This is a deliberate PRE-GUARD: the throttler/auth guards run at the Nest routing layer —
  // AFTER middleware and body buffering — so they can never stop slow-body memory pinning, and
  // this must run BEFORE the body parser so a rejected connection never buffers a byte. The
  // per-request BODY_SIZE_LIMIT below is a separate, unchanged cap on each admitted request.
  const inflightBudgetBytes = resolveInflightBodyBudgetBytes(
    process.env.INFLIGHT_BODY_BUDGET_BYTES,
    process.env.BODY_SIZE_LIMIT,
  );
  // Cap request body size (DoS hardening). Media sends carry base64 in the JSON body,
  // so the default is generous; tune with BODY_SIZE_LIMIT.
  const bodyLimit = resolveBodyLimit(process.env.BODY_SIZE_LIMIT);
  // Requests without a recognised API key share a pool of a quarter of the budget, never less than
  // two BODY_SIZE_LIMIT bodies (half the default budget). With no AuthModule in the app (some test
  // modules) every request is unrecognised, which is the stricter side.
  const keyIndex = optional(ActiveKeyIndex);
  app.use(
    createInflightBodyBudget(inflightBudgetBytes, {
      trustedProxies: parseTrustedProxies(process.env.TRUSTED_PROXIES),
      classify: (req, clientIp) => keyIndex?.recognise(req.headers, clientIp, req.path),
      bodyLimitBytes: parseBodyLimitBytes(bodyLimit),
      requestTimeoutMs: resolveRequestTimeoutMs(process.env.REQUEST_TIMEOUT_MS),
    }).middleware,
  );
  // The budget above bounds the bytes held, not what parsing them costs. The one body that runs to
  // hundreds of megabytes is a restore, with the cap raised for it, and it is refused here when the
  // heap cannot take its parse.
  const trustedProxies = parseTrustedProxies(process.env.TRUSTED_PROXIES);
  // Only a restore above the default cap is judged here, so the keys are read again for it: the index is
  // otherwise up to 30 s behind a key made, demoted or scoped on another node, or still empty after a failed
  // load at boot.
  app.use(
    refuseUnrestorableImport(parseBodyLimitBytes(bodyLimit), req => {
      if (!keyIndex) return false;
      return keyIndex
        .refresh()
        .then(() => keyIndex.isUnrestrictedAdmin(req.headers, resolveClientIp(req, trustedProxies), req.path));
    }),
  );
  // The `verify` callback stashes the EXACT bytes json() received on req.rawBody, byte-identical to
  // what a provider signed, so the @Public ingress controller can HMAC-verify over the raw body
  // (JSON.stringify(req.body) is NOT byte-identical). Cheap for every route; non-ingress routes ignore it.
  // `inflate: false` is a backstop, not the guard: the budget middleware above already refuses a
  // compressed body with 415 before a byte is read. It sits here so a future reordering of these
  // parsers relative to that middleware cannot silently reopen the gap — an inflated body is
  // charged to the budget at its compressed size and bounded by nothing. Every other parser in the
  // process must carry the same flag for that argument to hold; the MCP route-level fallback
  // (src/modules/mcp/mcp.server.ts) does.
  //
  // The same callback reads the nesting depth off the raw UTF-8 bytes, before JSON.parse: the recursive
  // readers of a parsed body (class-transformer in the validation pipe, the send idempotency fingerprint, the
  // cluster proxy's JSON.stringify) overflow the stack a couple of thousand levels down and answered 500 with a
  // stack trace in the log. A body is refused here for the price of one pass over its bytes, ahead of the
  // parse, authentication, and every guard, interceptor and pipe. body-parser reports an error thrown from
  // `verify` as 403 unless it carries a status; this one carries 400, and Nest answers it in the usual shape.
  // A restore is weighed here a second time, now that its bytes show whether it decodes to a string of one
  // or of two bytes a character, and refused with 413 before it is decoded.
  app.use(
    json({
      limit: bodyLimit,
      inflate: false,
      verify: (req: Request & { rawBody?: Buffer; nestingScanned?: boolean }, _res, buf, encoding) => {
        req.rawBody = buf;
        refuseUnrestorableImportBody(req, buf);
        if (isUtf8Charset(encoding)) {
          if (exceedsJsonNesting(buf)) throw new BadRequestException(BODY_NESTING_MESSAGE);
          req.nestingScanned = true;
        }
      },
    }),
  );
  app.use(
    urlencoded({
      extended: true,
      limit: bodyLimit,
      inflate: false,
      // Form-encoded webhook providers also sign the exact wire bytes. Use the same capture contract
      // as json(); other content types remain unsupported rather than installing a global catch-all.
      verify: (req: Request & { rawBody?: Buffer }, _res, buf) => {
        req.rawBody = buf;
        refuseUnrestorableImportBody(req, buf);
      },
    }),
  );

  // The raw scan above reads UTF-8 only. JSON in another UTF charset (UTF-16, even UTF-7) is decoded by the
  // parser, so its depth is walked on the parsed body here, with the same bound and the same answer. A
  // form-encoded body is walked too and costs nothing: the parser itself stops it at 32 levels and 1000 keys.
  // Every route and /mcp share the one bound, ahead of the guards, interceptors and pipes.
  app.use((req: Request & { nestingScanned?: boolean }, _res: Response, next: NextFunction) => {
    if (req.nestingScanned || !exceedsBodyNesting(req.body)) return next();
    next(new BadRequestException(BODY_NESTING_MESSAGE));
  });

  // A DELETE path ending in '/' names no resource. Non-strict routing would still match it to the
  // route without the slash, so a client that normalises `<parent>/<child>/..` down to `<parent>/`
  // would delete the parent. Only DELETE under /api/ is refused: a trailing slash on other methods
  // keeps working, and /mcp handles its own DELETE. /api/ingress/ is exempt: it forwards every
  // method to a plugin route picked by its first wildcard segment and deletes nothing. The prefix
  // is compared case-insensitively because routing matches it that way. Registered after helmet
  // and CORS so the 404 carries their headers; routes mount later, at init, so it still runs
  // before routing.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const path = req.path.toLowerCase();
    if (
      req.method === 'DELETE' &&
      path.startsWith('/api/') &&
      !path.startsWith('/api/ingress/') &&
      path.endsWith('/')
    ) {
      res.status(404).json({ statusCode: 404, message: `Cannot DELETE ${req.path}`, error: 'Not Found' });
      return;
    }
    next();
  });

  return { bodyLimit, inflightBudgetBytes };
}
