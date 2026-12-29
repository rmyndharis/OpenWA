import { HttpException } from '@nestjs/common';

/** Body code on a pacing refusal. The throttler's own 429 carries no `code`, which is what tells the two apart. */
export const SEND_PACING_LIMITED = 'SEND_PACING_LIMITED';

/**
 * True for the 429 `assertSendAllowed` throws: a policy refusal, distinguished from any other 429
 * by the `code` on its body. Callers use it to treat a paced-out send as a refusal-to-send rather
 * than a delivery failure (no `message:failed`, no breaker increment, as the engine was never asked).
 */
export function isPacingLimitedError(error: unknown): boolean {
  if (!(error instanceof HttpException)) return false;
  const body = error.getResponse();
  return typeof body === 'object' && body !== null && (body as { code?: string }).code === SEND_PACING_LIMITED;
}

/** Whether a pacing refusal came from the minimum gap or the hourly cap, which a caller that can wait waits out. */
export function isSpacingRefusal(error: unknown): boolean {
  if (!isPacingLimitedError(error)) return false;
  const { reason } = (error as HttpException).getResponse() as { reason?: string };
  return reason === 'min_gap' || reason === 'hourly_cap';
}
