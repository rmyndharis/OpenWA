import { EngineTransportError } from './engine-transport.error';

/**
 * An {@link EngineTransportError} (HTTP 503) for a send that failed in transport before the message was
 * handed to WhatsApp, such as a lookup the send depends on timing out. Like a throttled request, nothing
 * went out, while a plain EngineTransportError leaves the outcome unknown, so a paced send can give its
 * admission back.
 */
export class EngineNotSentError extends EngineTransportError {}

/** Errors raised before anything was handed to WhatsApp, whatever their HTTP status. */
const raisedBeforeSend = new WeakSet<object>();

/**
 * Record that an error was raised before anything was handed to WhatsApp, keeping its own status and body:
 * media that could not be fetched or read is the caller's 400 or 413, yet proves what EngineNotSentError
 * proves, so a keyed send frees its `Idempotency-Key` for it the same way.
 */
export function markNothingSent<T>(error: T): T {
  if (error !== null && typeof error === 'object') raisedBeforeSend.add(error);
  return error;
}

/**
 * Whether an error proves nothing was handed to WhatsApp: an EngineNotSentError, or one markNothingSent recorded. Not
 * when markOutcomeUnknown recorded it: an adapter that saw an earlier attempt of the same send reach the page says the
 * message may have gone out, and that outweighs what the class of the later failure would prove.
 */
export function provesNothingSent(error: unknown): boolean {
  if (hasUnknownOutcome(error)) return false;
  return (
    error instanceof EngineNotSentError || (error !== null && typeof error === 'object' && raisedBeforeSend.has(error))
  );
}

/** Errors an adapter marked as raised after a send was attempted, whatever their HTTP status. */
const raisedAfterAttempt = new WeakSet<object>();

/**
 * Record that an error was raised after a send was attempted, keeping its own status and body: a not-ready 409 or an
 * unreachable-recipient 400 an adapter answers once its write may have left proves nothing about the message, so a
 * paced send keeps its admission, as a keyed send keeps its `Idempotency-Key`.
 */
export function markOutcomeUnknown<T>(error: T): T {
  if (error !== null && typeof error === 'object') raisedAfterAttempt.add(error);
  return error;
}

/** Whether markOutcomeUnknown recorded the error. */
export function hasUnknownOutcome(error: unknown): boolean {
  return error !== null && typeof error === 'object' && raisedAfterAttempt.has(error);
}

/** Errors WhatsApp answered a lookup of the send with, before the message was written. */
const refusedByWhatsApp = new WeakSet<object>();

/**
 * Record that WhatsApp turned a send down before the message was written, such as one to a group the account has left.
 * Unlike markNothingSent it changes no answer and frees no `Idempotency-Key` or admission, and the send breaker goes on
 * counting the refusal: only what a batch says about the message reads it.
 */
export function markRefusedByWhatsApp<T>(error: T): T {
  if (error !== null && typeof error === 'object') refusedByWhatsApp.add(error);
  return error;
}

/** Whether markRefusedByWhatsApp recorded the error. */
export function wasRefusedByWhatsApp(error: unknown): boolean {
  return error !== null && typeof error === 'object' && refusedByWhatsApp.has(error);
}
