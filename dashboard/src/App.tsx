import { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { lazyWithRetry as lazy } from './utils/lazyWithRetry';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Layout } from './components/Layout';
import { ToastProvider } from './components/Toast';
import { NumberCheckProvider } from './components/NumberCheckProvider';
import { useRole } from './hooks/useRole';
import { RoleProvider } from './components/RoleProvider';
import { ErrorBoundary } from './components/ErrorBoundary';
import { authApi } from './services/api';
import type { LoginSessionResult } from './pages/Login';
import {
  broadcastAuthEvent,
  clearActorState,
  clearLegacyApiKeyStorage,
  clearSessionMetadata,
  getActiveApiKeyId,
  isUserRole,
  resolveStartupValidation,
  subscribeAuthEvents,
} from './utils/authLifecycle';
import { canAccessDashboardPage, type DashboardPagePath } from './utils/dashboardAccess';
import './App.css';

const Login = lazy(() => import('./pages/Login').then(m => ({ default: m.Login })));
const Dashboard = lazy(() => import('./pages/Dashboard').then(m => ({ default: m.Dashboard })));
const Sessions = lazy(() => import('./pages/Sessions').then(m => ({ default: m.Sessions })));
const Chats = lazy(() => import('./pages/Chats').then(m => ({ default: m.Chats })));
const Webhooks = lazy(() => import('./pages/Webhooks').then(m => ({ default: m.Webhooks })));
const Templates = lazy(() => import('./pages/Templates').then(m => ({ default: m.Templates })));
const Logs = lazy(() => import('./pages/Logs').then(m => ({ default: m.Logs })));
const ApiKeys = lazy(() => import('./pages/ApiKeys').then(m => ({ default: m.ApiKeys })));
const MessageTester = lazy(() => import('./pages/MessageTester').then(m => ({ default: m.MessageTester })));
const NumberChecker = lazy(() => import('./pages/NumberChecker').then(m => ({ default: m.NumberChecker })));
const Infrastructure = lazy(() => import('./pages/Infrastructure').then(m => ({ default: m.Infrastructure })));
const Plugins = lazy(() => import('./pages/Plugins'));
const Broadcast = lazy(() => import('./pages/Broadcast').then(m => ({ default: m.Broadcast })));
const JpmSwgc = lazy(() => import('./pages/JpmSwgc').then(m => ({ default: m.JpmSwgc })));
const AutoBroadcastPage = lazy(() => import('./pages/AutoBroadcast').then(m => ({ default: m.AutoBroadcastPage })));
const SchedulerPage = lazy(() => import('./pages/Scheduler').then(m => ({ default: m.SchedulerPage })));
const AutoReplyPage = lazy(() => import('./pages/AutoReply').then(m => ({ default: m.AutoReplyPage })));
const EmbedChat = lazy(() => import('./pages/EmbedChat').then(m => ({ default: m.EmbedChat })));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

function AppContent() {
  const { t } = useTranslation();
  // Clear any legacy plaintext API key left in sessionStorage by older builds, and read the
  // non-secret session actor id once at mount so we know whether to render optimistically while
  // GET /auth/session hydrates live state from the HttpOnly browser session cookie.
  const [hadSavedSession] = useState(() => {
    clearLegacyApiKeyStorage();
    return Boolean(getActiveApiKeyId());
  });
  const [isAuthenticated, setIsAuthenticated] = useState(hadSavedSession);
  const [hydratingSession, setHydratingSession] = useState(!hadSavedSession);
  const [logoutIncomplete, setLogoutIncomplete] = useState(false);
  const authGenRef = useRef(0);
  const {
    setRole,
    role,
    setEngineType,
    setScoped,
    scoped,
    setApiKeyId,
    apiKeyId,
    bumpSessionEpoch,
    deniedPermissions = [],
    setDeniedPermissions,
  } = useRole();
  const actorRef = useRef({ apiKeyId, role, scoped, deniedPermissions: [...deniedPermissions] });
  useEffect(() => {
    actorRef.current = { apiKeyId, role, scoped, deniedPermissions: [...deniedPermissions] };
  }, [apiKeyId, role, scoped, deniedPermissions]);

  const clearLocalSession = useCallback(() => {
    actorRef.current = { apiKeyId: null, role: null, scoped: false, deniedPermissions: [] };
    setIsAuthenticated(false);
    setHydratingSession(false);
    setRole(null);
    setEngineType(null);
    setScoped(false);
    setApiKeyId?.(null);
    setDeniedPermissions?.([]);
    clearSessionMetadata();
    // Wipe the React Query cache too: it is keyed by resource, not actor, so without a full
    // clear a logout -> login in the same tab with a different key/scope shows the previous
    // actor's sessions/messages/apiKeys/audit rows.
    clearActorState(queryClient);
  }, [setRole, setEngineType, setScoped, setApiKeyId, setDeniedPermissions]);

  const handleLogin = useCallback(
    (session: LoginSessionResult) => {
      authGenRef.current += 1;
      clearLegacyApiKeyStorage();
      const effectiveApiKeyId = session.apiKeyId ?? 'session';
      const nextRole = isUserRole(session.role) ? session.role : 'viewer';
      const nextScoped = session.scoped === true;
      const nextDeniedPermissions = session.deniedPermissions ?? [];
      actorRef.current = {
        apiKeyId: effectiveApiKeyId,
        role: nextRole,
        scoped: nextScoped,
        deniedPermissions: nextDeniedPermissions,
      };
      // The login page's POST /auth/session response already carried the role, scope, engine, and
      // apiKeyId, so no second round-trip is needed. An absent or unrecognized role falls back to
      // viewer, the least-privileged default.
      setRole(nextRole);
      setEngineType(session.engineType ?? null);
      setScoped(nextScoped);
      setApiKeyId?.(effectiveApiKeyId);
      setDeniedPermissions?.(nextDeniedPermissions);
      setHydratingSession(false);
      setLogoutIncomplete(false);
      setIsAuthenticated(true);
      broadcastAuthEvent({ type: 'login', apiKeyId: effectiveApiKeyId });
    },
    [setRole, setEngineType, setScoped, setApiKeyId, setDeniedPermissions],
  );

  const handleLogout = useCallback(async () => {
    const gen = ++authGenRef.current;
    setLogoutIncomplete(false);
    clearLocalSession();
    broadcastAuthEvent({ type: 'logout' });
    const result = await authApi.deleteSession();
    if (authGenRef.current !== gen) return;
    if (!result.ok) {
      setLogoutIncomplete(true);
    }
  }, [clearLocalSession]);

  const hydrateFromServer = useCallback(
    (clearOnFailure: boolean, refreshSocket = false) => {
      const gen = ++authGenRef.current;

      authApi
        .getSession()
        .then(async res => {
          const decision = resolveStartupValidation(res.status, await res.json().catch(() => null));
          // Ignore stale answers if the user already logged in or logged out while hydration was in flight.
          if (authGenRef.current !== gen) return;
          if (decision.action === 'logout') {
            if (clearOnFailure) {
              clearLocalSession();
            } else {
              setHydratingSession(false);
            }
          } else if (decision.action === 'role') {
            const prevActor = actorRef.current;
            const nextApiKeyId = decision.apiKeyId ?? getActiveApiKeyId() ?? 'session';
            const nextDeniedPermissions = decision.deniedPermissions ?? [];
            const hadPriorActor = prevActor.apiKeyId !== null || prevActor.role !== null;
            const actorChanged =
              hadPriorActor &&
              ((prevActor.apiKeyId !== null && prevActor.apiKeyId !== nextApiKeyId) ||
                (prevActor.role !== null && prevActor.role !== decision.role) ||
                prevActor.scoped !== decision.scoped ||
                JSON.stringify(prevActor.deniedPermissions) !== JSON.stringify(nextDeniedPermissions));
            if (actorChanged) {
              clearActorState(queryClient);
            }
            actorRef.current = {
              apiKeyId: nextApiKeyId,
              role: decision.role,
              scoped: decision.scoped,
              deniedPermissions: nextDeniedPermissions,
            };
            setRole(decision.role);
            setScoped(decision.scoped);
            setDeniedPermissions?.(nextDeniedPermissions);
            if (decision.engineType) setEngineType(decision.engineType);
            if (decision.apiKeyId) setApiKeyId?.(decision.apiKeyId);
            else if (!getActiveApiKeyId()) setApiKeyId?.('session');
            setHydratingSession(false);
            setIsAuthenticated(true);
            if (refreshSocket) bumpSessionEpoch?.();
          } else {
            setHydratingSession(false);
          }
        })
        .catch(() => {
          if (authGenRef.current !== gen) return;
          // Network failure (API unreachable): keep an already-hydrated session so a transient outage
          // at page reload doesn't eject the user, while an unauthenticated tab falls through to Login.
          setHydratingSession(false);
        });
    },
    [setRole, setEngineType, setScoped, setApiKeyId, setDeniedPermissions, bumpSessionEpoch, clearLocalSession],
  );

  // Hydrate and refresh the active browser session once at mount (covers both page reload and a
  // newly opened tab sharing the browser's HttpOnly session cookie).
  useEffect(() => {
    hydrateFromServer(hadSavedSession);
  }, [hadSavedSession, hydrateFromServer]);

  // Keep sibling tabs aligned on secret-free logout/login broadcasts (never sending secrets).
  useEffect(() => {
    return subscribeAuthEvents(event => {
      if (event.type === 'logout') {
        authGenRef.current += 1;
        setLogoutIncomplete(false);
        clearLocalSession();
        return;
      }
      if (event.type === 'login') {
        // Always clear local state and re-hydrate even when apiKeyId matches, because
        // POST /api/auth/session rotates and revokes the prior cookie session.
        setLogoutIncomplete(false);
        clearLocalSession();
        setHydratingSession(true);
        hydrateFromServer(true, true);
      }
    });
  }, [clearLocalSession, hydrateFromServer]);

  const loadingFallback = (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh' }}>
      <Loader2 className="animate-spin" size={32} />
    </div>
  );

  if (hydratingSession) {
    return loadingFallback;
  }

  if (!isAuthenticated) {
    return (
      <BrowserRouter>
        <Suspense fallback={loadingFallback}>
          <Routes>
            <Route
              path="/login"
              element={<Login onLogin={handleLogin} notice={logoutIncomplete ? t('login.logoutIncomplete') : undefined} />}
            />
            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    );
  }

  const canAccessPage = (path: DashboardPagePath) => canAccessDashboardPage(path, deniedPermissions);
  const candidateLandingPages: Array<{ path: DashboardPagePath; adminOnly?: boolean; unscopedOnly?: boolean }> = [
    { path: '/' },
    { path: '/sessions' },
    { path: '/chats' },
    { path: '/number-checker' },
    { path: '/webhooks' },
    { path: '/templates' },
    { path: '/api-keys', adminOnly: true, unscopedOnly: true },
    { path: '/message-tester' },
    { path: '/infrastructure', adminOnly: true, unscopedOnly: true },
    { path: '/plugins', adminOnly: true, unscopedOnly: true },
    { path: '/logs', adminOnly: true },
  ];
  const landingPath = candidateLandingPages.find(
    page => (!page.adminOnly || role === 'admin') && (!page.unscopedOnly || !scoped) && canAccessPage(page.path),
  )?.path;
  const refusedPageFallback = landingPath ? (
    <Navigate to={landingPath} replace />
  ) : (
    <div className="page-container" role="alert">
      {t('common.noDashboardAccess')}
    </div>
  );

  return (
    <ToastProvider key={apiKeyId ?? 'session'}>
      {/* Above the routes, so a bulk Number Checker run survives leaving its page; a logout unmounts it. */}
      <NumberCheckProvider>
        <BrowserRouter>
          <Suspense fallback={loadingFallback}>
            <Routes>
              <Route path="/login" element={<Navigate to={landingPath ?? '/'} replace />} />
              {canAccessPage('/embed/chat') && <Route path="/embed/chat" element={<EmbedChat />} />}
              <Route path="/" element={<Layout onLogout={handleLogout} userRole={role} />}>
                <Route index element={canAccessPage('/') ? <Dashboard /> : refusedPageFallback} />
                {canAccessPage('/sessions') && <Route path="sessions" element={<Sessions />} />}
                {canAccessPage('/chats') && <Route path="chats" element={<Chats />} />}
                {canAccessPage('/broadcast') && <Route path="broadcast" element={<Broadcast />} />}
                {canAccessPage('/jpm-swgc') && <Route path="jpm-swgc" element={<JpmSwgc />} />}
                {canAccessPage('/auto-broadcast') && <Route path="auto-broadcast" element={<AutoBroadcastPage />} />}
                {canAccessPage('/scheduler') && <Route path="scheduler" element={<SchedulerPage />} />}
                {canAccessPage('/autoreply') && <Route path="autoreply" element={<AutoReplyPage />} />}
                {canAccessPage('/number-checker') && <Route path="number-checker" element={<NumberChecker />} />}
                {canAccessPage('/webhooks') && <Route path="webhooks" element={<Webhooks />} />}
                {canAccessPage('/templates') && <Route path="templates" element={<Templates />} />}
                {role === 'admin' && !scoped && canAccessPage('/api-keys') && (
                  <Route path="api-keys" element={<ApiKeys />} />
                )}
                {role === 'admin' && canAccessPage('/logs') && <Route path="logs" element={<Logs />} />}
                {canAccessPage('/message-tester') && <Route path="message-tester" element={<MessageTester />} />}
                {role === 'admin' && !scoped && canAccessPage('/infrastructure') && (
                  <Route path="infrastructure" element={<Infrastructure />} />
                )}
                {role === 'admin' && !scoped && canAccessPage('/plugins') && (
                  <Route path="plugins" element={<Plugins />} />
                )}
                <Route path="*" element={refusedPageFallback} />
              </Route>
            </Routes>
          </Suspense>
        </BrowserRouter>
      </NumberCheckProvider>
    </ToastProvider>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <RoleProvider>
          <AppContent />
        </RoleProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
