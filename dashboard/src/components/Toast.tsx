import { useState, useCallback, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, XCircle, AlertCircle, Info, X } from 'lucide-react';
import { ToastActionsContext, ToastContext, type Toast } from '../hooks/useToast';
import { REQUEST_TIMEOUT_MESSAGE } from '../services/api';
import './Toast.css';

// A toast id needs no cryptographic strength; crypto.randomUUID is undefined over plain HTTP on a LAN IP.
const createToastId = (): string => crypto.randomUUID?.() ?? `t-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// De-dupe sentinel for the "backend unreachable" toast. Kept separate from the displayed title so
// translating the title never silently breaks the de-dupe.
const CONNECTION_LOST_DEDUPE_KEY = 'connection-lost';

interface ToastProviderProps {
  children: ReactNode;
}

export function ToastProvider({ children }: ToastProviderProps) {
  const { t } = useTranslation();
  const [toasts, setToasts] = useState<Toast[]>([]);

  const removeToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const addToast = useCallback(
    (toast: Omit<Toast, 'id'>) => {
      const id = createToastId();
      const newToast = { ...toast, id };
      setToasts(prev => [...prev, newToast]);

      // Auto-remove after duration
      const duration = toast.duration ?? 4000;
      if (duration > 0) {
        setTimeout(() => removeToast(id), duration);
      }
    },
    [removeToast],
  );

  const success = useCallback(
    (title: string, message?: string) => {
      addToast({ type: 'success', title, message });
    },
    [addToast],
  );

  const error = useCallback(
    (heading: string, message?: string) => {
      // Many pages put the reason into the title, so it is worded there too.
      const worded = (text: string) => text.replace(REQUEST_TIMEOUT_MESSAGE, () => t('toast.requestTimeout'));
      const title = worded(heading);
      const detail = message && worded(message);
      // Browser fetch rejections: Chromium 'Failed to fetch', Firefox 'NetworkError ...', WebKit exactly
      // 'Load failed' (compared whole, so 'download failed ...' keeps its own toast). A proxy answering
      // 502/503 with a non-JSON body surfaces as exactly 'HTTP <status>' (see handleErrorResponse). A 504
      // keeps its own toast: the proxy reached the backend and stopped waiting, so the request (an import,
      // a restart) may still be running and the caller's title says which one.
      const m = detail?.toLowerCase().trim() ?? '';
      const tl = title.toLowerCase().trim();
      const isConnectionError =
        m.includes('failed to fetch') ||
        m.includes('networkerror') ||
        m === 'load failed' ||
        /^http 50[23]$/.test(m) ||
        tl.includes('failed to fetch') ||
        tl.includes('networkerror') ||
        tl === 'load failed';

      if (isConnectionError) {
        // De-dupe on the stable key (not the translated title) so a downed backend shows one toast.
        // The auto-dismiss timer is scheduled OUTSIDE the updater: state updaters must be
        // side-effect-free (React Strict Mode runs them twice, which would schedule two timers).
        // If this is a duplicate the id is never committed, so removeToast(id) later is a harmless no-op.
        const id = createToastId();
        setToasts(prev =>
          prev.some(t => t.dedupeKey === CONNECTION_LOST_DEDUPE_KEY)
            ? prev
            : [
                ...prev,
                {
                  id,
                  type: 'error',
                  dedupeKey: CONNECTION_LOST_DEDUPE_KEY,
                  title: t('toast.connectionLost.title'),
                  message: t('toast.connectionLost.message'),
                  duration: 6000,
                },
              ],
        );
        setTimeout(() => removeToast(id), 6000);
        return;
      }
      addToast({ type: 'error', title, message: detail, duration: 6000 });
    },
    [addToast, removeToast, t],
  );

  const warning = useCallback(
    (title: string, message?: string) => {
      addToast({ type: 'warning', title, message });
    },
    [addToast],
  );

  const info = useCallback(
    (title: string, message?: string) => {
      addToast({ type: 'info', title, message });
    },
    [addToast],
  );

  const actionsValue = useMemo(
    () => ({ addToast, removeToast, success, error, warning, info }),
    [addToast, removeToast, success, error, warning, info],
  );
  const value = useMemo(() => ({ toasts, ...actionsValue }), [toasts, actionsValue]);

  return (
    <ToastActionsContext.Provider value={actionsValue}>
      <ToastContext.Provider value={value}>
        {children}
        <ToastContainer toasts={toasts} removeToast={removeToast} />
      </ToastContext.Provider>
    </ToastActionsContext.Provider>
  );
}

const icons = {
  success: CheckCircle,
  error: XCircle,
  warning: AlertCircle,
  info: Info,
};

interface ToastContainerProps {
  toasts: Toast[];
  removeToast: (id: string) => void;
}

function ToastContainer({ toasts, removeToast }: ToastContainerProps) {
  const { t } = useTranslation();
  return (
    // Persistent live region so screen readers announce toasts as they appear.
    <div className="toast-container" role="region" aria-live="polite" aria-atomic="false">
      {toasts.map(toast => {
        const Icon = icons[toast.type];
        return (
          <div
            key={toast.id}
            className={`toast toast-${toast.type}`}
            role={toast.type === 'error' || toast.type === 'warning' ? 'alert' : 'status'}
          >
            <Icon className="toast-icon" size={20} />
            <div className="toast-content">
              <div className="toast-title">{toast.title}</div>
              {toast.message && <div className="toast-message">{toast.message}</div>}
            </div>
            <button className="toast-close" onClick={() => removeToast(toast.id)} aria-label={t('common.close')}>
              <X size={16} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
