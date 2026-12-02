import { fetch as undiciFetch } from 'undici';
import { loadRemoteMediaBuffer } from './load-remote-media';
import { BadRequestException, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common';
import { SsrfBlockedError } from '../security/ssrf-guard';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';
import { provesNothingSent } from '../errors/engine-not-sent.error';

// Media download goes through undici's fetch (via the SSRF-pinning helper); mock it, not global fetch.
jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

describe('loadRemoteMediaBuffer', () => {
  afterEach(() => {
    (undiciFetch as jest.Mock).mockReset();
    delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
  });

  // Build a Response-like with a single-chunk body stream.
  const fakeResponse = (bytes: number[], headers: Record<string, string>) => ({
    ok: true,
    status: 200,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    body: {
      getReader: () => {
        let done = false;
        return {
          read: () =>
            done
              ? Promise.resolve({ done: true, value: undefined })
              : ((done = true), Promise.resolve({ done: false, value: new Uint8Array(bytes) })),
          cancel: () => Promise.resolve(),
        };
      },
      cancel: () => Promise.resolve(),
    },
  });

  const redirectResponse = (location: string | undefined, status = 302) => ({
    ...fakeResponse([], location === undefined ? {} : { location }),
    ok: false,
    status,
  });

  type FetchCall = [url: string, init: { redirect?: string }];
  const fetchCalls = (): FetchCall[] => (undiciFetch as jest.Mock).mock.calls as FetchCall[];
  const requestedUrls = (): string[] => fetchCalls().map(([url]) => url);

  it('blocks an internal URL via the SSRF guard before any fetch', async () => {
    const fetchMock = undiciFetch as jest.Mock;
    const error = await loadRemoteMediaBuffer('http://127.0.0.1/x.png', undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsrfBlockedError);
    expect(provesNothingSent(error)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches a public URL and returns the bytes + content-type', async () => {
    const fetchMock = undiciFetch as jest.Mock;
    fetchMock.mockResolvedValue(fakeResponse([1, 2, 3], { 'content-type': 'image/png', 'content-length': '3' }));
    const res = await loadRemoteMediaBuffer('http://8.8.8.8/x.png', undefined);
    expect(res.mimetype).toBe('image/png');
    expect(Array.from(res.data)).toEqual([1, 2, 3]);
    expect(fetchMock).toHaveBeenCalledWith('http://8.8.8.8/x.png', expect.objectContaining({ redirect: 'manual' }));
  });

  describe('redirects', () => {
    const PNG = fakeResponse([4, 5, 6], { 'content-type': 'image/png', 'content-length': '3' });
    const failureOf = (url: string): Promise<unknown> =>
      loadRemoteMediaBuffer(url, undefined).then(
        () => undefined,
        (error: unknown) => error,
      );
    // The fixed text a client gets for a refused chain: it repeats no part of any URL.
    const REFUSED = /^Media URL redirect refused \(/;

    it.each([301, 302, 303, 307, 308])('follows a %i redirect and returns the final response body', async status => {
      (undiciFetch as jest.Mock)
        .mockResolvedValueOnce(redirectResponse('http://1.1.1.1/final.png', status))
        .mockResolvedValueOnce(PNG);

      const res = await loadRemoteMediaBuffer('http://8.8.8.8/start.png', undefined);

      expect(res.mimetype).toBe('image/png');
      expect(Array.from(res.data)).toEqual([4, 5, 6]);
      expect(requestedUrls()).toEqual(['http://8.8.8.8/start.png', 'http://1.1.1.1/final.png']);
      expect(fetchCalls().every(([, init]) => init.redirect === 'manual')).toBe(true);
    });

    it('resolves a relative Location against the URL it came from', async () => {
      (undiciFetch as jest.Mock).mockResolvedValueOnce(redirectResponse('/final.png')).mockResolvedValueOnce(PNG);

      await loadRemoteMediaBuffer('http://8.8.8.8/dir/start.png', undefined);

      expect(requestedUrls()).toEqual(['http://8.8.8.8/dir/start.png', 'http://8.8.8.8/final.png']);
    });

    it.each([300, 304])('does not follow a %i answer', async status => {
      (undiciFetch as jest.Mock).mockResolvedValue({ ...fakeResponse([], {}), ok: false, status });

      const error = await failureOf('http://8.8.8.8/start.png');

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toBe(`Media fetch failed with status ${status}`);
      expect(fetchCalls()).toHaveLength(1);
    });

    it('blocks a redirect to a loopback IP before requesting that destination', async () => {
      (undiciFetch as jest.Mock).mockResolvedValueOnce(redirectResponse('http://127.0.0.1/private.png'));

      const error = await failureOf('http://8.8.8.8/start.png');

      expect(error).toBeInstanceOf(SsrfBlockedError);
      expect(provesNothingSent(error)).toBe(true);
      expect(requestedUrls()).toEqual(['http://8.8.8.8/start.png']);
    });

    it('refuses a redirect without a Location as a blocked destination', async () => {
      (undiciFetch as jest.Mock).mockResolvedValueOnce(redirectResponse(undefined));

      const error = await failureOf('http://8.8.8.8/start.png');

      expect(error).toBeInstanceOf(SsrfBlockedError);
      expect(provesNothingSent(error)).toBe(true);
    });

    it('answers a fixed 400 for a chain over the hop limit', async () => {
      (undiciFetch as jest.Mock).mockImplementation(() => Promise.resolve(redirectResponse('http://1.1.1.1/next.png')));

      const error = await failureOf('http://8.8.8.8/start.png?token=secret');

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(REFUSED);
      expect((error as Error).message).not.toMatch(/secret|8\.8\.8\.8|1\.1\.1\.1/);
      // As a plain Error it was a 500 that counted toward the send breaker and kept the Idempotency-Key.
      expect(countsTowardSendBreaker(error)).toBe(false);
      expect(provesNothingSent(error)).toBe(true);
      // Five hops may be followed; the sixth 3xx is refused without requesting a seventh URL.
      expect(fetchCalls()).toHaveLength(6);
    });

    it('answers a fixed 400 for a redirect that downgrades from https to http', async () => {
      (undiciFetch as jest.Mock).mockResolvedValueOnce(redirectResponse('http://1.1.1.1/final.png'));

      const error = await failureOf('https://8.8.8.8/start.png');

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(REFUSED);
      expect((error as Error).message).not.toMatch(/1\.1\.1\.1/);
      expect(countsTowardSendBreaker(error)).toBe(false);
      expect(provesNothingSent(error)).toBe(true);
      expect(requestedUrls()).toEqual(['https://8.8.8.8/start.png']);
    });

    it('follows a downgrade when PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS=true', async () => {
      process.env.PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS = 'true';
      try {
        (undiciFetch as jest.Mock)
          .mockResolvedValueOnce(redirectResponse('http://1.1.1.1/final.png'))
          .mockResolvedValueOnce(PNG);

        const res = await loadRemoteMediaBuffer('https://8.8.8.8/start.png', undefined);

        expect(Array.from(res.data)).toEqual([4, 5, 6]);
      } finally {
        delete process.env.PLUGIN_DOWNLOAD_ALLOW_INSECURE_REDIRECTS;
      }
    });

    it('answers a fixed 400 for a redirect to a URL with credentials, without repeating them', async () => {
      (undiciFetch as jest.Mock).mockResolvedValueOnce(redirectResponse('http://user:secret@1.1.1.1/final.png'));

      const error = await failureOf('http://8.8.8.8/start.png');

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(REFUSED);
      expect((error as Error).message).not.toMatch(/user|secret/);
      expect(countsTowardSendBreaker(error)).toBe(false);
      expect(provesNothingSent(error)).toBe(true);
      expect(requestedUrls()).toEqual(['http://8.8.8.8/start.png']);
    });
  });

  it('rejects a body that exceeds the byte cap', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '2';
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1, 2, 3], { 'content-type': 'image/png' }));
    await expect(loadRemoteMediaBuffer('http://8.8.8.8/x.png', undefined)).rejects.toThrow(/exceeds/i);
  });

  /**
   * A URL that cannot be fetched is a fault in the caller's input. As a plain Error it left every
   * send path as a 500 and counted toward the send-pacing breaker, so a client with a dead link
   * could trip the breaker on a healthy session.
   */
  describe('maps a failed fetch to a client error', () => {
    const failureOf = async (): Promise<unknown> =>
      loadRemoteMediaBuffer('http://8.8.8.8/x.png', undefined).then(
        () => undefined,
        (error: unknown) => error,
      );

    it('answers 400 for a non-2xx response', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue({ ...fakeResponse([], {}), ok: false, status: 404 });
      const error = await failureOf();
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toBe('Media fetch failed with status 404');
      expect(countsTowardSendBreaker(error)).toBe(false);
      // Raised before anything reached WhatsApp, so a keyed send frees its Idempotency-Key.
      expect(provesNothingSent(error)).toBe(true);
    });

    it('answers 413 for a declared or streamed size over the cap', async () => {
      process.env.MEDIA_DOWNLOAD_MAX_BYTES = '2';
      (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1], { 'content-length': '3' }));
      const declared = await failureOf();
      expect(declared).toBeInstanceOf(PayloadTooLargeException);
      expect(countsTowardSendBreaker(declared)).toBe(false);
      expect(provesNothingSent(declared)).toBe(true);

      (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1, 2, 3], {}));
      const streamed = await failureOf();
      expect(streamed).toBeInstanceOf(PayloadTooLargeException);
      expect(provesNothingSent(streamed)).toBe(true);
    });

    it('answers 400 for a response without a body', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue({ ...fakeResponse([], {}), body: null });
      const error = await failureOf();
      expect(error).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(error)).toBe(true);
    });

    it('answers 400 for a timeout', async () => {
      (undiciFetch as jest.Mock).mockRejectedValue(new DOMException('aborted', 'TimeoutError'));
      const error = await failureOf();
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(/^Media fetch timed out after \d+ ms$/);
      expect(provesNothingSent(error)).toBe(true);
    });

    it('answers 400 for a failed connection without echoing its cause', async () => {
      (undiciFetch as jest.Mock).mockRejectedValue(
        new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:443') }),
      );
      const error = await failureOf();
      expect(error).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify((error as BadRequestException).getResponse())).not.toContain('10.0.0.5');
      expect(countsTowardSendBreaker(error)).toBe(false);
      expect(provesNothingSent(error)).toBe(true);
    });

    it('answers 400 for a body cut off mid-read', async () => {
      const reader = { read: () => Promise.reject(new TypeError('terminated')), cancel: () => Promise.resolve() };
      const response = fakeResponse([], {});
      (undiciFetch as jest.Mock).mockResolvedValue({
        ...response,
        body: { ...response.body, getReader: () => reader },
      });
      expect(await failureOf()).toBeInstanceOf(BadRequestException);
    });

    // A malformed proxy URL or a fault in this code is a server fault: it stays a 500.
    it('leaves any other TypeError unchanged', async () => {
      const invalid = new TypeError('Invalid URL');
      (undiciFetch as jest.Mock).mockRejectedValue(invalid);
      expect(await failureOf()).toBe(invalid);
      expect(provesNothingSent(invalid)).toBe(false);
    });

    it('leaves any other error unchanged', async () => {
      const boom = new Error('Unsupported proxy protocol: gopher:');
      (undiciFetch as jest.Mock).mockRejectedValue(boom);
      expect(await failureOf()).toBe(boom);
    });
  });

  // The credentials refusal parses the URL first; one that does not parse is the SSRF guard's to name.
  it('leaves an unparsable URL to the SSRF guard', async () => {
    const error = await loadRemoteMediaBuffer('http://', undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SsrfBlockedError);
    expect((error as Error).message).toMatch(/^Invalid URL/);
    expect(undiciFetch).not.toHaveBeenCalled();
  });

  /**
   * undici reports a session proxy that refuses the connection, cannot be resolved or fails its
   * handshake with the same `fetch failed` as an unreachable target. Answering 400 there blamed the
   * caller's URL for the operator's proxy outage.
   */
  describe('behind a session proxy', () => {
    const PROXY = 'http://user:secret@proxy.example:3128';
    const failureOf = async (): Promise<unknown> =>
      loadRemoteMediaBuffer('http://8.8.8.8/x.png', PROXY).then(
        () => undefined,
        (error: unknown) => error,
      );

    it('answers 503 for a failed connection, without the proxy or its credentials', async () => {
      (undiciFetch as jest.Mock).mockRejectedValue(
        new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:3128') }),
      );
      const error = await failureOf();
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      const body = JSON.stringify((error as ServiceUnavailableException).getResponse());
      expect(body).not.toMatch(/10\.0\.0\.5|proxy\.example|secret/);
      expect(countsTowardSendBreaker(error)).toBe(false);
      // Nothing reached WhatsApp, so a bulk item or a product send hands its admission back.
      expect(sentNothing(error)).toBe(true);
    });

    it('answers 503 for a timeout before any response', async () => {
      (undiciFetch as jest.Mock).mockRejectedValue(new DOMException('aborted', 'TimeoutError'));
      const error = await failureOf();
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(countsTowardSendBreaker(error)).toBe(false);
      expect(sentNothing(error)).toBe(true);
    });

    it('keeps 400 once the target has answered', async () => {
      (undiciFetch as jest.Mock).mockResolvedValue({ ...fakeResponse([], {}), ok: false, status: 404 });
      expect(await failureOf()).toBeInstanceOf(BadRequestException);

      const reader = { read: () => Promise.reject(new TypeError('terminated')), cancel: () => Promise.resolve() };
      const response = fakeResponse([], {});
      (undiciFetch as jest.Mock).mockResolvedValue({
        ...response,
        body: { ...response.body, getReader: () => reader },
      });
      expect(await failureOf()).toBeInstanceOf(BadRequestException);
    });

    // The first hop answered with a redirect, so the proxy demonstrably works: a failure on the next hop is the target's.
    it('keeps 400 when a later hop fails after a redirect arrived', async () => {
      (undiciFetch as jest.Mock)
        .mockResolvedValueOnce(redirectResponse('http://1.1.1.1/final.png'))
        .mockRejectedValueOnce(new TypeError('fetch failed'));
      const failed = await failureOf();
      expect(failed).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(failed)).toBe(true);

      (undiciFetch as jest.Mock)
        .mockResolvedValueOnce(redirectResponse('http://1.1.1.1/final.png'))
        .mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'));
      expect(await failureOf()).toBeInstanceOf(BadRequestException);
    });

    it('keeps 400 when SESSION_PROXY_URL_FETCH=false sends the fetch direct', async () => {
      process.env.SESSION_PROXY_URL_FETCH = 'false';
      try {
        (undiciFetch as jest.Mock).mockRejectedValue(new TypeError('fetch failed'));
        expect(await failureOf()).toBeInstanceOf(BadRequestException);
      } finally {
        delete process.env.SESSION_PROXY_URL_FETCH;
      }
    });
  });
});
