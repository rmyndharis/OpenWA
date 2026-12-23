/**
 * Payload builders for the chat composer's send path.
 *
 * These live here rather than inline in `ChatComposer` because the composer treated "has an
 * attachment" and "is replying" as mutually exclusive, and the resulting bug — replying with an
 * attachment silently dropped the quote — had no assertion anywhere. As pure payload builders they
 * are cheaper to test here than through a rendered composer, which is the shape most of this
 * project's suites already take.
 */

/** The subset of a message the composer needs in order to quote it. */
export interface QuotableMessage {
  id: string;
  waMessageId?: string | null;
  type?: string;
  body?: string;
}

/** The subset of a staged attachment the composer needs in order to send it. */
export interface ComposerAttachment {
  base64: string;
  mimetype: string;
  filename?: string;
}

export interface OptimisticMetadata {
  media?: { mimetype: string; filename?: string; data: string };
  quotedMessage?: { id: string; body: string };
}

/**
 * The id to quote. Only a message that carries a WhatsApp id can be quoted: a local temp_/sent_ id is
 * one the gateway can never resolve, so the thread hides Reply on a bubble that has no WA id yet.
 */
export function quotedIdOf(replyingTo: QuotableMessage | null | undefined): string | undefined {
  return replyingTo?.waMessageId || undefined;
}

/**
 * Body text for the quoted-message preview. A non-text message has no meaningful body to show, so
 * its type stands in, worded by `typeLabel` so it matches the composer's own reply banner.
 */
function quotedPreviewBody(replyingTo: QuotableMessage, typeLabel: (type: string) => string): string {
  return replyingTo.type && replyingTo.type !== 'text' ? typeLabel(replyingTo.type) : (replyingTo.body ?? '');
}

/**
 * Body for a media send. The quote key is omitted entirely rather than set to `undefined` when the
 * composer is not replying: the API rejects unknown/empty fields, and an always-present key would
 * also make every ordinary media send look like a failed reply in a request log.
 */
export function buildMediaSendPayload(
  attachment: ComposerAttachment,
  caption: string | undefined,
  replyingTo: QuotableMessage | null | undefined,
): { base64: string; mimetype: string; filename?: string; caption?: string; quotedMessageId?: string } {
  const quotedMessageId = quotedIdOf(replyingTo);
  return {
    base64: attachment.base64,
    mimetype: attachment.mimetype,
    filename: attachment.filename,
    caption,
    ...(quotedMessageId ? { quotedMessageId } : {}),
  };
}

/**
 * Metadata for the optimistic bubble. Media and quote are independent: an attachment sent as a
 * reply has both, which is precisely the combination the previous either/or could not express.
 */
export function buildOptimisticMetadata(
  attachment: ComposerAttachment | null | undefined,
  replyingTo: QuotableMessage | null | undefined,
  typeLabel: (type: string) => string,
): OptimisticMetadata | undefined {
  if (!attachment && !replyingTo) return undefined;
  return {
    ...(attachment
      ? { media: { mimetype: attachment.mimetype, filename: attachment.filename, data: attachment.base64 } }
      : {}),
    ...(replyingTo
      ? { quotedMessage: { id: quotedIdOf(replyingTo)!, body: quotedPreviewBody(replyingTo, typeLabel) } }
      : {}),
  };
}

/** Mint a unique Idempotency-Key UUID per composed outbound send. */
export function mintIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const STREAM_ERROR_PATTERN =
  /failed to fetch|networkerror|network error|^load failed$|^terminated$|^error in input stream$|^premature close$/i;

/**
 * True when a send error leaves delivery uncertain (any 5xx other than 501, except a 502 with a
 * definite gateway code; 408; IDEMPOTENCY_OUTCOME_UNKNOWN; IDEMPOTENCY_KEY_IN_PROGRESS; a 409 that
 * says the message may or may not have been sent; a client timeout; a truncated JSON response body;
 * or a fetch/stream network error), so the user should check the chat before resending rather than
 * assuming the message was never sent.
 */
export function isUncertainSendOutcome(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { status, code } = err as Error & { status?: number; code?: string };
  if (status === 408) return true;
  // Matches gateway idempotent-send hold semantics (5xx except 501), while keeping a gateway-coded 502 settled.
  if (typeof status === 'number' && status >= 500 && status < 600) {
    if (status === 501) return false;
    if (status === 502 && code !== undefined) return false;
    return true;
  }
  // The first request with this key is still running or left outcome unknown.
  if (code === 'IDEMPOTENCY_OUTCOME_UNKNOWN' || code === 'IDEMPOTENCY_KEY_IN_PROGRESS') return true;
  // A send the session or WhatsApp Web's page was lost under: only the message tells it from a definite 409.
  if (status === 409 && code === undefined && /may or may not/i.test(err.message)) return true;
  // A 2xx response whose body was cut mid-JSON (response.json() throws SyntaxError) or mid-stream.
  if (err instanceof SyntaxError) return true;
  // fetch/stream rejection: the connection dropped, possibly after the request left.
  return err.name === 'TimeoutError' || (err.name === 'TypeError' && STREAM_ERROR_PATTERN.test(err.message.trim()));
}

const NON_RETRIABLE_IDEMPOTENCY_CODES = new Set([
  'IDEMPOTENCY_OUTCOME_UNKNOWN',
  'IDEMPOTENCY_KEY_REUSED',
  'IDEMPOTENCY_KEY_INVALID',
]);

/**
 * False when the gateway rejected the Idempotency-Key itself as non-reusable, so subsequent
 * retries must mint a fresh key rather than resending the rejected one in a loop.
 */
export function shouldRetainRetryKey(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code !== 'string' || !NON_RETRIABLE_IDEMPOTENCY_CODES.has(code);
}
