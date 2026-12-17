import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import type { AutoreplyScope, QuickReply, ResponseSource, Session } from '../services/api';
import {
  useCreateQuickReplyMutation,
  useDeleteQuickReplyMutation,
  useDeviceSettingsQuery,
  useQuickRepliesQuery,
  useUpdateDeviceSettingsMutation,
  useUpdateQuickReplyMutation,
} from '../hooks/queries';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { Modal } from './Modal';
import {
  buildDeviceSettingsPayload,
  deviceSettingsFormFromSettings,
  validateDeviceSettingsForm,
  validateQuickReplyForm,
  type DeviceSettingsFormState,
} from '../utils/sfcForms';
import './DeviceSettingsModal.css';

interface DeviceSettingsModalProps {
  session: Session;
  onClose: () => void;
}

/**
 * Per-session device settings (Fonnte device settings parity): reading/autoreply/webhook/message
 * toggles, the default reply, owner notifications, and quick-reply CRUD. Settings save through
 * one PATCH; quick replies save immediately through their own endpoints.
 */
export function DeviceSettingsModal({ session, onClose }: DeviceSettingsModalProps) {
  const { t } = useTranslation();
  const { canWrite } = useRole();
  const toast = useToast();

  const settingsQuery = useDeviceSettingsQuery(session.id);
  const quickRepliesQuery = useQuickRepliesQuery(session.id);
  const updateSettingsMutation = useUpdateDeviceSettingsMutation();
  const createQuickReplyMutation = useCreateQuickReplyMutation();
  const updateQuickReplyMutation = useUpdateQuickReplyMutation();
  const deleteQuickReplyMutation = useDeleteQuickReplyMutation();

  const [form, setForm] = useState<DeviceSettingsFormState | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const [editingQuickReply, setEditingQuickReply] = useState<QuickReply | null>(null);
  const [quickReplyLabel, setQuickReplyLabel] = useState('');
  const [quickReplyText, setQuickReplyText] = useState('');
  const [quickReplyError, setQuickReplyError] = useState<string | null>(null);

  // Hydrate once per open (the modal remounts per session); later refetches must not clobber edits.
  useEffect(() => {
    if (settingsQuery.data && form === null) {
      const initial = deviceSettingsFormFromSettings(settingsQuery.data);
      setForm(initial);
      // A device already using an advanced option must not hide that fact behind a
      // closed section: open it once on load when any advanced value is non-default.
      if (
        initial.silentRead ||
        initial.responseSource !== 'autoreply' ||
        !initial.webhookOnConnect ||
        !initial.webhookOnStatus ||
        initial.forwardAttachment ||
        initial.autodelete ||
        initial.ownerNotificationEnabled
      ) {
        setAdvancedOpen(true);
      }
    }
  }, [settingsQuery.data, form]);

  const patchForm = (patch: Partial<DeviceSettingsFormState>) => {
    setForm(current => (current ? { ...current, ...patch } : current));
    setSaved(false);
  };

  const actionFailed = (err: unknown) => {
    toast.error(
      t('deviceSettings.toasts.actionFailed', {
        message: err instanceof Error ? err.message : t('common.unknownError'),
      }),
    );
  };

  const handleSaveSettings = async () => {
    if (!canWrite || !form || updateSettingsMutation.isPending) return;
    const validationError = validateDeviceSettingsForm(form);
    if (validationError) {
      setFormError(t(`deviceSettings.errors.${validationError.key}`));
      return;
    }
    setFormError(null);
    try {
      await updateSettingsMutation.mutateAsync({ sessionId: session.id, data: buildDeviceSettingsPayload(form) });
      setSaved(true);
      toast.success(t('deviceSettings.toasts.saved'));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const resetQuickReplyEditor = () => {
    setEditingQuickReply(null);
    setQuickReplyLabel('');
    setQuickReplyText('');
    setQuickReplyError(null);
  };

  const handleSaveQuickReply = async () => {
    if (!canWrite) return;
    const validationError = validateQuickReplyForm(quickReplyLabel, quickReplyText);
    if (validationError) {
      setQuickReplyError(t(`deviceSettings.quickReplies.errors.${validationError.key}`));
      return;
    }
    setQuickReplyError(null);
    try {
      if (editingQuickReply) {
        await updateQuickReplyMutation.mutateAsync({
          sessionId: session.id,
          quickReplyId: editingQuickReply.id,
          data: { label: quickReplyLabel.trim(), text: quickReplyText },
        });
        toast.success(t('deviceSettings.quickReplies.toasts.updated'));
      } else {
        await createQuickReplyMutation.mutateAsync({
          sessionId: session.id,
          data: { label: quickReplyLabel.trim(), text: quickReplyText },
        });
        toast.success(t('deviceSettings.quickReplies.toasts.created'));
      }
      resetQuickReplyEditor();
    } catch (err) {
      setQuickReplyError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const handleDeleteQuickReply = async (quickReply: QuickReply) => {
    try {
      await deleteQuickReplyMutation.mutateAsync({ sessionId: session.id, quickReplyId: quickReply.id });
      if (editingQuickReply?.id === quickReply.id) resetQuickReplyEditor();
      toast.success(t('deviceSettings.quickReplies.toasts.deleted'));
    } catch (err) {
      actionFailed(err);
    }
  };

  const quickReplies = quickRepliesQuery.data ?? [];
  const isSavingQuickReply = createQuickReplyMutation.isPending || updateQuickReplyMutation.isPending;

  const renderToggle = (key: keyof DeviceSettingsFormState, label: string, hint?: string) => {
    if (!form) return null;
    return (
      <div className="ds-toggle-row">
        <div className="ds-toggle-text">
          <span className="ds-toggle-label">{label}</span>
          {hint && <span className="ds-hint">{hint}</span>}
        </div>
        <label className="ds-toggle">
          <input
            type="checkbox"
            checked={form[key] as boolean}
            onChange={event => patchForm({ [key]: event.target.checked })}
            disabled={!canWrite}
            aria-label={label}
          />
        </label>
      </div>
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={t('deviceSettings.title', { name: session.name })}
      className="device-settings-modal"
      closeLabel={t('common.close')}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            {t('common.close')}
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleSaveSettings()}
            disabled={!canWrite || !form || updateSettingsMutation.isPending}
          >
            {updateSettingsMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : null}
            {t('deviceSettings.save')}
          </button>
        </>
      }
    >
      <div className="ds-body">
        {settingsQuery.isLoading || !form ? (
          settingsQuery.isError ? (
            <div className="ds-alert error" role="alert">
              <AlertTriangle size={18} />
              <span>
                {settingsQuery.error instanceof Error ? settingsQuery.error.message : t('common.unknownError')}
              </span>
            </div>
          ) : (
            <div className="ds-loading">
              <Loader2 className="animate-spin" size={28} />
            </div>
          )
        ) : (
          <>
            {formError && (
              <div className="ds-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{formError}</span>
              </div>
            )}
            {saved && (
              <p className="ds-status saved" role="status">
                {t('deviceSettings.toasts.saved')}
              </p>
            )}

            {/* Simple first: the four controls most owners actually touch. Everything
                else lives in the closed advanced section below — nothing is removed. */}
            <section className="ds-section">
              {renderToggle('autoread', t('deviceSettings.autoread'), t('deviceSettings.autoreadHint'))}
              {renderToggle('inboxEnabled', t('deviceSettings.inboxEnabled'), t('deviceSettings.inboxEnabledHint'))}
              <div className="ds-field">
                <label htmlFor="ds-scope">{t('deviceSettings.autoreplyScope')}</label>
                <select
                  id="ds-scope"
                  value={form.autoreplyScope}
                  onChange={event => patchForm({ autoreplyScope: event.target.value as AutoreplyScope })}
                  disabled={!canWrite}
                >
                  <option value="personal">{t('deviceSettings.scopePersonal')}</option>
                  <option value="group">{t('deviceSettings.scopeGroup')}</option>
                  <option value="both">{t('deviceSettings.scopeBoth')}</option>
                </select>
              </div>
              {renderToggle('defaultReplyEnabled', t('deviceSettings.defaultReply.enabled'))}
              {form.defaultReplyEnabled && (
                <div className="ds-field">
                  <label htmlFor="ds-default-reply">{t('deviceSettings.defaultReply.text')}</label>
                  <textarea
                    id="ds-default-reply"
                    value={form.defaultReplyText}
                    onChange={event => patchForm({ defaultReplyText: event.target.value })}
                    placeholder={t('autoreply.defaultReply.textPlaceholder')}
                    rows={3}
                    disabled={!canWrite}
                  />
                  <p className="ds-hint">{t('deviceSettings.defaultReply.hint')}</p>
                </div>
              )}
            </section>

            <details
              className="ds-advanced"
              open={advancedOpen}
              onToggle={event => setAdvancedOpen((event.target as HTMLDetailsElement).open)}
            >
              <summary>
                <span>{t('deviceSettings.sections.advanced')}</span>
                <span className="ds-hint">{t('deviceSettings.advancedHint')}</span>
              </summary>
              <div className="ds-advanced-body">
                <section className="ds-section">
                  <h3>{t('deviceSettings.sections.reading')}</h3>
                  {renderToggle('silentRead', t('deviceSettings.silentRead'), t('deviceSettings.silentReadHint'))}
                </section>

                <section className="ds-section">
                  <h3>{t('deviceSettings.sections.autoreply')}</h3>
                  <div className="ds-field">
                    <label htmlFor="ds-source">{t('deviceSettings.responseSource')}</label>
                    <select
                      id="ds-source"
                      value={form.responseSource}
                      onChange={event => patchForm({ responseSource: event.target.value as ResponseSource })}
                      disabled={!canWrite}
                    >
                      <option value="autoreply">{t('deviceSettings.sourceAutoreply')}</option>
                      <option value="spreadsheet">{t('deviceSettings.sourceSpreadsheet')}</option>
                      <option value="flow">{t('deviceSettings.sourceFlow')}</option>
                      <option value="ai">{t('deviceSettings.sourceAi')}</option>
                    </select>
                    {form.responseSource === 'spreadsheet' && (
                      <p className="ds-hint">{t('deviceSettings.sourceSpreadsheetNote')}</p>
                    )}
                    {form.responseSource === 'flow' && <p className="ds-hint">{t('deviceSettings.sourceFlowNote')}</p>}
                    {form.responseSource === 'ai' && <p className="ds-hint">{t('deviceSettings.sourceAiNote')}</p>}
                  </div>
                </section>

                <section className="ds-section">
                  <h3>{t('deviceSettings.sections.webhooks')}</h3>
                  {renderToggle(
                    'webhookOnConnect',
                    t('deviceSettings.webhookOnConnect'),
                    t('deviceSettings.webhookOnConnectHint'),
                  )}
                  {renderToggle(
                    'webhookOnStatus',
                    t('deviceSettings.webhookOnStatus'),
                    t('deviceSettings.webhookOnStatusHint'),
                  )}
                </section>

                <section className="ds-section">
                  <h3>{t('deviceSettings.sections.messages')}</h3>
                  {renderToggle(
                    'forwardAttachment',
                    t('deviceSettings.forwardAttachment'),
                    t('deviceSettings.forwardAttachmentHint'),
                  )}
                  {renderToggle('autodelete', t('deviceSettings.autodelete'), t('deviceSettings.autodeleteHint'))}
                </section>

                <section className="ds-section">
                  <h3>{t('deviceSettings.sections.owner')}</h3>
                  {renderToggle(
                    'ownerNotificationEnabled',
                    t('deviceSettings.ownerNotification'),
                    t('deviceSettings.ownerNotificationHint'),
                  )}
                  <div className="ds-field">
                    <label htmlFor="ds-owner-phone">{t('deviceSettings.ownerPhone')}</label>
                    <input
                      id="ds-owner-phone"
                      value={form.ownerPhone}
                      onChange={event => patchForm({ ownerPhone: event.target.value })}
                      placeholder={t('deviceSettings.ownerPhonePlaceholder')}
                      disabled={!canWrite}
                    />
                  </div>
                </section>

                <section className="ds-section">
                  <h3>{t('deviceSettings.quickReplies.title')}</h3>
                  <p className="ds-hint">{t('deviceSettings.quickReplies.hint')}</p>

                  {quickRepliesQuery.isError ? (
                    <div className="ds-alert error" role="alert">
                      <AlertTriangle size={18} />
                      <span>
                        {quickRepliesQuery.error instanceof Error
                          ? quickRepliesQuery.error.message
                          : t('common.unknownError')}
                      </span>
                    </div>
                  ) : quickReplies.length === 0 ? (
                    <p className="ds-hint">{t('deviceSettings.quickReplies.empty')}</p>
                  ) : (
                    <div className="ds-quick-list">
                      {quickReplies.map(quickReply => (
                        <div key={quickReply.id} className="ds-quick-row">
                          <div className="ds-quick-text">
                            <span className="ds-quick-label">{quickReply.label}</span>
                            <span className="ds-quick-preview" title={quickReply.text}>
                              {quickReply.text}
                            </span>
                          </div>
                          <div className="ds-inline-actions">
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() => {
                                setEditingQuickReply(quickReply);
                                setQuickReplyLabel(quickReply.label);
                                setQuickReplyText(quickReply.text);
                                setQuickReplyError(null);
                              }}
                              disabled={!canWrite}
                            >
                              <Pencil size={14} />
                              {t('deviceSettings.quickReplies.edit')}
                            </button>
                            <button
                              type="button"
                              className="btn-danger"
                              onClick={() => void handleDeleteQuickReply(quickReply)}
                              disabled={!canWrite || deleteQuickReplyMutation.isPending}
                              aria-label={`${t('common.delete')} ${quickReply.label}`}
                            >
                              <Trash2 size={14} />
                              {t('common.delete')}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="ds-quick-editor">
                    {quickReplyError && (
                      <div className="ds-alert error" role="alert">
                        <AlertTriangle size={18} />
                        <span>{quickReplyError}</span>
                      </div>
                    )}
                    <div className="ds-field">
                      <label htmlFor="ds-quick-label">{t('deviceSettings.quickReplies.label')}</label>
                      <input
                        id="ds-quick-label"
                        value={quickReplyLabel}
                        onChange={event => setQuickReplyLabel(event.target.value)}
                        placeholder={t('deviceSettings.quickReplies.labelPlaceholder')}
                        maxLength={100}
                        disabled={!canWrite}
                      />
                    </div>
                    <div className="ds-field">
                      <label htmlFor="ds-quick-text">{t('deviceSettings.quickReplies.text')}</label>
                      <textarea
                        id="ds-quick-text"
                        value={quickReplyText}
                        onChange={event => setQuickReplyText(event.target.value)}
                        placeholder={t('deviceSettings.quickReplies.textPlaceholder')}
                        rows={3}
                        disabled={!canWrite}
                      />
                    </div>
                    <div className="ds-inline-actions">
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => void handleSaveQuickReply()}
                        disabled={!canWrite || isSavingQuickReply}
                      >
                        {isSavingQuickReply ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                        {editingQuickReply
                          ? t('deviceSettings.quickReplies.save')
                          : t('deviceSettings.quickReplies.add')}
                      </button>
                      {editingQuickReply && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={resetQuickReplyEditor}
                          disabled={!canWrite}
                        >
                          {t('deviceSettings.quickReplies.cancelEdit')}
                        </button>
                      )}
                    </div>
                  </div>
                </section>
              </div>
            </details>
          </>
        )}
      </div>
    </Modal>
  );
}
