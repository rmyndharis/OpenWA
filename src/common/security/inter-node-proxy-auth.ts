import { createHmac, timingSafeEqual } from 'node:crypto';

/** Identifies the peer node that forwarded an inter-node request. */
export const FORWARDED_HOP_HEADER = 'x-openwa-forwarded';
/** Millisecond epoch timestamp at which the forwarding node signed the hop. */
export const FORWARDED_HOP_TS_HEADER = 'x-openwa-forwarded-ts';
/** Hex-encoded HMAC-SHA256 signature over length-prefixed `(ts, nodeId, METHOD, path)`. */
export const FORWARDED_HOP_SIG_HEADER = 'x-openwa-forwarded-sig';
/** Default maximum clock skew accepted when verifying a forwarded hop timestamp. */
export const DEFAULT_FORWARDED_HOP_MAX_SKEW_MS = 30_000;
/** 64-hex random challenge sent to prove a paired node holds the cluster secret at its URL. */
export const NODE_PROOF_CHALLENGE_HEADER = 'x-openwa-node-challenge';
/** Hex-encoded HMAC-SHA256 proof returned over `('openwa-node-proof', challenge, nodeUrl)`. */
export const NODE_PROOF_HEADER = 'x-openwa-node-proof';

const NODE_PROOF_DOMAIN = 'openwa-node-proof';
const INTEGER_MS_PATTERN = /^\d+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const FORBIDDEN_FIELD_CHARS = /[\r\n\0]/;

export type ForwardedHopHeaders = {
  [FORWARDED_HOP_HEADER]: string;
  [FORWARDED_HOP_TS_HEADER]: string;
  [FORWARDED_HOP_SIG_HEADER]: string;
};

export interface SignForwardedHopInput {
  secret: string;
  nodeId: string;
  method: string;
  path: string;
  nowMs?: number;
}

export interface VerifyForwardedHopInput {
  secret?: string;
  headers?: Record<string, string | string[] | undefined>;
  method?: string;
  path?: string;
  nowMs?: number;
  maxSkewMs?: number;
}

export interface SignNodeProofInput {
  secret: string;
  challenge: string;
  nodeUrl: string;
}

export interface VerifyNodeProofInput {
  secret?: string;
  challenge?: string;
  nodeUrl?: string;
  proof?: string | string[] | null;
}

/**
 * Unambiguous length-prefixed framing for HMAC inputs so delimiter characters
 * in any field can never create cross-field or cross-purpose collisions.
 */
function frameParts(parts: readonly string[]): string {
  return parts.map(part => `${Buffer.byteLength(part, 'utf8')}:${part}`).join('\n');
}

function buildSignaturePayload(ts: string, nodeId: string, method: string, path: string): string {
  return frameParts([ts, nodeId, method.toUpperCase(), path]);
}

function buildNodeProofPayload(challenge: string, nodeUrl: string): string {
  return frameParts([NODE_PROOF_DOMAIN, challenge, nodeUrl]);
}

function hasForbiddenFieldChars(value: string): boolean {
  return FORBIDDEN_FIELD_CHARS.test(value);
}

/**
 * Read a single non-empty header value case-insensitively.
 * Rejects multi-value arrays and duplicate keys differing only by case (fail-closed).
 */
function readSingleHeader(
  headers: Record<string, string | string[] | undefined>,
  targetName: string,
): string | undefined {
  let found: string | undefined;
  let seenCount = 0;

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== targetName) continue;
    seenCount++;
    if (seenCount > 1 || typeof value !== 'string' || value.length === 0) {
      return undefined;
    }
    found = value;
  }

  return found;
}

/**
 * Compute authenticated inter-node forwarding headers for one HTTP hop.
 * Throws if `secret` or `nodeId` is empty so unsigned hops are never emitted by mistake.
 */
export function signForwardedHop(input: SignForwardedHopInput): ForwardedHopHeaders {
  const { secret, nodeId, method, path } = input;
  if (!secret || secret.trim().length === 0) {
    throw new Error('Cannot sign forwarded hop without a non-empty secret');
  }
  if (!nodeId || nodeId.trim().length === 0) {
    throw new Error('Cannot sign forwarded hop without a non-empty nodeId');
  }
  if (!method || method.trim().length === 0 || !path || path.trim().length === 0) {
    throw new Error('Cannot sign forwarded hop without a non-empty method and path');
  }
  if (hasForbiddenFieldChars(nodeId) || hasForbiddenFieldChars(method) || hasForbiddenFieldChars(path)) {
    throw new Error('Cannot sign forwarded hop with control characters in nodeId, method, or path');
  }
  const now = input.nowMs ?? Date.now();
  if (!Number.isFinite(now) || now < 0) {
    throw new Error('Cannot sign forwarded hop with an invalid timestamp');
  }
  const ts = String(Math.trunc(now));
  const sig = createHmac('sha256', secret)
    .update(buildSignaturePayload(ts, nodeId, method, path))
    .digest('hex');
  return {
    [FORWARDED_HOP_HEADER]: nodeId,
    [FORWARDED_HOP_TS_HEADER]: ts,
    [FORWARDED_HOP_SIG_HEADER]: sig,
  };
}

/**
 * Verify that an inbound request carries a valid, fresh HMAC signature from a peer node.
 * Always fails closed when the shared secret is unset or any header/field is missing, malformed, or skewed.
 */
export function verifyForwardedHop(input: VerifyForwardedHopInput): boolean {
  const { secret, headers, method, path } = input;
  if (!secret || secret.trim().length === 0) return false;
  if (!headers || !method || method.trim().length === 0 || !path || path.trim().length === 0) return false;

  const nodeId = readSingleHeader(headers, FORWARDED_HOP_HEADER);
  const tsRaw = readSingleHeader(headers, FORWARDED_HOP_TS_HEADER);
  const sigRaw = readSingleHeader(headers, FORWARDED_HOP_SIG_HEADER);
  if (!nodeId || nodeId.trim().length === 0 || !tsRaw || !sigRaw) return false;
  if (hasForbiddenFieldChars(nodeId) || hasForbiddenFieldChars(method) || hasForbiddenFieldChars(path)) return false;

  if (!INTEGER_MS_PATTERN.test(tsRaw)) return false;
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(ts)) return false;

  const now = input.nowMs ?? Date.now();
  const maxSkewMs = input.maxSkewMs ?? DEFAULT_FORWARDED_HOP_MAX_SKEW_MS;
  if (!Number.isFinite(now) || !Number.isFinite(maxSkewMs) || maxSkewMs < 0) return false;
  if (Math.abs(now - ts) > maxSkewMs) return false;

  if (!SHA256_HEX_PATTERN.test(sigRaw)) return false;
  const expected = createHmac('sha256', secret)
    .update(buildSignaturePayload(tsRaw, nodeId, method, path))
    .digest();
  const actual = Buffer.from(sigRaw, 'hex');
  if (actual.length !== expected.length) return false;

  return timingSafeEqual(actual, expected);
}

/**
 * Extract a single well-formed 64-hex challenge header value case-insensitively.
 * Rejects missing, malformed, multi-value, or duplicate challenge headers.
 */
export function extractNodeProofChallenge(headers?: Record<string, string | string[] | undefined>): string | undefined {
  if (!headers) return undefined;
  const raw = readSingleHeader(headers, NODE_PROOF_CHALLENGE_HEADER);
  if (!raw || !SHA256_HEX_PATTERN.test(raw)) return undefined;
  return raw;
}

/**
 * Compute a domain-separated HMAC-SHA256 membership proof binding a fresh challenge
 * to this node's normalized `NODE_URL`.
 */
export function signNodeProof(input: SignNodeProofInput): string {
  const { secret, challenge, nodeUrl } = input;
  if (!secret || secret.trim().length === 0) {
    throw new Error('Cannot sign node proof without a non-empty secret');
  }
  if (!challenge || !SHA256_HEX_PATTERN.test(challenge)) {
    throw new Error('Cannot sign node proof without a 64-hex challenge');
  }
  if (!nodeUrl || nodeUrl.trim().length === 0 || hasForbiddenFieldChars(nodeUrl)) {
    throw new Error('Cannot sign node proof without a valid non-empty nodeUrl');
  }
  return createHmac('sha256', secret).update(buildNodeProofPayload(challenge, nodeUrl)).digest('hex');
}

/**
 * Verify a paired node's membership proof against the shared secret, sent challenge,
 * and expected normalized `nodeUrl`. Fails closed on any missing or malformed input.
 */
export function verifyNodeProof(input: VerifyNodeProofInput): boolean {
  const { secret, challenge, nodeUrl, proof } = input;
  if (!secret || secret.trim().length === 0) return false;
  if (!challenge || !SHA256_HEX_PATTERN.test(challenge)) return false;
  if (!nodeUrl || nodeUrl.trim().length === 0 || hasForbiddenFieldChars(nodeUrl)) return false;
  if (typeof proof !== 'string' || !SHA256_HEX_PATTERN.test(proof)) return false;

  const expected = createHmac('sha256', secret).update(buildNodeProofPayload(challenge, nodeUrl)).digest();
  const actual = Buffer.from(proof, 'hex');
  if (actual.length !== expected.length) return false;

  return timingSafeEqual(actual, expected);
}
