import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { RotatorCycleMode, RotatorPool } from '../services/api';
import {
  useCreateRotatorMutation,
  useDeleteRotatorMutation,
  useRotatorsQuery,
  useUpdateRotatorMutation,
} from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import {
  buildRotatorPayload,
  emptyRotatorEntry,
  emptyRotatorForm,
  rotatorFormFromPool,
  validateRotatorForm,
  ROTATOR_MAX_ENTRIES,
  ROTATOR_MAX_WEIGHT,
  type RotatorFormState,
} from '../utils/sfcForms';
import './Rotator.css';
import { formatDateTimeID } from '../utils/formatDateId';

export function Rotator() {
  const { t } = useTranslation();
  useDocumentTitle(t('rotator.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingPool, setEditingPool] = useState<RotatorPool | null>(null);
  const [formState, setFormState] = useState<RotatorFormState>(() => emptyRotatorForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RotatorPool | null>(null);

  const rotatorsQuery = useRotatorsQuery();
  const pools = useMemo(() => rotatorsQuery.data ?? [], [rotatorsQuery.data]);

  const createMutation = useCreateRotatorMutation();
  const updateMutation = useUpdateRotatorMutation();
  const deleteMutation = useDeleteRotatorMutation();
  const isSaving = createMutation.isPending || updateMutation.isPending;

  const actionFailed = (err: unknown) => {
    toast.error(
      t('rotator.toasts.actionFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }),
    );
  };

  const patchForm = (patch: Partial<RotatorFormState>) => {
    setFormState(current => ({ ...current, ...patch }));
  };

  const patchEntry = (index: number, patch: Partial<RotatorFormState['entries'][number]>) => {
    setFormState(current => ({
      ...current,
      entries: current.entries.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)),
    }));
  };

  const openCreate = () => {
    setEditingPool(null);
    setFormState(emptyRotatorForm());
    setFormError(null);
    setEditorOpen(true);
  };

  const openEdit = (pool: RotatorPool) => {
    setEditingPool(pool);
    setFormState(rotatorFormFromPool(pool));
    setFormError(null);
    setEditorOpen(true);
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || isSaving) return;
    const validationError = validateRotatorForm(formState);
    if (validationError) {
      setFormError(t(`rotator.errors.${validationError.key}`, { entry: validationError.entry ?? 0 }));
      return;
    }
    setFormError(null);
    try {
      if (editingPool) {
        await updateMutation.mutateAsync({ id: editingPool.id, data: buildRotatorPayload(formState) });
        toast.success(t('rotator.toasts.updated'));
      } else {
        await createMutation.mutateAsync(buildRotatorPayload(formState));
        toast.success(t('rotator.toasts.created'));
      }
      setEditorOpen(false);
      setEditingPool(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync(deleteTarget.id);
      setDeleteTarget(null);
      toast.success(t('rotator.toasts.deleted'));
    } catch (err) {
      actionFailed(err);
    }
  };

  if (rotatorsQuery.isLoading) {
    return (
      <div className="rotator-page rotator-loading">
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  return (
    <div className="rotator-page">
      <PageHeader
        title={t('rotator.title')}
        subtitle={t('rotator.subtitle')}
        actions={
          <button type="button" className="btn-primary" onClick={openCreate} disabled={!canWrite}>
            <Plus size={16} />
            {t('rotator.newPool')}
          </button>
        }
      />

      <section className="rt-card">
        <div className="rt-toolbar">
          <span className="rt-count">{pools.length}</span>
        </div>

        {rotatorsQuery.isError ? (
          <div className="rt-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{rotatorsQuery.error instanceof Error ? rotatorsQuery.error.message : t('common.unknownError')}</span>
          </div>
        ) : pools.length === 0 ? (
          <>
            <p className="rt-hint">{t('rotator.empty')}</p>
            <p className="rt-hint">{t('rotator.emptyHint')}</p>
          </>
        ) : (
          <div className="rt-table-wrap">
            <table className="rt-table">
              <thead>
                <tr>
                  <th>{t('rotator.name')}</th>
                  <th>{t('rotator.entries')}</th>
                  <th>{t('rotator.cycleMode')}</th>
                  <th>{t('rotator.updated')}</th>
                  <th>{t('rotator.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {pools.map(pool => (
                  <tr key={pool.id}>
                    <td>{pool.name}</td>
                    <td>{t('rotator.entriesCount', { count: pool.entries.length })}</td>
                    <td>
                      <span className="rt-badge">
                        {pool.cycleMode === 'full' ? t('rotator.cycleFull') : t('rotator.cyclePartial')}
                      </span>
                    </td>
                    <td>{formatDateTimeID(pool.updatedAt)}</td>
                    <td>
                      <div className="rt-inline-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => openEdit(pool)}
                          disabled={!canWrite}
                        >
                          <Pencil size={16} />
                          {t('rotator.edit')}
                        </button>
                        <button
                          type="button"
                          className="btn-danger"
                          onClick={() => setDeleteTarget(pool)}
                          disabled={!canWrite}
                          aria-label={`${t('common.delete')} ${pool.name}`}
                        >
                          <Trash2 size={16} />
                          {t('common.delete')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editorOpen && (
        <Modal
          open
          onClose={() => setEditorOpen(false)}
          title={editingPool ? t('rotator.editTitle') : t('rotator.createTitle')}
          className="sfc-modal-lg"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditorOpen(false)}>
                {t('common.cancel')}
              </button>
              <button type="submit" form="rt-pool-form" className="btn-primary" disabled={!canWrite || isSaving}>
                {isSaving ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />}
                {editingPool ? t('rotator.saveChanges') : t('rotator.create')}
              </button>
            </>
          }
        >
          <form id="rt-pool-form" className="rt-form" onSubmit={handleSave}>
            {formError && (
              <div className="rt-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{formError}</span>
              </div>
            )}

            <div className="rt-grid two">
              <div className="rt-field">
                <label htmlFor="rt-name">{t('rotator.name')}</label>
                <input
                  id="rt-name"
                  value={formState.name}
                  onChange={event => patchForm({ name: event.target.value })}
                  placeholder={t('rotator.form.namePlaceholder')}
                  maxLength={100}
                  disabled={!canWrite}
                />
              </div>
              <div className="rt-field">
                <label htmlFor="rt-cycle-mode">{t('rotator.cycleMode')}</label>
                <select
                  id="rt-cycle-mode"
                  value={formState.cycleMode}
                  onChange={event => patchForm({ cycleMode: event.target.value as RotatorCycleMode })}
                  disabled={!canWrite}
                >
                  <option value="full">{t('rotator.cycleFull')}</option>
                  <option value="partial">{t('rotator.cyclePartial')}</option>
                </select>
                <p className="rt-hint">
                  {formState.cycleMode === 'full' ? t('rotator.cycleFullHint') : t('rotator.cyclePartialHint')}
                </p>
              </div>
            </div>

            <div className="rt-field">
              <span className="rt-field-label">{t('rotator.entries')}</span>
              <div className="rt-entries">
                {formState.entries.map((entry, index) => (
                  <div key={index} className="rt-grid entry">
                    <input
                      value={entry.phone}
                      onChange={event => patchEntry(index, { phone: event.target.value })}
                      placeholder={t('rotator.form.phonePlaceholder')}
                      aria-label={`${t('rotator.form.phone')} ${index + 1}`}
                      disabled={!canWrite}
                    />
                    <input
                      type="number"
                      min={1}
                      max={ROTATOR_MAX_WEIGHT}
                      step={1}
                      value={entry.weight}
                      onChange={event => patchEntry(index, { weight: event.target.value })}
                      aria-label={`${t('rotator.form.weight')} ${index + 1}`}
                      disabled={!canWrite}
                    />
                    <input
                      value={entry.label}
                      onChange={event => patchEntry(index, { label: event.target.value })}
                      placeholder={t('rotator.form.labelPlaceholder')}
                      aria-label={`${t('rotator.form.label')} ${index + 1}`}
                      maxLength={100}
                      disabled={!canWrite}
                    />
                    <button
                      type="button"
                      className="btn-icon"
                      onClick={() => patchForm({ entries: formState.entries.filter((_, i) => i !== index) })}
                      disabled={!canWrite || formState.entries.length <= 1}
                      aria-label={`${t('rotator.form.removeEntry')} ${index + 1}`}
                    >
                      <X size={16} />
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="btn-secondary rt-add"
                onClick={() => patchForm({ entries: [...formState.entries, emptyRotatorEntry()] })}
                disabled={!canWrite || formState.entries.length >= ROTATOR_MAX_ENTRIES}
              >
                <Plus size={16} />
                {t('rotator.form.addEntry')}
              </button>
              <p className="rt-hint">{t('rotator.form.entriesHint')}</p>
            </div>
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          open
          onClose={() => setDeleteTarget(null)}
          title={t('rotator.deleteTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setDeleteTarget(null)}>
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
          <p>{t('rotator.deleteConfirm', { name: deleteTarget.name })}</p>
        </Modal>
      )}
    </div>
  );
}
