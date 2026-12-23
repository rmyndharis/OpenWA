import { createHmac } from 'node:crypto';
import { IngressSignatureSpec } from '../../core/plugins/plugin.interfaces';
import { constantTimeEqual } from '../../common/security/constantTimeEqual';
import { resolvePositiveIntEnv } from '../../common/utils/env-int';

export interface VerifyInput {
  rawBody: string;
  headers: Record<string, string>; // lower-cased keys
  secret: string;
  now: number; // ms epoch (injected so replay tests are deterministic — never Date.now() in here)
  // The integration instance id (from the request path). Substituted into `{id}` in the contentTemplate
  // — a provider that mixes the webhook/instance id into its signature base string (e.g. `{id}.{timestamp}.{rawBody}`)
  // would otherwise be silently 401'd. Always available at the runtime call site.
  instanceId: string;
}

/**
 * The replay window applied when a route declares a timestamp but no explicit `toleranceSec`
 * (standard-webhooks included — the spec fixes the wire format, not the window). Default 300s,
 * matching the Standard Webhooks convention; INGRESS_TIMESTAMP_TOLERANCE_SEC tunes it host-wide.
 * An invalid value (non-integer or <= 0 — a zero window would reject every delivery) falls back
 * to the default, mirroring the other INGRESS_* option resolvers.
 */
export function resolveIngressTimestampToleranceSec(env: NodeJS.ProcessEnv = process.env): number {
  return resolvePositiveIntEnv(env.INGRESS_TIMESTAMP_TOLERANCE_SEC, 300);
}

function header(headers: Record<string, string>, name?: string): string | undefined {
  if (!name) return undefined;
  return headers[name.toLowerCase()];
}

/**
 * Parse a Standard Webhooks secret to its raw base64 key material: 'v1,whsec_<b64>' → '<b64>',
 * 'whsec_<b64>' → '<b64>', '<b64>' → '<b64>'. Returns undefined when the secret is empty or prefix-only.
 * Ported from supabase-otp-hook/verify.ts (do not diverge). Idiomatic change vs the reference: no try/catch
 * around Buffer.from — Node's base64 decode is lenient and never throws; the key.length===0 guard is the check.
 */
function parseWebhookSecret(secret: string): string | undefined {
  let s = secret.trim();
  if (s.startsWith('v1,')) s = s.slice(3); // secret version tag (may be absent)
  if (s.startsWith('whsec_')) s = s.slice(6); // symmetric-key marker
  return s.length > 0 ? s : undefined;
}

/**
 * Verify a Standard Webhooks signature. The wire format is fixed by the spec, so only `toleranceSec`
 * (falling back to resolveIngressTimestampToleranceSec, default 300) applies —
 * header/contentTemplate/encoding/prefix/timestampHeader are ignored. The
 * signature header may carry multiple space-separated `v1,` candidates (key rotation); any match passes.
 * Pure and total: never throws. Ported from supabase-otp-hook/verify.ts; idiomatic changes: reuse the
 * existing constantTimeEqual (identical to the reference's safeEqual) and the lowercasing `header()` helper
 * (the reference lowercases separately — OpenWA already delivers lowercased keys).
 */
function verifyStandardWebhooks(spec: IngressSignatureSpec, input: VerifyInput): { ok: boolean; reason?: string } {
  const keyB64 = parseWebhookSecret(input.secret);
  if (!keyB64) return { ok: false, reason: 'empty standard-webhooks secret' };

  const key = Buffer.from(keyB64, 'base64');
  if (key.length === 0) return { ok: false, reason: 'standard-webhooks secret decodes to empty key' };

  const id = header(input.headers, 'webhook-id');
  const tsRaw = header(input.headers, 'webhook-timestamp');
  const sigHeader = header(input.headers, 'webhook-signature');
  if (!id || !tsRaw || !sigHeader) {
    return { ok: false, reason: 'missing webhook-id/webhook-timestamp/webhook-signature header' };
  }

  if (!/^\d+$/.test(tsRaw)) return { ok: false, reason: 'invalid webhook-timestamp' };
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(ts)) return { ok: false, reason: 'invalid webhook-timestamp' };

  const tolerance = spec.toleranceSec ?? resolveIngressTimestampToleranceSec();
  const skewSec = Math.abs(input.now / 1000 - ts);
  if (skewSec > tolerance) return { ok: false, reason: 'replay: timestamp outside tolerance' };

  // Standard Webhooks signs `${webhook-id}.${webhook-timestamp}.${rawBody}` with the base64-decoded key.
  const signed = `${id}.${tsRaw}.${input.rawBody}`;
  const expected = createHmac('sha256', key).update(signed).digest('base64');

  // The signature header is a space-separated list of `version,signature` candidates; accept the first v1 match.
  // Supabase Auth puts a comma before the space, as an HTTP list does.
  for (const candidate of sigHeader.split(/,? /)) {
    const comma = candidate.indexOf(',');
    if (comma < 0) continue;
    if (candidate.slice(0, comma) !== 'v1') continue;
    if (constantTimeEqual(candidate.slice(comma + 1), expected)) return { ok: true };
  }
  return { ok: false, reason: 'webhook-signature mismatch' };
}

/**
 * Whether a delivery that passed verifyIngressSignature reaches the plugin as `verified`. No scheme signs the
 * query string or the method: hmac-sha256 and standard-webhooks sign the body (with a timestamp or id), so for
 * an empty body carrying its content in the query one captured signature vouches for any query. shared-secret
 * authenticates the caller rather than the content, and none authenticates nothing.
 */
export function ingressDeliveryVerified(
  scheme: IngressSignatureSpec['scheme'],
  rawBody: string,
  query: Record<string, string>,
): boolean {
  if (scheme === 'none') return false;
  return scheme === 'shared-secret' || !isQueryBorne(rawBody, query);
}

/** Whether a delivery carries its content in the query string of an empty body. */
export function isQueryBorne(rawBody: string, query: Record<string, string> | undefined): boolean {
  return rawBody === '' && Object.keys(query ?? {}).length > 0;
}

/**
 * Inverts the outbound signer (generateSignature in src/modules/webhook/utils/deliver-once.ts), but
 * over the provider's declared contentTemplate applied to the RAW request bytes, and with a
 * constant-time compare. `now` is injected so the replay-window check is deterministic in tests.
 */
export function verifyIngressSignature(
  spec: IngressSignatureSpec,
  input: VerifyInput,
): { ok: boolean; reason?: string } {
  if (spec.scheme === 'none') return { ok: true };
  if (!input.secret) return { ok: false, reason: 'empty ingress secret' };

  if (spec.scheme === 'standard-webhooks') return verifyStandardWebhooks(spec, input);

  if (spec.timestampHeader) {
    const tsRaw = header(input.headers, spec.timestampHeader);
    if (!tsRaw || !/^\d+$/.test(tsRaw)) return { ok: false, reason: 'missing/invalid timestamp' };
    const ts = Number(tsRaw);
    if (!Number.isSafeInteger(ts)) return { ok: false, reason: 'missing/invalid timestamp' };
    // Freshness is ALWAYS enforced once a timestamp header is declared: a declared header with no
    // toleranceSec falls back to the host default (previously such a route rejected every delivery —
    // an undeclarable trap). Declaring the header without signing it (`{timestamp}` absent from the
    // contentTemplate) still lets a replay mint a fresh unsigned timestamp, so the loader warns on
    // that combination (see warnUnsignedTimestampRoutes).
    const toleranceSec = spec.toleranceSec ?? resolveIngressTimestampToleranceSec();
    const skewSec = Math.abs(input.now / 1000 - ts);
    if (skewSec > toleranceSec) {
      return { ok: false, reason: 'replay: timestamp outside tolerance' };
    }
  }

  const provided = header(input.headers, spec.header);
  if (!provided) return { ok: false, reason: 'missing signature header' };

  if (spec.scheme === 'shared-secret') {
    return constantTimeEqual(provided, input.secret) ? { ok: true } : { ok: false, reason: 'shared-secret mismatch' };
  }

  // hmac-sha256. Substitute the template tokens in a SINGLE pass with a function replacer: a string
  // replacement would (a) only replace the first occurrence and (b) interpret $&, $`, $', $$, $n in the
  // replacement (the attacker-controlled rawBody), so a body containing a `$`-sequence would diverge the
  // signed bytes from the provider's and reject a legitimately-signed delivery. The function form inserts
  // each value literally and, because rawBody is substituted (not re-scanned), a `{timestamp}` or `{id}`
  // embedded in the body is never re-interpreted. `{id}` resolves to the integration instance id — the only
  // identifier the host has at verify time for a provider that mixes the webhook/instance id into its sig.
  const template = spec.contentTemplate ?? '{rawBody}';
  const timestamp = header(input.headers, spec.timestampHeader) ?? '';
  const signedContent = template.replace(/\{rawBody\}|\{timestamp\}|\{id\}/g, token =>
    token === '{rawBody}' ? input.rawBody : token === '{timestamp}' ? timestamp : input.instanceId,
  );
  const digest = createHmac('sha256', input.secret)
    .update(signedContent)
    .digest(spec.encoding ?? 'hex');
  const expected = (spec.prefix ?? '') + digest;
  return constantTimeEqual(provided, expected) ? { ok: true } : { ok: false, reason: 'hmac mismatch' };
}
