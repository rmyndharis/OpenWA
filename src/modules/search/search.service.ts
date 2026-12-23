import { BadRequestException, Injectable, NotImplementedException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SearchProviderRegistry } from './search-provider.registry';
import { SEARCH_DEFAULT_LIMIT, SEARCH_LIMIT_MAX, SEARCH_OFFSET_MAX, SEARCH_TERMS_MAX } from './search.constants';
import { searchTermCount } from './search-terms';
import type { SearchQuery, SearchResults } from './search.types';
import { ChatScopeService } from '../auth/chat-scope.service';
import { parseWaId } from '../../engine/identity/wa-id';
import { resolveSessionScope } from '../../common/security/session-scope';

const BUILTIN_FTS_PROVIDER_ID = 'builtin-fts';

/** The phone digits of a user JID (`<digits>@c.us` or `@s.whatsapp.net`), as a one-item list, or none. */
function bareUserDigits(id: string): string[] {
  const { kind, userPart } = parseWaId(id);
  return kind === 'user' && /^\d+$/.test(userPart) ? [userPart] : [];
}

@Injectable()
export class SearchService {
  constructor(
    private readonly registry: SearchProviderRegistry,
    // Provided by the global AuthModule. Optional so the service still builds in a unit test without it;
    // the chat and sender filters then match the stored id literally.
    @Optional() private readonly chatScope?: ChatScopeService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async search(query: SearchQuery, callerSessionIds?: string[], callerChatIds?: string[]): Promise<SearchResults> {
    const activeProvider = this.registry.active();
    if (!activeProvider) throw new NotImplementedException('Search is not configured (no active search provider).');
    // Under SEARCH_PROVIDER=auto, chat-restricted callers fall back to builtin-fts when available
    // because plugin providers cannot enforce scoped pagination or counts. Non-auto modes or
    // deployments without builtin-fts dispatch to the active provider so PluginSearchProvider fails
    // closed with 403.
    const providerMode = this.configService?.get<string>('search.provider', 'auto') ?? 'auto';
    const provider =
      callerChatIds !== undefined && activeProvider.id !== BUILTIN_FTS_PROVIDER_ID && providerMode === 'auto'
        ? (this.registry.get(BUILTIN_FTS_PROVIDER_ID) ?? activeProvider)
        : activeProvider;
    // Bounded here, ahead of every provider: the cost of a query grows with its words, whatever backend
    // runs it. Counted as the index counts them, so a token with punctuation inside it is several.
    if (searchTermCount(query.q) > SEARCH_TERMS_MAX) {
      throw new BadRequestException(`q may hold at most ${SEARCH_TERMS_MAX} words, punctuation included.`);
    }
    const resolvedSessionIds = resolveSessionScope(callerSessionIds, query.sessionId);
    if (
      (resolvedSessionIds !== null && resolvedSessionIds.length === 0) ||
      (query.sessionId !== undefined &&
        callerSessionIds !== undefined &&
        callerSessionIds.length > 0 &&
        !callerSessionIds.includes(query.sessionId))
    ) {
      return { hits: [], total: 0, tookMs: 0, provider: provider.id };
    }
    // Auth scoping is authoritative — a caller cannot override it via the query. This covers both
    // fences: sessions (allowedSessions) and chats (allowedChats, expanded lid-aware by the caller),
    // each undefined for an unrestricted key. Bound pagination host-side so EVERY provider
    // (built-in + plugin) receives capped values: the built-in re-clamps in its own SQL, but a
    // plugin would otherwise receive the raw caller value and could pressure host heap by
    // returning an oversized page.
    // The chat and sender filters match every stored form of the id, as the message list does: a chat first
    // stored under a lid and later under the phone is one chat. Host-set, never taken from the caller.
    const [chatIdAliases, fromAliases] = await Promise.all([
      query.chatId ? this.chatScope?.candidatesFor(query.chatId) : undefined,
      query.from ? this.chatScope?.candidatesFor(query.from) : undefined,
    ]);
    const scoped: SearchQuery = {
      ...query,
      chatIdAliases,
      // An API send stored by an earlier version names the account by its bare phone digits; the sender filter matches
      // those rows too. Added here, not in candidatesFor, which also expands the chat filter.
      fromAliases: fromAliases && [...new Set([...fromAliases, ...fromAliases.flatMap(bareUserDigits)])],
      sessionIds: resolvedSessionIds ?? callerSessionIds,
      chatIds: callerChatIds,
      callerScoped: callerChatIds !== undefined || (callerSessionIds?.length ?? 0) > 0,
      limit: Math.min(query.limit ?? SEARCH_DEFAULT_LIMIT, SEARCH_LIMIT_MAX),
      offset: Math.min(query.offset ?? 0, SEARCH_OFFSET_MAX),
    };
    return provider.search(scoped);
  }

  async health() {
    const provider = this.registry.active();
    if (!provider) return { ok: false, detail: 'no provider' };
    return provider.health();
  }
}
