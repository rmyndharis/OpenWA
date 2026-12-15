import { createHash, randomUUID } from 'crypto';
import { types } from 'node:util';
import { deserialize, serialize } from 'v8';
import {
  HostToWorkerMessage,
  PluginWorkerChannel,
  PluginLifecycleMethod,
  WorkerToHostMessage,
  SandboxStaticContext,
  SandboxDispatchContext,
  PluginLogLevel,
  SEND_CAP_VERBS,
  SANDBOX_MAX_INFLIGHT_CAPS,
} from './protocol';
import type { SearchQuery, SearchResults } from '../../../modules/search/search.types';
import { createLogger } from '../../../common/services/logger.service';

const logger = createLogger('PluginWorkerHost');

/**
 * Capability verbs whose host-side work IS an outbound message send. A media send (the URL
 * download — itself bounded at 30s by MEDIA_DOWNLOAD_TIMEOUT_MS — then the WhatsApp upload) can
 * legitimately outrun the lookup-oriented capTimeoutMs, and a cap timeout does NOT cancel the
 * underlying work: the worker would record a failure while the message still lands, and a plugin
 * retrying on that error would deliver a duplicate. These verbs therefore get
 * SEND_CAP_TIMEOUT_FACTOR × the base budget (see withCapTimeout), so the timeout stays a "wedged
 * call" signal instead of firing inside normal execution. The in-flight bound is unchanged.
 */
// The budget of a send verb (SEND_CAP_VERBS) as a multiple of capTimeoutMs (default 30s → 120s: the 30s media download +
// upload headroom).
const SEND_CAP_TIMEOUT_FACTOR = 4;

/** Longest worker-reported error kept for an exit message and the plugin's status. */
const MAX_WORKER_ERROR_CHARS = 500;

/** Longest text a worker reports in a result that the host keeps or forwards, and what stands for a non-string. */
const MAX_WORKER_TEXT_CHARS = 8192;
const NON_STRING_WORKER_VALUE = '[non-string worker value]';

/**
 * The text of a field a worker filled in: a string, cut to a bounded length, or a fixed marker for anything else.
 * Plugin code can post any value, so nothing is turned into text (String(), a template, an Error message) before this.
 */
function workerText(value: unknown): string {
  if (typeof value !== 'string') return NON_STRING_WORKER_VALUE;
  return value.length > MAX_WORKER_TEXT_CHARS ? `${value.slice(0, MAX_WORKER_TEXT_CHARS)}…[truncated]` : value;
}

/** Budgets bounding deterministic send-argument digesting so shared-reference DAGs cannot hang the host. */
const MAX_DIGEST_NODES = 10_000;
const MAX_DIGEST_DEPTH = 32;
const DIGEST_STRING_CHUNK_CHARS = 65_536;

/** Budgets bounding expanded IPC hook-result and search-result payloads before host adoption. */
const MAX_IPC_RESULT_NODES = 50_000;
const MAX_IPC_RESULT_DEPTH = 32;
const MAX_IPC_RESULT_BYTES = 4 * 1024 * 1024;

/** Budgets bounding worker-initiated capability request arguments before routing or digesting. */
const MAX_CAP_ARGS_NODES = 50_000;
const MAX_CAP_ARGS_DEPTH = 32;
const MAX_CAP_ARGS_BYTES = 4 * 1024 * 1024;
/** Wider byte ceiling for capability verbs that legitimately carry binary or base64 media payloads. */
const MAX_CAP_MEDIA_ARGS_BYTES = 128 * 1024 * 1024;
/** Maximum byte length accepted for a single BigInt crossing IPC bounds checks. */
const MAX_IPC_BIGINT_BYTES = 4 * 1024 * 1024;
const MEDIA_CAP_VERBS: ReadonlySet<string> = new Set(['net.fetch', 'conversation.send']);

function measureBigIntBytesOrOverflow(value: bigint, remainingBytes: number): number | null {
  const abs = value < 0n ? -value : value;
  if (abs < 0x1_0000_0000_0000_0000n) return 8;
  const cappedRemaining = Math.min(Math.max(remainingBytes, 0), MAX_IPC_BIGINT_BYTES);
  const maxBits = cappedRemaining * 8;
  if (maxBits <= 0 || BigInt.asUintN(maxBits, abs) !== abs) {
    return null;
  }
  return Math.max(8, Math.ceil(abs.toString(16).length / 2));
}

class DigestBudgetExceededError extends Error {
  constructor(reason: string) {
    super(`capability send payload exceeds digest limit: ${reason}`);
    this.name = 'DigestBudgetExceededError';
  }
}

interface DigestBudget {
  nodes: number;
  bytes: number;
  maxBytes: number;
}

function isArrayIndexInRange(key: string, len: number): boolean {
  if (key.length === 0) return false;
  const first = key.charCodeAt(0);
  if (first < 48 || first > 57) return false;
  if (key.length > 1 && first === 48) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < len && String(n) === key;
}

function chargeDigestBytes(budget: DigestBudget, bytes: number): void {
  budget.bytes += bytes;
  if (budget.bytes > budget.maxBytes) {
    throw new DigestBudgetExceededError(`expanded size exceeds ${budget.maxBytes} bytes`);
  }
}

function chargeDigestString(budget: DigestBudget, value: string): number {
  // UTF-8 byte length is always >= UTF-16 code unit length, so fail O(1) on giant strings first.
  if (value.length > budget.maxBytes - budget.bytes) {
    throw new DigestBudgetExceededError(`expanded size exceeds ${budget.maxBytes} bytes`);
  }
  const byteLen = Buffer.byteLength(value, 'utf8');
  chargeDigestBytes(budget, byteLen);
  return byteLen;
}

function chargeDigestBigInt(budget: DigestBudget, value: bigint): void {
  const bytes = measureBigIntBytesOrOverflow(value, budget.maxBytes - budget.bytes);
  if (bytes === null) {
    throw new DigestBudgetExceededError(
      `expanded size exceeds ${Math.min(budget.maxBytes, MAX_IPC_BIGINT_BYTES)} bytes`,
    );
  }
  chargeDigestBytes(budget, bytes);
}

function updateHashUtf8(hash: ReturnType<typeof createHash>, value: string): void {
  if (value.length <= DIGEST_STRING_CHUNK_CHARS) {
    hash.update(value, 'utf8');
    return;
  }
  let offset = 0;
  while (offset < value.length) {
    let end = Math.min(offset + DIGEST_STRING_CHUNK_CHARS, value.length);
    if (end < value.length) {
      const lastCode = value.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end++;
      }
    }
    hash.update(value.slice(offset, end), 'utf8');
    offset = end;
  }
}

/**
 * Stream normalized capability send arguments directly into SHA-256 with deterministic type tags,
 * length-prefixed delimiters, canonical sorted object keys, cycle protection, and strict visited-node,
 * byte, and depth budgets. Streaming avoids materializing a serialized copy of large media payloads.
 */
export function computeSendArgsDigest(root: unknown, maxBytes: number = MAX_CAP_ARGS_BYTES): string {
  const effectiveMaxBytes = Number.isFinite(maxBytes) ? maxBytes : MAX_CAP_MEDIA_ARGS_BYTES;
  const hash = createHash('sha256');
  const numBuf = Buffer.allocUnsafe(8);
  const ancestors = new Map<object, number>();
  const seenBuffers = new Set<ArrayBufferLike>();
  const budget: DigestBudget = { nodes: 0, bytes: 0, maxBytes: effectiveMaxBytes };

  const writeNumber = (tag: string, value: number): void => {
    hash.update(tag);
    if (Number.isNaN(value)) {
      numBuf.writeBigUInt64BE(0x7ff8_0000_0000_0000n, 0);
    } else {
      numBuf.writeDoubleBE(value, 0);
    }
    hash.update(numBuf);
  };

  const hashOptionalString = (field: unknown, depth: number): void => {
    if (typeof field === 'string') {
      const len = chargeDigestString(budget, field);
      hash.update(`S${len}:`);
      updateHashUtf8(hash, field);
    } else if (field === undefined) {
      hash.update('U');
    } else {
      visit(field, depth + 1);
    }
  };

  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_DIGEST_DEPTH) {
      throw new DigestBudgetExceededError(`nesting depth exceeds ${MAX_DIGEST_DEPTH}`);
    }
    budget.nodes++;
    if (budget.nodes > MAX_DIGEST_NODES) {
      throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
    }
    if (value === null) {
      chargeDigestBytes(budget, 8);
      hash.update('N');
      return;
    }
    switch (typeof value) {
      case 'undefined':
        chargeDigestBytes(budget, 8);
        hash.update('U');
        return;
      case 'boolean':
        chargeDigestBytes(budget, 8);
        hash.update(value ? 'T' : 'F');
        return;
      case 'number':
        chargeDigestBytes(budget, 8);
        writeNumber('D', value);
        return;
      case 'string': {
        const len = chargeDigestString(budget, value);
        hash.update(`S${len}:`);
        updateHashUtf8(hash, value);
        return;
      }
      case 'bigint': {
        chargeDigestBigInt(budget, value);
        const sign = value < 0n ? '-' : '+';
        const hex = (value < 0n ? -value : value).toString(16);
        hash.update(`I${sign}${hex.length}:`);
        updateHashUtf8(hash, hex);
        return;
      }
      case 'symbol': {
        const desc = String(value);
        const len = chargeDigestString(budget, desc);
        hash.update(`Y${len}:`);
        updateHashUtf8(hash, desc);
        return;
      }
      case 'function':
        chargeDigestBytes(budget, 8);
        hash.update('X');
        return;
      case 'object':
        break;
    }

    if (ArrayBuffer.isView(value)) {
      const viewCharge = !seenBuffers.has(value.buffer)
        ? (seenBuffers.add(value.buffer), Math.max(value.byteLength, value.buffer.byteLength))
        : value.byteLength;
      chargeDigestBytes(budget, viewCharge);
      const typeName = Buffer.isBuffer(value)
        ? 'Buffer'
        : typeof value.constructor?.name === 'string'
          ? value.constructor.name
          : 'ArrayBufferView';
      hash.update(`V${Buffer.byteLength(typeName, 'utf8')}:${typeName}:${value.byteLength}:`);
      hash.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return;
    }
    if (value instanceof ArrayBuffer || types.isArrayBuffer(value) || types.isSharedArrayBuffer(value)) {
      seenBuffers.add(value);
      chargeDigestBytes(budget, value.byteLength);
      const tag = types.isSharedArrayBuffer(value) ? 'H' : 'B';
      hash.update(`${tag}${value.byteLength}:`);
      hash.update(new Uint8Array(value));
      return;
    }
    if (value instanceof Date || types.isDate(value)) {
      chargeDigestBytes(budget, 8);
      writeNumber('t', Date.prototype.getTime.call(value));
      return;
    }
    if (value instanceof RegExp || types.isRegExp(value)) {
      const sourceLen = chargeDigestString(budget, value.source);
      const flagsLen = chargeDigestString(budget, value.flags);
      hash.update(`R${sourceLen}:`);
      updateHashUtf8(hash, value.source);
      hash.update(`:${flagsLen}:`);
      updateHashUtf8(hash, value.flags);
      return;
    }
    if (types.isStringObject(value)) {
      const str = String.prototype.valueOf.call(value);
      const len = chargeDigestString(budget, str);
      hash.update(`s${len}:`);
      updateHashUtf8(hash, str);
      return;
    }
    if (types.isBigIntObject(value)) {
      const bi = BigInt.prototype.valueOf.call(value);
      chargeDigestBigInt(budget, bi);
      const sign = bi < 0n ? '-' : '+';
      const hex = (bi < 0n ? -bi : bi).toString(16);
      hash.update(`i${sign}${hex.length}:`);
      updateHashUtf8(hash, hex);
      return;
    }
    if (types.isNumberObject(value)) {
      chargeDigestBytes(budget, 8);
      writeNumber('d', Number.prototype.valueOf.call(value));
      return;
    }
    if (types.isBooleanObject(value)) {
      chargeDigestBytes(budget, 8);
      hash.update(Boolean.prototype.valueOf.call(value) ? 'b1' : 'b0');
      return;
    }

    const ancestorDepth = ancestors.get(value);
    if (ancestorDepth !== undefined) {
      chargeDigestBytes(budget, 8);
      hash.update(`C${depth - ancestorDepth};`);
      return;
    }

    if (Array.isArray(value)) {
      const len = value.length;
      if (len > MAX_DIGEST_NODES - budget.nodes) {
        throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
      }
      const extraKeys = Object.keys(value).filter(k => !isArrayIndexInRange(k, len));
      if (len + extraKeys.length > MAX_DIGEST_NODES - budget.nodes) {
        throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
      }
      extraKeys.sort();
      ancestors.set(value, depth);
      try {
        hash.update(`A${len}:`);
        for (let i = 0; i < len; i++) {
          if (!(i in value)) {
            budget.nodes++;
            if (budget.nodes > MAX_DIGEST_NODES) {
              throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
            }
            chargeDigestBytes(budget, 4);
            hash.update('_');
          } else {
            visit(value[i], depth + 1);
          }
        }
        if (extraKeys.length > 0) {
          hash.update(`+${extraKeys.length}:`);
          const rec = value as unknown as Record<string, unknown>;
          for (const key of extraKeys) {
            const keyLen = chargeDigestString(budget, key);
            hash.update(`K${keyLen}:`);
            updateHashUtf8(hash, key);
            visit(rec[key], depth + 1);
          }
        }
        hash.update(';');
      } finally {
        ancestors.delete(value);
      }
      return;
    }
    if (types.isMap(value)) {
      if (value.size * 2 > MAX_DIGEST_NODES - budget.nodes) {
        throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
      }
      ancestors.set(value, depth);
      try {
        hash.update(`M${value.size}:`);
        for (const [k, v] of value.entries()) {
          visit(k, depth + 1);
          visit(v, depth + 1);
        }
        hash.update(';');
      } finally {
        ancestors.delete(value);
      }
      return;
    }
    if (types.isSet(value)) {
      if (value.size > MAX_DIGEST_NODES - budget.nodes) {
        throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
      }
      ancestors.set(value, depth);
      try {
        hash.update(`E${value.size}:`);
        for (const item of value.values()) {
          visit(item, depth + 1);
        }
        hash.update(';');
      } finally {
        ancestors.delete(value);
      }
      return;
    }
    if (types.isNativeError(value)) {
      const extraKeys = Object.keys(value);
      if (extraKeys.length > MAX_DIGEST_NODES - budget.nodes) {
        throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
      }
      extraKeys.sort();
      ancestors.set(value, depth);
      try {
        hash.update('!');
        hashOptionalString(value.name, depth);
        hashOptionalString(value.message, depth);
        hashOptionalString(value.stack, depth);
        if ('cause' in value) {
          hash.update('c');
          visit((value as { cause?: unknown }).cause, depth + 1);
        } else {
          hash.update('n');
        }
        hash.update(`+${extraKeys.length}:`);
        const rec = value as unknown as Record<string, unknown>;
        for (const key of extraKeys) {
          const keyLen = chargeDigestString(budget, key);
          hash.update(`K${keyLen}:`);
          updateHashUtf8(hash, key);
          visit(rec[key], depth + 1);
        }
        hash.update(';');
      } finally {
        ancestors.delete(value);
      }
      return;
    }

    const keys = Object.keys(value);
    if (keys.length > MAX_DIGEST_NODES - budget.nodes) {
      throw new DigestBudgetExceededError(`visited node count exceeds ${MAX_DIGEST_NODES}`);
    }
    keys.sort();
    const proto = Object.getPrototypeOf(value) as object | null;
    ancestors.set(value, depth);
    try {
      if (proto === Object.prototype || proto === null) {
        hash.update(`O${keys.length}:`);
      } else {
        const ctorName =
          typeof (proto as { constructor?: { name?: unknown } }).constructor?.name === 'string'
            ? (proto as { constructor: { name: string } }).constructor.name
            : '';
        hash.update(`P${Buffer.byteLength(ctorName, 'utf8')}:${ctorName}:${keys.length}:`);
      }
      const rec = value as Record<string, unknown>;
      for (const key of keys) {
        const keyLen = chargeDigestString(budget, key);
        hash.update(`K${keyLen}:`);
        updateHashUtf8(hash, key);
        visit(rec[key], depth + 1);
      }
      hash.update(';');
    } finally {
      ancestors.delete(value);
    }
  };

  visit(root, 0);
  return hash.digest('hex').slice(0, 16);
}

/**
 * Iterative expanded-size, node-count, and nesting-depth check for untrusted worker IPC replies.
 * Counts every visit of shared references (only active ancestors break cycles) so a compact
 * structured-clone DAG cannot expand into a host event-loop hang or OOM in downstream JSON.stringify.
 */
function checkExpandedPayloadBounds(
  root: unknown,
  limits: { maxNodes: number; maxDepth: number; maxBytes: number },
): string | null {
  const { maxNodes, maxDepth, maxBytes } = limits;
  let nodes = 0;
  let bytes = 0;

  const chargeBytes = (n: number): string | null => {
    if (maxBytes === Infinity) return null;
    bytes += n;
    return bytes > maxBytes ? `expanded size exceeds ${maxBytes} bytes` : null;
  };
  const chargeString = (s: string, overhead = 2): string | null => {
    if (maxBytes === Infinity) return null;
    if (s.length + overhead > maxBytes - bytes) {
      return `expanded size exceeds ${maxBytes} bytes`;
    }
    bytes += (s.length < 32 ? s.length : Buffer.byteLength(s, 'utf8')) + overhead;
    return bytes > maxBytes ? `expanded size exceeds ${maxBytes} bytes` : null;
  };
  const chargeBigInt = (bi: bigint): string | null => {
    const remaining = maxBytes === Infinity ? MAX_IPC_BIGINT_BYTES : maxBytes - bytes;
    const biBytes = measureBigIntBytesOrOverflow(bi, remaining);
    if (biBytes === null) {
      return `expanded size exceeds ${maxBytes === Infinity ? MAX_IPC_BIGINT_BYTES : maxBytes} bytes`;
    }
    return chargeBytes(biBytes);
  };

  type WalkFrame =
    | { kind: 'array'; arr: unknown[]; index: number; extraKeys: string[]; extraIndex: number; depth: number }
    | { kind: 'object'; obj: Record<string, unknown>; keys: string[]; index: number; depth: number }
    | {
        kind: 'map';
        obj: Map<unknown, unknown>;
        iter: IterableIterator<[unknown, unknown]>;
        pendingValue?: unknown;
        hasPending: boolean;
        depth: number;
      }
    | { kind: 'set'; obj: Set<unknown>; iter: IterableIterator<unknown>; depth: number };

  const stack: WalkFrame[] = [];
  const ancestors = new Set<object>();
  const seenBuffers = new Set<ArrayBufferLike>();

  const enter = (value: unknown, depth: number): string | null => {
    nodes++;
    if (nodes > maxNodes) return `expanded node count exceeds ${maxNodes}`;
    if (depth > maxDepth) return `nesting depth exceeds ${maxDepth}`;

    if (value === null) return chargeBytes(4);
    switch (typeof value) {
      case 'string':
        return chargeString(value, 2);
      case 'boolean':
        return chargeBytes(value ? 4 : 5);
      case 'number':
        return chargeBytes(Number.isFinite(value) ? 1 : 4);
      case 'bigint':
        return chargeBigInt(value);
      case 'undefined':
      case 'function':
      case 'symbol':
        return chargeBytes(4);
      case 'object':
        break;
    }

    const obj = value;
    if (ancestors.has(obj)) return chargeBytes(10);

    if (ArrayBuffer.isView(obj)) {
      if (!seenBuffers.has(obj.buffer)) {
        seenBuffers.add(obj.buffer);
        return chargeBytes(Math.max(obj.byteLength, obj.buffer.byteLength) + 2);
      }
      return chargeBytes(obj.byteLength + 2);
    }
    if (types.isArrayBuffer(obj) || types.isSharedArrayBuffer(obj)) {
      seenBuffers.add(obj);
      return chargeBytes(obj.byteLength + 2);
    }
    if (types.isDate(obj)) {
      return chargeBytes(26);
    }
    if (types.isRegExp(obj)) {
      return chargeString(obj.source, obj.flags.length + 2);
    }
    if (types.isStringObject(obj)) {
      return chargeString(String.prototype.valueOf.call(obj), 2);
    }
    if (types.isBigIntObject(obj)) {
      return chargeBigInt(BigInt.prototype.valueOf.call(obj));
    }
    if (types.isNumberObject(obj) || types.isBooleanObject(obj)) {
      return chargeBytes(4);
    }

    if (Array.isArray(obj)) {
      const len = obj.length;
      const err = chargeBytes(len === 0 ? 2 : len + 1);
      if (err) return err;
      if (len > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
      const extraKeys = Object.keys(obj).filter(k => !isArrayIndexInRange(k, len));
      if (len + extraKeys.length > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
      if (len > 0 || extraKeys.length > 0) {
        if (depth + 1 > maxDepth) return `nesting depth exceeds ${maxDepth}`;
        ancestors.add(obj);
        stack.push({ kind: 'array', arr: obj, index: 0, extraKeys, extraIndex: 0, depth: depth + 1 });
      }
      return null;
    }

    if (types.isMap(obj)) {
      const entryCount = obj.size;
      if (entryCount * 2 > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
      const err = chargeBytes(entryCount * 2 + 2);
      if (err) return err;
      if (entryCount > 0) {
        if (depth + 1 > maxDepth) return `nesting depth exceeds ${maxDepth}`;
        ancestors.add(obj);
        stack.push({ kind: 'map', obj, iter: obj.entries(), hasPending: false, depth: depth + 1 });
      }
      return null;
    }

    if (types.isSet(obj)) {
      const entryCount = obj.size;
      if (entryCount > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
      const err = chargeBytes(entryCount + 2);
      if (err) return err;
      if (entryCount > 0) {
        if (depth + 1 > maxDepth) return `nesting depth exceeds ${maxDepth}`;
        ancestors.add(obj);
        stack.push({ kind: 'set', obj, iter: obj.values(), depth: depth + 1 });
      }
      return null;
    }

    const baseErr = chargeBytes(2);
    if (baseErr) return baseErr;
    const keys = types.isNativeError(obj)
      ? [...new Set(['name', 'message', 'stack', ...('cause' in obj ? ['cause'] : []), ...Object.keys(obj)])]
      : Object.keys(obj);
    if (keys.length > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
    if (keys.length > 0) {
      if (depth + 1 > maxDepth) return `nesting depth exceeds ${maxDepth}`;
      ancestors.add(obj);
      stack.push({ kind: 'object', obj: obj as Record<string, unknown>, keys, index: 0, depth: depth + 1 });
    }
    return null;
  };

  const rootErr = enter(root, 0);
  if (rootErr) return rootErr;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.kind === 'array') {
      if (frame.index < frame.arr.length) {
        const err = enter(frame.arr[frame.index++], frame.depth);
        if (err) return err;
      } else if (frame.extraIndex < frame.extraKeys.length) {
        const key = frame.extraKeys[frame.extraIndex++];
        const keyErr = chargeString(key, 3);
        if (keyErr) return keyErr;
        const err = enter((frame.arr as unknown as Record<string, unknown>)[key], frame.depth);
        if (err) return err;
      } else {
        ancestors.delete(frame.arr);
        stack.pop();
      }
    } else if (frame.kind === 'map') {
      if (frame.hasPending) {
        const val = frame.pendingValue;
        frame.pendingValue = undefined;
        frame.hasPending = false;
        const err = enter(val, frame.depth);
        if (err) return err;
      } else {
        const next = frame.iter.next();
        if (next.done) {
          ancestors.delete(frame.obj);
          stack.pop();
        } else {
          const [k, v] = next.value;
          frame.pendingValue = v;
          frame.hasPending = true;
          const err = enter(k, frame.depth);
          if (err) return err;
        }
      }
    } else if (frame.kind === 'set') {
      const next = frame.iter.next();
      if (next.done) {
        ancestors.delete(frame.obj);
        stack.pop();
      } else {
        const err = enter(next.value, frame.depth);
        if (err) return err;
      }
    } else {
      if (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index++];
        const keyErr = chargeString(key, 3);
        if (keyErr) return keyErr;
        const err = enter(frame.obj[key], frame.depth);
        if (err) return err;
      } else {
        ancestors.delete(frame.obj);
        stack.pop();
      }
    }
  }
  return null;
}

/**
 * Fast conservative byte estimate for a host-dispatched hook payload so a hook-result budget can
 * accommodate legitimate large media payloads while keeping node and depth limits strict.
 * Visits each unique object at most once and bounds node traversal so cycles never stall dispatch.
 */
function estimateDispatchedPayloadBytes(root: unknown): number {
  let bytes = 0;
  let nodes = 0;
  const visited = new Set<object>();
  const stack: unknown[] = [root];

  while (stack.length > 0 && nodes < MAX_IPC_RESULT_NODES) {
    const value = stack.pop();
    nodes++;
    if (value === null || value === undefined) {
      bytes += 4;
      continue;
    }
    switch (typeof value) {
      case 'string':
        bytes += (value.length < 32 ? value.length : Buffer.byteLength(value, 'utf8')) + 2;
        continue;
      case 'boolean':
      case 'number':
      case 'function':
      case 'symbol':
        bytes += 8;
        continue;
      case 'bigint': {
        const biBytes = measureBigIntBytesOrOverflow(value, MAX_IPC_BIGINT_BYTES);
        bytes += biBytes ?? MAX_IPC_BIGINT_BYTES;
        continue;
      }
      case 'object':
        break;
    }
    const obj = value;
    if (visited.has(obj)) continue;
    visited.add(obj);

    if (ArrayBuffer.isView(obj) || types.isArrayBuffer(obj) || types.isSharedArrayBuffer(obj)) {
      bytes += obj.byteLength + 2;
      continue;
    }
    if (types.isDate(obj)) {
      bytes += 26;
      continue;
    }
    if (types.isRegExp(obj)) {
      bytes += Buffer.byteLength(obj.source, 'utf8') + obj.flags.length + 2;
      continue;
    }
    if (types.isStringObject(obj)) {
      const s = String.prototype.valueOf.call(obj);
      bytes += (s.length < 32 ? s.length : Buffer.byteLength(s, 'utf8')) + 2;
      continue;
    }
    if (types.isBigIntObject(obj)) {
      const biBytes = measureBigIntBytesOrOverflow(BigInt.prototype.valueOf.call(obj), MAX_IPC_BIGINT_BYTES);
      bytes += biBytes ?? MAX_IPC_BIGINT_BYTES;
      continue;
    }
    if (types.isNumberObject(obj) || types.isBooleanObject(obj)) {
      bytes += 4;
      continue;
    }
    if (Array.isArray(obj)) {
      bytes += obj.length + 2;
      const remaining = MAX_IPC_RESULT_NODES - nodes;
      const limit = Math.min(obj.length, remaining);
      for (let i = 0; i < limit; i++) {
        stack.push(obj[i]);
      }
      continue;
    }
    if (types.isMap(obj)) {
      bytes += obj.size * 2 + 2;
      let remaining = MAX_IPC_RESULT_NODES - nodes;
      for (const [k, v] of obj.entries()) {
        if (remaining <= 0) break;
        stack.push(k, v);
        remaining -= 2;
      }
      continue;
    }
    if (types.isSet(obj)) {
      bytes += obj.size + 2;
      let remaining = MAX_IPC_RESULT_NODES - nodes;
      for (const item of obj.values()) {
        if (remaining <= 0) break;
        stack.push(item);
        remaining--;
      }
      continue;
    }
    bytes += 2;
    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      continue;
    }
    const record = obj as Record<string, unknown>;
    const remaining = MAX_IPC_RESULT_NODES - nodes;
    const limit = Math.min(keys.length, remaining);
    for (let i = 0; i < limit; i++) {
      const key = keys[i];
      bytes += key.length + 3;
      try {
        stack.push(record[key]);
      } catch {
        // Skip throwing host getters; postMessage will surface any clone failure.
      }
    }
  }
  return bytes;
}

/**
 * Timed-out hook dispatches whose in-flight claim is still honoured, per worker. A handler that never
 * returns would otherwise keep one entry per dispatch for as long as the worker lives; past this many,
 * the oldest claim is given back.
 */
const MAX_LATE_HOOK_CLAIMS = 32;

/**
 * Hook events the gateway fires for every message it stores or removes: a backlog stored at reconnect, or a cleared
 * chat, brings hundreds. They reach the worker at most SANDBOX_PACED_HOOK_LANES at a time, those of one stored row in
 * the order they came (see pacedHookLane), so the capability calls of a handler that mirrors each (an outside index)
 * stay within the host's bound instead of being refused. No caller reads their result, and the bridge holds the hook
 * chain for one only while it waits for room (see HookDispatchOptions.waitForRoom), never for its handler.
 */
export const PACED_HOOK_EVENTS: ReadonlySet<string> = new Set(['message:persisted', 'message:deleted']);

/**
 * How many dispatches of each paced event (see PACED_HOOK_EVENTS) one plugin may have waiting for their turn, the two
 * events counted apart, and those whose emitter waits for room (the chat purge) apart again, so they never take the
 * room of the others; SANDBOX_MAX_QUEUED_HOOK_BYTES bounds what they hold. A wedged handler keeps its turn until the
 * turn's ceiling (see PluginWorkerHost.startTurn), so messages arriving faster would otherwise pile up for good; past
 * either bound, one is refused with an error, which the bridge logs and shows in the plugin's health, unless its
 * emitter waits for room: the chat purge does, handing its deletions over one at a time as room is made, and waits on
 * while the plugin's handlers keep returning (see PluginWorkerHost.pacedMovedAt); one whose handlers returned nothing
 * for a whole budget is wedged, and costs the purge one wait, not one per row.
 */
export const SANDBOX_MAX_QUEUED_HOOKS = 10000;

/**
 * The serialized bytes (payload and config) of the dispatches one plugin may have waiting for their turn, per tally of
 * SANDBOX_MAX_QUEUED_HOOKS: 64 MiB, the recovery queue's budget. A stored row can carry its media inline, up to
 * MEDIA_DOWNLOAD_MAX_BYTES, and an echo merge's deletion the whole dropped row. One that would take its tally's total
 * past it is refused like one past SANDBOX_MAX_QUEUED_HOOKS, unless none of that tally is waiting, so a single larger
 * row still goes.
 */
export const SANDBOX_MAX_QUEUED_HOOK_BYTES = 64 * 1024 * 1024;

/**
 * Paced hook dispatches one plugin runs at once, each lane a chain of its own: half the capability calls the host runs
 * for it at once, so a handler making up to two calls at a time stays within SANDBOX_MAX_INFLIGHT_CAPS.
 */
export const SANDBOX_PACED_HOOK_LANES = SANDBOX_MAX_INFLIGHT_CAPS / 2;

/**
 * The lane of a paced dispatch: a stable hash (FNV-1a) of its session and the id of the stored row it names, so the
 * events of one row run in the order they were fired. One that names no row goes to lane 0.
 */
export function pacedHookLane(sessionId: string | undefined, data: unknown): number {
  const id = (data as { message?: { id?: unknown } | null } | null | undefined)?.message?.id;
  if (typeof id !== 'string') return 0;
  const key = `${sessionId ?? ''}:${id}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return (hash >>> 0) % SANDBOX_PACED_HOOK_LANES;
}

/**
 * The tally a paced dispatch waits in (see SANDBOX_MAX_QUEUED_HOOKS): its event's, or for one whose emitter waits for
 * room, a tally of its own beside it.
 */
function pacedTally(event: string, waitForRoom?: boolean): string {
  return waitForRoom ? `${event}, waiting for room` : event;
}

interface PacedRoomWaiter {
  letIn: () => boolean;
  abort: (error: string) => void;
}

/** The dispatches of one tally waiting for their turn, and those still waiting for room to join them. */
interface PacedWaiting {
  count: number;
  bytes: number;
  // Oldest first; each lets its dispatch in and answers true when it fits (see PluginWorkerHost.dispatchHook).
  roomWaiters: PacedRoomWaiter[];
}

/** Why one more dispatch of `bytes` serialized bytes finds no room among the waiting ones of its tally, if so. */
function pacedFull(waiting: PacedWaiting, bytes: number): string | undefined {
  if (waiting.count >= SANDBOX_MAX_QUEUED_HOOKS) {
    return `too many queued notifications (limit ${SANDBOX_MAX_QUEUED_HOOKS})`;
  }
  if (waiting.bytes > 0 && waiting.bytes + bytes > SANDBOX_MAX_QUEUED_HOOK_BYTES) {
    return `queued notifications past ${SANDBOX_MAX_QUEUED_HOOK_BYTES} bytes`;
  }
  return undefined;
}

/** Bounded cache sizing for per-dispatch deterministic send deduplication across webhook retries. */
const WEBHOOK_SEND_DEDUP_MAX = 1024;
const WEBHOOK_SEND_DEDUP_TTL_MS = 15 * 60 * 1000;
const MAX_NET_SCOPE_CACHE = 4096;

interface HookDispatchOptions {
  event: string;
  data: unknown;
  source: string;
  sessionId?: string;
  config?: Record<string, unknown>;
  // Events already in flight on the host's hook chain when this dispatch fires (the caller's
  // ancestors); forwarded so a capability call the handler makes is guarded against all of them.
  inFlight?: string[];
  failClosed?: boolean;
  timeoutMs: number;
  onTimeout?: () => void;
  // A paced event only: wait up to timeoutMs for room among the waiting ones of its event instead of being refused past
  // their bounds. onQueued is called once it has joined them, whether it waited or not.
  waitForRoom?: boolean;
  onQueued?: () => void;
  // The burst a dispatch that waits for room belongs to (a chat clear), different for each burst of its session: the
  // first of a burst to reach this host starts that burst's budget (see pacedMovedAt).
  burstId?: number;
}

interface ActiveCapEntry {
  controller: AbortController;
  // Teardown: the worker is gone, so the call is dropped and nothing is posted.
  cancel?: (reason: Error) => void;
  // Out of time while the worker lives: the call is answered with `reason`, as at its own timeout.
  expire?: (reason: Error) => void;
}

interface InFlightDispatchEntry {
  context: SandboxDispatchContext;
  hookEvent?: string;
  inFlight?: string[];
  kind: 'hook' | 'webhook';
  deadlineAt?: number;
  // Webhook: ends the dispatch as timed out (504) and answers its in-flight calls with the dispatch timeout.
  timeOut?: () => void;
  deliveryKey?: string;
  sendSeqByHash: Map<string, number>;
  activeCaps: Set<ActiveCapEntry>;
}

interface WebhookSendDedupEntry {
  expiresAt: number;
  hasResolved: boolean;
  value?: unknown;
  pending?: Promise<unknown>;
}

/** Storage KV verbs eligible for bounded host-side queueing while active cap slots are full. */
const STORAGE_CAP_VERBS: ReadonlySet<string> = new Set([
  'storage.get',
  'storage.set',
  'storage.delete',
  'storage.list',
]);

interface QueuedStorageCap {
  message: Extract<WorkerToHostMessage, { kind: 'cap' }>;
  dispatchEntry?: InFlightDispatchEntry;
  dispatchContext?: SandboxDispatchContext;
}

/** Worker replies that finish a host request; one arriving during a liveness probe restarts its window. */
const PROGRESS_KINDS: ReadonlySet<WorkerToHostMessage['kind']> = new Set([
  'lifecycle-result',
  'hook-result',
  'webhook-result',
  'health-result',
  'search-result',
]);

/** Host-side capability dispatcher invoked for worker-initiated `cap` requests. */
export type CapabilityDispatcher = ((
  verb: string,
  args: unknown[],
  dispatchContext?: SandboxDispatchContext,
  signal?: AbortSignal,
) => Promise<unknown>) & {
  /**
   * Optional synchronous authorization check run before send deduplication or capability execution
   * so plugins lacking the required permission cannot trigger argument digesting.
   */
  assertAuthorized?: (verb: string) => void;
};

/**
 * Host-side driver for a single untrusted plugin running in a worker. Owns the request/response
 * correlation over a {@link PluginWorkerChannel}: it posts `load`/`lifecycle` messages and resolves
 * the matching promise when the worker replies, and fails every outstanding call if the worker dies.
 * Capability, hook, webhook, search and health traffic use their own correlated message kinds over
 * the same channel.
 */
export class PluginWorkerHost {
  private nextId = 1;
  private ready = false;
  private dead = false;
  private readyWaiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];
  private readonly pending = new Map<
    number,
    { resolve: () => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly hookPending = new Map<
    number,
    {
      resolve: (result: { continue: boolean; data?: unknown; error?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
      // A paced dispatch: its result, on time or late, is the plugin moving (see pacedMovedAt).
      paced?: boolean;
      maxResultBytes: number;
    }
  >();
  private readonly webhookPending = new Map<
    number,
    {
      resolve: (result: {
        status: number;
        headers?: Record<string, string>;
        body?: string;
        ok: boolean;
        error?: string;
      }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly healthPending = new Map<
    number,
    { resolve: (result: { healthy: boolean; message?: string }) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly searchPending = new Map<
    number,
    {
      resolve: (result: { ok: true; results: SearchResults } | { ok: false; error: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  // Dispatches that timed out host-side while their handler may still be running in the worker, oldest
  // first, each with the release of the in-flight claim it still holds. See holdLateClaim.
  private readonly lateHookClaims = new Map<number, () => void>();
  // The turn of the last paced hook dispatch of each lane (see pacedHookLane): the next one of that lane starts once
  // it has ended. The ends of the turns still running (see startTurn), and per tally (see pacedTally) the dispatches
  // waiting for their turn (see SANDBOX_MAX_QUEUED_HOOKS, SANDBOX_MAX_QUEUED_HOOK_BYTES) and those waiting for room.
  private readonly pacedHooks: Array<Promise<unknown>> = Array.from({ length: SANDBOX_PACED_HOOK_LANES }, () =>
    Promise.resolve(),
  );
  private readonly pacedTurns = new Set<() => void>();
  private readonly pacedWaiting = new Map<string, PacedWaiting>(
    [...PACED_HOOK_EVENTS]
      .flatMap(event => [pacedTally(event), pacedTally(event, true)])
      .map(tally => [tally, { count: 0, bytes: 0, roomWaiters: [] }]),
  );
  // When a result of a paced dispatch, of either event or tally, last came back from the worker, when the plugin last
  // took up paced work with none of it running or waiting, and per clear (its session and burstId) when the first
  // deletion of it reached this host, most recent last (see pacedMovedAt).
  private pacedResultAt = 0;
  private pacedIdleAt = 0;
  private readonly pacedClearStarts = new Map<string, number>();
  // Host-authoritative session/instance context and in-flight hook event chain for active hook
  // and webhook dispatches, keyed by a host-generated dispatchId. Looked up when a worker issues a
  // capability call so the host never trusts worker-supplied session, instance, or hook claims.
  private readonly inFlightDispatches = new Map<string, InFlightDispatchEntry>();
  // Bounded deterministic send-outcome cache keyed per webhook delivery & send ordinal (or explicit caller key)
  // so BullMQ retries never replay duplicate outbound sends when a previous attempt already sent or is still running.
  private readonly webhookSendDedups = new Map<string, WebhookSendDedupEntry>();
  // Active capability calls; cancelled (signal aborted + timeout timer cleared) on terminate() or exit.
  private readonly activeCaps = new Set<ActiveCapEntry>();
  // Host-minted opaque tokens mapping concrete hook sessionIds for floated off-dispatch net.fetch calls.
  private readonly sessionToNetScopeId = new Map<string, string>();
  private readonly netScopeIdToSession = new Map<string, string>();

  // Worker-initiated capability calls currently running host-side, bounded by maxInFlightCaps.
  private inFlightCaps = 0;
  // Capability calls that timed out host-side whose underlying promise has not yet settled.
  private unsettledTimedOutCaps = 0;
  // Bounded FIFO wait queue for storage.* capability requests arriving while inFlightCaps is at
  // maxInFlightCaps (total active + unsettled + queued capped at maxInFlightCaps * 2).
  private readonly queuedStorageCaps: QueuedStorageCap[] = [];
  // True once terminate() is called, so onExit can tell a deliberate kill (disable/enable-failure) from an
  // unexpected worker crash — only the latter is logged as a warning.
  private terminated = false;
  // The last error the worker reported (an uncaught exception arrives as one just before the exit), kept for
  // the exit: once the worker is ready no load() waits for it. Plugin-chosen text, so one bounded line.
  private lastWorkerError?: string;
  // The liveness probe in flight, if any, and whether onUnresponsive has already fired (it fires once).
  private probe?: { id: number; timer: ReturnType<typeof setTimeout> };
  private unresponsiveReported = false;
  // Timestamp of the last worker response proving its event loop turned (ready, pong, or dispatch result).
  private lastWorkerActivityAt = Date.now();
  // Optional periodic idle liveness check started once load() resolves ready; cleared on exit/terminate.
  private idleLivenessTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly channel: PluginWorkerChannel,
    // Runs a worker-initiated capability call host-side (validating permission + session scope before
    // the real verb). Absent => the worker has no capabilities (e.g. before the bridge is wired).
    private readonly capDispatcher?: CapabilityDispatcher,
    // Called when the worker subscribes a handler to an event, so the host can register a shim with
    // the hook manager that dispatches into the worker.
    private readonly onHookSubscribe?: (event: string, priority?: number) => void,
    // Called when the worker claims an ingress route (registered a webhook handler for it), so the
    // host can record it against the manifest-declared routes (mirrors onHookSubscribe for ingress).
    private readonly onWebhookSubscribe?: (route: string) => void,
    // Routes a worker plugin's ctx.logger.* call to the host's per-plugin logger.
    private readonly onLog?: (level: PluginLogLevel, message: string, meta?: Record<string, unknown>) => void,
    // Runs a worker-initiated capability call inside the in-flight hook context, so a capability that
    // re-fires an event this worker is currently handling is short-circuited (re-entrancy across IPC).
    // Absent => capability calls run with no hook guard (e.g. before the bridge is wired, or in tests).
    private readonly runWithHookGuard?: (inFlightEvents: string[], run: () => Promise<unknown>) => Promise<unknown>,
    // Max worker-initiated capability calls the host will run concurrently for this worker. When this many
    // cap requests are in flight, further cap messages are rejected with an error cap-result (the worker
    // sees a thrown Error) instead of queuing host-side work — bounding the aggregate sendText/net.fetch/
    // storage load a single sandboxed plugin can trigger. Absent/undefined => no cap (legacy behavior).
    private readonly maxInFlightCaps?: number,
    // Called when the worker sends `search-provider-register` (the plugin called ctx.registerSearchProvider),
    // so the host can create a PluginSearchProvider and register it. Mirrors onHookSubscribe /
    // onWebhookSubscribe for the search bridge. Absent => the host ignores the declaration (e.g. tests).
    private readonly onSearchProviderRegister?: () => void,
    // Called once after the worker exits (crash or terminate), after in-flight calls are drained, so the
    // loader can release plugin-owned host resources (e.g. unregister a search provider the worker declared).
    // `reason` is the last error the worker reported before it exited, when it reported one.
    private readonly onExit?: (code: number, intentional: boolean, reason?: string) => void,
    // Host-side budget for ONE capability call. A worker whose calls hang would otherwise hold its
    // in-flight slots forever (self-DoS once maxInFlightCaps are all wedged). On timeout the worker gets
    // an error cap-result, the call's AbortSignal is aborted, and the slot frees (while unsettled late
    // promises remain bounded). Absent/undefined => no per-call timeout (legacy behavior).
    private readonly capTimeoutMs?: number,
    // After a hook/webhook/search/health timeout (or idle interval), the host pings the worker and waits
    // this long for the pong the bootstrap sends before any plugin code runs. A full window with neither
    // the pong nor any other dispatch result means the worker's event loop is blocked (a slow async handler
    // still answers), and onUnresponsive is called once so the caller can terminate it. Either absent =>
    // no probing (legacy behavior).
    private readonly livenessTimeoutMs?: number,
    private readonly onUnresponsive?: () => void,
    // Optional interval (ms) for periodic idle liveness probing once load() reports ready. Defaults to 0
    // (disabled) so unit tests remain deterministic; production passes 30_000 ms.
    private readonly livenessIntervalMs = 0,
  ) {
    this.channel.onMessage(message => this.handleMessage(message));
    this.channel.onExit(code => this.handleExit(code));
  }

  private getOrCreateNetScopeId(sessionId: string): string {
    const existing = this.sessionToNetScopeId.get(sessionId);
    if (existing !== undefined) {
      this.sessionToNetScopeId.delete(sessionId);
      this.sessionToNetScopeId.set(sessionId, existing);
      this.netScopeIdToSession.delete(existing);
      this.netScopeIdToSession.set(existing, sessionId);
      return existing;
    }
    while (this.sessionToNetScopeId.size >= MAX_NET_SCOPE_CACHE) {
      const oldestSession = this.sessionToNetScopeId.keys().next().value;
      if (oldestSession === undefined) break;
      const oldestToken = this.sessionToNetScopeId.get(oldestSession);
      this.sessionToNetScopeId.delete(oldestSession);
      if (oldestToken !== undefined) this.netScopeIdToSession.delete(oldestToken);
    }
    const token = randomUUID();
    this.sessionToNetScopeId.set(sessionId, token);
    this.netScopeIdToSession.set(token, sessionId);
    return token;
  }

  /**
   * Dispatch a hook event to the worker and await its handler result. Bounded by `timeoutMs`: if the
   * worker's handler is slow or wedged, this resolves `{ continue: true }` so the host's hook chain
   * is never stalled by an untrusted plugin (and `onTimeout` flags it for the caller). When the worker
   * reports that one of its handlers threw, the resolved `error` carries the first failure so the
   * caller can surface it — the chain still fails open. A paced event (see PACED_HOOK_EVENTS) is serialized
   * as fired, and only that copy waits for the earlier ones of its lane (see pacedHookLane); one past
   * SANDBOX_MAX_QUEUED_HOOKS or SANDBOX_MAX_QUEUED_HOOK_BYTES of its tally (see pacedTally) waiting is refused, unless
   * it waits for room (waitForRoom): it is let in where a waiting one of its tally has its turn, and waits on while the
   * plugin keeps moving for its clear (see pacedMovedAt), refused only once its timeoutMs pass with no move, or at
   * once when there was none for that long before. Its timeout runs from when it is dispatched and answers the caller,
   * while the lane waits until the handler is done (see startTurn).
   */
  dispatchHook(options: HookDispatchOptions): Promise<{ continue: boolean; data?: unknown; error?: string }> {
    if (this.dead || this.terminated) {
      return Promise.resolve({ continue: true, error: 'plugin worker is no longer running' });
    }
    const waiting = this.pacedWaiting.get(pacedTally(options.event, options.waitForRoom));
    if (!waiting) return this.dispatchHookNow(options);
    // The waiting closures keep `queued` and the serialized copy, never the emitter's object or a config built for it.
    const { data: fired, config, waitForRoom, onQueued, burstId, ...queued } = options;
    // The clear it belongs to, kept per session so that a clear of another session never moves its time.
    const clear = burstId === undefined ? undefined : `${options.sessionId ?? ''}\0${burstId}`;
    if (clear !== undefined && !this.pacedClearStarts.has(clear)) {
      // The first deletion of its clear to reach this plugin, however the plugin joined the clear (two clears of one
      // session running at once each keep their own): that clear's budget starts here, whatever waits before it.
      // Bounded like the sessions of getOrCreateNetScopeId, the oldest dropped first.
      this.pacedClearStarts.set(clear, Date.now());
      if (this.pacedClearStarts.size > MAX_NET_SCOPE_CACHE) {
        this.pacedClearStarts.delete(this.pacedClearStarts.keys().next().value!);
      }
    }
    // Taken up with none of its paced work running or waiting: nothing of what comes next could have been answered yet,
    // as when a clear it already received resumes after a pause longer than the budget (its database stalled).
    if (this.pacedTurns.size === 0 && [...this.pacedWaiting.values()].every(tally => tally.count === 0)) {
      this.pacedIdleAt = Date.now();
    }
    if (!waitForRoom && waiting.count >= SANDBOX_MAX_QUEUED_HOOKS) {
      return Promise.resolve({ continue: true, error: `hook dispatch refused: ${pacedFull(waiting, 0)}` });
    }
    const lane = pacedHookLane(options.sessionId, fired);
    let payload: Buffer | undefined;
    try {
      // Posted when its turn comes: serialized now, as posting would copy it, since an emitter may change it meanwhile
      // (a failed send drops the media bytes of the row it announced as PENDING); one that cannot be is refused here.
      payload = serialize({ data: fired, config });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const bytes = payload.length;
    const enqueue = (): Promise<{ continue: boolean; data?: unknown; error?: string }> => {
      waiting.count++;
      waiting.bytes += bytes;
      let endTurn!: () => void;
      const turn = new Promise<void>(resolve => (endTurn = resolve));
      const dispatched = this.pacedHooks[lane].then(() => {
        waiting.count--;
        waiting.bytes -= bytes;
        // The room this makes goes to those waiting for it, oldest first, each one that fits.
        waiting.roomWaiters = waiting.roomWaiters.filter(waiter => !waiter.letIn());
        // A Buffer in a payload comes back as a view over the whole serialized copy (no emitter sends one today).
        const copy = deserialize(payload!) as Pick<HookDispatchOptions, 'data' | 'config'>;
        payload = undefined; // posted from here on: the copy is not kept either
        return this.dispatchHookNow({ ...queued, ...copy }, endTurn);
      });
      void dispatched.catch(() => endTurn()); // a dispatch that failed holds no lane
      this.pacedHooks[lane] = turn;
      onQueued?.();
      return dispatched;
    };
    const full = pacedFull(waiting, bytes);
    if (full === undefined) return enqueue();
    if (!waitForRoom) return Promise.resolve({ continue: true, error: `hook dispatch refused: ${full}` });
    // Not moving for a whole budget: a wedged plugin, and a wait would only hold the emitter.
    if (Date.now() - this.pacedMovedAt(clear) >= queued.timeoutMs) {
      return Promise.resolve({
        continue: true,
        error: `hook dispatch refused: ${full} and the plugin returned nothing in ${queued.timeoutMs}ms`,
      });
    }
    return new Promise(resolve => {
      const since = Date.now();
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const abort = (error: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onQueued?.();
        resolve({ continue: true, error });
      };
      // Once its budget passed, it waits on until a whole budget passes with the plugin not moving.
      const expire = (): void => {
        if (settled) return;
        if (this.dead || this.terminated) {
          waiting.roomWaiters = waiting.roomWaiters.filter(other => other !== entry);
          abort('plugin worker is no longer running');
          return;
        }
        const left = this.pacedMovedAt(clear) + queued.timeoutMs - Date.now();
        if (left > 0) {
          timer = setTimeout(expire, left);
          return;
        }
        settled = true;
        waiting.roomWaiters = waiting.roomWaiters.filter(other => other !== entry);
        const reason = pacedFull(waiting, bytes);
        resolve({ continue: true, error: `hook dispatch refused: ${reason} after waiting ${Date.now() - since}ms` });
      };
      timer = setTimeout(expire, queued.timeoutMs);
      // Let in where the room is made, before another waiter can take it.
      const letIn = (): boolean => {
        if (settled) return true;
        if (this.dead || this.terminated) {
          abort('plugin worker is no longer running');
          return true;
        }
        if (pacedFull(waiting, bytes) !== undefined) return false;
        settled = true;
        clearTimeout(timer);
        resolve(enqueue());
        return true;
      };
      const entry: PacedRoomWaiter = { letIn, abort };
      waiting.roomWaiters.push(entry);
    });
  }

  /**
   * When the plugin last moved for a deletion of `clear` waiting for room: the latest of the first deletion of that
   * clear to reach this host (see HookDispatchOptions.burstId), which covers a plugin idle before it, one that joined it
   * mid-way (loaded, activated for the session) and a clear behind an earlier one, a paced dispatch's result coming
   * back from the worker, on time or late, which covers a plugin that keeps working, and the plugin taking up paced work
   * with none running or waiting, which covers a clear it already received resuming after a pause. A clear in another
   * session moves nothing here, nor does a turn a given-back late claim or the ceiling starts: no result came back, and
   * a plugin with a handler still running is not taking up work after none.
   */
  private pacedMovedAt(clear: string | undefined): number {
    const started = clear === undefined ? 0 : (this.pacedClearStarts.get(clear) ?? 0);
    return Math.max(this.pacedResultAt, this.pacedIdleAt, started);
  }

  /**
   * Start the turn of a paced dispatch about to be posted. It ends once, through the returned function, when the
   * dispatch is over (the worker's result, a late one included, or its late claim given back), at once when the worker
   * exits or is terminated, or at a ceiling: the longest one capability call may wait on the host, so a handler that
   * never returns holds its lane no longer than its calls are counted. No ceiling without a capability timeout.
   */
  private startTurn(onEnd: () => void): () => void {
    let ceiling: ReturnType<typeof setTimeout> | undefined;
    const end = (): void => {
      if (!this.pacedTurns.delete(end)) return;
      clearTimeout(ceiling);
      onEnd();
    };
    this.pacedTurns.add(end);
    if (this.capTimeoutMs !== undefined) ceiling = setTimeout(end, this.capTimeoutMs * SEND_CAP_TIMEOUT_FACTOR);
    return end;
  }

  private dispatchHookNow(
    options: HookDispatchOptions,
    // The end of a paced dispatch's turn, which can come after its result was resolved (see startTurn).
    endTurn?: () => void,
  ): Promise<{ continue: boolean; data?: unknown; error?: string }> {
    // Fail fast on a dead worker: a post-crash dispatchHook (the hook shim still holds the stale host
    // reference) would otherwise post to the dead worker and stall the chain for the full timeout before
    // resolving. Populating `error` lets fail-closed callers reject the send while fail-open callers continue.
    if (this.dead || this.terminated) {
      endTurn?.();
      return Promise.resolve({ continue: true, error: 'plugin worker is no longer running' });
    }
    // Read here and posted below, outside every closure: a pending dispatch keeps only onTimeout and timeoutMs, never
    // the posted payload (the caller's result comes from the worker's hook-result).
    const { event, data, sessionId, source, config, failClosed, onTimeout, timeoutMs } = options;
    const dispatchedBytes = estimateDispatchedPayloadBytes(data);
    const maxResultBytes = Math.max(MAX_IPC_RESULT_BYTES, dispatchedBytes + MAX_IPC_RESULT_BYTES);
    const id = this.nextId++;
    const dispatchId = randomUUID();
    const netScopeId = sessionId && sessionId !== '*' ? this.getOrCreateNetScopeId(sessionId) : undefined;
    const inFlight = [...new Set([...(options.inFlight ?? []), event])];
    this.inFlightDispatches.set(dispatchId, {
      context: { sessionId },
      hookEvent: event,
      inFlight,
      kind: 'hook',
      sendSeqByHash: new Map(),
      activeCaps: new Set(),
    });
    let fail!: (error: unknown) => void;
    const pending = new Promise<{ continue: boolean; data?: unknown; error?: string }>((resolve, reject) => {
      let released = false;
      const turn = endTurn && this.startTurn(endTurn);
      const release = (): void => {
        if (released) return;
        released = true;
        this.lateHookClaims.delete(id);
        this.inFlightDispatches.delete(dispatchId);
        turn?.();
      };
      // settle gives the in-flight claim back on every exit path that ends the dispatch (the worker's
      // result, a late one included, or the crash drain) since it is what the hookPending entry's resolve
      // runs. Resolving a second time is a no-op, so a late result only releases the claim.
      const settle = (result: { continue: boolean; data?: unknown; error?: string }): void => {
        release();
        resolve(result);
      };
      const timer = setTimeout(() => {
        onTimeout?.();
        this.probeLiveness();
        // The chain moves on without this plugin, but its handler is still running in the worker, and
        // a capability call it makes from here on still names this dispatch. Retain both the in-flight
        // re-entrancy claim and the dispatch context until the late result arrives, eviction past
        // MAX_LATE_HOOK_CLAIMS, or worker exit.
        resolve({ continue: true, error: `hook timed out after ${timeoutMs}ms` });
        this.holdLateClaim(id, release);
      }, timeoutMs);
      this.hookPending.set(id, { resolve: settle, timer, paced: endTurn !== undefined, maxResultBytes });
      fail = error => {
        clearTimeout(timer);
        this.hookPending.delete(id);
        release();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
    });
    try {
      this.channel.postMessage({
        kind: 'hook',
        id,
        dispatchId,
        ...(netScopeId ? { netScopeId } : {}),
        event,
        data,
        sessionId,
        source,
        config,
        inFlight,
        ...(failClosed ? { failClosed: true } : {}),
      });
    } catch (error) {
      fail(error);
    }
    return pending;
  }

  /**
   * Keep the claim of a timed-out dispatch until the worker answers it or exits, bounded by
   * {@link MAX_LATE_HOOK_CLAIMS}. The hookPending entry stays too, so the late result finds it.
   */
  private holdLateClaim(id: number, release: () => void): void {
    this.lateHookClaims.set(id, release);
    if (this.lateHookClaims.size <= MAX_LATE_HOOK_CLAIMS) return;
    const [oldest, giveBack] = this.lateHookClaims.entries().next().value as [number, () => void];
    const waiter = this.hookPending.get(oldest);
    if (waiter) clearTimeout(waiter.timer);
    this.hookPending.delete(oldest); // an answer this late is ignored
    giveBack();
  }

  /**
   * Dispatch a verified inbound webhook to the worker and await its handler result. Cloned from
   * dispatchHook and bounded by `timeoutMs`: a slow or wedged worker resolves ok:false with 504, and a
   * mid-dispatch worker crash is drained to 502 in handleExit. The ingress job throws on either, so the
   * queued delivery is retried or dead-lettered rather than waiting forever.
   */
  dispatchWebhook(options: {
    instanceId: string;
    route: string;
    method: string;
    headers: Record<string, string>;
    query: Record<string, string>;
    body: string;
    rawBody: string;
    verified: boolean;
    deliveryId: string;
    dedupKey?: string;
    sessionId?: string;
    config?: Record<string, unknown>;
    timeoutMs: number;
    onTimeout?: () => void;
  }): Promise<{ status: number; headers?: Record<string, string>; body?: string; ok: boolean; error?: string }> {
    // Fail fast on a dead worker — mirrors the in-flight crash-drain's 502 (handleExit) so a post-crash
    // dispatchWebhook returns immediately instead of waiting the full timeout for a worker that's gone.
    if (this.dead || this.terminated) return Promise.resolve({ ok: false, status: 502 });
    const id = this.nextId++;
    const dispatchId = randomUUID();
    const effectiveDedupId = options.dedupKey ?? options.deliveryId;
    const deliveryKey = effectiveDedupId ? `${options.instanceId}:${options.route}:${effectiveDedupId}` : undefined;
    const dispatchEntry: InFlightDispatchEntry = {
      context: { sessionId: options.sessionId, instanceId: options.instanceId },
      kind: 'webhook',
      deadlineAt: performance.now() + options.timeoutMs,
      deliveryKey,
      sendSeqByHash: new Map(),
      activeCaps: new Set(),
    };
    this.inFlightDispatches.set(dispatchId, dispatchEntry);
    return new Promise((resolve, reject) => {
      const settle = (result: {
        status: number;
        headers?: Record<string, string>;
        body?: string;
        ok: boolean;
        error?: string;
      }): void => {
        this.inFlightDispatches.delete(dispatchId);
        resolve(result);
      };
      // Run by the dispatch timer, and by the timer of a call the deadline ends, whichever comes due first: the
      // plugin and the delivery then report this timeout however the two timers are ordered.
      const timeOut = (): void => {
        // Each call is answered: a call left without a reply keeps its place among the worker's unanswered
        // calls for good.
        const timeoutReason = new Error(`webhook dispatch timed out after ${options.timeoutMs}ms`);
        for (const cap of dispatchEntry.activeCaps) cap.expire?.(timeoutReason);
        dispatchEntry.activeCaps.clear();
        const evicted: QueuedStorageCap[] = [];
        let i = 0;
        while (i < this.queuedStorageCaps.length) {
          if (this.queuedStorageCaps[i].dispatchEntry === dispatchEntry) {
            evicted.push(...this.queuedStorageCaps.splice(i, 1));
          } else {
            i++;
          }
        }
        for (const item of evicted) {
          this.safePostCapResult({
            kind: 'cap-result',
            id: item.message.id,
            ok: false,
            error: timeoutReason.message,
          });
        }
        if (!this.webhookPending.delete(id)) return; // the handler already answered, or the worker exited
        clearTimeout(timer);
        this.inFlightDispatches.delete(dispatchId);
        options.onTimeout?.();
        this.probeLiveness();
        resolve({ ok: false, status: 504 }); // the ingress job retries or dead-letters the delivery
      };
      dispatchEntry.timeOut = timeOut;
      const timer = setTimeout(timeOut, options.timeoutMs);
      this.webhookPending.set(id, { resolve: settle, timer });
      try {
        this.channel.postMessage({
          kind: 'webhook',
          id,
          dispatchId,
          instanceId: options.instanceId,
          route: options.route,
          method: options.method,
          headers: options.headers,
          query: options.query,
          body: options.body,
          rawBody: options.rawBody,
          verified: options.verified,
          deliveryId: options.deliveryId,
          sessionId: options.sessionId,
          config: options.config,
        });
      } catch (error) {
        clearTimeout(timer);
        this.webhookPending.delete(id);
        this.inFlightDispatches.delete(dispatchId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Dispatch a search query to a plugin that registered as a SearchProvider and await its result.
   * Bounded by `timeoutMs`: a slow/wedged worker resolves ok:false (the caller throws) rather than
   * hanging the /search request. A mid-search worker crash is drained to ok:false in handleExit.
   */
  dispatchSearch(options: {
    query: SearchQuery;
    timeoutMs: number;
  }): Promise<{ ok: true; results: SearchResults } | { ok: false; error: string }> {
    if (this.dead || this.terminated)
      return Promise.resolve({ ok: false, error: 'plugin worker is no longer running' });
    const id = this.nextId++;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.searchPending.delete(id);
        this.probeLiveness();
        resolve({ ok: false, error: 'search timed out' });
      }, options.timeoutMs);
      this.searchPending.set(id, { resolve, timer });
      try {
        this.channel.postMessage({ kind: 'search', id, query: options.query });
      } catch (error) {
        clearTimeout(timer);
        this.searchPending.delete(id);
        resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /**
   * Load the plugin module in the worker; resolves once it reports `ready`, rejects if it errors.
   * When `timeoutMs` is given, a worker that never reports ready rejects the call (the caller then
   * tears the worker down) so a wedged module load can't hang enable forever.
   */
  load(mainPath: string, context?: SandboxStaticContext, timeoutMs?: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.dead || this.terminated) return reject(new Error('plugin worker is no longer running'));
      if (this.ready) return resolve();
      const waiter: { resolve: () => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
        resolve,
        reject,
      };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          const index = this.readyWaiters.indexOf(waiter);
          if (index !== -1) this.readyWaiters.splice(index, 1);
          reject(new Error(`plugin worker load timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.readyWaiters.push(waiter);
      try {
        this.channel.postMessage(context ? { kind: 'load', mainPath, context } : { kind: 'load', mainPath });
      } catch (error) {
        if (waiter.timer) clearTimeout(waiter.timer);
        const index = this.readyWaiters.indexOf(waiter);
        if (index !== -1) this.readyWaiters.splice(index, 1);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Invoke a plugin lifecycle method in the worker; resolves/rejects on the correlated result.
   * When `timeoutMs` is given, a method that never replies rejects the call so a wedged
   * onLoad/onEnable/onDisable can't hang the enable/disable request indefinitely.
   */
  runLifecycle(method: PluginLifecycleMethod, timeoutMs?: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.dead || this.terminated) return reject(new Error('plugin worker is no longer running'));
      const id = this.nextId++;
      const entry: { resolve: () => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
        resolve,
        reject,
      };
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`plugin worker lifecycle '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this.channel.postMessage({ kind: 'lifecycle', id, method });
      } catch (error) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Push a config update to the worker so it refreshes ctx.config and runs onConfigChange. Fire-and-forget. */
  sendConfigChange(config: Record<string, unknown>): void {
    if (this.dead || this.terminated) return;
    try {
      this.channel.postMessage({ kind: 'config-change', config });
    } catch (error) {
      logger.warn('Failed to post config-change to plugin worker', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Ask the worker plugin to run healthCheck(). Bounded by `timeoutMs`: a wedged plugin resolves to
   * unhealthy rather than hanging the health endpoint.
   */
  healthCheck(timeoutMs: number): Promise<{ healthy: boolean; message?: string }> {
    if (this.dead || this.terminated)
      return Promise.resolve({ healthy: false, message: 'plugin worker is no longer running' });
    const id = this.nextId++;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.healthPending.delete(id);
        this.probeLiveness();
        resolve({ healthy: false, message: 'health check timed out' });
      }, timeoutMs);
      this.healthPending.set(id, { resolve, timer });
      try {
        this.channel.postMessage({ kind: 'health-check', id });
      } catch (error) {
        clearTimeout(timer);
        this.healthPending.delete(id);
        resolve({ healthy: false, message: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /**
   * Ask the worker whether its event loop is still turning. A dispatch timeout alone cannot tell a
   * slow async handler (harmless: its side effect still lands) from a synchronous loop that will never
   * yield and keeps queueing every later dispatch; the bootstrap answers a ping before plugin code, so
   * only the latter stays silent past livenessTimeoutMs.
   */
  private probeLiveness(): void {
    if (this.livenessTimeoutMs === undefined || !this.onUnresponsive) return;
    if (this.dead || this.terminated || this.probe || this.unresponsiveReported) return;
    const id = this.nextId++;
    this.armProbe(id);
    try {
      this.channel.postMessage({ kind: 'ping', id });
    } catch {
      this.disarmProbe(id);
    }
  }

  private disarmProbe(id: number): void {
    if (this.probe?.id === id) {
      clearTimeout(this.probe.timer);
      this.probe = undefined;
    }
  }

  // (Re)start the probe window. The port is FIFO, so a worker working through a burst of dispatches
  // reads the ping only after that backlog; every result it sends meanwhile proves its loop is turning
  // and restarts the window (handleMessage). Only a full window with no answer at all is reported.
  // The verdict waits one loop turn: after a host-side stall the timers phase runs before the poll
  // phase that delivers port messages, so a pong already queued must be read before judging. A pong
  // or a re-arm handled in between replaces this.probe, which the timer comparison detects.
  private armProbe(id: number): void {
    if (this.probe) clearTimeout(this.probe.timer);
    const timer = setTimeout(
      () =>
        setImmediate(() => {
          if (this.probe?.timer !== timer) return;
          this.probe = undefined;
          if (this.dead || this.terminated || this.unresponsiveReported) return;
          this.unresponsiveReported = true;
          this.onUnresponsive?.();
        }),
      this.livenessTimeoutMs,
    );
    this.probe = { id, timer };
  }

  private startIdleLivenessMonitor(): void {
    if (
      this.idleLivenessTimer ||
      this.livenessIntervalMs <= 0 ||
      this.livenessTimeoutMs === undefined ||
      !this.onUnresponsive ||
      this.dead ||
      this.terminated
    ) {
      return;
    }
    const timer = setInterval(() => {
      if (this.dead || this.terminated || this.unresponsiveReported) {
        this.stopIdleLivenessMonitor();
        return;
      }
      if (this.probe) return;
      if (Date.now() - this.lastWorkerActivityAt >= this.livenessIntervalMs) {
        this.probeLiveness();
      }
    }, this.livenessIntervalMs);
    timer.unref?.();
    this.idleLivenessTimer = timer;
  }

  private stopIdleLivenessMonitor(): void {
    if (this.idleLivenessTimer) {
      clearInterval(this.idleLivenessTimer);
      this.idleLivenessTimer = undefined;
    }
  }

  private abortActiveCaps(reason: Error): void {
    const entries = [...this.activeCaps];
    this.activeCaps.clear();
    for (const entry of entries) {
      if (!entry.controller.signal.aborted) entry.controller.abort(reason);
      entry.cancel?.(reason);
    }
  }

  private drainPacedRoomWaiters(error: string): void {
    for (const waiting of this.pacedWaiting.values()) {
      const waiters = waiting.roomWaiters.splice(0, waiting.roomWaiters.length);
      for (const waiter of waiters) waiter.abort(error);
    }
  }

  /** Tear the worker down. */
  terminate(): Promise<void> {
    this.terminated = true;
    this.queuedStorageCaps.length = 0;
    this.drainPacedRoomWaiters('plugin worker is no longer running');
    for (const end of [...this.pacedTurns]) end();
    this.stopIdleLivenessMonitor();
    this.abortActiveCaps(new Error('plugin worker terminated'));
    this.inFlightDispatches.clear();
    this.sessionToNetScopeId.clear();
    this.netScopeIdToSession.clear();
    return this.channel.terminate();
  }

  private handleMessage(message: WorkerToHostMessage): void {
    // Plugin code can post to parentPort directly, so a message is untrusted input. Anything that throws
    // here escapes the channel's listener as an uncaught exception and takes the whole host down.
    if (typeof message !== 'object' || message === null) return;
    try {
      this.routeMessage(message);
    } catch (error) {
      logger.warn(
        `Dropped a malformed sandbox worker message: ${error instanceof Error ? error.message : String(error)}`,
        { action: 'sandbox_worker_message_dropped' },
      );
    }
  }

  private routeMessage(message: WorkerToHostMessage): void {
    // Only answers to host requests count as progress: a synchronous loop can still post log, cap or
    // subscribe messages, but it cannot finish a dispatch.
    if (message.kind === 'ready' || message.kind === 'pong' || PROGRESS_KINDS.has(message.kind)) {
      this.lastWorkerActivityAt = Date.now();
    }
    if (this.probe && PROGRESS_KINDS.has(message.kind)) this.armProbe(this.probe.id);
    switch (message.kind) {
      case 'ready':
        this.ready = true;
        this.startIdleLivenessMonitor();
        this.drain(this.readyWaiters, w => {
          if (w.timer) clearTimeout(w.timer);
          w.resolve();
        });
        break;
      case 'error': {
        const text = workerText(message.error);
        this.lastWorkerError = text.replace(/\s+/g, ' ').slice(0, MAX_WORKER_ERROR_CHARS);
        const error = new Error(text);
        this.drain(this.readyWaiters, w => {
          if (w.timer) clearTimeout(w.timer);
          w.reject(error);
        });
        break;
      }
      case 'lifecycle-result': {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (waiter.timer) clearTimeout(waiter.timer);
        if (message.ok) waiter.resolve();
        else waiter.reject(new Error(workerText(message.error)));
        break;
      }
      case 'cap':
        this.handleCapRequest(message);
        break;
      case 'hook-subscribe':
        this.onHookSubscribe?.(
          workerText(message.event),
          typeof message.priority === 'number' && Number.isFinite(message.priority) ? message.priority : undefined,
        );
        break;
      case 'webhook-subscribe':
        this.onWebhookSubscribe?.(workerText(message.route));
        break;
      case 'log':
        this.onLog?.(message.level, message.message, message.meta);
        break;
      case 'hook-result': {
        const waiter = this.hookPending.get(message.id);
        if (!waiter) return;
        if (waiter.paced) this.pacedResultAt = Date.now();
        this.hookPending.delete(message.id);
        clearTimeout(waiter.timer);
        if (typeof message.continue !== 'boolean') {
          waiter.resolve({ continue: true, error: 'malformed hook-result: continue must be a boolean' });
          break;
        }
        if (message.data !== undefined) {
          const payloadError = checkExpandedPayloadBounds(message.data, {
            maxNodes: MAX_IPC_RESULT_NODES,
            maxDepth: MAX_IPC_RESULT_DEPTH,
            maxBytes: waiter.maxResultBytes,
          });
          if (payloadError) {
            waiter.resolve({ continue: true, error: `hook-result payload rejected: ${payloadError}` });
            break;
          }
        }
        const result: { continue: boolean; data?: unknown; error?: string } = { continue: message.continue };
        if (message.data !== undefined) result.data = message.data;
        if (message.error !== undefined) {
          const formatted = workerText(message.error);
          result.error = formatted.trim().length > 0 ? formatted : 'sandbox hook failed';
        }
        waiter.resolve(result);
        break;
      }
      case 'webhook-result': {
        const waiter = this.webhookPending.get(message.id);
        if (!waiter) return;
        this.webhookPending.delete(message.id);
        clearTimeout(waiter.timer);
        if (
          typeof message.status !== 'number' ||
          !Number.isInteger(message.status) ||
          message.status < 100 ||
          message.status > 599
        ) {
          waiter.resolve({
            ok: false,
            status: 502,
            error: 'malformed webhook-result: status must be an HTTP status integer',
          });
          break;
        }
        let safeHeaders: Record<string, string> | undefined;
        if (message.headers !== undefined) {
          if (typeof message.headers !== 'object' || message.headers === null || Array.isArray(message.headers)) {
            waiter.resolve({
              ok: false,
              status: 502,
              error: 'malformed webhook-result: headers must be a string record',
            });
            break;
          }
          const headersError = checkExpandedPayloadBounds(message.headers, {
            maxNodes: MAX_IPC_RESULT_NODES,
            maxDepth: MAX_IPC_RESULT_DEPTH,
            maxBytes: MAX_IPC_RESULT_BYTES,
          });
          if (headersError) {
            waiter.resolve({
              ok: false,
              status: 502,
              error: `webhook-result headers rejected: ${headersError}`,
            });
            break;
          }
          safeHeaders = {};
          let headersValid = true;
          for (const [k, v] of Object.entries(message.headers)) {
            if (typeof v !== 'string') {
              headersValid = false;
              break;
            }
            Object.defineProperty(safeHeaders, k, {
              value: v,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          if (!headersValid) {
            waiter.resolve({
              ok: false,
              status: 502,
              error: 'malformed webhook-result: header values must be strings',
            });
            break;
          }
        }
        if (message.body !== undefined) {
          if (typeof message.body !== 'string') {
            waiter.resolve({
              ok: false,
              status: 502,
              error: 'malformed webhook-result: body must be a string',
            });
            break;
          }
          if (Buffer.byteLength(message.body, 'utf8') > MAX_IPC_RESULT_BYTES) {
            waiter.resolve({
              ok: false,
              status: 502,
              error: `webhook-result body rejected: payload exceeds ${MAX_IPC_RESULT_BYTES} bytes`,
            });
            break;
          }
        }
        waiter.resolve({
          ok: message.error == null,
          status: message.status,
          headers: safeHeaders,
          body: message.body,
          error: message.error == null ? undefined : workerText(message.error),
        });
        break;
      }
      case 'health-result': {
        const waiter = this.healthPending.get(message.id);
        if (!waiter) return;
        this.healthPending.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve({
          // Plugin code returns what it likes; only a literal true reads as healthy.
          healthy: message.healthy === true,
          message: message.message === undefined ? undefined : workerText(message.message),
        });
        break;
      }
      case 'pong':
        if (this.probe?.id === message.id) {
          clearTimeout(this.probe.timer);
          this.probe = undefined;
        }
        break;
      case 'search-provider-register':
        this.onSearchProviderRegister?.();
        break;
      case 'search-result': {
        const waiter = this.searchPending.get(message.id);
        if (!waiter) return;
        this.searchPending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.ok) {
          const payloadError = checkExpandedPayloadBounds(message.results, {
            maxNodes: MAX_IPC_RESULT_NODES,
            maxDepth: MAX_IPC_RESULT_DEPTH,
            maxBytes: MAX_IPC_RESULT_BYTES,
          });
          if (payloadError) {
            waiter.resolve({ ok: false, error: `search-result payload rejected: ${payloadError}` });
            break;
          }
          waiter.resolve({ ok: true, results: message.results });
        } else {
          waiter.resolve({ ok: false, error: workerText(message.error) });
        }
        break;
      }
    }
  }

  private postCapError(id: number, error: string): void {
    this.safePostCapResult({ kind: 'cap-result', id, ok: false, error });
  }

  private handleCapRequest(message: Extract<WorkerToHostMessage, { kind: 'cap' }>): void {
    if (this.dead || this.terminated) return;
    if (typeof message.verb !== 'string') {
      this.postCapError(message.id, NON_STRING_WORKER_VALUE);
      return;
    }
    const isStorageVerb = STORAGE_CAP_VERBS.has(message.verb);
    if (this.maxInFlightCaps !== undefined && this.inFlightCaps >= this.maxInFlightCaps) {
      const storageCeiling = this.maxInFlightCaps * 2;
      if (
        !isStorageVerb ||
        this.inFlightCaps + this.unsettledTimedOutCaps + this.queuedStorageCaps.length >= storageCeiling
      ) {
        this.postCapError(
          message.id,
          `capability call rejected: too many concurrent capability calls (limit ${this.maxInFlightCaps})`,
        );
        return;
      }
    }
    if (
      this.maxInFlightCaps !== undefined &&
      this.inFlightCaps + this.unsettledTimedOutCaps >= this.maxInFlightCaps * 2
    ) {
      this.postCapError(
        message.id,
        `capability call rejected: too many unsettled timed-out capability calls (limit ${this.maxInFlightCaps * 2})`,
      );
      return;
    }
    if (!this.capDispatcher) {
      this.postCapError(message.id, 'no capability dispatcher');
      return;
    }
    let dispatchEntry: InFlightDispatchEntry | undefined;
    let dispatchContext: SandboxDispatchContext | undefined;
    if (message.dispatchId !== undefined) {
      if (typeof message.dispatchId !== 'string' || !this.inFlightDispatches.has(message.dispatchId)) {
        this.postCapError(message.id, 'capability call rejected: unknown or expired dispatch context');
        return;
      }
      dispatchEntry = this.inFlightDispatches.get(message.dispatchId);
      dispatchContext = dispatchEntry?.context;
    } else if (message.verb === 'net.fetch' && message.netScopeId !== undefined) {
      if (typeof message.netScopeId !== 'string' || !this.netScopeIdToSession.has(message.netScopeId)) {
        this.postCapError(message.id, 'capability call rejected: unknown or expired net scope context');
        return;
      }
      dispatchContext = { sessionId: this.netScopeIdToSession.get(message.netScopeId)! };
    }
    // Queue storage.* bursts behind active cap slots (up to maxInFlightCaps * 2 combined with
    // in-flight and unsettled caps, matching SANDBOX_MAX_PENDING_CAPS) so async KV I/O does not
    // reject legitimate Promise.all or unawaited storage bursts while keeping host concurrency bounded.
    if (isStorageVerb && this.maxInFlightCaps !== undefined && this.inFlightCaps >= this.maxInFlightCaps) {
      this.queuedStorageCaps.push({ message, dispatchEntry, dispatchContext });
      return;
    }
    void this.executeCapRequest(message, dispatchEntry, dispatchContext);
  }

  private safePostCapResult(message: Extract<HostToWorkerMessage, { kind: 'cap-result' }>): void {
    if (this.dead || this.terminated) return;
    try {
      this.channel.postMessage(message);
    } catch {
      /* channel already closing or closed */
    }
  }

  private drainQueuedStorageCaps(): void {
    if (this.dead || this.terminated) {
      this.queuedStorageCaps.length = 0;
      return;
    }
    while (
      this.queuedStorageCaps.length > 0 &&
      (this.maxInFlightCaps === undefined || this.inFlightCaps < this.maxInFlightCaps)
    ) {
      if (this.dead || this.terminated) {
        this.queuedStorageCaps.length = 0;
        return;
      }
      const next = this.queuedStorageCaps.shift()!;
      if (
        next.dispatchEntry?.kind === 'webhook' &&
        next.dispatchEntry.deadlineAt !== undefined &&
        next.dispatchEntry.deadlineAt <= performance.now()
      ) {
        next.dispatchEntry.timeOut?.();
        this.safePostCapResult({
          kind: 'cap-result',
          id: next.message.id,
          ok: false,
          error: 'webhook dispatch timed out',
        });
        continue;
      }
      if (
        this.maxInFlightCaps !== undefined &&
        this.inFlightCaps + this.unsettledTimedOutCaps >= this.maxInFlightCaps * 2
      ) {
        this.safePostCapResult({
          kind: 'cap-result',
          id: next.message.id,
          ok: false,
          error: `capability call rejected: too many unsettled timed-out capability calls (limit ${this.maxInFlightCaps * 2})`,
        });
        continue;
      }
      void this.executeCapRequest(next.message, next.dispatchEntry, next.dispatchContext);
    }
  }

  private async executeCapRequest(
    message: Extract<WorkerToHostMessage, { kind: 'cap' }>,
    dispatchEntry: InFlightDispatchEntry | undefined,
    dispatchContext: SandboxDispatchContext | undefined,
  ): Promise<void> {
    if (this.dead || this.terminated || !this.capDispatcher) return;
    const dispatcher = this.capDispatcher;
    if (dispatcher.assertAuthorized) {
      try {
        dispatcher.assertAuthorized(message.verb);
      } catch (error) {
        this.postCapError(message.id, error instanceof Error ? error.message : String(error));
        return;
      }
    }
    if (!Array.isArray(message.args)) {
      this.postCapError(message.id, 'capability call rejected: arguments must be an array');
      return;
    }
    const maxCapBytes =
      message.verb === 'storage.set'
        ? Infinity
        : MEDIA_CAP_VERBS.has(message.verb)
          ? MAX_CAP_MEDIA_ARGS_BYTES
          : MAX_CAP_ARGS_BYTES;
    try {
      const argsError = checkExpandedPayloadBounds(message.args, {
        maxNodes: MAX_CAP_ARGS_NODES,
        maxDepth: MAX_CAP_ARGS_DEPTH,
        maxBytes: maxCapBytes,
      });
      if (argsError) {
        this.postCapError(message.id, `capability arguments rejected: ${argsError}`);
        return;
      }
    } catch (error) {
      this.postCapError(message.id, error instanceof Error ? error.message : String(error));
      return;
    }
    const controller = new AbortController();
    let cancelledByTeardown = false;
    const capEntry: ActiveCapEntry = {
      controller,
      cancel: () => {
        cancelledByTeardown = true;
      },
    };
    this.activeCaps.add(capEntry);
    dispatchEntry?.activeCaps.add(capEntry);
    this.inFlightCaps++;
    try {
      const run = (): Promise<unknown> => dispatcher(message.verb, message.args, dispatchContext, controller.signal);
      // Always derive guardedEvents strictly from the host-recorded dispatch entry. Calls without
      // a valid host-issued dispatchId (timers, lifecycle, or an untrusted worker stripping
      // dispatchId) carry no hook guard so a worker can never spoof inFlight claims across dispatches.
      const guardedEvents = dispatchEntry?.inFlight ? [...dispatchEntry.inFlight] : [];
      const execute = (): Promise<unknown> =>
        this.runWithHookGuard && guardedEvents.length > 0 ? this.runWithHookGuard(guardedEvents, run) : run();
      const work =
        dispatchEntry?.kind === 'webhook' && SEND_CAP_VERBS.has(message.verb)
          ? this.runWebhookSendWithDedup(
              dispatchEntry,
              message.dispatchId!,
              message.verb,
              message.args,
              execute,
              maxCapBytes,
            )
          : execute();
      const result = await this.withCapTimeout(
        message.verb,
        work,
        capEntry,
        () => {
          cancelledByTeardown = true;
        },
        dispatchEntry?.kind === 'webhook' ? dispatchEntry : undefined,
      );
      if (!cancelledByTeardown && !this.dead && !this.terminated) {
        try {
          this.channel.postMessage({ kind: 'cap-result', id: message.id, ok: true, result });
        } catch (postError) {
          this.postCapError(message.id, postError instanceof Error ? postError.message : String(postError));
        }
      }
    } catch (error) {
      if (!cancelledByTeardown) {
        this.postCapError(message.id, error instanceof Error ? error.message : String(error));
      }
    } finally {
      this.activeCaps.delete(capEntry);
      dispatchEntry?.activeCaps.delete(capEntry);
      this.inFlightCaps--;
      this.drainQueuedStorageCaps();
    }
  }

  private runWebhookSendWithDedup(
    dispatchEntry: InFlightDispatchEntry,
    dispatchId: string,
    verb: string,
    args: unknown[],
    execute: () => Promise<unknown>,
    maxDigestBytes: number = MAX_CAP_ARGS_BYTES,
  ): Promise<unknown> {
    const firstArg = (Array.isArray(args) ? args[0] : undefined) as { idempotencyKey?: unknown } | undefined;
    const explicitKey =
      typeof firstArg?.idempotencyKey === 'string' && firstArg.idempotencyKey.length > 0
        ? firstArg.idempotencyKey
        : undefined;
    let autoKey: string | undefined;
    if (!explicitKey && dispatchEntry.deliveryKey) {
      let argsDigest: string;
      try {
        argsDigest = computeSendArgsDigest(args, maxDigestBytes);
      } catch (error) {
        if (error instanceof DigestBudgetExceededError) {
          return Promise.reject(error);
        }
        argsDigest = 'unserializable';
      }
      const seq = dispatchEntry.sendSeqByHash.get(argsDigest) ?? 0;
      dispatchEntry.sendSeqByHash.set(argsDigest, seq + 1);
      autoKey = `auto:${dispatchEntry.deliveryKey}:${verb}:${argsDigest}:${seq}`;
    }
    const dedupKey = explicitKey
      ? `explicit:${dispatchEntry.deliveryKey ?? dispatchId}:${verb}:${explicitKey}`
      : autoKey;
    if (!dedupKey) return execute();

    const now = Date.now();
    for (const [k, v] of this.webhookSendDedups) {
      if (v.expiresAt <= now && !v.pending) this.webhookSendDedups.delete(k);
    }

    const startFresh = (): Promise<unknown> => {
      while (this.webhookSendDedups.size >= WEBHOOK_SEND_DEDUP_MAX) {
        const oldest = this.webhookSendDedups.keys().next().value;
        if (oldest === undefined) break;
        this.webhookSendDedups.delete(oldest);
      }
      const record: WebhookSendDedupEntry = {
        expiresAt: Date.now() + WEBHOOK_SEND_DEDUP_TTL_MS,
        hasResolved: false,
      };
      let work: Promise<unknown>;
      try {
        work = execute();
      } catch (err) {
        work = Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      const tracked = work.then(
        value => {
          record.hasResolved = true;
          record.value = value;
          record.expiresAt = Date.now() + WEBHOOK_SEND_DEDUP_TTL_MS;
          record.pending = undefined;
          return value;
        },
        err => {
          if (this.webhookSendDedups.get(dedupKey) === record) {
            this.webhookSendDedups.delete(dedupKey);
          }
          record.pending = undefined;
          throw err;
        },
      );
      tracked.catch(() => undefined);
      record.pending = tracked;
      this.webhookSendDedups.set(dedupKey, record);
      return tracked;
    };

    const joinOrStart = (canRetry: boolean): Promise<unknown> => {
      const currentNow = Date.now();
      const existing = this.webhookSendDedups.get(dedupKey);
      if (existing && (existing.pending || existing.expiresAt > currentNow)) {
        if (existing.hasResolved) return Promise.resolve(existing.value);
        if (existing.pending) {
          return canRetry ? existing.pending.catch(() => joinOrStart(false)) : existing.pending;
        }
      }
      return startFresh();
    };
    return joinOrStart(true);
  }

  /**
   * Bound one capability call host-side. On timeout the caller (the worker) gets an error cap-result,
   * the call's AbortSignal is aborted, and the in-flight slot frees so a plugin whose calls hang can't
   * wedge all maxInFlightCaps slots into a self-DoS. If the underlying verb does not support cancellation,
   * its unsettled promise is counted against unsettledTimedOutCaps (capped at 2 * maxInFlightCaps combined
   * with inFlightCaps) and WARN-logged once it eventually settles. Send verbs (SEND_CAP_VERBS) run on a
   * wider budget that covers normal execution unless bounded by an active webhook deadline. A webhook
   * dispatch that reaches its deadline ends its in-flight calls the same way, through entry.expire, with
   * the dispatch timeout as the reason.
   */
  private withCapTimeout(
    verb: string,
    work: Promise<unknown>,
    entry: ActiveCapEntry,
    onTeardownCancel?: () => void,
    webhookDispatch?: InFlightDispatchEntry,
  ): Promise<unknown> {
    const configuredTimeoutMs =
      this.capTimeoutMs === undefined
        ? undefined
        : SEND_CAP_VERBS.has(verb)
          ? this.capTimeoutMs * SEND_CAP_TIMEOUT_FACTOR
          : this.capTimeoutMs;
    const deadlineAt = webhookDispatch?.deadlineAt;
    const remainingMs = deadlineAt !== undefined ? Math.max(0, deadlineAt - performance.now()) : undefined;
    const timeoutMs =
      configuredTimeoutMs !== undefined && remainingMs !== undefined
        ? Math.min(configuredTimeoutMs, remainingMs)
        : (configuredTimeoutMs ?? remainingMs);
    if (timeoutMs === undefined) return work;
    return new Promise((resolve, reject) => {
      let settled = false;
      const expire = (reason: Error): void => {
        if (settled) return;
        settled = true;
        entry.cancel = undefined;
        clearTimeout(timer);
        this.activeCaps.delete(entry);
        this.unsettledTimedOutCaps++;
        if (!entry.controller.signal.aborted) entry.controller.abort(reason);
        // Late settle: warn exactly once, whichever way the work ends, and release the unsettled slot.
        // These handlers also keep a late rejection from surfacing as an unhandled promise rejection.
        work.then(
          () => {
            this.unsettledTimedOutCaps = Math.max(0, this.unsettledTimedOutCaps - 1);
            if (!this.dead && !this.terminated) {
              this.onLog?.(
                'warn',
                `capability '${verb}' settled after the ${timeoutMs}ms host timeout; its late result was discarded`,
                { action: 'sandbox_cap_late_settle', verb },
              );
            }
          },
          (error: unknown) => {
            this.unsettledTimedOutCaps = Math.max(0, this.unsettledTimedOutCaps - 1);
            if (!this.dead && !this.terminated) {
              this.onLog?.(
                'warn',
                `capability '${verb}' failed after the ${timeoutMs}ms host timeout: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                { action: 'sandbox_cap_late_settle', verb },
              );
            }
          },
        );
        reject(reason);
      };
      const timer = setTimeout(() => {
        // When the dispatch's deadline is what ends this call, the dispatch ends with it, which answers this
        // call with the dispatch timeout and leaves the expiry below nothing to do.
        if (timeoutMs === remainingMs) webhookDispatch?.timeOut?.();
        expire(new Error(`capability '${verb}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      entry.expire = expire;
      entry.cancel = (reason: Error) => {
        if (settled) return;
        settled = true;
        entry.cancel = undefined;
        onTeardownCancel?.();
        clearTimeout(timer);
        // Swallow any late settlement after worker teardown so a hung promise never triggers
        // an unhandled rejection or post-teardown warning.
        work.then(
          () => undefined,
          () => undefined,
        );
        reject(reason);
      };
      work.then(
        result => {
          if (settled) return;
          settled = true;
          entry.cancel = undefined;
          clearTimeout(timer);
          resolve(result);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          entry.cancel = undefined;
          clearTimeout(timer);
          // The worker sees the dispatcher's failure verbatim when it is an Error; wrap anything else
          // (a hostile/buggy dispatcher rejecting with a non-Error must not break the wire shape).
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private handleExit(code: number): void {
    this.dead = true;
    this.queuedStorageCaps.length = 0;
    this.drainPacedRoomWaiters('plugin worker is no longer running');
    for (const end of [...this.pacedTurns]) end();
    this.stopIdleLivenessMonitor();
    this.abortActiveCaps(new Error(`plugin worker exited (code ${code})`));
    this.inFlightDispatches.clear();
    this.sessionToNetScopeId.clear();
    this.netScopeIdToSession.clear();
    if (this.probe) {
      clearTimeout(this.probe.timer);
      this.probe = undefined;
    }
    const error = new Error(
      `plugin worker exited unexpectedly (code ${code})${this.lastWorkerError ? `: ${this.lastWorkerError}` : ''}`,
    );
    this.drain(this.readyWaiters, w => {
      if (w.timer) clearTimeout(w.timer);
      w.reject(error);
    });
    this.pending.forEach(waiter => {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    });
    this.pending.clear();
    this.healthPending.forEach(({ resolve, timer }) => {
      clearTimeout(timer);
      resolve({ healthy: false, message: 'plugin worker exited' });
    });
    this.healthPending.clear();
    // Drain in-flight hooks too (symmetry with the maps above): carry an explicit error reason so
    // fail-closed callers can reject while fail-open callers unblock immediately on a worker crash
    // instead of stalling for the full hook timeout per in-flight hook.
    this.hookPending.forEach(({ resolve, timer }) => {
      clearTimeout(timer);
      resolve({ continue: true, error: 'plugin worker exited during hook dispatch' });
    });
    this.hookPending.clear();
    // Drain in-flight webhooks: a mid-dispatch worker crash returns 502 so the ingress job fails the
    // delivery now. (The per-dispatch timeout would eventually resolve 504, but the job should not
    // wait the full window when the worker is already known dead.)
    this.webhookPending.forEach(({ resolve, timer }) => {
      clearTimeout(timer);
      resolve({ ok: false, status: 502 });
    });
    this.webhookPending.clear();
    // Drain in-flight searches: a mid-query worker crash must reject (ok:false) so the /search caller
    // gets an error instead of waiting the full timeout for a worker that is already dead.
    this.searchPending.forEach(({ resolve, timer }) => {
      clearTimeout(timer);
      resolve({ ok: false, error: 'plugin worker exited' });
    });
    this.searchPending.clear();
    this.onExit?.(code, this.terminated, this.lastWorkerError);
  }

  private drain<T>(waiters: T[], fn: (w: T) => void): void {
    const current = waiters.splice(0, waiters.length);
    current.forEach(fn);
  }
}
