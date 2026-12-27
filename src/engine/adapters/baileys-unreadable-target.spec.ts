import { createCipheriv, createHash, createHmac } from 'node:crypto';
import { BufferJSON } from '@whiskeysockets/baileys';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import {
  BaileysEvents,
  keptInboundRaw,
  revivedInbound,
  type BaileysEventsHost,
  type StoredChange,
} from './baileys-events';
import { createLogger } from '../../common/services/logger.service';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';

type Lib = Awaited<ReturnType<BaileysEventsHost['loadLib']>>;

/**
 * A change WhatsApp sends encrypted under the secret of the message it changes (an edit, a reaction, an RSVP) is read
 * with that message's stored secret. While the store cannot be read (the database refusing connections), the change is
 * kept for the session to hand back once it answers, and read then as it would have been; a store that answers that it
 * holds no such message drops it as before. What is kept is handed back through the JSON form the session keeps it in;
 * the protocol's own classes are not loaded here (test/engine-real reads kept messages with them).
 */
const normalizeMessageContent = (content: unknown): unknown => content;
const getContentType = (content: Record<string, unknown> | undefined): string | undefined =>
  Object.keys(content ?? {}).find(k => k === 'conversation' || k.endsWith('Message'));
// An RSVP reads only with the creator and responder it was sealed for, as AES-GCM authenticates both (see sealRsvp).
const decryptEventResponse = jest.fn(
  (enc: { encPayload: Uint8Array }, ctx: { eventMsgId: string; eventCreatorJid: string; responderJid: string }) => {
    const sealed = JSON.parse(Buffer.from(enc.encPayload).toString()) as { creator: string; responder: string };
    if (sealed.creator !== ctx.eventCreatorJid || sealed.responder !== ctx.responderJid) {
      throw new Error('Unsupported state or unable to authenticate data');
    }
    return { response: 1, timestampMs: 1_786_000_000_500, eventMsgId: ctx.eventMsgId };
  },
);
const lib = {
  normalizeMessageContent,
  extractMessageContent: normalizeMessageContent,
  getContentType,
  BufferJSON,
  decryptEventResponse,
  jidNormalizedUser: (jid: string) => jid.replace(/:\d+@/, '@'),
  // As 7.1.1 has it: a key's other addressing form, when it carries one, comes first.
  getKeyAuthor: (
    key:
      | { fromMe?: boolean; participant?: string; participantAlt?: string; remoteJid?: string; remoteJidAlt?: string }
      | undefined,
    meId = 'me',
  ) => (key?.fromMe ? meId : key?.participantAlt || key?.remoteJidAlt || key?.participant || key?.remoteJid) || '',
  isLidUser: (jid: string | undefined) => !!jid?.endsWith('@lid'),
  getMessageSecretKeyId: (key: { id?: string }) => key.id,
  proto: {
    Message: {
      SecretEncryptedMessage: { SecretEncType: { UNKNOWN: 0, EVENT_EDIT: 1, MESSAGE_EDIT: 2 } },
      ProtocolMessage: { Type: { REVOKE: 0, MESSAGE_EDIT: 14 } },
      decode: (bytes: Uint8Array): unknown => JSON.parse(Buffer.from(bytes).toString()),
      ReactionMessage: { decode: (bytes: Uint8Array): unknown => JSON.parse(Buffer.from(bytes).toString()) },
    },
  },
  downloadMediaMessage: jest.fn(),
  // A vote read with the poll's secret: it chose the poll's first option.
  decryptPollVote: jest.fn(() => ({ selectedOptions: [createHash('sha256').update('Yes').digest()] })),
} as unknown as Lib;

const group = '120363000000000001@g.us';
const author = '39900313301142@lid';
const authorPhone = '6281111111111@s.whatsapp.net';
// This account, by phone number and by lid, and a contact it chats with one to one.
const self = '6280000000000@s.whatsapp.net';
const selfLid = '39900313300000@lid';
const contact = '39900313302222@lid';
const contactPhone = '6282222222222@s.whatsapp.net';
// A contact whose lid the session cannot map to its phone number.
const unmapped = '39900313303333@lid';
const unmappedPhone = '6283333333333@s.whatsapp.net';
const secret = Buffer.alloc(32, 0x42);
const unavailable = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' });

async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

/** Seals a payload as the library derives its key (HKDF-SHA256, zero salt, AES-256-GCM, no AAD). */
function seal(label: 'Message Edit' | 'Enc Reaction', plain: object) {
  const prk = createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
  const info = Buffer.from(`ORIG1${author}${author}${label}`);
  const key = createHmac('sha256', prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest();
  const iv = Buffer.alloc(12, 5);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encPayload = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(plain))),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { encPayload, encIv: iv };
}

// The JSON form the adapter keeps a message in; its content revived as it is (the classes are not loaded here).
const real = { BufferJSON, proto: { Message: { fromObject: (content: unknown) => content } } } as unknown as Lib;

const edit = (): WAMessage => ({
  key: { id: 'ENV-A', remoteJid: group, participant: author, fromMe: false },
  messageTimestamp: 1_786_000_100,
  message: {
    secretEncryptedMessage: {
      targetMessageKey: { id: 'ORIG1', remoteJid: group, fromMe: false },
      ...seal('Message Edit', {
        protocolMessage: {
          type: 14,
          key: { id: 'ORIG1' },
          editedMessage: { conversation: 'edited text' },
          timestampMs: 1_786_000_000_100,
        },
      }),
      secretEncType: 2,
    },
  },
});

const plainEdit = (text: string): WAMessage => ({
  key: { id: 'ENV-B', remoteJid: group, participant: author, fromMe: false },
  messageTimestamp: 1_786_000_150,
  message: {
    protocolMessage: {
      type: 14,
      key: { id: 'ORIG1' },
      editedMessage: { conversation: text },
      timestampMs: 1_786_000_000_200,
    },
  },
});

const plainRevoke = (): WAMessage => ({
  key: { id: 'ENV-D', remoteJid: group, participant: author, fromMe: false },
  messageTimestamp: 1_786_000_160,
  message: { protocolMessage: { type: 0, key: { id: 'ORIG1', remoteJid: group, fromMe: false } } },
});

const reaction = (): WAMessage => ({
  key: { id: 'REACT-A', remoteJid: group, participant: author, fromMe: false },
  messageTimestamp: 1_786_000_200,
  message: {
    encReactionMessage: {
      targetMessageKey: { id: 'ORIG1', remoteJid: group, fromMe: false },
      ...seal('Enc Reaction', { text: 'heart', senderTimestampMs: 1786000000999 }),
    },
  },
});

/** The payload of an RSVP sealed for an event creator and a responder: the pair itself, which the mock checks. */
const sealRsvp = (creator: string, responder: string) => Buffer.from(JSON.stringify({ creator, responder }));

/** An RSVP sent under `key`, naming its event by `eventKey` as its sender sees it. */
const rsvpOf = (key: WAMessage['key'], eventKey: WAMessage['key'], creator: string, responder: string): WAMessage => ({
  key,
  messageTimestamp: 1_786_000_300,
  message: {
    encEventResponseMessage: {
      eventCreationMessageKey: eventKey,
      encPayload: sealRsvp(creator, responder),
      encIv: Buffer.alloc(12, 2),
    },
  },
});

const rsvp = (): WAMessage =>
  rsvpOf(
    { id: 'RSVP-A', remoteJid: group, participant: author, fromMe: false },
    { id: 'ORIG1', remoteJid: group, participant: author, fromMe: false },
    authorPhone,
    author,
  );

function setup({ copyKept = false }: { copyKept?: boolean } = {}) {
  const stored = {
    key: { id: 'ORIG1', remoteJid: group, participant: author, fromMe: false },
    messageTimestamp: 1_786_000_000,
    message: { conversation: 'old text', messageContextInfo: { messageSecret: secret.toString('base64') } },
  } as unknown as WAMessage;
  const poll = {
    key: { id: 'POLL1', remoteJid: group, participant: author, fromMe: false },
    messageTimestamp: 1_786_000_010,
    message: {
      pollCreationMessage: { name: 'Lunch?', options: [{ optionName: 'Yes' }, { optionName: 'No' }] },
      messageContextInfo: { messageSecret: secret.toString('base64') },
    },
  } as unknown as WAMessage;
  // Events: one a contact posted in the 1:1 chat, two this account posted, in the group and in that chat, and three the
  // unmapped contact posted, filed under both of its forms or under its lid alone.
  const event = (key: WAMessage['key']) =>
    ({
      key,
      messageTimestamp: 1_786_000_020,
      message: { eventMessage: { name: 'Dinner' }, messageContextInfo: { messageSecret: secret.toString('base64') } },
    }) as unknown as WAMessage;
  const posted: Record<string, WAMessage> = {
    EVENT1: event({ id: 'EVENT1', remoteJid: contact, fromMe: false }),
    OWN1: event({ id: 'OWN1', remoteJid: group, fromMe: true }),
    OWN2: event({ id: 'OWN2', remoteJid: contact, fromMe: true }),
    EVENT2: event({
      id: 'EVENT2',
      remoteJid: group,
      participant: unmappedPhone,
      participantAlt: unmapped,
      fromMe: false,
    }),
    EVENT3: event({ id: 'EVENT3', remoteJid: group, participant: unmapped, fromMe: false }),
    EVENT4: event({ id: 'EVENT4', remoteJid: unmappedPhone, remoteJidAlt: unmapped, fromMe: false }),
  };
  // How many times the account was unlinked.
  let unlinks = 0;
  // The next store read waits until the case releases it.
  let holding: { reached: () => void; released: Promise<void> } | undefined;
  // How the store answers: with the message, with nothing, or by failing.
  let store: 'answers' | 'empty' | 'fails' = 'answers';
  const edited: string[] = [];
  const reacted: string[] = [];
  const responded: string[] = [];
  const revoked: string[] = [];
  const voted: string[] = [];
  // What the session keeps, and whether it was handed back yet.
  const kept: Array<{ msg: WAMessage; targetId?: string; handed: boolean }> = [];
  // The changes of the stored copy the session keeps, refused by the store.
  const storedChanges: Array<{ messageId: string; changeId: string; change: StoredChange }> = [];
  // The library maps the event creator's lid to the phone number the RSVP is sealed with, and a lid it does not know
  // to nothing.
  const phones: Record<string, string> = { [author]: authorPhone, [selfLid]: self, [contact]: contactPhone };
  const socket = {
    user: { id: '6280000000000:1@s.whatsapp.net' },
    signalRepository: { lidMapping: { getPNForLID: (lid: string) => Promise.resolve(phones[lid] ?? null) } },
    authState: { keys: { get: () => Promise.resolve({}) } },
  } as unknown as WASocket;
  const logger = createLogger('BaileysUnreadableTargetSpec');
  const debug = jest.spyOn(logger, 'debug');
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const host = {
    getSocket: () => socket,
    getSocketOrNull: () => socket,
    logger,
    loadLib: () => Promise.resolve(lib),
    getFetchDispatcher: () => undefined,
    toNeutralJid: (jid: string) => jid,
    normalizedSelfJid: () => '6280000000000@s.whatsapp.net',
    inboundLimiter: new ConcurrencyLimiter(4),
    recordKeyLidMappings: () => undefined,
    recordMessage: () => undefined,
    recordMessageEdit: () => undefined,
    consumeOwnSend: () => false,
    getAdmitInbound: () => undefined,
    getStoredMessage: (id: string) => {
      const answer = (): Promise<WAMessage | null> => {
        if (store === 'fails') return Promise.reject(unavailable());
        return Promise.resolve(store === 'answers' ? ({ ORIG1: stored, POLL1: poll, ...posted }[id] ?? null) : null);
      };
      if (!holding) return answer();
      const { reached, released } = holding;
      holding = undefined;
      reached();
      return released.then(answer);
    },
    putStoredMessage: () => undefined,
    updateStoredMessage: (_id: string, change: (m: WAMessage) => WAMessage | null) => {
      if (store === 'fails') return Promise.reject(unavailable());
      const next = store === 'answers' ? change(stored) : null;
      if (next) Object.assign(stored, next);
      return Promise.resolve();
    },
    keepStoredChange: (messageId: string, changeId: string, change: StoredChange) =>
      storedChanges.push({ messageId, changeId, change }),
    removeStoredMessage: () => undefined,
    keepUnreadInbound: (msg: WAMessage, targetId?: string) => kept.push({ msg, targetId, handed: false }),
    isChangeKept: (targetId: string) => kept.some(entry => !entry.handed && entry.targetId === targetId),
    // The session keeps the copy of the original the store refused, to write it once it answers.
    isStoredCopyKept: (messageId: string) => copyKept && messageId === 'ORIG1',
    accountClears: () => unlinks,
    getOnMessage: () => () => undefined,
    getOnMessageCreate: () => undefined,
    getOnMessageRevoked: () => (r: { id: string }) => revoked.push(r.id),
    getOnMessageEdited: () => (e: { body: string }) => edited.push(e.body),
    getOnMessageReaction: () => (r: { reaction: string }) => reacted.push(r.reaction),
    getOnMessageAck: () => undefined,
    getOnMessageReceipt: () => undefined,
    getOnGroupEvent: () => undefined,
    getOnEventResponse: () => (e: { response: string; responseMessageId: string }) =>
      responded.push(`${e.responseMessageId} ${e.response}`),
    getOnPollVote: () => (v: { selectedOptions: string[] }) => voted.push(v.selectedOptions.join(',')),
    findContact: () => null,
    getOnCall: () => undefined,
    getOnPresenceUpdate: () => undefined,
    getOnCallOutcome: () => undefined,
  } as unknown as BaileysEventsHost;
  const events = new BaileysEvents(host);
  const upsert = (msg: WAMessage): void => events.handleMessagesUpsert({ type: 'notify', messages: [msg] });
  return {
    events,
    upsert,
    stored,
    edited,
    reacted,
    responded,
    revoked,
    voted,
    kept,
    storedChanges,
    debug,
    store: (answer: 'answers' | 'empty' | 'fails') => (store = answer),
    /** The account is unlinked: the store is fenced and the unlink counted, in one step, as the adapter does. */
    unlink: (): void => {
      events.fenceStoredWrites();
      unlinks++;
    },
    /** Holds the next store read: `reached` once it is made, `release` lets it answer. */
    holdRead: (): { reached: Promise<void>; release: () => void } => {
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      const reached = new Promise<void>(resolve => (holding = { reached: resolve, released }));
      return { reached, release };
    },
    /** Hand back what the session kept, in the order it kept it, as the session does: through the JSON form. */
    handBack: async (): Promise<void> => {
      for (const entry of kept.filter(e => !e.handed)) {
        await events.redeliverInbound(revivedInbound(real, keptInboundRaw(real, entry.msg)));
        entry.handed = true;
      }
    },
  };
}

describe('an encrypted change whose target the store cannot read', () => {
  it.each([
    ['an edit', edit, 'edited', 'edited text'],
    ['a reaction', reaction, 'reacted', 'heart'],
  ] as const)(
    'keeps %s while the store fails, and reads it as it would have once handed back',
    async (_l, make, list, landed) => {
      const run = setup();
      run.store('fails');

      run.upsert(make());
      await until(() => run.kept.length === 1, 'the change to be kept');
      expect(run[list]).toEqual([]);
      expect(run.kept[0].targetId).toBe('ORIG1');

      run.store('answers');
      await run.handBack();

      expect(run[list]).toEqual([landed]);
      expect(run.kept).toHaveLength(1);
    },
  );

  it('hands back the store failure, keeping nothing more, while the store still fails', async () => {
    const run = setup();
    run.store('fails');
    run.upsert(edit());
    await until(() => run.kept.length === 1, 'the edit to be kept');

    await expect(run.events.redeliverInbound(run.kept[0].msg)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    expect(run.kept).toHaveLength(1);
    expect(run.edited).toEqual([]);
  });

  it('reads an encrypted change with the copy of its original still being processed, though the store fails', async () => {
    const run = setup();
    run.store('fails');
    const original = {
      key: { id: 'ORIG1', remoteJid: group, participant: author, fromMe: false },
      messageTimestamp: 1_786_000_000,
      message: { conversation: 'old text', messageContextInfo: { messageSecret: secret } },
    } as unknown as WAMessage;

    run.events.handleMessagesUpsert({ type: 'notify', messages: [original, edit()] });
    await until(() => run.edited.length === 1, 'the edit');

    expect(run.edited).toEqual(['edited text']);
    expect(run.kept).toEqual([]);
  });

  it.each([
    ['an edit', edit],
    ['a reaction', reaction],
  ] as const)('keeps %s whose original the store does not hold yet, its copy kept to be written', async (_l, make) => {
    const run = setup({ copyKept: true });
    run.store('empty');

    run.upsert(make());
    await until(() => run.kept.length === 1, 'the change to be kept');

    expect(run.kept[0].targetId).toBe('ORIG1');
    expect([...run.edited, ...run.reacted]).toEqual([]);
  });

  it('drops an encrypted change whose target the store answers it does not hold, as before', async () => {
    const run = setup();
    run.store('empty');

    run.upsert(edit());
    await until(
      () =>
        run.debug.mock.calls.some(
          ([, fields]) => (fields as { action?: string } | undefined)?.action === 'baileys_encrypted_unreadable',
        ),
      'the drop',
    );

    expect(run.kept).toEqual([]);
    expect(run.edited).toEqual([]);
  });

  it('keeps a later edit of the message behind the kept one, so the older one handed back does not undo it', async () => {
    const run = setup();
    run.store('fails');
    run.upsert(edit());
    await until(() => run.kept.length === 1, 'the encrypted edit to be kept');

    run.store('answers');
    run.upsert(plainEdit('second edit'));
    await until(() => run.kept.length === 2, 'the later edit to be kept behind it');
    expect(run.edited).toEqual([]);
    await run.handBack();

    expect(run.edited).toEqual(['edited text', 'second edit']);
    expect((run.stored.message as { conversation?: string }).conversation).toBe('second edit');
  });

  it('lands a delete at once though an edit of the message is kept, and refuses the edit handed back after it', async () => {
    const run = setup();
    run.store('fails');
    run.upsert(edit());
    await until(() => run.kept.length === 1, 'the edit to be kept');

    run.store('answers');
    run.upsert(plainRevoke());
    await until(() => run.revoked.length === 1, 'the delete');
    expect(run.kept).toHaveLength(1);

    // Handed back after the delete, the edit is refused: the taken-back message is not announced edited.
    await run.handBack();
    for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));

    expect(run.edited).toEqual([]);
  });

  it('keeps an RSVP the library could not read for a failed store read, and reads it once handed back', async () => {
    const run = setup();
    const message = rsvp();
    // The library read the event through the store first, with the key the RSVP carries, and the read failed.
    run.events.noteUnreadStoredMessage(message.message!.encEventResponseMessage!.eventCreationMessageKey!);

    run.upsert(message);
    await until(() => run.kept.length === 1, 'the RSVP to be kept');
    expect(run.responded).toEqual([]);

    await run.handBack();

    expect(run.responded).toEqual(['RSVP-A going']);
    expect(decryptEventResponse).toHaveBeenCalledWith(
      { encPayload: sealRsvp(authorPhone, author), encIv: Buffer.alloc(12, 2) },
      expect.objectContaining({
        eventMsgId: 'ORIG1',
        eventEncKey: secret,
        eventCreatorJid: authorPhone,
        responderJid: author,
      }),
    );
  });

  it.each([
    ['its event the store still cannot read, handing the failure back', 'fails', undefined, undefined],
    [
      'its event the store does not hold, as the library drops it',
      'empty',
      undefined,
      'baileys_event_response_unreadable',
    ],
    [
      'a response that does not read, as the library drops it',
      'answers',
      'unreadable',
      'baileys_event_response_failed',
    ],
  ] as const)('reads nothing of a kept RSVP with %s', async (_l, answer, decrypt, action) => {
    const run = setup();
    const message = rsvp();
    run.events.noteUnreadStoredMessage(message.message!.encEventResponseMessage!.eventCreationMessageKey!);
    run.upsert(message);
    await until(() => run.kept.length === 1, 'the RSVP to be kept');
    run.store(answer);
    if (decrypt)
      decryptEventResponse.mockImplementationOnce(() => {
        throw new Error('Unsupported state or unable to authenticate data');
      });

    const handedBack = run.handBack();

    if (answer === 'fails') await expect(handedBack).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    else await handedBack;
    expect(run.responded).toEqual([]);
    if (action) {
      expect(run.debug.mock.calls.map(([, fields]) => (fields as { action?: string } | undefined)?.action)).toContain(
        action,
      );
    }
  });

  it("reads an RSVP by the event's own creator, whose key names the event as the asker's own", async () => {
    const run = setup();
    // An RSVP naming the event as somebody else's is the library's to read: nothing is read for it here.
    run.upsert(rsvp());
    for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
    expect(run.responded).toEqual([]);

    // The creator answers their own event, so the key calls it fromMe. The library asks the store for it that way
    // and is refused a message the account received (see getMessage in baileys-lifecycle), so it reads nothing.
    const message = rsvp();
    message.message!.encEventResponseMessage!.eventCreationMessageKey!.fromMe = true;
    run.upsert(message);
    await until(() => run.responded.length === 1, 'the RSVP to be read');

    expect(run.responded).toEqual(['RSVP-A going']);
    expect(run.kept).toEqual([]);
    expect(decryptEventResponse).toHaveBeenLastCalledWith(
      { encPayload: sealRsvp(authorPhone, author), encIv: Buffer.alloc(12, 2) },
      expect.objectContaining({
        eventMsgId: 'ORIG1',
        eventEncKey: secret,
        eventCreatorJid: authorPhone,
        responderJid: author,
      }),
    );
  });

  it('keeps nothing of an RSVP the library read, though a read of its event failed before', async () => {
    const run = setup();
    // A read of the same event failed before (a retry receipt), with a key of its own.
    run.events.noteUnreadStoredMessage({ ...rsvp().message!.encEventResponseMessage!.eventCreationMessageKey! });

    run.upsert(rsvp());
    for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));

    expect(run.kept).toEqual([]);
  });
});

/**
 * An RSVP names its event by the key its sender sees, and a sender who posted the event calls it fromMe. Such a key
 * names the sender's chat (the other party, or the group), never the sender, so it does not tell who created the event.
 * Baileys 7.1 rewrites the key of another account's answer to this account's side, and reads the creator of a key its
 * sender calls fromMe as the account; the library reads those, and what is read here is a key it cannot.
 */
describe("an RSVP whose key calls its event the sender's own", () => {
  /** Whether the upsert of `id` was handled to its end: kept, read or dropped. */
  const handled = (run: ReturnType<typeof setup>, id: string): boolean =>
    run.debug.mock.calls.some(([, fields]) => {
      const f = fields as { action?: string; msgId?: string } | undefined;
      return f?.action === 'baileys_drop_non_content' && f.msgId === id;
    });
  const creatorsTried = (): unknown[] => decryptEventResponse.mock.calls.map(([, ctx]) => ctx.eventCreatorJid);

  beforeEach(() => decryptEventResponse.mockClear());

  const oneToOne = [
    { id: 'RSVP-B', remoteJid: contact, fromMe: false },
    { id: 'EVENT1', remoteJid: selfLid, fromMe: true },
    contactPhone,
    contact,
  ] as const;
  const inGroup = [
    { id: 'RSVP-C', remoteJid: group, participant: author, fromMe: false },
    { id: 'ORIG1', remoteJid: group, fromMe: true },
    authorPhone,
    author,
  ] as const;
  it.each([
    ['in a 1:1 chat, its key naming this account', 'live', ...oneToOne],
    ['in a 1:1 chat, its key naming this account', 'handed back', ...oneToOne],
    ['in a group, its key naming the group and no participant', 'live', ...inGroup],
    ['in a group, its key naming the group and no participant', 'handed back', ...inGroup],
  ] as const)(
    "reads a contact's answer to the contact's own event %s by the stored event's author (%s)",
    async (_l, mode, key, eventKey, creator, responder) => {
      const run = setup();
      const message = rsvpOf(key, eventKey, creator, responder);
      // Handed back: kept because the library's read of the event failed, and read once the store answers.
      const kept = mode === 'handed back';
      if (kept) run.events.noteUnreadStoredMessage(message.message!.encEventResponseMessage!.eventCreationMessageKey!);

      run.upsert(message);
      if (kept) {
        await until(() => run.kept.length === 1, 'the RSVP to be kept');
        await run.handBack();
      } else await until(() => handled(run, key.id), 'the RSVP to be handled');

      expect(creatorsTried()).toEqual([creator]);
      expect(run.responded).toEqual([`${key.id} going`]);
    },
  );

  const fromUnmapped = (id: string) => ({
    id,
    remoteJid: group,
    participant: unmappedPhone,
    participantAlt: unmapped,
    fromMe: false,
  });
  it.each([
    [
      'names its poster by phone number, the stored event by both forms',
      fromUnmapped('RSVP-H'),
      { id: 'EVENT2', remoteJid: group, participant: unmappedPhone, fromMe: true },
    ],
    [
      'names its poster by phone number, the stored event by lid alone',
      fromUnmapped('RSVP-I'),
      { id: 'EVENT3', remoteJid: group, participant: unmappedPhone, fromMe: true },
    ],
    [
      'names the group and no participant, the stored event by both forms',
      fromUnmapped('RSVP-J'),
      { id: 'EVENT2', remoteJid: group, fromMe: true },
    ],
    [
      'names this account in a 1:1 chat, the stored event by both forms',
      { id: 'RSVP-K', remoteJid: unmappedPhone, remoteJidAlt: unmapped, fromMe: false },
      { id: 'EVENT4', remoteJid: self, fromMe: true },
    ],
  ])(
    "reads a contact's answer to the contact's own event whose key %s, the contact's lid mapping to nothing",
    async (_l, key, eventKey) => {
      const run = setup();
      // Sealed for the poster by phone number and for the responder as the library names the RSVP's author.
      run.upsert(rsvpOf(key, eventKey, unmappedPhone, unmapped));
      await until(() => handled(run, key.id), 'the RSVP to be handled');

      expect(run.responded).toEqual([`${key.id} going`]);
    },
  );

  // Baileys 7.1 reads the creator of an event whose key its sender calls fromMe as the account, and rewrites the key of
  // an RSVP another account sent to the account's side. An answer to an event this account posted is therefore the
  // library's to read, whoever answered and whatever chat the key names. A flush of its event buffer can hand the
  // RSVP's message over before the update that carries the answer.
  const ownEvent = [
    [
      'the account answering in a group, its key naming the account',
      { id: 'RSVP-D', remoteJid: group, fromMe: true },
      { id: 'OWN1', remoteJid: group, participant: self, fromMe: true },
      self,
    ],
    [
      'the account answering in a group, its key naming the group and no participant',
      { id: 'RSVP-G', remoteJid: group, fromMe: true },
      { id: 'OWN1', remoteJid: group, fromMe: true },
      self,
    ],
    [
      'the account answering in a 1:1 chat, its key naming the other party',
      { id: 'RSVP-E', remoteJid: contact, fromMe: true },
      { id: 'OWN2', remoteJid: contact, fromMe: true },
      self,
    ],
    [
      'a contact answering in a 1:1 chat, its key rewritten to name the contact',
      { id: 'RSVP-L', remoteJid: contact, fromMe: false },
      { id: 'OWN2', remoteJid: contact, fromMe: true, participant: '' },
      contactPhone,
    ],
    [
      'a contact answering in a group, its key naming the account',
      { id: 'RSVP-M', remoteJid: group, participant: author, fromMe: false },
      { id: 'OWN1', remoteJid: group, participant: self, fromMe: true },
      author,
    ],
  ] as const;
  it.each(
    ownEvent.flatMap(([label, ...rest]) => [
      [label, 'its message first', ...rest] as const,
      [label, 'the update first', ...rest] as const,
    ]),
  )(
    "leaves to the library an answer to the account's own event, %s, %s",
    async (_label, order, key, eventKey, responder) => {
      const run = setup();
      const message = rsvpOf(key, eventKey, self, responder);
      const update = () =>
        run.events.handleMessagesUpdate([
          {
            key: eventKey,
            update: {
              eventResponses: [
                {
                  eventResponseMessageKey: key,
                  senderTimestampMs: 1_786_000_000_500,
                  response: { response: 1, timestampMs: 1_786_000_000_500 },
                },
              ],
            },
          },
        ]);

      if (order === 'the update first') update();
      run.upsert(message);
      await until(() => handled(run, key.id), 'the RSVP to be handled');
      if (order === 'its message first') update();
      await until(() => run.responded.length > 0, 'the answer');
      for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));

      expect(run.responded).toEqual([`${key.id} going`]);
      expect(decryptEventResponse).not.toHaveBeenCalled();
    },
  );

  it("still reads, once handed back, a guest's answer to the account's own event kept for a failed read", async () => {
    const run = setup();
    const message = rsvpOf(
      { id: 'RSVP-F', remoteJid: group, participant: author, fromMe: false },
      { id: 'OWN1', remoteJid: group, participant: selfLid, fromMe: false },
      self,
      author,
    );
    run.events.noteUnreadStoredMessage(message.message!.encEventResponseMessage!.eventCreationMessageKey!);

    run.upsert(message);
    await until(() => run.kept.length === 1, 'the RSVP to be kept');
    await run.handBack();

    expect(creatorsTried()).toEqual([self]);
    expect(run.responded).toEqual(['RSVP-F going']);
  });

  it("still reads, once handed back, a contact's answer in a 1:1 chat to the account's own event kept for a failed read", async () => {
    const run = setup();
    // As Baileys 7.1 hands it over: the key rewritten to the account's side, naming the contact's chat.
    const message = rsvpOf(
      { id: 'RSVP-N', remoteJid: contact, fromMe: false },
      { id: 'OWN2', remoteJid: contact, fromMe: true, participant: '' },
      self,
      contact,
    );
    run.events.noteUnreadStoredMessage(message.message!.encEventResponseMessage!.eventCreationMessageKey!);

    run.upsert(message);
    await until(() => run.kept.length === 1, 'the RSVP to be kept');
    await run.handBack();

    expect(creatorsTried()).toEqual([self]);
    expect(run.responded).toEqual(['RSVP-N going']);
  });
});

describe('a change of the stored copy of a message the store refused', () => {
  const copyText = (run: ReturnType<typeof setup>) =>
    (run.stored.message as { conversation?: string } | null)?.conversation;
  /** Applies what the session kept, in the order it kept it, through the JSON form the journal holds. */
  const restore = async (run: ReturnType<typeof setup>, order = run.storedChanges): Promise<void> => {
    for (const { messageId, change } of order) {
      await run.events.restoreStoredChange(messageId, JSON.parse(JSON.stringify(change)) as StoredChange);
    }
  };

  it('keeps a delete, and blanks the copy once the store answers', async () => {
    const run = setup();
    run.store('fails');

    run.upsert(plainRevoke());
    await until(() => run.revoked.length === 1 && run.storedChanges.length === 1, 'the delete and its kept change');
    expect(run.storedChanges[0]).toMatchObject({ messageId: 'ORIG1', changeId: 'ENV-D', change: { kind: 'blank' } });
    expect(copyText(run)).toBe('old text');

    run.store('answers');
    await restore(run);

    expect(run.stored.message).toBeNull();
  });

  it('keeps an edit, and a delete wins over it in either order', async () => {
    for (const reversed of [false, true]) {
      const run = setup();
      run.store('fails');
      run.upsert(plainEdit('second edit'));
      await until(() => run.storedChanges.length === 1, 'the edit kept');
      run.upsert(plainRevoke());
      await until(() => run.storedChanges.length === 2, 'the delete kept');
      expect(run.storedChanges.map(kept => kept.change.kind)).toEqual(['text', 'blank']);

      run.store('answers');
      await restore(run, reversed ? [...run.storedChanges].reverse() : run.storedChanges);

      expect(run.stored.message).toBeNull();
    }
  });

  it('applies a kept edit to the copy once the store answers', async () => {
    const run = setup();
    run.store('fails');
    run.upsert(plainEdit('second edit'));
    await until(() => run.storedChanges.length === 1, 'the edit kept');

    run.store('answers');
    await restore(run);

    expect(copyText(run)).toBe('second edit');
  });

  it('keeps nothing of a change the store refused for a reason of its own', async () => {
    const run = setup();
    const constraint = Object.assign(new Error('CHECK constraint failed'), { code: 'SQLITE_CONSTRAINT_CHECK' });
    (run.events as unknown as { host: { updateStoredMessage: () => Promise<void> } }).host.updateStoredMessage = () =>
      Promise.reject(constraint);

    run.upsert(plainRevoke());
    await until(() => run.revoked.length === 1, 'the delete');
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));

    expect(run.storedChanges).toEqual([]);
  });

  it('keeps a change of a message whose copy is itself kept, to apply after that copy lands', async () => {
    const run = setup({ copyKept: true });
    run.store('empty');

    run.upsert(plainRevoke());
    await until(() => run.storedChanges.length === 1, 'the delete kept');

    expect(run.storedChanges[0].change.kind).toBe('blank');
  });
});

/**
 * A kept message is handed back to the session's engine once the store answers. A stop, a replaced connection or a
 * destroy can land while it is processed: one that lands before what it carries went out leaves it kept, for the next
 * engine to announce once; one that lands after it went out settles it, as keeping it would announce it twice; an
 * unlink settles it unannounced, as the session dropped what it kept for that account.
 */
describe('a kept message handed back while a teardown lands', () => {
  const vote = (): WAMessage => ({
    key: { id: 'VOTE-1', remoteJid: group, participant: author, fromMe: false },
    messageTimestamp: 1_786_000_400,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: 'POLL1', remoteJid: group, participant: author, fromMe: false },
        vote: { encPayload: Buffer.alloc(20, 1), encIv: Buffer.alloc(12, 2) },
      },
    },
  });
  /** Hands `msg` back to the engine of `run`, through the JSON form the session keeps it in. */
  const handBack = (run: ReturnType<typeof setup>, msg: WAMessage): Promise<boolean> =>
    run.events.redeliverInbound(revivedInbound(real, keptInboundRaw(real, msg)));
  const announced = (run: ReturnType<typeof setup>): string[] => [
    ...run.voted,
    ...run.edited,
    ...run.reacted,
    ...run.responded,
  ];
  // What follows a released read is microtasks alone: one turn of the loop has seen all of it.
  const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  it.each([
    ['a poll vote', vote, 'Yes'],
    ['an encrypted edit', edit, 'edited text'],
    ['an encrypted reaction', reaction, 'heart'],
  ] as const)(
    'keeps %s a stop cut once its target was read, for the next engine to announce once',
    async (_l, make, landed) => {
      const run = setup();
      const read = run.holdRead();
      const handing = handBack(run, make());
      await read.reached;

      run.events.fenceStoredWrites();

      // Answered at the stop, nothing having gone out: the session keeps it.
      expect(await handing).toBe(false);
      read.release();
      await turn();
      expect(announced(run)).toEqual([]);
      const next = setup();
      expect(await handBack(next, make())).toBe(true);
      expect(announced(next)).toEqual([landed]);
    },
  );

  it('keeps an RSVP a stop cut once its event was read, for the next engine to announce once', async () => {
    const run = setup();
    const read = run.holdRead();
    const handing = handBack(run, rsvp());
    await read.reached;

    run.events.fenceStoredWrites();
    read.release();
    const settled = await handing;

    expect(run.responded).toEqual([]);
    expect(settled).toBe(false);
    const next = setup();
    expect(await handBack(next, rsvp())).toBe(true);
    expect(next.responded).toEqual(['RSVP-A going']);
  });

  it.each([
    ['a poll vote', vote, 'getOnPollVote', 'Yes'],
    ['an encrypted edit', edit, 'getOnMessageEdited', 'edited text'],
    ['an encrypted reaction', reaction, 'getOnMessageReaction', 'heart'],
  ] as const)('settles %s a stop cut only after it went out, announced once', async (_l, make, callback, landed) => {
    const run = setup();
    const host = (run.events as unknown as { host: Record<string, () => (event: unknown) => void> }).host;
    const announce = host[callback]();
    // The stop lands as it goes out.
    host[callback] = () => event => {
      announce(event);
      run.events.fenceStoredWrites();
    };

    expect(await handBack(run, make())).toBe(true);
    expect(announced(run)).toEqual([landed]);
  });

  it.each([
    ['a poll vote', vote],
    ['an encrypted edit', edit],
  ] as const)('settles %s an unlink cut once its target was read, announcing nothing', async (_l, make) => {
    const run = setup();
    const read = run.holdRead();
    const handing = handBack(run, make());
    await read.reached;

    run.unlink();

    expect(await handing).toBe(true);
    read.release();
    await turn();
    expect(announced(run)).toEqual([]);
  });
});

describe('a kept change handed back while the message it changes is still being processed', () => {
  const pollMessage = (): WAMessage =>
    ({
      key: { id: 'POLL1', remoteJid: group, participant: author, fromMe: false },
      messageTimestamp: 1_786_000_010,
      message: {
        pollCreationMessage: { name: 'Lunch?', options: [{ optionName: 'Yes' }, { optionName: 'No' }] },
        messageContextInfo: { messageSecret: secret.toString('base64') },
      },
    }) as unknown as WAMessage;
  const original = (): WAMessage =>
    ({
      key: { id: 'ORIG1', remoteJid: group, participant: author, fromMe: false },
      messageTimestamp: 1_786_000_000,
      message: { conversation: 'old text', messageContextInfo: { messageSecret: secret.toString('base64') } },
    }) as unknown as WAMessage;
  const vote = (): WAMessage => ({
    key: { id: 'VOTE-1', remoteJid: group, participant: author, fromMe: false },
    messageTimestamp: 1_786_000_400,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: 'POLL1', remoteJid: group, participant: author, fromMe: false },
        vote: { encPayload: Buffer.alloc(20, 1), encIv: Buffer.alloc(12, 2) },
      },
    },
  });

  it.each([
    ['a poll vote', pollMessage, vote, 'voted', 'Yes'],
    ['an encrypted edit', original, edit, 'edited', 'edited text'],
  ] as const)(
    'answers false for %s, announcing nothing, and it goes out once on a later pass',
    async (_l, target, make, list, landed) => {
      const run = setup();
      // The message it changes arrives again and is held at its repeat check: it is still being processed.
      const read = run.holdRead();
      run.upsert(target());
      await read.reached;
      const handBack = (): Promise<boolean> =>
        run.events.redeliverInbound(revivedInbound(real, keptInboundRaw(real, make())));

      expect(await handBack()).toBe(false);
      expect(run[list]).toEqual([]);
      read.release();
      await until(
        () => !(run.events as unknown as { inboundInFlight: Map<string, unknown> }).inboundInFlight.size,
        'the message to be processed',
      );
      expect(run[list]).toEqual([]);
      expect(await handBack()).toBe(true);
      expect(run[list]).toEqual([landed]);
    },
  );
});

describe('a handed-back change whose engine leaves READY with no fence while its read is out', () => {
  const vote = (): WAMessage => ({
    key: { id: 'VOTE-1', remoteJid: group, participant: author, fromMe: false },
    messageTimestamp: 1_786_000_400,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: 'POLL1', remoteJid: group, participant: author, fromMe: false },
        vote: { encPayload: Buffer.alloc(20, 1), encIv: Buffer.alloc(12, 2) },
      },
    },
  });
  const handBack = (run: ReturnType<typeof setup>, msg: WAMessage): Promise<boolean> =>
    run.events.redeliverInbound(revivedInbound(real, keptInboundRaw(real, msg)));
  const announced = (run: ReturnType<typeof setup>): string[] => [
    ...run.voted,
    ...run.edited,
    ...run.reacted,
    ...run.responded,
  ];
  /** `setup()` with the adapter's readiness on its host, which the engine leaves on `leave()`. */
  const withReady = () => {
    const run = setup();
    const host = (run.events as unknown as { host: Record<string, unknown> }).host;
    let ready = true;
    host.isReady = () => ready;
    return { run, host, leave: () => (ready = false) };
  };

  it.each([
    ['an RSVP', rsvp],
    ['a poll vote', vote],
    ['an encrypted edit', edit],
    ['an encrypted reaction', reaction],
  ] as const)('%s: answers that it cannot run yet and announces nothing', async (_label, make) => {
    const { run, leave } = withReady();
    const read = run.holdRead();
    const handing = handBack(run, make());
    await read.reached;
    leave();
    read.release();

    expect(await handing).toBe(false);
    expect(announced(run)).toEqual([]);
  });

  it('an RSVP whose engine leaves READY during its second read (the event it answers) is held too', async () => {
    const { run, leave } = withReady();
    // The first read (the event's secret) answers at once; the second, for the event's chat and name, is held.
    const first = run.holdRead();
    const handing = handBack(run, rsvp());
    await first.reached;
    const second = run.holdRead();
    first.release();
    await second.reached;
    leave();
    second.release();

    expect(await handing).toBe(false);
    expect(announced(run)).toEqual([]);
  });

  it.each([
    ['an RSVP', rsvp, 'RSVP-A going'],
    ['a poll vote', vote, 'Yes'],
  ] as const)('%s handed back while READY throughout goes out once', async (_label, make, landed) => {
    const { run } = withReady();
    const read = run.holdRead();
    const handing = handBack(run, make());
    await read.reached;
    read.release();

    expect(await handing).toBe(true);
    expect(announced(run)).toEqual([landed]);
  });
});
