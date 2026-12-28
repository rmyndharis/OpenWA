import {
  focusManager,
  infiniteQueryOptions,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type QueryCacheNotifyEvent,
} from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import {
  byMessageId,
  byMessageIdIn,
  mergeChatMessages,
  mergeOrAppend,
  mapEngineHistoryMessage,
  updateMessageById,
  removeMessageById,
  type ChatMessageView,
} from '../utils/chatMessages';
import {
  beingSent,
  SEND_UNDER_WAY_MS,
  upsertIntoPages,
  nextMessagePageParam,
  type MessagePage,
} from '../utils/messagePages';
import { sessionApi } from '../services/api';

export type MessagesQueryKey = readonly ['messages', string, string];

export function messagesQueryKey(sessionId: string, chatId: string): MessagesQueryKey {
  return ['messages', sessionId, chatId] as const;
}

/**
 * How many DB rows one page asks for. The gateway clamps `limit` to 100
 * (`message.service.ts`: `Math.min(Math.max(Math.trunc(rawLimit), 1), 100)`), so this is its
 * maximum. Termination assumes the clamp holds: a page short of THIS value is read as the last one
 * (see `nextMessagePageParam`), so a lower clamp on the server would end paging after page one.
 */
export const MESSAGE_PAGE_SIZE = 100;

export type MessagesData = InfiniteData<MessagePage>;

/**
 * The one flat chronological view of a paged cache. A single page is ascending but partial, so
 * neither a message's position nor its absence can be read from one.
 */
export function flattenMessagePages(data: MessagesData): ChatMessageView[] {
  return mergeChatMessages(
    data.pages.flatMap(page => page.db),
    data.pages.flatMap(page => page.history),
  );
}

/**
 * A refusal of the stored-message read that asking again may change: no answer at all, a timeout, a limit, or the gateway
 * or its database down. Left to fall back to the engine history, it would leave a thread with no media, no delivery
 * state and no older page, which staleTime: Infinity then caches as the whole thread. A 4xx is the route refusing this
 * chat, which asking again does not change.
 */
function mayPass(reason: unknown): boolean {
  const status = (reason as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status === 408 || status === 429 || status >= 500;
}

/** When what a thread was read too early for is asked for again: as the gateway suggests for a page that reloads. */
export const ASK_AGAIN_MS = 5_000;

/** Whether WhatsApp Web is reloading its page, which it does under a session that still reads ready. */
export function pageReloading(reason: unknown): boolean {
  return (reason as { code?: unknown } | null)?.code === 'ENGINE_PAGE_RELOADING';
}

/**
 * Ask for more of a thread: the retry the strip above a thread offers. A refresh of a loaded thread that failed (a
 * reconnect invalidates it and its stored read was refused) leaves the newest page stale, and an older page that landed
 * after it would end that error and the invalidation with it, so the newest page would never be asked for again and the
 * messages of the gap would stay missing: the retry is the refresh then. A failed older page is retried as an older page.
 */
export async function loadMoreOfThread(
  queryClient: QueryClient,
  key: MessagesQueryKey,
  query: Pick<
    UseInfiniteQueryResult<ChatMessageView[], Error>,
    'isRefetchError' | 'isFetchNextPageError' | 'refetch' | 'fetchNextPage'
  >,
): Promise<void> {
  // A refresh already running is the retry: asking again would cancel it and send its page requests once more.
  if (refreshFailed(query)) {
    await query.refetch({ cancelRefetch: false });
    return;
  }
  // An older page cancels a refresh that is still running, and the library takes its landing for that refresh. The page
  // the reader asked for comes first, and the thread is read again after it.
  const state = queryClient.getQueryState(key);
  const refreshing = state?.isInvalidated && state.fetchStatus !== 'idle';
  await query.fetchNextPage();
  // A refresh that starts meanwhile cancels the page in turn, and is what has landed then. Only a view that still shows
  // this thread asks again: left for another chat, it would ask for that chat's pages, and never see one land here.
  const after = queryClient.getQueryState(key);
  const cancelled = after?.status === 'success' && after.fetchStatus === 'idle' && !after.fetchMeta?.fetchMore;
  const views = queryClient.getQueryCache().find({ queryKey: key })?.observers ?? [];
  if (cancelled && views.some(view => 'fetchNextPage' in view && view.fetchNextPage === query.fetchNextPage)) {
    await loadMoreOfThread(queryClient, key, query);
  } else if (refreshing) {
    await queryClient.invalidateQueries({ queryKey: key });
  }
}

/**
 * Have cached threads read again, for what they missed: the one on screen now, the others when they are next opened. The
 * library takes any landing for that read, one of a read sent before it included, so a thread whose read is still out is
 * due again once that landed. One that the new read replaces never does.
 */
export async function readThreadsAgain(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  for (const thread of queryClient.getQueryCache().findAll({ queryKey })) {
    void thread.promise?.then(
      () => queryClient.invalidateQueries({ queryKey: thread.queryKey, exact: true }),
      () => undefined,
    );
  }
  await queryClient.invalidateQueries({ queryKey });
}

/**
 * Empty a thread whose messages were deleted, and have it read again: a refresh whose history is refused keeps the one
 * the thread has. What is still being read was asked for while they were there.
 */
export async function clearThread(queryClient: QueryClient, key: MessagesQueryKey): Promise<void> {
  void queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<MessagesData>(
    key,
    old => old && { pages: [{ db: [], history: [], fetched: 0 }], pageParams: [0] },
  );
  await queryClient.invalidateQueries({ queryKey: key });
}

/** Whether the strip's retry is a refresh: the thread has pages, and the failure was not an older page's. */
export function refreshFailed(query: Pick<UseInfiniteQueryResult, 'isRefetchError' | 'isFetchNextPageError'>): boolean {
  return query.isRefetchError && !query.isFetchNextPageError;
}

/** How a chat's messages are read (see useChatMessages). */
function messagesQuery(queryClient: QueryClient, sessionId: string, chatId: string | null, historySupported: boolean) {
  return infiniteQueryOptions<MessagePage, Error, ChatMessageView[], MessagesQueryKey, number>({
    queryKey: messagesQueryKey(sessionId, chatId ?? ''),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const wantsHistory = pageParam === 0 && historySupported;
      const [dbRes, historyRes] = await Promise.allSettled([
        sessionApi.getChatMessages(sessionId, chatId!, MESSAGE_PAGE_SIZE, pageParam),
        wantsHistory ? sessionApi.getChatHistory(sessionId, chatId!, 100, false) : Promise.resolve([]),
      ]);
      // Only the first page may fall back to history alone, and only for a refusal that asking again would not
      // change (see mayPass). An older page has no second source, so a rejected DB read there is a real failure and
      // must surface rather than resolve to an empty page that would read as "no more messages".
      if (dbRes.status === 'rejected' && (!wantsHistory || historyRes.status === 'rejected' || mayPass(dbRes.reason))) {
        throw dbRes.reason;
      }
      const db = dbRes.status === 'fulfilled' ? dbRes.value : { messages: [] };
      // A refusal says nothing about the history, so a refresh keeps the one the thread has.
      const history =
        historyRes.status === 'fulfilled'
          ? historyRes.value.map(mapEngineHistoryMessage)
          : (queryClient.getQueryData<MessagesData>(messagesQueryKey(sessionId, chatId!))?.pages[0]?.history ?? []);
      // The gateway answers newest-first (createdAt DESC); reversed here so `page.db` is ascending
      // like the flattened thread. mergeOrAppend's cap strips from the front of an ascending list —
      // storing pages in server order would make it strip the newest payloads first.
      return {
        db: [...db.messages].reverse(),
        history,
        fetched: db.messages.length,
        historyPending: historyRes.status === 'rejected' && pageReloading(historyRes.reason) ? Symbol() : undefined,
      };
    },
    getNextPageParam: (_lastPage, allPages) => nextMessagePageParam(allPages, MESSAGE_PAGE_SIZE),
    // Consumers keep seeing one flat chronological list; paging stays inside the cache.
    select: flattenMessagePages,
    enabled: Boolean(sessionId && chatId),
    staleTime: Infinity,
    gcTime: 5 * 60 * 1000,
  });
}

/**
 * Fetch a chat's messages a page at a time, newest page first, cached at staleTime: Infinity;
 * realtime updates flow through useChatMessagesActions, not refetches.
 *
 * Engine history comes with the first page only — it is a one-shot backfill of a thread the gateway
 * never captured, with no cursor to page through. Fetched without media to keep the cache small; the
 * DB copy wins in mergeChatMessages, so recent media still renders.
 *
 * Base64 media payloads are bounded twice: `mergeOrAppend` caps each page's `db` as messages land
 * in it (so a media-heavy page 0 can't grow the cache unbounded), and `select` caps the flattened,
 * correctly-ordered thread again for what actually renders — the two bounds cover the cache and the
 * viewport respectively, and neither alone would cover both.
 *
 * `historySupported` is false for an engine that answers 501 to the history read (Baileys): the request is
 * never sent, so every chat opened there does not log a failed call in the browser console.
 */
export function useChatMessages(
  sessionId: string,
  chatId: string | null,
  historySupported = true,
): UseInfiniteQueryResult<ChatMessageView[], Error> {
  const queryClient = useQueryClient();
  const query = useInfiniteQuery(messagesQuery(queryClient, sessionId, chatId, historySupported));

  // What the open thread was read too early for is asked for on its own, while what was read shows. Reading the thread
  // again would bring it too, with every loaded page and up to 8 MiB of inline media in each.
  useEffect(() => {
    if (!sessionId || !chatId) return undefined;
    const key = messagesQueryKey(sessionId, chatId);
    let asking = false;
    const timer = setInterval(() => {
      if (asking || !focusManager.isFocused()) return;
      asking = true;
      void Promise.allSettled([askHistoryAgain(queryClient, key), askAboutSends(queryClient, key)]).then(() => {
        asking = false;
      });
    }, ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [queryClient, sessionId, chatId]);

  // A page in flight carries a snapshot of `data.pages` taken when it started (TanStack's
  // infiniteQueryBehavior reads `oldPages` in onFetch), so its result overwrites anything written
  // meanwhile — and at staleTime: Infinity no refetch brings it back. An optimistic send during
  // that window would leave the thread for good. writeMessagesCache queues those writes and
  // schedules their replay for the moment the fetch settles (see scheduleReplayOnSettle) — not for
  // whenever this hook next happens to mount, which is too late: another writer (the composer's own
  // send reconciling, a socket event routed through cachedSessionThreads to a chat that is not even
  // open) can land on the cache between the fetch settling and a remount, and a replay fired only on
  // remount would stomp that newer write with the stale queued one. This effect stays as a second
  // chance for the same key in case the fetch had already settled before any write ever queued for
  // it — a normal case, and a no-op here since the queue is empty by then.
  // Gated on `idle`, not on `isFetching`. A fetch that is parked, such as a retry that waits while
  // the tab is hidden, reports fetchStatus 'paused', which makes `isFetching` false while the page is
  // still going to land: draining here would hand the resumed page a queue that no longer exists to
  // replay. The writer and the settle subscription key on the same value for the same reason.
  const { fetchStatus } = query;
  useEffect(() => {
    if (fetchStatus !== 'idle') return;
    replayWritesLostToFetch(queryClient, messagesQueryKey(sessionId, chatId ?? ''));
  }, [queryClient, fetchStatus, sessionId, chatId]);

  return query;
}

/**
 * Goes on with an open thread under another id of the chat: what it shows stays while the messages of that id are read,
 * and a refused send, which no read brings, stays after it. The message that named the id comes with that read, or by
 * itself when it fails.
 */
export function moveThreadCache(
  queryClient: QueryClient,
  sessionId: string,
  from: string,
  to: string,
  historySupported: boolean,
  arrived: ChatMessageView,
): void {
  const held = queryClient.getQueryData<MessagesData>(messagesQueryKey(sessionId, from));
  if (!held) return;
  const key = messagesQueryKey(sessionId, to);
  queryClient.setQueryData<MessagesData>(key, held);
  void queryClient
    .fetchInfiniteQuery({ ...messagesQuery(queryClient, sessionId, to, historySupported), staleTime: 0 })
    .catch(() => upsertCachedMessage(queryClient, key, arrived));
  for (const row of held.pages[0]?.db ?? []) {
    if (row.id.startsWith('temp_') && row.status === 'failed') upsertCachedMessage(queryClient, key, row);
  }
}

/**
 * Whether the history of the thread on screen is still to come. Read from the cache as the page renders: the write that
 * brings the history clears it, so both change in one commit.
 */
export function useHistoryPending(sessionId: string, chatId: string | null): boolean {
  const data = useQueryClient().getQueryData<MessagesData>(messagesQueryKey(sessionId, chatId ?? ''));
  return data?.pages[0]?.historyPending !== undefined;
}

interface PendingWrite {
  apply: (data: MessagesData) => MessagesData;
  /** The cache value this write produced — see replayWritesLostToFetch. */
  wrote: MessagesData | undefined;
}

// Module scope because the helpers below are plain functions with no component to hang state on.
const writesLostToFetch = new Map<string, PendingWrite[]>();
// One queryCache subscription per key with a queue outstanding, so replay fires the instant that
// key's fetch settles rather than whenever a consumer next mounts — see scheduleReplayOnSettle.
const settleSubscriptions = new Map<string, () => void>();

const pendingKey = (key: MessagesQueryKey): string => JSON.stringify(key);

const sameQueryKey = (a: readonly unknown[], b: MessagesQueryKey): boolean =>
  a.length === b.length && a.every((part, i) => part === b[i]);

/**
 * Fire replayWritesLostToFetch for `key` the moment its query stops fetching, independent of
 * whether any component watching it is mounted. Self-unsubscribes on that event or on the query
 * being removed from the cache entirely (gcTime elapsed with nothing open) — replaying onto a
 * query that no longer exists would just reseed a phantom entry, which writeMessagesCache's own
 * "never seed a slice" rule exists to prevent.
 *
 * Idempotent to call redundantly: only takes effect while no subscription is already tracked for
 * this key (writeMessagesCache only calls it when the queue transitions from empty to non-empty).
 */
function scheduleReplayOnSettle(queryClient: QueryClient, key: MessagesQueryKey): void {
  const id = pendingKey(key);
  if (settleSubscriptions.has(id)) return;
  const unsubscribe = queryClient.getQueryCache().subscribe((event: QueryCacheNotifyEvent) => {
    if (!sameQueryKey(event.query.queryKey, key)) return;
    if (event.type === 'removed') {
      settleSubscriptions.delete(id);
      unsubscribe();
      writesLostToFetch.delete(id);
      return;
    }
    // Settled means `idle`, not merely "not fetching". A retry that waits while the tab is hidden
    // reports `paused` and resumes later, so treating that as a settle would drain the queue,
    // unsubscribe, and leave the resumed page free to overwrite those writes for good.
    if (event.query.state.fetchStatus !== 'idle') return;
    settleSubscriptions.delete(id);
    unsubscribe();
    replayWritesLostToFetch(queryClient, key);
  });
  settleSubscriptions.set(id, unsubscribe);
}

/**
 * Apply one change to a chat's paged cache, recording it for replay when a page is in flight.
 *
 * Never seeds a slice: an entry created here would be "fresh" under staleTime: Infinity, so opening
 * the chat would skip the queryFn and show this write alone. A write while the FIRST page is in
 * flight has no data to land on, so it is only queued, then replayed onto that page when it
 * settles; the composer is live before the thread loads, and dropping the write lost the message.
 *
 * `apply` must be idempotent: a replay can re-run it against a cache that already reflects it.
 */
function writeMessagesCache(
  queryClient: QueryClient,
  key: MessagesQueryKey,
  apply: (data: MessagesData) => MessagesData,
): void {
  const query = queryClient.getQueryCache().find<MessagesData>({ queryKey: key });
  const state = query?.state;
  if (state === undefined || (state.data === undefined && state.fetchStatus === 'idle')) return;
  queryClient.setQueryData<MessagesData>(key, old => (old === undefined ? undefined : apply(old)));
  // The library takes a write for a read that succeeded. It is none: a thread due for a new read (a reconnect marks them
  // all) or whose refresh failed stays so, or the messages of the gap would never be asked for.
  if (state.isInvalidated) query?.setState({ status: state.status, error: state.error, isInvalidated: true });
  // Anything but `idle` still has a page coming that will overwrite this write when it lands, so
  // it has to be queued. `paused` is the case a bare `=== 'fetching'` test misses: a retry that
  // waits while the tab is hidden is parked, and resumes later.
  if (state.fetchStatus === 'idle') return;
  const id = pendingKey(key);
  const queued = writesLostToFetch.get(id) ?? [];
  const wrote = queryClient.getQueryData<MessagesData>(key);
  writesLostToFetch.set(id, [...queued, { apply, wrote }]);
  if (queued.length === 0) scheduleReplayOnSettle(queryClient, key);
}

/**
 * Re-apply, in order, the writes a landed page overwrote.
 *
 * Only if one actually did. A fetch that FAILED leaves the cache exactly as the last queued write
 * left it, so nothing was lost and replaying would apply the whole queue twice. Identity answers
 * that in one comparison — a landed page always produces a new value — and it is a per-QUEUE
 * question, not a per-entry one: either a fetch replaced the data, in which case every queued
 * write went with it, or it did not, in which case none did.
 *
 * Called right as the fetch that could have clobbered the queue settles (scheduleReplayOnSettle),
 * so this identity check is comparing against the immediately-landed page, before any OTHER writer
 * gets a turn — that ordering is what keeps a later, unrelated write from being overwritten by a
 * stale replay that only fired once some consumer happened to remount.
 */
export function replayWritesLostToFetch(queryClient: QueryClient, key: MessagesQueryKey): void {
  const id = pendingKey(key);
  const queue = writesLostToFetch.get(id);
  if (queue === undefined || queue.length === 0) return;
  writesLostToFetch.delete(id);
  if (queue[queue.length - 1].wrote === queryClient.getQueryData<MessagesData>(key)) return;
  queryClient.setQueryData<MessagesData>(key, old =>
    old === undefined ? undefined : queue.reduce((data, write) => write.apply(data), old),
  );
}

/**
 * Apply a list transform to every cached page. Both arrays are transformed: a message the gateway
 * never persisted exists only in `history`, so touching `db` alone would drop its edits and deletes.
 *
 * The transform sees one page at a time, so it must not depend on the thread's order or
 * completeness — `flattenMessagePages` answers those questions.
 */
export function updateCachedMessages(
  queryClient: QueryClient,
  key: MessagesQueryKey,
  transform: (list: ChatMessageView[]) => ChatMessageView[],
): void {
  writeMessagesCache(queryClient, key, data => ({
    ...data,
    pages: data.pages.map(page => ({ ...page, db: transform(page.db), history: transform(page.history) })),
  }));
}

/**
 * Insert or merge one message, optionally dropping an optimistic placeholder by id.
 *
 * Which page receives it matters: `mergeOrAppend` appends when it finds no match, so running it
 * over every page would add a copy to each one. The message is merged into the page that already
 * holds it, and only lands on the newest page when no page does.
 */
export function upsertCachedMessage(
  queryClient: QueryClient,
  key: MessagesQueryKey,
  incoming: ChatMessageView,
  options: { dropId?: string } = {},
): void {
  writeMessagesCache(queryClient, key, data =>
    data.pages.length === 0 ? data : { ...data, pages: upsertIntoPages(data.pages, incoming, options.dropId) },
  );
}

/**
 * Ask again for the history WhatsApp Web refused while it reloads its page, for as long as that is the refusal. Any other
 * failure ends it until the thread is read again: a gateway that is down or asked too often is not helped by a question
 * every few seconds.
 */
async function askHistoryAgain(queryClient: QueryClient, key: MessagesQueryKey): Promise<void> {
  const asked = queryClient.getQueryData<MessagesData>(key)?.pages[0]?.historyPending;
  if (!asked) return;
  let history: ChatMessageView[] | undefined;
  try {
    history = (await sessionApi.getChatHistory(key[1], key[2], 100, false)).map(mapEngineHistoryMessage);
  } catch (error) {
    if (pageReloading(error)) return;
  }
  writeMessagesCache(queryClient, key, data => ({
    ...data,
    // A thread cleared or read again meanwhile, and refused its history again, waits for one asked for since.
    pages: data.pages.map(page =>
      page.historyPending === asked ? { ...page, history: history ?? page.history, historyPending: undefined } : page,
    ),
  }));
}

/**
 * Ask what became of the messages the thread was read with while they were being sent, and for the files of those it shows
 * without since.
 */
async function askAboutSends(queryClient: QueryClient, key: MessagesQueryKey): Promise<void> {
  const newest = queryClient.getQueryData<MessagesData>(key)?.pages[0]?.db ?? [];
  const sends = newest.filter(m => beingSent(m) || m.awaitsFile);
  if (sends.length === 0) return;
  // The rows from the first of them on, and a few that no event told of. More than a page is never answered.
  const limit = Math.min(newest.length - newest.indexOf(sends[0]) + 10, MESSAGE_PAGE_SIZE);
  const read = (inlineMedia: boolean) => sessionApi.getChatMessages(key[1], key[2], limit, 0, inlineMedia);
  const inThread = () => queryClient.getQueryData<MessagesData>(key)?.pages.flatMap(page => page.db) ?? [];
  let { messages } = await read(false);
  // The answer says nothing of one under more messages than it holds.
  const reached = (send: ChatMessageView) =>
    messages.length < limit || Date.parse(messages[limit - 1].createdAt) < Date.parse(send.createdAt);
  // WhatsApp's own copy was stored first and took the row's place.
  const replaced = (send: ChatMessageView) => !messages.some(m => m.id === send.id) && reached(send);
  // The event of that copy can have named the chat by its other id, or come without the file, so what the thread lacks
  // comes from the answer. What it has may be newer than that, and a row without a WhatsApp id may be one it shows under
  // an id of its own.
  const lacking = (thread: ChatMessageView[]) =>
    messages.flatMap((m): ChatMessageView[] => {
      if (!m.waMessageId) return [];
      const known = thread.find(byMessageId(m.waMessageId));
      if (!known) return [m];
      const media = m.metadata?.media;
      if (!media || known.metadata?.media?.data) return [];
      // The path as well: a file that only the archive holds is drawn from there.
      return [{ ...known, mediaPath: m.mediaPath, metadata: { ...known.metadata, media } }];
    });
  // The row that goes can hold the picture it was sent with, so a file the thread lacks is not left out. Where that read
  // is refused, the message is shown as sent all the same, with the button that loads its file, and the next turn asks
  // for it again, unless its two minutes are over.
  let refused = false;
  const noFile = (m: ChatMessageView) => Boolean(m.metadata?.media?.omitted);
  if (sends.some(send => send.awaitsFile || replaced(send)) && lacking(inThread()).some(noFile)) {
    ({ messages } = await read(true).catch(() => {
      refused = true;
      return { messages };
    }));
  }
  const again = (m: ChatMessageView) =>
    refused && noFile(m) && Date.now() + ASK_AGAIN_MS - Date.parse(m.createdAt) < SEND_UNDER_WAY_MS;
  for (const send of sends) {
    // One that left the thread while an answer was out went with the others when the chat was cleared.
    const thread = inThread();
    if (!thread.some(m => m.id === send.id)) continue;
    const stored = messages.find(m => m.id === send.id);
    if (send.awaitsFile || replaced(send)) {
      const { id, awaitsFile } = send;
      updateCachedMessages(queryClient, key, list =>
        awaitsFile ? updateMessageById(list, id, { awaitsFile: false }) : removeMessageById(list, id),
      );
      for (const message of reached(send) ? lacking(thread).reverse() : []) {
        upsertCachedMessage(queryClient, key, { ...message, awaitsFile: again(message) });
      }
    } else if (stored && !beingSent(stored)) {
      // Merged into the row it was read with, which holds the media this answer leaves out. What the thread learned of it
      // since, from an event or a refresh, is newer than the answer and is merged over that.
      const since = stored.waMessageId ? thread.filter(byMessageId(stored.waMessageId)) : [];
      const [settled] = [stored, ...since].reduce(mergeOrAppend, [{ ...send, waMessageId: stored.waMessageId }]);
      upsertCachedMessage(queryClient, key, { ...settled, id: send.id }, { dropId: send.id });
    }
  }
}

export function hasCachedSessionMessage(
  queryClient: QueryClient,
  sessionId: string,
  matches: (message: ChatMessageView) => boolean,
): boolean {
  for (const [, data] of queryClient.getQueriesData<MessagesData>({ queryKey: ['messages', sessionId] })) {
    if (data?.pages.some(page => page.db.some(matches) || page.history.some(matches))) {
      return true;
    }
  }
  return false;
}

/**
 * The cached chats under one session that hold the message one of `messageIds` names (see byMessageIdIn), as
 * [key, flat thread] pairs.
 *
 * It is looked for in the raw pages first so only a thread that actually holds the message pays
 * for the merge — a realtime event concerns one chat, and flattening every open one per event would
 * sort and cap them all to throw the result away.
 */
export function cachedSessionThreads(
  queryClient: QueryClient,
  sessionId: string,
  messageIds: string[],
): Array<[MessagesQueryKey, ChatMessageView[]]> {
  const threads: Array<[MessagesQueryKey, ChatMessageView[]]> = [];
  for (const [key, data] of queryClient.getQueriesData<MessagesData>({ queryKey: ['messages', sessionId] })) {
    if (data === undefined) continue;
    const holds = messageIds.some(id => {
      const matches = byMessageIdIn((key as MessagesQueryKey)[2], id);
      return data.pages.some(page => page.db.some(matches) || page.history.some(matches));
    });
    if (holds) threads.push([key as MessagesQueryKey, flattenMessagePages(data)]);
  }
  return threads;
}

/**
 * Mutation helpers that write directly to the React Query cache. Use these
 * from the WebSocket subscriber, the optimistic-send flow, and ACK handlers
 * instead of calling setMessages locally.
 */
export function useChatMessagesActions() {
  const qc = useQueryClient();

  return useMemo(
    () => ({
      appendMessage(sessionId: string, chatId: string, msg: ChatMessageView) {
        upsertCachedMessage(qc, messagesQueryKey(sessionId, chatId), msg);
      },
      updateMessage(sessionId: string, chatId: string, id: string, patch: Partial<ChatMessageView>) {
        updateCachedMessages(qc, messagesQueryKey(sessionId, chatId), list => updateMessageById(list, id, patch));
      },
      removeMessage(sessionId: string, chatId: string, id: string) {
        updateCachedMessages(qc, messagesQueryKey(sessionId, chatId), list => removeMessageById(list, id));
      },
    }),
    [qc],
  );
}
