import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Radio, RefreshCw, Send, StopCircle, Users } from 'lucide-react';
import { messageApi, sessionApi, type BatchStatusResponse, type BulkMessageItem } from '../services/api';
import { useSessionsQuery } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { PageHeader } from '../components/PageHeader';
import './AutomationPages.css';

interface GroupEntry {
  id: string;
  name?: string;
  linkedParentJID?: string | null;
}

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'failed']);

export function JpmSwgc() {
  useDocumentTitle('JPM / SWGC');
  const toast = useToast();
  const { data: sessions = [] } = useSessionsQuery();

  const [sessionId, setSessionId] = useState('');
  const [groups, setGroups] = useState<GroupEntry[]>([]);
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [groupSearch, setGroupSearch] = useState('');
  const [scope, setScope] = useState<'ALL' | 'SPECIFIC'>('ALL');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const [mediaType, setMediaType] = useState<'text' | 'image' | 'video'>('text');
  const [mediaUrl, setMediaUrl] = useState('');
  const [messageText, setMessageText] = useState('');
  const [delaySeconds, setDelaySeconds] = useState(4);

  const [submitting, setSubmitting] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [batchSessionId, setBatchSessionId] = useState<string | null>(null);
  const [batchStatus, setBatchStatus] = useState<BatchStatusResponse | null>(null);

  useEffect(() => {
    if (!sessionId && sessions.length > 0) {
      const ready = sessions.find(s => s.status === 'ready');
      setSessionId((ready ?? sessions[0]).id);
    }
  }, [sessions, sessionId]);

  const loadGroups = useCallback(async () => {
    if (!sessionId) return;
    setLoadingGroups(true);
    try {
      const list = await sessionApi.getGroups(sessionId);
      setGroups(list);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load groups');
      setGroups([]);
    } finally {
      setLoadingGroups(false);
    }
  }, [sessionId, toast]);

  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);

  useEffect(() => {
    if (!batchId || !batchSessionId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await messageApi.getBatchStatus(batchSessionId, batchId);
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
  }, [batchId, batchSessionId]);

  const communityParentIds = useMemo(
    () => new Set(groups.map(g => g.linkedParentJID).filter((v): v is string => Boolean(v))),
    [groups],
  );
  const sendableGroups = useMemo(
    () => groups.filter(g => g.id.endsWith('@g.us') && !communityParentIds.has(g.id)),
    [groups, communityParentIds],
  );
  const filteredGroups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    if (!q) return sendableGroups;
    return sendableGroups.filter(g => (g.name ?? '').toLowerCase().includes(q) || g.id.toLowerCase().includes(q));
  }, [sendableGroups, groupSearch]);

  const targetIds = scope === 'ALL' ? sendableGroups.map(g => g.id) : selectedIds;

  const toggleGroup = (id: string) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const handleBlast = async () => {
    if (!sessionId) return;
    if (targetIds.length === 0) {
      toast.warning('No target groups selected');
      return;
    }
    if (targetIds.length > 100) {
      toast.warning('Select at most 100 groups per blast');
      return;
    }
    if (mediaType === 'text' && !messageText.trim()) {
      toast.warning('Enter message text');
      return;
    }
    if (mediaType !== 'text' && !mediaUrl.trim()) {
      toast.warning('Enter a media URL');
      return;
    }

    const messages: BulkMessageItem[] = targetIds.map(chatId =>
      mediaType === 'text'
        ? { chatId, type: 'text', content: { text: messageText.trim() } }
        : {
            chatId,
            type: mediaType,
            content: {
              [mediaType]: { url: mediaUrl.trim() },
              ...(messageText.trim() ? { caption: messageText.trim() } : {}),
            },
          },
    );

    setSubmitting(true);
    try {
      const res = await messageApi.sendBulk(sessionId, {
        messages,
        options: {
          delayBetweenMessages: Math.max(1000, Math.min(60_000, Math.round(delaySeconds * 1000))),
          randomizeDelay: true,
          stopOnError: false,
        },
      });
      setBatchSessionId(sessionId);
      setBatchId(res.batchId);
      setBatchStatus(null);
      toast.success(`Group blast started (${res.totalMessages} groups)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start group blast');
    } finally {
      setSubmitting(false);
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
        title="JPM / SWGC"
        subtitle="Quickly blast updates to all or selected WhatsApp groups (automatically skips community parent groups)."
      />

      <div className="suite-grid">
        <div className="suite-card">
          <h2 className="suite-card-title">
            <Radio size={18} /> Group Blast
          </h2>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="jpm-session">Session</label>
              <select id="jpm-session" value={sessionId} onChange={e => setSessionId(e.target.value)}>
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.status})
                  </option>
                ))}
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="jpm-type">Type</label>
              <select id="jpm-type" value={mediaType} onChange={e => setMediaType(e.target.value as 'text' | 'image' | 'video')}>
                <option value="text">Text</option>
                <option value="image">Image (URL)</option>
                <option value="video">Video (URL)</option>
              </select>
            </div>
          </div>

          {mediaType !== 'text' && (
            <div className="suite-field">
              <label htmlFor="jpm-media">Media URL</label>
              <input
                id="jpm-media"
                type="url"
                value={mediaUrl}
                onChange={e => setMediaUrl(e.target.value)}
                placeholder="https://example.com/promo.jpg"
              />
            </div>
          )}

          <div className="suite-field">
            <label htmlFor="jpm-text">{mediaType === 'text' ? 'Message' : 'Caption'}</label>
            <textarea
              id="jpm-text"
              rows={5}
              value={messageText}
              onChange={e => setMessageText(e.target.value)}
              placeholder="Write your group announcement..."
            />
          </div>

          <div className="suite-row" style={{ marginBottom: '1rem' }}>
            <div className="suite-field" style={{ marginBottom: 0 }}>
              <label htmlFor="jpm-scope">Target Scope</label>
              <select id="jpm-scope" value={scope} onChange={e => setScope(e.target.value as 'ALL' | 'SPECIFIC')}>
                <option value="ALL">All sendable groups ({sendableGroups.length})</option>
                <option value="SPECIFIC">Selected groups ({selectedIds.length})</option>
              </select>
            </div>
            <div className="suite-field" style={{ marginBottom: 0 }}>
              <label htmlFor="jpm-delay">Delay Between Groups (sec)</label>
              <input
                id="jpm-delay"
                type="number"
                min={1}
                max={60}
                value={delaySeconds}
                onChange={e => setDelaySeconds(Number(e.target.value) || 4)}
              />
            </div>
          </div>

          <div className="suite-actions">
            <button type="button" className="suite-btn suite-btn-primary" disabled={submitting} onClick={() => void handleBlast()}>
              {submitting ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
              Blast to {targetIds.length} Group(s)
            </button>
          </div>

          {batchId && (
            <div style={{ marginTop: '1.25rem' }}>
              <div className="suite-item-header" style={{ marginBottom: '0.5rem' }}>
                <span className="suite-meta">Batch {batchId}</span>
                <span className="suite-badge suite-badge-info">{batchStatus?.status ?? 'queued'}</span>
              </div>
              <div className="suite-progress">
                <div className="suite-progress-bar" style={{ width: `${progressPct}%` }} />
              </div>
              <div className="suite-stats-row">
                <div className="suite-stat">
                  <div className="suite-stat-val">{batchStatus?.progress.total ?? targetIds.length}</div>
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
              {batchStatus && !TERMINAL_STATUSES.has(batchStatus.status) && batchSessionId && (
                <button
                  type="button"
                  className="suite-btn suite-btn-danger suite-btn-sm"
                  onClick={() => void messageApi.cancelBatch(batchSessionId, batchId)}
                >
                  <StopCircle size={14} /> Cancel
                </button>
              )}
            </div>
          )}
        </div>

        <div className="suite-card">
          <div className="suite-item-header" style={{ marginBottom: '0.75rem' }}>
            <h2 className="suite-card-title" style={{ margin: 0 }}>
              <Users size={18} /> Groups ({sendableGroups.length})
            </h2>
            <button
              type="button"
              className="suite-btn suite-btn-secondary suite-btn-sm"
              disabled={loadingGroups}
              onClick={() => void loadGroups()}
            >
              <RefreshCw size={14} className={loadingGroups ? 'animate-spin' : ''} /> Refresh
            </button>
          </div>

          <div className="suite-field">
            <input
              type="text"
              value={groupSearch}
              onChange={e => setGroupSearch(e.target.value)}
              placeholder="Search groups..."
            />
          </div>

          {scope === 'SPECIFIC' && (
            <div className="suite-actions" style={{ marginBottom: '0.65rem' }}>
              <button
                type="button"
                className="suite-btn suite-btn-secondary suite-btn-sm"
                onClick={() => setSelectedIds(filteredGroups.map(g => g.id))}
              >
                Select visible
              </button>
              <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => setSelectedIds([])}>
                Clear selection
              </button>
            </div>
          )}

          {loadingGroups ? (
            <div className="suite-empty">Loading groups...</div>
          ) : filteredGroups.length === 0 ? (
            <div className="suite-empty">No sendable groups found for this session.</div>
          ) : (
            <div className="suite-group-list" style={{ maxHeight: 380 }}>
              {filteredGroups.map(g => {
                const checked = scope === 'ALL' || selectedIds.includes(g.id);
                return (
                  <label key={g.id} className="suite-group-row">
                    <input
                      type="checkbox"
                      disabled={scope === 'ALL'}
                      checked={checked}
                      onChange={() => toggleGroup(g.id)}
                    />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {g.name || g.id}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
