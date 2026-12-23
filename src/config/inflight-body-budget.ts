/**
 * Aggregate in-flight request-body budget.
 *
 * The per-request body cap (BODY_SIZE_LIMIT, enforced by the body parser) bounds ONE upload but
 * says nothing about how many bodies may be buffered at once: N connections each trickling a
 * near-limit body pin N × limit bytes of memory before any guard ever runs — the Nest throttler /
 * auth guards sit at the routing layer, AFTER middleware and body buffering, so they cannot see
 * slow-body memory pinning. With a 25 MiB per-request cap, a hundred slow senders is enough to
 * push a 2 GiB container out of memory.
 *
 * This middleware closes the gap. It tracks the aggregate body bytes currently in flight across
 * ALL connections — the declared Content-Length where present, one budget slot otherwise — and
 * refuses NEW requests with 503 + Retry-After once the budget is exhausted, without reading a
 * single byte of the rejected body. A declared body too large to fit even on an idle server gets
 * 413 instead, since retrying it cannot help.
 *
 * The bound is on WIRE bytes, and it holds as heap only while a body is stored as it arrives.
 * A compressed body would break that — admitted at its compressed length, then inflated by the
 * parser into memory nothing accounted for — so a non-identity Content-Encoding is refused with
 * 415 outright rather than priced. A chunked identity body reserves a placeholder and is reconciled
 * incrementally against socket.bytesRead on socket 'data' events as well as on the poll interval,
 * without ever attaching a 'data' listener to the request stream itself. Separately, and by design,
 * an admitted identity body still costs a constant
 * multiple of its wire size once parsed (the raw Buffer pinned on rawBody, plus the decoded string
 * and the parsed object) — the budget bounds the input, not the parse. Nor does it follow the body
 * into its handler: the request stream closes as soon as the whole body has been read, which releases
 * the reservation, so what a running handler holds of the parsed body is not counted.
 *
 * A stalled sender (headers, then silence) holds its reservation only until the stall reaper drops
 * the socket after STALL_TIMEOUT_MS without any new body bytes. A body that keeps trickling is
 * dropped once it falls behind the pace needed to deliver its reservation (the declared size, or a
 * chunked body's placeholder) within Node's request timeout, after the same STALL_TIMEOUT_MS grace.
 * The reservation is never lowered mid-stream, only released once the body has been read or the
 * request ends, so declared bodies that complete together stay within the budget, and the
 * per-client share bounds what one slow source can hold. The request stream itself is never
 * tapped — no 'data' listener — so downstream consumers (the body parser, busboy) see every chunk
 * exactly as it arrives, even when they attach late.
 *
 * Every cut leaves a trace, since the client only sees its connection close: one rate-limited
 * warning that names the reason, and a status the HTTP metrics count the request under (408 for a
 * body that stalled or fell behind, 503 for one that outgrew the budget; see dropConnection).
 *
 * Extracted from main.ts so the accounting — notably the exactly-once release across every
 * terminal path — is unit-tested without booting the app.
 */
import { Request, Response, NextFunction } from 'express';
import { resolveBodyLimit } from './bootstrap-security';
import { resolvePositiveIntEnv } from '../common/utils/env-int';
import { limiterKeyForIp, resolveClientIp } from '../common/utils/ip';
import { markDroppedResponse } from '../common/middleware/request-metrics.middleware';
import { createLogger } from '../common/services/logger.service';
import { SlidingWindowLimiter } from '../modules/events/ws-rate-limit';

const logger = createLogger('InflightBodyBudget');

/**
 * Default budget = 4 × the per-request body cap: a handful of concurrent full-size media uploads
 * (base64 rides in the JSON body) still fits, while the worst-case aggregate (~100 MiB with the
 * default 25 MiB cap) stays small next to a 2 GiB container limit and realistic concurrency.
 */
const DEFAULT_BUDGET_MULTIPLIER = 4;

/** Binary units, mirroring the semantics of the `bytes` package the body parser uses. */
const UNIT_BYTES: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
  pb: 1024 ** 5,
};

const FALLBACK_LIMIT_BYTES = 25 * UNIT_BYTES.mb;

/**
 * Stall reaper. A reservation is normally released when the body has been read, when the response
 * finishes or when the connection dies — but a socket that sends headers and then goes silent fires
 * NONE of these, so without a reaper it would hold its declared bytes until Node's requestTimeout
 * (5 minutes by default), and four such connections at the per-request cap would pin the entire
 * default budget, renewable forever.
 * Any admitted request expecting a body is therefore polled: if no new body bytes arrive for
 * STALL_TIMEOUT_MS the socket is destroyed and the reservation released. Polling (rather than one
 * fixed deadline) lets any progress reset the clock, so slow-but-moving uploads are not dropped.
 */
const STALL_TIMEOUT_MS = 15_000;
const STALL_POLL_MS = 5_000;

/** Node's default server.requestTimeout, used when the caller does not pass REQUEST_TIMEOUT_MS. */
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

/**
 * What a chunked (undeclared-length) body reserves at admission. It is a floor: the same poll that
 * watches for a stall raises the reservation to the bytes received (`socket.bytesRead`) once they
 * exceed it, and a smaller body keeps this placeholder until the request is released. It only has to
 * be big enough that admission control is not a free-for-all, not big enough to price a small upload
 * out of the budget.
 */
const UNDECLARED_OPENING_RESERVATION_BYTES = 1024 * 1024;

/**
 * Why the budget cut a request off, in words for the log, and the status the HTTP metrics count it under (see
 * markDroppedResponse). 408 is what Node's own request timeout means, for a body that stalled or fell behind;
 * 503 is what admission answers a body that does not fit, for a chunked one that outgrew the budget later.
 * A request refused after its response had started keeps the status already sent, so it has none here.
 */
const DROPS = {
  stall: { text: `no body bytes for ${STALL_TIMEOUT_MS / 1000} s`, status: 408 },
  pace: { text: 'behind the pace that lands the body within the request timeout', status: 408 },
  share: { text: 'the body outgrew its client share', status: 503 },
  budget: { text: 'the body outgrew the in-flight budget', status: 503 },
  pool: { text: 'the body outgrew the unkeyed pool', status: 503 },
  refused: { text: 'refused after a response had already started', status: undefined },
} as const;
type DropReason = keyof typeof DROPS;

/**
 * Parse a body-limit string ('25mb', '1024', '1.5gb') into bytes. Only the formats
 * resolveBodyLimit accepts are supported, which keeps this module self-contained (no extra
 * dependency); an impossible mismatch falls back to the same 25 MiB default instead of throwing.
 */
export function parseBodyLimitBytes(limit: string): number {
  const match = /^(\d+(?:\.\d+)?)\s?(b|kb|mb|gb|tb|pb)?$/i.exec(limit.trim());
  if (!match) return FALLBACK_LIMIT_BYTES;
  return Math.floor(parseFloat(match[1]) * UNIT_BYTES[(match[2] ?? 'b').toLowerCase()]);
}

/**
 * Resolve the aggregate budget in bytes. An explicit INFLIGHT_BODY_BUDGET_BYTES (positive integer)
 * wins; an invalid one falls back to the default — env.validation already rejects it at boot, so
 * this is the same fail-safe layering as the other byte knobs. The default scales with
 * BODY_SIZE_LIMIT so tuning the per-request cap keeps the aggregate proportional.
 */
export function resolveInflightBodyBudgetBytes(budgetEnv?: string, bodyLimitEnv?: string): number {
  const explicit = resolvePositiveIntEnv(budgetEnv, 0);
  if (explicit > 0) return explicit;
  return DEFAULT_BUDGET_MULTIPLIER * parseBodyLimitBytes(resolveBodyLimit(bodyLimitEnv));
}

export interface InflightBodyBudgetOptions {
  /** Retry-After value (seconds) sent with the 503. Default 1 — budget frees as bodies finish. */
  retryAfterSeconds?: number;
  /**
   * Trusted proxies for client-IP resolution (TRUSTED_PROXIES). Untrusted by default: with no
   * proxy named, the X-Forwarded-For header is ignored and every connection keys on its socket
   * address - which behind an unconfigured reverse proxy is ONE address, i.e. one shared share.
   * That is the same trade the API-key allowlists and the throttler make; the boot-time proxy
   * warning covers the operator half.
   */
  trustedProxies?: string[];
  /**
   * Per-client share of the aggregate budget as a fraction in (0, 1]. Default 0.5: no single
   * client can pin more than half the budget, so two independent heavy uploaders still coexist;
   * a legitimate bulk uploader above the share gets 503 + Retry-After, not a hang (a single declared
   * body larger than the share gets 413).
   */
  perClientShare?: number;
  /**
   * Turns on the anonymous tier. Returns a stable id (the stored key hash) when the request carries
   * an API key known to be active, undefined otherwise. Unrecognised requests share a pool of
   * ANONYMOUS_POOL_FRACTION of the budget (at least two body caps), so they can never take the rest
   * away from keyed traffic; a recognised key draws on the whole budget with its own per-key share, wherever it
   * connects from. Without this option every request draws on the whole budget with a per-IP share.
   */
  classify?: (req: Request, clientIp: string) => string | undefined;
  /**
   * The per-request body cap (BODY_SIZE_LIMIT) in bytes. An anonymous request is never charged
   * more: the parser refuses a longer declared body with 413 without buffering it. Default 25 MiB,
   * the parser's own default.
   */
  bodyLimitBytes?: number;
  /**
   * Node's request timeout (REQUEST_TIMEOUT_MS) in milliseconds. A body that falls behind the pace
   * needed to deliver its reservation within it (the declared size, or a chunked body's
   * placeholder) is dropped. Default 300 000, Node's own default; 0 or less
   * turns the pace check off.
   */
  requestTimeoutMs?: number;
}

export interface InflightBodyBudget {
  middleware: (req: Request, res: Response, next: NextFunction) => void;
  /** Aggregate bytes currently attributed to in-flight request bodies (observability/tests). */
  currentBytes: () => number;
  /** Bytes currently attributed to one client IP's in-flight bodies (observability/tests). */
  clientBytes: (req: Request) => number;
  /** Bytes currently charged to the anonymous tier (observability/tests). */
  anonymousBytes: () => number;
}

/** Share of the budget open to requests without a recognised API key (see the classify option). */
const ANONYMOUS_POOL_FRACTION = 0.25;

export function createInflightBodyBudget(budgetBytes: number, options?: InflightBodyBudgetOptions): InflightBodyBudget {
  let inFlightBytes = 0;
  const retryAfter = String(options?.retryAfterSeconds ?? 1);
  const trustedProxies = options?.trustedProxies ?? [];
  const share = Math.min(1, Math.max(Number.EPSILON, options?.perClientShare ?? 0.5));
  const perClientCap = Math.max(1, Math.floor(budgetBytes * share));
  const classify = options?.classify;
  const bodyLimitBytes = options?.bodyLimitBytes ?? FALLBACK_LIMIT_BYTES;
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // The anonymous pool holds at least two full-size bodies, so with the default half share one
  // client never fills it and other unkeyed senders, ingress deliveries among them, keep room. A
  // budget below three body caps leaves keyed traffic less than a full-size body, which the docs
  // call out.
  const anonPool = Math.min(
    budgetBytes,
    Math.max(2 * bodyLimitBytes, Math.floor(budgetBytes * ANONYMOUS_POOL_FRACTION)),
  );
  const anonClientCap = Math.max(Math.min(bodyLimitBytes, anonPool), Math.floor(anonPool * share));
  let anonInFlight = 0;
  // Per-client in-flight bytes, keyed on the resolved client IP (an IPv6 client on its /64).
  // Entries are created lazily and deleted by the same exactly-once release that decrements the
  // aggregate, so the map cannot leak a client that finished. Only body-carrying requests are
  // tracked. A cap on the MAP itself guards the pathological many-spoofed-IPs case: past it, a NEW
  // client key sending a body is treated as busiest (refused) rather than evicting a live one -
  // refusing beats corrupting another client's accounting. Bodyless requests (GETs, health
  // probes) never touch the map, so a full map cannot refuse them.
  const clientInFlight = new Map<string, number>();
  const MAX_TRACKED_CLIENTS = 10_000;
  // Opening reservation for a body with no declared length (chunked). It is only a floor: the
  // poller below raises it to the bytes that actually arrive, so a small chunked request costs this
  // placeholder rather than a whole per-request slot. Reserving a whole per-request cap up front
  // instead would make the budget a concurrency limit of DEFAULT_BUDGET_MULTIPLIER for chunked
  // senders — four 6-byte uploads would refuse every further body-carrying request.
  const undeclaredReservation = Math.max(1, Math.min(UNDECLARED_OPENING_RESERVATION_BYTES, budgetBytes));

  // At most ten lines a minute for the whole budget: enough to name a cause, while the HTTP metrics carry the
  // count. Not keyed on the client, so a flood from many addresses can neither widen it nor grow its map.
  const dropLogLimiter = new SlidingWindowLimiter(10, 60_000);

  /**
   * Cut the connection of a request this budget gives up on, and leave a trace of it: a rate-limited warning with
   * the reason, the client address, whether the request carried a recognised API key (never the key or its
   * hash), the declared and received sizes and the path without its query, and the status the HTTP metrics count the
   * request under. Nothing is written to the socket. Received bytes are counted from admission, so they leave out
   * whatever arrived in the read that carried the headers.
   */
  const dropConnection = (
    req: Request,
    res: Response,
    reason: DropReason,
    seen?: { keyed: boolean; receivedBytes: number },
  ): void => {
    const { text, status } = DROPS[reason];
    if (dropLogLimiter.allow('drop')) {
      logger.warn(`Dropped a request body in flight: ${text}`, {
        reason,
        client: resolveClientIp(req, trustedProxies),
        keyed: seen?.keyed,
        declaredBytes: parseDeclaredLength(req.headers['content-length']),
        receivedBytes: seen?.receivedBytes,
        path: (req.originalUrl ?? '').split('?')[0],
      });
    }
    if (status !== undefined) markDroppedResponse(res, status);
    req.destroy();
  };

  // The rejected request's body is deliberately NEVER read. 'Connection: close' tells the client
  // (and Node) this socket dies with the response, so the unread bytes are discarded with the
  // socket instead of being misread as the next pipelined request on a keep-alive connection.
  const rejectBusy = (req: Request, res: Response): void => {
    // Another listener may already have started an early response (e.g. a guard's 401 flushing
    // while the body still streams in); writing the 503 then throws ERR_HTTP_HEADERS_SENT from
    // inside a raw listener. Dropping the socket is the only safe rejection left.
    if (res.headersSent || res.writableEnded) {
      dropConnection(req, res, 'refused');
      return;
    }
    res.status(503).set('Retry-After', retryAfter).set('Connection', 'close').json({
      statusCode: 503,
      message: 'Too much request body data in flight; retry later',
      error: 'Service Unavailable',
    });
  };

  /** Same never-read-the-body disposal as rejectBusy; only the reason and status differ. */
  const rejectCompressed = (req: Request, res: Response): void => {
    if (res.headersSent || res.writableEnded) {
      dropConnection(req, res, 'refused');
      return;
    }
    res.status(415).set('Connection', 'close').json({
      statusCode: 415,
      message: 'Compressed request bodies are not supported',
      error: 'Unsupported Media Type',
    });
  };

  /** Same disposal again, for a body that could not be admitted even with nothing else in flight. */
  const rejectTooLarge = (req: Request, res: Response): void => {
    if (res.headersSent || res.writableEnded) {
      dropConnection(req, res, 'refused');
      return;
    }
    res.status(413).set('Connection', 'close').json({
      statusCode: 413,
      message: 'Request body exceeds what this server can accept',
      error: 'Payload Too Large',
    });
  };

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const declared = parseDeclaredLength(req.headers['content-length']);
    // A body with no declared length is expected only when the request is chunk-encoded (Node
    // ignores close-delimited request bodies on keep-alive HTTP/1.1). Anything else — GETs,
    // health checks, Content-Length: 0 — reserves nothing and is never reaped.
    // It is never refused or tracked either: see the early return below the encoding guard.
    let reserved = declared ?? (req.headers['transfer-encoding'] !== undefined ? undeclaredReservation : 0);

    // Every quantity this budget works with — the declared length, and socket.bytesRead in the
    // reconciler below — is a WIRE measurement, while what the budget exists to bound is HEAP. The
    // two are the same size only while the body is stored as it arrives. A compressed body breaks
    // that: it is admitted on its compressed length and then inflated by the parser, so a payload
    // orders of magnitude larger than the whole budget can be buffered without the accounting ever
    // seeing it. Refusing here — before admission, before a byte is read — keeps the invariant
    // true rather than trying to price an expansion that is not knowable in advance.
    //
    // The predicate is body-parser's, NOT `reserved > 0`. They disagree on exactly the cases that
    // matter: `parseDeclaredLength` rejects a Content-Length that is not a safe integer (reserving
    // nothing), while type-is `hasBody` accepts anything non-NaN — so `Content-Length: 2**53 + 1`
    // with a gzip body reserves 0 here yet is still handed to the parser. Mirroring hasBody keeps
    // the two layers from disagreeing about whether a body exists.
    const bodyIndicated =
      req.headers['transfer-encoding'] !== undefined || !Number.isNaN(Number(req.headers['content-length']));
    // The accepted set is body-parser's, deliberately: it compares the WHOLE header against
    // 'identity', so even a technically-uncompressed list ("identity, identity") is refused there.
    // Accepting more here would only move the refusal to the parser, which answers a different
    // shape — the two layers agreeing matters more than honouring an encoding list nobody sends.
    const encoding = (req.headers['content-encoding'] ?? '').trim().toLowerCase();
    if (bodyIndicated && encoding !== '' && encoding !== 'identity') {
      rejectCompressed(req, res);
      return;
    }

    // Refuse uncompressed bodies with a Content-Length above Number.MAX_SAFE_INTEGER (which llhttp
    // accepts as uint64 while parseDeclaredLength returns undefined) or any present Content-Length
    // without Transfer-Encoding that is not a canonical non-negative safe decimal integer (such as
    // negative, fractional, empty/whitespace, non-numeric, or hex/exponent/signed strings).
    const rawContentLength = req.headers['content-length'];
    const parsedRawLength = rawContentLength !== undefined ? Number(rawContentLength.trim()) : NaN;
    const oversizeDeclared = !Number.isNaN(parsedRawLength) && parsedRawLength > Number.MAX_SAFE_INTEGER;
    if (
      oversizeDeclared ||
      (rawContentLength !== undefined && req.headers['transfer-encoding'] === undefined && declared === undefined)
    ) {
      rejectTooLarge(req, res);
      return;
    }

    // Nothing to reserve, so nothing to refuse, track or reap. This must stay BELOW the encoding
    // guard: a compressed body with a zero or unusable Content-Length reserves 0 yet still gets 415.
    if (reserved === 0) {
      next();
      return;
    }

    // Admission control on the RESERVED size: a request that would push the aggregate OR ITS
    // CLIENT'S SHARE past the budget is refused before a single byte of its body is buffered.
    // The per-client share bounds what one source can hold.
    // A recognised key is shared per key (its entries are bounded by the key count, so they are
    // exempt from the map cap); anything else per client IP.
    const clientIp = resolveClientIp(req, trustedProxies);
    const keyId = classify?.(req, clientIp);
    const anonymous = classify !== undefined && keyId === undefined;
    const clientKey = keyId !== undefined ? `key:${keyId}` : limiterKeyForIp(clientIp);
    const shareCap = anonymous ? anonClientCap : perClientCap;
    const ceiling = anonymous ? bodyLimitBytes : Infinity;
    const clientBusy = clientInFlight.get(clientKey) ?? 0;
    const mapAtCapacity =
      keyId === undefined && clientInFlight.size >= MAX_TRACKED_CLIENTS && !clientInFlight.has(clientKey);
    // The aggregate check uses the full declared size; the tier and share checks the charged size.
    const charge = Math.min(reserved, ceiling);
    // A declared body that would be refused on an idle server can never be admitted, so a retryable
    // 503 would only invite the client (and the SDKs, which retry a 503) to send it again. A chunked
    // body is refused on its placeholder, not its size, so it keeps the 503.
    if (declared !== undefined && (declared > budgetBytes || charge > shareCap || (anonymous && charge > anonPool))) {
      rejectTooLarge(req, res);
      return;
    }
    if (
      inFlightBytes + reserved > budgetBytes ||
      clientBusy + charge > shareCap ||
      (anonymous && anonInFlight + charge > anonPool) ||
      mapAtCapacity
    ) {
      rejectBusy(req, res);
      return;
    }

    reserved = charge;
    inFlightBytes += reserved;
    if (anonymous) anonInFlight += reserved;
    clientInFlight.set(clientKey, clientBusy + reserved);

    let released = false;
    let settled = false;
    let stallTimer: ReturnType<typeof setInterval> | undefined;
    let socketDataAttached = false;
    const socket = req.socket;
    const disarmStallReaper = (): void => {
      if (stallTimer === undefined) return;
      clearInterval(stallTimer);
      stallTimer = undefined;
    };
    const detachSocketData = (): void => {
      if (!socketDataAttached) return;
      socketDataAttached = false;
      if (typeof socket.off === 'function') socket.off('data', onSocketData);
    };

    // Exactly-once release: the first terminal event wins: the body has been read (req 'close', which
    // Node emits as soon as the whole body is in), the response finishing (res 'finish'), the
    // connection ending (req/res 'close') or a stream failing (req/res 'error'). Most requests fire
    // several of these; the flag guarantees the aggregate is decremented once.
    const release = (): void => {
      if (released) return;
      released = true;
      disarmStallReaper();
      detachSocketData();
      inFlightBytes -= reserved;
      if (anonymous) anonInFlight -= reserved;
      const busy = (clientInFlight.get(clientKey) ?? reserved) - reserved;
      if (busy > 0) clientInFlight.set(clientKey, busy);
      else clientInFlight.delete(clientKey);
    };
    res.on('finish', release);
    res.on('close', release);
    res.on('error', release);
    req.on('close', release);
    req.on('error', release);

    // Stall reaper (see STALL_TIMEOUT_MS above). Progress is measured on the SOCKET byte counter,
    // never on the request stream: attaching a 'data' listener to req would switch the stream to
    // flowing mode and eat chunks before a late consumer (the async guards run before
    // busboy/body-parser attach) ever sees them. Observing socket 'data' reconciles chunked byte
    // growth incrementally without touching req's stream state; 'end' disarms both once finished.
    const startBytes = socket.bytesRead;
    let lastBytes = startBytes;
    const admittedAt = Date.now();
    let lastProgress = admittedAt;

    /** Release the reservation, then cut the connection (release first: the accounting must not wait on a log). */
    const drop = (reason: DropReason): void => {
      release();
      dropConnection(req, res, reason, { keyed: keyId !== undefined, receivedBytes: socket.bytesRead - startBytes });
    };

    // A declared body keeps its declared size until it is released. A chunked body is re-priced at
    // the bytes that have arrived, never below its opening placeholder: budget handed back mid-stream
    // would be taken back, unchecked, by a body that then completes between polls. The floor holds
    // after completion too, until the reservation is released, because bytes that arrived in the same
    // read as the headers were already counted in startBytes, so a small body sent with its headers
    // measures as 0 while nothing has read it yet. Growth that crosses the aggregate, the client share or the anonymous pool
    // aborts the request mid-stream, the same bound a declared length gets at admission. A complete
    // body is never aborted: it is already buffered. reserved is updated BEFORE release() so the
    // exactly-once decrement subtracts the reconciled size.
    const reconcile = (complete: boolean): void => {
      if (released || declared !== undefined) return;
      const actual = Math.min(Math.max(undeclaredReservation, socket.bytesRead - startBytes), ceiling);
      const delta = actual - reserved;
      if (delta === 0) return;
      inFlightBytes += delta;
      if (anonymous) anonInFlight += delta;
      reserved = actual;
      const busy = (clientInFlight.get(clientKey) ?? 0) + delta;
      clientInFlight.set(clientKey, busy);
      const overTier = anonymous && anonInFlight > anonPool;
      if (!complete && delta > 0 && (busy > shareCap || inFlightBytes > budgetBytes || overTier)) {
        drop(busy > shareCap ? 'share' : inFlightBytes > budgetBytes ? 'budget' : 'pool');
      }
    };
    const settle = (): void => {
      if (settled) return;
      settled = true;
      detachSocketData();
      reconcile(true);
      disarmStallReaper();
    };
    function onSocketData(): void {
      reconcile(false);
      if (!released && req.complete) settle();
    }
    if (declared === undefined && typeof socket.on === 'function' && !req.complete) {
      socketDataAttached = true;
      socket.on('data', onSocketData);
    }

    stallTimer = setInterval(() => {
      // The whole message is in (Node parsed it to the end), so there is nothing left to stall on,
      // whether or not any consumer has read it. Without this a body that arrived in one segment
      // before this middleware ran would keep the reaper armed on a byte counter that can no
      // longer move, and a handler slower than STALL_TIMEOUT_MS would be killed mid-work.
      if (req.complete) {
        settle();
        return;
      }
      reconcile(false);
      if (released) return;
      const readNow = socket.bytesRead;
      // Pace reap. A body must keep up with the rate that lands what it holds inside the request
      // timeout, measured from admission after a STALL_TIMEOUT_MS grace: its declared size, or for
      // a chunked body its current reservation (the placeholder until more than that has arrived,
      // then the arrived bytes, which always meet the target). A steady sender that falls behind
      // would be cut off by the timeout anyway. One that starts slow and speeds up can be dropped
      // even though it would have finished in time; that is the accepted cost of not letting a
      // trickle hold its reservation for the whole timeout. A fully-arrived body always meets the
      // target.
      if (requestTimeoutMs > 0) {
        const target = declared ?? reserved;
        const paced = (target * (Date.now() - admittedAt - STALL_TIMEOUT_MS)) / requestTimeoutMs;
        if (readNow - startBytes < Math.min(target, paced)) {
          drop('pace');
          return;
        }
      }
      if (readNow !== lastBytes) {
        lastBytes = readNow;
        lastProgress = Date.now();
        // The whole declared body has arrived; nothing left to stall on.
        if (declared !== undefined && readNow - startBytes >= declared) disarmStallReaper();
        return;
      }
      if (Date.now() - lastProgress >= STALL_TIMEOUT_MS) {
        drop('stall');
      }
    }, STALL_POLL_MS);
    stallTimer.unref();
    req.on('end', settle);

    next();
  };

  return {
    middleware,
    currentBytes: () => inFlightBytes,
    clientBytes: req => clientInFlight.get(limiterKeyForIp(resolveClientIp(req, trustedProxies))) ?? 0,
    anonymousBytes: () => anonInFlight,
  };
}

/** A well-formed canonical decimal Content-Length, or undefined when absent/unusable. */
function parseDeclaredLength(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}
