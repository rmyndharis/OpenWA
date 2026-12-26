import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Megaphone, StopCircle, Upload, FileText } from 'lucide-react';
import { messageApi, type BatchStatusResponse, type BulkMessageItem, type MessageTemplate } from '../services/api';
import { useSessionsQuery, useTemplatesQuery } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { PageHeader } from '../components/PageHeader';
import './AutomationPages.css';

function normalizeToChatId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `${digits}@c.us`;
}

function parseRecipientLines(text: string): string[] {
  const out = new Set<string>();
  for (const part of text.split(/[\r\n,;]+/)) {
    const jid = normalizeToChatId(part);
    if (jid) out.add(jid);
  }
  return [...out];
}

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'failed']);

export function Broadcast() {
  useDocumentTitle('Broadcast');
  const toast = useToast();
  const { data: sessions = [] } = useSessionsQuery();

  const readySessions = useMemo(() => sessions.filter(s => s.status === 'ready'), [sessions]);
  const [sessionId, setSessionId] = useState('');
  const { data: templates = [] } = useTemplatesQuery(sessionId, Boolean(sessionId));
  const [recipientsText, setRecipientsText] = useState('');
  const [messageType, setMessageType] = useState<'text' | 'image' | 'video' | 'document'>('text');
  const [messageText, setMessageText] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [delaySeconds, setDelaySeconds] = useState(10);
  const [randomizeDelay, setRandomizeDelay] = useState(true);
  const [stopOnError, setStopOnError] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [batchStatus, setBatchStatus] = useState<BatchStatusResponse | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!sessionId && readySessions.length > 0) {
      setSessionId(readySessions[0].id);
    } else if (!sessionId && sessions.length > 0) {
      setSessionId(sessions[0].id);
    }
  }, [readySessions, sessions, sessionId]);

  useEffect(() => {
    if (!activeBatchId || !activeSessionId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await messageApi.getBatchStatus(activeSessionId, activeBatchId);
        if (cancelled) return;
        setBatchStatus(res);
        if (TERMINAL_STATUSES.has(res.status)) return;
        setTimeout(() => {
          if (!cancelled) void poll();
        }, 2000);
      } catch {
        if (!cancelled) {
          setTimeout(() => {
            if (!cancelled) void poll();
          }, 3500);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [activeBatchId, activeSessionId]);

  const recipients = useMemo(() => parseRecipientLines(recipientsText), [recipientsText]);

  const handleCsvUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const content = await file.text();
      const parsed = parseRecipientLines(content);
      if (parsed.length === 0) {
        toast.warning('No valid phone numbers or chat IDs found in file');
        return;
      }
      const merged = new Set([...recipients, ...parsed]);
      setRecipientsText([...merged].join('\n'));
      toast.success(`Loaded ${parsed.length} recipient(s)`);
    } catch {
      toast.error('Failed to read file');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const applyTemplate = (tpl: MessageTemplate) => {
    const combined = [tpl.header, tpl.body, tpl.footer].filter(Boolean).join('\n\n');
    setMessageText(combined);
    setMessageType('text');
  };

  const handleSend = async () => {
    if (!sessionId) {
      toast.warning('Select a connected session first');
      return;
    }
    if (recipients.length === 0) {
      toast.warning('Add at least one recipient');
      return;
    }
    if (recipients.length > 100) {
      toast.warning('Gateway allows up to 100 recipients per broadcast batch');
      return;
    }
    if (messageType === 'text' && !messageText.trim()) {
      toast.warning('Enter a message to send');
      return;
    }
    if (messageType !== 'text' && !mediaUrl.trim()) {
      toast.warning('Enter a media URL (http/https)');
      return;
    }

    const messages: BulkMessageItem[] = recipients.map(chatId => {
      if (messageType === 'text') {
        return { chatId, type: 'text', content: { text: messageText.trim() } };
      }
      const media = {
        url: mediaUrl.trim(),
        ...(messageType === 'document' && filename.trim() ? { filename: filename.trim() } : {}),
      };
      return {
        chatId,
        type: messageType,
        content: {
          [messageType]: media,
          ...(messageText.trim() ? { caption: messageText.trim() } : {}),
        },
      };
    });

    setSubmitting(true);
    try {
      const res = await messageApi.sendBulk(sessionId, {
        messages,
        options: {
          delayBetweenMessages: Math.max(1000, Math.min(60_000, Math.round(delaySeconds * 1000))),
          randomizeDelay,
          stopOnError,
        },
      });
      setActiveSessionId(sessionId);
      setActiveBatchId(res.batchId);
      setBatchStatus(null);
      toast.success(`Broadcast queued (${res.totalMessages} recipients)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start broadcast');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeSessionId || !activeBatchId) return;
    try {
      await messageApi.cancelBatch(activeSessionId, activeBatchId);
      toast.info('Cancellation requested');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to cancel batch');
    }
  };

  const progressPct =
    batchStatus && batchStatus.progress.total > 0
      ? Math.round(
          ((batchStatus.progress.sent + batchStatus.progress.failed + batchStatus.progress.cancelled) /
            batchStatus.progress.total) *
            100,
        )
      : 0;

  return (
    <div className="suite-page">
      <PageHeader
        title="Broadcast"
        subtitle="Send paced bulk text or media messages with randomized anti-ban delays and live progress tracking."
      />

      <div className="suite-grid">
        <div className="suite-card">
          <h2 className="suite-card-title">
            <Megaphone size={18} /> Campaign Composer
          </h2>
          <p className="suite-card-desc">Up to 100 recipients per batch via OpenWA&apos;s queued bulk sender.</p>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="bc-session">Session</label>
              <select id="bc-session" value={sessionId} onChange={e => setSessionId(e.target.value)}>
                {sessions.length === 0 && <option value="">No sessions</option>}
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.status})
                  </option>
                ))}
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="bc-type">Message Type</label>
              <select
                id="bc-type"
                value={messageType}
                onChange={e => setMessageType(e.target.value as 'text' | 'image' | 'video' | 'document')}
              >
                <option value="text">Text</option>
                <option value="image">Image (URL)</option>
                <option value="video">Video (URL)</option>
                <option value="document">Document (URL)</option>
              </select>
            </div>
          </div>

          <div className="suite-field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label htmlFor="bc-recipients">Recipients ({recipients.length} valid)</label>
              <button
                type="button"
                className="suite-btn suite-btn-secondary suite-btn-sm"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} /> Import CSV / TXT
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.txt"
                style={{ display: 'none' }}
                onChange={e => void handleCsvUpload(e.target.files?.[0])}
              />
            </div>
            <textarea
              id="bc-recipients"
              rows={5}
              value={recipientsText}
              onChange={e => setRecipientsText(e.target.value)}
              placeholder={'919876543210\n919988776655\n12036302...@g.us'}
            />
            <span className="suite-hint">
              One phone number (with country code) or chat ID per line, comma, or semicolon.
            </span>
          </div>

          {templates.length > 0 && (
            <div className="suite-field">
              <label htmlFor="bc-template">Insert Template (optional)</label>
              <select
                id="bc-template"
                defaultValue=""
                onChange={e => {
                  const found = templates.find(t => t.id === e.target.value);
                  if (found) applyTemplate(found);
                  e.target.value = '';
                }}
              >
                <option value="">Choose a saved template...</option>
                {templates.map(t => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {messageType !== 'text' && (
            <div className={messageType === 'document' ? 'suite-row' : ''}>
              <div className="suite-field">
                <label htmlFor="bc-media">Media URL</label>
                <input
                  id="bc-media"
                  type="url"
                  value={mediaUrl}
                  onChange={e => setMediaUrl(e.target.value)}
                  placeholder="https://example.com/banner.jpg"
                />
              </div>
              {messageType === 'document' && (
                <div className="suite-field">
                  <label htmlFor="bc-filename">Filename (optional)</label>
                  <input
                    id="bc-filename"
                    type="text"
                    value={filename}
                    onChange={e => setFilename(e.target.value)}
                    placeholder="brochure.pdf"
                  />
                </div>
              )}
            </div>
          )}

          <div className="suite-field">
            <label htmlFor="bc-message">{messageType === 'text' ? 'Message' : 'Caption (optional)'}</label>
            <textarea
              id="bc-message"
              rows={5}
              value={messageText}
              onChange={e => setMessageText(e.target.value)}
              placeholder="Hi! We wanted to share an update..."
            />
          </div>

          <div className="suite-row-3" style={{ marginBottom: '1rem' }}>
            <div className="suite-field" style={{ marginBottom: 0 }}>
              <label htmlFor="bc-delay">Base Delay (sec)</label>
              <input
                id="bc-delay"
                type="number"
                min={1}
                max={60}
                value={delaySeconds}
                onChange={e => setDelaySeconds(Number(e.target.value) || 3)}
              />
            </div>
            <label className="suite-checkbox" style={{ alignSelf: 'end', paddingBottom: '0.6rem' }}>
              <input type="checkbox" checked={randomizeDelay} onChange={e => setRandomizeDelay(e.target.checked)} />
              Random +0–2s jitter
            </label>
            <label className="suite-checkbox" style={{ alignSelf: 'end', paddingBottom: '0.6rem' }}>
              <input type="checkbox" checked={stopOnError} onChange={e => setStopOnError(e.target.checked)} />
              Stop on first error
            </label>
          </div>

          <div className="suite-actions">
            <button
              type="button"
              className="suite-btn suite-btn-primary"
              disabled={submitting}
              onClick={() => void handleSend()}
            >
              {submitting ? <Loader2 size={16} className="animate-spin" /> : <Megaphone size={16} />}
              Start Broadcast
            </button>
            <button
              type="button"
              className="suite-btn suite-btn-secondary"
              onClick={() => {
                setRecipientsText('');
                setMessageText('');
                setMediaUrl('');
              }}
            >
              Clear
            </button>
          </div>
        </div>

        <div className="suite-card">
          <h2 className="suite-card-title">
            <FileText size={18} /> Delivery Progress
          </h2>
          {!activeBatchId ? (
            <div className="suite-empty">
              Launch a broadcast campaign to monitor live send counts, progress, and any per-recipient errors.
            </div>
          ) : (
            <>
              <div className="suite-item-header" style={{ marginBottom: '0.75rem' }}>
                <span className="suite-meta">Batch ID: {activeBatchId}</span>
                <span
                  className={`suite-badge ${
                    batchStatus?.status === 'completed'
                      ? 'suite-badge-ok'
                      : batchStatus?.status === 'failed' || batchStatus?.status === 'cancelled'
                        ? 'suite-badge-err'
                        : 'suite-badge-info'
                  }`}
                >
                  {batchStatus?.status ?? 'starting'}
                </span>
              </div>
              <div className="suite-progress" aria-label={`Progress ${progressPct}%`}>
                <div className="suite-progress-bar" style={{ width: `${progressPct}%` }} />
              </div>
              <div className="suite-stats-row">
                <div className="suite-stat">
                  <div className="suite-stat-val">{batchStatus?.progress.total ?? recipients.length}</div>
                  <div className="suite-stat-label">Total</div>
                </div>
                <div className="suite-stat">
                  <div className="suite-stat-val">{batchStatus?.progress.sent ?? 0}</div>
                  <div className="suite-stat-label">Sent</div>
                </div>
                <div className="suite-stat">
                  <div className="suite-stat-val">{batchStatus?.progress.pending ?? 0}</div>
                  <div className="suite-stat-label">Pending</div>
                </div>
                <div className="suite-stat">
                  <div className="suite-stat-val">{batchStatus?.progress.failed ?? 0}</div>
                  <div className="suite-stat-label">Failed</div>
                </div>
              </div>
              {batchStatus && !TERMINAL_STATUSES.has(batchStatus.status) && (
                <div style={{ marginBottom: '0.85rem' }}>
                  <button
                    type="button"
                    className="suite-btn suite-btn-danger suite-btn-sm"
                    onClick={() => void handleCancel()}
                  >
                    <StopCircle size={14} /> Cancel Broadcast
                  </button>
                </div>
              )}
              {batchStatus && batchStatus.results.length > 0 && (
                <div className="suite-table-wrap">
                  <table className="suite-table">
                    <thead>
                      <tr>
                        <th>Chat</th>
                        <th>Status</th>
                        <th>Detail</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batchStatus.results.map(r => (
                        <tr key={r.chatId}>
                          <td>{r.chatId}</td>
                          <td>
                            <span
                              className={`suite-badge ${
                                r.status === 'sent'
                                  ? 'suite-badge-ok'
                                  : r.status === 'failed'
                                    ? 'suite-badge-err'
                                    : 'suite-badge-muted'
                              }`}
                            >
                              {r.status}
                            </span>
                          </td>
                          <td>{r.error?.message ?? r.messageId ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
