import * as http from 'http';
import type { AddressInfo } from 'net';
import { effectiveNetAllow, isNetHostAllowed, performPluginFetch } from './plugin-net';
import { withSafeFetch } from '../../common/security/ssrf-guard';

/** A stand-in for withSafeFetch that hands `use` a canned Response and records the init it was given. */
function fakeSafeFetch(response: Response, sink: { init?: RequestInit }): typeof withSafeFetch {
  return (<T>(_url: string, init: RequestInit, use: (r: Response) => Promise<T> | T): Promise<T> => {
    sink.init = init;
    return Promise.resolve(use(response));
  }) as unknown as typeof withSafeFetch;
}

function cannedResponse(body: string, headers: Record<string, string>, status = 200): Response {
  const bytes = new TextEncoder().encode(body);
  let read = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    headers: new Headers(headers),
    // Minimal ReadableStream-like body: yields the bytes once, then done.
    body: {
      getReader: () => ({
        read: () =>
          Promise.resolve(read ? { done: true, value: undefined } : ((read = true), { done: false, value: bytes })),
        cancel: () => Promise.resolve(),
      }),
    },
  } as unknown as Response;
}

describe('isNetHostAllowed', () => {
  it('denies by default (no allowlist)', () => {
    expect(isNetHostAllowed(undefined, 'https://api.example.com/x')).toBe(false);
    expect(isNetHostAllowed([], 'https://api.example.com/x')).toBe(false);
  });

  it("'*' allows any public host (the SSRF guard still blocks internal IPs at fetch time)", () => {
    expect(isNetHostAllowed(['*'], 'https://api.example.com/x')).toBe(true);
    expect(isNetHostAllowed(['*'], 'http://other.example.org:8080/y')).toBe(true);
  });

  it('matches host:port, defaulting the port from the scheme', () => {
    expect(isNetHostAllowed(['api.example.com:443'], 'https://api.example.com/x')).toBe(true);
    expect(isNetHostAllowed(['api.example.com:80'], 'http://api.example.com/x')).toBe(true);
    expect(isNetHostAllowed(['api.example.com:443'], 'https://api.example.com:8443/x')).toBe(false);
  });

  it('a bare host (no port) allows any port on that host', () => {
    expect(isNetHostAllowed(['api.example.com'], 'https://api.example.com:8443/x')).toBe(true);
    expect(isNetHostAllowed(['api.example.com'], 'https://other.example.com/x')).toBe(false);
  });

  it('rejects non-http(s) schemes and unparseable URLs', () => {
    expect(isNetHostAllowed(['*'], 'ftp://api.example.com/x')).toBe(false);
    expect(isNetHostAllowed(['*'], 'file:///etc/passwd')).toBe(false);
    expect(isNetHostAllowed(['*'], 'not a url')).toBe(false);
  });

  it('returns false immediately for non-string URLs including nested array DAGs', () => {
    let arrDag: unknown[] = ['x'];
    for (let i = 0; i < 29; i++) arrDag = [arrDag, arrDag];
    const start = performance.now();
    expect(isNetHostAllowed(['*'], arrDag as unknown as string)).toBe(false);
    expect(isNetHostAllowed(['*'], { toString: () => 'https://api.example.com' } as unknown as string)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('performPluginFetch', () => {
  it('routes through the safe-fetch guard and serializes the response', async () => {
    const sink: { init?: RequestInit } = {};
    const fetcher = fakeSafeFetch(cannedResponse('{"hello":"hi"}', { 'content-type': 'application/json' }), sink);

    const res = await performPluginFetch(
      'https://api.example.com/t',
      { method: 'POST', body: '{}', headers: { 'x-k': 'v' } },
      { fetch: fetcher },
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ hello: 'hi' });
    expect(res.headers['content-type']).toBe('application/json');
    // method/headers/body are passed to the guarded fetch (which does the SSRF pinning).
    expect(sink.init?.method).toBe('POST');
    expect(sink.init?.body).toBe('{}');
  });

  it('coerces a non-numeric timeoutMs to the default instead of throwing a RangeError', async () => {
    const sink: { init?: RequestInit } = {};
    const fetcher = fakeSafeFetch(cannedResponse('{}', { 'content-type': 'application/json' }), sink);
    // A string 'abc' would make AbortSignal.timeout(NaN) throw before the request runs; the coercion
    // must fall back to the default so the documented timeout clamp holds and the fetch proceeds.
    await expect(
      performPluginFetch('https://api.example.com/t', { timeoutMs: 'abc' as unknown as number }, { fetch: fetcher }),
    ).resolves.toMatchObject({ ok: true });
    expect(sink.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([1.5, 0.4, 2500.9])('accepts a fractional timeoutMs of %s', async timeoutMs => {
    // AbortSignal.timeout throws ERR_OUT_OF_RANGE for a non-integer, which failed the plugin's request.
    const fetcher = fakeSafeFetch(cannedResponse('{}', {}), {});
    await expect(
      performPluginFetch('https://api.example.com/t', { timeoutMs }, { fetch: fetcher }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('rejects a response whose declared content-length exceeds the cap', async () => {
    const sink: { init?: RequestInit } = {};
    const big = String(11 * 1024 * 1024);
    const fetcher = fakeSafeFetch(cannedResponse('x', { 'content-length': big }), sink);

    await expect(performPluginFetch('https://api.example.com/t', {}, { fetch: fetcher })).rejects.toThrow(/cap/i);
  });

  it('rejects once the global concurrent-fetch cap is reached, and recovers after slots free up', async () => {
    // Each in-flight fetch buffers up to the body cap host-side, so total buffering must stay bounded.
    // Hold all slots open with a gated fetch, prove the next call rejects fast, then drain and recover.
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const blocking = (<T>(_url: string, _init: RequestInit, use: (r: Response) => Promise<T> | T): Promise<T> =>
      gate.then(() => use(cannedResponse('{}', {})))) as unknown as typeof withSafeFetch;

    const inflight: Promise<unknown>[] = [];
    for (let i = 0; i < 16; i++) {
      inflight.push(performPluginFetch('https://api.example.com/t', {}, { fetch: blocking }));
    }
    // The 17th call reserves no slot — it rejects immediately without awaiting the gate.
    await expect(performPluginFetch('https://api.example.com/t', {}, { fetch: blocking })).rejects.toThrow(
      /too many concurrent/i,
    );

    release();
    await Promise.all(inflight);

    // Slots freed → a fresh fetch succeeds again.
    const sink: { init?: RequestInit } = {};
    await expect(
      performPluginFetch('https://api.example.com/t', {}, { fetch: fakeSafeFetch(cannedResponse('{}', {}), sink) }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('caps concurrent fetches per plugin at 8 so one slow plugin cannot starve other plugins', async () => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>(r => (releaseA = r));
    const gateB = new Promise<void>(r => (releaseB = r));
    const blockingA = (<T>(_url: string, _init: RequestInit, use: (r: Response) => Promise<T> | T): Promise<T> =>
      gateA.then(() => use(cannedResponse('{}', {})))) as unknown as typeof withSafeFetch;
    const blockingB = (<T>(_url: string, _init: RequestInit, use: (r: Response) => Promise<T> | T): Promise<T> =>
      gateB.then(() => use(cannedResponse('{}', {})))) as unknown as typeof withSafeFetch;

    const inFlightA: Promise<unknown>[] = [];
    const inFlightB: Promise<unknown>[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        inFlightA.push(performPluginFetch('https://api.example.com/a', {}, { fetch: blockingA, pluginId: 'plugin-a' }));
      }

      // Plugin A's 9th concurrent fetch is rejected immediately.
      await expect(
        performPluginFetch('https://api.example.com/a', {}, { fetch: blockingA, pluginId: 'plugin-a' }),
      ).rejects.toThrow(/plugin-a.*max 8/i);

      // Plugin B can still execute fetches cleanly while Plugin A holds all 8 of its own slots.
      const sinkB: { init?: RequestInit } = {};
      await expect(
        performPluginFetch(
          'https://api.example.com/b',
          {},
          { fetch: fakeSafeFetch(cannedResponse('{"ok":true}', {}), sinkB), pluginId: 'plugin-b' },
        ),
      ).resolves.toMatchObject({ ok: true, body: '{"ok":true}' });

      // Global cap (16) still applies across Plugin A (8) + Plugin B (8) -> Plugin C's 17th rejects.
      for (let i = 0; i < 8; i++) {
        inFlightB.push(performPluginFetch('https://api.example.com/b', {}, { fetch: blockingB, pluginId: 'plugin-b' }));
      }
      await expect(
        performPluginFetch('https://api.example.com/c', {}, { fetch: blockingB, pluginId: 'plugin-c' }),
      ).rejects.toThrow(/too many concurrent.*max 16/i);
    } finally {
      releaseA();
      releaseB();
      await Promise.allSettled([...inFlightA, ...inFlightB]);
    }

    // After draining, Plugin A can fetch again.
    await expect(
      performPluginFetch(
        'https://api.example.com/a',
        {},
        { fetch: fakeSafeFetch(cannedResponse('{}', {}), {}), pluginId: 'plugin-a' },
      ),
    ).resolves.toMatchObject({ ok: true });
  });

  it('treats a null init as no options and never holds a concurrency slot for it', async () => {
    // A sandboxed plugin can send `null` across the worker bridge; the `= {}` default only covers undefined.
    const sink: { init?: RequestInit } = {};
    const fetcher = fakeSafeFetch(cannedResponse('{}', {}), sink);
    for (let i = 0; i < 17; i++) {
      await expect(performPluginFetch('https://api.example.com/t', null, { fetch: fetcher })).resolves.toMatchObject({
        ok: true,
      });
    }
    expect(sink.init?.method).toBe('GET');
  });

  it('rejects non-string url or malformed init shapes (including nested array DAGs) without calling fetch', async () => {
    const fetchSpy = jest.fn();
    let arrDag: unknown[] = ['x'];
    for (let i = 0; i < 29; i++) arrDag = [arrDag, arrDag];

    const start = performance.now();
    await expect(
      performPluginFetch(arrDag as unknown as string, {}, { fetch: fetchSpy as unknown as typeof withSafeFetch }),
    ).rejects.toThrow(/url/i);
    await expect(
      performPluginFetch('https://api.example.com/t', arrDag as unknown as Record<string, unknown>, {
        fetch: fetchSpy as unknown as typeof withSafeFetch,
      }),
    ).rejects.toThrow(/plain object/i);
    await expect(
      performPluginFetch(
        'https://api.example.com/t',
        { method: arrDag as unknown as string },
        { fetch: fetchSpy as unknown as typeof withSafeFetch },
      ),
    ).rejects.toThrow(/method/i);
    await expect(
      performPluginFetch(
        'https://api.example.com/t',
        { headers: arrDag as unknown as Record<string, string> },
        { fetch: fetchSpy as unknown as typeof withSafeFetch },
      ),
    ).rejects.toThrow(/headers/i);
    await expect(
      performPluginFetch(
        'https://api.example.com/t',
        { headers: { 'x-k': arrDag as unknown as string } },
        { fetch: fetchSpy as unknown as typeof withSafeFetch },
      ),
    ).rejects.toThrow(/header/i);
    await expect(
      performPluginFetch(
        'https://api.example.com/t',
        { body: arrDag as unknown as string },
        { fetch: fetchSpy as unknown as typeof withSafeFetch },
      ),
    ).rejects.toThrow(/body/i);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Supported Uint8Array and Buffer binary bodies remain accepted.
    const sink: { init?: RequestInit } = {};
    const fetcher = fakeSafeFetch(cannedResponse('ok', {}), sink);
    const bytes = new Uint8Array([1, 2, 3]);
    await expect(
      performPluginFetch('https://api.example.com/upload', { method: 'POST', body: bytes }, { fetch: fetcher }),
    ).resolves.toMatchObject({ ok: true });
    expect(sink.init?.body).toBe(bytes);

    const buf = Buffer.from('hello');
    await expect(
      performPluginFetch('https://api.example.com/upload', { method: 'POST', body: buf }, { fetch: fetcher }),
    ).resolves.toMatchObject({ ok: true });
    expect(sink.init?.body).toBe(buf);
  });

  it('aborts a live local HTTP request when the external AbortSignal aborts', async () => {
    let requestReceived!: () => void;
    let serverClosed!: () => void;
    const onRequestReceived = new Promise<void>(resolve => (requestReceived = resolve));
    const onServerClosed = new Promise<void>(resolve => (serverClosed = resolve));

    const server = http.createServer(req => {
      requestReceived();
      req.on('close', () => serverClosed());
      // Intentionally hang without writing headers so only abort terminates the request.
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const controller = new AbortController();

    try {
      const fetchPromise = performPluginFetch(
        `http://127.0.0.1:${port}/hang`,
        { timeoutMs: 30_000 },
        {
          fetch: (url, init, use) => withSafeFetch(url, init, use, { guard: false }),
          signal: controller.signal,
        },
      );

      await onRequestReceived;
      controller.abort(new Error('capability timed out'));

      await expect(fetchPromise).rejects.toThrow();
      await onServerClosed;
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('effectiveNetAllow', () => {
  it('adds the https origin of each named config URL to the static allowlist', () => {
    expect(effectiveNetAllow(['api.static.com'], ['baseUrl'], { baseUrl: 'https://chat.acme.com' })).toEqual([
      'api.static.com',
      'https://chat.acme.com:443',
    ]);
  });
  it('grants a config host over https on its configured port only', () => {
    const allow = effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://chat.example.com' });
    expect(isNetHostAllowed(allow, 'https://chat.example.com/api')).toBe(true);
    expect(isNetHostAllowed(allow, 'https://chat.example.com:443/api')).toBe(true);
    expect(isNetHostAllowed(allow, 'http://chat.example.com/')).toBe(false);
    expect(isNetHostAllowed(allow, 'http://chat.example.com:6379/')).toBe(false);
    expect(isNetHostAllowed(allow, 'https://chat.example.com:6379/')).toBe(false);

    const withPort = effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://host.com:8443' });
    expect(isNetHostAllowed(withPort, 'https://host.com:8443/x')).toBe(true);
    expect(isNetHostAllowed(withPort, 'https://host.com/x')).toBe(false);
    expect(isNetHostAllowed(withPort, 'http://host.com:8443/x')).toBe(false);
  });
  it('ignores missing / non-string / non-https / credentialed config values', () => {
    expect(effectiveNetAllow([], ['baseUrl'], {})).toEqual([]);
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 42 })).toEqual([]);
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'not a url' })).toEqual([]);
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'http://x' })).toEqual([]); // https-only
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://u:p@x' })).toEqual([]); // no credentials
  });
  it("never admits the '*' wildcard sentinel from a config value, and preserves an explicit port", () => {
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://*' })).toEqual([]); // bare '*' would open all hosts
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://%2A' })).toEqual([]); // encoded '*' too
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://*:443/x' })).toEqual([]);
    expect(effectiveNetAllow([], ['baseUrl'], { baseUrl: 'https://host.com:8443' })).toEqual(['https://host.com:8443']);
  });

  it('matches uppercase entries in net.allow case-insensitively', () => {
    expect(isNetHostAllowed(['API.Example.COM'], 'https://api.example.com/v1')).toBe(true);
    expect(isNetHostAllowed(['HTTPS://API.Example.COM:443'], 'https://api.example.com/v1')).toBe(true);
  });
});
