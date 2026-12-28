import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, AlertTriangle, Bot, Edit, Loader2, Pause, Play, Plus, Trash2 } from 'lucide-react';
import type { AutomationRule, WebhookFilters } from '../services/api';
import {
  useAutomationRulesQuery,
  useCreateAutomationRuleMutation,
  useDeleteAutomationRuleMutation,
  useSessionChatsQuery,
  useSessionsQuery,
  useUpdateAutomationRuleMutation,
} from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToastActions } from '../hooks/useToast';
import { captionLength } from '../utils/bulkMedia';
import { conditionSummary } from '../utils/enumLabels';
import { normalizePhoneText } from '../utils/phone';
import { filtersIncomplete } from '../utils/webhookFilters';
import { wordReadError } from '../utils/timeoutText';
import { FilterBuilder } from '../components/FilterBuilder';
import { Modal } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';
import './AutoReply.css';

// The gateway's limits (automation-rule.dto.ts), past which a production gateway answers a bare "Bad Request" naming no
// field. The name is counted in code points, the reply the way class-validator's MaxLength counts it.
const NAME_MAX_LENGTH = 100;
const REPLY_MAX_LENGTH = 4096;
const COOLDOWN_MAX_SECONDS = 86_400;
// What the gateway stores when a create leaves the quiet period out.
const COOLDOWN_DEFAULT_SECONDS = 60;

type RuleForm = {
  name: string;
  replyText: string;
  conditions: WebhookFilters | null;
  cooldown: string;
};

// A new rule starts limited to one-to-one chats, so groups are answered only when the operator asks for them.
const emptyForm: RuleForm = {
  name: '',
  replyText: '',
  conditions: { conditions: [{ field: 'kind', operator: 'is', value: ['individual'] }] },
  cooldown: '',
};

/** The key of the sentence saying where a rule replies when its conditions do not say it, else null. */
function reachNotice(filters: WebhookFilters | null): string | null {
  const conditions = filters?.conditions ?? [];
  if (conditions.length === 0) return 'autoReply.everyMessage';
  // Whether groups are answered is settled by a condition that names them, or one naming other chats alone.
  const settled = conditions.some(
    ({ field, operator, value }) =>
      field === 'isGroup' ||
      (field === 'chatId' && operator === 'is') ||
      (field === 'kind' && (operator === 'is' || (Array.isArray(value) && value.includes('group')))),
  );
  return settled ? null : 'autoReply.groupsToo';
}

export function AutoReplyPage() {
  const { t } = useTranslation();
  useDocumentTitle(t('autoReply.title'));
  const { canWrite, deniedPermissions = [] } = useRole();
  // What the rule routes ask of a key: a rule sends messages, so saving one needs messages:send too.
  const canDelete = canWrite && !deniedPermissions.includes('automation:write');
  const canSave = canDelete && !deniedPermissions.includes('messages:send');
  const canReadChats = !deniedPermissions.includes('chats:read') && !deniedPermissions.includes('messages:read');
  const { data: sessions = [], isLoading: loadingSessions, error: sessionsError } = useSessionsQuery();
  const [sessionId, setSessionId] = useState('');
  // The rule list is OPERATOR-only and the gateway records every refusal as a failed authentication, so a key that
  // cannot write is not sent it.
  const { data: rules = [], isLoading: loadingRules, error: rulesError } = useAutomationRulesQuery(sessionId, canWrite);
  const createMutation = useCreateAutomationRuleMutation();
  const updateMutation = useUpdateAutomationRuleMutation();
  const deleteMutation = useDeleteAutomationRuleMutation();
  // The open form, with the session and the rule it was opened for: a list that is read again behind it changes neither.
  const [editor, setEditor] = useState<{ sessionId: string; rule: AutomationRule | null; form: RuleForm } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AutomationRule | null>(null);
  const [saving, setSaving] = useState(false);
  const [textsLeft, setTextsLeft] = useState(0);
  // Set in the click itself, where a second click still sees the state of the render before the first one.
  const savingRef = useRef(false);
  const deletingRef = useRef(false);
  const togglingRef = useRef(new Set<string>());
  const nameRef = useRef<HTMLInputElement>(null);
  const toast = useToastActions();
  const { data: chats = [] } = useSessionChatsQuery(editor?.sessionId ?? '', canReadChats && !!editor);

  // Select a session first, and again once the selected one is gone (deleted elsewhere).
  useEffect(() => {
    if (sessions.some(session => session.id === sessionId)) return;
    setSessionId((sessions.find(session => session.status === 'ready') ?? sessions[0])?.id ?? '');
  }, [sessions, sessionId]);

  const reasonOf = (err: unknown) => (err instanceof Error ? err.message : t('common.unknownError'));

  const openEditor = (rule: AutomationRule | null) =>
    setEditor({
      sessionId: rule?.sessionId ?? sessionId,
      rule,
      form: rule
        ? {
            name: rule.name,
            replyText: rule.replyText,
            conditions: rule.conditions,
            cooldown: String(rule.cooldownSeconds),
          }
        : emptyForm,
    });
  const change = (patch: Partial<RuleForm>) =>
    setEditor(current => current && { ...current, form: { ...current.form, ...patch } });
  const closeEditor = () => {
    if (!savingRef.current) setEditor(null);
  };
  const closeDelete = () => {
    if (!deletingRef.current) setDeleteTarget(null);
  };

  const editing = editor?.rule ?? null;
  const form = editor?.form ?? emptyForm;
  const name = form.name.trim();
  const replyText = form.replyText.trim();
  const cooldown = normalizePhoneText(form.cooldown).trim();
  const cooldownInvalid = cooldown !== '' && !(/^\d+$/.test(cooldown) && Number(cooldown) <= COOLDOWN_MAX_SECONDS);
  // The builder hands back a new object for every change, so the same one means the stored conditions were left alone.
  // Those are neither checked nor sent: an edit of the name keeps a condition this form would not accept or show.
  const conditionsChanged = !editing || form.conditions !== editing.conditions;
  // A message that equals an empty text is every picture without a caption, so a rule is not saved with one either.
  const conditionsIncomplete =
    conditionsChanged &&
    (filtersIncomplete(form.conditions) || !!form.conditions?.conditions.some(({ value }) => value === ''));
  const nameLength = [...name].length;
  const replyLength = captionLength(replyText);
  const complete =
    !!name &&
    nameLength <= NAME_MAX_LENGTH &&
    !!replyText &&
    replyLength <= REPLY_MAX_LENGTH &&
    !cooldownInvalid &&
    !conditionsIncomplete &&
    textsLeft === 0;
  const notice = reachNotice(form.conditions);

  const handleSave = async () => {
    if (savingRef.current || !editor || !complete) return;
    savingRef.current = true;
    setSaving(true);
    const data = {
      name,
      replyText,
      ...(conditionsChanged && { conditions: form.conditions }),
      // Left empty, the quiet period is not sent: 0 would switch it off.
      ...(cooldown && { cooldownSeconds: Number(cooldown) }),
    };
    try {
      if (editing) await updateMutation.mutateAsync({ sessionId: editor.sessionId, id: editing.id, data });
      else await createMutation.mutateAsync({ sessionId: editor.sessionId, data });
      setEditor(null);
      toast.success(t(editing ? 'autoReply.toasts.updated' : 'autoReply.toasts.created'));
    } catch (err) {
      const failed = editing ? 'autoReply.toasts.updateFailed' : 'autoReply.toasts.createFailed';
      toast.error(t(failed, { message: reasonOf(err) }));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleToggle = async (rule: AutomationRule) => {
    // A second click before the answer would send the same change again, not its opposite.
    if (togglingRef.current.has(rule.id)) return;
    togglingRef.current.add(rule.id);
    try {
      await updateMutation.mutateAsync({
        sessionId: rule.sessionId,
        id: rule.id,
        data: { enabled: !rule.enabled },
      });
    } catch (err) {
      toast.error(t('autoReply.toasts.updateFailed', { message: reasonOf(err) }));
    } finally {
      togglingRef.current.delete(rule.id);
    }
  };

  const handleDelete = async () => {
    if (deletingRef.current || !deleteTarget) return;
    deletingRef.current = true;
    try {
      await deleteMutation.mutateAsync({ sessionId: deleteTarget.sessionId, id: deleteTarget.id });
      setDeleteTarget(null);
      toast.success(t('autoReply.toasts.deleted'));
    } catch (err) {
      toast.error(t('autoReply.toasts.deleteFailed', { message: reasonOf(err) }));
    } finally {
      deletingRef.current = false;
    }
  };

  if (loadingSessions) {
    return (
      <div className="auto-reply-page">
        <div className="page-state">
          <Loader2 className="animate-spin" size={32} />
        </div>
      </div>
    );
  }

  // What stands in for the list when it holds no rule. A failed read is not an empty list: the gateway may be
  // restarting, or it refuses the key.
  const placeholder = (): { title: string; text: string; failed?: true } | null => {
    if (sessions.length === 0) {
      return sessionsError
        ? { failed: true, title: t('dashboard.loadError'), text: wordReadError(sessionsError.message, t) }
        : { title: t('templates.empty.noSessionsTitle'), text: t('autoReply.empty.noSessions') };
    }
    if (rules.length > 0) return null;
    if (!canWrite) {
      return { failed: true, title: t('autoReply.empty.forbiddenTitle'), text: t('autoReply.empty.forbidden') };
    }
    if (rulesError) {
      // A key whose role allows rules can be refused for another reason, which only the gateway knows.
      const title = rulesError.status === 403 ? 'autoReply.empty.forbiddenTitle' : 'autoReply.empty.loadErrorTitle';
      return { failed: true, title: t(title), text: wordReadError(rulesError.message, t) };
    }
    return { title: t('autoReply.empty.title'), text: t('autoReply.empty.description') };
  };
  const state = placeholder();

  return (
    <div className="auto-reply-page">
      <PageHeader
        title={t('autoReply.title')}
        subtitle={t('autoReply.subtitle')}
        actions={
          <>
            <select
              className="session-select"
              aria-label={t('templates.sessionSelect')}
              value={sessionId}
              onChange={event => setSessionId(event.target.value)}
            >
              {sessions.length === 0 && (
                <option value="">{t(sessionsError ? 'dashboard.loadError' : 'templates.noSessions')}</option>
              )}
              {sessions.map(session => (
                <option key={session.id} value={session.id}>
                  {session.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn-primary"
              onClick={() => openEditor(null)}
              disabled={!canSave || !sessionId}
            >
              <Plus size={18} />
              {t('autoReply.newRule')}
            </button>
          </>
        }
      />

      {rulesError && rules.length > 0 && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('dashboard.loadError')}</span>
        </div>
      )}

      {/* No session selected yet means the effect above has not run: the read is still to start. */}
      {loadingRules || (sessions.length > 0 && !sessionId) ? (
        <div className="page-state">
          <Loader2 className="animate-spin" size={32} />
        </div>
      ) : state ? (
        <div className="page-state" role={state.failed ? 'alert' : undefined}>
          {state.failed ? <AlertCircle size={48} strokeWidth={1} /> : <Bot size={48} strokeWidth={1} />}
          <h2>{state.title}</h2>
          <p>{state.text}</p>
        </div>
      ) : (
        <ol className="rule-list">
          {rules.map(rule => {
            const conditions = rule.conditions?.conditions ?? [];
            const reach = reachNotice(rule.conditions);
            const toggling = updateMutation.isPending && updateMutation.variables.id === rule.id;
            // The words of the button, then the rule it is for.
            const named = (action: string) => t('common.joinedName', { first: action, second: rule.name });
            const toggle = t(rule.enabled ? 'plugins.instances.actions.disable' : 'plugins.instances.actions.enable');
            return (
              <li key={rule.id} className="rule-card">
                <div className="rule-card-header">
                  <h2 className="rule-name">{rule.name}</h2>
                  <span className={`status-badge ${rule.enabled ? 'active' : 'inactive'}`}>
                    {t(rule.enabled ? 'common.active' : 'common.inactive')}
                  </span>
                  <div className="rule-card-actions">
                    {canSave && (
                      <>
                        <button
                          type="button"
                          className="icon-btn"
                          title={toggle}
                          aria-label={named(toggle)}
                          onClick={() => void handleToggle(rule)}
                        >
                          {toggling ? (
                            <Loader2 size={16} className="animate-spin" />
                          ) : rule.enabled ? (
                            <Pause size={16} />
                          ) : (
                            <Play size={16} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t('webhooks.actions.edit')}
                          aria-label={named(t('webhooks.actions.edit'))}
                          onClick={() => openEditor(rule)}
                        >
                          <Edit size={16} />
                        </button>
                      </>
                    )}
                    {canDelete && (
                      <button
                        type="button"
                        className="icon-btn danger"
                        title={t('common.delete')}
                        aria-label={named(t('common.delete'))}
                        onClick={() => setDeleteTarget(rule)}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="rule-card-body">
                  <div>
                    <span className="rule-label">{t('autoReply.conditions')}</span>
                    {conditions.length > 0 && (
                      <ul className="rule-conditions">
                        {conditions.map((condition, index) => (
                          <li key={index}>{conditionSummary(condition, t)}</li>
                        ))}
                      </ul>
                    )}
                    {reach && <p className="reach-notice">{t(reach)}</p>}
                  </div>
                  <div>
                    <span className="rule-label">{t('autoReply.reply')}</span>
                    <p className="rule-reply">{rule.replyText}</p>
                  </div>
                  <div>
                    <span className="rule-label">{t('autoReply.cooldown')}</span>
                    <span>{rule.cooldownSeconds}</span>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {/* Each dialog stays open while its request is in flight, so its outcome belongs to the rule on screen. */}
      {editor && (
        <Modal
          open
          onClose={closeEditor}
          hideCloseButton={saving}
          title={t(editing ? 'autoReply.editTitle' : 'autoReply.createTitle')}
          closeLabel={t('common.close')}
          initialFocusRef={nameRef}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={closeEditor} disabled={saving}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleSave()}
                disabled={saving || !complete}
              >
                {saving && <Loader2 size={18} className="animate-spin" />}
                {t(editing ? 'webhooks.saveChanges' : 'common.create')}
              </button>
            </>
          }
        >
          <span className="hint">
            {t('autoReply.sessionHint', { name: sessions.find(({ id }) => id === editor.sessionId)?.name })}
          </span>

          <label htmlFor="rule-name">{t('common.name')}</label>
          <input
            ref={nameRef}
            id="rule-name"
            type="text"
            value={form.name}
            placeholder={t('autoReply.namePlaceholder')}
            onChange={event => change({ name: event.target.value })}
          />
          {nameLength > NAME_MAX_LENGTH && (
            <span className="hint error" role="status">
              {t('common.fieldTooLong', { max: NAME_MAX_LENGTH, count: nameLength })}
            </span>
          )}

          <label htmlFor="rule-reply">{t('autoReply.reply')}</label>
          <textarea
            id="rule-reply"
            rows={4}
            value={form.replyText}
            placeholder={t('autoReply.replyPlaceholder')}
            onChange={event => change({ replyText: event.target.value })}
          />
          {replyLength > REPLY_MAX_LENGTH && (
            <span className="hint error" role="status">
              {t('common.fieldTooLong', { max: REPLY_MAX_LENGTH, count: replyLength })}
            </span>
          )}

          <FilterBuilder
            title={t('autoReply.conditions')}
            hint={t('autoReply.conditionsHint')}
            filters={form.conditions}
            onChange={conditions => change({ conditions })}
            chats={chats}
            setTextsLeft={setTextsLeft}
          />
          {conditionsIncomplete && (
            <span className="hint error" role="status">
              {t('webhooks.filters.incomplete')}
            </span>
          )}
          {notice && (
            <p className="reach-notice" role="status">
              <AlertTriangle size={16} />
              {t(notice)}
            </p>
          )}

          <label htmlFor="rule-cooldown">{t('autoReply.cooldown')}</label>
          <input
            id="rule-cooldown"
            type="text"
            inputMode="numeric"
            value={form.cooldown}
            placeholder={String(editing?.cooldownSeconds ?? COOLDOWN_DEFAULT_SECONDS)}
            aria-describedby="rule-cooldown-hint"
            onChange={event => change({ cooldown: event.target.value })}
          />
          {cooldownInvalid && (
            <span className="hint error" role="status">
              {t('autoReply.cooldownInvalid', { max: COOLDOWN_MAX_SECONDS })}
            </span>
          )}
          <span className="hint" id="rule-cooldown-hint">
            {t('autoReply.cooldownHint', { seconds: editing?.cooldownSeconds ?? COOLDOWN_DEFAULT_SECONDS })}
          </span>
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          open
          onClose={closeDelete}
          hideCloseButton={deleteMutation.isPending}
          title={t('autoReply.deleteTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={closeDelete} disabled={deleteMutation.isPending}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void handleDelete()}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <Trash2 size={18} />}
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>{t('autoReply.deleteConfirm', { name: deleteTarget.name })}</p>
        </Modal>
      )}
    </div>
  );
}
