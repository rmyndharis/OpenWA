import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  quotedIdOf,
  buildMediaSendPayload,
  buildOptimisticMetadata,
  isUncertainSendOutcome,
  shouldRetainRetryKey,
} from './composerSend.ts';

/**
 * Replying with an attachment used to drop the quote silently.
 *
 * The composer treated "has an attachment" and "is replying" as mutually exclusive — the media
 * branch never carried the quoted id, and the optimistic bubble's metadata took the same either/or.
 * Because the reply banner is cleared before the send either way, the UI looked exactly like a
 * successful quoted reply. Nothing failed, so nothing surfaced it.
 *
 * These are the two payloads that were wrong, extracted so they can be asserted directly. Rendering
 * the composer would also work — `pages/Chats.test.ts` and two siblings do render real components
 * under jsdom — but that path costs a jsdom install and `createElement` scaffolding (the runner
 * cannot parse JSX, so `.test.tsx` is not an option), and these are pure payload builders with no
 * DOM in them. Most of this project's suites test `utils/` for the same reason.
 */

const REPLY = { id: 'local-1', waMessageId: 'true_628@c.us_3EB0', type: 'text', body: 'the original' };
const ATTACHMENT = { base64: 'AAAA', mimetype: 'image/png', filename: 'a.png' };
// Stands in for the composer's localized labeler.
const label = (type: string) => `[${type === 'image' ? 'Image' : type}]`;

test('quotedIdOf quotes by the WhatsApp id', () => {
  assert.equal(quotedIdOf(REPLY), 'true_628@c.us_3EB0');
});

// A local temp_/sent_ id is not something the gateway can resolve: sending it as the quote fails the
// send with a 404 instead of keeping the quote, so a message without a WA id is not quotable.
test('quotedIdOf never falls back to the local id', () => {
  assert.equal(quotedIdOf({ ...REPLY, waMessageId: undefined }), undefined);
});

test('quotedIdOf yields nothing when not replying', () => {
  assert.equal(quotedIdOf(null), undefined);
});

test('a media send while replying carries the quoted id', () => {
  const payload = buildMediaSendPayload(ATTACHMENT, 'look at this', REPLY);

  assert.equal(payload.quotedMessageId, 'true_628@c.us_3EB0');
  // The attachment must survive intact — the quote is added, not substituted.
  assert.equal(payload.base64, 'AAAA');
  assert.equal(payload.mimetype, 'image/png');
  assert.equal(payload.filename, 'a.png');
  assert.equal(payload.caption, 'look at this');
});

// Known-negative control: without it an implementation that always emitted the key would satisfy
// the assertion above while sending `quotedMessageId: undefined` on every ordinary media send.
test('a media send that is not a reply carries no quote key at all', () => {
  const payload = buildMediaSendPayload(ATTACHMENT, 'look at this', null);

  assert.equal('quotedMessageId' in payload, false);
});

test('the optimistic bubble shows BOTH the media and the quote', () => {
  const metadata = buildOptimisticMetadata(ATTACHMENT, REPLY, label);

  assert.equal(metadata?.media?.data, 'AAAA');
  assert.equal(metadata?.quotedMessage?.id, 'true_628@c.us_3EB0');
  assert.equal(metadata?.quotedMessage?.body, 'the original');
});

// A non-text quoted message has no useful body to preview, so the type stands in for it — the
// behaviour the composer already had for text-only replies, preserved now that media can coexist.
test('a quoted non-text message previews as its labelled type', () => {
  const metadata = buildOptimisticMetadata(null, { ...REPLY, type: 'image', body: '' }, label);

  assert.equal(metadata?.quotedMessage?.body, '[Image]');
});

test('no attachment and no reply produces no metadata', () => {
  assert.equal(buildOptimisticMetadata(null, null, label), undefined);
});

test('shouldRetainRetryKey rejects non-reusable gateway idempotency codes and allows normal retries', () => {
  for (const code of ['IDEMPOTENCY_OUTCOME_UNKNOWN', 'IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_KEY_INVALID']) {
    const err = Object.assign(new Error('rejected'), { code });
    assert.equal(shouldRetainRetryKey(err), false, `expected ${code} to drop retry key`);
  }
  assert.equal(shouldRetainRetryKey(Object.assign(new Error('busy'), { status: 503 })), true);
  assert.equal(shouldRetainRetryKey(Object.assign(new Error('not ready'), { code: 'ENGINE_NOT_READY' })), true);
  assert.equal(shouldRetainRetryKey(new DOMException('Timed out', 'TimeoutError')), true);
  assert.equal(shouldRetainRetryKey(null), true);
  assert.equal(shouldRetainRetryKey(undefined), true);
});

test('isUncertainSendOutcome flags unsettled HTTP, idempotency, timeout, truncated-body, and fetch/stream errors', () => {
  const uncertainCases: Array<[string, unknown]> = [
    ['HTTP 500', Object.assign(new Error('Internal Server Error'), { status: 500 })],
    [
      'HTTP 500 ENGINE_PAGE_ERROR',
      Object.assign(new Error('WhatsApp Web rejected'), { status: 500, code: 'ENGINE_PAGE_ERROR' }),
    ],
    ['HTTP 503', Object.assign(new Error('Service Unavailable'), { status: 503 })],
    ['HTTP 408', Object.assign(new Error('Request Timeout'), { status: 408 })],
    ['HTTP 504', Object.assign(new Error('Gateway Timeout'), { status: 504 })],
    ['HTTP 502 without code', Object.assign(new Error('HTTP 502'), { status: 502 })],
    ['SyntaxError truncated JSON body', new SyntaxError('Unexpected end of JSON input')],
    ['TypeError Failed to fetch', new TypeError('Failed to fetch')],
    ['TypeError NetworkError', new TypeError('NetworkError when attempting to fetch resource.')],
    ['TypeError Load failed', new TypeError('Load failed')],
    ['TypeError terminated stream', new TypeError('terminated')],
    ['TypeError network error', new TypeError('network error')],
    ['TypeError Premature close', new TypeError('Premature close')],
    ['TimeoutError', new DOMException('Timed out', 'TimeoutError')],
    [
      '409 IDEMPOTENCY_OUTCOME_UNKNOWN',
      Object.assign(new Error('Outcome unknown'), { status: 409, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' }),
    ],
    [
      '409 IDEMPOTENCY_KEY_IN_PROGRESS',
      Object.assign(new Error('In progress'), { status: 409, code: 'IDEMPOTENCY_KEY_IN_PROGRESS' }),
    ],
    [
      '409 without code that names an unknown outcome',
      Object.assign(new Error('The connection was replaced, and it may or may not have been sent.'), { status: 409 }),
    ],
  ];
  for (const [labelName, err] of uncertainCases) {
    assert.equal(isUncertainSendOutcome(err), true, `expected ${labelName} to be uncertain`);
  }

  const settledCases: Array<[string, unknown]> = [
    ['HTTP 501', Object.assign(new Error('Not Implemented'), { status: 501 })],
    [
      '502 with code',
      Object.assign(new Error('Logout incomplete'), { status: 502, code: 'SESSION_LOGOUT_INCOMPLETE' }),
    ],
    ['HTTP 400', Object.assign(new Error('Bad Request'), { status: 400 })],
    ['HTTP 413', Object.assign(new Error('Payload Too Large'), { status: 413 })],
    ['409 without code', Object.assign(new Error('Conflict'), { status: 409 })],
    ['422 IDEMPOTENCY_KEY_REUSED', Object.assign(new Error('Reused'), { status: 422, code: 'IDEMPOTENCY_KEY_REUSED' })],
    ['in-page TypeError', new TypeError("Cannot read properties of undefined (reading 'id')")],
    ['plain Error', new Error('unexpected error')],
    ['null', null],
    ['undefined', undefined],
    ['plain object', { status: 504 }],
    ['string', 'Failed to fetch'],
  ];
  for (const [labelName, err] of settledCases) {
    assert.equal(isUncertainSendOutcome(err), false, `expected ${labelName} not to be uncertain`);
  }
});
