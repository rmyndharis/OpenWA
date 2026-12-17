import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Circle, Rocket, SkipForward, X } from 'lucide-react';
import { useOnboardingQuery, useUiSettingsQuery, useUpdateOnboardingMutation } from '../hooks/queries';
import { isModuleEnabled } from '../utils/moduleVisibility';
import { shouldShowOnboardingPrompts, type OnboardingStepStatus } from '../utils/onboarding';
import './OnboardingChecklistCard.css';

function statusIcon(status: OnboardingStepStatus) {
  if (status === 'done') return <CheckCircle2 size={18} className="obc-status-done" />;
  if (status === 'skipped') return <SkipForward size={18} className="obc-status-skipped" />;
  return <Circle size={18} className="obc-status-pending" />;
}

/**
 * Dashboard setup checklist: prominent while onboarding is incomplete, gone once completed
 * or dismissed (reopenable from the Setup guide nav entry). Progress comes from the API, so
 * it survives refreshes and reflects steps finished outside the wizard.
 */
export function OnboardingChecklistCard() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data: progress } = useOnboardingQuery();
  const updateMutation = useUpdateOnboardingMutation();
  // Closing the Setup guide menu (module visibility) hides this card too.
  // While the settings load we don't know yet, so stay hidden rather than
  // flash a card the admin turned off; a failed fetch falls back to enabled.
  const uiSettingsQuery = useUiSettingsQuery();
  const onboardingEnabled =
    !uiSettingsQuery.isLoading && isModuleEnabled('onboarding', uiSettingsQuery.data?.enabledModules ?? null);

  if (!shouldShowOnboardingPrompts(progress, onboardingEnabled) || !progress) return null;

  return (
    <section className="obc-card" aria-label={t('onboarding.title')}>
      <div className="obc-head">
        <span className="obc-title">
          <Rocket size={20} /> {t('onboarding.card.title')}
        </span>
        <button
          type="button"
          className="obc-dismiss"
          aria-label={t('onboarding.dismiss')}
          onClick={() => void updateMutation.mutateAsync({ dismissed: true }).catch(() => undefined)}
        >
          <X size={16} />
        </button>
      </div>
      <p className="obc-desc">{t('onboarding.card.description')}</p>
      <div
        className="obc-progress-bar"
        role="progressbar"
        aria-valuenow={progress.percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="obc-progress-fill" style={{ width: `${progress.percent}%` }} />
      </div>
      <ul className="obc-steps">
        {progress.steps.map(step => (
          <li key={step.key} className="obc-step">
            {statusIcon(step.status)}
            <span className={step.status === 'pending' ? '' : 'obc-step-settled'}>
              {t(`onboarding.steps.${step.key}.title`)}
            </span>
            <span className="obc-step-status">{t(`onboarding.status.${step.status}`)}</span>
          </li>
        ))}
      </ul>
      <button type="button" className="btn-primary" onClick={() => navigate('/onboarding')}>
        {t('onboarding.card.cta')}
      </button>
    </section>
  );
}
