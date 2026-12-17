import { Suspense, useEffect } from 'react';
import { lazyWithRetry as lazy } from '../utils/lazyWithRetry';
import { formatPhoneForDisplay } from '../utils/formatPhone';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Send, Webhook, Activity, Loader2 } from 'lucide-react';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import {
  useSessionsQuery,
  useSessionStatsQuery,
  useWebhooksQuery,
  useStopSessionMutation,
  useStatsOverviewQuery,
  useOnboardingQuery,
  useUiSettingsQuery,
} from '../hooks/queries';
import { isModuleEnabled } from '../utils/moduleVisibility';
import { PageHeader } from '../components/PageHeader';
import { OnboardingChecklistCard } from '../components/OnboardingChecklistCard';
import { ONBOARDING_REDIRECT_FLAG, shouldRedirectToOnboarding } from '../utils/onboarding';
import { useToast } from '../hooks/useToast';
import './Dashboard.css';
import { formatDateID } from '../utils/formatDateId';

// recharts is heavy (~150kB gzip); load the analytics section on demand so it never bloats the
// main/login bundle and only ships when the dashboard actually renders.
const DashboardCharts = lazy(() => import('../components/DashboardCharts').then(m => ({ default: m.DashboardCharts })));
const SendObservability = lazy(() =>
  import('../components/SendObservability').then(m => ({ default: m.SendObservability })),
);

export function Dashboard() {
  const { t } = useTranslation();
  const toast = useToast();
  useDocumentTitle(t('dashboard.title'));
  const navigate = useNavigate();
  const { data: sessions = [], isLoading: loadingSessions, error: sessionsError } = useSessionsQuery();
  const { data: stats } = useSessionStatsQuery();
  const { data: webhooks = [] } = useWebhooksQuery();
  // /stats/overview is ADMIN-only; for a non-admin key it 403s → overview stays undefined and the
  // message cards fall back to '—' without breaking the (un-gated) session cards.
  const { data: overview } = useStatsOverviewQuery();
  const stopMutation = useStopSessionMutation();
  const { data: onboardingProgress } = useOnboardingQuery();
  // Closing the Setup guide menu (module visibility) also stops the forced
  // redirect. Wait for the settings to load before deciding, so a closed
  // menu never redirects during the loading gap; a failed fetch falls back
  // to enabled, matching the sidebar.
  const uiSettingsQuery = useUiSettingsQuery();
  const onboardingEnabled =
    !uiSettingsQuery.isLoading && isModuleEnabled('onboarding', uiSettingsQuery.data?.enabledModules ?? null);

  // Gentle first-login redirect: a brand-new account (nothing settled yet) lands in the
  // setup wizard once per browser session; the checklist card below stays as the way back.
  useEffect(() => {
    if (!shouldRedirectToOnboarding(onboardingProgress, onboardingEnabled)) return;
    if (sessionStorage.getItem(ONBOARDING_REDIRECT_FLAG)) return;
    sessionStorage.setItem(ONBOARDING_REDIRECT_FLAG, '1');
    navigate('/onboarding');
  }, [onboardingProgress, onboardingEnabled, navigate]);
  const messagesToday = overview ? overview.messages.today.sent + overview.messages.today.received : '—';
  const totalMessages = overview ? overview.messages.sent + overview.messages.received : '—';
  const loading = loadingSessions;
  const error =
    sessionsError instanceof Error ? sessionsError.message : sessionsError ? t('dashboard.loadError') : null;
  const webhookCount = webhooks.length;

  const handleDisconnect = async (id: string) => {
    if (stopMutation.isPending) return;
    try {
      await stopMutation.mutateAsync(id);
    } catch (err) {
      toast.error(t('dashboard.disconnectError'), err instanceof Error ? err.message : undefined);
    }
  };

  const statsCards = [
    {
      // `stats.active` counts READY sessions (the /stats/overview definition); `stats.running`
      // is the engine count including initializing/qr_ready, shown as the detail line.
      label: t('dashboard.stats.activeSessions'),
      value: stats?.active ?? 0,
      icon: MessageSquare,
      detail: stats ? t('dashboard.stats.sessionsDetail', { running: stats.running, total: stats.total }) : undefined,
    },
    { label: t('dashboard.stats.messagesToday'), value: messagesToday, icon: Send },
    { label: t('dashboard.stats.webhooksConfigured'), value: webhookCount, icon: Webhook },
    { label: t('dashboard.stats.totalMessages'), value: totalMessages, icon: Activity },
  ];

  const formatLastActive = (date?: string | null) => {
    if (!date) return t('common.never');
    const diff = Date.now() - new Date(date).getTime();
    if (diff < 60000) return t('common.justNow');
    if (diff < 3600000) return t('common.minAgo', { count: Math.floor(diff / 60000) });
    if (diff < 86400000) return t('common.hoursAgo', { count: Math.floor(diff / 3600000) });
    return formatDateID(date);
  };

  const formatStatus = (status: string) => t(`sessionStatus.${status}`, { defaultValue: status });

  if (loading) {
    return (
      <div
        className="dashboard"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="dashboard" style={{ padding: '2rem' }}>
        <div
          style={{ background: 'rgba(239, 68, 68, 0.12)', padding: '1rem', borderRadius: '8px', color: 'var(--error)' }}
        >
          {t('dashboard.errorPrefix', { message: error })}
        </div>
      </div>
    );
  }

  return (
    <div className="dashboard">
      <PageHeader
        title={t('dashboard.title')}
        subtitle={t('dashboard.subtitle')}
        badge={
          <span className={`status-badge ${stats && stats.ready > 0 ? 'connected' : 'disconnected'}`}>
            {stats && stats.ready > 0 ? t('common.connected') : t('common.disconnected')}
          </span>
        }
      />

      <OnboardingChecklistCard />

      <div className="stats-grid">
        {statsCards.map(({ label, value, icon: Icon, detail }) => (
          <div key={label} className="stat-card">
            <Icon className="stat-watermark" />
            <div className="stat-header">
              <span className="stat-label">{label}</span>
              <Icon size={20} className="stat-icon" />
            </div>
            <div className="stat-value">{typeof value === 'number' ? value.toLocaleString() : value}</div>
            {detail && <div className="stat-detail">{detail}</div>}
          </div>
        ))}
      </div>

      <Suspense fallback={null}>
        <DashboardCharts />
      </Suspense>

      <Suspense fallback={null}>
        <SendObservability />
      </Suspense>

      <section className="sessions-section">
        <div className="section-header">
          <h2>{t('dashboard.sessionsOverview')}</h2>
          <span className="section-subtitle">
            {t('dashboard.showingSessions', { shown: sessions.length, total: stats?.total ?? 0 })}
          </span>
        </div>

        <div className="sessions-table">
          <div className="table-header">
            <span>{t('dashboard.columns.sessionId')}</span>
            <span>{t('dashboard.columns.phone')}</span>
            <span>{t('dashboard.columns.status')}</span>
            <span>{t('dashboard.columns.lastActive')}</span>
            <span>{t('dashboard.columns.actions')}</span>
          </div>
          {sessions.length === 0 ? (
            <div className="table-row" style={{ justifyContent: 'center', color: 'var(--text-muted)' }}>
              {t('dashboard.noSessions')}
            </div>
          ) : (
            sessions.map(session => (
              <div key={session.id} className="table-row">
                <div className="session-info-cell">
                  <span className="session-id">{session.id.substring(0, 12)}</span>
                  <span className="session-name" title={session.name}>
                    {session.name}
                  </span>
                </div>
                <span className="phone">{formatPhoneForDisplay(session.phone ?? '') ?? session.phone ?? '—'}</span>
                <span className={`status-pill ${session.status}`}>{formatStatus(session.status)}</span>
                <span className="last-active">{formatLastActive(session.lastActive)}</span>
                <div className="actions">
                  <button className="btn-sm" onClick={() => navigate('/sessions')}>
                    {t('dashboard.view')}
                  </button>
                  {['ready', 'initializing', 'qr_ready'].includes(session.status) && (
                    <button
                      className="btn-sm danger"
                      onClick={() => handleDisconnect(session.id)}
                      disabled={stopMutation.isPending}
                    >
                      {t('dashboard.disconnect')}
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
