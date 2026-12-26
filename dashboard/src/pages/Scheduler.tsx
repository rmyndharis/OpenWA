import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarClock, Loader2, Plus, RefreshCw, Trash2, XCircle } from 'lucide-react';
import {
  schedulerApi,
  type ScheduledMessage,
  type ScheduledMessageStatus,
  type ScheduledMessageType,
} from '../services/api';
import { useSessionsQuery } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { PageHeader } from '../components/PageHeader';
import './AutomationPages.css';

function normalizeChatId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('@')) return trimmed;
  return `${trimmed.replace(/\D/g, '')}@c.us`;
}

function defaultSendAtValue(): string {
  const d = new Date(Date.now() + 15 * 60_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SchedulerPage() {
  useDocumentTitle('Scheduler');
  const toast = useToast();
  const { data: sessions = [] } = useSessionsQuery();

  const [sessionId, setSessionId] = useState('');
  const [items, setItems] = useState<ScheduledMessage[]>([]);
  const [statusFilter, setStatusFilter] = useState<'ALL' | ScheduledMessageStatus>('ALL');
  const [loading, setLoading] = useState(false);

  const [chatIdInput, setChatIdInput] = useState('');
  const [messageType, setMessageType] = useState<ScheduledMessageType>('text');
  const [mediaUrl, setMediaUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [content, setContent] = useState('');
  const [sendAtLocal, setSendAtLocal] = useState(defaultSendAtValue);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sessionId && sessions.length > 0) {
      const ready = sessions.find(s => s.status === 'ready');
      setSessionId((ready ?? sessions[0]).id);
    }
  }, [sessions, sessionId]);

  const loadItems = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    try {
      setItems(await schedulerApi.listScheduled(sessionId));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load scheduled messages');
    } finally {
      setLoading(false);
    }
  }, [sessionId, toast]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const filtered = useMemo(
    () => (statusFilter === 'ALL' ? items : items.filter(i => i.status === statusFilter)),
    [items, statusFilter],
  );

  const handleSchedule = async () => {
    if (!sessionId) return;
    const chatId = normalizeChatId(chatIdInput);
    if (!chatId || chatId === '@c.us') {
      toast.warning('Enter a valid phone number or chat ID');
      return;
    }
    if (messageType === 'text' && !content.trim()) {
      toast.warning('Enter a message');
      return;
    }
    if (messageType !== 'text' && !mediaUrl.trim()) {
      toast.warning('Enter a media URL');
      return;
    }
    const parsedDate = new Date(sendAtLocal);
    if (Number.isNaN(parsedDate.getTime())) {
      toast.warning('Choose a valid send date & time');
      return;
    }
    setSaving(true);
    try {
      await schedulerApi.createScheduled(sessionId, {
        chatId,
        messageType,
        content: content.trim(),
        mediaUrl: messageType !== 'text' ? mediaUrl.trim() : undefined,
        filename: messageType === 'document' && filename.trim() ? filename.trim() : undefined,
        sendAt: parsedDate.toISOString(),
      });
      setContent('');
      setMediaUrl('');
      setFilename('');
      setSendAtLocal(defaultSendAtValue());
      toast.success('Message scheduled');
      await loadItems();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to schedule message');
    } finally {
      setSaving(false);
    }
  };

  const cancelItem = async (id: string) => {
    try {
      await schedulerApi.updateScheduled(sessionId, id, { status: 'CANCELLED' });
      await loadItems();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to cancel message');
    }
  };

  const deleteItem = async (id: string) => {
    try {
      await schedulerApi.deleteScheduled(sessionId, id);
      await loadItems();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete message');
    }
  };

  const badgeClass = (status: ScheduledMessageStatus) =>
    status === 'SENT'
      ? 'suite-badge-ok'
      : status === 'FAILED'
        ? 'suite-badge-err'
        : status === 'SENDING'
          ? 'suite-badge-info'
          : status === 'PENDING'
            ? 'suite-badge-warn'
            : 'suite-badge-muted';

  return (
    <div className="suite-page">
      <PageHeader
        title="Scheduler"
        subtitle="Schedule one-off text or media messages with atomic claim protection so nothing sends twice."
        actions={
          <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => void loadItems()}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        }
      />

      <div className="suite-grid">
        <div className="suite-card">
          <h2 className="suite-card-title">
            <Plus size={18} /> Schedule Message
          </h2>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="sch-session">Session</label>
              <select id="sch-session" value={sessionId} onChange={e => setSessionId(e.target.value)}>
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.status})
                  </option>
                ))}
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="sch-type">Type</label>
              <select id="sch-type" value={messageType} onChange={e => setMessageType(e.target.value as ScheduledMessageType)}>
                <option value="text">Text</option>
                <option value="image">Image (URL)</option>
                <option value="video">Video (URL)</option>
                <option value="document">Document (URL)</option>
              </select>
            </div>
          </div>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="sch-chat">Recipient (phone or chatId)</label>
              <input
                id="sch-chat"
                type="text"
                value={chatIdInput}
                onChange={e => setChatIdInput(e.target.value)}
                placeholder="919876543210 or 120363...@g.us"
              />
            </div>
            <div className="suite-field">
              <label htmlFor="sch-at">Send At (local time)</label>
              <input
                id="sch-at"
                type="datetime-local"
                value={sendAtLocal}
                onChange={e => setSendAtLocal(e.target.value)}
              />
            </div>
          </div>

          {messageType !== 'text' && (
            <div className={messageType === 'document' ? 'suite-row' : ''}>
              <div className="suite-field">
                <label htmlFor="sch-media">Media URL</label>
                <input
                  id="sch-media"
                  type="url"
                  value={mediaUrl}
                  onChange={e => setMediaUrl(e.target.value)}
                  placeholder="https://example.com/file.pdf"
                />
              </div>
              {messageType === 'document' && (
                <div className="suite-field">
                  <label htmlFor="sch-file">Filename</label>
                  <input id="sch-file" type="text" value={filename} onChange={e => setFilename(e.target.value)} />
                </div>
              )}
            </div>
          )}

          <div className="suite-field">
            <label htmlFor="sch-content">{messageType === 'text' ? 'Message' : 'Caption'}</label>
            <textarea
              id="sch-content"
              rows={4}
              value={content}
              onChange={e => setContent(e.target.value)}
              placeholder="Write the scheduled message..."
            />
          </div>

          <button type="button" className="suite-btn suite-btn-primary" disabled={saving} onClick={() => void handleSchedule()}>
            {saving ? <Loader2 size={16} className="animate-spin" /> : <CalendarClock size={16} />}
            Schedule Message
          </button>
        </div>

        <div className="suite-card">
          <h2 className="suite-card-title">
            <CalendarClock size={18} /> Queue ({filtered.length})
          </h2>

          <div className="suite-filter-pills">
            {(['ALL', 'PENDING', 'SENDING', 'SENT', 'FAILED', 'CANCELLED'] as const).map(s => (
              <button
                key={s}
                type="button"
                className={`suite-pill ${statusFilter === s ? 'active' : ''}`}
                onClick={() => setStatusFilter(s)}
              >
                {s}
              </button>
            ))}
          </div>

          {loading ? (
            <div className="suite-empty">Loading queue...</div>
          ) : filtered.length === 0 ? (
            <div className="suite-empty">No scheduled messages match this filter.</div>
          ) : (
            <div className="suite-list">
              {filtered.map(item => (
                <div key={item.id} className="suite-item">
                  <div className="suite-item-header">
                    <div>
                      <strong style={{ color: 'var(--text-primary)' }}>{item.chatId}</strong>
                      <div className="suite-meta">
                        {new Date(item.sendAt).toLocaleString()} · {item.messageType}
                      </div>
                    </div>
                    <span className={`suite-badge ${badgeClass(item.status)}`}>{item.status}</span>
                  </div>
                  <p className="suite-body-preview">{item.content || item.mediaUrl}</p>
                  {item.lastError && <div className="suite-error-text">{item.lastError}</div>}
                  <div className="suite-actions">
                    {item.status === 'PENDING' && (
                      <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => void cancelItem(item.id)}>
                        <XCircle size={13} /> Cancel
                      </button>
                    )}
                    {item.status !== 'SENDING' && (
                      <button type="button" className="suite-btn suite-btn-danger suite-btn-sm" onClick={() => void deleteItem(item.id)}>
                        <Trash2 size={13} /> Delete
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
