// API Service Layer for OpenWA Dashboard
// Centralized API client with TypeScript types

import { warnIfInsecureHttpUrl } from '../utils/urlSecurity';
import type { OnboardingProgress, OnboardingUpdate } from '../utils/onboarding';

export type { OnboardingProgress, OnboardingUpdate };

// Resolve the API base URL. By default this is the same-origin relative path '/api',
// correct when the dashboard and API are served from the same origin (the default
// single-container setup). For a split-origin deployment (dashboard hosted separately
// from the API), set VITE_API_URL at build time to the API ORIGIN — e.g.
// `VITE_API_URL=https://gateway.example.com` — and the '/api' prefix is appended here.
// Previously VITE_API_URL was documented but never read, so the dashboard always called
// same-origin '/api' and a split deployment failed with "Invalid API Key" (#91).
// Exported so direct fetches (e.g. auth/validate in Login.tsx / App.tsx) honor VITE_API_URL
// too — otherwise split-origin deployments break. Empty VITE_API_URL → '/api'.
const API_ORIGIN = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');
export const API_BASE_URL = `${API_ORIGIN}/api`;
// Warn (not refuse — would break dev + TLS-terminating-proxy) when the API origin is an
// insecure http:// URL pointing at a non-localhost host (API keys sent in cleartext).
if (API_ORIGIN) warnIfInsecureHttpUrl(API_ORIGIN, 'VITE_API_URL');

// =============================================================================
// Types
// =============================================================================

export interface Session {
  id: string;
  name: string;
  status:
    | 'created'
    | 'initializing'
    | 'authenticating'
    | 'qr_ready'
    | 'ready'
    | 'disconnected'
    | 'action_required'
    | 'failed';
  /**
   * Whether the gateway holds a live engine for this session right now. The precondition the
   * lifecycle routes enforce, and not derivable from `status`: `disconnected` covers both a session
   * mid automatic-reconnect (engine present, start 400s) and one stopped through stop() (no engine).
   * Optional only because a dashboard can be served by a gateway that predates the field.
   */
  engineLoaded?: boolean;
  phone?: string | null;
  pushName?: string | null;
  lastActive?: string | null;
  createdAt: string;
  updatedAt: string;
  /** Human-readable reason carried while the status is 'failed' (terminal failure) or
   * 'action_required' (operator must intervene, e.g. acknowledge an onboarding modal). */
  lastError?: string | null;
  /**
   * A limit WhatsApp itself has placed on the account, or null when there is none. Distinct from
   * `lastError`, which describes a fault on the gateway's side of the link. Optional only because a
   * dashboard can be served by a gateway that predates the field.
   */
  restriction?: AccountRestriction | null;
}

/**
 * A restriction WhatsApp has in force on a session's account.
 *
 * `reachout_timelock` leaves the session connected and existing chats working — only starting new
 * conversations is blocked — which is why it can appear on a perfectly `ready` session. `tos_block`
 * and `proxy_block` refuse the connection itself and so cannot.
 */
export interface AccountRestriction {
  kind: 'reachout_timelock' | 'tos_block' | 'proxy_block';
  /** The engine's own token for the cause, verbatim (`TOS_BLOCK`, `BIZ_QUALITY`, …). */
  code: string;
  /** ISO timestamp when enforcement ends, when WhatsApp states one. */
  expiresAt?: string | null;
}

export interface SessionStats {
  total: number;
  /** READY (connected) sessions — same definition as /stats/overview. */
  active: number;
  ready: number;
  /** Sessions with a running engine (includes initializing/qr_ready). */
  running: number;
  disconnected: number;
  byStatus: Record<string, number>;
  memoryUsage: { heapUsed: number; heapTotal: number; rss: number };
}

export type WebhookFilterOperator = 'is' | 'isNot' | 'contains' | 'equals' | 'startsWith' | 'endsWith';

export interface WebhookFilterCondition {
  field: string;
  operator: WebhookFilterOperator;
  /** For `text` fields a string[] is an any-of keyword list (matches when any keyword matches). */
  value: string | string[] | boolean;
  caseSensitive?: boolean;
}

export interface WebhookFilters {
  conditions: WebhookFilterCondition[];
  /** How conditions combine. Defaults to 'and' (every applicable condition must match). */
  logic?: 'and' | 'or';
}

export interface Webhook {
  id: string;
  sessionId: string;
  url: string;
  events: string[];
  filters?: WebhookFilters | null;
  active: boolean;
  secret?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MessageTemplate {
  id: string;
  sessionId: string;
  name: string;
  body: string;
  header?: string | null;
  footer?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TemplatePayload {
  name: string;
  body: string;
  header?: string | null;
  footer?: string | null;
}

export interface BillingPackage {
  id: string;
  name: string;
  monthlyPrice: number;
  annualPrice: number;
  currency: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BillingInvoice {
  id: string;
  invoiceNumber: string;
  orderScope: 'device' | 'account';
  sessionId: string | null;
  sessionName: string;
  packageId: string | null;
  packageName: string;
  amount: number;
  currency: string;
  billingPeriod: string;
  status: 'unpaid' | 'paid' | 'cancelled';
  periodStart: string | null;
  periodEnd: string | null;
  paidAt: string | null;
  notes: string | null;
  vaNumber: string | null;
  vaBank: string | null;
  vaName: string | null;
  vaNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLog {
  id: string;
  action: string;
  severity: 'info' | 'warn' | 'error';
  apiKeyId?: string;
  apiKeyName?: string;
  sessionId?: string;
  sessionName?: string;
  ipAddress?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  errorMessage?: string;
  createdAt: string;
}

export interface ApiCallLog {
  id: string;
  method: string;
  path: string;
  sessionId?: string;
  callerId?: string;
  callerName?: string;
  ipAddress?: string;
  requestBody?: string;
  responseBody?: string;
  statusCode: number;
  errorMessage?: string;
  durationMs: number;
  createdAt: string;
}

export interface MessageResponse {
  messageId: string;
  timestamp: number;
}

// Mirrors the backend engine ChatKind (dashboard cannot import wa-id.ts). Classifies the
// conversation a stored message belongs to (ChatMessage.kind); there is no chat browser in
// the dashboard anymore — operators do not read user conversations.
export type ChatKind = 'individual' | 'group' | 'channel' | 'status' | 'broadcast' | 'unknown';

// Engine-neutral message types (mirrors the backend's IWhatsAppEngine MessageType). The backend
// normalizes raw engine tokens at the adapter boundary (#265/#270), so persisted rows, the
// message.received/sent payloads, and the websocket all use these values.
export const MESSAGE_TYPES = [
  'text',
  'image',
  'video',
  'audio',
  'voice',
  'document',
  'sticker',
  'location',
  'contact',
  'poll',
  'call',
  'revoked',
  'masked',
  'unknown',
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

/** Coerce an arbitrary string (e.g. a raw websocket payload field) to a known MessageType. */
export function asMessageType(value: string | undefined): MessageType {
  return (MESSAGE_TYPES as readonly string[]).includes(value ?? '') ? (value as MessageType) : 'unknown';
}

export interface ChatMessage {
  id: string;
  waMessageId?: string;
  chatId: string;
  /** Chat kind of the source conversation (present on live engine/WS payloads). */
  kind?: ChatKind;
  /**
   * Human-readable name of the message's sender. For a group this is the participant who posted
   * (their pushName/contact name); the chat view uses it to label who said what, like WhatsApp. Null
   * on legacy rows or when the engine could not resolve a name.
   */
  chatName?: string;
  /**
   * Stable sender identity for a group message: the participant JID who actually posted (`from` is
   * the group JID). Present on live/engine payloads and on rows persisted after the column was
   * added; absent on 1:1 messages, outgoing echoes, and legacy rows.
   */
  author?: string;
  from: string;
  to: string;
  body: string;
  type: MessageType;
  direction: 'incoming' | 'outgoing';
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
  timestamp?: number;
  createdAt: string;
  metadata?: {
    media?: { mimetype: string; filename?: string; data?: string; omitted?: boolean; sizeBytes?: number };
    quotedMessage?: { id: string; body: string };
    reactions?: Record<string, string>;
    call?: { video: boolean; missed: boolean };
  };
}

// Minimal contact type for the recipient picker; the backend GET /sessions/:id/contacts
// returns a Contact array; fields beyond id are optional.
export interface Contact {
  id: string;
  name?: string;
  pushName?: string;
  number?: string;
  /** Saved in the account's address book (the backend always sends it; optional for older gateways). */
  isMyContact?: boolean;
  isBlocked?: boolean;
}

// Mirrors the backend engine GroupInfo (GET /sessions/:id/groups/:groupId) — only the fields
// the dashboard reads (the Phonebook WA Group tab shows the participant count).
export interface GroupInfo {
  id: string;
  name: string;
  description?: string;
  participants: { id: string; isAdmin?: boolean; isSuperAdmin?: boolean }[];
  linkedParentJID?: string | null;
}

export interface SendMediaPayload {
  base64?: string;
  url?: string;
  mimetype?: string;
  filename?: string;
  caption?: string;
}

// Payloads below mirror the backend DTOs in src/modules/message/dto (raw bodies, no envelope).
export interface SendLocationPayload {
  chatId: string;
  latitude: number;
  longitude: number;
  description?: string;
  address?: string;
}

export interface SendContactPayload {
  chatId: string;
  contactName: string;
  contactNumber: string;
}

export interface SendPollPayload {
  chatId: string;
  name: string;
  options: string[];
  allowMultipleAnswers?: boolean;
}

export interface ForwardMessagePayload {
  fromChatId: string;
  toChatId: string;
  messageId: string;
}

// Media block of a single bulk message (BulkMediaDto — no caption; caption sits next to it).
export interface BulkMediaPayload {
  url?: string;
  base64?: string;
  mimetype?: string;
  filename?: string;
  ptt?: boolean;
}

export interface BulkMessageItem {
  chatId: string;
  type: 'text' | 'image' | 'video' | 'audio' | 'document';
  content: {
    text?: string;
    image?: BulkMediaPayload;
    video?: BulkMediaPayload;
    audio?: BulkMediaPayload;
    document?: BulkMediaPayload;
    caption?: string;
  };
  variables?: Record<string, string>;
}

export interface SendBulkPayload {
  batchId?: string;
  messages: BulkMessageItem[];
  options?: {
    delayBetweenMessages?: number;
    randomizeDelay?: boolean;
    stopOnError?: boolean;
  };
}

/** 202 response of POST send-bulk — the batch is processing asynchronously; poll getBatchStatus. */
export interface BulkBatchResponse {
  batchId: string;
  status: string;
  totalMessages: number;
  estimatedCompletionTime?: string;
  statusUrl: string;
}

export type BatchStatus = 'pending' | 'scheduled' | 'processing' | 'completed' | 'cancelled' | 'failed';

export interface BatchProgress {
  total: number;
  sent: number;
  failed: number;
  pending: number;
  cancelled: number;
  /** Total engine attempts across recipients (durable-queue retries included). */
  attempts?: number;
}

export interface BatchMessageResult {
  chatId: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled';
  messageId?: string;
  error?: { code: string; message: string };
  sentAt?: string;
  /** Engine attempts spent on this recipient (retries included). */
  attempts?: number;
  /** Duration of the successful engine call (ms). */
  durationMs?: number;
}

/** GET batch/:batchId shape; the cancel endpoint returns the same minus results/timestamps. */
export interface BatchStatusResponse {
  batchId: string;
  status: BatchStatus;
  progress: BatchProgress;
  /** Recipients still to attempt (durable queue). */
  remaining?: number;
  /** Resume cursor: index of the next recipient to attempt. */
  currentIndex?: number;
  /** Why a batch could not resume (e.g. its session was deleted); null otherwise. */
  failureReason?: string | null;
  results?: BatchMessageResult[];
  /** ISO start time for a scheduled batch (Fonnte schedule); null for immediate sends. */
  scheduledAt?: string | null;
  /** Fonnte "Type Schedule: Split" window in minutes; 0 when not split. */
  scheduleWindowMinutes?: number;
  startedAt?: string;
  completedAt?: string;
}

/** One row of GET /sessions/:id/messages/batch (newest first). */
export interface BatchSummary {
  batchId: string;
  status: BatchStatus;
  totalMessages: number;
  progress: BatchProgress;
  remaining?: number;
  currentIndex?: number;
  failureReason?: string | null;
  scheduledAt: string | null;
  scheduleWindowMinutes: number;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface HealthStatus {
  status: 'ok' | 'error';
  timestamp?: string;
  /** Running backend version (from package.json) — read live so the sidebar never shows a stale build. */
  version?: string;
  details?: {
    database?: { status: string };
    redis?: { status: string };
    queue?: { status: string };
  };
}

export interface InfraStatus {
  // `builtIn` = OpenWA's own bundled container is actually running and backing this service (live),
  // not just the saved intent — falls back to the saved flag when Docker is unavailable. (#488)
  database: { connected: boolean; type: string; host: string; builtIn: boolean };
  redis: { enabled: boolean; connected: boolean; host: string; port: number; builtIn: boolean };
  queue: {
    enabled: boolean;
    webhooks: { pending: number; completed: number; failed: number };
  };
  storage: { type: 'local' | 's3'; path?: string; bucket?: string; builtIn: boolean; s3Available?: boolean };
  engine: {
    type: string;
    headless: boolean;
    // whatsapp-web.js only: the actual WhatsApp Web build in use (distinct from the library version)
    // and how it was chosen. (#488)
    webVersion?: string | null;
    webVersionSource?: 'pinned' | 'auto' | 'native';
  };
  /**
   * Editable settings supplied by a layer above `data/.env.generated` (the container environment or a
   * project `.env`), which therefore cannot be changed from this page until that layer is. Reported by
   * the gateway rather than inferred from a running-vs-saved mismatch, because that mismatch is also
   * what an unrestarted save looks like and the two need opposite advice (#1082).
   *
   * Optional only because a dashboard can be served by a gateway that predates the field.
   */
  envPinned?: string[];
}

// Saved infrastructure config (from data/.env.generated) used to hydrate the form.
// Secrets are never returned — `*Set` flags indicate whether a value is stored.
export interface SavedConfig {
  database: {
    type: 'sqlite' | 'postgres';
    builtIn: boolean;
    host: string;
    port: string;
    username: string;
    database: string;
    schema: string;
    poolSize: number;
    sslEnabled: boolean;
    sslRejectUnauthorized: boolean;
    passwordSet: boolean;
  };
  redis: { enabled: boolean; builtIn: boolean; host: string; port: string; passwordSet: boolean };
  queue: { enabled: boolean };
  storage: {
    type: 'local' | 's3';
    builtIn: boolean;
    localPath: string;
    s3Bucket: string;
    s3Region: string;
    s3Endpoint: string;
    s3CredentialsSet: boolean;
  };
  engine: { type: string; headless: boolean; sessionDataPath: string; browserArgs: string };
}

export interface SaveConfigPayload {
  database?: {
    type: 'sqlite' | 'postgres';
    builtIn?: boolean;
    host?: string;
    port?: string;
    username?: string;
    password?: string;
    database?: string;
    schema?: string;
    poolSize?: number;
    sslEnabled?: boolean;
    sslRejectUnauthorized?: boolean;
  };
  redis?: {
    enabled?: boolean;
    builtIn?: boolean;
    host?: string;
    port?: string;
    password?: string;
  };
  queue?: {
    enabled?: boolean;
  };
  storage?: {
    type: 'local' | 's3';
    builtIn?: boolean;
    localPath?: string;
    s3Bucket?: string;
    s3Region?: string;
    s3AccessKey?: string;
    s3SecretKey?: string;
    s3Endpoint?: string;
  };
  engine?: {
    type?: string;
    headless?: boolean;
    sessionDataPath?: string;
    browserArgs?: string;
  };
}

export interface Settings {
  general: { apiBaseUrl: string; autoReconnect: boolean; debugMode: boolean };
  api: { rateLimit: number; rateLimitWindow: number; enableDocs: boolean };
  notifications: { emailEnabled: boolean; notificationEmail: string; webhookAlerts: boolean };
}

// =============================================================================
// API Client
// =============================================================================

function getAuthHeaders(): Record<string, string> {
  const token = sessionStorage.getItem('openwa_api_key');
  if (!token) return {};
  const authType = sessionStorage.getItem('openwa_auth_type');
  if (authType === 'jwt') {
    return { Authorization: `Bearer ${token}` };
  }
  return { 'X-API-Key': token };
}

function clearAuthAndRedirect(): void {
  sessionStorage.removeItem('openwa_api_key');
  sessionStorage.removeItem('openwa_auth_type');
  if (typeof window !== 'undefined') {
    window.location.assign('/');
  }
}

/** Default ceiling for a JSON/text API request — a hung server must surface as an error, not an eternal spinner. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Blob downloads/exports stream whole files, so they get the same longer ceiling the history export already used. */
export const BLOB_TIMEOUT_MS = 180_000;

/**
 * Run one request (fetch + body read) under a hard deadline. The caller's own signal (e.g. the
 * history export's AbortController) still wins: its abort propagates untouched, while a deadline
 * abort becomes a plain timeout Error callers can toast. Exported for the unit tests.
 */
export async function withRequestTimeout<T>(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } catch (err) {
    if (timedOut) {
      const timeoutError = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`) as Error & {
        code?: string;
      };
      timeoutError.code = 'REQUEST_TIMEOUT';
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/** 401 handling shared by every request flavour: drop the dead credential, bounce to login, and
 *  THROW — a promise that never settles leaves callers spinning forever with no error to show. */
function throwUnauthorized(): never {
  clearAuthAndRedirect();
  throw new Error('Session tidak valid — silakan login ulang.');
}

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`;

  // For FormData (file uploads) let the browser set multipart/form-data + boundary itself.
  const isFormData = options.body instanceof FormData;
  const headers: HeadersInit = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...getAuthHeaders(),
    ...options.headers,
  };

  return withRequestTimeout(options.signal, REQUEST_TIMEOUT_MS, async signal => {
    const response = await fetch(url, { ...options, headers, signal });

    if (response.status === 401) {
      throwUnauthorized();
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const err = new Error(error.message || `HTTP ${response.status}`) as Error & {
        status?: number;
        code?: string;
        friendlyMessage?: string;
        hint?: string;
        errorCode?: string;
      };
      err.status = response.status;
      if (typeof error.code === 'string') err.code = error.code;
      // Friendly-error catalog fields (backend adds them for known failures); the UI renders
      // friendlyMessage + hint first and keeps err.message as the technical detail.
      if (typeof error.friendlyMessage === 'string') err.friendlyMessage = error.friendlyMessage;
      if (typeof error.hint === 'string') err.hint = error.hint;
      if (typeof error.errorCode === 'string') err.errorCode = error.errorCode;
      throw err;
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json() as Promise<T>;
  });
}

/** Like {@link request} but returns the raw response text — e.g. a plugin's HTML config-UI bundle. */
async function requestText(endpoint: string): Promise<string> {
  return withRequestTimeout(undefined, REQUEST_TIMEOUT_MS, async signal => {
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
      headers: getAuthHeaders(),
      signal,
    });

    if (response.status === 401) {
      throwUnauthorized();
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const err = new Error(error.message || `HTTP ${response.status}`) as Error & {
        friendlyMessage?: string;
        hint?: string;
        errorCode?: string;
      };
      if (typeof error.friendlyMessage === 'string') err.friendlyMessage = error.friendlyMessage;
      if (typeof error.hint === 'string') err.hint = error.hint;
      if (typeof error.errorCode === 'string') err.errorCode = error.errorCode;
      throw err;
    }

    return response.text();
  });
}

/** Like {@link request} but returns a Blob — e.g. for status media downloads. */
async function requestBlob(endpoint: string, init: RequestInit = {}): Promise<Blob> {
  const url = `${API_BASE_URL}${endpoint}`;

  const headers: HeadersInit = { ...getAuthHeaders(), ...(init.headers as Record<string, string>) };

  return withRequestTimeout(init.signal, BLOB_TIMEOUT_MS, async signal => {
    const response = await fetch(url, { ...init, headers, signal });

    if (response.status === 401) {
      throwUnauthorized();
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const err = new Error(error.message || `HTTP ${response.status}`) as Error & {
        status?: number;
        friendlyMessage?: string;
        hint?: string;
        errorCode?: string;
      };
      err.status = response.status;
      if (typeof error.friendlyMessage === 'string') err.friendlyMessage = error.friendlyMessage;
      if (typeof error.hint === 'string') err.hint = error.hint;
      if (typeof error.errorCode === 'string') err.errorCode = error.errorCode;
      throw err;
    }

    return response.blob();
  });
}

// =============================================================================
// Session API
// =============================================================================

export const sessionApi = {
  list: () => request<Session[]>('/sessions'),
  get: (id: string) => request<Session>(`/sessions/${id}`),
  create: (name: string) =>
    request<Session>('/sessions', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  delete: (id: string) => request<void>(`/sessions/${id}`, { method: 'DELETE' }),
  start: (id: string) => request<Session>(`/sessions/${id}/start`, { method: 'POST' }),
  stop: (id: string) => request<Session>(`/sessions/${id}/stop`, { method: 'POST' }),
  logout: (id: string) => request<Session>(`/sessions/${id}/logout`, { method: 'POST' }),
  forceKill: (id: string) => request<Session>(`/sessions/${id}/force-kill`, { method: 'POST' }),
  getQR: (id: string) => request<{ qrCode: string; status: string }>(`/sessions/${id}/qr`),
  requestPairingCode: (id: string, phoneNumber: string) =>
    request<{ pairingCode: string; status: string }>(`/sessions/${id}/pairing-code`, {
      method: 'POST',
      body: JSON.stringify({ phoneNumber }),
    }),
  getStats: () => request<SessionStats>('/sessions/stats/overview'),
  getGroups: (id: string) =>
    request<{ id: string; name: string; linkedParentJID?: string | null }[]>(`/sessions/${id}/groups`),
  // Detailed group info incl. participants — the Phonebook WA Group tab shows the member count.
  getGroupInfo: (id: string, groupId: string) =>
    request<GroupInfo>(`/sessions/${id}/groups/${encodeURIComponent(groupId)}`),
};

// =============================================================================
// Webhook API
// =============================================================================

export const webhookApi = {
  listBySession: (sessionId: string) => request<Webhook[]>(`/sessions/${sessionId}/webhooks`),
  listAll: () => request<Webhook[]>('/webhooks'),
  get: (sessionId: string, id: string) => request<Webhook>(`/sessions/${sessionId}/webhooks/${id}`),
  create: (sessionId: string, data: { url: string; events: string[]; filters?: WebhookFilters | null }) =>
    request<Webhook>(`/sessions/${sessionId}/webhooks`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (sessionId: string, id: string, data: Partial<Webhook>) =>
    request<Webhook>(`/sessions/${sessionId}/webhooks/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: (sessionId: string, id: string) =>
    request<void>(`/sessions/${sessionId}/webhooks/${id}`, { method: 'DELETE' }),
  test: (sessionId: string, id: string) =>
    request<{ success: boolean; statusCode?: number; error?: string }>(`/sessions/${sessionId}/webhooks/${id}/test`, {
      method: 'POST',
    }),
};

// =============================================================================
// Template API
// =============================================================================

export const templateApi = {
  list: (sessionId: string) => request<MessageTemplate[]>(`/sessions/${sessionId}/templates`),
  get: (sessionId: string, id: string) => request<MessageTemplate>(`/sessions/${sessionId}/templates/${id}`),
  create: (sessionId: string, data: TemplatePayload) =>
    request<MessageTemplate>(`/sessions/${sessionId}/templates`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (sessionId: string, id: string, data: Partial<TemplatePayload>) =>
    request<MessageTemplate>(`/sessions/${sessionId}/templates/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: (sessionId: string, id: string) =>
    request<void>(`/sessions/${sessionId}/templates/${id}`, { method: 'DELETE' }),
};

// =============================================================================
// Billing API (manual billing: per-session orders + downloadable invoices)
// =============================================================================

export const billingApi = {
  listPackages: (includeInactive = false) =>
    request<BillingPackage[]>(`/billing/packages${includeInactive ? '?includeInactive=true' : ''}`),
  createPackage: (data: { name: string; monthlyPrice: number; annualPrice: number; currency?: string }) =>
    request<BillingPackage>('/billing/packages', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updatePackage: (id: string, data: Partial<BillingPackage>) =>
    request<BillingPackage>(`/billing/packages/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deletePackage: (id: string) => request<void>(`/billing/packages/${id}`, { method: 'DELETE' }),
  seedPackages: () =>
    request<BillingPackage[]>('/billing/packages/seed', {
      method: 'POST',
    }),
  createOrder: (sessionId: string, packageId: string, notes?: string) =>
    request<BillingInvoice>(`/sessions/${sessionId}/orders`, {
      method: 'POST',
      body: JSON.stringify({ packageId, notes }),
    }),
  createBillingOrder: (data: {
    scope: 'device' | 'account';
    sessionId?: string;
    packageId: string;
    durationCount?: number;
    durationUnit?: 'day' | 'week' | 'month' | 'year';
    amount?: number;
    notes?: string;
  }) =>
    request<BillingInvoice>('/billing/orders', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  listSessionOrders: (sessionId: string) => request<BillingInvoice[]>(`/sessions/${sessionId}/orders`),
  listInvoices: (params?: { sessionId?: string; status?: string; scope?: string }) => {
    const query = new URLSearchParams();
    if (params?.sessionId) query.set('sessionId', params.sessionId);
    if (params?.status) query.set('status', params.status);
    if (params?.scope) query.set('scope', params.scope);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return request<BillingInvoice[]>(`/billing/invoices${suffix}`);
  },
  getInvoice: (id: string) => request<BillingInvoice>(`/billing/invoices/${id}`),
  setInvoiceStatus: (id: string, status: 'paid' | 'cancelled', notes?: string) =>
    request<BillingInvoice>(`/billing/invoices/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status, notes }),
    }),
  downloadInvoiceBlob: (id: string) => requestBlob(`/billing/invoices/${id}/download`),
  setInvoiceVa: (
    id: string,
    payment: { vaNumber?: string | null; vaBank?: string | null; vaName?: string | null; vaNote?: string | null },
  ) =>
    request<BillingInvoice>(`/billing/invoices/${id}/payment`, {
      method: 'PATCH',
      body: JSON.stringify(payment),
    }),
  getPaymentSettings: () =>
    request<{
      id: string;
      vaNumber: string | null;
      vaBank: string | null;
      vaName: string | null;
      vaNote: string | null;
    }>('/billing/payment'),
  updatePaymentSettings: (payment: {
    vaNumber?: string | null;
    vaBank?: string | null;
    vaName?: string | null;
    vaNote?: string | null;
  }) =>
    request<{
      id: string;
      vaNumber: string | null;
      vaBank: string | null;
      vaName: string | null;
      vaNote: string | null;
    }>('/billing/payment', { method: 'PATCH', body: JSON.stringify(payment) }),
};

// =============================================================================
// Contact API
// =============================================================================

export const contactApi = {
  list: (sessionId: string) => request<Contact[]>(`/sessions/${sessionId}/contacts`),
  // One page of a session's contacts (backend caps a page at 1000) — the WA-contacts picker
  // pages through this so address books larger than one page are never truncated.
  listPage: (sessionId: string, limit: number, offset: number) =>
    request<Contact[]>(`/sessions/${sessionId}/contacts?limit=${limit}&offset=${offset}`),
};

// =============================================================================
// Audit/Logs API
// =============================================================================

export const auditApi = {
  list: (params?: { action?: string; severity?: string; limit?: number; offset?: number }) => {
    const query = new URLSearchParams();
    if (params?.action) query.set('action', params.action);
    if (params?.severity) query.set('severity', params.severity);
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.offset) query.set('offset', String(params.offset));
    const queryStr = query.toString();
    return request<{ data: AuditLog[]; total: number }>(`/audit${queryStr ? `?${queryStr}` : ''}`);
  },
  apiCallsList: (params?: {
    method?: string;
    path?: string;
    sessionId?: string;
    statusCode?: number;
    limit?: number;
    offset?: number;
  }) => {
    const query = new URLSearchParams();
    if (params?.method) query.set('method', params.method);
    if (params?.path) query.set('path', params.path);
    if (params?.sessionId) query.set('sessionId', params.sessionId);
    if (params?.statusCode) query.set('statusCode', String(params.statusCode));
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.offset) query.set('offset', String(params.offset));
    const queryStr = query.toString();
    return request<{ data: ApiCallLog[]; total: number }>(`/audit/api-calls${queryStr ? `?${queryStr}` : ''}`);
  },
};

// =============================================================================
// Message API
// =============================================================================

export const messageApi = {
  // Message-history list with the same filters the backend applyMessageHistoryFilters supports.
  history: (
    sessionId: string,
    params: {
      status?: string | string[];
      direction?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      chatId?: string;
      from?: string;
      limit?: number;
      offset?: number;
    } = {},
  ) => {
    const query = new URLSearchParams();
    for (const status of Array.isArray(params.status) ? params.status : [params.status]) {
      if (status) query.append('status', status);
    }
    for (const key of ['direction', 'startDate', 'endDate', 'search', 'chatId', 'from', 'limit', 'offset'] as const) {
      const value = params[key];
      if (value !== undefined && value !== '' && value !== null) query.set(key, String(value));
    }
    const queryStr = query.toString();
    return request<{ messages: ChatMessage[]; total: number }>(
      `/sessions/${sessionId}/messages${queryStr ? `?${queryStr}` : ''}`,
    );
  },
  // Server-streamed export of exactly the rows the history list shows: same filters, no page cap,
  // one request. `format` defaults to a real .xlsx; `lang`/`timeZone` only shape the header labels
  // and the human-readable time column.
  exportHistory: (
    sessionId: string,
    params: {
      status?: string | string[];
      direction?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      chatId?: string;
      from?: string;
    } = {},
    options: { format?: 'xlsx' | 'csv'; lang?: string; timeZone?: string; signal?: AbortSignal } = {},
  ) => {
    const query = new URLSearchParams();
    for (const status of Array.isArray(params.status) ? params.status : [params.status]) {
      if (status) query.append('status', status);
    }
    for (const key of ['direction', 'startDate', 'endDate', 'search', 'chatId', 'from'] as const) {
      const value = params[key];
      if (value !== undefined && value !== '' && value !== null) query.set(key, String(value));
    }
    if (options.format) query.set('format', options.format);
    if (options.lang) query.set('lang', options.lang);
    if (options.timeZone) query.set('tz', options.timeZone);
    return requestBlob(`/sessions/${sessionId}/messages/export?${query.toString()}`, {
      signal: options.signal,
    });
  },
  // Hard-deletes stored local rows matching the given filters (does NOT revoke on WhatsApp).
  clearHistory: (
    sessionId: string,
    params: {
      status?: string | string[];
      direction?: string;
      startDate?: string;
      endDate?: string;
      search?: string;
      chatId?: string;
      ids?: string | string[];
    } = {},
  ) => {
    const query = new URLSearchParams();
    for (const value of Array.isArray(params.status) ? params.status : [params.status]) {
      if (value) query.append('status', value);
    }
    for (const value of Array.isArray(params.ids) ? params.ids : [params.ids]) {
      if (value) query.append('id', value);
    }
    for (const key of ['direction', 'startDate', 'endDate', 'search', 'chatId'] as const) {
      const value = params[key];
      if (value !== undefined && value !== '' && value !== null) query.set(key, String(value));
    }
    const queryStr = query.toString();
    return request<{ deleted: number }>(`/sessions/${sessionId}/messages${queryStr ? `?${queryStr}` : ''}`, {
      method: 'DELETE',
    });
  },
  sendText: (sessionId: string, chatId: string, text: string) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-text`, {
      method: 'POST',
      body: JSON.stringify({ chatId, text }),
    }),
  // Bulk re-send of stored outgoing text rows. Each id produces a NEW outbound send; the
  // response carries a per-id outcome (sent / skipped / failed) so partial success is visible.
  resendBulk: (
    sessionId: string,
    ids: string[],
  ): Promise<{
    total: number;
    sent: number;
    failed: number;
    skipped: number;
    results: { id: string; success: boolean; messageId?: string; skipped?: boolean; error?: string }[];
  }> =>
    request(`/sessions/${sessionId}/messages/resend-bulk`, {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
  sendImage: (sessionId: string, chatId: string, url: string, caption?: string) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-image`, {
      method: 'POST',
      body: JSON.stringify({ chatId, url, caption }),
    }),
  sendVideo: (sessionId: string, chatId: string, url: string, caption?: string) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-video`, {
      method: 'POST',
      body: JSON.stringify({ chatId, url, caption }),
    }),
  sendAudio: (sessionId: string, chatId: string, url: string) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-audio`, {
      method: 'POST',
      body: JSON.stringify({ chatId, url }),
    }),
  sendDocument: (sessionId: string, chatId: string, url: string, filename?: string) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-document`, {
      method: 'POST',
      body: JSON.stringify({ chatId, url, filename }),
    }),
  sendMedia: (
    sessionId: string,
    chatId: string,
    mediaType: 'image' | 'video' | 'audio' | 'document',
    payload: SendMediaPayload,
  ) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-${mediaType}`, {
      method: 'POST',
      body: JSON.stringify({ chatId, ...payload }),
    }),
  sendLocation: (sessionId: string, data: SendLocationPayload) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-location`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  sendContact: (sessionId: string, data: SendContactPayload) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-contact`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Stickers take the same media body as the other send-* endpoints (base64 XOR url + mimetype).
  sendSticker: (sessionId: string, chatId: string, payload: SendMediaPayload) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-sticker`, {
      method: 'POST',
      body: JSON.stringify({ chatId, ...payload }),
    }),
  sendPoll: (sessionId: string, data: SendPollPayload) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-poll`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  forward: (sessionId: string, data: ForwardMessagePayload) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/forward`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // Async batch: returns 202 immediately; poll getBatchStatus until a terminal status.
  sendBulk: (sessionId: string, data: SendBulkPayload) =>
    request<BulkBatchResponse>(`/sessions/${sessionId}/messages/send-bulk`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getBatchStatus: (sessionId: string, batchId: string) =>
    request<BatchStatusResponse>(`/sessions/${sessionId}/messages/batch/${encodeURIComponent(batchId)}`),
  cancelBatch: (sessionId: string, batchId: string) =>
    request<BatchStatusResponse>(`/sessions/${sessionId}/messages/batch/${encodeURIComponent(batchId)}/cancel`, {
      method: 'POST',
    }),
  // Batch summaries for a session, newest first; `status: 'scheduled'` feeds the Send page's
  // scheduled-sends table.
  listBatches: (sessionId: string, params: { status?: BatchStatus; limit?: number; offset?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.offset !== undefined) query.set('offset', String(params.offset));
    const queryStr = query.toString();
    return request<BatchSummary[]>(`/sessions/${sessionId}/messages/batch${queryStr ? `?${queryStr}` : ''}`);
  },
  // Move a still-scheduled batch to a new start time; the backend 409s once it has started.
  rescheduleBatch: (sessionId: string, batchId: string, scheduleAt: string) =>
    request<BatchStatusResponse>(`/sessions/${sessionId}/messages/bulk/${encodeURIComponent(batchId)}/reschedule`, {
      method: 'POST',
      body: JSON.stringify({ scheduleAt }),
    }),
  reply: (sessionId: string, data: { chatId: string; quotedMessageId: string; text: string }) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/reply`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  react: (sessionId: string, data: { chatId: string; messageId: string; emoji: string }) =>
    request<void>(`/sessions/${sessionId}/messages/react`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  sendTemplate: (
    sessionId: string,
    data: { chatId: string; templateId?: string; templateName?: string; variables?: Record<string, string> },
  ) =>
    request<MessageResponse>(`/sessions/${sessionId}/messages/send-template`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  delete: (sessionId: string, data: { chatId: string; messageId: string; forEveryone?: boolean }) =>
    request<void>(`/sessions/${sessionId}/messages/delete`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
};

// =============================================================================
// Health & Infrastructure API
// =============================================================================

export const healthApi = {
  check: () => request<HealthStatus>('/health'),
  ready: () => request<HealthStatus>('/health/ready'),
};

export const infraApi = {
  getStatus: () => request<InfraStatus>('/infra/status'),
  getConfig: () => request<SavedConfig>('/infra/config'),
  updateConfig: (config: Partial<InfraStatus>) =>
    request<InfraStatus>('/infra/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  saveConfig: (config: SaveConfigPayload) =>
    request<{ message: string; saved: boolean; envPath: string; profiles: string[] }>('/infra/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  restart: (profiles?: string[], profilesToRemove?: string[]) =>
    request<{
      message: string;
      restarting: boolean;
      profiles: string[];
      profilesToRemove: string[];
      estimatedTime: number;
    }>('/infra/restart', {
      method: 'POST',
      body: JSON.stringify({ profiles: profiles || [], profilesToRemove: profilesToRemove || [] }),
    }),
  // Readiness, not the plain /infra/health ping. The restart poll must not be able to latch onto the
  // process it just asked to shut down: /infra/health answers 200 for the whole drain and teardown,
  // while /health/ready reports 503 as soon as draining starts and stays 503 until both databases
  // answer. Public (no API key), like /infra/health.
  healthCheck: () => request<{ status: 'ok' | 'error'; details: Record<string, { status: string }> }>('/health/ready'),
  // Data migration: export all Data-DB tables (call while still on the OLD database, before switching),
  // then import after the switch + restart. Used by the DB-switch migration guard so data isn't lost.
  exportData: () =>
    request<{
      exportedAt: string;
      dataDbType: string;
      tables: Record<string, unknown[]>;
      counts: Record<string, number>;
    }>('/infra/export-data'),
  // 200 contract includes the orphan-engine reconciliation result (restartRequired / notices /
  // stopped+failed ids). 409 has several causes and the error's `code` distinguishes them:
  // IMPORT_WOULD_ORPHAN_ENGINES (live engines exist for sessions the backup would remove; the
  // message lists them) is the only one the caller retries with stopOrphans=true to stop those
  // engines inside the request. IMPORT_ALREADY_RUNNING (another restore is in flight) and
  // IMPORT_NESTED_TRANSACTION (another transaction holds the connection) leave nothing to retry.
  // force is deliberately NOT exposed: it leaves the engines writing into the restored tables until
  // a restart — the window stopOrphans exists to close.
  importData: (tables: Record<string, unknown[]>, options?: { stopOrphans?: boolean }) =>
    request<{
      imported: boolean;
      counts?: Record<string, number>;
      message?: string;
      warnings?: string[];
      notices?: string[];
      restartRequired?: boolean;
      orphanedEngines?: string[];
      stoppedOrphanEngines?: string[];
      failedOrphanEngines?: string[];
    }>('/infra/import-data', {
      method: 'POST',
      body: JSON.stringify({ tables, ...options }),
    }),
};

// =============================================================================
// Plugin Types
// =============================================================================

/** Field definition within a plugin's config schema (mirrors the backend PluginConfigField). */
export interface PluginConfigField {
  // 'textarea' is a multi-line string; a field with `enum` renders as a <select>.
  type: 'string' | 'number' | 'boolean' | 'array' | 'object' | 'textarea';
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  required?: boolean;
  secret?: boolean;
  min?: number;
  max?: number;
  pattern?: string;
  items?: PluginConfigField; // array element schema; array-of-rows when items.type === 'object'
  properties?: Record<string, PluginConfigField>; // nested-object fields
}

export interface PluginConfigSchema {
  type: 'object';
  properties: Record<string, PluginConfigField>;
}

export interface PluginI18nText {
  title?: string;
  description?: string;
}
export interface PluginI18nLocale {
  name?: string;
  description?: string;
  config?: Record<string, PluginI18nText>;
}
export type PluginI18n = Record<string, PluginI18nLocale>;

export interface Plugin {
  id: string;
  name: string;
  version: string;
  type: 'engine' | 'storage' | 'queue' | 'auth' | 'extension';
  description?: string;
  author?: string;
  status: 'installed' | 'enabled' | 'disabled' | 'error';
  config: Record<string, unknown>;
  builtIn: boolean;
  provides: string[];
  /** Whether this plugin can host provisioned ingress instances (drives the Instances tab). */
  ingressCapable: boolean;
  /** Declared config fields, when the plugin exposes a schema (drives the dashboard config form). */
  configSchema?: PluginConfigSchema;
  /** When set, the plugin ships a sandboxed-iframe config editor (preferred over configSchema). */
  configUi?: { entry: string; height?: number };
  /** Whether the plugin is scoped to specific sessions (false = global, always runs). */
  sessionScoped: boolean;
  /** Sessions the plugin is activated for; ['*'] = all numbers. */
  activeSessions: string[];
  /** Per-session config overrides, keyed by sessionId (secrets redacted per slice). */
  sessionConfig?: Record<string, Record<string, unknown>>;
  loadedAt?: string;
  enabledAt?: string;
  error?: string;
  i18n?: PluginI18n;
}

export interface Engine {
  id: string;
  name: string;
  enabled: boolean;
  features: string[];
  /** Underlying engine library (e.g. whatsapp-web.js 1.34.7), distinct from the adapter version. */
  library?: { name: string; version: string };
}

/** A remote catalog entry annotated with this instance's install state. */
export interface CatalogPlugin {
  id: string;
  name: string;
  version: string;
  type?: string;
  status?: string;
  description?: string;
  author?: string;
  license?: string;
  keywords?: string[];
  minOpenWAVersion?: string;
  testedOpenWAVersion?: string;
  homepage?: string;
  download?: string;
  installed: boolean;
  installedVersion: string | null;
  updateAvailable: boolean;
  i18n?: PluginI18n;
}

// =============================================================================
// Plugins API
// =============================================================================

export const pluginsApi = {
  list: () => request<Plugin[]>('/plugins'),
  get: (id: string) => request<Plugin>(`/plugins/${id}`),
  enable: (id: string) =>
    request<{ success: boolean; message: string }>(`/plugins/${id}/enable`, {
      method: 'POST',
    }),
  disable: (id: string) =>
    request<{ success: boolean; message: string }>(`/plugins/${id}/disable`, {
      method: 'POST',
    }),
  updateConfig: (id: string, config: Record<string, unknown>) =>
    request<{ success: boolean; message: string }>(`/plugins/${id}/config`, {
      method: 'PUT',
      body: JSON.stringify({ config }),
    }),
  /** Set which sessions a session-scoped plugin is activated for (['*'] = all). */
  setSessions: (id: string, sessions: string[]) =>
    request<Plugin>(`/plugins/${id}/sessions`, { method: 'PUT', body: JSON.stringify({ sessions }) }),
  /** Set (or clear, with an empty object) a plugin's config override for one session. */
  updateSessionConfig: (id: string, sessionId: string, config: Record<string, unknown>) =>
    request<{ success: boolean; message: string }>(`/plugins/${id}/config/${encodeURIComponent(sessionId)}`, {
      method: 'PUT',
      body: JSON.stringify({ config }),
    }),
  healthCheck: (id: string) => request<{ healthy: boolean; message?: string }>(`/plugins/${id}/health`),
  install: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<Plugin>('/plugins/install', { method: 'POST', body: form });
  },
  installFromUrl: (url: string) =>
    request<Plugin>('/plugins/install-url', { method: 'POST', body: JSON.stringify({ url }) }),
  updateFromUrl: (id: string, url: string) =>
    request<Plugin>(`/plugins/${id}/update`, { method: 'POST', body: JSON.stringify({ url }) }),
  catalog: () => request<CatalogPlugin[]>('/plugins/catalog'),
  /** Fetch a plugin's sandboxed config-UI entry HTML (the API key stays here, in the parent). */
  getConfigUi: (id: string) => requestText(`/plugins/${id}/config-ui`),
  uninstall: (id: string) => request<{ success: boolean; message: string }>(`/plugins/${id}`, { method: 'DELETE' }),
  getEngines: () => request<Engine[]>('/infra/engines'),
  getCurrentEngine: () => request<{ engineType: string }>('/infra/engines/current'),
};

// =============================================================================
// Plugin instances API (Integration Fabric provisioning; mirrors src/modules/integration)
// =============================================================================

export interface IngressUrl {
  route: string;
  url: string;
}

export interface InstanceView {
  id: string;
  pluginId: string;
  instanceId: string;
  sessionScope: string | null;
  secret: string; // '***' on reads; plaintext once on create/regenerate
  verifyToken: string | null;
  config: Record<string, unknown> | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  ingressUrls: IngressUrl[];
}

export type MintedInstance = InstanceView; // same shape; `secret` carries the plaintext once

export interface CreateInstanceInput {
  instanceId: string;
  sessionScope?: string;
  verifyToken?: string;
  /** Provider-fixed webhook secret (e.g. Chatwoot's). Omit to auto-generate one (shown once). */
  secret?: string;
  config?: Record<string, unknown>;
}

export interface UpdateInstanceInput {
  enabled?: boolean;
  sessionScope?: string;
  config?: Record<string, unknown>;
}

export const pluginInstancesApi = {
  list: (pluginId: string) => request<InstanceView[]>(`/integration/plugins/${pluginId}/instances`),
  create: (pluginId: string, body: CreateInstanceInput) =>
    request<MintedInstance>(`/integration/plugins/${pluginId}/instances`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  regenerateSecret: (pluginId: string, instanceId: string) =>
    request<MintedInstance>(`/integration/plugins/${pluginId}/instances/${instanceId}/regenerate-secret`, {
      method: 'POST',
    }),
  update: (pluginId: string, instanceId: string, body: UpdateInstanceInput) =>
    request<InstanceView>(`/integration/plugins/${pluginId}/instances/${instanceId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  remove: (pluginId: string, instanceId: string) =>
    request<void>(`/integration/plugins/${pluginId}/instances/${instanceId}`, { method: 'DELETE' }),
};

// =============================================================================
// Statistics API (mirrors src/modules/stats)
// =============================================================================

export type StatsPeriod = '24h' | '7d' | '30d';

export interface OverviewStats {
  sessions: { active: number; total: number; byStatus: Record<string, number> };
  messages: { sent: number; received: number; failed: number; today: { sent: number; received: number } };
}

export interface MessageTimeSeriesPoint {
  timestamp: string;
  sent: number;
  received: number;
}

export interface MessageStats {
  timeSeries: MessageTimeSeriesPoint[];
  byType: Record<string, number>;
  bySession: Array<{ sessionId: string; name: string; sent: number; received: number }>;
  topChats: Array<{ chatId: string; chatName?: string | null; messageCount: number }>;
}

export type ObservabilityPeriod = '7d' | '30d';

export interface DailySessionSend {
  date: string;
  sessionId: string;
  sessionName: string;
  sent: number;
  failed: number;
}

export interface SendLatency {
  sessionId: string | null;
  sessionName: string;
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface FailureBreakdownEntry {
  category: string;
  count: number;
}

export interface SessionHealth {
  sessionId: string;
  name: string;
  status: string;
  connectedAt: string | null;
  uptimeSeconds: number | null;
  lastDisconnectReason: string | null;
  sent: number;
  failed: number;
  failurePercent: number;
}

export interface SendObservability {
  period: ObservabilityPeriod;
  since: string;
  dailyBySession: DailySessionSend[];
  latency: SendLatency[];
  failureBreakdown: FailureBreakdownEntry[];
  sessionHealth: SessionHealth[];
}

export const statsApi = {
  getOverview: () => request<OverviewStats>('/stats/overview'),
  getMessages: (period: StatsPeriod) => request<MessageStats>(`/stats/messages?period=${period}`),
  getSendObservability: (period: ObservabilityPeriod) =>
    request<SendObservability>(`/stats/send-observability?period=${period}`),
};

// =============================================================================
// User Management API
// =============================================================================

export interface User {
  id: string;
  username: string;
  displayName?: string;
  /** Alert/notification email; null when unset. Optional only because a dashboard can be
   * served by a gateway that predates the field. */
  email?: string | null;
  role: string;
  allowedSessions?: string[];
  isActive: boolean;
  apiKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserApiKey {
  id: string;
  keyPrefix: string;
  role: string;
  allowedSessions?: string[];
  isActive: boolean;
  createdAt: string;
}

export interface RotatedUserApiKey extends UserApiKey {
  apiKey: string;
}

export const userApi = {
  list: () => request<User[]>('/auth/users'),
  get: (id: string) => request<User>(`/auth/users/${id}`),
  create: (data: {
    username: string;
    password?: string;
    displayName?: string;
    /** null (or omitted) = no email; a duplicate email answers 409, an empty string 400. */
    email?: string | null;
    role: string;
    allowedSessions?: string[];
  }) =>
    request<User>('/auth/users', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // `allowedSessions: null` widens a scoped user to all sessions (Superadmin). The API response
  // omits the field for unrestricted users, so `allowedSessions` stays optional here.
  update: (
    id: string,
    data: Omit<Partial<User>, 'allowedSessions'> & { password?: string; allowedSessions?: string[] | null },
  ) =>
    request<User>(`/auth/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: (id: string) => request<void>(`/auth/users/${id}`, { method: 'DELETE' }),
  getApiKey: (id: string) => request<UserApiKey | null>(`/auth/users/${id}/api-key`),
  rotateApiKey: (id: string) => request<RotatedUserApiKey>(`/auth/users/${id}/api-key/rotate`, { method: 'POST' }),
};

// =============================================================================
// Email Settings API (SMTP config for disconnect alerts; admin only)
// =============================================================================

/** GET /settings/email shape (effective values: env overrides already merged in).
 * The stored password is never returned — only whether one is set and its last 4
 * characters, so the form can show a bullets+last4 placeholder. */
export interface EmailSettings {
  enabled: boolean;
  host: string | null;
  port: number;
  /** Implicit TLS/SSL (typically port 465); false = plain/STARTTLS (typically 587). */
  secure: boolean;
  username: string | null;
  passwordSet: boolean;
  passwordLast4: string | null;
  fromName: string | null;
  /** Sender address; the backend falls back to the SMTP username when null. */
  fromAddress: string | null;
  /** Minimum minutes between two alert emails for the same session (0–1440). */
  alertCooldownMinutes: number;
  /** Public HTTPS logo URL for rendered email; null falls back to the dashboard
   * logo, then an inline CID image. Optional only because a dashboard can be
   * served by a gateway that predates the field. */
  logoUrl?: string | null;
  /** Send failure-rate alert settings (optional: older gateways predate them). */
  failureAlertEnabled?: boolean;
  failureAlertThresholdPercent?: number;
  failureAlertWindowMinutes?: number;
  failureAlertMinAttempts?: number;
  failureAlertCooldownMinutes?: number;
  /** Field names an environment variable (SMTP_* / EMAIL_ENABLED) currently overrides;
   * stored values for these stay shadowed until the variable is removed. Optional only
   * because a dashboard can be served by a gateway that predates the field. */
  envOverrides?: string[];
}

/**
 * PUT /settings/email body: partial upsert. `password` is write-only — send it only when
 * the admin typed a new one, send null to remove the stored password, omit it to leave
 * the stored password untouched. The text fields clear with null too — blank strings
 * are rejected with 400.
 */
export interface EmailSettingsPayload {
  enabled?: boolean;
  host?: string | null;
  port?: number;
  secure?: boolean;
  username?: string | null;
  password?: string | null;
  fromName?: string | null;
  fromAddress?: string | null;
  alertCooldownMinutes?: number;
  /** Hosted HTTPS logo URL; null clears it back to the dashboard/CID fallback. */
  logoUrl?: string | null;
  failureAlertEnabled?: boolean;
  failureAlertThresholdPercent?: number;
  failureAlertWindowMinutes?: number;
  failureAlertMinAttempts?: number;
  failureAlertCooldownMinutes?: number;
}

export interface EmailTestResult {
  ok: boolean;
  message: string;
}

export const emailSettingsApi = {
  get: () => request<EmailSettings>('/settings/email'),
  update: (data: EmailSettingsPayload) =>
    request<EmailSettings>('/settings/email', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  test: (to: string) =>
    request<EmailTestResult>('/settings/email/test', {
      method: 'POST',
      body: JSON.stringify({ to }),
    }),
};

// =============================================================================
// UI Settings API (dashboard module visibility; read for every role, admin write)
// =============================================================================

/** GET /settings/ui shape: `enabledModules: null` = every menu enabled.
 * `envOverride` marks a UI_ENABLED_MODULES pin shadowing the stored list. */
export interface UiSettings {
  enabledModules: string[] | null;
  envOverride: boolean;
}

export const uiSettingsApi = {
  get: () => request<UiSettings>('/settings/ui'),
  update: (enabledModules: string[] | null) =>
    request<UiSettings>('/settings/ui', {
      method: 'PUT',
      body: JSON.stringify({ enabledModules }),
    }),
};

// =============================================================================
// Phonebook API (mirrors src/modules/phonebook — Fonnte Phonebook)
// =============================================================================

export interface PhonebookGroup {
  id: string;
  name: string;
  contactCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PhonebookContact {
  id: string;
  name: string;
  /** Normalized international digits (country code + number, no '+'). */
  phone: string;
  /** Per-contact template variables ({var1}, {var2}, … plus any named extras). */
  variables: Record<string, string>;
  groupId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PhonebookContactInput {
  name?: string;
  phone: string;
  variables?: Record<string, string>;
  groupId?: string;
}

export interface PhonebookImportResult {
  created: number;
  /** Duplicates (same normalized phone) skipped. */
  skipped: number;
  errors: { phone: string; reason: string }[];
}

export interface PhonebookParseResult {
  /** Send-ready targets parsed from the file; nothing was saved to the phonebook. */
  targets: { phone: string; name?: string; variables?: Record<string, string> }[];
  errors: { phone: string; reason: string }[];
}

export interface PhonebookWhatsAppImportResult {
  created: number;
  /** Already in the phonebook (never overwritten) plus contacts without a dialable number. */
  skipped: number;
  /** Address-book contacts considered (isMyContact only); created + skipped = total. */
  total: number;
  /** Source session name; created contacts carry it as their waSource variable. */
  sessionName: string;
}

export const phonebookApi = {
  listGroups: () => request<PhonebookGroup[]>('/phonebook/groups'),
  createGroup: (name: string) =>
    request<PhonebookGroup>('/phonebook/groups', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  updateGroup: (id: string, name: string) =>
    request<PhonebookGroup>(`/phonebook/groups/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  // Deleting a group ungroups its contacts; the contacts themselves survive.
  deleteGroup: (id: string) => request<void>(`/phonebook/groups/${id}`, { method: 'DELETE' }),
  listContacts: (params: { groupId?: string; search?: string; limit?: number; offset?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.groupId) query.set('groupId', params.groupId);
    if (params.search) query.set('search', params.search);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.offset !== undefined) query.set('offset', String(params.offset));
    const queryStr = query.toString();
    return request<{ data: PhonebookContact[]; total: number }>(`/phonebook/contacts${queryStr ? `?${queryStr}` : ''}`);
  },
  createContacts: (contacts: PhonebookContactInput[], countryCode?: string) =>
    request<PhonebookImportResult>('/phonebook/contacts', {
      method: 'POST',
      body: JSON.stringify({ contacts, ...(countryCode ? { countryCode } : {}) }),
    }),
  updateContact: (
    id: string,
    data: { name?: string; phone?: string; variables?: Record<string, string>; groupId?: string | null },
  ) =>
    request<PhonebookContact>(`/phonebook/contacts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteContact: (id: string) => request<void>(`/phonebook/contacts/${id}`, { method: 'DELETE' }),
  // Spreadsheet import (Fonnte "Spreadsheet Import"): .xlsx first sheet, header CSV
  // (name,phone,var1,…), or pipe lines (number|name|var1 / name|phone|var1).
  importContacts: (file: File, options: { groupId?: string; countryCode?: string } = {}) => {
    const form = new FormData();
    form.append('file', file);
    if (options.groupId) form.append('groupId', options.groupId);
    if (options.countryCode) form.append('countryCode', options.countryCode);
    return request<PhonebookImportResult>('/phonebook/contacts/import', { method: 'POST', body: form });
  },
  // Parse a spreadsheet into send targets WITHOUT saving contacts — the group-less
  // Excel send path (Fonnte sends straight to the numbers in the file).
  parseContacts: (file: File, options: { countryCode?: string } = {}) => {
    const form = new FormData();
    form.append('file', file);
    if (options.countryCode) form.append('countryCode', options.countryCode);
    return request<PhonebookParseResult>('/phonebook/contacts/parse', { method: 'POST', body: form });
  },
  exportContactsBlob: (groupId?: string, format: 'xlsx' | 'csv' = 'xlsx') => {
    const query = new URLSearchParams({ format });
    if (groupId) query.set('groupId', groupId);
    return requestBlob(`/phonebook/contacts/export?${query.toString()}`);
  },
  // The backend serves the XLSX template by default (Fonnte's Excel template layout).
  importTemplateBlob: (format: 'xlsx' | 'csv' = 'xlsx') => requestBlob(`/phonebook/import-template?format=${format}`),
  // Import one connected session's WhatsApp address book; duplicates are skipped, never overwritten.
  importFromWhatsApp: (sessionId: string) =>
    request<PhonebookWhatsAppImportResult>('/phonebook/import-from-whatsapp', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    }),
};

// =============================================================================
// Poll Templates API (mirrors src/modules/template/poll-template — Fonnte Poll)
// =============================================================================

export interface PollTemplate {
  id: string;
  name: string;
  /** Poll question (Fonnte "Message"); supports {name}/{var1} placeholders. */
  message: string;
  /** 2–12 choices (Fonnte "Choice 1..12"). */
  choices: string[];
  /** Fonnte "Select: Multiple". */
  multipleSelect: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PollTemplatePayload {
  name: string;
  message: string;
  choices: string[];
  multipleSelect?: boolean;
}

export const pollTemplatesApi = {
  list: (search?: string) =>
    request<PollTemplate[]>(`/poll-templates${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  create: (data: PollTemplatePayload) =>
    request<PollTemplate>('/poll-templates', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: Partial<PollTemplatePayload>) =>
    request<PollTemplate>(`/poll-templates/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) => request<void>(`/poll-templates/${id}`, { method: 'DELETE' }),
};

// =============================================================================
// Unified Send + Recurring Schedules API (mirrors src/modules/send — Fonnte Send)
// =============================================================================

export type SendTargetSource = 'input' | 'contacts' | 'group' | 'waGroup' | 'waContacts' | 'spreadsheet';
export type RecurringPeriod = 'daily' | 'weekly' | 'monthly' | 'annually';

export interface SendTargetInput {
  phone: string;
  name?: string;
  variables?: Record<string, string>;
}

export interface RecurringSpec {
  name: string;
  period: RecurringPeriod;
  /** Weekly: 0 (Sunday) – 6 (Saturday). */
  daysOfWeek?: number[];
  /** Monthly: 1–31 (clamped to month length). */
  dayOfMonth?: number;
  /** Local time of day "HH:mm". */
  timeOfDay: string;
  timezone?: string;
  /** YYYY-MM-DD first eligible date (also the annually anchor). */
  fromDate?: string;
  /** YYYY-MM-DD last eligible date. */
  toDate?: string;
}

export interface UnifiedSendPayload {
  sessionIds: string[];
  sessionWeights?: Record<string, number>;
  targetSource: SendTargetSource;
  targets?: SendTargetInput[];
  contactIds?: string[];
  groupId?: string;
  waGroup?: { sessionId: string; groupId: string };
  /** WhatsApp contacts of one session, by contact id (targetSource waContacts). */
  waContacts?: { sessionId: string; contactIds: string[] };
  spreadsheetUrl?: string;
  countryCode?: string;
  message: {
    source: 'input' | 'template' | 'poll';
    text?: string;
    templateId?: string;
    pollTemplateId?: string;
    poll?: { name: string; choices: string[]; multipleSelect?: boolean };
    /** Quick-reply buttons (1-3) on the input text; id derived from the label when omitted. */
    buttons?: { id?: string; text: string }[];
    footer?: string;
  };
  file?: {
    source: 'upload' | 'url' | 'pdf';
    /** Base64 file data (source upload). */
    base64?: string;
    /** MIME type of the uploaded file (source upload). */
    mimetype?: string;
    url?: string;
    pdfText?: string;
    filename?: string;
  };
  limitation?: number;
  delayMs?: number;
  delayToMs?: number;
  simulateTyping?: boolean;
  schedule?: { at: string; windowMinutes?: number };
  recurring?: RecurringSpec;
  /** Fonnte Follow Up: one more message to the same recipients after a delay (per session batch). */
  followUp?: { delayHours: number; message: string };
}

export interface UnifiedSendBatch {
  sessionId: string;
  batchId: string;
  status: string;
  scheduledAt: string | null;
  targetCount: number;
}

export interface UnifiedSendResponse {
  batches?: UnifiedSendBatch[];
  recurringScheduleId?: string;
  nextRunAt?: string | null;
  /** Follow-up ids created from the followUp attachment (one per session batch); omitted when none. */
  followUpIds?: string[];
  totalTargets: number;
}

export const sendApi = {
  // 202: one bulk batch per session (poll each with messageApi.getBatchStatus), or a recurring
  // schedule when `recurring` is set. Backend error messages are precise — surface verbatim.
  send: (payload: UnifiedSendPayload) =>
    request<UnifiedSendResponse>('/messages/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  // Example spreadsheet for the spreadsheet target source (header name,phone,var1,var2).
  spreadsheetTemplateBlob: (format: 'xlsx' | 'csv' = 'xlsx') =>
    requestBlob(`/messages/send/spreadsheet-template?format=${format}`),
};

export interface RecurringSchedule {
  id: string;
  name: string;
  period: RecurringPeriod;
  daysOfWeek: number[] | null;
  dayOfMonth: number | null;
  timeOfDay: string;
  timezone: string;
  fromDate: string | null;
  toDate: string | null;
  /** The replayed unified-send payload (detail view only). */
  payload?: Record<string, unknown>;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastBatchIds: string[];
  createdAt: string;
  updatedAt: string;
}

export const recurringApi = {
  list: () => request<RecurringSchedule[]>('/recurring-schedules'),
  // Period/payload are immutable server-side; PATCH edits name/enabled only.
  update: (id: string, data: { name?: string; enabled?: boolean }) =>
    request<RecurringSchedule>(`/recurring-schedules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) => request<void>(`/recurring-schedules/${id}`, { method: 'DELETE' }),
  runNow: (id: string) => request<{ batchIds: string[] }>(`/recurring-schedules/${id}/run-now`, { method: 'POST' }),
};

// =============================================================================
// Submission API (mirrors src/modules/submission — Fonnte Submission)
// =============================================================================

export type SubmissionMatchLogic = 'exact' | 'contains';

export interface SubmissionQuestion {
  text: string;
  type: 'text' | 'choice';
  /** Options for choice questions (2–12); answered by number or label. */
  choices?: string[];
}

export interface SubmissionForm {
  id: string;
  sessionId: string;
  name: string;
  keyword: string;
  matchLogic: SubmissionMatchLogic;
  opening: string;
  questions: SubmissionQuestion[];
  closing: string;
  cancelMessage: string;
  cancelKeyword: string;
  /** Normalized server-side (country code + digits). */
  adminNumbers: string[];
  webhookUrl: string | null;
  saveToGroupId: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SubmissionFormPayload {
  sessionId: string;
  name: string;
  keyword: string;
  matchLogic?: SubmissionMatchLogic;
  opening: string;
  questions: SubmissionQuestion[];
  closing: string;
  cancelMessage: string;
  cancelKeyword?: string;
  adminNumbers?: string[];
  webhookUrl?: string;
  saveToGroupId?: string;
  countryCode?: string;
  enabled?: boolean;
}

/** PATCH body: partial; `webhookUrl: null` / `saveToGroupId: null` clear the stored value. */
export type SubmissionFormUpdate = Partial<Omit<SubmissionFormPayload, 'webhookUrl' | 'saveToGroupId'>> & {
  webhookUrl?: string | null;
  saveToGroupId?: string | null;
};

export interface SubmissionAnswer {
  question: string;
  answer: string;
}

export interface SubmissionResponse {
  id: string;
  formId: string;
  sessionId: string;
  senderPhone: string;
  senderName: string | null;
  answers: SubmissionAnswer[];
  completedAt: string;
}

export interface SubmissionStartResult {
  stateId: string;
  formId: string;
  senderPhone: string;
  questionCount: number;
}

export const submissionApi = {
  // Newest first; omit sessionId for every device the caller can see.
  list: (sessionId?: string) =>
    request<SubmissionForm[]>(`/submissions${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  get: (id: string) => request<SubmissionForm>(`/submissions/${id}`),
  create: (data: SubmissionFormPayload) =>
    request<SubmissionForm>('/submissions', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: SubmissionFormUpdate) =>
    request<SubmissionForm>(`/submissions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) => request<void>(`/submissions/${id}`, { method: 'DELETE' }),
  // 202: opens a run for the respondent and sends opening + question 1. A session that cannot
  // send answers a precise 400 and rolls the state back — surface the message verbatim.
  start: (id: string, data: { phone: string; name?: string; countryCode?: string }) =>
    request<SubmissionStartResult>(`/submissions/${id}/start`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  listResponses: (id: string, params: { limit?: number; offset?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.offset !== undefined) query.set('offset', String(params.offset));
    const queryStr = query.toString();
    return request<{ data: SubmissionResponse[]; total: number }>(
      `/submissions/${id}/responses${queryStr ? `?${queryStr}` : ''}`,
    );
  },
  exportResponsesBlob: (id: string, format: 'csv' | 'xlsx' = 'csv') =>
    requestBlob(`/submissions/${id}/responses/export?format=${format}`),
};

// =============================================================================
// Follow Up API (mirrors src/modules/followup — Fonnte Follow Up)
// =============================================================================

export type FollowUpStatus = 'pending' | 'sent' | 'failed' | 'cancelled';
export type FollowUpSource = 'standalone' | 'send';

export interface FollowUp {
  id: string;
  sessionId: string;
  targets: { phones?: string[]; groupId?: string };
  message: string;
  delayMinutes: number;
  /** ISO timestamp when the follow-up sends. */
  dueAt: string;
  status: FollowUpStatus;
  batchId: string | null;
  source: FollowUpSource;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FollowUpCreatePayload {
  sessionId: string;
  /** Exactly one of phones/groupId. */
  phones?: string[];
  groupId?: string;
  message: string;
  /** Exactly one of delayHours/delayMinutes (1 minute – 1 year). */
  delayHours?: number;
  delayMinutes?: number;
  countryCode?: string;
}

/** PATCH body: pending follow-ups only (409 otherwise). dueAt or a delay recomputes the due time. */
export interface FollowUpUpdatePayload {
  message?: string;
  dueAt?: string;
  delayHours?: number;
  delayMinutes?: number;
}

export const followUpApi = {
  // Soonest due first.
  list: (status?: FollowUpStatus) =>
    request<FollowUp[]>(`/follow-ups${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  get: (id: string) => request<FollowUp>(`/follow-ups/${id}`),
  create: (data: FollowUpCreatePayload) =>
    request<FollowUp>('/follow-ups', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: FollowUpUpdatePayload) =>
    request<FollowUp>(`/follow-ups/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  // Pending → cancelled (row kept); terminal rows are removed.
  delete: (id: string) => request<void>(`/follow-ups/${id}`, { method: 'DELETE' }),
  runNow: (id: string) =>
    request<{ id: string; status: FollowUpStatus; batchId: string | null }>(`/follow-ups/${id}/run-now`, {
      method: 'POST',
    }),
};

// =============================================================================
// Automation Rules API (mirrors src/modules/automation — Fonnte Autoreply + Chaining)
// =============================================================================

export interface ChainingChoice {
  label: string;
  /** Terminal reply sent when picked (ends the menu unless targetRuleId is also set). */
  replyText?: string;
  /** Jump to this rule's reply; the menu continues when that rule chains too. */
  targetRuleId?: string;
}

export interface ChainingYnSide {
  replyText?: string;
  targetRuleId?: string;
}

export interface ChainingYn {
  yes?: ChainingYnSide;
  no?: ChainingYnSide;
}

export interface ChainingConfig {
  choices?: ChainingChoice[];
  yn?: ChainingYn;
}

export type AutomationResponseType = 'text' | 'poll';

export interface AutomationRule {
  id: string;
  sessionId: string;
  name: string;
  enabled: boolean;
  /** Webhook-filter conditions; null/empty matches every inbound message. */
  conditions: WebhookFilters | null;
  replyText: string;
  /** How the rule answers: 'text' sends replyText (or the quick reply's text); 'poll' sends a poll. */
  responseType: AutomationResponseType;
  /** Poll question for responseType 'poll'. */
  pollName: string | null;
  /** Poll choices for responseType 'poll' (2–12). */
  pollOptions: string[] | null;
  pollAllowMultipleAnswers: boolean;
  /** Fixed phone numbers the inbound message is forwarded to after the reply. */
  forwardTo: string[] | null;
  /** Rotator pool drawn once per forward, added to forwardTo. */
  forwardRotatorId: string | null;
  /** Quick reply (same session) supplying the reply text at send time. */
  quickReplyId: string | null;
  chaining: ChainingConfig | null;
  cooldownSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRulePayload {
  name: string;
  /**
   * Reply text. Optional on the wire: responseType 'text' requires replyText or quickReplyId;
   * poll rules store ''. Send '' explicitly to clear a stored text on update.
   */
  replyText?: string;
  responseType?: AutomationResponseType;
  /** Send null to clear (text rules keep stored poll fields unless cleared). */
  pollName?: string | null;
  pollOptions?: string[] | null;
  pollAllowMultipleAnswers?: boolean;
  /** Send [] or null for no fixed forward recipients. */
  forwardTo?: string[] | null;
  /** Send null to clear. */
  forwardRotatorId?: string | null;
  /** Send null to clear. Poll rules must not carry one (backend 400). */
  quickReplyId?: string | null;
  conditions?: WebhookFilters | null;
  cooldownSeconds?: number;
  enabled?: boolean;
  chaining?: ChainingConfig | null;
}

/** PUT body: partial; `chaining: null` removes the menu, `conditions: null` matches everything. */
export type AutomationRuleUpdate = Partial<AutomationRulePayload>;

export const automationApi = {
  // Evaluation order: creation time, id as the same-second tiebreak.
  list: (sessionId: string) => request<AutomationRule[]>(`/sessions/${sessionId}/automation-rules`),
  get: (sessionId: string, ruleId: string) =>
    request<AutomationRule>(`/sessions/${sessionId}/automation-rules/${ruleId}`),
  create: (sessionId: string, data: AutomationRulePayload) =>
    request<AutomationRule>(`/sessions/${sessionId}/automation-rules`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (sessionId: string, ruleId: string, data: AutomationRuleUpdate) =>
    request<AutomationRule>(`/sessions/${sessionId}/automation-rules/${ruleId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: (sessionId: string, ruleId: string) =>
    request<void>(`/sessions/${sessionId}/automation-rules/${ruleId}`, { method: 'DELETE' }),
};

// =============================================================================
// Rotator API (mirrors src/modules/rotator — Fonnte recipient rotator pools)
// =============================================================================

export type RotatorCycleMode = 'full' | 'partial';

export interface RotatorEntry {
  phone: string;
  /** Relative share of picks (1–1000). */
  weight: number;
  label?: string;
}

export interface RotatorPool {
  id: string;
  name: string;
  entries: RotatorEntry[];
  /** full = smooth weighted round-robin cycle; partial = weighted random pick per draw. */
  cycleMode: RotatorCycleMode;
  createdAt: string;
  updatedAt: string;
}

export interface RotatorPoolPayload {
  name: string;
  entries: RotatorEntry[];
  cycleMode?: RotatorCycleMode;
}

/** PATCH body: partial; replacing entries restarts the rotation cycle. */
export type RotatorPoolUpdate = Partial<RotatorPoolPayload>;

export const rotatorsApi = {
  list: () => request<RotatorPool[]>('/rotators'),
  get: (id: string) => request<RotatorPool>(`/rotators/${id}`),
  create: (data: RotatorPoolPayload) =>
    request<RotatorPool>('/rotators', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: RotatorPoolUpdate) =>
    request<RotatorPool>(`/rotators/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) => request<void>(`/rotators/${id}`, { method: 'DELETE' }),
};

// =============================================================================
// Device Settings API (mirrors src/modules/device-settings — per-session settings + quick replies)
// =============================================================================

export type AutoreplyScope = 'personal' | 'group' | 'both';
export type ResponseSource = 'autoreply' | 'spreadsheet' | 'flow' | 'ai';

export interface SessionSettings {
  sessionId: string;
  autoread: boolean;
  silentRead: boolean;
  autoreplyScope: AutoreplyScope;
  /** spreadsheet/flow/ai are reserved for the Fase 4 engines and currently no-op. */
  responseSource: ResponseSource;
  webhookOnConnect: boolean;
  webhookOnStatus: boolean;
  forwardAttachment: boolean;
  autodelete: boolean;
  inboxEnabled: boolean;
  defaultReplyEnabled: boolean;
  defaultReplyText: string | null;
  ownerNotificationEnabled: boolean;
  ownerPhone: string | null;
}

/** PATCH body: every field optional; defaultReplyText/ownerPhone accept null to clear. */
export type SessionSettingsUpdate = Partial<Omit<SessionSettings, 'sessionId'>>;

export interface QuickReply {
  id: string;
  sessionId: string;
  label: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}

export interface QuickReplyPayload {
  label: string;
  text: string;
}

export type QuickReplyUpdate = Partial<QuickReplyPayload>;

export const deviceSettingsApi = {
  getSettings: (sessionId: string) => request<SessionSettings>(`/sessions/${sessionId}/settings`),
  updateSettings: (sessionId: string, data: SessionSettingsUpdate) =>
    request<SessionSettings>(`/sessions/${sessionId}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  listQuickReplies: (sessionId: string) => request<QuickReply[]>(`/sessions/${sessionId}/quick-replies`),
  createQuickReply: (sessionId: string, data: QuickReplyPayload) =>
    request<QuickReply>(`/sessions/${sessionId}/quick-replies`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateQuickReply: (sessionId: string, quickReplyId: string, data: QuickReplyUpdate) =>
    request<QuickReply>(`/sessions/${sessionId}/quick-replies/${quickReplyId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteQuickReply: (sessionId: string, quickReplyId: string) =>
    request<void>(`/sessions/${sessionId}/quick-replies/${quickReplyId}`, { method: 'DELETE' }),
};

// =============================================================================
// Flow API (mirrors src/modules/flow — Fase 4 visual flow engine)
// =============================================================================

export const FLOW_NODE_TYPES = [
  'start',
  'send_text',
  'send_poll',
  'wait_reply',
  'condition',
  'delay',
  'set_variable',
  'forward',
  'ai_reply',
  'start_submission',
  'end',
] as const;

export type FlowNodeType = (typeof FLOW_NODE_TYPES)[number];

export interface FlowNodePosition {
  x: number;
  y: number;
}

/** Per-type data bag, validated as a whole by the backend on save (flow-validation.ts). */
export type FlowNodeData = Record<string, unknown>;

export interface FlowNode {
  id: string;
  type: FlowNodeType;
  position?: FlowNodePosition;
  data?: FlowNodeData;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  /** 'true'/'false' from condition, 'timeout' from wait_reply, absent/'default' otherwise. */
  sourceHandle?: string;
}

export interface FlowDefinition {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface Flow {
  id: string;
  sessionId: string;
  name: string;
  enabled: boolean;
  priority: number;
  exitKeywords: string[];
  exitMessage: string | null;
  definition: FlowDefinition;
  createdAt: string;
  updatedAt: string;
}

export interface FlowCreatePayload {
  sessionId: string;
  name: string;
  enabled?: boolean;
  priority?: number;
  exitKeywords?: string[];
  /** Send null to clear. */
  exitMessage?: string | null;
  definition: FlowDefinition;
}

/** PATCH body: partial; the definition is re-validated as a whole when present. */
export type FlowUpdatePayload = Partial<Omit<FlowCreatePayload, 'sessionId'>> & { sessionId?: string };

export interface SimulateFlowMessage {
  from: 'user';
  text: string;
  pollChoice?: string;
}

export interface SimulateFlowPayload {
  messages: SimulateFlowMessage[];
  senderName?: string;
  senderPhone?: string;
}

export type SimulateFlowStatus = 'completed' | 'waiting' | 'not_triggered' | 'loop_guard' | 'submission';

export interface FlowStep {
  nodeId: string;
  type: string;
  action: string;
  detail: string;
}

export interface SimulateFlowResult {
  status: SimulateFlowStatus;
  steps: FlowStep[];
  variables: Record<string, string>;
  waitingNodeId?: string;
}

export const flowApi = {
  // Trigger order within the session: priority ASC, creation order breaks ties.
  list: (sessionId?: string) =>
    request<Flow[]>(`/flows${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  get: (id: string) => request<Flow>(`/flows/${id}`),
  create: (data: FlowCreatePayload) =>
    request<Flow>('/flows', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: FlowUpdatePayload) =>
    request<Flow>(`/flows/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) => request<void>(`/flows/${id}`, { method: 'DELETE' }),
  // Dry run against the SAVED definition: no WhatsApp send, no state persisted.
  simulate: (id: string, data: SimulateFlowPayload) =>
    request<SimulateFlowResult>(`/flows/${id}/simulate`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
};

// =============================================================================
// AI API (mirrors src/modules/ai — Fase 4 AI reply: provider config, knowledge, logs)
// =============================================================================

export type AiForwardOnFallback = 'none' | 'owner' | 'rotator';
export type AiFallbackReason = 'none' | 'no_knowledge' | 'provider_error' | 'timeout' | 'disabled';

export interface AiConfig {
  /** False until the owner saves a provider config. */
  configured: boolean;
  baseUrl: string | null;
  model: string | null;
  /** Whether a provider key is stored — the key itself is never returned. */
  apiKeySet: boolean;
  apiKeyLast4: string | null;
  temperature: number | null;
  maxTokens: number | null;
  systemPrompt: string | null;
  fallbackText: string;
  forwardOnFallback: AiForwardOnFallback;
  forwardRotatorId: string | null;
  historyWindow: number;
  timeoutMs: number;
  minScore: number;
  topK: number;
  enabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

/**
 * PUT body: partial upsert. `apiKey` is write-only — send it only when the user typed a new
 * key, send null to clear the stored one, omit it to leave the stored key untouched.
 * baseUrl/model are required on the first save and SSRF-guarded (a rejected URL is a 400).
 */
export interface AiConfigPayload {
  baseUrl?: string;
  model?: string;
  apiKey?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
  systemPrompt?: string | null;
  fallbackText?: string;
  forwardOnFallback?: AiForwardOnFallback;
  forwardRotatorId?: string | null;
  historyWindow?: number;
  timeoutMs?: number;
  minScore?: number;
  topK?: number;
  enabled?: boolean;
}

export interface AiPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
}

export interface KnowledgeChunk {
  entryId: string;
  title: string;
  /** Retrieval score 0–1. */
  score: number;
  excerpt: string;
}

export interface AiTestHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiTestResult {
  answer: string;
  chunks: KnowledgeChunk[];
  fallbackReason: AiFallbackReason;
}

export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeEntryPayload {
  title: string;
  content: string;
  tags?: string[];
}

export type KnowledgeEntryUpdate = Partial<KnowledgeEntryPayload>;

export interface AiUsageLog {
  id: string;
  sessionId: string | null;
  chatId: string | null;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  retrievedCount: number;
  fallbackReason: AiFallbackReason;
  isTest: boolean;
  createdAt: string;
}

export const aiApi = {
  getConfig: () => request<AiConfig>('/ai/config'),
  updateConfig: (data: AiConfigPayload) =>
    request<AiConfig>('/ai/config', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  listPresets: () => request<AiPreset[]>('/ai/presets'),
  test: (data: { question: string; history?: AiTestHistoryItem[] }) =>
    request<AiTestResult>('/ai/test', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  listKnowledge: () => request<KnowledgeEntry[]>('/ai/knowledge'),
  getKnowledge: (id: string) => request<KnowledgeEntry>(`/ai/knowledge/${id}`),
  createKnowledge: (data: KnowledgeEntryPayload) =>
    request<KnowledgeEntry>('/ai/knowledge', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateKnowledge: (id: string, data: KnowledgeEntryUpdate) =>
    request<KnowledgeEntry>(`/ai/knowledge/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteKnowledge: (id: string) => request<void>(`/ai/knowledge/${id}`, { method: 'DELETE' }),
  // Raw-text import (pasted text or a .txt/.md file read in the browser).
  importKnowledge: (data: KnowledgeEntryPayload) =>
    request<KnowledgeEntry>('/ai/knowledge/import', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  searchKnowledge: (data: { query: string; topK?: number }) =>
    request<{ chunks: KnowledgeChunk[] }>('/ai/knowledge/search', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  listLogs: (params: { limit?: number; offset?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.offset !== undefined) query.set('offset', String(params.offset));
    const queryStr = query.toString();
    return request<{ data: AiUsageLog[]; total: number }>(`/ai/logs${queryStr ? `?${queryStr}` : ''}`);
  },
};

// =============================================================================
// Onboarding API (guided first-setup checklist)
// =============================================================================

export const onboardingApi = {
  getProgress: () => request<OnboardingProgress>('/onboarding/progress'),
  updateProgress: (data: OnboardingUpdate) =>
    request<OnboardingProgress>('/onboarding/progress', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
};
