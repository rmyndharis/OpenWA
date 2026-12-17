import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import type { FollowUp, FollowUpStatus } from '../services/api';
import {
  useCreateFollowUpMutation,
  useDeleteFollowUpMutation,
  useFollowUpsQuery,
  usePhonebookGroupsQuery,
  useRunFollowUpMutation,
  useSessionsQuery,
  useUpdateFollowUpMutation,
} from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { PageHeader } from '../components/PageHeader';
import { QueryErrorNotice } from '../components/QueryErrorNotice';
import { Modal } from '../components/Modal';
import { parsePipeTargets, PHONE_COUNTRIES, toDateTimeLocalValue } from '../utils/sendTargets';
import { formatPhoneForDisplay } from '../utils/formatPhone';
import {
  buildFollowUpCreatePayload,
  followUpDuePreview,
  validateFollowUpForm,
  type FollowUpFormState,
} from '../utils/sfcForms';
import './FollowUp.css';
import { formatDateTimeID } from '../utils/formatDateId';

type StatusFilter = 'all' | FollowUpStatus;

const STATUS_FILTERS: StatusFilter[] = ['all', 'pending', 'sent', 'failed', 'cancelled'];

function emptyFollowUpForm(sessionId = ''): FollowUpFormState {
  return {
    sessionId,
    targetKind: 'input',
    phonesText: '',
    groupId: '',
    countryCode: '62',
    message: '',
    delayHours: '24',
  };
}

export function FollowUp() {
  const { t } = useTranslation();
  useDocumentTitle(t('followUp.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [formState, setFormState] = useState<FollowUpFormState>(() => emptyFollowUpForm());
  const [formError, setFormError] = useState<string | null>(null);

  const [editing, setEditing] = useState<FollowUp | null>(null);
  const [editMessage, setEditMessage] = useState('');
  const [editDueAt, setEditDueAt] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const [removeTarget, setRemoveTarget] = useState<FollowUp | null>(null);

  const sessionsQuery = useSessionsQuery();
  const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data]);
  const groupsQuery = usePhonebookGroupsQuery();
  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const followUpsQuery = useFollowUpsQuery(statusFilter === 'all' ? undefined : statusFilter);
  const followUps = useMemo(() => followUpsQuery.data ?? [], [followUpsQuery.data]);

  const createMutation = useCreateFollowUpMutation();
  const updateMutation = useUpdateFollowUpMutation();
  const deleteMutation = useDeleteFollowUpMutation();
  const runMutation = useRunFollowUpMutation();

  const sessionNameById = useMemo(() => new Map(sessions.map(session => [session.id, session.name])), [sessions]);
  const groupNameById = useMemo(() => new Map(groups.map(group => [group.id, group.name])), [groups]);
  const parsedPhones = useMemo(() => parsePipeTargets(formState.phonesText), [formState.phonesText]);
  const duePreview = useMemo(() => followUpDuePreview(formState.delayHours), [formState.delayHours]);

  const actionFailed = (err: unknown) => {
    toast.error(
      t('followUp.toasts.actionFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }),
    );
  };

  const formatDateTime = (value: string | null | undefined): string => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return formatDateTimeID(date);
  };

  const targetsSummary = (followUp: FollowUp): { main: string; sub?: string } => {
    if (followUp.targets.groupId) {
      return {
        main: t('followUp.targetsGroup', {
          name: groupNameById.get(followUp.targets.groupId) ?? followUp.targets.groupId,
        }),
      };
    }
    const phones = followUp.targets.phones ?? [];
    return {
      main: t('followUp.targetsPhones', { count: phones.length }),
      sub:
        phones
          .slice(0, 2)
          .map(phone => formatPhoneForDisplay(phone) ?? phone)
          .join(', ') + (phones.length > 2 ? '…' : ''),
    };
  };

  const patchForm = (patch: Partial<FollowUpFormState>) => {
    setFormState(current => ({ ...current, ...patch }));
  };

  const openCreate = () => {
    setFormState(emptyFollowUpForm(sessions[0]?.id ?? ''));
    setFormError(null);
    setCreateOpen(true);
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || createMutation.isPending) return;
    const phones = parsedPhones.targets.map(target => target.phone);
    const error = validateFollowUpForm(formState, phones);
    if (error) {
      setFormError(t(`followUp.errors.${error.key}`));
      return;
    }
    setFormError(null);
    try {
      await createMutation.mutateAsync(buildFollowUpCreatePayload(formState, phones));
      setCreateOpen(false);
      toast.success(t('followUp.toasts.created'));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const openEdit = (followUp: FollowUp) => {
    setEditing(followUp);
    setEditMessage(followUp.message);
    setEditDueAt(toDateTimeLocalValue(followUp.dueAt));
    setEditError(null);
  };

  const handleEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing || updateMutation.isPending) return;
    if (!editMessage.trim()) {
      setEditError(t('followUp.errors.message'));
      return;
    }
    const due = new Date(editDueAt);
    if (!editDueAt || Number.isNaN(due.getTime())) {
      setEditError(t('followUp.errors.due'));
      return;
    }
    setEditError(null);
    try {
      await updateMutation.mutateAsync({
        id: editing.id,
        data: { message: editMessage, dueAt: due.toISOString() },
      });
      setEditing(null);
      toast.success(t('followUp.toasts.updated'));
    } catch (err) {
      setEditError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const handleRunNow = async (followUp: FollowUp) => {
    try {
      const result = await runMutation.mutateAsync(followUp.id);
      if (result.status === 'sent') {
        toast.success(t('followUp.toasts.runSent'));
      } else {
        toast.error(t('followUp.toasts.runFailed'));
      }
    } catch (err) {
      actionFailed(err);
    }
  };

  const handleRemove = async () => {
    if (!removeTarget) return;
    const wasPending = removeTarget.status === 'pending';
    try {
      await deleteMutation.mutateAsync(removeTarget.id);
      setRemoveTarget(null);
      toast.success(wasPending ? t('followUp.toasts.cancelled') : t('followUp.toasts.deleted'));
    } catch (err) {
      actionFailed(err);
    }
  };

  if (sessionsQuery.isLoading) {
    return (
      <div className="followup-page followup-loading">
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  // A failed GET /sessions is not "no devices": surface it with a retry (RISIKO-3.4).
  if (sessionsQuery.isError && sessions.length === 0) {
    return (
      <div className="followup-page">
        <PageHeader title={t('followUp.title')} subtitle={t('followUp.subtitle')} />
        <QueryErrorNotice message={t('common.sessionsLoadError')} onRetry={() => void sessionsQuery.refetch()} />
      </div>
    );
  }

  return (
    <div className="followup-page">
      <PageHeader
        title={t('followUp.title')}
        subtitle={t('followUp.subtitle')}
        actions={
          <button type="button" className="btn-primary" onClick={openCreate} disabled={!canWrite}>
            <Plus size={16} />
            {t('followUp.newFollowUp')}
          </button>
        }
      />

      <section className="fu-card">
        <div className="fu-toolbar">
          <div className="fu-filter-field">
            <label htmlFor="fu-status-filter">{t('followUp.status')}</label>
            <select
              id="fu-status-filter"
              value={statusFilter}
              onChange={event => setStatusFilter(event.target.value as StatusFilter)}
            >
              {STATUS_FILTERS.map(status => (
                <option key={status} value={status}>
                  {t(`followUp.filters.${status}`)}
                </option>
              ))}
            </select>
          </div>
          <span className="fu-count">{followUps.length}</span>
        </div>

        {followUpsQuery.isLoading ? (
          <p className="fu-hint">{t('common.loading')}</p>
        ) : followUpsQuery.isError ? (
          <div className="fu-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>
              {followUpsQuery.error instanceof Error ? followUpsQuery.error.message : t('common.unknownError')}
            </span>
          </div>
        ) : followUps.length === 0 ? (
          <>
            <p className="fu-hint">{t('followUp.empty')}</p>
            <p className="fu-hint">{t('followUp.emptyHint')}</p>
          </>
        ) : (
          <div className="fu-table-wrap">
            <table className="fu-table">
              <thead>
                <tr>
                  <th>{t('followUp.due')}</th>
                  <th>{t('followUp.device')}</th>
                  <th>{t('followUp.targets')}</th>
                  <th>{t('followUp.message')}</th>
                  <th>{t('followUp.source')}</th>
                  <th>{t('followUp.status')}</th>
                  <th>{t('followUp.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {followUps.map(followUp => {
                  const targets = targetsSummary(followUp);
                  const pending = followUp.status === 'pending';
                  return (
                    <tr key={followUp.id}>
                      <td>
                        {formatDateTime(followUp.dueAt)}
                        {followUp.sentAt && (
                          <span className="fu-subtext">
                            {t('followUp.sentAt', { time: formatDateTime(followUp.sentAt) })}
                          </span>
                        )}
                      </td>
                      <td>{sessionNameById.get(followUp.sessionId) ?? followUp.sessionId}</td>
                      <td>
                        {targets.main}
                        {targets.sub && <span className="fu-subtext fu-mono">{targets.sub}</span>}
                      </td>
                      <td>
                        <span className="fu-message-preview" title={followUp.message}>
                          {followUp.message}
                        </span>
                      </td>
                      <td>
                        <span className="fu-badge muted">
                          {followUp.source === 'send' ? t('followUp.sourceSend') : t('followUp.sourceStandalone')}
                        </span>
                      </td>
                      <td>
                        <span className={`fu-badge ${followUp.status}`}>
                          {t(`followUp.filters.${followUp.status}`)}
                        </span>
                      </td>
                      <td>
                        <div className="fu-inline-actions">
                          {pending && (
                            <>
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={() => void handleRunNow(followUp)}
                                disabled={!canWrite || runMutation.isPending}
                              >
                                <Play size={16} />
                                {t('followUp.runNow')}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={() => openEdit(followUp)}
                                disabled={!canWrite}
                              >
                                <Pencil size={16} />
                                {t('followUp.edit')}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn-danger"
                            onClick={() => setRemoveTarget(followUp)}
                            disabled={!canWrite}
                            aria-label={`${pending ? t('followUp.cancelAction') : t('common.delete')} ${followUp.id}`}
                          >
                            <Trash2 size={16} />
                            {pending ? t('followUp.cancelAction') : t('common.delete')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {createOpen && (
        <Modal
          open
          onClose={() => setCreateOpen(false)}
          title={t('followUp.createTitle')}
          className="sfc-modal-lg"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setCreateOpen(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="fu-create-form"
                className="btn-primary"
                disabled={!canWrite || createMutation.isPending}
              >
                {createMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />}
                {t('followUp.create')}
              </button>
            </>
          }
        >
          <form id="fu-create-form" className="fu-form" onSubmit={handleCreate}>
            {formError && (
              <div className="fu-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{formError}</span>
              </div>
            )}

            <div className="fu-field">
              <label htmlFor="fu-device">{t('followUp.device')}</label>
              <select
                id="fu-device"
                value={formState.sessionId}
                onChange={event => patchForm({ sessionId: event.target.value })}
                disabled={!canWrite}
              >
                <option value="">{t('followUp.form.selectDevice')}</option>
                {sessions.map(session => (
                  <option key={session.id} value={session.id}>
                    {session.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="fu-field">
              <span className="fu-field-label">{t('followUp.form.target')}</span>
              <div className="fu-segmented" role="radiogroup" aria-label={t('followUp.form.target')}>
                <label className={formState.targetKind === 'input' ? 'active' : ''}>
                  <input
                    type="radio"
                    name="fu-target"
                    checked={formState.targetKind === 'input'}
                    onChange={() => patchForm({ targetKind: 'input' })}
                    disabled={!canWrite}
                  />
                  {t('followUp.form.targetInput')}
                </label>
                <label className={formState.targetKind === 'group' ? 'active' : ''}>
                  <input
                    type="radio"
                    name="fu-target"
                    checked={formState.targetKind === 'group'}
                    onChange={() => patchForm({ targetKind: 'group' })}
                    disabled={!canWrite}
                  />
                  {t('followUp.form.targetGroup')}
                </label>
              </div>
            </div>

            {formState.targetKind === 'input' ? (
              <div className="fu-grid two">
                <div className="fu-field">
                  <label htmlFor="fu-phones">{t('followUp.form.phones')}</label>
                  <textarea
                    id="fu-phones"
                    value={formState.phonesText}
                    onChange={event => patchForm({ phonesText: event.target.value })}
                    placeholder={t('followUp.form.phonesPlaceholder')}
                    rows={5}
                    disabled={!canWrite}
                  />
                  <p className="fu-hint">{t('followUp.form.phonesHint')}</p>
                  <p className="fu-hint" aria-live="polite">
                    {t('followUp.form.parsedCount', { count: parsedPhones.targets.length })}
                    {parsedPhones.invalid > 0 && (
                      <span className="fu-warning">
                        {' '}
                        · {t('followUp.form.invalidLines', { count: parsedPhones.invalid })}
                      </span>
                    )}
                  </p>
                </div>
                <div className="fu-field">
                  <label htmlFor="fu-country">{t('followUp.form.country')}</label>
                  <select
                    id="fu-country"
                    value={formState.countryCode}
                    onChange={event => patchForm({ countryCode: event.target.value })}
                    disabled={!canWrite}
                  >
                    {PHONE_COUNTRIES.map(country => (
                      <option key={country.code} value={country.code}>
                        {country.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ) : (
              <div className="fu-field">
                <label htmlFor="fu-group">{t('followUp.form.group')}</label>
                <select
                  id="fu-group"
                  value={formState.groupId}
                  onChange={event => patchForm({ groupId: event.target.value })}
                  disabled={!canWrite}
                >
                  <option value="">{t('followUp.form.selectGroup')}</option>
                  {groups.map(group => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
                {groupsQuery.isError ? (
                  <QueryErrorNotice onRetry={() => void groupsQuery.refetch()} />
                ) : (
                  groups.length === 0 && <p className="fu-hint">{t('followUp.form.noGroups')}</p>
                )}
              </div>
            )}

            <div className="fu-field">
              <label htmlFor="fu-message">{t('followUp.message')}</label>
              <textarea
                id="fu-message"
                value={formState.message}
                onChange={event => patchForm({ message: event.target.value })}
                placeholder={t('followUp.form.messagePlaceholder')}
                rows={4}
                disabled={!canWrite}
              />
              <p className="fu-hint">{t('followUp.form.variablesHint')}</p>
            </div>

            <div className="fu-field fu-narrow">
              <label htmlFor="fu-delay">{t('followUp.form.delay')}</label>
              <input
                id="fu-delay"
                type="number"
                min={0.01}
                max={8760}
                step="any"
                value={formState.delayHours}
                onChange={event => patchForm({ delayHours: event.target.value })}
                disabled={!canWrite}
              />
              <p className="fu-hint">{t('followUp.form.delayHint')}</p>
              {duePreview && (
                <p className="fu-hint" aria-live="polite">
                  {t('followUp.form.duePreview', { time: formatDateTime(duePreview.toISOString()) })}
                </p>
              )}
            </div>
          </form>
        </Modal>
      )}

      {editing && (
        <Modal
          open
          onClose={() => setEditing(null)}
          title={t('followUp.editTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditing(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="fu-edit-form"
                className="btn-primary"
                disabled={!canWrite || updateMutation.isPending}
              >
                {updateMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <Pencil size={18} />}
                {t('followUp.saveChanges')}
              </button>
            </>
          }
        >
          <form id="fu-edit-form" className="fu-form" onSubmit={handleEdit}>
            {editError && (
              <div className="fu-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{editError}</span>
              </div>
            )}
            <div className="fu-field">
              <label htmlFor="fu-edit-message">{t('followUp.message')}</label>
              <textarea
                id="fu-edit-message"
                value={editMessage}
                onChange={event => setEditMessage(event.target.value)}
                rows={4}
                disabled={!canWrite}
              />
              <p className="fu-hint">{t('followUp.form.variablesHint')}</p>
            </div>
            <div className="fu-field">
              <label htmlFor="fu-edit-due">{t('followUp.form.dueEdit')}</label>
              <input
                id="fu-edit-due"
                type="datetime-local"
                value={editDueAt}
                onChange={event => setEditDueAt(event.target.value)}
                disabled={!canWrite}
              />
              <p className="fu-hint">{t('followUp.form.dueEditHint')}</p>
            </div>
          </form>
        </Modal>
      )}

      {removeTarget && (
        <Modal
          open
          onClose={() => setRemoveTarget(null)}
          title={removeTarget.status === 'pending' ? t('followUp.cancelTitle') : t('followUp.deleteTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setRemoveTarget(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void handleRemove()}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <Trash2 size={18} />}
                {removeTarget.status === 'pending' ? t('followUp.cancelAction') : t('common.delete')}
              </button>
            </>
          }
        >
          <p>{removeTarget.status === 'pending' ? t('followUp.cancelConfirm') : t('followUp.deleteConfirm')}</p>
        </Modal>
      )}
    </div>
  );
}
