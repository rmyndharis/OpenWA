import {
  buildIncomingMessageBase,
  isMarkOfOwnAgent,
  mapContactFields,
  mapWwebjsMessageType,
  POLL_MAX_OPTIONS,
  POLL_TEXT_MAX_LENGTH,
  RawContactFields,
  RawMessageFields,
  wwebjsBody,
} from './message-mapper';

describe('buildIncomingMessageBase', () => {
  const base: RawMessageFields = {
    id: { _serialized: 'MSG1' },
    from: '123@c.us',
    to: 'me@c.us',
    body: 'hi',
    type: 'chat',
    timestamp: 1700000000,
    fromMe: false,
  };

  it('maps the core fields, neutralizes the type (chat -> text), and flags 1:1 chats as non-group', () => {
    const r = buildIncomingMessageBase(base);
    expect(r.id).toBe('MSG1');
    expect(r.chatId).toBe('123@c.us');
    expect(r.type).toBe('text'); // wwebjs 'chat' is neutralized to 'text'
    expect(r.isGroup).toBe(false);
    expect(r.isStatusBroadcast).toBe(false);
    expect(r.author).toBeUndefined();
    expect(r.contact).toBeUndefined();
    expect(r.isLidSender).toBeUndefined(); // a normal @c.us sender is not flagged
  });

  it('stamps kind from the chat JID', () => {
    expect(buildIncomingMessageBase({ ...base, from: '12036@g.us' }).kind).toBe('group');
  });

  it('reads a renamed `$1` id when the dependency has not normalized it (#747)', () => {
    // The live inbound path. Without this, every arriving message on a renamed build carries
    // `id: undefined` — no dedup key, no reply target, nothing to match an ack against.
    const r = buildIncomingMessageBase({ ...base, id: { $1: 'MSG_RENAMED' } });
    expect(r.id).toBe('MSG_RENAMED');
  });

  it('reports an unreadable id as the empty sentinel rather than undefined', () => {
    // `''` means "received, id unreadable" and is normalized to NULL at the persist chokepoint.
    // `undefined` would type-lie about `IncomingMessage.id: string`.
    const r = buildIncomingMessageBase({ ...base, id: {} });
    expect(r.id).toBe('');
  });

  it('flags a 1:1 sender identified by an @lid privacy id (#263)', () => {
    const r = buildIncomingMessageBase({ ...base, from: '111@lid' });
    expect(r.isLidSender).toBe(true);
  });

  it('flags an @lid group participant via author, not the group JID (#263)', () => {
    const r = buildIncomingMessageBase({ ...base, from: 'group-1@g.us', author: '222@lid' });
    expect(r.isLidSender).toBe(true);
  });

  it('does not flag a group whose participant is a normal number', () => {
    const r = buildIncomingMessageBase({ ...base, from: 'group-1@g.us', author: '456@c.us' });
    expect(r.isLidSender).toBeUndefined();
  });

  it('flags a status/story broadcast via isStatusBroadcast (engine pseudo-JID stays in the adapter)', () => {
    const r = buildIncomingMessageBase({ ...base, fromMe: true, from: 'me@c.us', to: 'status@broadcast' });
    expect(r.isStatusBroadcast).toBe(true);
  });

  it('includes author and pushName for a group message', () => {
    const r = buildIncomingMessageBase({
      ...base,
      from: 'group-1@g.us',
      author: '456@c.us',
      _data: { notifyName: 'Alice' },
    });
    expect(r.isGroup).toBe(true);
    expect(r.author).toBe('456@c.us');
    expect(r.contact).toEqual({ pushName: 'Alice' });
  });

  it('omits contact when no push name is present', () => {
    const r = buildIncomingMessageBase({ ...base, author: '789@c.us' });
    expect(r.author).toBe('789@c.us');
    expect(r.contact).toBeUndefined();
  });

  it.each([
    ['159442138038327:12@lid', '159442138038327@lid'],
    ['628111:12@c.us', '628111@c.us'],
    // The account's Meta-hosted device, as WhatsApp Web spells it.
    ['159442138038327:99@hosted.lid', '159442138038327@lid'],
    ['628111:99@hosted', '628111@c.us'],
  ])('reports the account when the author %s names one of its devices', (author, account) => {
    const r = buildIncomingMessageBase({ ...base, from: '628111@c.us', to: '999@lid', fromMe: true, author });
    expect(r.author).toBe(account);
    // The privacy-id flag follows the id that is reported.
    expect(r.isLidSender === true).toBe(account.endsWith('@lid'));
  });

  it.each([
    [false, { from: '777@lid', to: '159442138038327:12@lid' }, { from: '777@lid', to: '159442138038327@lid' }],
    [true, { from: '159442138038327:12@lid', to: '777@lid' }, { from: '159442138038327@lid', to: '777@lid' }],
    [true, { from: '628111:12@c.us', to: '777@c.us' }, { from: '628111@c.us', to: '777@c.us' }],
  ])('reports the account where a message (fromMe %s) names one of its devices as an end', (fromMe, ends, neutral) => {
    const r = buildIncomingMessageBase({ ...base, ...ends, fromMe });
    expect(r).toMatchObject({ ...neutral, chatId: fromMe ? neutral.to : neutral.from });
  });

  // Such a post comes from the channel, to the account: the end that can name a device is its `to`.
  it('reports the account as the sender of a channel post that went to one of its devices', () => {
    const id = { _serialized: 'POST', remote: '12036@newsletter' };
    const ends = { from: '12036@newsletter', to: '159442138038327:12@lid', fromMe: true };
    const r = buildIncomingMessageBase({ ...base, ...ends, id });
    expect(r).toMatchObject({ chatId: '12036@newsletter', from: '159442138038327@lid', to: '12036@newsletter' });
  });

  it.each([
    [false, { from: '777:5@lid', to: '628111@c.us' }],
    [true, { from: '628111@c.us', to: '777:5@lid' }],
  ])("leaves the chat's end of a message (fromMe %s) as the page gives it", (fromMe, ends) => {
    // Acks, reactions and votes name the chat by the page's id: a message that named it otherwise would not match.
    const r = buildIncomingMessageBase({ ...base, ...ends, fromMe });
    expect(r).toMatchObject({ ...ends, chatId: '777:5@lid' });
  });

  it.each<[string, Partial<RawMessageFields>, string]>([
    ['a status received', { fromMe: false, from: 'status@broadcast', author: '111@lid' }, 'status'],
    ['a status posted', { fromMe: true, from: 'me@c.us', to: 'status@broadcast', author: 'me@c.us' }, 'status'],
    ['a group message', { fromMe: false, from: '12036@g.us', author: '111@lid' }, 'group'],
  ])('files %s in the chat its key and its ends name', (_kind, message, kind) => {
    const chatId = (message.fromMe ? message.to : message.from)!;
    const r = buildIncomingMessageBase({ ...base, ...message, id: { _serialized: 'M', remote: chatId } });
    const flags = { kind, isGroup: kind === 'group', isStatusBroadcast: kind === 'status' };
    expect(r).toMatchObject({ chatId, from: message.from, to: message.to ?? base.to, ...flags });
  });

  // WhatsApp Web gives such a log no author, and names the caller in its `from`.
  it.each([
    [false, '111@lid', '111@lid'],
    [true, '628000@c.us', undefined],
  ])('files the log of a group call (fromMe %s) in the group its key names', (fromMe, from, author) => {
    const id = { _serialized: 'CALL', remote: { $1: '12036@g.us' } };
    const r = buildIncomingMessageBase({ ...base, id, type: 'call_log', fromMe, from, to: '12036@g.us' });
    expect(r).toMatchObject({ chatId: '12036@g.us', kind: 'group', isGroup: true, from, to: '12036@g.us' });
    expect(r.author).toBe(author);
  });

  it.each([
    ['a group message that says only its group', '12036@g.us', '12036@g.us'],
    // WhatsApp left the number in the ends of a message when it moved the chat to the lid.
    ['an old message of a contact', '111@lid', '628111@c.us'],
  ])('names no author for %s', (_what, remote, from) => {
    const r = buildIncomingMessageBase({ ...base, id: { _serialized: 'M', remote }, from });
    expect(r.author).toBeUndefined();
  });

  it('maps ephemeralDuration when present on _data', () => {
    const r = buildIncomingMessageBase({
      ...base,
      _data: { ephemeralDuration: 86400 },
    });
    expect(r.ephemeralDuration).toBe(86400);
  });

  it('omits ephemeralDuration when absent from _data', () => {
    expect(buildIncomingMessageBase(base).ephemeralDuration).toBeUndefined();
  });

  it('omits ephemeralDuration when ephemeralDuration is 0', () => {
    const r = buildIncomingMessageBase({
      ...base,
      _data: { ephemeralDuration: 0 },
    });
    expect(r.ephemeralDuration).toBeUndefined();
  });

  it.each([
    ['HD_IMAGE_DUAL_UPLOAD', { _serialized: 'false_123@c.us_ORIGINAL' }],
    ['HEVC_VIDEO_DUAL_UPLOAD', { $1: 'false_123@c.us_ORIGINAL' }],
  ])('names the message a copy of the kind %s copies', (associationType, parentMsgKey) => {
    const r = buildIncomingMessageBase({ ...base, type: 'image', _data: { associationType, parentMsgKey } });
    expect(r.hdCopyOf).toBe('false_123@c.us_ORIGINAL');
  });

  // The key a phone wrote can name a person by phone number where the original's own id has the lid.
  it.each([
    ['true_999@lid_COPY', 'true_123@c.us_ORIGINAL', 'true_999@lid_ORIGINAL'],
    ['false_1@g.us_COPY_999@lid', 'false_1@g.us_ORIGINAL_123@c.us', 'false_1@g.us_ORIGINAL_999@lid'],
    ['true_me@c.us_COPY_out', 'true_me@c.us_ORIGINAL', 'true_me@c.us_ORIGINAL_out'],
  ])('names the original of %s by the id it has, not as %s', (id, $1, original) => {
    const _data = { associationType: 'HD_IMAGE_DUAL_UPLOAD', parentMsgKey: { $1 } };
    expect(buildIncomingMessageBase({ ...base, id: { $1: id }, type: 'image', _data }).hdCopyOf).toBe(original);
  });

  it.each([
    ['a photo of an album', { associationType: 'MEDIA_ALBUM', parentMsgKey: { $1: 'false_123@c.us_ALBUM' } }],
    ['a copy that does not name its original', { associationType: 'HD_IMAGE_DUAL_UPLOAD' }],
    ['a message tied to none', {}],
  ])('names no original for %s', (_what, _data) => {
    expect('hdCopyOf' in buildIncomingMessageBase({ ...base, type: 'image', _data })).toBe(false);
  });

  it('uses `to` as the chat for an outgoing (fromMe) message, not the account JID in `from`', () => {
    const r = buildIncomingMessageBase({ ...base, fromMe: true, from: 'me@c.us', to: 'peer@c.us' });
    expect(r.chatId).toBe('peer@c.us');
    expect(r.isGroup).toBe(false);
  });

  it('flags an outgoing group send (fromMe) as a group via `to`', () => {
    const r = buildIncomingMessageBase({ ...base, fromMe: true, from: 'me@c.us', to: 'group-1@g.us' });
    expect(r.chatId).toBe('group-1@g.us');
    expect(r.isGroup).toBe(true);
  });

  it('maps mentionedIds when present', () => {
    const r = buildIncomingMessageBase({ ...base, mentionedIds: ['222@lid', '333@lid'] });
    expect(r.mentionedIds).toEqual(['222@lid', '333@lid']);
  });

  it('maps isForwarded and forwardingScore for a forwarded message', () => {
    const r = buildIncomingMessageBase({ ...base, isForwarded: true, forwardingScore: 1 });
    expect(r.isForwarded).toBe(true);
    expect(r.forwardingScore).toBe(1);
  });

  it('omits forwardingScore when a forwarded message reports none (whatsapp-web.js defaults it to 0)', () => {
    const r = buildIncomingMessageBase({ ...base, isForwarded: true, forwardingScore: 0 });
    expect(r.isForwarded).toBe(true);
    expect(r).not.toHaveProperty('forwardingScore');
  });

  it('omits the forward fields for a message that was not forwarded', () => {
    for (const r of [
      buildIncomingMessageBase(base),
      buildIncomingMessageBase({ ...base, isForwarded: false, forwardingScore: 0 }),
    ]) {
      expect(r).not.toHaveProperty('isForwarded');
      expect(r).not.toHaveProperty('forwardingScore');
    }
  });

  it('does not infer ordinary image eligibility from whatsapp-web.js browser fields', () => {
    const _data = { ephemeralDuration: 0, isEphemeral: false, isViewOnce: false };
    const image = buildIncomingMessageBase({ ...base, type: 'image', _data });
    expect(image).not.toHaveProperty('ordinaryImageEligible');
  });

  it('flags a received message the AI agent of a business wrote', () => {
    expect(buildIncomingMessageBase({ ...base, _data: { bizBotType: 'biz_1p' } }).isAiGenerated).toBe(true);
  });

  // WhatsApp labels none of the first four "AI". The mark of an own message is the adapter's to check.
  it.each<[string, Partial<RawMessageFields>]>([
    ['without a mark', {}],
    ['with an empty mark', { _data: { bizBotType: null } }],
    ["of another company's automation", { _data: { bizBotType: 'biz_3p' } }],
    ['deleted for everyone', { type: 'revoked', _data: { bizBotType: 'biz_1p' } }],
    ['of the account itself', { fromMe: true, _data: { bizBotType: 'biz_1p' } }],
  ])('leaves the AI flag out of a message %s', (_case, fields) => {
    expect(buildIncomingMessageBase({ ...base, ...fields })).not.toHaveProperty('isAiGenerated');
  });

  it('maps the mentionedIds of a message read from the page, which are Wid objects', () => {
    const wids = [{ server: 'lid', user: '222', _serialized: '222@lid' }, { $1: '333@c.us' }, {}];
    expect(buildIncomingMessageBase({ ...base, mentionedIds: wids }).mentionedIds).toEqual(['222@lid', '333@c.us']);
    expect(buildIncomingMessageBase({ ...base, mentionedIds: [{}] }).mentionedIds).toBeUndefined();
  });

  it('omits mentionedIds when absent or empty', () => {
    expect(buildIncomingMessageBase(base).mentionedIds).toBeUndefined();
    expect(buildIncomingMessageBase({ ...base, mentionedIds: [] }).mentionedIds).toBeUndefined();
  });

  it('maps an order id and its single-order token', () => {
    const r = buildIncomingMessageBase({ ...base, type: 'order', orderId: '1000000000000001', token: 'tok' });
    expect(r.order).toEqual({ orderId: '1000000000000001', token: 'tok' });
    expect(r.product).toBeUndefined();
  });

  it('maps an order that arrived without a token', () => {
    expect(buildIncomingMessageBase({ ...base, type: 'order', orderId: '1' }).order).toEqual({ orderId: '1' });
  });

  it('maps a shared product card with the fields whatsapp-web.js exposes', () => {
    const r = buildIncomingMessageBase({
      ...base,
      type: 'product',
      productId: '2000000000000002',
      title: 'Sample',
      description: 'A sample',
      businessOwnerJid: '100000000000@s.whatsapp.net',
    });
    expect(r.product).toEqual({
      productId: '2000000000000002',
      title: 'Sample',
      description: 'A sample',
      businessOwnerJid: '100000000000@c.us',
    });
    expect(r.order).toBeUndefined();
  });

  it('yields nothing when the id that makes the message actionable is missing', () => {
    expect(buildIncomingMessageBase({ ...base, type: 'order', token: 'tok' }).order).toBeUndefined();
    // whatsapp-web.js exposes no catalog field, so an id-less product (a whole-catalog share included) keeps its type.
    const product = buildIncomingMessageBase({ ...base, type: 'product', title: 'Sample' });
    expect(product.type).toBe('product');
    expect(product.product).toBeUndefined();
  });

  it('does not fabricate a product from a title on a non-commerce message', () => {
    const r = buildIncomingMessageBase({ ...base, title: 'Sample', productId: '2', orderId: '1' });
    expect(r.product).toBeUndefined();
    expect(r.order).toBeUndefined();
  });
});

describe('wwebjsBody', () => {
  const card = (name: string) => `BEGIN:VCARD\nVERSION:3.0\nFN:${name}\nEND:VCARD`;

  it('joins the vCards of several contacts shared together, which arrive with no body', () => {
    const shared = { type: 'multi_vcard', body: '', vCards: [card('Ana'), card('Budi')] };
    expect(wwebjsBody(shared)).toBe(`${card('Ana')}\n${card('Budi')}`);
    // WhatsApp Web holds the body of such a message as null, not as an empty string.
    expect(wwebjsBody({ ...shared, body: null as unknown as string })).toBe(`${card('Ana')}\n${card('Budi')}`);
  });

  it('leaves every other body as it is', () => {
    expect(wwebjsBody({ type: 'vcard', body: card('Ana'), vCards: [card('Ana')] })).toBe(card('Ana'));
    expect(wwebjsBody({ type: 'chat', body: 'hi', vCards: [] })).toBe('hi');
    expect(wwebjsBody({ type: 'multi_vcard', body: 'kept', vCards: [card('Ana')] })).toBe('kept');
    expect(wwebjsBody({ type: 'multi_vcard', body: '' })).toBe('');
  });

  // WhatsApp Web keeps a preview picture in the body of these kinds, and whatsapp-web.js hands that body out when the
  // message has no file to download.
  const PICTURE = '/9j/4AAQSkZJRgABAQAA';

  it.each([
    'image',
    'instant_image',
    'video',
    'instant_video',
    'ptv',
    'document',
    'product',
    'interactive',
    'location',
  ])('reads the caption of a %s with no file to download, never the picture in its body', type => {
    const noFile = { type, hasMedia: false };
    expect(wwebjsBody({ ...noFile, body: PICTURE, _data: { caption: 'the text' } })).toBe('the text');
    expect(wwebjsBody({ ...noFile, body: '', _data: { caption: 'the text' } })).toBe('the text');
    expect(wwebjsBody({ ...noFile, body: PICTURE, _data: {} })).toBe('');
  });

  it('keeps the text the library already read, and that of an edit, which carries neither field', () => {
    const caption = { type: 'image', body: 'the caption' };
    expect(wwebjsBody({ ...caption, hasMedia: true, _data: { caption: 'the caption' } })).toBe('the caption');
    expect(wwebjsBody(caption)).toBe('the caption');
    expect(wwebjsBody({ type: 'chat', body: 'hi', hasMedia: false, _data: {} })).toBe('hi');
  });

  it('reads the text of a list prompt from its list, the title when it has no description', () => {
    const list = { type: 'list', body: '', hasMedia: false };
    expect(wwebjsBody({ ...list, _data: { list: { title: 'Menu', description: 'Pick a dish' } } })).toBe('Pick a dish');
    expect(wwebjsBody({ ...list, _data: { list: { title: 'Menu', description: '' } } })).toBe('Menu');
    expect(wwebjsBody(list)).toBe('');
  });

  it('reads the text a product was shared with, else its title, whether or not its picture can be downloaded', () => {
    for (const hasMedia of [true, false]) {
      const product = { type: 'product', body: hasMedia ? '' : PICTURE, hasMedia };
      expect(wwebjsBody({ ...product, _data: { caption: 'Back in stock', title: 'Mug' } })).toBe('Back in stock');
      expect(wwebjsBody({ ...product, _data: { title: 'Mug' } })).toBe('Mug');
    }
  });

  it('reaches the message a webhook and the message list carry', () => {
    const r = buildIncomingMessageBase({
      id: { _serialized: 'MSG1' },
      from: '123@c.us',
      to: 'me@c.us',
      body: '',
      type: 'multi_vcard',
      vCards: [card('Ana'), card('Budi')],
      timestamp: 1700000000,
      fromMe: false,
    });
    expect(r.type).toBe('contact');
    expect(r.body).toBe(`${card('Ana')}\n${card('Budi')}`);
  });

  const received = {
    id: { _serialized: 'MSG1' },
    from: '123@c.us',
    to: 'me@c.us',
    timestamp: 1700000000,
    fromMe: false,
    hasMedia: false,
  };

  it.each([
    ['with a picture above it', { type: 'interactive', body: PICTURE, _data: { caption: 'Your code is 1234' } }],
    ['with nothing above it', { type: 'interactive', body: '', _data: { caption: 'Your code is 1234' } }],
    ['with a file above it', { type: 'interactive', body: 'Your code is 1234', hasMedia: true }],
    ['of rows to pick', { type: 'list', body: '', _data: { list: { description: 'Your code is 1234' } } }],
    ['from an old template', { type: 'hsm', body: 'Your code is 1234' }],
  ])('makes a business prompt %s the text Baileys reports', (_shape, prompt) => {
    expect(buildIncomingMessageBase({ ...received, ...prompt })).toMatchObject({
      type: 'text',
      body: 'Your code is 1234',
    });
  });

  it.each(['interactive', 'list', 'hsm'])('keeps a %s without a text unknown and empty', type => {
    expect(buildIncomingMessageBase({ ...received, type, body: '' })).toMatchObject({ type: 'unknown', body: '' });
  });

  it('leaves the map picture in the body of a location, unless a business sent a text under it', () => {
    const place = { ...received, type: 'location', body: PICTURE };
    expect(buildIncomingMessageBase(place).body).toBe(PICTURE);
    expect(buildIncomingMessageBase({ ...place, _data: { caption: 'Our shop' } }).body).toBe('Our shop');
  });
});

describe('mapWwebjsMessageType (engine type-token -> neutral MessageType boundary, #265)', () => {
  it.each([
    ['chat', 'text'],
    ['ptt', 'voice'],
    ['image', 'image'],
    ['video', 'video'],
    ['audio', 'audio'],
    ['document', 'document'],
    ['sticker', 'sticker'],
    ['location', 'location'],
    ['vcard', 'contact'],
    ['multi_vcard', 'contact'],
    ['call_log', 'call'],
    ['revoked', 'revoked'],
    ['poll_creation', 'poll'],
    ['order', 'order'],
    ['product', 'product'],
    // A tapped button, list row, template button or native-flow control: WA Web carries the chosen
    // option's text in the body, and Baileys reports the same replies as text (#562).
    ['buttons_response', 'text'],
    ['list_response', 'text'],
    ['template_button_reply', 'text'],
    ['interactive_response', 'text'],
    ['automated_greeting_message', 'text'],
    ['ptv', 'video'], // a round video note
    ['instant_image', 'image'],
    ['instant_video', 'video'],
    ['biz_content_placeholder', 'masked'],
    ['e2e_notification', 'unknown'], // any unmapped wwebjs type
  ])('maps wwebjs type %s -> %s', (raw, expected) => {
    expect(mapWwebjsMessageType(raw)).toBe(expected);
  });
});

describe('mapContactFields', () => {
  const businessRaw: RawContactFields = {
    id: { _serialized: '254571402260600@lid' },
    number: '254571402260600',
    name: 'Leo hermano',
    pushname: 'leo',
    shortName: 'Leo',
    type: 'in',
    isMyContact: true,
    isWAContact: true,
    isBusiness: true,
    isEnterprise: false,
    verifiedName: 'Leo Store',
    verifiedLevel: 2,
    isBlocked: false,
    labels: ['L1', 'L2'],
  };

  describe('full mode (WEBHOOK_CONTACT_DETAILS opt-in)', () => {
    it('copies the sync fields for a business contact', () => {
      expect(mapContactFields(businessRaw, true)).toEqual({
        id: '254571402260600@lid',
        number: '254571402260600',
        name: 'Leo hermano',
        pushName: 'leo',
        shortName: 'Leo',
        type: 'in',
        isMyContact: true,
        isWAContact: true,
        isBusiness: true,
        isEnterprise: false,
        verifiedName: 'Leo Store',
        verifiedLevel: 2,
        isBlocked: false,
        labels: ['L1', 'L2'],
      });
    });

    it('omits business fields and empty values for a plain personal contact', () => {
      const r = mapContactFields(
        {
          id: { _serialized: '584145200715@c.us' },
          number: '584145200715',
          pushname: 'Ana',
          isMyContact: false,
          isWAContact: true,
          isBusiness: false,
        },
        true,
      );
      expect(r).toEqual({
        id: '584145200715@c.us',
        number: '584145200715',
        pushName: 'Ana',
        isMyContact: false,
        isWAContact: true,
        isBusiness: false,
      });
      expect('verifiedName' in r).toBe(false);
      expect('name' in r).toBe(false);
      expect('labels' in r).toBe(false);
    });

    it('reads the id under the name a renamed WA Web build gives it', () => {
      // WA Web 2.3000.x serializes a Wid as `$1` instead of `_serialized` (#747).
      expect(mapContactFields({ id: { $1: '584145200715@c.us' }, number: '584145200715' }, true)).toEqual({
        id: '584145200715@c.us',
        number: '584145200715',
      });
    });

    it('returns an empty object when nothing is set', () => {
      expect(mapContactFields({}, true)).toEqual({});
    });

    it('drops an empty labels array', () => {
      expect(mapContactFields({ labels: [] }, true)).toEqual({});
    });
  });

  describe('minimal mode (default)', () => {
    it('returns only name and pushName even when the contact has full data', () => {
      expect(mapContactFields(businessRaw)).toEqual({ name: 'Leo hermano', pushName: 'leo' });
    });

    it('omits name/pushName when absent and never includes extended fields', () => {
      expect(mapContactFields({ number: '584145200715', isBusiness: true })).toEqual({});
    });
  });
});

describe('poll choice metadata', () => {
  it.each([
    [' Park ', 'Beach'],
    [{ name: ' Park ' }, { name: 'Beach' }],
  ])('preserves choices from the library representation', (...pollOptions) => {
    const mapped = buildIncomingMessageBase({
      id: { _serialized: 'P1' },
      from: 'a@c.us',
      to: 'me',
      body: 'Where?',
      type: 'poll_creation',
      timestamp: 100,
      fromMe: false,
      pollName: 'Where?',
      pollOptions,
      allowMultipleAnswers: true,
    });
    expect(mapped.poll).toEqual({ name: 'Where?', options: [' Park ', 'Beach'], allowMultipleAnswers: true });
  });

  describe('bounds', () => {
    const poll = (over: Partial<RawMessageFields>): RawMessageFields => ({
      id: { _serialized: 'P2' },
      from: 'a@c.us',
      to: 'me',
      body: 'Where?',
      type: 'poll_creation',
      timestamp: 100,
      fromMe: false,
      pollName: 'Where?',
      pollOptions: ['Park', 'Beach'],
      allowMultipleAnswers: false,
      ...over,
    });

    it('keeps a poll WhatsApp itself could send exactly as it is', () => {
      const question = 'q'.repeat(255);
      const options = Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(100, 'o'));
      const mapped = buildIncomingMessageBase(poll({ body: question, pollName: question, pollOptions: options }));
      expect(mapped.poll).toEqual({ name: question, options, allowMultipleAnswers: false });
      expect(mapped.body).toBe(question);
    });

    // The numbers are written out here, not read from the constants, so moving either by one shows up.
    it('keeps a poll of 32 options with 1024 characters in each text whole', () => {
      const text = (i: number) => `${i}`.padEnd(1024, 'x');
      const pollOptions = Array.from({ length: 32 }, (_, i) => text(i));
      const mapped = buildIncomingMessageBase(poll({ body: text(99), pollName: text(99), pollOptions }));
      expect(mapped.poll).toEqual({ name: text(99), options: pollOptions, allowMultipleAnswers: false });
      expect(mapped.body).toBe(text(99));
    });

    it('cuts a poll at its 33rd option and at the 1025th character of a text', () => {
      const text = (i: number) => `${i}`.padEnd(1025, 'x');
      const pollOptions = Array.from({ length: 33 }, (_, i) => text(i));
      const mapped = buildIncomingMessageBase(poll({ body: text(99), pollName: text(99), pollOptions }));
      expect(mapped.poll?.options).toEqual(pollOptions.slice(0, 32).map(option => option.slice(0, 1024)));
      expect(mapped.poll?.name).toBe(text(99).slice(0, 1024));
      expect(mapped.body).toBe(text(99).slice(0, 1024));
    });

    it('truncates an oversized poll, in the poll and in the body, and keeps it a poll', () => {
      const long = 'x'.repeat(POLL_TEXT_MAX_LENGTH * 3);
      const pollOptions = Array.from({ length: POLL_MAX_OPTIONS * 50 }, (_, i) => ({ name: `${i}${long}` }));
      const mapped = buildIncomingMessageBase(poll({ body: long, pollName: long, pollOptions }));
      expect(mapped.type).toBe('poll');
      expect(mapped.poll?.options).toHaveLength(POLL_MAX_OPTIONS);
      expect(mapped.poll?.options.every(option => option.length === POLL_TEXT_MAX_LENGTH)).toBe(true);
      expect(mapped.poll?.options[1].startsWith('1xxx')).toBe(true);
      expect(mapped.poll?.name).toHaveLength(POLL_TEXT_MAX_LENGTH);
      expect(mapped.body).toHaveLength(POLL_TEXT_MAX_LENGTH);
    });
  });
});

describe('isMarkOfOwnAgent', () => {
  it.each<[string, RawContactFields, boolean]>([
    ['a person', { isBusiness: false, isEnterprise: false }, true],
    ['a business without automation', { isBusiness: true, businessProfile: { automatedType: 'unknown' } }, true],
    ["a business with another company's", { isBusiness: true, businessProfile: { automatedType: '3p_full' } }, true],
    ['a business that runs the agent', { isBusiness: true, businessProfile: { automatedType: '1p_partial' } }, false],
    ['a business whose profile is missing', { isBusiness: true }, false],
    ['an enterprise, whose contact has no profile', { isBusiness: false, isEnterprise: true }, false],
  ])('reads the mark of a message to %s', (_recipient, contact, own) => {
    expect(isMarkOfOwnAgent(contact)).toBe(own);
  });
});
