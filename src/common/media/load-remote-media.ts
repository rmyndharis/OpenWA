import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';
import { EngineNotSentError, markNothingSent } from '../errors/engine-not-sent.error';
import { RedirectRefusedError, SsrfBlockedError, urlCarriesCredentials, withSafeFetch } from '../security/ssrf-guard';
import { urlFetchProxy } from '../security/proxy-dispatcher';
import { createLogger } from '../services/logger.service';
import { MAX_TIMER_MS } from '../services/shutdown-budget';
import { positiveIntFromEnv } from '../utils/env-int';

const logger = createLogger('RemoteMedia');

/** Default cap on a server-side media download: 50 MiB (overridable via MEDIA_DOWNLOAD_MAX_BYTES). */
const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;
/** Default timeout for a server-side media download: 30s (overridable via MEDIA_DOWNLOAD_TIMEOUT_MS). */
const DEFAULT_MEDIA_TIMEOUT_MS = 30_000;

/**
 * Cap on a custom link preview's image, URL or base64: 5 MiB. A preview image is a thumbnail, so the
 * 50 MiB media default would let one text send pull a video-sized body into memory.
 */
export const LINK_PREVIEW_THUMBNAIL_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Fetch remote media as a Buffer for sending, with an SSRF host guard, a byte cap, and a timeout.
 * The guard runs BEFORE any network call, so an internal/reserved URL throws `SsrfBlockedError`
 * and no outbound socket is opened. It goes through `withSafeFetch`, which pins a direct or SOCKS
 * connection to the vetted IP (an HTTP/HTTPS session proxy resolves the name itself, so nothing is
 * pinned there). It follows up to five redirects, because attachment stores and CDNs answer with one
 * (Chatwoot's Active Storage links do), and validates every hop as the first URL is: a hop to an internal
 * address is refused before any connection to it. A chain that is longer, downgrades from https to http
 * (unless PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true) or names credentials is refused with a fixed 400.
 * The cap is enforced while streaming (Content-Length may be absent or wrong) to bound memory use.
 *
 * Engine-neutral: returns raw bytes + the response content-type, so any engine adapter can use it.
 *
 * A URL that cannot be fetched is the caller's input, not an engine fault: a non-2xx answer, a
 * missing body, a timeout, a failed connection, a refused redirect chain or a user name or password in the URL
 * (refused before any connection, without repeating it) throw `BadRequestException`, and a body over the
 * cap throws `PayloadTooLargeException`. As plain Errors they left every send path as a 500 and
 * counted toward the send-pacing breaker. `SsrfBlockedError` is rethrown unchanged (bulk results, the send pacing
 * and the `message:failed` hook test for that class); a route that fetches a caller's URL maps it with
 * `clientFacingSsrfError`.
 *
 * Behind a session proxy a failed connection or a timeout before any response is answered 503
 * instead: undici reports a proxy that refuses, cannot be resolved or fails its handshake with the
 * same `fetch failed` as an unreachable target, so the two cannot be told apart, and blaming the
 * caller's URL for an operator's proxy outage would send the client to fix a link that works. Once a
 * response has arrived (a redirect counts) the target was reached, and its failures stay 400/413. The 503 is an
 * `EngineNotSentError`: the fetch runs before WhatsApp is asked, so a bulk item or a product send hands its
 * pacing admission back (a single send keeps its FAILED row, which counts). For the same reason every 400 and 413
 * here, and the SSRF block, carries `markNothingSent`: a keyed send frees its `Idempotency-Key` for them, as it
 * does for the 503.
 *
 * `sessionProxyUrl` is the egress proxy of the session the fetch is attributed to, or undefined for
 * a direct one. It is required rather than optional so a new call site cannot leave a proxied
 * session's fetch going direct by omission; `urlFetchProxy` applies the operator's opt-out.
 *
 * `opts.maxBytes` lowers the cap for a caller that needs less (a link preview's thumbnail). It only
 * tightens: a smaller MEDIA_DOWNLOAD_MAX_BYTES still wins.
 */
export async function loadRemoteMediaBuffer(
  url: string,
  sessionProxyUrl: string | undefined,
  opts: { maxBytes?: number } = {},
): Promise<{ data: Buffer; mimetype: string }> {
  const maxBytes = Math.min(
    opts.maxBytes ?? Number.POSITIVE_INFINITY,
    positiveIntFromEnv('MEDIA_DOWNLOAD_MAX_BYTES', DEFAULT_MEDIA_MAX_BYTES),
  );
  const timeoutMs = positiveIntFromEnv('MEDIA_DOWNLOAD_TIMEOUT_MS', DEFAULT_MEDIA_TIMEOUT_MS, MAX_TIMER_MS);

  if (urlCarriesCredentials(url)) {
    throw markNothingSent(new BadRequestException('Media URL must not contain credentials (userinfo)'));
  }

  // Always guarded (media SSRF is independent of the webhook opt-out); withSafeFetch validates the
  // host, pins a direct or SOCKS connection to the vetted IP, and validates every redirect hop the same
  // way. The streaming cap runs inside the callback so the connection stays open for the body read and is
  // torn down right after.
  const proxyUrl = urlFetchProxy(sessionProxyUrl);
  let responded = false;
  return withSafeFetch(
    url,
    { signal: AbortSignal.timeout(timeoutMs) },
    async response => {
      if (!response.ok) {
        throw new BadRequestException(`Media fetch failed with status ${response.status}`);
      }

      const declaredLength = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new PayloadTooLargeException(`Media exceeds the ${maxBytes}-byte limit`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new BadRequestException('Media response has no body');
      }

      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = (await reader.read()) as { done: boolean; value: Uint8Array };
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new PayloadTooLargeException(`Media exceeds the ${maxBytes}-byte limit`);
        }
        chunks.push(Buffer.from(value));
      }

      const mimetype = (response.headers.get('content-type') ?? '').split(';')[0].trim();
      return { data: Buffer.concat(chunks), mimetype };
    },
    {
      proxyUrl,
      followRedirects: true,
      onResponse: () => {
        responded = true;
      },
    },
  ).catch((error: unknown) => {
    if (error instanceof HttpException || error instanceof SsrfBlockedError) throw markNothingSent(error);
    // The guard's text repeats the URL that was fetched or the redirect target, so only a fixed one reaches the caller.
    if (error instanceof RedirectRefusedError) {
      logger.warn(`Media redirect refused: ${error.message}`);
      throw markNothingSent(
        new BadRequestException(
          'Media URL redirect refused (more than 5 redirects, a redirect from https to http, or a redirect to a URL with credentials)',
        ),
      );
    }
    // Matched by name: the abort reason is a DOMException, which need not share this realm's Error.
    const name = (error as { name?: unknown } | null)?.name;
    const proxyHop = proxyUrl !== undefined && !responded;
    if (name === 'TimeoutError' || name === 'AbortError') {
      if (proxyHop) {
        throw new EngineNotSentError(`Media fetch through the session proxy timed out after ${timeoutMs} ms`);
      }
      throw markNothingSent(new BadRequestException(`Media fetch timed out after ${timeoutMs} ms`));
    }
    // undici reports a failed connection as TypeError('fetch failed') and a body cut off mid-read
    // as TypeError('terminated'). Their cause can name the resolved address or the proxy, so it is
    // logged here and only a fixed message reaches the caller. Any other TypeError (a bad proxy URL,
    // a fault in this code) is a server fault and passes through.
    if (error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated')) {
      const cause: unknown = error.cause;
      logger.warn('Media fetch failed', { cause: cause instanceof Error ? cause.message : error.message });
      if (proxyHop) throw new EngineNotSentError('Media fetch through the session proxy failed');
      throw markNothingSent(new BadRequestException('Media fetch failed'));
    }
    throw error;
  });
}
