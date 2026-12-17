import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  Download,
  FileSpreadsheet,
  FileText,
  Link2,
  Loader2,
  MousePointerClick,
  Paperclip,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send as SendIcon,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  messageApi,
  phonebookApi,
  sendApi,
  templateApi,
  type BatchStatusResponse,
  type MessageTemplate,
  type PhonebookImportResult,
  type RecurringPeriod,
  type RecurringSchedule,
  type RecurringSpec,
  type UnifiedSendPayload,
  type UnifiedSendResponse,
} from '../services/api';
import {
  queryKeys,
  useCancelBatchMutation,
  useCreatePhonebookGroupMutation,
  useDeleteRecurringScheduleMutation,
  useImportPhonebookContactsMutation,
  usePhonebookContactsQuery,
  usePhonebookGroupsQuery,
  usePollTemplatesQuery,
  useRecurringSchedulesQuery,
  useRescheduleBatchMutation,
  useRunRecurringScheduleMutation,
  useSessionsQuery,
  useSessionGroupsQuery,
  useUpdateRecurringScheduleMutation,
} from '../hooks/queries';
import {
  buildWaContactsTarget,
  deselectFilteredWaContacts,
  filterWaContacts,
  isSessionReady,
  selectAllFilteredWaContacts,
  selectableWaContacts,
  spreadsheetTemplateFilename,
  toggleWaContactSelection,
  useSessionWaContactsQuery,
  waContactDigits,
  waContactDisplayName,
} from '../hooks/wa-contacts';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import { friendlyErrorFrom, showFriendlyError, type FriendlyErrorInfo } from '../utils/friendlyError';
import { FriendlyErrorNotice } from '../components/FriendlyErrorNotice';
import { PageHeader } from '../components/PageHeader';
import { QueryErrorNotice } from '../components/QueryErrorNotice';
import { Modal } from '../components/Modal';
import { parsePipeTargets, PHONE_COUNTRIES, toDateTimeLocalValue } from '../utils/sendTargets';
import { buildSendFollowUp, validateSendFollowUp } from '../utils/sfcForms';
import { BATCH_POLL_INTERVAL_MS, nextBatchPollDecision, nextConsecutiveErrors } from '../utils/batchPoll';
import { formatPhoneForDisplay } from '../utils/formatPhone';
import { missingVariables, variablesFromContacts, variablesFromPipeInput } from '../utils/templateVariables';
import {
  ATTACHMENT_ACCEPT,
  attachmentMimetype,
  readFileAsBase64,
  validateAttachmentFile,
} from '../utils/attachmentUpload';
import './Send.css';
import { formatDateTimeID } from '../utils/formatDateId';

type TargetKind = 'input' | 'contact' | 'allContacts' | 'group' | 'waGroup' | 'waContacts' | 'import' | 'spreadsheet';
type FileKind = 'upload' | 'input' | 'pdf';
type ScheduleKind = 'schedule' | 'split';
type MessageKind = 'input' | 'template' | 'poll';
type RecurringMode = 'once' | 'recurring';

interface ScheduledRow {
  sessionId: string;
  sessionName: string;
  batchId: string;
  totalMessages: number;
  scheduledAt: string | null;
  scheduleWindowMinutes: number;
}

interface ActiveBatchRow {
  sessionId: string;
  sessionName: string;
  batchId: string;
  status: string;
  total: number;
  sent: number;
  failed: number;
  pending: number;
  attempts: number;
  failureReason: string | null;
}

type TemplateOption = MessageTemplate & { sessionName: string };

const TERMINAL_BATCH_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const NEW_GROUP_VALUE = '__new__';

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTimeID(date);
}

function isFutureDateTimeLocal(value: string): boolean {
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.getTime() > Date.now();
}

function isHttpUrl(value: string, httpsOnly = false): boolean {
  try {
    const url = new URL(value);
    return httpsOnly ? url.protocol === 'https:' : url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function Send() {
  const { t } = useTranslation();
  useDocumentTitle(t('send.title'));
  const { canWrite } = useRole();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();

  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const [deviceSearch, setDeviceSearch] = useState('');
  const deviceRef = useRef<HTMLDivElement>(null);

  const [targetKind, setTargetKind] = useState<TargetKind>('input');
  const [inputText, setInputText] = useState('');
  const [countryCode, setCountryCode] = useState('62');
  const [contactSearch, setContactSearch] = useState('');
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [groupId, setGroupId] = useState('');
  const [waSessionId, setWaSessionId] = useState('');
  const [waGroupId, setWaGroupId] = useState('');
  const [waContactSearch, setWaContactSearch] = useState('');
  const [selectedWaContactIds, setSelectedWaContactIds] = useState<string[]>([]);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importDragOver, setImportDragOver] = useState(false);
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const [importGroupId, setImportGroupId] = useState('');
  const [importNewGroupName, setImportNewGroupName] = useState('');
  const [importCountryCode, setImportCountryCode] = useState('62');
  const [importResult, setImportResult] = useState<PhonebookImportResult | null>(null);
  const [spreadsheetUrl, setSpreadsheetUrl] = useState('');

  const [delaySec, setDelaySec] = useState('10');
  const [delayToSec, setDelayToSec] = useState('');
  const [fileKind, setFileKind] = useState<FileKind>('upload');
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [attachmentDragOver, setAttachmentDragOver] = useState(false);
  const attachmentFileInputRef = useRef<HTMLInputElement>(null);
  const [fileUrl, setFileUrl] = useState('');
  const [pdfText, setPdfText] = useState('');
  const [pdfFilename, setPdfFilename] = useState('');
  const [limitation, setLimitation] = useState('');

  const [scheduleKind, setScheduleKind] = useState<ScheduleKind>('schedule');
  const [scheduleAt, setScheduleAt] = useState('');
  const [splitWindow, setSplitWindow] = useState('60');

  const [messageKind, setMessageKind] = useState<MessageKind>('input');
  const [messageText, setMessageText] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [pollTemplateId, setPollTemplateId] = useState('');
  // Optional quick-reply buttons on the input message (max 3). Empty list = plain text.
  const [buttons, setButtons] = useState<string[]>([]);
  const [buttonsFooter, setButtonsFooter] = useState('');

  const [recurringMode, setRecurringMode] = useState<RecurringMode>('once');
  const [recurringChoice, setRecurringChoice] = useState('');
  const [recName, setRecName] = useState('');
  const [recPeriod, setRecPeriod] = useState<RecurringPeriod>('daily');
  const [recDays, setRecDays] = useState<number[]>([1]);
  const [recDayOfMonth, setRecDayOfMonth] = useState('1');
  const [recTime, setRecTime] = useState('09:00');
  const [recFrom, setRecFrom] = useState('');
  const [recTo, setRecTo] = useState('');
  const [recTimezone, setRecTimezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Jakarta',
  );

  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpDelay, setFollowUpDelay] = useState('24');
  const [followUpMessage, setFollowUpMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<FriendlyErrorInfo | null>(null);
  const [result, setResult] = useState<UnifiedSendResponse | null>(null);
  const [batchStates, setBatchStates] = useState<Record<string, BatchStatusResponse>>({});
  const [batchPollError, setBatchPollError] = useState<string | null>(null);

  const [editingBatchKey, setEditingBatchKey] = useState<string | null>(null);
  const [editingScheduleAt, setEditingScheduleAt] = useState('');
  const [cancelTarget, setCancelTarget] = useState<ScheduledRow | null>(null);
  const [deleteRecurringTarget, setDeleteRecurringTarget] = useState<RecurringSchedule | null>(null);

  const sessionsQuery = useSessionsQuery();
  const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data]);
  const groupsQuery = usePhonebookGroupsQuery();
  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const contactResultsQuery = usePhonebookContactsQuery(
    { search: contactSearch.trim() || undefined, page: 1, limit: 100 },
    targetKind === 'contact',
  );
  const allContactsQuery = usePhonebookContactsQuery({ page: 1, limit: 1 });
  const waGroupsQuery = useSessionGroupsQuery(waSessionId, targetKind === 'waGroup');
  const waSession = sessions.find(session => session.id === waSessionId);
  // Contacts load only for the chosen session, and only while it is connected — a not-ready
  // session shows a clear empty state instead of a raw "session not started" error.
  const waContactsQuery = useSessionWaContactsQuery(
    waSessionId,
    targetKind === 'waContacts' && isSessionReady(waSession),
  );
  const waSelectableContacts = useMemo(() => selectableWaContacts(waContactsQuery.data ?? []), [waContactsQuery.data]);
  const waFilteredContacts = useMemo(
    () => filterWaContacts(waSelectableContacts, waContactSearch),
    [waSelectableContacts, waContactSearch],
  );
  const pollTemplatesQuery = usePollTemplatesQuery();
  const pollTemplates = useMemo(() => pollTemplatesQuery.data ?? [], [pollTemplatesQuery.data]);
  const recurringQuery = useRecurringSchedulesQuery();
  const recurringSchedules = useMemo(() => recurringQuery.data ?? [], [recurringQuery.data]);

  const createGroupMutation = useCreatePhonebookGroupMutation();
  const importMutation = useImportPhonebookContactsMutation();
  const rescheduleMutation = useRescheduleBatchMutation();
  const cancelBatchMutation = useCancelBatchMutation();
  const updateRecurringMutation = useUpdateRecurringScheduleMutation();
  const deleteRecurringMutation = useDeleteRecurringScheduleMutation();
  const runRecurringMutation = useRunRecurringScheduleMutation();

  const templateQueries = useQueries({
    queries: selectedSessionIds.map(sessionId => ({
      queryKey: queryKeys.templates(sessionId),
      queryFn: () => templateApi.list(sessionId),
      staleTime: 30_000,
    })),
  });

  const templates = useMemo<TemplateOption[]>(() => {
    const byId = new Map<string, TemplateOption>();
    templateQueries.forEach((query, index) => {
      const sessionId = selectedSessionIds[index];
      const sessionName = sessions.find(session => session.id === sessionId)?.name ?? '';
      for (const template of query.data ?? []) {
        if (!byId.has(template.id)) byId.set(template.id, { ...template, sessionName });
      }
    });
    return [...byId.values()];
  }, [selectedSessionIds, sessions, templateQueries]);

  const scheduledQueries = useQueries({
    queries: sessions.map(session => ({
      queryKey: queryKeys.scheduledBatches(session.id),
      queryFn: () => messageApi.listBatches(session.id, { status: 'scheduled', limit: 100 }),
      staleTime: 15_000,
      refetchInterval: 30_000,
    })),
  });

  const scheduledRows = useMemo<ScheduledRow[]>(() => {
    const rows: ScheduledRow[] = [];
    scheduledQueries.forEach((query, index) => {
      const session = sessions[index];
      if (!session) return;
      for (const batch of query.data ?? []) {
        rows.push({
          sessionId: session.id,
          sessionName: session.name,
          batchId: batch.batchId,
          totalMessages: batch.totalMessages,
          scheduledAt: batch.scheduledAt,
          scheduleWindowMinutes: batch.scheduleWindowMinutes,
        });
      }
    });
    return rows.sort((a, b) => (a.scheduledAt ?? '').localeCompare(b.scheduledAt ?? ''));
  }, [scheduledQueries, sessions]);

  // Durable-queue progress: active (pending/processing) batches are fetched from the
  // API on mount and polled, so progress survives a page refresh and an instance
  // restart — the batch resumes server-side and this panel keeps showing it.
  const activeBatchQueries = useQueries({
    queries: sessions.map(session => ({
      queryKey: queryKeys.activeBatches(session.id),
      queryFn: () => messageApi.listBatches(session.id, { limit: 50 }),
      staleTime: 2_000,
      refetchInterval: 3_000,
    })),
  });

  const activeBatchRows = useMemo<ActiveBatchRow[]>(() => {
    const rows: ActiveBatchRow[] = [];
    activeBatchQueries.forEach((query, index) => {
      const session = sessions[index];
      if (!session) return;
      for (const batch of query.data ?? []) {
        if (batch.status !== 'pending' && batch.status !== 'processing') continue;
        rows.push({
          sessionId: session.id,
          sessionName: session.name,
          batchId: batch.batchId,
          status: batch.status,
          total: batch.progress?.total ?? batch.totalMessages,
          sent: batch.progress?.sent ?? 0,
          failed: batch.progress?.failed ?? 0,
          pending: batch.remaining ?? batch.progress?.pending ?? 0,
          attempts: batch.progress?.attempts ?? 0,
          failureReason: batch.failureReason ?? null,
        });
      }
    });
    return rows;
  }, [activeBatchQueries, sessions]);

  const parsedInput = useMemo(() => parsePipeTargets(inputText), [inputText]);
  const sessionNameById = useMemo(() => new Map(sessions.map(session => [session.id, session.name])), [sessions]);
  const groupNameById = useMemo(() => new Map(groups.map(group => [group.id, group.name])), [groups]);
  const filteredSessions = useMemo(() => {
    const query = deviceSearch.trim().toLowerCase();
    if (!query) return sessions;
    return sessions.filter(session =>
      [session.name, session.id, session.phone ?? ''].some(value => value.toLowerCase().includes(query)),
    );
  }, [deviceSearch, sessions]);
  const selectedTemplate = templates.find(template => template.id === templateId);
  const selectedPoll = pollTemplates.find(poll => poll.id === pollTemplateId);
  const totalContacts = allContactsQuery.data?.total ?? 0;
  const contactResults = contactResultsQuery.data?.data ?? [];
  // Template variables the selected targets can fill (null = basis unknown, e.g. a
  // spreadsheet whose columns live server-side). Drives the variable chips and the
  // "will be sent literally" warning under the message box.
  const availableVariables = useMemo<string[] | null>(() => {
    if (targetKind === 'input') return variablesFromPipeInput(inputText);
    if (targetKind === 'contact') {
      const selected = contactResults.filter(contact => selectedContactIds.includes(contact.id));
      return selected.length > 0 ? variablesFromContacts(selected) : null;
    }
    if (targetKind === 'waContacts') return selectedWaContactIds.length > 0 ? ['name'] : null;
    return null;
  }, [targetKind, inputText, contactResults, selectedContactIds, selectedWaContactIds]);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const insertVariable = (key: string) => {
    const placeholder = `{{${key}}}`;
    const el = messageRef.current;
    if (!el) {
      setMessageText(prev => prev + placeholder);
      return;
    }
    const start = el.selectionStart ?? messageText.length;
    const end = el.selectionEnd ?? messageText.length;
    setMessageText(messageText.slice(0, start) + placeholder + messageText.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + placeholder.length, start + placeholder.length);
    });
  };
  const scheduledLoading = scheduledQueries.some(query => query.isLoading);
  const templatesError = templateQueries.some(query => query.isError);
  const scheduledError = scheduledQueries.some(query => query.isError);
  const refetchErrored = (queries: readonly { isError: boolean; refetch: () => unknown }[]) => {
    for (const query of queries) {
      if (query.isError) void query.refetch();
    }
  };

  const appliedParamsRef = useRef(false);
  useEffect(() => {
    if (appliedParamsRef.current) return;
    appliedParamsRef.current = true;
    const target = searchParams.get('target');
    if (target === 'group') {
      setTargetKind('group');
      setGroupId(searchParams.get('groupId') ?? '');
    } else if (target === 'waGroup') {
      const sessionId = searchParams.get('sessionId') ?? '';
      setTargetKind('waGroup');
      setWaSessionId(sessionId);
      setWaGroupId(searchParams.get('groupId') ?? '');
      if (sessionId) setSelectedSessionIds([sessionId]);
    } else if (target === 'waContacts') {
      const sessionId = searchParams.get('sessionId') ?? '';
      setTargetKind('waContacts');
      setWaSessionId(sessionId);
      if (sessionId) setSelectedSessionIds([sessionId]);
    }
  }, [searchParams]);

  useEffect(() => {
    if (!waSessionId && sessions.length > 0) {
      setWaSessionId(selectedSessionIds[0] ?? sessions[0].id);
    }
  }, [selectedSessionIds, sessions, waSessionId]);

  useEffect(() => {
    if (!deviceOpen) return undefined;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!deviceRef.current?.contains(event.target as Node)) setDeviceOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [deviceOpen]);

  useEffect(() => {
    if (!result?.batches?.length) return undefined;
    const trackable = result.batches.filter(batch => batch.status !== 'scheduled');
    if (trackable.length === 0) return undefined;
    let cancelled = false;
    let attempts = 0;
    let consecutiveErrors = 0;
    const startedAt = Date.now();
    const poll = async () => {
      let lastError: string | null = null;
      const entries = await Promise.all(
        trackable.map(async batch => {
          try {
            return [batch.batchId, await messageApi.getBatchStatus(batch.sessionId, batch.batchId)] as const;
          } catch (err) {
            lastError = err instanceof Error ? err.message : t('common.unknownError');
            return null;
          }
        }),
      );
      if (cancelled) return;
      attempts += 1;
      const found = entries.filter((entry): entry is readonly [string, BatchStatusResponse] => entry !== null);
      if (found.length > 0) {
        setBatchStates(previous => ({ ...previous, ...Object.fromEntries(found) }));
      }
      consecutiveErrors = nextConsecutiveErrors(consecutiveErrors, entries.length - found.length);
      // Bounded polling (RISIKO-1.6): terminal stops cleanly; a run of error rounds or the
      // attempt/duration cap stops with a visible message instead of polling forever.
      const decision = nextBatchPollDecision({
        attempts,
        consecutiveErrors,
        elapsedMs: Date.now() - startedAt,
        foundAll: found.length === trackable.length,
        allTerminal: found.every(([, status]) => TERMINAL_BATCH_STATUSES.has(status.status)),
      });
      if (decision === 'terminal') {
        clearInterval(timer);
      } else if (decision === 'error') {
        clearInterval(timer);
        setBatchPollError(t('send.batchStatusStopped', { message: lastError ?? t('common.unknownError') }));
      } else if (decision === 'timeout') {
        clearInterval(timer);
        setBatchPollError(t('send.batchStatusTimeout'));
      }
    };
    const timer = setInterval(() => void poll(), BATCH_POLL_INTERVAL_MS);
    void poll();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [result, t]);

  const toggleSession = (sessionId: string) => {
    setSelectedSessionIds(previous =>
      previous.includes(sessionId) ? previous.filter(id => id !== sessionId) : [...previous, sessionId],
    );
  };

  const toggleContact = (contactId: string) => {
    setSelectedContactIds(previous =>
      previous.includes(contactId) ? previous.filter(id => id !== contactId) : [...previous, contactId],
    );
  };

  // WA targets are bound to ONE session: switching the source session reloads its list and
  // clears every pick made under the previous session, so contacts never mix across devices.
  const handleWaSessionChange = (sessionId: string) => {
    setWaSessionId(sessionId);
    setWaGroupId('');
    setSelectedWaContactIds([]);
    setWaContactSearch('');
  };

  const toggleWaContact = (contactId: string) => {
    setSelectedWaContactIds(previous => toggleWaContactSelection(previous, contactId));
  };

  const handleDownloadSpreadsheetTemplate = async (format: 'xlsx' | 'csv') => {
    setDownloadingTemplate(true);
    try {
      const blob = await sendApi.spreadsheetTemplateBlob(format);
      downloadBlob(blob, spreadsheetTemplateFilename(format));
      toast.success(t('send.toasts.templateDownloaded'));
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const handleDownloadImportTemplate = async (format: 'xlsx' | 'csv') => {
    setDownloadingTemplate(true);
    try {
      const blob = await phonebookApi.importTemplateBlob(format);
      downloadBlob(blob, `phonebook-import-template.${format}`);
      toast.success(t('send.toasts.templateDownloaded'));
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const toggleRecurringDay = (day: number) => {
    setRecDays(previous => (previous.includes(day) ? previous.filter(value => value !== day) : [...previous, day]));
  };

  const applyRecurringChoice = (scheduleId: string) => {
    setRecurringChoice(scheduleId);
    if (!scheduleId) return;
    const found = recurringSchedules.find(schedule => schedule.id === scheduleId);
    if (!found) return;
    setRecName(found.name);
    setRecPeriod(found.period);
    setRecDays(found.daysOfWeek?.length ? found.daysOfWeek : [1]);
    setRecDayOfMonth(String(found.dayOfMonth ?? 1));
    setRecTime(found.timeOfDay);
    setRecFrom(found.fromDate ?? '');
    setRecTo(found.toDate ?? '');
    setRecTimezone(found.timezone);
  };

  const periodSummary = (schedule: RecurringSchedule): string => {
    if (schedule.period === 'weekly') {
      const days = (schedule.daysOfWeek ?? []).map(day => t(`send.weekdays.${day}`)).join(', ');
      return t('send.periodSummaryWeekly', { days, time: schedule.timeOfDay });
    }
    if (schedule.period === 'monthly') {
      return t('send.periodSummaryMonthly', { day: schedule.dayOfMonth ?? 1, time: schedule.timeOfDay });
    }
    if (schedule.period === 'annually') {
      return t('send.periodSummaryAnnually', { date: schedule.fromDate ?? '—', time: schedule.timeOfDay });
    }
    return t('send.periodSummaryDaily', { time: schedule.timeOfDay });
  };

  const validate = (): string | null => {
    if (selectedSessionIds.length === 0) return t('send.errors.noDevice');

    if (targetKind === 'input' && parsedInput.targets.length === 0) return t('send.errors.noTarget');
    if (targetKind === 'contact' && selectedContactIds.length === 0) return t('send.errors.noContact');
    if (targetKind === 'allContacts' && totalContacts === 0) return t('send.errors.noTarget');
    if (targetKind === 'group' && !groupId) return t('send.errors.noGroup');
    if (targetKind === 'waGroup' && (!waSessionId || !waGroupId)) return t('send.errors.noWaGroup');
    if (targetKind === 'waContacts' && (!waSessionId || selectedWaContactIds.length === 0)) {
      return t('send.errors.noWaContact');
    }
    if (targetKind === 'import') {
      if (!importFile) return t('send.errors.noImportFile');
      // Group is optional (Fonnte-style): empty = send straight to the numbers in
      // the file without saving contacts. Only a chosen new group needs its name.
      if (importGroupId === NEW_GROUP_VALUE && !importNewGroupName.trim()) {
        return t('send.errors.noImportGroup');
      }
    }
    if (targetKind === 'spreadsheet') {
      if (!spreadsheetUrl.trim()) return t('send.errors.noSpreadsheetUrl');
      if (!isHttpUrl(spreadsheetUrl.trim(), true)) return t('send.errors.invalidSpreadsheetUrl');
    }

    const delay = Number(delaySec);
    if (!Number.isFinite(delay) || delay < 10 || delay > 600) return t('send.errors.invalidDelay');
    if (delayToSec.trim()) {
      const delayTo = Number(delayToSec);
      if (!Number.isFinite(delayTo) || delayTo < delay || delayTo > 600) return t('send.errors.invalidDelayTo');
    }
    if (limitation.trim()) {
      const limit = Number(limitation);
      if (!Number.isInteger(limit) || limit < 1) return t('send.errors.invalidLimitation');
    }
    if (fileKind === 'input' && fileUrl.trim() && !isHttpUrl(fileUrl.trim())) {
      return t('send.errors.invalidFileUrl');
    }
    if (fileKind === 'upload' && attachmentFile) {
      const attachmentError = validateAttachmentFile(attachmentFile);
      if (attachmentError === 'tooLarge') return t('send.errors.attachmentTooLarge');
      if (attachmentError === 'empty') return t('send.errors.attachmentEmpty');
      if (attachmentError) return t('send.errors.attachmentUnsupported');
    }

    if (recurringMode === 'once') {
      if (scheduleKind === 'split') {
        if (!scheduleAt || !isFutureDateTimeLocal(scheduleAt)) return t('send.errors.invalidSchedule');
        const windowMinutes = Number(splitWindow);
        if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 10080) {
          return t('send.errors.invalidSplit');
        }
      } else if (scheduleAt && !isFutureDateTimeLocal(scheduleAt)) {
        return t('send.errors.invalidSchedule');
      }
    } else {
      if (!recName.trim()) return t('send.errors.recurringName');
      if (recPeriod === 'weekly' && recDays.length === 0) return t('send.errors.recurringDays');
      if (recPeriod === 'monthly') {
        const day = Number(recDayOfMonth);
        if (!Number.isInteger(day) || day < 1 || day > 31) return t('send.errors.recurringDate');
      }
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(recTime)) return t('send.errors.recurringTime');
      if (recPeriod === 'annually' && !recFrom) return t('send.errors.recurringFrom');
      if (recFrom && recTo && recFrom > recTo) return t('send.errors.recurringRange');
    }

    const hasFile =
      fileKind === 'pdf' || (fileKind === 'upload' && attachmentFile !== null) || fileUrl.trim().length > 0;
    if (messageKind === 'input' && buttons.length > 0) {
      if (buttons.some(label => !label.trim())) return t('send.errors.buttonsEmpty');
      if (hasFile) return t('send.errors.buttonsWithFile');
      if (!messageText.trim()) return t('send.errors.emptyMessage');
      if (messageText.trim().length > 1024) return t('send.errors.buttonsBodyTooLong');
    }
    if (messageKind === 'poll') {
      if (!pollTemplateId) return t('send.errors.noPoll');
      if (hasFile) return t('send.errors.pollWithFile');
    } else if (messageKind === 'template') {
      if (!templateId) return t('send.errors.noTemplate');
    } else if (
      !messageText.trim() &&
      !fileUrl.trim() &&
      !(fileKind === 'upload' && attachmentFile) &&
      !(fileKind === 'pdf' && pdfText.trim())
    ) {
      return t('send.errors.emptyMessage');
    }

    const followUpError = validateSendFollowUp({
      enabled: followUpEnabled,
      delayHours: followUpDelay,
      message: followUpMessage,
    });
    if (followUpError) return t(`send.errors.${followUpError}`);
    return null;
  };

  const pickAttachmentFile = (file: File | null) => {
    if (!file) return;
    const error = validateAttachmentFile(file);
    if (error) {
      setValidationError(
        t(
          error === 'tooLarge'
            ? 'send.errors.attachmentTooLarge'
            : error === 'empty'
              ? 'send.errors.attachmentEmpty'
              : 'send.errors.attachmentUnsupported',
        ),
      );
      return;
    }
    setValidationError(null);
    setAttachmentFile(file);
  };

  const fetchAllContactIds = async (): Promise<string[]> => {
    const ids: string[] = [];
    let offset = 0;
    const limit = 500;
    // Absolute ceiling + repeated-page break (the fetchAllPages pattern): a dishonest `total`
    // or a server ignoring offset must not walk forever (RISIKO-1.7).
    const MAX_CONTACT_IDS = 50_000;
    let previousFirstId: string | undefined;
    for (;;) {
      const page = await phonebookApi.listContacts({ limit, offset });
      if (page.data.length > 0 && offset > 0 && page.data[0].id === previousFirstId) break;
      previousFirstId = page.data[0]?.id;
      ids.push(...page.data.map(contact => contact.id));
      offset += page.data.length;
      if (ids.length >= page.total || page.data.length === 0 || ids.length >= MAX_CONTACT_IDS) break;
    }
    return ids.slice(0, MAX_CONTACT_IDS);
  };

  const buildPayload = async (): Promise<UnifiedSendPayload | null> => {
    let targetSource: UnifiedSendPayload['targetSource'];
    let targets: UnifiedSendPayload['targets'];
    let contactIds: string[] | undefined;
    let payloadGroupId: string | undefined;
    let waGroup: UnifiedSendPayload['waGroup'];
    let waContacts: UnifiedSendPayload['waContacts'];
    let payloadSpreadsheetUrl: string | undefined;

    if (targetKind === 'input') {
      targetSource = 'input';
      targets = parsedInput.targets;
    } else if (targetKind === 'contact') {
      targetSource = 'contacts';
      contactIds = selectedContactIds;
    } else if (targetKind === 'allContacts') {
      targetSource = 'contacts';
      contactIds = await fetchAllContactIds();
      if (contactIds.length === 0) {
        setValidationError(t('send.errors.noTarget'));
        return null;
      }
    } else if (targetKind === 'group') {
      targetSource = 'group';
      payloadGroupId = groupId;
    } else if (targetKind === 'waGroup') {
      targetSource = 'waGroup';
      waGroup = { sessionId: waSessionId, groupId: waGroupId };
    } else if (targetKind === 'waContacts') {
      targetSource = 'waContacts';
      waContacts = buildWaContactsTarget(waSessionId, selectedWaContactIds);
    } else if (targetKind === 'spreadsheet') {
      targetSource = 'spreadsheet';
      payloadSpreadsheetUrl = spreadsheetUrl.trim();
    } else if (!importGroupId) {
      // No group chosen: parse the file into targets and send straight to those
      // numbers — nothing is saved to the phonebook (Fonnte Excel behaviour).
      const parsed = await phonebookApi.parseContacts(importFile as File, { countryCode: importCountryCode });
      setImportResult({ created: parsed.targets.length, skipped: 0, errors: parsed.errors });
      if (parsed.targets.length === 0) {
        setValidationError(t('send.errors.importEmpty'));
        return null;
      }
      targetSource = 'input';
      targets = parsed.targets;
    } else {
      let finalGroupId = importGroupId;
      if (importGroupId === NEW_GROUP_VALUE) {
        const createdGroup = await createGroupMutation.mutateAsync(importNewGroupName.trim());
        finalGroupId = createdGroup.id;
        setImportGroupId(createdGroup.id);
      }
      const imported = await importMutation.mutateAsync({
        file: importFile as File,
        groupId: finalGroupId,
        countryCode: importCountryCode,
      });
      setImportResult(imported);
      toast.success(t('send.toasts.importDone'));
      // Contacts are stored in the group (one contact per number), but the send
      // itself is per file row (Fonnte): the same number on two rows with
      // different name/variables sends twice. Sending to the whole group would
      // collapse those rows and also blast pre-existing group members who are
      // not in this file, so resolve targets from the file rows instead.
      const parsed = await phonebookApi.parseContacts(importFile as File, { countryCode: importCountryCode });
      if (parsed.targets.length === 0) {
        setValidationError(t('send.errors.importEmpty'));
        return null;
      }
      targetSource = 'input';
      targets = parsed.targets;
    }

    const file: UnifiedSendPayload['file'] =
      messageKind === 'poll'
        ? undefined
        : fileKind === 'upload' && attachmentFile
          ? {
              source: 'upload',
              base64: await readFileAsBase64(attachmentFile),
              mimetype: attachmentMimetype(attachmentFile),
              filename: attachmentFile.name,
            }
          : fileKind === 'pdf'
            ? {
                source: 'pdf',
                ...(pdfText.trim() ? { pdfText } : {}),
                ...(pdfFilename.trim() ? { filename: pdfFilename.trim() } : {}),
              }
            : fileUrl.trim()
              ? { source: 'url', url: fileUrl.trim() }
              : undefined;

    const message: UnifiedSendPayload['message'] =
      messageKind === 'template'
        ? { source: 'template', templateId }
        : messageKind === 'poll'
          ? { source: 'poll', pollTemplateId }
          : {
              source: 'input',
              ...(messageText.trim() ? { text: messageText } : {}),
              ...(buttons.length > 0
                ? {
                    buttons: buttons.map(label => ({ text: label.trim() })),
                    ...(buttonsFooter.trim() ? { footer: buttonsFooter.trim() } : {}),
                  }
                : {}),
            };

    const schedule: UnifiedSendPayload['schedule'] =
      recurringMode === 'once' && scheduleAt
        ? {
            at: new Date(scheduleAt).toISOString(),
            ...(scheduleKind === 'split' ? { windowMinutes: Number(splitWindow) } : {}),
          }
        : undefined;

    const recurring: RecurringSpec | undefined =
      recurringMode === 'recurring'
        ? {
            name: recName.trim(),
            period: recPeriod,
            ...(recPeriod === 'weekly' ? { daysOfWeek: [...recDays].sort((a, b) => a - b) } : {}),
            ...(recPeriod === 'monthly' ? { dayOfMonth: Number(recDayOfMonth) } : {}),
            timeOfDay: recTime,
            timezone: recTimezone,
            ...(recFrom ? { fromDate: recFrom } : {}),
            ...(recTo ? { toDate: recTo } : {}),
          }
        : undefined;

    const followUp = buildSendFollowUp({
      enabled: followUpEnabled,
      delayHours: followUpDelay,
      message: followUpMessage,
    });

    return {
      sessionIds: selectedSessionIds,
      targetSource,
      ...(targets ? { targets } : {}),
      ...(contactIds ? { contactIds } : {}),
      ...(payloadGroupId ? { groupId: payloadGroupId } : {}),
      ...(waGroup ? { waGroup } : {}),
      ...(waContacts ? { waContacts } : {}),
      ...(payloadSpreadsheetUrl ? { spreadsheetUrl: payloadSpreadsheetUrl } : {}),
      ...(targetKind === 'input' || targetKind === 'spreadsheet' ? { countryCode } : {}),
      message,
      ...(file ? { file } : {}),
      ...(limitation.trim() ? { limitation: Number(limitation) } : {}),
      delayMs: Math.round(Number(delaySec) * 1000),
      ...(delayToSec.trim() ? { delayToMs: Math.round(Number(delayToSec) * 1000) } : {}),
      simulateTyping: true, // typing always on (anti-ban) — no off switch
      ...(schedule ? { schedule } : {}),
      ...(recurring ? { recurring } : {}),
      ...(followUp ? { followUp } : {}),
    };
  };

  const handleSend = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || sending) return;
    setValidationError(null);
    setSendError(null);
    const error = validate();
    if (error) {
      setValidationError(error);
      return;
    }
    setSending(true);
    try {
      const payload = await buildPayload();
      if (!payload) return;
      const response = await sendApi.send(payload);
      setResult(response);
      setBatchStates({});
      setBatchPollError(null);
      if (response.recurringScheduleId) {
        toast.success(t('send.toasts.recurringCreated'));
      } else if (response.batches?.some(batch => batch.status === 'scheduled')) {
        toast.success(t('send.toasts.scheduled'));
      } else {
        toast.success(t('send.toasts.sent'));
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.recurringSchedules });
      void queryClient.invalidateQueries({ queryKey: ['followUps'] });
      for (const sessionId of selectedSessionIds) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.scheduledBatches(sessionId) });
      }
    } catch (err) {
      setSendError(friendlyErrorFrom(err, t('common.unknownError')));
    } finally {
      setSending(false);
    }
  };

  const resetForm = () => {
    setSelectedSessionIds([]);
    setDeviceSearch('');
    setTargetKind('input');
    setInputText('');
    setCountryCode('62');
    setContactSearch('');
    setSelectedContactIds([]);
    setGroupId('');
    setWaGroupId('');
    setWaContactSearch('');
    setSelectedWaContactIds([]);
    setImportFile(null);
    setImportGroupId('');
    setImportNewGroupName('');
    setImportCountryCode('62');
    setImportResult(null);
    setSpreadsheetUrl('');
    setDelaySec('10');
    setDelayToSec('');
    setFileKind('upload');
    setAttachmentFile(null);
    if (attachmentFileInputRef.current) attachmentFileInputRef.current.value = '';
    setFileUrl('');
    setPdfText('');
    setPdfFilename('');
    setLimitation('');
    setScheduleKind('schedule');
    setScheduleAt('');
    setSplitWindow('60');
    setMessageKind('input');
    setMessageText('');
    setTemplateId('');
    setPollTemplateId('');
    setButtons([]);
    setButtonsFooter('');
    setRecurringMode('once');
    setRecurringChoice('');
    setRecName('');
    setRecPeriod('daily');
    setRecDays([1]);
    setRecDayOfMonth('1');
    setRecTime('09:00');
    setRecFrom('');
    setRecTo('');
    setRecTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Jakarta');
    setFollowUpEnabled(false);
    setFollowUpDelay('24');
    setFollowUpMessage('');
    setValidationError(null);
    setSendError(null);
    setResult(null);
    setBatchStates({});
  };

  const handleReschedule = async (row: ScheduledRow) => {
    if (!editingScheduleAt || !isFutureDateTimeLocal(editingScheduleAt)) {
      toast.error(t('send.errors.invalidSchedule'));
      return;
    }
    try {
      await rescheduleMutation.mutateAsync({
        sessionId: row.sessionId,
        batchId: row.batchId,
        scheduleAt: new Date(editingScheduleAt).toISOString(),
      });
      setEditingBatchKey(null);
      toast.success(t('send.toasts.rescheduled'));
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  const handleCancelBatch = async () => {
    if (!cancelTarget) return;
    try {
      await cancelBatchMutation.mutateAsync({ sessionId: cancelTarget.sessionId, batchId: cancelTarget.batchId });
      setCancelTarget(null);
      toast.success(t('send.toasts.cancelled'));
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  const handleToggleRecurring = async (schedule: RecurringSchedule, enabled: boolean) => {
    try {
      await updateRecurringMutation.mutateAsync({ id: schedule.id, data: { enabled } });
      toast.success(t('send.toasts.recurringUpdated'));
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  const handleRunRecurring = async (schedule: RecurringSchedule) => {
    try {
      await runRecurringMutation.mutateAsync(schedule.id);
      toast.success(t('send.toasts.runStarted'));
      for (const session of sessions) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.scheduledBatches(session.id) });
      }
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  const handleDeleteRecurring = async () => {
    if (!deleteRecurringTarget) return;
    try {
      await deleteRecurringMutation.mutateAsync(deleteRecurringTarget.id);
      setDeleteRecurringTarget(null);
      toast.success(t('send.toasts.recurringDeleted'));
    } catch (err) {
      showFriendlyError(toast, t('send.toasts.actionFailedTitle'), err, t('common.unknownError'));
    }
  };

  if (sessionsQuery.isLoading) {
    return (
      <div className="send-page send-loading">
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  // A failed GET /sessions is not "no devices": surface it with a retry instead of the
  // empty-device state (RISIKO-3.4).
  if (sessionsQuery.isError && sessions.length === 0) {
    return (
      <div className="send-page">
        <PageHeader title={t('send.title')} subtitle={t('send.subtitle')} />
        <QueryErrorNotice message={t('common.sessionsLoadError')} onRetry={() => void sessionsQuery.refetch()} />
      </div>
    );
  }

  const targetOptions: { value: TargetKind; label: string }[] = [
    { value: 'input', label: t('send.targets.input') },
    { value: 'contact', label: t('send.targets.contact') },
    { value: 'allContacts', label: t('send.targets.allContacts') },
    { value: 'group', label: t('send.targets.group') },
    { value: 'waGroup', label: t('send.targets.waGroup') },
    { value: 'waContacts', label: t('send.targets.waContacts') },
    { value: 'import', label: t('send.targets.import') },
    { value: 'spreadsheet', label: t('send.targets.spreadsheet') },
  ];

  return (
    <div className="send-page">
      <PageHeader title={t('send.title')} subtitle={t('send.subtitle')} />

      <form className="send-form" onSubmit={handleSend}>
        <section className="send-section">
          <span className="send-label">{t('send.device')}</span>
          <div className="send-multiselect" ref={deviceRef}>
            <button
              id="send-device-button"
              type="button"
              className="send-multiselect-button"
              onClick={() => setDeviceOpen(open => !open)}
              aria-expanded={deviceOpen}
              disabled={!canWrite}
            >
              <span>
                {selectedSessionIds.length > 0
                  ? t('send.devicesSelected', { count: selectedSessionIds.length })
                  : t('send.devicePlaceholder')}
              </span>
              <ChevronDown size={16} />
            </button>
            {deviceOpen && (
              <div className="send-multiselect-panel">
                <div className="send-search">
                  <Search size={16} />
                  <input
                    value={deviceSearch}
                    onChange={event => setDeviceSearch(event.target.value)}
                    placeholder={t('send.deviceSearch')}
                    aria-label={t('send.deviceSearch')}
                  />
                </div>
                <div className="send-multiselect-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setSelectedSessionIds(sessions.map(session => session.id))}
                  >
                    {t('send.selectAll')}
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => setSelectedSessionIds([])}>
                    {t('send.selectNone')}
                  </button>
                </div>
                <div className="send-option-list">
                  {sessions.length === 0 ? (
                    <p className="send-hint">{t('send.noDevices')}</p>
                  ) : (
                    filteredSessions.map(session => (
                      <label key={session.id} className="send-check-row">
                        <input
                          type="checkbox"
                          checked={selectedSessionIds.includes(session.id)}
                          onChange={() => toggleSession(session.id)}
                        />
                        <span className="send-check-main">
                          <span>{session.name}</span>
                          <small>{formatPhoneForDisplay(session.phone ?? '') ?? session.phone ?? session.id}</small>
                        </span>
                        <span className={`send-badge ${session.status === 'ready' ? 'ready' : 'muted'}`}>
                          {t(`sessionStatus.${session.status}`, { defaultValue: session.status })}
                        </span>
                      </label>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        <section className="send-section">
          <div className="send-field">
            <label className="send-label" htmlFor="send-target-source">
              {t('send.selectTarget')}
            </label>
            <select
              id="send-target-source"
              className="send-select"
              value={targetKind}
              onChange={event => setTargetKind(event.target.value as TargetKind)}
              disabled={!canWrite}
            >
              {targetOptions.map(option => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          {targetKind === 'input' && (
            <div className="send-panel">
              <div className="send-grid two">
                <div className="send-field">
                  <label htmlFor="send-input-country">{t('send.country')}</label>
                  <select
                    id="send-input-country"
                    value={countryCode}
                    onChange={event => setCountryCode(event.target.value)}
                    disabled={!canWrite}
                  >
                    {PHONE_COUNTRIES.map(country => (
                      <option key={country.code} value={country.code}>
                        {country.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="send-field send-counts" aria-live="polite">
                  <span>{t('send.parsedCount', { count: parsedInput.targets.length })}</span>
                  {parsedInput.invalid > 0 && (
                    <span className="send-warning">{t('send.invalidLines', { count: parsedInput.invalid })}</span>
                  )}
                </div>
              </div>
              <textarea
                value={inputText}
                onChange={event => setInputText(event.target.value)}
                placeholder={t('send.inputPlaceholder')}
                aria-label={t('send.targets.input')}
                rows={6}
                disabled={!canWrite}
              />
              <p className="send-hint">{t('send.inputHint')}</p>
            </div>
          )}

          {targetKind === 'contact' && (
            <div className="send-panel">
              <div className="send-search">
                <Search size={16} />
                <input
                  value={contactSearch}
                  onChange={event => setContactSearch(event.target.value)}
                  placeholder={t('send.contactSearch')}
                  aria-label={t('send.contactSearch')}
                  disabled={!canWrite}
                />
              </div>
              <p className="send-hint">{t('send.contactsSelected', { count: selectedContactIds.length })}</p>
              <div className="send-option-list bordered">
                {contactResultsQuery.isLoading ? (
                  <p className="send-hint">{t('send.loadingContacts')}</p>
                ) : contactResultsQuery.isError ? (
                  <QueryErrorNotice onRetry={() => void contactResultsQuery.refetch()} />
                ) : contactResults.length === 0 ? (
                  <p className="send-hint">{t('send.noContacts')}</p>
                ) : (
                  contactResults.map(contact => (
                    <label key={contact.id} className="send-check-row">
                      <input
                        type="checkbox"
                        checked={selectedContactIds.includes(contact.id)}
                        onChange={() => toggleContact(contact.id)}
                        disabled={!canWrite}
                      />
                      <span className="send-check-main">
                        <span>{contact.name || formatPhoneForDisplay(contact.phone) || contact.phone}</span>
                        <small>
                          {formatPhoneForDisplay(contact.phone) ?? contact.phone}
                          {contact.groupId && groupNameById.get(contact.groupId)
                            ? ` · ${groupNameById.get(contact.groupId)}`
                            : ''}
                        </small>
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          )}

          {targetKind === 'allContacts' && (
            <div className="send-panel">
              {allContactsQuery.isError ? (
                <QueryErrorNotice onRetry={() => void allContactsQuery.refetch()} />
              ) : (
                <p className="send-info">{t('send.allContactsInfo', { count: totalContacts })}</p>
              )}
            </div>
          )}

          {targetKind === 'group' && (
            <div className="send-panel">
              <div className="send-field">
                <label htmlFor="send-group">{t('send.targets.group')}</label>
                <select
                  id="send-group"
                  value={groupId}
                  onChange={event => setGroupId(event.target.value)}
                  disabled={!canWrite}
                >
                  <option value="">{t('send.selectGroup')}</option>
                  {groups.map(group => (
                    <option key={group.id} value={group.id}>
                      {t('send.groupOption', { name: group.name, count: group.contactCount })}
                    </option>
                  ))}
                </select>
                {groupsQuery.isError ? (
                  <QueryErrorNotice onRetry={() => void groupsQuery.refetch()} />
                ) : (
                  groups.length === 0 && <p className="send-hint">{t('send.noGroups')}</p>
                )}
              </div>
            </div>
          )}

          {targetKind === 'waGroup' && (
            <div className="send-panel send-grid two">
              <div className="send-field">
                <label htmlFor="send-wa-session">{t('send.session')}</label>
                <select
                  id="send-wa-session"
                  value={waSessionId}
                  onChange={event => handleWaSessionChange(event.target.value)}
                  disabled={!canWrite}
                >
                  <option value="">{t('send.selectSession')}</option>
                  {sessions.map(session => (
                    <option key={session.id} value={session.id}>
                      {session.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="send-field">
                <label htmlFor="send-wa-group">{t('send.targets.waGroup')}</label>
                <select
                  id="send-wa-group"
                  value={waGroupId}
                  onChange={event => setWaGroupId(event.target.value)}
                  disabled={!canWrite || !waSessionId}
                >
                  <option value="">{t('send.selectWaGroup')}</option>
                  {(waGroupsQuery.data ?? []).map(group => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
                {waGroupsQuery.isLoading ? (
                  <p className="send-hint">{t('send.loadingGroups')}</p>
                ) : waGroupsQuery.isError ? (
                  <QueryErrorNotice onRetry={() => void waGroupsQuery.refetch()} />
                ) : waSessionId && (waGroupsQuery.data ?? []).length === 0 ? (
                  <p className="send-hint">{t('send.noWaGroups')}</p>
                ) : null}
              </div>
            </div>
          )}

          {targetKind === 'waContacts' && (
            <div className="send-panel">
              <div className="send-field">
                <label htmlFor="send-wa-contacts-session">{t('send.session')}</label>
                <select
                  id="send-wa-contacts-session"
                  value={waSessionId}
                  onChange={event => handleWaSessionChange(event.target.value)}
                  disabled={!canWrite}
                >
                  <option value="">{t('send.selectSession')}</option>
                  {sessions.map(session => (
                    <option key={session.id} value={session.id}>
                      {session.name}
                    </option>
                  ))}
                </select>
              </div>
              {waSession && <p className="send-info">{t('send.waContactsTitle', { session: waSession.name })}</p>}
              {!waSessionId ? (
                <p className="send-hint">{t('send.selectSession')}</p>
              ) : !isSessionReady(waSession) ? (
                <p className="send-hint">{t('send.waContactsNotReady')}</p>
              ) : (
                <>
                  <div className="send-search">
                    <Search size={16} />
                    <input
                      value={waContactSearch}
                      onChange={event => setWaContactSearch(event.target.value)}
                      placeholder={t('send.waContactSearch')}
                      aria-label={t('send.waContactSearch')}
                      disabled={!canWrite}
                    />
                  </div>
                  <div className="send-multiselect-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() =>
                        setSelectedWaContactIds(previous => selectAllFilteredWaContacts(previous, waFilteredContacts))
                      }
                      disabled={!canWrite || waFilteredContacts.length === 0}
                    >
                      {t('send.selectAll')}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() =>
                        setSelectedWaContactIds(previous => deselectFilteredWaContacts(previous, waFilteredContacts))
                      }
                      disabled={!canWrite || selectedWaContactIds.length === 0}
                    >
                      {t('send.selectNone')}
                    </button>
                  </div>
                  <p className="send-hint">{t('send.contactsSelected', { count: selectedWaContactIds.length })}</p>
                  <div className="send-option-list bordered">
                    {waContactsQuery.isLoading ? (
                      <p className="send-hint">{t('send.loadingWaContacts')}</p>
                    ) : waContactsQuery.isError ? (
                      <p className="send-hint">{t('send.waContactsLoadError')}</p>
                    ) : waFilteredContacts.length === 0 ? (
                      <p className="send-hint">{t('send.noWaContacts')}</p>
                    ) : (
                      waFilteredContacts.map(contact => (
                        <label key={contact.id} className="send-check-row">
                          <input
                            type="checkbox"
                            checked={selectedWaContactIds.includes(contact.id)}
                            onChange={() => toggleWaContact(contact.id)}
                            disabled={!canWrite}
                          />
                          <span className="send-check-main">
                            <span>{waContactDisplayName(contact)}</span>
                            <small>{waContactDigits(contact)}</small>
                          </span>
                        </label>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {targetKind === 'import' && (
            <div className="send-panel">
              <p className="send-info">
                <strong>{t('send.spreadsheetImport')}</strong> — {t('send.importFormat')}
              </p>
              <div className="send-template-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handleDownloadImportTemplate('xlsx')}
                  disabled={downloadingTemplate}
                >
                  {downloadingTemplate ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
                  {t('send.downloadTemplateXlsx')}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handleDownloadImportTemplate('csv')}
                  disabled={downloadingTemplate}
                >
                  <Download size={16} />
                  {t('send.downloadTemplateCsv')}
                </button>
              </div>
              <div className="send-grid two">
                <div className="send-field">
                  <span className="send-field-label" id="send-import-file-label">
                    {t('send.importFile')}
                  </span>
                  <input
                    ref={importFileInputRef}
                    id="send-import-file"
                    className="send-file-input-hidden"
                    type="file"
                    accept=".xlsx,.csv,.txt"
                    aria-labelledby="send-import-file-label"
                    onChange={event => setImportFile(event.target.files?.[0] ?? null)}
                    disabled={!canWrite}
                  />
                  {importFile ? (
                    <div className="send-file-chosen">
                      <span className="send-file-chosen-icon">
                        <FileSpreadsheet size={20} />
                      </span>
                      <span className="send-file-chosen-main">
                        <span className="send-file-chosen-name">{importFile.name}</span>
                        <small>{formatFileSize(importFile.size)}</small>
                      </span>
                      <button
                        type="button"
                        className="btn-secondary send-file-action"
                        onClick={() => importFileInputRef.current?.click()}
                        disabled={!canWrite}
                      >
                        {t('send.changeFile')}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary send-file-action send-file-remove"
                        aria-label={t('send.removeFile')}
                        title={t('send.removeFile')}
                        onClick={() => {
                          setImportFile(null);
                          if (importFileInputRef.current) importFileInputRef.current.value = '';
                        }}
                        disabled={!canWrite}
                      >
                        <X size={16} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`send-dropzone${importDragOver ? ' drag-over' : ''}`}
                      onClick={() => importFileInputRef.current?.click()}
                      onDragOver={event => {
                        event.preventDefault();
                        if (canWrite) setImportDragOver(true);
                      }}
                      onDragLeave={() => setImportDragOver(false)}
                      onDrop={event => {
                        event.preventDefault();
                        setImportDragOver(false);
                        if (!canWrite) return;
                        const dropped = event.dataTransfer.files?.[0];
                        if (dropped) setImportFile(dropped);
                      }}
                      disabled={!canWrite}
                    >
                      <span className="send-dropzone-icon">
                        <Upload size={22} />
                      </span>
                      <span className="send-dropzone-title">{t('send.dropFile')}</span>
                      <span className="send-dropzone-hint">{t('send.dropFileHint')}</span>
                    </button>
                  )}
                </div>
                <div className="send-field">
                  <label htmlFor="send-import-country">{t('send.country')}</label>
                  <select
                    id="send-import-country"
                    value={importCountryCode}
                    onChange={event => setImportCountryCode(event.target.value)}
                    disabled={!canWrite}
                  >
                    {PHONE_COUNTRIES.map(country => (
                      <option key={country.code} value={country.code}>
                        {country.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="send-field">
                  <label htmlFor="send-import-group">{t('send.importGroup')}</label>
                  <select
                    id="send-import-group"
                    value={importGroupId}
                    onChange={event => setImportGroupId(event.target.value)}
                    disabled={!canWrite}
                  >
                    <option value="">{t('send.noGroupDirect')}</option>
                    {groups.map(group => (
                      <option key={group.id} value={group.id}>
                        {t('send.groupOption', { name: group.name, count: group.contactCount })}
                      </option>
                    ))}
                    <option value={NEW_GROUP_VALUE}>{t('send.createNewGroup')}</option>
                  </select>
                  {groupsQuery.isError && <QueryErrorNotice onRetry={() => void groupsQuery.refetch()} />}
                </div>
                {importGroupId === NEW_GROUP_VALUE && (
                  <div className="send-field">
                    <label htmlFor="send-import-new-group">{t('send.newGroupName')}</label>
                    <input
                      id="send-import-new-group"
                      value={importNewGroupName}
                      onChange={event => setImportNewGroupName(event.target.value)}
                      placeholder={t('send.newGroupPlaceholder')}
                      disabled={!canWrite}
                    />
                  </div>
                )}
              </div>
              {importResult && (
                <div className="send-import-result" aria-live="polite">
                  <p>{t('send.importResult', { created: importResult.created, skipped: importResult.skipped })}</p>
                  {importResult.errors.length > 0 && (
                    <>
                      <p>{t('send.importErrors')}</p>
                      <ul>
                        {importResult.errors.slice(0, 10).map((error, index) => (
                          <li key={`${error.phone}-${index}`}>
                            {formatPhoneForDisplay(error.phone) ?? error.phone}: {error.reason}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {targetKind === 'spreadsheet' && (
            <div className="send-panel">
              <div className="send-template-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handleDownloadSpreadsheetTemplate('xlsx')}
                  disabled={downloadingTemplate}
                >
                  {downloadingTemplate ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
                  {t('send.downloadTemplateXlsx')}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handleDownloadSpreadsheetTemplate('csv')}
                  disabled={downloadingTemplate}
                >
                  <Download size={16} />
                  {t('send.downloadTemplateCsv')}
                </button>
              </div>
              <p className="send-hint">{t('send.spreadsheetHelp')}</p>
              <div className="send-field">
                <label htmlFor="send-spreadsheet-url">{t('send.spreadsheetUrl')}</label>
                <input
                  id="send-spreadsheet-url"
                  type="url"
                  value={spreadsheetUrl}
                  onChange={event => setSpreadsheetUrl(event.target.value)}
                  placeholder="https://docs.google.com/spreadsheets/d/..."
                  disabled={!canWrite}
                />
                <p className="send-hint">{t('send.spreadsheetHint')}</p>
              </div>
            </div>
          )}
        </section>

        <section className="send-section send-grid two">
          <div className="send-field">
            <label className="send-label" htmlFor="send-delay">
              {t('send.delay')}
            </label>
            <input
              id="send-delay"
              type="number"
              min={10}
              max={600}
              step={1}
              value={delaySec}
              onChange={event => setDelaySec(event.target.value)}
              disabled={!canWrite}
            />
            <p className="send-hint">{t('send.seconds')} (min. 10)</p>
          </div>
          <div className="send-field">
            <label className="send-label" htmlFor="send-delay-to">
              {t('send.delayTo')}
            </label>
            <input
              id="send-delay-to"
              type="number"
              min={10}
              max={600}
              step={1}
              value={delayToSec}
              onChange={event => setDelayToSec(event.target.value)}
              disabled={!canWrite}
            />
            <p className="send-hint">{t('send.delayHint')}</p>
          </div>
        </section>

        <section className="send-section">
          <div className="send-section-head">
            <span className="send-label">
              <Paperclip size={16} /> {t('send.fileSource')}
            </span>
            <p className="send-hint">{t('send.fileSourceHint')}</p>
          </div>
          <div className="send-source-cards" role="radiogroup" aria-label={t('send.fileSource')}>
            <label className={`send-source-card${fileKind === 'upload' ? ' active' : ''}`}>
              <input
                type="radio"
                name="send-file-source"
                checked={fileKind === 'upload'}
                onChange={() => setFileKind('upload')}
                disabled={!canWrite}
              />
              <span className="send-source-card-icon">
                <Upload size={20} />
              </span>
              <span className="send-source-card-main">
                <span className="send-source-card-title">{t('send.fileUpload')}</span>
                <small>{t('send.fileUploadHint')}</small>
              </span>
              {fileKind === 'upload' && <Check size={18} className="send-source-card-check" />}
            </label>
            <label className={`send-source-card${fileKind === 'input' ? ' active' : ''}`}>
              <input
                type="radio"
                name="send-file-source"
                checked={fileKind === 'input'}
                onChange={() => setFileKind('input')}
                disabled={!canWrite}
              />
              <span className="send-source-card-icon">
                <Link2 size={20} />
              </span>
              <span className="send-source-card-main">
                <span className="send-source-card-title">{t('send.fileInput')}</span>
                <small>{t('send.fileInputHint')}</small>
              </span>
              {fileKind === 'input' && <Check size={18} className="send-source-card-check" />}
            </label>
            <label className={`send-source-card${fileKind === 'pdf' ? ' active' : ''}`}>
              <input
                type="radio"
                name="send-file-source"
                checked={fileKind === 'pdf'}
                onChange={() => setFileKind('pdf')}
                disabled={!canWrite}
              />
              <span className="send-source-card-icon">
                <FileText size={20} />
              </span>
              <span className="send-source-card-main">
                <span className="send-source-card-title">{t('send.filePdf')}</span>
                <small>{t('send.filePdfHint')}</small>
              </span>
              {fileKind === 'pdf' && <Check size={18} className="send-source-card-check" />}
            </label>
          </div>
          {fileKind === 'upload' ? (
            <div className="send-field send-attachment-field">
              <span className="send-field-label" id="send-attachment-file-label">
                {t('send.fileUpload')}
              </span>
              <input
                ref={attachmentFileInputRef}
                id="send-attachment-file"
                className="send-file-input-hidden"
                type="file"
                accept={ATTACHMENT_ACCEPT}
                aria-labelledby="send-attachment-file-label"
                onChange={event => pickAttachmentFile(event.target.files?.[0] ?? null)}
                disabled={!canWrite}
              />
              {attachmentFile ? (
                <div className="send-file-chosen">
                  <span className="send-file-chosen-icon">
                    <Paperclip size={20} />
                  </span>
                  <span className="send-file-chosen-main">
                    <span className="send-file-chosen-name">{attachmentFile.name}</span>
                    <small>{formatFileSize(attachmentFile.size)}</small>
                  </span>
                  <button
                    type="button"
                    className="btn-secondary send-file-action"
                    onClick={() => attachmentFileInputRef.current?.click()}
                    disabled={!canWrite}
                  >
                    {t('send.changeFile')}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary send-file-action send-file-remove"
                    aria-label={t('send.removeFile')}
                    title={t('send.removeFile')}
                    onClick={() => {
                      setAttachmentFile(null);
                      if (attachmentFileInputRef.current) attachmentFileInputRef.current.value = '';
                    }}
                    disabled={!canWrite}
                  >
                    <X size={16} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className={`send-dropzone${attachmentDragOver ? ' drag-over' : ''}`}
                  onClick={() => attachmentFileInputRef.current?.click()}
                  onDragOver={event => {
                    event.preventDefault();
                    if (canWrite) setAttachmentDragOver(true);
                  }}
                  onDragLeave={() => setAttachmentDragOver(false)}
                  onDrop={event => {
                    event.preventDefault();
                    setAttachmentDragOver(false);
                    if (!canWrite) return;
                    pickAttachmentFile(event.dataTransfer.files?.[0] ?? null);
                  }}
                  disabled={!canWrite}
                >
                  <span className="send-dropzone-icon">
                    <Upload size={22} />
                  </span>
                  <span className="send-dropzone-title">{t('send.dropAttachment')}</span>
                  <span className="send-dropzone-hint">{t('send.dropAttachmentHint')}</span>
                </button>
              )}
            </div>
          ) : fileKind === 'input' ? (
            <div className="send-field send-attachment-field">
              <label htmlFor="send-file-url">{t('send.fileUrl')}</label>
              <div className="send-url-input">
                <Link2 size={18} />
                <input
                  id="send-file-url"
                  type="url"
                  value={fileUrl}
                  onChange={event => setFileUrl(event.target.value)}
                  placeholder={t('send.fileUrlPlaceholder')}
                  disabled={!canWrite}
                />
                {fileUrl.trim() && (
                  <button
                    type="button"
                    className="send-url-clear"
                    aria-label={t('send.removeFile')}
                    title={t('send.removeFile')}
                    onClick={() => setFileUrl('')}
                    disabled={!canWrite}
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
              <p className="send-hint">{t('send.fileUrlHint')}</p>
            </div>
          ) : (
            <div className="send-grid two">
              <div className="send-field">
                <label htmlFor="send-pdf-text">{t('send.pdfText')}</label>
                <textarea
                  id="send-pdf-text"
                  value={pdfText}
                  onChange={event => setPdfText(event.target.value)}
                  placeholder={t('send.pdfTextPlaceholder')}
                  rows={5}
                  disabled={!canWrite}
                />
              </div>
              <div className="send-field">
                <label htmlFor="send-pdf-filename">{t('send.pdfFilename')}</label>
                <input
                  id="send-pdf-filename"
                  value={pdfFilename}
                  onChange={event => setPdfFilename(event.target.value)}
                  placeholder={t('send.pdfFilenamePlaceholder')}
                  disabled={!canWrite}
                />
              </div>
            </div>
          )}
          <div className="send-field send-limitation">
            <label className="send-label" htmlFor="send-limitation">
              {t('send.limitation')}
            </label>
            <input
              id="send-limitation"
              type="number"
              min={1}
              step={1}
              value={limitation}
              onChange={event => setLimitation(event.target.value)}
              placeholder={t('send.limitationPlaceholder')}
              disabled={!canWrite}
            />
            <p className="send-hint">{t('send.limitationHint')}</p>
          </div>
        </section>

        <section className="send-section">
          <span className="send-label">{t('send.typeSchedule')}</span>
          <div className="send-segmented" role="radiogroup" aria-label={t('send.typeSchedule')}>
            <label className={scheduleKind === 'schedule' ? 'active' : ''}>
              <input
                type="radio"
                name="send-schedule-kind"
                checked={scheduleKind === 'schedule'}
                onChange={() => setScheduleKind('schedule')}
                disabled={!canWrite}
              />
              {t('send.schedule')}
            </label>
            <label className={scheduleKind === 'split' ? 'active' : ''}>
              <input
                type="radio"
                name="send-schedule-kind"
                checked={scheduleKind === 'split'}
                onChange={() => setScheduleKind('split')}
                disabled={!canWrite}
              />
              {t('send.split')}
            </label>
          </div>
          <div className="send-grid two">
            <div className="send-field">
              <label htmlFor="send-schedule-at">{t('send.scheduleAt')}</label>
              <input
                id="send-schedule-at"
                type="datetime-local"
                value={scheduleAt}
                onChange={event => setScheduleAt(event.target.value)}
                disabled={!canWrite || recurringMode === 'recurring'}
              />
              <p className="send-hint">{t('send.scheduleHint')}</p>
            </div>
            {scheduleKind === 'split' && (
              <div className="send-field">
                <label htmlFor="send-split-window">{t('send.splitWindow')}</label>
                <input
                  id="send-split-window"
                  type="number"
                  min={1}
                  max={10080}
                  step={1}
                  value={splitWindow}
                  onChange={event => setSplitWindow(event.target.value)}
                  disabled={!canWrite || recurringMode === 'recurring'}
                />
                <p className="send-hint">{t('send.splitWindowHint')}</p>
              </div>
            )}
          </div>
        </section>

        <section className="send-section">
          <span className="send-label">{t('send.messageSource')}</span>
          <div className="send-segmented" role="radiogroup" aria-label={t('send.messageSource')}>
            <label className={messageKind === 'input' ? 'active' : ''}>
              <input
                type="radio"
                name="send-message-source"
                checked={messageKind === 'input'}
                onChange={() => setMessageKind('input')}
                disabled={!canWrite}
              />
              {t('send.messageInput')}
            </label>
            <label className={messageKind === 'template' ? 'active' : ''}>
              <input
                type="radio"
                name="send-message-source"
                checked={messageKind === 'template'}
                onChange={() => setMessageKind('template')}
                disabled={!canWrite}
              />
              {t('send.messageTemplate')}
            </label>
            <label className={messageKind === 'poll' ? 'active' : ''}>
              <input
                type="radio"
                name="send-message-source"
                checked={messageKind === 'poll'}
                onChange={() => setMessageKind('poll')}
                disabled={!canWrite}
              />
              {t('send.messagePoll')}
            </label>
          </div>

          {messageKind === 'input' && (
            <div className="send-field">
              <label htmlFor="send-message">{t('send.message')}</label>
              <textarea
                id="send-message"
                ref={messageRef}
                value={messageText}
                onChange={event => setMessageText(event.target.value)}
                placeholder={t('send.messagePlaceholder')}
                rows={6}
                disabled={!canWrite}
              />
              <p className="send-hint">{t('send.variablesHint')}</p>
              {availableVariables && availableVariables.length > 0 && (
                <div className="send-variable-chips" aria-label={t('send.variablesAvailable')}>
                  <span>{t('send.variablesAvailable')}</span>
                  {availableVariables.map(key => (
                    <button
                      key={key}
                      type="button"
                      className="send-variable-chip"
                      onClick={() => insertVariable(key)}
                      disabled={!canWrite}
                    >
                      {`{{${key}}}`}
                    </button>
                  ))}
                </div>
              )}
              {missingVariables(messageText, availableVariables).length > 0 && (
                <p className="send-variable-warning" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  {t('send.variablesMissing', {
                    vars: missingVariables(messageText, availableVariables)
                      .map(key => `{{${key}}}`)
                      .join(', '),
                  })}
                </p>
              )}

              <div className="send-buttons-block">
                <span className="send-field-label">
                  <MousePointerClick size={15} aria-hidden="true" /> {t('send.buttons')}
                </span>
                {buttons.length > 0 && (
                  <>
                    <div className="send-buttons-list">
                      {buttons.map((label, index) => (
                        <div className="send-button-row" key={index}>
                          <input
                            id={`send-button-${index}`}
                            aria-label={t('send.buttonLabel', { count: index + 1 })}
                            value={label}
                            maxLength={25}
                            placeholder={t('send.buttonPlaceholder')}
                            onChange={event =>
                              setButtons(prev => prev.map((item, i) => (i === index ? event.target.value : item)))
                            }
                            disabled={!canWrite}
                          />
                          <button
                            type="button"
                            className="send-button-remove"
                            aria-label={t('send.removeButton')}
                            title={t('send.removeButton')}
                            onClick={() => setButtons(prev => prev.filter((_, i) => i !== index))}
                            disabled={!canWrite}
                          >
                            <X size={18} strokeWidth={2.5} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="send-field">
                      <label htmlFor="send-buttons-footer">{t('send.buttonsFooter')}</label>
                      <input
                        id="send-buttons-footer"
                        value={buttonsFooter}
                        maxLength={60}
                        placeholder={t('send.buttonsFooterPlaceholder')}
                        onChange={event => setButtonsFooter(event.target.value)}
                        disabled={!canWrite}
                      />
                    </div>
                  </>
                )}
                {buttons.length < 3 && (
                  <button
                    type="button"
                    className="send-add-button"
                    onClick={() => setButtons(prev => [...prev, ''])}
                    disabled={!canWrite}
                  >
                    <Plus size={15} aria-hidden="true" /> {t('send.addButton')}
                  </button>
                )}
                <p className="send-hint">{t('send.buttonsHint')}</p>
              </div>
            </div>
          )}

          {messageKind === 'template' && (
            <div className="send-panel">
              <div className="send-field">
                <label htmlFor="send-template">{t('send.messageTemplate')}</label>
                <select
                  id="send-template"
                  value={templateId}
                  onChange={event => setTemplateId(event.target.value)}
                  disabled={!canWrite}
                >
                  <option value="">{t('send.selectTemplate')}</option>
                  {templates.map(template => (
                    <option key={template.id} value={template.id}>
                      {template.sessionName ? `${template.name} · ${template.sessionName}` : template.name}
                    </option>
                  ))}
                </select>
                {templatesError ? (
                  <QueryErrorNotice onRetry={() => refetchErrored(templateQueries)} />
                ) : (
                  templates.length === 0 && <p className="send-hint">{t('send.noTemplates')}</p>
                )}
              </div>
              {selectedTemplate && (
                <div className="send-preview">
                  <span>{t('send.templatePreview')}</span>
                  <pre>
                    {[selectedTemplate.header, selectedTemplate.body, selectedTemplate.footer]
                      .filter(Boolean)
                      .join('\n\n')}
                  </pre>
                  {missingVariables(
                    [selectedTemplate.header, selectedTemplate.body, selectedTemplate.footer]
                      .filter(Boolean)
                      .join('\n\n'),
                    availableVariables,
                  ).length > 0 && (
                    <p className="send-variable-warning" role="alert">
                      <AlertTriangle size={14} aria-hidden="true" />
                      {t('send.variablesMissing', {
                        vars: missingVariables(
                          [selectedTemplate.header, selectedTemplate.body, selectedTemplate.footer]
                            .filter(Boolean)
                            .join('\n\n'),
                          availableVariables,
                        )
                          .map(key => `{{${key}}}`)
                          .join(', '),
                      })}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {messageKind === 'poll' && (
            <div className="send-panel">
              <div className="send-field">
                <label htmlFor="send-poll">{t('send.messagePoll')}</label>
                <select
                  id="send-poll"
                  value={pollTemplateId}
                  onChange={event => setPollTemplateId(event.target.value)}
                  disabled={!canWrite}
                >
                  <option value="">{t('send.selectPoll')}</option>
                  {pollTemplates.map(poll => (
                    <option key={poll.id} value={poll.id}>
                      {poll.name}
                    </option>
                  ))}
                </select>
                {pollTemplatesQuery.isError ? (
                  <QueryErrorNotice onRetry={() => void pollTemplatesQuery.refetch()} />
                ) : (
                  pollTemplates.length === 0 && <p className="send-hint">{t('send.noPolls')}</p>
                )}
              </div>
              {selectedPoll && (
                <div className="send-preview">
                  <span>{t('send.pollPreview')}</span>
                  <p>{selectedPoll.message}</p>
                  <ol>
                    {selectedPoll.choices.map((choice, index) => (
                      <li key={`${choice}-${index}`}>{choice}</li>
                    ))}
                  </ol>
                  <span className="send-badge muted">
                    {selectedPoll.multipleSelect ? t('send.pollMultiple') : t('send.pollSingle')}
                  </span>
                </div>
              )}
            </div>
          )}
        </section>

        <section className="send-section">
          <span className="send-label">{t('send.recurring')}</span>
          <div className="send-segmented" role="radiogroup" aria-label={t('send.recurring')}>
            <label className={recurringMode === 'once' ? 'active' : ''}>
              <input
                type="radio"
                name="send-recurring-mode"
                checked={recurringMode === 'once'}
                onChange={() => setRecurringMode('once')}
                disabled={!canWrite}
              />
              {t('send.sendOnce')}
            </label>
            <label className={recurringMode === 'recurring' ? 'active' : ''}>
              <input
                type="radio"
                name="send-recurring-mode"
                checked={recurringMode === 'recurring'}
                onChange={() => setRecurringMode('recurring')}
                disabled={!canWrite}
              />
              {t('send.recurring')}
            </label>
          </div>
          {recurringMode === 'recurring' && (
            <div className="send-panel">
              <p className="send-hint">{t('send.recurringHint')}</p>
              <div className="send-grid two">
                <div className="send-field">
                  <label htmlFor="send-recurring-choice">{t('send.selectRecurring')}</label>
                  <select
                    id="send-recurring-choice"
                    value={recurringChoice}
                    onChange={event => applyRecurringChoice(event.target.value)}
                    disabled={!canWrite}
                  >
                    <option value="">{t('send.newRecurring')}</option>
                    {recurringSchedules.map(schedule => (
                      <option key={schedule.id} value={schedule.id}>
                        {schedule.name}
                      </option>
                    ))}
                  </select>
                  {recurringQuery.isError && <QueryErrorNotice onRetry={() => void recurringQuery.refetch()} />}
                </div>
                <div className="send-field">
                  <label htmlFor="send-recurring-name">{t('send.recurringName')}</label>
                  <input
                    id="send-recurring-name"
                    value={recName}
                    onChange={event => setRecName(event.target.value)}
                    disabled={!canWrite}
                  />
                </div>
                <div className="send-field">
                  <label htmlFor="send-recurring-period">{t('send.period')}</label>
                  <select
                    id="send-recurring-period"
                    value={recPeriod}
                    onChange={event => setRecPeriod(event.target.value as RecurringPeriod)}
                    disabled={!canWrite}
                  >
                    <option value="daily">{t('send.periods.daily')}</option>
                    <option value="weekly">{t('send.periods.weekly')}</option>
                    <option value="monthly">{t('send.periods.monthly')}</option>
                    <option value="annually">{t('send.periods.annually')}</option>
                  </select>
                </div>
                <div className="send-field">
                  <label htmlFor="send-recurring-time">{t('send.time')}</label>
                  <input
                    id="send-recurring-time"
                    type="time"
                    value={recTime}
                    onChange={event => setRecTime(event.target.value)}
                    disabled={!canWrite}
                  />
                </div>
              </div>
              {recPeriod === 'weekly' && (
                <div className="send-field">
                  <span className="send-field-label">{t('send.day')}</span>
                  <div className="send-day-grid">
                    {[0, 1, 2, 3, 4, 5, 6].map(day => (
                      <label key={day} className="send-check-row compact">
                        <input
                          type="checkbox"
                          checked={recDays.includes(day)}
                          onChange={() => toggleRecurringDay(day)}
                          disabled={!canWrite}
                        />
                        {t(`send.weekdays.${day}`)}
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {recPeriod === 'monthly' && (
                <div className="send-field send-narrow">
                  <label htmlFor="send-recurring-date">{t('send.date')}</label>
                  <input
                    id="send-recurring-date"
                    type="number"
                    min={1}
                    max={31}
                    step={1}
                    value={recDayOfMonth}
                    onChange={event => setRecDayOfMonth(event.target.value)}
                    disabled={!canWrite}
                  />
                </div>
              )}
              <div className="send-grid two">
                <div className="send-field">
                  <label htmlFor="send-recurring-from">{t('send.fromDate')}</label>
                  <input
                    id="send-recurring-from"
                    type="date"
                    value={recFrom}
                    onChange={event => setRecFrom(event.target.value)}
                    disabled={!canWrite}
                  />
                </div>
                <div className="send-field">
                  <label htmlFor="send-recurring-to">{t('send.toDate')}</label>
                  <input
                    id="send-recurring-to"
                    type="date"
                    value={recTo}
                    onChange={event => setRecTo(event.target.value)}
                    disabled={!canWrite}
                  />
                </div>
              </div>
            </div>
          )}
        </section>

        <section className="send-section">
          <span className="send-label">{t('send.followUp')}</span>
          <div className="send-segmented" role="radiogroup" aria-label={t('send.followUp')}>
            <label className={!followUpEnabled ? 'active' : ''}>
              <input
                type="radio"
                name="send-follow-up"
                checked={!followUpEnabled}
                onChange={() => setFollowUpEnabled(false)}
                disabled={!canWrite}
              />
              {t('send.off')}
            </label>
            <label className={followUpEnabled ? 'active' : ''}>
              <input
                type="radio"
                name="send-follow-up"
                checked={followUpEnabled}
                onChange={() => setFollowUpEnabled(true)}
                disabled={!canWrite}
              />
              {t('send.on')}
            </label>
          </div>
          {followUpEnabled && (
            <div className="send-panel">
              <div className="send-field send-narrow">
                <label htmlFor="send-follow-up-delay">{t('send.followUpDelay')}</label>
                <input
                  id="send-follow-up-delay"
                  type="number"
                  min={0.01}
                  max={8760}
                  step="any"
                  value={followUpDelay}
                  onChange={event => setFollowUpDelay(event.target.value)}
                  disabled={!canWrite}
                />
                <p className="send-hint">{t('send.followUpDelayHint')}</p>
              </div>
              <div className="send-field">
                <label htmlFor="send-follow-up-message">{t('send.followUpMessage')}</label>
                <textarea
                  id="send-follow-up-message"
                  value={followUpMessage}
                  onChange={event => setFollowUpMessage(event.target.value)}
                  placeholder={t('send.followUpMessagePlaceholder')}
                  rows={3}
                  disabled={!canWrite}
                />
                <p className="send-hint">{t('send.followUpHint')}</p>
              </div>
            </div>
          )}
        </section>

        {validationError && (
          <div className="send-alert error" role="alert">
            <AlertTriangle size={18} />
            <span>{validationError}</span>
          </div>
        )}
        {sendError && <FriendlyErrorNotice error={sendError} />}

        <div className="send-actions">
          <button type="button" className="btn-secondary" onClick={resetForm} disabled={sending}>
            <RotateCcw size={16} />
            {t('send.reset')}
          </button>
          <button type="submit" className="btn-primary" disabled={!canWrite || sending}>
            {sending ? <Loader2 size={18} className="animate-spin" /> : <SendIcon size={18} />}
            {canWrite ? (sending ? t('send.sending') : t('send.send')) : t('send.viewOnly')}
          </button>
        </div>
      </form>

      {result && (
        <section className="send-card" aria-live="polite">
          <div className="send-card-header">
            <h2>{t('send.resultTitle')}</h2>
            <span>{t('send.totalTargets', { count: result.totalTargets })}</span>
          </div>
          {result.recurringScheduleId ? (
            <p className="send-info">
              <Check size={16} /> {t('send.recurringCreated')} · {t('send.nextRun')}: {formatDateTime(result.nextRunAt)}
            </p>
          ) : (
            <div className="send-table-wrap">
              <table className="send-table">
                <thead>
                  <tr>
                    <th>{t('send.session')}</th>
                    <th>{t('send.batch')}</th>
                    <th>{t('send.targetCount')}</th>
                    <th>{t('send.status')}</th>
                    <th>{t('send.progressTitle')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(result.batches ?? []).map(batch => {
                    const live = batchStates[batch.batchId];
                    const status = live?.status ?? batch.status;
                    const progress = live?.progress;
                    const percent =
                      progress && progress.total > 0
                        ? Math.round(((progress.sent + progress.failed + progress.cancelled) / progress.total) * 100)
                        : 0;
                    return (
                      <tr key={batch.batchId}>
                        <td>{sessionNameById.get(batch.sessionId) ?? batch.sessionId}</td>
                        <td className="send-mono" title={batch.batchId}>
                          {batch.batchId.slice(0, 8)}
                        </td>
                        <td>{batch.targetCount}</td>
                        <td>
                          <span className={`send-badge ${status}`}>
                            {t(`send.batchStatus.${status}`, { defaultValue: status })}
                          </span>
                          {status === 'scheduled' && (
                            <span className="send-subtext">
                              {formatDateTime(live?.scheduledAt ?? batch.scheduledAt)}
                            </span>
                          )}
                        </td>
                        <td>
                          {progress ? (
                            <>
                              <div className="send-progress" aria-hidden="true">
                                <span style={{ width: `${percent}%` }} />
                              </div>
                              <span className="send-subtext">
                                {t('send.progress', {
                                  sent: progress.sent,
                                  total: progress.total,
                                  failed: progress.failed,
                                  pending: progress.pending,
                                })}
                              </span>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {batchPollError && <QueryErrorNotice message={batchPollError} />}
          {result.followUpIds && result.followUpIds.length > 0 && (
            <p className="send-info">
              <Check size={16} /> {t('send.followUpsCreated', { count: result.followUpIds.length })} ·{' '}
              <Link to="/follow-up">{t('send.viewFollowUps')}</Link>
            </p>
          )}
        </section>
      )}

      <section className="send-card">
        <div className="send-card-header">
          <h2>
            <Play size={18} /> {t('send.activeBatchesTitle')}
          </h2>
          <span>{activeBatchRows.length}</span>
        </div>
        {activeBatchRows.length === 0 ? (
          <p className="send-hint">{t('send.activeBatchesEmpty')}</p>
        ) : (
          <div className="send-table-wrap">
            <table className="send-table">
              <thead>
                <tr>
                  <th>{t('send.session')}</th>
                  <th>{t('send.batch')}</th>
                  <th>{t('send.status')}</th>
                  <th>{t('send.progressTitle')}</th>
                  <th>{t('send.attempts')}</th>
                </tr>
              </thead>
              <tbody>
                {activeBatchRows.map(row => {
                  const done = row.sent + row.failed;
                  const percent = row.total > 0 ? Math.round((done / row.total) * 100) : 0;
                  return (
                    <tr key={`${row.sessionId}-${row.batchId}`}>
                      <td>{row.sessionName}</td>
                      <td className="send-mono" title={row.batchId}>
                        {row.batchId.slice(0, 8)}
                      </td>
                      <td>
                        <span className={`send-badge ${row.status}`}>
                          {t(`send.batchStatus.${row.status}`, { defaultValue: row.status })}
                        </span>
                        {row.failureReason && <span className="send-subtext">{row.failureReason}</span>}
                      </td>
                      <td>
                        <div className="send-progress" aria-hidden="true">
                          <span style={{ width: `${percent}%` }} />
                        </div>
                        <span className="send-subtext">
                          {t('send.progress', {
                            sent: row.sent,
                            total: row.total,
                            failed: row.failed,
                            pending: row.pending,
                          })}
                        </span>
                      </td>
                      <td>{row.attempts}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="send-card">
        <div className="send-card-header">
          <h2>
            <CalendarClock size={18} /> {t('send.scheduledTitle')}
          </h2>
          <span>{scheduledRows.length}</span>
        </div>
        {scheduledLoading && scheduledRows.length === 0 ? (
          <p className="send-hint">{t('common.loading')}</p>
        ) : scheduledError && scheduledRows.length === 0 ? (
          <QueryErrorNotice onRetry={() => refetchErrored(scheduledQueries)} />
        ) : scheduledRows.length === 0 ? (
          <p className="send-hint">{t('send.scheduledEmpty')}</p>
        ) : (
          <div className="send-table-wrap">
            <table className="send-table">
              <thead>
                <tr>
                  <th>{t('send.session')}</th>
                  <th>{t('send.batch')}</th>
                  <th>{t('send.targetCount')}</th>
                  <th>{t('send.scheduledAt')}</th>
                  <th>{t('send.window')}</th>
                  <th>{t('send.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {scheduledRows.map(row => {
                  const key = `${row.sessionId}:${row.batchId}`;
                  const editing = editingBatchKey === key;
                  return (
                    <tr key={key}>
                      <td>{row.sessionName}</td>
                      <td className="send-mono" title={row.batchId}>
                        {row.batchId.slice(0, 8)}
                      </td>
                      <td>{row.totalMessages}</td>
                      <td className="send-date">{formatDateTime(row.scheduledAt)}</td>
                      <td>
                        {row.scheduleWindowMinutes > 0
                          ? t('send.windowMinutes', { count: row.scheduleWindowMinutes })
                          : '—'}
                      </td>
                      <td>
                        {editing ? (
                          <div className="send-inline-actions">
                            <input
                              type="datetime-local"
                              value={editingScheduleAt}
                              onChange={event => setEditingScheduleAt(event.target.value)}
                              aria-label={`${t('send.reschedule')} ${row.batchId}`}
                            />
                            <button
                              type="button"
                              className="btn-primary"
                              onClick={() => void handleReschedule(row)}
                              disabled={!canWrite || rescheduleMutation.isPending}
                            >
                              {t('send.save')}
                            </button>
                            <button type="button" className="btn-secondary" onClick={() => setEditingBatchKey(null)}>
                              {t('common.cancel')}
                            </button>
                          </div>
                        ) : (
                          <div className="send-inline-actions">
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={() => {
                                setEditingBatchKey(key);
                                setEditingScheduleAt(row.scheduledAt ? toDateTimeLocalValue(row.scheduledAt) : '');
                              }}
                              disabled={!canWrite}
                            >
                              {t('send.reschedule')}
                            </button>
                            <button
                              type="button"
                              className="btn-danger"
                              onClick={() => setCancelTarget(row)}
                              disabled={!canWrite}
                            >
                              {t('send.cancelSend')}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="send-card">
        <div className="send-card-header">
          <h2>{t('send.recurringTitle')}</h2>
          <span>{recurringSchedules.length}</span>
        </div>
        {recurringQuery.isLoading ? (
          <p className="send-hint">{t('common.loading')}</p>
        ) : recurringQuery.isError ? (
          <QueryErrorNotice onRetry={() => void recurringQuery.refetch()} />
        ) : recurringSchedules.length === 0 ? (
          <p className="send-hint">{t('send.recurringEmpty')}</p>
        ) : (
          <div className="send-table-wrap">
            <table className="send-table">
              <thead>
                <tr>
                  <th>{t('common.name')}</th>
                  <th>{t('send.period')}</th>
                  <th>{t('send.nextRun')}</th>
                  <th>{t('send.enabled')}</th>
                  <th>{t('send.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {recurringSchedules.map(schedule => (
                  <tr key={schedule.id}>
                    <td>
                      <span>{schedule.name}</span>
                      <span className="send-subtext">
                        {t('send.lastRun')}:{' '}
                        {schedule.lastRunAt ? formatDateTime(schedule.lastRunAt) : t('common.never')}
                      </span>
                    </td>
                    <td>{periodSummary(schedule)}</td>
                    <td className="send-date">{formatDateTime(schedule.nextRunAt)}</td>
                    <td>
                      <label className="send-toggle">
                        <input
                          type="checkbox"
                          checked={schedule.enabled}
                          onChange={event => void handleToggleRecurring(schedule, event.target.checked)}
                          disabled={!canWrite || updateRecurringMutation.isPending}
                          aria-label={`${schedule.name} ${t('send.enabled')}`}
                        />
                        <span>{schedule.enabled ? t('send.enabled') : t('send.disabled')}</span>
                      </label>
                    </td>
                    <td>
                      <div className="send-inline-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void handleRunRecurring(schedule)}
                          disabled={!canWrite || runRecurringMutation.isPending}
                        >
                          <Play size={16} />
                          {t('send.runNow')}
                        </button>
                        <button
                          type="button"
                          className="btn-danger"
                          onClick={() => setDeleteRecurringTarget(schedule)}
                          disabled={!canWrite}
                          aria-label={`${t('common.delete')} ${schedule.name}`}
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

      {cancelTarget && (
        <Modal
          open
          onClose={() => setCancelTarget(null)}
          title={t('send.cancelConfirmTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setCancelTarget(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void handleCancelBatch()}
                disabled={cancelBatchMutation.isPending}
              >
                {cancelBatchMutation.isPending ? <Loader2 size={18} className="animate-spin" /> : <Trash2 size={18} />}
                {t('send.cancelSend')}
              </button>
            </>
          }
        >
          <p>{t('send.cancelConfirm')}</p>
        </Modal>
      )}

      {deleteRecurringTarget && (
        <Modal
          open
          onClose={() => setDeleteRecurringTarget(null)}
          title={t('send.deleteRecurringTitle')}
          className="modal-sm"
          closeLabel={t('common.close')}
          footer={
            <>
              <button type="button" className="btn-secondary" onClick={() => setDeleteRecurringTarget(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => void handleDeleteRecurring()}
                disabled={deleteRecurringMutation.isPending}
              >
                {deleteRecurringMutation.isPending ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Trash2 size={18} />
                )}
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>{t('send.deleteRecurringConfirm', { name: deleteRecurringTarget.name })}</p>
        </Modal>
      )}
    </div>
  );
}
