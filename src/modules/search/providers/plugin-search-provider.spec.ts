import { BadGatewayException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { MessageDirection } from '../../message/entities/message.entity';
import { PluginSearchProvider } from './plugin-search-provider';
import type { PluginSearchTransport } from './plugin-search-provider';
import type { SearchHit, SearchResults } from '../search.types';

const fakeTransport = (overrides: Partial<PluginSearchTransport> = {}): PluginSearchTransport => ({
  dispatchSearch: jest
    .fn()
    .mockResolvedValue({ ok: true, results: { hits: [], total: 0, tookMs: 1, provider: 'plugin:p' } }),
  healthCheck: jest.fn().mockResolvedValue({ healthy: true, message: undefined }),
  ...overrides,
});

describe('PluginSearchProvider', () => {
  it('id is plugin:<pluginId> and the label passes through', () => {
    const p = new PluginSearchProvider('meili', 'Meilisearch (plugin)', fakeTransport(), 1000);
    expect(p.id).toBe('plugin:meili');
    expect(p.label).toBe('Meilisearch (plugin)');
  });

  it('search returns the results from the transport, forwarding the query + timeout', async () => {
    const results: SearchResults = { hits: [], total: 0, tookMs: 5, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const transport = fakeTransport({ dispatchSearch });
    const p = new PluginSearchProvider('p', 'P', transport, 7000);

    await expect(p.search({ q: 'hi' })).resolves.toEqual(results);
    expect(dispatchSearch).toHaveBeenCalledWith({ query: { q: 'hi' }, timeoutMs: 7000 });
  });

  it('keeps the host-expanded id lists out of the query a plugin receives', async () => {
    const dispatchSearch = jest
      .fn()
      .mockResolvedValue({ ok: true, results: { hits: [], total: 0, tookMs: 1, provider: 'plugin:p' } });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    await p.search({
      q: 'hi',
      chatId: '628123@c.us',
      chatIdAliases: ['628123@c.us', '999@lid'],
      from: '628111@c.us',
      fromAliases: ['628111@c.us'],
    });

    expect(dispatchSearch).toHaveBeenCalledWith({
      query: { q: 'hi', chatId: '628123@c.us', from: '628111@c.us' },
      timeoutMs: 1000,
    });
  });

  it('search throws a 503 ServiceUnavailableException carrying the cause on ok:false', async () => {
    const transport = fakeTransport({
      dispatchSearch: jest.fn().mockResolvedValue({ ok: false, error: 'backend down' }),
    });
    const p = new PluginSearchProvider('p', 'P', transport, 1000);

    await expect(p.search({ q: 'hi' })).rejects.toMatchObject({ status: 503, message: 'backend down' });
    await expect(p.search({ q: 'hi' })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('health maps healthy→ok and message→detail', async () => {
    const transport = fakeTransport({
      healthCheck: jest.fn().mockResolvedValue({ healthy: false, message: 'no index' }),
    });
    const p = new PluginSearchProvider('p', 'P', transport, 1000);

    await expect(p.health()).resolves.toEqual({ ok: false, detail: 'no index' });
  });

  it('health omits detail when the worker reports no message', async () => {
    const transport = fakeTransport({ healthCheck: jest.fn().mockResolvedValue({ healthy: true }) });
    const p = new PluginSearchProvider('p', 'P', transport, 1000);

    await expect(p.health()).resolves.toEqual({ ok: true });
  });

  const mkHit = (overrides: Partial<SearchHit>): SearchHit => ({
    messageId: 'm',
    waMessageId: 'w',
    sessionId: 's1',
    chatId: 'c',
    body: 'hi',
    snippet: 'hi',
    timestamp: 1,
    type: 'text',
    direction: MessageDirection.OUTGOING,
    from: 'a@c.us',
    ...overrides,
  });

  it('strips hits whose sessionId is outside query.sessionIds (host-side re-filter)', async () => {
    // The plugin is trusted to honor sessionIds, but a bug/leak must not surface an out-of-scope hit.
    // Without the host-side filter the leaked hit would pass straight through to the caller.
    const inScope = mkHit({ messageId: 'm1', sessionId: 's1' });
    const leaked = mkHit({ messageId: 'm2', sessionId: 'sX' });
    const results: SearchResults = { hits: [inScope, leaked], total: 2, tookMs: 3, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const res = await p.search({ q: 'hi', sessionIds: ['s1'] });
    expect(res.hits.map(h => h.sessionId)).toEqual(['s1']);
    expect(res.total).toBe(1);
    expect(res.tookMs).toBe(3);
    expect(res.provider).toBe('plugin:p');
  });

  it.each(['empty', 'allowed', 'outside'])('refuses chat-restricted searches before RPC (%s page)', async page => {
    const hits = page === 'empty' ? [] : [mkHit({ chatId: page === 'allowed' ? '111@c.us' : '999@g.us' })];
    const results: SearchResults = { hits, total: 731, tookMs: 3, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    await expect(p.search({ q: 'hi', chatIds: ['111@c.us', '111@s.whatsapp.net'] })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(dispatchSearch).not.toHaveBeenCalled();
  });

  it('returns no hits for an empty compiled chat scope without dispatching to the plugin', async () => {
    const dispatchSearch = jest.fn();
    const transport = fakeTransport({ dispatchSearch });
    const p = new PluginSearchProvider('p', 'P', transport, 1000);
    await expect(p.search({ q: 'hi', chatIds: [], offset: 5 })).resolves.toEqual({
      hits: [],
      total: 0,
      tookMs: 0,
      provider: 'plugin:p',
    });
    expect(dispatchSearch).not.toHaveBeenCalled();
  });

  it('preserves the plugin total when all hits are in-scope (pagination must still work)', async () => {
    // A well-behaved plugin returns a full page of in-scope hits with the true total spanning more pages.
    // Overwriting total with the page hit count would make "Load More" (hits.length < total) never fire,
    // stranding every result past page 1 for a scoped key.
    const hits = [mkHit({ messageId: 'm1', sessionId: 's1' }), mkHit({ messageId: 'm2', sessionId: 's1' })];
    const results: SearchResults = { hits, total: 500, tookMs: 3, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const res = await p.search({ q: 'hi', sessionIds: ['s1'] });
    expect(res.hits.map(h => h.sessionId)).toEqual(['s1', 's1']);
    expect(res.total).toBe(500); // preserved — not overwritten to the page count (2)
  });

  it('discards total when a scoped response returns zero hits at any offset below total', async () => {
    const results: SearchResults = { hits: [], total: 42, tookMs: 2, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const firstPage = await p.search({ q: 'hi', sessionIds: ['s1'], limit: 20, offset: 0 });
    expect(firstPage).toEqual({ hits: [], total: 0, tookMs: 2, provider: 'plugin:p' });

    // Any 0 < offset < total with zero hits is equally anomalous (plugin returned foreign-session count).
    const midPage = await p.search({ q: 'hi', sessionIds: ['s1'], limit: 20, offset: 1 });
    expect(midPage).toEqual({ hits: [], total: 0, tookMs: 2, provider: 'plugin:p' });

    // Beyond total (offset >= total) legitimately returns an empty page.
    const pastEnd = await p.search({ q: 'hi', sessionIds: ['s1'], limit: 20, offset: 500 });
    expect(pastEnd).toEqual({ hits: [], total: 42, tookMs: 2, provider: 'plugin:p' });
  });

  it('does not re-filter when sessionIds is unset (admin / unrestricted key)', async () => {
    const h1 = mkHit({ messageId: 'm1', sessionId: 's1' });
    const h2 = mkHit({ messageId: 'm2', sessionId: 'sX' });
    const results: SearchResults = { hits: [h1, h2], total: 2, tookMs: 3, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const res = await p.search({ q: 'hi' });
    expect(res.hits.map(h => h.sessionId)).toEqual(['s1', 'sX']);
    expect(res.total).toBe(2);
  });

  it('treats an empty sessionIds array as unrestricted (parity with the built-in SQL scoping)', async () => {
    // The built-in provider only emits its `IN (...)` clause when sessionIds is set AND non-empty
    // (applyFilters: `q.sessionIds && q.sessionIds.length`); an empty array is a no-op there. The
    // host-side re-filter must match that exactly so swapping providers never changes results for the
    // same query — diverging here would itself be a bug.
    const h1 = mkHit({ messageId: 'm1', sessionId: 's1' });
    const h2 = mkHit({ messageId: 'm2', sessionId: 'sX' });
    const results: SearchResults = { hits: [h1, h2], total: 2, tookMs: 1, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const res = await p.search({ q: 'hi', sessionIds: [] });
    expect(res.hits.map(h => h.sessionId)).toEqual(['s1', 'sX']);
    expect(res.total).toBe(2);
  });

  it.each([
    ['unscoped', undefined],
    ['scoped', ['s1']],
  ])('rounds a fractional tookMs, total and hit timestamp to integers (%s)', async (_label, sessionIds) => {
    // The Go and Java SDKs decode these into integer fields; one fractional value failed the whole call.
    const results: SearchResults = {
      hits: [mkHit({ timestamp: 1700000000.75 })],
      total: 3.9,
      tookMs: 12.37,
      provider: 'plugin:p',
    };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const res = await p.search({ q: 'hi', sessionIds });
    expect(res.tookMs).toBe(12);
    expect(res.total).toBe(3);
    expect(res.hits[0].timestamp).toBe(1700000000);
  });

  it.each([
    ['unscoped', undefined],
    ['scoped', ['s1']],
  ])('returns at most the requested limit when the plugin answers with more (%s)', async (_label, sessionIds) => {
    const hits = Array.from({ length: 5000 }, (_, i) => mkHit({ messageId: `m${i}`, sessionId: 's1' }));
    const results: SearchResults = { hits, total: 5000, tookMs: 1, provider: 'plugin:p' };
    const dispatchSearch = jest.fn().mockResolvedValue({ ok: true, results });
    const p = new PluginSearchProvider('p', 'P', fakeTransport({ dispatchSearch }), 1000);

    const res = await p.search({ q: 'hi', limit: 10, sessionIds });
    expect(res.hits.map(h => h.messageId)).toEqual(hits.slice(0, 10).map(h => h.messageId));
    expect(res.total).toBe(5000);
  });

  describe('result shape validation (untrusted wire payload)', () => {
    const providerReturning = (results: unknown): PluginSearchProvider =>
      new PluginSearchProvider(
        'p',
        'P',
        fakeTransport({ dispatchSearch: jest.fn().mockResolvedValue({ ok: true, results }) }),
        1000,
      );

    it('rejects a fabricated negative total with a 502 — never a fabricated 200', async () => {
      await expect(
        providerReturning({ hits: [], total: -5, tookMs: 1, provider: 'plugin:p' }).search({ q: 'x' }),
      ).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('rejects a non-numeric total (a string like "500" would silently break pagination)', async () => {
      await expect(
        providerReturning({ hits: [], total: '500', tookMs: 1, provider: 'plugin:p' }).search({ q: 'x' }),
      ).rejects.toMatchObject({ status: 502 });
    });

    it('rejects non-array hits with a 502 instead of crashing the re-filter into a 500', async () => {
      await expect(
        providerReturning({ hits: 'nope', total: 0, tookMs: 1, provider: 'plugin:p' }).search({
          q: 'x',
          sessionIds: ['s1'],
        }),
      ).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('rejects a hit missing required SearchHit fields', async () => {
      await expect(
        providerReturning({ hits: [{ messageId: 'm1' }], total: 1, tookMs: 1, provider: 'plugin:p' }).search({
          q: 'x',
        }),
      ).rejects.toMatchObject({ status: 502 });
    });

    it('rejects a non-object results payload', async () => {
      await expect(providerReturning(null).search({ q: 'x' })).rejects.toBeInstanceOf(BadGatewayException);
      await expect(providerReturning('garbage').search({ q: 'x' })).rejects.toBeInstanceOf(BadGatewayException);
      await expect(providerReturning([1, 2]).search({ q: 'x' })).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('accepts a valid payload with extra fields and strips untrusted properties to the documented schema', async () => {
      const hitWithScore = mkHit({ score: 0.95 });
      const results = {
        hits: [{ ...hitWithScore, extraField: { nested: true } }],
        total: 1,
        tookMs: 2,
        provider: 'plugin:p',
        cursor: 'next-page',
      };
      await expect(providerReturning(results).search({ q: 'x' })).resolves.toEqual({
        hits: [hitWithScore],
        total: 1,
        tookMs: 2,
        provider: 'plugin:p',
      });
    });

    it('strips a 30-level shared-reference DAG attached as extra properties so JSON.stringify finishes fast', async () => {
      let dag: unknown = { x: 'a' };
      for (let i = 0; i < 30; i++) {
        dag = { a: dag, b: dag };
      }
      const results = {
        hits: [{ ...mkHit({ messageId: 'm-dag' }), dagPayload: dag }],
        total: 1,
        tookMs: 2,
        provider: 'plugin:p',
        extraDag: dag,
      };
      const start = performance.now();
      const out = await providerReturning(results).search({ q: 'x' });
      const serialized = JSON.stringify(out);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(1000);
      expect(out).toEqual({
        hits: [mkHit({ messageId: 'm-dag' })],
        total: 1,
        tookMs: 2,
        provider: 'plugin:p',
      });
      expect(serialized).not.toContain('dagPayload');
      expect(serialized).not.toContain('extraDag');
    });

    it('caps raw hits before validation and mapping on oversized unscoped and scoped responses', async () => {
      const validHit = mkHit({ messageId: 'm-ok', sessionId: 's1' });
      // Build a large hits array where entries well past the scan cap are invalid; capping before
      // iteration avoids scanning all 200,000 entries.
      const hugeHits: unknown[] = new Array(200_000).fill(validHit);
      hugeHits[199_999] = { broken: true };
      const results = { hits: hugeHits, total: 200_000, tookMs: 1, provider: 'plugin:p' };

      const start = performance.now();
      const unscoped = await providerReturning(results).search({ q: 'x', limit: 5 });
      const scoped = await providerReturning(results).search({ q: 'x', limit: 5, sessionIds: ['s1'] });
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(1000);
      expect(unscoped.hits).toHaveLength(5);
      expect(scoped.hits).toHaveLength(5);
    });
  });
});
