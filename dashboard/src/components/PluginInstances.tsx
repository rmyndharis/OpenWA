import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Copy, Check, RefreshCw, Pencil, Trash2, Loader2, Power, AlertCircle, AlertTriangle } from 'lucide-react';
import type { InstanceView, MintedInstance } from '../services/api';
import {
  usePluginInstancesQuery,
  useCreateInstanceMutation,
  useRegenerateInstanceSecretMutation,
  useUpdateInstanceMutation,
  useDeleteInstanceMutation,
} from '../hooks/queries';
import { isValidInstanceId, isValidInstanceSecret, parseEditScope, parseInstanceConfig } from '../utils/instanceForm';
import { captionLength } from '../utils/bulkMedia';
import { copyToClipboard } from '../utils/clipboard';
import { wordRequestError } from '../utils/timeoutText';
import { Modal } from './Modal';
import { useToast } from '../hooks/useToast';
import './PluginInstances.css';

const emptyForm = { instanceId: '', sessionScope: '', verifyToken: '', secret: '', config: '' };

export function PluginInstances({
  pluginId,
  onBusyDelta,
}: {
  pluginId: string;
  onBusyDelta?: (delta: number) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { data: instances = [], isLoading, isError } = usePluginInstancesQuery(pluginId, true);
  const createM = useCreateInstanceMutation(pluginId);
  const regenM = useRegenerateInstanceSecretMutation(pluginId);
  const toggleM = useUpdateInstanceMutation(pluginId);
  const editM = useUpdateInstanceMutation(pluginId);
  const deleteM = useDeleteInstanceMutation(pluginId);

  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [minted, setMinted] = useState<MintedInstance | null>(null); // secret-shown-once view
  const [mintedKind, setMintedKind] = useState<'created' | 'regenerated'>('created');
  const [editing, setEditing] = useState<InstanceView | null>(null);
  const [editForm, setEditForm] = useState({ sessionScope: '', config: '' });
  const [editError, setEditError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ type: 'delete' | 'regenerate'; inst: InstanceView } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const createPendingRef = useRef(false);
  const togglePendingRef = useRef(false);
  const editPendingRef = useRef(false);
  const confirmPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onBusyDeltaRef = useRef(onBusyDelta);
  const busyReportedRef = useRef(0);

  useEffect(() => {
    onBusyDeltaRef.current = onBusyDelta;
  }, [onBusyDelta]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (busyReportedRef.current > 0) {
        const pending = busyReportedRef.current;
        busyReportedRef.current = 0;
        for (let i = 0; i < pending; i += 1) {
          onBusyDeltaRef.current?.(-1);
        }
      }
    };
  }, []);

  const beginBusy = () => {
    busyReportedRef.current += 1;
    onBusyDeltaRef.current?.(1);
  };

  const endBusy = () => {
    if (busyReportedRef.current <= 0) return;
    busyReportedRef.current -= 1;
    onBusyDeltaRef.current?.(-1);
  };

  const isAnyRefPending = () =>
    createPendingRef.current || togglePendingRef.current || editPendingRef.current || confirmPendingRef.current;

  const confirmPending = deleteM.isPending || regenM.isPending;
  const anyMutationPending = createM.isPending || toggleM.isPending || editM.isPending || confirmPending;

  const copy = async (text: string, id: string) => {
    if (await copyToClipboard(text)) {
      setCopied(id);
      setTimeout(() => setCopied(null), 2000);
    } else toast.error(t('common.copyFailed'));
  };

  const openCreate = () => {
    if (isAnyRefPending() || anyMutationPending) return;
    setForm(emptyForm);
    setFormError(null);
    setShowForm(true);
  };

  const submitCreate = async () => {
    if (createPendingRef.current || isAnyRefPending() || anyMutationPending) return;
    if (!isValidInstanceId(form.instanceId)) {
      setFormError(t('plugins.instances.errors.invalidId'));
      return;
    }
    const parsed = parseInstanceConfig(form.config);
    if (!parsed.ok) {
      setFormError(t('plugins.instances.errors.invalidJson'));
      return;
    }
    if (!isValidInstanceSecret(form.secret)) {
      const count = captionLength(form.secret.trim());
      setFormError(
        count > 512 ? t('common.fieldTooLong', { max: 512, count }) : t('plugins.instances.errors.invalidSecret'),
      );
      return;
    }
    createPendingRef.current = true;
    beginBusy();
    try {
      const created = await createM.mutateAsync({
        instanceId: form.instanceId,
        sessionScope: form.sessionScope.trim() || undefined,
        verifyToken: form.verifyToken.trim() || undefined,
        secret: form.secret.trim() || undefined,
        config: parsed.value,
      });
      if (mountedRef.current) {
        setShowForm(false);
        setForm(emptyForm);
        setMintedKind('created');
        setMinted(created);
        toast.success(t('plugins.instances.toasts.created'), created.instanceId);
      }
    } catch (err) {
      const e = err as Error & { status?: number };
      if (mountedRef.current) {
        setFormError(e.status === 409 ? t('plugins.instances.errors.duplicateId') : wordRequestError(e.message, t));
      }
    } finally {
      createPendingRef.current = false;
      endBusy();
    }
  };

  const toggleEnabled = async (inst: InstanceView) => {
    if (togglePendingRef.current || isAnyRefPending() || anyMutationPending) return;
    togglePendingRef.current = true;
    beginBusy();
    try {
      await toggleM.mutateAsync({ instanceId: inst.instanceId, body: { enabled: !inst.enabled } });
      if (mountedRef.current) toast.success(t('plugins.instances.toasts.updated'), inst.instanceId);
    } catch (err) {
      if (mountedRef.current) toast.error(t('plugins.instances.toasts.actionFailed'), (err as Error).message);
    } finally {
      togglePendingRef.current = false;
      endBusy();
    }
  };

  const editVisit = useRef<object | null>(null);

  const openEdit = (inst: InstanceView) => {
    if (isAnyRefPending() || anyMutationPending) return;
    editVisit.current = {};
    setEditing(inst);
    setEditForm({
      sessionScope: inst.sessionScope ?? '',
      config: inst.config ? JSON.stringify(inst.config, null, 2) : '',
    });
    setEditError(null);
  };

  const closeEdit = () => {
    editVisit.current = null;
    setEditing(null);
    setEditError(null);
  };

  const submitEdit = async () => {
    if (!editing || editPendingRef.current || isAnyRefPending() || anyMutationPending) return;
    const visit = editVisit.current;
    const instanceId = editing.instanceId;
    const parsed = parseInstanceConfig(editForm.config);
    if (!parsed.ok) {
      setEditError(t('plugins.instances.errors.invalidJson'));
      return;
    }
    editPendingRef.current = true;
    beginBusy();
    try {
      await editM.mutateAsync({
        instanceId,
        // Blank means all sessions (null, or omitted when already unscoped). Never '': the API rejects it.
        body: { sessionScope: parseEditScope(editing.sessionScope, editForm.sessionScope), config: parsed.value ?? {} },
      });
      if (mountedRef.current) {
        if (editVisit.current === visit) closeEdit();
        toast.success(t('plugins.instances.toasts.updated'), instanceId);
      }
    } catch (err) {
      if (mountedRef.current && editVisit.current === visit) setEditError(wordRequestError((err as Error).message, t));
    } finally {
      editPendingRef.current = false;
      endBusy();
    }
  };

  // A created or regenerated secret is shown once, from its request's answer, by this component. Its dialog stays until
  // that answer is in: on top of the plugin dialog it keeps an Escape or a click from closing that dialog, and this
  // component with it, while the request runs (a regenerate has already retired the old secret by then).
  const runConfirm = async () => {
    if (!confirm || confirmPendingRef.current || isAnyRefPending() || anyMutationPending) return;
    const { type, inst } = confirm;
    confirmPendingRef.current = true;
    beginBusy();
    try {
      if (type === 'delete') {
        await deleteM.mutateAsync(inst.instanceId);
        if (mountedRef.current) toast.success(t('plugins.instances.toasts.deleted'), inst.instanceId);
      } else {
        const res = await regenM.mutateAsync(inst.instanceId);
        if (mountedRef.current) {
          setMintedKind('regenerated');
          setMinted(res);
          toast.success(t('plugins.instances.toasts.secretRegenerated'), inst.instanceId);
        }
      }
    } catch (err) {
      if (mountedRef.current) toast.error(t('plugins.instances.toasts.actionFailed'), (err as Error).message);
    } finally {
      confirmPendingRef.current = false;
      endBusy();
      if (mountedRef.current) setConfirm(null);
    }
  };

  return (
    <div className="plugin-instances">
      <div className="pi-header">
        <p className="pi-desc">{t('plugins.instances.description')}</p>
        <button className="btn-primary" onClick={openCreate} disabled={anyMutationPending}>
          <Plus size={16} />
          {t('plugins.instances.create')}
        </button>
      </div>

      {/* A failed refetch keeps the list on screen, which can be out of date. */}
      {isError && instances.length > 0 && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('plugins.instances.loadError')}</span>
        </div>
      )}

      {isLoading ? (
        <div className="pi-loading">
          <Loader2 className="animate-spin" size={24} />
        </div>
      ) : isError && instances.length === 0 ? (
        <p className="pi-error">{t('plugins.instances.loadError')}</p>
      ) : instances.length === 0 ? (
        <p className="pi-empty">{t('plugins.instances.empty')}</p>
      ) : (
        <div className="pi-list">
          {instances.map(inst => (
            <div key={inst.id} className="pi-row">
              <div className="pi-main">
                <span className="pi-id">{inst.instanceId}</span>
                <span className="pi-scope">{inst.sessionScope || t('plugins.instances.allSessions')}</span>
              </div>
              {inst.ingressUrls[0] && (
                <div className="pi-url">
                  <code title={inst.ingressUrls[0].url}>{inst.ingressUrls[0].url}</code>
                  <button
                    className="icon-btn-sm"
                    onClick={() => void copy(inst.ingressUrls[0].url, `url-${inst.id}`)}
                    title={t('plugins.instances.actions.copy')}
                  >
                    {copied === `url-${inst.id}` ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
              )}
              <span className={`pi-badge ${inst.enabled ? 'on' : 'off'}`}>
                {inst.enabled ? t('plugins.instances.enabled') : t('plugins.instances.disabled')}
              </span>
              <div className="pi-actions">
                <button
                  className="icon-btn"
                  onClick={() => void toggleEnabled(inst)}
                  disabled={anyMutationPending}
                  title={t(`plugins.instances.actions.${inst.enabled ? 'disable' : 'enable'}`)}
                >
                  <Power size={16} />
                </button>
                <button
                  className="icon-btn"
                  onClick={() => !isAnyRefPending() && !anyMutationPending && setConfirm({ type: 'regenerate', inst })}
                  disabled={anyMutationPending}
                  title={t('plugins.instances.actions.regenerate')}
                >
                  <RefreshCw size={16} />
                </button>
                <button
                  className="icon-btn"
                  onClick={() => openEdit(inst)}
                  disabled={anyMutationPending}
                  title={t('plugins.instances.actions.edit')}
                >
                  <Pencil size={16} />
                </button>
                <button
                  className="icon-btn danger"
                  onClick={() => !isAnyRefPending() && !anyMutationPending && setConfirm({ type: 'delete', inst })}
                  disabled={anyMutationPending}
                  title={t('plugins.instances.actions.delete')}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create modal — form, or the secret-shown-once view after mint */}
      {showForm && (
        <Modal
          open
          onClose={() => {
            if (!createPendingRef.current && !createM.isPending) setShowForm(false);
          }}
          hideCloseButton={createM.isPending}
          title={t('plugins.instances.create')}
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => {
                  if (!createPendingRef.current && !createM.isPending) setShowForm(false);
                }}
                disabled={createM.isPending}
              >
                {t('common.cancel')}
              </button>
              <button
                className="btn-primary"
                onClick={() => void submitCreate()}
                disabled={anyMutationPending || !form.instanceId}
              >
                {createM.isPending ? <Loader2 className="animate-spin" size={16} /> : t('common.create')}
              </button>
            </>
          }
        >
          <label htmlFor="pi-1">{t('plugins.instances.form.instanceId')}</label>
          <input
            id="pi-1"
            type="text"
            value={form.instanceId}
            placeholder={t('plugins.instances.form.instanceIdPlaceholder')}
            onChange={e => setForm({ ...form, instanceId: e.target.value })}
          />
          <p className="pi-hint">{t('plugins.instances.form.instanceIdHint')}</p>
          <label htmlFor="pi-2">{t('plugins.instances.form.sessionScope')}</label>
          <input
            id="pi-2"
            type="text"
            value={form.sessionScope}
            placeholder={t('plugins.instances.form.sessionScopePlaceholder')}
            onChange={e => setForm({ ...form, sessionScope: e.target.value })}
          />
          <label htmlFor="pi-3">{t('plugins.instances.form.verifyToken')}</label>
          <input
            id="pi-3"
            type="text"
            value={form.verifyToken}
            placeholder={t('plugins.instances.form.verifyTokenPlaceholder')}
            onChange={e => setForm({ ...form, verifyToken: e.target.value })}
          />
          <label htmlFor="pi-4">{t('plugins.instances.form.secret')}</label>
          <input
            id="pi-4"
            type="text"
            value={form.secret}
            placeholder={t('plugins.instances.form.secretPlaceholder')}
            onChange={e => setForm({ ...form, secret: e.target.value })}
          />
          <p className="pi-hint">{t('plugins.instances.form.secretHint')}</p>
          <label htmlFor="pi-5">{t('plugins.instances.form.config')}</label>
          <textarea
            id="pi-5"
            className="pi-json"
            value={form.config}
            placeholder={t('plugins.instances.form.configPlaceholder')}
            onChange={e => setForm({ ...form, config: e.target.value })}
          />
          {formError && <p className="pi-error">{formError}</p>}
        </Modal>
      )}

      {/* Secret-shown-once modal (after create or regenerate) */}
      {minted && (
        <Modal
          open
          onClose={() => {}}
          hideCloseButton
          title={
            mintedKind === 'regenerated'
              ? t('plugins.instances.regenerate.title')
              : t('plugins.instances.created.title')
          }
          closeLabel={t('common.close')}
          footer={
            <button className="btn-secondary" onClick={() => setMinted(null)}>
              {t('common.close')}
            </button>
          }
        >
          <p className="pi-hint">{t('plugins.instances.created.hint')}</p>
          <label>{t('plugins.instances.created.secret')}</label>
          <div className="pi-secret">
            <code>{minted.secret}</code>
            <button
              className="btn-primary"
              onClick={() => void copy(minted.secret, 'secret')}
              aria-label={t('plugins.instances.actions.copy')}
              title={t('plugins.instances.actions.copy')}
            >
              {copied === 'secret' ? <Check size={16} /> : <Copy size={16} />}
            </button>
          </div>
          {/* Revealed only here; later reads mask it, so an auto-generated token is lost if not shown. */}
          {minted.verifyToken && (
            <>
              <label>{t('plugins.instances.created.verifyToken')}</label>
              <div className="pi-secret">
                <code>{minted.verifyToken}</code>
                <button
                  className="btn-primary"
                  onClick={() => void copy(minted.verifyToken!, 'verifyToken')}
                  aria-label={t('plugins.instances.actions.copy')}
                  title={t('plugins.instances.actions.copy')}
                >
                  {copied === 'verifyToken' ? <Check size={16} /> : <Copy size={16} />}
                </button>
              </div>
            </>
          )}
          <label>{t('plugins.instances.created.ingressUrls')}</label>
          {minted.ingressUrls.map(u => (
            <div key={u.route} className="pi-secret">
              <code>{u.url}</code>
              <button
                className="btn-primary"
                onClick={() => void copy(u.url, `mint-${u.route}`)}
                aria-label={t('plugins.instances.actions.copy')}
                title={t('plugins.instances.actions.copy')}
              >
                {copied === `mint-${u.route}` ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
          ))}
        </Modal>
      )}

      {/* Edit modal: sessionScope + config */}
      {editing && (
        <Modal
          open
          onClose={() => {
            if (!editPendingRef.current && !editM.isPending) closeEdit();
          }}
          hideCloseButton={editM.isPending}
          title={t('plugins.instances.edit.title', { id: editing.instanceId })}
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => {
                  if (!editPendingRef.current && !editM.isPending) closeEdit();
                }}
                disabled={editM.isPending}
              >
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={() => void submitEdit()} disabled={anyMutationPending}>
                {editM.isPending ? <Loader2 className="animate-spin" size={16} /> : t('plugins.instances.actions.save')}
              </button>
            </>
          }
        >
          <label htmlFor="pi-6">{t('plugins.instances.form.sessionScope')}</label>
          <input
            id="pi-6"
            type="text"
            value={editForm.sessionScope}
            disabled={editM.isPending}
            placeholder={t('plugins.instances.form.sessionScopePlaceholder')}
            onChange={e => setEditForm({ ...editForm, sessionScope: e.target.value })}
          />
          <label htmlFor="pi-7">{t('plugins.instances.form.config')}</label>
          <textarea
            id="pi-7"
            className="pi-json"
            value={editForm.config}
            disabled={editM.isPending}
            placeholder={t('plugins.instances.form.configPlaceholder')}
            onChange={e => setEditForm({ ...editForm, config: e.target.value })}
          />
          {editError && <p className="pi-error">{editError}</p>}
        </Modal>
      )}

      {/* Confirm modal — delete or regenerate */}
      {confirm && (
        <Modal
          open
          onClose={() => {
            if (!confirmPendingRef.current && !confirmPending) setConfirm(null);
          }}
          hideCloseButton={confirmPending}
          title={t(`plugins.instances.${confirm.type}.title`)}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => {
                  if (!confirmPendingRef.current && !confirmPending) setConfirm(null);
                }}
                disabled={confirmPending}
              >
                {t('common.cancel')}
              </button>
              <button
                className={confirm.type === 'delete' ? 'btn-danger' : 'btn-primary'}
                onClick={() => void runConfirm()}
                disabled={anyMutationPending}
              >
                {confirmPending ? (
                  <Loader2 className="animate-spin" size={16} />
                ) : (
                  t(`plugins.instances.${confirm.type}.action`)
                )}
              </button>
            </>
          }
        >
          <div className="pi-confirm-icon">
            <AlertTriangle size={40} />
          </div>
          <p>{t(`plugins.instances.${confirm.type}.confirm`, { id: confirm.inst.instanceId })}</p>
        </Modal>
      )}
    </div>
  );
}
