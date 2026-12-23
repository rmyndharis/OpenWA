import {
  TABLE_IMPORTERS,
  deduplicateArchivedIntegrationFailures,
  deduplicateArchivedWebhookFailures,
} from './table-importers';

/**
 * The sessions importer is the one restore path that writes a value later used to build an on-disk
 * auth-directory path, and it bypasses CreateSessionDto. Both columns matter: the id keys the
 * directory, the name is matched against the legacy one. A row carrying a traversal in either must
 * be skipped with a reason rather than inserted.
 */
describe('sessions table importer', () => {
  const sessions = TABLE_IMPORTERS.find(importer => importer.key === 'sessions');
  const row = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    id: '0a941dac-a965-45e7-b318-74ae8be134f0',
    name: 'my-bot',
    status: 'created',
    ...overrides,
  });

  it('accepts a row whose id and name are both safe path keys', () => {
    expect(sessions?.skip?.(row({}) as never)).toBeNull();
  });

  it('skips a row whose id would traverse out of the auth directory', () => {
    expect(sessions?.skip?.(row({ id: '../../etc' }) as never)).toMatch(/unsafe id/);
  });

  it('skips a row whose name would traverse out of the auth directory', () => {
    expect(sessions?.skip?.(row({ name: '../alice' }) as never)).toMatch(/unsafe name/);
  });
});

describe('sessions table importer: desiredState', () => {
  const sessions = TABLE_IMPORTERS.find(importer => importer.key === 'sessions');
  const base = { id: '0a941dac-a965-45e7-b318-74ae8be134f0', name: 'my-bot', status: 'disconnected' };
  const mapped = (extra: Record<string, unknown>): unknown[] => sessions!.map({ ...base, ...extra } as never);

  it('writes desiredState so a stopped session stays down after a restore', () => {
    expect(sessions?.sql).toContain('"desiredState"');
    expect(sessions?.sql).toContain('$13');
    expect(mapped({ desiredState: 'stopped' })[12]).toBe('stopped');
    // No delete runs for a restored row, so the record of one that failed part-way is a stop.
    expect(mapped({ desiredState: 'deleting' })[12]).toBe('stopped');
    expect(mapped({ desiredState: 'deleting-stopped' })[12]).toBe('stopped');
  });

  it('restores a row without the field, or with an unknown value, as eligible (NULL)', () => {
    expect(mapped({})[12]).toBeNull();
    expect(mapped({ desiredState: 'bogus' })[12]).toBeNull();
  });

  it('clamps >100-code-point ZWJ emoji pushName to 100 Unicode code points without splitting surrogate pairs', () => {
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const zwjLong = '\u0000' + '👨‍👩‍👧‍👦'.repeat(20);
    const clamped = mapped({ pushName: zwjLong })[4] as string;
    expect(clamped).not.toContain('\u0000');
    expect(Array.from(clamped)).toHaveLength(100);
    expect(clamped).not.toMatch(loneSurrogate);

    // 60 astral emojis have 120 UTF-16 code units but only 60 code points, so none are dropped.
    const sixtyEmojis = '😀'.repeat(60);
    expect(mapped({ pushName: sixtyEmojis })[4]).toBe(sixtyEmojis);
  });
});

/**
 * A restore bypasses CreateWebhookDto. Dispatch reads a filters object without a conditions array as
 * "no filtering", so a malformed one stored verbatim would deliver every subscribed event; a non-list
 * events column silently never fires. Both are vetoed with a reason instead.
 */
describe('webhooks table importer', () => {
  const webhooks = TABLE_IMPORTERS.find(importer => importer.key === 'webhooks');
  const skip = (overrides: Record<string, unknown>) =>
    webhooks?.skip?.({ id: 'wh-1', events: ['message.received'], filters: null, ...overrides } as never);
  const chatFilter = { conditions: [{ field: 'isGroup', operator: 'is', value: true }] };

  it('accepts events and filters in either decoded or JSON-text form', () => {
    expect(skip({})).toBeNull();
    expect(skip({ events: '["message.received","*"]', filters: JSON.stringify(chatFilter) })).toBeNull();
    expect(skip({ filters: chatFilter })).toBeNull();
    expect(skip({ events: undefined, filters: undefined })).toBeNull();
  });

  it.each([['message.received'], ['not json'], [{ 0: 'message.received' }], [[1]], ['[null]']])(
    'skips a row whose events is %j',
    events => {
      expect(skip({ events })).toMatch(/events/);
    },
  );

  it.each([[{}], [{ conditions: 'x' }], ['not json'], ['{}'], [{ conditions: [{ field: 'nope', operator: 'is' }] }]])(
    'skips a row whose filters is %j',
    filters => {
      expect(skip({ filters })).toMatch(/filters/);
    },
  );
});

/**
 * A restore bypasses the automation rule DTOs. A conditions value without a conditions array matches
 * every inbound message, so a malformed one stored verbatim would autoreply to every contact.
 */
describe('automationRules table importer', () => {
  const automationRules = TABLE_IMPORTERS.find(importer => importer.key === 'automationRules');
  const skip = (overrides: Record<string, unknown>) =>
    automationRules?.skip?.({ id: 'rule-1', conditions: null, ...overrides } as never);
  const chatCondition = { conditions: [{ field: 'isGroup', operator: 'is', value: false }] };

  it('accepts no conditions, or conditions in either decoded or JSON-text form', () => {
    expect(skip({})).toBeNull();
    expect(skip({ conditions: undefined })).toBeNull();
    expect(skip({ conditions: chatCondition })).toBeNull();
    expect(skip({ conditions: JSON.stringify(chatCondition) })).toBeNull();
  });

  it.each([
    [{ condition: [] }],
    [{ conditions: 'x' }],
    [{ conditions: [null] }],
    ['not json'],
    [{ conditions: [{ field: 'nope', operator: 'is' }] }],
  ])('skips a row whose conditions is %j', conditions => {
    expect(skip({ conditions })).toMatch(/Skipped automation rule rule-1: invalid conditions/);
  });

  // The column is text on both dialects. A decoded object would reach better-sqlite3 as a named
  // parameter bag and fail the insert, rolling back a restore the guard above had accepted.
  it('writes decoded conditions as JSON text, and keeps text or null as they are', () => {
    const conditions = (value: unknown): unknown =>
      automationRules!.map({ id: 'rule-1', conditions: value } as never)[4];
    expect(conditions(chatCondition)).toBe(JSON.stringify(chatCondition));
    expect(conditions(JSON.stringify(chatCondition))).toBe(JSON.stringify(chatCondition));
    expect(conditions(null)).toBeNull();
    expect(conditions(undefined)).toBeNull();
  });
});

/**
 * A restore of the outbox restores the replay backlog. The payload column is text on both dialects, so
 * a decoded object must be written as JSON text: better-sqlite3 would read it as a named parameter bag
 * and fail the insert, rolling back the whole restore on SQLite while PostgreSQL accepted it.
 */
describe('webhookOutboxEvents table importer', () => {
  const outbox = TABLE_IMPORTERS.find(importer => importer.key === 'webhookOutboxEvents');
  const payload = (value: unknown): unknown => outbox!.map({ id: 'ob-1', payload: value } as never)[6];
  const body = { event: 'message.received', data: { id: 'm1' } };

  it('writes a decoded payload as JSON text, and keeps text or null as they are', () => {
    expect(payload(body)).toBe(JSON.stringify(body));
    expect(payload(JSON.stringify(body))).toBe(JSON.stringify(body));
    expect(payload(null)).toBeNull();
    expect(payload(undefined)).toBeNull();
  });
});

/**
 * A template name loses its NUL characters on restore, and (sessionId, name) is unique. Two names of
 * one session that differ only by NUL would collide on insert and roll the restore back, so the
 * guard refuses the second one up front and names both rows.
 */
describe('templates table importer', () => {
  const templates = TABLE_IMPORTERS.find(importer => importer.key === 'templates');
  const rows = [
    { id: 't1', sessionId: 's1', name: 'promo' },
    { id: 't2', sessionId: 's1', name: 'promo\u0000' },
    { id: 't3', sessionId: 's2', name: 'promo' },
    { id: 't4', sessionId: 's1', name: 'other' },
  ];
  const skip = (row: Record<string, unknown>) => templates?.skip?.(row as never, rows as never);

  it('refuses a name that matches another template of the same session once NUL is dropped', () => {
    expect(skip(rows[1])).toBe(
      'Skipped template t2: name "promo" without NUL characters collides with template t1 of session s1',
    );
  });

  it('accepts the first of the pair, the same name in another session, and a distinct name', () => {
    expect(skip(rows[0])).toBeNull();
    expect(skip(rows[2])).toBeNull();
    expect(skip(rows[3])).toBeNull();
  });
});

/**
 * A restore writes with raw SQL, so the NUL drop the entities apply to their free-text columns never
 * runs. PostgreSQL rejects U+0000 in a bound parameter, and an older SQLite backup may hold one, also
 * in template and rule text written before the DTOs refused it, so the importers drop it from those
 * columns and leave ids and lookup keys as they are. A template name is dropped too: no request can
 * look up a name holding NUL, so keeping it only made the template unreachable by name.
 */
describe('table importers: NUL in free text', () => {
  const nul = 'a\u0000b';
  const mapped = (key: string, row: Record<string, unknown>): unknown[] =>
    TABLE_IMPORTERS.find(importer => importer.key === key)!.map(row as never);

  it.each([
    ['sessions', { id: 's1', name: 'my-bot', pushName: nul, config: nul, proxyUrl: nul, proxyType: nul }, [4, 5, 6, 7]],
    [
      'webhooks',
      { id: 'wh1', sessionId: 's1', url: nul, events: nul, secret: nul, headers: nul, filters: nul },
      [2, 3, 4, 5, 6],
    ],
    [
      'messages',
      { id: 'm1', chatId: nul, chatName: nul, body: nul, metadata: nul, mediaPath: nul, mediaMimetype: nul },
      [4, 8, 12, 15, 16],
    ],
    ['messageBatches', { id: 'b1', messages: nul, options: nul, progress: nul, results: nul }, [4, 5, 6, 7]],
    ['baileysStoredMessages', { id: 'bsm1', sessionId: 's1', waMessageId: 'w1', serializedMessage: nul }, [3]],
    ['pluginInstances', { id: 'pi1', secret: nul, verifyToken: nul, config: nul }, [4, 5, 6]],
    ['conversationMappings', { id: 'cm1', metadata: nul }, [7]],
    ['ingressEvents', { id: 'ie1', payload: nul }, [5]],
    ['webhookDeliveryFailures', { id: 'wf1', url: nul, lastError: nul }, [4, 9]],
    ['webhookOutboxEvents', { id: 'ob1', payload: nul }, [6]],
    ['integrationDeliveryFailures', { id: 'df1', lastError: nul, payload: nul }, [7, 8]],
    [
      'statusUpdates',
      {
        id: 'su1',
        contactJid: nul,
        contactName: nul,
        contactPushName: nul,
        caption: nul,
        mediaPath: nul,
        mediaMimetype: nul,
        omitReason: nul,
        backgroundColor: nul,
      },
      [3, 4, 7, 8, 9, 11, 12],
    ],
    ['templates', { id: 't1', name: nul, body: nul, header: nul, footer: nul }, [2, 3, 4, 5]],
    ['automationRules', { id: 'r1', name: nul, conditions: nul, replyText: nul }, [2, 4, 5]],
  ])('drops it from the %s text columns', (key, row, columns) => {
    const params = mapped(key, row);
    columns.forEach(index => expect(params[index]).toBe('ab'));
  });

  it('keeps it in a lookup column', () => {
    expect(mapped('messages', { id: 'm1', chatId: nul })[3]).toBe(nul);
    expect(mapped('statusUpdates', { id: 'su1', contactJid: nul })[2]).toBe(nul);
    expect(mapped('baileysStoredMessages', { id: nul, sessionId: nul, waMessageId: nul }).slice(0, 3)).toEqual([
      nul,
      nul,
      nul,
    ]);
  });
});

/**
 * A restore writes JSON text as it finds it, and these columns are parsed on every entity read of their row, so text
 * that does not parse made each read throw: GET /sessions answered 500 for every session, and one webhook's headers
 * stopped every delivery of its session. Such a row is refused, naming the column. A decoded value, valid text, null
 * or a missing column restores as before.
 */
describe('table importers: JSON text that does not parse', () => {
  const skip = (key: string, row: Record<string, unknown>): string | null | undefined =>
    TABLE_IMPORTERS.find(importer => importer.key === key)!.skip?.(row as never, [row] as never);

  it.each([
    ['sessions', 'config', { id: 's1', name: 'my-bot' }, 'Skipped session s1: config is not valid JSON'],
    ['webhooks', 'headers', { id: 'wh-1', events: ['*'] }, 'Skipped webhook wh-1: headers is not valid JSON'],
    ['messageBatches', 'messages', { id: 'b1' }, 'Skipped message batch b1: messages is not valid JSON'],
    ['messageBatches', 'options', { id: 'b1' }, 'Skipped message batch b1: options is not valid JSON'],
    ['messageBatches', 'progress', { id: 'b1' }, 'Skipped message batch b1: progress is not valid JSON'],
    ['messageBatches', 'results', { id: 'b1' }, 'Skipped message batch b1: results is not valid JSON'],
    ['pluginInstances', 'config', { id: 'pi1' }, 'Skipped plugin instance pi1: config is not valid JSON'],
    ['conversationMappings', 'metadata', { id: 'cm1' }, 'Skipped conversation mapping cm1: metadata is not valid JSON'],
  ])('refuses %s.%s text that does not parse, and nothing else', (key, column, row, warning) => {
    for (const text of ['{', '', '{"maxReconnectAttempts": 3']) {
      expect(skip(key, { ...row, [column]: text })).toBe(warning);
    }
    for (const value of ['{}', '[]', 'null', '{"maxReconnectAttempts":3}', { a: 1 }, null, undefined]) {
      expect(skip(key, { ...row, [column]: value })).toBeNull();
    }
  });
});

describe('pluginInstances table importer: redacted secret and verifyToken handling', () => {
  const pluginInstances = TABLE_IMPORTERS.find(importer => importer.key === 'pluginInstances')!;
  const baseRow = {
    id: 'chatwoot:acct1',
    pluginId: 'chatwoot',
    instanceId: 'acct1',
    sessionScope: 's1',
    secret: 'hmac-secret',
    verifyToken: 'vt-1',
    config: { baseUrl: 'https://x' },
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it.each([undefined, null, '', '   ', '***', ' *** ', '***\n'])(
    'regenerates secret and disables instance when secret is %j',
    secret => {
      const params = pluginInstances.map({ ...baseRow, secret } as never);
      expect(typeof params[4]).toBe('string');
      expect(params[4]).toMatch(/^[0-9a-f]{64}$/);
      expect(params[4]).not.toBe('***');
      expect(params[7]).toBe(false);
    },
  );

  it('stores null when verifyToken is absent or the mask sentinel (including whitespace-padded)', () => {
    expect(pluginInstances.map({ ...baseRow, verifyToken: undefined } as never)[5]).toBeNull();
    expect(pluginInstances.map({ ...baseRow, verifyToken: '***' } as never)[5]).toBeNull();
    expect(pluginInstances.map({ ...baseRow, verifyToken: ' *** ' } as never)[5]).toBeNull();
    expect(pluginInstances.map({ ...baseRow, verifyToken: '***\n' } as never)[5]).toBeNull();
    expect(pluginInstances.map({ ...baseRow, verifyToken: 'real-token' } as never)[5]).toBe('real-token');
  });

  it('keeps plaintext secret and enabled flag when a non-redacted secret is provided', () => {
    const params = pluginInstances.map(baseRow as never);
    expect(params[4]).toBe('hmac-secret');
    expect(params[7]).toBe(true);
  });
});

describe('deduplicateArchivedWebhookFailures', () => {
  const row = (overrides: Record<string, unknown>) => ({
    id: 'wf-1',
    webhookId: 'wh-1',
    sessionId: 's1',
    event: 'message.received',
    url: 'https://example.com/hook',
    statusCode: 500,
    attempts: 3,
    lastError: 'HTTP 500',
    payload: '{"event":"message.received"}',
    idempotencyKey: 's1:wa-msg-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  it('preserves Note-to-Self terminal failures sharing (webhookId, idempotencyKey) across distinct events', () => {
    const sent = row({ id: 'wf-sent', event: 'message.sent', payload: '{"event":"message.sent"}' });
    const received = row({ id: 'wf-recv', event: 'message.received', payload: '{"event":"message.received"}' });
    const kept = deduplicateArchivedWebhookFailures([sent, received] as never);
    expect(kept.map(r => r.id)).toEqual(['wf-sent', 'wf-recv']);
  });

  it('still deduplicates terminal failures matching (webhookId, idempotencyKey, event)', () => {
    const olderWithoutPayload = row({ id: 'wf-1', attempts: 2, payload: null, createdAt: '2026-01-01T00:00:00.000Z' });
    const newerWithPayload = row({
      id: 'wf-2',
      attempts: 3,
      payload: '{"ok":1}',
      createdAt: '2026-01-01T00:01:00.000Z',
    });
    const kept = deduplicateArchivedWebhookFailures([olderWithoutPayload, newerWithPayload] as never);
    expect(kept.map(r => r.id)).toEqual(['wf-2']);
  });

  it('retains malformed webhook failure rows (non-integer/string/Infinity attempts, invalid createdAt, non-string fields) for rollback validation', () => {
    const valid = row({ id: 'wf-valid', attempts: 3, createdAt: '2026-01-01T00:01:00.000Z' });
    const badDate = row({ id: 'wf-bad-date', attempts: 1, createdAt: 'not-a-date' });
    const floatAttempts = row({ id: 'wf-float', attempts: 1.5 });
    const infAttempts = row({ id: 'wf-inf', attempts: Infinity });
    const strAttempts = row({ id: 'wf-str', attempts: '2' });
    const badErrorObj = row({ id: 'wf-obj', lastError: { bad: true } });

    const kept = deduplicateArchivedWebhookFailures([
      valid,
      badDate,
      floatAttempts,
      infAttempts,
      strAttempts,
      badErrorObj,
    ] as never);
    expect(kept.map(r => r.id)).toEqual(['wf-valid', 'wf-bad-date', 'wf-float', 'wf-inf', 'wf-str', 'wf-obj']);
  });
});

describe('deduplicateArchivedIntegrationFailures', () => {
  const row = (overrides: Record<string, unknown>) => ({
    id: 'df-1',
    direction: 'ingress',
    pluginId: 'chatwoot',
    instanceId: 'acct-1',
    deliveryId: 'dlv-1',
    attempts: 2,
    lastError: 'timeout',
    payload: '{"body":"hi"}',
    redriven: false,
    claimedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  it('keeps the preferred open unclaimed row matching 1793000000000 ranking (payload, attempts, UTC createdAt, id)', () => {
    const noPayloadHighAttempts = row({
      id: 'df-1',
      payload: null,
      attempts: 9,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const withPayloadLowerAttempts = row({
      id: 'df-2',
      payload: '{"ok":1}',
      attempts: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const withPayloadHigherAttemptsOlder = row({
      id: 'df-3',
      payload: '{"ok":2}',
      attempts: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const withPayloadHigherAttemptsNewer = row({
      id: 'df-4',
      payload: '{"ok":3}',
      attempts: 3,
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    const kept = deduplicateArchivedIntegrationFailures([
      noPayloadHighAttempts,
      withPayloadLowerAttempts,
      withPayloadHigherAttemptsOlder,
      withPayloadHigherAttemptsNewer,
    ] as never);
    expect(kept.map(r => r.id)).toEqual(['df-4']);
  });

  it('preserves redriven rows, distinct claimed rows, null deliveryId rows, and deduplicates claimed+unclaimed collisions on the same key', () => {
    const open = row({ id: 'df-open' });
    const dupOpen = row({ id: 'df-open-dup', payload: null });
    const redriven = row({ id: 'df-redriven', redriven: true });
    const redrivenNum = row({ id: 'df-redriven-1', redriven: 1 });
    // Importer resets claimedAt to NULL on restore, so an open claimed row colliding on the same
    // (direction, pluginId, instanceId, deliveryId) must be collapsed with the open row, while one
    // on a distinct deliveryId survives.
    const claimedCollision = row({
      id: 'df-claimed-collision',
      claimedAt: '2026-01-01T00:05:00.000Z',
      payload: null,
    });
    const claimedDistinct = row({
      id: 'df-claimed-distinct',
      deliveryId: 'dlv-claimed-2',
      claimedAt: '2026-01-01T00:05:00.000Z',
    });
    const noDelivery = row({ id: 'df-null', deliveryId: null });
    const noDelivery2 = row({ id: 'df-null-2', deliveryId: null });
    const otherDir = row({ id: 'df-egress', direction: 'egress' });
    const kept = deduplicateArchivedIntegrationFailures([
      open,
      dupOpen,
      redriven,
      redrivenNum,
      claimedCollision,
      claimedDistinct,
      noDelivery,
      noDelivery2,
      otherDir,
    ] as never);
    expect(kept.map(r => r.id)).toEqual([
      'df-open',
      'df-redriven',
      'df-redriven-1',
      'df-claimed-distinct',
      'df-null',
      'df-null-2',
      'df-egress',
    ]);
  });

  it('keeps malformed rows (null/non-boolean redriven, non-numeric attempts, bad createdAt) so restore validation catches them', () => {
    const valid = row({ id: 'df-valid', attempts: 3 });
    const nullRedriven = row({ id: 'df-null-redriven', redriven: null, attempts: 1 });
    const stringRedriven = row({ id: 'df-str-redriven', redriven: 'false', attempts: 1 });
    const badAttempts = row({ id: 'df-bad-attempts', attempts: 'one' });
    const badDate = row({ id: 'df-bad-date', createdAt: 'not-a-date' });
    const kept = deduplicateArchivedIntegrationFailures([
      valid,
      nullRedriven,
      stringRedriven,
      badAttempts,
      badDate,
    ] as never);
    expect(kept.map(r => r.id)).toEqual([
      'df-valid',
      'df-null-redriven',
      'df-str-redriven',
      'df-bad-attempts',
      'df-bad-date',
    ]);
  });
});
