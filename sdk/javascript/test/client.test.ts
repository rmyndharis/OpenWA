import { describe, expect, it, vi } from 'vitest';
import {
  OpenWAClient,
  buildUrl,
  OpenWAApiError,
  OpenWAAuthError,
  OpenWAForbiddenError,
  OpenWANotFoundError,
  OpenWAConflictError,
  OpenWARateLimitError,
  OpenWANotImplementedError,
  OpenWAServiceUnavailableError,
  OpenWATimeoutError,
  classifyApiError,
} from '../src';
import type { FetchLike } from '../src';
import { redactMessageUrls, redactUrl } from '../src/http';
import { MockTransport, type MockResponseSpec } from './helpers';

function client(transport: MockTransport): OpenWAClient {
  return new OpenWAClient({
    baseUrl: 'http://localhost:2785',
    apiKey: 'owa_k1_test',
    fetch: transport.asFetch(),
  });
}

describe('OpenWAClient', () => {
  // A client that is logged, inspected or captured by an error tracker while a call is debugged must not
  // write its bearer-equivalent key out.
  it('does not show the API key when the client is printed or serialized', () => {
    const secret = 'owa_k1_do_not_print';
    const printed = new OpenWAClient({ baseUrl: 'http://localhost:2785', apiKey: secret });

    // What a logger, util.inspect and an error tracker walk is the enumerable own properties.
    const seen = new Set<unknown>();
    const reachable = (value: unknown): boolean => {
      if (typeof value === 'string') return value.includes(secret);
      if (typeof value !== 'object' || value === null || seen.has(value)) return false;
      seen.add(value);
      return Object.values(value).some(reachable);
    };
    expect(reachable(printed)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(printed, 'config')?.enumerable).toBe(false);
  });

  it('requires baseUrl and apiKey', () => {
    expect(() => new OpenWAClient({ baseUrl: '', apiKey: 'x' })).toThrow(/baseUrl is required/);
    expect(() => new OpenWAClient({ baseUrl: '   \n\t', apiKey: 'x' })).toThrow(/baseUrl is required/);
    expect(() => new OpenWAClient({ baseUrl: 'http://x', apiKey: '' })).toThrow(/apiKey is required/);
  });

  it('refuses unparseable or hostless baseUrl without repeating it and trims surrounding spaces', async () => {
    for (const bad of [
      '//h.example',
      'https://:8080',
      'https://u:SE/CRET@h.invalid',
      'https://u:SE\\CRET@h.invalid',
      'http://my host:2785',
      'unix:/run/gw.sock',
      'file:///etc/passwd',
      'mailto:a@b.com',
    ]) {
      let caught: unknown;
      try {
        new OpenWAClient({ baseUrl: bad, apiKey: 'k' });
      } catch (err) {
        caught = err;
      }
      expect(caught, bad).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toContain('must be an absolute URL with a host');
      expect(err.cause).toBeUndefined();
      const rendered = `${err.message}\n${String(err)}`;
      for (const secret of ['CRET', 'u:SE', 'h.invalid', 'h.example', '8080', 'my host', 'gw.sock', 'passwd', 'a@b.com']) {
        expect(rendered, `${bad} leaked ${secret}`).not.toContain(secret);
      }
    }

    const t = new MockTransport().on('GET', '/api/sessions', { body: [] });
    const trimmed = new OpenWAClient({ baseUrl: ' https://gw.example \n', apiKey: 'k', fetch: t.asFetch() });
    await trimmed.sessions.list();
    expect(t.lastCall!.url).toBe('https://gw.example/api/sessions');

    for (const valid of [
      'http://localhost:2785/openwa',
      'https://u:p@gw.example',
      'HTTP://openwa:2785',
      'https:\\\\u:S@h',
    ]) {
      expect(() => new OpenWAClient({ baseUrl: valid, apiKey: 'k' }), valid).not.toThrow();
    }
  });

  it('sends the API key as X-API-Key and JSON content type', async () => {
    const t = new MockTransport().on('GET', '/api/sessions', { body: [] });
    await client(t).sessions.list();
    expect(t.lastCall!.headers['x-api-key']).toBe('owa_k1_test');
    expect(t.lastCall!.headers['content-type']).toBe('application/json');
  });

  it('strips a trailing slash from baseUrl', async () => {
    const t = new MockTransport().on('GET', '/api/sessions', { body: [] });
    const c = new OpenWAClient({ baseUrl: 'http://localhost:2785/', apiKey: 'k', fetch: t.asFetch() });
    await c.sessions.list();
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions');
  });

  it('keeps a base URL path prefix on typed and raw calls', async () => {
    // Behind a reverse proxy at /openwa/, losing the prefix would send every call to a route that 404s.
    const t = new MockTransport().on('GET', '/openwa/', { body: [] });
    const c = new OpenWAClient({ baseUrl: 'http://h/openwa/', apiKey: 'k', fetch: t.asFetch() });
    await c.sessions.list();
    await c.request({ method: 'GET', path: '//api/x', query: { limit: 5 } });
    expect(t.calls.map(call => call.url)).toEqual(['http://h/openwa/api/sessions', 'http://h/openwa//api/x?limit=5']);
  });

  it('does not auto-follow redirects (passes redirect: manual to fetch)', async () => {
    // Auto-following a redirect would re-send X-API-Key to the redirect target,
    // potentially a different origin. The SDK must not follow silently.
    let seenInit: RequestInit | undefined;
    const recordingFetch: FetchLike = async (_url, init) => {
      seenInit = init as RequestInit;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', fetch: recordingFetch });
    await c.health.check();
    expect(seenInit?.redirect).toBe('manual');
  });

  it('treats an unfollowed redirect (3xx) as an error', async () => {
    // Redirects are never followed, so a 3xx is not a usable response — it must throw, keeping the
    // JS transport aligned with the Python and PHP SDKs (which now also error on >= 300).
    const redirectingFetch: FetchLike = async () =>
      new Response('{"redirected":true}', { status: 302, headers: { location: 'http://evil.example/x' } });
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', fetch: redirectingFetch });
    await expect(c.sessions.list()).rejects.toThrow();
  });

  it('surfaces a real opaque unfollowed redirect (status 0) as a clear OpenWAApiError', async () => {
    // With `redirect: 'manual'` the runtime returns an opaque response with status 0 (not a 3xx);
    // this is the actual shape the no-redirect guard produces, and it must throw a clear error.
    const opaqueRedirectFetch: FetchLike = async () => Response.error();
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', fetch: opaqueRedirectFetch });
    const err = await c.sessions.list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenWAApiError);
    expect((err as OpenWAApiError).status).toBe(0);
    expect((err as OpenWAApiError).message).toMatch(/redirect/i);
  });

  it('percent-encodes path segments but keeps @ in JIDs readable', async () => {
    const t = new MockTransport().on('GET', /\/history$/, { body: [] });
    await client(t).messages.history('s', 'a@c.us');
    expect(t.lastCall!.url).toContain('/messages/a@c.us/history'); // @ preserved
    const t2 = new MockTransport().on('GET', /\/history$/, { body: [] });
    await client(t2).messages.history('s', 'weird/id#x');
    expect(t2.lastCall!.url).toContain('weird%2Fid%23x'); // path-breaking chars encoded
  });

  it('refuses an empty or dot id instead of letting fetch collapse the path to the parent resource', async () => {
    const t = new MockTransport().passthrough({ status: 204 });
    const c = client(t);
    await expect(c.webhooks.delete('s1', '..')).rejects.toThrow(TypeError);
    await expect(c.contacts.delete('s1', '.')).rejects.toThrow(TypeError);
    await expect(c.templates.delete('s1', '')).rejects.toThrow(TypeError);
    await expect(c.request({ method: 'DELETE', path: '/api/sessions/s1/labels/%2E%2e' })).rejects.toThrow(TypeError);
    // The URL parser also reads `\` as `/`, drops tab and newline, and trims trailing controls and spaces.
    for (const tail of ['labels\\..', 'labels/\t..', 'labels/.\n.', 'labels/.. ', 'labels/..\x00\x1f ']) {
      const path = `/api/sessions/s1/${tail}`;
      await expect(c.request({ method: 'DELETE', path })).rejects.toThrow(TypeError);
    }
    const start = Date.now();
    await expect(
      c.request({ method: 'DELETE', path: `/api/sessions/s1/labels/..${' '.repeat(50_000)}` }),
    ).rejects.toThrow(TypeError);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(t.calls).toHaveLength(0);

    // Dots inside an id, and a dot-only query value, are not path segments and still go out.
    await c.webhooks.delete('s1', '628123@c.us');
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions/s1/webhooks/628123@c.us');
    await c.request({ method: 'GET', path: '/api/sessions/s1/labels/a.b?x=/..' });
    expect(t.calls).toHaveLength(2);
  });

  it('refuses a dot part inside an id, which a proxy decoding %2F would resolve', async () => {
    // Sent as one encoded segment ("..%2Fx"), such an id reaches another route behind a proxy that decodes
    // %2F before it resolves dot segments (nginx with a URI on proxy_pass).
    const t = new MockTransport().passthrough({ status: 204 });
    const c = client(t);
    await expect(c.templates.delete('S', '../../../sessions/V')).rejects.toThrow(TypeError);
    await expect(c.webhooks.delete('s1', 'a/./b')).rejects.toThrow(TypeError);
    const raw = { method: 'DELETE' as const, path: '/api/sessions/s1/contacts/..%2Fwebhooks%2Fw1' };
    await expect(c.request(raw)).rejects.toThrow(TypeError);
    expect(t.calls).toHaveLength(0);

    // A slash inside an id with no dot part, as a caller-chosen batch or label id may hold, still goes out.
    await c.webhooks.delete('s1', 'a/b');
    await c.webhooks.delete('s1', 'v1.0/x');
    expect(t.calls.map(call => call.url)).toEqual([
      'http://localhost:2785/api/sessions/s1/webhooks/a%2Fb',
      'http://localhost:2785/api/sessions/s1/webhooks/v1.0%2Fx',
    ]);
  });

  it('refuses an id encodeURIComponent cannot encode as a rejection, not a synchronous throw', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: {} });
    const c = client(t);
    let pending: Promise<unknown> | undefined;
    // A lone surrogate, as left by cutting a string inside an emoji.
    expect(() => {
      pending = c.contacts.get('s1', '\uD800');
    }).not.toThrow();
    await expect(pending).rejects.toThrow(TypeError);
    expect(t.calls).toHaveLength(0);
  });

  it('encodes the sendMedia route segment, so it cannot add a query or fragment', async () => {
    const t = new MockTransport().passthrough({ status: 201, body: { messageId: 'm', timestamp: 1 } });
    await client(t).sendMedia('s1', 'send-image?x=1#f', { chatId: 'a@c.us', url: 'https://x.test/i.png' });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions/s1/messages/send-image%3Fx%3D1%23f');
  });

  it('refuses a raw path that does not begin with a slash, so the request never leaves the base host', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    const c = client(t);
    for (const path of ['.example.net/api/sessions', '@example.net/x', 'api/sessions', '']) {
      await expect(c.request({ method: 'GET', path })).rejects.toThrow(TypeError);
      await expect(c.requestBytes({ method: 'GET', path })).rejects.toThrow(TypeError);
    }
    expect(t.calls).toHaveLength(0);
  });

  it('sends a raw path with a trailing slash, a double slash or only a slash as written', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    const c = client(t);
    for (const path of ['/api/sessions/', '/api/sessions//x', '/']) {
      await c.request({ method: 'GET', path });
      expect(t.lastCall!.url).toBe(`http://localhost:2785${path}`);
    }
    await c.requestBytes({ method: 'GET', path: '/api/search/', query: { q: 'x' } });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/search/?q=x');
    // A space before an appended query is not trailing, so `.. ` is sent as `..%20`, not as a dot segment.
    await c.request({ method: 'GET', path: '/api/labels/.. ', query: { q: 'x' } });
    expect(t.calls).toHaveLength(5);
  });

  it('serializes query params and skips null/undefined', async () => {
    const t = new MockTransport().on('GET', /\/messages/, { body: [] });
    await client(t).messages.list('s1', { chatId: 'a@c.us', from: undefined, limit: 10 });
    expect(t.lastCall!.url).toContain('chatId=a%40c.us');
    expect(t.lastCall!.url).toContain('limit=10');
    expect(t.lastCall!.url).not.toContain('from=');
  });

  it('appends query params to a query string already in the path', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    await client(t).request({ method: 'GET', path: '/api/sessions?limit=5', query: { name: 'x' } });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions?limit=5&name=x');
  });

  it('puts query params before the fragment of a raw path', async () => {
    const cases: Array<[string, string]> = [
      ['/api/sessions#tab', '/api/sessions?name=x#tab'],
      ['/api/sessions?limit=5#tab', '/api/sessions?limit=5&name=x#tab'],
      ['/api/sessions#tab?fake=1', '/api/sessions?name=x#tab?fake=1'],
      ['/api/sessions#', '/api/sessions?name=x#'],
    ];
    for (const [path, expected] of cases) {
      const t = new MockTransport().passthrough({ status: 200, body: [] });
      await client(t).request({ method: 'GET', path, query: { name: 'x' } });
      expect(t.lastCall!.url).toBe(`http://localhost:2785${expected}`);
      expect(new URL(t.lastCall!.url).searchParams.get('name')).toBe('x');
    }
  });

  // A URLSearchParams and a Map are objects too, so the raw request accepts them as a query. Their entries
  // are not own properties; read as such, they sent the call unfiltered.
  it('serializes a URLSearchParams query', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    await client(t).request({
      method: 'GET',
      path: '/api/sessions/s1/messages',
      query: new URLSearchParams({ chatId: '628123@c.us', limit: '10' }),
    });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions/s1/messages?chatId=628123%40c.us&limit=10');
  });

  it('sends every value of a repeated URLSearchParams key', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    const query = new URLSearchParams();
    query.append('type', 'text');
    query.append('type', 'image');
    await client(t).request({ method: 'GET', path: '/api/sessions/s1/messages', query });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions/s1/messages?type=text&type=image');
  });

  it('serializes a Map query like the same plain object', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    const query = new Map<string, unknown>([
      ['chatId', 'a@c.us'],
      ['limit', 10],
      ['from', undefined],
      ['to', null],
      ['fromMe', false],
      ['types', ['text', 'image']],
    ]);
    const c = client(t);
    await c.request({ method: 'GET', path: '/api/sessions/s1/messages', query });
    await c.request({ method: 'GET', path: '/api/sessions/s1/messages', query: Object.fromEntries(query) });
    expect(t.calls[0].url).toBe(
      'http://localhost:2785/api/sessions/s1/messages?chatId=a%40c.us&limit=10&fromMe=false&types=text%2Cimage',
    );
    expect(t.calls[1].url).toBe(t.calls[0].url);
  });

  it('puts a URLSearchParams query after the query string of a raw path and before its fragment', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    await client(t).request({
      method: 'GET',
      path: '/api/sessions?limit=5#tab',
      query: new URLSearchParams({ name: 'x' }),
    });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/sessions?limit=5&name=x#tab');
  });

  it('adds no query string for an empty URLSearchParams or Map', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    const c = client(t);
    await c.request({ method: 'GET', path: '/api/sessions', query: new URLSearchParams() });
    await c.request({ method: 'GET', path: '/api/sessions', query: new Map() });
    expect(t.calls.map(call => call.url)).toEqual([
      'http://localhost:2785/api/sessions',
      'http://localhost:2785/api/sessions',
    ]);
  });

  it('serializes a Map query for requestBytes and a URLSearchParams query for buildUrl', async () => {
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    await client(t).requestBytes({ method: 'GET', path: '/api/search/', query: new Map([['q', 'x']]) });
    expect(t.lastCall!.url).toBe('http://localhost:2785/api/search/?q=x');
    expect(buildUrl('http://localhost:2785/', '/api/search', new URLSearchParams({ q: 'a b' }))).toBe(
      'http://localhost:2785/api/search?q=a+b',
    );
  });

  it('maps a 404 to OpenWANotFoundError with parsed body', async () => {
    const t = new MockTransport().on('GET', '/api/sessions/missing', {
      status: 404,
      body: { statusCode: 404, message: 'Session not found', error: 'Not Found' },
    });
    await expect(client(t).sessions.get('missing')).rejects.toBeInstanceOf(OpenWANotFoundError);
    await expect(client(t).sessions.get('missing')).rejects.toMatchObject({ status: 404 });
  });

  it('maps a 503 to OpenWAServiceUnavailableError', async () => {
    // The gateway answers 503 when the engine never confirmed an operation: a transport failure, which
    // is worth retrying, as a 429 is. It used to fall through to the base class while 501, which is
    // permanent, had a subclass of its own.
    const t = new MockTransport().on('POST', '/api/sessions/s1/messages/send-text', {
      status: 503,
      body: { statusCode: 503, message: 'WhatsApp did not answer in time', error: 'Service Unavailable' },
    });
    await expect(client(t).messages.sendText('s1', { chatId: 'c@c.us', text: 'x' })).rejects.toBeInstanceOf(
      OpenWAServiceUnavailableError,
    );
  });

  it('renders a non-envelope error body as JSON in the message', async () => {
    // The readiness probe answers 503 with `{ status, details }`, which has no `statusCode`/`message`.
    const t = new MockTransport().on('GET', '/api/health/ready', {
      status: 503,
      body: { status: 'error', details: { mainDatabase: { status: 'down' } } },
    });
    const err = await client(t)
      .health.ready()
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(OpenWAServiceUnavailableError);
    expect((err as OpenWAApiError).message).toContain('"mainDatabase":{"status":"down"}');
    expect((err as OpenWAApiError).message).not.toContain('[object Object]');
  });

  it('renders non-envelope JSON arrays and envelopes without message as valid JSON without [object Object]', async () => {
    const arrayErr = await OpenWAApiError.fromResponse(
      new Response(JSON.stringify([{ field: 'chatId', error: 'invalid' }]), {
        status: 400,
        statusText: 'Bad Request',
      }),
      'POST /api/sessions/s1/messages/send-text',
    );
    expect(arrayErr.message).toContain('{"field":"chatId","error":"invalid"}');
    expect(arrayErr.message).not.toContain('[object Object]');

    const mixedErr = await OpenWAApiError.fromResponse(
      new Response(JSON.stringify({ statusCode: 400, message: ['bad', { detail: 'x' }, null] }), {
        status: 400,
        statusText: 'Bad Request',
      }),
      'POST /api/sessions/s1/messages/send-text',
    );
    expect(mixedErr.message).toContain('bad, {"detail":"x"}, null');
    expect(mixedErr.message).not.toContain('[object Object]');

    const noMessageEnv = await OpenWAApiError.fromResponse(
      new Response(JSON.stringify({ statusCode: 503, details: { db: 'down' } }), {
        status: 503,
        statusText: 'Service Unavailable',
      }),
      'GET /api/health/ready',
    );
    expect(noMessageEnv.message).toContain('{"statusCode":503,"details":{"db":"down"}}');

    const emptyErr = await OpenWAApiError.fromResponse(
      new Response('', { status: 502, statusText: '' }),
      'GET /api/sessions',
    );
    expect(emptyErr.message).toContain('no response body');
  });

  it('exposes all expected resource properties', () => {
    const c = client(new MockTransport());
    for (const r of [
      'sessions',
      'messages',
      'contacts',
      'groups',
      'webhooks',
      'chats',
      'status',
      'health',
      'labels',
      'channels',
      'catalog',
      'templates',
      'search',
      'profile',
      'calls',
    ]) {
      expect(c).toHaveProperty(r);
    }
  });

  it('treats 204 as a null result', async () => {
    const t = new MockTransport().on('DELETE', '/api/sessions/x', { status: 204 });
    await expect(client(t).sessions.delete('x')).resolves.toBeNull();
  });

  it('OpenWAApiError.fromResponse parses the NestJS envelope', async () => {
    const t = new MockTransport().on('POST', /send-text/, {
      status: 409,
      body: { statusCode: 409, message: 'Engine not ready', error: 'Conflict' },
    });
    await expect(client(t).messages.sendText('s', { chatId: 'a@c.us', text: 'hi' })).rejects.toBeInstanceOf(
      OpenWAApiError,
    );
  });

  // A stock production gateway runs the ValidationPipe with `disableErrorMessages`, so NestJS omits
  // `error` and answers `{ statusCode, message }`. Every case above sends the three-key development
  // shape, which is why the suite stayed green while this body rendered as "[object Object]".
  it('parses the envelope a production gateway actually sends, with no `error` key', async () => {
    const t = new MockTransport().on('POST', '/api/sessions', {
      status: 400,
      body: { message: 'Bad Request', statusCode: 400 },
    });
    const err = await client(t)
      .sessions.create({ name: 'x' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(OpenWAApiError);
    expect((err as OpenWAApiError).message).toContain('Bad Request');
    expect((err as OpenWAApiError).message).not.toContain('[object Object]');
    expect((err as OpenWAApiError).status).toBe(400);
    // No `error` key was sent, so there is no kind to report — undefined, not a stringified object.
    expect((err as OpenWAApiError).errorKind).toBeUndefined();
  });

  it('still reads `error` as the kind when the gateway sends one', async () => {
    const t = new MockTransport().on('POST', '/api/sessions', {
      status: 400,
      body: { message: ['name must be a string'], error: 'Bad Request', statusCode: 400 },
    });
    const err = await client(t)
      .sessions.create({ name: 'x' })
      .catch((e: unknown) => e);

    expect((err as OpenWAApiError).errorKind).toBe('Bad Request');
    expect((err as OpenWAApiError).message).toContain('name must be a string');
  });

  it('maps each status code to its typed error subclass', async () => {
    const cases: Array<[number, new (...a: never[]) => OpenWAApiError]> = [
      [401, OpenWAAuthError],
      [403, OpenWAForbiddenError],
      [404, OpenWANotFoundError],
      [409, OpenWAConflictError],
      [429, OpenWARateLimitError],
      [501, OpenWANotImplementedError],
    ];
    for (const [status, cls] of cases) {
      const t = new MockTransport().on('GET', '/api/sessions', {
        status,
        body: { statusCode: status, message: 'x', error: 'E' },
      });
      await expect(client(t).sessions.list()).rejects.toBeInstanceOf(cls);
    }
  });

  it('exposes the body code, the retry delay and the response headers on an API error', async () => {
    const fail = async (spec: MockResponseSpec): Promise<OpenWAApiError> =>
      (await client(new MockTransport().passthrough(spec))
        .sessions.list()
        .catch((e: unknown) => e)) as OpenWAApiError;

    const throttled = await fail({
      status: 429,
      headers: { 'Retry-After': '7' },
      body: { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
    });
    expect(throttled).toBeInstanceOf(OpenWARateLimitError);
    expect(throttled.retryAfterSeconds).toBe(7);
    expect(throttled.code).toBeUndefined();
    expect(throttled.reason).toBeUndefined();
    expect(throttled.headers?.get('retry-after')).toBe('7');

    // Send pacing puts its wait in the body; a header must not shorten it.
    const pacing = {
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Daily send cap reached',
      code: 'SEND_PACING_LIMITED',
      reason: 'daily_cap',
      retryAfterSeconds: 34521,
    };
    for (const headers of [undefined, { 'Retry-After': '1' }]) {
      const err = await fail({ status: 429, headers, body: pacing });
      expect(err.code).toBe('SEND_PACING_LIMITED');
      expect(err.reason).toBe('daily_cap');
      expect(err.retryAfterSeconds).toBe(34521);
    }

    const dated = await fail({ status: 503, headers: { 'Retry-After': new Date(Date.now() + 2000).toUTCString() } });
    expect(dated.retryAfterSeconds).toBeGreaterThanOrEqual(0);
    expect(dated.retryAfterSeconds).toBeLessThanOrEqual(3);
    // Only whole seconds or an HTTP date count; Date.parse would read '-5' or '1.5' as a past date.
    for (const bad of ['soon', '-5', '1.5', 'Tue 5']) {
      expect((await fail({ status: 503, headers: { 'Retry-After': bad } })).retryAfterSeconds).toBeUndefined();
    }

    // A wait is capped at 2147483 seconds, the longest a caller can pass to setTimeout (times 1000) without
    // it firing at once, whether it comes from the header, an HTTP date or the body.
    const ceiling = 2147483;
    for (const huge of ['9999999999', '1'.repeat(25), '9'.repeat(400), '2147484']) {
      expect((await fail({ status: 503, headers: { 'Retry-After': huge } })).retryAfterSeconds).toBe(ceiling);
    }
    expect((await fail({ status: 503, headers: { 'Retry-After': '2147483' } })).retryAfterSeconds).toBe(ceiling);
    expect((await fail({ status: 503, headers: { 'Retry-After': '86400' } })).retryAfterSeconds).toBe(86400);
    const farDate = await fail({ status: 503, headers: { 'Retry-After': 'Fri, 31 Dec 9999 23:59:59 GMT' } });
    expect(farDate.retryAfterSeconds).toBe(ceiling);
    for (const retryAfterSeconds of [1e300, 9999999999, 2147483.5]) {
      const err = await fail({ status: 429, body: { statusCode: 429, message: 'x', retryAfterSeconds } });
      expect(err.retryAfterSeconds).toBe(ceiling);
    }

    const logout = await fail({
      status: 502,
      body: { statusCode: 502, message: 'x', code: 'SESSION_LOGOUT_INCOMPLETE' },
    });
    expect(logout.code).toBe('SESSION_LOGOUT_INCOMPLETE');
    const plain = await fail({ status: 500, text: 'oops', contentType: 'text/plain' });
    expect(plain.code).toBeUndefined();
    expect(plain.retryAfterSeconds).toBeUndefined();
  });

  it('keeps the text of an error body that is not JSON, and names the error', async () => {
    // A proxy in front of the gateway answers 502 with a page of its own.
    const page = '<html>Bad Gateway</html>';
    const t = new MockTransport().on('GET', '/api/sessions', { status: 502, text: page, contentType: 'text/html' });
    const err = (await client(t)
      .sessions.list()
      .catch((e: unknown) => e)) as OpenWAApiError;

    expect(err).toBeInstanceOf(OpenWAApiError);
    expect(err.name).toBe('OpenWAApiError');
    expect(err.status).toBe(502);
    expect(err.body).toBe(page);
    expect(err.message).toContain(page);
  });

  it('joins a list of validation messages into the error message', async () => {
    const t = new MockTransport().on('POST', '/api/sessions', {
      status: 400,
      body: { statusCode: 400, message: ['name must be a string', 'name should not be empty'], error: 'Bad Request' },
    });
    const err = (await client(t)
      .sessions.create({ name: '' })
      .catch((e: unknown) => e)) as OpenWAApiError;

    expect(err.message).toContain('name must be a string, name should not be empty');
  });

  it('falls back to the generic OpenWAApiError (with .status) for an unmapped status', async () => {
    const t = new MockTransport().on('GET', '/api/sessions', {
      status: 418,
      body: { statusCode: 418, message: 'teapot', error: 'Teapot' },
    });
    await expect(client(t).sessions.list()).rejects.toMatchObject({ status: 418 });
    await expect(client(t).sessions.list()).rejects.toBeInstanceOf(OpenWAApiError);
  });

  it('throws OpenWATimeoutError when the request aborts', async () => {
    const abortingFetch: FetchLike = async () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    };
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', fetch: abortingFetch });
    await expect(c.sessions.list()).rejects.toBeInstanceOf(OpenWATimeoutError);
  });

  it('leaves no timer running once a request has resolved or been refused', async () => {
    // A timer left pending keeps a short script's process alive until the whole timeout has passed.
    vi.useFakeTimers();
    try {
      const t = new MockTransport()
        .on('GET', '/api/sessions/missing', {
          status: 404,
          body: { statusCode: 404, message: 'Session not found', error: 'Not Found' },
        })
        .on('GET', '/api/sessions', { body: [] });
      const c = client(t);
      await c.sessions.list();
      expect(vi.getTimerCount()).toBe(0);

      await expect(c.sessions.get('missing')).rejects.toBeInstanceOf(OpenWANotFoundError);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a request after 30 seconds unless told otherwise', async () => {
    vi.useFakeTimers();
    try {
      const unanswered: FetchLike = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', fetch: unanswered });
      const outcome = c.sessions.list().then(
        () => 'resolved',
        (e: unknown) => e,
      );
      // Armed before any time passes: a client that never times out fails here instead of hanging.
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(29_999);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2);
      const err = await outcome;
      expect(err).toBeInstanceOf(OpenWATimeoutError);
      expect((err as OpenWATimeoutError).name).toBe('OpenWATimeoutError');
      expect((err as OpenWATimeoutError).message).toContain('30000ms');
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns about a remote http:// base URL, and about no other', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      new OpenWAClient({ baseUrl: 'http://gateway.example', apiKey: 'k' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('gateway.example');

      warn.mockClear();
      for (const baseUrl of [
        'http://localhost:2785',
        'http://127.0.0.1:2785',
        'http://[::1]:2785',
        'https://gateway.example',
      ]) {
        new OpenWAClient({ baseUrl, apiKey: 'k' });
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the timeout armed while reading a stalled response body', async () => {
    const stalledBodyFetch: FetchLike = async (_url, init) => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => {
            const error = new Error('body aborted');
            error.name = 'AbortError';
            controller.error(error);
          });
        },
      });
      return new Response(body, { status: 200 });
    };
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', timeoutMs: 5, fetch: stalledBodyFetch });

    await expect(c.sessions.list()).rejects.toBeInstanceOf(OpenWATimeoutError);
  });

  it('reports a timeout, not the status, when a non-2xx response body stalls', async () => {
    const stalledErrorFetch: FetchLike = async (_url, init) => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => {
            const error = new Error('body aborted');
            error.name = 'AbortError';
            controller.error(error);
          });
        },
      });
      return new Response(body, { status: 500 });
    };
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', timeoutMs: 5, fetch: stalledErrorFetch });

    await expect(c.sessions.list()).rejects.toBeInstanceOf(OpenWATimeoutError);
  });

  it('turns the timeout off for 0 or Infinity, and caps a delay setTimeout cannot hold', async () => {
    // setTimeout fires after 1 ms for a delay that is not finite or exceeds 2^31-1, which would
    // abort every request instead of waiting longer.
    const slowFetch: FetchLike = async (_url, init) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      if (init?.signal?.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      return new Response('[]', { status: 200 });
    };
    for (const timeoutMs of [0, Infinity, 2 ** 31]) {
      const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', timeoutMs, fetch: slowFetch });
      await expect(c.sessions.list()).resolves.toEqual([]);
    }
  });

  it('arms the timeout for a numeric string from untyped config', async () => {
    // A plain-JS caller passing process.env.OPENWA_TIMEOUT_MS hands over a string.
    const slowFetch: FetchLike = async (_url, init) => {
      await new Promise(resolve => setTimeout(resolve, 50));
      if (init?.signal?.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      return new Response('[]', { status: 200 });
    };
    const timeoutMs = '5' as unknown as number;
    const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', timeoutMs, fetch: slowFetch });
    await expect(c.sessions.list()).rejects.toThrow(new OpenWATimeoutError(5));
  });

  it('refuses a timeout that is not a number of milliseconds instead of turning it off', () => {
    // An environment variable that is set but empty, or carries a unit, would otherwise let a
    // stalled request hang forever.
    for (const timeoutMs of ['', ' ', '30s', 'abc', -1]) {
      expect(
        () => new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', timeoutMs: timeoutMs as unknown as number }),
      ).toThrow(TypeError);
    }
  });

  it('trims a key read from a file, and refuses what fetch cannot send without repeating it', async () => {
    const t = new MockTransport().on('GET', '/api/sessions', { body: [] });
    const c = new OpenWAClient({ baseUrl: 'http://x', apiKey: ' owa_k1_secret\n', fetch: t.asFetch() });
    await c.sessions.list();
    expect(t.lastCall!.headers['x-api-key']).toBe('owa_k1_secret');

    // An inner space is part of a passphrase key and is sent as it is.
    const spaced = new OpenWAClient({ baseUrl: 'http://x', apiKey: 'correct horse battery', fetch: t.asFetch() });
    await spaced.sessions.list();
    expect(t.lastCall!.headers['x-api-key']).toBe('correct horse battery');

    for (const [bad, leaked] of [
      ['owa_k1_se\ncret', 'cret'],
      ['owa_k1_se\u0000cret', 'cret'],
      ['owa_k1_s\u2603cret', 'cret'],
      ['key\t1', 'key'],
      ['key\u00e9', 'key'],
    ]) {
      let message = '';
      try {
        new OpenWAClient({ baseUrl: 'http://x', apiKey: bad });
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message, bad).toContain('apiKey');
      expect(message, bad).not.toContain(leaked);
      expect(message, bad).not.toContain(bad);
    }
    expect(() => new OpenWAClient({ baseUrl: 'http://x', apiKey: '  \n' })).toThrow('apiKey is required');
  });

  it('refuses a default header value fetch cannot send, naming the header and not the value', () => {
    for (const [name, value] of [
      ['CF-Access-Client-Secret', 's3cret-token\nX-Injected: 1'],
      ['X-Trace', 'a\u0000b'],
      ['X-Name', 'snow\u2603'],
    ]) {
      let message = '';
      try {
        new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', defaultHeaders: { [name]: value } });
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).toContain(`"${name}"`);
      expect(message).not.toContain(value);
    }
    // A tab, printable ASCII and a Latin-1 character are sent as before, and a line break at either end of a
    // value read from a file is what fetch trims.
    expect(
      () => new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', defaultHeaders: { 'X-Trace': 'a\tb caf\u00e9' } }),
    ).not.toThrow();
    expect(
      () => new OpenWAClient({ baseUrl: 'http://x', apiKey: 'k', defaultHeaders: { 'X-Proxy-Token': 'tok\n' } }),
    ).not.toThrow();
  });

  it('keeps X-API-Key winning over defaultHeaders', async () => {
    const t = new MockTransport().on('GET', '/api/sessions', { body: [] });
    const c = new OpenWAClient({
      baseUrl: 'http://x',
      apiKey: 'REAL',
      defaultHeaders: { 'X-API-Key': 'EVIL', 'X-Trace': 'keep' },
      fetch: t.asFetch(),
    });
    await c.sessions.list();
    expect(t.lastCall!.headers['x-api-key']).toBe('REAL');
    expect(t.lastCall!.headers['x-trace']).toBe('keep');
  });

  it('keeps the JSON Content-Type winning over a defaultHeaders override', async () => {
    const t = new MockTransport().on('GET', '/api/sessions', { body: [] });
    const c = new OpenWAClient({
      baseUrl: 'http://x',
      apiKey: 'k',
      defaultHeaders: { 'Content-Type': 'text/plain', 'X-Trace': 'keep' },
      fetch: t.asFetch(),
    });
    await c.sessions.list();
    // JSON wins (matches the Python/PHP SDKs), but an unrelated default header is still preserved.
    expect(t.lastCall!.headers['content-type']).toBe('application/json');
    expect(t.lastCall!.headers['x-trace']).toBe('keep');
  });

  it('keeps the auth and JSON headers winning over a caller header that differs only in case', async () => {
    // fetch folds header names case-insensitively and joins duplicates, so read what goes on the wire.
    let wire: Headers | undefined;
    const recordingFetch: FetchLike = async (_url, init) => {
      wire = new Headers(init?.headers);
      return new Response('[]', { status: 200 });
    };
    const c = new OpenWAClient({
      baseUrl: 'http://localhost',
      apiKey: 'REAL',
      defaultHeaders: { 'x-api-key': 'EVIL', 'x-trace': 'keep' },
      fetch: recordingFetch,
    });
    await c.request({ method: 'GET', path: '/api/sessions', headers: { 'content-type': 'text/plain' } });
    expect(wire!.get('x-api-key')).toBe('REAL');
    expect(wire!.get('content-type')).toBe('application/json');
    expect(wire!.get('x-trace')).toBe('keep');
  });

  it('lets a per-request header replace a default header that differs only in case', async () => {
    let wire: Headers | undefined;
    const recordingFetch: FetchLike = async (_url, init) => {
      wire = new Headers(init?.headers);
      return new Response('[]', { status: 200 });
    };
    const c = new OpenWAClient({
      baseUrl: 'http://localhost',
      apiKey: 'k',
      defaultHeaders: { Accept: 'a', 'X-Trace': 'keep' },
      fetch: recordingFetch,
    });
    await c.request({ method: 'GET', path: '/api/sessions', headers: { accept: 'b' } });
    expect(wire!.get('accept')).toBe('b');
    expect(wire!.get('x-trace')).toBe('keep');
  });

  it('sends the method of a raw request in upper case, whatever the caller wrote', async () => {
    // fetch upper-cases GET, POST, PUT and DELETE itself but sends PATCH as written, and the gateway answers
    // 400 to a lowercase method; a caller without the HttpMethod type can pass one.
    const sent: Array<string | undefined> = [];
    const recordingFetch: FetchLike = async (_url, init) => {
      sent.push(init?.method);
      return new Response('[]', { status: 200 });
    };
    const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', fetch: recordingFetch });
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'Patch', 'PATCH']) {
      await c.request({ method: method as never, path: '/api/sessions' });
    }
    await c.requestBytes({ method: 'patch' as never, path: '/api/sessions' });
    expect(sent).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'PATCH', 'PATCH', 'PATCH']);
  });

  it('refuses a method that is not a string without leaving the request timer running', async () => {
    // A timer left pending keeps a short script's process alive until the whole timeout has passed.
    vi.useFakeTimers();
    try {
      const fetchSpy = vi.fn<FetchLike>(async () => new Response('[]', { status: 200 }));
      const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', timeoutMs: 5000, fetch: fetchSpy });
      await expect(c.request({ method: 5 as never, path: '/api/sessions' })).rejects.toBeInstanceOf(TypeError);
      await expect(c.requestBytes({ method: {} as never, path: '/api/sessions' })).rejects.toBeInstanceOf(TypeError);
      expect(vi.getTimerCount()).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls the global fetch unbound from the client config when none is injected', async () => {
    // Browsers and Workers reject a fetch invoked as a method of another object ("Illegal invocation").
    vi.stubGlobal('fetch', function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    try {
      const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k' });
      await expect(c.sessions.list()).resolves.toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('calls an injected platform fetch without the client config as receiver', async () => {
    // `fetch: window.fetch` or `fetch: globalThis.fetch` hands over the unbound platform function.
    const receivers: unknown[] = [];
    const strictFetch = function (this: unknown) {
      receivers.push(this);
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(new Response('[]', { status: 200 }));
    } as unknown as FetchLike;
    const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', fetch: strictFetch });
    await expect(c.sessions.list()).resolves.toEqual([]);
    expect(receivers).toEqual([undefined]);
  });

  it('clones defaultHeaders on construction so post-hoc caller mutations do not alias requests', async () => {
    const seen: Record<string, string>[] = [];
    const fetchMock: FetchLike = async (_url, init) => {
      seen.push({ ...(init?.headers as Record<string, string>) });
      return new Response('[]', { status: 200 });
    };
    const defaultHeaders: Record<string, string> = { 'X-Tenant': 'alpha' };
    const c = new OpenWAClient({ baseUrl: 'http://localhost', apiKey: 'k', fetch: fetchMock, defaultHeaders });

    defaultHeaders['X-Tenant'] = 'mutated';
    defaultHeaders['X-Injected'] = 'evil';

    await c.sessions.list();
    expect(seen).toHaveLength(1);
    expect(seen[0]['X-Tenant']).toBe('alpha');
    expect(seen[0]['X-Injected']).toBeUndefined();
  });

  it('sets .name to the concrete subclass name on every OpenWAApiError subclass', async () => {
    const cases: Array<[number, string]> = [
      [401, 'OpenWAAuthError'],
      [403, 'OpenWAForbiddenError'],
      [404, 'OpenWANotFoundError'],
      [409, 'OpenWAConflictError'],
      [429, 'OpenWARateLimitError'],
      [501, 'OpenWANotImplementedError'],
      [503, 'OpenWAServiceUnavailableError'],
      [500, 'OpenWAApiError'],
    ];
    for (const [status, expectedName] of cases) {
      const t = new MockTransport().on('GET', '/api/sessions', {
        status,
        body: { statusCode: status, message: 'boom', error: 'Err' },
      });
      const err = (await client(t)
        .sessions.list()
        .catch((e: unknown) => e)) as OpenWAApiError;
      expect(err.name).toBe(expectedName);
    }
  });

  it('keeps constant API error .name values even when class names are renamed', async () => {
    const cases: Array<[number, typeof OpenWAApiError, string]> = [
      [401, OpenWAAuthError, 'OpenWAAuthError'],
      [403, OpenWAForbiddenError, 'OpenWAForbiddenError'],
      [404, OpenWANotFoundError, 'OpenWANotFoundError'],
      [409, OpenWAConflictError, 'OpenWAConflictError'],
      [429, OpenWARateLimitError, 'OpenWARateLimitError'],
      [501, OpenWANotImplementedError, 'OpenWANotImplementedError'],
      [503, OpenWAServiceUnavailableError, 'OpenWAServiceUnavailableError'],
      [500, OpenWAApiError, 'OpenWAApiError'],
    ];
    for (const [status, ErrorCtor, expectedName] of cases) {
      const descriptor = Object.getOwnPropertyDescriptor(ErrorCtor, 'name');
      Object.defineProperty(ErrorCtor, 'name', { value: 't', configurable: true });
      try {
        const err = classifyApiError(status, 'boom', { statusCode: status, message: 'boom' });
        expect(err).toBeInstanceOf(ErrorCtor);
        expect(err.name).toBe(expectedName);
      } finally {
        if (descriptor) {
          Object.defineProperty(ErrorCtor, 'name', descriptor);
        }
      }
    }

    const baseDescriptor = Object.getOwnPropertyDescriptor(OpenWAApiError, 'name');
    Object.defineProperty(OpenWAApiError, 'name', { value: 't', configurable: true });
    try {
      const fromRes = await OpenWAApiError.fromResponse(new Response('oops', { status: 502 }), 'GET /api/sessions');
      expect(fromRes).toBeInstanceOf(OpenWAApiError);
      expect(fromRes.name).toBe('OpenWAApiError');
    } finally {
      if (baseDescriptor) {
        Object.defineProperty(OpenWAApiError, 'name', baseDescriptor);
      }
    }
  });

  it('strips multiple trailing slashes from baseUrl in buildUrl and send', async () => {
    expect(buildUrl('http://localhost:2785///', '/api/sessions')).toBe('http://localhost:2785/api/sessions');
    expect(buildUrl('http://h/openwa///', '/api/sessions', { limit: 5 })).toBe('http://h/openwa/api/sessions?limit=5');
    const t = new MockTransport().passthrough({ status: 200, body: [] });
    const c = new OpenWAClient({ baseUrl: 'http://h/openwa///', apiKey: 'k', fetch: t.asFetch() });
    await c.sessions.list();
    expect(t.lastCall!.url).toBe('http://h/openwa/api/sessions');
  });

  it('strips query, fragment, and URL credentials from path validation and API error contexts', async () => {
    const t = new MockTransport().passthrough({
      status: 400,
      body: { statusCode: 400, message: 'bad', error: 'Bad Request' },
    });
    const c = client(t);

    for (const badPath of [
      'api/sessions?token=topsecret#frag',
      'https://u:p@evil.example/x?token=topsecret#frag',
      '/api/sessions/../x?token=topsecret#frag',
      '/api/sessions/\u0000?token=topsecret#frag',
    ]) {
      const err = (await c.request({ method: 'GET', path: badPath }).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(TypeError);
      for (const secret of ['topsecret', 'frag', 'u:p']) {
        expect(err.message).not.toContain(secret);
      }
    }

    const apiErr = (await c
      .request({ method: undefined as never, path: '/api/sessions?token=topsecret#frag' })
      .catch((e: unknown) => e)) as OpenWAApiError;
    expect(apiErr).toBeInstanceOf(OpenWAApiError);
    expect(apiErr.message).toContain('GET /api/sessions');
    expect(apiErr.message).not.toContain('undefined');
    expect(apiErr.message).not.toContain('topsecret');
    expect(apiErr.message).not.toContain('frag');
  });

  it('redacts URL credentials, query strings, and causes on transport errors while preserving clean error identity', async () => {
    const rawUrl = 'https://proxyuser:proxypass@api.example.com/api/sessions?token=topsecret&q=querysecret#frag';
    const proxyUrl = 'socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f';
    const malformedUrl = 'http://baduser:p@ss@api.example.com:notaport/api/sessions?token=malformedsecret#badfrag';

    const failingFetch: FetchLike = async () => {
      const inner = new Error(`connect failed via ${proxyUrl} and ${malformedUrl}`);
      throw new TypeError(`fetch failed for ${rawUrl}`, { cause: inner });
    };
    const c = new OpenWAClient({
      baseUrl: 'https://proxyuser:proxypass@api.example.com',
      apiKey: 'k',
      fetch: failingFetch,
    });
    const err = (await c
      .request({ method: 'GET', path: '/api/sessions?token=topsecret#frag', query: { q: 'querysecret' } })
      .catch((e: unknown) => e)) as TypeError & { cause?: Error };

    expect(err).toBeInstanceOf(TypeError);
    for (const secret of [
      'topsecret',
      'querysecret',
      'proxyuser',
      'proxypass',
      'frag',
      'socksuser',
      'sockspass',
      'hidden',
      'baduser',
      'p@ss',
      'malformedsecret',
      'badfrag',
    ]) {
      expect(err.message).not.toContain(secret);
      expect(err.stack ?? '').not.toContain(secret);
      expect(err.cause?.message ?? '').not.toContain(secret);
    }
    expect(err.message).toContain('https://api.example.com/api/sessions');
    expect(err.cause?.message).toContain('socks5h://proxy.internal:1080/tunnel');

    // Object cause carrying `input` URL is also redacted without mutating unrelated fields.
    const objCauseFetch: FetchLike = async () => {
      throw new TypeError('fetch failed', {
        cause: { input: rawUrl, code: 'ECONNREFUSED' },
      });
    };
    const c2 = new OpenWAClient({
      baseUrl: 'https://proxyuser:proxypass@api.example.com',
      apiKey: 'k',
      fetch: objCauseFetch,
    });
    const err2 = (await c2
      .request({ method: 'GET', path: '/api/sessions?token=topsecret#frag', query: { q: 'querysecret' } })
      .catch((e: unknown) => e)) as TypeError & { cause?: { input?: string; code?: string } };
    expect(err2).toBeInstanceOf(TypeError);
    expect(err2.cause?.input).toBe('https://api.example.com/api/sessions');
    expect(err2.cause?.code).toBe('ECONNREFUSED');

    // Clean error preserves exact object identity.
    const cleanErr = new TypeError('fetch failed');
    const cleanFetch: FetchLike = async () => {
      throw cleanErr;
    };
    const c3 = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: cleanFetch });
    const caughtClean = await c3.sessions.list().catch((e: unknown) => e);
    expect(caughtClean).toBe(cleanErr);
  });

  it('sanitizes AggregateError children and cyclic cause graphs without leaking original dirty errors', async () => {
    const proxyUrl = 'socks5h://socksuser:sockspass@proxy.internal:1080/tunnel?auth=hidden#f';

    // AggregateError with clean outer message and dirty child error.
    const aggDirtyChildFetch: FetchLike = async () => {
      const child1 = new Error('dial refused');
      const child2 = new Error(`connect failed via ${proxyUrl}`);
      throw new AggregateError([child1, child2], 'all connection attempts failed');
    };
    const c1 = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: aggDirtyChildFetch });
    const aggErr1 = (await c1.sessions.list().catch((e: unknown) => e)) as AggregateError;
    expect(aggErr1).toBeInstanceOf(AggregateError);
    expect(aggErr1.message).toBe('all connection attempts failed');
    expect(aggErr1.errors).toHaveLength(2);
    expect((aggErr1.errors[0] as Error).message).toBe('dial refused');
    expect((aggErr1.errors[1] as Error).message).toBe('connect failed via socks5h://proxy.internal:1080/tunnel');
    expect((aggErr1.errors[1] as Error).message).not.toContain('socksuser');
    expect((aggErr1.errors[1] as Error).message).not.toContain('sockspass');
    expect((aggErr1.errors[1] as Error).message).not.toContain('hidden');

    // AggregateError with dirty outer message preserves instanceof AggregateError and clean children.
    const aggDirtyOuterFetch: FetchLike = async () => {
      throw new AggregateError([new Error('ECONNREFUSED')], `failed via ${proxyUrl}`);
    };
    const c2 = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: aggDirtyOuterFetch });
    const aggErr2 = (await c2.sessions.list().catch((e: unknown) => e)) as AggregateError;
    expect(aggErr2).toBeInstanceOf(AggregateError);
    expect(aggErr2.message).toBe('failed via socks5h://proxy.internal:1080/tunnel');
    expect(aggErr2.errors).toHaveLength(1);
    expect((aggErr2.errors[0] as Error).message).toBe('ECONNREFUSED');

    // Cyclic cause graph with dirty root breaks the back-edge so original dirty root is unreachable.
    const rootDirty = new TypeError(`fetch failed for ${proxyUrl}`);
    const innerCycle = new Error('inner cycle node', { cause: rootDirty });
    (rootDirty as { cause?: unknown }).cause = innerCycle;
    const cyclicFetch: FetchLike = async () => {
      throw rootDirty;
    };
    const c3 = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: cyclicFetch });
    const cyclicErr = (await c3.sessions.list().catch((e: unknown) => e)) as TypeError & {
      cause?: Error & { cause?: unknown };
    };
    expect(cyclicErr).toBeInstanceOf(TypeError);
    expect(cyclicErr).not.toBe(rootDirty);
    expect(cyclicErr.message).toBe('fetch failed for socks5h://proxy.internal:1080/tunnel');
    expect(cyclicErr.cause).toBeInstanceOf(Error);
    expect(cyclicErr.cause).not.toBe(innerCycle);
    expect(cyclicErr.cause?.message).toBe('inner cycle node');
    expect(cyclicErr.cause?.cause).toBeUndefined();
  });

  it('redacts adjacent and nested URLs without truncating comma-separated query parameters', () => {
    expect(redactMessageUrls('https://u:p@h/a,https://u2:p2@h2/b')).toBe('https://h/a,https://h2/b');
    expect(redactMessageUrls('https://u:p@h/a;https://u2:p2@h2/b')).toBe('https://h/a;https://h2/b');
    expect(redactMessageUrls('[https://u:p@h/a,https://u2:p2@h2/b]')).toBe('[https://h/a,https://h2/b]');
    expect(redactMessageUrls('http://http://u:p@h/a')).toBe('http://http://h/a');
    expect(redactMessageUrls('http://http://u:p@h/a?s=1')).toBe('http://http://h/a');
    expect(redactMessageUrls('https://h/proxy/https://u:p@t/b')).toBe('https://h/proxy/https://t/b');
    expect(redactMessageUrls('https://u:p@h/a?tokens=secret1,secret2')).toBe('https://h/a');
    expect(redactMessageUrls('https://u:p@h/a?next=https://u2:p2@h2/b&x=1')).toBe('https://h/a');
    expect(redactMessageUrls('https://u:p@h/a#https://u2:p2@h2/b')).toBe('https://h/a');
    expect(redactMessageUrls('http://[::1]:8080,https://u2:p2@h2/b')).toBe('http://[::1]:8080,https://h2/b');
  });

  it('redacts extended query parameters when rawUrl is a prefix of a longer URL', () => {
    expect(redactMessageUrls('redirect http://host/api?limit=10&token=SECRET', 'http://host/api?limit=10')).toBe(
      'redirect http://host/api',
    );
    expect(
      redactMessageUrls(
        'Invalid URI: https://u:p@my host:2785/api?limit=10&token=SECRET',
        'https://u:p@my host:2785/api?limit=10',
      ),
    ).toBe('Invalid URI: https://my host:2785/api');
    expect(
      redactMessageUrls("redirect 'http://host/api?limit=10&token=SECRET' failed", 'http://host/api?limit=10'),
    ).toBe("redirect 'http://host/api' failed");
  });

  it('redacts scheme-less separators and embedded userinfo separators without leaking secrets', () => {
    const cases: Array<[string, string[]]> = [
      ['err http://u1:p1@h1/foo/://bar?secret=1', ['u1:p1', 'secret=1']],
      ['err http://u1:p1@h1/foo/://u2:p2@h2/bar?secret=1', ['u1:p1', 'u2:p2', 'secret=1']],
      ['err https://://user:pw@host/a?secret=1', ['user:pw', 'secret=1']],
      ['err http://123://user:pw@host/a?secret=1', ['user:pw', 'secret=1']],
      ['proxy http://user:my_SECRET_pw://b@host/path?s=1 failed', ['my_SECRET_pw', 's=1', 'user:']],
      ['proxy http://user:pw://b@host/path?s=1 failed', ['user:pw', 's=1']],
      ['https://u1:p1@h1/a,https://u2:p2@h2/b', ['u1:p1', 'u2:p2']],
      ['http://http://u:p@h/a?s=1', ['u:p', 's=1']],
      ['https://h/a?tokens=s1,s2', ['tokens', 's1', 's2']],
    ];
    for (const [input, forbidden] of cases) {
      const out = redactMessageUrls(input);
      for (const secret of forbidden) {
        expect(out, `input ${input} leaked ${secret} in ${out}`).not.toContain(secret);
      }
    }
    expect(redactMessageUrls('err http://h/api/sessions/s1/contacts/628123@c.us')).toBe(
      'err http://h/api/sessions/s1/contacts/628123@c.us',
    );
  });

  it('sanitizes dirty stack traces, array causes, extra properties, cross-realm errors, and non-Error throws', async () => {
    const secretUrl = 'https://proxyuser:proxypass@proxy.internal:8080/p?token=topsecret#frag';

    // Clean message with dirty stack trace only.
    const dirtyStackFetch: FetchLike = async () => {
      const e = new TypeError('fetch failed');
      e.stack = `TypeError: fetch failed\n    at connect (${secretUrl})`;
      throw e;
    };
    const cStack = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: dirtyStackFetch });
    const stackErr = (await cStack.sessions.list().catch((e: unknown) => e)) as TypeError;
    expect(stackErr).toBeInstanceOf(TypeError);
    expect(stackErr.stack).not.toContain('proxyuser');
    expect(stackErr.stack).not.toContain('proxypass');
    expect(stackErr.stack).not.toContain('topsecret');
    expect(stackErr.stack).toContain('https://proxy.internal:8080/p');

    // Array cause with nested strings, objects, and cyclic self-reference.
    const arrayCauseFetch: FetchLike = async () => {
      const cyclicArr: unknown[] = [`via ${secretUrl}`, { detail: `proxy ${secretUrl}` }];
      cyclicArr.push(cyclicArr);
      throw new TypeError('fetch failed', { cause: cyclicArr });
    };
    const cArr = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: arrayCauseFetch });
    const arrErr = (await cArr.sessions.list().catch((e: unknown) => e)) as TypeError & { cause?: unknown[] };
    expect(Array.isArray(arrErr.cause)).toBe(true);
    expect(arrErr.cause).toEqual([
      'via https://proxy.internal:8080/p',
      { detail: 'proxy https://proxy.internal:8080/p' },
    ]);

    // Extra own enumerable properties on Error and plain-object cause.
    const extraPropFetch: FetchLike = async () => {
      const e = new TypeError('fetch failed', {
        cause: { proxy: secretUrl, nested: { target: new URL(secretUrl), list: [secretUrl] } },
      }) as TypeError & Record<string, unknown>;
      e.proxyUrl = secretUrl;
      e.meta = { upstream: secretUrl };
      throw e;
    };
    const cExtra = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: extraPropFetch });
    const extraErr = (await cExtra.sessions.list().catch((e: unknown) => e)) as TypeError & {
      proxyUrl?: string;
      meta?: { upstream?: string };
      cause?: { proxy?: string; nested?: { target?: URL; list?: string[] } };
    };
    expect(extraErr.proxyUrl).toBe('https://proxy.internal:8080/p');
    expect(extraErr.meta?.upstream).toBe('https://proxy.internal:8080/p');
    expect(extraErr.cause?.proxy).toBe('https://proxy.internal:8080/p');
    expect(String(extraErr.cause?.nested?.target)).toBe('https://proxy.internal:8080/p');
    expect(extraErr.cause?.nested?.list).toEqual(['https://proxy.internal:8080/p']);

    // Cross-realm AbortError becomes OpenWATimeoutError.
    const vmSpecifier = 'node:vm';
    const vm = (await import(/* @vite-ignore */ vmSpecifier)) as { runInNewContext: (code: string) => unknown };
    const crossRealmAbortFetch: FetchLike = async () => {
      throw vm.runInNewContext('Object.assign(new Error("aborted"), { name: "AbortError" })');
    };
    const cAbort = new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      timeoutMs: 1234,
      fetch: crossRealmAbortFetch,
    });
    const abortErr = await cAbort.sessions.list().catch((e: unknown) => e);
    expect(abortErr).toBeInstanceOf(OpenWATimeoutError);

    // Cross-realm Error is sanitized (message, stack, cause).
    const crossRealmErrFetch: FetchLike = async () => {
      throw vm.runInNewContext(`new TypeError("failed ${secretUrl}", { cause: new Error("inner ${secretUrl}") })`);
    };
    const cRealm = new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: crossRealmErrFetch });
    const realmErr = (await cRealm.sessions.list().catch((e: unknown) => e)) as TypeError & { cause?: Error };
    expect(realmErr).toBeInstanceOf(TypeError);
    expect(realmErr.message).toBe('failed https://proxy.internal:8080/p');
    expect(realmErr.cause?.message).toBe('inner https://proxy.internal:8080/p');
    expect(realmErr.stack ?? '').not.toContain('topsecret');

    // Non-Error rejections (string, plain object, array) are sanitized before rethrowing.
    const strFetch: FetchLike = async () => {
      throw `connect failed via ${secretUrl}`;
    };
    const strErr = await new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: strFetch }).sessions
      .list()
      .catch((e: unknown) => e);
    expect(strErr).toBe('connect failed via https://proxy.internal:8080/p');

    const objFetch: FetchLike = async () => {
      throw { proxy: secretUrl, list: [`via ${secretUrl}`] };
    };
    const objErr = await new OpenWAClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: objFetch }).sessions
      .list()
      .catch((e: unknown) => e);
    expect(objErr).toEqual({
      proxy: 'https://proxy.internal:8080/p',
      list: ['via https://proxy.internal:8080/p'],
    });
  });

  it('redacts delimiter-bearing rawUrl suffixes, opaque schemes, and pathless adjacent URLs', () => {
    expect(redactMessageUrls('err http://host/api/items(1)?token=SECRET', 'http://host/api/items(1)')).toBe(
      'err http://host/api/items(1)',
    );
    expect(redactMessageUrls('err http://host/api/items(1)/sub?token=SECRET', 'http://host/api/items(1)')).toBe(
      'err http://host/api/items(1)/sub',
    );
    expect(redactMessageUrls('err http://u:SECRET@host/a(1)/b(2)?k=SECRET2', 'http://u:SECRET@host/a(1)')).toBe(
      'err http://host/a(1)/b(2)',
    );
    expect(redactMessageUrls('http://u:p@example.com,https://u2:p2@h2/b?s=1')).toBe('http://example.com,https://h2/b');

    for (const [raw, forbidden, expected] of [
      ['mailto:foo://user:SECRET@evil.com/x?q=1', ['user:SECRET', 'q=1'], 'mailto:foo://evil.com/x'],
      ['foo/bar://user:SECRET@evil.com/x?q=1', ['user:SECRET', 'q=1'], 'foo/bar://evil.com/x'],
      ['bad_scheme://user:SECRET@evil.com/x?q=1', ['user:SECRET', 'q=1'], 'bad_scheme://evil.com/x'],
      ['123://user:SECRET@evil.com/x?q=1', ['user:SECRET', 'q=1'], '123://evil.com/x'],
      ['foo_://u:LEAKME@proxy.local/a?k=1', ['LEAKME', 'k=1'], 'foo_://proxy.local/a'],
    ] as const) {
      const out = redactUrl(raw);
      expect(out).toBe(expected);
      for (const secret of forbidden) {
        expect(out).not.toContain(secret);
      }
    }
  });

  it('guards non-string messages, throwing getters, prototype getters, built-in collections, and hidden keys', async () => {
    const secretUrl = 'https://proxyuser:proxypass@proxy.internal:8080/p?token=topsecret#frag';

    // Error with undefined message must not crash redactMessageUrls.
    const undefMsgFetch: FetchLike = async () => {
      const e = new TypeError('ignored');
      (e as unknown as { message?: unknown }).message = undefined;
      e.stack = `TypeError\n    at send (${secretUrl})`;
      throw e;
    };
    const undefErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: undefMsgFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError;
    expect(undefErr).toBeInstanceOf(TypeError);
    expect(undefErr.message).toBe('');
    expect(undefErr.stack ?? '').not.toContain('topsecret');

    // Throwing getters on Error and cause must never escape send().
    const throwingGetterFetch: FetchLike = async () => {
      const causeObj: Record<string, unknown> = { ok: 'kept' };
      Object.defineProperty(causeObj, 'boom', {
        enumerable: true,
        get() {
          throw new Error(`getter leaked ${secretUrl}`);
        },
      });
      const e = new TypeError('fetch failed', { cause: causeObj });
      Object.defineProperty(e, 'brokenProp', {
        enumerable: true,
        get() {
          throw new Error('broken property');
        },
      });
      throw e;
    };
    const getterErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: throwingGetterFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError & { cause?: Record<string, unknown>; brokenProp?: unknown };
    expect(getterErr).toBeInstanceOf(TypeError);
    expect(getterErr.message).toBe('fetch failed');
    expect('brokenProp' in getterErr).toBe(false);
    expect(getterErr.cause).toEqual({ ok: 'kept' });

    // Prototype getters on Error subclass and cause object (including stack on cause).
    class ProtoUrlError extends Error {
      get url(): string {
        return secretUrl;
      }
    }
    class ProtoStackCause {
      get stack(): string {
        return `Trace\n    at proxy (${secretUrl})`;
      }
      get url(): string {
        return secretUrl;
      }
    }
    const protoFetch: FetchLike = async () => {
      throw new ProtoUrlError('clean message', { cause: new ProtoStackCause() });
    };
    const protoErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: protoFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as Error & { url?: string; cause?: { stack?: string; url?: string } };
    expect(protoErr.url).toBe('https://proxy.internal:8080/p');
    expect(protoErr.cause?.url).toBe('https://proxy.internal:8080/p');
    expect(protoErr.cause?.stack).toContain('https://proxy.internal:8080/p');
    expect(protoErr.cause?.stack).not.toContain('topsecret');

    // Non-enumerable own property and own Symbol property are detected and redacted.
    const hiddenSym = Symbol('secretMeta');
    const hiddenFetch: FetchLike = async () => {
      const e = new TypeError('clean');
      Object.defineProperty(e, 'hiddenUrl', {
        value: secretUrl,
        enumerable: false,
        configurable: true,
      });
      (e as unknown as Record<symbol, unknown>)[hiddenSym] = `via ${secretUrl}`;
      throw e;
    };
    const hiddenErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: hiddenFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError & Record<PropertyKey, unknown>;
    expect(hiddenErr.hiddenUrl).toBe('https://proxy.internal:8080/p');
    expect(hiddenErr[hiddenSym]).toBe('via https://proxy.internal:8080/p');

    // Map, Set, Headers, Request, and Response causes are sanitized explicitly.
    const collectionsFetch: FetchLike = async () => {
      const resp = new Response(null, {
        status: 302,
        statusText: `Found ${secretUrl}`,
        headers: { location: secretUrl },
      });
      Object.defineProperty(resp, 'url', { value: secretUrl, enumerable: true, configurable: true });
      throw new TypeError('fetch failed', {
        cause: {
          map: new Map<unknown, unknown>([['target', secretUrl]]),
          set: new Set<unknown>([`proxy ${secretUrl}`]),
          headers: new Headers({ referer: secretUrl, 'x-clean': 'ok' }),
          request: new Request('https://api.example.com/api/sessions?token=topsecret', {
            method: 'GET',
            headers: { referer: secretUrl },
          }),
          response: resp,
        },
      });
    };
    const collErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: collectionsFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError & {
      cause: {
        map: Map<unknown, unknown>;
        set: Set<unknown>;
        headers: Headers;
        request: Request;
        response: Response;
      };
    };
    expect(collErr.cause.map.get('target')).toBe('https://proxy.internal:8080/p');
    expect([...collErr.cause.set]).toEqual(['proxy https://proxy.internal:8080/p']);
    expect(collErr.cause.headers.get('referer')).toBe('https://proxy.internal:8080/p');
    expect(collErr.cause.headers.get('x-clean')).toBe('ok');
    expect(collErr.cause.request.url).toBe('https://api.example.com/api/sessions');
    expect(collErr.cause.request.headers.get('referer')).toBe('https://proxy.internal:8080/p');
    expect(collErr.cause.response.url).toBe('https://proxy.internal:8080/p');
    expect(collErr.cause.response.statusText).toBe('Found https://proxy.internal:8080/p');
    expect(collErr.cause.response.headers.get('location')).toBe('https://proxy.internal:8080/p');
  });

  it('redacts scheme-less, protocol-relative, multi-slash, WHATWG, sub-delims, and repeated rawUrl cases', () => {
    for (const [input, expected] of [
      ['err ://user:SECRET@host/a?token=1', 'err ://host/a'],
      ['err 123://user:SECRET@host/a?token=1', 'err 123://host/a'],
      ['err foo_://user:SECRET@host/a?token=1', 'err foo_://host/a'],
      ['err ://', 'err ://'],
      ['//user:SECRET@api.example/v1?token=1#frag', '//api.example/v1'],
      [
        'parse "//user:secretpass@api.example:badport/api/sessions?token=SECRET": invalid port',
        'parse "//api.example:badport/api/sessions": invalid port',
      ],
      ['redirect //api.example/v1?token=SECRET#frag', 'redirect //api.example/v1'],
      ['https:///user:SECRET@api.example/v1?token=1#frag', 'https:///api.example/v1'],
      ['https://///user:SECRET@api.example:badport/v1?token=1', 'https://///api.example:badport/v1'],
      ['https://u1:p1@h1/a,//u2:p2@h2/b?s=1', 'https://h1/a,//h2/b'],
      ['https:/user:SECRET@api.example/v1?token=1#frag', 'https:/api.example/v1'],
      ['https:\\user:SECRET@api.example/v1?token=1#frag', 'https:\\api.example/v1'],
      ['https:\\\\user:SECRET@api.example:badport/v1?token=1', 'https:\\\\api.example:badport/v1'],
      ['// this is a comment ? keep @ keep', '// this is a comment ? keep @ keep'],
      ['//plain/path/628123@c.us', '//plain/path/628123@c.us'],
      ['C:\\Users\\admin\\file', 'C:\\Users\\admin\\file'],
      ["err https://user:p(a)s's@api.example.com/v1?token=SECRET", 'err https://api.example.com/v1'],
      ['err https://user:p)ss@api.example.com/v1?token=SECRET', 'err https://api.example.com/v1'],
      ["err (https://user:p(a)s's@api.example.com/v1?token=SECRET)", 'err (https://api.example.com/v1)'],
      ['err (https://user:p(a)s@api.example.com)', 'err (https://api.example.com)'],
      ["err 'https://user:p(1)@api.example.com'", "err 'https://api.example.com'"],
      ['err (https://api.example.com)@after', 'err (https://api.example.com)@after'],
      ["err 'https://api.example.com'@after", "err 'https://api.example.com'@after"],
      ['(https://h/a(b)c?k=SECRET)@x', '(https://h/a(b)c)@x'],
      ['https://h/a(1)?k=SECRET', 'https://h/a(1)'],
      ["at https://h.example/x?k='SECRET' end", 'at https://h.example/x end'],
      ['GET https://h.example/api/x?limit=5: boom', 'GET https://h.example/api/x: boom'],
      ['`GET https://h.example/api/x?limit=5` resulted in a `500` response', '`GET https://h.example/api/x` resulted in a `500` response'],
      ['HTTPS://U:SECRET@H.EXAMPLE/X?TOKEN=SECRET', 'HTTPS://H.EXAMPLE/X'],
      ['https://\u00fc:SECRET@h\u00f6st.example/\u00e9?k=SECRET', 'https://h\u00f6st.example/\u00e9'],
    ] as const) {
      expect(redactMessageUrls(input), input).toBe(expected);
    }

    for (const [raw, expected] of [
      ['//user:SECRET@host:8080/p?k=1#f', '//host:8080/p'],
      ['//user:p@ss@host:badport/p?k=1', '//host:badport/p'],
      ['https:///user:SECRET@host/p?k=1#f', 'https:///host/p'],
      ['https://///user:SECRET@host:badport/p?k=1', 'https://///host:badport/p'],
      ['https:/user:SECRET@host/p?k=1#f', 'https:/host/p'],
      ['https:\\user:SECRET@host/p?k=1#f', 'https:\\host/p'],
      ['https:/user:SECRET@host?k=1', 'https:/host'],
      ['https:/host/p?k=1', 'https:/host/p'],
      ['https:/host/p', 'https:/host/p'],
      ['https:\\user:SECRET@host:badport/p?k=1', 'https:\\host:badport/p'],
    ] as const) {
      expect(redactUrl(raw), raw).toBe(expected);
    }

    expect(
      redactMessageUrls(
        'GET https://h.example/api/x?limit=5: boom',
        'https://h.example/api/x',
      ),
    ).toBe('GET https://h.example/api/x: boom');
    expect(
      redactMessageUrls(
        "at https://h.example/x?k='SECRET' end",
        'https://h.example/x',
      ),
    ).toBe('at https://h.example/x end');

    // Repeated scheme-less delimiter rawUrl strips trailing query (step-count scaling is checked in redaction-vectors.test.ts).
    const repeated = '/a(1)'.repeat(4000) + '?token=SECRET';
    const gotRep = redactMessageUrls(repeated, '/a(1)');
    expect(gotRep).not.toContain('SECRET');
    expect(gotRep).toBe('/a(1)'.repeat(4000));
  });

  it('sanitizes non-string name/stack, non-array or extra-keyed AggregateError.errors, web object symbols, and preserves DOMException', async () => {
    const secretUrl = 'https://proxyuser:proxypass@proxy.internal:8080/p?token=topsecret#frag';

    // Non-string name and non-string stack with custom toString() are coerced and redacted.
    const nonStrNameStackFetch: FetchLike = async () => {
      const e = new TypeError('clean msg');
      (e as unknown as { name: unknown }).name = {
        toString() {
          return `Name ${secretUrl}`;
        },
      };
      (e as unknown as { stack: unknown }).stack = {
        toString() {
          return `Stack ${secretUrl}`;
        },
      };
      throw e;
    };
    const nonStrErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: nonStrNameStackFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError;
    expect(nonStrErr).toBeInstanceOf(TypeError);
    expect(nonStrErr.name).toBe('Name https://proxy.internal:8080/p');
    expect(nonStrErr.stack).toBe('Stack https://proxy.internal:8080/p');

    // AggregateError with non-array .errors resets .errors to [] without leaking.
    const badAggFetch: FetchLike = async () => {
      const agg = new AggregateError([], 'clean');
      (agg as unknown as { errors: unknown }).errors = { leak: secretUrl };
      throw agg;
    };
    const badAggErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: badAggFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as AggregateError;
    expect(badAggErr).toBeInstanceOf(AggregateError);
    expect(badAggErr.errors).toEqual([]);

    // AggregateError with dirty non-index own keys on .errors array.
    const arrExtraSym = Symbol('arrExtra');
    const extraKeyAggFetch: FetchLike = async () => {
      const agg = new AggregateError([new Error('ok')], 'clean');
      const errs = agg.errors as unknown[] & Record<PropertyKey, unknown>;
      errs.extra = secretUrl;
      errs[arrExtraSym] = `sym ${secretUrl}`;
      throw agg;
    };
    const extraKeyAggErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: extraKeyAggFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as AggregateError & { errors: unknown[] & Record<PropertyKey, unknown> };
    expect(extraKeyAggErr).toBeInstanceOf(AggregateError);
    expect(extraKeyAggErr.errors.extra).toBe('https://proxy.internal:8080/p');
    expect(extraKeyAggErr.errors[arrExtraSym]).toBe('sym https://proxy.internal:8080/p');

    // Headers / Request / Response with dirty custom own Symbol keys are sanitized without corrupting built-ins.
    const customSym = Symbol('customSecret');
    const symWebFetch: FetchLike = async () => {
      const h = new Headers({ 'x-ok': '1' }) as Headers & Record<symbol, unknown>;
      h[customSym] = secretUrl;
      const req = new Request('https://api.example.com/ok') as Request & Record<symbol, unknown>;
      req[customSym] = `req ${secretUrl}`;
      const res = new Response(null, { status: 200 }) as Response & Record<symbol, unknown>;
      res[customSym] = `res ${secretUrl}`;
      throw new TypeError('clean', {
        cause: {
          headers: h,
          request: req,
          response: res,
          input: '//u:SECRET@host/p?k=1',
          url: '://u:SECRET@host/p?k=1',
        },
      });
    };
    const symWebErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: symWebFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError & {
      cause: {
        headers: Headers & Record<symbol, unknown>;
        request: Request & Record<symbol, unknown>;
        response: Response & Record<symbol, unknown>;
        input: string;
        url: string;
      };
    };
    expect(symWebErr.cause.headers).toBeInstanceOf(Headers);
    expect(symWebErr.cause.headers.get('x-ok')).toBe('1');
    expect(symWebErr.cause.headers[customSym]).toBe('https://proxy.internal:8080/p');
    expect(symWebErr.cause.request).toBeInstanceOf(Request);
    expect(symWebErr.cause.request.url).toBe('https://api.example.com/ok');
    expect(symWebErr.cause.request[customSym]).toBe('req https://proxy.internal:8080/p');
    expect(symWebErr.cause.response).toBeInstanceOf(Response);
    expect(symWebErr.cause.response.status).toBe(200);
    expect(symWebErr.cause.response[customSym]).toBe('res https://proxy.internal:8080/p');
    expect(symWebErr.cause.input).toBe('//host/p');
    expect(symWebErr.cause.url).toBe('://host/p');

    // Clean Headers / Request / Response preserve exact identity.
    const cleanReq = new Request('https://api.example.com/ok');
    const cleanRes = new Response(null, { status: 200 });
    const cleanHeaders = new Headers({ 'x-ok': '1' });
    const cleanWebErr = new TypeError('clean', {
      cause: { headers: cleanHeaders, request: cleanReq, response: cleanRes },
    });
    const caughtCleanWeb = await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        throw cleanWebErr;
      },
    }).sessions
      .list()
      .catch((e: unknown) => e);
    expect(caughtCleanWeb).toBe(cleanWebErr);

    // DOMException preserves instanceof DOMException, .name, .code, and .cause.
    const domFetch: FetchLike = async () => {
      const domErr = new DOMException(`failed via ${secretUrl}`, 'TimeoutError');
      Object.defineProperty(domErr, 'cause', {
        value: new Error(`inner ${secretUrl}`),
        enumerable: false,
        configurable: true,
        writable: true,
      });
      throw domErr;
    };
    const caughtDom = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: domFetch,
    }).sessions
      .list()
      .catch((e: unknown) => e)) as DOMException & { cause?: Error };
    expect(caughtDom).toBeInstanceOf(DOMException);
    expect(caughtDom.name).toBe('TimeoutError');
    expect(caughtDom.code).toBe(DOMException.TIMEOUT_ERR);
    expect(caughtDom.message).toBe('failed via https://proxy.internal:8080/p');
    expect(caughtDom.cause?.message).toBe('inner https://proxy.internal:8080/p');
  });

  it('sanitizes boxed String objects and URLSearchParams without leaking URL credentials or query strings', async () => {
    const secretUrl = 'https://user:SECRET@proxy.internal:8080/p?token=TOP';

    // Direct non-Error throw of a boxed String.
    const thrownBoxed = await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        throw new String(`dial failed ${secretUrl}`);
      },
    }).sessions
      .list()
      .catch((e: unknown) => e);
    expect(thrownBoxed).toBeInstanceOf(String);
    expect(String(thrownBoxed)).toBe('dial failed https://proxy.internal:8080/p');
    expect(String(thrownBoxed)).not.toContain('SECRET');
    expect(String(thrownBoxed)).not.toContain('TOP');

    // Boxed String in cause, relative URL boxed String in url/input, extra own props, fake toStringTag, and URLSearchParams.
    const extraBoxed = Object.assign(new String('clean text'), {
      detail: `nested ${secretUrl}`,
    });
    const fakeTagged = {
      [Symbol.toStringTag]: 'String',
      leaked: `fake ${secretUrl}`,
    };
    const params = new URLSearchParams([
      ['target', secretUrl],
      ['keep', 'yes'],
    ]);
    const caught = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        const err = Object.assign(new TypeError('fetch failed'), {
          url: new String('/api/sessions?token=TOP'),
          input: new String(secretUrl),
          cause: {
            boxed: new String(`via ${secretUrl}`),
            extraBoxed,
            fakeTagged,
            params,
          },
        });
        throw err;
      },
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError & {
      url?: unknown;
      input?: unknown;
      cause?: {
        boxed?: unknown;
        extraBoxed?: Record<string, unknown>;
        fakeTagged?: { leaked?: string };
        params?: URLSearchParams;
      };
    };

    expect(String(caught.url)).toBe('/api/sessions');
    expect(String(caught.input)).toBe('https://proxy.internal:8080/p');
    expect(String(caught.cause?.boxed)).toBe('via https://proxy.internal:8080/p');
    expect(String(caught.cause?.extraBoxed)).toBe('clean text');
    expect(caught.cause?.extraBoxed?.detail).toBe('nested https://proxy.internal:8080/p');
    expect(caught.cause?.fakeTagged?.leaked).toBe('fake https://proxy.internal:8080/p');
    expect(caught.cause?.params).toBeInstanceOf(URLSearchParams);
    expect(caught.cause?.params?.get('target')).toBe('https://proxy.internal:8080/p');
    expect(caught.cause?.params?.get('keep')).toBe('yes');
    expect(caught.cause?.params?.toString()).not.toContain('SECRET');

    // Clean boxed String and clean URLSearchParams keep identity untouched.
    const cleanBoxed = new String('plain safe text');
    const cleanParams = new URLSearchParams([['k', 'v']]);
    const cleanErr = Object.assign(new TypeError('network down'), {
      cause: { cleanBoxed, cleanParams },
    });
    const caughtClean = await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        throw cleanErr;
      },
    }).sessions
      .list()
      .catch((e: unknown) => e);
    expect(caughtClean).toBe(cleanErr);
  });

  it("keeps a custom fetch error's class and stack frame positions while redacting queries", async () => {
    class FetchError extends Error {
      constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'FetchError';
      }
    }

    // 1. Custom FetchError with clean message and Vite dev-server stack (?v= query in frame URL).
    const viteErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        const err = new FetchError('request failed');
        err.stack =
          'FetchError: request failed\n    at send (http://localhost:5173/node_modules/.vite/deps/x.js?v=9f2e1a:1771:20)';
        throw err;
      },
    }).sessions
      .list()
      .catch((e: unknown) => e)) as Error;
    expect(viteErr).toBeInstanceOf(FetchError);
    expect(viteErr.name).toBe('FetchError');
    expect(viteErr.stack).toContain('x.js:1771:20)');
    expect(viteErr.stack).not.toContain('v=9f2e1a');

    // 2. Custom FetchError with URL+query in message and clean cause.
    const cleanCause = new Error('ECONNREFUSED');
    const queryMsgErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        const err = new FetchError('request to https://gw.example/api/sessions?limit=5 failed', {
          cause: cleanCause,
        });
        err.stack =
          'FetchError: request to https://gw.example/api/sessions?limit=5 failed\n    at x (http://localhost:5173/a.js:2:3)';
        throw err;
      },
    })
      .request({ method: 'GET', path: '/api/sessions', query: { limit: 5 } })
      .catch((e: unknown) => e)) as Error & { cause?: unknown };
    expect(queryMsgErr).toBeInstanceOf(FetchError);
    expect(queryMsgErr.message).toBe('request to https://gw.example/api/sessions failed');
    expect(queryMsgErr.message).not.toContain('limit=5');
    expect(queryMsgErr.cause).toBe(cleanCause);
    expect(queryMsgErr.stack).toContain('a.js:2:3)');

    // 3. SpiderMonkey / JavaScriptCore frame format and V8 frame with @ in URL/fn keep :line:column.
    const frameErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        const err = new TypeError('fetch failed');
        err.stack = [
          'TypeError: fetch failed',
          '    at send (http://localhost:5173/node_modules/.vite/deps/x.js?v=9f2e1a:1771:20)',
          '    at f@https://cdn.example/app.js?Signature=SECRET:10:5',
          'f@https://cdn.example/sm.js?Signature=SECRET:12:8',
        ].join('\n');
        throw err;
      },
    }).sessions
      .list()
      .catch((e: unknown) => e)) as TypeError;
    expect(frameErr).toBeInstanceOf(TypeError);
    expect(frameErr.stack).toContain('x.js:1771:20)');
    expect(frameErr.stack).toContain('at f@https://cdn.example/app.js:10:5');
    expect(frameErr.stack).toContain('f@https://cdn.example/sm.js:12:8');
    expect(frameErr.stack).not.toContain('SECRET');

    // 4. V8 message header line ending in ?code=SECRET:4821:7730 must NOT preserve :4821:7730 as a frame position.
    const headerTailErr = (await new OpenWAClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'k',
      fetch: async () => {
        const msg = 'request to https://gw.example/api/sessions/s1/groups/join-info?code=SECRET:4821:7730';
        const err = new FetchError(msg);
        err.stack = `FetchError: ${msg}\n    at send (http://localhost:5173/a.js:2:3)`;
        throw err;
      },
    }).sessions
      .list()
      .catch((e: unknown) => e)) as Error;
    expect(headerTailErr).toBeInstanceOf(FetchError);
    expect(headerTailErr.message).toBe('request to https://gw.example/api/sessions/s1/groups/join-info');
    expect(headerTailErr.stack).toContain('join-info\n');
    expect(headerTailErr.stack).toContain('a.js:2:3)');
    expect(headerTailErr.stack).not.toContain('SECRET');
    expect(headerTailErr.stack).not.toContain('4821:7730');
  });
});
