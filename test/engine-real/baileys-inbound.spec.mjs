/**
 * Inbound Baileys messages through the REAL library and the compiled adapter code.
 *
 * Every jest lane maps @whiskeysockets/baileys to a stub whose getContentType is a bare mock and whose
 * normalizeMessageContent is a hand-written copy, so no test ever ran the helpers that decide an
 * inbound message's type in production. This lane imports the real library, builds each message with
 * its own protobuf classes, and feeds it through the compiled BaileysEvents.handleMessagesUpsert, the
 * handler the socket's messages.upsert event reaches. A library upgrade that changes how a message is
 * typed or unwrapped fails here, not on a user's session.
 *
 * Runs over dist/, so it needs `npm run build` first: `npm run build && npm run test:engine-real`.
 * No network, no socket, no WhatsApp account: media downloads are switched off, so a media message
 * resolves to the omitted marker.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.MEDIA_DOWNLOAD_ENABLED = 'false';

const require = createRequire(import.meta.url);
const lib = await import('@whiskeysockets/baileys');
const { BaileysEvents } = require('../../dist/engine/adapters/baileys-events.js');
const { BaileysHistory } = require('../../dist/engine/adapters/baileys-history.js');
const { ConcurrencyLimiter } = require('../../dist/common/utils/concurrency-limiter.js');
const { baileysMessageText, extractBaileysBody } = require('../../dist/engine/adapters/baileys-message-mapper.js');

const SELF = '6280000000000@s.whatsapp.net';
const PEER = '6281111111111@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const LID = '123456789012345@lid';
const silent = { log() {}, debug() {}, verbose() {}, warn() {}, error() {} };

/**
 * Feed one message through the upsert handler and resolve with whichever callback it reaches first.
 * A message that reaches none resolves as 'none' once the handler has had time to settle.
 */
function deliver(object, { wire = false, type = 'notify' } = {}) {
  let message = lib.proto.WebMessageInfo.fromObject({ messageTimestamp: 1_700_000_000, ...object });
  // Encoded and decoded again, the message is in the form the socket hands over after reading the bytes.
  if (wire) message = lib.proto.WebMessageInfo.decode(lib.proto.WebMessageInfo.encode(message).finish());
  return new Promise(resolve => {
    const to = kind => payload => resolve({ kind, payload });
    const noop = () => undefined;
    const events = new BaileysEvents({
      getSocket: () => ({ updateMediaMessage: noop }),
      getSocketOrNull: () => null,
      logger: silent,
      toNeutralJid: jid => jid.replace('@s.whatsapp.net', '@c.us'),
      normalizedSelfJid: () => SELF,
      loadLib: () => Promise.resolve(lib),
      getFetchDispatcher: () => undefined,
      inboundLimiter: new ConcurrencyLimiter(2),
      recordKeyLidMappings: noop,
      recordMessage: noop,
      recordMessageEdit: noop,
      putStoredMessage: () => undefined,
      updateStoredMessage: () => undefined,
      consumeOwnSend: () => false,
      getStoredMessage: () => undefined,
      getOnMessage: () => to('message'),
      getOnMessageCreate: () => to('create'),
      getOnMessageRevoked: () => to('revoked'),
      getOnMessageEdited: () => to('edited'),
      getOnMessageReaction: () => to('reaction'),
      getOnMessageAck: () => undefined,
      getOnGroupEvent: () => undefined,
      getOnCall: () => undefined,
      getOnPresenceUpdate: () => undefined,
      getOnCallOutcome: () => undefined,
    });
    events.handleMessagesUpsert({ messages: [message], type });
    setTimeout(() => resolve({ kind: 'none' }), 2000).unref();
  });
}

const inbound = (id, message, key = {}) => ({ key: { id, remoteJid: PEER, fromMe: false, ...key }, message });

test('only an unwrapped live direct image with explicit wire negatives gets the ordinary image hint', async () => {
  const imageMessage = { mimetype: 'image/jpeg', viewOnce: false, contextInfo: { expiration: 0 } };
  const message = { imageMessage };
  const ordinary = inbound('IMG', message);
  for (const [remoteJid, mimetype] of [
    [PEER, 'image/jpeg'],
    [LID, 'image/png'],
  ]) {
    const content = { imageMessage: { ...imageMessage, mimetype } };
    const { payload } = await deliver(inbound('IMG', content, { remoteJid }), { wire: true });
    assert.equal(payload.ordinaryImageEligible, true);
    assert.equal(payload.media.omitted, true);
  }
  const replay = await deliver(ordinary, { wire: true, type: 'append' });
  assert.equal(replay.payload.ordinaryImageEligible, undefined);
  for (const object of [
    inbound('IMG', message, { remoteJid: GROUP }),
    inbound('IMG', message, { fromMe: true }),
    { ...ordinary, ephemeralDuration: 60 },
    { ...ordinary, broadcast: true },
    { ...ordinary, ephemeralStartTimestamp: 1 },
    { ...ordinary, keepInChat: {} },
    { ...ordinary, revokeMessageTimestamp: 1 },
    { ...ordinary, message: { ...message, messageContextInfo: {} } },
    ...['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'ephemeralMessage', 'editedMessage'].map(
      wrapper => inbound('IMG', { [wrapper]: { message } }),
    ),
    ...[
      { viewOnce: undefined },
      { viewOnce: true },
      { contextInfo: {} },
      { contextInfo: { expiration: 60 } },
      { contextInfo: { expiration: 0, afterReadDuration: 1 } },
      { contextInfo: { expiration: 0, isSpoiler: true } },
      { contextInfo: { expiration: 0, pairedMediaType: 1 } },
      { contextInfo: { expiration: 0, disappearingMode: {} } },
      { mimetype: 'image/webp' },
    ].map(fields => inbound('IMG', { imageMessage: { ...imageMessage, ...fields } })),
  ]) {
    const { payload } = await deliver(object, { wire: true });
    assert.equal(payload.type, 'image');
    assert.equal(payload.ordinaryImageEligible, undefined);
    assert.equal(payload.media.omitted, true);
  }
});

test('a conversation message is text with its body', async () => {
  const { kind, payload } = await deliver(inbound('A1', { conversation: 'hello' }));
  assert.equal(kind, 'message');
  assert.equal(payload.type, 'text');
  assert.equal(payload.body, 'hello');
  assert.equal(payload.from, '6281111111111@c.us');
});

test('an extendedText message is text with its body', async () => {
  const { payload } = await deliver(inbound('A2', { extendedTextMessage: { text: 'see https://example.com' } }));
  assert.equal(payload.type, 'text');
  assert.equal(payload.body, 'see https://example.com');
});

test('an image is an image with its caption and the omitted media marker', async () => {
  const { payload } = await deliver(
    inbound('A3', { imageMessage: { caption: 'a photo', mimetype: 'image/jpeg', fileLength: 1024 } }),
  );
  assert.equal(payload.type, 'image');
  assert.equal(payload.body, 'a photo');
  assert.equal(payload.media?.omitted, true);
  assert.equal(payload.media?.mimetype, 'image/jpeg');
});

test('a push-to-talk audio is a voice message', async () => {
  const { payload } = await deliver(inbound('A4', { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } }));
  assert.equal(payload.type, 'voice');
  assert.equal(payload.media?.omitted, true);
});

test('a plain document is a document with its mimetype', async () => {
  const { payload } = await deliver(
    inbound('A5', { documentMessage: { mimetype: 'application/pdf', fileName: 'a.pdf' } }),
  );
  assert.equal(payload.type, 'document');
  assert.equal(payload.media?.mimetype, 'application/pdf');
});

test('a captioned document is unwrapped, with the caption as its body', async () => {
  const { payload } = await deliver(
    inbound('A6', {
      documentWithCaptionMessage: {
        message: { documentMessage: { mimetype: 'application/pdf', fileName: 'b.pdf', caption: 'the report' } },
      },
    }),
  );
  assert.equal(payload.type, 'document');
  assert.equal(payload.body, 'the report');
});

test('a disappearing-chat wrapper is typed by its inner content', async () => {
  const { payload } = await deliver(
    inbound('A7', { ephemeralMessage: { message: { extendedTextMessage: { text: 'gone soon' } } } }),
  );
  assert.equal(payload.type, 'text');
  assert.equal(payload.body, 'gone soon');
});

test('a view-once wrapper is typed by its inner content', async () => {
  const { payload } = await deliver(
    inbound('A8', { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } } } }),
  );
  assert.equal(payload.type, 'image');
});

// Real messages carry these sidecar keys beside the content; the real getContentType skips them.
test('messageContextInfo and senderKeyDistributionMessage do not change the type', async () => {
  const { payload } = await deliver(
    inbound('A9', {
      senderKeyDistributionMessage: { groupId: GROUP },
      messageContextInfo: { messageSecret: Buffer.alloc(32, 1) },
      conversation: 'with sidecars',
    }),
  );
  assert.equal(payload.type, 'text');
  assert.equal(payload.body, 'with sidecars');
});

test('a reaction reaches the reaction callback, not onMessage', async () => {
  const { kind, payload } = await deliver(
    inbound('A10', { reactionMessage: { key: { id: 'TARGET1', remoteJid: PEER, fromMe: true }, text: '👍' } }),
  );
  assert.equal(kind, 'reaction');
  assert.equal(payload.messageId, 'TARGET1');
  assert.equal(payload.reaction, '👍');
});

test('an edit reaches the edited callback with the new text', async () => {
  const { kind, payload } = await deliver(
    inbound('A11', {
      protocolMessage: {
        type: lib.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        key: { id: 'TARGET2', remoteJid: PEER, fromMe: false },
        editedMessage: { conversation: 'fixed typo' },
      },
    }),
  );
  assert.equal(kind, 'edited');
  assert.equal(payload.messageId, 'TARGET2');
  assert.equal(payload.body, 'fixed typo');
});

test('a delete for everyone reaches the revoked callback', async () => {
  const { kind, payload } = await deliver(
    inbound('A12', {
      protocolMessage: {
        type: lib.proto.Message.ProtocolMessage.Type.REVOKE,
        key: { id: 'TARGET3', remoteJid: PEER, fromMe: false },
      },
    }),
  );
  assert.equal(kind, 'revoked');
  assert.equal(payload.revokedId, 'TARGET3');
});

// pollCreationMessageV4 wraps a whole message that the library's normalizeMessageContent does not open, and
// pollCreationMessageV5 adds quiz fields. Both come from the proto schema; no live capture of either exists.
test('the first message from a Click-to-WhatsApp ad, read from its wire bytes, carries its attribution and no bytes', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const contextInfo = {
    ctwaSignals: 'all,all',
    conversionData: bytes,
    ctwaPayload: bytes,
    externalAdReply: {
      title: 'Example Ad · Summer Sale',
      sourceType: 'ad',
      sourceId: '120000000000000001',
      sourceUrl: 'https://fb.me/EXAMPLE',
      sourceApp: 'facebook',
      mediaType: lib.proto.ContextInfo.ExternalAdReplyInfo.MediaType.IMAGE,
      ctwaClid: 'ExampleClickId',
      showAdAttribution: true,
      thumbnail: bytes,
    },
    conversionSource: 'FB_Ads',
    entryPointConversionSource: 'ctwa_ad',
  };
  const { kind, payload } = await deliver(
    inbound('AD1', { extendedTextMessage: { text: "Hi, I'd like more information", contextInfo } }),
    { wire: true },
  );
  assert.equal(kind, 'message');
  // deepEqual: a member WhatsApp left unset (a decoded default such as '' or false) must not appear.
  assert.deepEqual(payload.adReferral, {
    sourceType: 'ad',
    sourceId: '120000000000000001',
    sourceUrl: 'https://fb.me/EXAMPLE',
    sourceApp: 'facebook',
    title: 'Example Ad · Summer Sale',
    mediaType: 'image',
    ctwaClid: 'ExampleClickId',
    showAdAttribution: true,
    conversionSource: 'FB_Ads',
    entryPointConversionSource: 'ctwa_ad',
  });
});

test('a rich link preview, read from its wire bytes, carries no ad attribution', async () => {
  const contextInfo = {
    externalAdReply: { title: 'Example page', sourceUrl: 'https://example.com/page', mediaType: 1 },
  };
  const { payload } = await deliver(
    inbound('AD2', { extendedTextMessage: { text: 'https://example.com/page', contextInfo } }),
    { wire: true },
  );
  assert.equal(payload.adReferral, undefined);
});

const POLL = {
  name: 'Lunch?',
  options: [{ optionName: 'Rice' }, { optionName: 'Noodles' }],
  selectableOptionsCount: 1,
};
for (const [label, message] of [
  ['pollCreationMessage', { pollCreationMessage: POLL }],
  ['pollCreationMessageV2', { pollCreationMessageV2: POLL }],
  ['pollCreationMessageV3', { pollCreationMessageV3: POLL }],
  ['pollCreationMessageV4', { pollCreationMessageV4: { message: { pollCreationMessage: POLL } } }],
  [
    'pollCreationMessageV5',
    {
      pollCreationMessageV5: {
        ...POLL,
        pollType: lib.proto.Message.PollType.QUIZ,
        correctAnswer: { optionName: 'Rice' },
      },
    },
  ],
]) {
  test(`a poll under ${label}, read from its wire bytes, is a poll with its question and options`, async () => {
    const { kind, payload } = await deliver(inbound(`P-${label}`, message), { wire: true });
    assert.equal(kind, 'message');
    assert.equal(payload.type, 'poll');
    assert.equal(payload.body, 'Lunch?');
    assert.deepEqual(payload.poll, { name: 'Lunch?', options: ['Rice', 'Noodles'], allowMultipleAnswers: false });
  });
}

test('a scheduled message that is still sealed does not reach onMessage', async () => {
  const hold = setTimeout(() => undefined, 3000);
  const { kind } = await deliver(
    inbound('SCHED-1', {
      conditionalRevealMessage: {
        revealKeyId: 'rk1',
        encIv: Buffer.alloc(12, 2),
        encPayload: Buffer.alloc(16, 1),
        conditionalRevealMessageType:
          lib.proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE,
      },
    }),
    { wire: true },
  );
  clearTimeout(hold);
  assert.equal(kind, 'none');
});

test('a poll vote does not reach onMessage', async () => {
  // deliver's settle timer is unref'd, so hold the event loop open until it fires.
  const hold = setTimeout(() => undefined, 3000);
  const { kind } = await deliver(
    inbound('P-vote', {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: 'POLL1', remoteJid: PEER, fromMe: true },
        vote: { encPayload: Buffer.alloc(16, 1), encIv: Buffer.alloc(12, 2) },
        senderTimestampMs: 1_700_000_000_000,
      },
    }),
    { wire: true },
  );
  clearTimeout(hold);
  assert.equal(kind, 'none');
});

test('an audioStickerMessage unwraps to a sticker with context metadata from wire bytes', async () => {
  const sticker = {
    url: 'https://mmg.whatsapp.net/m1/v/t24/audio-sticker',
    directPath: '/m1/v/t24/audio-sticker',
    mimetype: 'image/webp',
    fileLength: 612242,
    isAnimated: true,
    contextInfo: { isForwarded: true, forwardingScore: 2 },
  };
  const { kind, payload } = await deliver(
    inbound(
      'AS1',
      { audioStickerMessage: { message: { stickerMessage: sticker } } },
      { remoteJid: '120363251588904778@newsletter' },
    ),
    { wire: true },
  );
  assert.equal(kind, 'message');
  assert.equal(payload.type, 'sticker');
  assert.equal(payload.media?.omitted, true);
  assert.equal(payload.media?.mimetype, 'image/webp');
  assert.equal(payload.media?.sizeBytes, 612242);
  assert.equal(payload.isForwarded, true);
  assert.equal(payload.forwardingScore, 2);

  const nested = await deliver(
    inbound('AS2', {
      ephemeralMessage: { message: { audioStickerMessage: { message: { stickerMessage: sticker } } } },
    }),
    { wire: true },
  );
  assert.equal(nested.kind, 'message');
  assert.equal(nested.payload.type, 'sticker');
  assert.equal(nested.payload.media?.mimetype, 'image/webp');
});

test('a group message from an @lid participant names its author and flags the lid sender', async () => {
  const { payload } = await deliver(
    inbound('A13', { conversation: 'hi group' }, { remoteJid: GROUP, participant: LID }),
  );
  assert.equal(payload.isGroup, true);
  assert.equal(payload.type, 'text');
  assert.equal(payload.author, LID);
  assert.equal(payload.isLidSender, true);
});

// The chat preview reads a message's text without the library at hand, so it opens the envelopes itself; it must
// open them as the library's normalizeMessageContent does, or a wrapped message previews blank again.
for (const [label, message] of [
  ['a disappearing-chat text', { ephemeralMessage: { message: { extendedTextMessage: { text: 'gone soon' } } } }],
  ['a captioned photo', { imageMessage: { caption: 'the receipt', mimetype: 'image/jpeg' } }],
  [
    'a captioned document',
    {
      documentWithCaptionMessage: {
        message: { documentMessage: { caption: 'the report', mimetype: 'application/pdf' } },
      },
    },
  ],
  ['a view-once video', { viewOnceMessageV2: { message: { videoMessage: { caption: 'look once' } } } }],
  [
    'a view-once photo in a disappearing chat',
    { ephemeralMessage: { message: { viewOnceMessage: { message: { imageMessage: { caption: 'twice wrapped' } } } } } },
  ],
]) {
  test(`the preview text of ${label}, read from its wire bytes, is the body the library unwraps`, () => {
    const decoded = lib.proto.Message.decode(lib.proto.Message.encode(lib.proto.Message.fromObject(message)).finish());
    const expected = extractBaileysBody(lib.normalizeMessageContent(decoded));
    assert.notEqual(expected, '');
    assert.equal(baileysMessageText(decoded), expected);
  });
}

/** What the adapter hands the session of a history chunk the library read off the wire. */
async function captured(records) {
  const { HistorySync } = lib.proto;
  const chunk = HistorySync.fromObject({
    syncType: 'RECENT',
    conversations: [
      {
        id: records[0].key.remoteJid,
        messages: records.map(message => ({ message: { messageTimestamp: 1_700_000_000, ...message } })),
      },
    ],
  });
  const { messages } = lib.processHistoryMessage(HistorySync.decode(HistorySync.encode(chunk).finish()));
  const handed = [];
  const noop = () => undefined;
  const history = new BaileysHistory({
    logger: silent,
    toNeutralJid: jid => jid.replace('@s.whatsapp.net', '@c.us'),
    normalizedSelfJid: () => SELF,
    loadLib: () => Promise.resolve(lib),
    extractEphemeralDuration: noop,
    recordMessage: noop,
    recordMessageEdit: noop,
    upsertContacts: noop,
    applyHistoryRevoke: target => Promise.resolve(target),
    getOnHistoryMessages: () => batch => void handed.push(...batch),
  });
  await history.captureHistoryMessages(messages);
  return handed;
}

for (const [where, wrap] of [
  ['', message => message],
  [' in an envelope', message => ({ editedMessage: { message } })],
])
  test(`a message edited before the link${where} is handed over under its own id, as it reads now`, async () => {
    const [message] = await captured([
      {
        key: { remoteJid: GROUP, fromMe: false, id: 'EDIT', participant: LID },
        message: wrap({
          protocolMessage: {
            type: 'MESSAGE_EDIT',
            key: { remoteJid: GROUP, fromMe: true, id: 'FIRST' },
            editedMessage: { extendedTextMessage: { text: 'second' } },
            timestampMs: 1_700_000_300_000,
          },
        }),
      },
    ]);
    const { id, body, type, fromMe, author, timestamp, edited } = message;
    assert.deepEqual(
      { id, body, type, fromMe, author, timestamp, edited },
      { id: 'FIRST', body: 'second', type: 'text', fromMe: false, author: LID, timestamp: 1_700_000_000, edited: true },
    );
  });

for (const [mark, key] of [
  ['REVOKE', { remoteJid: PEER, fromMe: true }],
  ['ADMIN_REVOKE', { remoteJid: GROUP, fromMe: false, participant: LID }],
])
  test(`a history message marked ${mark} is handed over as the deleted message it names`, async () => {
    const handed = await captured([
      { key: { ...key, id: 'DELETION' }, messageStubType: mark, messageStubParameters: ['FIRST', PEER] },
    ]);
    assert.deepEqual(
      handed.map(({ id, type, body, fromMe }) => [id, type, body, fromMe]),
      [['FIRST', 'revoked', '', key.fromMe]],
    );
  });
