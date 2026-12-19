/** A message handed over this long after it was sent counts as late. Wide enough for ordinary clock skew. */
export const INBOUND_LATE_AFTER_MS = 60_000;
/** One line when lateness starts, then at most one summary per this long. */
export const INBOUND_LATE_REPORT_EVERY_MS = 60_000;

interface LatenessLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface InboundLatenessReporter {
  /** The page became ready: what was sent before this moment is its backlog, not a late arrival. */
  ready: () => void;
  /** One inbound message as whatsapp-web.js hands it over. `sentAtSeconds` is the message's own timestamp. */
  seen: (sentAtSeconds: unknown, waitedForDecryption: boolean) => void;
}

/**
 * A session can receive inbound messages minutes after they were sent, in a burst, while its state still reads
 * connected (#2174). The liveness probe passes throughout, so without this the only trace is the gap between a
 * row's `timestamp` and its `createdAt`. Reports the first late message at once and the rest of a burst as one
 * line per window, so a burst of thousands costs two lines a minute.
 *
 * Not counted: a message sent before the page was last ready (the backlog every start and reload delivers), and
 * one that arrived unreadable and is handed over once decrypted, which is late for a reason the page announced.
 */
export function inboundLatenessReporter(
  logger: LatenessLogger,
  sessionId: string,
  now: () => number = Date.now,
): InboundLatenessReporter {
  let readyAt = now();
  let windowOpen = false;
  let held = 0;
  let maxLagMs = 0;

  // Run by a timer, so the summary of a burst waits for no further message and a burst followed by silence still
  // gets its count. The timer does not keep the process alive.
  const closeWindow = (): void => {
    if (held > 0) {
      logger.warn('More inbound messages arrived long after they were sent', {
        sessionId,
        action: 'inbound_messages_late',
        count: held,
        maxLagSeconds: Math.round(maxLagMs / 1000),
      });
    }
    windowOpen = false;
    held = 0;
    maxLagMs = 0;
  };

  return {
    ready: () => {
      readyAt = now();
    },
    seen: (sentAtSeconds, waitedForDecryption) => {
      if (waitedForDecryption || typeof sentAtSeconds !== 'number' || !Number.isFinite(sentAtSeconds)) return;
      const sentAt = sentAtSeconds * 1000;
      const lagMs = now() - sentAt;
      if (sentAt < readyAt || lagMs < INBOUND_LATE_AFTER_MS) return;
      if (!windowOpen) {
        windowOpen = true;
        setTimeout(closeWindow, INBOUND_LATE_REPORT_EVERY_MS).unref();
        logger.warn('An inbound message arrived long after it was sent', {
          sessionId,
          action: 'inbound_message_late',
          lagSeconds: Math.round(lagMs / 1000),
        });
        return;
      }
      held += 1;
      maxLagMs = Math.max(maxLagMs, lagMs);
    },
  };
}
