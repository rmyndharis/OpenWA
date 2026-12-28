import { useCallback, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy } from 'lucide-react';
import { messageApi, type BatchMessageResult, type BatchStatus, type BatchStatusResponse } from '../services/api';
import { copyToClipboard } from '../utils/clipboard';

// Batch statuses that stop the progress polling (mirrors the backend BatchStatus enum).
const TERMINAL_BATCH_STATUSES: readonly BatchStatus[] = ['completed', 'cancelled', 'failed'];

// A cancel does not take back the message that is on its way, and only a later read tells how it ended. At one read
// every 2 s these go on past the 180 s that a send on whatsapp-web.js may take by default.
const READS_AFTER_CANCEL = 100;

// A row of the results table: what the gateway reports for a recipient, 'notSent' for one a stopped batch left out, or
// 'uncertain' for one whose message may have gone out all the same.
type BatchRow = Omit<BatchMessageResult, 'status'> & {
  status: BatchMessageResult['status'] | 'notSent' | 'uncertain';
};

/** The batch as last answered, and how many recipients had been tried when it turned out to be cancelled. */
type ShownBatch = BatchStatusResponse & { triedAtCancel?: number };

// A result is stored before it is counted, while a cancel answers the newest counts without results: the further of the
// two says how many recipients were tried.
const triedIn = ({ results, progress }: BatchStatusResponse): number =>
  Math.max(results.length, progress.sent + progress.failed);

function withAnswer(batch: ShownBatch, answer: Partial<BatchStatusResponse>): ShownBatch {
  const next = { ...batch, ...answer };
  const justCancelled = next.status === 'cancelled' && batch.status !== 'cancelled';
  return justCancelled ? { ...next, triedAtCancel: triedIn(next) } : next;
}

/** A batch as it was sent, since the form may be edited while it runs. */
export interface SentBatch {
  batchId: string;
  sessionId: string;
  /** In the order they were sent in. */
  recipients: string[];
  /** How many the gateway accepted: one chat written in two ways is sent to once. */
  total: number;
  stopOnError: boolean;
}

/** A batch as far as the page can tell: it runs, this key may no longer read it, or it is over. */
export type BatchState = 'running' | 'untracked' | 'ended';

interface BatchPanelProps {
  batch: SentBatch;
  /** Whether the key may read messages; without that a batch shows its Cancel alone. */
  canRead: boolean;
  readEveryMs: number;
  onState: (batchId: string, state: BatchState) => void;
}

/** One bulk batch: its progress, the result for every recipient, and its cancel. */
export function BatchPanel({ batch, canRead, readEveryMs, onState }: BatchPanelProps) {
  const { t } = useTranslation();
  const labelId = useId();
  const { batchId, sessionId, recipients, stopOnError } = batch;
  const [status, takeAnswer] = useReducer(withAnswer, {
    batchId,
    status: 'pending',
    progress: { total: batch.total, sent: 0, failed: 0, pending: batch.total, cancelled: 0 },
    results: [],
  });
  const [readsDone, setReadsDone] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const cancellingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [copyOutcome, setCopyOutcome] = useState<'copied' | 'failed' | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const show = useCallback(
    (answer: Partial<BatchStatusResponse> & { status: BatchStatus }) => {
      const ends = TERMINAL_BATCH_STATUSES.includes(answer.status);
      // The end of the batch takes its Cancel away, and the focus on that would fall to the page.
      if (ends && document.activeElement === cancelRef.current) panelRef.current?.focus({ preventScroll: true });
      takeAnswer(answer);
      if (ends) onState(batchId, 'ended');
    },
    [batchId, onState],
  );

  // A cancel suspends the reads, and one that was under way by then is dropped: it holds the batch as it was before.
  // A layout effect, so that the reads stop and start together with what is on screen.
  useLayoutEffect(() => {
    if (!canRead || readsDone || cancelling) return;
    let stopped = false;
    let inFlight = false;
    let readsLeft = READS_AFTER_CANCEL;
    const timer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const answer = await messageApi.getBatchStatus(sessionId, batchId);
        if (stopped) return;
        show(answer);
        const awaitsLastResult = answer.status === 'cancelled' && readsLeft-- > 0;
        if (TERMINAL_BATCH_STATUSES.includes(answer.status) && !awaitsLastResult) setReadsDone(true);
      } catch (err) {
        if (stopped) return;
        // A 404 (the batch or its session was deleted) or 403 (the key lost access) is permanent: stop
        // and say so. A transient failure (network blip, backend restart, 5xx, 408, 429) must not kill
        // progress tracking.
        const { status: code, message } = err as Error & { status?: number };
        if (code !== 404 && code !== 403) return;
        setReadsDone(true);
        setError(message);
        onState(batchId, code === 404 ? 'ended' : 'untracked');
      } finally {
        inFlight = false;
      }
    }, readEveryMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [canRead, readsDone, cancelling, readEveryMs, sessionId, batchId, show, onState]);

  const cancel = async () => {
    if (cancellingRef.current) return;
    cancellingRef.current = true;
    setCancelling(true);
    setError(null);
    try {
      show(await messageApi.cancelBatch(sessionId, batchId));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('messageTester.sendFailed'));
      // It had ended already, it is gone, or this key may not cancel it.
      if ([400, 403, 404].includes((err as { status?: number }).status ?? 0)) onState(batchId, 'ended');
    } finally {
      cancellingRef.current = false;
      setCancelling(false);
    }
  };

  const { results, progress } = status;
  const ended = TERMINAL_BATCH_STATUSES.includes(status.status);
  const percent =
    progress.total > 0
      ? Math.round(((progress.sent + progress.failed + progress.cancelled) / progress.total) * 100)
      : 0;
  const tried = triedIn(status);
  // A batch that failed with recipients left, and not at the error it was to stop at, was cut off (by a restart, say),
  // and the gateway cannot tell whether the message it was at by then went out. Nor can the answer to a cancel: the
  // first result that a later read adds is the one of that message, and nobody is left in doubt after it.
  const inDoubt =
    status.status === 'cancelled'
      ? tried === status.triedAtCancel
      : status.status === 'failed' && progress.pending > 0 && !(stopOnError && progress.failed > 0);
  const rows: BatchRow[] = results.map(result =>
    result.error?.outcomeUnknown ? { ...result, status: 'uncertain' } : result,
  );
  // The gateway reports whom it has tried, in the order of the batch, so the rest of the list still waits or, once the
  // batch has ended, gets nothing. A batch it made shorter (one chat written in two ways is sent to once) does not line
  // up with the list, so its rest is only counted.
  if (progress.total === recipients.length && (results.length > 0 || ended)) {
    const rest = !ended ? 'pending' : status.status === 'cancelled' ? 'cancelled' : 'notSent';
    rows.push(
      ...recipients
        .slice(tried)
        .map((chatId, i) => ({ chatId, status: inDoubt && i === 0 ? 'uncertain' : rest }) as const),
    );
  }
  const count = (wanted: BatchRow['status']) => rows.filter(row => row.status === wanted).length;
  const sent = Math.max(progress.sent, count('sent'));
  // The gateway counts a send without a clear outcome as failed.
  const failed = Math.max(
    progress.failed - results.filter(result => result.error?.outcomeUnknown).length,
    count('failed'),
  );
  const uncertain = count('uncertain');
  const left = progress.total - sent - failed - uncertain;
  const failedRecipients = rows.filter(row => row.status === 'failed').map(row => row.chatId);
  const copyFailedRecipients = async () => {
    setCopyOutcome((await copyToClipboard(failedRecipients.join('\n'))) ? 'copied' : 'failed');
    setTimeout(() => setCopyOutcome(null), 2000);
  };

  return (
    <div className="batch-status" role="group" aria-labelledby={labelId} ref={panelRef} tabIndex={-1}>
      <div className="detail-row" id={labelId}>
        <span className="detail-label">{t('messageTester.response.batchId')}</span>
        <span className="detail-value mono">{batchId}</span>
      </div>
      <div className="batch-status-row">
        <span className={`batch-badge ${status.status}`}>{t(`messageTester.batch.status.${status.status}`)}</span>
        {!ended && (
          // aria-disabled, not disabled, so the keyboard stays on the button until the cancel is answered.
          <button
            type="button"
            className="batch-cancel-btn"
            ref={cancelRef}
            onClick={cancel}
            aria-disabled={cancelling}
          >
            {cancelling ? t('messageTester.batch.cancelling') : t('messageTester.batch.cancel')}
          </button>
        )}
      </div>
      {canRead ? (
        <>
          <div className="batch-progress-bar">
            <div className="batch-progress-fill" style={{ width: `${percent}%` }} />
          </div>
          <div className="batch-progress-line">
            {t(ended ? 'messageTester.batch.progressEnded' : 'messageTester.batch.progress', {
              sent,
              failed,
              pending: left,
              notSent: left,
              total: progress.total,
            })}
            {uncertain > 0 && ` · ${t('messageTester.uncertainLabel')} (${uncertain})`}
          </div>
          {rows.length > 0 && (
            <div className="batch-results" tabIndex={0} role="region" aria-label={t('messageTester.batch.results')}>
              <table>
                <thead>
                  <tr>
                    <th>{t('messageTester.batch.recipient')}</th>
                    <th>{t('common.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={index}>
                      <td>
                        <code>{row.chatId}</code>
                      </td>
                      <td>
                        {row.status === 'uncertain' ? (
                          <span className="batch-row-uncertain">{t('messageTester.sendUncertain')}</span>
                        ) : (
                          <span className={`batch-badge ${row.status}`}>
                            {t(`messageTester.batch.status.${row.status}`)}
                          </span>
                        )}
                        {row.sentAt && <bdi>{new Date(row.sentAt).toLocaleTimeString()}</bdi>}
                        {row.error && <span className="batch-row-error">{row.error.message}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {failedRecipients.length > 0 && (
            <button type="button" className="browse-btn" onClick={copyFailedRecipients}>
              <Copy size={14} />
              {copyOutcome === 'copied'
                ? t('numberChecker.result.copied')
                : copyOutcome === 'failed'
                  ? t('common.copyFailed')
                  : t('messageTester.batch.copyFailedRecipients')}
            </button>
          )}
        </>
      ) : (
        <div className="batch-progress-line">{t('messageTester.batch.progressUnavailable')}</div>
      )}
      {error && <div className="batch-error">{error}</div>}
    </div>
  );
}
