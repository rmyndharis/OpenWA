import { HttpException } from '@nestjs/common';
import type { BinaryNode, WASocket } from '@whiskeysockets/baileys';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { markOutcomeUnknown } from '../../common/errors/engine-not-sent.error';

/**
 * A deadline OpenWA owns for a Baileys call.
 *
 * Baileys gives up on a query WhatsApp never answers only at its `defaultQueryTimeoutMs` (60 s; since 7.1 it then
 * rejects with a 408 naming the query, see {@link isUnansweredQuery}). That is past this repo's 30 s budget and past
 * `session.proxyTimeoutMs`, by which a proxied request has already given up. Two kinds of call are bounded here:
 *
 *  - lookups the routes promise a prompt answer for (`onWhatsApp`, an invite-code read);
 *  - every group and profile WRITE. `groupUpdateSubject`, `groupSettingUpdate` and their siblings all
 *    `await groupQuery(...)` and return void, so before the library's own 60 s nothing tells a change WhatsApp
 *    confirmed from one it has not answered.
 *
 * Shape follows `withInboundDownloadTimeout` (inbound-media-cap.ts): an unref'd timer, cleared in a `finally`, and the
 * abandoned call's late rejection defused so it cannot surface unhandled. Abandoning the call does NOT cancel it: the
 * underlying query settles on Baileys' own clock and is discarded, which is harmless because nothing waits on it.
 */
export async function withQueryDeadline<T>(work: Promise<T>, timeoutMs: number, detail: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  // Defuse a post-settle rejection from the call we may stop awaiting.
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new EngineTransportError(detail)), Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    // Two failures carry no WhatsApp code a caller can classify, and would reach the client as a 500:
    //  1. the connection closed under the call: a query still waiting rejects with the bare WebSocket close code,
    //     and a write on a socket that is no longer open throws Boom('Connection Closed', 428) with no data;
    //  2. Baileys gave up on the query first (isUnansweredQuery), when the caller's budget is past its 60 s.
    // A write that timed out (`promiseTimeout`, `data: { stack }`) stays as it is: its frame may be on the wire.
    const boom = error as { isBoom?: unknown; data?: unknown; output?: { statusCode?: unknown } } | null;
    if (typeof error === 'number' || (boom?.isBoom === true && boom.output?.statusCode === 428 && !boom.data)) {
      throw new EngineTransportError(
        `The connection to WhatsApp closed${typeof error === 'number' ? ` (code ${error})` : ''} before it answered`,
      );
    }
    if (isUnansweredQuery(error)) throw new EngineTransportError(detail);
    throw error;
  } finally {
    // clearTimeout tolerates undefined, so no guard — a guard here would be a branch no test can
    // reach, since the race always assigns the timer before it can settle.
    clearTimeout(timer);
  }
}

/**
 * Baileys' rejection of a query WhatsApp never answered: since 7.1 `waitForMessage` throws a 408 naming the query
 * (`data: { msgId, timeoutMs }`). A write that timed out (`promiseTimeout`) carries `{ stack }` instead, and an
 * acknowledgement that never came carries no data, so neither reads as one.
 */
export function isUnansweredQuery(error: unknown): boolean {
  const boom = error as { isBoom?: unknown; data?: unknown; output?: { statusCode?: unknown } } | null;
  return (
    boom?.isBoom === true &&
    boom.output?.statusCode === 408 &&
    typeof boom.data === 'object' &&
    boom.data !== null &&
    'msgId' in boom.data
  );
}

/**
 * A write that failed under the library: it timed out (the other 408 of {@link isUnansweredQuery}), or the connection's
 * own error came back for it, which carries a `code`. The frame may be on the wire all the same.
 */
export function isFailedWrite(error: unknown): boolean {
  const failure = error as { code?: unknown; isBoom?: unknown; output?: { statusCode?: unknown } } | null;
  const timedOut = failure?.isBoom === true && failure.output?.statusCode === 408 && !isUnansweredQuery(error);
  return timedOut || typeof failure?.code === 'string';
}

/**
 * Run a lookup that asks WhatsApp about someone and keep every failure to ASK a 503.
 *
 * `onWhatsApp` and `executeUSyncQuery` reject with a raw Boom when WhatsApp answers the query with an error
 * node (`data` is the WA code, see assertNodeErrorFree) and when the connection closes mid-query. Neither is a
 * verdict about the number, and left alone both reach Nest as a 500 where the lookup routes promise a retryable
 * 503. A 429 keeps its own class so a paced caller can tell a throttled request from a dead link. Wrap only the
 * awaited network call: a bug in building the query should still surface as the bug it is. An HttpException
 * (the deadline above, a not-ready engine) is already classified and passes through.
 */
export async function guardLookup<T>(work: Promise<T>, operation: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof HttpException) throw error;
    const code = (error as { data?: unknown } | null | undefined)?.data;
    if (code === 429) throw new EngineThrottledError(`${operation} was rate-limited by WhatsApp (code 429)`);
    throw new EngineTransportError(
      `${operation} could not be answered by WhatsApp${typeof code === 'number' ? ` (code ${code})` : ''}`,
    );
  }
}

/** {@link withQueryDeadline} for a write whose confirmation the library discards; the error names the operation. */
export function confirmedWrite<T>(work: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  return withQueryDeadline(work, timeoutMs, `WhatsApp did not confirm ${operation} in time`);
}

/** How long the answer to a message is listened for, counted from before the lookups a send to a large group makes. */
const ANSWER_LISTEN_MS = 5 * 60_000;

/** What gives up each answer listened for, by the socket it is to come on. */
const listening = new WeakMap<WASocket, Set<(reason: Error) => void>>();

/**
 * Listen, from before it goes out, for what WhatsApp says of the message sent under `id`. It answers every message with an
 * acknowledgement of that id, and the library waits for the one of a channel message only: a send resolves once written.
 * Nothing answers once the connection ended, and one the library ends itself takes the listeners of its own waits along.
 */
export function listenForAnswer(sock: WASocket, id: string): Promise<BinaryNode> {
  const waits = listening.get(sock) ?? new Set();
  if (!listening.has(sock)) {
    listening.set(sock, waits);
    sock.registerConnectionEndHandler?.(() => waits.forEach(giveUp => giveUp(new Error('Connection Closed'))));
  }
  const answer = new Promise<BinaryNode>((resolve, reject) => {
    waits.add(reject);
    void sock
      .waitForMessage<BinaryNode>(id, ANSWER_LISTEN_MS)
      .then(resolve, reject)
      .finally(() => waits.delete(reject));
  });
  answer.catch(() => undefined);
  return answer;
}

/**
 * Wait for the answer to a message that was written, and throw unless WhatsApp accepted it. It is the first stanza that came
 * back under the message's id: an acknowledgement, whose `error` is a refusal, or the receipt of a device that got the
 * message, which WhatsApp passes on only of one it accepted. No answer proves nothing either way, and is a 503 unless
 * `unanswered` gives another error, either of them marked so (markOutcomeUnknown).
 */
export async function acceptedByWhatsApp(
  answer: Promise<BinaryNode>,
  timeoutMs: number,
  what: string,
  unanswered?: () => Error | undefined,
): Promise<void> {
  const silence = `WhatsApp did not confirm ${what}, which may have been applied`;
  let stanza: BinaryNode;
  try {
    stanza = await withQueryDeadline(answer, timeoutMs, silence);
  } catch {
    throw markOutcomeUnknown(unanswered?.() ?? new EngineTransportError(silence));
  }
  const code = stanza.tag === 'ack' ? stanza.attrs.error : undefined;
  if (!code) return;
  if (code === '429') throw new EngineThrottledError(`WhatsApp rate-limited ${what} (code ${code})`);
  if (code === '408' || /^5\d\d$/.test(code)) {
    throw new EngineTransportError(`WhatsApp could not process ${what} (code ${code})`);
  }
  throw new EngineRefusedError(`WhatsApp refused ${what} (code ${code})`);
}

/**
 * Budget for a single bounded Baileys call, read or write. Anchored to MEDIA_DOWNLOAD_TIMEOUT_MS (inbound-media-cap.ts),
 * this repo's existing figure for one bounded network round trip over WhatsApp. It must stay under
 * Baileys' 60s `defaultQueryTimeoutMs` to be observable at all, and under `session.proxyTimeoutMs`
 * so a multi-node deployment does not race two deadlines against each other.
 *
 * A WhatsApp IQ normally answers in well under a second, so reaching this means something is wrong
 * — but a genuinely slow write that succeeds just after the deadline WILL be reported as
 * unconfirmed. That is the deliberate trade: an honest "not confirmed" beats a "done" for a change
 * WhatsApp never acknowledged, and every write bounded here is safe to repeat.
 */
export const BAILEYS_QUERY_BUDGET_MS = 30_000;
