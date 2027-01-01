import { useState, useEffect, useMemo, useRef, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Send,
  CheckCircle,
  XCircle,
  Loader2,
  Upload,
  FileText,
  Eye,
  ListChecks,
  RefreshCw,
  Save,
  Sparkles,
} from 'lucide-react';
import {
  messageApi,
  contactApi,
  templateApi,
  type BulkBatchStatus,
  type BulkMessageItem,
  type MessageTemplate,
  type SendingRiskStatus,
  sendingRiskApi,
} from '../services/api';`nimport { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useDeniedPermissions, useRole } from '../hooks/useRole';
import { useSessionsQuery, useSessionGroupsQuery, useTemplatesQuery } from '../hooks/queries';
import {
  countLinesLeftOut,
  parseBulkRecipients,
  BULK_MAX_RECIPIENTS,
  BULK_RECIPIENTS_FILE_MAX_BYTES,
} from '../utils/bulkRecipients';
import {
  BULK_CAPTION_MAX_LENGTH,
  BULK_INLINE_MEDIA_MAX_BYTES,
  BULK_MEDIA_KINDS,
  buildBulkMessages,
  captionLength,
  formatFileSize,
  inlineMediaBudgetBytes,
  isHttpMediaUrl,
  mediaKindFromMime,
  mediaKindFromUrl,
  toBulkAttachment,
  type BulkMediaKind,
} from '../utils/bulkMedia';
import { PageHeader } from '../components/PageHeader';
import { GroupPicker } from '../components/GroupPicker';
import { BatchPanel, type BatchState, type SentBatch } from '../components/BatchPanel';
import { groupLabel, isGatewayRefusal, planGroupSend } from '../utils/groupSelection';
import { normalizePhoneDigits } from '../utils/phone';
import { sendSequentially } from '../utils/sendSequentially';
import { keepsSameKey } from '../utils/authLifecycle';
import { placeholderTokens, renderTemplateText, type SlashTemplate } from '../utils/templateSlash';
import { isUncertainSendOutcome, mintIdempotencyKey, shouldRetainRetryKey } from '../utils/composerSend';
import { formatSessionStatus } from '../utils/sessionDisplay';
import './MessageTester.css';
import { MEDIA_UPLOAD_MAX_BYTES } from '../utils/mediaUpload';
import { wordReadError } from '../utils/timeoutText';

declare global {
  interface Window {
    puter?: {
      ai?: {
        chat: (prompt: string, options?: Record<string, unknown>) => Promise<unknown>;
      };
    };
  }
}

interface ApiResponse {
  success: boolean;
  messageId?: string;
  /** Bulk sends return 202 + a batch instead of a messageId; its BatchPanel polls the progress. */
  batchId?: string;
  timestamp: string;
  error?: string;
  // The real HTTP status, carried on the Error by `request()` in services/api.ts. Absent when no
  // request was made (the recipient pre-check below short-circuits) — the panel then shows the
  // outcome without a code rather than inventing one.
  status?: number;
  /** True when 503/408/504 or client timeout left delivery unconfirmed. */
  uncertain?: boolean;
  groups?: {
    sent: number;
    total: number;
    failures: { id: string; name: string; error: string }[];
    notSent: number;
    stoppedBy?: 'abort' | 'refusal';
    // The status that stopped the run; absent when a fetch got no answer at all.
    refusedWith?: number;
  };
}

interface CsvColumn {
  label: string;
  key: string;
  index: number;
}

interface BulkRecipient {
  id: string;
  sourceRow?: number;
  fields: Record<string, string>;
  raw: Record<string, string>;
  whatsappId?: string;
  status?: 'ready' | 'resolved' | 'sent' | 'invalid' | 'failed';
  error?: string;
}

const messageTypes = ['text', 'image', 'video', 'audio', 'document'] as const;
const BULK_MESSAGE_LIMIT = 500;
const sampleCsv =
  'number,name,business,city\n9876543210,Rahul Sharma,Sharma Traders,Jaipur\n9123456780,Anita Verma,Verma Boutique,Delhi';
const defaultBulkTemplate =
  'Hi {{name}},\n\nThis is a quick update from {{business}} in {{city}}. Please reply here if you need any help.';
const defaultAiInstruction =
  'Write a short, warm, high-engagement WhatsApp message in Hinglish. Use the CSV details naturally. Keep it human, specific, and under 80 words. Add one soft question or CTA. Do not use markdown or quotes.';
const fallbackColumns: CsvColumn[] = [
  { label: 'number', key: 'number', index: 0 },
  { label: 'name', key: 'name', index: 1 },
  { label: 'business', key: 'business', index: 2 },
  { label: 'city', key: 'city', index: 3 },
];
let puterLoadPromise: Promise<void> | null = null;

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (char === '"' && inQuotes && next === '"') {
      field += '"';
      i += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (char === ',' && !inQuotes) {
      row.push(field.trim());
      field = '';
      continue;
    }

    if ((char === '\n' || char === '\r') && !inQuotes) {
      if (char === '\r' && next === '\n') i += 1;
      row.push(field.trim());
      if (row.some(cell => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
      continue;
    }

    field += char;
  }

  row.push(field.trim());
  if (row.some(cell => cell.length > 0)) rows.push(row);
  return rows;
}

function slugifyHeader(header: string, fallback: string) {
  const slug = header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_');
  return slug || fallback;
}

function buildCsvColumns(headers: string[]): CsvColumn[] {
  const used = new Map<string, number>();

  return headers.map((header, index) => {
    const label = header.replace(/^\uFEFF/, '').trim() || `Column ${index + 1}`;
    const baseKey = slugifyHeader(label, `column_${index + 1}`);
    const seen = used.get(baseKey) || 0;
    used.set(baseKey, seen + 1);

    return {
      label,
      key: seen === 0 ? baseKey : `${baseKey}_${seen + 1}`,
      index,
    };
  });
}

function detectPhoneColumn(columns: CsvColumn[]) {
  const phoneHints = ['number', 'phone', 'mobile', 'contact', 'whatsapp', 'wa', 'phone_number', 'mobile_no'];
  return columns.find(column => phoneHints.some(hint => column.key.includes(hint)))?.key || columns[0]?.key || '';
}

function csvToRecipients(text: string): { columns: CsvColumn[]; recipients: BulkRecipient[]; phoneColumnKey: string } {
  const rows = parseCsv(text);
  if (rows.length < 2) {
    throw new Error('CSV me header aur kam se kam 1 contact row honi chahiye.');
  }

  const columns = buildCsvColumns(rows[0]);
  const phoneColumnKey = detectPhoneColumn(columns);
  const malformedRows = rows
    .slice(1)
    .map((row, index) => ({ sourceRow: index + 2, columns: row.length }))
    .filter(row => row.columns !== columns.length);

  if (malformedRows.length > 0) {
    const details = malformedRows
      .slice(0, 5)
      .map(row => `row ${row.sourceRow}: ${row.columns} columns`)
      .join(', ');
    throw new Error(
      `CSV columns mismatch (${columns.length} headers; ${details}). Comma wale name/business ko double quotes me rakho.`,
    );
  }

  const importId = Date.now();
  const recipients = rows
    .slice(1)
    .map((row, index) => {
      const fields: Record<string, string> = {};
      const raw: Record<string, string> = {};
      columns.forEach(column => {
        fields[column.key] = row[column.index]?.trim() || '';
        raw[column.label] = fields[column.key];
      });

      return {
        id: `recipient-${importId}-${index}`,
        sourceRow: index + 2,
        fields,
        raw,
        status: 'ready' as const,
      };
    })
    .filter(row => Object.values(row.fields).some(Boolean));

  return { columns, recipients, phoneColumnKey };
}

function normalizePhone(number: string, defaultCountryCode: string) {
  let digits = number.replace(/[^0-9]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);

  const countryCode = defaultCountryCode.replace(/[^0-9]/g, '');
  // Local numbers may include a trunk prefix (for example 099... in India).
  // Remove it before applying the configured international country code.
  if (digits.startsWith('0') && digits.length === 11 && countryCode) {
    digits = digits.slice(1);
  }
  if (digits.length === 10 && countryCode) {
    digits = `${countryCode}${digits}`;
  }

  return digits;
}

function renderTemplate(template: string, recipient: BulkRecipient) {
  return template
    .replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) => recipient.fields[key] ?? match)
    .replace(/\{(\w+)\}/g, (match, key: string) => recipient.fields[key] ?? match);
}

function isTerminalBatch(status?: string) {
  return ['completed', 'failed', 'cancelled'].includes(status || '');
}

function isLocalBatch(batchId?: string) {
  return batchId?.startsWith('local_ai_') ?? false;
}

function calculateFrontendDelay(baseDelay: number, randomize: boolean) {
  const safeBaseDelay = Number.isFinite(baseDelay) ? Math.min(Math.max(baseDelay, 1000), 60000) : 3000;
  return safeBaseDelay + (randomize ? Math.random() * 2000 : 0);
}

function wait(ms: number) {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

function getRecipientPhone(recipient: BulkRecipient, phoneColumnKey: string) {
  return recipient.fields[phoneColumnKey] || '';
}

function getRecipientLabel(recipient: BulkRecipient, columns: CsvColumn[]) {
  const nameColumn = columns.find(column => ['name', 'customer', 'client', 'full_name'].includes(column.key));
  const businessColumn = columns.find(column => ['business', 'company', 'brand', 'shop'].includes(column.key));
  return (
    (nameColumn ? recipient.fields[nameColumn.key] : '') ||
    (businessColumn ? recipient.fields[businessColumn.key] : '') ||
    Object.values(recipient.fields).find(Boolean) ||
    'Recipient'
  );
}

function snapshotRecipient(recipient: BulkRecipient): BulkRecipient {
  return {
    ...recipient,
    fields: { ...recipient.fields },
    raw: { ...recipient.raw },
  };
}

function findDuplicateRecipientNumbers(
  candidates: Array<{ row: BulkRecipient; normalizedNumber: string }>,
) {
  const rowsByNumber = new Map<string, number[]>();

  candidates.forEach(({ row, normalizedNumber }) => {
    const rows = rowsByNumber.get(normalizedNumber) || [];
    rows.push(row.sourceRow || 0);
    rowsByNumber.set(normalizedNumber, rows);
  });

  return [...rowsByNumber.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([number, rows]) => `${number} (CSV rows ${rows.join(', ')})`);
}

function assertResolvedRecipient(expectedNumber: string, responseNumber: string, whatsappId: string) {
  const echoedNumber = normalizePhone(responseNumber, '');
  if (echoedNumber !== expectedNumber) {
    throw new Error(`Number verification mismatch: expected ${expectedNumber}, API returned ${echoedNumber}.`);
  }

  const [jidUser, jidServer = ''] = whatsappId.split('@');
  const jidNumber = jidUser.split(':')[0].replace(/\D/g, '');
  if (jidServer !== 'lid' && jidNumber && jidNumber !== expectedNumber) {
    throw new Error(`WhatsApp ID mismatch: ${expectedNumber} resolved as ${whatsappId}.`);
  }
}

function findUnresolvedPlaceholder(message: string) {
  return message.match(/\{\{\s*[\w.-]+\s*\}\}/)?.[0] || null;
}

function findForeignRecipientValue(
  message: string,
  currentRow: BulkRecipient,
  allRows: BulkRecipient[],
  phoneColumnKey: string,
) {
  const currentValues = new Set(
    Object.entries(currentRow.fields)
      .filter(([key]) => key !== phoneColumnKey)
      .map(([, value]) => value.trim().toLocaleLowerCase())
      .filter(Boolean),
  );

  for (const row of allRows) {
    if (row.id === currentRow.id) continue;

    for (const [key, rawValue] of Object.entries(row.fields)) {
      const value = rawValue.trim();
      const normalizedValue = value.toLocaleLowerCase();
      const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const valuePattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escapedValue}(?=$|[^\\p{L}\\p{N}])`, 'iu');
      if (
        key !== phoneColumnKey &&
        value.length >= 4 &&
        !/^\d+$/.test(value) &&
        !currentValues.has(normalizedValue) &&
        valuePattern.test(message)
      ) {
        return value;
      }
    }
  }

  return null;
}

function extractAiText(response: unknown) {
  if (typeof response === 'string') return response.trim();
  if (response && typeof response === 'object') {
    const value = response as {
      text?: unknown;
      content?: unknown;
      message?: { content?: unknown };
    };
    if (typeof value.text === 'string') return value.text.trim();
    if (typeof value.content === 'string') return value.content.trim();
    if (typeof value.message?.content === 'string') return value.message.content.trim();
  }
  return String(response || '').trim();
}

function loadPuter() {
  if (typeof window === 'undefined') return Promise.reject(new Error('Puter browser runtime unavailable.'));
  if (window.puter?.ai?.chat) return Promise.resolve();
  if (puterLoadPromise) return puterLoadPromise;

  puterLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-puter-sdk="true"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Puter.js load failed.')), { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://js.puter.com/v2/';
    script.async = true;
    script.dataset.puterSdk = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Puter.js load failed.'));
    document.head.appendChild(script);
  });

  return puterLoadPromise;
}`n
export function MessageTester() {
  const { t } = useTranslation();
  useDocumentTitle(t('messageTester.title'));
  const { canWrite } = useRole();
  const cancelBulkRunRef = useRef(false);
  const { data: allSessions = [], isLoading: loadingSessions } = useSessionsQuery();
  const sessions = allSessions.filter(s => s.status === 'ready');
  const [mode, setMode] = useState<'single' | 'bulk'>('single');
  const [session, setSession] = useState('');
  const [riskStatus, setRiskStatus] = useState<SendingRiskStatus | null>(null);`n  const [recipient, setRecipient] = useState('');
  const [recipientType, setRecipientType] = useState<'personal' | 'group'>('personal');
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [groupSendProgress, setGroupSendProgress] = useState<{ current: number; total: number } | null>(null);
  const [groupSendCancelling, setGroupSendCancelling] = useState(false);
  const groupCancelRef = useRef<HTMLButtonElement>(null);
  const responseTitleRef = useRef<HTMLHeadingElement>(null);
  const groupSendAbort = useRef<AbortController | null>(null);
  const [messageType, setMessageType] = useState<(typeof messageTypes)[number]>('text');
  const [content, setContent] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  // A locally-picked media file, read as raw base64 (the engine contract — NOT a data: URI). Mutually
  // exclusive with mediaUrl: picking a file clears the URL field; typing a URL drops the file.
  const [mediaFile, setMediaFile] = useState<{ base64: string; mimetype: string; filename: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bulkFileInputRef = useRef<HTMLInputElement>(null);
  // Monotonic token invalidating an in-flight FileReader: a second pick, a URL edit, a removal,
  // or an unmount before `onload` fires must win over the late-arriving bytes — otherwise the
  // slower read overwrites the newer state (and re-clears a URL the user just typed).
  const mediaReadSeq = useRef(0);
  const clearMediaFile = () => {
    mediaReadSeq.current += 1;
    setMediaFile(null);
  };
  useEffect(() => {
    return () => {
      mediaReadSeq.current += 1;
    };
  }, []);
  // Per-type fields for the non-media types; text/media keep using `content`/`mediaUrl` above.
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [locationDescription, setLocationDescription] = useState('');
  const [locationAddress, setLocationAddress] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactNumber, setContactNumber] = useState('');
  const [pollQuestion, setPollQuestion] = useState('');
  // WhatsApp caps polls at 2..12 options; rows are trimmed and empty ones dropped at send time.
  const [pollOptions, setPollOptions] = useState<string[]>(['', '']);
  const [allowMultipleAnswers, setAllowMultipleAnswers] = useState(false);
  const [forwardFrom, setForwardFrom] = useState('');
  const [forwardTo, setForwardTo] = useState('');
  const [forwardMessageId, setForwardMessageId] = useState('');
  const [bulkRecipients, setBulkRecipients] = useState('');
  const [bulkDelay, setBulkDelay] = useState('');
  // The gateway's own defaults. Both are always sent, so what the form shows is what the batch runs with.
  const [bulkRandomizeDelay, setBulkRandomizeDelay] = useState(true);
  const [bulkStopOnError, setBulkStopOnError] = useState(false);
  const [insertedTemplate, setInsertedTemplate] = useState<{ id: string; text: string } | null>(null);
  const [bulkMediaKind, setBulkMediaKind] = useState<BulkMediaKind>('document');
  const [bulkMediaKindChosen, setBulkMediaKindChosen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const sendingRef = useRef(false);
  const [response, setResponse] = useState<ApiResponse | null>(null);

  const [csvText, setCsvText] = useState(sampleCsv);
  const [csvColumns, setCsvColumns] = useState<CsvColumn[]>(fallbackColumns);
  const [phoneColumnKey, setPhoneColumnKey] = useState('number');
  const [bulkRecipients, setBulkRecipients] = useState<BulkRecipient[]>([]);
  const [previewRecipientId, setPreviewRecipientId] = useState('');
  const [defaultCountryCode, setDefaultCountryCode] = useState('91');
  const [bulkTemplates, setBulkTemplates] = useState<MessageTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [bulkTemplateName, setBulkTemplateName] = useState('Follow up update');
  const [bulkTemplate, setBulkTemplate] = useState(defaultBulkTemplate);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [bulkDelay, setBulkDelay] = useState(3000);
  const [randomizeDelay, setRandomizeDelay] = useState(true);
  const [stopOnError, setStopOnError] = useState(false);
  const [resolveBeforeSend, setResolveBeforeSend] = useState(true);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiInstruction, setAiInstruction] = useState(defaultAiInstruction);
  const [aiModel, setAiModel] = useState('gpt-4.1-mini');
  const [aiTemperature, setAiTemperature] = useState(0.85);

  useEffect(() => {
    if (!session) { setRiskStatus(null); return; }
    let active = true;
    const load = () => void sendingRiskApi.status(session).then(status => { if (active) setRiskStatus(status); }).catch(() => { if (active) setRiskStatus(null); });
    load();
    const timer = window.setInterval(load, 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, [session]);
  const [aiFallbackToTemplate, setAiFallbackToTemplate] = useState(true);
  const [aiPreview, setAiPreview] = useState<{ recipientId: string; text: string } | null>(null);
  const [aiPreviewLoading, setAiPreviewLoading] = useState(false);
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkStage, setBulkStage] = useState('');
  const [bulkResponse, setBulkResponse] = useState<ApiResponse | null>(null);
  const [bulkBatch, setBulkBatch] = useState<BulkBatchStatus | null>(null);

  const { data: groups = [], isLoading: loadingGroups } = useSessionGroupsQuery(
    session,
    recipientType === 'group',
  );

  const recipientStats = useMemo(() => {
    const valid = bulkRecipients.filter(
      row => normalizePhone(getRecipientPhone(row, phoneColumnKey), defaultCountryCode).length >= 10,
    );
    const invalid = bulkRecipients.length - valid.length;
    return { total: bulkRecipients.length, valid: valid.length, invalid };
  }, [bulkRecipients, defaultCountryCode, phoneColumnKey]);

  const previewRecipient = useMemo(
    () =>
      bulkRecipients.find(row => row.id === previewRecipientId) ||
      bulkRecipients[0] || {
        id: 'sample',
        fields: {
          number: '9876543210',
          name: 'Rahul Sharma',
          business: 'Sharma Traders',
          city: 'Jaipur',
        },
        raw: {
          number: '9876543210',
          name: 'Rahul Sharma',
          business: 'Sharma Traders',
          city: 'Jaipur',
        },
        status: 'ready' as const,
      },
    [bulkRecipients, previewRecipientId],
  );

  const renderedPreview = useMemo(
    () =>
      aiEnabled && aiPreview?.recipientId === previewRecipient.id
        ? aiPreview.text
        : renderTemplate(bulkTemplate, previewRecipient),
    [aiEnabled, aiPreview, bulkTemplate, previewRecipient],
  );

  const placeholderColumns = useMemo(
    () => (csvColumns.length > 0 ? csvColumns : fallbackColumns),
    [csvColumns],
  );

  useEffect(() => {
    if (sessions.length > 0 && !session) {
      setSession(sessions[0].id);
    }
  }, [sessions, session]);`n
  useEffect(() => {
    if (!canReadGroups && recipientType === 'group') setRecipientType('personal');
  }, [canReadGroups, recipientType]);

  useEffect(() => {
    if (!canReadMessages && messageType === 'forward') setMessageType('text');
  }, [canReadMessages, messageType]);

  // Also re-picks when the chosen session is gone from the list: the select would show the first option while every
  // send still went to that one. One that is only away stays: a switch would send the same message from another account.
  useEffect(() => {
    if (!chosenSession) setSession(allSessions.find(s => s.status === 'ready')?.id ?? '');
  }, [allSessions, chosenSession]);

  useEffect(() => {
    setSelectedGroups([]);
  }, [session, recipientType]);

  useEffect(() => () => groupSendAbort.current?.abort(), []);

  // Reset on every mount: StrictMode runs mount, unmount, mount.
  const unmountedRef = useRef(false);
  const sendGenerationRef = useRef(0);
  const bulkRecipientList = useMemo(() => parseBulkRecipients(bulkRecipients), [bulkRecipients]);
  // The key of a send that may have gone out, beside what it asked for. Only the next send compares the two: an edit
  // taken back leaves it the same send, and the key has to outlast that.
  const retrySendKeyRef = useRef<(SentForm & { key: string }) | null>(null);
  const retryGroupKeysRef = useRef<(SentForm & { keys: Map<string, string> }) | null>(null);
  const retryBatchRef = useRef<(SentForm & { batchId: string }) | null>(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      sendGenerationRef.current += 1;
    };
  }, []);

  const handleBulkFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    // Reject before reading, mirroring the media pick above: FileReader would materialize the whole
    // file as a string before any backend cap could weigh in.
    if (file.size > BULK_RECIPIENTS_FILE_MAX_BYTES) {
      setResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: t('messageTester.recipientsFileTooLarge'),
      });
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const text = reader.result;
      if (typeof text !== 'string' || !text.trim()) return;
      // An empty line above it keeps the header of the file apart from the recipients that are there already.
      setBulkRecipients(prev => (prev.trim() ? `${prev.trimEnd()}\n\n` : '') + text.trim());
    };
    reader.onerror = () => {
      setResponse({ success: false, timestamp: new Date().toISOString(), error: t('messageTester.fileReadError') });
    };
    reader.readAsText(file);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-picking the same file after it's removed
    if (!file) return;
    // Reject before base64-encoding so an oversized pick surfaces a clear error instead of OOMing the tab
    // (the backend 413 cap only applies after the whole body is uploaded).
    if (file.size > MEDIA_UPLOAD_MAX_BYTES) {
      setResponse({ success: false, timestamp: new Date().toISOString(), error: t('messageTester.fileTooLarge') });
      return;
    }
    const myRead = ++mediaReadSeq.current;
    const reader = new FileReader();
    reader.onload = () => {
      // A newer pick, a URL edit, a removal, or an unmount since the read started supersedes
      // these bytes — drop them.
      if (mediaReadSeq.current !== myRead) return;
      const dataUrl = reader.result;
      if (typeof dataUrl !== 'string') return;
      // readAsDataURL yields "data:<mime>;base64,<payload>"; the engine expects raw base64, so strip the prefix.
      const base64 = dataUrl.split(',')[1] ?? '';
      if (!base64) return;
      const mimetype = file.type || fallbackMime[messageType];
      setMediaFile({ base64, mimetype, filename: file.name });
      setMediaUrl('');
      if (messageType === 'document') setContent(file.name);
      if (messageType === 'bulk') {
        setBulkMediaKind(mediaKindFromMime(mimetype));
        setBulkMediaKindChosen(false);
      }
    };
    reader.onerror = () => {
      if (mediaReadSeq.current !== myRead) return;
      setResponse({ success: false, timestamp: new Date().toISOString(), error: t('messageTester.fileReadError') });
    };
    reader.readAsDataURL(file);
  };

  const isMediaMessageType = mediaMessageTypes.includes(messageType);
  const linesLeftOut = useMemo(() => countLinesLeftOut(bulkRecipients), [bulkRecipients]);
  const pollOptionsFilled = pollOptions.map(o => o.trim()).filter(o => o.length > 0);
  const lat = parseFloat(latitude);
  const lng = parseFloat(longitude);
  const delayMs = bulkDelay.trim() === '' ? undefined : parseInt(bulkDelay, 10);
  const bulkAttachment = messageType === 'bulk' ? toBulkAttachment(bulkMediaKind, mediaFile, mediaUrl) : null;
  const bulkMediaTooLarge =
    messageType === 'bulk' &&
    !!mediaFile &&
    mediaFile.base64.length * bulkRecipientList.length > BULK_INLINE_MEDIA_MAX_BYTES;
  // The gateway reads a media string as a URL only with an http(s) prefix and decodes anything else as
  // base64, so a URL without one is refused (or sent as garbage bytes) for every recipient alike.
  const mediaUrlInvalid = !mediaFile && mediaUrl.trim() !== '' && !isHttpMediaUrl(mediaUrl);
  // Audio goes out without a caption (the bulk service does not forward one), so text next to an audio
  // attachment would be dropped while the batch reports success. Refuse it instead of sending half.
  const bulkAudioWithText = bulkAttachment?.kind === 'audio' && content.trim().length > 0;
  const bulkCaptionTooLong =
    bulkAttachment !== null && bulkAttachment.kind !== 'audio' && captionLength(content) > BULK_CAPTION_MAX_LENGTH;
  // Without an attachment every item is a text message, under the same bound as a single text send.
  const bulkTextTooLong = bulkAttachment === null && captionLength(content) > MESSAGE_TEXT_MAX_LENGTH;
  // This page sends no variables, so a placeholder reaches the recipient as it is written. As in the chat composer, a
  // template left as it was inserted is not sent, and once it is edited the text is the sender's.
  const templateUnfilled =
    textMessageTypes.includes(messageType) &&
    !!untouchedTemplate &&
    placeholderTokens(untouchedTemplate.text).length > 0;
  const placeholderHint =
    (messageType === 'bulk' || insertedTemplate) && placeholderTokens(content).length > 0
      ? t('chats.slash.needsVars')
      : '';

  // The text field goes out as the caption on image and video and as the filename on a document.
  const mediaContentMax =
    messageType === 'document'
      ? MEDIA_FILENAME_MAX_LENGTH
      : messageType === 'image' || messageType === 'video'
        ? BULK_CAPTION_MAX_LENGTH
        : Infinity;

  // Per-type required-field validation (the backend stays the authoritative validator). A multi-group
  // send repeats the request per group, so a body the backend would refuse must not start the run.
  let formValid = true;
  if (messageType === 'text') {
    formValid = content.trim().length > 0 && captionLength(content) <= MESSAGE_TEXT_MAX_LENGTH;
  } else if (isMediaMessageType) {
    formValid = (!!mediaFile || isHttpMediaUrl(mediaUrl)) && captionLength(content) <= mediaContentMax;
  } else if (messageType === 'location') {
    formValid =
      !Number.isNaN(lat) &&
      !Number.isNaN(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180 &&
      captionLength(locationDescription.trim()) <= LOCATION_TEXT_MAX_LENGTH &&
      captionLength(locationAddress.trim()) <= LOCATION_TEXT_MAX_LENGTH;
  } else if (messageType === 'contact') {
    formValid =
      contactName.trim().length > 0 &&
      captionLength(contactName.trim()) <= CONTACT_NAME_MAX_LENGTH &&
      contactNumber.trim().length > 0 &&
      captionLength(contactNumber.trim()) <= CONTACT_NUMBER_MAX_LENGTH;
  } else if (messageType === 'poll') {
    formValid =
      pollQuestion.trim().length > 0 &&
      captionLength(pollQuestion.trim()) <= POLL_NAME_MAX_LENGTH &&
      pollOptionsFilled.length >= 2 &&
      pollOptionsFilled.every(option => captionLength(option) <= POLL_OPTION_MAX_LENGTH);
  } else if (messageType === 'forward') {
    formValid = namesRecipient(forwardTo) && forwardMessageId.trim().length > 0;
  } else if (messageType === 'bulk') {
    formValid =
      (content.trim().length > 0 || bulkAttachment !== null) &&
      !bulkMediaTooLarge &&
      !mediaUrlInvalid &&
      !bulkAudioWithText &&
      !bulkCaptionTooLong &&
      !bulkTextTooLong &&
      bulkRecipientList.length > 0 &&
      bulkRecipientList.length <= BULK_MAX_RECIPIENTS &&
      (delayMs === undefined || (!Number.isNaN(delayMs) && delayMs >= 1000 && delayMs <= 60000));
  }
  if (templateUnfilled) formValid = false;

  // A recipient is only the default chat a forward is taken from, so a forward from a named chat uses none.
  const recipientUnused = messageType === 'forward' && forwardFrom.trim().length > 0;

  // What a send asks for. Made of what goes out and not of every field: one left over from another type or from an
  // attachment that is gone again leaves it the same send.
  const fieldsSent: Partial<Record<(typeof messageTypes)[number], unknown[]>> = {
    location: [lat, lng, locationDescription.trim(), locationAddress.trim()],
    contact: [contactName.trim(), contactNumber.trim()],
    poll: [pollQuestion.trim(), pollOptionsFilled, allowMultipleAnswers],
    forward: [forwardFrom.trim(), chatTyped(forwardTo), forwardMessageId.trim()],
  };
  const contentForm = JSON.stringify([
    session,
    messageType,
    textMessageTypes.includes(messageType) && content,
    isMediaMessageType && [mediaUrl.trim(), mediaFile?.mimetype],
    fieldsSent[messageType],
  ]);
  const sendForm = JSON.stringify([contentForm, recipientUnused || chatTyped(recipient)]);
  const bulkForm = useMemo(
    () =>
      JSON.stringify([
        session,
        bulkRecipientList,
        buildBulkMessages(
          [''],
          content,
          toBulkAttachment(bulkMediaKind, mediaFile && { ...mediaFile, base64: '' }, mediaUrl),
        ),
        delayMs,
        bulkRandomizeDelay,
        bulkStopOnError,
      ]),
    [
      session,
      bulkRecipientList,
      content,
      bulkMediaKind,
      mediaFile,
      mediaUrl,
      delayMs,
      bulkRandomizeDelay,
      bulkStopOnError,
    ],
  );
  /** An earlier send, if the page would ask for the same again. */
  const sameSend = <T extends SentForm>(sent: T | null, form: string): T | null =>
    sent?.form === form && sent.file === mediaFile?.base64 ? sent : null;

  // The gateway takes the same list twice, so another press would reach everybody in it again. A key without
  // messages:read never sees its batch end, and is not held.
  const sameBatchRuns =
    messageType === 'bulk' &&
    canReadMessages &&
    batches.some(batch => batch.state === 'running' && sameSend(batch, bulkForm));

  const isSendDisabled =
    !canWrite ||
    isLoading ||
    sameBatchRuns ||
    !sessionReady ||
    !formValid ||
    (messageType !== 'bulk' &&
      !recipientUnused &&
      (recipientType === 'group' ? selectedGroups.length === 0 : !namesRecipient(recipient)));

  // Says why Send is held when a field runs past its bound, counted the way `formValid` counts it.
  const tooLongHint = (value: string, max: number, otherwise = '') => {
    const count = captionLength(value);
    return (
      <span className="hint error" role="status">
        {count > max ? t('common.fieldTooLong', { max, count }) : otherwise}
      </span>
    );
  };

  const isGroupSending = groupSendProgress !== null;

  const sendToGroups = async (
    chatIds: string[],
    sendTo: (chatId: string) => Promise<MessageResponse>,
    isCurrent: () => boolean,
  ) => {
    const controller = new AbortController();
    groupSendAbort.current = controller;
    const labels = new Map(groups.map(group => [group.id, groupLabel(group)]));
    let anyUncertain = false;
    try {
      const outcome = await sendSequentially(
        chatIds,
        async chatId => {
          try {
            const result = await sendTo(chatId);
            if (typeof result.messageId !== 'string') throw new Error(t('messageTester.sendFailed'));
          } catch (err) {
            if (isUncertainSendOutcome(err)) anyUncertain = true;
            throw err;
          }
        },
        {
          delayMs: GROUP_SEND_DELAY_MS,
          signal: controller.signal,
          stopOn: isGatewayRefusal,
          onProgress: (current, total) => {
            if (isCurrent()) setGroupSendProgress({ current, total });
          },
        },
      );
      if (!isCurrent()) return outcome;
      setResponse({
        success: outcome.sent === chatIds.length,
        timestamp: new Date().toISOString(),
        uncertain: anyUncertain || undefined,
        groups: {
          sent: outcome.sent,
          total: chatIds.length,
          failures: outcome.failures.map(({ target, error }) => ({
            id: target,
            name: labels.get(target) ?? target,
            error,
          })),
          notSent: outcome.notAttempted.length,
          stoppedBy: outcome.stoppedBy,
          refusedWith: outcome.stoppedBy === 'refusal' ? outcome.failures.at(-1)?.status : undefined,
        },
      });
      return outcome;
    } finally {
      if (groupSendAbort.current === controller) {
        groupSendAbort.current = null;
        if (!unmountedRef.current) {
          // The end of the run takes its Cancel away, and the focus on that would fall to the page.
          if (document.activeElement === groupCancelRef.current) {
            responseTitleRef.current?.focus({ preventScroll: true });
          }
          setGroupSendProgress(null);
          setGroupSendCancelling(false);
        }
      }
    }
  };

  const cancelGroupSend = () => {
    setGroupSendCancelling(true);
    groupSendAbort.current?.abort();
  };

  useEffect(() => {
    if (!session) {
      setBulkTemplates([]);
      return;
    }

    let cancelled = false;
    templateApi
      .list(session)
      .then(templates => {
        if (!cancelled) setBulkTemplates(templates);
      })
      .catch(() => {
        if (!cancelled) setBulkTemplates([]);
      });

    return () => {
      cancelled = true;
    };
  }, [session]);

  useEffect(() => {
    if (!session || !bulkBatch?.batchId || isLocalBatch(bulkBatch.batchId) || isTerminalBatch(bulkBatch.status)) return;

    const timer = window.setInterval(async () => {
      try {
        const next = await messageApi.getBatchStatus(session, bulkBatch.batchId);
        setBulkBatch(next);
      } catch {
        // Keep the current status visible; a transient poll failure should not hide the batch.
      }
    }, 3000);

    return () => window.clearInterval(timer);
  }, [session, bulkBatch?.batchId, bulkBatch?.status]);

  const handleSend = async () => {
    if (sendingRef.current) return;
    const targetId = recipientType === 'group' ? (selectedGroups[0] ?? '') : recipient;
    if (!session || (messageType !== 'bulk' && !targetId && !recipientUnused)) return;
    sendingRef.current = true;
    const generation = ++sendGenerationRef.current;
    const sameKey = keepsSameKey();
    const isCurrent = () => !unmountedRef.current && generation === sendGenerationRef.current && sameKey();
    const assertCurrent = () => {
      if (!isCurrent()) {
        groupSendAbort.current?.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
    };
    setIsLoading(true);
    setResponse(null);
    setBatches(prev => prev.filter(batch => batch.state !== 'ended'));

    try {
      // For a personal recipient, let the engine resolve the number to its canonical chat id rather
      // than hand-building an engine-specific JID here (#265) - also surfaces unregistered numbers.`n      let chatId = targetId;
      // A chat id (anything with an @, such as a lid copied from Chats) goes out as it is, like a forward target: read
      // as a number it loses its meaning, a lid's digits being no phone and a device suffix joining the phone's digits.
      if (messageType !== 'bulk' && recipientType !== 'group' && targetId.includes('@')) {
        chatId = targetId.trim();
      } else if (messageType !== 'bulk' && recipientType !== 'group' && !recipientUnused) {
        const digits = phoneDigits(targetId);
        if (digits === null) {
          setResponse({
            success: false,
            timestamp: new Date().toISOString(),
            error: t('messageTester.tooLong', { max: PHONE_DIGITS_MAX }),
          });
          return;
        }
        if (!digits) {
          setResponse({
            success: false,
            timestamp: new Date().toISOString(),
            error: t('messageTester.notOnWhatsApp'),
          });
          return;
        }
        if (canReadContacts) {
          const resolved = await contactApi.checkNumber(session, digits);
          assertCurrent();
          if (!resolved.exists || !resolved.whatsappId) {
            setResponse({
              success: false,
              timestamp: new Date().toISOString(),
              error: t('messageTester.notOnWhatsApp'),
            });
            return;
          }
          chatId = resolved.whatsappId;
        } else {
          chatId = `${digits}@c.us`;
        }
      }

      // Bulk is a batch, not a single send: 202 + batchId, then poll progress until terminal.
      if (messageType === 'bulk') {
        const sentForm: SentForm = { form: bulkForm, file: mediaFile?.base64 };
        const reusedBatch = sameSend(retryBatchRef.current, bulkForm);
        const batchId = reusedBatch ? reusedBatch.batchId : mintIdempotencyKey();
        retryBatchRef.current = null;
        const messages = buildBulkMessages(bulkRecipientList, content, bulkAttachment);
        let acceptedBatchId: string;
        let totalMessages = messages.length;
        try {
          const batch = await messageApi.sendBulk(session, {
            batchId,
            messages,
            options: {
              delayBetweenMessages: delayMs,
              randomizeDelay: bulkRandomizeDelay,
              stopOnError: bulkStopOnError,
            },
          });
          acceptedBatchId = batch.batchId;
          totalMessages = batch.totalMessages;
        } catch (err) {
          const status = (err as { status?: number } | null)?.status;
          const message = err instanceof Error ? err.message : '';
          // The gateway has it from a request whose answer got lost, which may be one the browser repeated by itself.
          if (status === 400 && message.includes(batchId)) {
            acceptedBatchId = batchId;
          } else {
            // A refused retry says nothing about the first attempt, so its ID stays until an answer names the batch. The
            // batch that filled the last place can be this one: the browser repeats a request that lost its connection.
            const unsettled = reusedBatch !== null || isUncertainSendOutcome(err) || status === 429;
            if (isCurrent() && unsettled && !(status === 503 && message.includes(batchId))) {
              retryBatchRef.current = { ...sentForm, batchId };
            }
            throw err;
          }
        }
        assertCurrent();
        setResponse({ success: true, timestamp: new Date().toISOString(), batchId: acceptedBatchId });
        setBatches(prev => [
          {
            ...sentForm,
            batchId: acceptedBatchId,
            sessionId: session,
            recipients: bulkRecipientList,
            total: totalMessages,
            stopOnError: bulkStopOnError,
            state: 'running',
          },
          ...prev,
        ]);
        return;
      }

      const sendTo = async (target: string, idempotencyKey: string): Promise<MessageResponse> => {
        assertCurrent();
        switch (messageType) {
          case 'text':
            return messageApi.sendText(session, target, content, idempotencyKey);
          case 'image':
          case 'video':
          case 'audio':
          case 'document': {
            // sendMedia unifies URL and base64 (local file) sends; base64 wins when a file is picked. The
            // backend accepts url XOR base64 and requires a mimetype for base64 (always provided here).
            const payload: SendMediaPayload = mediaFile
              ? { base64: mediaFile.base64, mimetype: mediaFile.mimetype }
              : { url: mediaUrl.trim() };
            if ((messageType === 'image' || messageType === 'video') && content) payload.caption = content;
            if (messageType === 'document' && content) payload.filename = content;
            return messageApi.sendMedia(session, target, messageType, payload, idempotencyKey);
          }
          case 'sticker': {
            const payload: SendMediaPayload = mediaFile
              ? { base64: mediaFile.base64, mimetype: mediaFile.mimetype }
              : { url: mediaUrl.trim() };
            return messageApi.sendSticker(session, target, payload, idempotencyKey);
          }
          case 'location':
            return messageApi.sendLocation(
              session,
              {
                chatId: target,
                latitude: lat,
                longitude: lng,
                ...(locationDescription.trim() ? { description: locationDescription.trim() } : {}),
                ...(locationAddress.trim() ? { address: locationAddress.trim() } : {}),
              },
              idempotencyKey,
            );
          case 'contact':
            return messageApi.sendContact(
              session,
              {
                chatId: target,
                contactName: contactName.trim(),
                contactNumber: contactNumber.trim(),
              },
              idempotencyKey,
            );
          case 'poll':
            return messageApi.sendPoll(
              session,
              {
                chatId: target,
                name: pollQuestion.trim(),
                options: pollOptionsFilled,
                ...(allowMultipleAnswers ? { allowMultipleAnswers: true } : {}),
              },
              idempotencyKey,
            );
          case 'forward': {
            // toChatId passes through as-is when it is a full chat ID; a bare number is resolved
            // through the same check-number flow as the main recipient.
            let toChatId = forwardTo.trim();
            if (!toChatId.includes('@')) {
              const digits = phoneDigits(toChatId);
              if (digits === null) throw new Error(t('messageTester.tooLong', { max: PHONE_DIGITS_MAX }));
              if (!digits) throw new Error(t('messageTester.notOnWhatsApp'));
              if (canReadContacts) {
                const resolvedTo = await contactApi.checkNumber(session, digits);
                assertCurrent();
                if (!resolvedTo.exists || !resolvedTo.whatsappId) throw new Error(t('messageTester.notOnWhatsApp'));
                toChatId = resolvedTo.whatsappId;
              } else {
                toChatId = `${digits}@c.us`;
              }
            }
            return messageApi.forward(
              session,
              {
                // An empty fromChatId defaults to the current (already resolved) recipient.
                fromChatId: forwardFrom.trim() || target,
                toChatId,
                messageId: forwardMessageId.trim(),
              },
              idempotencyKey,
            );
          }
          default:
            throw new Error(`Unsupported message type: ${messageType}`);
        }
      };

      const plan = recipientType === 'group' ? planGroupSend(selectedGroups, messageType) : null;
      if (plan?.mode === 'sequential') {
        const nextGroupKeys = new Map(sameSend(retryGroupKeysRef.current, contentForm)?.keys);
        retryGroupKeysRef.current = null;
        const outcome = await sendToGroups(
          plan.chatIds,
          async target => {
            const key = nextGroupKeys.get(target) ?? mintIdempotencyKey();
            nextGroupKeys.delete(target);
            try {
              return await sendTo(target, key);
            } catch (err) {
              if (shouldRetainRetryKey(err)) {
                nextGroupKeys.set(target, key);
              }
              throw err;
            }
          },
          isCurrent,
        );
        if (isCurrent()) {
          retryGroupKeysRef.current =
            nextGroupKeys.size > 0 ? { form: contentForm, file: mediaFile?.base64, keys: nextGroupKeys } : null;
          if (outcome && outcome.sent > 0 && outcome.sent < plan.chatIds.length) {
            const remaining = new Set([...outcome.failures.map(failure => failure.target), ...outcome.notAttempted]);
            setSelectedGroups(prev => prev.filter(id => remaining.has(id)));
          }
        }
        return;
      }

      const isGroupSingle = recipientType === 'group' && !recipientUnused;
      const file = mediaFile?.base64;
      const existingGroupKeys = new Map(sameSend(retryGroupKeysRef.current, contentForm)?.keys);
      const idempotencyKey =
        (isGroupSingle ? existingGroupKeys.get(chatId) : sameSend(retrySendKeyRef.current, sendForm)?.key) ??
        mintIdempotencyKey();
      if (isGroupSingle) {
        existingGroupKeys.delete(chatId);
        retryGroupKeysRef.current =
          existingGroupKeys.size > 0 ? { form: contentForm, file, keys: existingGroupKeys } : null;
      } else {
        retrySendKeyRef.current = null;
      }
      let result: MessageResponse;
      try {
        result = await sendTo(chatId, idempotencyKey);
      } catch (err) {
        if (isCurrent() && shouldRetainRetryKey(err)) {
          if (isGroupSingle) {
            existingGroupKeys.set(chatId, idempotencyKey);
            retryGroupKeysRef.current = { form: contentForm, file, keys: existingGroupKeys };
          } else {
            retrySendKeyRef.current = { form: sendForm, file, key: idempotencyKey };
          }
        }
        throw err;
      }
      assertCurrent();

      setResponse({
        success: typeof result.messageId === 'string',
        messageId: result.messageId,
        timestamp: result.timestamp ? new Date(result.timestamp * 1000).toISOString() : new Date().toISOString(),
      });
    } catch (err) {
      if (!isCurrent()) return;
      setResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : t('messageTester.sendFailed'),
        status: err instanceof Error ? (err as Error & { status?: number }).status : undefined,
        uncertain: isUncertainSendOutcome(err) || undefined,
      });
    } finally {
      sendingRef.current = false;
      if (!unmountedRef.current && generation === sendGenerationRef.current) setIsLoading(false);
    }
  };

  const importCsv = (text: string) => {
    try {
      const { columns, recipients, phoneColumnKey: detectedPhoneColumnKey } = csvToRecipients(text);
      setCsvColumns(columns);
      setPhoneColumnKey(detectedPhoneColumnKey);
      setBulkRecipients(recipients);
      setPreviewRecipientId(recipients[0]?.id || '');
      setAiPreview(null);
      setBulkResponse({
        success: true,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'CSV import failed.',
      });
    }
  };

  const handleCsvFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      setCsvText(text);
      importCsv(text);
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  const insertPlaceholder = (key: string) => {
    setBulkTemplate(current => `${current}${current.endsWith(' ') || current.endsWith('\n') ? '' : ' '}{{${key}}}`);
  };

  const buildAiPrompt = (row: BulkRecipient, retryReason?: string) => {
    const facts = placeholderColumns
      .map(
        column =>
          `${column.label}: ${JSON.stringify(row.fields[column.key] || '')} | token: {{${column.key}}}`,
      )
      .join('\n');
    const baseTemplate = renderTemplate(bulkTemplate, row);

    return [
      'You are writing one WhatsApp business message for one recipient.',
      'Return only the final message body. No quotes, no markdown, no explanation.',
      'Make it sound like a real person wrote it. Avoid spammy words, ALL CAPS, fake urgency, and repeated generic lines.',
      'Use only the CURRENT CSV ROW below. Never borrow, invent, or remember another name, business, city, or identity.',
      'When including a CSV value, prefer its {{token}} exactly as shown. Tokens are replaced after generation.',
      `Current CSV source row: ${row.sourceRow || 'preview'}`,
      retryReason ? `Correction required: ${retryReason}` : '',
      '',
      `User instruction: ${aiInstruction}`,
      '',
      'CSV row facts:',
      facts,
      'Mandatory: recipient-specific facts must come from the current row. Keep listed tokens unchanged when you use them.',
      '',
      'Base template or message direction:',
      baseTemplate,
    ].join('\n');
  };

  const generateAiMessage = async (row: BulkRecipient, recipientPool = bulkRecipients) => {
    await loadPuter();
    if (!window.puter?.ai?.chat) {
      throw new Error('Puter AI ready nahi hua.');
    }

    let retryReason = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await window.puter.ai.chat(buildAiPrompt(row, retryReason), {
        model: aiModel.trim() || 'gpt-4.1-mini',
        temperature: attempt === 0 ? aiTemperature : Math.min(aiTemperature, 0.35),
        max_tokens: 220,
      });
      const draft = extractAiText(response).replace(/^["']|["']$/g, '').trim();
      const text = renderTemplate(draft, row).trim();
      const foreignValue = findForeignRecipientValue(text, row, recipientPool, phoneColumnKey);
      const unresolvedPlaceholder = findUnresolvedPlaceholder(text);

      if (!text) {
        retryReason = 'Previous response was empty. Write one grounded message.';
        continue;
      }
      if (foreignValue) {
        retryReason = 'Previous response used another CSV row. Use only current-row values and tokens.';
        continue;
      }
      if (unresolvedPlaceholder) {
        retryReason = `Previous response left unresolved token ${unresolvedPlaceholder}. Use only listed tokens.`;
        continue;
      }

      return text;
    }

    throw new Error('AI personalization mismatch mila; unsafe message send nahi kiya.');
  };

  const handleAiPreview = async () => {
    setAiPreviewLoading(true);
    setBulkResponse(null);

    try {
      const text = await generateAiMessage(previewRecipient);
      setAiPreview({ recipientId: previewRecipient.id, text });
    } catch (err) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'AI preview failed.',
      });
    } finally {
      setAiPreviewLoading(false);
    }
  };

  const handleTemplateSelect = (templateId: string) => {
    setSelectedTemplateId(templateId);
    const template = bulkTemplates.find(item => item.id === templateId);
    if (!template) return;
    setBulkTemplateName(template.name);
    setBulkTemplate(template.body);
  };

  const handleSaveTemplate = async () => {
    if (!session || !bulkTemplateName.trim() || !bulkTemplate.trim()) return;
    setSavingTemplate(true);

    try {
      const payload = { name: bulkTemplateName.trim(), body: bulkTemplate };
      const saved = selectedTemplateId
        ? await templateApi.update(session, selectedTemplateId, payload)
        : await templateApi.create(session, payload);
      const templates = await templateApi.list(session);
      setBulkTemplates(templates);
      setSelectedTemplateId(saved.id);
      setBulkResponse({
        success: true,
        timestamp: new Date().toISOString(),
        messageId: saved.id,
      });
    } catch (err) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'Template save failed.',
      });
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleBulkSend = async () => {
    if (!session || !bulkTemplate.trim()) return;

    const candidates = bulkRecipients
      .map(row => ({
        row: snapshotRecipient(row),
        normalizedNumber: normalizePhone(getRecipientPhone(row, phoneColumnKey), defaultCountryCode),
      }))
      .filter(item => item.normalizedNumber.length >= 10);

    if (candidates.length === 0) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: 'Valid recipient nahi mila. CSV me country code ke saath number rakho, ya 10 digit local number + default country code use karo.',
      });
      return;
    }

    if (candidates.length > BULK_MESSAGE_LIMIT) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: `Ek run me max ${BULK_MESSAGE_LIMIT} messages allow hain. CSV ko smaller chunks me bhejo.`,
      });
      return;
    }

    const duplicates = findDuplicateRecipientNumbers(candidates);
    if (duplicates.length > 0) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: `Duplicate numbers mile: ${duplicates.slice(0, 5).join('; ')}. CSV me har number ki sirf ek row rakho.`,
      });
      return;
    }

    const unresolvedTemplate = candidates
      .map(({ row }) => ({ row, token: findUnresolvedPlaceholder(renderTemplate(bulkTemplate, row)) }))
      .find(item => item.token);
    if (unresolvedTemplate?.token) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: `${unresolvedTemplate.token} CSV row ${unresolvedTemplate.row.sourceRow || '?'} me resolve nahi hua. Template ya CSV header fix karo.`,
      });
      return;
    }

    const recipientPool = candidates.map(candidate => candidate.row);
    cancelBulkRunRef.current = false;
    setBulkLoading(true);
    setBulkBatch(null);
    setBulkResponse(null);

    try {
      if (aiEnabled) {
        const batchId = `local_ai_${Date.now()}`;
        let sent = 0;
        let failed = 0;
        let stoppedOnError = false;

        setBulkBatch({
          batchId,
          status: 'processing',
          progress: {
            total: candidates.length,
            sent: 0,
            failed: 0,
            pending: candidates.length,
            cancelled: 0,
          },
          results: [],
          startedAt: new Date().toISOString(),
        });

        for (let index = 0; index < candidates.length; index += 1) {
          if (cancelBulkRunRef.current) break;

          const { row, normalizedNumber } = candidates[index];
          setBulkStage(`Checking ${index + 1}/${candidates.length}: ${normalizedNumber}`);

          try {
            let chatId = row.whatsappId;

            if (resolveBeforeSend || !chatId) {
              const resolved = await contactApi.checkNumber(session, normalizedNumber);
              if (!resolved.exists || !resolved.whatsappId) {
                throw new Error('Number WhatsApp par registered nahi hai.');
              }
              assertResolvedRecipient(normalizedNumber, resolved.number, resolved.whatsappId);
              chatId = resolved.whatsappId;
            }

            setBulkRecipients(current =>
              current.map(item => (item.id === row.id ? { ...item, whatsappId: chatId, status: 'resolved', error: '' } : item)),
            );

            setBulkStage(`AI writing ${index + 1}/${candidates.length}: ${normalizedNumber}`);
            let messageText = '';
            try {
              messageText = await generateAiMessage(row, recipientPool);
            } catch (err) {
              if (!aiFallbackToTemplate) throw err;
              messageText = renderTemplate(bulkTemplate, row);
              setBulkRecipients(current =>
                current.map(item =>
                  item.id === row.id ? { ...item, error: 'AI failed, template fallback used.' } : item,
                ),
              );
            }

            if (cancelBulkRunRef.current) break;

            setBulkStage(`Sending ${index + 1}/${candidates.length}: ${normalizedNumber}`);
            const result = await messageApi.sendText(session, chatId, messageText);
            sent += 1;

            setBulkRecipients(current =>
              current.map(item => (item.id === row.id ? { ...item, whatsappId: chatId, status: 'sent', error: '' } : item)),
            );
            setBulkBatch(current =>
              current
                ? {
                    ...current,
                    progress: {
                      ...current.progress,
                      sent,
                      failed,
                      pending: Math.max(candidates.length - sent - failed, 0),
                    },
                    results: [
                      ...(current.results || []),
                      {
                        chatId,
                        status: 'sent',
                        messageId: result.messageId,
                        timestamp: result.timestamp
                          ? new Date(result.timestamp * 1000).toISOString()
                          : new Date().toISOString(),
                      },
                    ],
                  }
                : current,
            );
          } catch (err) {
            failed += 1;
            const error = err instanceof Error ? err.message : 'Send failed.';
            const antiBanBlocked = /\[baileys-antiban\]|Message blocked|Warm-up limit/i.test(error);

            setBulkRecipients(current =>
              current.map(item => (item.id === row.id ? { ...item, status: 'failed', error } : item)),
            );
            setBulkBatch(current =>
              current
                ? {
                    ...current,
                    progress: {
                      ...current.progress,
                      sent,
                      failed,
                      pending: Math.max(candidates.length - sent - failed, 0),
                    },
                    results: [
                      ...(current.results || []),
                      {
                        chatId: normalizedNumber,
                        status: 'failed',
                        error,
                        timestamp: new Date().toISOString(),
                      },
                    ],
                  }
                : current,
            );

            if (antiBanBlocked || stopOnError) {
              stoppedOnError = true;
              if (antiBanBlocked) {
                setBulkStage('Anti-ban limit reached. Stopping run to protect the account.');
              }
              break;
            }
          }

          if (index < candidates.length - 1 && !cancelBulkRunRef.current) {
            const delay = calculateFrontendDelay(bulkDelay, randomizeDelay);
            setBulkStage(`Waiting ${Math.round(delay / 1000)}s before next message`);
            await wait(delay);
          }
        }

        const cancelled = cancelBulkRunRef.current;
        const cancelledCount = cancelled || stoppedOnError ? Math.max(candidates.length - sent - failed, 0) : 0;
        const status = cancelled ? 'cancelled' : stoppedOnError || (sent === 0 && failed > 0) ? 'failed' : 'completed';

        setBulkBatch(current =>
          current
            ? {
                ...current,
                status,
                progress: {
                  ...current.progress,
                  sent,
                  failed,
                  pending: 0,
                  cancelled: cancelledCount,
                },
                completedAt: new Date().toISOString(),
              }
            : current,
        );
        setBulkResponse({
          success: !stoppedOnError && sent > 0,
          timestamp: new Date().toISOString(),
          messageId: batchId,
          error: sent > 0 ? undefined : 'AI sequential run me koi message send nahi hua.',
        });
        return;
      }

      const messages: BulkMessageItem[] = [];

      for (let index = 0; index < candidates.length; index += 1) {
        const { row, normalizedNumber } = candidates[index];
        setBulkStage(`Checking ${index + 1}/${candidates.length}: ${normalizedNumber}`);

        try {
          let chatId = row.whatsappId;

          if (resolveBeforeSend || !chatId) {
            const resolved = await contactApi.checkNumber(session, normalizedNumber);
            if (!resolved.exists || !resolved.whatsappId) {
              setBulkRecipients(current =>
                current.map(item =>
                  item.id === row.id
                    ? { ...item, status: 'failed', error: 'Number WhatsApp par registered nahi hai.' }
                    : item,
                ),
              );
              continue;
            }
            assertResolvedRecipient(normalizedNumber, resolved.number, resolved.whatsappId);
            chatId = resolved.whatsappId;
          }

          setBulkRecipients(current =>
            current.map(item => (item.id === row.id ? { ...item, whatsappId: chatId, status: 'resolved', error: '' } : item)),
          );

          messages.push({
            chatId,
            type: 'text',
            content: { text: bulkTemplate },
            variables: {
              ...row.fields,
              number: normalizedNumber,
            },
          });
        } catch (err) {
          setBulkRecipients(current =>
            current.map(item =>
              item.id === row.id
                ? { ...item, status: 'failed', error: err instanceof Error ? err.message : 'Number check failed.' }
                : item,
            ),
          );
        }
      }

      if (messages.length === 0) {
        setBulkResponse({
          success: false,
          timestamp: new Date().toISOString(),
          error: 'Koi WhatsApp-valid recipient nahi mila.',
        });
        return;
      }

      setBulkStage(`Starting batch for ${messages.length} messages`);
      const result = await messageApi.sendBulk(session, {
        messages,
        options: {
          delayBetweenMessages: bulkDelay,
          randomizeDelay,
          stopOnError,
        },
      });

      setBulkBatch({
        batchId: result.batchId,
        status: result.status,
        progress: {
          total: result.totalMessages,
          sent: 0,
          failed: 0,
          pending: result.totalMessages,
          cancelled: 0,
        },
      });
      setBulkResponse({
        success: true,
        timestamp: new Date().toISOString(),
        messageId: result.batchId,
      });
    } catch (err) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'Bulk send failed.',
      });
    } finally {
      setBulkStage('');
      setBulkLoading(false);
    }
  };

  const handleCancelBatch = async () => {
    if (!session || !bulkBatch?.batchId) return;

    if (isLocalBatch(bulkBatch.batchId)) {
      cancelBulkRunRef.current = true;
      setBulkStage('Stopping after current message');
      return;
    }

    try {
      const next = await messageApi.cancelBatch(session, bulkBatch.batchId);
      setBulkBatch(next);
    } catch (err) {
      setBulkResponse({
        success: false,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : 'Cancel failed.',
      });
    }
  };`n
  if (loadingSessions) {
    return (
      <div
        className="message-tester"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  const batchDone =
    bulkBatch && bulkBatch.progress.total > 0
      ? bulkBatch.progress.sent + bulkBatch.progress.failed + bulkBatch.progress.cancelled
      : 0;
  const batchPercent = bulkBatch?.progress.total ? Math.round((batchDone / bulkBatch.progress.total) * 100) : 0;

  return (
    <div className="message-tester">
      <PageHeader title={t('messageTester.title')} subtitle={t('messageTester.subtitle')} />

      {riskStatus && (
        <div className="batch-panel" role="status">
          <div className="batch-title"><span>Local protection: {riskStatus.riskState.toUpperCase()}</span><span>Account {riskStatus.accountIdentity}</span></div>
          <div className="batch-grid">
            <span>Warm-up: Day {riskStatus.warmupDay}/{riskStatus.warmupDays}</span>
            <span>Today: {riskStatus.dailySentCount}</span>
            <span>New contacts: {riskStatus.dailyNewContactCount}/{riskStatus.dailyNewContactLimit}</span>
            <span>Hourly: {riskStatus.hourlyNewContactCount}/{riskStatus.hourlyNewContactLimit}</span>
          </div>
          {riskStatus.cooldownUntil && <div>Cooldown until: {new Date(riskStatus.cooldownUntil).toLocaleString()}</div>}
        </div>
      )}

      <div className="mode-switch" role="tablist" aria-label="Message mode">
        <button type="button" className={mode === 'single' ? 'active' : ''} onClick={() => setMode('single')}>
          <Send size={16} />
          Single
        </button>
        <button type="button" className={mode === 'bulk' ? 'active' : ''} onClick={() => setMode('bulk')}>
          <ListChecks size={16} />
          Bulk CSV
        </button>
      </div>

      <div className="tester-panels">
        <div className="compose-panel">
          {mode === 'single' ? (
            <>
              <h2>{t('messageTester.compose')}</h2>

              <div className="form-group">
                <label>{t('messageTester.session')}</label>
                <select value={session} onChange={e => setSession(e.target.value)}>
                  {sessions.length === 0 && <option value="">{t('messageTester.noReadySessions')}</option>}
                  {sessions.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.phone || t('messageTester.sessionOptionPhoneNone')})
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label>{t('messageTester.recipientType')}</label>
                <div className="toggle-group">
                  <button
                    type="button"
                    className={recipientType === 'personal' ? 'active' : ''}
                    onClick={() => setRecipientType('personal')}
                  >
                    {t('messageTester.personal')}
                  </button>
                  <button
                    type="button"
                    className={recipientType === 'group' ? 'active' : ''}
                    onClick={() => setRecipientType('group')}
                  >
                    {t('messageTester.group')}
                  </button>
                </div>
              </div>

              <div className="form-group">
                <label>
                  {recipientType === 'group' ? t('messageTester.selectGroup') : t('messageTester.recipientPhone')}
                </label>
                {recipientType === 'group' ? (`n                  <>
                    <select
                      value={selectedGroup}
                      onChange={e => setSelectedGroup(e.target.value)}
                      disabled={loadingGroups || groups.length === 0}
                    >
                      {loadingGroups && <option value="">{t('messageTester.loadingGroups')}</option>}
                      {!loadingGroups && groups.length === 0 && (
                        <option value="">{t('messageTester.noGroupsFound')}</option>
                      )}
                      {groups.map(g => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                    <span className="hint">{t('messageTester.selectGroupHint')}</span>
                  </>
                ) : response.uncertain ? (
                  <>
                    <AlertCircle size={20} />
                    <span>{t('messageTester.uncertainLabel')}</span>
                  </>
                ) : (
                  <>
                    <input
                      type="text"
                      value={recipient}
                      onChange={e => setRecipient(e.target.value)}
                      placeholder="+62812345678"
                    />
                    <span className="hint">{t('messageTester.phoneHint')}</span>
                  </>
                )}
                {/* `<code>` earns both halves from index.css with no new rule: a monospace face, and the
                    LTR isolation that stops the bidi algorithm reordering the number against an RTL label
                    (ar/he). The `.mono` class only carries the second — its monospacing lives on compound
                    selectors like `.detail-value.mono`, which a bare span never matches. */}
                {response.status !== undefined && <code>HTTP {response.status}</code>}
              </div>

              <div className="form-group">
                <label>{t('messageTester.messageType')}</label>
                <div className="toggle-group">
                  {messageTypes.map(type => (
                    <button
                      type="button"
                      key={type}
                      className={messageType === type ? 'active' : ''}
                      onClick={() => setMessageType(type)}
                    >
                      {t(`messageTester.types.${type}`)}
                    </button>
                  ))}
                </div>
              </div>

              {messageType === 'text' ? (
                <div className="form-group">
                  <label>{t('messageTester.messageContent')}</label>
                  <textarea
                    value={content}
                    onChange={e => setContent(e.target.value)}
                    placeholder={t('messageTester.messagePlaceholder')}
                    rows={5}
                  />
                </div>
              ) : (
                <>
                  <div className="form-group">
                    <label>{t('messageTester.mediaUrl')}</label>
                    <input
                      type="text"
                      value={mediaUrl}
                      onChange={e => setMediaUrl(e.target.value)}
                      placeholder="https://example.com/file.jpg"
                    />`n                  </div>
                  {messageType !== 'audio' && (
                    <div className="form-group">
                      <label>
                        {messageType === 'document' ? t('messageTester.filename') : t('messageTester.caption')} (
                        {t('common.optional')})
                      </label>
                      <input
                        type="text"
                        value={content}
                        onChange={e => setContent(e.target.value)}
                        placeholder={
                          messageType === 'document'
                            ? t('messageTester.filenamePlaceholder')
                            : t('messageTester.captionPlaceholder')
                        }
                      />
                    </div>
                  )}
                </>
              )}

              <button
                type="button"
                className="send-btn"
                onClick={handleSend}
                disabled={!canWrite || isLoading || !session || (recipientType === 'group' ? !selectedGroup : !recipient)}
              >
                {isLoading ? <Loader2 className="animate-spin" size={18} /> : <Send size={18} />}
                {isLoading ? t('messageTester.sending') : canWrite ? t('messageTester.send') : t('messageTester.viewOnly')}
              </button>
            </>
          ) : (
            <>
              <h2>Bulk Composer</h2>

              <div className="form-group">
                <label>{t('messageTester.session')}</label>
                <select value={session} onChange={e => setSession(e.target.value)}>
                  {sessions.length === 0 && <option value="">{t('messageTester.noReadySessions')}</option>}
                  {sessions.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.phone || t('messageTester.sessionOptionPhoneNone')})
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label>CSV Import</label>
                <div className="csv-actions">
                  <label className="file-picker">
                    <Upload size={16} />
                    Import CSV
                    <input type="file" accept=".csv,text/csv" onChange={handleCsvFile} />
                  </label>
                  <button type="button" className="secondary-btn" onClick={() => importCsv(csvText)}>
                    <FileText size={16} />
                    Parse
                  </button>
                </div>
                <textarea value={csvText} onChange={e => setCsvText(e.target.value)} rows={5} />
                <span className="hint">
                  CSV headers kuch bhi ho sakte hain. Import ke baad placeholders headers se banenge.
                </span>
              </div>

              <div className="form-row">
                <div className="form-group">
                  <label>Phone Column</label>
                  <select value={phoneColumnKey} onChange={e => setPhoneColumnKey(e.target.value)}>
                    {placeholderColumns.map(column => (
                      <option key={column.key} value={column.key}>
                        {column.label} ({`{{${column.key}}}`})
                      </option>
                    ))}
                  </select>
                  <span className="hint">Is column se WhatsApp number read hoga.</span>
                </div>
                <div className="form-group">
                  <label>Default Country Code</label>
                  <input value={defaultCountryCode} onChange={e => setDefaultCountryCode(e.target.value)} />
                </div>
              </div>

              <div className="form-row">
                <div className="form-group">
                  <label>Delay</label>
                  <input
                    type="number"
                    min={1000}
                    max={60000}
                    step={500}
                    value={bulkDelay}
                    onChange={e => setBulkDelay(Number(e.target.value))}
                  />
                  <span className="hint">Milliseconds between messages</span>
                </div>
                <div className="form-group">
                  <label>AI Model</label>
                  <input value={aiModel} onChange={e => setAiModel(e.target.value)} disabled={!aiEnabled} />
                  <span className="hint">Example: gpt-4.1-mini</span>
                </div>
              </div>

              <div className="form-group">
                <label>Saved Template</label>
                <select value={selectedTemplateId} onChange={e => handleTemplateSelect(e.target.value)}>
                  <option value="">New template</option>
                  {bulkTemplates.map(template => (
                    <option key={template.id} value={template.id}>
                      {template.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label>Template Name</label>
                <input value={bulkTemplateName} onChange={e => setBulkTemplateName(e.target.value)} />
              </div>

              <div className="form-group">
                <label>Message Template</label>
                <div className="placeholder-row">
                  {placeholderColumns.map(column => (
                    <button type="button" key={column.key} onClick={() => insertPlaceholder(column.key)} title={column.label}>
                      {`{{${column.key}}}`}
                    </button>
                  ))}
                </div>
                <textarea value={bulkTemplate} onChange={e => setBulkTemplate(e.target.value)} rows={7} />
              </div>

              <div className={`ai-box ${aiEnabled ? 'enabled' : ''}`}>
                <label className="ai-toggle">
                  <input type="checkbox" checked={aiEnabled} onChange={e => setAiEnabled(e.target.checked)} />
                  <span>
                    <Sparkles size={16} />
                    AI enable
                  </span>
                </label>

                {aiEnabled && (
                  <>
                    <div className="form-group">
                      <label>AI Instruction</label>
                      <textarea
                        value={aiInstruction}
                        onChange={e => setAiInstruction(e.target.value)}
                        rows={4}
                        placeholder="Kis tone, language, offer, CTA aur style me message chahiye..."
                      />
                      <span className="hint">
                        AI har CSV row ke fields se unique message banayega. Template base direction ki tarah use hoga.
                      </span>
                    </div>

                    <div className="form-row">
                      <div className="form-group">
                        <label>Creativity</label>
                        <input
                          type="number"
                          min={0}
                          max={1.2}
                          step={0.05}
                          value={aiTemperature}
                          onChange={e => setAiTemperature(Number(e.target.value))}
                        />
                      </div>
                      <div className="form-group ai-preview-action">
                        <label>Preview</label>
                        <button type="button" className="secondary-btn" onClick={handleAiPreview} disabled={aiPreviewLoading}>
                          {aiPreviewLoading ? <Loader2 className="animate-spin" size={16} /> : <Sparkles size={16} />}
                          Generate AI Preview
                        </button>
                      </div>
                    </div>

                    <label className="inline-check">
                      <input
                        type="checkbox"
                        checked={aiFallbackToTemplate}
                        onChange={e => setAiFallbackToTemplate(e.target.checked)}
                      />
                      AI fail ho to template fallback use karo
                    </label>
                  </>
                )}
              </div>

              <div className="bulk-options">
                <label>
                  <input
                    type="checkbox"
                    checked={resolveBeforeSend}
                    onChange={e => setResolveBeforeSend(e.target.checked)}
                  />
                  Check WhatsApp numbers before sending
                </label>
                <label>
                  <input type="checkbox" checked={randomizeDelay} onChange={e => setRandomizeDelay(e.target.checked)} />
                  Randomize delay
                </label>
                <label>
                  <input type="checkbox" checked={stopOnError} onChange={e => setStopOnError(e.target.checked)} />
                  Stop batch on first error
                </label>
              </div>

              <div className="bulk-button-row">
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={handleSaveTemplate}
                  disabled={!canWrite || savingTemplate || !session || !bulkTemplateName.trim() || !bulkTemplate.trim()}
                >
                  {savingTemplate ? <Loader2 className="animate-spin" size={16} /> : <Save size={16} />}
                  Save Template
                </button>
                <button
                  type="button"
                  className="send-btn"
                  onClick={handleBulkSend}
                  disabled={!canWrite || bulkLoading || !session || recipientStats.valid === 0 || !bulkTemplate.trim()}
                >
                  {bulkLoading ? <Loader2 className="animate-spin" size={18} /> : <Send size={18} />}
                  {bulkLoading ? bulkStage || 'Preparing...' : canWrite ? 'Start Bulk Send' : t('messageTester.viewOnly')}
                </button>
              </div>
            </>
          )}
        </div>

        <div className="response-panel">
          {mode === 'single' ? (
            <>
              <h2>{t('messageTester.responseTitle')}</h2>

              {response ? (
                <>
                  <div className={`response-status ${response.success ? 'success' : 'error'}`}>
                    {response.success ? (
                      <>
                        <CheckCircle size={20} />
                        <span>{t('messageTester.successLabel')}</span>
                      </>
                    ) : (
                      <>
                        <XCircle size={20} />
                        <span>{t('messageTester.failedLabel')}</span>
                      </>
                    )}
                  </div>

                  <div className="response-details">
                    <div className="detail-row">
                      <span className="detail-label">{t('messageTester.response.timestamp')}</span>
                      <span className="detail-value">{response.timestamp}</span>
                    </div>
                    {response.messageId && (
                      <div className="detail-row">
                        <span className="detail-label">{t('messageTester.response.messageId')}</span>
                        <span className="detail-value mono">{response.messageId}</span>
                      </div>
                    )}
                    {response.error && (
                      <div className="detail-row">
                        <span className="detail-label">{t('messageTester.response.error')}</span>
                        <span className="detail-value" style={{ color: '#DC2626' }}>
                          {response.error}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="response-json">
                    <pre>{JSON.stringify(response, null, 2)}</pre>
                  </div>
                </>
              ) : (
                <div className="response-empty">
                  <p>{t('messageTester.responseEmpty')}</p>
                </div>
              )}
            </>
          ) : (
            <>
              <h2>Bulk Preview</h2>

              <div className="bulk-stats">
                <div>
                  <strong>{recipientStats.total}</strong>
                  <span>Imported</span>
                </div>
                <div>
                  <strong>{recipientStats.valid}</strong>
                  <span>Valid</span>
                </div>
                <div>
                  <strong>{recipientStats.invalid}</strong>
                  <span>Needs fix</span>
                </div>
              </div>

              <div className="preview-toolbar">
                <label>
                  <Eye size={16} />
                  Preview row
                </label>
                <select value={previewRecipientId} onChange={e => setPreviewRecipientId(e.target.value)}>
                  {bulkRecipients.length === 0 && <option value="">Sample preview</option>}
                  {bulkRecipients.map(row => (
                    <option key={row.id} value={row.id}>
                      {getRecipientLabel(row, csvColumns)} - {normalizePhone(getRecipientPhone(row, phoneColumnKey), defaultCountryCode)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="whatsapp-preview">
                <div className="preview-meta">
                  <span>{getRecipientLabel(previewRecipient, placeholderColumns)}</span>
                  <span>{normalizePhone(getRecipientPhone(previewRecipient, phoneColumnKey), defaultCountryCode)}</span>
                </div>
                <div className="message-bubble">{renderedPreview}</div>
              </div>

              {bulkRecipients.length > 0 && (
                <div className="recipient-table">
                  <div className="recipient-table-head">
                    <span>Recipient</span>
                    <span>Phone</span>
                    <span>Status</span>
                  </div>
                  {bulkRecipients.slice(0, 8).map(row => (
                    <div className="recipient-row" key={row.id}>
                      <span>{getRecipientLabel(row, csvColumns)}</span>
                      <span>{normalizePhone(getRecipientPhone(row, phoneColumnKey), defaultCountryCode)}</span>
                      <span className={`recipient-status ${row.status || 'ready'}`}>{row.error || row.status || 'ready'}</span>
                    </div>
                  ))}
                  {bulkRecipients.length > 8 && <div className="table-more">+{bulkRecipients.length - 8} more rows</div>}
                </div>
              )}

              {bulkBatch && (
                <div className="batch-panel">
                  <div className="batch-title">
                    <span>Batch {bulkBatch.status}</span>
                    {!isTerminalBatch(bulkBatch.status) && (
                      <button type="button" onClick={handleCancelBatch}>
                        Cancel
                      </button>
                    )}
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${batchPercent}%` }} />
                  </div>
                  <div className="batch-grid">
                    <span>Sent: {bulkBatch.progress.sent}</span>
                    <span>Failed: {bulkBatch.progress.failed}</span>
                    <span>Pending: {bulkBatch.progress.pending}</span>
                    <span>{batchPercent}%</span>
                  </div>
                  {!isTerminalBatch(bulkBatch.status) && !isLocalBatch(bulkBatch.batchId) && (
                    <button
                      type="button"
                      className="secondary-btn refresh-btn"
                      onClick={async () => {
                        if (!isLocalBatch(bulkBatch.batchId)) {
                          setBulkBatch(await messageApi.getBatchStatus(session, bulkBatch.batchId));
                        }
                      }}
                    >
                      <RefreshCw size={16} />
                      Refresh
                    </button>
                  )}
                </div>
              )}

              {bulkResponse && (
                <div className={`response-status ${bulkResponse.success ? 'success' : 'error'}`}>
                  {bulkResponse.success ? <CheckCircle size={20} /> : <XCircle size={20} />}
                  <span>{bulkResponse.error || (bulkResponse.messageId ? `ID: ${bulkResponse.messageId}` : 'Ready')}</span>
                </div>
              )}
            </>`n          )}
        </div>
      </div>
    </div>
  );
}
