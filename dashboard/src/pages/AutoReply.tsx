import { useCallback, useEffect, useState } from 'react';
import { Bot, Loader2, Pause, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { automationApi, type AutomationRule, type AutomationRuleCondition } from '../services/api';
import { useSessionsQuery } from '../hooks/queries';
import { useToast } from '../hooks/useToast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { PageHeader } from '../components/PageHeader';
import './AutomationPages.css';

type ChatScope = 'ALL' | 'individual' | 'group';
type MatchOp = 'contains' | 'equals';

export function AutoReplyPage() {
  useDocumentTitle('Auto Reply');
  const toast = useToast();
  const { data: sessions = [] } = useSessionsQuery();

  const [sessionId, setSessionId] = useState('');
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [loading, setLoading] = useState(false);

  const [name, setName] = useState('');
  const [scope, setScope] = useState<ChatScope>('ALL');
  const [matchOp, setMatchOp] = useState<MatchOp>('contains');
  const [keyword, setKeyword] = useState('');
  const [replyText, setReplyText] = useState('');
  const [cooldownSeconds, setCooldownSeconds] = useState(60);
  const [allowList, setAllowList] = useState('');
  const [denyList, setDenyList] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!sessionId && sessions.length > 0) {
      const ready = sessions.find(s => s.status === 'ready');
      setSessionId((ready ?? sessions[0]).id);
    }
  }, [sessions, sessionId]);

  const loadRules = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    try {
      setRules(await automationApi.list(sessionId));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load auto-reply rules');
    } finally {
      setLoading(false);
    }
  }, [sessionId, toast]);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const parseIds = (raw: string): string[] =>
    raw
      .split(/[\r\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => (s.includes('@') ? s : `${s.replace(/\D/g, '')}@c.us`))
      .filter(s => s !== '@c.us');

  const handleCreate = async () => {
    if (!sessionId) return;
    if (!name.trim() || !replyText.trim()) {
      toast.warning('Enter both rule name and reply text');
      return;
    }

    const conditions: AutomationRuleCondition[] = [];
    if (scope !== 'ALL') {
      conditions.push({ field: 'kind', operator: 'is', value: scope });
    }
    if (keyword.trim()) {
      conditions.push({ field: 'body', operator: matchOp, value: keyword.trim() });
    }
    const allowed = parseIds(allowList);
    if (allowed.length > 0) {
      conditions.push({ field: 'chatId', operator: 'is', value: allowed });
    }
    const denied = parseIds(denyList);
    if (denied.length > 0) {
      conditions.push({ field: 'chatId', operator: 'isNot', value: denied });
    }

    setSaving(true);
    try {
      await automationApi.create(sessionId, {
        name: name.trim(),
        replyText: replyText.trim(),
        conditions: conditions.length > 0 ? { conditions } : null,
        cooldownSeconds,
        enabled: true,
      });
      setName('');
      setKeyword('');
      setReplyText('');
      setAllowList('');
      setDenyList('');
      toast.success('Auto-reply rule created');
      await loadRules();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create rule');
    } finally {
      setSaving(false);
    }
  };

  const toggleRule = async (rule: AutomationRule) => {
    try {
      await automationApi.update(sessionId, rule.id, { enabled: !rule.enabled });
      await loadRules();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update rule');
    }
  };

  const deleteRule = async (rule: AutomationRule) => {
    try {
      await automationApi.remove(sessionId, rule.id);
      toast.success('Rule deleted');
      await loadRules();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete rule');
    }
  };

  const describeConditions = (rule: AutomationRule): string => {
    const conds = rule.conditions?.conditions ?? [];
    if (conds.length === 0) return 'All inbound messages';
    return conds
      .map(c => {
        const val = Array.isArray(c.value) ? `${c.value.length} chat(s)` : String(c.value ?? '');
        return `${c.field} ${c.operator} ${val}`;
      })
      .join(' · ');
  };

  return (
    <div className="suite-page">
      <PageHeader
        title="Auto Reply"
        subtitle="Manage keyword, context (private/group), and allow/block-list auto-replies powered by OpenWA's automation engine."
        actions={
          <button type="button" className="suite-btn suite-btn-secondary suite-btn-sm" onClick={() => void loadRules()}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        }
      />

      <div className="suite-grid">
        <div className="suite-card">
          <h2 className="suite-card-title">
            <Plus size={18} /> New Auto-Reply Rule
          </h2>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="ar-session">Session</label>
              <select id="ar-session" value={sessionId} onChange={e => setSessionId(e.target.value)}>
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.status})
                  </option>
                ))}
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="ar-name">Rule Name</label>
              <input
                id="ar-name"
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="Pricing Reply"
              />
            </div>
          </div>

          <div className="suite-row-3">
            <div className="suite-field">
              <label htmlFor="ar-scope">Chat Context</label>
              <select id="ar-scope" value={scope} onChange={e => setScope(e.target.value as ChatScope)}>
                <option value="ALL">All Chats</option>
                <option value="individual">Private Only</option>
                <option value="group">Groups Only</option>
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="ar-op">Match Mode</label>
              <select id="ar-op" value={matchOp} onChange={e => setMatchOp(e.target.value as MatchOp)}>
                <option value="contains">Contains</option>
                <option value="equals">Exact Match</option>
              </select>
            </div>
            <div className="suite-field">
              <label htmlFor="ar-cooldown">Cooldown (sec)</label>
              <input
                id="ar-cooldown"
                type="number"
                min={0}
                max={86400}
                value={cooldownSeconds}
                onChange={e => setCooldownSeconds(Number(e.target.value) || 0)}
              />
            </div>
          </div>

          <div className="suite-field">
            <label htmlFor="ar-kw">Keyword / Phrase (optional — empty matches all in scope)</label>
            <input
              id="ar-kw"
              type="text"
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder="e.g. price, package, info"
            />
          </div>

          <div className="suite-field">
            <label htmlFor="ar-reply">Reply Text</label>
            <textarea
              id="ar-reply"
              rows={4}
              value={replyText}
              onChange={e => setReplyText(e.target.value)}
              placeholder="Thanks for messaging! Here are our plans..."
            />
          </div>

          <div className="suite-row">
            <div className="suite-field">
              <label htmlFor="ar-allow">Whitelist Chats (optional)</label>
              <textarea
                id="ar-allow"
                rows={2}
                value={allowList}
                onChange={e => setAllowList(e.target.value)}
                placeholder="919876543210, 1203...@g.us"
              />
            </div>
            <div className="suite-field">
              <label htmlFor="ar-deny">Blacklist Chats (optional)</label>
              <textarea
                id="ar-deny"
                rows={2}
                value={denyList}
                onChange={e => setDenyList(e.target.value)}
                placeholder="919000000000"
              />
            </div>
          </div>

          <button
            type="button"
            className="suite-btn suite-btn-primary"
            disabled={saving}
            onClick={() => void handleCreate()}
          >
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Bot size={16} />}
            Create Rule
          </button>
        </div>

        <div className="suite-card">
          <h2 className="suite-card-title">
            <Bot size={18} /> Active Rules ({rules.length})
          </h2>
          {loading ? (
            <div className="suite-empty">Loading rules...</div>
          ) : rules.length === 0 ? (
            <div className="suite-empty">No auto-reply rules configured for this session yet.</div>
          ) : (
            <div className="suite-list">
              {rules.map(rule => (
                <div key={rule.id} className="suite-item">
                  <div className="suite-item-header">
                    <div>
                      <strong style={{ color: 'var(--text-primary)' }}>{rule.name}</strong>
                      <div className="suite-meta">
                        {describeConditions(rule)} · Cooldown: {rule.cooldownSeconds}s
                      </div>
                    </div>
                    <span className={`suite-badge ${rule.enabled ? 'suite-badge-ok' : 'suite-badge-muted'}`}>
                      {rule.enabled ? 'Enabled' : 'Paused'}
                    </span>
                  </div>
                  <p className="suite-body-preview">{rule.replyText}</p>
                  <div className="suite-actions">
                    <button
                      type="button"
                      className="suite-btn suite-btn-secondary suite-btn-sm"
                      onClick={() => void toggleRule(rule)}
                    >
                      {rule.enabled ? <Pause size={13} /> : <Play size={13} />}
                      {rule.enabled ? 'Pause' : 'Enable'}
                    </button>
                    <button
                      type="button"
                      className="suite-btn suite-btn-danger suite-btn-sm"
                      onClick={() => void deleteRule(rule)}
                    >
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
