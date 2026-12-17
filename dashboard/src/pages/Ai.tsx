import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  History,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Save,
  Search,
  Settings2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { AiForwardOnFallback, AiTestResult, KnowledgeChunk, KnowledgeEntry } from '../services/api';
import {
  useAiConfigQuery,
  useAiLogsQuery,
  useAiPresetsQuery,
  useAiTestMutation,
  useAiKnowledgeQuery,
  useCreateKnowledgeMutation,
  useDeleteKnowledgeMutation,
  useImportKnowledgeMutation,
  useRotatorsQuery,
  useSearchKnowledgeMutation,
  useUpdateAiConfigMutation,
  useUpdateKnowledgeMutation,
} from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { friendlyErrorFrom, showFriendlyError, type FriendlyErrorInfo } from '../utils/friendlyError';
import { FriendlyErrorNotice } from '../components/FriendlyErrorNotice';
import { EmptyState } from '../components/EmptyState';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import {
  aiConfigFormFromConfig,
  apiKeyPlaceholder,
  buildAiConfigPayload,
  buildAiTestPayload,
  buildKnowledgePayload,
  emptyAiTestHistoryRow,
  emptyKnowledgeForm,
  isBadRequest,
  knowledgeFormFromEntry,
  titleFromFileName,
  validateAiConfigForm,
  validateKnowledgeForm,
  type AiConfigFormState,
  type AiTestHistoryRow,
  type KnowledgeFormState,
} from '../utils/aiForms';
import './Ai.css';
import { formatDateTimeID } from '../utils/formatDateId';

const LOGS_PAGE_SIZE = 20;

type AiTab = 'config' | 'knowledge' | 'test' | 'logs';

export function AiPage() {
  const { t } = useTranslation();
  useDocumentTitle(t('ai.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const [tab, setTab] = useState<AiTab>('config');

  const actionFailed = (err: unknown) => {
    showFriendlyError(toast, t('ai.toasts.actionFailedTitle'), err, t('common.unknownError'));
  };

  const tabs: { id: AiTab; icon: typeof Settings2; label: string }[] = [
    { id: 'config', icon: Settings2, label: t('ai.tabs.config') },
    { id: 'knowledge', icon: BookOpen, label: t('ai.tabs.knowledge') },
    { id: 'test', icon: FlaskConical, label: t('ai.tabs.test') },
    { id: 'logs', icon: History, label: t('ai.tabs.logs') },
  ];

  return (
    <div className="ai-page">
      <PageHeader title={t('ai.title')} subtitle={t('ai.subtitle')} />

      <div className="ai-tabs" role="tablist" aria-label={t('ai.title')}>
        {tabs.map(entry => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className={`ai-tab ${tab === entry.id ? 'active' : ''}`}
            onClick={() => setTab(entry.id)}
          >
            <entry.icon size={16} />
            {entry.label}
          </button>
        ))}
      </div>

      {tab === 'config' && <AiConfigSection canWrite={canWrite} actionFailed={actionFailed} />}
      {tab === 'knowledge' && <AiKnowledgeSection canWrite={canWrite} actionFailed={actionFailed} />}
      {tab === 'test' && <AiTestSection canWrite={canWrite} actionFailed={actionFailed} />}
      {tab === 'logs' && <AiLogsSection />}
    </div>
  );
}

// ── Provider config ───────────────────────────────────────────────────

function AiConfigSection({ canWrite, actionFailed }: { canWrite: boolean; actionFailed: (err: unknown) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const configQuery = useAiConfigQuery();
  const presetsQuery = useAiPresetsQuery();
  const rotatorsQuery = useRotatorsQuery();
  const updateMutation = useUpdateAiConfigMutation();

  const config = configQuery.data;
  const [form, setForm] = useState<AiConfigFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [ssrfError, setSsrfError] = useState<string | null>(null);
  // Unsaved edits must survive a background refetch (window-focus refetch is global): hydrate
  // only while the form is pristine. A successful save clears the flag, so the cache-seeded
  // config re-hydrates the form (and clears the typed key field) as before.
  const dirtyRef = useRef(false);
  const hydratedConfigRef = useRef<unknown>(null);

  useEffect(() => {
    if (!config || config === hydratedConfigRef.current) return;
    hydratedConfigRef.current = config;
    if (form === null || !dirtyRef.current) setForm(aiConfigFormFromConfig(config));
  }, [config, form]);

  const rotators = useMemo(() => rotatorsQuery.data ?? [], [rotatorsQuery.data]);
  const presets = useMemo(() => presetsQuery.data ?? [], [presetsQuery.data]);

  // Error BEFORE the spinner gate: on an initial failure form/config stay null, so checking
  // the spinner first would spin forever with the error branch unreachable.
  if (configQuery.isError && !form) {
    return (
      <section className="ai-card">
        <div className="ai-alert error" role="alert">
          <AlertTriangle size={18} />
          <span>{configQuery.error instanceof Error ? configQuery.error.message : t('common.unknownError')}</span>
          <button type="button" className="btn-secondary" onClick={() => void configQuery.refetch()}>
            {t('common.retry')}
          </button>
        </div>
      </section>
    );
  }

  if (configQuery.isLoading || !form || !config) {
    return (
      <section className="ai-card ai-loading">
        <Loader2 className="animate-spin" size={32} />
      </section>
    );
  }

  const patch = (next: Partial<AiConfigFormState>) => {
    dirtyRef.current = true;
    setForm(current => (current ? { ...current, ...next } : current));
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || updateMutation.isPending) return;
    const validationError = validateAiConfigForm(form, config.configured);
    if (validationError) {
      setFormError(t(`ai.errors.${validationError.key}`));
      setSsrfError(null);
      return;
    }
    setFormError(null);
    setSsrfError(null);
    try {
      await updateMutation.mutateAsync(buildAiConfigPayload(form));
      dirtyRef.current = false;
      toast.success(t('ai.toasts.configSaved'));
    } catch (err) {
      if (isBadRequest(err)) {
        // The baseUrl SSRF guard answers with a generic 400; explain the likely
        // causes and still show the server's own message underneath.
        setSsrfError(err instanceof Error ? err.message : t('common.unknownError'));
      } else {
        actionFailed(err);
      }
    }
  };

  return (
    <section className="ai-card">
      <h2 className="ai-section-title">{t('ai.config.title')}</h2>
      <p className="ai-hint">{config.configured ? t('ai.config.subtitle') : t('ai.config.notConfigured')}</p>

      <form className="ai-form" onSubmit={handleSave}>
        {formError && (
          <div className="ai-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{formError}</span>
          </div>
        )}
        {ssrfError && (
          <div className="ai-alert error" role="alert">
            <AlertTriangle size={18} />
            <div>
              <p>{t('ai.config.ssrfHint')}</p>
              <p className="ai-server-message">{ssrfError}</p>
            </div>
          </div>
        )}

        <div className="ai-grid two">
          <div className="ai-field">
            <label htmlFor="ai-base-url">{t('ai.config.baseUrl')}</label>
            <input
              id="ai-base-url"
              value={form.baseUrl}
              onChange={event => patch({ baseUrl: event.target.value })}
              placeholder={t('ai.config.baseUrlPlaceholder')}
              maxLength={2048}
              disabled={!canWrite}
            />
            {presetsQuery.isError && (
              <div className="ai-alert error" role="alert">
                <AlertTriangle size={16} />
                <span>{t('ai.config.presetsLoadError')}</span>
                <button type="button" className="btn-secondary" onClick={() => void presetsQuery.refetch()}>
                  {t('common.retry')}
                </button>
              </div>
            )}
            {presets.length > 0 && (
              <div className="ai-presets">
                {presets.map(preset => (
                  <button
                    key={preset.id}
                    type="button"
                    className="btn-secondary"
                    onClick={() => patch({ baseUrl: preset.baseUrl, model: preset.model })}
                    disabled={!canWrite}
                  >
                    {t('ai.config.usePreset', { label: preset.label })}
                  </button>
                ))}
              </div>
            )}
            <p className="ai-hint">{t('ai.config.baseUrlHint')}</p>
          </div>
          <div className="ai-field">
            <label htmlFor="ai-model">{t('ai.config.model')}</label>
            <input
              id="ai-model"
              value={form.model}
              onChange={event => patch({ model: event.target.value })}
              placeholder={t('ai.config.modelPlaceholder')}
              maxLength={200}
              disabled={!canWrite}
            />
          </div>
        </div>

        <div className="ai-field">
          <label htmlFor="ai-api-key">{t('ai.config.apiKey')}</label>
          <div className="ai-key-row">
            <input
              id="ai-api-key"
              type="password"
              autoComplete="off"
              value={form.apiKey}
              onChange={event => patch({ apiKey: event.target.value, clearApiKey: false })}
              placeholder={apiKeyPlaceholder(config) || t('ai.config.apiKeyPlaceholder')}
              maxLength={512}
              disabled={!canWrite || form.clearApiKey}
            />
            {config.apiKeySet && !form.clearApiKey && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => patch({ clearApiKey: true, apiKey: '' })}
                disabled={!canWrite}
              >
                <KeyRound size={16} />
                {t('ai.config.removeKey')}
              </button>
            )}
            {form.clearApiKey && (
              <button type="button" className="btn-secondary" onClick={() => patch({ clearApiKey: false })}>
                {t('ai.config.keepKey')}
              </button>
            )}
          </div>
          <p className="ai-hint">
            {form.clearApiKey
              ? t('ai.config.keyWillBeRemoved')
              : config.apiKeySet
                ? t('ai.config.keySetHint')
                : t('ai.config.keyHint')}
          </p>
        </div>

        <div className="ai-grid three">
          <div className="ai-field">
            <label htmlFor="ai-temperature">{t('ai.config.temperature')}</label>
            <input
              id="ai-temperature"
              type="number"
              min={0}
              max={2}
              step={0.1}
              value={form.temperature}
              onChange={event => patch({ temperature: event.target.value })}
              placeholder={t('ai.config.optionalPlaceholder')}
              disabled={!canWrite}
            />
          </div>
          <div className="ai-field">
            <label htmlFor="ai-max-tokens">{t('ai.config.maxTokens')}</label>
            <input
              id="ai-max-tokens"
              type="number"
              min={1}
              max={32768}
              step={1}
              value={form.maxTokens}
              onChange={event => patch({ maxTokens: event.target.value })}
              placeholder={t('ai.config.optionalPlaceholder')}
              disabled={!canWrite}
            />
          </div>
          <div className="ai-field">
            <label htmlFor="ai-timeout">{t('ai.config.timeoutMs')}</label>
            <input
              id="ai-timeout"
              type="number"
              min={1000}
              max={120000}
              step={1000}
              value={form.timeoutMs}
              onChange={event => patch({ timeoutMs: event.target.value })}
              disabled={!canWrite}
            />
          </div>
          <div className="ai-field">
            <label htmlFor="ai-history-window">{t('ai.config.historyWindow')}</label>
            <input
              id="ai-history-window"
              type="number"
              min={0}
              max={50}
              step={1}
              value={form.historyWindow}
              onChange={event => patch({ historyWindow: event.target.value })}
              disabled={!canWrite}
            />
          </div>
          <div className="ai-field">
            <label htmlFor="ai-min-score">{t('ai.config.minScore')}</label>
            <input
              id="ai-min-score"
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={form.minScore}
              onChange={event => patch({ minScore: event.target.value })}
              disabled={!canWrite}
            />
          </div>
          <div className="ai-field">
            <label htmlFor="ai-top-k">{t('ai.config.topK')}</label>
            <input
              id="ai-top-k"
              type="number"
              min={1}
              max={10}
              step={1}
              value={form.topK}
              onChange={event => patch({ topK: event.target.value })}
              disabled={!canWrite}
            />
          </div>
        </div>

        <div className="ai-field">
          <label htmlFor="ai-system-prompt">{t('ai.config.systemPrompt')}</label>
          <textarea
            id="ai-system-prompt"
            value={form.systemPrompt}
            onChange={event => patch({ systemPrompt: event.target.value })}
            placeholder={t('ai.config.systemPromptPlaceholder')}
            maxLength={4000}
            rows={3}
            disabled={!canWrite}
          />
          <p className="ai-hint">{t('ai.config.systemPromptHint')}</p>
        </div>

        <div className="ai-field">
          <label htmlFor="ai-fallback-text">{t('ai.config.fallbackText')}</label>
          <textarea
            id="ai-fallback-text"
            value={form.fallbackText}
            onChange={event => patch({ fallbackText: event.target.value })}
            maxLength={4096}
            rows={2}
            disabled={!canWrite}
          />
        </div>

        <div className="ai-grid two">
          <div className="ai-field">
            <label htmlFor="ai-forward">{t('ai.config.forwardOnFallback')}</label>
            <select
              id="ai-forward"
              value={form.forwardOnFallback}
              onChange={event => patch({ forwardOnFallback: event.target.value as AiForwardOnFallback })}
              disabled={!canWrite}
            >
              <option value="none">{t('ai.config.forwardNone')}</option>
              <option value="owner">{t('ai.config.forwardOwner')}</option>
              <option value="rotator">{t('ai.config.forwardRotator')}</option>
            </select>
            <p className="ai-hint">{t('ai.config.forwardHint')}</p>
          </div>
          {form.forwardOnFallback === 'rotator' && (
            <div className="ai-field">
              <label htmlFor="ai-forward-rotator">{t('ai.config.forwardRotatorPool')}</label>
              <select
                id="ai-forward-rotator"
                value={form.forwardRotatorId}
                onChange={event => patch({ forwardRotatorId: event.target.value })}
                disabled={!canWrite}
              >
                <option value="">{t('ai.config.selectRotatorPool')}</option>
                {rotators.map(pool => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name}
                  </option>
                ))}
              </select>
              {rotatorsQuery.isError && (
                <div className="ai-alert error" role="alert">
                  <AlertTriangle size={16} />
                  <span>{t('ai.config.rotatorsLoadError')}</span>
                  <button type="button" className="btn-secondary" onClick={() => void rotatorsQuery.refetch()}>
                    {t('common.retry')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <label className="ai-toggle">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={event => patch({ enabled: event.target.checked })}
            disabled={!canWrite}
          />
          <span>{t('ai.config.enabled')}</span>
        </label>

        <div className="ai-actions">
          <button type="submit" className="btn-primary" disabled={!canWrite || updateMutation.isPending}>
            {updateMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
            {t('ai.config.save')}
          </button>
        </div>
      </form>
    </section>
  );
}

// ── Knowledge base ────────────────────────────────────────────────────

function AiKnowledgeSection({ canWrite, actionFailed }: { canWrite: boolean; actionFailed: (err: unknown) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const knowledgeQuery = useAiKnowledgeQuery();
  const createMutation = useCreateKnowledgeMutation();
  const updateMutation = useUpdateKnowledgeMutation();
  const deleteMutation = useDeleteKnowledgeMutation();
  const importMutation = useImportKnowledgeMutation();
  const searchMutation = useSearchKnowledgeMutation();

  const entries = useMemo(() => knowledgeQuery.data ?? [], [knowledgeQuery.data]);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<KnowledgeEntry | null>(null);
  const [form, setForm] = useState<KnowledgeFormState>(() => emptyKnowledgeForm());
  const [formError, setFormError] = useState<FriendlyErrorInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeEntry | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importForm, setImportForm] = useState<KnowledgeFormState>(() => emptyKnowledgeForm());
  const [importError, setImportError] = useState<FriendlyErrorInfo | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchTopK, setSearchTopK] = useState('4');
  const [searchChunks, setSearchChunks] = useState<KnowledgeChunk[] | null>(null);

  const isSaving = createMutation.isPending || updateMutation.isPending;

  const openCreate = () => {
    setEditingEntry(null);
    setForm(emptyKnowledgeForm());
    setFormError(null);
    setEditorOpen(true);
  };

  const openEdit = (entry: KnowledgeEntry) => {
    setEditingEntry(entry);
    setForm(knowledgeFormFromEntry(entry));
    setFormError(null);
    setEditorOpen(true);
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || isSaving) return;
    const validationError = validateKnowledgeForm(form);
    if (validationError) {
      setFormError(friendlyErrorFrom(new Error(t(`ai.errors.${validationError.key}`)), t('common.unknownError')));
      return;
    }
    setFormError(null);
    try {
      if (editingEntry) {
        await updateMutation.mutateAsync({ id: editingEntry.id, data: buildKnowledgePayload(form) });
        toast.success(t('ai.toasts.knowledgeUpdated'));
      } else {
        await createMutation.mutateAsync(buildKnowledgePayload(form));
        toast.success(t('ai.toasts.knowledgeCreated'));
      }
      setEditorOpen(false);
      setEditingEntry(null);
    } catch (err) {
      setFormError(friendlyErrorFrom(err, t('common.unknownError')));
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync(deleteTarget.id);
      toast.success(t('ai.toasts.knowledgeDeleted'));
      setDeleteTarget(null);
    } catch (err) {
      actionFailed(err);
    }
  };

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      setImportForm(current => ({
        ...current,
        content: text,
        title: current.title.trim() === '' ? titleFromFileName(file.name) : current.title,
      }));
    };
    reader.onerror = () =>
      setImportError(friendlyErrorFrom(new Error(t('ai.knowledge.fileReadFailed')), t('ai.knowledge.fileReadFailed')));
    reader.readAsText(file);
  };

  const handleImport = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || importMutation.isPending) return;
    const validationError = validateKnowledgeForm(importForm);
    if (validationError) {
      setImportError(friendlyErrorFrom(new Error(t(`ai.errors.${validationError.key}`)), t('common.unknownError')));
      return;
    }
    setImportError(null);
    try {
      await importMutation.mutateAsync(buildKnowledgePayload(importForm));
      toast.success(t('ai.toasts.knowledgeImported'));
      setImportOpen(false);
      setImportForm(emptyKnowledgeForm());
    } catch (err) {
      setImportError(friendlyErrorFrom(err, t('common.unknownError')));
    }
  };

  const handleSearch = async (event: FormEvent) => {
    event.preventDefault();
    if (searchQuery.trim() === '' || searchMutation.isPending) return;
    try {
      const topK = Number(searchTopK);
      const result = await searchMutation.mutateAsync({
        query: searchQuery.trim(),
        ...(Number.isInteger(topK) && topK >= 1 && topK <= 10 ? { topK } : {}),
      });
      setSearchChunks(result.chunks);
    } catch (err) {
      actionFailed(err);
    }
  };

  return (
    <>
      <section className="ai-card">
        <div className="ai-card-head">
          <div>
            <h2 className="ai-section-title">{t('ai.knowledge.title')}</h2>
            <p className="ai-hint">{t('ai.knowledge.subtitle')}</p>
          </div>
          <div className="ai-head-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setImportError(null);
                setImportOpen(true);
              }}
              disabled={!canWrite}
            >
              <Upload size={16} />
              {t('ai.knowledge.import')}
            </button>
            <button type="button" className="btn-primary" onClick={openCreate} disabled={!canWrite}>
              <Plus size={16} />
              {t('ai.knowledge.newEntry')}
            </button>
          </div>
        </div>

        {knowledgeQuery.isLoading ? (
          <p className="ai-hint">{t('common.loading')}</p>
        ) : knowledgeQuery.isError ? (
          <div className="ai-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>
              {knowledgeQuery.error instanceof Error ? knowledgeQuery.error.message : t('common.unknownError')}
            </span>
          </div>
        ) : entries.length === 0 ? (
          <EmptyState
            icon={BookOpen}
            title={t('ai.knowledge.emptyTitle')}
            description={t('ai.knowledge.emptyHint')}
            actions={[
              { label: t('ai.knowledge.newEntry'), onClick: openCreate, primary: true },
              {
                label: t('ai.knowledge.import'),
                onClick: () => {
                  setImportError(null);
                  setImportOpen(true);
                },
              },
            ]}
          />
        ) : (
          <div className="ai-table-wrap">
            <table className="ai-table">
              <thead>
                <tr>
                  <th>{t('ai.knowledge.entryTitle')}</th>
                  <th>{t('ai.knowledge.tags')}</th>
                  <th>{t('ai.knowledge.updated')}</th>
                  <th>{t('ai.knowledge.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map(entry => (
                  <tr key={entry.id}>
                    <td className="ai-title">{entry.title}</td>
                    <td>
                      <div className="ai-tags">
                        {entry.tags.map(tag => (
                          <span key={tag} className="ai-badge">
                            {tag}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>{formatDateTimeID(entry.updatedAt)}</td>
                    <td>
                      <div className="ai-inline-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => openEdit(entry)}
                          disabled={!canWrite}
                        >
                          <Pencil size={16} />
                          {t('ai.knowledge.edit')}
                        </button>
                        <button
                          type="button"
                          className="btn-danger"
                          onClick={() => setDeleteTarget(entry)}
                          disabled={!canWrite}
                          aria-label={`${t('common.delete')} ${entry.title}`}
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

      <section className="ai-card">
        <h2 className="ai-section-title">{t('ai.knowledge.searchTitle')}</h2>
        <p className="ai-hint">{t('ai.knowledge.searchHint')}</p>
        <form className="ai-search-form" onSubmit={handleSearch}>
          <div className="ai-field grow">
            <label htmlFor="ai-search-query">{t('ai.knowledge.searchQuery')}</label>
            <input
              id="ai-search-query"
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              placeholder={t('ai.knowledge.searchPlaceholder')}
              maxLength={2000}
            />
          </div>
          <div className="ai-field narrow">
            <label htmlFor="ai-search-topk">{t('ai.config.topK')}</label>
            <input
              id="ai-search-topk"
              type="number"
              min={1}
              max={10}
              step={1}
              value={searchTopK}
              onChange={event => setSearchTopK(event.target.value)}
            />
          </div>
          <button
            type="submit"
            className="btn-primary"
            disabled={searchQuery.trim() === '' || searchMutation.isPending}
          >
            {searchMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />}
            {t('ai.knowledge.search')}
          </button>
        </form>
        {searchChunks !== null && <ChunkList chunks={searchChunks} />}
      </section>

      {editorOpen && (
        <Modal
          open
          onClose={() => setEditorOpen(false)}
          title={editingEntry ? t('ai.knowledge.editTitle') : t('ai.knowledge.createTitle')}
          className="sfc-modal-lg"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditorOpen(false)}>
                {t('common.cancel')}
              </button>
              <button type="submit" form="ai-knowledge-form" className="btn-primary" disabled={!canWrite || isSaving}>
                {isSaving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                {editingEntry ? t('ai.knowledge.saveChanges') : t('ai.knowledge.create')}
              </button>
            </>
          }
        >
          <form id="ai-knowledge-form" className="ai-form" onSubmit={handleSave}>
            {formError && <FriendlyErrorNotice error={formError} />}
            <KnowledgeFields form={form} onChange={setForm} canWrite={canWrite} idPrefix="ai-knowledge" />
          </form>
        </Modal>
      )}

      {importOpen && (
        <Modal
          open
          onClose={() => setImportOpen(false)}
          title={t('ai.knowledge.importTitle')}
          className="sfc-modal-lg"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setImportOpen(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                form="ai-import-form"
                className="btn-primary"
                disabled={!canWrite || importMutation.isPending}
              >
                {importMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
                {t('ai.knowledge.import')}
              </button>
            </>
          }
        >
          <form id="ai-import-form" className="ai-form" onSubmit={handleImport}>
            {importError && <FriendlyErrorNotice error={importError} />}
            <p className="ai-hint">{t('ai.knowledge.importHint')}</p>
            <div className="ai-field">
              <span className="ai-field-label">{t('ai.knowledge.importFile')}</span>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.markdown,text/plain,text/markdown"
                onChange={handleFile}
                aria-label={t('ai.knowledge.importFile')}
                disabled={!canWrite}
              />
            </div>
            <KnowledgeFields form={importForm} onChange={setImportForm} canWrite={canWrite} idPrefix="ai-import" />
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          open
          onClose={() => setDeleteTarget(null)}
          title={t('ai.knowledge.deleteTitle')}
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
                {deleteMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>{t('ai.knowledge.deleteConfirm', { title: deleteTarget.title })}</p>
        </Modal>
      )}
    </>
  );
}

function KnowledgeFields({
  form,
  onChange,
  canWrite,
  idPrefix,
}: {
  form: KnowledgeFormState;
  onChange: (form: KnowledgeFormState) => void;
  canWrite: boolean;
  idPrefix: string;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="ai-field">
        <label htmlFor={`${idPrefix}-title`}>{t('ai.knowledge.entryTitle')}</label>
        <input
          id={`${idPrefix}-title`}
          value={form.title}
          onChange={event => onChange({ ...form, title: event.target.value })}
          placeholder={t('ai.knowledge.titlePlaceholder')}
          maxLength={200}
          disabled={!canWrite}
        />
      </div>
      <div className="ai-field">
        <label htmlFor={`${idPrefix}-content`}>{t('ai.knowledge.content')}</label>
        <textarea
          id={`${idPrefix}-content`}
          value={form.content}
          onChange={event => onChange({ ...form, content: event.target.value })}
          placeholder={t('ai.knowledge.contentPlaceholder')}
          rows={10}
          disabled={!canWrite}
        />
        <p className="ai-hint">{t('ai.knowledge.contentHint')}</p>
      </div>
      <div className="ai-field">
        <label htmlFor={`${idPrefix}-tags`}>{t('ai.knowledge.tags')}</label>
        <input
          id={`${idPrefix}-tags`}
          value={form.tagsText}
          onChange={event => onChange({ ...form, tagsText: event.target.value })}
          placeholder={t('ai.knowledge.tagsPlaceholder')}
          disabled={!canWrite}
        />
        <p className="ai-hint">{t('ai.knowledge.tagsHint')}</p>
      </div>
    </>
  );
}

function ChunkList({ chunks }: { chunks: KnowledgeChunk[] }) {
  const { t } = useTranslation();
  if (chunks.length === 0) return <p className="ai-hint">{t('ai.knowledge.noChunks')}</p>;
  return (
    <ul className="ai-chunks">
      {chunks.map((chunk, index) => (
        <li key={`${chunk.entryId}-${index}`} className="ai-chunk">
          <div className="ai-chunk-head">
            <span className="ai-chunk-title">{chunk.title}</span>
            <span className="ai-badge">{t('ai.knowledge.score', { score: chunk.score.toFixed(2) })}</span>
          </div>
          <div className="ai-score-bar" aria-hidden="true">
            <span style={{ width: `${Math.round(Math.min(1, Math.max(0, chunk.score)) * 100)}%` }} />
          </div>
          <p className="ai-chunk-excerpt">{chunk.excerpt}</p>
        </li>
      ))}
    </ul>
  );
}

// ── Test panel ────────────────────────────────────────────────────────

function AiTestSection({ canWrite, actionFailed }: { canWrite: boolean; actionFailed: (err: unknown) => void }) {
  const { t } = useTranslation();
  const testMutation = useAiTestMutation();
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState<AiTestHistoryRow[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [result, setResult] = useState<AiTestResult | null>(null);

  const patchHistory = (index: number, patch: Partial<AiTestHistoryRow>) =>
    setHistory(current => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const handleTest = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || testMutation.isPending) return;
    const built = buildAiTestPayload(question, history);
    if ('errorKey' in built) {
      setFormError(t(`ai.errors.${built.errorKey}`));
      return;
    }
    setFormError(null);
    try {
      setResult(await testMutation.mutateAsync(built));
    } catch (err) {
      actionFailed(err);
    }
  };

  return (
    <section className="ai-card">
      <h2 className="ai-section-title">{t('ai.test.title')}</h2>
      <p className="ai-hint">{t('ai.test.subtitle')}</p>

      <form className="ai-form" onSubmit={handleTest}>
        {formError && (
          <div className="ai-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{formError}</span>
          </div>
        )}

        <div className="ai-field">
          <label htmlFor="ai-test-question">{t('ai.test.question')}</label>
          <textarea
            id="ai-test-question"
            value={question}
            onChange={event => setQuestion(event.target.value)}
            placeholder={t('ai.test.questionPlaceholder')}
            maxLength={4000}
            rows={3}
            disabled={!canWrite}
          />
        </div>

        <div className="ai-field">
          <span className="ai-field-label">{t('ai.test.history')}</span>
          <p className="ai-hint">{t('ai.test.historyHint')}</p>
          <div className="ai-history-rows">
            {history.map((row, index) => (
              <div key={index} className="ai-history-row">
                <select
                  value={row.role}
                  onChange={event => patchHistory(index, { role: event.target.value as 'user' | 'assistant' })}
                  aria-label={`${t('ai.test.historyRole')} ${index + 1}`}
                  disabled={!canWrite}
                >
                  <option value="user">{t('ai.test.roleUser')}</option>
                  <option value="assistant">{t('ai.test.roleAssistant')}</option>
                </select>
                <input
                  value={row.content}
                  onChange={event => patchHistory(index, { content: event.target.value })}
                  placeholder={t('ai.test.historyPlaceholder')}
                  aria-label={`${t('ai.test.historyContent')} ${index + 1}`}
                  disabled={!canWrite}
                />
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => setHistory(current => current.filter((_, i) => i !== index))}
                  disabled={!canWrite}
                  aria-label={`${t('ai.test.removeHistory')} ${index + 1}`}
                >
                  <X size={16} />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="btn-secondary ai-add"
            onClick={() => setHistory(current => [...current, emptyAiTestHistoryRow()])}
            disabled={!canWrite}
          >
            <Plus size={16} />
            {t('ai.test.addHistory')}
          </button>
        </div>

        <div className="ai-actions">
          <button type="submit" className="btn-primary" disabled={!canWrite || testMutation.isPending}>
            {testMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <FlaskConical size={16} />}
            {t('ai.test.run')}
          </button>
        </div>
      </form>

      {result && (
        <div className="ai-result">
          <div className="ai-result-head">
            <span className={`ai-badge ${result.fallbackReason === 'none' ? 'on' : 'warn'}`}>
              {t(`ai.fallback.${result.fallbackReason}`)}
            </span>
          </div>
          <div className="ai-field">
            <span className="ai-field-label">{t('ai.test.answer')}</span>
            <p className="ai-answer">{result.answer}</p>
          </div>
          <div className="ai-field">
            <span className="ai-field-label">{t('ai.test.retrieved')}</span>
            <ChunkList chunks={result.chunks} />
          </div>
        </div>
      )}
    </section>
  );
}

// ── Usage logs ────────────────────────────────────────────────────────

function AiLogsSection() {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const logsQuery = useAiLogsQuery(page, LOGS_PAGE_SIZE);
  const data = logsQuery.data;
  const total = data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / LOGS_PAGE_SIZE));

  return (
    <section className="ai-card">
      <h2 className="ai-section-title">{t('ai.logs.title')}</h2>
      <p className="ai-hint">{t('ai.logs.subtitle')}</p>

      {logsQuery.isLoading ? (
        <p className="ai-hint">{t('common.loading')}</p>
      ) : logsQuery.isError ? (
        <div className="ai-alert error" role="alert">
          <AlertTriangle size={18} />
          <span>{logsQuery.error instanceof Error ? logsQuery.error.message : t('common.unknownError')}</span>
        </div>
      ) : !data || data.data.length === 0 ? (
        <p className="ai-hint">{t('ai.logs.empty')}</p>
      ) : (
        <>
          <div className="ai-table-wrap">
            <table className="ai-table">
              <thead>
                <tr>
                  <th>{t('ai.logs.time')}</th>
                  <th>{t('ai.logs.latency')}</th>
                  <th>{t('ai.logs.tokens')}</th>
                  <th>{t('ai.logs.retrieved')}</th>
                  <th>{t('ai.logs.fallback')}</th>
                  <th>{t('ai.logs.kind')}</th>
                </tr>
              </thead>
              <tbody>
                {data.data.map(log => (
                  <tr key={log.id}>
                    <td>{formatDateTimeID(log.createdAt)}</td>
                    <td>{t('ai.logs.latencyMs', { ms: log.latencyMs })}</td>
                    <td>
                      {log.promptTokens === null && log.completionTokens === null
                        ? '—'
                        : `${log.promptTokens ?? 0} + ${log.completionTokens ?? 0}`}
                    </td>
                    <td>{log.retrievedCount}</td>
                    <td>
                      <span className={`ai-badge ${log.fallbackReason === 'none' ? 'on' : 'warn'}`}>
                        {t(`ai.fallback.${log.fallbackReason}`)}
                      </span>
                    </td>
                    <td>
                      {log.isTest ? <span className="ai-badge">{t('ai.logs.testBadge')}</span> : t('ai.logs.live')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ai-pagination">
            <span className="ai-hint">{t('ai.logs.pageInfo', { page: page + 1, pages: pageCount, total })}</span>
            <div className="ai-pagination-buttons">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setPage(current => Math.max(0, current - 1))}
                disabled={page <= 0}
              >
                <ChevronLeft size={16} />
                {t('common.previous')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setPage(current => Math.min(pageCount - 1, current + 1))}
                disabled={page >= pageCount - 1}
              >
                {t('common.next')}
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
