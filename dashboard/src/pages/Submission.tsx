import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueries } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Download,
  Eye,
  Loader2,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { submissionApi, type SubmissionForm } from '../services/api';
import {
  queryKeys,
  useCreateSubmissionMutation,
  useDeleteSubmissionMutation,
  usePhonebookGroupsQuery,
  useSessionsQuery,
  useStartSubmissionMutation,
  useSubmissionResponsesQuery,
  useSubmissionsQuery,
  useUpdateSubmissionMutation,
} from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { PageHeader } from '../components/PageHeader';
import { QueryErrorNotice } from '../components/QueryErrorNotice';
import { Modal } from '../components/Modal';
import { isPlausiblePhone, PHONE_COUNTRIES } from '../utils/sendTargets';
import { formatPhoneForDisplay } from '../utils/formatPhone';
import {
  buildSubmissionCreatePayload,
  buildSubmissionUpdatePayload,
  emptySubmissionForm,
  emptySubmissionQuestion,
  validateSubmissionForm,
  MAX_SUBMISSION_CHOICES,
  MAX_SUBMISSION_QUESTIONS,
  type SubmissionFormState,
  type SubmissionQuestionForm,
} from '../utils/sfcForms';
import './Submission.css';
import { formatDateTimeID } from '../utils/formatDateId';

const RESPONSES_PAGE_LIMIT = 20;

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function formToState(form: SubmissionForm): SubmissionFormState {
  return {
    sessionId: form.sessionId,
    name: form.name,
    keyword: form.keyword,
    matchLogic: form.matchLogic,
    opening: form.opening,
    questions: form.questions.map(question => ({
      text: question.text,
      type: question.type,
      choices: question.choices && question.choices.length > 0 ? [...question.choices] : ['', ''],
    })),
    closing: form.closing,
    cancelMessage: form.cancelMessage,
    cancelKeyword: form.cancelKeyword,
    adminNumbersText: form.adminNumbers.join('\n'),
    webhookUrl: form.webhookUrl ?? '',
    saveToGroupId: form.saveToGroupId ?? '',
    enabled: form.enabled,
  };
}

export function Submission() {
  const { t } = useTranslation();
  useDocumentTitle(t('submission.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const [sessionFilter, setSessionFilter] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingForm, setEditingForm] = useState<SubmissionForm | null>(null);
  const [formState, setFormState] = useState<SubmissionFormState>(() => emptySubmissionForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SubmissionForm | null>(null);

  const [startTarget, setStartTarget] = useState<SubmissionForm | null>(null);
  const [startPhone, setStartPhone] = useState('');
  const [startName, setStartName] = useState('');
  const [startCountryCode, setStartCountryCode] = useState('62');
  const [startError, setStartError] = useState<string | null>(null);

  const [reviewForm, setReviewForm] = useState<SubmissionForm | null>(null);
  const [reviewPage, setReviewPage] = useState(1);
  const [exporting, setExporting] = useState(false);

  const sessionsQuery = useSessionsQuery();
  const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data]);
  const groupsQuery = usePhonebookGroupsQuery();
  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const formsQuery = useSubmissionsQuery(sessionFilter || undefined);
  const forms = useMemo(() => formsQuery.data ?? [], [formsQuery.data]);

  // Response counts come from the responses endpoint's total (the form payload has no count).
  const responseCountQueries = useQueries({
    queries: forms.map(form => ({
      queryKey: queryKeys.submissionResponses(form.id, 1, 1),
      queryFn: () => submissionApi.listResponses(form.id, { limit: 1, offset: 0 }),
      staleTime: 15_000,
    })),
  });
  const responseCountByFormId = useMemo(() => {
    const counts = new Map<string, number>();
    responseCountQueries.forEach((query, index) => {
      const form = forms[index];
      if (form && query.data) counts.set(form.id, query.data.total);
    });
    return counts;
  }, [forms, responseCountQueries]);

  const responsesQuery = useSubmissionResponsesQuery(
    reviewForm?.id ?? '',
    { page: reviewPage, limit: RESPONSES_PAGE_LIMIT },
    !!reviewForm,
  );
  const responses = responsesQuery.data?.data ?? [];
  const totalResponses = responsesQuery.data?.total ?? 0;
  const totalResponsePages = Math.max(1, Math.ceil(totalResponses / RESPONSES_PAGE_LIMIT));

  const createMutation = useCreateSubmissionMutation();
  const updateMutation = useUpdateSubmissionMutation();
  const deleteMutation = useDeleteSubmissionMutation();
  const startMutation = useStartSubmissionMutation();
  const isSaving = createMutation.isPending || updateMutation.isPending;

  const sessionNameById = useMemo(() => new Map(sessions.map(session => [session.id, session.name])), [sessions]);

  const actionFailed = (err: unknown) => {
    toast.error(
      t('submission.toasts.actionFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }),
    );
  };

  const formatDateTime = (value: string): string => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return formatDateTimeID(date);
  };

  const openCreate = () => {
    setEditingForm(null);
    setFormState(emptySubmissionForm(sessionFilter || sessions[0]?.id || ''));
    setFormError(null);
    setEditorOpen(true);
  };

  const openEdit = (form: SubmissionForm) => {
    setEditingForm(form);
    setFormState(formToState(form));
    setFormError(null);
    setEditorOpen(true);
  };

  const patchForm = (patch: Partial<SubmissionFormState>) => {
    setFormState(current => ({ ...current, ...patch }));
  };

  const patchQuestion = (index: number, patch: Partial<SubmissionQuestionForm>) => {
    setFormState(current => ({
      ...current,
      questions: current.questions.map((question, i) => (i === index ? { ...question, ...patch } : question)),
    }));
  };

  const moveQuestion = (index: number, direction: -1 | 1) => {
    setFormState(current => {
      const target = index + direction;
      if (target < 0 || target >= current.questions.length) return current;
      const questions = [...current.questions];
      [questions[index], questions[target]] = [questions[target], questions[index]];
      return { ...current, questions };
    });
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || isSaving) return;
    const error = validateSubmissionForm(formState);
    if (error) {
      setFormError(t(`submission.errors.${error.key}`, { question: error.question ?? 0 }));
      return;
    }
    setFormError(null);
    try {
      if (editingForm) {
        await updateMutation.mutateAsync({ id: editingForm.id, data: buildSubmissionUpdatePayload(formState) });
        toast.success(t('submission.toasts.updated'));
      } else {
        await createMutation.mutateAsync(buildSubmissionCreatePayload(formState));
        toast.success(t('submission.toasts.created'));
      }
      setEditorOpen(false);
      setEditingForm(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const handleToggleEnabled = async (form: SubmissionForm, enabled: boolean) => {
    try {
      await updateMutation.mutateAsync({ id: form.id, data: { enabled } });
      toast.success(t('submission.toasts.updated'));
    } catch (err) {
      actionFailed(err);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync(deleteTarget.id);
      if (reviewForm?.id === deleteTarget.id) setReviewForm(null);
      setDeleteTarget(null);
      toast.success(t('submission.toasts.deleted'));
    } catch (err) {
      actionFailed(err);
    }
  };

  const openStart = (form: SubmissionForm) => {
    setStartTarget(form);
    setStartPhone('');
    setStartName('');
    setStartCountryCode('62');
    setStartError(null);
  };

  const handleStart = async (event: FormEvent) => {
    event.preventDefault();
    if (!startTarget || startMutation.isPending) return;
    if (!isPlausiblePhone(startPhone)) {
      setStartError(t('submission.errors.startPhone'));
      return;
    }
    setStartError(null);
    try {
      const result = await startMutation.mutateAsync({
        id: startTarget.id,
        phone: startPhone.trim(),
        ...(startName.trim() ? { name: startName.trim() } : {}),
        countryCode: startCountryCode,
      });
      setStartTarget(null);
      toast.success(
        t('submission.toasts.started', {
          phone: formatPhoneForDisplay(result.senderPhone) ?? result.senderPhone,
          count: result.questionCount,
        }),
      );
    } catch (err) {
      // The backend's 400 names exactly why the session cannot send — show it verbatim.
      setStartError(err instanceof Error ? err.message : t('common.unknownError'));
    }
  };

  const openReview = (form: SubmissionForm) => {
    setReviewForm(form);
    setReviewPage(1);
  };

  const handleExport = async (format: 'csv' | 'xlsx') => {
    if (!reviewForm) return;
    setExporting(true);
    try {
      const blob = await submissionApi.exportResponsesBlob(reviewForm.id, format);
      downloadBlob(blob, `submission-responses.${format}`);
      toast.success(t('submission.toasts.exported'));
    } catch (err) {
      actionFailed(err);
    } finally {
      setExporting(false);
    }
  };

  if (sessionsQuery.isLoading) {
    return (
      <div className="submission-page submission-loading">
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  // A failed GET /sessions is not "no devices": surface it with a retry (RISIKO-3.4).
  if (sessionsQuery.isError && sessions.length === 0) {
    return (
      <div className="submission-page">
        <PageHeader title={t('submission.title')} subtitle={t('submission.subtitle')} />
        <QueryErrorNotice message={t('common.sessionsLoadError')} onRetry={() => void sessionsQuery.refetch()} />
      </div>
    );
  }

  return (
    <div className="submission-page">
      <PageHeader
        title={t('submission.title')}
        subtitle={t('submission.subtitle')}
        actions={
          <button type="button" className="btn-primary" onClick={openCreate} disabled={!canWrite}>
            <Plus size={16} />
            {t('submission.newForm')}
          </button>
        }
      />

      {reviewForm ? (
        <section className="sub-card">
          <div className="sub-card-header">
            <h2>{t('submission.review.title', { name: reviewForm.name })}</h2>
            <div className="sub-inline-actions">
              <button type="button" className="btn-secondary" onClick={() => setReviewForm(null)}>
                <ArrowLeft size={16} />
                {t('common.back')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleExport('csv')}
                disabled={exporting}
              >
                <Download size={16} />
                {t('submission.review.exportCsv')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleExport('xlsx')}
                disabled={exporting}
              >
                <Download size={16} />
                {t('submission.review.exportXlsx')}
              </button>
            </div>
          </div>

          {responsesQuery.isLoading ? (
            <p className="sub-hint">{t('common.loading')}</p>
          ) : responsesQuery.isError ? (
            <QueryErrorNotice onRetry={() => void responsesQuery.refetch()} />
          ) : responses.length === 0 ? (
            <p className="sub-hint">{t('submission.review.noResponses')}</p>
          ) : (
            <>
              <div className="sub-table-wrap">
                <table className="sub-table">
                  <thead>
                    <tr>
                      <th>{t('submission.review.phone')}</th>
                      <th>{t('submission.review.respondentName')}</th>
                      <th>{t('submission.review.completed')}</th>
                      {reviewForm.questions.map((question, index) => (
                        <th key={index}>{question.text}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {responses.map(response => (
                      <tr key={response.id}>
                        <td className="sub-mono">
                          {formatPhoneForDisplay(response.senderPhone) ?? response.senderPhone}
                        </td>
                        <td>{response.senderName || '—'}</td>
                        <td>{formatDateTime(response.completedAt)}</td>
                        {reviewForm.questions.map((_, index) => (
                          <td key={index}>{response.answers[index]?.answer ?? '—'}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="sub-pagination">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setReviewPage(page => Math.max(1, page - 1))}
                  disabled={reviewPage <= 1}
                >
                  {t('common.previous')}
                </button>
                <span>{t('submission.review.pageInfo', { page: reviewPage, pages: totalResponsePages })}</span>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setReviewPage(page => Math.min(totalResponsePages, page + 1))}
                  disabled={reviewPage >= totalResponsePages}
                >
                  {t('common.next')}
                </button>
              </div>
            </>
          )}
        </section>
      ) : (
        <section className="sub-card">
          <div className="sub-toolbar">
            <div className="sub-field">
              <label htmlFor="sub-session-filter">{t('submission.device')}</label>
              <select
                id="sub-session-filter"
                value={sessionFilter}
                onChange={event => setSessionFilter(event.target.value)}
              >
                <option value="">{t('submission.allDevices')}</option>
                {sessions.map(session => (
                  <option key={session.id} value={session.id}>
                    {session.name}
                  </option>
                ))}
              </select>
            </div>
            <span className="sub-count">{forms.length}</span>
          </div>

          {responseCountQueries.some(query => query.isError) && (
            <QueryErrorNotice
              onRetry={() => {
                for (const query of responseCountQueries) {
                  if (query.isError) void query.refetch();
                }
              }}
            />
          )}
          {formsQuery.isLoading ? (
            <p className="sub-hint">{t('common.loading')}</p>
          ) : formsQuery.isError ? (
            <div className="sub-alert error" role="alert">
              <AlertTriangle size={18} />
              <span>{formsQuery.error instanceof Error ? formsQuery.error.message : t('common.unknownError')}</span>
            </div>
          ) : forms.length === 0 ? (
            <>
              <p className="sub-hint">{t('submission.empty')}</p>
              <p className="sub-hint">{t('submission.emptyHint')}</p>
            </>
          ) : (
            <div className="sub-table-wrap">
              <table className="sub-table">
                <thead>
                  <tr>
                    <th>{t('submission.name')}</th>
                    <th>{t('submission.device')}</th>
                    <th>{t('submission.keyword')}</th>
                    <th>{t('submission.questions')}</th>
                    <th>{t('submission.responses')}</th>
                    <th>{t('submission.enabled')}</th>
                    <th>{t('submission.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {forms.map(form => (
                    <tr key={form.id}>
                      <td>{form.name}</td>
                      <td>{sessionNameById.get(form.sessionId) ?? form.sessionId}</td>
                      <td>
                        <span className="sub-mono">{form.keyword}</span>
                        <span className="sub-badge muted">
                          {form.matchLogic === 'contains' ? t('submission.contains') : t('submission.exact')}
                        </span>
                      </td>
                      <td>{t('submission.questionsCount', { count: form.questions.length })}</td>
                      <td>{responseCountByFormId.get(form.id) ?? '—'}</td>
                      <td>
                        <label className="sub-toggle">
                          <input
                            type="checkbox"
                            checked={form.enabled}
                            onChange={event => void handleToggleEnabled(form, event.target.checked)}
                            disabled={!canWrite || updateMutation.isPending}
                            aria-label={`${form.name} ${t('submission.enabled')}`}
                          />
                          <span>{form.enabled ? t('submission.enabled') : t('submission.disabled')}</span>
                        </label>
                      </td>
                      <td>
                        <div className="sub-inline-actions">
                          <button type="button" className="btn-secondary" onClick={() => openReview(form)}>
                            <Eye size={16} />
                            {t('submission.review.action')}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() => openStart(form)}
                            disabled={!canWrite}
                          >
                            <Play size={16} />
                            {t('submission.start.action')}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() => openEdit(form)}
                            disabled={!canWrite}
                          >
                            <Pencil size={16} />
                            {t('submission.edit')}
                          </button>
                          <button
                            type="button"
                            className="btn-danger"
                            onClick={() => setDeleteTarget(form)}
                            disabled={!canWrite}
                            aria-label={`${t('common.delete')} ${form.name}`}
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
      )}

      {editorOpen && (
        <Modal
          open
          onClose={() => setEditorOpen(false)}
          title={editingForm ? t('submission.editTitle') : t('submission.createTitle')}
          className="sfc-modal-lg"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditorOpen(false)}>
                {t('common.cancel')}
              </button>
              <button type="submit" form="sub-form" className="btn-primary" disabled={!canWrite || isSaving}>
                {isSaving ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />}
                {editingForm ? t('submission.saveChanges') : t('submission.create')}
              </button>
            </>
          }
        >
          <form id="sub-form" className="sub-form" onSubmit={handleSave}>
            {formError && (
              <div className="sub-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{formError}</span>
              </div>
            )}

            <div className="sub-grid two">
              <div className="sub-field">
                <label htmlFor="sub-name">{t('submission.name')}</label>
                <input
                  id="sub-name"
                  value={formState.name}
                  onChange={event => patchForm({ name: event.target.value })}
                  placeholder={t('submission.form.namePlaceholder')}
                  maxLength={100}
                  disabled={!canWrite}
                />
              </div>
              <div className="sub-field">
                <label htmlFor="sub-device">{t('submission.device')}</label>
                <select
                  id="sub-device"
                  value={formState.sessionId}
                  onChange={event => patchForm({ sessionId: event.target.value })}
                  disabled={!canWrite}
                >
                  <option value="">{t('submission.selectDevice')}</option>
                  {sessions.map(session => (
                    <option key={session.id} value={session.id}>
                      {session.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="sub-field">
                <label htmlFor="sub-keyword">{t('submission.keyword')}</label>
                <input
                  id="sub-keyword"
                  value={formState.keyword}
                  onChange={event => patchForm({ keyword: event.target.value })}
                  placeholder={t('submission.form.keywordPlaceholder')}
                  maxLength={100}
                  disabled={!canWrite}
                />
                <p className="sub-hint">{t('submission.form.keywordHint')}</p>
              </div>
              <div className="sub-field">
                <span className="sub-field-label">{t('submission.logic')}</span>
                <div className="sub-segmented" role="radiogroup" aria-label={t('submission.logic')}>
                  <label className={formState.matchLogic === 'exact' ? 'active' : ''}>
                    <input
                      type="radio"
                      name="sub-logic"
                      checked={formState.matchLogic === 'exact'}
                      onChange={() => patchForm({ matchLogic: 'exact' })}
                      disabled={!canWrite}
                    />
                    {t('submission.exact')}
                  </label>
                  <label className={formState.matchLogic === 'contains' ? 'active' : ''}>
                    <input
                      type="radio"
                      name="sub-logic"
                      checked={formState.matchLogic === 'contains'}
                      onChange={() => patchForm({ matchLogic: 'contains' })}
                      disabled={!canWrite}
                    />
                    {t('submission.contains')}
                  </label>
                </div>
              </div>
            </div>

            <div className="sub-field">
              <label htmlFor="sub-opening">{t('submission.form.opening')}</label>
              <textarea
                id="sub-opening"
                value={formState.opening}
                onChange={event => patchForm({ opening: event.target.value })}
                placeholder={t('submission.form.openingPlaceholder')}
                rows={3}
                disabled={!canWrite}
              />
              <p className="sub-hint">{t('submission.form.variablesHint')}</p>
            </div>

            <div className="sub-field">
              <span className="sub-field-label">{t('submission.form.questionsTitle')}</span>
              <div className="sub-questions">
                {formState.questions.map((question, index) => (
                  <div key={index} className="sub-question">
                    <div className="sub-question-head">
                      <span>{t('submission.form.question', { index: index + 1 })}</span>
                      <div className="sub-inline-actions">
                        <button
                          type="button"
                          className="btn-icon"
                          onClick={() => moveQuestion(index, -1)}
                          disabled={!canWrite || index === 0}
                          aria-label={`${t('submission.form.moveUp')} ${index + 1}`}
                        >
                          <ArrowUp size={16} />
                        </button>
                        <button
                          type="button"
                          className="btn-icon"
                          onClick={() => moveQuestion(index, 1)}
                          disabled={!canWrite || index === formState.questions.length - 1}
                          aria-label={`${t('submission.form.moveDown')} ${index + 1}`}
                        >
                          <ArrowDown size={16} />
                        </button>
                        <button
                          type="button"
                          className="btn-icon"
                          onClick={() => patchForm({ questions: formState.questions.filter((_, i) => i !== index) })}
                          disabled={!canWrite || formState.questions.length <= 1}
                          aria-label={`${t('submission.form.removeQuestion')} ${index + 1}`}
                        >
                          <X size={16} />
                        </button>
                      </div>
                    </div>
                    <div className="sub-grid question">
                      <input
                        value={question.text}
                        onChange={event => patchQuestion(index, { text: event.target.value })}
                        placeholder={t('submission.form.questionPlaceholder')}
                        maxLength={1000}
                        aria-label={t('submission.form.question', { index: index + 1 })}
                        disabled={!canWrite}
                      />
                      <select
                        value={question.type}
                        onChange={event => patchQuestion(index, { type: event.target.value as 'text' | 'choice' })}
                        aria-label={`${t('submission.form.questionType')} ${index + 1}`}
                        disabled={!canWrite}
                      >
                        <option value="text">{t('submission.form.typeText')}</option>
                        <option value="choice">{t('submission.form.typeChoice')}</option>
                      </select>
                    </div>
                    {question.type === 'choice' && (
                      <div className="sub-choices">
                        {question.choices.map((choice, choiceIndex) => (
                          <div key={choiceIndex} className="sub-choice-row">
                            <input
                              value={choice}
                              onChange={event =>
                                patchQuestion(index, {
                                  choices: question.choices.map((value, i) =>
                                    i === choiceIndex ? event.target.value : value,
                                  ),
                                })
                              }
                              placeholder={t('submission.form.choice', { index: choiceIndex + 1 })}
                              maxLength={100}
                              aria-label={`${t('submission.form.question', { index: index + 1 })} ${t('submission.form.choice', { index: choiceIndex + 1 })}`}
                              disabled={!canWrite}
                            />
                            <button
                              type="button"
                              className="btn-icon"
                              onClick={() =>
                                patchQuestion(index, {
                                  choices: question.choices.filter((_, i) => i !== choiceIndex),
                                })
                              }
                              disabled={!canWrite || question.choices.length <= 2}
                              aria-label={`${t('submission.form.removeChoice')} ${choiceIndex + 1}`}
                            >
                              <X size={16} />
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          className="btn-secondary sub-add"
                          onClick={() => patchQuestion(index, { choices: [...question.choices, ''] })}
                          disabled={!canWrite || question.choices.length >= MAX_SUBMISSION_CHOICES}
                        >
                          <Plus size={16} />
                          {t('submission.form.addChoice')}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="btn-secondary sub-add"
                onClick={() => patchForm({ questions: [...formState.questions, emptySubmissionQuestion()] })}
                disabled={!canWrite || formState.questions.length >= MAX_SUBMISSION_QUESTIONS}
              >
                <Plus size={16} />
                {t('submission.form.addQuestion')}
              </button>
            </div>

            <div className="sub-field">
              <label htmlFor="sub-closing">{t('submission.form.closing')}</label>
              <textarea
                id="sub-closing"
                value={formState.closing}
                onChange={event => patchForm({ closing: event.target.value })}
                placeholder={t('submission.form.closingPlaceholder')}
                rows={3}
                disabled={!canWrite}
              />
            </div>

            <div className="sub-grid two">
              <div className="sub-field">
                <label htmlFor="sub-cancel-message">{t('submission.form.cancelMessage')}</label>
                <textarea
                  id="sub-cancel-message"
                  value={formState.cancelMessage}
                  onChange={event => patchForm({ cancelMessage: event.target.value })}
                  placeholder={t('submission.form.cancelMessagePlaceholder')}
                  rows={2}
                  disabled={!canWrite}
                />
              </div>
              <div className="sub-field">
                <label htmlFor="sub-cancel-keyword">{t('submission.form.cancelKeyword')}</label>
                <input
                  id="sub-cancel-keyword"
                  value={formState.cancelKeyword}
                  onChange={event => patchForm({ cancelKeyword: event.target.value })}
                  maxLength={50}
                  disabled={!canWrite}
                />
                <p className="sub-hint">{t('submission.form.cancelKeywordHint')}</p>
              </div>
              <div className="sub-field">
                <label htmlFor="sub-admins">{t('submission.form.adminNumbers')}</label>
                <textarea
                  id="sub-admins"
                  value={formState.adminNumbersText}
                  onChange={event => patchForm({ adminNumbersText: event.target.value })}
                  placeholder={t('submission.form.adminNumbersPlaceholder')}
                  rows={3}
                  disabled={!canWrite}
                />
                <p className="sub-hint">{t('submission.form.adminNumbersHint')}</p>
              </div>
              <div className="sub-field">
                <label htmlFor="sub-webhook">{t('submission.form.webhookUrl')}</label>
                <input
                  id="sub-webhook"
                  type="url"
                  value={formState.webhookUrl}
                  onChange={event => patchForm({ webhookUrl: event.target.value })}
                  placeholder={t('submission.form.webhookUrlPlaceholder')}
                  disabled={!canWrite}
                />
                <p className="sub-hint">{t('submission.form.webhookUrlHint')}</p>
              </div>
              <div className="sub-field">
                <label htmlFor="sub-save-group">{t('submission.form.saveToGroup')}</label>
                <select
                  id="sub-save-group"
                  value={formState.saveToGroupId}
                  onChange={event => patchForm({ saveToGroupId: event.target.value })}
                  disabled={!canWrite}
                >
                  <option value="">{t('submission.form.saveToGroupNone')}</option>
                  {groups.map(group => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
                {groupsQuery.isError ? (
                  <QueryErrorNotice onRetry={() => void groupsQuery.refetch()} />
                ) : (
                  <p className="sub-hint">{t('submission.form.saveToGroupHint')}</p>
                )}
              </div>
              <div className="sub-field">
                <span className="sub-field-label">{t('submission.enabled')}</span>
                <label className="sub-toggle">
                  <input
                    type="checkbox"
                    checked={formState.enabled}
                    onChange={event => patchForm({ enabled: event.target.checked })}
                    disabled={!canWrite}
                    aria-label={t('submission.enabled')}
                  />
                  <span>{formState.enabled ? t('submission.enabled') : t('submission.disabled')}</span>
                </label>
                <p className="sub-hint">{t('submission.form.enabledHint')}</p>
              </div>
            </div>
          </form>
        </Modal>
      )}

      {startTarget && (
        <Modal
          open
          onClose={() => setStartTarget(null)}
          title={t('submission.start.title')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setStartTarget(null)}>
                {t('common.cancel')}
              </button>
              <button type="submit" form="sub-start-form" className="btn-primary" disabled={startMutation.isPending}>
                {startMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <Play size={18} />}
                {t('submission.start.submit')}
              </button>
            </>
          }
        >
          <form id="sub-start-form" className="sub-form" onSubmit={handleStart}>
            {startError && (
              <div className="sub-alert error" role="alert">
                <AlertTriangle size={18} />
                <span>{startError}</span>
              </div>
            )}
            <p className="sub-info">
              {startTarget.name} · {t('submission.questionsCount', { count: startTarget.questions.length })}
            </p>
            <div className="sub-field">
              <label htmlFor="sub-start-phone">{t('submission.start.phone')}</label>
              <input
                id="sub-start-phone"
                value={startPhone}
                onChange={event => setStartPhone(event.target.value)}
                placeholder={t('submission.start.phonePlaceholder')}
              />
            </div>
            <div className="sub-field">
              <label htmlFor="sub-start-name">{t('submission.start.name')}</label>
              <input
                id="sub-start-name"
                value={startName}
                onChange={event => setStartName(event.target.value)}
                placeholder={t('submission.start.namePlaceholder')}
                maxLength={100}
              />
            </div>
            <div className="sub-field">
              <label htmlFor="sub-start-country">{t('submission.start.country')}</label>
              <select
                id="sub-start-country"
                value={startCountryCode}
                onChange={event => setStartCountryCode(event.target.value)}
              >
                {PHONE_COUNTRIES.map(country => (
                  <option key={country.code} value={country.code}>
                    {country.label}
                  </option>
                ))}
              </select>
              <p className="sub-hint">{t('submission.start.hint')}</p>
            </div>
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <Modal
          open
          onClose={() => setDeleteTarget(null)}
          title={t('submission.deleteTitle')}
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
          <p>{t('submission.deleteConfirm', { name: deleteTarget.name })}</p>
        </Modal>
      )}
    </div>
  );
}
