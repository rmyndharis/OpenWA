import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { AlertCircle, Loader2 } from 'lucide-react';
import { wordReadError } from '../../utils/timeoutText';

interface ChatsStatusGateProps {
  connectionFailed: boolean;
  onReconnect: () => void;
  chatsFailure: string | null;
  loadingChats: boolean;
  onRetryChats: () => void;
  loadingSessions: boolean;
  sessionsFailure: string | null;
  onRetrySessions: () => void;
  hasSessions: boolean;
  children: ReactNode;
}

export function ChatsStatusGate({
  connectionFailed,
  onReconnect,
  chatsFailure,
  loadingChats,
  onRetryChats,
  loadingSessions,
  sessionsFailure,
  onRetrySessions,
  hasSessions,
  children,
}: ChatsStatusGateProps) {
  const { t } = useTranslation();

  return (
    <>
      {connectionFailed && (
        <div className="chats-reconnect-banner" role="alert">
          <AlertCircle size={16} />
          <span>{t('common.disconnected')}</span>
          <button className="btn-secondary" onClick={onReconnect}>
            {t('common.refresh')}
          </button>
        </div>
      )}

      {chatsFailure !== null && !loadingChats && (
        <div className="chats-reconnect-banner" role="alert">
          <AlertCircle size={16} />
          <span>
            {t('chats.errors.loadChats')}
            {chatsFailure && ` (${wordReadError(chatsFailure, t)})`}
          </span>
          <button className="btn-secondary" onClick={onRetryChats}>
            {t('common.retry')}
          </button>
        </div>
      )}

      {loadingSessions ? (
        <div className="chats-loading-container">
          <Loader2 className="animate-spin" size={32} />
          <p>{t('common.loading')}</p>
        </div>
      ) : sessionsFailure !== null ? (
        <div className="chats-error-state" role="alert">
          <AlertCircle size={48} className="text-warn" />
          <h3>{t('chats.errors.loadSessions')}</h3>
          {sessionsFailure && <p>{wordReadError(sessionsFailure, t)}</p>}
          <button className="btn-secondary" onClick={onRetrySessions}>
            {t('common.retry')}
          </button>
        </div>
      ) : !hasSessions ? (
        <div className="chats-error-state">
          <AlertCircle size={48} className="text-warn" />
          <h3>{t('chats.noSessionsTitle')}</h3>
          <p>
            <Trans i18nKey="chats.noSessionsDesc">
              Please connect a WhatsApp session from the <strong>Sessions</strong> menu first to use the chat feature.
            </Trans>
          </p>
        </div>
      ) : (
        children
      )}
    </>
  );
}
