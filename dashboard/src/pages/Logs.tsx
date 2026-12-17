import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Search, Filter, Loader2, FileText, AlertCircle, ChevronDown, ChevronUp } from 'lucide-react';
import type { AuditLog, ApiCallLog } from '../services/api';
import { auditApi } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useLogsQuery, useApiCallLogsQuery, useSessionsQuery } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { PageHeader } from '../components/PageHeader';
import { CustomSelect } from '../components/CustomSelect';
import { pageWindow } from '../utils/pageWindow';
import { fetchAllPages } from '../utils/fetchAllPages';
import { escapeCsvCell } from '../utils/csv';
import './Logs.css';
import { formatDateTimeID } from '../utils/formatDateId';

type LogTab = 'audit' | 'apiCalls';

export function Logs() {
  const { t } = useTranslation();
  const toast = useToast();
  useDocumentTitle(t('logs.title'));
  const [activeTab, setActiveTab] = useState<LogTab>('audit');

  // Audit Logs States
  const [searchQuery, setSearchQuery] = useState('');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [auditPage, setAuditPage] = useState(1);

  // API Call Logs States
  const [methodFilter, setMethodFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sessionFilter, setSessionFilter] = useState('all');
  const [apiCallPage, setApiCallPage] = useState(1);
  const [expandedCallId, setExpandedCallId] = useState<string | null>(null);

  const [exporting, setExporting] = useState(false);
  const limit = 20;

  // Retrieve sessions for filter dropdown
  const { data: allSessions = [] } = useSessionsQuery();

  // 1. Audit Logs Query
  const severityParam = severityFilter !== 'all' ? severityFilter : undefined;
  const {
    data: auditData,
    isLoading: loadingAudit,
    isError: auditError,
  } = useLogsQuery({
    severity: severityParam,
    page: auditPage,
    limit,
  });
  const auditLogs: AuditLog[] = auditData?.data ?? [];
  const auditTotal: number = auditData?.total ?? 0;

  const filteredLogs = auditLogs.filter(log => {
    const matchesSearch =
      log.action.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (log.errorMessage || '').toLowerCase().includes(searchQuery.toLowerCase());
    return matchesSearch;
  });
  const auditTotalPages = Math.ceil(auditTotal / limit);

  // 2. API Call Logs Query
  const methodParam = methodFilter !== 'all' ? methodFilter : undefined;
  const statusCodeParam = statusFilter !== 'all' ? parseInt(statusFilter, 10) : undefined;
  const sessionParam = sessionFilter !== 'all' ? sessionFilter : undefined;
  const {
    data: apiCallData,
    isLoading: loadingApiCalls,
    isError: apiCallError,
  } = useApiCallLogsQuery({
    method: methodParam,
    statusCode: statusCodeParam,
    sessionId: sessionParam,
    page: apiCallPage,
    limit,
  });
  const apiCallLogs: ApiCallLog[] = apiCallData?.data ?? [];
  const apiCallTotal: number = apiCallData?.total ?? 0;
  const apiCallTotalPages = Math.ceil(apiCallTotal / limit);

  const formatTimestamp = (date: string) => formatDateTimeID(date);

  const formatBody = (body: string | null | undefined): string => {
    if (!body) return 'Empty';
    try {
      // If it's already serialized JSON, parse it for formatting
      const parsed = JSON.parse(body);
      if (typeof parsed === 'object' && parsed !== null) {
        return JSON.stringify(parsed, null, 2);
      }
      return body;
    } catch {
      return body;
    }
  };

  const toggleExpandCall = (id: string) => {
    setExpandedCallId(expandedCallId === id ? null : id);
  };

  const buildAuditCsv = (rows: AuditLog[]): string => {
    const headers = [
      'timestamp',
      'action',
      'severity',
      'session',
      'apiKey',
      'ip',
      'method',
      'path',
      'statusCode',
      'errorMessage',
    ];
    const lines = rows.map(log =>
      [
        log.createdAt,
        log.action,
        log.severity,
        log.sessionName || log.sessionId || '',
        log.apiKeyName || log.apiKeyId || '',
        log.ipAddress,
        log.method,
        log.path,
        log.statusCode,
        log.errorMessage,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
    return [headers.join(','), ...lines].join('\n');
  };

  const buildApiCallCsv = (rows: ApiCallLog[]): string => {
    const headers = [
      'timestamp',
      'method',
      'path',
      'sessionId',
      'caller',
      'ipAddress',
      'statusCode',
      'durationMs',
      'errorMessage',
    ];
    const lines = rows.map(log =>
      [
        log.createdAt,
        log.method,
        log.path,
        log.sessionId || '',
        log.callerName || log.callerId || '',
        log.ipAddress || '',
        log.statusCode,
        log.durationMs,
        log.errorMessage || '',
      ]
        .map(escapeCsvCell)
        .join(','),
    );
    return [headers.join(','), ...lines].join('\n');
  };

  const download = (csv: string, filename: string) => {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    // Revoke late: the browser reads the blob URL asynchronously after click(), so
    // revoking synchronously truncates the download.
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      if (activeTab === 'audit') {
        const all = await fetchAllPages<AuditLog>((limit, offset) =>
          auditApi.list({ severity: severityParam, limit, offset }),
        );
        const q = searchQuery.toLowerCase();
        const rows = q
          ? all.filter(l => l.action.toLowerCase().includes(q) || (l.errorMessage || '').toLowerCase().includes(q))
          : all;
        if (rows.length > 0)
          download(buildAuditCsv(rows), `openwa-audit-logs-${new Date().toISOString().slice(0, 10)}.csv`);
      } else {
        const all = await fetchAllPages<ApiCallLog>((limit, offset) =>
          auditApi.apiCallsList({
            method: methodParam,
            statusCode: statusCodeParam,
            sessionId: sessionParam,
            limit,
            offset,
          }),
        );
        if (all.length > 0)
          download(buildApiCallCsv(all), `openwa-api-call-logs-${new Date().toISOString().slice(0, 10)}.csv`);
      }
    } catch (err) {
      // A partial walk must NOT download: a page-only CSV looks complete but silently drops
      // every row past the failed page. Abort the export and say so instead.
      toast.error(t('logs.exportFailed'), err instanceof Error ? err.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  const loading = activeTab === 'audit' ? loadingAudit : loadingApiCalls;
  const logsError = activeTab === 'audit' ? auditError : apiCallError;
  const currentTotal = activeTab === 'audit' ? auditTotal : apiCallTotal;

  return (
    <div className="logs-page">
      <PageHeader
        title={t('logs.title')}
        subtitle={t('logs.subtitle')}
        actions={
          <button
            className="btn-secondary"
            onClick={() => void handleExportCsv()}
            disabled={exporting || currentTotal === 0}
          >
            {exporting ? <Loader2 size={18} className="animate-spin" /> : <Download size={18} />}
            {t('logs.exportCsv')}
          </button>
        }
      />

      <div className="logs-tabs" style={{ marginBottom: '1.5rem', maxWidth: '350px' }}>
        <button
          type="button"
          className={`logs-tab ${activeTab === 'audit' ? 'active' : ''}`}
          onClick={() => {
            setActiveTab('audit');
            setExpandedCallId(null);
          }}
        >
          {t('logs.auditTab') || 'System Audit Logs'}
        </button>
        <button
          type="button"
          className={`logs-tab ${activeTab === 'apiCalls' ? 'active' : ''}`}
          onClick={() => {
            setActiveTab('apiCalls');
            setExpandedCallId(null);
          }}
        >
          {t('logs.apiCallsTab') || 'API Call Logs'}
        </button>
      </div>

      {logsError && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('dashboard.loadError')}</span>
        </div>
      )}

      {/* Filter bars based on Active Tab */}
      {activeTab === 'audit' ? (
        <div className="filters-bar">
          <div className="search-input">
            <Search size={18} />
            <input
              type="text"
              placeholder={t('logs.searchPlaceholder')}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="filter-group">
            <Filter size={16} />
            <CustomSelect
              value={severityFilter}
              onChange={value => {
                setSeverityFilter(value);
                setAuditPage(1);
              }}
              options={[
                { value: 'all', label: t('logs.severity.all') },
                { value: 'info', label: t('logs.severity.info') },
                { value: 'warn', label: t('logs.severity.warn') },
                { value: 'error', label: t('logs.severity.error') },
              ]}
            />
          </div>
        </div>
      ) : (
        <div className="filters-bar">
          <div className="filter-group">
            <span style={{ fontSize: '0.875rem', fontWeight: 500, marginRight: '0.5rem' }}>Session:</span>
            <CustomSelect
              value={sessionFilter}
              onChange={value => {
                setSessionFilter(value);
                setApiCallPage(1);
                setExpandedCallId(null);
              }}
              options={[
                { value: 'all', label: 'All Sessions' },
                ...allSessions.map(s => ({ value: s.id, label: s.name })),
              ]}
            />
          </div>

          <div className="filter-group">
            <span style={{ fontSize: '0.875rem', fontWeight: 500, marginRight: '0.5rem' }}>Method:</span>
            <CustomSelect
              value={methodFilter}
              onChange={value => {
                setMethodFilter(value);
                setApiCallPage(1);
                setExpandedCallId(null);
              }}
              options={[
                { value: 'all', label: 'ALL' },
                { value: 'GET', label: 'GET' },
                { value: 'POST', label: 'POST' },
                { value: 'PUT', label: 'PUT' },
                { value: 'DELETE', label: 'DELETE' },
              ]}
            />
          </div>

          <div className="filter-group">
            <span style={{ fontSize: '0.875rem', fontWeight: 500, marginRight: '0.5rem' }}>Status:</span>
            <CustomSelect
              value={statusFilter}
              onChange={value => {
                setStatusFilter(value);
                setApiCallPage(1);
                setExpandedCallId(null);
              }}
              options={[
                { value: 'all', label: 'ALL' },
                { value: '200', label: '200 OK' },
                { value: '201', label: '201 Created' },
                { value: '400', label: '400 Bad Request' },
                { value: '401', label: '401 Unauthorized' },
                { value: '403', label: '403 Forbidden' },
                { value: '500', label: '500 Server Error' },
              ]}
            />
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '300px' }}>
          <Loader2 className="animate-spin" size={32} />
        </div>
      ) : activeTab === 'audit' ? (
        <div className="logs-table-container">
          <div className="logs-table">
            <div className="table-row header">
              <span>{t('logs.columns.timestamp')}</span>
              <span>{t('logs.columns.action')}</span>
              <span>{t('logs.columns.session')}</span>
              <span>{t('logs.columns.apiKey')}</span>
              <span>{t('logs.columns.ip')}</span>
              <span>{t('logs.columns.severity')}</span>
            </div>
            {filteredLogs.length === 0 ? (
              <div className="empty-table-state">
                <FileText size={48} strokeWidth={1} />
                <h3>{t('logs.empty.title')}</h3>
                <p>{t('logs.empty.description')}</p>
              </div>
            ) : (
              filteredLogs.map(log => (
                <div key={log.id} className="table-row">
                  <span className="timestamp">{formatTimestamp(log.createdAt)}</span>
                  <span className="action">{log.action}</span>
                  <span>{log.sessionName || log.sessionId || '—'}</span>
                  <span className="api-key">{log.apiKeyName || '—'}</span>
                  <span className="ip">{log.ipAddress || '—'}</span>
                  <span>
                    <span className={`severity-badge ${log.severity}`}>{log.severity.toUpperCase()}</span>
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="logs-table-container">
          <div className="logs-table" style={{ width: '100%' }}>
            <div
              className="table-row header"
              style={{ gridTemplateColumns: '232px 80px minmax(200px, 2.5fr) minmax(100px, 1fr) 110px 80px 90px 50px' }}
            >
              <span>Time</span>
              <span>Method</span>
              <span>Path</span>
              <span>Caller</span>
              <span>IP Address</span>
              <span>Status</span>
              <span>Time (ms)</span>
              <span>Detail</span>
            </div>
            {apiCallLogs.length === 0 ? (
              <div className="empty-table-state">
                <FileText size={48} strokeWidth={1} />
                <h3>No API Call Logs found</h3>
                <p>Perform REST API calls to populate this view.</p>
              </div>
            ) : (
              apiCallLogs.map(log => {
                const isExpanded = expandedCallId === log.id;
                const isError = log.statusCode >= 400;
                return (
                  <div key={log.id} style={{ display: 'contents' }}>
                    <div
                      className={`table-row ${isExpanded ? 'active' : ''}`}
                      style={{
                        gridTemplateColumns: '232px 80px minmax(200px, 2.5fr) minmax(100px, 1fr) 110px 80px 90px 50px',
                        cursor: 'pointer',
                        background: isError ? 'rgba(239, 68, 68, 0.05)' : undefined,
                      }}
                      onClick={() => toggleExpandCall(log.id)}
                    >
                      <span className="timestamp">{formatTimestamp(log.createdAt)}</span>
                      <span style={{ fontWeight: 600 }}>{log.method}</span>
                      <span style={{ fontFamily: 'monospace', fontSize: '0.875rem' }}>{log.path}</span>
                      <span>{log.callerName || log.callerId || '—'}</span>
                      <span>{log.ipAddress || '—'}</span>
                      <span>
                        <span className={`severity-badge ${isError ? 'error' : 'info'}`}>{log.statusCode}</span>
                      </span>
                      <span>{log.durationMs}ms</span>
                      <span style={{ display: 'flex', justifyContent: 'center' }}>
                        {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                      </span>
                    </div>
                    {isExpanded && (
                      <div className="api-call-detail-container">
                        {log.sessionId && (
                          <div>
                            <strong>WhatsApp Session:</strong> {log.sessionId}
                          </div>
                        )}
                        <div>
                          <strong>Request Body:</strong>
                          <pre className="api-call-pre">{formatBody(log.requestBody)}</pre>
                        </div>
                        <div>
                          <strong>Response Body:</strong>
                          <pre className="api-call-pre">{formatBody(log.responseBody)}</pre>
                        </div>
                        {log.errorMessage && (
                          <div style={{ color: '#ef4444' }}>
                            <strong>Error Message:</strong>
                            <p style={{ marginTop: '0.25rem', fontFamily: 'monospace' }}>{log.errorMessage}</p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Pagination */}
      {activeTab === 'audit'
        ? auditTotalPages > 1 && (
            <div className="pagination">
              <button disabled={auditPage === 1} onClick={() => setAuditPage(p => p - 1)}>
                {t('common.previous')}
              </button>
              <span className="page-numbers">
                {pageWindow(auditPage, auditTotalPages).map(p => (
                  <button key={p} className={p === auditPage ? 'active' : ''} onClick={() => setAuditPage(p)}>
                    {p}
                  </button>
                ))}
              </span>
              <button disabled={auditPage >= auditTotalPages} onClick={() => setAuditPage(p => p + 1)}>
                {t('common.next')}
              </button>
            </div>
          )
        : apiCallTotalPages > 1 && (
            <div className="pagination">
              <button disabled={apiCallPage === 1} onClick={() => setApiCallPage(p => p - 1)}>
                {t('common.previous')}
              </button>
              <span className="page-numbers">
                {pageWindow(apiCallPage, apiCallTotalPages).map(p => (
                  <button key={p} className={p === apiCallPage ? 'active' : ''} onClick={() => setApiCallPage(p)}>
                    {p}
                  </button>
                ))}
              </span>
              <button disabled={apiCallPage >= apiCallTotalPages} onClick={() => setApiCallPage(p => p + 1)}>
                {t('common.next')}
              </button>
            </div>
          )}
    </div>
  );
}
