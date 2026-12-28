import { useState, useEffect, useCallback, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import {
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
  Eye,
  Loader2,
  Play,
  Square,
  Search,
  Filter,
  Skull,
  Unlink,
  Globe,
  AlertCircle,
} from 'lucide-react';
import {
  sessionApi,
  type Session,
  type SessionConfig,
  type SessionProxy,
  type AccountRestriction,
} from '../services/api';
import { queryKeys } from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import {
  awaitsPairing,
  canForceKillSession,
  canUnlinkSession,
  classifyUnlinkError,
  isSessionStarted,
  replaceSession,
} from '../utils/sessionActions';
import { invalidateSessionQueries, reconcileSessionCache } from '../utils/sessionMutation';
import {
  canCreateSession,
  filterSessions,
  isValidPairingPhone,
  isValidProxyUrl,
  sessionNameIssues,
} from '../utils/sessionForm';
import { useToast, useToastActions } from '../hooks/useToast';
import { useRole } from '../hooks/useRole';
import { useSessionPairing } from '../hooks/useSessionPairing';
import type { TFunction } from 'i18next';
import { useSessionFeed } from '../hooks/useSessionFeed';
import { useSessionCreateForm } from '../hooks/useSessionCreateForm';
import { PageHeader } from '../components/PageHeader';
import { CustomSelect } from '../components/CustomSelect';
import { Modal } from '../components/Modal';
import './Sessions.css';
import { formatLastActive, formatSessionStatus } from '../utils/sessionDisplay';
import { normalizePhoneText } from '../utils/phone';
import { isUncertainSendOutcome } from '../utils/composerSend';
import { isComposingKey } from '../utils/composition';
import { isConnectionLost, wordReadError, wordRequestError } from '../utils/timeoutText';
import { onTabListKeyDown } from '../utils/tabKeys';

/**
 * The hover title for a restriction: the engine's own cause token, plus when enforcement ends if
 * WhatsApp said. The visible label stays the translated kind — `code` is a raw upstream token
 * (`TOS_BLOCK`, `BIZ_QUALITY`) that is searchable but not readable, so it belongs in the tooltip.
 */
function restrictionTitle(restriction: AccountRestriction, t: TFunction): string {
  const parts = [t(`sessions.restriction.${restriction.kind}`), restriction.code];
  if (restriction.expiresAt) {
    parts.push(t('sessions.restriction.until', { date: new Date(restriction.expiresAt).toLocaleString() }));
  }
  return parts.join(' · ');
}

/**
 * The restriction row of a session card. Shared by both card layouts: a restriction can arrive on a
 * session that is not linked yet (WhatsApp asking for a passkey while the card still shows its QR), and
 * the pairing placeholder is the layout that session has.
 */
function RestrictionRow({ restriction, t }: { restriction: AccountRestriction; t: TFunction }) {
  return (
    <div className="info-row session-restriction">
      <span className="info-label">{t('sessions.card.restriction')}</span>
      <span className="info-value restriction-text" title={restrictionTitle(restriction, t)}>
        {t(`sessions.restriction.${restriction.kind}`)}
      </span>
    </div>
  );
}

// The reason the gateway reports with a status (SessionErrorStore.attachTo): a failure, something the operator must
// do, and a launch that keeps failing while the session is tried again, which leaves it `initializing`.
const shownError = (session: Session) =>
  session.status === 'failed' || session.status === 'action_required' || session.status === 'initializing'
    ? session.lastError
    : undefined;

/** The reason row of a session card. Shared by both card layouts: a session never linked can fail to launch too. */
function ErrorRow({ session, t }: { session: Session; t: TFunction }) {
  const error = shownError(session);
  if (!error) return null;
  return (
    <div className="info-row session-error">
      <span className="info-label">{t('sessions.card.error')}</span>
      <span className="info-value error-text" title={error}>
        {error}
      </span>
    </div>
  );
}

// How long the list reads that pushes ask for are held so that the pushes around them share one read.
const PUSHED_READ_WINDOW_MS = 250;

// How often the list is read again while a card reads `initializing`.
const INITIALIZING_READ_MS = 30_000;

// The most digits a phone number has. A longer paste is kept whole and refused, never cut to a number nobody typed.
const PAIRING_PHONE_MAX_DIGITS = 15;
// What a number may be written with besides its digits: a plus, spaces (a no-break space included), hyphens, dots and
// parentheses. The plus comes first, but may follow an opening parenthesis, as in "(+62) 812-3456-7890".
const PHONE_FORMATTING = /^[\s(]*\+?[\d\s().-]*$/;
// A number written that way is read to its digits. Any other text (a letter, an extension, a sentence around the
// number) is kept as pasted and refused, since joining its digit groups would make a number nobody typed.
const readPairingPhone = (text: string) => {
  const normalized = normalizePhoneText(text);
  return PHONE_FORMATTING.test(normalized.trim()) ? normalized.replace(/\D/g, '') : normalized;
};
const pairingPhoneRefused = (text: string) => {
  const normalized = normalizePhoneText(text);
  return !PHONE_FORMATTING.test(normalized.trim()) || normalized.replace(/\D/g, '').length > PAIRING_PHONE_MAX_DIGITS;
};

export function Sessions() {
  const { t } = useTranslation();
  useDocumentTitle(t('sessions.title'));
  const toast = useToast();
  const { error: showErrorToast } = useToastActions();
  const { canWrite, isAdmin, scoped, deniedPermissions = [] } = useRole();
  // Creating a session and changing its proxy are refused for any session-scoped key, whatever its role.
  const canCreate = canWrite && !scoped;
  const canEditProxy = isAdmin && !scoped && !deniedPermissions.includes('sessions:proxy');
  // The QR and the pairing code are operator reads of sessions:pair, so a key without them is offered neither.
  const canPair = canWrite && !deniedPermissions.includes('sessions:pair');
  const queryClient = useQueryClient();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  // The full-page spinner belongs to the FIRST load only (see fetchSessions).
  const initialLoadDone = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // Whether the last list read failed. `error` also carries a refused create, which says nothing about the list.
  const [listFailed, setListFailed] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  // Only the id: the detail modal renders the row as it is in `sessions` now, so a status push or a
  // list read shows there too, and a row that is gone closes it.
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectedSession = selectedSessionId ? (sessions.find(s => s.id === selectedSessionId) ?? null) : null;
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [killConfirmId, setKillConfirmId] = useState<string | null>(null);
  const [unlinkConfirmId, setUnlinkConfirmId] = useState<string | null>(null);
  const [relinkConfirmId, setRelinkConfirmId] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [killingId, setKillingId] = useState<string | null>(null);
  const [relinkingId, setRelinkingId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const deletingRef = useRef(false);
  const killingRef = useRef(false);
  const unlinkingRef = useRef(false);
  const relinkingRef = useRef(false);
  // Sessions whose Start or Reconnect click is still being handled. A start can wait seconds before its
  // engine exists, and a second click in that window is refused as "already starting" while the first
  // one proceeds.
  const [startingIds, setStartingIds] = useState<ReadonlySet<string>>(new Set());
  const startingIdsRef = useRef(new Set<string>());
  // Sessions whose Stop click is still in flight; per-session so stopping one does not lock others.
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(new Set());
  const stoppingIdsRef = useRef(new Set<string>());
  // Session config is not on the list payload — the API never returns the config column, so it is
  // fetched per session when the detail modal opens rather than N times to render the list.
  const [sessionConfig, setSessionConfig] = useState<SessionConfig | null>(null);
  // Ids of sessions with an auto-reject save in flight. Per session, because Close stays enabled while
  // one saves: the modal reopened for that session must stay locked, and another session's must not.
  const [savingConfigIds, setSavingConfigIds] = useState<ReadonlySet<string>>(new Set());
  const [proxySession, setProxySession] = useState<Session | null>(null);
  const [proxyInfo, setProxyInfo] = useState<SessionProxy | null>(null);
  const [proxyLoading, setProxyLoading] = useState(false);
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [proxyUrl, setProxyUrl] = useState('');
  const [proxyUrlError, setProxyUrlError] = useState<string | null>(null);
  // A failed read must not look like "no proxy configured": saving from that state would clear a
  // proxy, and the credentials with it, that the operator never got to see.
  const [proxyLoadFailed, setProxyLoadFailed] = useState(false);

  // Set while the last list read failed. Cleared as a read starts, so a connect that already triggered
  // a reload (onReconnect) is not followed by a second read from the recovery effect below.
  const listReadFailed = useRef(false);
  // The wait, in ms, the last failed read was told to observe (Retry-After on a throttled read).
  const listRetryAfterMs = useRef(0);
  // Spends the one retry the recovery effect below is allowed per connect. Given back by a read that
  // actually succeeded, so a later independent failure on the same connection is retried too.
  const retriedThisConnect = useRef(false);
  // List reads overlap (every status push that needs server fields starts one) and can answer out of
  // order, and a read is a snapshot from before any row the page wrote while it was in flight. So a
  // read is applied only if no newer read has been applied and no row was written since it started;
  // `rowWrites` counts those writes. A read that loses to a write is sent again, unless a newer read
  // is already on its way, so what it would have brought (a restriction, the rows after a socket gap)
  // still arrives. A read dropped for a newer applied one returns the rows the page holds; one dropped
  // while a newer read is in flight answers with that read (`latestList`), so a caller deciding on
  // server fields (the disconnect handler's engine check) never decides on rows a push wrote.
  const listRequest = useRef(0);
  const listApplied = useRef(0);
  const rowWrites = useRef(0);
  const latestList = useRef<Promise<Session[]>>(Promise.resolve([]));
  // The read the pushes of the current window share (see readForPush), until it is sent.
  const pushedRead = useRef<{ rows: Promise<Session[]>; timer: ReturnType<typeof setTimeout> } | null>(null);

  // Mirror the latest sessions in a ref so the WS handler can compare against the current status without
  // depending on `sessions` (which would churn the callback identity and re-subscribe the socket). Every
  // writer moves the ref in the same tick as its setState (a list read directly, row writes through
  // `updateSessions`), so a push handled before React re-renders sees what the last write produced. No
  // effect copies `sessions` back in: one flushing after such a push would move the ref to an older list.
  const sessionsRef = useRef<Session[]>([]);
  // A row write: applied to the ref now, and to state as a functional update, so it builds on every
  // write queued before it instead of replacing the list with an older copy.
  const updateSessions = useCallback((update: (list: Session[]) => Session[]) => {
    sessionsRef.current = update(sessionsRef.current);
    setSessions(update);
  }, []);

  const readSessions = useCallback(async (): Promise<Session[]> => {
    listReadFailed.current = false;
    let request = 0;
    try {
      // Background refetches — a websocket push, a mutation reloading the list — would otherwise
      // replace the whole page with a spinner for the length of a round-trip, so a restriction
      // arriving on a live page reads as a full reload.
      if (!initialLoadDone.current) setLoading(true);
      let data: Session[];
      for (;;) {
        request = ++listRequest.current;
        const writes = rowWrites.current;
        data = await sessionApi.list();
        if (request < listApplied.current) return sessionsRef.current;
        if (rowWrites.current === writes) break;
        // Only the most recently started read can hold the newest request, so this is never itself.
        if (request !== listRequest.current) return latestList.current;
        // A read pushes have queued since is sent after that write, so it brings what this one would have.
        if (pushedRead.current) return pushedRead.current.rows;
      }
      listApplied.current = request;
      sessionsRef.current = data;
      setSessions(data);
      // The list is current again, so an error left by an earlier failed read (or a create, whose toast
      // already reported it) no longer describes the page, and the recovery retry is available again.
      setError(null);
      setListFailed(false);
      retriedThisConnect.current = false;
      // Keep the shared React Query cache (read by the Dashboard via useSessionsQuery /
      // useSessionStatsQuery) in sync after this page's mutations reload local state — otherwise the
      // Dashboard shows stale session counts/status. This runs on every reload (mount / WS-failed /
      // mutation), which is harmless: the Sessions page holds no active observer on a ['sessions', …]
      // query, so invalidation only marks the shared cache stale (no refetch here, no loop) and the
      // Dashboard/other views refetch lazily on next mount. Prefix-matches every session-scoped key
      // (sessions, sessionStats, per-session groups/chats/templates).
      void invalidateSessionQueries(queryClient, queryKeys.sessions);
      return data;
    } catch (err) {
      // A failure older than a read already applied says nothing about the list on screen.
      if (request < listApplied.current) return sessionsRef.current;
      listReadFailed.current = true;
      listRetryAfterMs.current = ((err as { retryAfterSeconds?: number }).retryAfterSeconds ?? 0) * 1000;
      setError(err instanceof Error ? wordReadError(err.message, t) : t('sessions.create.errorDefault'));
      setListFailed(true);
      return [];
    } finally {
      initialLoadDone.current = true;
      setLoading(false);
    }
  }, [t, queryClient]);
  const fetchSessions = useCallback(() => (latestList.current = readSessions()), [readSessions]);
  // A push needs only the server fields of a read that starts after it, so the pushes of one window share a read
  // sent when the window closes. One read per push sent a burst (every session coming back after a network drop)
  // past the gateway's limit on this route, 10 reads a second per client, and the newest read was the one refused.
  const readForPush = useCallback((): Promise<Session[]> => {
    if (!pushedRead.current) {
      let timer!: ReturnType<typeof setTimeout>;
      const rows = new Promise<void>(resolve => (timer = setTimeout(resolve, PUSHED_READ_WINDOW_MS))).then(() => {
        pushedRead.current = null;
        return fetchSessions();
      });
      pushedRead.current = { rows, timer };
    }
    return pushedRead.current.rows;
  }, [fetchSessions]);

  // A QR read the gateway refused (403) closes the modal; the reason is shown instead.
  const showQrRefusal = useCallback(
    (message: string) => showErrorToast(t('sessions.qr.refused'), message),
    [showErrorToast, t],
  );
  const {
    qrData,
    pairingMode,
    phoneNumber,
    pairingCode,
    requestingPairing,
    pairingError,
    setPhoneNumber,
    selectPairingTab,
    handleChangeNumber,
    handleGeneratePairingCode,
    handleShowQR,
    handleCloseQRModal,
    applyQrPush,
    dismissQrForSession,
    clearQrCodeForSession,
  } = useSessionPairing({ sessions, sessionsRef, reloadSessions: fetchSessions, onQrRefused: showQrRefusal });

  const {
    showCreateModal,
    setShowCreateModal,
    newSessionName,
    setNewSessionName,
    useProxy,
    setUseProxy,
    proxyUrl: createProxyUrl,
    setProxyUrl: setCreateProxyUrl,
    creating,
    handleCreate,
  } = useSessionCreateForm({
    onCreated: newSession => {
      // Functional append: never capture a stale `sessions` (a WS or fetch between the await and the
      // setState would otherwise drop a row). Then invalidate the prefix so stats/groups/chats refresh.
      rowWrites.current += 1;
      updateSessions(current => [...current, newSession]);
      // A refused earlier attempt left its message in the banner; nothing re-reads the list after a
      // create, so clear it here. A failed list read keeps its banner.
      if (!listReadFailed.current) setError(null);
      void invalidateSessionQueries(queryClient, queryKeys.sessions);
    },
    // The hook's toast reports the refusal; a failed list read keeps the banner, since it still
    // describes the list on screen. A create that may have been made all the same reads the list first,
    // and needs no message once the session is in it.
    onFailed: async (msg, err, name) => {
      if (isUncertainSendOutcome(err) && (await fetchSessions()).some(session => session.name === name)) return;
      if (listReadFailed.current) return;
      // The list was read after a lost connection, so the server can be reached.
      setError(isConnectionLost(msg) ? t('sessions.create.errorDefault') : wordRequestError(msg, t));
    },
  });

  // Reconcile the LOCAL view with an authoritative Session response. The previous handlers discarded
  // the response and fabricated `{ status: 'disconnected' }`, losing phone:null, timestamps, and other
  // server-owned fields; this keeps the card and the selected-session modal byte-for-byte with the
  // server. Functional updates (no captured stale `sessions`) feed both the list and the selected row,
  // and the shared cache is reconciled + invalidated so sibling views refetch. The QR modal is cleared
  // (via the pairing hook's dismisser) when the session that owned it stops, so it never hangs on a
  // disconnected session's stale code.
  const applySessionResponse = useCallback(
    async (updated: Session) => {
      rowWrites.current += 1;
      updateSessions(current => replaceSession(current, updated));
      dismissQrForSession(updated.id);
      await reconcileSessionCache(queryClient, queryKeys.sessions, updated);
    },
    [queryClient, dismissQrForSession, updateSessions],
  );

  // A restriction push and a recovered socket mean the same thing to this page: the local list may be
  // behind the server, re-read it. (The badge renders from the server projection
  // `session.restriction`, and a restriction can arrive with no status transition at all, because the
  // Baileys reachout timelock rides a connect probe, so that push is purely a refetch signal.)
  const refetchSessions = useCallback(() => {
    void readForPush();
  }, [readForPush]);

  const { isConnected, connectionFailed, reconnect } = useSessionFeed({
    sessions,
    sessionsRef,
    onQRCode: applyQrPush,
    onSessionRestriction: refetchSessions,
    // Everything pushed during a socket gap is lost, and nothing else on this page re-reads the list
    // after mount, so a card would sit on its pre-gap status until the operator reloaded. A key that
    // blocks events:read gets no feed at all, and its banner's Refresh comes here too.
    onReconnect: refetchSessions,
    onSessionStatus: useCallback(
      (event: { sessionId: string; status: string }) => {
        const prev = sessionsRef.current.find(s => s.id === event.sessionId);
        // Some engines double-signal one transition; only react to an ACTUAL status change so the toast
        // and the failed-refresh don't fire on every redundant envelope. `updateSessions` moves the ref
        // synchronously, so a duplicate arriving before React re-renders is also caught.
        if (prev && prev.status === event.status) return;
        // A push for a row the page does not hold yet changes nothing, so it must not void the read
        // that is about to bring that row (the mount read, before any row is on screen).
        if (prev) rowWrites.current += 1;
        // Drop `engineLoaded` alongside the status patch: it is server-owned live state the status
        // envelope does not carry, so keeping the previous value would pair a fresh status with a
        // stale engine answer and the card could offer Start to a running session (or Unlink to one
        // with no engine). Clearing it makes isSessionStarted fall back to the status set until an
        // authoritative response arrives — and for `disconnected`, where that fallback is knowingly
        // wrong, the branch below refetches.
        // `lastError` goes with it: it is the reason of the status this one replaces, and a session started again
        // would show the failure it has just left.
        updateSessions(current =>
          current.map(s =>
            s.id === event.sessionId
              ? { ...s, status: event.status as Session['status'], engineLoaded: undefined, lastError: undefined }
              : s,
          ),
        );
        // Mark the shared session queries stale so sibling views refetch — but ONLY on a real
        // transition (the dedup guard above already swallows the redundant double-signals, so this
        // does not re-invalidate on duplicate envelopes).
        void invalidateSessionQueries(queryClient, queryKeys.sessions);
        if (event.status === 'ready') {
          // Refresh so the card picks up the phone and lastActive the gateway writes on READY.
          void readForPush();
          toast.success(t('sessions.toasts.readyTitle'), t('sessions.toasts.readyDesc'));
        } else if (event.status === 'disconnected') {
          // Refresh so the card picks up `engineLoaded` from the API. `disconnected` is the one status
          // that means two different things — an engine still registered through its automatic
          // reconnect backoff, or a session stopped with no engine at all — and only the server can
          // say which, so the offered actions must not be guessed from the status here.
          // The same answer decides whether an open QR modal for it can be closed outright.
          // Either way the code on screen was minted by a connection that is now gone, so blank it
          // first: scanning it cannot work, and the modal shows its loading state until the session
          // is back at `qr_ready` with a fresh one.
          clearQrCodeForSession(event.sessionId);
          void readForPush().then(rows => {
            if (rows.find(s => s.id === event.sessionId)?.engineLoaded === false) {
              // Only if nothing arrived while the answer was in flight: a reconnect that completed
              // in that window has already pushed a fresh code into the modal blanked above, and
              // that code is scannable.
              dismissQrForSession(event.sessionId, true);
            }
          });
          toast.warning(t('sessions.toasts.disconnectedTitle'), t('sessions.toasts.disconnectedDesc'));
        } else if (event.status === 'action_required') {
          // Refresh so the card picks up the lastError reason (what the operator must do) from the API.
          void readForPush();
          toast.warning(t('sessions.toasts.actionRequiredTitle'), t('sessions.toasts.actionRequiredDesc'));
        } else if (event.status === 'failed') {
          // Refresh so the card picks up the lastError reason from the API. Every FAILED write evicts the
          // engine, so an open QR modal for this session can never show a code: close it, uncovering the card.
          void readForPush();
          dismissQrForSession(event.sessionId);
          toast.error(t('sessions.toasts.failedTitle'), t('sessions.toasts.failedDesc'));
        } else if (event.status === 'initializing' && prev?.status === 'qr_ready') {
          // The wait to be linked ended with its connection (on Baileys also a pairing code left unused for five
          // minutes), and the session registers again with a new QR. Neither the QR nor a pairing code on screen can
          // link any more. From authenticating the code was used, and the modal closes on the ready that follows.
          clearQrCodeForSession(event.sessionId);
        }
      },
      [toast, t, readForPush, queryClient, dismissQrForSession, clearQrCodeForSession, updateSessions],
    ),
  });

  useEffect(() => {
    mountedRef.current = true;
    fetchSessions();
    // A read still waiting for its window goes with the page, so nothing reads the list for a page that is gone.
    return () => {
      mountedRef.current = false;
      clearTimeout(pushedRead.current?.timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A relaunch that fails inside a reconnect backoff changes no status, so nothing is pushed for it and its reason
  // would reach an open page only with the next read. While a card reads `initializing`, the list is read again.
  const initializing = sessions.some(s => s.status === 'initializing');
  useEffect(() => {
    if (!initializing) return;
    const timer = setInterval(() => void readForPush(), INITIALIZING_READ_MS);
    return () => clearInterval(timer);
  }, [initializing, readForPush]);

  // A connected feed means the gateway answers again, but the feed only reports a RECONNECT: a first
  // connect that lands after socket.io's own retries (the gateway was restarting at mount) fires no
  // onReconnect, and no status push re-reads the list, so the failed mount read would stay on screen
  // with no cards. `error` is a dependency so a read that fails after the connect is retried too, but
  // only once per connect: failures whose messages differ (a 502, then a 504) would otherwise each
  // change `error` and re-read the list with no backoff for as long as the upstream stays down. The
  // allowance (declared with `listReadFailed` above) is given back by a successful read, so the loop
  // stays closed while a later failure on the same connection is still retried. A refused read names its wait
  // (Retry-After), and a retry sent sooner is refused in the same window, so the retry waits it out. It goes through
  // readForPush, so it shares the read a connect's onReconnect has queued instead of adding one.
  useEffect(() => {
    if (!isConnected) {
      retriedThisConnect.current = false;
      return;
    }
    if (!listReadFailed.current || retriedThisConnect.current) return;
    retriedThisConnect.current = true;
    let asked = false;
    const timer = setTimeout(() => {
      asked = true;
      void readForPush();
    }, listRetryAfterMs.current);
    // Cleared before it asked (another failure changed `error`, or the page closed), the retry is not spent.
    return () => {
      clearTimeout(timer);
      if (!asked) retriedThisConnect.current = false;
    };
  }, [isConnected, error, readForPush]);

  const handleDelete = async (id: string) => {
    // The confirm modal stays open until the request answers, so a double-click would delete twice and
    // report the second, failed delete after the first one's success.
    if (deletingRef.current || deletingId) return;
    deletingRef.current = true;
    setDeletingId(id);
    const session = sessions.find(s => s.id === id);
    try {
      await sessionApi.delete(id);
      // Functional removal (no stale `sessions` capture), then invalidate the prefix.
      rowWrites.current += 1;
      updateSessions(current => current.filter(s => s.id !== id));
      await invalidateSessionQueries(queryClient, queryKeys.sessions);
      toast.success(
        t('sessions.delete.successTitle'),
        session
          ? t('sessions.delete.successDescNamed', { name: session.name })
          : t('sessions.delete.successDescGeneric'),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('sessions.delete.errorDefault');
      console.error('Failed to delete:', err);
      toast.error(t('sessions.delete.errorTitle'), msg);
      // It may be gone all the same. Not waited for: the dialog would stay for as long as this read takes.
      void fetchSessions();
    } finally {
      deletingRef.current = false;
      setDeletingId(null);
      setDeleteConfirmId(null);
    }
  };

  // Start and Reconnect only render for a card with no engine behind it, so they always call the
  // gateway. A leftover `initializing` or `qr_ready` status (a node that died mid-pairing) is no reason
  // to open the QR modal instead: GET /qr answers 400 until something starts the session.
  const handleStart = async (id: string, options?: { relink?: boolean }) => {
    if (startingIdsRef.current.has(id)) return;
    startingIdsRef.current.add(id);
    setStartingIds(current => new Set(current).add(id));
    try {
      // Use the authoritative response instead of fabricating a status. The old code wrote a local
      // `status: 'connecting'` (a value the gateway never emits) while keeping every other field
      // from before the start, which now includes `engineLoaded` and would leave the card offering
      // Start for a session that just acquired an engine.
      const started = await sessionApi.start(id, options);
      if (!mountedRef.current) return;
      rowWrites.current += 1;
      updateSessions(current => replaceSession(current, started));
      // A 200 does not promise the engine is still there when the list is read back: a concurrent stop
      // retires the start, and an engine can fail right after answering. Skip the modal when the re-read
      // shows the session without one. A failed re-read gives no answer, so the start response decides.
      const row = (await fetchSessions()).find(s => s.id === id);
      if (!mountedRef.current) return;
      // A session that came back already linked has nothing to scan. Decided from the re-read (or the
      // start response when the re-read fails transiently) rather than left to handleShowQR's own guard.
      const effective = row ?? started;
      if (effective.status === 'ready') return;
      if (canPair && isSessionStarted(effective) && (awaitsPairing(effective) || options?.relink)) handleShowQR(id);
    } catch (err) {
      console.error('Failed to start:', err);
      if (!mountedRef.current) return;
      // A credential teardown for this name is still settling: the backend fails closed with 409 +
      // SESSION_NAME_TEARDOWN_PENDING. It is retryable, so warn with the server message and do NOT
      // open a QR modal (there is no engine to scan yet). When credentials live on another node
      // (409 + SESSION_CREDENTIALS_ON_OTHER_NODE), prompt the operator before relinking on this node.
      // Any other start error re-reads the list. An engine that is still coming up (a reverse proxy
      // timing out a slow start) gets the QR modal. A start that left no engine gets the gateway's
      // answer instead: the modal's poll waits for a qr_ready that cannot arrive, so it would spin
      // until closed, over the card's error row or, for a refusal that records nothing (the
      // concurrency cap), with the reason only in the console.
      const status = (err as { status?: number } | null | undefined)?.status;
      const code = (err as { code?: string } | null | undefined)?.code;
      if (code === 'SESSION_NAME_TEARDOWN_PENDING') {
        const msg = err instanceof Error && err.message ? err.message : t('sessions.start.teardownPending');
        toast.warning(t('sessions.start.teardownPendingTitle'), msg);
        await fetchSessions();
        return;
      }
      if (status === 409 && code === 'SESSION_CREDENTIALS_ON_OTHER_NODE' && !options?.relink) {
        await fetchSessions();
        if (!mountedRef.current) return;
        setRelinkConfirmId(cur => (relinkingRef.current || cur !== null ? cur : id));
        return;
      }
      const fresh = await fetchSessions();
      if (!mountedRef.current) return;
      const current = fresh.find(s => s.id === id);
      if (current && isSessionStarted(current)) {
        if (canPair && (awaitsPairing(current) || (options?.relink && current.status !== 'ready'))) handleShowQR(id);
        return;
      }
      // The answer to this request, not the row's lastError: that is shown on the card, and it can be the
      // terse cause behind a diagnostic 504 or a reason left from an earlier attempt.
      toast.error(
        t('sessions.start.errorTitle'),
        err instanceof Error && err.message ? err.message : t('common.unknownError'),
      );
    } finally {
      startingIdsRef.current.delete(id);
      setStartingIds(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  const handleConfirmRelink = async (id: string) => {
    if (relinkingRef.current || relinkingId !== null) return;
    relinkingRef.current = true;
    setRelinkingId(id);
    try {
      await handleStart(id, { relink: true });
    } finally {
      relinkingRef.current = false;
      setRelinkingId(null);
      setRelinkConfirmId(cur => (cur === id ? null : cur));
    }
  };

  // Load the config when the detail modal opens and drop it when it closes, so a value fetched for
  // one session can never render against another. A toggle's answer checks `configSessionId` for the
  // same reason: Close stays enabled while it saves, so another session's modal may be open by then.
  const configSessionId = useRef<string | null>(null);
  useEffect(() => {
    configSessionId.current = selectedSessionId;
    setSessionConfig(null);
    if (!selectedSessionId) return;
    let cancelled = false;
    sessionApi
      .getConfig(selectedSessionId)
      .then(cfg => {
        if (!cancelled) setSessionConfig(cfg);
      })
      .catch(() => {
        // Leave the row absent rather than defaulting the toggle to off: rendering it off would
        // assert that auto-reject is disabled for a session we failed to ask about.
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId]);

  const savingConfigIdsRef = useRef<Set<string>>(new Set());
  const handleAutoRejectToggle = async (next: boolean) => {
    if (!selectedSessionId || !sessionConfig) return;
    const id = selectedSessionId;
    if (savingConfigIdsRef.current.has(id)) return;
    savingConfigIdsRef.current.add(id);
    const previous = sessionConfig;
    setSessionConfig({ ...sessionConfig, autoRejectCalls: next });
    setSavingConfigIds(current => new Set(current).add(id));
    try {
      const saved = await sessionApi.updateConfig(id, { autoRejectCalls: next });
      if (configSessionId.current === id) setSessionConfig(saved);
    } catch (err) {
      // Revert: an optimistic toggle left flipped would tell the operator calls are being rejected
      // when the gateway never accepted the change.
      if (configSessionId.current === id) setSessionConfig(previous);
      toast.error(t('sessions.details.autoRejectCalls'), err instanceof Error ? err.message : t('common.unknownError'));
      // A write that got no answer can have been stored all the same.
      const stored = await sessionApi.getConfig(id).catch(() => null);
      if (stored && configSessionId.current === id) setSessionConfig(stored);
    } finally {
      savingConfigIdsRef.current.delete(id);
      setSavingConfigIds(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  const openProxyModal = (session: Session) => {
    if (!canEditProxy) return;
    setProxySession(session);
  };

  const proxySessionId = canEditProxy ? (proxySession?.id ?? null) : null;
  // Cancel stays enabled while a save runs, so a save that answers after its modal closed must neither
  // close nor unlock whichever proxy modal is open by then.
  const proxyVisit = useRef(0);
  const proxySavingVisitRef = useRef<number | null>(null);
  useEffect(() => {
    proxyVisit.current += 1;
    proxySavingVisitRef.current = null;
    setProxySaving(false);
    setProxyInfo(null);
    setProxyEnabled(false);
    setProxyUrl('');
    setProxyUrlError(null);
    setProxyLoadFailed(false);
    if (!proxySessionId) return;
    let cancelled = false;
    setProxyLoading(true);
    sessionApi
      .getProxy(proxySessionId)
      .then(data => {
        if (cancelled) return;
        setProxyInfo(data);
        setProxyEnabled(data.enabled);
      })
      .catch(err => {
        if (!cancelled) {
          setProxyLoadFailed(true);
          toast.error(t('dashboard.loadError'), err instanceof Error ? err.message : t('common.unknownError'));
        }
      })
      .finally(() => {
        if (!cancelled) setProxyLoading(false);
      });
    return () => {
      cancelled = true;
      proxyVisit.current += 1;
    };
    // Only the session being edited belongs in here. `t` and `toast` are recreated on every render of
    // their providers (ToastContext hands out a fresh object literal), so listing them re-runs this
    // effect whenever any toast appears or auto-dismisses, wiping the URL mid-typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxySessionId]);

  const handleProxySave = async () => {
    if (!proxySession) return;
    const visit = proxyVisit.current;
    if (proxySaving || proxySavingVisitRef.current === visit) return;
    if (proxyEnabled) {
      const trimmed = proxyUrl.trim();
      if (!trimmed && !proxyInfo?.enabled) {
        setProxyUrlError(t('sessions.proxy.invalidUrl'));
        return;
      }
      if (trimmed && !isValidProxyUrl(trimmed)) {
        setProxyUrlError(t('sessions.proxy.invalidUrl'));
        return;
      }
    }
    setProxyUrlError(null);
    const id = proxySession.id;
    proxySavingVisitRef.current = visit;
    setProxySaving(true);
    try {
      if (!proxyEnabled) {
        await sessionApi.updateProxy(id, { proxyUrl: null });
      } else if (proxyUrl.trim()) {
        await sessionApi.updateProxy(id, { proxyUrl: proxyUrl.trim() });
      } else if (proxyInfo?.enabled) {
        setProxySession(null);
        return;
      } else {
        return;
      }
      toast.success(t('sessions.proxy.saveSuccessTitle'), t('sessions.proxy.saveSuccess'));
      if (proxyVisit.current === visit) setProxySession(null);
    } catch (err) {
      toast.error(t('sessions.proxy.saveError'), err instanceof Error ? err.message : t('common.unknownError'));
      // It may have been stored all the same. Waited for, since the next save goes by what is stored: without an
      // address it keeps the proxy, which needs one. A read that fails leaves that unknown.
      const stored = await sessionApi.getProxy(id).catch(() => null);
      if (proxyVisit.current === visit) setProxyInfo(stored);
    } finally {
      if (proxySavingVisitRef.current === visit) proxySavingVisitRef.current = null;
      if (proxyVisit.current === visit) setProxySaving(false);
    }
  };

  const handleStop = async (id: string) => {
    if (stoppingIdsRef.current.has(id)) return;
    stoppingIdsRef.current.add(id);
    setStoppingIds(current => new Set(current).add(id));
    try {
      const updated = await sessionApi.stop(id);
      await applySessionResponse(updated);
    } catch (err) {
      console.error('Failed to stop:', err);
      toast.error(t('sessions.toasts.stopFailedTitle'), err instanceof Error ? err.message : t('common.unknownError'));
      // The error response carries no Session body, so re-fetch the authoritative state: phone:null
      // and the real status come from the list endpoint, not the error envelope.
      await fetchSessions();
    } finally {
      stoppingIdsRef.current.delete(id);
      setStoppingIds(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  const handleForceKill = async (id: string) => {
    // Same double-click guard as handleDelete.
    if (killingRef.current || killingId) return;
    killingRef.current = true;
    setKillingId(id);
    try {
      const updated = await sessionApi.forceKill(id);
      await applySessionResponse(updated);
      toast.success(t('sessions.forceKill.successTitle'), t('sessions.forceKill.success'));
    } catch (err) {
      console.error('Failed to force-kill:', err);
      // 502 + SESSION_FORCE_KILL_INCOMPLETE: the session is stopped, but the engine process may still
      // run. Show the gateway's guidance (restart the node). Any other error, a reverse-proxy 502
      // without that code included, stays generic.
      const incomplete = (err as { code?: string } | null)?.code === 'SESSION_FORCE_KILL_INCOMPLETE';
      toast.error(
        t('sessions.forceKill.failedTitle'),
        incomplete && err instanceof Error && err.message ? err.message : t('sessions.forceKill.failed'),
      );
      await fetchSessions();
    } finally {
      killingRef.current = false;
      setKillingId(null);
      setKillConfirmId(null);
    }
  };

  const handleUnlink = async (id: string) => {
    // Guard against a second concurrent request: the button is disabled while in flight, but a
    // rapid double-click would otherwise fire overlapping logouts and race the teardown tracking.
    if (unlinkingRef.current || unlinkingId) return;
    unlinkingRef.current = true;
    setUnlinkingId(id);
    try {
      const updated = await sessionApi.logout(id);
      await applySessionResponse(updated);
      toast.success(t('sessions.unlink.successTitle'), t('sessions.unlink.success'));
    } catch (err) {
      console.error('Failed to unlink:', err);
      // The error response carries no Session body, so re-fetch authoritative state regardless of
      // how we classify the toast — phone:null/status come from the list endpoint.
      await fetchSessions();
      const kind = classifyUnlinkError(err);
      if (kind === 'incomplete') {
        // 502 + SESSION_LOGOUT_INCOMPLETE — the session stopped locally but the unlink operation is
        // incomplete. Surface the server's specific message/retry guidance as a warning, not an error.
        const msg = err instanceof Error && err.message ? err.message : t('sessions.unlink.incomplete');
        toast.warning(t('sessions.unlink.incompleteTitle'), msg);
      } else if (kind === 'notLinked') {
        // 409: the session has no linked device, so there was nothing to unlink. The gateway's message says it was
        // stopped and to start or delete it instead.
        toast.error(t('sessions.unlink.failedTitle'), err instanceof Error ? err.message : t('sessions.unlink.failed'));
      } else {
        // A reverse-proxy 502 (bare or JSON without the exact code) may never have reached the
        // gateway, so nothing was stopped — generic failure, not retry guidance.
        toast.error(t('sessions.unlink.failedTitle'), t('sessions.unlink.failed'));
      }
    } finally {
      unlinkingRef.current = false;
      setUnlinkConfirmId(null);
      setUnlinkingId(null);
    }
  };

  const pairingPhoneInvalid = pairingPhoneRefused(phoneNumber);
  const filteredSessions = filterSessions(sessions, searchQuery, statusFilter);
  // A failed read says nothing about how many sessions there are: with none held, the banner is the only message.
  const listUnknown = listFailed && sessions.length === 0;
  const existingSessionNames = sessions.map(s => s.name);
  // Empty is a disabled button, not a message: the form stays quiet until the user types something.
  const nameIssues = newSessionName ? sessionNameIssues(newSessionName, existingSessionNames) : [];
  // One term: isValidProxyUrl rejects '' too, so the emptiness check was redundant, and its
  // `string && boolean` shape widened this to `boolean | ""`, which the disabled prop rejects.
  const createProxyInvalid = useProxy && !isValidProxyUrl(createProxyUrl.trim());
  // Shared by the Create button and the name field's Enter key, which would otherwise post a name
  // the button refuses, or post the same name twice while the first create is in flight.
  const createDisabled = creating || !canCreateSession(newSessionName, existingSessionNames) || createProxyInvalid;

  if (loading) {
    return (
      <div
        className="sessions-page"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  return (
    <div className="sessions-page">
      <PageHeader
        title={t('sessions.title')}
        subtitle={t('sessions.subtitle')}
        actions={
          canCreate && (
            <button className="btn-primary" onClick={() => setShowCreateModal(true)}>
              <Plus size={18} />
              {t('sessions.newSession')}
            </button>
          )
        }
      />

      {/* The live feed is dead until the operator retries: the socket exhausted its attempts, or the
          server closed it, or the key blocks events:read and gets no feed (its Refresh reads the list
          again). Without this the cards freeze on their last pushed status and a session that has
          since dropped is indistinguishable from a healthy idle page. */}
      {connectionFailed && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('sessions.feedDisconnected')}</span>
          <button className="btn-secondary" style={{ marginInlineStart: 'auto' }} onClick={reconnect}>
            {t('common.refresh')}
          </button>
        </div>
      )}

      <div className="filters-bar">
        <div className="search-input">
          <Search size={18} />
          <input
            type="text"
            placeholder={t('sessions.searchPlaceholder')}
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
          />
        </div>

        <div className="filter-group">
          <Filter size={16} />
          <CustomSelect
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'all', label: t('sessions.filter.all') },
              { value: 'active', label: t('sessions.filter.active') },
              { value: 'inactive', label: t('sessions.filter.inactive') },
              { value: 'connecting', label: t('sessions.filter.connecting') },
            ]}
            ariaLabel={t('sessions.details.status')}
          />
        </div>
      </div>

      {error && (
        <div
          style={{
            background: 'rgba(239, 68, 68, 0.12)',
            padding: '1rem',
            borderRadius: '8px',
            color: 'var(--error-text)',
            marginBottom: '1rem',
          }}
        >
          {error}
        </div>
      )}

      {showCreateModal && (
        <Modal
          open
          onClose={() => setShowCreateModal(false)}
          title={t('sessions.create.title')}
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setShowCreateModal(false)}>
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={handleCreate} disabled={createDisabled}>
                {creating ? <Loader2 className="animate-spin" size={16} /> : t('common.create')}
              </button>
            </>
          }
        >
          <label htmlFor="sess-1">{t('sessions.create.label')}</label>
          <input
            id="sess-1"
            type="text"
            placeholder={t('sessions.create.placeholder')}
            value={newSessionName}
            onChange={e => {
              const value = e.target.value.toLowerCase().replace(/\s+/g, '-');
              setNewSessionName(value);
            }}
            onKeyDown={e => e.key === 'Enter' && !isComposingKey(e.nativeEvent) && !createDisabled && handleCreate()}
          />
          <p className="input-hint">
            <Trans i18nKey="sessions.create.hint" components={{ code: <code /> }} />
          </p>
          {nameIssues.includes('format') && <p className="input-error">{t('sessions.create.invalidChars')}</p>}
          {nameIssues.includes('too-short') && <p className="input-error">{t('sessions.create.tooShort')}</p>}
          {nameIssues.includes('too-long') && (
            <p className="input-error">{t('sessions.create.tooLong', { length: newSessionName.length })}</p>
          )}
          {nameIssues.includes('duplicate') && <p className="input-error">{t('sessions.create.duplicate')}</p>}
          {/* The API refuses proxyUrl from a key below ADMIN, so the section is not offered. */}
          {canEditProxy && (
            <div className="proxy-form-section">
              <label className="detail-toggle-row" htmlFor="create-use-proxy">
                <span>{t('sessions.proxy.enabled')}</span>
                <input
                  id="create-use-proxy"
                  type="checkbox"
                  checked={useProxy}
                  onChange={e => setUseProxy(e.target.checked)}
                />
              </label>
              {useProxy && (
                <>
                  <label htmlFor="create-proxy-url">{t('sessions.proxy.url')}</label>
                  <input
                    id="create-proxy-url"
                    type="text"
                    placeholder={t('sessions.proxy.urlPlaceholder')}
                    value={createProxyUrl}
                    onChange={e => setCreateProxyUrl(e.target.value)}
                  />
                  {createProxyInvalid && createProxyUrl.trim() && (
                    <p className="input-error">{t('sessions.proxy.invalidUrl')}</p>
                  )}
                  <p className="input-hint">{t('sessions.proxy.createHint')}</p>
                </>
              )}
            </div>
          )}
        </Modal>
      )}

      {qrData && (
        <Modal
          open
          onClose={handleCloseQRModal}
          className="qr-modal"
          closeLabel={t('common.close')}
          title={
            <span className="modal-title">
              {pairingMode ? t('sessions.pairing.tabPhone') : t('sessions.qr.title')}
              <span className="session-name">{qrData.sessionName}</span>
            </span>
          }
        >
          <div style={{ textAlign: 'center' }}>
            {!pairingCode && (
              <div className="pairing-tabs" role="tablist" onKeyDown={onTabListKeyDown}>
                <button
                  role="tab"
                  aria-selected={!pairingMode}
                  tabIndex={!pairingMode ? 0 : -1}
                  className={`pairing-tab-btn ${!pairingMode ? 'active' : ''}`}
                  onClick={() => selectPairingTab(false)}
                >
                  {t('sessions.pairing.tabQr')}
                </button>
                <button
                  role="tab"
                  aria-selected={pairingMode}
                  tabIndex={pairingMode ? 0 : -1}
                  className={`pairing-tab-btn ${pairingMode ? 'active' : ''}`}
                  onClick={() => selectPairingTab(true)}
                >
                  {t('sessions.pairing.tabPhone')}
                </button>
              </div>
            )}

            {sessions.find(s => s.id === qrData.sessionId)?.restriction?.kind === 'passkey_required' ? (
              <p className="qr-restriction-note" role="status">
                {t('sessions.restriction.passkey_required_note')}
              </p>
            ) : null}

            {!pairingMode ? (
              // QR Code Content
              qrData.qrCode ? (
                <>
                  <img
                    src={qrData.qrCode}
                    alt={t('sessions.pairing.tabQr')}
                    style={{ maxWidth: '280px', borderRadius: '12px' }}
                  />
                  <div className="qr-instructions">
                    <p className="qr-step">
                      <Trans i18nKey="sessions.qr.step1" components={{ strong: <strong /> }} />
                    </p>
                    <p className="qr-step">
                      <Trans i18nKey="sessions.qr.step2" components={{ strong: <strong /> }} />
                    </p>
                    <p className="qr-step">
                      <Trans i18nKey="sessions.qr.step3" components={{ strong: <strong /> }} />
                    </p>
                  </div>
                  <p className="qr-auto-refresh">
                    <RefreshCw size={14} className="spin-slow" /> {t('sessions.qr.autoRefresh')}
                  </p>
                </>
              ) : (
                <div style={{ padding: '2rem' }}>
                  <Loader2 className="animate-spin" size={48} />
                  <p>{t('sessions.qr.generating')}</p>
                </div>
              )
            ) : (
              // Pairing Code Content
              <div className="pairing-container" role="tabpanel">
                {pairingError && <div className="pairing-error">{pairingError}</div>}
                {/* On whatsapp-web.js a code requested for a number linked elsewhere has been seen to unlink
                    that device. The gateway refuses a number another of its sessions holds, but it cannot
                    know of a device linked outside it. The copy names the engine, so it is shown on both. */}
                <div className="pairing-warning">{t('sessions.pairing.relinkWarning')}</div>

                {!pairingCode ? (
                  <div className="pairing-form">
                    <label htmlFor="pairing-phone" className="pairing-label">
                      {t('sessions.pairing.phoneLabel')}
                    </label>
                    <input
                      id="pairing-phone"
                      className="pairing-input"
                      type="tel"
                      inputMode="numeric"
                      placeholder={t('sessions.pairing.phonePlaceholder')}
                      value={phoneNumber}
                      // A composition in progress is left as typed, since rewriting it garbles what the IME commits;
                      // it is read when the composition ends. Pasted and directly typed text is read at once.
                      // No native maxLength: it counts the separators of a pasted "+62 812-3456-7890" and cuts it
                      // short. A paste of more than 15 digits, or with other characters, is kept and refused below.
                      aria-invalid={pairingPhoneInvalid || undefined}
                      aria-describedby={pairingPhoneInvalid ? 'pairing-phone-error' : undefined}
                      onChange={e =>
                        setPhoneNumber(
                          (e.nativeEvent as InputEvent).isComposing ? e.target.value : readPairingPhone(e.target.value),
                        )
                      }
                      onCompositionEnd={e => setPhoneNumber(readPairingPhone(e.currentTarget.value))}
                      onKeyDown={e =>
                        e.key === 'Enter' &&
                        !isComposingKey(e.nativeEvent) &&
                        !pairingPhoneInvalid &&
                        handleGeneratePairingCode()
                      }
                    />
                    {pairingPhoneInvalid && (
                      <p id="pairing-phone-error" className="input-error" role="alert">
                        {t('sessions.pairing.invalidPhone')}
                      </p>
                    )}
                    <p className="input-hint" style={{ marginBottom: '1.5rem' }}>
                      {t('sessions.pairing.phoneHint')}
                    </p>
                    <button
                      className="btn-primary"
                      onClick={handleGeneratePairingCode}
                      disabled={requestingPairing || !isValidPairingPhone(phoneNumber)}
                      style={{ width: '100%', justifyContent: 'center' }}
                    >
                      {requestingPairing ? (
                        <>
                          <Loader2 className="animate-spin" size={16} />
                          <span style={{ marginInlineStart: '0.5rem' }}>{t('sessions.pairing.generating')}</span>
                        </>
                      ) : (
                        t('sessions.pairing.generateButton')
                      )}
                    </button>
                  </div>
                ) : (
                  <>
                    <label style={{ display: 'block', fontWeight: 600, color: 'var(--text-secondary)' }}>
                      {t('sessions.pairing.codeLabel')}
                    </label>
                    <div className="pairing-code-display">
                      {pairingCode.substring(0, 4)} - {pairingCode.substring(4)}
                    </div>

                    <div className="qr-instructions">
                      <p className="pairing-instructions-title">{t('sessions.pairing.instructions')}</p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step1" components={{ strong: <strong /> }} />
                      </p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step2" components={{ strong: <strong /> }} />
                      </p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step3" components={{ strong: <strong /> }} />
                      </p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step4" components={{ strong: <strong /> }} />
                      </p>
                    </div>

                    <div style={{ marginTop: '1.5rem' }}>
                      <button className="btn-secondary" onClick={handleChangeNumber} style={{ width: '100%' }}>
                        {t('sessions.pairing.changeNumber')}
                      </button>
                    </div>

                    <p className="qr-auto-refresh">
                      <RefreshCw size={14} className="spin-slow" /> {t('sessions.pairing.waitingConnection')}
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}

      {selectedSession && (
        <Modal
          open
          onClose={() => setSelectedSessionId(null)}
          title={t('sessions.details.title')}
          closeLabel={t('common.close')}
          footer={
            <button className="btn-secondary" onClick={() => setSelectedSessionId(null)}>
              {t('common.close')}
            </button>
          }
        >
          <div className="detail-grid">
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.name')}</span>
              <span className="detail-value">{selectedSession.name}</span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.status')}</span>
              <span className={`status-badge ${selectedSession.status}`}>
                {formatSessionStatus(t, selectedSession.status)}
              </span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.sessionId')}</span>
              <span className="detail-value mono">{selectedSession.id}</span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.phone')}</span>
              <span className="detail-value">{selectedSession.phone || t('sessions.details.phoneNone')}</span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.created')}</span>
              <span className="detail-value">{new Date(selectedSession.createdAt).toLocaleString()}</span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.lastActive')}</span>
              <span className="detail-value">
                {selectedSession.lastActive ? new Date(selectedSession.lastActive).toLocaleString() : t('common.never')}
              </span>
            </div>
            {sessionConfig && (
              <div className="detail-item detail-item-toggle">
                <div className="detail-toggle-row">
                  <span className="detail-label" id="auto-reject-calls-label">
                    {t('sessions.details.autoRejectCalls')}
                  </span>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      aria-labelledby="auto-reject-calls-label"
                      checked={sessionConfig.autoRejectCalls}
                      disabled={!canWrite || savingConfigIds.has(selectedSession.id)}
                      onChange={e => void handleAutoRejectToggle(e.target.checked)}
                    />
                    <span className="toggle-slider"></span>
                  </label>
                </div>
                <small className="detail-hint">{t('sessions.details.autoRejectCallsHint')}</small>
              </div>
            )}
          </div>
        </Modal>
      )}

      {proxySession && canEditProxy && (
        <Modal
          open
          onClose={() => !proxySaving && proxySavingVisitRef.current !== proxyVisit.current && setProxySession(null)}
          hideCloseButton={proxySaving}
          title={
            <span className="modal-title">
              {t('sessions.proxy.title')}
              <span className="session-name">{proxySession.name}</span>
            </span>
          }
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setProxySession(null)}>
                {t('common.cancel')}
              </button>
              {canEditProxy && !proxyLoadFailed && (
                <button
                  className="btn-primary"
                  onClick={() => void handleProxySave()}
                  disabled={proxySaving || proxyLoading}
                >
                  {proxySaving ? <Loader2 className="animate-spin" size={16} /> : t('common.save')}
                </button>
              )}
            </>
          }
        >
          {proxyLoading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '2rem' }}>
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : proxyLoadFailed ? (
            // No form at all: an editable form defaulting to "off" invites a Save that clears a
            // proxy nobody could read back, credentials included.
            <div className="detail-grid proxy-form-section">
              <div className="detail-item">
                <span className="detail-value">{t('dashboard.loadError')}</span>
              </div>
            </div>
          ) : (
            <div className="detail-grid proxy-form-section">
              <div className="detail-item">
                <span className="detail-label">{t('sessions.proxy.status')}</span>
                <span className="detail-value">
                  {proxyInfo?.enabled
                    ? t('sessions.proxy.configured', {
                        host: proxyInfo.proxyHost ?? '—',
                        type: proxyInfo.proxyType ?? 'http',
                      })
                    : t(proxyInfo ? 'sessions.proxy.noProxy' : 'dashboard.loadError')}
                </span>
                {proxyInfo?.hasCredentials ? (
                  <small className="detail-hint">{t('sessions.proxy.hasCredentials')}</small>
                ) : null}
              </div>
              <div className="detail-item detail-item-toggle">
                <div className="detail-toggle-row">
                  <span className="detail-label" id="proxy-enabled-label">
                    {t('sessions.proxy.enabled')}
                  </span>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      aria-labelledby="proxy-enabled-label"
                      checked={proxyEnabled}
                      disabled={!canEditProxy || proxySaving}
                      onChange={e => setProxyEnabled(e.target.checked)}
                    />
                    <span className="toggle-slider"></span>
                  </label>
                </div>
              </div>
              {proxyEnabled && (
                <>
                  <div className="detail-item">
                    <label className="detail-label" htmlFor="proxy-url">
                      {t('sessions.proxy.url')}
                    </label>
                    <input
                      id="proxy-url"
                      type="text"
                      placeholder={
                        proxyInfo?.enabled
                          ? t('sessions.proxy.urlKeepPlaceholder', { host: proxyInfo.proxyHost ?? '' })
                          : t('sessions.proxy.urlPlaceholder')
                      }
                      value={proxyUrl}
                      disabled={!canEditProxy || proxySaving}
                      onChange={e => {
                        setProxyUrl(e.target.value);
                        setProxyUrlError(null);
                      }}
                    />
                    {proxyUrlError ? <p className="input-error">{proxyUrlError}</p> : null}
                  </div>
                </>
              )}
              <p className="input-hint">{t('sessions.proxy.hint')}</p>
            </div>
          )}
        </Modal>
      )}

      {deleteConfirmId && (
        <Modal
          open
          onClose={() => !deletingRef.current && deletingId === null && setDeleteConfirmId(null)}
          hideCloseButton={deletingId !== null}
          title={t('sessions.delete.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !deletingRef.current && deletingId === null && setDeleteConfirmId(null)}
                disabled={deletingId !== null}
              >
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => handleDelete(deleteConfirmId)}
                disabled={deletingId !== null}
              >
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.delete.message"
              values={{ name: sessions.find(s => s.id === deleteConfirmId)?.name }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.delete.warning')}</p>
        </Modal>
      )}

      {killConfirmId && (
        <Modal
          open
          onClose={() => !killingRef.current && killingId === null && setKillConfirmId(null)}
          hideCloseButton={killingId !== null}
          title={t('sessions.forceKill.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !killingRef.current && killingId === null && setKillConfirmId(null)}
                disabled={killingId !== null}
              >
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => handleForceKill(killConfirmId)}
                disabled={killingId !== null}
              >
                {t('sessions.forceKill.confirm')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.forceKill.message"
              values={{ name: sessions.find(s => s.id === killConfirmId)?.name }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.forceKill.warning')}</p>
        </Modal>
      )}

      {unlinkConfirmId && (
        <Modal
          open
          onClose={() => !unlinkingRef.current && unlinkingId === null && setUnlinkConfirmId(null)}
          hideCloseButton={unlinkingId !== null}
          title={t('sessions.unlink.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !unlinkingRef.current && unlinkingId === null && setUnlinkConfirmId(null)}
                disabled={unlinkingId !== null}
              >
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => handleUnlink(unlinkConfirmId)}
                disabled={unlinkingId !== null}
              >
                {t('sessions.unlink.confirm')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.unlink.message"
              values={{ name: sessions.find(s => s.id === unlinkConfirmId)?.name }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.unlink.warning')}</p>
        </Modal>
      )}

      {relinkConfirmId && (
        <Modal
          open
          onClose={() => !relinkingRef.current && relinkingId === null && setRelinkConfirmId(null)}
          hideCloseButton={relinkingId !== null}
          title={t('sessions.relink.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !relinkingRef.current && relinkingId === null && setRelinkConfirmId(null)}
                disabled={relinkingId !== null}
              >
                {t('common.cancel')}
              </button>
              <button
                className="btn-primary"
                onClick={() => void handleConfirmRelink(relinkConfirmId)}
                disabled={relinkingId !== null}
              >
                {relinkingId !== null ? <Loader2 className="animate-spin" size={16} /> : t('sessions.relink.confirm')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.relink.message"
              values={{ name: sessions.find(s => s.id === relinkConfirmId)?.name ?? relinkConfirmId }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.relink.warning')}</p>
        </Modal>
      )}

      <div className="sessions-grid">
        {filteredSessions.length === 0 && !listUnknown ? (
          <div className="empty-state">
            <QrCode size={48} />
            <h3>{t('sessions.empty.title')}</h3>
            {/* A list the search or the status filter emptied is not a gateway with no sessions, and only a key
                that can create one is told to. */}
            {sessions.length > 0 ? (
              <p>{t('sessions.empty.filtered')}</p>
            ) : (
              canCreate && <p>{t('sessions.empty.description')}</p>
            )}
          </div>
        ) : (
          filteredSessions.map(session => (
            <div key={session.id} className="session-card">
              <div className="card-header">
                <h3 title={session.name}>{session.name}</h3>
                <span className={`status-pill ${session.status}`}>{formatSessionStatus(t, session.status)}</span>
              </div>

              {awaitsPairing(session) ? (
                <>
                  <div className="qr-placeholder">
                    <QrCode size={80} className="qr-icon" />
                    <p>{session.status === 'qr_ready' ? t('sessions.qr.scanToConnect') : t('sessions.qr.preparing')}</p>
                    {/* The QR is operator-only over REST and the socket, and needs sessions:pair, so a key without
                      them would open a modal that never gets a code. */}
                    {canPair && (
                      <button
                        className="btn-sm"
                        onClick={() => handleShowQR(session.id)}
                        disabled={session.status !== 'qr_ready'}
                      >
                        {session.status === 'qr_ready' ? t('sessions.qr.showQr') : t('sessions.qr.loading')}
                      </button>
                    )}
                  </div>
                  {shownError(session) || session.restriction ? (
                    <div className="session-info">
                      <ErrorRow session={session} t={t} />
                      {session.restriction ? <RestrictionRow restriction={session.restriction} t={t} /> : null}
                    </div>
                  ) : null}
                </>
              ) : (
                <div className="session-info">
                  <div className="info-row">
                    <span className="info-label">{t('sessions.card.phone')}</span>
                    <span className="info-value">{session.phone || '—'}</span>
                  </div>
                  <div className="info-row">
                    <span className="info-label">{t('sessions.card.sessionId')}</span>
                    <span className="info-value mono">{session.id.substring(0, 12)}</span>
                  </div>
                  <div className="info-row">
                    <span className="info-label">{t('sessions.card.lastActive')}</span>
                    <span className="info-value">{formatLastActive(t, session.lastActive)}</span>
                  </div>
                  <ErrorRow session={session} t={t} />
                  {/* Not gated on status, unlike the error above: a reachout timelock applies to a
                      session that is perfectly `ready`, and hiding it behind a status would make it
                      invisible exactly when the operator needs it. */}
                  {session.restriction ? <RestrictionRow restriction={session.restriction} t={t} /> : null}
                </div>
              )}

              <div className="card-actions">
                <button className="btn-action" onClick={() => setSelectedSessionId(session.id)}>
                  <Eye size={16} />
                  {t('sessions.actions.view')}
                </button>
                {canEditProxy && (
                  <button className="btn-action" onClick={() => openProxyModal(session)}>
                    <Globe size={16} />
                    {t('sessions.actions.proxy')}
                  </button>
                )}
                {canWrite && isSessionStarted(session) ? (
                  <button
                    className="btn-action"
                    onClick={() => void handleStop(session.id)}
                    disabled={stoppingIds.has(session.id)}
                  >
                    {stoppingIds.has(session.id) ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Square size={16} />
                    )}
                    {t('sessions.actions.stop')}
                  </button>
                ) : canWrite && (session.status === 'created' || session.status === 'disconnected') ? (
                  <button
                    className="btn-action"
                    onClick={() => handleStart(session.id)}
                    disabled={startingIds.has(session.id)}
                  >
                    <Play size={16} />
                    {t('sessions.actions.start')}
                  </button>
                ) : canWrite ? (
                  <button
                    className="btn-action"
                    onClick={() => handleStart(session.id)}
                    disabled={startingIds.has(session.id)}
                  >
                    <RefreshCw size={16} />
                    {t('sessions.actions.reconnect')}
                  </button>
                ) : null}
                {canUnlinkSession(session, canWrite) && (
                  <button className="btn-action danger" onClick={() => setUnlinkConfirmId(session.id)}>
                    <Unlink size={16} />
                    {t('sessions.actions.unlink')}
                  </button>
                )}
                {canWrite && (
                  <button className="btn-action danger" onClick={() => setDeleteConfirmId(session.id)}>
                    <Trash2 size={16} />
                    {t('sessions.actions.delete')}
                  </button>
                )}
                {canForceKillSession(session, canWrite) && (
                  <button className="btn-action danger" onClick={() => setKillConfirmId(session.id)}>
                    <Skull size={16} />
                    {t('sessions.actions.killStuck')}
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
