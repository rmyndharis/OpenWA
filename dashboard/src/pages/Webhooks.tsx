import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Plus,
  Edit,
  Trash2,
  Play,
  ExternalLink,
  Loader2,
  Webhook as WebhookIcon,
  Check,
  AlertCircle,
  Filter,
  X,
} from 'lucide-react';
import { webhookApi, type UpdateWebhookRequest, type Webhook, type WebhookFilters } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { availableEventNames } from '../utils/webhookEvents';
import { conditionSummary } from '../utils/enumLabels';
import { buildHeaderMap, generateSecret, secretError, type HeaderRow } from '../utils/webhookAuth';
import { copyToClipboard } from '../utils/clipboard';
import { filtersIncomplete } from '../utils/webhookFilters';
import { isComposingKey } from '../utils/composition';
import { isHttpMediaUrl } from '../utils/bulkMedia';
import { wordReadError } from '../utils/timeoutText';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import {
  useWebhooksQuery,
  useSessionsQuery,
  useSessionChatsQuery,
  useCreateWebhookMutation,
  useUpdateWebhookMutation,
  useDeleteWebhookMutation,
} from '../hooks/queries';
import { PageHeader } from '../components/PageHeader';
import { FilterBuilder } from '../components/FilterBuilder';
import { Modal } from '../components/Modal';
import './Webhooks.css';

// Filters only apply to message.* events (the wildcard subscribes to them too).
const supportsFilters = (events: string[]) => events.some(e => e === '*' || e.startsWith('message.'));

// The gateway refuses filters past its limits and an id or enum condition with no values, and a new
// condition starts as "sender is" with none, so an untouched one would come back as a raw error.
const filtersInvalid = (events: string[], filters: WebhookFilters | null | undefined) =>
  supportsFilters(events) && filtersIncomplete(filters);

// Filters badge with a hover/focus popover listing the configured conditions. The popover is
// fixed-positioned from the badge's rect so the card's `overflow: hidden` doesn't clip it.
function FilterBadge({ filters }: { filters: WebhookFilters }) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const openAt = (el: HTMLElement) => setAnchor(el.getBoundingClientRect());
  const close = () => setAnchor(null);

  // Below the badge at its left edge when that fits; otherwise above it, and pulled back from the screen edges.
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!anchor || !popover) return;
    const gap = 6;
    const margin = 8;
    // Measured with all the room the viewport allows, because the box shrinks to the space left of its edge.
    popover.style.left = `${margin}px`;
    const { offsetWidth: width, offsetHeight: height } = popover;
    const fitsBelow = anchor.bottom + gap + height <= window.innerHeight - margin;
    Object.assign(popover.style, {
      top: `${fitsBelow ? anchor.bottom + gap : Math.max(margin, anchor.top - gap - height)}px`,
      left: `${Math.min(Math.max(margin, anchor.left), window.innerWidth - width - margin)}px`,
    });
  }, [anchor]);

  // Escape puts the popover away without moving the pointer or focus, whether hover or focus opened it. Bound as the
  // popover is committed: a hover is no discrete event, so a passive effect would bind after it is on screen.
  const isOpen = anchor !== null;
  useLayoutEffect(() => {
    if (!isOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isComposingKey(event) || event.defaultPrevented) return;
      event.preventDefault();
      setAnchor(null);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [isOpen]);

  return (
    <span
      className="filter-badge filter-badge-interactive"
      tabIndex={0}
      onMouseEnter={e => openAt(e.currentTarget)}
      onMouseLeave={close}
      onFocus={e => openAt(e.currentTarget)}
      onBlur={close}
    >
      <Filter size={12} />
      {t('webhooks.filters.badge', { count: filters.conditions.length })}
      {anchor && (
        <div
          className="filter-popover"
          ref={popoverRef}
          style={{ top: anchor.bottom + 6, left: anchor.left }}
          role="tooltip"
        >
          <div className="filter-popover-title">{t('webhooks.filters.title')}</div>
          {filters.conditions.map((condition, i) => (
            <div key={i} className="filter-popover-row">
              {conditionSummary(condition, t)}
            </div>
          ))}
        </div>
      )}
    </span>
  );
}

// Name/value rows for the webhook's custom delivery headers. Values are plain text on purpose: a
// password field could be autofilled with the dashboard's own API key and sent to the receiver.
function HeaderRowsEditor({ rows, onChange }: { rows: HeaderRow[]; onChange: (rows: HeaderRow[]) => void }) {
  const { t } = useTranslation();
  const update = (index: number, patch: Partial<HeaderRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <>
      {rows.map((row, index) => (
        <div key={index} className="filter-row header-row">
          <input
            type="text"
            aria-label={t('webhooks.auth.headerName')}
            placeholder={t('webhooks.auth.headerName')}
            autoComplete="off"
            spellCheck={false}
            value={row.name}
            onChange={e => update(index, { name: e.target.value })}
          />
          <input
            type="text"
            aria-label={t('webhooks.auth.headerValue')}
            placeholder={t('webhooks.auth.headerValue')}
            autoComplete="off"
            spellCheck={false}
            value={row.value}
            onChange={e => update(index, { value: e.target.value })}
          />
          <button
            type="button"
            className="filter-remove"
            title={t('webhooks.auth.removeHeader')}
            aria-label={t('webhooks.auth.removeHeader')}
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            <X size={16} />
          </button>
        </div>
      ))}
      <button type="button" className="filter-add" onClick={() => onChange([...rows, { name: '', value: '' }])}>
        <Plus size={14} />
        {t('webhooks.auth.addHeader')}
      </button>
    </>
  );
}

// The secret input with Generate and Copy. The field stays a password input, so Copy is how a generated
// value reaches the receiver's configuration.
function SecretField({
  id,
  value,
  onChange,
  placeholder,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  return (
    <div className="secret-row">
      <input
        id={id}
        type="password"
        autoComplete="new-password"
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={e => onChange(e.target.value)}
      />
      <button type="button" className="btn-secondary" disabled={disabled} onClick={() => onChange(generateSecret())}>
        {t('webhooks.auth.generateSecret')}
      </button>
      <button
        type="button"
        className="btn-secondary"
        disabled={disabled || !value}
        onClick={async () => {
          if (await copyToClipboard(value)) toast.success(t('webhooks.auth.secretCopied'));
          else toast.error(t('common.copyFailed'));
        }}
      >
        {t('webhooks.auth.copySecret')}
      </button>
    </div>
  );
}

const emptyNewAuth = { secret: '', headers: [] as HeaderRow[] };
// The stored secret and headers are never returned, so an edit starts blank and sends neither unless
// the operator acts: leaving the section alone keeps whatever the webhook already has.
const emptyEditAuth = { secret: '', removeSecret: false, replaceHeaders: false, headers: [] as HeaderRow[] };

export function Webhooks() {
  const { t } = useTranslation();
  useDocumentTitle(t('webhooks.title'));
  const { canWrite, deniedPermissions = [] } = useRole();
  // GET /webhooks is OPERATOR-only and the gateway records every refusal as a failed authentication, so a key
  // that cannot write is not sent it. For the same reason a key blocked from sessions:read is not sent the session
  // list (it only names the cards' sessions and feeds Add webhook's picker, so Add webhook is not offered either),
  // nor one blocked from the chat list's capabilities the chats behind the filter suggestions.
  const { data: webhooks = [], isLoading: loadingWebhooks, error: webhooksError } = useWebhooksQuery(canWrite);
  const canReadSessions = !deniedPermissions.includes('sessions:read');
  const canReadChats = !deniedPermissions.includes('chats:read') && !deniedPermissions.includes('messages:read');
  const { data: sessions = [] } = useSessionsQuery(undefined, canReadSessions);
  const loading = loadingWebhooks;
  const createMutation = useCreateWebhookMutation();
  const updateMutation = useUpdateWebhookMutation();
  const deleteMutation = useDeleteWebhookMutation();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ sessionId: string; id: string; url: string } | null>(null);
  // `unsure` is what a save without an answer sent.
  const [editWebhook, setEditWebhook] = useState<(Webhook & { stored: Webhook; unsure?: UpdateWebhookRequest }) | null>(
    null,
  );
  // A URL and filters that are as they are stored are neither checked nor sent: a webhook can be stored with some this
  // form would refuse, and it still has to be possible to switch it off. What a save without an answer sent can be
  // stored by now, so it is sent again even when it was put back.
  const editUrlChanged =
    !!editWebhook && (editWebhook.url !== editWebhook.stored.url || editWebhook.unsure?.url !== undefined);
  const editFiltersChanged =
    !!editWebhook &&
    (JSON.stringify(editWebhook.filters ?? null) !== JSON.stringify(editWebhook.stored.filters ?? null) ||
      editWebhook.unsure?.filters !== undefined);
  const [newWebhook, setNewWebhook] = useState<{
    url: string;
    events: string[];
    sessionId: string;
    filters: WebhookFilters | null;
  }>({ url: '', events: ['message.received'], sessionId: '', filters: null });
  const [newAuth, setNewAuth] = useState(emptyNewAuth);
  const [editAuth, setEditAuth] = useState(emptyEditAuth);
  // Of whichever modal is open, as the filter editor of a closed one is gone.
  const [filterTextsLeft, setFilterTextsLeft] = useState(0);
  // Webhooks whose test delivery is in flight. One id per webhook, so testing another neither ends this
  // one's spinner nor lets a second click send a duplicate delivery.
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(new Set());
  const creatingRef = useRef(false);
  const deletingRef = useRef(false);
  const editingRef = useRef(false);
  const testingIdsRef = useRef(new Set<string>());
  const toast = useToast();

  // Single source for the contact/group autocomplete in whichever modal is open.
  const activeSessionId = showEditModal ? (editWebhook?.sessionId ?? '') : newWebhook.sessionId;
  const { data: chats = [] } = useSessionChatsQuery(
    activeSessionId,
    canReadChats && (showCreateModal || showEditModal),
  );

  const eventDescription = (name: string) => {
    if (name === '*') return t('webhooks.eventDescriptions.all');
    return t(`webhooks.eventDescriptions.${name}`, { defaultValue: name });
  };

  // The gateway requires a URL, at least one event and complete filters, so the buttons stay disabled
  // until all are set instead of surfacing the raw validation message in a toast.
  const newHeaders = buildHeaderMap(newAuth.headers);
  const newAuthError = secretError(newAuth.secret) ?? (newHeaders.ok ? null : newHeaders.error);
  const editHeaders = buildHeaderMap(editAuth.headers);
  const editAuthError =
    (editAuth.removeSecret ? null : secretError(editAuth.secret)) ??
    (editAuth.replaceHeaders && !editHeaders.ok ? editHeaders.error : null);
  // The gateway takes an http(s) URL of at most 2048 code points (webhook.dto.ts). A production gateway answers anything
  // else with a bare "Bad Request" that names no field.
  const urlError = (url: string): string | null => {
    if (!url.trim()) return null;
    if (/[\s<>]/.test(url) || !isHttpMediaUrl(url) || new URL(url).hostname.includes('_')) {
      return t('webhooks.urlInvalid');
    }
    const count = [...url].length;
    return count > 2048 ? t('common.fieldTooLong', { max: 2048, count }) : null;
  };
  const newUrlError = urlError(newWebhook.url);
  const editUrlError = editWebhook && editUrlChanged ? urlError(editWebhook.url) : null;
  const canCreate =
    !createMutation.isPending &&
    !!newWebhook.url.trim() &&
    !newUrlError &&
    !!newWebhook.sessionId &&
    newWebhook.events.length > 0 &&
    !filtersInvalid(newWebhook.events, newWebhook.filters) &&
    filterTextsLeft === 0 &&
    !newAuthError;
  const editFiltersInvalid =
    !!editWebhook && editFiltersChanged && filtersInvalid(editWebhook.events, editWebhook.filters);
  const canSave =
    !!editWebhook &&
    !updateMutation.isPending &&
    !!editWebhook.url.trim() &&
    !editUrlError &&
    editWebhook.events.length > 0 &&
    !editFiltersInvalid &&
    filterTextsLeft === 0 &&
    !editAuthError;

  const handleCreate = async () => {
    // The gateway saves every create it receives, so a double click would register the webhook twice.
    if (creatingRef.current || !canCreate) return;
    creatingRef.current = true;
    try {
      await createMutation.mutateAsync({
        sessionId: newWebhook.sessionId,
        url: newWebhook.url,
        events: newWebhook.events,
        // Don't persist message-filters when no message events are selected (the filter UI is hidden).
        filters: supportsFilters(newWebhook.events) ? newWebhook.filters : null,
        // Both are optional: an empty secret would be refused (minimum 16), and no rows means no headers.
        ...(newAuth.secret ? { secret: newAuth.secret } : {}),
        ...(newHeaders.ok && Object.keys(newHeaders.headers).length > 0 ? { headers: newHeaders.headers } : {}),
      });
      setShowCreateModal(false);
      setNewWebhook({ url: '', events: ['message.received'], sessionId: '', filters: null });
      setNewAuth(emptyNewAuth);
      toast.success(t('webhooks.toasts.created'));
    } catch (err) {
      toast.error(
        t('webhooks.toasts.createFailed', {
          message: err instanceof Error ? err.message : t('common.unknownError'),
        }),
      );
    } finally {
      creatingRef.current = false;
    }
  };

  const confirmDelete = (sessionId: string, id: string, url: string) => {
    setDeleteTarget({ sessionId, id, url });
    setShowDeleteModal(true);
  };

  const handleDelete = async () => {
    // A second click would send a second DELETE, which finds the row gone and reports a failure.
    if (deletingRef.current || !deleteTarget || deleteMutation.isPending) return;
    deletingRef.current = true;
    try {
      await deleteMutation.mutateAsync({ sessionId: deleteTarget.sessionId, id: deleteTarget.id });
      setShowDeleteModal(false);
      setDeleteTarget(null);
      toast.success(t('webhooks.toasts.deleted'));
    } catch (err) {
      toast.error(
        t('webhooks.toasts.deleteFailed', {
          message: err instanceof Error ? err.message : t('common.unknownError'),
        }),
      );
    } finally {
      deletingRef.current = false;
    }
  };

  const handleTest = async (sessionId: string, id: string) => {
    if (testingIdsRef.current.has(id)) return;
    testingIdsRef.current.add(id);
    setTestingIds(current => new Set(current).add(id));
    try {
      const result = await webhookApi.test(sessionId, id);
      if (result.success) {
        toast.success(t('webhooks.toasts.testOk', { status: result.statusCode }));
      } else {
        toast.error(
          t('webhooks.toasts.testFailed', {
            message: result.error || t('webhooks.toasts.testStatus', { status: result.statusCode }),
          }),
        );
      }
    } catch (err) {
      toast.error(
        t('webhooks.toasts.testError', {
          message: err instanceof Error ? err.message : t('common.unknownError'),
        }),
      );
    } finally {
      testingIdsRef.current.delete(id);
      setTestingIds(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  const openEdit = (webhook: Webhook) => {
    setEditWebhook({ ...webhook, stored: webhook });
    setEditAuth(emptyEditAuth);
    setShowEditModal(true);
  };

  const handleEdit = async () => {
    if (editingRef.current || !editWebhook || !canSave) return;
    editingRef.current = true;
    const data: UpdateWebhookRequest = {
      ...(editUrlChanged && { url: editWebhook.url }),
      events: editWebhook.events,
      active: editWebhook.active,
      // Clear message-filters if the edit removed all message events (the filter UI is hidden then).
      ...(!supportsFilters(editWebhook.events)
        ? { filters: null }
        : editFiltersChanged && { filters: editWebhook.filters ?? null }),
      // Only an explicit action touches the stored credentials: '' removes the secret, and
      // `headers` replaces the whole stored map ({} clears it).
      ...(editAuth.removeSecret ? { secret: '' } : editAuth.secret ? { secret: editAuth.secret } : {}),
      ...(editAuth.replaceHeaders && editHeaders.ok ? { headers: editHeaders.headers } : {}),
    };
    try {
      await updateMutation.mutateAsync({ sessionId: editWebhook.sessionId, id: editWebhook.id, data });
      setShowEditModal(false);
      setEditWebhook(null);
      setEditAuth(emptyEditAuth);
      toast.success(t('webhooks.toasts.updated'));
    } catch (err) {
      const { status = 0 } = err as { status?: number };
      if (status < 400 || status >= 500) setEditWebhook(prev => prev && { ...prev, unsure: data });
      toast.error(
        t('webhooks.toasts.updateFailed', {
          message: err instanceof Error ? err.message : t('common.unknownError'),
        }),
      );
    } finally {
      editingRef.current = false;
    }
  };

  const toggleEditEvent = (event: string) => {
    if (!editWebhook) return;
    setEditWebhook({
      ...editWebhook,
      events: editWebhook.events.includes(event)
        ? editWebhook.events.filter(e => e !== event)
        : [...editWebhook.events, event],
    });
  };

  const toggleNewEvent = (event: string) => {
    setNewWebhook(prev => ({
      ...prev,
      events: prev.events.includes(event) ? prev.events.filter(e => e !== event) : [...prev.events, event],
    }));
  };

  if (loading) {
    return (
      <div
        className="webhooks-page"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  return (
    <div className="webhooks-page">
      <PageHeader
        title={t('webhooks.title')}
        subtitle={t('webhooks.subtitle')}
        actions={
          canWrite &&
          canReadSessions && (
            <button className="btn-primary" onClick={() => setShowCreateModal(true)}>
              <Plus size={18} />
              {t('webhooks.addWebhook')}
            </button>
          )
        }
      />

      {/* With nothing cached the list area itself explains the failure; this banner covers a failed
          background refetch that keeps the cached list on screen. */}
      {webhooksError && webhooks.length > 0 && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('dashboard.loadError')}</span>
        </div>
      )}

      {/* Each modal stays open while its request is in flight: the success resets the modal's state, which
          by then could hold another webhook opened after a close. */}
      {showCreateModal && (
        <Modal
          open
          onClose={() => !creatingRef.current && !createMutation.isPending && setShowCreateModal(false)}
          hideCloseButton={createMutation.isPending}
          title={t('webhooks.createTitle')}
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !creatingRef.current && !createMutation.isPending && setShowCreateModal(false)}
                disabled={createMutation.isPending}
              >
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={handleCreate} disabled={!canCreate}>
                {t('common.create')}
              </button>
            </>
          }
        >
          <label htmlFor="wh-1">{t('webhooks.session')}</label>
          <select
            id="wh-1"
            value={newWebhook.sessionId}
            onChange={e => setNewWebhook({ ...newWebhook, sessionId: e.target.value })}
          >
            <option value="">{t('webhooks.selectSession')}</option>
            {sessions.map(s => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <label htmlFor="wh-2">{t('common.url')}</label>
          <input
            id="wh-2"
            type="url"
            placeholder="https://..."
            value={newWebhook.url}
            onChange={e => setNewWebhook({ ...newWebhook, url: e.target.value })}
          />
          {newUrlError && (
            <span className="hint error" role="status">
              {newUrlError}
            </span>
          )}
          <label>{t('webhooks.events')}</label>
          <div className="event-tags">
            {availableEventNames.map(name => {
              const isSelected = newWebhook.events.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={isSelected}
                  className={`event-tag ${isSelected ? 'selected' : ''}`}
                  onClick={() => toggleNewEvent(name)}
                >
                  {isSelected && <Check size={12} className="tag-check-icon" />}
                  {name}
                </button>
              );
            })}
          </div>
          {newWebhook.events.length === 0 && (
            <span className="hint error" role="status">
              {t('webhooks.noEvents')}
            </span>
          )}
          {supportsFilters(newWebhook.events) && (
            <FilterBuilder
              filters={newWebhook.filters}
              onChange={filters => setNewWebhook(prev => ({ ...prev, filters }))}
              chats={chats}
              setTextsLeft={setFilterTextsLeft}
            />
          )}
          {filtersInvalid(newWebhook.events, newWebhook.filters) && (
            <span className="hint error" role="status">
              {t(
                'webhooks.filters.incomplete',
                'Give every filter condition a value, and use at most 20 conditions, 100 values per condition, 128 characters per ID and 1000 characters of text.',
              )}
            </span>
          )}
          <div className="filter-builder webhook-auth">
            <div className="filter-builder-head">
              <span className="filter-builder-title">{t('webhooks.auth.title')}</span>
              <span className="filter-builder-hint">{t('webhooks.auth.hint')}</span>
            </div>
            <label htmlFor="wh-secret">{t('webhooks.auth.secret')}</label>
            <SecretField
              id="wh-secret"
              value={newAuth.secret}
              onChange={secret => setNewAuth(prev => ({ ...prev, secret }))}
            />
            <span className="filter-builder-hint">{t('webhooks.auth.secretHint')}</span>
            <span className="filter-builder-title">{t('webhooks.auth.headers')}</span>
            <HeaderRowsEditor rows={newAuth.headers} onChange={headers => setNewAuth(prev => ({ ...prev, headers }))} />
            {newAuthError && (
              <span className="hint error" role="status">
                {t(newAuthError)}
              </span>
            )}
          </div>
        </Modal>
      )}

      {showEditModal && editWebhook && (
        <Modal
          open
          onClose={() => !editingRef.current && !updateMutation.isPending && setShowEditModal(false)}
          hideCloseButton={updateMutation.isPending}
          title={t('webhooks.editTitle')}
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !editingRef.current && !updateMutation.isPending && setShowEditModal(false)}
                disabled={updateMutation.isPending}
              >
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={handleEdit} disabled={!canSave}>
                {t('webhooks.saveChanges')}
              </button>
            </>
          }
        >
          <label htmlFor="wh-3">{t('common.url')}</label>
          <input
            id="wh-3"
            type="url"
            value={editWebhook.url}
            onChange={e => setEditWebhook({ ...editWebhook, url: e.target.value })}
          />
          {editUrlError && (
            <span className="hint error" role="status">
              {editUrlError}
            </span>
          )}
          <label>{t('webhooks.events')}</label>
          <div className="event-tags">
            {availableEventNames.map(name => {
              const isSelected = editWebhook.events.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={isSelected}
                  className={`event-tag ${isSelected ? 'selected' : ''}`}
                  onClick={() => toggleEditEvent(name)}
                >
                  {isSelected && <Check size={12} className="tag-check-icon" />}
                  {name}
                </button>
              );
            })}
          </div>
          {editWebhook.events.length === 0 && (
            <span className="hint error" role="status">
              {t('webhooks.noEvents')}
            </span>
          )}
          {supportsFilters(editWebhook.events) && (
            <FilterBuilder
              filters={editWebhook.filters}
              onChange={filters => setEditWebhook(prev => (prev ? { ...prev, filters } : prev))}
              chats={chats}
              setTextsLeft={setFilterTextsLeft}
            />
          )}
          {editFiltersInvalid && (
            <span className="hint error" role="status">
              {t(
                'webhooks.filters.incomplete',
                'Give every filter condition a value, and use at most 20 conditions, 100 values per condition, 128 characters per ID and 1000 characters of text.',
              )}
            </span>
          )}
          <div className="filter-builder webhook-auth">
            <div className="filter-builder-head">
              <span className="filter-builder-title">{t('webhooks.auth.title')}</span>
              <span className="filter-builder-hint">{t('webhooks.auth.editHint')}</span>
            </div>
            <label htmlFor="wh-edit-secret">{t('webhooks.auth.secret')}</label>
            <SecretField
              id="wh-edit-secret"
              placeholder={t('webhooks.auth.secretKeepPlaceholder')}
              disabled={editAuth.removeSecret}
              value={editAuth.secret}
              onChange={secret => setEditAuth(prev => ({ ...prev, secret }))}
            />
            <label className="webhook-auth-check">
              <input
                type="checkbox"
                checked={editAuth.removeSecret}
                onChange={e => setEditAuth(prev => ({ ...prev, removeSecret: e.target.checked, secret: '' }))}
              />
              {t('webhooks.auth.removeSecret')}
            </label>
            <label className="webhook-auth-check">
              <input
                type="checkbox"
                checked={editAuth.replaceHeaders}
                onChange={e => setEditAuth(prev => ({ ...prev, replaceHeaders: e.target.checked }))}
              />
              {t('webhooks.auth.replaceHeaders')}
            </label>
            {editAuth.replaceHeaders && (
              <>
                <span className="filter-builder-hint">{t('webhooks.auth.replaceHint')}</span>
                <HeaderRowsEditor
                  rows={editAuth.headers}
                  onChange={headers => setEditAuth(prev => ({ ...prev, headers }))}
                />
              </>
            )}
            {editAuthError && (
              <span className="hint error" role="status">
                {t(editAuthError)}
              </span>
            )}
          </div>
          <div className="toggle-group">
            <span className="toggle-label" id="webhook-active-label">
              {t('common.status')}
            </span>
            <label className="toggle-switch">
              <input
                type="checkbox"
                aria-labelledby="webhook-active-label"
                checked={editWebhook.active}
                onChange={e => setEditWebhook({ ...editWebhook, active: e.target.checked })}
              />
              <span className="toggle-slider"></span>
            </label>
            <span className={`toggle-status ${editWebhook.active ? 'active' : 'inactive'}`}>
              {editWebhook.active ? t('common.active') : t('common.inactive')}
            </span>
          </div>
        </Modal>
      )}

      {showDeleteModal && deleteTarget && (
        <Modal
          open
          onClose={() => !deletingRef.current && !deleteMutation.isPending && setShowDeleteModal(false)}
          hideCloseButton={deleteMutation.isPending}
          title={t('webhooks.deleteTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => !deletingRef.current && !deleteMutation.isPending && setShowDeleteModal(false)}
                disabled={deleteMutation.isPending}
              >
                {t('common.cancel')}
              </button>
              <button className="btn-danger" onClick={handleDelete} disabled={deleteMutation.isPending}>
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>{t('webhooks.deleteConfirm')}</p>
          <code
            style={{
              display: 'block',
              marginTop: '0.5rem',
              padding: '0.5rem',
              background: 'var(--bg-light)',
              borderRadius: '4px',
              fontSize: '0.85rem',
              wordBreak: 'break-all',
            }}
          >
            {deleteTarget.url}
          </code>
        </Modal>
      )}

      <div className="webhooks-content">
        <div className="webhooks-list-container">
          {(webhooksError || !canWrite) && webhooks.length === 0 ? (
            // A failed read is not an empty list: a key below operator is refused here (the route is
            // OPERATOR-only, so it is never sent), and a gateway error would otherwise read as "no webhooks
            // configured". The 403 branch stays for a key whose role the page took for a writer's. For such a key the
            // role copy may be wrong (a key restricted to selected chats is refused every webhook route), so it gets
            // the gateway's own reason.
            <div className="empty-table-state" role="alert">
              <AlertCircle size={48} strokeWidth={1} />
              {!canWrite || (webhooksError as { status?: number } | null)?.status === 403 ? (
                <>
                  <h3>{t('webhooks.empty.forbiddenTitle')}</h3>
                  <p>{canWrite ? webhooksError?.message : t('webhooks.empty.forbiddenDesc')}</p>
                </>
              ) : (
                <>
                  <h3>{t('webhooks.empty.loadErrorTitle')}</h3>
                  <p>{webhooksError && wordReadError(webhooksError.message, t)}</p>
                </>
              )}
            </div>
          ) : webhooks.length === 0 ? (
            <div className="empty-table-state">
              <WebhookIcon size={48} strokeWidth={1} />
              <h3>{t('webhooks.empty.title')}</h3>
              <p>{t('webhooks.empty.description')}</p>
            </div>
          ) : (
            <div className="webhooks-card-list">
              {webhooks.map(webhook => {
                const sessionName =
                  sessions.find(s => s.id === webhook.sessionId)?.name || webhook.sessionId.substring(0, 12);
                return (
                  <div key={webhook.id} className="webhook-card">
                    <div className="webhook-card-header">
                      <div className="webhook-url-row">
                        <ExternalLink size={16} className="webhook-url-icon" />
                        <code className="webhook-url">{webhook.url}</code>
                      </div>
                      <div className="webhook-card-actions">
                        <button
                          className="icon-btn"
                          title={t('webhooks.actions.test')}
                          onClick={() => handleTest(webhook.sessionId, webhook.id)}
                          disabled={testingIds.has(webhook.id)}
                        >
                          {testingIds.has(webhook.id) ? (
                            <Loader2 size={16} className="animate-spin" />
                          ) : (
                            <Play size={16} />
                          )}
                        </button>
                        {canWrite && (
                          <>
                            <button
                              className="icon-btn"
                              title={t('webhooks.actions.edit')}
                              onClick={() => openEdit(webhook)}
                            >
                              <Edit size={16} />
                            </button>
                            <button
                              className="icon-btn danger"
                              title={t('webhooks.actions.delete')}
                              onClick={() => confirmDelete(webhook.sessionId, webhook.id, webhook.url)}
                            >
                              <Trash2 size={16} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="webhook-card-body">
                      <div className="webhook-meta">
                        <div className="webhook-meta-item">
                          <span className="webhook-meta-label">{t('webhooks.columns.session')}</span>
                          <span className="webhook-meta-value">{sessionName}</span>
                        </div>
                        <div className="webhook-meta-item">
                          <span className="webhook-meta-label">{t('webhooks.columns.status')}</span>
                          <span className={`status-badge ${webhook.active ? 'active' : 'inactive'}`}>
                            {webhook.active ? t('common.active') : t('common.inactive')}
                          </span>
                        </div>
                      </div>
                      <div className="webhook-events">
                        <span className="webhook-meta-label">{t('webhooks.columns.events')}</span>
                        <div className="events-cell">
                          {webhook.events.map((event: string) => (
                            <span key={event} className="event-tag">
                              {event}
                            </span>
                          ))}
                          {webhook.filters?.conditions?.length ? <FilterBadge filters={webhook.filters} /> : null}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="events-reference">
          <h3>{t('webhooks.available')}</h3>
          <div className="events-list">
            {availableEventNames.map(name => (
              <div key={name} className="event-item">
                <code>{name}</code>
                <span>{eventDescription(name)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
