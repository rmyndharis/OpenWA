import { types } from 'node:util';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { Webhook } from '../entities/webhook.entity';
import { WebhookDeliveryFailure } from '../entities/webhook-delivery-failure.entity';
import type { WebhookPayload } from '../webhook-delivery.service';
import { recordWebhookDeliveryFailure } from './record-delivery-failure';
import { type LoggerService } from '../../../common/services/logger.service';
import { shedInlineMedia } from '../../../common/utils/inline-media';
import { incrementWebhookDeliveryFailures } from '../../../common/metrics/webhook-delivery-metrics';
import { redactSsrfError } from '../../../common/security/ssrf-guard';
import { HookManager } from '../../../core/hooks';
import { isPlainObject, isWebhookBeforeResult } from '../../../core/hooks/hook-results';

/**
 * Upper bound on the serialized webhook body after webhook:before hooks ran. Hook results are
 * untrusted: an unbounded mutation (or a genuinely huge media event) would POST a giant body and,
 * on failure, bloat the durable failure path. Oversize payloads are recorded as undelivered instead.
 * Default 1 MiB; override with WEBHOOK_MAX_PAYLOAD_BYTES.
 */
const DEFAULT_WEBHOOK_MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_WEBHOOK_JSON_NODES = 50_000;
const MAX_WEBHOOK_JSON_DEPTH = 64;

/**
 * Iterative lower-bound JSON size, node-count, and depth pre-check run before JSON.stringify.
 * Counts every visit of shared references (only active ancestors mark cycles) so a structured-clone
 * DAG in a hook payload cannot stall the event loop or exhaust heap inside JSON.stringify.
 * Throws TypeError on circular structures or BigInt values to preserve JSON.stringify error handling.
 */
function checkExpandedJsonBounds(
  root: unknown,
  maxBytes: number,
  maxNodes = MAX_WEBHOOK_JSON_NODES,
  maxDepth = MAX_WEBHOOK_JSON_DEPTH,
): string | null {
  let nodes = 0;
  let bytes = 0;

  const chargeBytes = (n: number): string | null => {
    bytes += n;
    return bytes > maxBytes ? `expanded size exceeds ${maxBytes} bytes` : null;
  };
  const chargeString = (s: string, overhead = 2): string | null => {
    // UTF-8 byte length is always >= UTF-16 code unit length; exact UTF-8 byte length is checked
    // after JSON.stringify once the payload passes this lower-bound guard.
    bytes += s.length + overhead;
    return bytes > maxBytes ? `expanded size exceeds ${maxBytes} bytes` : null;
  };

  type WalkFrame =
    | { kind: 'array'; arr: unknown[]; index: number; depth: number }
    | { kind: 'object'; obj: Record<string, unknown>; keys: string[]; index: number; depth: number };

  const stack: WalkFrame[] = [];
  const ancestors = new Set<object>();

  const enter = (value: unknown, depth: number, inArray: boolean): string | null => {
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
        throw new TypeError('Do not know how to serialize a BigInt');
      case 'undefined':
      case 'function':
      case 'symbol':
        return inArray ? chargeBytes(4) : null;
      case 'object':
        break;
    }

    const obj = value;
    if (ancestors.has(obj)) {
      throw new TypeError('Converting circular structure to JSON');
    }

    if (ArrayBuffer.isView(obj)) {
      const count = types.isDataView(obj) ? 0 : ((obj as { length?: number }).length ?? 0);
      return chargeBytes(count * 2 + 2);
    }
    if (types.isArrayBuffer(obj) || types.isSharedArrayBuffer(obj)) {
      return chargeBytes(2);
    }
    if (types.isDate(obj)) {
      return chargeBytes(4);
    }
    if (types.isStringObject(obj)) {
      return chargeString(obj.valueOf(), 2);
    }
    if (types.isNumberObject(obj)) {
      return chargeBytes(1);
    }
    if (types.isBooleanObject(obj)) {
      return chargeBytes(4);
    }
    if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') {
      return chargeBytes(1);
    }

    if (Array.isArray(obj)) {
      const len = obj.length;
      const err = chargeBytes(len === 0 ? 2 : len + 1);
      if (err) return err;
      if (len > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
      if (len > 0) {
        if (depth + 1 > maxDepth) return `nesting depth exceeds ${maxDepth}`;
        ancestors.add(obj);
        stack.push({ kind: 'array', arr: obj, index: 0, depth: depth + 1 });
      }
      return null;
    }

    const baseErr = chargeBytes(2);
    if (baseErr) return baseErr;
    const keys = Object.keys(obj);
    if (keys.length > maxNodes - nodes) return `expanded node count exceeds ${maxNodes}`;
    if (keys.length > 0) {
      if (depth + 1 > maxDepth) return `nesting depth exceeds ${maxDepth}`;
      ancestors.add(obj);
      stack.push({ kind: 'object', obj: obj as Record<string, unknown>, keys, index: 0, depth: depth + 1 });
    }
    return null;
  };

  const rootErr = enter(root, 0, false);
  if (rootErr) return rootErr;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.kind === 'array') {
      if (frame.index < frame.arr.length) {
        const err = enter(frame.arr[frame.index++], frame.depth, true);
        if (err) return err;
      } else {
        ancestors.delete(frame.arr);
        stack.pop();
      }
    } else {
      if (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index++];
        const val = frame.obj[key];
        if (val === undefined || typeof val === 'function' || typeof val === 'symbol') {
          nodes++;
          if (nodes > maxNodes) return `expanded node count exceeds ${maxNodes}`;
          continue;
        }
        const keyErr = chargeString(key, 3);
        if (keyErr) return keyErr;
        const err = enter(val, frame.depth, false);
        if (err) return err;
      } else {
        ancestors.delete(frame.obj);
        stack.pop();
      }
    }
  }
  return null;
}

/** The event occurrence one delivery is built from. */
export interface PreflightContext {
  sessionId: string;
  event: string;
  baseData: Record<string, unknown>;
}

/**
 * Builds the body of one webhook delivery and records a delivery that must not be sent. Shared by the dispatch path
 * and the queue worker, which cannot inject WebhookDeliveryService (WebhookModule imports QueueModule), so both build
 * a body the same way: hooks, fail-closed mode, identity re-assertion and the size gate.
 */
export class DeliveryPreflight {
  constructor(
    private readonly failureRepository: Repository<WebhookDeliveryFailure>,
    private readonly configService: ConfigService,
    private readonly hookManager: HookManager,
    private readonly logger: LoggerService,
  ) {}

  async recordUndelivered(
    webhook: Webhook,
    deliveryId: string,
    idempotencyKey: string,
    error: unknown,
    action: string,
    ctx: PreflightContext,
  ): Promise<boolean> {
    const { sessionId, event } = ctx;
    const lastError = redactSsrfError(error, this.logger, 'webhook dispatch');
    const recorded = await recordWebhookDeliveryFailure(this.failureRepository, this.logger, {
      webhookId: webhook.id,
      sessionId,
      event,
      url: webhook.url,
      idempotencyKey,
      deliveryId,
      attempts: 0,
      lastStatusCode: null,
      lastError,
    });
    if (recorded !== false) incrementWebhookDeliveryFailures();
    try {
      await this.hookManager.execute(
        'webhook:error',
        { sessionId, event, webhookId: webhook.id, deliveryId, error: lastError },
        { sessionId, source: 'WebhookService' },
      );
    } catch (hookError) {
      this.logger.error('webhook:error hook failed while reporting an undelivered webhook', String(hookError), {
        webhookId: webhook.id,
        deliveryId,
        action: 'webhook_error_hook_failed',
      });
    }
    this.logger.error(`Webhook ${webhook.id} was not dispatched`, lastError, {
      webhookId: webhook.id,
      deliveryId,
      action,
    });
    return recorded !== null;
  }

  private isPreEgressFailClosed(): boolean {
    if (typeof this.hookManager.isPreEgressFailClosed === 'function') {
      return this.hookManager.isPreEgressFailClosed();
    }
    const configured = this.configService.get<boolean | string>('hooks.preEgressFailClosed');
    if (typeof configured === 'boolean') return configured;
    if (typeof configured === 'string') return configured.trim().toLowerCase() === 'true';
    return process.env.HOOK_PRE_EGRESS_FAIL_CLOSED?.trim().toLowerCase() === 'true';
  }

  /**
   * Build one webhook delivery: payload + webhook:before hooks + identity re-assertion + size gate.
   * Returns null when the delivery must not proceed: either cancelled by a plugin (a debug
   * log, not a failure) or after a failure already recorded via recordUndelivered.
   */
  async preflightDelivery(
    webhook: Webhook,
    deliveryId: string,
    idempotencyKey: string,
    ctx: PreflightContext,
  ): Promise<{ finalPayload: WebhookPayload; body: string } | 'cancelled' | 'unrecorded' | null> {
    const { sessionId, event, baseData } = ctx;
    try {
      const eligible =
        event === 'message.received' &&
        baseData.ordinaryImageEligible === true &&
        baseData.type === 'image' &&
        baseData.edited == null &&
        baseData.ephemeralDuration == null &&
        this.hookManager.hasHooks('webhook:before') === false;
      const payload: WebhookPayload = {
        event,
        timestamp: new Date().toISOString(),
        sessionId,
        idempotencyKey,
        deliveryId,
        // Give each webhook its own copy of the event data: a webhook:before hook that mutates
        // payload.data in place would otherwise bleed that change into sibling webhooks.
        data: structuredClone(baseData),
      };
      // Captured BEFORE the hook chain: a hook may return the same payload object mutated in
      // place, so reading the canonical timestamp off the hook result afterwards is not safe.
      const payloadTimestamp = payload.timestamp;

      // A handler result without a plain-object payload is skipped, so the chain keeps the last usable
      // payload (an earlier hook's redaction included) rather than the one it started from.
      const { continue: shouldContinue, data: hookResult } = await this.hookManager.execute(
        'webhook:before',
        { sessionId, event, payload },
        {
          sessionId,
          source: 'WebhookService',
          accept: isWebhookBeforeResult,
        },
      );

      if (!shouldContinue) {
        this.logger.debug(`Webhook dispatch cancelled by plugin for ${event}`, {
          webhookId: webhook.id,
          action: 'webhook_cancelled_by_plugin',
        });
        return 'cancelled';
      }

      // In fail-closed mode, require a plain-object hookResult carrying an own plain-object `payload`
      // without falling back to the unmoderated original payload via `?? payload`.
      // In fail-open mode, null/undefined or non-object payloads fall back to the original and warn.
      let finalPayload: WebhookPayload;
      if (this.isPreEgressFailClosed()) {
        const hasOwnPayload = isPlainObject(hookResult) && Object.prototype.hasOwnProperty.call(hookResult, 'payload');
        const candidatePayload = hasOwnPayload ? (hookResult as { payload?: unknown }).payload : undefined;
        if (!hasOwnPayload || !isPlainObject(candidatePayload)) {
          const received = !isPlainObject(hookResult)
            ? Array.isArray(hookResult)
              ? 'array'
              : hookResult === null
                ? 'null'
                : typeof hookResult
            : !hasOwnPayload
              ? 'missing payload'
              : Array.isArray(candidatePayload)
                ? 'array payload'
                : candidatePayload === null
                  ? 'null payload'
                  : `${typeof candidatePayload} payload`;
          throw new Error(
            `A webhook:before hook returned an unusable payload (${received}) while fail-closed mode is enabled`,
          );
        }
        finalPayload = candidatePayload as unknown as WebhookPayload;
      } else {
        const hookPayload = (hookResult as { payload?: unknown } | null | undefined)?.payload ?? payload;
        const usable = isPlainObject(hookPayload);
        if (!usable) {
          this.logger.warn('A webhook:before hook returned a payload that is not an object; sending the original', {
            webhookId: webhook.id,
            event,
            received: Array.isArray(hookPayload) ? 'array' : typeof hookPayload,
            action: 'hook_payload_discarded',
          });
        }
        finalPayload = usable ? (hookPayload as unknown as WebhookPayload) : payload;
      }
      // Edits can reach a queued delivery, and hooks can replace the data or introduce the hint themselves.
      if (
        event === 'message.received' &&
        !eligible &&
        isPlainObject(finalPayload.data) &&
        Object.hasOwn(finalPayload.data, 'ordinaryImageEligible')
      ) {
        finalPayload.data = { ...finalPayload.data };
        delete finalPayload.data.ordinaryImageEligible;
      }

      // Re-assert EVERY identity field after the (untrusted) hook chain. A hook may rewrite data,
      // but event/sessionId/timestamp and the dedupe ids must remain the server's values: the
      // receiver verifies the signature over this body and compares it against the X-OpenWA-*
      // headers, and failure records are filed by these fields: a rewritten sessionId/event
      // misfiles them across sessions.
      finalPayload.event = event;
      finalPayload.sessionId = sessionId;
      finalPayload.timestamp = payloadTimestamp;
      finalPayload.idempotencyKey = idempotencyKey;
      finalPayload.deliveryId = deliveryId;

      // Bound what a hook mutation can make us send. Serializing here also catches a poisoned
      // (BigInt/circular) hook result as a preflight failure, on BOTH the queued and direct paths.
      // The bytes are serialized ONCE and reused for the size gate, the HMAC signature, and the
      // direct-delivery body (BullMQ re-serializes jobData itself, unavoidably).
      const configuredMaxBytes = this.configService.get<number>(
        'webhook.maxPayloadBytes',
        DEFAULT_WEBHOOK_MAX_PAYLOAD_BYTES,
      );
      const maxPayloadBytes =
        typeof configuredMaxBytes === 'number' && Number.isFinite(configuredMaxBytes) && configuredMaxBytes >= 0
          ? configuredMaxBytes
          : DEFAULT_WEBHOOK_MAX_PAYLOAD_BYTES;
      let overLimit = checkExpandedJsonBounds(finalPayload, maxPayloadBytes);
      if (overLimit) {
        // Size-gated body shedding: over budget, strip ANY remaining inline media blob (threshold
        // 0; the marker form keeps the event deliverable) and re-check before dropping the event
        // or calling JSON.stringify on an over-cap graph.
        const shedData = shedInlineMedia(finalPayload.data, 0);
        if (shedData !== finalPayload.data) {
          finalPayload.data = shedData;
          overLimit = checkExpandedJsonBounds(finalPayload, maxPayloadBytes);
        }
      }
      if (overLimit) {
        const recorded = await this.recordUndelivered(
          webhook,
          deliveryId,
          idempotencyKey,
          new Error(
            `Webhook payload after webhook:before hooks (${overLimit}), exceeding the ${maxPayloadBytes}-byte cap`,
          ),
          'webhook_payload_oversize',
          ctx,
        );
        return recorded ? null : 'unrecorded';
      }
      let body = JSON.stringify(finalPayload);
      let payloadBytes = Buffer.byteLength(body, 'utf8');
      if (payloadBytes > maxPayloadBytes) {
        // Size-gated body shedding: exact JSON-escaped byte length can still exceed the lower-bound
        // estimate, so retry shedding inline media before recording undelivered.
        const shedData = shedInlineMedia(finalPayload.data, 0);
        if (shedData !== finalPayload.data) {
          finalPayload.data = shedData;
          body = JSON.stringify(finalPayload);
          payloadBytes = Buffer.byteLength(body, 'utf8');
        }
      }
      if (payloadBytes > maxPayloadBytes) {
        const recorded = await this.recordUndelivered(
          webhook,
          deliveryId,
          idempotencyKey,
          new Error(
            `Webhook payload is ${payloadBytes} bytes after webhook:before hooks, exceeding the ${maxPayloadBytes}-byte cap`,
          ),
          'webhook_payload_oversize',
          ctx,
        );
        return recorded ? null : 'unrecorded';
      }

      return { finalPayload, body };
    } catch (error) {
      const recorded = await this.recordUndelivered(
        webhook,
        deliveryId,
        idempotencyKey,
        error,
        'webhook_dispatch_preflight_failed',
        ctx,
      );
      return recorded ? null : 'unrecorded';
    }
  }
}
