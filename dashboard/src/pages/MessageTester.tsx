import { Fragment, useState, useEffect, useMemo, useRef, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Send, CheckCircle, XCircle, Loader2, Upload, X, Plus, AlertCircle, Copy } from 'lucide-react';
import {
  messageApi,
  contactApi,
  type SendMediaPayload,
  type MessageResponse,
  type BatchMessageResult,
  type BatchStatus,
  type BatchStatusResponse,
} from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useDeniedPermissions, useRole } from '../hooks/useRole';
import { useSessionsQuery, useSessionGroupsQuery, useTemplatesQuery } from '../hooks/queries';
import { parseBulkRecipients, BULK_MAX_RECIPIENTS, BULK_RECIPIENTS_FILE_MAX_BYTES } from '../utils/bulkRecipients';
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
import { groupLabel, isGatewayRefusal, planGroupSend } from '../utils/groupSelection';
import { normalizePhoneDigits } from '../utils/phone';
import { sendSequentially } from '../utils/sendSequentially';
import { keepsSameKey } from '../utils/authLifecycle';
import { copyToClipboard } from '../utils/clipboard';
import { placeholderTokens, renderTemplateText, type SlashTemplate } from '../utils/templateSlash';
import { isUncertainSendOutcome, mintIdempotencyKey, shouldRetainRetryKey } from '../utils/composerSend';
import './MessageTester.css';
import { MEDIA_UPLOAD_MAX_BYTES } from '../utils/mediaUpload';

interface ApiResponse {
  success: boolean;
  messageId?: string;
  /** Bulk sends return 202 + a batch instead of a messageId; the panel polls its progress. */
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

const GROUP_SEND_DELAY_MS = 3000;

const messageTypes = [
  'text',
  'image',
  'video',
  'audio',
  'document',
  'location',
  'contact',
  'sticker',
  'poll',
  'forward',
  'bulk',
] as const;

// The types that share the media upload/URL block (base64 XOR url + mimetype).
const mediaMessageTypes: readonly string[] = ['image', 'video', 'audio', 'document', 'sticker'];
// The types that send the text field, which they share: what it holds stays there when the type changes.
const textMessageTypes: readonly string[] = ['text', 'image', 'video', 'document', 'bulk'];

// The gateway's @MaxLength bounds on the single-send bodies. A multi-group send repeats one body per group,
// so a body over any of them would be refused once per group.
const MESSAGE_TEXT_MAX_LENGTH = 4096;
const MEDIA_FILENAME_MAX_LENGTH = 255;
const LOCATION_TEXT_MAX_LENGTH = 1024;
const CONTACT_NAME_MAX_LENGTH = 255;
const CONTACT_NUMBER_MAX_LENGTH = 30;
const POLL_NAME_MAX_LENGTH = 255;
const POLL_OPTION_MAX_LENGTH = 100;

// Hint the native file picker at the right category (documents accept anything).
const mediaAccept: Record<(typeof messageTypes)[number], string> = {
  text: '*/*',
  image: 'image/*',
  video: 'video/*',
  audio: 'audio/*',
  document: '*/*',
  location: '*/*',
  contact: '*/*',
  sticker: 'image/*',
  poll: '*/*',
  forward: '*/*',
  bulk: '*/*',
};

// Fallback MIME for when the browser leaves File.type empty (some extensions). The backend requires a
// mimetype on every base64 send, so default by the selected message category.
const fallbackMime: Record<(typeof messageTypes)[number], string> = {
  text: 'text/plain',
  image: 'image/jpeg',
  video: 'video/mp4',
  audio: 'audio/mpeg',
  document: 'application/octet-stream',
  location: 'application/octet-stream',
  contact: 'application/octet-stream',
  sticker: 'image/webp',
  poll: 'application/octet-stream',
  forward: 'application/octet-stream',
  bulk: 'application/octet-stream',
};

// Batch statuses that stop the progress polling (mirrors the backend BatchStatus enum).
const TERMINAL_BATCH_STATUSES: readonly BatchStatus[] = ['completed', 'cancelled', 'failed'];

// A cancel does not take back the message that is on its way, and only a later read tells how it ended. At one read
// every 2 s these go on past the 180 s that a send on whatsapp-web.js may take by default.
const READS_AFTER_CANCEL = 100;

// A row of the results table: what the gateway reports for a recipient, 'notSent' for one a stopped batch left out, or
// 'uncertain' for the one a batch was at when it was cut off.
type BatchRow = Omit<BatchMessageResult, 'status'> & {
  status: BatchMessageResult['status'] | 'notSent' | 'uncertain';
};

// The digits of a typed number for the number check, or null past the longest phone number (E.164, 15 digits). A space
// is number formatting, so two numbers pasted with one between them read as one run, which is no number to look up.
// A leading 00 is the international exit code (no number starts with 0): dropped before measuring, as the Number
// Checker drops it.
const PHONE_DIGITS_MAX = 15;
// Whether a recipient field names anything: a digit to look up once the exit code is dropped, or an @ of a chat id as
// typed, which is how the send reads it. With neither, the number check went out as GET .../contacts/check/, which the
// gateway routes to the contact read of the id "check".
const namesRecipient = (text: string): boolean => text.includes('@') || normalizePhoneDigits(text) !== '';
const phoneDigits = (text: string): string | null => {
  const digits = normalizePhoneDigits(text);
  return digits.length > PHONE_DIGITS_MAX ? null : digits;
};

// A template as the text field holds it: a textarea reads every line break as a line feed.
const templateText = (template: SlashTemplate): string => renderTemplateText(template).replace(/\r\n?/g, '\n');

export function MessageTester() {
  const { t } = useTranslation();
  useDocumentTitle(t('messageTester.title'));
  const { canWrite } = useRole();
  const deniedPermissions = useDeniedPermissions();
  const canReadContacts = !deniedPermissions.includes('contacts:read');
  const canReadGroups = !deniedPermissions.includes('groups:read');
  const canReadMessages = !deniedPermissions.includes('messages:read');
  const availableMessageTypes = useMemo(
    () => (canReadMessages ? messageTypes : messageTypes.filter(type => type !== 'forward')),
    [canReadMessages],
  );
  const { data: allSessions = [], isLoading: loadingSessions, error: sessionsError } = useSessionsQuery();
  // A read that never produced a list is not "no ready sessions"; a failed refetch keeps the cached one.
  const sessionsFailed = !!sessionsError && allSessions.length === 0;
  const sessions = allSessions.filter(s => s.status === 'ready');
  const [session, setSession] = useState('');
  const [recipient, setRecipient] = useState('');
  const [recipientType, setRecipientType] = useState<'personal' | 'group'>('personal');
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [groupSendProgress, setGroupSendProgress] = useState<{ current: number; total: number } | null>(null);
  const [groupSendCancelling, setGroupSendCancelling] = useState(false);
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
  // Live bulk-batch progress, polled every ~2s while the batch runs (see startBatchPolling).
  const [batchStatus, setBatchStatus] = useState<BatchStatusResponse | null>(null);
  // That batch as it was sent, since the form may be edited while it runs: its recipients in order, and whether it was
  // to stop at the first failure.
  const [sentBatch, setSentBatch] = useState({ recipients: [] as string[], stopOnError: false });
  const [copyOutcome, setCopyOutcome] = useState<'copied' | 'failed' | null>(null);
  const [batchCancelling, setBatchCancelling] = useState(false);
  const cancellingBatchRef = useRef(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const batchPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const batchPollInFlightRef = useRef(false);
  // The session a running batch belongs to: the user may switch the selector mid-batch, and
  // poll/cancel must keep addressing the session the batch was created on.
  const batchSessionRef = useRef('');

  const {
    data: groups = [],
    isLoading: loadingGroups,
    isError: groupsFailed,
  } = useSessionGroupsQuery(session, canReadGroups && recipientType === 'group');

  const canUseTemplates = canWrite && !!session && !deniedPermissions.includes('templates:read');
  const templatesQuery = useTemplatesQuery(session, canUseTemplates && messageType === 'bulk');
  const templates = templatesQuery.data ?? [];
  // The template the text still ends with as it was inserted. Compared by its text, so neither another session nor an
  // edit of the saved template lets it pass for the sender's own words.
  const untouchedTemplate =
    insertedTemplate && content.trimEnd().endsWith(insertedTemplate.text) ? insertedTemplate : null;
  // Another choice takes the place of an untouched template; whatever was typed or edited stays above it.
  const insertTemplate = (id: string) => {
    const typed = content.trimEnd();
    const kept = typed.slice(0, typed.length - (untouchedTemplate?.text.length ?? 0)).trimEnd();
    const chosen = templates.find(template => template.id === id);
    const text = chosen ? templateText(chosen) : '';
    setContent([kept, text].filter(Boolean).join('\n\n'));
    setInsertedTemplate(chosen ? { id, text } : null);
  };

  useEffect(() => {
    if (!canReadGroups && recipientType === 'group') setRecipientType('personal');
  }, [canReadGroups, recipientType]);

  useEffect(() => {
    if (!canReadMessages && messageType === 'forward') setMessageType('text');
  }, [canReadMessages, messageType]);

  // Also re-picks when the chosen session leaves the ready list on a refetch: the select would show
  // the first option while every send still went to the dropped one.
  useEffect(() => {
    if (!sessions.some(s => s.id === session)) setSession(sessions[0]?.id ?? '');
  }, [sessions, session]);

  useEffect(() => {
    setSelectedGroups([]);
  }, [session, recipientType]);

  useEffect(() => () => groupSendAbort.current?.abort(), []);

  const stopBatchPolling = () => {
    if (batchPollRef.current) {
      clearInterval(batchPollRef.current);
      batchPollRef.current = null;
    }
    batchPollInFlightRef.current = false;
  };

  // Stop polling on unmount; the batch itself keeps running server-side regardless. A send-bulk still
  // in flight at unmount resolves later, so startBatchPolling must refuse to start once unmounted.
  // Reset on every mount: StrictMode runs mount, unmount, mount.
  const unmountedRef = useRef(false);
  const sendGenerationRef = useRef(0);
  const contentFingerprint = useMemo(
    () =>
      JSON.stringify([
        session,
        recipientType,
        messageType,
        content,
        mediaUrl,
        mediaFile
          ? [mediaFile.filename, mediaFile.mimetype, mediaFile.base64.length, mediaFile.base64.slice(0, 32)]
          : null,
        latitude,
        longitude,
        locationDescription,
        locationAddress,
        contactName,
        contactNumber,
        pollQuestion,
        pollOptions,
        allowMultipleAnswers,
        forwardFrom,
        forwardTo,
        forwardMessageId,
      ]),
    [
      session,
      recipientType,
      messageType,
      content,
      mediaUrl,
      mediaFile,
      latitude,
      longitude,
      locationDescription,
      locationAddress,
      contactName,
      contactNumber,
      pollQuestion,
      pollOptions,
      allowMultipleAnswers,
      forwardFrom,
      forwardTo,
      forwardMessageId,
    ],
  );
  const sendFingerprint = useMemo(
    () => JSON.stringify([contentFingerprint, recipient, selectedGroups]),
    [contentFingerprint, recipient, selectedGroups],
  );
  const bulkFingerprint = useMemo(
    () =>
      JSON.stringify([
        contentFingerprint,
        bulkRecipients,
        bulkDelay,
        bulkRandomizeDelay,
        bulkStopOnError,
        bulkMediaKind,
      ]),
    [contentFingerprint, bulkRecipients, bulkDelay, bulkRandomizeDelay, bulkStopOnError, bulkMediaKind],
  );
  const retrySendKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const retryGroupKeysRef = useRef<{ fingerprint: string; keys: Map<string, string> } | null>(null);
  const retryBatchRef = useRef<{
    fingerprint: string;
    file: { base64: string; mimetype: string; filename: string } | null;
    batchId: string;
  } | null>(null);
  useEffect(() => {
    retrySendKeyRef.current = null;
  }, [sendFingerprint]);
  useEffect(() => {
    retryGroupKeysRef.current = null;
  }, [contentFingerprint]);
  useEffect(() => {
    retryBatchRef.current = null;
  }, [bulkFingerprint, mediaFile]);
  useEffect(() => {
    if (!canReadMessages) stopBatchPolling();
  }, [canReadMessages]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      sendGenerationRef.current += 1;
      stopBatchPolling();
    };
  }, []);

  const startBatchPolling = (batchSessionId: string, batchId: string) => {
    stopBatchPolling();
    if (unmountedRef.current) return;
    let readsLeft = READS_AFTER_CANCEL;
    const timer = setInterval(async () => {
      if (batchPollInFlightRef.current) return;
      batchPollInFlightRef.current = true;
      try {
        const status = await messageApi.getBatchStatus(batchSessionId, batchId);
        // Polling was stopped (a cancel, a terminal status, a new batch, unmount) while this read
        // was in flight: its snapshot is older than what is on screen.
        if (batchPollRef.current !== timer) return;
        setBatchStatus(status);
        const awaitsLastResult = status.status === 'cancelled' && readsLeft-- > 0;
        if (TERMINAL_BATCH_STATUSES.includes(status.status) && !awaitsLastResult) stopBatchPolling();
      } catch (err) {
        if (batchPollRef.current !== timer) return;
        // A 404 (the batch or its session was deleted) or 403 (the key lost access) is permanent: stop
        // and say so. A transient failure (network blip, backend restart, 5xx, 408, 429) must not kill
        // progress tracking.
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 403) {
          stopBatchPolling();
          setBatchError(err instanceof Error ? err.message : t('messageTester.sendFailed'));
        }
      } finally {
        if (batchPollRef.current === timer) batchPollInFlightRef.current = false;
      }
    }, 2000);
    batchPollRef.current = timer;
  };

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
      setBulkRecipients(prev => (prev.trim() ? `${prev.trimEnd()}\n` : '') + text.trim());
    };
    reader.onerror = () => {
      setResponse({ success: false, timestamp: new Date().toISOString(), error: t('messageTester.fileReadError') });
    };
    reader.readAsText(file);
  };

  const handleCancelBatch = async () => {
    if (cancellingBatchRef.current || !batchStatus || !batchSessionRef.current) return;
    cancellingBatchRef.current = true;
    setBatchCancelling(true);
    setBatchError(null);
    try {
      const status = await messageApi.cancelBatch(batchSessionRef.current, batchStatus.batchId);
      setBatchStatus(prev => (prev ? { ...prev, ...status } : prev));
      // Started anew, because a read that is already under way may hold the batch as it was before the cancel.
      if (canReadMessages) startBatchPolling(batchSessionRef.current, batchStatus.batchId);
      else stopBatchPolling();
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : t('messageTester.sendFailed'));
    } finally {
      cancellingBatchRef.current = false;
      setBatchCancelling(false);
    }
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
  const bulkRecipientList = useMemo(() => parseBulkRecipients(bulkRecipients), [bulkRecipients]);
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

  // A personal recipient is only the default chat a forward is taken from, so a forward from a named chat uses none.
  const recipientUnused = messageType === 'forward' && recipientType !== 'group' && forwardFrom.trim().length > 0;

  // A new send replaces the batch on screen, so it waits for an in-flight cancel: the cancel's answer
  // would otherwise be merged into the newer batch and stop its progress polling.
  const isSendDisabled =
    !canWrite ||
    isLoading ||
    batchCancelling ||
    !session ||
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

  const handleSend = async () => {
    if (sendingRef.current || cancellingBatchRef.current) return;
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
    // An earlier batch keeps running server-side, but its polling must not overwrite this response.
    stopBatchPolling();
    setBatchStatus(null);
    setBatchError(null);

    try {
      // For a personal recipient, let the engine resolve the number to its canonical chat id rather
      // than hand-building an engine-specific JID here (#265) — also surfaces unregistered numbers.
      // Bulk carries its own recipient list, so the shared selector's target is not resolved there.
      let chatId = targetId;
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
        const reusedBatch =
          retryBatchRef.current?.fingerprint === bulkFingerprint && retryBatchRef.current.file === mediaFile
            ? retryBatchRef.current
            : null;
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
          if (reusedBatch !== null && status === 400 && message.includes(batchId)) {
            acceptedBatchId = batchId;
          } else {
            // A refused retry says nothing about the first attempt, so its ID stays until an answer names the batch.
            const unsettled = reusedBatch !== null || isUncertainSendOutcome(err);
            if (isCurrent() && unsettled && !(status === 503 && message.includes(batchId))) {
              retryBatchRef.current = { fingerprint: bulkFingerprint, file: mediaFile, batchId };
            }
            throw err;
          }
        }
        assertCurrent();
        batchSessionRef.current = session;
        setResponse({ success: true, timestamp: new Date().toISOString(), batchId: acceptedBatchId });
        setSentBatch({ recipients: bulkRecipientList, stopOnError: bulkStopOnError });
        setBatchStatus({
          batchId: acceptedBatchId,
          status: 'pending',
          progress: { total: totalMessages, sent: 0, failed: 0, pending: totalMessages, cancelled: 0 },
          results: [],
        });
        if (canReadMessages) startBatchPolling(session, acceptedBatchId);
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
        const nextGroupKeys =
          retryGroupKeysRef.current?.fingerprint === contentFingerprint
            ? new Map(retryGroupKeysRef.current.keys)
            : new Map<string, string>();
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
            nextGroupKeys.size > 0 ? { fingerprint: contentFingerprint, keys: nextGroupKeys } : null;
          if (outcome && outcome.sent > 0 && outcome.sent < plan.chatIds.length) {
            const remaining = new Set([...outcome.failures.map(failure => failure.target), ...outcome.notAttempted]);
            setSelectedGroups(prev => prev.filter(id => remaining.has(id)));
          }
        }
        return;
      }

      const isGroupSingle = recipientType === 'group';
      const existingGroupKeys =
        isGroupSingle && retryGroupKeysRef.current?.fingerprint === contentFingerprint
          ? new Map(retryGroupKeysRef.current.keys)
          : new Map<string, string>();
      const idempotencyKey = isGroupSingle
        ? (existingGroupKeys.get(chatId) ?? mintIdempotencyKey())
        : retrySendKeyRef.current?.fingerprint === sendFingerprint
          ? retrySendKeyRef.current.key
          : mintIdempotencyKey();
      if (isGroupSingle) {
        existingGroupKeys.delete(chatId);
        retryGroupKeysRef.current =
          existingGroupKeys.size > 0 ? { fingerprint: contentFingerprint, keys: existingGroupKeys } : null;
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
            retryGroupKeysRef.current = { fingerprint: contentFingerprint, keys: existingGroupKeys };
          } else {
            retrySendKeyRef.current = { fingerprint: sendFingerprint, key: idempotencyKey };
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

  const batchPercent =
    batchStatus && batchStatus.progress.total > 0
      ? Math.round(
          ((batchStatus.progress.sent + batchStatus.progress.failed + batchStatus.progress.cancelled) /
            batchStatus.progress.total) *
            100,
        )
      : 0;

  const batchEnded = batchStatus !== null && TERMINAL_BATCH_STATUSES.includes(batchStatus.status);
  // A batch that failed with recipients left, and not at the error it was to stop at, was cut off (by a restart, say).
  // The gateway cannot tell whether the message it was at by then went out.
  const batchCutOff =
    batchStatus?.status === 'failed' &&
    batchStatus.progress.pending > 0 &&
    !(sentBatch.stopOnError && batchStatus.progress.failed > 0);
  const batchRows: BatchRow[] = [];
  if (batchStatus && (batchStatus.results.length > 0 || batchEnded)) {
    const { results, progress } = batchStatus;
    batchRows.push(...results);
    // The gateway reports whom it has tried, in the order of the batch, so the rest of the list still waits or, once
    // the batch has ended, gets nothing. A batch it made shorter (one chat written in two ways is sent to once) does
    // not line up with the list, so its rest is only counted. A result is stored before it is counted, while a cancel
    // answers the newest counts without results: the further of the two says how many were tried.
    if (progress.total === sentBatch.recipients.length) {
      const status = !batchEnded ? 'pending' : batchStatus.status === 'cancelled' ? 'cancelled' : 'notSent';
      const tried = Math.max(results.length, progress.sent + progress.failed);
      batchRows.push(
        ...sentBatch.recipients
          .slice(tried)
          .map((chatId, i) => ({ chatId, status: batchCutOff && i === 0 ? 'uncertain' : status }) as const),
      );
    }
  }
  const failedRecipients = batchRows.filter(row => row.status === 'failed').map(row => row.chatId);
  const copyFailedRecipients = async () => {
    setCopyOutcome((await copyToClipboard(failedRecipients.join('\n'))) ? 'copied' : 'failed');
    setTimeout(() => setCopyOutcome(null), 2000);
  };

  const optionalInBulk = messageType === 'bulk' ? ` (${t('common.optional')})` : '';
  const mediaSourceFields = (
    <>
      <div className="form-group">
        <label htmlFor="mt-3">
          {t('messageTester.mediaUrl')}
          {optionalInBulk}
        </label>
        <input
          id="mt-3"
          type="text"
          value={mediaUrl}
          onChange={e => {
            setMediaUrl(e.target.value);
            // Typing a URL supersedes the file: drop the picked file AND any read still
            // in flight (its late onload would otherwise re-clear this URL).
            mediaReadSeq.current += 1;
            if (mediaFile) setMediaFile(null);
            if (messageType === 'bulk') {
              if (!e.target.value.trim()) setBulkMediaKindChosen(false);
              else if (!bulkMediaKindChosen) setBulkMediaKind(mediaKindFromUrl(e.target.value));
            }
          }}
          placeholder="https://example.com/file.jpg"
          disabled={!!mediaFile}
        />
        <span className="hint error" role="status">
          {mediaUrlInvalid ? t('messageTester.bulkMediaUrlInvalid') : ''}
        </span>
      </div>
      <div className="form-group">
        <label>
          {t('messageTester.uploadFile')}
          {optionalInBulk}
        </label>
        {mediaFile ? (
          <div className="file-selected">
            <span className="file-name" title={mediaFile.filename}>
              {mediaFile.filename}
            </span>
            <button type="button" className="remove-file-btn" onClick={clearMediaFile}>
              <X size={14} /> {t('messageTester.removeFile')}
            </button>
          </div>
        ) : (
          <button type="button" className="browse-btn" onClick={() => fileInputRef.current?.click()}>
            <Upload size={14} /> {t('messageTester.browse')}
          </button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          style={{ display: 'none' }}
          accept={mediaAccept[messageType]}
          onChange={handleFileChange}
        />
        {messageType === 'bulk' && (
          <span className={bulkMediaTooLarge ? 'hint error' : 'hint'} role="status">
            {bulkMediaTooLarge
              ? t('messageTester.bulkMediaTooLarge', {
                  count: bulkRecipientList.length,
                  size: formatFileSize(inlineMediaBudgetBytes(bulkRecipientList.length)),
                })
              : t('messageTester.bulkMediaHint')}
          </span>
        )}
      </div>
    </>
  );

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

  return (
    <div className="message-tester">
      <PageHeader title={t('messageTester.title')} subtitle={t('messageTester.subtitle')} />

      {sessionsFailed && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">
            {t('dashboard.loadError')}: {sessionsError.message}
          </span>
        </div>
      )}

      <div className="tester-panels">
        <div className="compose-panel">
          <h2 className="eyebrow">{t('messageTester.compose')}</h2>

          <div className="form-group">
            <label htmlFor="mt-1">{t('messageTester.session')}</label>
            <select id="mt-1" value={session} onChange={e => setSession(e.target.value)} disabled={isGroupSending}>
              {sessions.length === 0 && (
                <option value="">{t(sessionsFailed ? 'dashboard.loadError' : 'messageTester.noReadySessions')}</option>
              )}
              {sessions.map(s => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.phone || t('messageTester.sessionOptionPhoneNone')})
                </option>
              ))}
            </select>
          </div>

          {/* Bulk carries its own recipient list, so the single-recipient selector is hidden there. */}
          {messageType !== 'bulk' && (
            <>
              <div className="form-group">
                {/* A caption, not a label: it names the group, and there is no single control to bind
                    it to. The buttons are exclusive choices, so each reports its own pressed state. */}
                <span className="group-label" id="recipient-type-label">
                  {t('messageTester.recipientType')}
                </span>
                <div className="toggle-group" role="group" aria-labelledby="recipient-type-label">
                  <button
                    type="button"
                    aria-pressed={recipientType === 'personal'}
                    className={recipientType === 'personal' ? 'active' : ''}
                    onClick={() => setRecipientType('personal')}
                    disabled={isGroupSending}
                  >
                    {t('messageTester.personal')}
                  </button>
                  {canReadGroups && (
                    <button
                      type="button"
                      aria-pressed={recipientType === 'group'}
                      className={recipientType === 'group' ? 'active' : ''}
                      onClick={() => setRecipientType('group')}
                      disabled={isGroupSending}
                    >
                      {t('messageTester.group')}
                    </button>
                  )}
                </div>
              </div>

              <div className="form-group">
                {canReadGroups && recipientType === 'group' ? (
                  <>
                    <span className="group-label" id="group-picker-label">
                      {t('messageTester.selectGroup')}
                    </span>
                    <GroupPicker
                      groups={groups}
                      selectedIds={selectedGroups}
                      onChange={setSelectedGroups}
                      loading={loadingGroups}
                      loadFailed={groupsFailed}
                      limit={BULK_MAX_RECIPIENTS}
                      labelledBy="group-picker-label"
                      disabled={isGroupSending}
                    />
                    <span className="hint">
                      {messageType === 'forward'
                        ? t('messageTester.forwardUsesFirstGroup')
                        : t('messageTester.selectGroupHint')}
                    </span>
                  </>
                ) : (
                  <>
                    <label htmlFor="mt-13">{t('messageTester.recipientPhone')}</label>
                    <input
                      id="mt-13"
                      type="tel"
                      value={recipient}
                      onChange={e => setRecipient(e.target.value)}
                      placeholder="+62812345678"
                    />
                    <span className="hint">{t('messageTester.phoneHint')}</span>
                  </>
                )}
              </div>
            </>
          )}

          {/* A multi-group run sends what was on screen when it started, so the fields are locked until it
              ends or is cancelled; Cancel sits outside, so it stays usable. */}
          <fieldset className="composer-fields" disabled={isGroupSending}>
            <div className="form-group">
              <span className="group-label" id="message-type-label">
                {t('messageTester.messageType')}
              </span>
              <div className="toggle-group toggle-group-wrap" role="group" aria-labelledby="message-type-label">
                {availableMessageTypes.map(type => (
                  <button
                    key={type}
                    type="button"
                    aria-pressed={messageType === type}
                    className={messageType === type ? 'active' : ''}
                    onClick={() => {
                      // A picked file's mimetype is bound to the category active at pick time, so dropping the
                      // category would route stale bytes to the wrong send-${type} endpoint — clear it.
                      if (type !== messageType) {
                        clearMediaFile();
                        if (type === 'bulk' || messageType === 'bulk') {
                          setMediaUrl('');
                          setBulkMediaKindChosen(false);
                        }
                      }
                      setMessageType(type);
                    }}
                  >
                    {t(`messageTester.types.${type}`)}
                  </button>
                ))}
              </div>
            </div>

            {messageType === 'text' && (
              <div className="form-group">
                <label htmlFor="mt-2">{t('messageTester.messageContent')}</label>
                <textarea
                  id="mt-2"
                  value={content}
                  onChange={e => setContent(e.target.value)}
                  placeholder={t('messageTester.messagePlaceholder')}
                  rows={5}
                />
                {tooLongHint(content, MESSAGE_TEXT_MAX_LENGTH, placeholderHint)}
              </div>
            )}

            {isMediaMessageType && (
              <>
                {mediaSourceFields}
                {messageType !== 'audio' && messageType !== 'sticker' && (
                  <div className="form-group">
                    <label htmlFor="mt-14">
                      {messageType === 'document' ? t('messageTester.filename') : t('messageTester.caption')} (
                      {t('common.optional')})
                    </label>
                    <input
                      id="mt-14"
                      type="text"
                      value={content}
                      onChange={e => setContent(e.target.value)}
                      placeholder={
                        messageType === 'document'
                          ? t('messageTester.filenamePlaceholder')
                          : t('messageTester.captionPlaceholder')
                      }
                    />
                    {tooLongHint(content, mediaContentMax, placeholderHint)}
                  </div>
                )}
              </>
            )}

            {messageType === 'location' && (
              <>
                <div className="form-row">
                  <div className="form-group">
                    <label htmlFor="mt-4">{t('messageTester.locationLatitude')}</label>
                    <input
                      id="mt-4"
                      type="number"
                      step="any"
                      min={-90}
                      max={90}
                      value={latitude}
                      onChange={e => setLatitude(e.target.value)}
                      placeholder="-6.2088"
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="mt-5">{t('messageTester.locationLongitude')}</label>
                    <input
                      id="mt-5"
                      type="number"
                      step="any"
                      min={-180}
                      max={180}
                      value={longitude}
                      onChange={e => setLongitude(e.target.value)}
                      placeholder="106.8456"
                    />
                  </div>
                </div>
                <div className="form-group">
                  <label htmlFor="mt-15">
                    {t('messageTester.locationDescription')} ({t('common.optional')})
                  </label>
                  <input
                    id="mt-15"
                    type="text"
                    value={locationDescription}
                    onChange={e => setLocationDescription(e.target.value)}
                  />
                  {tooLongHint(locationDescription.trim(), LOCATION_TEXT_MAX_LENGTH)}
                </div>
                <div className="form-group">
                  <label htmlFor="mt-16">
                    {t('messageTester.locationAddress')} ({t('common.optional')})
                  </label>
                  <input
                    id="mt-16"
                    type="text"
                    value={locationAddress}
                    onChange={e => setLocationAddress(e.target.value)}
                  />
                  {tooLongHint(locationAddress.trim(), LOCATION_TEXT_MAX_LENGTH)}
                </div>
              </>
            )}

            {messageType === 'contact' && (
              <>
                <div className="form-group">
                  <label htmlFor="mt-6">{t('messageTester.contactName')}</label>
                  <input
                    id="mt-6"
                    type="text"
                    value={contactName}
                    onChange={e => setContactName(e.target.value)}
                    placeholder={t('messageTester.contactNamePlaceholder')}
                  />
                  {tooLongHint(contactName.trim(), CONTACT_NAME_MAX_LENGTH)}
                </div>
                <div className="form-group">
                  <label htmlFor="mt-7">{t('messageTester.contactNumber')}</label>
                  <input
                    id="mt-7"
                    type="tel"
                    value={contactNumber}
                    onChange={e => setContactNumber(e.target.value)}
                    placeholder="+62812345678"
                  />
                  {tooLongHint(contactNumber.trim(), CONTACT_NUMBER_MAX_LENGTH)}
                </div>
              </>
            )}

            {messageType === 'poll' && (
              <>
                <div className="form-group">
                  <label htmlFor="mt-8">{t('messageTester.pollQuestion')}</label>
                  <input
                    id="mt-8"
                    type="text"
                    value={pollQuestion}
                    onChange={e => setPollQuestion(e.target.value)}
                    placeholder={t('messageTester.pollQuestionPlaceholder')}
                  />
                  {tooLongHint(pollQuestion.trim(), POLL_NAME_MAX_LENGTH)}
                </div>
                <div className="form-group">
                  <label>{t('messageTester.pollOptions')}</label>
                  {pollOptions.map((option, index) => (
                    <Fragment key={index}>
                      <div className="poll-option-row">
                        <input
                          type="text"
                          value={option}
                          onChange={e => setPollOptions(prev => prev.map((o, i) => (i === index ? e.target.value : o)))}
                          placeholder={t('messageTester.pollOptionPlaceholder', { index: index + 1 })}
                        />
                        <button
                          type="button"
                          className="remove-option-btn"
                          onClick={() => setPollOptions(prev => prev.filter((_, i) => i !== index))}
                          disabled={pollOptions.length <= 2}
                          aria-label={t('messageTester.removeOption')}
                        >
                          <X size={14} />
                        </button>
                      </div>
                      {tooLongHint(option.trim(), POLL_OPTION_MAX_LENGTH)}
                    </Fragment>
                  ))}
                  <button
                    type="button"
                    className="add-option-btn"
                    onClick={() => setPollOptions(prev => [...prev, ''])}
                    disabled={pollOptions.length >= 12}
                  >
                    <Plus size={14} /> {t('messageTester.addOption')}
                  </button>
                  <span className="hint">{t('messageTester.pollOptionsHint')}</span>
                </div>
                <div className="form-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={allowMultipleAnswers}
                      onChange={e => setAllowMultipleAnswers(e.target.checked)}
                    />
                    {t('messageTester.allowMultipleAnswers')}
                  </label>
                </div>
              </>
            )}

            {canReadMessages && messageType === 'forward' && (
              <>
                <div className="form-group">
                  <label htmlFor="mt-17">
                    {t('messageTester.forwardFromChatId')} ({t('common.optional')})
                  </label>
                  <input
                    id="mt-17"
                    type="text"
                    dir="ltr"
                    value={forwardFrom}
                    onChange={e => setForwardFrom(e.target.value)}
                    placeholder={
                      (recipientType === 'group' ? selectedGroups[0] : recipient) ||
                      t('messageTester.forwardFromPlaceholder')
                    }
                  />
                  <span className="hint">{t('messageTester.forwardFromHint')}</span>
                </div>
                <div className="form-group">
                  <label htmlFor="mt-9">{t('messageTester.forwardToChatId')}</label>
                  <input
                    id="mt-9"
                    type="text"
                    dir="ltr"
                    value={forwardTo}
                    onChange={e => setForwardTo(e.target.value)}
                    placeholder={t('messageTester.forwardToPlaceholder')}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="mt-10">{t('messageTester.forwardMessageId')}</label>
                  <input
                    id="mt-10"
                    type="text"
                    dir="ltr"
                    value={forwardMessageId}
                    onChange={e => setForwardMessageId(e.target.value)}
                  />
                  <span className="hint">{t('messageTester.forwardMessageIdHint')}</span>
                </div>
              </>
            )}

            {messageType === 'bulk' && (
              <>
                <div className="form-group">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: '0.5rem',
                    }}
                  >
                    <label htmlFor="mt-11" style={{ marginBottom: 0 }}>
                      {t('messageTester.bulkRecipients')}
                    </label>
                    <button type="button" className="browse-btn" onClick={() => bulkFileInputRef.current?.click()}>
                      <Upload size={14} /> {t('messageTester.bulkRecipientsUpload')}
                    </button>
                    <input
                      ref={bulkFileInputRef}
                      type="file"
                      accept=".txt,.csv"
                      style={{ display: 'none' }}
                      onChange={handleBulkFileChange}
                    />
                  </div>
                  <textarea
                    id="mt-11"
                    dir="ltr"
                    value={bulkRecipients}
                    onChange={e => setBulkRecipients(e.target.value)}
                    placeholder={t('messageTester.bulkRecipientsPlaceholder')}
                    rows={4}
                  />
                  <span className="hint">
                    {t('messageTester.bulkRecipientsHint')} ·{' '}
                    {t('messageTester.bulkRecipientsCount', { count: bulkRecipientList.length })}
                  </span>
                </div>
                {canUseTemplates && (
                  <div className="form-group">
                    <label htmlFor="mt-19">
                      {t('messageTester.bulkTemplate')} ({t('common.optional')})
                    </label>
                    <select
                      id="mt-19"
                      value={untouchedTemplate?.id ?? ''}
                      onChange={e => insertTemplate(e.target.value)}
                    >
                      <option value="">
                        {templates.length > 0
                          ? t('messageTester.bulkTemplateChoose')
                          : templatesQuery.isLoading
                            ? t('common.loading')
                            : t(templatesQuery.isError ? 'templates.empty.loadErrorTitle' : 'templates.empty.title')}
                      </option>
                      {templates.map(template => (
                        <option key={template.id} value={template.id}>
                          {template.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="form-group">
                  <label htmlFor="mt-12">{t('messageTester.messageContent')}</label>
                  <textarea
                    id="mt-12"
                    value={content}
                    onChange={e => setContent(e.target.value)}
                    placeholder={t('messageTester.messagePlaceholder')}
                    rows={4}
                  />
                  <span className="hint error" role="status">
                    {bulkAudioWithText
                      ? t('messageTester.bulkAudioNoCaption')
                      : bulkCaptionTooLong
                        ? t('messageTester.bulkCaptionTooLong', {
                            max: BULK_CAPTION_MAX_LENGTH,
                            count: captionLength(content),
                          })
                        : bulkTextTooLong
                          ? t('common.fieldTooLong', { max: MESSAGE_TEXT_MAX_LENGTH, count: captionLength(content) })
                          : placeholderHint}
                  </span>
                </div>
                {mediaSourceFields}
                {bulkAttachment && (
                  <div className="form-group">
                    <span className="group-label" id="bulk-media-kind-label">
                      {t('messageTester.bulkMediaKind')}
                    </span>
                    <div
                      className="toggle-group toggle-group-wrap bulk-media-kind"
                      role="group"
                      aria-labelledby="bulk-media-kind-label"
                    >
                      {BULK_MEDIA_KINDS.map(kind => (
                        <button
                          key={kind}
                          type="button"
                          aria-pressed={bulkMediaKind === kind}
                          className={bulkMediaKind === kind ? 'active' : ''}
                          onClick={() => {
                            setBulkMediaKind(kind);
                            setBulkMediaKindChosen(true);
                          }}
                        >
                          {t(`messageTester.types.${kind}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="form-group">
                  <label htmlFor="mt-18">
                    {t('messageTester.bulkDelay')} ({t('common.optional')})
                  </label>
                  <input
                    id="mt-18"
                    type="number"
                    min={1000}
                    max={60000}
                    step={500}
                    value={bulkDelay}
                    onChange={e => setBulkDelay(e.target.value)}
                    placeholder="3000"
                  />
                  <span className="hint">{t('messageTester.bulkDelayHint')}</span>
                </div>
                <div className="form-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={bulkRandomizeDelay}
                      onChange={e => setBulkRandomizeDelay(e.target.checked)}
                    />
                    {t('messageTester.bulkRandomizeDelay')}
                  </label>
                </div>
                <div className="form-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={bulkStopOnError}
                      onChange={e => setBulkStopOnError(e.target.checked)}
                    />
                    {t('messageTester.bulkStopOnError')}
                  </label>
                </div>
              </>
            )}
          </fieldset>

          <button className="send-btn" onClick={handleSend} disabled={isSendDisabled}>
            {isLoading ? <Loader2 className="animate-spin" size={18} /> : <Send size={18} />}
            {isLoading ? t('messageTester.sending') : canWrite ? t('messageTester.send') : t('messageTester.viewOnly')}
          </button>
          <div className="group-send-status">
            <span role="status">{groupSendProgress ? t('messageTester.sendingProgress', groupSendProgress) : ''}</span>
            {isGroupSending && (
              <button
                type="button"
                className="batch-cancel-btn"
                onClick={cancelGroupSend}
                disabled={groupSendCancelling}
              >
                {groupSendCancelling ? t('messageTester.batch.cancelling') : t('common.cancel')}
              </button>
            )}
          </div>
        </div>

        <div className="response-panel">
          <h2 className="eyebrow">{t('messageTester.responseTitle')}</h2>

          {response ? (
            <>
              <div
                className={`response-status ${response.success ? 'success' : response.uncertain ? 'warning' : 'error'}`}
              >
                {response.success ? (
                  <>
                    <CheckCircle size={20} />
                    <span>{t('messageTester.successLabel')}</span>
                  </>
                ) : response.uncertain ? (
                  <>
                    <AlertCircle size={20} />
                    <span>{t('messageTester.uncertainLabel')}</span>
                  </>
                ) : (
                  <>
                    <XCircle size={20} />
                    <span>{t('messageTester.failedLabel')}</span>
                  </>
                )}
                {/* `<code>` earns both halves from index.css with no new rule: a monospace face, and the
                    LTR isolation that stops the bidi algorithm reordering the number against an RTL label
                    (ar/he). The `.mono` class only carries the second — its monospacing lives on compound
                    selectors like `.detail-value.mono`, which a bare span never matches. */}
                {response.status !== undefined && <code>HTTP {response.status}</code>}
              </div>

              {response.uncertain && (
                <div className="response-uncertain-note" role="alert">
                  {t('messageTester.sendUncertain')}
                </div>
              )}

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
                {response.batchId && (
                  <div className="detail-row">
                    <span className="detail-label">{t('messageTester.response.batchId')}</span>
                    <span className="detail-value mono">{response.batchId}</span>
                  </div>
                )}
                {response.error && (
                  <div className="detail-row">
                    <span className="detail-label">{t('messageTester.response.error')}</span>
                    <span className="detail-value" style={{ color: 'var(--error-text)' }}>
                      {response.error}
                    </span>
                  </div>
                )}
                {response.groups && (
                  <div className="detail-row">
                    <span className="detail-label">{t('messageTester.response.groups')}</span>
                    <span className="detail-value">
                      {t('messageTester.groupsSentSummary', {
                        sent: response.groups.sent,
                        total: response.groups.total,
                      })}
                    </span>
                  </div>
                )}
                {response.groups && response.groups.failures.length > 0 && (
                  <div className="detail-row group-failures">
                    <span className="detail-label">{t('messageTester.response.error')}</span>
                    <ul className="detail-value">
                      {response.groups.failures.map(failure => (
                        <li key={failure.id}>
                          <strong>{failure.name}</strong>: {failure.error}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {response.groups && response.groups.notSent > 0 && (
                  <div className="detail-row">
                    <span className="detail-label">{t('messageTester.response.notSent')}</span>
                    <span className="detail-value">
                      {response.groups.stoppedBy === 'refusal'
                        ? response.groups.refusedWith === undefined
                          ? t('messageTester.groupSendStoppedNoAnswer', { count: response.groups.notSent })
                          : t('messageTester.groupSendStopped', {
                              count: response.groups.notSent,
                              status: response.groups.refusedWith,
                            })
                        : t('messageTester.groupSendCancelled', { count: response.groups.notSent })}
                    </span>
                  </div>
                )}
              </div>

              {response.batchId && batchStatus && response.batchId === batchStatus.batchId && (
                <div className="batch-status">
                  <div className="batch-status-row">
                    <span className={`batch-badge ${batchStatus.status}`}>
                      {t(`messageTester.batch.status.${batchStatus.status}`)}
                    </span>
                    {(batchStatus.status === 'pending' || batchStatus.status === 'processing') && (
                      <button
                        type="button"
                        className="batch-cancel-btn"
                        onClick={handleCancelBatch}
                        disabled={batchCancelling}
                      >
                        {batchCancelling ? t('messageTester.batch.cancelling') : t('messageTester.batch.cancel')}
                      </button>
                    )}
                  </div>
                  {canReadMessages ? (
                    <>
                      <div className="batch-progress-bar">
                        <div className="batch-progress-fill" style={{ width: `${batchPercent}%` }} />
                      </div>
                      <div className="batch-progress-line">
                        {t(batchEnded ? 'messageTester.batch.progressEnded' : 'messageTester.batch.progress', {
                          sent: batchStatus.progress.sent,
                          failed: batchStatus.progress.failed,
                          pending: batchStatus.progress.pending,
                          notSent:
                            batchStatus.progress.pending + batchStatus.progress.cancelled - (batchCutOff ? 1 : 0),
                          total: batchStatus.progress.total,
                        })}
                      </div>
                      {batchRows.length > 0 && (
                        <div
                          className="batch-results"
                          tabIndex={0}
                          role="region"
                          aria-label={t('messageTester.batch.results')}
                        >
                          <table>
                            <thead>
                              <tr>
                                <th>{t('messageTester.batch.recipient')}</th>
                                <th>{t('common.status')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {batchRows.map((row, index) => (
                                <tr key={index}>
                                  <td>
                                    <code>{row.chatId}</code>
                                  </td>
                                  <td>
                                    {row.status === 'uncertain' ? (
                                      <span className="batch-row-uncertain">{t('messageTester.sendUncertain')}</span>
                                    ) : (
                                      <span className={`batch-badge ${row.status}`}>
                                        {t(`messageTester.batch.status.${row.status}`)}
                                      </span>
                                    )}
                                    {row.sentAt && <bdi>{new Date(row.sentAt).toLocaleTimeString()}</bdi>}
                                    {row.error && <span className="batch-row-error">{row.error.message}</span>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                      {failedRecipients.length > 0 && (
                        <button type="button" className="browse-btn" onClick={copyFailedRecipients}>
                          <Copy size={14} />
                          {copyOutcome === 'copied'
                            ? t('numberChecker.result.copied')
                            : copyOutcome === 'failed'
                              ? t('common.copyFailed')
                              : t('messageTester.batch.copyFailedRecipients')}
                        </button>
                      )}
                    </>
                  ) : (
                    <div className="batch-progress-line">{t('messageTester.batch.progressUnavailable')}</div>
                  )}
                  {batchError && <div className="batch-error">{batchError}</div>}
                </div>
              )}

              <div className="response-json">
                <pre>{JSON.stringify(response, null, 2)}</pre>
              </div>
            </>
          ) : (
            <div className="response-empty">
              <p>{t('messageTester.responseEmpty')}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
