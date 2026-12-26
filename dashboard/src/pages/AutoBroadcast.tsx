import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Pause, Play, Plus, RefreshCw, Repeat, Trash2, Zap } from 'lucide-react';
import { schedulerApi, sessionApi, type AutoBroadcast, type AutoBroadcastScope, type ScheduledMessageType } from '../services/api';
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

export function AutoBroadcastPage() {
  useDocumentTitle('Auto Broadcast');
  const toast = useToast();
  const { data: sessions = [] } = useSessionsQuery();

  const [sessionId, setSessionId] = useState('');
  const [items, setItems] = useState<AutoBroadcast[]>([]);
  const [groups, setGroups] = useState<GroupEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const [name, setName] = useState('');
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [scope, setScope] = useState<AutoBroadcastScope>('ALL');
  const [targetGroupIds, setTargetGroupIds] = useState<string[]>([]);
  const [mediaType, setMediaType] = useState<ScheduledMessageType>('text');
  const [mediaUrl, setMediaUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [content, setContent] = useState('');
  const [delayMinMs, setDelayMinMs] = useState(3000);
  const [delayMaxMs, setDelayMaxMs] = useState(6000);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sessionId && sessions.length > 0) {
      const ready = sessions.find(s => s.status === 'ready');
      setSessionId((ready ?? sessions[0]).id);
    }
  }, [sessions, sessionId]);

  const loadAll = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    try {
      const [list, groupList] = await Promise.all([
        schedulerApi.listAutoBroadcasts(sessionId),
        sessionApi.getGroups(sessionId).catch(() => []),
      ]);
      setItems(list);
      setGroups(groupList);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load auto-broadcasts');
    } finally {
      setLoading(false);
    }
  }, [sessionId, toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const communityParentIds = useMemo(
    () => new Set(groups.map(g => g.linkedParentJID).filter((v): v is string => Boolean(v))),
    [groups],
  );
  const sendableGroups = useMemo(
    () => groups.filter(g => g.id.endsWith('@g.us') && !communityParentIds.has(g.id)),
    [groups, communityParentIds],
  );

  const handleCreate = async () => {
    if (!sessionId) return;
    if (!name.trim()) {
      toast.warning('Enter a campaign name');
      return;
    }
    if (mediaType === 'text' && !content.trim()) {
      toast.warning('Enter message content');
      return;
    }
    if (mediaType !== 'text' && !mediaUrl.trim()) {
      toast.warning('Enter media URL');
      return;
    }
    if (scope === 'SPECIFIC' && targetGroupIds.length === 0) {
      toast.warning('Select at least one group');
      return;
    }
    setSaving(true);
    try {
      await schedulerApi.createAutoBroadcast(sessionId, {
        name: name.trim(),
        isActive: true,
        intervalMinutes,
        scope,
        targetGroupIds: scope === 'SPECIFIC' ? targetGroupIds : undefined,
        mediaType,
        content: content.trim(),
        mediaUrl: mediaType !== 'text' ? mediaUrl.trim() : undefined,
        filename: mediaType === 'document' && filename.trim() ? filename.trim() : undefined,
        delayMinMs,
        delayMaxMs: Math.max(delayMinMs, delayMaxMs),
      });
      setName('');
      setContent('');
      setMediaUrl('');
      setFilename('');
      setTargetGroupIds([]);
      toast.success('Auto-broadcast created');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create auto-broadcast');
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (item: AutoBroadcast) => {
    try {
      await schedulerApi.updateAutoBroadcast(sessionId, item.id, { isActive: !item.isActive });
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update campaign');
    }
  };

  const runNow = async (item: AutoBroadcast) => {
    try {
      const res = await schedulerApi.triggerAutoBroadcast(sessionId, item.id);
      toast.success(res.started ? 'Broadcast started' : 'Already running');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to trigger broadcast');
    }
  };

  const removeItem = async (item: AutoBroadcast) => {
    try {
      await schedulerApi.deleteAutoBroadcast(sessionId, item.id);
      toast.success('Auto-broadcast deleted');
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete campaign');
    }
  };

  return (
    <div className="suite-page">
      <PageHeader
        title="Auto Broadcast"
        subtitle="Schedule recurring group broadcasts that run automatically while the session is connected."
        actions={
          <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => void loadAll()}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        }
      />

      <div className="suite-grid">
        <div className="suite-card">
          <h2 className="suite-card-title">
            <Plus size={18} /> New Recurring Campaign
          </h2>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="ab-session">Session</label>
              <select id="ab-session" value={sessionId} onChange={e => setSessionId(e.target.value)}>
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.status})
                  </option>
                ))}
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="ab-name">Campaign Name</label>
              <input
                id="ab-name"
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="Hourly Promo"
              />
            </div>
          </div>

          <div className="suite-row-3">
            <div className="suite-field">
              <label htmlFor="ab-interval">Interval (minutes)</label>
              <input
                id="ab-interval"
                type="number"
                min={5}
                max={10080}
                value={intervalMinutes}
                onChange={e => setIntervalMinutes(Number(e.target.value) || 60)}
              />
            </div>
            <div className="suite-field">
              <label htmlFor="ab-scope">Target Scope</label>
              <select id="ab-scope" value={scope} onChange={e => setScope(e.target.value as AutoBroadcastScope)}>
                <option value="ALL">All Groups</option>
                <option value="SPECIFIC">Selected Groups</option>
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="ab-type">Media Type</label>
              <select id="ab-type" value={mediaType} onChange={e => setMediaType(e.target.value as ScheduledMessageType)}>
                <option value="text">Text</option>
                <option value="image">Image</option>
                <option value="video">Video</option>
                <option value="document">Document</option>
              </select>
            </div>
          </div>

          {scope === 'SPECIFIC' && (
            <div className="suite-field">
              <label>Select Groups ({targetGroupIds.length})</label>
              <div className="suite-group-list">
                {sendableGroups.map(g => (
                  <label key={g.id} className="suite-group-row">
                    <input
                      type="checkbox"
                      checked={targetGroupIds.includes(g.id)}
                      onChange={() =>
                        setTargetGroupIds(prev => (prev.includes(g.id) ? prev.filter(x => x !== g.id) : [...prev, g.id]))
                      }
                    />
                    <span>{g.name || g.id}</span>
                  </label>
                ))}
                {sendableGroups.length === 0 && <div className="suite-empty">No groups available.</div>}
              </div>
            </div>
          )}

          {mediaType !== 'text' && (
            <div className={mediaType === 'document' ? 'suite-row' : ''}>
              <div className="suite-field">
                <label htmlFor="ab-media">Media URL</label>
                <input
                  id="ab-media"
                  type="url"
                  value={mediaUrl}
                  onChange={e => setMediaUrl(e.target.value)}
                  placeholder="https://example.com/offer.jpg"
                />
              </div>
              {mediaType === 'document' && (
                <div className="suite-field">
                  <label htmlFor="ab-file">Filename</label>
                  <input id="ab-file" type="text" value={filename} onChange={e => setFilename(e.target.value)} />
                </div>
              )}
            </div>
          )}

          <div className="suite-field">
            <label htmlFor="ab-content">{mediaType === 'text' ? 'Message' : 'Caption'}</label>
            <textarea
              id="ab-content"
              rows={4}
              value={content}
              onChange={e => setContent(e.target.value)}
              placeholder="Recurring message text..."
            />
          </div>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="ab-dmin">Min Delay (ms)</label>
              <input
                id="ab-dmin"
                type="number"
                min={1000}
                max={60000}
                value={delayMinMs}
                onChange={e => setDelayMinMs(Number(e.target.value) || 3000)}
              />
            </div>
            <div className="suite-field">
              <label htmlFor="ab-dmax">Max Delay (ms)</label>
              <input
                id="ab-dmax"
                type="number"
                min={1000}
                max={120000}
                value={delayMaxMs}
                onChange={e => setDelayMaxMs(Number(e.target.value) || 6000)}
              />
            </div>
          </div>

          <button type="button" className="suite-btn suite-btn-primary" disabled={saving} onClick={() => void handleCreate()}>
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
            Create Campaign
          </button>
        </div>

        <div className="suite-card">
          <h2 className="suite-card-title">
            <Repeat size={18} /> Active Campaigns ({items.length})
          </h2>
          {loading ? (
            <div className="suite-empty">Loading campaigns...</div>
          ) : items.length === 0 ? (
            <div className="suite-empty">No recurring broadcasts configured for this session.</div>
          ) : (
            <div className="suite-list">
              {items.map(item => (
                <div key={item.id} className="suite-item">
                  <div className="suite-item-header">
                    <div>
                      <strong style={{ color: 'var(--text-primary)' }}>{item.name}</strong>
                      <div className="suite-meta">
                        Every {item.intervalMinutes} min · {item.scope === 'ALL' ? 'All groups' : `${item.targetGroupIds?.length ?? 0} group(s)`} · Runs: {item.runCount}
                      </div>
                    </div>
                    <span className={`suite-badge ${item.isActive ? 'suite-badge-ok' : 'suite-badge-muted'}`}>
                      {item.isActive ? 'Active' : 'Paused'}
                    </span>
                  </div>
                  <p className="suite-body-preview">{item.content || `[${item.mediaType}] ${item.mediaUrl ?? ''}`}</p>
                  {item.lastStatus && (
                    <div className="suite-meta">
                      Last: {item.lastStatus}
                      {item.lastSentAt ? ` · ${new Date(item.lastSentAt).toLocaleString()}` : ''}
                    </div>
                  )}
                  {item.lastError && <div className="suite-error-text">{item.lastError}</div>}
                  <div className="suite-actions">
                    <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => void toggleActive(item)}>
                      {item.isActive ? <Pause size={13} /> : <Play size={13} />}
                      {item.isActive ? 'Pause' : 'Resume'}
                    </button>
                    <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => void runNow(item)}>
                      <Zap size={13} /> Run Now
                    </button>
                    <button type="button" className="suite-btn suite-btn-danger suite-btn-sm" onClick={() => void removeItem(item)}>
                      <Trash2 size={13} /> Delete
                    </button>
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
