import { BadRequestException, ForbiddenException, NotImplementedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SearchService } from './search.service';
import { SearchProviderRegistry } from './search-provider.registry';
import { PluginSearchProvider } from './providers/plugin-search-provider';
import { SEARCH_DEFAULT_LIMIT, SEARCH_LIMIT_MAX, SEARCH_OFFSET_MAX, SEARCH_TERMS_MAX } from './search.constants';
import type { SearchProvider, SearchResults } from './search.types';
import type { ChatScopeService } from '../auth/chat-scope.service';

function mkProvider(id: string, search: SearchProvider['search']): SearchProvider {
  return {
    id,
    label: id,
    health: jest.fn().mockResolvedValue({ ok: true }),
    search,
  };
}

const emptyResults = { hits: [], total: 0, tookMs: 1, provider: 'builtin-fts' } satisfies SearchResults;

describe('SearchService', () => {
  it('throws 501 (NotImplementedException) when no provider is active', async () => {
    const svc = new SearchService(new SearchProviderRegistry());
    await expect(svc.search({ q: 'x' })).rejects.toBeInstanceOf(NotImplementedException);
  });

  it('delegates to the active provider with sessionIds injected', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    await svc.search({ q: 'x' }, ['s1', 's2']);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ q: 'x', sessionIds: ['s1', 's2'] }));
  });

  it('does not let a caller override sessionIds', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    // A smuggled `sessionIds` in the query body must be overwritten by the authoritative caller scope.
    await svc.search({ q: 'x', sessionIds: ['sneaky'] }, ['s1']);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['s1'] }));
  });

  it('intersects query.sessionId with callerSessionIds and short-circuits empty when disjoint', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue({ hits: [], total: 99, tookMs: 2, provider: 'plugin:meili' });
    reg.register(mkProvider('plugin:meili', search));
    const svc = new SearchService(reg);

    // Out-of-scope sessionId must never reach the provider.
    await expect(svc.search({ q: 'x', sessionId: 's2', offset: 1000 }, ['s1'])).resolves.toEqual({
      hits: [],
      total: 0,
      tookMs: 0,
      provider: 'plugin:meili',
    });
    await expect(svc.search({ q: 'x', sessionId: '' }, ['s1'])).resolves.toEqual({
      hits: [],
      total: 0,
      tookMs: 0,
      provider: 'plugin:meili',
    });
    expect(search).not.toHaveBeenCalled();

    // In-scope narrowing preserves the intersected single-element scope.
    await svc.search({ q: 'x', sessionId: 's2' }, ['s1', 's2']);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's2', sessionIds: ['s2'] }));

    // Unrestricted caller narrowing via query.sessionId also propagates to sessionIds.
    await svc.search({ q: 'x', sessionId: 's1' });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', sessionIds: ['s1'] }));
  });

  it('injects the caller chat scope and does not let a caller override chatIds either', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    // The lid-expanded allowlist arrives from ChatScopeService via the controller; a smuggled
    // `chatIds` must be overwritten exactly like sessionIds.
    await svc.search({ q: 'x', chatIds: ['sneaky'] }, undefined, ['111@c.us', '111@lid']);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ chatIds: ['111@c.us', '111@lid'] }));
  });

  describe('chat and sender filters', () => {
    const lidAware = (): Pick<ChatScopeService, 'candidatesFor'> => ({
      candidatesFor: jest.fn((id: string) =>
        Promise.resolve(id === '628123@c.us' ? ['628123@c.us', '628123@s.whatsapp.net', '999@lid'] : [id]),
      ),
    });

    it('hands the provider every stored form of the ids, expanded by the host', async () => {
      const reg = new SearchProviderRegistry();
      const search = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', search));
      const svc = new SearchService(reg, lidAware() as ChatScopeService);

      await svc.search({ q: 'x', chatId: '628123@c.us', from: '628555@c.us' });

      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: '628123@c.us',
          chatIdAliases: ['628123@c.us', '628123@s.whatsapp.net', '999@lid'],
          from: '628555@c.us',
          // With the bare digits an earlier version stored as the account's own sender.
          fromAliases: ['628555@c.us', '628555'],
        }),
      );
    });

    it('expands nothing when the query names neither a chat nor a sender', async () => {
      const reg = new SearchProviderRegistry();
      const search = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', search));
      const chatScope = lidAware();
      const svc = new SearchService(reg, chatScope as ChatScopeService);

      await svc.search({ q: 'x' });

      expect(chatScope.candidatesFor).not.toHaveBeenCalled();
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ chatIdAliases: undefined, fromAliases: undefined }),
      );
    });

    it('does not let a caller supply the expanded lists', async () => {
      const reg = new SearchProviderRegistry();
      const search = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', search));
      const svc = new SearchService(reg, lidAware() as ChatScopeService);

      await svc.search({ q: 'x', chatId: '628123@c.us', chatIdAliases: ['sneaky@c.us'], fromAliases: ['sneaky@c.us'] });

      const [query] = search.mock.calls[0] as [{ chatIdAliases?: string[]; fromAliases?: string[] }];
      expect(query.chatIdAliases).not.toContain('sneaky@c.us');
      expect(query.fromAliases).toBeUndefined();
    });

    it('leaves the filters literal when no lid table is available', async () => {
      const reg = new SearchProviderRegistry();
      const search = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', search));

      await new SearchService(reg).search({ q: 'x', chatId: '628123@c.us' });

      expect(search).toHaveBeenCalledWith(expect.objectContaining({ chatId: '628123@c.us', chatIdAliases: undefined }));
    });
  });

  it('refuses a query of more than SEARCH_TERMS_MAX words before any provider runs it', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

    await expect(svc.search({ q: words(SEARCH_TERMS_MAX + 1) })).rejects.toBeInstanceOf(BadRequestException);
    expect(search).not.toHaveBeenCalled();

    await svc.search({ q: words(SEARCH_TERMS_MAX) });
    // A word said many times is one word.
    await svc.search({ q: Array.from({ length: 300 }, () => 'hello').join(' ') });
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('counts the words inside a token the way the index does, so punctuation cannot hide them', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    const joined = (n: number, sep: string): string => Array.from({ length: n }, () => 'a').join(sep);

    for (const sep of ['.', '-', '_', '@', '\u1CF2']) {
      await expect(svc.search({ q: joined(SEARCH_TERMS_MAX + 1, sep) })).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(search).not.toHaveBeenCalled();

    await svc.search({ q: joined(SEARCH_TERMS_MAX, '.') });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('clamps an excessive limit to SEARCH_LIMIT_MAX before it reaches any provider', async () => {
    // Without the host-side clamp a plugin provider would receive the raw caller value (9999) and
    // could pressure host heap by returning an oversized page. The built-in already rejected this in
    // its own SQL; the clamp extends the same bound to every provider.
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    await svc.search({ q: 'x', limit: 9999 });
    const received = (search.mock.calls[0] as [{ limit: number }])[0].limit;
    expect(received).toBe(SEARCH_LIMIT_MAX);
    expect(received).toBeLessThan(9999);
  });

  it('clamps an excessive offset to SEARCH_OFFSET_MAX before it reaches any provider', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    await svc.search({ q: 'x', offset: 99_999_999 });
    const received = (search.mock.calls[0] as [{ offset: number }])[0].offset;
    expect(received).toBe(SEARCH_OFFSET_MAX);
    expect(received).toBeLessThan(99_999_999);
  });

  it('applies the default limit when the caller omits it', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    await svc.search({ q: 'x' });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ limit: SEARCH_DEFAULT_LIMIT }));
  });

  it('passes in-bounds limit/offset through unchanged', async () => {
    const reg = new SearchProviderRegistry();
    const search = jest.fn().mockResolvedValue(emptyResults);
    reg.register(mkProvider('builtin-fts', search));
    const svc = new SearchService(reg);
    await svc.search({ q: 'x', limit: 10, offset: 20 });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, offset: 20 }));
  });

  describe('chat-restricted fallback with plugin providers', () => {
    const mkPlugin = () => {
      const dispatchSearch = jest.fn().mockResolvedValue({
        ok: true,
        results: { hits: [], total: 42, tookMs: 2, provider: 'plugin:meili' },
      });
      const plugin = new PluginSearchProvider('meili', 'Meilisearch', { dispatchSearch, healthCheck: jest.fn() }, 1000);
      return { plugin, dispatchSearch };
    };

    it('falls back to builtin-fts for a chat-restricted caller when SEARCH_PROVIDER=auto (or omitted)', async () => {
      for (const config of [undefined, new ConfigService({ search: { provider: 'auto' } })]) {
        const reg = new SearchProviderRegistry();
        const builtinSearch = jest.fn().mockResolvedValue(emptyResults);
        reg.register(mkProvider('builtin-fts', builtinSearch));
        const { plugin, dispatchSearch } = mkPlugin();
        reg.register(plugin);
        reg.setActive(plugin.id);

        const svc = new SearchService(reg, undefined, config);
        const res = await svc.search({ q: 'hello' }, ['s1'], ['111@c.us', '111@lid']);

        expect(res).toEqual(emptyResults);
        expect(builtinSearch).toHaveBeenCalledWith(
          expect.objectContaining({ q: 'hello', sessionIds: ['s1'], chatIds: ['111@c.us', '111@lid'] }),
        );
        expect(dispatchSearch).not.toHaveBeenCalled();
      }
    });

    it('keeps routing to the active plugin (failing closed with 403) when search.provider is not auto', async () => {
      const reg = new SearchProviderRegistry();
      const builtinSearch = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', builtinSearch));
      const { plugin, dispatchSearch } = mkPlugin();
      reg.register(plugin);
      reg.setActive(plugin.id);

      const svc = new SearchService(reg, undefined, new ConfigService({ search: { provider: 'plugin:meili' } }));
      await expect(svc.search({ q: 'hello' }, undefined, ['111@c.us'])).rejects.toBeInstanceOf(ForbiddenException);
      expect(builtinSearch).not.toHaveBeenCalled();
      expect(dispatchSearch).not.toHaveBeenCalled();
    });

    it('fails closed with 403 when SEARCH_PROVIDER=auto but builtin-fts is not registered', async () => {
      const reg = new SearchProviderRegistry();
      const { plugin, dispatchSearch } = mkPlugin();
      reg.register(plugin);
      reg.setActive(plugin.id);

      const svc = new SearchService(reg, undefined, new ConfigService({ search: { provider: 'auto' } }));
      await expect(svc.search({ q: 'hello' }, undefined, ['111@c.us'])).rejects.toBeInstanceOf(ForbiddenException);
      expect(dispatchSearch).not.toHaveBeenCalled();
    });

    it('routes an unrestricted caller to the active plugin provider under SEARCH_PROVIDER=auto', async () => {
      const reg = new SearchProviderRegistry();
      const builtinSearch = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', builtinSearch));
      const { plugin, dispatchSearch } = mkPlugin();
      reg.register(plugin);
      reg.setActive(plugin.id);

      const svc = new SearchService(reg, undefined, new ConfigService({ search: { provider: 'auto' } }));
      const res = await svc.search({ q: 'hello' });

      expect(res.provider).toBe('plugin:meili');
      expect(res.total).toBe(42);
      expect(dispatchSearch).toHaveBeenCalledTimes(1);
      expect(builtinSearch).not.toHaveBeenCalled();
    });

    it('marks callerScoped=false for unrestricted ?sessionId= queries and callerScoped=true for restricted callers (stripped before plugin IPC)', async () => {
      const reg = new SearchProviderRegistry();
      const builtinSearch = jest.fn().mockResolvedValue(emptyResults);
      reg.register(mkProvider('builtin-fts', builtinSearch));
      const svc = new SearchService(reg);

      await svc.search({ q: 'hello', sessionId: 's1' });
      expect(builtinSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ sessionIds: ['s1'], callerScoped: false }),
      );

      await svc.search({ q: 'hello', sessionId: 's1' }, ['s1', 's2']);
      expect(builtinSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ sessionIds: ['s1'], callerScoped: true }),
      );

      const { plugin, dispatchSearch } = mkPlugin();
      reg.register(plugin);
      reg.setActive(plugin.id);
      await svc.search({ q: 'hello', sessionId: 's1' });
      expect(dispatchSearch).toHaveBeenCalledWith(
        expect.not.objectContaining({ callerScoped: expect.anything() as unknown }),
      );
    });
  });
});
