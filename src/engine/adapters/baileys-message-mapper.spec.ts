import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { POLL_MAX_OPTIONS, POLL_TEXT_MAX_LENGTH } from './message-mapper';
import {
  extractBaileysAlbum,
  extractBaileysHdCopy,
  BaileysBodyContent,
  BaileysContextContent,
  BaileysIncomingFields,
  baileysChatJid,
  buildIncomingMessageFromBaileys,
  extractBaileysPoll,
  extractBaileysBody,
  extractBaileysButtonReply,
  extractBaileysButtons,
  extractBaileysClickableButtons,
  resolveBaileysButtonClick,
  toBaileysButtonClickContent,
  BUTTONS_MAX_ENTRIES,
  BUTTON_TEXT_MAX_LENGTH,
  extractBaileysCommerce,
  extractBaileysContext,
  extractBaileysAdReferral,
  type ContentTypeLib,
  contentTypeOf,
  droppedMessageTime,
  isBaileysCatalogShare,
  isNonContent,
  isNoiseOnly,
  mapBaileysMessageType,
  mapBaileysStatus,
  normalizeBaileysContent,
  setBaileysText,
  storedKeyInChatPersisted,
  withoutFastRatchetDistribution,
  withoutMergedNonContentMessage,
  withoutNonContentMessage,
  withoutNonContentOnlyFlush,
  countedChatId,
  countedMessageKind,
  mayCountSeveralNonContent,
  mayHoldOnlyNonContent,
} from './baileys-message-mapper';
import type { Chat, proto } from '@whiskeysockets/baileys';
import type { AdReferral } from '../interfaces/whatsapp-engine.interface';

describe('mapBaileysMessageType (baileys content-type -> neutral MessageType)', () => {
  it.each([
    ['conversation', false, 'text'],
    ['extendedTextMessage', false, 'text'],
    ['imageMessage', false, 'image'],
    ['videoMessage', false, 'video'],
    // A round video note is a VideoMessage under its own key.
    ['ptvMessage', false, 'video'],
    ['instantImageMessage', false, 'image'],
    ['instantVideoMessage', false, 'video'],
    ['audioMessage', false, 'audio'],
    ['audioMessage', true, 'voice'],
    ['documentMessage', false, 'document'],
    ['stickerMessage', false, 'sticker'],
    ['locationMessage', false, 'location'],
    ['contactMessage', false, 'contact'],
    // WhatsApp Business interactive shapes carry their display text (e.g. OTP codes) and are flattened
    // to `text` so consumers render them and read the body over the standard API (#562).
    ['interactiveMessage', false, 'text'],
    ['buttonsMessage', false, 'text'],
    ['templateMessage', false, 'text'],
    ['interactiveResponseMessage', false, 'text'],
    ['buttonsResponseMessage', false, 'text'],
    ['templateButtonReplyMessage', false, 'text'],
    ['listResponseMessage', false, 'text'],
    ['listMessage', false, 'text'],
    // Meta masks high-security business messages (enterprise OTPs) on linked/companion devices,
    // delivering a bodyless `placeholderMessage` (PlaceholderType MASK_LINKED_DEVICES). Surface it as
    // its own `masked` type so it is distinguishable from a genuinely unparseable message (#574).
    ['placeholderMessage', false, 'masked'],
    [undefined, false, 'unknown'],
    // Native polls surface as their own `poll` type (WhatsApp bumps the content key across versions).
    ['pollCreationMessage', false, 'poll'],
    ['pollCreationMessageV2', false, 'poll'],
    ['pollCreationMessageV3', false, 'poll'],
    ['pollCreationMessageV4', false, 'poll'],
    ['pollCreationMessageV5', false, 'poll'],
    ['pollCreationMessageV6', false, 'poll'],
    // A vote changes a poll and carries nothing of its own; it is never a poll itself.
    ['pollUpdateMessage', false, 'unknown'],
    // Regression trap: calls arrive via the `call` socket event, never as a message content type,
    // so any call-ish token must stay 'unknown' (no accidental mapping).
    ['callLogMessage', false, 'unknown'],
    // WhatsApp Business commerce shapes carry ids the commerce APIs need, so they get their own
    // types instead of collapsing to a bodyless `unknown`.
    ['orderMessage', false, 'order'],
    ['productMessage', false, 'product'],
  ])('maps %s (ptt=%s) -> %s', (raw, ptt, expected) => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    expect(mapBaileysMessageType(raw as string | undefined, ptt as boolean)).toBe(expected);
  });
});

describe('mapBaileysStatus (proto WAMessageStatus -> neutral DeliveryStatus)', () => {
  it.each([
    [0, 'failed'],
    [1, 'pending'],
    [2, 'sent'],
    [3, 'delivered'],
    [4, 'read'],
    [5, 'read'], // PLAYED collapses to read, mirroring the wwjs adapter
  ])('maps status %s -> %s', (status, expected) => {
    expect(mapBaileysStatus(status)).toBe(expected);
  });

  it('returns null for an unknown/absent status so the adapter skips the ack', () => {
    expect(mapBaileysStatus(undefined)).toBeNull();
    expect(mapBaileysStatus(99)).toBeNull();
  });
});

describe('extractBaileysBody (inbound text/caption + interactive shapes)', () => {
  it('returns plain conversation text', () => {
    expect(extractBaileysBody({ conversation: 'hi' })).toBe('hi');
  });

  it('falls back to extendedTextMessage text', () => {
    expect(extractBaileysBody({ extendedTextMessage: { text: 'hey' } })).toBe('hey');
  });

  it('falls back to a media caption', () => {
    expect(extractBaileysBody({ imageMessage: { caption: 'pic' } })).toBe('pic');
    expect(extractBaileysBody({ videoMessage: { caption: 'clip' } })).toBe('clip');
    expect(extractBaileysBody({ documentMessage: { caption: 'doc' } })).toBe('doc');
  });

  // #562: business interactive messages (OTP/verification codes) were dropped as empty body.
  it('extracts interactiveMessage body text', () => {
    expect(extractBaileysBody({ interactiveMessage: { body: { text: 'Your code is 123456' } } })).toBe(
      'Your code is 123456',
    );
  });

  it('extracts buttonsMessage contentText', () => {
    expect(extractBaileysBody({ buttonsMessage: { contentText: 'Verification: 987654' } })).toBe(
      'Verification: 987654',
    );
  });

  it('extracts templateMessage hydrated content text (both field aliases)', () => {
    expect(extractBaileysBody({ templateMessage: { hydratedTemplate: { hydratedContentText: 'OTP 4242' } } })).toBe(
      'OTP 4242',
    );
    expect(
      extractBaileysBody({ templateMessage: { hydratedFourRowTemplate: { hydratedContentText: 'OTP 1111' } } }),
    ).toBe('OTP 1111');
  });

  it('extracts interactiveResponseMessage body text', () => {
    expect(extractBaileysBody({ interactiveResponseMessage: { body: { text: 'Selected: Yes' } } })).toBe(
      'Selected: Yes',
    );
  });

  it('prefers plain text over an interactive fallback when both are present', () => {
    expect(extractBaileysBody({ conversation: 'plain', interactiveMessage: { body: { text: 'ignored' } } })).toBe(
      'plain',
    );
  });

  it('returns empty string when no extractable text is present', () => {
    expect(extractBaileysBody({})).toBe('');
    expect(extractBaileysBody({ interactiveMessage: {} })).toBe('');
    expect(extractBaileysBody({ liveLocationMessage: {}, listMessage: {}, orderMessage: {}, productMessage: {} })).toBe(
      '',
    );
    expect(extractBaileysBody({ templateMessage: {} })).toBe('');
  });

  it('extracts a single shared contact card as its raw vCard', () => {
    const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:Alice\nEND:VCARD';
    expect(extractBaileysBody({ contactMessage: { vcard } })).toBe(vcard);
  });

  it('joins multiple shared contact cards, one vCard per line, in order', () => {
    const alice = 'BEGIN:VCARD\nFN:Alice\nEND:VCARD';
    const bob = 'BEGIN:VCARD\nFN:Bob\nEND:VCARD';
    expect(extractBaileysBody({ contactsArrayMessage: { contacts: [{ vcard: alice }, { vcard: bob }] } })).toBe(
      `${alice}\n${bob}`,
    );
  });

  it('skips a contactsArrayMessage entry with no vCard rather than injecting an empty line', () => {
    const alice = 'BEGIN:VCARD\nFN:Alice\nEND:VCARD';
    expect(extractBaileysBody({ contactsArrayMessage: { contacts: [{ vcard: alice }, { vcard: null }] } })).toBe(alice);
  });

  it('falls through to empty string for an empty contactsArrayMessage', () => {
    expect(extractBaileysBody({ contactsArrayMessage: { contacts: [] } })).toBe('');
  });

  it('prefers plain text over a contact card when somehow both are present', () => {
    expect(extractBaileysBody({ conversation: 'plain', contactMessage: { vcard: 'ignored' } })).toBe('plain');
  });

  it('extracts an inbound poll question across the wire content-key variants', () => {
    expect(extractBaileysBody({ pollCreationMessage: { name: 'Lunch order?' } })).toBe('Lunch order?');
    expect(extractBaileysBody({ pollCreationMessageV2: { name: 'Team offsite?' } })).toBe('Team offsite?');
    expect(extractBaileysBody({ pollCreationMessageV3: { name: 'Standup time?' } })).toBe('Standup time?');
    expect(extractBaileysBody({ pollCreationMessageV5: { name: 'Quiz?' } })).toBe('Quiz?');
    expect(
      extractBaileysBody({ pollCreationMessageV4: { message: { pollCreationMessage: { name: 'Wrapped?' } } } }),
    ).toBe('Wrapped?');
  });

  it('reads a V4 poll one level down only, and nothing but a poll from inside it', () => {
    expect(
      extractBaileysBody({
        pollCreationMessageV4: {
          message: { pollCreationMessageV4: { message: { pollCreationMessage: { name: 'Deep' } } } },
        },
      } as BaileysBodyContent),
    ).toBe('');
    expect(
      extractBaileysBody({ pollCreationMessageV4: { message: { conversation: 'not a poll' } } } as BaileysBodyContent),
    ).toBe('');
  });

  it('returns empty for a poll with no name rather than falling through to other sources', () => {
    expect(extractBaileysBody({ pollCreationMessage: {} })).toBe('');
    expect(extractBaileysBody({ pollCreationMessage: { name: null } })).toBe('');
  });

  it('extracts a shared event display name', () => {
    expect(extractBaileysBody({ eventMessage: { name: 'Release party' } })).toBe('Release party');
  });

  it('extracts which business button label the user tapped', () => {
    expect(extractBaileysBody({ buttonsResponseMessage: { selectedDisplayText: 'Yes, notify me' } })).toBe(
      'Yes, notify me',
    );
    expect(extractBaileysBody({ templateButtonReplyMessage: { selectedDisplayText: 'Track order' } })).toBe(
      'Track order',
    );
  });

  it('extracts a list-row title the user selected', () => {
    expect(extractBaileysBody({ listResponseMessage: { title: 'Express shipping' } })).toBe('Express shipping');
  });
});

describe('extractBaileysBody (what somebody wrote with something else)', () => {
  const caption = 'See this';
  it.each<[string, BaileysBodyContent]>([
    ['a live location', { liveLocationMessage: { caption } }],
    ['an invite to a group', { groupInviteMessage: { caption } }],
    ['an invite to manage a channel', { newsletterAdminInviteMessage: { caption } }],
    ['an invite to follow a channel', { newsletterFollowerInviteMessageV2: { caption } }],
    [
      'a template that holds an interactive message',
      { templateMessage: { interactiveMessageTemplate: { body: { text: caption } } } },
    ],
    ['an order with a note', { orderMessage: { message: caption, orderTitle: 'Order 1' } }],
    ['a product with a text', { productMessage: { body: caption, product: { title: 'Mug' } } }],
  ])('reads the text of %s', (_label, content) => {
    expect(extractBaileysBody(content)).toBe(caption);
  });

  it.each<[string, BaileysBodyContent]>([
    ['a list', { listMessage: { description: '', title: 'Menu' } }],
    ['an order', { orderMessage: { message: '', orderTitle: 'Menu' } }],
    ['a product', { productMessage: { body: '', product: { title: 'Menu' } } }],
    ['a catalog', { productMessage: { catalog: { title: 'Menu' } } }],
  ])('answers the title of %s nobody wrote a text with', (_label, content) => {
    expect(extractBaileysBody(content)).toBe('Menu');
  });
});

describe('setBaileysText (an edit written back where extractBaileysBody reads it)', () => {
  it.each([
    ['a plain text', { conversation: 'before' }],
    ['an extended text', { extendedTextMessage: { text: 'before', matchedText: 'https://example.com' } }],
    ['a photo caption', { imageMessage: { caption: 'before', url: 'https://mmg.example/x' } }],
    ['a video caption', { videoMessage: { caption: 'before' } }],
    ['an instant photo caption', { instantImageMessage: { caption: 'before', url: 'https://mmg.example/x' } }],
    ['an instant video caption', { instantVideoMessage: { caption: 'before' } }],
    ['a document caption', { documentMessage: { caption: 'before', fileName: 'a.pdf' } }],
  ])('rewrites %s and keeps the rest of the content', (_kind, content) => {
    const copy = structuredClone(content);
    expect(setBaileysText(copy, 'after')).toBe(true);
    expect(extractBaileysBody(copy)).toBe('after');
    // Only the text slot moved: the same object with the new text is what remains.
    expect(setBaileysText(copy, 'before')).toBe(true);
    expect(copy).toEqual(content);
  });

  it('changes nothing on content with no text slot', () => {
    const content = { locationMessage: { degreesLatitude: 1 } } as Record<string, unknown>;
    expect(setBaileysText(content, 'after')).toBe(false);
    expect(content).toEqual({ locationMessage: { degreesLatitude: 1 } });
  });
});

describe('extractBaileysContext (quoted body shares the live body extractor)', () => {
  const quoted = (quotedMessage: object) =>
    extractBaileysContext({
      imageMessage: { contextInfo: { stanzaId: 'wamid.original', quotedMessage } },
    }).quotedMessage;

  it('carries a quoted contact card as its vCard', () => {
    const vcard = 'BEGIN:VCARD\nFN:Alice\nEND:VCARD';
    expect(quoted({ contactMessage: { vcard } })).toEqual({ id: 'wamid.original', body: vcard });
  });

  it('carries a quoted poll question', () => {
    expect(quoted({ pollCreationMessage: { name: 'Lunch order?' } })?.body).toBe('Lunch order?');
  });

  it('still carries captions and plain text from the classic sources', () => {
    expect(quoted({ imageMessage: { caption: 'pic' } })?.body).toBe('pic');
    expect(quoted({ instantImageMessage: { caption: 'gone tomorrow' } })?.body).toBe('gone tomorrow');
    expect(quoted({ instantVideoMessage: { caption: 'gone tomorrow' } })?.body).toBe('gone tomorrow');
    expect(quoted({ conversation: 'the original' })?.body).toBe('the original');
    expect(quoted({ stickerMessage: {} })?.body).toBe('');
  });

  it('reads the quote, timer and mentions off a video note', () => {
    expect(
      extractBaileysContext({
        ptvMessage: {
          contextInfo: {
            stanzaId: 'wamid.original',
            quotedMessage: { conversation: 'the original' },
            expiration: 86400,
            mentionedJid: ['628222@s.whatsapp.net'],
          },
        },
      }),
    ).toMatchObject({
      quotedMessage: { id: 'wamid.original', body: 'the original' },
      ephemeralDuration: 86400,
      mentionedJids: ['628222@s.whatsapp.net'],
    });
  });

  it.each([
    'productMessage',
    'contactMessage',
    'contactsArrayMessage',
    'pollCreationMessageV3',
    'liveLocationMessage',
    'orderMessage',
    'eventMessage',
  ])('reads the disappearing-messages timer off a %s', type => {
    const content = { [type]: { contextInfo: { expiration: 86400 } } } as BaileysContextContent;
    expect(extractBaileysContext(content).ephemeralDuration).toBe(86400);
  });

  it('reads the disappearing-messages timer off the poll inside a pollCreationMessageV4', () => {
    const content = {
      pollCreationMessageV4: { message: { pollCreationMessage: { contextInfo: { expiration: 604800 } } } },
    } as BaileysContextContent;
    expect(extractBaileysContext(content).ephemeralDuration).toBe(604800);
  });

  it('reads no timer when no content node carries one', () => {
    expect(extractBaileysContext({ conversation: 'hi' } as BaileysContextContent).ephemeralDuration).toBeUndefined();
  });

  it('carries a quote from a button-reply contextInfo', () => {
    expect(
      extractBaileysContext({
        buttonsResponseMessage: {
          contextInfo: { stanzaId: 'wamid.prompt', quotedMessage: { conversation: 'Pick one' } },
        },
      }).quotedMessage,
    ).toEqual({ id: 'wamid.prompt', body: 'Pick one' });
  });
});

describe('Click-to-WhatsApp ad attribution (adReferral)', () => {
  // The first message a contact sends from a Meta ad, shaped as Baileys delivers it. Values are invented; the field
  // names and the binary members are those of proto ContextInfo / ExternalAdReplyInfo.
  const bytes = new Uint8Array([1, 2, 3]);
  const adContextInfo: proto.IContextInfo = {
    ctwaSignals: 'all,all',
    conversionData: bytes,
    ctwaPayload: bytes,
    externalAdReply: {
      title: 'Example Ad · Summer Sale',
      body: 'Ad text shown to the user',
      sourceType: 'ad',
      sourceId: '120000000000000001',
      sourceUrl: 'https://fb.me/EXAMPLE',
      sourceApp: 'facebook',
      mediaType: 1,
      ctwaClid: 'ExampleClickId',
      thumbnailUrl: 'https://example.com/thumb.jpg',
      originalImageUrl: 'https://example.com/original.jpg',
      ctaPayload: '{"example":true}',
      greetingMessageBody: 'Hi! Want to know more about the sale?',
      showAdAttribution: true,
      automatedGreetingMessageShown: true,
      wtwaAdFormat: false,
      containsAutoReply: false,
      renderLargerThumbnail: true,
      thumbnail: bytes,
    },
    conversionSource: 'FB_Ads',
    entryPointConversionSource: 'ctwa_ad',
    entryPointConversionApp: 'facebook',
    entryPointConversionExternalSource: 'FB_Ads',
  };
  const adMessage = (contextInfo: proto.IContextInfo): proto.IMessage => ({
    extendedTextMessage: { text: "Hi, I'd like more information", contextInfo },
  });

  const expected: AdReferral = {
    sourceType: 'ad',
    sourceId: '120000000000000001',
    sourceUrl: 'https://fb.me/EXAMPLE',
    sourceApp: 'facebook',
    title: 'Example Ad · Summer Sale',
    body: 'Ad text shown to the user',
    mediaType: 'image',
    thumbnailUrl: 'https://example.com/thumb.jpg',
    ctwaClid: 'ExampleClickId',
    greetingMessageBody: 'Hi! Want to know more about the sale?',
    automatedGreetingMessageShown: true,
    showAdAttribution: true,
    conversionSource: 'FB_Ads',
    entryPointConversionSource: 'ctwa_ad',
    entryPointConversionApp: 'facebook',
    entryPointConversionExternalSource: 'FB_Ads',
  };

  it('reads the attribution of the first message of an ad conversation', () => {
    expect(extractBaileysContext(adMessage(adContextInfo)).adReferral).toEqual(expected);
  });

  it('copies no bytes and none of the opaque or rendering members', () => {
    const referral = extractBaileysAdReferral(adContextInfo)!;
    expect(Object.values(referral).some(value => value instanceof Uint8Array)).toBe(false);
    for (const key of ['thumbnail', 'ctwaPayload', 'conversionData', 'ctwaSignals', 'ctaPayload', 'originalImageUrl']) {
      expect(referral).not.toHaveProperty(key);
    }
    // A webhook body is JSON: the referral must survive a round trip unchanged.
    expect(JSON.parse(JSON.stringify(referral))).toEqual(referral);
  });

  it('reads it off a media message as well as off text', () => {
    const content: proto.IMessage = { imageMessage: { caption: 'this one', contextInfo: adContextInfo } };
    expect(extractBaileysContext(content).adReferral).toEqual(expected);
  });

  it.each([
    ['sourceType ad', { externalAdReply: { sourceType: 'ad' } }, { sourceType: 'ad' }],
    ['a sourceId', { externalAdReply: { sourceId: '120000000000000001' } }, { sourceId: '120000000000000001' }],
    ['a ctwaClid', { externalAdReply: { ctwaClid: 'ExampleClickId' } }, { ctwaClid: 'ExampleClickId' }],
    ['a conversionSource', { conversionSource: 'FB_Ads' }, { conversionSource: 'FB_Ads' }],
  ])('treats %s alone as an ad signal, and keeps only the members WhatsApp sent', (_, contextInfo, referral) => {
    expect(extractBaileysAdReferral(contextInfo)).toEqual(referral);
  });

  it('reads no attribution off a rich link preview, which uses externalAdReply too', () => {
    const preview: proto.IContextInfo = {
      externalAdReply: {
        title: 'Example page',
        body: 'A page someone linked',
        sourceUrl: 'https://example.com/page',
        thumbnailUrl: 'https://example.com/thumb.jpg',
        mediaType: 1,
        showAdAttribution: true,
        thumbnail: bytes,
      },
    };
    expect(extractBaileysContext(adMessage(preview)).adReferral).toBeUndefined();
    expect(extractBaileysAdReferral(preview)).toBeUndefined();
  });

  it('reads no attribution off a later message that carries only the entry-point fields', () => {
    const later: proto.IContextInfo = {
      entryPointConversionSource: 'ctwa_ad',
      entryPointConversionApp: 'facebook',
      entryPointConversionExternalSource: 'FB_Ads',
    };
    expect(extractBaileysAdReferral(later)).toBeUndefined();
  });

  it('reads none off a message with no contextInfo, and treats empty proto strings as unset', () => {
    expect(extractBaileysContext({ conversation: 'hi' } as BaileysContextContent).adReferral).toBeUndefined();
    expect(extractBaileysAdReferral({ externalAdReply: { sourceId: '', ctwaClid: '' }, conversionSource: '' })).toBe(
      undefined,
    );
  });

  it('reads the attribution of a promoted Facebook post, told apart by its source type', () => {
    expect(
      extractBaileysAdReferral({
        externalAdReply: {
          sourceType: 'post',
          sourceId: '100000000000000002',
          sourceUrl: 'https://www.facebook.com/example/posts/2',
          title: 'Example Post',
          mediaType: 1,
        },
        conversionSource: 'FB_Post',
        entryPointConversionSource: 'post_cta',
      }),
    ).toEqual({
      sourceType: 'post',
      sourceId: '100000000000000002',
      sourceUrl: 'https://www.facebook.com/example/posts/2',
      title: 'Example Post',
      mediaType: 'image',
      conversionSource: 'FB_Post',
      entryPointConversionSource: 'post_cta',
    });
  });

  it('names a video creative and leaves out a creative of none', () => {
    const withMedia = (mediaType: number) =>
      extractBaileysAdReferral({ externalAdReply: { sourceType: 'ad', mediaType } })?.mediaType;
    expect(withMedia(2)).toBe('video');
    expect(withMedia(0)).toBeUndefined();
  });

  it('surfaces the attribution on the message, and nothing when there is none', () => {
    const fields: BaileysIncomingFields = {
      id: 'MSG1',
      remoteJid: '628111@s.whatsapp.net',
      fromMe: false,
      body: "Hi, I'd like more information",
      contentType: 'extendedTextMessage',
      timestamp: 1750000000,
    };
    expect(buildIncomingMessageFromBaileys({ ...fields, adReferral: expected }).adReferral).toEqual(expected);
    expect(buildIncomingMessageFromBaileys(fields)).not.toHaveProperty('adReferral');
  });

  it('keeps the attribution on a message the account itself sent from an ad', () => {
    const own = buildIncomingMessageFromBaileys({
      id: 'MSG2',
      remoteJid: '628111@s.whatsapp.net',
      fromMe: true,
      body: "Hi, I'd like more information",
      contentType: 'extendedTextMessage',
      timestamp: 1750000000,
      adReferral: expected,
    });
    expect(own.fromMe).toBe(true);
    expect(own.adReferral).toEqual(expected);
  });
});

describe('buildIncomingMessageFromBaileys', () => {
  const base: BaileysIncomingFields = {
    id: 'MSG1',
    remoteJid: '628111@s.whatsapp.net',
    fromMe: false,
    body: 'hi',
    contentType: 'conversation',
    timestamp: 1700000000,
    selfJid: '628999@s.whatsapp.net',
  };

  it('maps a 1:1 inbound message to the neutral shape (chatId, type, non-group)', () => {
    const r = buildIncomingMessageFromBaileys(base);
    expect(r.id).toBe('MSG1');
    expect(r.chatId).toBe('628111@s.whatsapp.net');
    expect(r.from).toBe('628111@s.whatsapp.net');
    expect(r.to).toBe('628999@s.whatsapp.net');
    expect(r.type).toBe('text');
    expect(r.isGroup).toBe(false);
    expect(r.fromMe).toBe(false);
  });

  it('stamps kind from the chat JID', () => {
    expect(buildIncomingMessageFromBaileys({ ...base, remoteJid: 'abc@newsletter' }).kind).toBe('channel');
  });

  it('inverts from/to for an outgoing (fromMe) message', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, fromMe: true });
    expect(r.from).toBe('628999@s.whatsapp.net'); // self
    expect(r.to).toBe('628111@s.whatsapp.net'); // chat
  });

  it('applies the supplied normalizer to from/to/chatId on a 1:1 message', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(base, normalize);
    expect(r.from).toBe('628111@c.us');
    expect(r.to).toBe('628999@c.us');
    expect(r.chatId).toBe('628111@c.us');
  });

  it('normalizes the group author and self while leaving the group JID intact', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, remoteJid: '123-456@g.us', participant: '628222@s.whatsapp.net' },
      normalize,
    );
    expect(r.from).toBe('123-456@g.us'); // group jid untouched by this normalizer
    expect(r.to).toBe('628999@c.us'); // self normalized
    expect(r.author).toBe('628222@c.us'); // participant normalized
  });

  it('sets author to the participant for a group message and flags isGroup', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: '123-456@g.us',
      participant: '628222@s.whatsapp.net',
    });
    expect(r.isGroup).toBe(true);
    expect(r.author).toBe('628222@s.whatsapp.net');
    expect(r.chatId).toBe('123-456@g.us');
    expect(r.from).toBe('123-456@g.us'); // group inbound: from is the group JID (mirrors wwjs)
    expect(r.to).toBe('628999@s.whatsapp.net'); // recipient is self
  });

  it('flags an @lid 1:1 sender', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: '111@lid' });
    expect(r.isLidSender).toBe(true);
  });

  it('flags an @lid group participant via participant, not the group JID', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: '123-456@g.us',
      participant: '222@lid',
    });
    expect(r.isLidSender).toBe(true);
  });

  it('reads an empty participant as none: a lid chat is still a lid sender and a group names no author', () => {
    // A live key goes through cleanMessage, which writes '' for the participant of a 1:1 chat.
    const direct = buildIncomingMessageFromBaileys({ ...base, remoteJid: '111@lid', participant: '' });
    expect(direct.isLidSender).toBe(true);
    expect(direct.author).toBeUndefined();
    const group = buildIncomingMessageFromBaileys({ ...base, remoteJid: '123-456@g.us', participant: '' });
    expect(group.author).toBeUndefined();
    expect(group.isLidSender).toBeFalsy();
  });

  it('flags a status broadcast', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: 'status@broadcast' });
    expect(r.isStatusBroadcast).toBe(true);
  });

  it('exposes the status poster from participant as author (status@broadcast is not a group)', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: 'status@broadcast',
      participant: '628111@s.whatsapp.net',
    });
    expect(r.isStatusBroadcast).toBe(true);
    expect(r.isGroup).toBe(false);
    // Without this, buildIncomingStatus can only resolve the poster to the status@broadcast
    // pseudo-JID itself and drops the status entirely.
    expect(r.author).toBe('628111@s.whatsapp.net');
  });

  it("files a received broadcast-list message under the sender's chat, as Baileys does", () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, remoteJid: '1700000000@broadcast', participant: '628222@s.whatsapp.net' },
      normalize,
    );
    expect(r.chatId).toBe('628222@c.us');
    expect(r.from).toBe('628222@c.us');
    expect(r.to).toBe('628999@c.us');
    expect(r.kind).toBe('individual');
    expect(r.isStatusBroadcast).toBe(false);
    expect(r.isGroup).toBe(false);
    expect(r.author).toBe('628222@c.us');
  });

  it('keeps the list as the chat for a received list message with no participant', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: '1700000000@broadcast' });
    expect(r.chatId).toBe('1700000000@broadcast');
    expect(r.kind).toBe('broadcast');
  });

  it('flags a lid sender of a received list message and files it under the lid', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, remoteJid: '1700000000@broadcast', participant: '222@lid' });
    expect(r.chatId).toBe('222@lid');
    expect(r.isLidSender).toBe(true);
  });

  it('baileysChatJid mirrors Baileys getChatId without throwing', () => {
    const list = '1700000000@broadcast';
    const sender = '628222@s.whatsapp.net';
    expect(baileysChatJid(list, sender, false)).toBe(sender);
    expect(baileysChatJid(list, sender, true)).toBe(list);
    expect(baileysChatJid(list, undefined, false)).toBe(list);
    expect(baileysChatJid('status@broadcast', sender, false)).toBe('status@broadcast');
    expect(baileysChatJid('120363@g.us', sender, false)).toBe('120363@g.us');
  });

  it('keeps the list as the chat for a broadcast-list message the account sent', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, remoteJid: '1700000000@broadcast', fromMe: true, participant: '628999@s.whatsapp.net' },
      normalize,
    );
    expect(r.chatId).toBe('1700000000@broadcast');
    expect(r.from).toBe('628999@c.us');
    expect(r.to).toBe('1700000000@broadcast');
    expect(r.author).toBe('628999@c.us');
  });

  it('converts extended-text status styling: backgroundArgb -> #RRGGBB, font passed through', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      remoteJid: 'status@broadcast',
      participant: '628111@s.whatsapp.net',
      backgroundArgb: 0xff25d366, // ARGB, alpha in the high byte
      font: 2,
    });
    expect(r.backgroundColor).toBe('#25d366');
    expect(r.font).toBe(2);
  });

  it('leaves styling undefined when the message carries none', () => {
    const r = buildIncomingMessageFromBaileys({ ...base });
    expect(r.backgroundColor).toBeUndefined();
    expect(r.font).toBeUndefined();
  });

  it('carries the push name onto contact when present', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, pushName: 'Alice' });
    expect(r.contact).toEqual({ pushName: 'Alice' });
  });

  it('maps ephemeralDuration when present on the fields', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, ephemeralDuration: 604800 });
    expect(r.ephemeralDuration).toBe(604800);
  });

  it('omits ephemeralDuration when absent from the fields', () => {
    expect(buildIncomingMessageFromBaileys(base).ephemeralDuration).toBeUndefined();
  });

  it('omits ephemeralDuration when ephemeralDuration is 0', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, ephemeralDuration: 0 });
    expect(r.ephemeralDuration).toBeUndefined();
  });

  it('maps mentionedIds, normalizing each JID, when present', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      { ...base, mentionedJids: ['111@s.whatsapp.net', '222@s.whatsapp.net'] },
      normalize,
    );
    expect(r.mentionedIds).toEqual(['111@c.us', '222@c.us']);
  });

  it('maps isForwarded and forwardingScore for a forwarded message', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, isForwarded: true, forwardingScore: 2 });
    expect(r.isForwarded).toBe(true);
    expect(r.forwardingScore).toBe(2);
    expect(buildIncomingMessageFromBaileys(base)).not.toHaveProperty('isForwarded');
  });

  it('omits forwardingScore when a forwarded message reports none', () => {
    const r = buildIncomingMessageFromBaileys({ ...base, isForwarded: true, forwardingScore: 0 });
    expect(r.isForwarded).toBe(true);
    expect(r).not.toHaveProperty('forwardingScore');
  });

  it('omits mentionedIds when absent or empty', () => {
    expect(buildIncomingMessageFromBaileys(base).mentionedIds).toBeUndefined();
    expect(buildIncomingMessageFromBaileys({ ...base, mentionedJids: [] }).mentionedIds).toBeUndefined();
  });

  it('normalizes the catalog owner JID, so no commerce field escapes the @c.us convention', () => {
    const normalize = (jid: string) => jid.replace('@s.whatsapp.net', '@c.us');
    const r = buildIncomingMessageFromBaileys(
      {
        ...base,
        contentType: 'productMessage',
        product: { productId: '2', title: 'Sample', businessOwnerJid: '100000000000@s.whatsapp.net' },
      },
      normalize,
    );
    expect(r.product).toEqual({ productId: '2', title: 'Sample', businessOwnerJid: '100000000000@c.us' });
  });

  it('carries the order through untouched, and types a catalog share as unknown', () => {
    expect(
      buildIncomingMessageFromBaileys({ ...base, contentType: 'orderMessage', order: { orderId: '1', token: 't' } })
        .order,
    ).toEqual({ orderId: '1', token: 't' });
    expect(buildIncomingMessageFromBaileys({ ...base, contentType: 'productMessage', isCatalogShare: true }).type).toBe(
      'unknown',
    );
  });

  it('carries a button reply and types the reply content as text', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'buttonsResponseMessage',
      body: 'Yes, notify me',
      button: { id: 'btn_yes', text: 'Yes, notify me' },
    });
    expect(r.type).toBe('text');
    expect(r.button).toEqual({ id: 'btn_yes', text: 'Yes, notify me' });
  });

  it('fills body from the button label when the content body is empty', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'interactiveResponseMessage',
      body: '',
      button: { id: 'qr_1', text: 'Confirm' },
    });
    expect(r.body).toBe('Confirm');
    expect(r.button).toEqual({ id: 'qr_1', text: 'Confirm' });
  });

  it('carries prompt buttons on an inbound business message', () => {
    const r = buildIncomingMessageFromBaileys({
      ...base,
      contentType: 'buttonsMessage',
      body: 'Já é nosso cliente?',
      buttons: [
        { id: 'yes', text: 'Sim' },
        { id: 'no', text: 'Não' },
      ],
    });
    expect(r.type).toBe('text');
    expect(r.buttons).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
  });
});

describe('extractBaileysButtonReply (button / list / native-flow ids)', () => {
  it('extracts a classic buttonsResponseMessage id and label', () => {
    expect(
      extractBaileysButtonReply(
        {
          buttonsResponseMessage: { selectedButtonId: 'btn_yes', selectedDisplayText: 'Yes, notify me' },
        },
        'buttonsResponseMessage',
      ),
    ).toEqual({ id: 'btn_yes', text: 'Yes, notify me' });
  });

  it('extracts a templateButtonReplyMessage id and label', () => {
    expect(
      extractBaileysButtonReply(
        {
          templateButtonReplyMessage: { selectedId: 'track', selectedDisplayText: 'Track order' },
        },
        'templateButtonReplyMessage',
      ),
    ).toEqual({ id: 'track', text: 'Track order' });
  });

  it('extracts a listResponseMessage row id and title', () => {
    expect(
      extractBaileysButtonReply(
        {
          listResponseMessage: {
            title: 'Express shipping',
            singleSelectReply: { selectedRowId: 'ship_express' },
          },
        },
        'listResponseMessage',
      ),
    ).toEqual({ id: 'ship_express', text: 'Express shipping' });
  });

  it('extracts a native-flow interactiveResponseMessage id from paramsJson', () => {
    expect(
      extractBaileysButtonReply(
        {
          interactiveResponseMessage: {
            nativeFlowResponseMessage: {
              name: 'quick_reply',
              paramsJson: JSON.stringify({ id: 'qr_1', display_text: 'Confirm' }),
            },
          },
        },
        'interactiveResponseMessage',
      ),
    ).toEqual({ id: 'qr_1', text: 'Confirm' });
  });

  it('accepts button_id / displayText aliases in native-flow params', () => {
    expect(
      extractBaileysButtonReply(
        {
          interactiveResponseMessage: {
            nativeFlowResponseMessage: {
              paramsJson: JSON.stringify({ button_id: 'alt', displayText: 'OK' }),
            },
          },
        },
        'interactiveResponseMessage',
      ),
    ).toEqual({ id: 'alt', text: 'OK' });
  });

  it('yields nothing when the actionable id is missing or the JSON is malformed', () => {
    expect(
      extractBaileysButtonReply({ buttonsResponseMessage: { selectedDisplayText: 'Yes' } }, 'buttonsResponseMessage'),
    ).toBeUndefined();
    expect(
      extractBaileysButtonReply(
        { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{not-json' } } },
        'interactiveResponseMessage',
      ),
    ).toBeUndefined();
    expect(
      extractBaileysButtonReply(
        {
          interactiveResponseMessage: {
            nativeFlowResponseMessage: { paramsJson: JSON.stringify({ display_text: 'OK' }) },
          },
        },
        'interactiveResponseMessage',
      ),
    ).toBeUndefined();
    expect(extractBaileysButtonReply({}, 'conversation')).toBeUndefined();
  });
});

describe('extractBaileysButtons (prompt choices Sim/Não / list rows)', () => {
  it('extracts classic buttonsMessage choices', () => {
    expect(
      extractBaileysButtons(
        {
          buttonsMessage: {
            buttons: [
              { buttonId: 'yes', buttonText: { displayText: 'Sim' } },
              { buttonId: 'no', buttonText: { displayText: 'Não' } },
            ],
          },
        },
        'buttonsMessage',
      ),
    ).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
  });

  it('drops a native-flow CTA carried inside a classic buttonsMessage', () => {
    // The same envelope can hold both a reply button and a CTA that opens a URL or dials a number.
    // A CTA cannot be answered, so publishing it would offer a choice the click route must refuse.
    expect(
      extractBaileysButtons(
        {
          buttonsMessage: {
            buttons: [
              { buttonId: 'yes', buttonText: { displayText: 'Sim' } },
              {
                buttonId: 'docs',
                buttonText: { displayText: 'Open the docs' },
                nativeFlowInfo: { name: 'cta_url' },
              },
            ],
          },
        },
        'buttonsMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('keeps a native-flow quick reply carried inside a classic buttonsMessage', () => {
    expect(
      extractBaileysButtons(
        {
          buttonsMessage: {
            buttons: [
              {
                buttonId: 'yes',
                buttonText: { displayText: 'Sim' },
                nativeFlowInfo: { name: 'quick_reply' },
              },
            ],
          },
        },
        'buttonsMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('keeps one index namespace for a template that numbers only some of its buttons', () => {
    // selectedIndex goes back to the business bot verbatim. Falling back to the array position for
    // an unnumbered entry can hand the bot a number belonging to a different button, so an entry the
    // template did not number carries no index at all. It is still offered: the user can see and tap
    // it in WhatsApp, and the reply names it by id.
    const prompt = {
      templateMessage: {
        hydratedTemplate: {
          hydratedButtons: [
            { index: 5, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
            { quickReplyButton: { id: 'maybe', displayText: 'Talvez' } },
            { index: 7, quickReplyButton: { id: 'no', displayText: 'Não' } },
          ],
        },
      },
    };
    expect(extractBaileysButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'maybe', text: 'Talvez' },
      { id: 'no', text: 'Não' },
    ]);
    expect(extractBaileysClickableButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim', index: 5 },
      { id: 'maybe', text: 'Talvez', index: undefined },
      { id: 'no', text: 'Não', index: 7 },
    ]);
  });

  it('offers the quick replies of a template whose only numbered button is a CTA', () => {
    // The CTA is never offered, so its index was the only thing making the prompt look numbered.
    // Requiring an index of every entry emptied the whole prompt, which is how a visible Sim/Não
    // pair disappeared from buttons[] and was then refused by the click route.
    const prompt = {
      templateMessage: {
        hydratedTemplate: {
          hydratedButtons: [
            { index: 1, urlButton: { displayText: 'Open', url: 'https://example.com' } },
            { quickReplyButton: { id: 'yes', displayText: 'Sim' } },
            { quickReplyButton: { id: 'no', displayText: 'Não' } },
          ],
        },
      },
    };
    expect(extractBaileysButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
    expect(extractBaileysClickableButtons(prompt, 'templateMessage')).toEqual([
      { id: 'yes', text: 'Sim', index: undefined },
      { id: 'no', text: 'Não', index: undefined },
    ]);
  });

  it('numbers by array position when the template carries no indices at all', () => {
    // Asserted through the clickable list, which keeps the index; extractBaileysButtons projects it
    // away, so it cannot tell a correct position from any other number.
    expect(
      extractBaileysClickableButtons(
        {
          templateMessage: {
            hydratedTemplate: {
              hydratedButtons: [
                { quickReplyButton: { id: 'yes', displayText: 'Sim' } },
                { quickReplyButton: { id: 'no', displayText: 'Não' } },
              ],
            },
          },
        },
        'templateMessage',
      ),
    ).toEqual([
      { id: 'yes', text: 'Sim', index: 0 },
      { id: 'no', text: 'Não', index: 1 },
    ]);
  });

  it('extracts the native-flow quick replies of a template that holds an interactive message', () => {
    const prompt = {
      templateMessage: {
        interactiveMessageTemplate: {
          nativeFlowMessage: {
            buttons: [
              { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Open', url: 'https://a.example' }) },
              { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }) },
            ],
          },
        },
      },
    };
    expect(extractBaileysButtons(prompt, 'templateMessage')).toEqual([{ id: 'yes', text: 'Sim' }]);
    expect(resolveBaileysButtonClick(prompt, 'templateMessage', 'yes')).toEqual({
      ok: true,
      payload: {
        id: 'yes',
        text: 'Sim',
        index: 1,
        content: { buttonReply: { displayText: 'Sim', id: 'yes', index: 1 }, type: 'template' },
      },
    });
    // Buttons of its own come first, and other kinds never look there.
    const both = {
      templateMessage: {
        ...prompt.templateMessage,
        hydratedTemplate: { hydratedButtons: [{ quickReplyButton: { id: 'own', displayText: 'Own' } }] },
      },
    };
    expect(extractBaileysButtons(both, 'templateMessage')).toEqual([{ id: 'own', text: 'Own' }]);
    expect(extractBaileysButtons(prompt, 'interactiveMessage')).toBeUndefined();
  });

  it('extracts interactiveMessage native-flow quick replies', () => {
    expect(
      extractBaileysButtons(
        {
          interactiveMessage: {
            nativeFlowMessage: {
              buttons: [
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }) },
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'no', display_text: 'Não' }) },
              ],
            },
          },
        },
        'interactiveMessage',
      ),
    ).toEqual([
      { id: 'yes', text: 'Sim' },
      { id: 'no', text: 'Não' },
    ]);
  });

  it('extracts listMessage rows as buttons', () => {
    expect(
      extractBaileysButtons(
        {
          listMessage: {
            sections: [
              {
                rows: [
                  { rowId: 'ship_express', title: 'Express' },
                  { rowId: 'ship_std', title: 'Standard' },
                ],
              },
            ],
          },
        },
        'listMessage',
      ),
    ).toEqual([
      { id: 'ship_express', text: 'Express' },
      { id: 'ship_std', text: 'Standard' },
    ]);
  });

  it('extracts templateMessage quick-replies and drops url/call CTAs', () => {
    expect(
      extractBaileysButtons(
        {
          templateMessage: {
            hydratedTemplate: {
              hydratedButtons: [
                { index: 1, urlButton: { url: 'https://pay.example', displayText: 'Pay now' } },
                { index: 2, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
                { index: 3, callButton: { phoneNumber: '+15551212', displayText: 'Call us' } },
              ],
            },
          },
        },
        'templateMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('drops native-flow CTA names so published buttons agree with the click allowlist', () => {
    expect(
      extractBaileysButtons(
        {
          interactiveMessage: {
            nativeFlowMessage: {
              buttons: [
                { name: 'cta_url', buttonParamsJson: JSON.stringify({ id: 'docs', display_text: 'Docs' }) },
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }) },
              ],
            },
          },
        },
        'interactiveMessage',
      ),
    ).toEqual([{ id: 'yes', text: 'Sim' }]);
  });

  it('caps the number of choices and the length of each label', () => {
    const rows = Array.from({ length: BUTTONS_MAX_ENTRIES + 5 }, (_, i) => ({
      rowId: `row_${i}`,
      title: 'x'.repeat(BUTTON_TEXT_MAX_LENGTH + 10),
    }));
    const buttons = extractBaileysButtons({ listMessage: { sections: [{ rows }] } }, 'listMessage');
    expect(buttons).toHaveLength(BUTTONS_MAX_ENTRIES);
    expect(buttons![0].text).toHaveLength(BUTTON_TEXT_MAX_LENGTH);
    expect(buttons![0].id).toBe('row_0');
  });

  // A row id goes back to the business bot verbatim on a click, so an over-long one is dropped
  // rather than rewritten into an id the bot would not recognise; only the label is trimmed.
  it('drops a choice whose id is over the cap instead of truncating it', () => {
    const rows = [
      { rowId: 'r'.repeat(BUTTON_TEXT_MAX_LENGTH + 1), title: 'too long to send back' },
      { rowId: 'ok', title: 'fine' },
    ];
    const buttons = extractBaileysButtons({ listMessage: { sections: [{ rows }] } }, 'listMessage');
    expect(buttons).toEqual([{ id: 'ok', text: 'fine' }]);
  });

  it('yields nothing for a non-prompt content type', () => {
    expect(extractBaileysButtons({}, 'conversation')).toBeUndefined();
    expect(extractBaileysButtons({ buttonsMessage: { buttons: [] } }, 'buttonsMessage')).toBeUndefined();
  });
});

describe('resolveBaileysButtonClick (API click against a stored prompt)', () => {
  it('builds a plain buttonReply for a classic buttonsMessage prompt', () => {
    const result = resolveBaileysButtonClick(
      {
        buttonsMessage: {
          buttons: [
            { buttonId: 'yes', buttonText: { displayText: 'Sim' } },
            { buttonId: 'no', buttonText: { displayText: 'Não' } },
          ],
        },
      },
      'buttonsMessage',
      'yes',
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        id: 'yes',
        text: 'Sim',
        index: 0,
        content: {
          buttonReply: { displayText: 'Sim', id: 'yes', index: 0 },
          type: 'plain',
        },
      },
    });
  });

  it('answers a choice a numbered template left unnumbered with no selectedIndex', () => {
    // `selectedIndex` has explicit presence on the wire and Baileys drops an undefined field before
    // encoding, so the bot receives the id and the label and no number at all, which is honest.
    // Fabricating a position here could name a different button in the template's own numbering.
    const result = resolveBaileysButtonClick(
      {
        templateMessage: {
          hydratedTemplate: {
            hydratedButtons: [
              { index: 5, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
              { quickReplyButton: { id: 'maybe', displayText: 'Talvez' } },
            ],
          },
        },
      },
      'templateMessage',
      'maybe',
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        id: 'maybe',
        text: 'Talvez',
        index: undefined,
        content: {
          buttonReply: { displayText: 'Talvez', id: 'maybe', index: undefined },
          type: 'template',
        },
      },
    });
  });

  it('rejects an unknown buttonId and a non-prompt content type', () => {
    expect(
      resolveBaileysButtonClick(
        { buttonsMessage: { buttons: [{ buttonId: 'yes', buttonText: { displayText: 'Sim' } }] } },
        'buttonsMessage',
        'nope',
      ),
    ).toEqual({ ok: false, error: 'unknown_button' });
    expect(resolveBaileysButtonClick({}, 'conversation', 'yes')).toEqual({ ok: false, error: 'not_a_prompt' });
  });

  it('skips cta_url interactive buttons so only quick_reply is clickable', () => {
    const result = resolveBaileysButtonClick(
      {
        interactiveMessage: {
          nativeFlowMessage: {
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({ id: 'docs', display_text: 'Docs', url: 'https://x' }),
              },
              {
                name: 'quick_reply',
                buttonParamsJson: JSON.stringify({ id: 'yes', display_text: 'Sim' }),
              },
            ],
          },
        },
      },
      'interactiveMessage',
      'yes',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.content).toEqual({
        buttonReply: { displayText: 'Sim', id: 'yes', index: 1 },
        type: 'template',
      });
    }
    expect(
      resolveBaileysButtonClick(
        {
          interactiveMessage: {
            nativeFlowMessage: {
              buttons: [
                {
                  name: 'cta_url',
                  buttonParamsJson: JSON.stringify({ id: 'docs', display_text: 'Docs', url: 'https://x' }),
                },
              ],
            },
          },
        },
        'interactiveMessage',
        'docs',
      ),
    ).toEqual({ ok: false, error: 'not_a_prompt' });
  });

  it('uses the hydrated template button index, not the filtered-list offset', () => {
    const result = resolveBaileysButtonClick(
      {
        templateMessage: {
          hydratedTemplate: {
            hydratedButtons: [
              { index: 1, urlButton: { url: 'https://pay.example', displayText: 'Pay now' } },
              { index: 2, quickReplyButton: { id: 'yes', displayText: 'Sim' } },
            ],
          },
        },
      },
      'templateMessage',
      'yes',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.index).toBe(2);
      expect(result.payload.content).toEqual({
        buttonReply: { displayText: 'Sim', id: 'yes', index: 2 },
        type: 'template',
      });
    }
  });

  it('builds a listReply for a listMessage prompt', () => {
    const result = resolveBaileysButtonClick(
      {
        listMessage: {
          sections: [
            {
              rows: [
                { rowId: 'ship_express', title: 'Express' },
                { rowId: 'ship_std', title: 'Standard' },
              ],
            },
          ],
        },
      },
      'listMessage',
      'ship_std',
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        id: 'ship_std',
        text: 'Standard',
        index: 1,
        content: {
          listReply: {
            title: 'Standard',
            listType: 1,
            singleSelectReply: { selectedRowId: 'ship_std' },
          },
        },
      },
    });
  });

  it('disambiguates duplicate list row ids by the caller-supplied text', () => {
    const prompt = {
      listMessage: {
        sections: [{ rows: [{ rowId: 'same', title: 'Morning' }] }, { rows: [{ rowId: 'same', title: 'Evening' }] }],
      },
    };
    const evening = resolveBaileysButtonClick(prompt, 'listMessage', 'same', 'Evening');
    expect(evening.ok).toBe(true);
    if (evening.ok) {
      expect(evening.payload.text).toBe('Evening');
      expect(evening.payload.index).toBe(1);
    }
  });
});

describe('toBaileysButtonClickContent', () => {
  it('uses the plain buttonReply helper for buttonsMessage', () => {
    expect(toBaileysButtonClickContent('buttonsMessage', 'yes', 'Sim', 0)).toEqual({
      buttonReply: { displayText: 'Sim', id: 'yes', index: 0 },
      type: 'plain',
    });
  });
});

describe('extractBaileysCommerce (order / product ids)', () => {
  // Field-for-field shape of an inbound order as WhatsApp sends it; ids and token are placeholders.
  const orderContent = {
    orderMessage: {
      orderId: '1000000000000001',
      token: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    },
  };

  it('extracts the order id and its single-order token', () => {
    expect(extractBaileysCommerce(orderContent, 'orderMessage').order).toEqual({
      orderId: '1000000000000001',
      token: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    });
  });

  it('keeps the order id when no token came with it', () => {
    const { order } = extractBaileysCommerce({ orderMessage: { orderId: '1' } }, 'orderMessage');
    expect(order).toEqual({ orderId: '1', token: undefined });
  });

  it('extracts the product id and its descriptive fields from a shared product card', () => {
    const { product } = extractBaileysCommerce(
      {
        productMessage: {
          businessOwnerJid: '100000000000@s.whatsapp.net',
          product: { productId: '2000000000000002', title: 'Sample', description: 'A sample' },
        },
      },
      'productMessage',
    );
    expect(product).toEqual({
      productId: '2000000000000002',
      title: 'Sample',
      description: 'A sample',
      businessOwnerJid: '100000000000@s.whatsapp.net',
    });
  });

  it('yields nothing when the id that makes it actionable is missing', () => {
    expect(extractBaileysCommerce({ orderMessage: { token: 'x' } }, 'orderMessage')).toEqual({});
    expect(extractBaileysCommerce({ productMessage: { product: { title: 'A' } } }, 'productMessage')).toEqual({});
  });

  it('yields nothing for a non-commerce content type', () => {
    expect(extractBaileysCommerce(orderContent, 'conversation')).toEqual({});
    expect(extractBaileysCommerce({}, undefined)).toEqual({});
  });
});

describe('isBaileysCatalogShare (the productMessage arm with no product)', () => {
  // There is no `catalogMessage` content type: sharing a whole catalog sends a `productMessage`
  // carrying `catalog` instead of `product`, which would otherwise surface as a `product` message
  // with no product object and an empty body.
  it('detects the catalog arm and maps it to unknown rather than product', () => {
    const content = { productMessage: { catalog: { title: 'Storefront' } } };
    expect(isBaileysCatalogShare(content)).toBe(true);
    expect(mapBaileysMessageType('productMessage', false, true)).toBe('unknown');
    expect(extractBaileysCommerce(content, 'productMessage')).toEqual({});
  });

  it('flattens the catalog title into the body so the message is not empty', () => {
    expect(extractBaileysBody({ productMessage: { catalog: { title: 'Storefront' } } })).toBe('Storefront');
  });

  it('is false for a real product card, and for a productMessage carrying both arms', () => {
    expect(isBaileysCatalogShare({ productMessage: { product: { productId: '2' } } })).toBe(false);
    expect(isBaileysCatalogShare({ productMessage: { product: { productId: '2' }, catalog: { title: 'S' } } })).toBe(
      false,
    );
  });
});

describe('native poll choice metadata', () => {
  type PollNode = { name?: string; options?: Array<{ optionName?: string }>; selectableOptionsCount?: number };
  // Every content key a poll travels under. pollCreationMessageV4 wraps a whole message, with the poll inside it.
  const shapes: Array<[string, (poll: PollNode) => Record<string, unknown>]> = [
    ['pollCreationMessage', poll => ({ pollCreationMessage: poll })],
    ['pollCreationMessageV2', poll => ({ pollCreationMessageV2: poll })],
    ['pollCreationMessageV3', poll => ({ pollCreationMessageV3: poll })],
    ['pollCreationMessageV5', poll => ({ pollCreationMessageV5: poll })],
    ['pollCreationMessageV6', poll => ({ pollCreationMessageV6: poll })],
    ...(
      ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3', 'pollCreationMessageV5'] as const
    ).map((inner): [string, (poll: PollNode) => Record<string, unknown>] => [
      `pollCreationMessageV4 around ${inner}`,
      poll => ({ pollCreationMessageV4: { message: { [inner]: poll } } }),
    ]),
  ];

  it.each(shapes)('reads %s without changing option texts', (_label, wrap) => {
    expect(
      extractBaileysPoll(
        wrap({
          name: 'Where?',
          options: [{ optionName: ' Park ' }, { optionName: 'Beach' }],
          selectableOptionsCount: 1,
        }),
      ),
    ).toEqual({ name: 'Where?', options: [' Park ', 'Beach'], allowMultipleAnswers: false });
  });

  it('reads a V5 quiz as its question and options, with the correct answer kept out of the options', () => {
    expect(
      extractBaileysPoll({
        pollCreationMessageV5: {
          name: 'Capital of France?',
          options: [{ optionName: 'Paris' }, { optionName: 'Lyon' }],
          selectableOptionsCount: 1,
          pollType: 1,
          correctAnswer: { optionName: 'Paris' },
        },
      }),
    ).toEqual({ name: 'Capital of France?', options: ['Paris', 'Lyon'], allowMultipleAnswers: false });
  });

  it('opens a V4 wrapper one level only', () => {
    const poll = { name: 'Deep', options: [{ optionName: 'a' }, { optionName: 'b' }] };
    expect(
      extractBaileysPoll({
        pollCreationMessageV4: { message: { pollCreationMessageV4: { message: { pollCreationMessage: poll } } } },
      }),
    ).toBeUndefined();
    expect(extractBaileysPoll({ pollCreationMessageV4: {} })).toBeUndefined();
  });
  it('reports multiple choices and omits unavailable poll data', () => {
    expect(
      extractBaileysPoll({
        pollCreationMessageV3: {
          name: 'Q',
          options: [{ optionName: 'a' }, { optionName: 'b' }],
          selectableOptionsCount: 0,
        },
      })?.allowMultipleAnswers,
    ).toBe(true);
    expect(extractBaileysPoll({})).toBeUndefined();
    expect(extractBaileysPoll({ pollCreationMessage: {} })).toBeUndefined();
  });

  describe.each(shapes)('bounds on %s', (_label, wrap) => {
    const content = (name: string, optionNames: string[]) =>
      wrap({ name, options: optionNames.map(optionName => ({ optionName })), selectableOptionsCount: 1 });

    it('keeps a poll WhatsApp itself could send exactly as it is', () => {
      const question = 'q'.repeat(255);
      const options = Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(100, 'o'));
      expect(extractBaileysPoll(content(question, options))).toEqual({
        name: question,
        options,
        allowMultipleAnswers: false,
      });
      expect(extractBaileysBody(content(question, options))).toBe(question);
    });

    // The numbers are written out here, not read from the constants, so moving either by one shows up.
    it('keeps a poll of 32 options with 1024 characters in each text whole', () => {
      const text = (i: number) => `${i}`.padEnd(1024, 'x');
      const options = Array.from({ length: 32 }, (_, i) => text(i));
      expect(extractBaileysPoll(content(text(99), options))).toEqual({
        name: text(99),
        options,
        allowMultipleAnswers: false,
      });
      expect(extractBaileysBody(content(text(99), options))).toBe(text(99));
    });

    it('cuts a poll at its 33rd option and at the 1025th character of a text', () => {
      const text = (i: number) => `${i}`.padEnd(1025, 'x');
      const options = Array.from({ length: 33 }, (_, i) => text(i));
      const poll = extractBaileysPoll(content(text(99), options))!;
      expect(poll.options).toEqual(options.slice(0, 32).map(option => option.slice(0, 1024)));
      expect(poll.name).toBe(text(99).slice(0, 1024));
      expect(extractBaileysBody(content(text(99), options))).toBe(text(99).slice(0, 1024));
    });

    it('truncates an oversized poll, in the poll and in the body, and keeps it a poll', () => {
      const long = 'x'.repeat(POLL_TEXT_MAX_LENGTH * 3);
      const optionNames = Array.from({ length: POLL_MAX_OPTIONS * 50 }, (_, i) => `${i}${long}`);
      const poll = extractBaileysPoll(content(long, optionNames))!;
      expect(poll.options).toHaveLength(POLL_MAX_OPTIONS);
      expect(poll.options.every(option => option.length === POLL_TEXT_MAX_LENGTH)).toBe(true);
      expect(poll.options[1].startsWith('1xxx')).toBe(true);
      expect(poll.name).toHaveLength(POLL_TEXT_MAX_LENGTH);
      expect(extractBaileysBody(content(long, optionNames))).toHaveLength(POLL_TEXT_MAX_LENGTH);
    });
  });
});

describe('storedKeyInChatPersisted', () => {
  it('accepts an exact identity without requiring a directory', async () => {
    expect(await storedKeyInChatPersisted({ remoteJid: '111@lid' }, '111@lid')).toBe(true);
    expect(await storedKeyInChatPersisted({ remoteJid: '628111@s.whatsapp.net' }, '628111@c.us')).toBe(true);
  });

  it('refuses cross-form identity when no directory is available', async () => {
    expect(await storedKeyInChatPersisted({ remoteJid: '111@lid' }, '628111@c.us')).toBe(false);
    expect(await storedKeyInChatPersisted({ remoteJid: '628111@s.whatsapp.net' }, '111@lid')).toBe(false);
  });

  it.each([null, '628222', '628111'])('uses only the reported pairing %s in either direction', async phone => {
    const resolve = () => Promise.resolve(phone);
    expect(await storedKeyInChatPersisted({ remoteJid: '111@lid' }, '628111@c.us', resolve)).toBe(phone === '628111');
    expect(await storedKeyInChatPersisted({ remoteJid: '628111@s.whatsapp.net' }, '111@lid', resolve)).toBe(
      phone === '628111',
    );
  });

  it('keeps distinct raw LIDs separate even if a directory maps both to one phone', async () => {
    expect(await storedKeyInChatPersisted({ remoteJid: '111@lid' }, '222@lid', () => Promise.resolve('628111'))).toBe(
      false,
    );
  });
});

/**
 * Baileys 7.1.1 `getContentType` (lib/Utils/messages.js), copied because the library is ESM-only and stubbed here:
 * the first key that is `conversation` or contains `Message`, except senderKeyDistributionMessage, by name.
 */
const libraryContentType: ContentTypeLib['getContentType'] = content =>
  Object.keys(content ?? {}).find(
    key => (key === 'conversation' || key.includes('Message')) && key !== 'senderKeyDistributionMessage',
  ) as keyof proto.IMessage | undefined;

describe('what is no message of its own', () => {
  const FAST_RATCHET = 'fastRatchetKeySenderKeyDistributionMessage';

  describe('isNoiseOnly', () => {
    it.each<[string, Record<string, unknown>]>([
      ['a sender-key distribution', { senderKeyDistributionMessage: {} }],
      ['a fast-ratchet sender-key distribution', { [FAST_RATCHET]: {} }],
      ['a distribution with its context info', { [FAST_RATCHET]: {}, messageContextInfo: {} }],
      ['a history-sync notice', { messageHistoryNotice: {} }],
      ['a history bundle', { messageHistoryBundle: {} }],
    ])('holds for %s', (_what, content) => {
      expect(isNoiseOnly(content)).toBe(true);
    });

    it.each<[string, Record<string, unknown> | null | undefined]>([
      ['nothing', undefined],
      ['null', null],
      ['an empty message', {}],
      ['a message context info alone, which real content and a newer type carry', { messageContextInfo: {} }],
      ['a text', { conversation: 'hi' }],
      ['a text bundled with a distribution', { conversation: 'hi', [FAST_RATCHET]: {} }],
      ['a distribution bundled with a text', { [FAST_RATCHET]: {}, conversation: 'hi' }],
    ])('does not hold for %s', (_what, content) => {
      expect(isNoiseOnly(content)).toBe(false);
    });

    it.each<[string, Record<string, unknown> | undefined]>([
      ['a message context info alone', { messageContextInfo: {} }],
      ['an empty message', {}],
      ['nothing', undefined],
    ])('holds for %s once part of its stanza failed to decrypt', (_what, content) => {
      expect(isNoiseOnly(content, true)).toBe(true);
    });

    it('still keeps real content that survived a failed decryption', () => {
      expect(isNoiseOnly({ conversation: 'hi', messageContextInfo: {} }, true)).toBe(false);
    });
  });

  describe('contentTypeOf', () => {
    it.each<[string, Record<string, unknown> | undefined, string | undefined]>([
      ['a text', { conversation: 'hi' }, 'conversation'],
      ['an image with its context info', { messageContextInfo: {}, imageMessage: {} }, 'imageMessage'],
      [
        'a text after a sender-key distribution, which the library skips by name',
        { senderKeyDistributionMessage: {}, conversation: 'hi' },
        'conversation',
      ],
      ['a text after a fast-ratchet distribution', { [FAST_RATCHET]: {}, conversation: 'hi' }, 'conversation'],
      ['a text before a fast-ratchet distribution', { conversation: 'hi', [FAST_RATCHET]: {} }, 'conversation'],
      ['a pin after a fast-ratchet distribution', { [FAST_RATCHET]: {}, pinInChatMessage: {} }, 'pinInChatMessage'],
      ['a fast-ratchet distribution alone', { [FAST_RATCHET]: {} }, undefined],
      ['a distribution with a message with no type, which nothing names', { [FAST_RATCHET]: {}, call: {} }, undefined],
      ['no content', undefined, undefined],
    ])('names %s', (_what, content, expected) => {
      expect(contentTypeOf(content, libraryContentType)).toBe(expected);
    });

    it('asks the library once unless it answered with a noise key', () => {
      const ask = jest.fn(libraryContentType);
      expect(contentTypeOf({ conversation: 'hi' }, ask)).toBe('conversation');
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockClear();
      expect(contentTypeOf({ [FAST_RATCHET]: {}, conversation: 'hi' }, ask)).toBe('conversation');
      expect(ask).toHaveBeenCalledTimes(2);
    });
  });

  describe('withoutFastRatchetDistribution', () => {
    const SECRET = { messageSecret: 'c2VjcmV0' };
    const stored = (message: Record<string, unknown> | null) =>
      ({ key: { id: 'X1', remoteJid: '628111@s.whatsapp.net' }, messageTimestamp: 1700000040, message }) as {
        key: { id: string; remoteJid: string };
        messageTimestamp: number;
        message: proto.IMessage | null;
      };

    it.each<[string, Record<string, unknown>]>([
      ['before', { [FAST_RATCHET]: {}, imageMessage: { url: 'u' }, messageContextInfo: SECRET }],
      ['after', { imageMessage: { url: 'u' }, [FAST_RATCHET]: {}, messageContextInfo: SECRET }],
    ])('takes out a distribution that merged %s the content, and keeps the rest in its order', (_where, message) => {
      const msg = stored(message);
      const out = withoutFastRatchetDistribution(msg);
      expect(Object.keys(out.message ?? {})).toEqual(['imageMessage', 'messageContextInfo']);
      expect(out.message?.messageContextInfo).toBe(message.messageContextInfo);
      expect(out.key).toBe(msg.key);
      expect(out.messageTimestamp).toBe(1700000040);
      // Baileys types the message it hands on by its content, as the adapter does.
      expect(libraryContentType(out.message ?? undefined)).toBe('imageMessage');
    });

    it('is a copy: the message it is given keeps the distribution', () => {
      const msg = stored({ [FAST_RATCHET]: { groupId: 'g' }, conversation: 'hi' });
      const out = withoutFastRatchetDistribution(msg);
      expect(out).not.toBe(msg);
      expect(out.message).not.toBe(msg.message);
      expect(Object.keys(msg.message ?? {})).toEqual([FAST_RATCHET, 'conversation']);
    });

    it('takes out nothing but the fast-ratchet distribution', () => {
      const out = withoutFastRatchetDistribution(
        stored({
          senderKeyDistributionMessage: {},
          [FAST_RATCHET]: {},
          messageHistoryNotice: {},
          conversation: 'hi',
          messageContextInfo: SECRET,
        }),
      );
      expect(Object.keys(out.message ?? {})).toEqual([
        'senderKeyDistributionMessage',
        'messageHistoryNotice',
        'conversation',
        'messageContextInfo',
      ]);
    });

    it.each<[string, ReturnType<typeof stored> | null | undefined]>([
      ['a message with no distribution', stored({ conversation: 'hi', messageContextInfo: SECRET })],
      ['a message whose distribution is only inherited', stored(Object.create({ [FAST_RATCHET]: null }) as never)],
      ['a message with no content', stored(null)],
      ['no message', null],
      ['nothing', undefined],
    ])('returns what it is given for %s', (_what, msg) => {
      expect(withoutFastRatchetDistribution(msg)).toBe(msg);
    });
  });

  describe('isNonContent', () => {
    it.each<[string, Record<string, unknown>]>([
      ['a pin', { pinInChatMessage: {} }],
      ['a keep-in-chat toggle', { keepInChatMessage: {} }],
      ['an album header', { albumMessage: {} }],
      ['an encrypted comment', { encCommentMessage: {} }],
      ['a fast-ratchet distribution alone', { [FAST_RATCHET]: {} }],
      ['a pin that merged after a fast-ratchet distribution', { [FAST_RATCHET]: {}, pinInChatMessage: {} }],
      ['a note about a status someone shared on', { statusNotificationMessage: {} }],
      ['an option added to a poll', { pollAddOptionMessage: {} }],
      ['the ring of a group call', { call: {} }],
      ["a share of a group's root key", { groupRootKeyShare: {} }],
      ["a chat's root secret", { rootSecretDistributeMessage: {}, messageContextInfo: {} }],
      ["a notice of a chat's sharing setting", { limitSharingMessage: {} }],
      ["a notice of a chat's advanced privacy", { acp2SettingMessage: {} }],
      ["a request for a bot's greeting", { protocolMessage: { type: 18 } }],
      [
        "the answer to a business's request to call",
        { interactiveResponseMessage: { nativeFlowResponseMessage: { name: 'call_permission_request' } } },
      ],
    ])('holds for %s', (_what, content) => {
      expect(isNonContent(content, libraryContentType)).toBe(true);
    });

    it.each<[string, Record<string, unknown>]>([
      ['a text', { conversation: 'hi' }],
      ['a text that merged after a fast-ratchet distribution', { [FAST_RATCHET]: {}, conversation: 'hi' }],
      ['a message with no type that is not noise', { [FAST_RATCHET]: {}, chat: {} }],
      ['a message context info alone, which reaches consumers as unknown', { messageContextInfo: {} }],
      ['a delete, which the live path applies', { protocolMessage: { type: 0 } }],
      [
        'the answer to a form',
        { interactiveResponseMessage: { nativeFlowResponseMessage: { name: 'galaxy_message' } } },
      ],
    ])('does not hold for %s', (_what, content) => {
      expect(isNonContent(content, libraryContentType)).toBe(false);
    });
  });

  describe('withoutNonContentMessage', () => {
    const lib = { getContentType: libraryContentType, normalizeMessageContent: (content: unknown) => content } as never;
    const CHAT_ID = '628111@s.whatsapp.net';
    /** The update Baileys raises for one message: its count (a received one), its time and the message. */
    const raised = (
      content: Record<string, unknown>,
      over: { unreadCount?: number | null; fromMe?: boolean; stub?: number } = {},
    ): Partial<Chat> => ({
      id: CHAT_ID,
      ...(over.fromMe === true ? {} : { unreadCount: over.unreadCount ?? 1 }),
      conversationTimestamp: 1700000040,
      messages: [
        {
          message: {
            key: { remoteJid: CHAT_ID, fromMe: over.fromMe === true, id: 'X1' },
            message: content,
            ...(over.stub ? { messageStubType: over.stub } : {}),
          },
        },
      ],
    });
    const PIN = { pinInChatMessage: {} };

    it.each<[string, Record<string, unknown>]>([
      ['an encrypted edit', { secretEncryptedMessage: {} }],
      ['an encrypted reaction', { encReactionMessage: {} }],
      ['a pin', PIN],
      ['a keep-in-chat toggle', { keepInChatMessage: {} }],
      ['an album header', { albumMessage: {} }],
      ['an event RSVP', { encEventResponseMessage: {} }],
      ['an encrypted comment', { encCommentMessage: {} }],
      ['a fast-ratchet distribution alone', { [FAST_RATCHET]: {} }],
      ['a pin that merged after a fast-ratchet distribution', { [FAST_RATCHET]: {}, pinInChatMessage: {} }],
    ])('leaves nothing of the update of %s received from a contact but its id', (_what, content) => {
      expect(withoutNonContentMessage(raised(content), lib)).toBeUndefined();
    });

    // The event buffer adds the message's one to the mark, or to the zero of its undo, and keeps the stamp of the action.
    it.each([
      ['a mark set by hand', -1],
      ['the undo of one', 0],
    ])('leaves %s that came in the same flush', (_what, value) => {
      const stamp = Symbol.for('openwa.sync-action.unreadCount');
      const update = { ...raised(PIN), [stamp]: { at: 1700000030000, value } };
      expect(withoutNonContentMessage(update, lib)).toEqual({
        id: CHAT_ID,
        unreadCount: value,
        [stamp]: update[stamp],
      });
      const flush = Object.assign(raised(PIN, { unreadCount: 2 }), { [stamp]: update[stamp] });
      expect(withoutNonContentOnlyFlush(flush, lib, 2)).toMatchObject({ id: CHAT_ID, unreadCount: value });
      // The library takes the count out of the update when a read of the message brings it to zero.
      delete flush.unreadCount;
      expect(withoutNonContentOnlyFlush(flush, lib, 1)).toMatchObject({ id: CHAT_ID, unreadCount: value });
    });

    it("leaves nothing of the update of a message of the account's own but its id", () => {
      expect(withoutNonContentMessage(raised(PIN, { fromMe: true }), lib)).toBeUndefined();
    });

    it('takes out the count, the time and the message, and keeps what else the update carries', () => {
      const others = {
        ephemeralExpiration: 86_400,
        ephemeralSettingTimestamp: 1700000000,
        name: 'Rina',
        muteEndTime: 5,
        pinned: 3,
        archived: false,
        readOnly: false,
      };
      for (const update of [
        { ...raised(PIN), ...others },
        { ...raised(PIN, { fromMe: true }), ...others },
      ]) {
        const before = { ...update };
        expect(withoutNonContentMessage(update, lib)).toEqual({ id: CHAT_ID, ...others });
        expect(update).toEqual(before);
      }
    });

    it('treats a condition Baileys put on the update as nothing', () => {
      const update = Object.assign(raised(PIN), { conditional: () => true });
      expect(withoutNonContentMessage(update, lib)).toBeUndefined();
    });

    it.each<[string, Record<string, unknown>]>([
      ['a text', { conversation: 'hi' }],
      ['a text that merged after a fast-ratchet distribution', { [FAST_RATCHET]: {}, conversation: 'hi' }],
      ['a text that merged before a fast-ratchet distribution', { conversation: 'hi', [FAST_RATCHET]: {} }],
    ])('leaves the update of %s whole', (_what, content) => {
      for (const update of [raised(content), raised(content, { fromMe: true })]) {
        expect(withoutNonContentMessage(update, lib)).toBe(update);
      }
    });

    it.each<[string, Partial<Chat>]>([
      ['a count above one, which may hold a message of its own', raised(PIN, { unreadCount: 2 })],
      ['a mark set by hand in place of the count', raised(PIN, { unreadCount: -1 })],
      ['a stub type', raised(PIN, { stub: 2 })],
      [
        "a count beside the account's own message, which is not the message's",
        { ...raised(PIN, { fromMe: true }), unreadCount: 1 },
      ],
      [
        "a cancelled mark beside the account's own message",
        { ...raised(PIN, { fromMe: true }), unreadCount: undefined },
      ],
      ['no message', { ...raised(PIN), messages: [] }],
      ['a message with no content', { ...raised(PIN), messages: [{ message: { key: { id: 'X1' } } }] }],
      ['nothing but its id, which Baileys sent', { id: CHAT_ID }],
    ])('leaves the update whole for %s', (_what, update) => {
      expect(withoutNonContentMessage(update, lib)).toBe(update);
    });

    it('leaves an update alone before the library is loaded', () => {
      const update = raised(PIN);
      expect(withoutNonContentMessage(update, undefined)).toBe(update);
    });
  });

  // The library's event buffer adds the counts of one flush, lowers the sum for a message read elsewhere and emits the
  // chat updates before the messages, so an update that does not count exactly one message is settled with the messages
  // of its flush: the chat holds none of its own when every message the library counted for it is none of its own.
  describe('settling an update with its flush', () => {
    // The parts of the library that file a message under a chat, as process-message.ts has them.
    const filing = {
      getChatId: ({ remoteJid, participant, fromMe }: proto.IMessageKey) => {
        if (!remoteJid) throw new Error('Cannot derive chat id: message key is missing remoteJid');
        return remoteJid.endsWith('@broadcast') && remoteJid !== 'status@broadcast' && !fromMe
          ? (participant as string)
          : remoteJid;
      },
      jidNormalizedUser: (jid: string) => jid.replace(/:\d+@/, '@').replace('@c.us', '@s.whatsapp.net'),
    };
    const lib = {
      getContentType: libraryContentType,
      normalizeMessageContent: (content: unknown) => content,
      isRealMessage: () => true,
      ...filing,
    } as never;
    const CHAT_ID = '628111@s.whatsapp.net';
    const raised = (content: Record<string, unknown>, unreadCount: number, fromMe = false): Partial<Chat> => ({
      id: CHAT_ID,
      ...(fromMe ? {} : { unreadCount }),
      conversationTimestamp: 1700000040,
      messages: [{ message: { key: { remoteJid: CHAT_ID, fromMe, id: 'X1' }, message: content } }],
    });
    const PIN = { pinInChatMessage: {} };
    /** The update once the library's buffer lowered its count to zero, which it takes away. */
    const withoutCount = (update: Partial<Chat>): Partial<Chat> => {
      delete update.unreadCount;
      return update;
    };
    const wire = (content: Record<string, unknown> | null, over: Partial<proto.IWebMessageInfo> = {}) =>
      ({
        key: { remoteJid: CHAT_ID, fromMe: false, id: 'M1' },
        ...(content ? { message: content } : {}),
        ...over,
      }) as never;

    it.each<[string, Partial<Chat>]>([
      ['a count above one', raised(PIN, 2)],
      ['a count the library lowered to nothing', { ...raised(PIN, 2), unreadCount: undefined }],
      ['a count the library took away', withoutCount(raised(PIN, 2))],
      ['a mark set by hand', raised(PIN, -1)],
      ['a read', raised(PIN, 0)],
    ])('holds an update that ends in a message of no content and has %s', (_what, update) => {
      expect(mayHoldOnlyNonContent(update, lib)).toBe(true);
    });

    it.each<[string, Partial<Chat>]>([
      ['a count of one, which needs no flush', raised(PIN, 1)],
      ['a message of the account itself', raised(PIN, 0, true)],
      ['a last message with content', raised({ conversation: 'hi' }, 2)],
      ['no message at all', { id: CHAT_ID, unreadCount: 2 }],
    ])('does not hold an update with %s', (_what, update) => {
      expect(mayHoldOnlyNonContent(update, lib)).toBe(false);
    });

    it('holds a chunk that ends in a message of no content and counts more than one, and no other', () => {
      expect(mayCountSeveralNonContent(raised(PIN, 2), lib)).toBe(true);
      expect(mayCountSeveralNonContent(raised(PIN, 1), lib)).toBe(false);
      expect(mayCountSeveralNonContent(raised(PIN, -1), lib)).toBe(false);
      expect(mayCountSeveralNonContent(raised({ conversation: 'hi' }, 2), lib)).toBe(false);
    });

    it.each([1, 2, 3])('takes the message, the time and a count of 1 to 3 the messages explain: %i', count => {
      expect(withoutNonContentOnlyFlush(raised(PIN, count), lib, 3)).toBeUndefined();
    });

    it('takes the message and the time of an update whose count the library took away', () => {
      expect(withoutNonContentOnlyFlush(withoutCount(raised(PIN, 2)), lib, 3)).toBeUndefined();
    });

    it.each<[string, number | null | undefined]>([
      ['more than the messages add up to', 4],
      ['a mark set by hand', -1],
      ['the zero of a read', 0],
      ['a mark cancelled', null],
    ])('takes the message and the time but keeps a count that is %s', (_what, unreadCount) => {
      const kept = withoutNonContentOnlyFlush({ ...raised(PIN, 1), unreadCount }, lib, 3);
      expect(kept).toEqual({ id: CHAT_ID, unreadCount });
    });

    it('leaves the update of a message of the account itself, and one with no message, whole', () => {
      const own = raised(PIN, 0, true);
      expect(withoutNonContentOnlyFlush(own, lib, 2)).toBe(own);
      const bare = { id: CHAT_ID, unreadCount: 2 };
      expect(withoutNonContentOnlyFlush(bare, lib, 2)).toBe(bare);
      const text = raised({ conversation: 'hi' }, 2);
      expect(withoutNonContentOnlyFlush(text, lib, 2)).toBe(text);
    });

    it('names what the library counts a message of the flush as', () => {
      expect(countedMessageKind(wire(PIN), lib)).toBe('noContent');
      expect(countedMessageKind(wire({ conversation: 'hi' }), lib)).toBe('content');
      expect(
        countedMessageKind(wire(PIN, { key: { remoteJid: CHAT_ID, fromMe: true, id: 'M1' } }), lib),
      ).toBeUndefined();
      expect(countedMessageKind(wire(PIN, { messageStubType: 2 }), lib)).toBeUndefined();
      expect(countedMessageKind(wire(null), lib)).toBeUndefined();
      const notReal = { ...(lib as object), isRealMessage: () => false } as never;
      expect(countedMessageKind(wire({ conversation: 'hi' }), notReal)).toBeUndefined();
    });

    it('counts a comment the library decrypted as none of its own, so a flush of two leaves the chat without them', () => {
      // The library replaces the encrypted comment of a flush by its decrypted copy under the same key, and its unread
      // count took the encrypted one. The adapter drops the copy as it dropped the original, so neither is a message.
      const comment = wire(
        { conversation: 'nice' },
        { commentMetadata: { commentParentKey: { remoteJid: CHAT_ID, id: 'POST1' } } },
      );
      expect(countedMessageKind(comment, lib)).toBe('noContent');
      expect(countedMessageKind(wire({ conversation: 'nice' }), lib)).toBe('content');

      // Two comments in one flush: the update ends in the encrypted one, with the count of both.
      expect(withoutNonContentOnlyFlush(raised({ encCommentMessage: {} }, 2), lib, 2)).toBeUndefined();
    });

    it('files a message under the chat the library gives its update', () => {
      expect(countedChatId({ remoteJid: CHAT_ID, fromMe: false }, lib)).toBe(CHAT_ID);
      expect(countedChatId({ remoteJid: '628111@c.us', fromMe: false }, lib)).toBe(CHAT_ID);
      expect(countedChatId({ remoteJid: '120363@g.us', participant: '628222:12@s.whatsapp.net' }, lib)).toBe(
        '120363@g.us',
      );
      // The sender chat of a broadcast list, with the device suffix the library takes off.
      expect(
        countedChatId({ remoteJid: '12345@broadcast', participant: '628222:12@s.whatsapp.net', fromMe: false }, lib),
      ).toBe('628222@s.whatsapp.net');
      expect(
        countedChatId({ remoteJid: 'status@broadcast', participant: '628222@s.whatsapp.net', fromMe: false }, lib),
      ).toBe('status@broadcast');
    });

    it('files no message under a chat when the library cannot', () => {
      expect(countedChatId({ fromMe: false }, lib)).toBeUndefined();
      expect(countedChatId({ remoteJid: '12345@broadcast', fromMe: false }, lib)).toBeUndefined();
    });
  });

  describe('withoutMergedNonContentMessage', () => {
    const lib = { getContentType: libraryContentType, normalizeMessageContent: (content: unknown) => content } as never;
    const CHAT_ID = '628111@s.whatsapp.net';
    const PIN = { pinInChatMessage: {} };
    /** A history chunk's chat after the library merged a chat update into it: its last message, its time, the summed count. */
    const merged = (
      content: Record<string, unknown>,
      over: { time?: unknown; messageTime?: unknown; stub?: number; count?: number; fromMe?: boolean } = {},
    ): Partial<Chat> => ({
      id: CHAT_ID,
      name: 'Rina',
      unreadCount: over.count ?? 1,
      conversationTimestamp: 'time' in over ? (over.time as number) : 1700000040,
      messages: [
        {
          message: {
            key: { remoteJid: CHAT_ID, fromMe: over.fromMe === true, id: 'X1' },
            message: content,
            messageTimestamp: 'messageTime' in over ? (over.messageTime as number) : 1700000040,
            ...(over.stub ? { messageStubType: over.stub } : {}),
          },
        },
      ],
    });

    it('takes out the message and its time, and keeps the count and the rest of the chunk', () => {
      const chat = merged(PIN);
      const before = { ...chat };
      expect(withoutMergedNonContentMessage(chat, lib)).toEqual({ id: CHAT_ID, name: 'Rina', unreadCount: 1 });
      expect(chat).toEqual(before);
    });

    it.each<[string, unknown, unknown]>([
      ['a Long', { low: 1700000040, high: 0, unsigned: false, toString: () => '1700000040' }, 1700000040],
      ['a string', '1700000040', 1700000040],
    ])('finds the time of the message under %s', (_what, messageTime, time) => {
      expect(withoutMergedNonContentMessage(merged(PIN, { messageTime, time }), lib)).not.toHaveProperty(
        'conversationTimestamp',
      );
    });

    it('keeps a time that is not the message', () => {
      expect(withoutMergedNonContentMessage(merged(PIN, { time: 1700000010 }), lib)).toEqual({
        id: CHAT_ID,
        name: 'Rina',
        unreadCount: 1,
        conversationTimestamp: 1700000010,
      });
    });

    it.each<[string, Partial<Chat>]>([
      ['a message with a time of its own', merged({ conversation: 'hi' })],
      ['a stub type', merged(PIN, { stub: 2 })],
      ['a count above one, which may hold a text or a count of the chunk', merged(PIN, { count: 2 })],
      ['a count the chunk held, with a pin of the account after it', merged(PIN, { count: 3, fromMe: true })],
      // A contact's text, then the account's own pin, in one flush: the one count is the text's, not the pin's.
      ["the count of one a contact's text left beside a pin of the account", merged(PIN, { count: 1, fromMe: true })],
      ['no message', { ...merged(PIN), messages: [] }],
      ['no messages key', { id: CHAT_ID, conversationTimestamp: 1700000040, unreadCount: 3 }],
      ['a message with no content', { ...merged(PIN), messages: [{ message: { key: { id: 'X1' } } }] }],
    ])('leaves the chat whole for %s', (_what, chat) => {
      expect(withoutMergedNonContentMessage(chat, lib)).toBe(chat);
    });

    it.each<[string, Partial<Chat>]>([
      ['a count of zero', merged(PIN, { count: 0, fromMe: true })],
      ['no count', { ...merged(PIN, { fromMe: true }), unreadCount: undefined }],
      ['a mark in place of the count', merged(PIN, { count: -1, fromMe: true })],
    ])('recognises a pin of the account beside %s', (_what, chat) => {
      const { messages, conversationTimestamp, ...rest } = withoutMergedNonContentMessage(chat, lib);
      expect([messages, conversationTimestamp]).toEqual([undefined, undefined]);
      expect(rest).toEqual({
        id: CHAT_ID,
        name: 'Rina',
        ...('unreadCount' in chat ? { unreadCount: chat.unreadCount } : {}),
      });
    });

    describe('droppedMessageTime', () => {
      it('names the time that was taken out, for the chat the filter returned', () => {
        const chat = merged(PIN);
        expect(droppedMessageTime(withoutMergedNonContentMessage(chat, lib))).toBe(1700000040);
        expect(droppedMessageTime(withoutMergedNonContentMessage(merged(PIN, { count: 0, fromMe: true }), lib))).toBe(
          1700000040,
        );
      });

      it('names the time of a Long as a number', () => {
        const messageTime = { low: 1700000040, high: 0, unsigned: false, toString: () => '1700000040' };
        expect(droppedMessageTime(withoutMergedNonContentMessage(merged(PIN, { messageTime }), lib))).toBe(1700000040);
      });

      it('names nothing when the chat kept its time, or was left whole, or is not what the filter returned', () => {
        const kept = withoutMergedNonContentMessage(merged(PIN, { time: 1700000010 }), lib);
        const whole = merged({ conversation: 'hi' });
        expect(droppedMessageTime(kept)).toBeUndefined();
        expect(droppedMessageTime(withoutMergedNonContentMessage(whole, lib))).toBeUndefined();
        expect(droppedMessageTime(merged(PIN))).toBeUndefined();
        expect(droppedMessageTime({ ...withoutMergedNonContentMessage(merged(PIN), lib) })).toBeUndefined();
      });
    });

    it('takes out the time of a message that has none of its own, only when the chat has one', () => {
      const noTime = merged(PIN, { messageTime: null });
      expect(withoutMergedNonContentMessage(noTime, lib)).toHaveProperty('conversationTimestamp', 1700000040);
      expect(
        withoutMergedNonContentMessage({ ...merged(PIN), conversationTimestamp: undefined }, lib),
      ).not.toHaveProperty('messages');
    });

    it('leaves a chat alone before the library is loaded', () => {
      const chat = merged(PIN);
      expect(withoutMergedNonContentMessage(chat, undefined)).toBe(chat);
    });
  });

  describe('isLidSender fromMe guard', () => {
    it('sets isLidSender only when !fromMe on an @lid sender', () => {
      const base: BaileysIncomingFields = {
        id: 'MSG-LID-1',
        remoteJid: '123456@lid',
        fromMe: false,
        body: 'hi',
        contentType: 'conversation',
        timestamp: 1_700_000_000,
        selfJid: '628999@s.whatsapp.net',
      };
      expect(buildIncomingMessageFromBaileys({ ...base, fromMe: false }).isLidSender).toBe(true);
      expect(buildIncomingMessageFromBaileys({ ...base, fromMe: true }).isLidSender).toBeUndefined();
      expect(
        buildIncomingMessageFromBaileys({
          ...base,
          remoteJid: '120363000@g.us',
          participant: '999@lid',
          fromMe: true,
        }).isLidSender,
      ).toBeUndefined();
    });
  });
});

describe('the associations a Baileys message names', () => {
  // proto.MessageAssociation.AssociationType, by value: the library is mocked under jest (see the first test).
  // Since Baileys 7.1, the generated protobuf bindings live in `protococktail` (WAProto/index.d.ts re-exports it).
  const AssociationType = {
    UNKNOWN: 0,
    MEDIA_ALBUM: 1,
    HD_VIDEO_DUAL_UPLOAD: 5,
    HD_IMAGE_DUAL_UPLOAD: 10,
    MOTION_PHOTO: 12,
    HEVC_VIDEO_DUAL_UPLOAD: 19,
    AV1_VIDEO_DUAL_UPLOAD: 21,
    STREAMED_HD_VIDEO_DUAL_UPLOAD: 22,
    ORIGINAL_VIDEO_DUAL_UPLOAD: 23,
    ORIGINAL_IMAGE_DUAL_UPLOAD: 24,
    STREAMED_HEVC_VIDEO_DUAL_UPLOAD: 25,
  };
  const association = (associationType: number, id = 'PARENT') => ({
    messageContextInfo: { messageAssociation: { associationType, parentMessageKey: { id } } },
  });
  const albumPhoto = { imageMessage: {}, ...association(AssociationType.MEDIA_ALBUM) };
  // The shape an HD copy arrives in: wrapped, with its association to the standard-quality message beside the wrapper.
  const hdCopy = (type = AssociationType.HD_IMAGE_DUAL_UPLOAD, id = 'STANDARD') => ({
    associatedChildMessage: { message: { imageMessage: {} } },
    ...association(type, id),
  });
  /** The envelope a disappearing chat puts around any message. */
  const disappearing = (message: object) => ({ ephemeralMessage: { message } });
  const read = (message: object) => message as proto.IMessage;
  const neutral = (extra: Partial<BaileysIncomingFields>) =>
    buildIncomingMessageFromBaileys({
      id: 'P1',
      remoteJid: '628111@s.whatsapp.net',
      fromMe: false,
      body: '',
      contentType: 'imageMessage',
      timestamp: 1_700_000_000,
      ...extra,
    });

  it("uses the values the installed library's proto declares", () => {
    const types = readFileSync(join(__dirname, '../../../node_modules/protococktail/index.d.ts'), 'utf8').match(
      /enum AssociationType \{[^}]*\}/,
    )?.[0];

    for (const [name, value] of Object.entries(AssociationType)) {
      expect(types).toMatch(new RegExp(String.raw`\b${name} = ${value}\b`));
    }
  });

  it("maps a photo's MEDIA_ALBUM association to the album id, with no index, in or out of an envelope", () => {
    expect(extractBaileysAlbum(read(albumPhoto))).toEqual({ id: 'PARENT' });
    expect(extractBaileysAlbum(read(disappearing(albumPhoto)))).toEqual({ id: 'PARENT' });
  });

  it.each([
    ['an HD photo', AssociationType.HD_IMAGE_DUAL_UPLOAD],
    ['an HD video', AssociationType.HD_VIDEO_DUAL_UPLOAD],
    ['an HEVC video', AssociationType.HEVC_VIDEO_DUAL_UPLOAD],
    ['an AV1 video', AssociationType.AV1_VIDEO_DUAL_UPLOAD],
    ['a streamed HD video', AssociationType.STREAMED_HD_VIDEO_DUAL_UPLOAD],
    ['a video in its original quality', AssociationType.ORIGINAL_VIDEO_DUAL_UPLOAD],
    ['a photo in its original quality', AssociationType.ORIGINAL_IMAGE_DUAL_UPLOAD],
    ['a streamed HEVC video', AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD],
    ['an AVIF photo', 26],
  ])('names the message that %s copies, in or out of an envelope', (_label, type) => {
    expect(extractBaileysHdCopy(read(hdCopy(type)))).toBe('STANDARD');
    expect(extractBaileysHdCopy(read(disappearing(hdCopy(type))))).toBe('STANDARD');
  });

  it('gives an HD copy no album id, and an album photo no copy', () => {
    expect(extractBaileysAlbum(read(hdCopy()))).toBeUndefined();
    expect(extractBaileysAlbum(read(disappearing(hdCopy())))).toBeUndefined();
    expect(extractBaileysHdCopy(read(albumPhoto))).toBeUndefined();
  });

  it('ignores every other association, one that names no parent, and a message with none', () => {
    for (const message of [
      { imageMessage: {}, ...association(AssociationType.UNKNOWN) },
      { videoMessage: {}, ...association(AssociationType.MOTION_PHOTO) },
      { imageMessage: {}, ...association(AssociationType.MEDIA_ALBUM, '') },
      hdCopy(AssociationType.HD_IMAGE_DUAL_UPLOAD, ''),
      { conversation: 'hi' },
    ]) {
      expect(extractBaileysAlbum(read(message))).toBeUndefined();
      expect(extractBaileysHdCopy(read(message))).toBeUndefined();
    }
  });

  it('carries both onto the neutral message', () => {
    expect(neutral({ album: { id: 'PARENT' } }).album).toEqual({ id: 'PARENT' });
    expect(neutral({ hdCopyOf: 'STANDARD' }).hdCopyOf).toBe('STANDARD');
  });
});

describe('normalizeBaileysContent', () => {
  const fakeBaileysNormalize = (msg: proto.IMessage | null | undefined): proto.IMessage | undefined => {
    let cur = msg ?? undefined;
    for (let i = 0; i < 5 && cur?.ephemeralMessage?.message; i++) {
      cur = cur.ephemeralMessage.message;
    }
    return cur;
  };

  it('unwraps lottieStickerMessage directly and when nested with ephemeralMessage', () => {
    const inner = { stickerMessage: { mimetype: 'image/webp' } } as proto.IMessage;
    expect(normalizeBaileysContent({ lottieStickerMessage: { message: inner } }, fakeBaileysNormalize)).toEqual(inner);
    expect(
      normalizeBaileysContent(
        { ephemeralMessage: { message: { lottieStickerMessage: { message: inner } } } },
        fakeBaileysNormalize,
      ),
    ).toEqual(inner);
    expect(
      normalizeBaileysContent(
        { lottieStickerMessage: { message: { ephemeralMessage: { message: inner } } } },
        fakeBaileysNormalize,
      ),
    ).toEqual(inner);
  });

  it('returns undefined for nullish input and leaves empty wrappers or self-cycles bounded', () => {
    expect(normalizeBaileysContent(undefined, fakeBaileysNormalize)).toBeUndefined();
    expect(normalizeBaileysContent(null, fakeBaileysNormalize)).toBeUndefined();
    const empty = { lottieStickerMessage: {} } as proto.IMessage;
    expect(normalizeBaileysContent(empty, fakeBaileysNormalize)).toEqual(empty);

    const looped: proto.IMessage = {};
    looped.lottieStickerMessage = { message: looped };
    expect(normalizeBaileysContent(looped, fakeBaileysNormalize)).toBe(looped);
  });
});
