import { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect, useReducer } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { sessionApi, type Session, type Chat } from '../services/api';
import { promoteChatWithSnippet } from '../utils/chatList';
import { contactKey } from '../utils/chatFilters';
import { createReloadCoalescer, type ReloadCoalescer } from '../utils/reloadCoalescer';
import { resolvedPhoneQuery, isResolvedPhoneHeld } from './useResolvedPhone';
import { keepsSameKey } from '../utils/authLifecycle';

export const readKey = (sessionId: string, chatId: string) => `${sessionId}\u0000${chatId}`;

// How many privacy-id chats a typed number is looked for among, how many are asked about at once, and the least
// time between two such groups. The engine answers one id per request, so searching the whole list would cost a
// request for every chat in it. Only the newest chats are searched: an older conversation opens as a new chat, as
// it does for a number the list has no row for. Raise the cap, or have the gateway name the privacy id of a phone,
// if that proves too few. The gateway lets one client ask this route ten times a second, and a request it refuses
// reads as no phone, so a group of five follows the one before it by a second: half the rate it allows.
const LID_CHATS_SEARCHED = 30;
const LID_LOOKUPS_AT_ONCE = 5;
const LID_LOOKUP_GAP_MS = 1000;

// Longest one background chat-list walk may take before it is abandoned. A walk is a dozen small requests, and
// the gateway answers a stalled engine at 180 s, so this is far above a healthy walk and below that.
export const BACKGROUND_RELOAD_DEADLINE_MS = 120_000;

// How long after a walk of a session's chat list failed, or answered without the chat a message asked for, no such
// message walks it again.
const WALK_RETRY_MS = 60_000;

export interface AlertWalkState {
  held: Chat[] | undefined;
  patches: Array<[chatId: string, patch: Partial<Chat>]>;
}

interface UseChatsSessionListParams {
  activeChat: Chat | null;
  setActiveChat: Dispatch<SetStateAction<Chat | null>>;
  canReadContacts: boolean;
}

export function useChatsSessionList({ activeChat, setActiveChat, canReadContacts }: UseChatsSessionListParams) {
  const queryClient = useQueryClient();

  // Sessions list & active session
  // Every listed session, ready or not: the switcher shows the others with their state.
  const [listedSessions, setListedSessions] = useState<Session[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  // The list as last applied, for a status frame to look a session up in. readSessions sets it with the list, not
  // after the render: a status in the same turn as the list's answer must already find its session there.
  const listedSessionsRef = useRef(listedSessions);
  useEffect(() => {
    listedSessionsRef.current = listedSessions;
  });
  // The sessions that can be opened, and the open one while it is down, so the switcher still shows it. Derived
  // rather than kept beside the list: a copy filtered through the selection's ref dropped a session selected in the
  // same turn as a list read answered, before the ref caught up.
  const sessions = useMemo(
    () => listedSessions.filter(s => s.status === 'ready' || s.id === selectedSessionId),
    [listedSessions, selectedSessionId],
  );
  const listedSessionIds = listedSessions.map(session => session.id).join(',');
  const selectedSessionPhone = sessions.find(s => s.id === selectedSessionId)?.phone ?? null;
  // The session on screen, for requests that answer later to check they still belong to it (synced below, with the
  // socket's refs).
  const selectedSessionRef = useRef(selectedSessionId);
  const [loadingSessions, setLoadingSessions] = useState<boolean>(true);

  // Chats list
  const [chats, setChats] = useState<Chat[]>([]);
  // The session whose list `chats` holds, as listedSessionRef below says it, for rendering.
  const [listedSession, setListedSession] = useState<string>('');
  const [loadingChats, setLoadingChats] = useState<boolean>(false);
  // Why the list on screen is not the session's: its last foreground read failed. A list that could not be read
  // is told apart from one that is empty, which the sidebar alone would render the same way.
  const [chatsFailure, setChatsFailure] = useState<string | null>(null);

  // 1. Fetch available connected sessions on mount. A failed read is not "no connected sessions": the gateway may
  // simply be restarting, so the page says it could not read them and offers the read again.
  const [sessionsFailure, setSessionsFailure] = useState<string | null>(null);
  // Every read of the session list goes through here and is numbered: an answer is applied only if no read sent
  // after it has been, since the read at load can answer after a relist a status frame started and would put back
  // the states from before it. An answer that is dropped, or fails, after a newer one was applied resolves to that
  // newer list. A selected session the list no longer holds was deleted, so it counts as none selected: the first
  // ready session is opened, or none, and the session effect clears what belonged to it.
  const sessionReadsRef = useRef({ sent: 0, applied: 0, list: [] as Session[] });
  const readSessions = useCallback(async (): Promise<Session[]> => {
    const reads = sessionReadsRef.current;
    const request = ++reads.sent;
    let list: Session[];
    try {
      list = await sessionApi.list();
    } catch (err) {
      if (request < reads.applied) return reads.list;
      throw err;
    }
    if (request < reads.applied) return reads.list;
    reads.applied = request;
    reads.list = list;
    listedSessionsRef.current = list;
    setSessionsFailure(null);
    setListedSessions(list);
    const firstReady = list.find(s => s.status === 'ready')?.id ?? '';
    setSelectedSessionId(selected => (list.some(s => s.id === selected) ? selected : firstReady));
    return list;
  }, []);
  const loadSessions = useCallback(async () => {
    try {
      setLoadingSessions(true);
      setSessionsFailure(null);
      await readSessions();
    } catch (err) {
      setSessionsFailure(err instanceof Error ? err.message : '');
    } finally {
      setLoadingSessions(false);
    }
  }, [readSessions]);
  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  // A session created after the list was read reports a status the list has no row for. The list is read again,
  // which brings its name and number along; a status that arrives while that read is out asks for one more after it,
  // since the read may have been answered before the change.
  const relistRef = useRef({ running: false, again: false });
  const relistSessions = useCallback(async () => {
    const relist = relistRef.current;
    if (relist.running) {
      relist.again = true;
      return;
    }
    relist.running = true;
    try {
      do {
        relist.again = false;
        await readSessions();
      } while (relist.again);
    } catch {
      // The next status event, the page being shown again, or a search hit in that session, reads the list again.
    } finally {
      relist.running = false;
    }
  }, [readSessions]);
  // A deleted session sends no frame of its own: a running one reports disconnected while its row still exists, and
  // one that was not running reports nothing. Coming back to the page reads the list again, so a session deleted
  // from another tab or by another client is not kept open.
  useEffect(() => {
    const relistWhenShown = () => {
      if (document.visibilityState !== 'hidden') void relistSessions();
    };
    document.addEventListener('visibilitychange', relistWhenShown);
    return () => document.removeEventListener('visibilitychange', relistWhenShown);
  }, [relistSessions]);

  // 2. Fetch chats when active session changes. A session switch does not cancel the list still
  // loading for the session left behind, so an answer for any session but the latest call's is
  // dropped, or it would put that account's chats under the selected session. Within one session an
  // answer is dropped only once a newer one has landed: dropping every answer a newer call overtook
  // left a burst of realtime refetches with no list at all, each miss firing the next refetch.
  // A realtime refetch runs in the background, keeping the current list on screen.
  const chatsLoadsRef = useRef(new Set<AbortController>());
  // When the list each session holds was asked for (the list on screen, or one kept for alerts), by the browser clock.
  const listLoadedAtRef = useRef(new Map<string, number>());
  // A message in a chat its session's list lacks asks for the list to be walked again, which spends the gateway's rate
  // limit the sidebar's own loads share. So for the list on screen and the lists kept for alerts alike, a chat still
  // missing from a walk asked for after it starts no walk for WALK_RETRY_MS, and while the page holds a list for the
  // session no message starts one for as long after a walk failed. Such a message is judged by the list in hand; with
  // none, only a walk can tell a muted chat.
  const walkAsksRef = useRef({ count: 0, bySession: new Map<string, Map<string, number>>() });
  const walkFloorRef = useRef(new Map<string, { at: number; lacked: Set<string> }>());
  // A failed walk: when it ended, and the count of asks when it began.
  const walkFailedRef = useRef(new Map<string, { at: number; asks: number }>());
  // The chats a chat.update named that the session's list lacked, each with the count of asks then. A walk begun before
  // one may not have read that change unless its rows hold the chat, and the pause after a failed walk does not hold
  // back the walk such a change asks for.
  const listForcedRef = useRef(new Map<string, Map<string, number>>());
  // A chat list per session for the alerts of a session not on screen (mute, archive, title): the list on screen is
  // handed over as it changes, unless it failed to load, and the others are loaded by the alerts themselves.
  const chatsBySessionRef = useRef(new Map<string, Chat[]>());
  // The sessions alerting while another is on screen, each joined to its alert rooms.
  const alertRoomsRef = useRef(new Set<string>());
  // The walk out for each off-screen alert session: the list it found kept when it began, and the changes made to the
  // session's chats since (applyChatPatch), which its rows predate.
  const alertWalksRef = useRef(new Map<string, AlertWalkState>());

  /** Whether a message in `chatId` may walk its session's list now; if so, it is noted as asked for. */
  const mayWalkFor = useCallback((sessionId: string, chatId: string): boolean => {
    const now = Date.now();
    const failed = walkFailedRef.current.get(sessionId);
    const forced = Math.max(0, ...(listForcedRef.current.get(sessionId)?.values() ?? []));
    const paused = !!failed && now - failed.at < WALK_RETRY_MS && forced <= failed.asks;
    if (paused && chatsBySessionRef.current.has(sessionId)) return false;
    const floor = walkFloorRef.current.get(sessionId);
    if (
      floor?.at === listLoadedAtRef.current.get(sessionId) &&
      now - (floor?.at ?? 0) < WALK_RETRY_MS &&
      floor?.lacked.has(chatId)
    ) {
      return false;
    }
    const asks = walkAsksRef.current;
    const asked = asks.bySession.get(sessionId) ?? new Map<string, number>();
    if (!asked.has(chatId)) asked.set(chatId, ++asks.count);
    asks.bySession.set(sessionId, asked);
    return true;
  }, []);

  /**
   * How a walk of a session's list ended: the rows it kept, or null when it failed. `asksBefore` is the count of asks
   * when it began: the chats asked for by then that its rows lack, and those lacked before that still are, start no
   * walk while this list is fresh.
   */
  const noteWalk = useCallback((sessionId: string, askedAt: number, asksBefore: number, rows: Chat[] | null) => {
    if (!rows) {
      walkFailedRef.current.set(sessionId, { at: Date.now(), asks: asksBefore });
      return;
    }
    walkFailedRef.current.delete(sessionId);
    const listed = new Set(rows.map(c => c.id));
    const forced = [...(listForcedRef.current.get(sessionId) ?? [])];
    if (!forced.some(([chatId, ask]) => ask > asksBefore && !listed.has(chatId))) {
      listLoadedAtRef.current.set(sessionId, askedAt);
    }
    const lacked = new Set([...(walkFloorRef.current.get(sessionId)?.lacked ?? [])].filter(id => !listed.has(id)));
    const asked = walkAsksRef.current.bySession.get(sessionId) ?? new Map<string, number>();
    for (const [chatId, ask] of asked) {
      if (ask > asksBefore) continue;
      if (!listed.has(chatId)) lacked.add(chatId);
      asked.delete(chatId);
    }
    walkFloorRef.current.set(sessionId, { at: askedAt, lacked });
  }, []);

  const chatsRequestRef = useRef(0);
  const chatsAppliedRef = useRef(0);
  const chatsSessionRef = useRef('');
  // The session whose list `chats` holds, which a switch leaves on screen until the new list lands.
  const listedSessionRef = useRef('');
  // The newest request number out when a live frame last moved each chat's row. A send stamps its row
  // with the browser clock, so only this, not a newer timestamp, shows a row changed after a refetch left.
  const liveRowsRef = useRef(new Map<string, number>());
  // The same stamp for the page's own changes to a row (a pin, an archive, a mute, a mark as unread, a rename),
  // with what each changed: a refetch asked for before the change answers with the flags from before it, and
  // keeps these over them. One that was asked for after the change already carries it, so it drops the entry.
  // The changes made while one request was the newest share an entry, so one list asked for before an earlier change
  // and answering after a later one still keeps both.
  const patchedRowsRef = useRef(new Map<string, { request: number; patch: Partial<Chat> }[]>());
  const rememberPatch = useCallback((chatId: string, patch: Partial<Chat>) => {
    const request = chatsRequestRef.current;
    const held = patchedRowsRef.current.get(chatId) ?? [];
    const last = held[held.length - 1];
    // A request asked for since an earlier change already carries it: keeping that change over its answer would undo
    // what the answer says now (a read held over a count that grew after it), so it stays an entry of its own.
    patchedRowsRef.current.set(
      chatId,
      last?.request === request
        ? [...held.slice(0, -1), { request, patch: { ...last.patch, ...patch } }]
        : [...held, { request, patch }],
    );
  }, []);

  // A change to a chat's row, in the list the page holds for its session: the one on screen, or one kept for alerts.
  const applyChatPatch = useCallback(
    (sessionId: string, chatId: string, patch: Partial<Chat>) => {
      // The kept list is the one a message of the session is judged by while its rows are not on screen, which a session
      // just picked has none of until its own list lands.
      const lists = chatsBySessionRef.current;
      const list = lists.get(sessionId);
      const patched = list?.map(c => (c.id === chatId ? { ...c, ...patch } : c));
      if (patched) lists.set(sessionId, patched);
      // A walk of the session's list still out read the chat before this change, so the change goes over its rows.
      const walk = alertWalksRef.current.get(sessionId);
      if (walk) {
        walk.patches.push([chatId, patch]);
        if (walk.held === list) walk.held = patched;
      }
      if (sessionId !== selectedSessionRef.current) return;
      rememberPatch(chatId, patch);
      // The rows left on screen by a switch are another account's: a row of the same id there is that account's chat.
      if (listedSessionRef.current !== sessionId) return;
      setChats(prev => prev.map(c => (c.id === chatId ? { ...c, ...patch } : c)));
      setActiveChat(prev => (prev?.id === chatId ? { ...prev, ...patch } : prev));
    },
    [rememberPatch, setActiveChat],
  );

  // A chat the page deleted, with the newest request number out then. A list asked for at or before that still
  // holds the chat and would bring it back; one asked for after it is as good as the engine's own answer.
  const deletedRowsRef = useRef(new Map<string, number>());

  // A chat this page has read shows nothing unread, and a reload asked for before the read keeps it so. That also
  // replaces a Mark as unread still remembered for the chat, which the read has undone. Until a switch's list lands, the
  // list on screen is the previous account's, and a row of it must not be remembered for this one.
  const markRowRead = useCallback(
    (chatId: string) => {
      if (listedSessionRef.current !== selectedSessionId) return;
      rememberPatch(chatId, { unreadCount: 0 });
      setChats(prev => prev.map(c => (c.id === chatId ? { ...c, unreadCount: 0 } : c)));
    },
    [rememberPatch, selectedSessionId],
  );

  // The row of a chat that was cleared on opening, back with the count it had: its thread never showed, so it was not read.
  const markRowUnread = useCallback(
    (chatId: string, unreadCount: number) => {
      if (listedSessionRef.current !== selectedSessionId) return;
      rememberPatch(chatId, { unreadCount });
      setChats(prev => prev.map(c => (c.id === chatId ? { ...c, unreadCount } : c)));
    },
    [rememberPatch, selectedSessionId],
  );

  const loadChats = useCallback(
    async (
      sessionId: string,
      { background = false, signal }: { background?: boolean; signal?: AbortSignal } = {},
    ): Promise<boolean> => {
      if (!sessionId) return false;
      const controller = new AbortController();
      // The caller's own deadline ends this load the way a session switch does.
      const abortWithCaller = () => controller.abort();
      if (signal?.aborted) abortWithCaller();
      else signal?.addEventListener('abort', abortWithCaller, { once: true });
      chatsLoadsRef.current.add(controller);
      const request = ++chatsRequestRef.current;
      const askedAt = Date.now();
      const asksBefore = walkAsksRef.current.count;
      chatsSessionRef.current = sessionId;
      const stale = () =>
        controller.signal.aborted || sessionId !== chatsSessionRef.current || request < chatsAppliedRef.current;
      // A stale answer for the session still selected was overtaken by a newer list that has applied,
      // so this session's list on screen is as fresh as this call's would have been.
      const overtaken = () => !controller.signal.aborted && sessionId === chatsSessionRef.current;
      try {
        if (!background) {
          setLoadingChats(true);
          setChatsFailure(null);
        }
        const data = await sessionApi.getChats(sessionId, controller.signal);
        if (stale()) return overtaken();
        chatsAppliedRef.current = request;
        noteWalk(sessionId, askedAt, asksBefore, data);
        setChatsFailure(null);
        // A live frame can move a row past the snapshot a background refetch was built from while it is
        // out. That row is kept, or its preview and unread badge would roll back until the next message.
        const moved = (id: string) => (liveRowsRef.current.get(id) ?? 0) >= request;
        // The page's own changes this snapshot predates. Read before the updater, which React may run later.
        const patches = new Map<string, Partial<Chat>>();
        for (const [id, entries] of patchedRowsRef.current) {
          const unanswered = entries.filter(entry => entry.request >= request);
          if (unanswered.length) {
            patchedRowsRef.current.set(id, unanswered);
            patches.set(id, Object.assign({}, ...unanswered.map(entry => entry.patch)) as Partial<Chat>);
          } else patchedRowsRef.current.delete(id);
        }
        const gone = new Set<string>();
        for (const [id, deletedAt] of deletedRowsRef.current) {
          if (deletedAt >= request) gone.add(id);
          else deletedRowsRef.current.delete(id);
        }
        const listed = data.filter(c => !gone.has(c.id));
        const merge = background && listedSessionRef.current === sessionId;
        listedSessionRef.current = sessionId;
        setListedSession(sessionId);
        setChats(prev => {
          const live = new Map(merge ? prev.map(c => [c.id, c] as const) : []);
          const fetchedIds = new Set(listed.map(c => c.id));
          const rows = [...listed, ...prev.filter(c => merge && moved(c.id) && !fetchedIds.has(c.id))];
          return rows
            .map(c => {
              const row = live.get(c.id);
              // A row a live frame moved already carries the page's changes and what the frame added.
              if (row && moved(c.id) && (row.timestamp || 0) > (c.timestamp || 0)) return row;
              const patch = patches.get(c.id);
              return patch ? { ...c, ...patch } : c;
            })
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        });
        return true;
      } catch (err) {
        if (stale()) return overtaken();
        noteWalk(sessionId, askedAt, asksBefore, null);
        // A background refetch only refreshes summaries: keep the list it would have replaced.
        if (background) return false;
        setChatsFailure(err instanceof Error ? err.message : '');
        listedSessionRef.current = sessionId;
        setListedSession(sessionId);
        setChats([]);
        return false;
      } finally {
        signal?.removeEventListener('abort', abortWithCaller);
        chatsLoadsRef.current.delete(controller);
        // Only the call that raised the spinner clears it: a background refetch settling first would
        // otherwise uncover the previous session's list while the switch's own load is still out.
        if (!background && !controller.signal.aborted && sessionId === chatsSessionRef.current) setLoadingChats(false);
      }
    },
    [noteWalk],
  );

  // A reload walks every page of the list, and each live event the sidebar cannot apply locally asks for
  // one, so a burst of them must not start a walk apiece: per session one runs at a time and whatever
  // arrives meanwhile shares a single trailing reload (utils/reloadCoalescer). Foreground loads stay out of
  // it. The session effect below drops the trailing reload on a switch or unmount: started after one, it
  // would point chatsSessionRef back at the session left and strand the new session's own list. A walk
  // that never answers is abandoned at BACKGROUND_RELOAD_DEADLINE_MS, or every later trigger, the reconnect
  // refresh included, would wait behind it.
  const backgroundReloadsRef = useRef(new Map<string, ReloadCoalescer>());
  const reloadChatsInBackground = useCallback(
    (sessionId: string): Promise<boolean> => {
      const reloads = backgroundReloadsRef.current;
      let reload = reloads.get(sessionId);
      if (!reload) {
        reload = createReloadCoalescer(signal => loadChats(sessionId, { background: true, signal }), {
          deadlineMs: BACKGROUND_RELOAD_DEADLINE_MS,
        });
        reloads.set(sessionId, reload);
      }
      return reload.run();
    },
    [loadChats],
  );

  // A send resolves after the await, possibly once another session's list is on screen. That list can
  // hold a chat with the same id (a group or contact both accounts share), so the promote only applies
  // to the session the send started in.
  const promoteSentChat = useCallback((sessionId: string, chatId: string, snippet: string, sentAt: number) => {
    if (sessionId !== chatsSessionRef.current) return;
    setChats(prev => promoteChatWithSnippet(prev, chatId, snippet, sentAt));
  }, []);

  useEffect(() => {
    const loads = chatsLoadsRef.current;
    const reloads = backgroundReloadsRef.current;
    // A session deleted while it was open leaves none selected when no other is ready: what belonged to it is
    // cleared all the same, with no list to load in its place.
    if (selectedSessionId) void loadChats(selectedSessionId);
    return () => {
      for (const controller of loads) controller.abort();
      loads.clear();
      for (const reload of reloads.values()) reload.cancel();
    };
  }, [selectedSessionId, loadChats]);

  // Synced in a layout effect: a socket frame handled after the list commits but before passive
  // effects flush would otherwise see the previous list, miss the chat and refetch the whole list.
  const chatsRef = useRef(chats);
  // The session whose rows chatsRef holds: listedSessionRef moves as soon as a list answers, a render before the rows do.
  const chatsOwnerRef = useRef('');
  const handedOverRef = useRef<Chat[] | null>(null);
  // Alerts that wait for the list on screen to be reloaded go on once that list has committed.
  const commitWaitersRef = useRef<Array<() => void>>([]);
  // A render asked for by such an alert: a reload that failed, or that a newer list overtook, commits nothing itself.
  const [, requestCommit] = useReducer((renders: number) => renders + 1, 0);
  const activeChatIdRef = useRef<string | undefined>(undefined);
  const canReadContactsRef = useRef(canReadContacts);
  useLayoutEffect(() => {
    chatsRef.current = chats;
    chatsOwnerRef.current = listedSession;
    activeChatIdRef.current = activeChat?.id;
    selectedSessionRef.current = selectedSessionId;
    canReadContactsRef.current = canReadContacts;
    // Rows a switch leaves on screen until the next list lands are another session's by then, so the list is handed
    // over only while it is the selected session's own, and only when it changed: a render must not undo a change made
    // since to the list kept for a session left. Besides it, only the sessions alerting off screen keep a list.
    if (chats !== handedOverRef.current && listedSession === selectedSessionId) {
      handedOverRef.current = chats;
      const lists = chatsBySessionRef.current;
      for (const id of lists.keys()) if (id !== listedSession && !alertRoomsRef.current.has(id)) lists.delete(id);
      if (listedSession && chatsFailure === null) lists.set(listedSession, chats);
      else if (listedSession) lists.delete(listedSession);
    }
    for (const done of commitWaitersRef.current.splice(0)) done();
  });
  // A request that settles after the page is left no longer finds the chat open, so its follow-ups
  // (the reconnect mark-as-read) do nothing.
  useEffect(
    () => () => {
      activeChatIdRef.current = undefined;
    },
    [],
  );

  // The number check answers a phone id, while a contact that moved to privacy-id addressing keeps its conversation
  // under its @lid. Finds the id the list holds that conversation under: the same phone spelled another way, else
  // the @lid chat the engine resolves to that phone. The engine's answers share the room header's cache. The search
  // ends, with no further request, once the key or the session changes or the caller no longer wants the answer.
  const findListedChat = useCallback(
    async (phoneId: string, isWanted: () => boolean = () => true): Promise<string | null> => {
      const sessionId = selectedSessionRef.current;
      const sameKey = keepsSameKey();
      const isCurrent = () =>
        sameKey() &&
        selectedSessionRef.current === sessionId &&
        listedSessionRef.current === sessionId &&
        chatsOwnerRef.current === sessionId &&
        isWanted();
      if (!isCurrent()) return null;
      const spelled = chatsRef.current.find(c => contactKey(c.id) === contactKey(phoneId));
      if (spelled) return spelled.id;
      // The phone behind a privacy id is a contacts:read lookup, which a key blocked from it would be refused.
      const canLookupLid = () => isCurrent() && canReadContactsRef.current;
      if (!canLookupLid()) return null;
      const phone = phoneId.split('@')[0].replace(/\D/g, '');
      const privacyChats = chatsRef.current
        .filter(c => c.kind === 'individual' && c.id.endsWith('@lid'))
        .slice(0, LID_CHATS_SEARCHED);
      let lastAskedAt = 0;
      for (let i = 0; i < privacyChats.length; i += LID_LOOKUPS_AT_ONCE) {
        if (!canLookupLid()) return null;
        const batch = privacyChats.slice(i, i + LID_LOOKUPS_AT_ONCE);
        // A group the page already holds answers for goes ahead at once; only one that reaches the gateway waits.
        if (batch.some(c => !isResolvedPhoneHeld(queryClient, sessionId, c.id))) {
          const wait = lastAskedAt + LID_LOOKUP_GAP_MS - Date.now();
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          if (!canLookupLid()) return null;
          lastAskedAt = Date.now();
        }
        const phones = await Promise.all(
          batch.map(c => queryClient.fetchQuery(resolvedPhoneQuery(sessionId, c.id)).catch(() => null)),
        );
        if (!canLookupLid()) return null;
        const hit = batch.find((_, j) => phones[j]?.replace(/\D/g, '') === phone);
        if (hit) return hit.id;
      }
      return null;
    },
    [queryClient],
  );

  return {
    listedSessions,
    setListedSessions,
    listedSessionsRef,
    selectedSessionId,
    setSelectedSessionId,
    selectedSessionRef,
    sessions,
    listedSessionIds,
    selectedSessionPhone,
    loadingSessions,
    sessionsFailure,
    readSessions,
    loadSessions,
    relistRef,
    relistSessions,
    chats,
    setChats,
    listedSession,
    loadingChats,
    chatsFailure,
    chatsRef,
    chatsOwnerRef,
    chatsBySessionRef,
    alertRoomsRef,
    alertWalksRef,
    activeChatIdRef,
    chatsRequestRef,
    listedSessionRef,
    liveRowsRef,
    deletedRowsRef,
    listLoadedAtRef,
    walkAsksRef,
    listForcedRef,
    commitWaitersRef,
    requestCommit,
    mayWalkFor,
    noteWalk,
    applyChatPatch,
    markRowRead,
    markRowUnread,
    loadChats,
    reloadChatsInBackground,
    promoteSentChat,
    findListedChat,
  };
}

export type ChatsSessionList = ReturnType<typeof useChatsSessionList>;
