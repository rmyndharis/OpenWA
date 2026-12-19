/**
 * Process-lifetime counts of inbound media download outcomes (`ok`, `omitted_cap`, `omitted_error`,
 * `omitted_timeout`). Kept in a dependency-free module so `MetricsService` can read it without
 * importing `whatsapp-web.js` (preserving engine lazy-loading).
 */
export type InboundMediaDownloadOutcome = 'ok' | 'omitted_cap' | 'omitted_error' | 'omitted_timeout';

const outcomes: Record<InboundMediaDownloadOutcome, number> = {
  ok: 0,
  omitted_cap: 0,
  omitted_error: 0,
  omitted_timeout: 0,
};

/** Record one inbound media download outcome. */
export function incrementInboundMediaDownload(outcome: InboundMediaDownloadOutcome): void {
  outcomes[outcome] += 1;
}

/** Snapshot of inbound media download outcome counts since process start. */
export function getInboundMediaDownloads(): Readonly<Record<InboundMediaDownloadOutcome, number>> {
  return { ...outcomes };
}

/** Test-only: clear process-global counters between assertions. */
export function resetInboundMediaDownloads(): void {
  outcomes.ok = 0;
  outcomes.omitted_cap = 0;
  outcomes.omitted_error = 0;
  outcomes.omitted_timeout = 0;
}
