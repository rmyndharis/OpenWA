import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  Search,
  Filter,
  Loader2,
  FileText,
  AlertCircle,
  RotateCcw,
  Trash2,
  Eye,
  X,
  Copy,
  Download,
} from 'lucide-react';
import { messageApi, type ChatMessage } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useWebSocket } from '../hooks/useWebSocket';
import { nextReconnectState } from '../utils/reconnectState';
import {
  useSessionsQuery,
  useMessageHistoryQuery,
  useResendMessageMutation,
  useResendBulkMutation,
  useClearHistoryMutation,
} from '../hooks/queries';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { PageHeader } from '../components/PageHeader';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { CustomSelect } from '../components/CustomSelect';
import { pageWindow } from '../utils/pageWindow';
import { shortJid } from '../utils/formatJid';
import { formatPhoneForDisplay } from '../utils/formatPhone';
import './MessagesHistory.css';
import { formatDateTimeID } from '../utils/formatDateId';

const STATUSES = ['pending', 'sent', 'delivered', 'read', 'failed'] as const;
const DIRECTIONS = ['incoming', 'outgoing'] as const;
const SEARCH_DEBOUNCE_MS = 350;
/** The export stream can stall on a database hiccup; without a deadline the button spins forever. */
const EXPORT_TIMEOUT_MS = 180_000;

const dateToIso = (date: string, endOfDay = false) =>
  new Date(`${date}T${endOfDay ? '23:59:59.999' : '00:00:00'}`).toISOString();

interface ClearHistoryFilters {
  status?: string;
  direction?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
}

type BulkAction = 'resend' | 'delete';

export function MessagesHistory() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('messagesHistory.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const { data: allSessions = [] } = useSessionsQuery();
  const [sessionId, setSessionId] = useState('');

  // Filters (server-side).
  const [statusFilter, setStatusFilter] = useState('all');
  const [directionFilter, setDirectionFilter] = useState('all');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);
  const [confirmClear, setConfirmClear] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Multi-select across pages (row ids are stable UUIDs) + detail drawer + bulk confirm.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Detail drawer target by id only: the rendered message is derived live from the fresh list
  // below, so ack/edit/revoke/reaction updates arriving over WS show in the open drawer instead
  // of a click-time snapshot (RISIKO-2.3).
  const [detailId, setDetailId] = useState<string | null>(null);
  const [confirmBulk, setConfirmBulk] = useState<BulkAction | null>(null);

  const limit = 25;

  // Default to the first session the account can see, so the page opens useful rather than empty.
  useEffect(() => {
    if (!sessionId && allSessions.length > 0) {
      setSessionId(allSessions[0].id);
    }
  }, [sessionId, allSessions]);

  // Debounce the free-text search so a keystroke doesn't fire a request per character.
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      if (searchDraft !== searchQuery) {
        setSearchQuery(searchDraft);
        setPage(1);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(debounceRef.current);
  }, [searchDraft, searchQuery]);

  const startIso = startDate ? dateToIso(startDate) : undefined;
  const endIso = endDate ? dateToIso(endDate, true) : undefined;

  const { data, isLoading, isError } = useMessageHistoryQuery(sessionId, {
    status: statusFilter !== 'all' ? statusFilter : undefined,
    direction: directionFilter !== 'all' ? directionFilter : undefined,
    search: searchQuery || undefined,
    startDate: startIso,
    endDate: endIso,
    page,
    limit,
  });

  const messages: ChatMessage[] = data?.messages ?? [];
  const detail: ChatMessage | null = detailId ? (messages.find(m => m.id === detailId) ?? null) : null;
  const total: number = data?.total ?? 0;
  const totalPages = Math.ceil(total / limit);

  useEffect(() => {
    if (!isLoading && totalPages > 0 && page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages, isLoading]);

  const queryClient = useQueryClient();

  // Refresh the page live when WhatsApp traffic lands: the query has staletime (15s) but no polling,
  // so without an invalidation signal the table would stay frozen even as new rows are stored.
  const refreshHistory = useCallback(
    (event: { sessionId: string }) => {
      if (event.sessionId === sessionId) {
        void queryClient.invalidateQueries({ queryKey: ['messageHistory', sessionId] });
      }
    },
    [queryClient, sessionId],
  );

  const { isConnected, connectionFailed, reconnect, subscribe, unsubscribe } = useWebSocket({
    onMessage: refreshHistory,
    onMessageAck: refreshHistory,
    onMessageRevoked: refreshHistory,
    onMessageEdited: refreshHistory,
    onMessageReaction: refreshHistory,
  });

  useEffect(() => {
    if (sessionId && isConnected) {
      subscribe(sessionId, [
        'message.received',
        'message.sent',
        'message.ack',
        'message.revoked',
        'message.edited',
        'message.reaction',
        'message.persisted',
      ]);
      return () => unsubscribe(sessionId);
    }
  }, [sessionId, isConnected, subscribe, unsubscribe]);

  // A transient WebSocket gap means message events were missed while disconnected. On a reconnect
  // (isConnected false→true after a prior connect), invalidate so the table catches up on rows the
  // gap hid (utils/reconnectState).
  const reconnectHadConnected = useRef(false);
  const reconnectWasDisconnected = useRef(false);
  useEffect(() => {
    const decision = nextReconnectState({
      isConnected,
      hadConnected: reconnectHadConnected.current,
      wasDisconnected: reconnectWasDisconnected.current,
    });
    reconnectHadConnected.current = decision.hadConnected;
    reconnectWasDisconnected.current = decision.wasDisconnected;
    if (decision.invalidate && sessionId) {
      void queryClient.invalidateQueries({ queryKey: ['messageHistory', sessionId] });
      // The session picker rides the same gap: statuses/names may have moved while disconnected.
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    }
  }, [isConnected, sessionId, queryClient]);

  const resendMutation = useResendMessageMutation(sessionId);
  const resendBulkMutation = useResendBulkMutation(sessionId);
  const clearMutation = useClearHistoryMutation(sessionId);
  const bulkBusy = clearMutation.isPending || resendBulkMutation.isPending;

  const resetFilters = () => {
    setStatusFilter('all');
    setDirectionFilter('all');
    setStartDate('');
    setEndDate('');
    setSearchDraft('');
    setSearchQuery('');
    setPage(1);
    setConfirmClear(false);
  };

  const switchSession = (value: string) => {
    setSessionId(value);
    setPage(1);
    setConfirmClear(false);
    setConfirmBulk(null);
    setSelectedIds(new Set());
    setDetailId(null);
  };

  const activeFilters: ClearHistoryFilters = {
    status: statusFilter !== 'all' ? statusFilter : undefined,
    direction: directionFilter !== 'all' ? directionFilter : undefined,
    search: searchQuery || undefined,
    startDate: startIso,
    endDate: endIso,
  };

  const handleResend = (message: ChatMessage) => {
    if (!canWrite || message.direction !== 'outgoing' || message.type !== 'text' || !message.body) return;
    resendMutation.mutate(
      { chatId: message.chatId, text: message.body },
      {
        onSuccess: () => toast.success(t('messagesHistory.toasts.resent')),
        onError: () => toast.error(t('messagesHistory.toasts.resendError')),
      },
    );
  };

  const handleDeleteRow = (message: ChatMessage) => {
    if (!canWrite || clearMutation.isPending) return;
    clearMutation.mutate(
      { ids: [message.id] },
      {
        onSuccess: result => {
          toast.success(t('messagesHistory.toasts.clearDone', { count: result.deleted }));
          setSelectedIds(prev => {
            if (!prev.has(message.id)) return prev;
            const next = new Set(prev);
            next.delete(message.id);
            return next;
          });
          if (detailId === message.id) setDetailId(null);
        },
        onError: () => toast.error(t('messagesHistory.toasts.deleteError')),
      },
    );
  };

  const handleClearFiltered = () => {
    if (!canWrite) {
      setConfirmClear(false);
      return;
    }
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    clearMutation.mutate(activeFilters, {
      onSuccess: result => {
        toast.success(t('messagesHistory.toasts.clearDone', { count: result.deleted }));
        setSelectedIds(new Set());
        setPage(1);
      },
      onError: () => toast.error(t('messagesHistory.toasts.deleteError')),
    });
  };

  // ── Export ──
  // The server streams the file, so this stays a single request (and a flat-memory read) no matter
  // how many rows the filters match: a browser-side page walk would be ~400 requests on a 38k-row
  // session and hold every row in the tab.
  const handleExport = async () => {
    if (!sessionId || exporting || total === 0) return;
    setExporting(true);
    const controller = new AbortController();
    const deadline = window.setTimeout(() => controller.abort(), EXPORT_TIMEOUT_MS);
    try {
      const blob = await messageApi.exportHistory(sessionId, activeFilters, {
        format: 'xlsx',
        lang: i18n.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        signal: controller.signal,
      });
      // A workbook is a ZIP, so it must start with "PK". Anything else is an error page or a
      // truncated stream — saving it would hand the user an .xlsx that opens blank.
      const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
      if (blob.size < 4 || magic[0] !== 0x50 || magic[1] !== 0x4b) {
        throw new Error(t('messagesHistory.toasts.exportInvalidFile'));
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${exportFilename(sessionName ?? 'riwayat-pesan')}.xlsx`;
      anchor.click();
      // Revoke late: the browser reads the blob URL asynchronously after click(), so revoking
      // synchronously truncates the download.
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast.success(t('messagesHistory.toasts.exported'));
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      toast.error(
        t(aborted ? 'messagesHistory.toasts.exportTimeout' : 'messagesHistory.toasts.exportError'),
        error instanceof Error && !aborted ? error.message : undefined,
      );
    } finally {
      window.clearTimeout(deadline);
      setExporting(false);
    }
  };

  // ── Multi-select ──
  const toggleSelect = (id: string) => {
    setConfirmBulk(null);
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const pageIds = messages.map(m => m.id);
  const allPageSelected = pageIds.length > 0 && pageIds.every(id => selectedIds.has(id));
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate =
        selectedIds.size > 0 && !allPageSelected && pageIds.some(id => selectedIds.has(id));
    }
  });

  const toggleSelectPage = () => {
    setConfirmBulk(null);
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (allPageSelected) pageIds.forEach(id => next.delete(id));
      else pageIds.forEach(id => next.add(id));
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
    setConfirmBulk(null);
  };

  // ── Bulk actions (selection) ──
  const handleBulkDelete = () => {
    if (!canWrite || selectedIds.size === 0 || bulkBusy) return;
    if (confirmBulk !== 'delete') {
      setConfirmBulk('delete');
      return;
    }
    setConfirmBulk(null);
    clearMutation.mutate(
      { ids: [...selectedIds] },
      {
        onSuccess: result => {
          toast.success(t('messagesHistory.toasts.clearDone', { count: result.deleted }));
          setSelectedIds(new Set());
          if (detailId && selectedIds.has(detailId)) setDetailId(null);
        },
        onError: () => toast.error(t('messagesHistory.toasts.deleteError')),
      },
    );
  };

  const handleBulkResend = () => {
    if (!canWrite || selectedIds.size === 0 || bulkBusy) return;
    if (confirmBulk !== 'resend') {
      setConfirmBulk('resend');
      return;
    }
    setConfirmBulk(null);
    resendBulkMutation.mutate([...selectedIds], {
      onSuccess: result => {
        if (result.sent > 0 && result.failed === 0 && result.skipped === 0) {
          toast.success(t('messagesHistory.toasts.resentBulk', { count: result.sent }));
        } else if (result.sent > 0) {
          toast.success(
            t('messagesHistory.toasts.resentBulkPartial', {
              sent: result.sent,
              skipped: result.skipped,
              failed: result.failed,
            }),
          );
        } else {
          toast.error(t('messagesHistory.toasts.resendError'));
        }
        setSelectedIds(new Set());
      },
      onError: () => toast.error(t('messagesHistory.toasts.resendError')),
    });
  };

  // ── Detail drawer ──
  const openDetail = (message: ChatMessage) => {
    setDetailId(message.id);
  };
  const closeDetail = () => setDetailId(null);

  useEffect(() => {
    if (!detailId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDetailId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detailId]);

  const copyDetailBody = async () => {
    if (!detail?.body) return;
    try {
      await navigator.clipboard.writeText(detail.body);
      toast.success(t('messagesHistory.toasts.copied'));
    } catch {
      toast.error(t('messagesHistory.toasts.copyError'));
    }
  };

  const canResend = (message: ChatMessage) =>
    canWrite && message.direction === 'outgoing' && message.type === 'text' && !!message.body;

  const bodyLabel = (message: ChatMessage) => {
    if (message.body) return message.body;
    if (message.type && message.type !== 'text') return `[${message.type}]`;
    return '—';
  };

  const formatTimestamp = (date: string) => formatDateTimeID(date);

  const selectedCount = selectedIds.size;
  const sessionName = allSessions.find(s => s.id === sessionId)?.name;
  const detailSessionName = sessionName;

  return (
    <div className="messages-history-page">
      <PageHeader title={t('messagesHistory.title')} subtitle={t('messagesHistory.subtitle')} />

      {connectionFailed && <ConnectionBanner onReconnect={reconnect} />}

      {isError && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('dashboard.loadError')}</span>
        </div>
      )}

      <div className="filters-bar">
        <div className="filter-group session-filter">
          <span className="filter-label">{t('messagesHistory.session')}</span>
          <CustomSelect
            value={sessionId}
            onChange={switchSession}
            options={allSessions.map(s => ({
              value: s.id,
              label: `${s.name} (${formatPhoneForDisplay(s.phone ?? '') ?? s.phone ?? t('messagesHistory.sessionPhoneNone')})`,
            }))}
          />
        </div>

        <div className="filter-group">
          <Filter size={16} />
          <CustomSelect
            value={statusFilter}
            onChange={value => {
              setStatusFilter(value);
              setPage(1);
              setConfirmClear(false);
            }}
            options={[
              { value: 'all', label: t('messagesHistory.all') },
              ...STATUSES.map(s => ({ value: s, label: t(`messagesHistory.statuses.${s}`) })),
            ]}
          />
        </div>

        <div className="filter-group">
          <span className="filter-label">{t('messagesHistory.direction')}</span>
          <CustomSelect
            value={directionFilter}
            onChange={value => {
              setDirectionFilter(value);
              setPage(1);
              setConfirmClear(false);
            }}
            options={[
              { value: 'all', label: t('messagesHistory.all') },
              ...DIRECTIONS.map(d => ({ value: d, label: t(`messagesHistory.directions.${d}`) })),
            ]}
          />
        </div>

        <div className="filter-group date-filter">
          <span className="filter-label">{t('messagesHistory.from')}</span>
          <input
            type="date"
            value={startDate}
            onChange={e => {
              setStartDate(e.target.value);
              setPage(1);
              setConfirmClear(false);
            }}
          />
        </div>

        <div className="filter-group date-filter">
          <span className="filter-label">{t('messagesHistory.to')}</span>
          <input
            type="date"
            value={endDate}
            onChange={e => {
              setEndDate(e.target.value);
              setPage(1);
              setConfirmClear(false);
            }}
          />
        </div>

        <div className="search-input">
          <Search size={18} />
          <input
            type="text"
            placeholder={t('messagesHistory.searchPlaceholder')}
            value={searchDraft}
            onChange={e => setSearchDraft(e.target.value)}
          />
        </div>
      </div>

      <div className="bulk-bar">
        <span className="total-count">
          {selectedCount > 0
            ? t('messagesHistory.selected', { selected: selectedCount, total })
            : t('messagesHistory.total', { total })}
        </span>
        <div className="bulk-actions">
          <button
            className="btn-secondary"
            onClick={handleExport}
            disabled={exporting || total === 0}
            title={t('messagesHistory.hints.export')}
          >
            {exporting ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
            {exporting ? t('messagesHistory.actions.exporting') : t('messagesHistory.actions.export')}
          </button>
          {canWrite && (
            <>
              {selectedCount > 0 && (
                <>
                  <button className="reset-filters" onClick={clearSelection}>
                    {t('messagesHistory.actions.clearSelection')}
                  </button>
                  <button
                    className={`btn-secondary ${confirmBulk === 'resend' ? 'confirming warn' : ''}`}
                    onClick={handleBulkResend}
                    disabled={bulkBusy || resendMutation.isPending}
                    title={t('messagesHistory.hints.resendBulk')}
                  >
                    {resendBulkMutation.isPending ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <RotateCcw size={16} />
                    )}
                    {resendBulkMutation.isPending
                      ? t('messagesHistory.actions.resending')
                      : confirmBulk === 'resend'
                        ? t('messagesHistory.actions.confirmResend', { count: selectedCount })
                        : t('messagesHistory.actions.resendSelected', { count: selectedCount })}
                  </button>
                  <button
                    className={`btn-secondary ${confirmBulk === 'delete' ? 'confirming' : ''}`}
                    onClick={handleBulkDelete}
                    disabled={bulkBusy}
                    title={t('messagesHistory.hints.deleteBulk')}
                  >
                    {clearMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                    {clearMutation.isPending
                      ? t('messagesHistory.actions.deleting')
                      : confirmBulk === 'delete'
                        ? t('messagesHistory.actions.confirmDeleteSelected', { count: selectedCount })
                        : t('messagesHistory.actions.deleteSelected', { count: selectedCount })}
                  </button>
                </>
              )}
              <button className="reset-filters" onClick={resetFilters} disabled={!hasFilters(activeFilters)}>
                {t('messagesHistory.actions.reset')}
              </button>
              <button
                className={`btn-secondary ${confirmClear ? 'confirming' : ''}`}
                onClick={handleClearFiltered}
                disabled={total === 0 || bulkBusy || resendMutation.isPending}
              >
                {clearMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                {clearMutation.isPending
                  ? t('messagesHistory.actions.clearing')
                  : confirmClear
                    ? t('messagesHistory.actions.confirmClear')
                    : t('messagesHistory.actions.clearFiltered')}
              </button>
            </>
          )}
        </div>
      </div>

      {isLoading ? (
        <div className="history-loading">
          <Loader2 className="animate-spin" size={32} />
        </div>
      ) : (
        <div className="history-table-container">
          <div className={`history-table${canWrite ? ' with-select' : ''}`}>
            <div className="table-row header">
              {canWrite && (
                <span className="select-cell">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    checked={allPageSelected}
                    onChange={toggleSelectPage}
                    aria-label={t('messagesHistory.columns.selectPage')}
                    disabled={messages.length === 0}
                  />
                </span>
              )}
              <span>{t('messagesHistory.columns.time')}</span>
              <span>{t('messagesHistory.columns.target')}</span>
              <span>{t('messagesHistory.columns.type')}</span>
              <span>{t('messagesHistory.columns.message')}</span>
              <span>{t('messagesHistory.columns.direction')}</span>
              <span>{t('messagesHistory.columns.status')}</span>
              <span>{t('messagesHistory.columns.actions')}</span>
            </div>
            {messages.length === 0 ? (
              <div className="empty-table-state">
                <FileText size={48} strokeWidth={1} />
                <h3>{t('messagesHistory.empty.title')}</h3>
                <p>{t('messagesHistory.empty.description')}</p>
              </div>
            ) : (
              messages.map(message => (
                <div
                  key={message.id}
                  className={`table-row${selectedIds.has(message.id) ? ' selected' : ''}`}
                  onClick={e => {
                    if ((e.target as HTMLElement).closest('button, input, a')) return;
                    openDetail(message);
                  }}
                >
                  {canWrite && (
                    <span className="select-cell">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(message.id)}
                        onChange={() => toggleSelect(message.id)}
                        aria-label={t('messagesHistory.columns.selectRow', { id: message.id })}
                      />
                    </span>
                  )}
                  <span className="timestamp">{formatTimestamp(message.createdAt)}</span>
                  <span className="target" title={message.chatId}>
                    {shortJid(message.chatId)}
                  </span>
                  <span className="type-badge">{message.type}</span>
                  <span className="body">{bodyLabel(message)}</span>
                  <span className={`direction-badge ${message.direction}`}>
                    {t(`messagesHistory.directions.${message.direction}`)}
                  </span>
                  <span>
                    <span className={`status-badge ${message.status}`}>
                      {t(`messagesHistory.statuses.${message.status}`)}
                    </span>
                  </span>
                  <span className="actions-cell">
                    <button
                      className="icon-btn"
                      title={t('messagesHistory.actions.view')}
                      onClick={() => openDetail(message)}
                    >
                      <Eye size={16} />
                    </button>
                    {canWrite && (
                      <>
                        <button
                          className="icon-btn"
                          title={t('messagesHistory.actions.resend')}
                          disabled={!canResend(message) || resendMutation.isPending}
                          onClick={() => handleResend(message)}
                        >
                          <RotateCcw size={16} />
                        </button>
                        <button
                          className="icon-btn danger"
                          title={t('messagesHistory.actions.delete')}
                          disabled={clearMutation.isPending}
                          onClick={() => handleDeleteRow(message)}
                        >
                          <Trash2 size={16} />
                        </button>
                      </>
                    )}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {totalPages > 1 && (
        <div className="pagination">
          <button disabled={page === 1} onClick={() => setPage(p => p - 1)}>
            {t('common.previous')}
          </button>
          <span className="page-numbers">
            {pageWindow(page, totalPages).map(p => (
              <button key={p} className={p === page ? 'active' : ''} onClick={() => setPage(p)}>
                {p}
              </button>
            ))}
          </span>
          <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>
            {t('common.next')}
          </button>
        </div>
      )}

      {detailId && !detail && !isLoading && (
        <div className="detail-overlay" onClick={closeDetail}>
          <aside
            className="detail-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={t('messagesHistory.detail.title')}
            onClick={e => e.stopPropagation()}
          >
            <div className="detail-header">
              <h3>{t('messagesHistory.detail.deletedTitle')}</h3>
              <button className="icon-btn" onClick={closeDetail} aria-label={t('messagesHistory.actions.close')}>
                <X size={16} />
              </button>
            </div>
            <div className="detail-body-full">
              <p className="detail-deleted-note">{t('messagesHistory.detail.deletedDesc')}</p>
            </div>
          </aside>
        </div>
      )}

      {detail && (
        <MessageDetailDrawer
          message={detail}
          sessionName={detailSessionName}
          canWrite={canWrite}
          canResend={canResend(detail)}
          resending={resendMutation.isPending}
          deleting={clearMutation.isPending}
          onResend={() => handleResend(detail)}
          onDelete={() => handleDeleteRow(detail)}
          onCopy={copyDetailBody}
          onClose={closeDetail}
        />
      )}
    </div>
  );
}

function MessageDetailDrawer(props: {
  message: ChatMessage;
  sessionName?: string;
  canWrite: boolean;
  canResend: boolean;
  resending: boolean;
  deleting: boolean;
  onResend: () => void;
  onDelete: () => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { message, sessionName, canWrite, canResend, resending, deleting, onResend, onDelete, onCopy, onClose } = props;
  const media = message.metadata?.media;
  const mediaSrc =
    media?.data != null
      ? media.data.startsWith('data:')
        ? media.data
        : `data:${media.mimetype};base64,${media.data}`
      : null;
  const quoted = message.metadata?.quotedMessage;
  const reactions = message.metadata?.reactions;
  const call = message.metadata?.call;

  // View-only shortening: phone/group JIDs render without their @c.us/@g.us suffix in the
  // drawer, while the full JID stays one hover away (title) and is what every action sends.
  const jidRow = (label: string, jid: string) => ({ label, value: shortJid(jid), title: jid });
  const rows: { label: string; value: string; title?: string }[] = [
    { label: t('messagesHistory.detail.rowId'), value: message.id },
    ...(message.waMessageId ? [{ label: t('messagesHistory.detail.waId'), value: message.waMessageId }] : []),
    ...(sessionName ? [{ label: t('messagesHistory.detail.session'), value: sessionName }] : []),
    jidRow(t('messagesHistory.detail.chat'), message.chatId),
    ...(message.chatName ? [{ label: t('messagesHistory.detail.chatName'), value: message.chatName }] : []),
    jidRow(t('messagesHistory.detail.from'), message.from),
    jidRow(t('messagesHistory.detail.to'), message.to),
    ...(message.author ? [jidRow(t('messagesHistory.detail.author'), message.author)] : []),
    { label: t('messagesHistory.detail.type'), value: message.type },
    { label: t('messagesHistory.detail.direction'), value: t(`messagesHistory.directions.${message.direction}`) },
    { label: t('messagesHistory.detail.status'), value: t(`messagesHistory.statuses.${message.status}`) },
    { label: t('messagesHistory.detail.created'), value: formatDateTimeID(message.createdAt) },
    ...(message.timestamp
      ? [{ label: t('messagesHistory.detail.sentAt'), value: formatDateTimeID(message.timestamp * 1000) }]
      : []),
  ];

  return (
    <div className="detail-overlay" onClick={onClose}>
      <aside
        className="detail-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('messagesHistory.detail.title')}
        onClick={e => e.stopPropagation()}
      >
        <div className="detail-header">
          <h3>{t('messagesHistory.detail.title')}</h3>
          <button className="icon-btn" onClick={onClose} aria-label={t('messagesHistory.actions.close')}>
            <X size={16} />
          </button>
        </div>

        <div className="detail-body-full">
          <div className="detail-body-text">{message.body || t('messagesHistory.detail.noBody')}</div>
          {message.body && (
            <button className="detail-copy" onClick={onCopy}>
              <Copy size={14} />
              {t('messagesHistory.actions.copy')}
            </button>
          )}
        </div>

        {mediaSrc && media?.mimetype.startsWith('image/') && (
          <img className="detail-media" src={mediaSrc} alt={media.filename ?? message.type} />
        )}
        {media && !mediaSrc?.startsWith('data:image') && (
          <dl className="detail-list">
            <div>
              <dt>{t('messagesHistory.detail.media')}</dt>
              <dd>
                {media.mimetype}
                {media.filename ? ` · ${media.filename}` : ''}
                {typeof media.sizeBytes === 'number' ? ` · ${Math.round(media.sizeBytes / 1024)} KB` : ''}
                {media.omitted ? ` · ${t('messagesHistory.detail.mediaOmitted')}` : ''}
              </dd>
            </div>
          </dl>
        )}

        {quoted && (
          <div className="detail-quoted">
            <span className="detail-quoted-label">{t('messagesHistory.detail.quoted')}</span>
            <p>{quoted.body || quoted.id}</p>
          </div>
        )}
        {reactions && Object.keys(reactions).length > 0 && (
          <div className="detail-quoted">
            <span className="detail-quoted-label">{t('messagesHistory.detail.reactions')}</span>
            <p>
              {Object.entries(reactions)
                .map(([emoji, who]) => `${emoji} ${who}`)
                .join(' · ')}
            </p>
          </div>
        )}
        {call && (
          <div className="detail-quoted">
            <span className="detail-quoted-label">{t('messagesHistory.detail.call')}</span>
            <p>
              {call.video ? t('messagesHistory.detail.callVideo') : t('messagesHistory.detail.callVoice')}
              {call.missed ? ` · ${t('messagesHistory.detail.callMissed')}` : ''}
            </p>
          </div>
        )}

        <dl className="detail-list">
          {rows.map(row => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd title={row.title}>{row.value}</dd>
            </div>
          ))}
        </dl>

        {canWrite && (
          <div className="detail-footer">
            <button className="btn-secondary" disabled={!canResend || resending} onClick={onResend}>
              {resending ? <Loader2 size={16} className="animate-spin" /> : <RotateCcw size={16} />}
              {t('messagesHistory.actions.resend')}
            </button>
            <button className="btn-secondary danger" onClick={onDelete} disabled={deleting}>
              {deleting ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
              {t('messagesHistory.actions.delete')}
            </button>
          </div>
        )}
        <p className="detail-note">{t('messagesHistory.hints.deleteLocalOnly')}</p>
      </aside>
    </div>
  );
}

function hasFilters(filters: ClearHistoryFilters): boolean {
  return Object.values(filters).some(value => value !== undefined);
}

/** `nama sesi` -> `nama-sesi-2026-11-13`: no slashes/spaces, so any OS saves it without a dialog. */
function exportFilename(label: string): string {
  const slug = label
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .toLowerCase()
    .slice(0, 60);
  return `${slug || 'riwayat-pesan'}-${new Date().toISOString().slice(0, 10)}`;
}
