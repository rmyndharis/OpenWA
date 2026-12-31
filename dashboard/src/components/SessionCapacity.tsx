import { useTranslation } from 'react-i18next';
import { Activity, AlertCircle, CheckCircle, RefreshCw } from 'lucide-react';
import type { SessionCapacity as Capacity } from '../utils/sessionCapacity';
import './SessionCapacity.css';

interface Props {
  capacity: Capacity | null;
  refused?: boolean;
  runningNames?: string[];
  canWrite: boolean;
  onManage?: () => void;
  manageLabel?: string;
  onRefresh: () => void;
  refreshing?: boolean;
}

/** Show the actual runtime slot count, not total saved sessions. No actions happen automatically. */
export function SessionCapacity({
  capacity,
  refused,
  runningNames = [],
  canWrite,
  onManage,
  manageLabel,
  onRefresh,
  refreshing,
}: Props) {
  const { t } = useTranslation();
  if (!capacity && !refused) return null;
  const full = capacity?.full ?? Boolean(refused);
  const StatusIcon = full ? AlertCircle : CheckCircle;
  return (
    <section className={`capacity-panel ${full ? 'capacity-full' : ''}`} aria-label={t('capacity.title')}>
      <div className="capacity-icon" aria-hidden="true">
        <Activity size={23} />
      </div>
      <div className="capacity-main">
        <div className="capacity-heading">
          <h2>{t('capacity.title')}</h2>
          <span className="capacity-state">
            <StatusIcon size={14} aria-hidden="true" />
            {t(full ? 'capacity.full' : 'capacity.available')}
          </span>
        </div>
        {capacity && (
          <div className="capacity-meter">
            <progress
              aria-label={t('capacity.title')}
              value={Math.min(capacity.used, capacity.limit)}
              max={capacity.limit}
            />
            <span className="capacity-count">
              {capacity.used} / {capacity.limit}
            </span>
          </div>
        )}
        <p>{t(full ? (canWrite ? 'capacity.stopToFree' : 'capacity.contactOperator') : 'capacity.localLimit')}</p>
        {runningNames.length > 0 && (
          <p className="capacity-running">
            <strong>{t('capacity.running')}:</strong> {runningNames.join(', ')}
          </p>
        )}
      </div>
      <div className="capacity-actions">
        <button className="btn-secondary" type="button" onClick={onRefresh} disabled={refreshing}>
          <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
          {t('common.refresh')}
        </button>
        {onManage && (
          <button className="btn-primary" type="button" onClick={onManage}>
            {manageLabel ?? t('capacity.manage')}
          </button>
        )}
      </div>
    </section>
  );
}
