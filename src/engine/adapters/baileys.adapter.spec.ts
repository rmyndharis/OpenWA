import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as qrcode from 'qrcode';
import * as messagingModule from './baileys-messaging';
import { BaileysSessionStore } from './baileys-session-store';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { EngineRegistry } from '../engine-registry.service';
import { LidMapping } from '../identity/lid-mapping.entity';
import { LidMappingStoreService } from '../identity/lid-mapping-store.service';
import { Session } from '../../modules/session/entities/session.entity';
import { Message, MessageDirection } from '../../modules/message/entities/message.entity';
import { MessageProjector } from '../../modules/session/message-projector.service';
import { SessionLidResolver } from '../../modules/session/session-lid-resolver.service';
import { ChatScopeService } from '../../modules/auth/chat-scope.service';
import { ChatState } from './baileys-chat-state.entity';
import { ChatStateStoreService, type ChatStateValue } from './baileys-chat-state-store.service';

jest.mock('../../common/media/load-remote-media', () => ({
  ...jest.requireActual<object>('../../common/media/load-remote-media'),
  loadRemoteMediaBuffer: jest.fn(),
}));

// The probe runs a child process; its own spec drives the real one.
jest.mock('./baileys-audio-probe', () => ({
  describeAudio: jest.fn(() => Promise.resolve({ seconds: 0 })),
  describeVideo: jest.fn(() => Promise.resolve({ jpegThumbnail: null })),
}));

// A fake Baileys socket: an event emitter wearing the methods the adapter calls.
class FakeSock extends EventEmitter {
  public ev = {
    on: (event: string, handler: (arg: unknown) => void) => {
      this.emitter.on(event, handler);
    },
    // Mirrors the real Baileys typed event emitter, which exposes removeAllListeners(event).
    removeAllListeners: (event: string) => {
      this.emitter.removeAllListeners(event);
    },
    // Whether the event buffer is open, which holds the replay of an own app-state write until it flushes.
    isBuffering: jest.fn(() => false),
  };
  public emitter = new EventEmitter();
  // Baileys builds sock.user from creds.me, which logout() reads live: a fake set up as linked has both.
  get user(): { id: string; lid?: string; name?: string } | undefined {
    return this.authState.creds.me;
  }
  set user(user: { id: string; lid?: string; name?: string } | undefined) {
    this.authState.creds.me = user;
  }
  // Baileys' WebSocketClient; the lifecycle reads isOpen after an await to detect a drop in between,
  // and listens on it for an upgrade response that never became a WebSocket.
  public ws = Object.assign(new EventEmitter(), { isOpen: true, isConnecting: false });
  public requestPairingCode = jest.fn().mockResolvedValue('ABCD-EFGH');
  public end = jest.fn();
  public logout = jest.fn().mockResolvedValue(undefined);
  // IQ query surface used by logout(): sends a BinaryNode and resolves the tagged response.
  // Default returns a truthy IQ result (a successful acknowledgement) so tests that don't care can
  // just await logout(); individual tests override the implementation to simulate failure.
  public query = jest.fn().mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } });
  public generateMessageTag = jest.fn().mockReturnValue('TAG-1');
  public sendMessage = jest.fn();
  public onWhatsApp = jest.fn();
  public sendPresenceUpdate = jest.fn().mockResolvedValue(undefined);
  public groupFetchAllParticipating = jest.fn();
  public groupMetadata = jest.fn();
  public groupParticipantsUpdate = jest
    .fn()
    .mockResolvedValue([{ status: '200', jid: '628111@s.whatsapp.net', content: {} }]);
  public groupRequestParticipantsList = jest.fn();
  public groupRequestParticipantsUpdate = jest.fn();
  public groupUpdateSubject = jest.fn().mockResolvedValue(undefined);
  public groupUpdateDescription = jest.fn().mockResolvedValue(undefined);
  public groupInviteCode = jest.fn();
  public groupRevokeInvite = jest.fn();
  public groupAcceptInvite = jest.fn();
  public groupSettingUpdate = jest.fn().mockResolvedValue(undefined);
  public groupToggleEphemeral = jest.fn().mockResolvedValue(undefined);
  // Resolves with the relayed message's id.
  public relayMessage = jest.fn().mockResolvedValue('3EB0LABEL');
  // WhatsApp accepts every change unless a test answers otherwise.
  public waitForMessage = jest.fn().mockResolvedValue({ tag: 'ack', attrs: { class: 'message' } });
  public groupGetInviteInfo = jest.fn();
  public groupMemberAddMode = jest.fn().mockResolvedValue(undefined);
  public profilePictureUrl = jest.fn();
  public updateProfileName = jest.fn().mockResolvedValue(undefined);
  public updateProfileStatus = jest.fn().mockResolvedValue(undefined);
  public updateProfilePicture = jest.fn().mockResolvedValue(undefined);
  public removeProfilePicture = jest.fn().mockResolvedValue(undefined);
  public updateBlockStatus = jest.fn().mockResolvedValue(undefined);
  public addOrEditContact = jest.fn().mockResolvedValue(undefined);
  public removeContact = jest.fn().mockResolvedValue(undefined);
  public readMessages = jest.fn().mockResolvedValue(undefined);
  public chatModify = jest.fn().mockResolvedValue(undefined);
  public executeUSyncQuery = jest.fn().mockResolvedValue(undefined);
  public addChatLabel = jest.fn().mockResolvedValue(undefined);
  public addLabel = jest.fn().mockResolvedValue(undefined);
  public removeChatLabel = jest.fn().mockResolvedValue(undefined);
  public newsletterMetadata = jest.fn();
  public getCatalog = jest.fn();
  public getCollections = jest.fn();
  public newsletterFollow = jest.fn().mockResolvedValue(undefined);
  public newsletterCreate = jest.fn().mockResolvedValue({ id: 'c@newsletter', name: 'c' });
  public newsletterDelete = jest.fn().mockResolvedValue(undefined);
  public newsletterMute = jest.fn().mockResolvedValue(undefined);
  public newsletterUnmute = jest.fn().mockResolvedValue(undefined);
  public newsletterUnfollow = jest.fn().mockResolvedValue(undefined);
  public rejectCall = jest.fn().mockResolvedValue(undefined);
  public presenceSubscribe = jest.fn().mockResolvedValue(undefined);
  // Baileys answers this by emitting its own connection.update carrying the result, so the default
  // mirrors that: resolving alone proves nothing reached the adapter.
  public fetchAccountReachoutTimelock = jest.fn().mockResolvedValue({ isActive: false });
  public resyncAppState = jest.fn().mockResolvedValue(undefined);
  public waUploadToServer = jest.fn();
  public authState = {
    // A linked device's signed identity; a socket without it has no device to unlink.
    creds: {
      accountSyncCounter: 0,
      account: {},
      me: undefined as { id: string; lid?: string; name?: string } | undefined,
    },
    keys: { set: jest.fn().mockResolvedValue(undefined) },
  };
  public signalRepository: { lidMapping: { getLIDForPN: jest.Mock; getPNForLID?: jest.Mock } } | undefined;
  fire(event: string, arg: unknown): void {
    this.emitter.emit(event, arg);
  }
  resetEmitter(): void {
    this.emitter.removeAllListeners();
    this.ws.removeAllListeners();
  }
}

const fakeSock = new FakeSock();

/** WhatsApp's answer to a leave: an entry for the group, with an `error` when it turned the leave down. */
const leftGroup = (id: string, attrs: Record<string, string> = {}) => ({
  tag: 'iq',
  attrs: { type: 'result' },
  content: [{ tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id, ...attrs } }] }],
});

/** WhatsApp's answer to a create: the account under its LID, and everyone asked for, those not added with an `error`. */
const createdGroup = (...members: Array<string | Record<string, string>>) => ({
  tag: 'iq',
  attrs: { type: 'result' },
  content: [
    {
      tag: 'group',
      attrs: { id: '123-456', subject: 'G' },
      content: [
        { tag: 'participant', attrs: { jid: '999@lid', phone_number: '628999@s.whatsapp.net', type: 'superadmin' } },
        ...members.map(member => ({
          tag: 'participant',
          attrs: typeof member === 'string' ? { jid: member } : member,
        })),
      ],
    },
  ],
});
const saveCreds = jest.fn().mockResolvedValue(undefined);

// Real rendering, wrapped so a test can await the exact promise the lifecycle is waiting on.
jest.mock('qrcode', () => {
  const actual = jest.requireActual<typeof import('qrcode')>('qrcode');
  return { ...actual, toDataURL: jest.fn().mockImplementation(actual.toDataURL) };
});

// The auth store takes the loaded library as an argument; route it through the library mock's
// useMultiFileAuthState so the tests below keep controlling the auth state in one place.
jest.mock('./baileys-auth-store', () => ({
  ...jest.requireActual<typeof import('./baileys-auth-store')>('./baileys-auth-store'),
  useAtomicMultiFileAuthState: jest.fn((folder: string): unknown =>
    jest
      .requireMock<{ useMultiFileAuthState: (f: string) => unknown }>('@whiskeysockets/baileys')
      .useMultiFileAuthState(folder),
  ),
}));

jest.mock('@whiskeysockets/baileys', () => ({
  __esModule: true,
  default: jest.fn(() => {
    fakeSock.resetEmitter();
    return fakeSock;
  }),
  useMultiFileAuthState: jest.fn().mockResolvedValue({ state: { creds: {}, keys: {} }, saveCreds }),
  fetchLatestBaileysVersion: jest.fn().mockResolvedValue({ version: [2, 3000, 0] }),
  // Identity passthrough — the adapter wraps state.keys with this for session-store caching; tests
  // don't exercise the caching behavior itself, just need the real store object to flow through.
  makeCacheableSignalKeyStore: jest.fn((store: unknown) => store),
  USyncQuery: class {
    users: unknown[] = [];
    protocols: string[] = [];
    context = 'interactive';
    withLIDProtocol() {
      this.protocols.push('lid');
      return this;
    }
    withContext(context: string) {
      this.context = context;
      return this;
    }
    withUser(user: unknown) {
      this.users.push(user);
      return this;
    }
  },
  USyncUser: class {
    id?: string;
    withId(id: string) {
      this.id = id;
      return this;
    }
  },
  getContentType: jest.fn(() => 'conversation'),
  generateMessageIDV2: jest.fn(() => `3EB0CHANGE${Math.random()}`),
  // Plain JSON stands in for the library's Buffer-aware replacer and reviver.
  BufferJSON: { replacer: (_key: string, value: unknown) => value, reviver: (_key: string, value: unknown) => value },
  // What Baileys counts as unread: every message of these tests is real content, but for the protocol messages.
  isRealMessage: jest.fn(({ message }: { message?: { protocolMessage?: unknown } }) => !message?.protocolMessage),
  // The chat a message is filed under: its own, or the sender's for a broadcast list; without a device suffix.
  getChatId: jest.fn(
    ({ remoteJid, participant, fromMe }: { remoteJid: string; participant?: string; fromMe?: boolean }) =>
      remoteJid.endsWith('@broadcast') && remoteJid !== 'status@broadcast' && !fromMe ? participant : remoteJid,
  ),
  jidNormalizedUser: jest.fn((jid: string) => jid.replace(/:\d+@/, '@').replace('@c.us', '@s.whatsapp.net')),
  // The adapter now downloads via 'stream' mode, so resolve to an async-iterable of chunks (factory is
  // hoisted above imports, so this stays inline; tests override with the `streamOf` helper below).
  downloadMediaMessage: jest.fn(() =>
    Promise.resolve({
      // eslint-disable-next-line @typescript-eslint/require-await
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('IMGDATA');
      },
    }),
  ),
  // A custom preview's image is uploaded through this; the preview tests set what it resolves.
  prepareWAMessageMedia: jest.fn(),
  // Identity passthrough by default; individual tests may override to simulate unwrapping.
  normalizeMessageContent: jest.fn((c: unknown) => c),
  extractMessageContent: jest.fn((c: unknown) => c),
  // The pinned protocol node targets this JID; exported from the real module's WABinary surface.
  S_WHATSAPP_NET: '@s.whatsapp.net',
  ALL_WA_PATCH_NAMES: ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'],
  DisconnectReason: { loggedOut: 401, forbidden: 403, restartRequired: 515, connectionReplaced: 440 },
  proto: {
    Message: {
      ProtocolMessage: {
        Type: { REVOKE: 0, MESSAGE_EDIT: 14, GROUP_MEMBER_LABEL_CHANGE: 30 },
      },
      SecretEncryptedMessage: { SecretEncType: { UNKNOWN: 0, EVENT_EDIT: 1, MESSAGE_EDIT: 2 } },
      // A kept message's content is revived into the protocol's classes; plain objects stand in for them here.
      fromObject: (content: unknown) => content,
    },
    // namespace proto.PinInChat { enum Type } — WAProto/index.d.ts
    PinInChat: { Type: { UNKNOWN_TYPE: 0, PIN_FOR_ALL: 1, UNPIN_FOR_ALL: 2 } },
  },
}));

import { HttpsProxyAgent } from 'https-proxy-agent';
import { NotFoundException, BadRequestException, ForbiddenException, HttpException } from '@nestjs/common';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { Dispatcher1Wrapper } from 'undici';
import { BaileysAdapter, createProxyAgent } from './baileys.adapter';
import { BaileysEvents } from './baileys-events';
import {
  EditedMessage,
  DeliveryStatus,
  EngineStatus,
  EngineEventCallbacks,
  GroupEvent,
  IncomingCallEvent,
  IncomingMessage,
  InboundOutcome,
  StoredChatMessage,
} from '../interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { LoggerService } from '../../common/services/logger.service';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';
import { RecipientUnreachableError } from '../../common/errors/recipient-unreachable.error';
import { CallNotFoundError } from '../../common/errors/call-not-found.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { InvalidInviteCodeError } from '../../common/errors/invalid-invite-code.error';
import { GroupNotFoundError } from '../../common/errors/group-not-found.error';
import { ChannelNotFoundError } from '../../common/errors/channel-not-found.error';
import { ChatLabelsUnsupportedError } from '../../common/errors/chat-labels-unsupported.error';
import { Boom } from '@hapi/boom';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { LidNotMappedError } from '../../common/errors/lid-not-mapped.error';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';
import { markEngineSendFailure } from '../../common/errors/engine-send-failure';
import { EngineNotSentError, provesNothingSent, wasNeverWritten } from '../../common/errors/engine-not-sent.error';
import { sendFailureProvesNothingSent } from '../../modules/message/idempotency/run-idempotent-send';
import { loadRemoteMediaBuffer } from '../../common/media/load-remote-media';
import { describeAudio, describeVideo } from './baileys-audio-probe';
import * as safeLinkPreview from './safe-link-preview';
import sharp from 'sharp';
import { waitUntil } from '../../../test/helpers/wait-until';

const fakeStore = {
  put: jest.fn().mockResolvedValue(undefined),
  getMessage: jest.fn(),
  getMessages: jest.fn().mockResolvedValue([]),
  clearSession: jest.fn().mockResolvedValue(undefined),
  hideUpTo: jest.fn(),
  update: jest.fn().mockResolvedValue(undefined),
  remove: jest.fn().mockResolvedValue(undefined),
};

/** When the messages edited and deleted here were sent: WhatsApp applies no edit 20 minutes after that. */
const SENT_AT = Math.floor(Date.now() / 1000) - 600;

// clearAllMocks keeps implementations: a store lookup one test taught to return a message must not
// make a later fromMe delivery look like a re-delivered one (processInboundMessage drops those). The
// same goes for the shared sock and library mocks: a lid mapping, a group listing or a content type one
// describe set would otherwise leak into whichever describe runs next, so test order would decide results.
beforeEach(() => {
  fakeStore.getMessage.mockReset();
  fakeSock.signalRepository = undefined;
  fakeSock.executeUSyncQuery.mockReset().mockResolvedValue(undefined);
  fakeSock.onWhatsApp.mockReset().mockImplementation((jid: string) => Promise.resolve([{ jid, exists: true }]));
  fakeSock.groupFetchAllParticipating.mockReset();
  const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
  baileys.getContentType.mockReset().mockReturnValue('conversation');
  baileys.normalizeMessageContent.mockReset().mockImplementation((c: unknown) => c);
});

/** A fresh async-iterable stream of the given chunks (the shape `downloadMediaMessage('stream')` returns). */
function streamOf(...chunks: Buffer[]): AsyncIterable<Buffer> & { destroy: () => void } {
  return {
    // eslint-disable-next-line @typescript-eslint/require-await
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
    destroy: jest.fn(),
  };
}
/**
 * Baileys 7.1.1 `getContentType` (lib/Utils/messages.js), copied because the library is
 * ESM-only and mocked here: a key matches only when it is `conversation` or contains `Message`, and
 * senderKeyDistributionMessage is excluded by name.
 */
function realGetContentType(content?: Record<string, unknown>): string | undefined {
  return Object.keys(content ?? {}).find(
    k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage',
  );
}

// sessionId (name) and dbSessionId (Session.id UUID) are deliberately distinct here so assertions
// below prove auth-dir/logging use the name while messageStore (FK-bound) uses the UUID.
const newAdapter = (): BaileysAdapter =>
  new BaileysAdapter({
    sessionId: 'sess-1',
    dbSessionId: 'db-uuid-1',
    authDir: './data/baileys',
    messageStore: fakeStore,
  });

const noopCallbacks = (over: Partial<EngineEventCallbacks> = {}): EngineEventCallbacks => over;

/** The attempt number and delay of each reported reconnect; the close context that rides along has its own tests. */
const scheduledReconnects = (onReconnecting: jest.Mock): unknown[][] =>
  onReconnecting.mock.calls.map(call => (call as unknown[]).slice(0, 2));

// A real 1x1 PNG, and a small SVG: the picture writes read the header of what they upload, so bytes that
// are no image are refused before they reach the socket.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>',
);

/**
 * Every text send now carries send-options, because that is how the SSRF-safe preview generator
 * replaces the library's own (see safe-link-preview.ts). Matching on the shape rather than
 * `expect.anything()` keeps the assertion honest: the options object disappearing would mean
 * Baileys' vulnerable generator became reachable again.
 */
const safeSendOptions = (): unknown =>
  expect.objectContaining({ getUrlInfo: expect.any(Function) as unknown }) as unknown;

/** The upload option every send hands the library, so a failed upload is known to have sent nothing. */
const uploadOption = (): unknown => ({ upload: expect.any(Function) as unknown });
/** The same for a reaction, edit, delete, pin or vote, which goes out under an id chosen ahead. */
const changeOption = (): unknown => ({
  messageId: expect.stringMatching(/^3EB0CHANGE/) as string,
  upload: expect.any(Function) as unknown,
});

function firstEditedMessage(callback: jest.Mock): EditedMessage {
  const calls = callback.mock.calls as Array<[EditedMessage]>;
  const first = calls[0];
  if (!first) throw new Error('Expected an edited-message callback');
  return first[0];
}

describe('BaileysAdapter lifecycle & status', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.ws.isOpen = true;
    fakeSock.resetEmitter(); // drop listeners from previous test's initialize()
    jest.clearAllMocks();
  });

  it('starts DISCONNECTED', () => {
    expect(newAdapter().getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('renders the QR to a PNG data URL and moves to QR_READY on a connection.update with a qr', async () => {
    // QR rendering (qrcode.toDataURL) is async, so await the real completion signal — the onQRCode
    // callback — rather than guessing tick counts.
    let resolveQr!: (url: string) => void;
    const qrPublished = new Promise<string>(resolve => {
      resolveQr = resolve;
    });
    const onQRCode = jest.fn((url: string) => resolveQr(url));
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onQRCode }));
    fakeSock.fire('connection.update', { qr: 'QR-STRING' });

    const rendered = await qrPublished;
    // The dashboard renders <img src={qrCode}>, so engines must emit a data URL, not the raw ref.
    expect(rendered).toMatch(/^data:image\/png;base64,/);
    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
    expect(adapter.getQRCode()).toBe(rendered);
  });

  it('blocks SVG decoding before the engine starts, whichever route reaches sharp first', async () => {
    // Sticker conversion and the thumbnail of every outbound image share one process-wide decoder, so the
    // block cannot wait for the first sticker, and it has to be in place before the socket exists.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const block = jest.spyOn(messagingModule, 'blockSvgDecoding').mockResolvedValue(undefined);
    try {
      await newAdapter().initialize(noopCallbacks({}));
      expect(block).toHaveBeenCalledTimes(1);
      expect(makeWASocket).toHaveBeenCalled();
      expect(block.mock.invocationCallOrder[0]).toBeLessThan(makeWASocket.mock.invocationCallOrder[0]);
    } finally {
      block.mockRestore();
    }
  });

  it('captures phone/pushName and fires onReady on connection open', async () => {
    const onReady = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onReady }));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(adapter.getPhoneNumber()).toBe('628999');
    expect(adapter.getPushName()).toBe('Me');
    expect(onReady).toHaveBeenCalledWith('628999', 'Me');
  });

  it('takes the push name on connection open from the live credentials, not the copy the socket was built with', async () => {
    const onReady = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onReady }));
    fakeSock.authState.creds.me = { id: '628999:12@s.whatsapp.net', name: 'Synced Name' };
    // Baileys copies creds.me into sock.user when it builds the socket, before a new link's name syncs.
    Object.defineProperty(fakeSock, 'user', { configurable: true, value: { id: '628999:12@s.whatsapp.net' } });
    try {
      fakeSock.fire('connection.update', { connection: 'open' });
      expect(adapter.getPushName()).toBe('Synced Name');
      expect(onReady).toHaveBeenCalledWith('628999', 'Synced Name');
    } finally {
      delete (fakeSock as { user?: unknown }).user;
    }
  });

  it('answers a decryption retry only with a stored message from the chat that asks for it', async () => {
    await newAdapter().initialize(noopCallbacks({}));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const [[{ getMessage }]] = makeWASocket.mock.calls as Array<
      [{ getMessage: (key: { remoteJid?: string; id?: string }) => Promise<unknown> }]
    >;
    const content = { conversation: 'hi' };
    fakeStore.getMessage.mockResolvedValue({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'M1' },
      message: content,
    });

    await expect(getMessage({ remoteJid: '628111@s.whatsapp.net', id: 'M1' })).resolves.toBe(content);
    await expect(getMessage({ remoteJid: '628222@s.whatsapp.net', id: 'M1' })).resolves.toBeUndefined();
    await expect(getMessage({ remoteJid: '120363000@g.us', id: 'M1' })).resolves.toBeUndefined();
    // A lid the session cannot map may be that same chat, so the retry is still answered.
    await expect(getMessage({ remoteJid: '99887766@lid', id: 'M1' })).resolves.toBe(content);
  });

  it("compares a retry from a lid the session cannot map through Baileys' own lid mapping", async () => {
    await newAdapter().initialize(noopCallbacks({}));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const [[{ getMessage }]] = makeWASocket.mock.calls as Array<
      [{ getMessage: (key: { remoteJid?: string; id?: string }) => Promise<unknown> }]
    >;
    const content = { conversation: 'hi' };
    fakeStore.getMessage.mockResolvedValue({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'M1' },
      message: content,
    });
    // Baileys answers with a device-qualified phone jid, or null when it has no mapping either.
    const known: Record<string, string> = {
      '99887766': '628222:0@s.whatsapp.net',
      '11223344': '628111:3@s.whatsapp.net',
    };
    const getPNForLID = jest.fn((lid: string) => Promise.resolve(known[lid.split(/[:@]/)[0]] ?? null));
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn(), getPNForLID } };
    try {
      await expect(getMessage({ remoteJid: '99887766:3@lid', id: 'M1' })).resolves.toBeUndefined();
      expect(getPNForLID).toHaveBeenCalledWith('99887766:3@lid');
      await expect(getMessage({ remoteJid: '11223344@lid', id: 'M1' })).resolves.toBe(content);
      // Neither the session nor Baileys can map it: it may be the same chat, so it is still answered.
      await expect(getMessage({ remoteJid: '55667788@lid', id: 'M1' })).resolves.toBe(content);
    } finally {
      fakeSock.signalRepository = undefined;
    }
  });

  it('refuses a lookup from another phone number chat for a message received under a lid with its sender phone', async () => {
    await newAdapter().initialize(noopCallbacks({}));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const [[{ getMessage }]] = makeWASocket.mock.calls as Array<
      [{ getMessage: (key: { remoteJid?: string; id?: string; fromMe?: boolean }) => Promise<unknown> }]
    >;
    const content = { conversation: 'private' };
    fakeStore.getMessage.mockResolvedValue({
      key: { remoteJid: '44556677@lid', remoteJidAlt: '628444@s.whatsapp.net', fromMe: false, id: 'M2' },
      message: content,
    });

    // A poll or an event somebody else posted, named by a vote or an RSVP: read from its own chat only.
    await expect(getMessage({ remoteJid: '628555@s.whatsapp.net', fromMe: false, id: 'M2' })).resolves.toBeUndefined();
    await expect(getMessage({ remoteJid: '628444@s.whatsapp.net', fromMe: false, id: 'M2' })).resolves.toBe(content);
  });

  it('never answers a retry with a message the account received, even from its own chat', async () => {
    await newAdapter().initialize(noopCallbacks({}));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const [[{ getMessage }]] = makeWASocket.mock.calls as Array<
      [
        {
          getMessage: (key: {
            remoteJid?: string;
            id?: string;
            fromMe?: boolean;
            participant?: string;
          }) => Promise<unknown>;
        },
      ]
    >;
    const content = { conversation: 'what a member wrote' };
    const group = '120363000@g.us';
    const author = '628111@s.whatsapp.net';
    const received = { key: { remoteJid: group, participant: author, fromMe: false, id: 'M3' }, message: content };

    // Baileys asks for a retried message as the account's own (fromMe), with the requester as participant.
    fakeStore.getMessage.mockResolvedValue(received);
    await expect(
      getMessage({ remoteJid: group, fromMe: true, id: 'M3', participant: '628222@s.whatsapp.net' }),
    ).resolves.toBeUndefined();
    await expect(
      getMessage({ remoteJid: group, fromMe: true, id: 'M3', participant: author }),
    ).resolves.toBeUndefined();
    fakeStore.getMessage.mockResolvedValue({
      key: { remoteJid: author, fromMe: false, id: 'M4' },
      message: content,
    });
    await expect(
      getMessage({ remoteJid: author, fromMe: true, id: 'M4', participant: author }),
    ).resolves.toBeUndefined();

    // The same message is still read for a vote or an RSVP that names it as somebody else's.
    fakeStore.getMessage.mockResolvedValue(received);
    await expect(getMessage({ remoteJid: group, fromMe: false, id: 'M3', participant: author })).resolves.toBe(content);
    // And the account's own message still answers its retry.
    fakeStore.getMessage.mockResolvedValue({ key: { remoteJid: group, fromMe: true, id: 'M5' }, message: content });
    await expect(
      getMessage({ remoteJid: group, fromMe: true, id: 'M5', participant: '628222@s.whatsapp.net' }),
    ).resolves.toBe(content);
  });

  it("answers a retry by phone number for a phone-typed own message stored with the account's number beside the lid", async () => {
    await newAdapter().initialize(noopCallbacks({}));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const [[{ getMessage }]] = makeWASocket.mock.calls as Array<
      [{ getMessage: (key: { remoteJid?: string; id?: string }) => Promise<unknown> }]
    >;
    const content = { conversation: 'hi' };
    // On the account's own key Baileys files the sender's other id, the account's own number, as remoteJidAlt.
    fakeStore.getMessage.mockResolvedValue({
      key: { remoteJid: '44556677@lid', remoteJidAlt: '628999@s.whatsapp.net', fromMe: true, id: 'M1' },
      message: content,
    });

    await expect(getMessage({ remoteJid: '628444@s.whatsapp.net', id: 'M1' })).resolves.toBe(content);
  });

  it("answers an RSVP's lookup of the account's own 1:1 event under the account's own jid", async () => {
    await newAdapter().initialize(noopCallbacks({}));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    const [[{ getMessage }]] = makeWASocket.mock.calls as Array<
      [{ getMessage: (key: { remoteJid?: string; id?: string }) => Promise<unknown> }]
    >;
    const content = { eventMessage: { name: 'Game night' } };
    const own = { key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'EVT1' }, message: content };
    fakeSock.user = { id: '628999:12@s.whatsapp.net', lid: '99887766:12@lid', name: 'Me' };
    try {
      // The guest names the event's chat as they see it: this account, by phone number or by lid.
      fakeStore.getMessage.mockResolvedValue(own);
      await expect(getMessage({ remoteJid: '628999@s.whatsapp.net', id: 'EVT1' })).resolves.toBe(content);
      await expect(getMessage({ remoteJid: '99887766@lid', id: 'EVT1' })).resolves.toBe(content);
      // Only the account's own 1:1 messages: a received one or a group one still needs its own chat.
      fakeStore.getMessage.mockResolvedValue({ ...own, key: { ...own.key, fromMe: false } });
      await expect(getMessage({ remoteJid: '628999@s.whatsapp.net', id: 'EVT1' })).resolves.toBeUndefined();
      fakeStore.getMessage.mockResolvedValue({ ...own, key: { ...own.key, remoteJid: '120363000@g.us' } });
      await expect(getMessage({ remoteJid: '628999@s.whatsapp.net', id: 'EVT1' })).resolves.toBeUndefined();
    } finally {
      fakeSock.user = undefined;
    }
  });

  it('on a logged-out close: DISCONNECTED, onDisconnected, and NO reconnect', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const onDisconnected = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({ onDisconnected }));
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
      makeWASocket.mockClear();
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      // The status/socket teardown is synchronous; onDisconnected fires only after the deferred auth
      // removal settles (see handleRemoteLoggedOut).
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      await new Promise(r => setImmediate(r));
      expect(onDisconnected).toHaveBeenCalledWith('logged out');
      expect(makeWASocket).not.toHaveBeenCalled(); // no reconnect
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a logged-out close: drops what the session keeps for the store before it clears the store', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const order: string[] = [];
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({ onStoredAccountCleared: () => order.push('dropped') }));
      fakeStore.clearSession.mockImplementationOnce(() => {
        order.push('cleared');
        return Promise.resolve();
      });
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await new Promise(r => setImmediate(r));
      expect(order).toEqual(['dropped', 'cleared']);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a logged-out close: keeps no copy the database refused while the clear waited for its write', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
      const onStoredCopyRefused = jest.fn();
      let loggedOut!: () => void;
      const unlinked = new Promise<void>(resolve => (loggedOut = resolve));
      const adapter = newAdapter();
      await adapter.initialize(
        noopCallbacks({ onMessage: jest.fn(), onStoredCopyRefused, onDisconnected: () => loggedOut() }),
      );
      fakeSock.fire('connection.update', { connection: 'open' });
      // The old account receives M1; the write of its copy is still out when WhatsApp unlinks the device.
      let refuse!: (error: Error) => void;
      let put!: Promise<void>;
      const writing = new Promise<void>(reached =>
        fakeStore.put.mockImplementationOnce(() => {
          reached();
          return (put = new Promise<void>((_resolve, reject) => (refuse = reject)));
        }),
      );
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
            message: { conversation: 'text of the old account' },
            messageTimestamp: 1700000000,
          },
        ],
      });
      await writing;
      // The store's clear waits for the writes in flight; the database refuses that one meanwhile.
      fakeStore.clearSession.mockImplementationOnce(async () => {
        refuse(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }));
        await put.catch(() => undefined);
      });

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await unlinked;

      expect(onStoredCopyRefused).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a plain disconnect: still keeps a copy the database refused while the socket was torn down', async () => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    const onStoredCopyRefused = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onMessage: jest.fn(), onStoredCopyRefused }));
    fakeSock.fire('connection.update', { connection: 'open' });
    let refuse!: (error: Error) => void;
    let put!: Promise<void>;
    const writing = new Promise<void>(reached =>
      fakeStore.put.mockImplementationOnce(() => {
        reached();
        return (put = new Promise<void>((_resolve, reject) => (refuse = reject)));
      }),
    );
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
          message: { conversation: 'text of the linked account' },
          messageTimestamp: 1700000000,
        },
      ],
    });
    await writing;

    // A stop is no unlink: the account stays linked, and its copy is written once the database answers.
    await adapter.disconnect();
    refuse(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }));
    await put.catch(() => undefined);

    expect(onStoredCopyRefused.mock.calls).toEqual([[expect.objectContaining({ messageId: 'M1' })]]);
  });

  it('on a logged-out close: keeps a clear of the stored messages the database refused, up to the unlink', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const onStoredAccountWipeRefused = jest.fn();
      await newAdapter().initialize(noopCallbacks({ onStoredAccountWipeRefused }));
      fakeStore.clearSession.mockRejectedValueOnce(
        Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
      );
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));

      // The first try clears everything, as an unlink always did; what it could not clear is hidden up to now.
      expect(fakeStore.clearSession.mock.calls).toEqual([['db-uuid-1']]);
      expect(onStoredAccountWipeRefused).toHaveBeenCalledTimes(1);
      const [[{ raw }]] = onStoredAccountWipeRefused.mock.calls as Array<[{ raw: string }]>;
      const cutoff = new Date((JSON.parse(raw) as { before: string }).before);
      expect(fakeStore.hideUpTo).toHaveBeenCalledWith('db-uuid-1', cutoff);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a logged-out close: clears the stored messages, as an API logout does', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const onDisconnected = jest.fn();
      const onStoredAccountWipeRefused = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({ onDisconnected, onStoredAccountWipeRefused }));
      fakeStore.clearSession.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await new Promise(r => setImmediate(r));
      expect(fakeStore.clearSession).toHaveBeenCalledWith('db-uuid-1');
      // A store failure does not turn the unlink into a failed cleanup.
      expect(onDisconnected).toHaveBeenCalledWith('logged out');
      // Nor is a failure of its own kept to run again: only a database that cannot answer is.
      expect(onStoredAccountWipeRefused).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a logged-out close: clears the on-disk auth dir so a fresh connect shows a new QR', async () => {
    // Root cause of the "QR never appears after logout" bug: the now-invalid multi-file auth dir was
    // left on disk, so the next connect() reloaded the dead creds and Baileys retried them instead of
    // emitting a QR. A terminal loggedOut MUST wipe the auth dir.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await new Promise(r => setImmediate(r)); // let the fire-and-forget clearAuthState() settle
      expect(rmSpy).toHaveBeenCalledWith(
        path.join('./data/baileys', 'sess-1'),
        expect.objectContaining({ recursive: true, force: true }),
      );
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a logged-out close: moves DISCONNECTED synchronously, registers the teardown, fires onDisconnected only after the rm resolves', async () => {
    // The WhatsApp-originated cleanup runs as an awaited async helper. The status/socket/live-call
    // teardown must land SYNCHRONOUSLY before any await so the watchdog never processes a READY socket
    // that is already dead; onCredentialTeardownStarted must register the cleanup promise; and
    // onDisconnected fires only after the strict auth removal succeeds.
    let releaseRm!: () => void;
    const rmPromise = new Promise<void>(res => {
      releaseRm = res;
    });
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockReturnValue(rmPromise);
    const onCredentialTeardownStarted = jest.fn((op: Promise<void>) => {
      void op.catch(() => undefined);
    });
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    try {
      const adapter = newAdapter();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
      await adapter.initialize(noopCallbacks({ onCredentialTeardownStarted, onDisconnected, onError }));
      makeWASocket.mockClear(); // only count makeWASocket calls originating from the logged-out path

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });

      // SYNCHRONOUSLY (before the deferred rm settles): DISCONNECTED, socket nulled, live calls clear.
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect((adapter as unknown as { sock: unknown }).sock).toBeNull();
      expect(onCredentialTeardownStarted).toHaveBeenCalledTimes(1);
      // The registered argument is the same promise the adapter is about to await.
      const registeredOp = onCredentialTeardownStarted.mock.calls[0][0];
      expect(typeof registeredOp.then).toBe('function');
      expect(makeWASocket).not.toHaveBeenCalled(); // no reconnect scheduled
      // onDisconnected has NOT fired yet — the rm is still pending.
      expect(onDisconnected).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();

      releaseRm();
      await new Promise(r => setImmediate(r)); // let the awaited helper settle

      expect(rmSpy).toHaveBeenCalledWith(
        path.join('./data/baileys', 'sess-1'),
        expect.objectContaining({ recursive: true, force: true }),
      );
      expect(onDisconnected).toHaveBeenCalledWith('logged out');
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED); // still DISCONNECTED on success
      expect(onError).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('on a logged-out close: a failed auth removal becomes terminal FAILED + onError (NOT disconnected/reconnect)', async () => {
    // A clearAuthState() that rethrows must surface as a terminal error so the operator learns the
    // credentials did not actually get wiped. It must not look like a clean disconnect or schedule a
    // reconnect with known-invalid auth.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('disk error'));
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    try {
      const adapter = newAdapter();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
      await adapter.initialize(noopCallbacks({ onDisconnected, onError }));
      makeWASocket.mockClear(); // only count makeWASocket calls originating from the logged-out path

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await new Promise(r => setImmediate(r)); // let the awaited helper settle on the rejection

      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('disk error'));
      expect(onDisconnected).not.toHaveBeenCalled(); // success path did not run
      expect(makeWASocket).not.toHaveBeenCalled(); // no reconnect
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('logout() clears the on-disk auth dir only AFTER an IQ result acknowledges the unlink', async () => {
    // 200 = engine-native unlink completed AND required local credential cleanup completed. The auth
    // dir must be removed only after a valid IQ response; removing it earlier would leave the device
    // linked server-side with no local credentials to retry with.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };

      await adapter.logout();

      // remove-companion-device IQ went out through query() with the pinned protocol node and the
      // 8s acknowledgement timeout. Auth dir removal happened only after the truthy IQ result.
      expect(fakeSock.query).toHaveBeenCalledTimes(1);
      const [node, timeoutMs] = fakeSock.query.mock.calls[0] as [
        {
          tag: string;
          attrs: { to: string; type: string; id: string; xmlns: string };
          content: Array<{ tag: string; attrs: { jid: string; reason: string } }>;
        },
        number,
      ];
      expect(node.tag).toBe('iq');
      expect(node.attrs).toEqual({
        to: '@s.whatsapp.net',
        type: 'set',
        id: 'TAG-1',
        xmlns: 'md',
      });
      expect(node.content).toEqual([
        { tag: 'remove-companion-device', attrs: { jid: '628999:12@s.whatsapp.net', reason: 'user_initiated' } },
      ]);
      expect(timeoutMs).toBe(8_000);
      expect(rmSpy).toHaveBeenCalledWith(
        path.join('./data/baileys', 'sess-1'),
        expect.objectContaining({ recursive: true, force: true }),
      );
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('logout() never calls sock.logout() — the IQ query is the unlink contract', async () => {
    // Baileys sock.logout() resolves on WebSocket write flush (NOT an IQ ack) and transmits nothing
    // when creds.me is unset, so it is intentionally NOT used.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };

      await adapter.logout();

      expect(fakeSock.logout).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  // Another number scanned the QR of a session bound to one: what the session stores is the bound account's.
  describe('logout() of a link the session refused', () => {
    it("unlinks the device and removes its credentials, keeping the session's stores and what it kept", async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onStoredAccountCleared = jest.fn();
        const onStoredAccountWipeRefused = jest.fn();
        const adapter = newAdapter();
        await adapter.initialize(noopCallbacks({ onStoredAccountCleared, onStoredAccountWipeRefused }));
        fakeSock.user = { id: '628777:3@s.whatsapp.net', name: 'Another number' };

        await adapter.logout({ refusedLink: true });

        expect(fakeSock.query).toHaveBeenCalledTimes(1);
        expect(rmSpy).toHaveBeenCalledWith(
          path.join('./data/baileys', 'sess-1'),
          expect.objectContaining({ recursive: true, force: true }),
        );
        expect(fakeStore.clearSession).not.toHaveBeenCalled();
        expect(onStoredAccountCleared).not.toHaveBeenCalled();
        expect(onStoredAccountWipeRefused).not.toHaveBeenCalled();
      } finally {
        rmSpy.mockRestore();
      }
    });

    /** A linked socket of the refused account, its unlink sent and its result held until `acknowledge`. */
    const unlinking = async (callbacks: EngineEventCallbacks) => {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks(callbacks));
      fakeSock.user = { id: '628777:3@s.whatsapp.net', name: 'Another number' };
      fakeSock.fire('connection.update', { connection: 'open' });
      let acknowledge!: () => void;
      fakeSock.query.mockImplementationOnce(
        () => new Promise(resolve => (acknowledge = () => resolve({ tag: 'iq', attrs: { type: 'result' } }))),
      );
      const loggingOut = adapter.logout({ refusedLink: true });
      return {
        loggingOut,
        acknowledge: async (): Promise<void> => {
          await waitUntil(() => fakeSock.query.mock.calls.length > 0);
          acknowledge();
          await loggingOut;
          // What a message or a close would set off is microtasks alone.
          await new Promise(resolve => setImmediate(resolve));
        },
      };
    };

    it("processes none of that account's messages while the unlink is out", async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onMessage = jest.fn();
        const run = await unlinking({ onMessage });

        // Stopped as the unlink begins: its offline messages, coming in now, reach nothing.
        expect(fakeSock.emitter.listenerCount('messages.upsert')).toBe(0);
        // Its credentials still follow their updates, should the unlink fail and be tried again.
        expect(fakeSock.emitter.listenerCount('creds.update')).toBe(1);
        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: [
            {
              key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'B-1' },
              message: { conversation: 'to the refused account' },
              messageTimestamp: 1700000000,
            },
          ],
        });
        await run.acknowledge();

        expect(fakeStore.put).not.toHaveBeenCalled();
        expect(onMessage).not.toHaveBeenCalled();
      } finally {
        rmSpy.mockRestore();
      }
    });

    it("runs no unlink of the session's stores for the close its unlink brings", async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onStoredAccountCleared = jest.fn();
        const run = await unlinking({ onStoredAccountCleared });

        // WhatsApp closes the socket for the unlink before the IQ result reaches it: a close the logout made intentional.
        fakeSock.fire('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 401 } } },
        });
        await run.acknowledge();

        expect(fakeStore.clearSession).not.toHaveBeenCalled();
        expect(onStoredAccountCleared).not.toHaveBeenCalled();
      } finally {
        rmSpy.mockRestore();
      }
    });

    it("removes its credentials even when WhatsApp does not acknowledge the unlink, keeping the session's stores", async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onStoredAccountCleared = jest.fn();
        const adapter = newAdapter();
        await adapter.initialize(noopCallbacks({ onStoredAccountCleared }));
        fakeSock.user = { id: '628777:3@s.whatsapp.net', name: 'Another number' };
        fakeSock.query.mockRejectedValueOnce(new Error('Timed Out'));

        await expect(adapter.logout({ refusedLink: true })).rejects.toThrow('Timed Out');

        // Kept, they would link that account again at the next start, and an unlink WhatsApp sent it later would clear
        // the session's stores, which are the bound account's.
        expect(rmSpy).toHaveBeenCalledWith(
          path.join('./data/baileys', 'sess-1'),
          expect.objectContaining({ recursive: true, force: true }),
        );
        expect(fakeStore.clearSession).not.toHaveBeenCalled();
        expect(onStoredAccountCleared).not.toHaveBeenCalled();
      } finally {
        rmSpy.mockRestore();
      }
    });

    it('leaves an API logout whose unlink WhatsApp did not acknowledge holding its credentials, to be tried again', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const adapter = newAdapter();
        await adapter.initialize(noopCallbacks({}));
        fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
        fakeSock.query.mockRejectedValueOnce(new Error('Timed Out'));

        await expect(adapter.logout()).rejects.toThrow('Timed Out');

        expect(rmSpy).not.toHaveBeenCalled();
        expect(fakeStore.clearSession).not.toHaveBeenCalled();
      } finally {
        rmSpy.mockRestore();
      }
    });

    it('leaves an API logout wiping the account it unlinks', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onStoredAccountCleared = jest.fn();
        const adapter = newAdapter();
        await adapter.initialize(noopCallbacks({ onStoredAccountCleared }));
        fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };

        await adapter.logout();

        expect(fakeStore.clearSession).toHaveBeenCalledWith('db-uuid-1');
        expect(onStoredAccountCleared).toHaveBeenCalledTimes(1);
      } finally {
        rmSpy.mockRestore();
      }
    });
  });

  it('logout() with missing companion identity rejects, sends nothing, preserves auth, and stops locally', async () => {
    // No creds.me.id → the unlink cannot be addressed. The promise must reject, query()/rm() must NOT
    // run, and the live socket must be torn down locally so no engine orphan remains. With no
    // quarantined credentials in the auth dir the session has no linked device, which is not an unlink left
    // incomplete (409, not 502).
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.user = undefined; // no linked companion identity
      (adapter as unknown as { sock: unknown }).sock = fakeSock;

      const outcome = adapter.logout();
      await expect(outcome).rejects.toBeInstanceOf(EngineNotReadyError);
      await expect(outcome).rejects.toThrow(/nothing to unlink/);

      expect(fakeSock.query).not.toHaveBeenCalled();
      expect(rmSpy).not.toHaveBeenCalled();
      // Failure still stops the socket locally: end() called, status DISCONNECTED, socket nulled.
      expect(fakeSock.end).toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect((adapter as unknown as { sock: unknown }).sock).toBeNull();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('logout() with an undefined IQ response rejects, preserves auth, and stops locally', async () => {
    // WhatsApp returned no result for the unlink request — completion requires a truthy response, so
    // this is an incomplete operation (502 at the service). Auth survives; the socket still dies.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
      fakeSock.query.mockResolvedValueOnce(undefined);

      await expect(adapter.logout()).rejects.toThrow(/did not acknowledge the unlink/i);

      expect(fakeSock.query).toHaveBeenCalledTimes(1);
      expect(rmSpy).not.toHaveBeenCalled();
      expect(fakeSock.end).toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect((adapter as unknown as { sock: unknown }).sock).toBeNull();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('logout() with a query rejection/timeout rejects, preserves auth, and stops locally', async () => {
    // A transport error or 8s timeout from query() is an incomplete operation. Auth must NOT be
    // removed (the link may still be valid server-side); the socket still ends locally.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
      fakeSock.query.mockRejectedValueOnce(new Error('Timed Out'));

      await expect(adapter.logout()).rejects.toThrow('Timed Out');

      expect(fakeSock.query).toHaveBeenCalledTimes(1);
      expect(rmSpy).not.toHaveBeenCalled();
      expect(fakeSock.end).toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect((adapter as unknown as { sock: unknown }).sock).toBeNull();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('logout() with an acknowledged IQ but fs.rm failure STILL rejects', async () => {
    // Completion requires auth dir removal too. Even after a valid IQ result, a failed credential
    // removal propagates (the operation is incomplete), so 200 is never reported.
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('disk full'));
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };

      await expect(adapter.logout()).rejects.toThrow('disk full');

      expect(fakeSock.query).toHaveBeenCalledTimes(1);
      expect(rmSpy).toHaveBeenCalledWith(
        path.join('./data/baileys', 'sess-1'),
        expect.objectContaining({ recursive: true, force: true }),
      );
    } finally {
      rmSpy.mockRestore();
    }
  });

  // With no socket the unlink cannot be sent, and an optional-chained call would resolve as though it
  // had been — reporting a confirmed unlink, writing the audit row, and wiping the credentials, all
  // while the device stayed linked server-side with nothing left to retry with. Reachable whenever the
  // socket is gone but the engine is still registered, e.g. inside a reconnect backoff.
  it('logout() rejects and keeps the on-disk auth dir when there is no socket at all', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({}));
      (adapter as unknown as { sock: unknown }).sock = null;

      await expect(adapter.logout()).rejects.toThrow(/no live whatsapp socket/i);
      expect(fakeSock.query).not.toHaveBeenCalled();
      expect(rmSpy).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  // A send that passed ensureReady() reads the socket again after its awaits (media fetch, quote lookup,
  // lid resolution); a stop or logout in between must surface as a 409, not a TypeError that feeds the
  // send breaker as an account failure.
  it('a socket torn down after the readiness check reads as not ready, not as a null socket', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    const host = (adapter as unknown as { messaging: { host: { getSocket(): unknown } } }).messaging.host;
    expect(host.getSocket()).toBe(fakeSock);
    (adapter as unknown as { sock: unknown }).sock = null;
    expect(() => host.getSocket()).toThrow(EngineNotReadyError);
  });

  it('on a recoverable close: reconnects (re-creates the socket) and does NOT fire onDisconnected', async () => {
    const onDisconnected = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onDisconnected }));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    makeWASocket.mockClear();

    // Reconnect is backoff-delayed (1 s + up to 1 s jitter on the first attempt): advance past the
    // worst-case delay with fake timers.
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
      jest.advanceTimersByTime(2_000);
      await new Promise(r => setImmediate(r)); // let the async connect() body reach makeWASocket
      expect(makeWASocket).toHaveBeenCalledTimes(1);
      expect(onDisconnected).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('on a recoverable close: forgets the replays it awaited of the socket that closed', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    const forget = jest.spyOn(
      (adapter as unknown as { sessionStore: { dropReadEchoes(): void } }).sessionStore,
      'dropReadEchoes',
    );
    forget.mockClear();

    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
      expect(forget).not.toHaveBeenCalled();
      jest.advanceTimersByTime(2_000);
      await new Promise(r => setImmediate(r)); // let the async connect() body reach makeWASocket
      expect(forget).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('on a recoverable close: reports the scheduled attempt through onReconnecting', async () => {
    // The only signal a consumer gets for an engine-internal retry loop: onDisconnected is
    // deliberately silent here and the status sits at INITIALIZING for the whole episode, so without
    // this callback an operator cannot tell a one-second blip from an hour-long outage.
    const onReconnecting = jest.fn();
    const onDisconnected = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onReconnecting, onDisconnected }));

    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
      expect(onDisconnected).not.toHaveBeenCalled();
      expect(onReconnecting).toHaveBeenCalledTimes(1);
      const [attempt, nextDelayMs] = onReconnecting.mock.calls[0] as [number, number];
      expect(attempt).toBe(1);
      // First attempt: the 1 s base plus up to 1 s of jitter.
      expect(nextDelayMs).toBeGreaterThanOrEqual(1_000);
      expect(nextDelayMs).toBeLessThan(2_000);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a duplicate close while a reconnect is already pending does not inflate the attempt count', async () => {
    // Baileys can emit more than one close per drop. The attempt number rides `lastError` and the
    // reconnect_loop alert cadence, so double-counting would report a loop that is not happening.
    const onReconnecting = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onReconnecting }));

    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const close = {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      };
      fakeSock.fire('connection.update', close);
      fakeSock.fire('connection.update', close);
      expect(onReconnecting).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('disconnect() ends the socket and does not reconnect', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    await adapter.disconnect();
    expect(fakeSock.end).toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('requestPairingCode throws EngineNotReadyError before initialize()', async () => {
    const adapter = newAdapter();
    await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  // The socket object exists from the moment makeWASocket returns, but its WebSocket is still
  // connecting: sending then makes Baileys throw a raw Boom 428 that surfaces as a 500.
  it('requestPairingCode throws EngineNotReadyError while the socket is still connecting', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
    expect(fakeSock.requestPairingCode).not.toHaveBeenCalled();
  });

  it('requestPairingCode delegates to the socket once a QR has been published', async () => {
    let resolveQr!: () => void;
    const qrPublished = new Promise<void>(resolve => {
      resolveQr = resolve;
    });
    const onQRCode = jest.fn(() => resolveQr());
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onQRCode }));
    fakeSock.fire('connection.update', { qr: 'QR-STRING' });
    await qrPublished;

    await expect(adapter.requestPairingCode('628999')).resolves.toBe('ABCD-EFGH');
    expect(fakeSock.requestPairingCode).toHaveBeenCalledWith('628999');
    // The request opens a five-minute window that only a teardown ends before it runs out.
    await adapter.disconnect();
  });

  /** Initialize and fire a QR update, resolving once the lifecycle has published it (rendering is async). */
  async function initializeAtQrReady(onQRCode: jest.Mock = jest.fn()): Promise<BaileysAdapter> {
    let resolveQr!: () => void;
    const qrPublished = new Promise<void>(resolve => {
      resolveQr = resolve;
    });
    const adapter = newAdapter();
    await adapter.initialize(
      noopCallbacks({
        onQRCode: (url: string) => {
          onQRCode(url);
          resolveQr();
        },
      }),
    );
    fakeSock.fire('connection.update', { qr: 'QR-STRING' });
    await qrPublished;
    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
    return adapter;
  }

  // Baileys emits its close update only after `await ws.close()` resolves, and ws parks a black-holed
  // socket in CLOSING for its 30 s close timeout, so QR_READY outlives the usable connection. Sending in
  // that window makes Baileys throw a raw Boom 428, which with no global exception filter surfaces as a
  // 500 instead of the documented 409, after it has already written creds.me and emitted creds.update.
  it('requestPairingCode rejects on a closing socket while the status still reads QR_READY', async () => {
    const adapter = await initializeAtQrReady();
    fakeSock.ws.isOpen = false; // ws.close() has run; the close event has not landed yet

    // The status is genuinely still QR_READY, so the rejection can only come from the liveness check.
    expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
    await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
    // Proves the library is never entered, so creds.me / creds.update / saveCreds never fire.
    expect(fakeSock.requestPairingCode).not.toHaveBeenCalled();
  });

  // The cached QR belongs to the socket that produced it: once the socket closes nothing can accept that
  // scan, so GET /qr must answer its documented 400 rather than 200 with a code that can never link.
  it.each([
    ['a transient close', 515, EngineStatus.INITIALIZING],
    ['a terminal close', 403, EngineStatus.FAILED],
  ])('drops the cached QR on %s', async (_label, statusCode, expected) => {
    const adapter = await initializeAtQrReady();
    expect(adapter.getQRCode()).not.toBeNull();
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode } } },
      });
      expect(adapter.getStatus()).toBe(expected);
      expect(adapter.getQRCode()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a drop after the QR was published moves the status off QR_READY, so requestPairingCode rejects again', async () => {
    const adapter = await initializeAtQrReady();
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
      expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
      await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
      expect(fakeSock.requestPairingCode).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('discards a QR that finished rendering after the socket dropped', async () => {
    const onQRCode = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onQRCode }));
    fakeSock.fire('connection.update', { qr: 'QR-STRING' });
    // The drop lands while the render is in flight: Baileys closes its WebSocket before it emits.
    fakeSock.ws.isOpen = false;
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    // The lifecycle's continuation was queued on this promise before ours, so it has run by now.
    await (qrcode.toDataURL as unknown as jest.Mock).mock.results[0].value;
    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
    expect(adapter.getQRCode()).toBeNull();
    expect(onQRCode).not.toHaveBeenCalled();
    await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
    await adapter.disconnect(); // clears the pending reconnect timer
  });

  it('moves to AUTHENTICATING and drops the QR once WhatsApp accepts the link, so a repeat pairing request rejects', async () => {
    const onQRCode = jest.fn();
    const adapter = await initializeAtQrReady(onQRCode);
    fakeSock.fire('connection.update', { isNewLogin: true, qr: undefined });
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(adapter.getQRCode()).toBeNull();
    await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
    expect(fakeSock.requestPairingCode).not.toHaveBeenCalled();

    // Baileys keeps rotating the QR until the socket ends; a refresh must not reopen the guard.
    fakeSock.fire('connection.update', { qr: 'QR-REFRESH' });
    expect(qrcode.toDataURL).toHaveBeenCalledTimes(1);
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(onQRCode).toHaveBeenCalledTimes(1);

    // WhatsApp then asks for a restart (515): INITIALIZING across the reconnect, READY on open.
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
      expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
    } finally {
      jest.useRealTimers();
    }
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  it('discards a QR whose render finished after WhatsApp accepted the link', async () => {
    const onQRCode = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onQRCode }));
    fakeSock.fire('connection.update', { qr: 'QR-STRING' });
    fakeSock.fire('connection.update', { isNewLogin: true, qr: undefined });
    await (qrcode.toDataURL as unknown as jest.Mock).mock.results[0].value;
    expect(adapter.getStatus()).toBe(EngineStatus.AUTHENTICATING);
    expect(adapter.getQRCode()).toBeNull();
    expect(onQRCode).not.toHaveBeenCalled();
    await expect(adapter.requestPairingCode('628999')).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('persists creds: subscribes saveCreds to creds.update', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.fire('creds.update', {});
    expect(saveCreds).toHaveBeenCalled();
  });

  // C2 — resurrect-after-stop race
  it('C2: disconnect() during in-flight connect does NOT assign a socket or reach READY', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      fetchLatestBaileysVersion: jest.Mock;
      default: jest.Mock;
    };

    // Make fetchLatestBaileysVersion block until we manually resolve it.
    let resolveVersion!: (v: { version: number[] }) => void;
    const versionPromise = new Promise<{ version: number[] }>(res => {
      resolveVersion = res;
    });
    baileys.fetchLatestBaileysVersion.mockReturnValueOnce(versionPromise);
    baileys.default.mockClear();

    const adapter = newAdapter();
    const initPromise = adapter.initialize(noopCallbacks({}));

    // While connect() is blocked waiting for fetchLatestBaileysVersion, call disconnect().
    await adapter.disconnect();

    // Now resolve the version fetch.
    resolveVersion({ version: [2, 3000, 0] });
    await initPromise.catch(() => undefined); // initialize() resolves regardless

    // The connect() body should have bailed out: no socket created, not READY.
    expect(baileys.default).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  // I5 — first-connect error surfacing
  it('I5: first connect failure → initialize() rejects, status FAILED, onError fired', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      useMultiFileAuthState: jest.Mock;
    };
    baileys.useMultiFileAuthState.mockRejectedValueOnce(new Error('network error'));

    const onError = jest.fn();
    const adapter = newAdapter();
    await expect(adapter.initialize(noopCallbacks({ onError }))).rejects.toThrow('network error');
    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith('network error');
  });

  // Teardown-before-initialize: the adapter is single-use once torn down. The intentionalClose latch
  // is set by disconnect()/destroy()/forceDestroy()/logout() and must NEVER be re-armed by a later
  // initialize() — otherwise a retired adapter opens a fresh socket no caller is tracking.
  describe('teardown-before-initialize (single-use adapter)', () => {
    const makeWASocket = (): jest.Mock =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;

    it.each([{ method: 'disconnect' as const }, { method: 'destroy' as const }, { method: 'forceDestroy' as const }])(
      '%s() before initialize() does not create a socket, and a later initialize() still does not',
      async ({ method }) => {
        makeWASocket().mockClear();
        const adapter = newAdapter();
        // A brand-new adapter has never connected: tearing it down must not touch the socket factory.
        await adapter[method]();
        expect(makeWASocket()).not.toHaveBeenCalled();
        expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);

        // The teardown latch must NOT be re-armed by initialize(): a retired adapter stays retired.
        makeWASocket().mockClear();
        await adapter.initialize(noopCallbacks({}));
        expect(makeWASocket()).not.toHaveBeenCalled();
      },
    );

    it('logout() before initialize() rejects (no socket) and a subsequent initialize() still does not make a socket', async () => {
      makeWASocket().mockClear();
      const adapter = newAdapter();
      // No socket was ever created, so the unlink cannot be sent.
      await expect(adapter.logout()).rejects.toThrow(/no live whatsapp socket/i);
      expect(makeWASocket()).not.toHaveBeenCalled();

      // The teardown latch set by logout() must hold: initialize() must not open a fresh socket on a
      // retired adapter.
      makeWASocket().mockClear();
      await adapter.initialize(noopCallbacks({}));
      expect(makeWASocket()).not.toHaveBeenCalled();
    });
  });
});

describe('BaileysAdapter reconnect policy — unlimited backoff (I4 hardening)', () => {
  const baileys = () =>
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    jest.requireMock('@whiskeysockets/baileys') as { default: jest.Mock; fetchLatestBaileysVersion: jest.Mock };

  const fireRecoverableClose = (): void => {
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
  };

  // Helper: initialize the adapter with REAL timers (loadLib uses dynamic import),
  // then hand the test an adapter ready for fake-timer-driven reconnect testing.
  const initWithRealTimers = async (over: Partial<EngineEventCallbacks> = {}): Promise<BaileysAdapter> => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks(over));
    return adapter;
  };

  afterEach(() => {
    // Ensure fake timers / Math.random spies are always cleaned up even if a test fails mid-way.
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('unlimited retry: closes beyond the old 5-attempt cap keep reconnecting, backoff capped at 60 s', async () => {
    const onError = jest.fn();
    const adapter = await initWithRealTimers({ onError });
    baileys().default.mockClear();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0); // deterministic delays (jitter = 0)

    // 7 recoverable drops — beyond the old MAX_RECONNECT_ATTEMPTS (5). Each close schedules a
    // reconnect; consecutive closes land 61 s apart, so the 5-min stability reset never trips
    // and the attempt counter climbs 1..7 (delays 1/2/4/8/16/32/60 s).
    for (let i = 0; i < 7; i++) {
      fireRecoverableClose();
      await jest.advanceTimersByTimeAsync(61_000); // covers any delay up to the 60 s cap
    }
    expect(baileys().default).toHaveBeenCalledTimes(7);

    // Attempt 8: 2^(8-1) s = 128 s would EXCEED the cap — the scheduled delay must be exactly 60 s
    // (advancing precisely 60 s fires the timer only when the cap held).
    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(baileys().default).toHaveBeenCalledTimes(8);

    // No FAILED, no terminal onError — the "reconnect attempts exhausted" path is gone entirely.
    expect(adapter.getStatus()).not.toBe(EngineStatus.FAILED);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a connection that drops right after opening keeps climbing the backoff (1 s, 2 s, 4 s)', async () => {
    const onReconnecting = jest.fn();
    const adapter = await initWithRealTimers({ onReconnecting });
    baileys().default.mockClear();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    // Each cycle opens, then drops at once: the open alone must not restart the counter.
    for (const delay of [1_000, 2_000, 4_000]) {
      fireRecoverableClose();
      await jest.advanceTimersByTimeAsync(delay);
      fakeSock.fire('connection.update', { connection: 'open' });
      expect(adapter.getStatus()).toBe(EngineStatus.READY);
    }
    expect(scheduledReconnects(onReconnecting)).toEqual([
      [1, 1_000],
      [2, 2_000],
      [3, 4_000],
    ]);
    expect(baileys().default).toHaveBeenCalledTimes(3);
  });

  it('a drop more than 5 minutes after the previous drop restarts a climbed backoff at attempt 1', async () => {
    const onReconnecting = jest.fn();
    await initWithRealTimers({ onReconnecting });
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(1_000);
    fakeSock.fire('connection.update', { connection: 'open' });
    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(2_000);
    fakeSock.fire('connection.update', { connection: 'open' });

    // The opens in between do not reset the counter, but a drop more than 5 minutes after the
    // previous one is a fresh incident: attempt 1 (1 s), not attempt 3.
    jest.setSystemTime(Date.now() + 5 * 60_000);
    fireRecoverableClose();
    expect(onReconnecting).toHaveBeenLastCalledWith(1, 1_000, expect.anything());
  });

  it('stability reset: a close >5 min after the previous close restarts the backoff at attempt 1', async () => {
    await initWithRealTimers({});
    baileys().default.mockClear();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    // First drop → attempt 1 (1 s); the reconnect succeeds but no 'open' arrives, so the counter
    // stays at 1 — only the stability window can clear it.
    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(baileys().default).toHaveBeenCalledTimes(1);

    // Jump the clock past the 5-minute stability window without running timers (none are pending).
    jest.setSystemTime(Date.now() + 6 * 60_000);

    // A healthy-then-dropped connection must not inherit the old counter: attempt 1 (1 s), not
    // attempt 2 (2 s) — 1.5 s settles it.
    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(1_500);
    expect(baileys().default).toHaveBeenCalledTimes(2);
  });

  it('duplicate close while a reconnect timer is pending does NOT burn an attempt', async () => {
    await initWithRealTimers({});
    baileys().default.mockClear();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    // Close #1 schedules attempt 1 (1 s); the duplicate close must be ignored WITHOUT incrementing.
    fireRecoverableClose();
    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(baileys().default).toHaveBeenCalledTimes(1);

    // The next close must therefore schedule attempt 2 (2 s) — not attempt 3 (4 s), which is what
    // a burned duplicate increment would produce. 2.5 s settles it.
    fireRecoverableClose();
    await jest.advanceTimersByTimeAsync(2_500);
    expect(baileys().default).toHaveBeenCalledTimes(2);
  });

  it('a connect() failure inside an attempt schedules the NEXT attempt (no FAILED, no onError)', async () => {
    const onError = jest.fn();
    const adapter = await initWithRealTimers({ onError });
    baileys().default.mockClear();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    // The first reconnect attempt fails inside connect() (e.g. fetchLatestBaileysVersion offline).
    baileys().fetchLatestBaileysVersion.mockRejectedValueOnce(new Error('network down'));

    fireRecoverableClose(); // attempt 1 (1 s)
    await jest.advanceTimersByTimeAsync(1_000); // attempt 1 runs and FAILS → must schedule attempt 2 (2 s)
    expect(adapter.getStatus()).not.toBe(EngineStatus.FAILED);
    expect(onError).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(2_000); // attempt 2 runs and succeeds
    expect(baileys().default).toHaveBeenCalledTimes(1); // one socket from the successful retry
    expect(adapter.getStatus()).not.toBe(EngineStatus.FAILED);
    expect(onError).not.toHaveBeenCalled();
  });

  it('440 connectionReplaced is terminal: FAILED + onError, NO reconnect, auth NOT cleared', async () => {
    const onError = jest.fn();
    const adapter = await initWithRealTimers({ onError });
    baileys().default.mockClear();
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      jest.useFakeTimers();

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 440 } } },
      });
      await jest.runAllTimersAsync(); // would run any scheduled reconnect — none must be scheduled

      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('Connection replaced by another instance (440)'));
      expect(baileys().default).not.toHaveBeenCalled(); // no reconnect — would fight the other instance
      expect(rmSpy).not.toHaveBeenCalled(); // auth survives — unlike loggedOut, the link is still valid
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('403 forbidden is terminal: FAILED + onError, NO reconnect, auth NOT cleared', async () => {
    const onError = jest.fn();
    const adapter = await initWithRealTimers({ onError });
    baileys().default.mockClear();
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      jest.useFakeTimers();

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 403 } } },
      });
      await jest.runAllTimersAsync(); // would run any scheduled reconnect — none must be scheduled

      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('Account rejected by WhatsApp (403)'));
      expect(baileys().default).not.toHaveBeenCalled(); // no reconnect — account is banned/blocked
      expect(rmSpy).not.toHaveBeenCalled(); // auth survives — account-level refusal, not dead creds
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('a recoverable close after disconnect() (intentionalClose) does NOT schedule a reconnect', async () => {
    const adapter = await initWithRealTimers({});
    baileys().default.mockClear();

    jest.useFakeTimers();

    await adapter.disconnect();
    // Fire a close event after intentional disconnect — must be ignored entirely
    fireRecoverableClose();
    await jest.runAllTimersAsync();

    expect(baileys().default).not.toHaveBeenCalled();
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
  });

  it('backoff timers are used — first reconnect is delayed ~1 s (not immediate)', async () => {
    await initWithRealTimers({});
    baileys().default.mockClear();

    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0); // deterministic delay: exactly 1 s

    // First drop: should schedule at delay = 1000 ms (2^0 * 1000)
    fireRecoverableClose();

    // Advance only 500 ms — connect should NOT have been called yet
    jest.advanceTimersByTime(500);
    await new Promise<void>(r => setImmediate(r));
    expect(baileys().default).not.toHaveBeenCalled();

    // Advance remaining 500 ms → timer fires → connect() is invoked
    jest.advanceTimersByTime(500);
    await new Promise<void>(r => setImmediate(r));
    expect(baileys().default).toHaveBeenCalledTimes(1);
  });

  const fireClose = (statusCode: number, message?: string): void => {
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { message, output: { statusCode } } },
    });
  };

  // The Boom Baileys ends an unscanned socket with (Socket/socket.js, genPairQR).
  const QR_REFS_ENDED = 'QR refs attempts ended';

  /**
   * Deliver a QR on the current socket and wait for the lifecycle to publish it. The PNG encode is
   * stubbed for this one render: these tests count reconnects, not pixels, and a real encode per QR
   * made a many-window case slow enough to time out on a loaded machine.
   */
  const showQr = async (qr: string): Promise<void> => {
    (qrcode.toDataURL as unknown as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve(`data:image/png;base64,${qr}`),
    );
    fakeSock.fire('connection.update', { connection: 'connecting' });
    fakeSock.fire('connection.update', { qr });
    await (qrcode.toDataURL as unknown as jest.Mock).mock.results.at(-1)?.value;
  };

  // An unpaired socket rotates QRs until its refs run out (60 s, then 20 s per ref), and Baileys then
  // ends it with a 408: the same code as a lost connection. WhatsApp answered, so the close is no failure.
  it('a QR window that runs out is not a reconnect attempt: never reported, and the backoff never grows', async () => {
    const onReconnecting = jest.fn();
    const adapter = await initWithRealTimers({ onReconnecting });
    baileys().default.mockClear();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);

    for (let window = 1; window <= 8; window++) {
      await showQr(`QR-${window}`);
      expect(adapter.getStatus()).toBe(EngineStatus.QR_READY);
      await jest.advanceTimersByTimeAsync(160_000);
      fireClose(408, QR_REFS_ENDED);
      expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);

      // Always the first backoff step: nothing at 999 ms, the new socket at 1 s.
      await jest.advanceTimersByTimeAsync(999);
      expect(baileys().default).toHaveBeenCalledTimes(window - 1);
      await jest.advanceTimersByTimeAsync(1);
      expect(baileys().default).toHaveBeenCalledTimes(window);
    }
    expect(onReconnecting).not.toHaveBeenCalled();

    // A socket that then fails before any QR opens a fresh episode: attempt 1, not attempt 9.
    fireClose(408);
    expect(scheduledReconnects(onReconnecting)).toEqual([[1, 1_000]]);
  });

  it('a QR window that runs out ends the streak, so a QR left unscanned never reaches the loop alert', async () => {
    const onReconnecting = jest.fn();
    await initWithRealTimers({ onReconnecting });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);

    for (let window = 1; window <= 6; window++) {
      await showQr(`QR-${window}a`);
      fireClose(428);
      await jest.advanceTimersByTimeAsync(1_000);
      await showQr(`QR-${window}b`);
      fireClose(408, QR_REFS_ENDED);
      await jest.advanceTimersByTimeAsync(1_000);
    }

    expect(scheduledReconnects(onReconnecting)).toEqual(Array.from({ length: 6 }, () => [1, 1_000]));
  });

  // Only the QR expiry is exempt. WhatsApp or a proxy shedding the socket after it served a QR is a
  // failure like any other, and left uncounted it would open a new registration every second, unseen.
  it.each([
    { reason: '503', statusCode: 503, message: undefined },
    { reason: '500', statusCode: 500, message: undefined },
    { reason: '428', statusCode: 428, message: undefined },
    { reason: 'lost connection 408', statusCode: 408, message: 'Connection was lost' },
  ])('a $reason close while a QR waits counts and backs off', async ({ statusCode, message }) => {
    const onReconnecting = jest.fn();
    await initWithRealTimers({ onReconnecting });
    baileys().default.mockClear();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);

    const delays = [1_000, 2_000, 4_000, 8_000, 16_000];
    for (const [cycle, delay] of delays.entries()) {
      await showQr(`QR-${cycle}`);
      expect(onReconnecting).toHaveBeenCalledTimes(cycle);
      fireClose(statusCode, message);
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(baileys().default).toHaveBeenCalledTimes(cycle);
      await jest.advanceTimersByTimeAsync(1);
      expect(baileys().default).toHaveBeenCalledTimes(cycle + 1);
    }

    // Attempt 5 is the one the session layer turns into the reconnect-loop alert.
    expect(scheduledReconnects(onReconnecting)).toEqual(delays.map((delay, cycle) => [cycle + 1, delay]));
  });

  it('a scan ends the streak: the restart WhatsApp asks for after it is attempt 1 again', async () => {
    const onReconnecting = jest.fn();
    await initWithRealTimers({ onReconnecting });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);

    fireClose(408);
    await jest.advanceTimersByTimeAsync(1_000);
    await showQr('QR-1');
    fireClose(503);
    await jest.advanceTimersByTimeAsync(2_000);
    await showQr('QR-2');
    fakeSock.fire('connection.update', { isNewLogin: true });
    onReconnecting.mockClear();

    fireClose(515);
    expect(scheduledReconnects(onReconnecting)).toEqual([[1, 1_000]]);
  });

  it('a linked session still reports every attempt of an outage, growing backoff included', async () => {
    const onReconnecting = jest.fn();
    await initWithRealTimers({ onReconnecting });
    fakeSock.fire('connection.update', { connection: 'open' });
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    for (const statusCode of [408, 503, 408, 503, 408]) {
      fireClose(statusCode);
      await jest.advanceTimersByTimeAsync(60_000); // the reconnected socket never opens
    }

    expect(scheduledReconnects(onReconnecting)).toEqual([
      [1, 1_000],
      [2, 2_000],
      [3, 4_000],
      [4, 8_000],
      [5, 16_000],
    ]);
  });
});

describe('BaileysAdapter probeLiveness', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  it('is false before initialize (no socket, not READY)', async () => {
    const adapter = newAdapter();
    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('is false while INITIALIZING (socket exists but the connection is not open)', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });

  it('is true when READY with a live socket, false again after disconnect', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.fire('connection.update', { connection: 'open' });
    await expect(adapter.probeLiveness()).resolves.toBe(true);

    await adapter.disconnect(); // ends the socket → no longer live
    await expect(adapter.probeLiveness()).resolves.toBe(false);
  });
});

describe('BaileysAdapter reconnect socket teardown (no leak)', () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const baileys = () => jest.requireMock('@whiskeysockets/baileys') as { default: jest.Mock };

  const fireRecoverableClose = (): void => {
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
  };

  const initWithRealTimers = async (): Promise<BaileysAdapter> => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    return adapter;
  };

  afterEach(() => {
    jest.useRealTimers();
  });

  it('ends the previous socket when an internal reconnect replaces it', async () => {
    const adapter = await initWithRealTimers();
    jest.useFakeTimers();
    fakeSock.end.mockClear(); // only count end() calls originating from the reconnect path

    fireRecoverableClose();
    await jest.runAllTimersAsync(); // reconnect runs connectInner → must tear down the old socket first

    // Before the fix, end() is only called by disconnect/logout/destroy — never on reconnect,
    // so the prior socket + its listeners leak on every transient drop.
    expect(fakeSock.end).toHaveBeenCalledTimes(1);
    expect(adapter.getStatus()).not.toBe(EngineStatus.FAILED);
  });

  it('detaches the chat listeners of the previous socket on an internal reconnect', async () => {
    await initWithRealTimers();
    jest.useFakeTimers();
    fireRecoverableClose();
    await jest.runAllTimersAsync();
    // The fake hands back the same socket, so a listener the teardown missed would now be doubled.
    for (const event of ['chats.upsert', 'chats.update', 'chats.delete']) {
      expect(fakeSock.emitter.listenerCount(event)).toBe(1);
    }
  });

  it('tearing down the previous socket does not trigger a spurious second reconnect', async () => {
    const adapter = await initWithRealTimers();
    jest.useFakeTimers();
    baileys().default.mockClear();

    // Real Baileys end() synchronously emits a connection.update {connection:'close'} before it
    // detaches its own listener. If our handler is still attached when end() runs (wrong teardown
    // order), that synthetic close re-enters handleConnectionUpdate and schedules a 2nd reconnect.
    fakeSock.end.mockImplementationOnce(() => {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
    });

    fireRecoverableClose();
    await jest.runAllTimersAsync();

    // Exactly one legitimate reconnect — the synthetic close from end() must land on zero listeners.
    expect(baileys().default).toHaveBeenCalledTimes(1);
    expect(adapter.getStatus()).not.toBe(EngineStatus.FAILED);
  });
});

// Baileys does not forward ws's 'unexpected-response', so ws aborts the handshake of an upgrade answered with a non-101
// status itself, and Baileys closes with that HTTP status as the code of a Boom that keeps ws's error as its data.
describe('BaileysAdapter connection attempt refused at the WebSocket upgrade', () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const baileys = () => jest.requireMock('@whiskeysockets/baileys') as { default: jest.Mock };

  // The lifecycle's backstop for a socket still connecting, set above Baileys' 20 s connectTimeoutMs.
  const CONNECTING_DEADLINE_MS = 60_000;

  // initialize() needs real timers (loadLib is a dynamic import), so the socket under test is the one
  // a reconnect attempt creates under fake timers: its listener and backstop timer are controllable.
  const startReconnectAttempt = async (over: Partial<EngineEventCallbacks> = {}): Promise<BaileysAdapter> => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks(over));
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    baileys().default.mockClear();
    fakeSock.ws.isOpen = false;
    fakeSock.ws.isConnecting = true;
    await jest.advanceTimersByTimeAsync(1_000); // attempt 1 creates the socket that never opens
    expect(baileys().default).toHaveBeenCalledTimes(1);
    fakeSock.end.mockClear(); // drop the previous socket's teardown end()
    return adapter;
  };

  afterEach(() => {
    fakeSock.ws.isOpen = true;
    fakeSock.ws.isConnecting = false;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // The close Baileys emits for an upgrade answered with an HTTP status, as its socket builds it from ws's error.
  const refusedUpgrade = (statusCode: number) =>
    new Boom(`WebSocket Error (Unexpected server response: ${statusCode})`, {
      statusCode,
      data: new Error(`Unexpected server response: ${statusCode}`),
    });

  // 503 is what WhatsApp's edge or a session proxy answers; 401/403/440 must not reach the terminal
  // close branches of the same codes, which would fail the session or wipe its credentials.
  it.each([503, 401, 403, 440])(
    'schedules the next attempt after an upgrade the edge or a proxy answered with HTTP %i',
    async statusCode => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const onReconnecting = jest.fn();
      const onError = jest.fn();
      const onDisconnected = jest.fn();
      const adapter = await startReconnectAttempt({ onReconnecting, onError, onDisconnected });
      onReconnecting.mockClear();

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: refusedUpgrade(statusCode) },
      });

      expect(onReconnecting).toHaveBeenCalledWith(2, 2_000, expect.anything());
      expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
      expect(onError).not.toHaveBeenCalled();
      expect(onDisconnected).not.toHaveBeenCalled();
      expect(rmSpy).not.toHaveBeenCalled();
      // The close also retired the backstop: only the reconnect timer is left.
      expect(jest.getTimerCount()).toBe(1);

      await jest.advanceTimersByTimeAsync(2_000);
      expect(baileys().default).toHaveBeenCalledTimes(2);
    },
  );

  // The control: the same codes in a verdict WhatsApp gave on an open connection (a stream error or failure frame, whose
  // Boom keeps the node as its data) still end the session, so telling an upgrade from a verdict does not swallow them.
  it.each([
    [401, 'wipes the stored credentials and reports the session logged out'],
    [403, 'fails the session and keeps its credentials'],
    [440, 'fails the session and keeps its credentials'],
  ])('still treats an HTTP %i that WhatsApp sent as a frame as terminal: it %s', async statusCode => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const onReconnecting = jest.fn();
    const onError = jest.fn();
    const onDisconnected = jest.fn();
    await startReconnectAttempt({ onReconnecting, onError, onDisconnected });
    onReconnecting.mockClear();
    const frame = { tag: 'failure', attrs: { reason: String(statusCode) } };

    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new Boom('Connection Failure', { statusCode, data: frame }) },
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(onReconnecting).not.toHaveBeenCalled();
    if (statusCode === 401) {
      expect(rmSpy).toHaveBeenCalled();
      expect(onDisconnected).toHaveBeenCalledWith('logged out');
    } else {
      expect(onError).toHaveBeenCalledTimes(1);
      expect(rmSpy).not.toHaveBeenCalled();
    }
  });

  it('ends a socket still connecting at the deadline exactly once', async () => {
    await startReconnectAttempt();

    await jest.advanceTimersByTimeAsync(CONNECTING_DEADLINE_MS - 1);
    expect(fakeSock.end).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(fakeSock.end).toHaveBeenCalledTimes(1);
    expect(fakeSock.end).toHaveBeenCalledWith(expect.any(Error));

    await jest.advanceTimersByTimeAsync(CONNECTING_DEADLINE_MS * 2);
    expect(fakeSock.end).toHaveBeenCalledTimes(1);
  });

  // A socket showing a QR has an open WebSocket but never emits connection 'open'.
  it('leaves a socket whose WebSocket opened before the deadline alone', async () => {
    await startReconnectAttempt();
    fakeSock.ws.isConnecting = false;
    fakeSock.ws.isOpen = true;

    await jest.advanceTimersByTimeAsync(CONNECTING_DEADLINE_MS);
    expect(fakeSock.end).not.toHaveBeenCalled();
  });

  it('clears the deadline once the connection opens', async () => {
    await startReconnectAttempt();
    expect(jest.getTimerCount()).toBe(1);
    fakeSock.ws.isConnecting = false;
    fakeSock.ws.isOpen = true;
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['disconnect', 'destroy', 'forceDestroy', 'logout'] as const)('clears the deadline on %s()', async method => {
    const adapter = await startReconnectAttempt();
    expect(jest.getTimerCount()).toBe(1);
    // logout() without a linked identity still shuts the socket down locally, then rejects.
    await adapter[method]().catch(() => undefined);
    expect(jest.getTimerCount()).toBe(0);
  });
});

// A close code does not say what failed: 428 ends a wait for a QR scan, a login WhatsApp never answered
// and a session that had been open for a day alike. The close line and the reconnect report therefore
// say how far the connection had got, and for how long it had existed.
describe('BaileysAdapter close stage', () => {
  const baileys = () =>
    jest.requireMock<{ default: jest.Mock; useMultiFileAuthState: jest.Mock }>('@whiskeysockets/baileys');
  // What a completed link stores: Baileys logs in whenever creds.me is set.
  const linkedCreds = { me: { id: '628111:1@s.whatsapp.net' }, account: {}, accountSyncCounter: 1 };
  const authState = (creds: object): unknown => ({ state: { creds, keys: {} }, saveCreds });

  let log: jest.SpyInstance;
  const onReconnecting = jest.fn();

  // initialize() needs real timers (loadLib is a dynamic import); the closes then run under fake ones,
  // so the reconnect each close schedules never fires into another test.
  const start = async (creds: object): Promise<void> => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    baileys().useMultiFileAuthState.mockResolvedValueOnce(authState(creds));
    await newAdapter().initialize(noopCallbacks({ onReconnecting }));
    log = jest.spyOn(LoggerService.prototype, 'log').mockImplementation(() => undefined);
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);
  };
  const close = (statusCode: number): void => {
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode }, message: 'Connection Terminated' } },
    });
  };
  /** The lines the close branch wrote, as [message, fields]. */
  const closeLines = (): Array<[string, Record<string, unknown>]> =>
    (log.mock.calls as Array<[string, Record<string, unknown> | undefined]>).filter(
      (call): call is [string, Record<string, unknown>] => String(call[1]?.action).startsWith('baileys_'),
    );
  const lastContext = (): unknown => (onReconnecting.mock.calls.at(-1) as unknown[])[2];

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('a session waiting to be linked closes at the registration stage', async () => {
    await start({});

    fakeSock.ws.emit('open');
    close(428);

    expect(lastContext()).toEqual({ stage: 'registration', statusCode: 428, aliveMs: expect.any(Number) as number });
    expect(closeLines()).toEqual([
      [
        'Baileys connection dropped; reconnecting',
        expect.objectContaining({
          statusCode: 428,
          reason: 'Connection Terminated',
          stage: 'registration',
          action: 'baileys_connection_dropped',
        }),
      ],
    ]);
  });

  it('a login WhatsApp never confirms closes as login_unconfirmed, with how long the connection lived', async () => {
    await start(linkedCreds);

    fakeSock.ws.emit('open');
    jest.advanceTimersByTime(30_000);
    close(428);

    const context = lastContext() as { stage: string; aliveMs: number };
    expect(context.stage).toBe('login_unconfirmed');
    expect(context.aliveMs).toBeGreaterThanOrEqual(30_000);
    expect(context.aliveMs).toBeLessThan(60_000);
    const [[, fields]] = closeLines();
    expect(fields).toMatchObject({ stage: 'login_unconfirmed', aliveMs: context.aliveMs });
  });

  // No network, a failing proxy, a refused upgrade or the connecting deadline all close a socket that never
  // opened. The login was never sent, so naming it as unconfirmed would send an operator to the wrong place.
  it.each([
    ['a session waiting to be linked', {}],
    ['a linked device that is logging in', linkedCreds],
  ])('%s whose websocket never opened closes at the connecting stage', async (_case, creds) => {
    await start(creds);

    close(408);

    expect(lastContext()).toMatchObject({ stage: 'connecting', statusCode: 408 });
    const [[, fields]] = closeLines();
    expect(fields).toMatchObject({ stage: 'connecting', action: 'baileys_connection_dropped' });
  });

  it('the frame that confirms a login moves the stage to login_confirmed', async () => {
    await start(linkedCreds);

    fakeSock.ws.emit('CB:success', { tag: 'success', attrs: {} });
    close(428);

    expect(lastContext()).toMatchObject({ stage: 'login_confirmed', statusCode: 428 });
  });

  it('a session that had opened closes at the open stage', async () => {
    await start(linkedCreds);

    fakeSock.ws.emit('CB:success', { tag: 'success', attrs: {} });
    fakeSock.fire('connection.update', { connection: 'open' });
    close(408);

    expect(lastContext()).toMatchObject({ stage: 'open', statusCode: 408 });
  });

  // WhatsApp ends the registration connection with 515 once it has accepted a link, and the device
  // logs in on the next one. That line read as a failure and was reported as one.
  it('logs the restart after an accepted link as that, not as a dropped connection', async () => {
    await start({});

    fakeSock.fire('connection.update', { isNewLogin: true });
    close(515);

    expect(closeLines()).toEqual([
      [
        'Baileys link accepted; restarting the connection as WhatsApp asked',
        expect.objectContaining({ statusCode: 515, stage: 'linked', action: 'baileys_link_restart' }),
      ],
    ]);
    expect(onReconnecting).toHaveBeenCalledWith(1, 1_000, expect.objectContaining({ stage: 'linked' }));
  });

  it('keeps any other close of a just-linked connection a drop', async () => {
    await start({});

    fakeSock.fire('connection.update', { isNewLogin: true });
    close(428);

    const [[message, fields]] = closeLines();
    expect(message).toBe('Baileys connection dropped; reconnecting');
    expect(fields).toMatchObject({ stage: 'linked', action: 'baileys_connection_dropped' });
  });

  it('starts over with each socket: the connection after an open session reports its own stage', async () => {
    await start(linkedCreds);
    fakeSock.ws.emit('open');
    fakeSock.ws.emit('CB:success', { tag: 'success', attrs: {} });
    fakeSock.fire('connection.update', { connection: 'open' });
    close(428);
    expect(lastContext()).toMatchObject({ stage: 'open' });

    baileys().useMultiFileAuthState.mockResolvedValueOnce(authState(linkedCreds));
    await jest.advanceTimersByTimeAsync(1_000); // attempt 1 builds the next socket
    expect(baileys().default).toHaveBeenCalledTimes(2);
    close(428);

    // Nothing of the first socket carries over: this one never opened.
    expect(lastContext()).toMatchObject({ stage: 'connecting' });
  });

  it('reports no connection for an attempt that follows a connect which never built a socket', async () => {
    await start({});
    close(428);
    expect(lastContext()).toBeDefined();

    baileys().useMultiFileAuthState.mockRejectedValueOnce(new Error('auth dir unreadable'));
    await jest.advanceTimersByTimeAsync(1_000); // attempt 1 fails before any socket exists

    expect(onReconnecting).toHaveBeenLastCalledWith(2, 2_000, undefined);
  });
});

// WhatsApp asks some accounts for a passkey before it completes a link. Baileys acknowledges the request
// and does nothing else, so the session kept showing QR codes with no word of why (#560).
describe('BaileysAdapter passkey request while linking', () => {
  const baileys = () => jest.requireMock<{ default: jest.Mock }>('@whiskeysockets/baileys');
  type Frame = { tag: string; attrs: Record<string, string>; content?: Array<{ tag: string }> };
  const notification = (type: string, child?: string): Frame => ({
    tag: 'notification',
    attrs: { from: 's.whatsapp.net', type, id: 'fixture-1' },
    content: child ? [{ tag: child }] : [],
  });
  // Every name Baileys 7.1.1 dispatches a received frame under (lib/Socket/socket.js,
  // handleFrame), copied because the library is mocked here: a listener registered under a name
  // the library never emits would pass a test that emitted that name itself.
  const deliver = (frame: Frame): void => {
    const child = frame.content?.[0]?.tag ?? '';
    for (const [attr, value] of Object.entries(frame.attrs)) {
      fakeSock.ws.emit(`CB:${frame.tag},${attr}:${value},${child}`, frame);
      fakeSock.ws.emit(`CB:${frame.tag},${attr}:${value}`, frame);
      fakeSock.ws.emit(`CB:${frame.tag},${attr}`, frame);
    }
    fakeSock.ws.emit(`CB:${frame.tag},,${child}`, frame);
    fakeSock.ws.emit(`CB:${frame.tag}`, frame);
  };

  let warn: jest.SpyInstance;
  const passkeyWarnings = (): Array<[string, Record<string, unknown>]> =>
    (warn.mock.calls as Array<[string, Record<string, unknown> | undefined]>).filter(
      (call): call is [string, Record<string, unknown>] => call[1]?.action === 'baileys_passkey_required',
    );
  const onAccountRestriction = jest.fn();
  const start = async (): Promise<void> => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    await newAdapter().initialize(noopCallbacks({ onAccountRestriction }));
    warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
  };

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // The request comes with no status change, so the restriction is the channel that tells the API, the
  // dashboard and a webhook consumer; the log line alone reaches only whoever reads the container's output.
  it('reports the passkey request as a restriction, once per socket', async () => {
    await start();

    deliver(notification('passkey_prologue_request', 'passkey_request_options'));
    deliver(notification('passkey_prologue_request', 'passkey_request_options'));

    expect(onAccountRestriction.mock.calls).toEqual([[{ kind: 'passkey_required', code: 'passkey_prologue_request' }]]);
  });

  it('reports no restriction for any other notification', async () => {
    await start();

    deliver(notification('companion_reg_refresh'));
    deliver(notification('account_sync', 'devices'));

    expect(onAccountRestriction).not.toHaveBeenCalled();
  });

  it('says once that WhatsApp asked for a passkey, however often the request arrives on the socket', async () => {
    await start();

    deliver(notification('passkey_prologue_request', 'passkey_request_options'));
    deliver(notification('passkey_prologue_request', 'passkey_request_options'));

    expect(passkeyWarnings()).toEqual([
      [
        expect.stringMatching(/asked for a passkey .*link will not complete/) as string,
        expect.objectContaining({ sessionId: 'sess-1' }),
      ],
    ]);
  });

  it('says nothing for any other notification', async () => {
    await start();

    deliver(notification('companion_reg_refresh'));
    deliver(notification('account_sync', 'devices'));

    expect(passkeyWarnings()).toEqual([]);
  });

  // Nothing lifts a restriction once the session is ready, so one reported after the open would stay.
  it('says and reports nothing for a request that arrives once the connection has opened', async () => {
    await start();
    fakeSock.fire('connection.update', { connection: 'open' });

    deliver(notification('passkey_prologue_request', 'passkey_request_options'));

    expect(passkeyWarnings()).toEqual([]);
    expect(onAccountRestriction).not.toHaveBeenCalled();
  });

  it('says it again on the next socket, which asks again when the next code is scanned', async () => {
    await start();
    deliver(notification('passkey_prologue_request', 'passkey_request_options'));

    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);
    baileys().default.mockClear();
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 408 }, message: 'Connection was lost' } },
    });
    await jest.advanceTimersByTimeAsync(1_000); // the reconnect builds the next socket
    expect(baileys().default).toHaveBeenCalledTimes(1);
    deliver(notification('passkey_prologue_request', 'passkey_request_options'));

    expect(passkeyWarnings()).toHaveLength(2);
    // The engine reports per socket; telling a repeat from news is the session store's job.
    expect(onAccountRestriction).toHaveBeenCalledTimes(2);
  });
});

describe('BaileysAdapter status honesty across the reconnect backoff', () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const baileys = () => jest.requireMock('@whiskeysockets/baileys') as { default: jest.Mock };

  const fireRecoverableClose = (): void => {
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
  };

  const initReady = async (over: Partial<EngineEventCallbacks> = {}): Promise<BaileysAdapter> => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks(over));
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('a transient close drops the session to INITIALIZING immediately — no READY across the backoff', async () => {
    const states: EngineStatus[] = [];
    const adapter = await initReady({ onStateChanged: s => states.push(s) });
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    states.length = 0; // count only the transitions from READY onward

    jest.useFakeTimers();
    fireRecoverableClose();

    // The reconnect timer is still pending (first attempt is ~1 s out, later ones up to 60 s) and
    // the socket is already dead — the session must NOT read READY in this window.
    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);
    await expect(adapter.probeLiveness()).resolves.toBe(false);
    expect(states).toEqual([EngineStatus.INITIALIZING]);
  });

  it('stays INITIALIZING until the reconnected socket actually opens, then reports READY again', async () => {
    const adapter = await initReady({});
    baileys().default.mockClear();
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0); // deterministic 1 s first-attempt delay

    fireRecoverableClose();
    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);

    await jest.advanceTimersByTimeAsync(1_000); // attempt 1 runs → new socket created
    expect(baileys().default).toHaveBeenCalledTimes(1);
    // The new socket exists but has not opened yet — still not READY.
    expect(adapter.getStatus()).toBe(EngineStatus.INITIALIZING);

    fakeSock.fire('connection.update', { connection: 'open' });
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    await expect(adapter.probeLiveness()).resolves.toBe(true);
  });

  it('back-to-back transient closes do not flap onStateChanged', async () => {
    const states: EngineStatus[] = [];
    await initReady({ onStateChanged: s => states.push(s) });
    states.length = 0; // count only the transitions from READY onward

    jest.useFakeTimers();
    fireRecoverableClose();
    fireRecoverableClose(); // duplicate for the same drop — ignored, no extra transition
    expect(states).toEqual([EngineStatus.INITIALIZING]);

    await jest.advanceTimersByTimeAsync(2_000); // let the pending attempt run (1 s + jitter)
    fireRecoverableClose(); // the next drop lands while already INITIALIZING — still no emission
    expect(states).toEqual([EngineStatus.INITIALIZING]);
  });

  it('a logged-out close still reports DISCONNECTED (terminal behavior unchanged)', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const onDisconnected = jest.fn();
      const adapter = await initReady({ onDisconnected });

      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });

      // The status is DISCONNECTED synchronously; onDisconnected fires after the deferred auth removal.
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      await new Promise(r => setImmediate(r));
      expect(onDisconnected).toHaveBeenCalledWith('logged out');
      await expect(adapter.probeLiveness()).resolves.toBe(false);
    } finally {
      rmSpy.mockRestore();
    }
  });
});

describe('BaileysAdapter capability gating', () => {
  it('throws EngineNotSupportedError for still-gated methods (e.g. getChatHistory)', async () => {
    const adapter = newAdapter();
    await expect(adapter.getChatHistory('628111@s.whatsapp.net')).rejects.toBeInstanceOf(EngineNotSupportedError);
  });
});

describe('BaileysAdapter location + contact + poll sends', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'M2' }, messageTimestamp: 1700000006 });
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('sendLocationMessage maps lat/long + optional name/address', async () => {
    const adapter = await ready();
    await adapter.sendLocationMessage('628111@s.whatsapp.net', {
      latitude: 24.12,
      longitude: 55.11,
      description: 'Office',
      address: '1 Main St',
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        location: { degreesLatitude: 24.12, degreesLongitude: 55.11, name: 'Office', address: '1 Main St' },
      },
      uploadOption(),
    );
  });

  it('sendContactMessage builds a vCard with the waid', async () => {
    const adapter = await ready();
    await adapter.sendContactMessage('628111@s.whatsapp.net', { name: 'John Doe', number: '+1 234-567' });
    const [, call] = fakeSock.sendMessage.mock.calls[0] as [
      string,
      { contacts: { displayName: string; contacts: { displayName?: string; vcard: string }[] } },
    ];
    expect(call.contacts.displayName).toBe('John Doe');
    // Baileys builds a single card from the entry alone (Utils/messages.js), dropping the outer name.
    expect(call.contacts.contacts[0].displayName).toBe('John Doe');
    const vcard = call.contacts.contacts[0].vcard;
    expect(vcard).toContain('FN:John Doe');
    expect(vcard).toContain('waid=1234567:+1 234-567');
    expect(vcard.startsWith('BEGIN:VCARD')).toBe(true);
  });

  it('sanitizes CRLF in a contact name to prevent vCard line-injection', async () => {
    const adapter = await ready();
    await adapter.sendContactMessage('628111@s.whatsapp.net', { name: 'Eve\nEMAIL:evil@x.com', number: '123' });
    const [, call] = fakeSock.sendMessage.mock.calls[0] as [
      string,
      { contacts: { contacts: { displayName?: string; vcard: string }[] } },
    ];
    const vcard = call.contacts.contacts[0].vcard;
    expect(vcard).not.toMatch(/\nEMAIL:evil@x\.com/);
    expect(vcard).toContain('FN:Eve EMAIL:evil@x.com');
    // The name the bubble shows reads as the vCard's FN does on whatsapp-web.js, line break read as a space.
    expect(call.contacts.contacts[0].displayName).toBe('Eve EMAIL:evil@x.com');
  });

  it('sendPollMessage maps name/values and defaults to single choice (selectableCount 1)', async () => {
    const adapter = await ready();
    await adapter.sendPollMessage('120363000@g.us', { name: 'Where?', options: ['Park', 'Beach'] });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120363000@g.us',
      {
        poll: { name: 'Where?', values: ['Park', 'Beach'], selectableCount: 1 },
      },
      uploadOption(),
    );
  });

  it('sendPollMessage uses selectableCount 0 (no limit) when multiple answers are allowed', async () => {
    const adapter = await ready();
    await adapter.sendPollMessage('120363000@g.us', {
      name: 'Toppings?',
      options: ['Cheese', 'Ham', 'Olives'],
      allowMultipleAnswers: true,
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120363000@g.us',
      {
        poll: { name: 'Toppings?', values: ['Cheese', 'Ham', 'Olives'], selectableCount: 0 },
      },
      uploadOption(),
    );
  });
});

describe('BaileysAdapter messaging', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.signalRepository = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyAdapter = async (over: Partial<EngineEventCallbacks> = {}): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize(over);
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('sendTextMessage calls sock.sendMessage(jid, { text }) and returns the message id', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    const adapter = await readyAdapter();
    const res = await adapter.sendTextMessage('628111@s.whatsapp.net', 'hello');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'hello', linkPreview: null },
      safeSendOptions(),
    );
    expect(res).toEqual({ id: 'OUT1', timestamp: 1700000001 });
  });

  // A channel post's server id arrives with its acknowledgement, which can be handled before the send that made the post
  // returns: no copy is stored to take it then, and a delete after a reconnect needs it.
  it('stores a channel post with the server id its acknowledgement named before the send returned', async () => {
    const post = { id: 'POST1', remoteJid: '120363@newsletter', fromMe: true };
    fakeSock.sendMessage.mockImplementation(() => {
      fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7001' }, status: 2 } }]);
      return Promise.resolve({ key: { ...post }, message: { conversation: 'hi' }, messageTimestamp: 1700000001 });
    });
    const adapter = await readyAdapter();
    fakeStore.put.mockClear();

    await adapter.sendTextMessage('120363@newsletter', 'hi');

    const stored = (fakeStore.put.mock.calls as Array<[string, { key: { id: string; server_id?: string } }]>)
      .map(([, message]) => message)
      .filter(message => message.key.id === 'POST1');
    expect(stored).toHaveLength(1);
    expect(stored[0].key.server_id).toBe('7001');
  });

  // The copy of that post the store refused is kept to be written once it answers: it carries the server id as well, and
  // so does one the acknowledgement named after the copy was kept.
  it('keeps a channel post the store refused with the server id its acknowledgement named', async () => {
    const post = { id: 'POST2', remoteJid: '120363@newsletter', fromMe: true };
    const onStoredCopyRefused = jest.fn();
    fakeSock.sendMessage.mockImplementation(() => {
      fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7002' }, status: 2 } }]);
      return Promise.resolve({ key: { ...post }, message: { conversation: 'hi' }, messageTimestamp: 1700000001 });
    });
    const adapter = await readyAdapter({ onStoredCopyRefused });
    fakeStore.put.mockClear();
    fakeStore.put.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );

    await adapter.sendTextMessage('120363@newsletter', 'hi');
    await new Promise(resolve => setImmediate(resolve));

    const kept = (onStoredCopyRefused.mock.calls as Array<[{ messageId: string; raw: string }]>)
      .map(([refused]) => refused)
      .filter(refused => refused.messageId === 'POST2');
    expect(kept).toHaveLength(1);
    expect((JSON.parse(kept[0].raw) as { key: { server_id?: string } }).key.server_id).toBe('7002');
  });

  it('writes a kept copy of a channel post with the server id an acknowledgement named since', async () => {
    const post = { id: 'POST3', remoteJid: '120363@newsletter', fromMe: true };
    const adapter = await readyAdapter();
    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7003' }, status: 2 } }]);
    fakeStore.put.mockClear();

    const kept = JSON.stringify({ key: post, message: { conversation: 'hi' }, messageTimestamp: 1700000001 });
    await expect(adapter.restoreStoredCopy(kept, false, 1_786_000_000_000)).resolves.toBe(true);

    const stored = fakeStore.put.mock.calls as Array<[string, { key: { id: string; server_id?: string } }, Date]>;
    expect(stored).toHaveLength(1);
    expect(stored[0][1].key).toMatchObject({ id: 'POST3', server_id: '7003' });
  });

  // An acknowledgement handled after the copy was kept names the id too: the kept copy is revised to carry it, for an
  // adapter that never saw the acknowledgement (one a restart or a replaced connection made) to write it with the id.
  it('revises the copy kept for a channel post with the server id an acknowledgement names after it', async () => {
    const post = { id: 'POST4', remoteJid: '120363@newsletter', fromMe: true };
    const onStoredCopyRefused = jest.fn();
    const reviseStoredCopy = jest.fn();
    fakeSock.sendMessage.mockResolvedValue({
      key: { ...post },
      message: { conversation: 'hi' },
      messageTimestamp: 1700000001,
    });
    const adapter = await readyAdapter({ onStoredCopyRefused, reviseStoredCopy });
    fakeStore.put.mockClear();
    fakeStore.put.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );
    await adapter.sendTextMessage('120363@newsletter', 'hi');
    await new Promise(resolve => setImmediate(resolve));
    const [{ raw }] = onStoredCopyRefused.mock.calls[0] as [{ messageId: string; raw: string }];
    expect((JSON.parse(raw) as { key: { server_id?: string } }).key.server_id).toBeUndefined();

    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7004' }, status: 2 } }]);

    expect(reviseStoredCopy).toHaveBeenCalledTimes(1);
    const [messageId, revise] = reviseStoredCopy.mock.calls[0] as [string, (kept: string) => string];
    expect(messageId).toBe('POST4');
    const revised = revise(raw);
    expect((JSON.parse(revised) as { key: { server_id?: string } }).key.server_id).toBe('7004');
    expect(revise(revised)).toBe(revised);

    const fresh = newAdapter();
    await fresh.initialize({});
    fakeStore.put.mockClear();
    await expect(fresh.restoreStoredCopy(revised, false, 1_786_000_000_000)).resolves.toBe(true);
    const stored = fakeStore.put.mock.calls as Array<[string, { key: { id: string; server_id?: string } }, Date]>;
    expect(stored).toHaveLength(1);
    expect(stored[0][1].key).toMatchObject({ id: 'POST4', server_id: '7004' });
  });

  // A kept copy that cannot be read, so its revision throws, must not hold back the updates that follow it in a batch.
  it('goes on with the other updates of a batch when a kept channel post copy cannot be revised', async () => {
    const post = { id: 'POST5', remoteJid: '120363@newsletter', fromMe: true };
    const onMessageAck = jest.fn();
    const reviseStoredCopy = jest.fn((_messageId: string, revise: (raw: string) => string) => {
      revise('{not json');
    });
    await readyAdapter({ onMessageAck, reviseStoredCopy });

    expect(() =>
      fakeSock.fire('messages.update', [
        { key: post, update: { key: { ...post, server_id: '7005' }, status: 2 } },
        { key: { id: 'OUT5', remoteJid: '6281111111111@s.whatsapp.net', fromMe: true }, update: { status: 3 } },
      ]),
    ).not.toThrow();

    expect(reviseStoredCopy).toHaveBeenCalledTimes(1);
    expect(onMessageAck).toHaveBeenCalledWith('OUT5', 'delivered', '6281111111111@c.us');
  });

  // The library merges an acknowledgement that arrives while it still buffers the echo of a post into that echo, and no
  // update follows: the echo is skipped as one of this session's own sends, so the id is read from it.
  it('keeps the server id of a channel post whose acknowledgement the event buffer merged into its echo', async () => {
    const post = { id: 'POST6', remoteJid: '120363@newsletter', fromMe: true };
    const reviseStoredCopy = jest.fn();
    fakeSock.sendMessage.mockResolvedValue({
      key: { ...post },
      message: { conversation: 'hi' },
      messageTimestamp: 1700000001,
    });
    const adapter = await readyAdapter({ reviseStoredCopy });
    await adapter.sendTextMessage('120363@newsletter', 'hi');
    fakeStore.update.mockClear();

    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { ...post, server_id: '7006' },
          message: { conversation: 'hi' },
          messageTimestamp: 1700000001,
          status: 2,
        },
      ],
    });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(fakeStore.update).toHaveBeenCalledWith('db-uuid-1', 'POST6', expect.any(Function));
    const change = (fakeStore.update.mock.calls[0] as unknown[])[2] as (stored: { key: object }) => {
      key: { server_id?: string };
    };
    expect(change({ key: {} }).key.server_id).toBe('7006');
    expect(reviseStoredCopy).toHaveBeenCalledTimes(1);
    expect((reviseStoredCopy.mock.calls[0] as unknown[])[0]).toBe('POST6');
  });

  // A database that answers slowly, with a refusal, leaves the acknowledgement of a post to be handled while its write is
  // still in flight: the copy kept names the id as it is known when the refusal comes, as nothing revises it after.
  it('keeps a channel post the store refused after its acknowledgement was handled with the server id', async () => {
    const post = { id: 'POST7', remoteJid: '120363@newsletter', fromMe: true };
    const onStoredCopyRefused = jest.fn();
    fakeSock.sendMessage.mockResolvedValue({
      key: { ...post },
      message: { conversation: 'hi' },
      messageTimestamp: 1700000001,
    });
    const adapter = await readyAdapter({ onStoredCopyRefused });
    fakeStore.put.mockClear();
    let refuse!: (error: unknown) => void;
    fakeStore.put.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    await adapter.sendTextMessage('120363@newsletter', 'hi');
    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7007' }, status: 2 } }]);

    refuse(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }));
    await new Promise(resolve => setImmediate(resolve));

    const [{ raw }] = onStoredCopyRefused.mock.calls[0] as [{ messageId: string; raw: string }];
    expect((JSON.parse(raw) as { key: { server_id?: string } }).key.server_id).toBe('7007');
  });

  it('leaves a kept channel post copy that names a server id as it is when an acknowledgement names another', async () => {
    const post = { id: 'POST8', remoteJid: '120363@newsletter', fromMe: true };
    const reviseStoredCopy = jest.fn();
    await readyAdapter({ reviseStoredCopy });

    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7008' }, status: 2 } }]);

    const [, revise] = reviseStoredCopy.mock.calls[0] as [string, (kept: string) => string];
    const named = JSON.stringify({
      key: { ...post, server_id: '7000' },
      message: { conversation: 'hi' },
      messageTimestamp: 1700000001,
    });
    expect(revise(named)).toBe(named);
  });

  // An acknowledgement the stored row already names, or one repeated, changes nothing: the row is not written again.
  it('leaves the stored row of a channel post that already names the server id as it is', async () => {
    const post = { id: 'POST9', remoteJid: '120363@newsletter', fromMe: true };
    await readyAdapter();
    fakeStore.update.mockClear();

    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7009' }, status: 2 } }]);

    expect(fakeStore.update).toHaveBeenCalledTimes(1);
    const change = (fakeStore.update.mock.calls[0] as unknown[])[2] as (stored: {
      key: { server_id?: string };
    }) => { key: { server_id?: string } } | null;
    expect(change({ key: {} })?.key.server_id).toBe('7009');
    expect(change({ key: { server_id: '7009' } })).toBeNull();
  });

  // The database can refuse the rewrite of the row the acknowledgement names the id for: the adapter that saw it still
  // knows the id, and a delete of the post reads it from there, as the library keeps it for its own socket only.
  it('deletes a channel post for everyone with the server id the store refused to keep', async () => {
    const post = { id: 'POST10', remoteJid: '120363@newsletter', fromMe: true };
    const adapter = await readyAdapter();
    fakeStore.getMessage.mockResolvedValue({
      key: { ...post },
      message: { conversation: 'hi' },
      messageTimestamp: 1700000001,
    });
    fakeStore.update.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );
    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7010' }, status: 2 } }]);
    await new Promise(resolve => setImmediate(resolve));
    fakeSock.sendMessage.mockClear();
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'REVOKE10' }, messageTimestamp: 1700000002 });

    await adapter.deleteMessage('120363@newsletter', 'POST10', true);

    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120363@newsletter',
      { delete: { ...post, server_id: '7010' } },
      expect.anything(),
    );
  });

  // And one the adapter never saw the acknowledgement of (a restart, or a replaced connection) reads it from the row, so
  // the refused rewrite is kept to be written once the store answers, as a delete or an edit of a copy is.
  it('keeps the server id of a channel post the store refused to rewrite, to write it once the store answers', async () => {
    const post = { id: 'POST11', remoteJid: '120363@newsletter', fromMe: true };
    const onStoredChangeRefused = jest.fn();
    await readyAdapter({ onStoredChangeRefused });
    fakeStore.update.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );

    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7011' }, status: 2 } }]);
    await new Promise(resolve => setImmediate(resolve));

    expect(onStoredChangeRefused).toHaveBeenCalledTimes(1);
    const [kept] = onStoredChangeRefused.mock.calls[0] as [
      { messageId: string; changeId: string; raw: string; kind: string },
    ];
    expect(kept).toMatchObject({ messageId: 'POST11', kind: 'server-id' });

    const fresh = newAdapter();
    await fresh.initialize({});
    fakeStore.update.mockClear();
    await fresh.restoreStoredChange(kept.raw);

    expect(fakeStore.update).toHaveBeenCalledWith('db-uuid-1', 'POST11', expect.any(Function));
    const change = (fakeStore.update.mock.calls[0] as unknown[])[2] as (stored: {
      key: { server_id?: string };
    }) => { key: { server_id?: string } } | null;
    expect(change({ key: {} })?.key.server_id).toBe('7011');
    expect(change({ key: { server_id: '7011' } })).toBeNull();
  });

  // A refusal that is not the database being unavailable is logged and nothing is kept, as for any other change.
  it('keeps nothing of the server id of a channel post when the rewrite fails for another reason', async () => {
    const post = { id: 'POST12', remoteJid: '120363@newsletter', fromMe: true };
    const onStoredChangeRefused = jest.fn();
    await readyAdapter({ onStoredChangeRefused });
    fakeStore.update.mockRejectedValueOnce(new Error('Unexpected token'));

    fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7012' }, status: 2 } }]);
    await new Promise(resolve => setImmediate(resolve));

    expect(onStoredChangeRefused).not.toHaveBeenCalled();
  });

  // An unlink that overtakes the rewrite takes what the account wrote with it: nothing is kept for the next account.
  it('keeps nothing of the server id of a channel post whose rewrite an unlink overtook', async () => {
    const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    try {
      const post = { id: 'POST13', remoteJid: '120363@newsletter', fromMe: true };
      const onStoredChangeRefused = jest.fn();
      let loggedOut!: () => void;
      const unlinked = new Promise<void>(resolve => (loggedOut = resolve));
      const adapter = newAdapter();
      await adapter.initialize(noopCallbacks({ onStoredChangeRefused, onDisconnected: () => loggedOut() }));
      fakeSock.fire('connection.update', { connection: 'open' });
      let refuse!: (error: Error) => void;
      const writing = new Promise<void>(reached =>
        fakeStore.update.mockImplementationOnce(() => {
          reached();
          return new Promise<void>((_resolve, reject) => (refuse = reject));
        }),
      );
      fakeSock.fire('messages.update', [{ key: post, update: { key: { ...post, server_id: '7013' }, status: 2 } }]);
      await writing;
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      await unlinked;

      refuse(Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }));
      await new Promise(resolve => setImmediate(resolve));

      expect(onStoredChangeRefused).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
    }
  });

  // The socket a send is handed to can be torn down while the library is still writing to it: a
  // stop or logout then answers 409 like any other interrupted send, not a raw Connection Closed 500.
  it('a send whose socket is torn down while it is in flight reads as not ready', async () => {
    const adapter = await readyAdapter();
    fakeSock.sendMessage.mockImplementation(() => {
      (adapter as unknown as { sock: unknown }).sock = null;
      return Promise.reject(new Error('Connection Closed'));
    });
    await expect(adapter.sendTextMessage('628111@s.whatsapp.net', 'hello')).rejects.toBeInstanceOf(EngineNotReadyError);
  });

  it('a send that fails on a socket still in place rethrows the failure as is', async () => {
    const adapter = await readyAdapter();
    const failure = new Error('not-acceptable');
    fakeSock.sendMessage.mockRejectedValue(failure);
    await expect(adapter.sendTextMessage('628111@s.whatsapp.net', 'hello')).rejects.toBe(failure);
  });

  // sendMessage awaits IQs (group roster, devices, sessions) before it relays the message, and WhatsApp
  // answers a throttled one with a numeric code on the Boom. Every other path maps these to a retryable 503.
  it.each([
    [429, EngineThrottledError],
    [408, EngineTransportError],
  ])('a WhatsApp %s answer to a query the send awaits is a retryable 503, not a bare 500', async (code, expected) => {
    const adapter = await readyAdapter();
    fakeSock.sendMessage.mockRejectedValue(new Boom('rate-overlimit', { data: code }));
    const rejection = adapter.sendTextMessage('628111@s.whatsapp.net', 'hello');
    await expect(rejection).rejects.toBeInstanceOf(expected);
    await expect(rejection).rejects.toBeInstanceOf(EngineTransportError);
  });

  // The throttle is WhatsApp refusing this account's traffic, which is what the breaker watches for; the send
  // itself provably went nowhere, so its admission is given back.
  it('a throttled send is known to have sent nothing and still feeds the send breaker', async () => {
    const adapter = await readyAdapter();
    fakeSock.sendMessage.mockRejectedValue(new Boom('rate-overlimit', { data: 429 }));
    const error: unknown = await adapter.sendTextMessage('628111@s.whatsapp.net', 'hello').catch((e: unknown) => e);
    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(true);
  });

  // A query that timed out may have been answered after the caller gave up, so nothing is claimed about the
  // send: its admission stays held, and the timeout is a transport fault the breaker leaves to reconnects.
  it('a send whose awaited query timed out is not known to have sent nothing and stays off the breaker', async () => {
    const adapter = await readyAdapter();
    fakeSock.sendMessage.mockRejectedValue(new Boom('timed out', { data: 408 }));
    const error: unknown = await adapter.sendTextMessage('628111@s.whatsapp.net', 'hello').catch((e: unknown) => e);
    expect(sentNothing(error)).toBe(false);
    expect(countsTowardSendBreaker(error)).toBe(false);
    // The message itself was not written, which is all a batch says of it.
    expect(wasNeverWritten(error)).toBe(true);
  });

  // The library's own write timeout (promiseTimeout) carries statusCode 408 and an object data, not a numeric
  // WhatsApp code. Its frame may already be on the socket, so it must not become a retryable 503.
  it('leaves the local socket-write timeout of a send unmapped', async () => {
    const adapter = await readyAdapter();
    const timedOut = new Boom('Timed Out', { statusCode: 408, data: { stack: 'Error\n    at x' } });
    fakeSock.sendMessage.mockRejectedValue(timedOut);
    const rejection = adapter.sendTextMessage('628111@s.whatsapp.net', 'hello');
    await expect(rejection).rejects.toBe(timedOut);
    await expect(rejection).rejects.not.toBeInstanceOf(EngineTransportError);
    expect(wasNeverWritten(timedOut)).toBe(false);
  });

  // Such as the lookup of a group the account has left. The error itself propagates, so the answer stays what it was,
  // the breaker goes on counting it, and the admission and the Idempotency-Key stay held.
  describe.each([
    ['any other WhatsApp refusal', () => new Boom('forbidden', { data: 403 })],
    ['a failure to encrypt', () => new Boom('All encryptions failed', { statusCode: 500, data: { failed: [] } })],
  ])('%s', (_failure, raise) => {
    it.each<[string, (adapter: BaileysAdapter) => Promise<unknown>]>([
      ['a person', adapter => adapter.sendTextMessage('628111@s.whatsapp.net', 'hello')],
      ['a group', adapter => adapter.sendTextMessage('120363000000000001@g.us', 'hello')],
      ['a status', adapter => adapter.postTextStatus('hello', { recipients: ['628111@c.us'] })],
    ])('of a send to %s propagates untouched, as one that wrote nothing', async (_to, send) => {
      const adapter = await readyAdapter();
      const raised = raise();
      fakeSock.sendMessage.mockRejectedValue(raised);
      const error: unknown = await send(adapter).catch((e: unknown) => e);
      expect(error).toBe(raised);
      expect(countsTowardSendBreaker(error)).toBe(true);
      expect(sentNothing(error)).toBe(false);
      expect(wasNeverWritten(error)).toBe(true);
    });
  });

  /** An adapter for a session started behind a proxy, which every fetch it makes must leave through. */
  const proxiedAdapter = async (): Promise<BaileysAdapter> => {
    const adapter = new BaileysAdapter({
      sessionId: 'sess-1',
      dbSessionId: 'db-uuid-1',
      authDir: './data/baileys',
      messageStore: fakeStore,
      proxyUrl: 'socks5://proxy.invalid:1080',
    });
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  /** Run the preview generator the last send handed Baileys, the way the library itself would. */
  const runPreviewGenerator = async (): Promise<void> => {
    const calls = fakeSock.sendMessage.mock.calls as Array<[unknown, unknown, { getUrlInfo: (t: string) => unknown }]>;
    await calls[calls.length - 1][2].getUrlInfo('https://example.com');
  };

  // The preview generator fetches a URL out of the message text, which is caller-supplied egress
  // like a media URL: on a proxied session it must leave through the session proxy (#1626).
  it('generates the link preview of a text send through the session proxy', async () => {
    const preview = jest.spyOn(safeLinkPreview, 'generateSafeLinkPreview').mockResolvedValue(undefined);
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    const adapter = await proxiedAdapter();

    await adapter.sendTextMessage('628111@s.whatsapp.net', 'see https://example.com');
    await runPreviewGenerator();

    expect(preview).toHaveBeenCalledWith('https://example.com', { sessionProxyUrl: 'socks5://proxy.invalid:1080' });
    preview.mockRestore();
  });

  // Every OTHER text-bearing send (an edit, a reply) shares one options builder, so it carries the
  // same responsibility as a plain text send and reaches more routes.
  it('generates the link preview of an edit through the session proxy', async () => {
    const preview = jest.spyOn(safeLinkPreview, 'generateSafeLinkPreview').mockResolvedValue(undefined);
    const own = {
      key: { id: 'TARGET', remoteJid: '628111@s.whatsapp.net', fromMe: true },
      message: { conversation: 'hi' },
    };
    fakeStore.getMessage.mockResolvedValue(own);
    fakeSock.sendMessage.mockResolvedValue({ key: { ...own.key }, messageTimestamp: 1700000010 });
    const adapter = await proxiedAdapter();

    await adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'see https://example.com');
    await runPreviewGenerator();

    expect(preview).toHaveBeenCalledWith('https://example.com', { sessionProxyUrl: 'socks5://proxy.invalid:1080' });
    preview.mockRestore();
  });

  it('emits onMessageCreate for the own send so message.sent fires (parity with the wwjs engine)', async () => {
    const onMessageCreate = jest.fn();
    // A realistic own-send return: fromMe + remoteJid + content, which the API-send echo path maps.
    fakeSock.sendMessage.mockResolvedValue({
      key: { id: 'OUT1', fromMe: true, remoteJid: '628111@s.whatsapp.net' },
      message: { conversation: 'hello' },
      messageTimestamp: 1700000001,
    });
    const adapter = await readyAdapter({ onMessageCreate });
    await adapter.sendTextMessage('628111@s.whatsapp.net', 'hello');
    // The echo is emitted off the response path via an async mapMessage chain; let it settle.
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));

    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    expect(onMessageCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'OUT1', fromMe: true, body: 'hello', type: 'text' }),
    );
  });

  it('skips the own-send echo when the returned message carries no neutral content (best-effort)', async () => {
    const onMessageCreate = jest.fn();
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    const adapter = await readyAdapter({ onMessageCreate });
    await adapter.sendTextMessage('628111@s.whatsapp.net', 'hi');
    await new Promise(resolve => setImmediate(resolve));

    expect(onMessageCreate).not.toHaveBeenCalled();
  });

  it('sendTextMessage resolves a phone-dialect 1:1 id to the known LID (463 tctoken fix)', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue('484848@lid') } };
    const adapter = await readyAdapter();
    await adapter.sendTextMessage('628111@c.us', 'hello');
    expect(fakeSock.signalRepository.lidMapping.getLIDForPN).toHaveBeenCalledWith('628111@s.whatsapp.net');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '484848@lid',
      { text: 'hello', linkPreview: null },
      safeSendOptions(),
    );
  });

  // Resolving a contact's LID at send time is the one place a cold contact's mapping is learned
  // before any message arrives; without writing it back, a later message-target ownership check
  // comparing the stored key's lid against a phone-dialect chatId rejects a message that IS in chat.
  it('sendTextMessage records the resolved LID back into the session store (device-stripped)', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue('484848:3@lid') } };
    const adapter = await readyAdapter();
    const store = (adapter as unknown as { sessionStore: { addLidMappings: (m: unknown[]) => void } }).sessionStore;
    const spy = jest.spyOn(store, 'addLidMappings');

    await adapter.sendTextMessage('628111@c.us', 'hello');

    // The device suffix (:3) is stripped — that is the key the lid->phone lookup reads.
    expect(spy).toHaveBeenCalledWith([{ lid: '484848@lid', pn: '628111@s.whatsapp.net' }], false);
  });

  it('sendTextMessage uses the canonical phone jid when no LID mapping is known', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue(null) } };
    const adapter = await readyAdapter();
    await adapter.sendTextMessage('628111@c.us', 'hello');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'hello', linkPreview: null },
      safeSendOptions(),
    );
  });

  // Brazil, Mexico and Argentina numbers exist on WhatsApp under another digit string than the one typed (the
  // ninth digit). The number check reports the id WhatsApp knows, and the send goes there, not to the typed one.
  it.each([
    ['the phone jid', null, '551187654321@s.whatsapp.net'],
    ['the lid known for it', '484848@lid', '484848@lid'],
  ])('sendTextMessage addresses a first-contact send to the id the number check reported: %s', async (_, lid, to) => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    fakeSock.onWhatsApp.mockResolvedValue([{ jid: '551187654321@s.whatsapp.net', exists: true }]);
    const getLIDForPN = jest.fn((pn: string) => Promise.resolve(pn === '551187654321@s.whatsapp.net' ? lid : null));
    fakeSock.signalRepository = { lidMapping: { getLIDForPN } };
    const adapter = await readyAdapter();

    await adapter.sendTextMessage('5511987654321@c.us', 'hello');

    expect(fakeSock.onWhatsApp).toHaveBeenCalledWith('5511987654321@s.whatsapp.net');
    expect(getLIDForPN).toHaveBeenLastCalledWith('551187654321@s.whatsapp.net');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(to, { text: 'hello', linkPreview: null }, safeSendOptions());
  });

  it('sendTextMessage honors the chat disappearing timer when one is cached (#473)', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    const adapter = await readyAdapter();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', ephemeralExpiration: 604800 }]);
    await adapter.sendTextMessage('628111@s.whatsapp.net', 'hello');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'hello', linkPreview: null },
      // The disappearing timer still rides on the same options object the generator now shares.
      expect.objectContaining({ ephemeralExpiration: 604800, getUrlInfo: expect.any(Function) as unknown }) as unknown,
    );
  });

  it('sendTextMessage de-normalizes mentions to engine jids (#530)', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    const adapter = await readyAdapter();
    await adapter.sendTextMessage('120@g.us', 'hi @62811', ['62811@c.us']);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120@g.us',
      { text: 'hi @62811', mentions: ['62811@s.whatsapp.net'], linkPreview: null },
      safeSendOptions(),
    );
  });

  it('sendTextMessage omits the mentions key when none are given (no behavior change)', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'OUT1' }, messageTimestamp: 1700000001 });
    const adapter = await readyAdapter();
    await adapter.sendTextMessage('120@g.us', 'plain', []);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120@g.us',
      { text: 'plain', linkPreview: null },
      safeSendOptions(),
    );
  });

  it('getNumberId resolves via onWhatsApp and returns a NEUTRAL jid (never @s.whatsapp.net)', async () => {
    fakeSock.onWhatsApp.mockResolvedValue([{ jid: '628111@s.whatsapp.net', exists: true }]);
    const adapter = await readyAdapter();
    // Must cross the engine boundary in the neutral dialect, matching whatsapp-web.js (<phone>@c.us).
    await expect(adapter.getNumberId('628111')).resolves.toBe('628111@c.us');
    await expect(adapter.checkNumberExists('628111')).resolves.toBe(true);
  });

  it('getNumberId returns null when the number is not on WhatsApp', async () => {
    fakeSock.onWhatsApp.mockResolvedValue([{ jid: '628111@s.whatsapp.net', exists: false }]);
    const adapter = await readyAdapter();
    await expect(adapter.getNumberId('628111')).resolves.toBeNull();
    await expect(adapter.checkNumberExists('628111')).resolves.toBe(false);
  });

  // Baileys' onWhatsApp resolves undefined when the usync query goes unanswered — it has no else
  // branch after `if (results)`. Coalescing that to null reports "this number is not on WhatsApp",
  // which is a claim about the number rather than about the query that never came back.
  it('getNumberId reports an unanswered lookup instead of claiming the number is not on WhatsApp', async () => {
    fakeSock.onWhatsApp.mockResolvedValue(undefined);
    const adapter = await readyAdapter();
    await expect(adapter.getNumberId('628111')).rejects.toBeInstanceOf(EngineTransportError);
    await expect(adapter.checkNumberExists('628111')).rejects.toBeInstanceOf(EngineTransportError);
  });

  // A server error node and a connection that closes mid-query reject onWhatsApp with a raw Boom. Both are a
  // failure to ask, so the route answers its documented 503, never a 500 and never a verdict on the number.
  it('getNumberId reports a rate-limited lookup as throttled and any other rejection as a transport failure', async () => {
    const adapter = await readyAdapter();
    fakeSock.onWhatsApp.mockRejectedValue(Object.assign(new Error('rate-overlimit'), { data: 429 }));
    await expect(adapter.getNumberId('628111')).rejects.toBeInstanceOf(EngineThrottledError);

    fakeSock.onWhatsApp.mockRejectedValue(
      Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }),
    );
    await expect(adapter.getNumberId('628111')).rejects.toBeInstanceOf(EngineTransportError);
    await expect(adapter.checkNumberExists('628111')).rejects.toBeInstanceOf(EngineTransportError);
  });

  // An empty array is a real answer: Baileys returns [] when there is nothing to query.
  it('getNumberId still returns null for an empty result, which is an answer and not a failure', async () => {
    fakeSock.onWhatsApp.mockResolvedValue([]);
    const adapter = await readyAdapter();
    await expect(adapter.getNumberId('628111')).resolves.toBeNull();
  });

  it('sendChatState maps typing -> composing presence', async () => {
    const adapter = await readyAdapter();
    await adapter.sendChatState('628111@s.whatsapp.net', 'typing');
    expect(fakeSock.sendPresenceUpdate).toHaveBeenCalledWith('composing', '628111@s.whatsapp.net');
  });

  it('sendChatState swallows a presence failure (best-effort, mirrors wwjs) (#583 R4)', async () => {
    const adapter = await readyAdapter();
    fakeSock.sendPresenceUpdate.mockRejectedValueOnce(new Error('No LID for user'));
    await expect(adapter.sendChatState('628111@s.whatsapp.net', 'typing')).resolves.toBeUndefined();
  });

  it('messaging methods throw EngineNotReadyError before the connection is open', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    await expect(adapter.sendTextMessage('x', 'y')).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.checkNumberExists('628111')).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.getNumberId('628111')).rejects.toBeInstanceOf(EngineNotReadyError);
    await expect(adapter.sendChatState('628111@s.whatsapp.net', 'typing')).rejects.toBeInstanceOf(EngineNotReadyError);
  });
});

describe('BaileysAdapter inbound fan-out', () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const baileys = jest.requireMock('@whiskeysockets/baileys') as {
    getContentType: jest.Mock;
    normalizeMessageContent: jest.Mock;
  };

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    baileys.getContentType.mockReturnValue('conversation');
    // clearAllMocks() wipes call history but keeps implementations, so a prior test's
    // normalizeMessageContent override would leak into the next; reset it to the identity default.
    baileys.normalizeMessageContent.mockImplementation((c: unknown) => c);
  });

  it('routes an inbound (not fromMe) message to onMessage with a neutral shape', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IN1' },
          message: { conversation: 'hi there' },
          messageTimestamp: 1700000002,
          pushName: 'Alice',
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { id: string; body: string; type: string; fromMe: boolean };
    expect(msg).toMatchObject({ id: 'IN1', body: 'hi there', type: 'text', fromMe: false });
  });

  it('routes a status broadcast to onMessage with the poster in author (so the status store can ingest it)', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          // A contact's status: remoteJid is the shared channel, the poster is in participant.
          key: { remoteJid: 'status@broadcast', participant: '628111@s.whatsapp.net', fromMe: false, id: 'ST1' },
          message: { conversation: 'my status' },
          messageTimestamp: 1700000002,
          pushName: 'Alice',
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { id: string; author?: string; isStatusBroadcast: boolean };
    // Regression lock: buildIncomingStatus needs author to resolve the poster — without it the
    // status resolves to the status@broadcast pseudo-JID and is dropped before ingest.
    expect(msg).toMatchObject({ id: 'ST1', isStatusBroadcast: true, author: '628111@c.us' });
  });

  it('extracts text-status styling (backgroundArgb/font) from the extended-text content', async () => {
    baileys.getContentType.mockReturnValue('extendedTextMessage');
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: 'status@broadcast', participant: '628111@s.whatsapp.net', fromMe: false, id: 'ST2' },
          message: { extendedTextMessage: { text: 'styled story', backgroundArgb: 0xff123456, font: 3 } },
          messageTimestamp: 1700000002,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { backgroundColor?: string; font?: number };
    expect(msg.backgroundColor).toBe('#123456');
    expect(msg.font).toBe(3);
  });

  it('extracts coordinates from an ephemeral (disappearing) location message', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    const inner = {
      locationMessage: { degreesLatitude: 24.1, degreesLongitude: 55.2, name: 'Office', address: '1 Main St' },
    };
    baileys.getContentType.mockReturnValue('locationMessage');
    baileys.normalizeMessageContent.mockReturnValue(inner); // unwrap the ephemeral wrapper
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'LOC1' },
          message: { ephemeralMessage: { message: inner } }, // wrapped location
          messageTimestamp: 1700000002,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { location?: Record<string, unknown> };
    expect(msg.location).toMatchObject({
      latitude: 24.1,
      longitude: 55.2,
      description: 'Office',
      address: '1 Main St',
    });
  });

  it('handles a rejected async history consumer without an unhandled rejection', async () => {
    const onHistoryMessages = jest.fn().mockRejectedValue(new Error('history unavailable'));
    const adapter = newAdapter();
    await adapter.initialize({ onHistoryMessages });
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [],
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'H_FAIL' },
          message: { conversation: 'history' },
          messageTimestamp: 1700000000,
        },
      ],
    });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(onHistoryMessages).toHaveBeenCalledTimes(1);
  });

  it.each(['stored', 'refused'])(
    'hands on an edit of a message the history sync brings once its batch is %s',
    async outcome => {
      let settle!: () => void;
      const onHistoryMessages = jest.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            settle = outcome === 'stored' ? resolve : () => reject(new Error('history unavailable'));
          }),
      );
      const onMessageEdited = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onHistoryMessages, onMessageEdited });
      baileys.getContentType.mockImplementation((content: object) => Object.keys(content)[0]);
      const key = (id: string) => ({ remoteJid: '628111@s.whatsapp.net', fromMe: false, id });
      const editOf = (id: string) => ({
        key: key(`EDIT-${id}`),
        message: { protocolMessage: { type: 14, key: key(id), editedMessage: { conversation: 'edited' } } },
        messageTimestamp: 1700000060,
      });
      const edited = () => onMessageEdited.mock.calls.map(([event]: [{ messageId: string }]) => event.messageId);

      fakeSock.fire('messaging-history.set', {
        contacts: [],
        chats: [],
        messages: [{ key: key('H1'), message: { conversation: 'history' }, messageTimestamp: 1700000000 }],
      });
      fakeSock.fire('messages.upsert', { type: 'notify', messages: [editOf('H1'), editOf('ELSEWHERE')] });
      await waitUntil(() => edited().length > 0, 2000);
      await new Promise(resolve => setImmediate(resolve));
      expect(edited()).toEqual(['ELSEWHERE']);

      settle();
      await waitUntil(() => edited().length > 1, 2000);
      expect(edited()).toEqual(['ELSEWHERE', 'H1']);
    },
  );

  it('maps an ephemeral-wrapped history message to its real type and body (not unknown/empty)', async () => {
    const onHistoryMessages = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onHistoryMessages });
    const inner = { conversation: 'disappearing hello' };
    baileys.normalizeMessageContent.mockReturnValue(inner); // unwrap the ephemeral wrapper
    baileys.getContentType.mockReturnValue('conversation');
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [],
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'H1' },
          message: { ephemeralMessage: { message: inner } },
          messageTimestamp: 1700000000,
          pushName: 'Alice',
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(onHistoryMessages).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const mapped = onHistoryMessages.mock.calls[0][0] as Array<{ id: string; type: string; body: string }>;
    expect(mapped[0]).toMatchObject({ id: 'H1', type: 'text', body: 'disappearing hello' });
  });

  it('tells how far the delivery of an own history message had come, and nothing of a received one', async () => {
    const onHistoryMessages = jest.fn();
    await newAdapter().initialize({ onHistoryMessages });
    baileys.getContentType.mockReturnValue('conversation');
    const message = (id: string, fromMe: boolean, status?: number) => ({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe, id },
      message: { conversation: id },
      messageTimestamp: 1700000000,
      status,
    });
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [],
      messages: [
        message('DELIVERED', true, 3),
        message('PLAYED', true, 5),
        message('UNTOLD', true),
        message('IN', false, 4),
      ],
    });
    await waitUntil(() => onHistoryMessages.mock.calls.length > 0, 2000);
    const [mapped] = onHistoryMessages.mock.calls[0] as [Array<{ id: string; deliveryStatus?: string }>];
    expect(mapped.map(({ id, deliveryStatus }) => [id, deliveryStatus])).toEqual([
      ['DELIVERED', 'delivered'],
      ['PLAYED', 'read'],
      ['UNTOLD', undefined],
      ['IN', undefined],
    ]);
  });

  describe('a received album photo carries its album id on the live and history paths', () => {
    const albumPhoto = (id: string) => ({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id },
      message: {
        imageMessage: { mimetype: 'image/jpeg' },
        messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: 'HEADER' } } },
      },
      messageTimestamp: 1700000000,
    });
    const settled = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    };

    it('on the live path', async () => {
      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      baileys.getContentType.mockReturnValue('imageMessage');

      fakeSock.fire('messages.upsert', { type: 'notify', messages: [albumPhoto('LIVE1')] });
      await waitUntil(() => onMessage.mock.calls.length > 0, 2000);

      expect((onMessage.mock.calls[0] as [{ album?: unknown }])[0].album).toEqual({ id: 'HEADER' });
    });

    it('on the history path', async () => {
      const onHistoryMessages = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onHistoryMessages });
      baileys.getContentType.mockReturnValue('imageMessage');

      fakeSock.fire('messaging-history.set', { contacts: [], chats: [], messages: [albumPhoto('HIST1')] });
      await settled();

      const [mapped] = (onHistoryMessages.mock.calls[0] as [Array<{ album?: unknown }>])[0];
      expect(mapped.album).toEqual({ id: 'HEADER' });
    });

    it('and an HD copy the id of the message it copies, live and from history', async () => {
      const onMessage = jest.fn();
      const onHistoryMessages = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage, onHistoryMessages });
      const inner = { imageMessage: { mimetype: 'image/jpeg' } };
      baileys.normalizeMessageContent.mockReturnValue(inner);
      baileys.getContentType.mockReturnValue('imageMessage');
      const copy = (id: string) => ({
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id },
        message: {
          associatedChildMessage: { message: inner },
          messageContextInfo: { messageAssociation: { associationType: 10, parentMessageKey: { id: 'STANDARD' } } },
        },
        messageTimestamp: 1700000000,
      });

      fakeSock.fire('messages.upsert', { type: 'notify', messages: [copy('HDLIVE1')] });
      await waitUntil(() => onMessage.mock.calls.length > 0, 2000);
      fakeSock.fire('messaging-history.set', { contacts: [], chats: [], messages: [copy('HDHIST1')] });
      await settled();

      const live = (onMessage.mock.calls[0] as [{ hdCopyOf?: string; album?: unknown }])[0];
      const [stored] = (onHistoryMessages.mock.calls[0] as [Array<{ hdCopyOf?: string }>])[0];
      expect([live.hdCopyOf, live.album, stored.hdCopyOf]).toEqual(['STANDARD', undefined, 'STANDARD']);
    });
  });

  it('carries the Click-to-WhatsApp ad attribution of a received message, live and from history', async () => {
    const onMessage = jest.fn();
    const onHistoryMessages = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onHistoryMessages });
    baileys.getContentType.mockReturnValue('extendedTextMessage');
    const fromAd = (id: string) => ({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id },
      message: {
        extendedTextMessage: {
          text: "Hi, I'd like more information",
          contextInfo: {
            externalAdReply: { sourceType: 'ad', sourceId: '120000000000000001', thumbnail: new Uint8Array([1]) },
            conversionSource: 'FB_Ads',
            ctwaPayload: new Uint8Array([2]),
          },
        },
      },
      messageTimestamp: 1700000000,
    });
    const referral = { sourceType: 'ad', sourceId: '120000000000000001', conversionSource: 'FB_Ads' };

    fakeSock.fire('messages.upsert', { type: 'notify', messages: [fromAd('ADLIVE1')] });
    await waitUntil(() => onMessage.mock.calls.length > 0, 2000);
    fakeSock.fire('messaging-history.set', { contacts: [], chats: [], messages: [fromAd('ADHIST1')] });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    const live = (onMessage.mock.calls[0] as [{ adReferral?: unknown }])[0];
    const [stored] = (onHistoryMessages.mock.calls[0] as [Array<{ adReferral?: unknown }>])[0];
    expect(live.adReferral).toEqual(referral);
    expect(stored.adReferral).toEqual(referral);
  });

  it('flags what the AI agent of a business wrote, received and own, live and from history', async () => {
    const onMessage = jest.fn();
    const onMessageCreate = jest.fn();
    const onHistoryMessages = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageCreate, onHistoryMessages });
    baileys.getContentType.mockReturnValue('conversation');
    const message = (id: string, fromMe: boolean, mark?: boolean) => ({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe, id },
      message: { conversation: 'We open at nine.' },
      messageTimestamp: 1700000000,
      ...(mark === undefined ? {} : { is1PBizBotMessage: mark }),
    });
    const flags = (messages: IncomingMessage[]) => messages.map(m => [m.id, m.isAiGenerated]);

    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [message('AI', false, true), message('PERSON', false), message('OWN_AI', true, true)],
    });
    await waitUntil(() => onMessage.mock.calls.length > 1 && onMessageCreate.mock.calls.length > 0, 2000);
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [],
      messages: [message('AI_H', false, true), message('PERSON_H', false, false), message('OWN_AI_H', true, true)],
    });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    const received = (onMessage.mock.calls as Array<[IncomingMessage]>).map(([m]) => m);
    expect(flags(received)).toEqual([
      ['AI', true],
      ['PERSON', undefined],
    ]);
    expect(received[1]).not.toHaveProperty('isAiGenerated');
    expect(flags((onMessageCreate.mock.calls as Array<[IncomingMessage]>).map(([m]) => m))).toEqual([['OWN_AI', true]]);
    const [stored] = onHistoryMessages.mock.calls[0] as [IncomingMessage[]];
    expect(flags(stored)).toEqual([
      ['AI_H', true],
      ['PERSON_H', undefined],
      ['OWN_AI_H', true],
    ]);
  });

  describe('commerce messages map the same way on the live and history paths', () => {
    // An order in a disappearing chat, a shared product card, and a share of the whole catalog (the
    // `catalog` arm of productMessage, with no product id).
    const commerceMessages = [
      {
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'ORDER_MSG' },
        message: { ephemeralMessage: { message: { orderMessage: { orderId: 'ORDER1', token: 'TOKEN1' } } } },
        messageTimestamp: 1700000050,
      },
      {
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PRODUCT_MSG' },
        message: {
          productMessage: {
            product: { productId: 'PROD1', title: 'Sample' },
            businessOwnerJid: '628111@s.whatsapp.net',
          },
        },
        messageTimestamp: 1700000051,
      },
      {
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'CATALOG_MSG' },
        message: { productMessage: { catalog: { title: 'Store' }, businessOwnerJid: '628111@s.whatsapp.net' } },
        messageTimestamp: 1700000052,
      },
    ];

    beforeEach(() => {
      baileys.getContentType.mockImplementation(realGetContentType);
      // Baileys unwraps ephemeralMessage (among other wrappers) to the inner message.
      baileys.normalizeMessageContent.mockImplementation(
        (m?: { ephemeralMessage?: { message?: unknown } }) => m?.ephemeralMessage?.message ?? m,
      );
    });

    const expectCommerce = (mapped: IncomingMessage[]): void => {
      const byId = new Map(mapped.map(m => [m.id, m]));
      expect(byId.get('ORDER_MSG')).toMatchObject({ type: 'order', order: { orderId: 'ORDER1', token: 'TOKEN1' } });
      expect(byId.get('PRODUCT_MSG')).toMatchObject({
        type: 'product',
        product: { productId: 'PROD1', title: 'Sample', businessOwnerJid: '628111@c.us' },
      });
      expect(byId.get('CATALOG_MSG')).toMatchObject({ type: 'unknown', body: 'Store' });
      expect(byId.get('CATALOG_MSG')?.product).toBeUndefined();
    };

    it('live: carries the order and product ids and types a catalog share as unknown', async () => {
      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', { type: 'notify', messages: commerceMessages });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      expect(onMessage).toHaveBeenCalledTimes(3);
      expectCommerce((onMessage.mock.calls as Array<[IncomingMessage]>).map(([m]) => m));
    });

    it('history sync: carries the order and product ids and types a catalog share as unknown', async () => {
      const onHistoryMessages = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onHistoryMessages });
      fakeSock.fire('messaging-history.set', { contacts: [], chats: [], messages: commerceMessages });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      expect(onHistoryMessages).toHaveBeenCalledTimes(1);
      expectCommerce((onHistoryMessages.mock.calls as Array<[IncomingMessage[]]>)[0][0]);
    });
  });

  describe('messages with no content of their own are dropped on the live and history paths', () => {
    // A poll vote rides with its messageContextInfo, which protobuf decodes first (field 35 before 50);
    // it must not decide the type. A vote in a disappearing chat arrives wrapped.
    const nonContent: Array<[string, Record<string, unknown>]> = [
      [
        'VOTE',
        {
          messageContextInfo: { messageSecret: 'cw==' },
          pollUpdateMessage: { pollCreationMessageKey: { id: 'POLL1' }, vote: { encPayload: 'eA==', encIv: 'eA==' } },
        },
      ],
      [
        'VOTE_EPHEMERAL',
        { ephemeralMessage: { message: { pollUpdateMessage: { pollCreationMessageKey: { id: 'POLL1' } } } } },
      ],
      ['PIN', { pinInChatMessage: { key: { id: 'M1' }, type: 1 } }],
      ['KEEP', { keepInChatMessage: { key: { id: 'M1' }, keepType: 1 } }],
      ['ALBUM', { albumMessage: { expectedImageCount: 2 } }],
      ['ENC_REACTION', { encReactionMessage: { targetMessageKey: { id: 'M1' } } }],
      ['EVENT_RSVP', { encEventResponseMessage: { eventCreationMessageKey: { id: 'EV1' } } }],
      ['EVENT_EDIT', { secretEncryptedMessage: { targetMessageKey: { id: 'EV1' }, secretEncType: 1 } }],
      ['ENC_COMMENT', { encCommentMessage: { targetMessageKey: { id: 'M1' } } }],
      ['COMMENT', { commentMessage: { message: { conversation: 'a comment' }, targetMessageKey: { id: 'M1' } } }],
      ['STATUS_NOTE', { statusNotificationMessage: { originalMessageKey: { id: 'ST1' }, type: 2 } }],
      ['POLL_OPTION', { pollAddOptionMessage: { pollCreationMessageKey: { id: 'POLL1' } } }],
      [
        'CALL_ANSWER',
        {
          interactiveResponseMessage: {
            body: { text: 'Allowed' },
            nativeFlowResponseMessage: { name: 'call_permission_request', paramsJson: '{"response":"accept"}' },
          },
        },
      ],
    ];
    const batch = (fromMe: boolean) => [
      ...nonContent.map(([id, message]) => ({
        key: { remoteJid: '628111@s.whatsapp.net', fromMe, id },
        message,
        messageTimestamp: 1700000060,
      })),
      {
        key: { remoteJid: '628111@s.whatsapp.net', fromMe, id: 'TEXT' },
        message: { conversation: 'a real message' },
        messageTimestamp: 1700000061,
      },
    ];

    beforeEach(() => {
      baileys.getContentType.mockImplementation(realGetContentType);
      baileys.normalizeMessageContent.mockImplementation(
        (m?: { ephemeralMessage?: { message?: unknown } }) => m?.ephemeralMessage?.message ?? m,
      );
    });

    it.each([
      ['received', false, 'onMessage'],
      ['sent from the phone', true, 'onMessageCreate'],
    ] as const)('live, %s: emits and stores only the real message', async (_label, fromMe, callback) => {
      const emitted = jest.fn();
      const adapter = newAdapter();
      const logger = (adapter as unknown as { logger: { debug: (m: string, meta?: unknown) => void } }).logger;
      const debug = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
      await adapter.initialize({ [callback]: emitted });
      fakeSock.fire('messages.upsert', { type: 'notify', messages: batch(fromMe) });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));

      expect(emitted).toHaveBeenCalledTimes(1);
      expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ id: 'TEXT', type: 'text' }));
      const stored = fakeStore.put.mock.calls as Array<[string, { key: { id: string } }]>;
      expect(stored.map(([, m]) => m.key.id)).toEqual(['TEXT']);
      expect(debug).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ msgId: 'VOTE', contentType: 'pollUpdateMessage' }),
      );
    });

    it('live: drops a comment Baileys upserts again once it decrypted it', async () => {
      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      const text = (id: string) => ({
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id },
        message: { conversation: 'a comment' },
        messageTimestamp: 1700000060,
      });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [{ ...text('COMMENT'), commentMetadata: { commentParentKey: { id: 'M1' } } }, text('PLAIN')],
      });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));

      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'PLAIN' }));
      const stored = fakeStore.put.mock.calls as Array<[string, { key: { id: string } }]>;
      expect(stored.map(([, m]) => m.key.id)).toEqual(['PLAIN']);
    });

    it('history sync: keeps only the real message', async () => {
      const onHistoryMessages = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onHistoryMessages });
      fakeSock.fire('messaging-history.set', { contacts: [], chats: [], messages: batch(false) });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      expect(onHistoryMessages).toHaveBeenCalledTimes(1);
      const mapped = (onHistoryMessages.mock.calls as Array<[IncomingMessage[]]>)[0][0];
      expect(mapped.map(m => m.id)).toEqual(['TEXT']);
    });

    it('wires onPollVote through the BaileysEvents host', async () => {
      const onPollVote = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onPollVote });
      const { events } = adapter as unknown as { events: { host: { getOnPollVote: () => unknown } } };
      expect(events.host.getOnPollVote()).toBe(onPollVote);
    });
  });

  it('surfaces inbound @mentions as neutral mentionedIds (contextInfo.mentionedJid)', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '120@g.us', participant: '628222@s.whatsapp.net', fromMe: false, id: 'IN_MENTION' },
          message: {
            extendedTextMessage: { text: '@628111 hi', contextInfo: { mentionedJid: ['628111@s.whatsapp.net'] } },
          },
          messageTimestamp: 1700000002,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { mentionedIds?: string[] };
    expect(msg.mentionedIds).toEqual(['628111@c.us']);
  });

  it('omits mentionedIds on an inbound message without @mentions', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IN_NOMENTION' },
          message: { conversation: 'plain text' },
          messageTimestamp: 1700000003,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { mentionedIds?: string[] };
    expect(msg.mentionedIds).toBeUndefined();
  });

  it('canonicalizes an inbound message JID from @s.whatsapp.net to @c.us', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IN_C' },
          message: { conversation: 'hi' },
          messageTimestamp: 1700000002,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { from: string; to: string; chatId: string };
    expect(msg.from).toBe('628111@c.us');
    expect(msg.to).toBe('628999@c.us'); // self (fakeSock.user is 628999)
    expect(msg.chatId).toBe('628111@c.us');
  });

  it('retains the raw LID sender after a history phone mapping', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    // History sync supplies the lid -> phone mapping the resolver needs.
    fakeSock.fire('messaging-history.set', { lidPnMappings: [{ lid: '111@lid', pn: '628111@s.whatsapp.net' }] });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '111@lid', fromMe: false, id: 'IN_LID' },
          message: { conversation: 'hi from lid' },
          messageTimestamp: 1700000005,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { from: string; isLidSender?: boolean };
    expect(msg.from).toBe('111@lid'); // display resolution does not change chat identity
    expect(msg.isLidSender).toBe(true); // still flagged: the raw sender was a lid
  });

  it('retains a sender LID while recording its explicit key phone pairing', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    // No history-sync mapping this time; the inbound key itself carries remoteJid + remoteJidAlt,
    // which is the only place a fresh @lid sender's number is revealed on the key in baileys v7.
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '111@lid',
            fromMe: false,
            id: 'IN_LID_KEY',
            remoteJidAlt: '628111@s.whatsapp.net',
          },
          message: { conversation: 'hi from lid' },
          messageTimestamp: 1700000005,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { from: string; isLidSender?: boolean };
    expect(msg.from).toBe('111@lid'); // the reported pair bridges the phone through the shared directory
    expect(msg.isLidSender).toBe(true);
  });

  it('keeps an unresolved @lid sender as @lid end-to-end (no mapping known)', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '111@lid', fromMe: false, id: 'IN_LID_RAW' },
          message: { conversation: 'hi from unknown lid' },
          messageTimestamp: 1700000005,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { from: string; chatId: string; isLidSender?: boolean };
    expect(msg.from).toBe('111@lid'); // unresolved: kept as a privacy id, not faked into a phone
    expect(msg.chatId).toBe('111@lid');
    expect(msg.isLidSender).toBe(true);
  });

  it('routes a fromMe message to onMessageCreate (outgoing), not onMessage', async () => {
    const onMessage = jest.fn();
    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageCreate });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'OUT2' },
          message: { conversation: 'sent from phone' },
          messageTimestamp: 1700000003,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
  });

  // WhatsApp replays what it queued while the session was down, and Baileys tags that batch
  // 'append' (messages-recv.js: `node.attrs.offline ? 'append' : 'notify'`). Those messages
  // necessarily predate the reconnect, so a timestamp gate drops exactly the traffic an operator
  // most needs. Real history arrives on messaging-history.set instead, which never dispatches.
  it('processes an append upsert that predates the reconnect (WhatsApp offline queue)', async () => {
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'QUEUED_WHILE_DOWN' },
          message: { conversation: 'sent while the gateway was down' },
          messageTimestamp: Math.floor(Date.now() / 1000) - 3600, // an hour before the reconnect
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  // The invariant the offline-queue case above rests on: real history is bulk, arrives on its own
  // event, and is handed over dispatch-free. Nothing here reaches the message webhook.
  it('never dispatches bulk history as an inbound message', async () => {
    const onMessage = jest.fn();
    const onHistoryMessages = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onHistoryMessages });
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [],
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'HIST' },
          message: { conversation: 'from the history sync' },
          messageTimestamp: 1700000000,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(onHistoryMessages).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('still processes an append upsert timestamped after this connection opened (reconnect edge case, #703)', async () => {
    // Baileys can tag a genuinely new message 'append' when it arrives in the same window as a
    // reconnect's state-sync handshake; only the message's own timestamp vs. connectedAt should
    // decide history vs. live, not the batch's type tag.
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('connection.update', { connection: 'open' }); // sets connectedAt
    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'FRESH' },
          message: { conversation: 'hi right after reconnect' },
          messageTimestamp: Math.floor(Date.now() / 1000),
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalled();
  });

  // Baileys echoes every API send back through messages.upsert tagged 'append', and sendContent()
  // already emits onMessageCreate for it via emitOwnSendEcho(). The echo is told apart by its id,
  // which the adapter recorded when it sent; nothing else on the batch distinguishes it from a
  // message the phone typed while the gateway was down.
  it('does not double-fire onMessageCreate for the append echo of a message this session sent', async () => {
    fakeSock.sendMessage.mockResolvedValue({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'OWN_ECHO' },
      message: { conversation: 'sent by us' },
      messageTimestamp: 1700000001,
    });
    const onMessage = jest.fn();
    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageCreate });
    fakeSock.fire('connection.update', { connection: 'open' });
    await adapter.sendTextMessage('628111@s.whatsapp.net', 'sent by us');
    await new Promise(r => setImmediate(r));
    expect(onMessageCreate).toHaveBeenCalledTimes(1); // the adapter's own echo

    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'OWN_ECHO' },
          message: { conversation: 'sent by us' },
          messageTimestamp: 1700000001,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageCreate).toHaveBeenCalledTimes(1); // the library echo added nothing
  });

  /**
   * Makes the socket write a change as the library does: its echo comes in at once, under the id the change was sent
   * with, and WhatsApp's answer when the returned function is given it.
   */
  const writesAChange = (echo: { key: object; message: object }): ((stanza: unknown) => void) => {
    fakeSock.sendMessage.mockImplementation((_jid: string, _content: unknown, options: { messageId: string }) => {
      const sent = { ...echo, key: { ...echo.key, id: options.messageId } };
      fakeSock.fire('messages.upsert', { type: 'append', messages: [sent] });
      return Promise.resolve(sent);
    });
    let answer!: (stanza: unknown) => void;
    fakeSock.waitForMessage.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
    return answer;
  };
  const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  const ACCEPTED = { tag: 'ack', attrs: { class: 'message' } };

  it.each(['\u{1f44d}', ''])('announces an API reaction with text %p once WhatsApp accepted it', async reaction => {
    jest
      .requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys')
      .getContentType.mockImplementation(realGetContentType);
    fakeSock.user = { id: '628000@s.whatsapp.net' };
    const target = {
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'TARGET' },
      message: { conversation: 'hello' },
    };
    const echo = {
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true },
      message: { reactionMessage: { key: target.key, text: reaction } },
      messageTimestamp: Math.floor(Date.now() / 1000),
    };
    fakeStore.getMessage.mockResolvedValue(target);
    const answer = writesAChange(echo);
    const onMessageReaction = jest.fn();
    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageReaction, onMessageCreate });
    fakeSock.fire('connection.update', { connection: 'open' });
    const reacting = adapter.reactToMessage('628111@c.us', 'TARGET', reaction);
    await settled();
    expect(fakeSock.sendMessage).toHaveBeenCalledTimes(1);
    expect(onMessageReaction).not.toHaveBeenCalled();
    answer(ACCEPTED);
    await reacting;
    await settled();
    expect(onMessageReaction).toHaveBeenCalledTimes(1);
    expect(onMessageReaction).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'TARGET',
        chatId: '628111@c.us',
        senderId: '628000@c.us',
        reaction,
      }),
    );
    expect(onMessageCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['delete', '628111@s.whatsapp.net', true],
    ['edit', '628111@s.whatsapp.net', true],
    ['delete', '123456789@lid', true],
    ['delete', '120363000@g.us', false],
  ] as const)('announces an API %s in %s once WhatsApp accepted it', async (operation, chatId, fromMe) => {
    jest
      .requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys')
      .getContentType.mockImplementation(realGetContentType);
    fakeSock.user = { id: '628000@s.whatsapp.net' };
    fakeSock.groupMetadata.mockResolvedValue({
      id: chatId,
      participants: [{ id: fakeSock.user.id, admin: 'admin' }],
    });
    const target = {
      key: { remoteJid: chatId, fromMe, id: 'TARGET', participant: '628111@s.whatsapp.net' },
      message: { conversation: 'hello' },
      messageTimestamp: SENT_AT,
    };
    const echo = {
      key: { remoteJid: chatId, fromMe: true },
      message: {
        protocolMessage: {
          key: target.key,
          type: operation === 'delete' ? 0 : 14,
          ...(operation === 'edit' ? { editedMessage: { conversation: 'updated' } } : {}),
        },
      },
      messageTimestamp: 1700000001,
    };
    fakeStore.getMessage.mockResolvedValue(target);
    const answer = writesAChange(echo);
    const onMessageRevoked = jest.fn();
    const onMessageEdited = jest.fn();
    const onMessageCreate = jest.fn();
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageRevoked, onMessageEdited, onMessageCreate, onMessage });
    fakeSock.fire('connection.update', { connection: 'open' });
    const changing =
      operation === 'delete'
        ? adapter.deleteMessage(chatId, 'TARGET', true)
        : adapter.editMessage(chatId, 'TARGET', 'updated');
    await settled();
    expect(fakeSock.sendMessage).toHaveBeenCalledTimes(1);
    expect(onMessageRevoked).not.toHaveBeenCalled();
    expect(onMessageEdited).not.toHaveBeenCalled();
    answer(ACCEPTED);
    await changing;
    await settled();
    const callback = operation === 'delete' ? onMessageRevoked : onMessageEdited;
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: chatId.replace('@s.whatsapp.net', '@c.us'),
        ...(operation === 'delete'
          ? { id: 'TARGET', revokedId: 'TARGET', body: '' }
          : { messageId: 'TARGET', body: 'updated' }),
      }),
      // A revoke also says who made it: here the account's own API delete.
      ...(operation === 'delete' ? [{ fromMe: true }] : []),
    );
    expect(operation === 'delete' ? onMessageEdited : onMessageRevoked).not.toHaveBeenCalled();
    expect(onMessageCreate).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses it', { tag: 'ack', attrs: { class: 'message', error: '401' } }, EngineRefusedError],
    ['cannot process it', { tag: 'ack', attrs: { class: 'message', error: '500' } }, EngineTransportError],
  ])('announces no API reaction when WhatsApp %s, though the library echoed it', async (_l, stanza, type) => {
    jest
      .requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys')
      .getContentType.mockImplementation(realGetContentType);
    const key = { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'TARGET' };
    fakeStore.getMessage.mockResolvedValue({ key, message: { conversation: 'hello' } });
    const answer = writesAChange({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true },
      message: { reactionMessage: { key, text: '+' } },
    });
    const onMessageReaction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageReaction });
    fakeSock.fire('connection.update', { connection: 'open' });
    const reacting = adapter.reactToMessage('628111@c.us', 'TARGET', '+');
    await settled();
    answer(stanza);
    await expect(reacting).rejects.toBeInstanceOf(type);
    await settled();
    expect(onMessageReaction).not.toHaveBeenCalled();
  });

  // No route ever gave a client the id of a change, so an ack or a receipt that names it says nothing to anyone.
  it('raises no ack and no receipt for the stanza that carried a change, only for messages', async () => {
    fakeStore.getMessage.mockResolvedValue({
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'TARGET' },
      message: { conversation: 'hello' },
    });
    const onMessageAck = jest.fn();
    const onMessageReceipt = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageAck, onMessageReceipt });
    fakeSock.fire('connection.update', { connection: 'open' });
    await adapter.reactToMessage('628111@c.us', 'TARGET', '+');
    const [, , { messageId }] = fakeSock.sendMessage.mock.calls[0] as [string, unknown, { messageId: string }];
    const report = (id: string): void => {
      const key = { remoteJid: '628111@s.whatsapp.net', fromMe: true, id };
      fakeSock.fire('messages.update', [{ key, update: { status: 0 } }]);
      fakeSock.fire('messages.update', [{ key, update: { status: 3 } }]);
      const receipt = { userJid: '628111@s.whatsapp.net', readTimestamp: 1700000002 };
      fakeSock.fire('message-receipt.update', [{ key: { ...key, remoteJid: '120363000@g.us' }, receipt }]);
    };

    report(messageId);
    await settled();
    expect(onMessageAck).not.toHaveBeenCalled();
    expect(onMessageReceipt).not.toHaveBeenCalled();

    report('TARGET');
    await settled();
    expect(onMessageAck).toHaveBeenCalledTimes(2);
    expect(onMessageReceipt).toHaveBeenCalledTimes(1);
  });

  // The account's own phone kept working while the gateway was down. WhatsApp replays what it sent
  // in that window through the same 'append' tag as the API echo above, and only the id says it is
  // not ours. It is an outgoing message the session never saw, so it goes out as onMessageCreate.
  it('delivers a message the phone sent while the gateway was down', async () => {
    const onMessage = jest.fn();
    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageCreate });
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'TYPED_ON_PHONE' },
          message: { conversation: 'replied from the phone during the outage' },
          messageTimestamp: Math.floor(Date.now() / 1000) - 3600,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageCreate).toHaveBeenCalledTimes(1);
  });

  // WhatsApp re-delivers a node whose ack was lost on a socket drop. The inbound path is deduped by
  // the session's insert oracle, but the own-send path dispatches message.sent whatever the insert
  // did, so a phone-sent message delivered twice has to be caught before it leaves the adapter. The
  // store already holds everything this session delivered or sent, and it survives a restart.
  it('does not dispatch a phone-sent message twice when WhatsApp re-delivers it', async () => {
    const replayed = {
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'TYPED_ON_PHONE' },
      message: { conversation: 'replied from the phone during the outage' },
      messageTimestamp: Math.floor(Date.now() / 1000) - 3600,
    };
    fakeStore.getMessage.mockResolvedValueOnce(null).mockResolvedValueOnce(replayed);
    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageCreate });
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('messages.upsert', { type: 'append', messages: [replayed] });
    await new Promise(r => setImmediate(r));
    expect(onMessageCreate).toHaveBeenCalledTimes(1);

    fakeSock.fire('messages.upsert', { type: 'append', messages: [replayed] }); // the unacked re-delivery
    await new Promise(r => setImmediate(r));
    expect(onMessageCreate).toHaveBeenCalledTimes(1);
  });

  // The inbound insert oracle dedupes the webhook and WS fan-out, but the message:received plugin
  // hook runs before it, so a re-delivered inbound message has to stop here too.
  it('does not dispatch a received message twice when WhatsApp re-delivers it', async () => {
    const received = {
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'INBOUND_REDELIVERED' },
      message: { conversation: 'hello' },
      messageTimestamp: Math.floor(Date.now() / 1000) - 60,
    };
    fakeStore.getMessage.mockResolvedValueOnce(null).mockResolvedValueOnce(received);
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('messages.upsert', { type: 'notify', messages: [received] });
    await new Promise(r => setImmediate(r));
    fakeSock.fire('messages.upsert', { type: 'append', messages: [received] }); // the unacked re-delivery
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('still dispatches a received message when the store cannot be read', async () => {
    fakeStore.getMessage.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'INBOUND_STORE_DOWN' },
          message: { conversation: 'hello' },
          messageTimestamp: Math.floor(Date.now() / 1000),
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  // A story is not a conversation: the projector drops an own status post rather than reporting it,
  // so downloading its media first is work nothing consumes, and a story is a full-size photo.
  it('does not download the media of a status the account posted from its phone', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      downloadMediaMessage: jest.Mock;
    };
    baileys.getContentType.mockReturnValue('imageMessage');
    baileys.downloadMediaMessage.mockClear();

    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageCreate });
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: 'status@broadcast', fromMe: true, id: 'OWN_STATUS_1' },
          message: { imageMessage: { mimetype: 'image/jpeg', caption: 'from the phone' } },
          messageTimestamp: Math.floor(Date.now() / 1000) - 60,
        },
      ],
    });
    await new Promise(r => setImmediate(r));

    expect(baileys.downloadMediaMessage).not.toHaveBeenCalled();
    // Still reported, so nothing downstream changes: only the download is skipped.
    expect(onMessageCreate).toHaveBeenCalledTimes(1);
  });

  // A store that cannot answer must not be read as "this was never sent": the only other outcome is
  // the handler's catch, which drops the message, and Baileys acks the node before emitting it, so
  // WhatsApp never sends it again. Fail open, and take the duplicate risk instead of the loss.
  it('still delivers a phone-sent message when the message store read fails', async () => {
    fakeStore.getMessage.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    const onMessageCreate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageCreate });
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'TYPED_WHILE_DB_BUSY' },
          message: { conversation: 'sent from the phone while the database was locked' },
          messageTimestamp: Math.floor(Date.now() / 1000) - 60,
        },
      ],
    });
    await new Promise(r => setImmediate(r));

    expect(onMessageCreate).toHaveBeenCalledTimes(1);
  });

  it('emits onMessageAck from messages.update with a neutral status', async () => {
    const onMessageAck = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageAck });
    const key = { id: 'OUT1', remoteJid: '6281111111111@s.whatsapp.net', fromMe: true };
    fakeSock.fire('messages.update', [{ key, update: { status: 3 } }]);
    expect(onMessageAck).toHaveBeenCalledWith('OUT1', 'delivered', '6281111111111@c.us');
  });

  it('carries the update key chat on onMessageAck, canonicalized', async () => {
    const onMessageAck = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageAck });
    fakeSock.fire('messages.update', [
      { key: { id: 'OUT2', remoteJid: '6281111111111@s.whatsapp.net' }, update: { status: 2 } },
      { key: { id: 'OUT3', remoteJid: '120363000000000000@g.us' }, update: { status: 3 } },
    ]);
    expect(onMessageAck).toHaveBeenCalledWith('OUT2', 'sent', '6281111111111@c.us');
    expect(onMessageAck).toHaveBeenCalledWith('OUT3', 'delivered', '120363000000000000@g.us');
  });

  it('emits onMessageReceipt from message-receipt.update for a group message the account sent', async () => {
    const onMessageReceipt = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageReceipt });
    fakeSock.fire('message-receipt.update', [
      {
        key: { id: 'OUT1', remoteJid: '120363000000000001@g.us', fromMe: true },
        receipt: { userJid: '628222@s.whatsapp.net', readTimestamp: 1700000000 },
      },
    ]);
    expect(onMessageReceipt).toHaveBeenCalledWith({
      messageId: 'OUT1',
      chatId: '120363000000000001@g.us',
      participant: '628222@c.us',
      status: 'read',
      timestamp: 1700000000,
    });
  });

  it('reports a group message as delivered through onMessageAck once every member has received it', async () => {
    const group = '120363000000000001@g.us';
    const onMessageAck = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageAck });
    // A lid-addressed group: the roster lists each member's lid with the phone number beside it. Once, so the
    // answer does not outlive this test: the roster is read a single time and then cached.
    fakeSock.groupMetadata.mockResolvedValueOnce({
      id: group,
      subject: 'Team',
      participants: [
        { id: '111111111111111@lid', phoneNumber: '628222@s.whatsapp.net' },
        { id: '222222222222222@lid', phoneNumber: '628333@s.whatsapp.net' },
      ],
    });
    const delivered = (userJid: string) => ({
      key: { id: 'OUT1', remoteJid: group, fromMe: true },
      receipt: { userJid, receiptTimestamp: 1700000000 },
    });
    const settle = async (): Promise<void> => {
      for (let hop = 0; hop < 3; hop++) await new Promise(resolve => setImmediate(resolve));
    };

    fakeSock.fire('message-receipt.update', [delivered('111111111111111@lid')]);
    await settle();
    expect(onMessageAck).not.toHaveBeenCalled();

    fakeSock.fire('message-receipt.update', [delivered('222222222222222@lid'), delivered('222222222222222@lid')]);
    await settle();
    expect(onMessageAck.mock.calls).toEqual([['OUT1', 'delivered', group]]);
    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
  });

  it('inbound image: downloads media and exposes base64 + caption as body', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      downloadMediaMessage: jest.Mock;
    };
    baileys.getContentType.mockReturnValue('imageMessage');
    const imgBuf = Buffer.from('PNGBYTES');
    baileys.downloadMediaMessage.mockResolvedValue(streamOf(imgBuf));

    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IMG1' },
          message: { imageMessage: { mimetype: 'image/png', caption: 'look at this' } },
          messageTimestamp: 1700000020,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as {
      id: string;
      body: string;
      type: string;
      media: { mimetype: string; data: string };
    };
    expect(msg.type).toBe('image');
    expect(msg.body).toBe('look at this');
    expect(msg.media).toEqual({ mimetype: 'image/png', data: imgBuf.toString('base64') });
  });

  it.each([
    ['downloads', 'true'],
    ['marks as omitted', 'false'],
  ])('inbound video note: types it as video, %s its media and keeps its quote', async (_label, enabled) => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      downloadMediaMessage: jest.Mock;
    };
    baileys.getContentType.mockImplementation(realGetContentType);
    const clip = Buffer.from('MP4BYTES');
    baileys.downloadMediaMessage.mockResolvedValue(streamOf(clip));
    const prev = process.env.MEDIA_DOWNLOAD_ENABLED;
    process.env.MEDIA_DOWNLOAD_ENABLED = enabled;
    try {
      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PTV1' },
            message: {
              ptvMessage: {
                mimetype: 'video/mp4',
                fileLength: 8,
                contextInfo: { stanzaId: 'ORIG1', quotedMessage: { conversation: 'the original' } },
              },
            },
            messageTimestamp: 1700000020,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const msg = onMessage.mock.calls[0][0] as IncomingMessage;
      expect(msg.type).toBe('video');
      expect(msg.quotedMessage).toEqual({ id: 'ORIG1', body: 'the original' });
      if (enabled === 'true') {
        expect(msg.media).toEqual({ mimetype: 'video/mp4', data: clip.toString('base64') });
      } else {
        expect(msg.media).toEqual({ mimetype: 'video/mp4', omitted: true, sizeBytes: 8 });
        expect(baileys.downloadMediaMessage).not.toHaveBeenCalled();
      }
    } finally {
      if (prev === undefined) delete process.env.MEDIA_DOWNLOAD_ENABLED;
      else process.env.MEDIA_DOWNLOAD_ENABLED = prev;
    }
  });

  it('inbound media: skips the download entirely when the declared fileLength exceeds the cap', async () => {
    const prev = process.env.MEDIA_DOWNLOAD_MAX_BYTES;
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '10';
    try {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const baileys = jest.requireMock('@whiskeysockets/baileys') as {
        getContentType: jest.Mock;
        downloadMediaMessage: jest.Mock;
      };
      baileys.getContentType.mockReturnValue('documentMessage');
      baileys.downloadMediaMessage.mockClear();

      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'BIG1' },
            message: { documentMessage: { mimetype: 'application/pdf', fileName: 'huge.pdf', fileLength: 1000 } },
            messageTimestamp: 1700000030,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const msg = onMessage.mock.calls[0][0] as { media: { omitted?: boolean; data?: string; sizeBytes?: number } };
      expect(msg.media.omitted).toBe(true);
      expect(msg.media.data).toBeUndefined();
      expect(msg.media.sizeBytes).toBe(1000);
      expect(baileys.downloadMediaMessage).not.toHaveBeenCalled(); // over-cap media is never downloaded
    } finally {
      if (prev === undefined) delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
      else process.env.MEDIA_DOWNLOAD_MAX_BYTES = prev;
    }
  });

  it('inbound media: aborts mid-download when the stream exceeds the cap (sender understated size)', async () => {
    const prev = process.env.MEDIA_DOWNLOAD_MAX_BYTES;
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '10';
    try {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const baileys = jest.requireMock('@whiskeysockets/baileys') as {
        getContentType: jest.Mock;
        downloadMediaMessage: jest.Mock;
      };
      baileys.getContentType.mockReturnValue('imageMessage');
      // No declared fileLength (passes the pre-gate), but the stream yields 18 bytes > the 10-byte cap.
      baileys.downloadMediaMessage.mockResolvedValue(streamOf(Buffer.alloc(6), Buffer.alloc(6), Buffer.alloc(6)));

      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'LIAR1' },
            message: { imageMessage: { mimetype: 'image/png' } },
            messageTimestamp: 1700000031,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const msg = onMessage.mock.calls[0][0] as { media: { omitted?: boolean; data?: string } };
      expect(msg.media.omitted).toBe(true);
      expect(msg.media.data).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
      else process.env.MEDIA_DOWNLOAD_MAX_BYTES = prev;
    }
  });

  it('inbound media: skips download and emits the omitted marker when MEDIA_DOWNLOAD_ENABLED=false', async () => {
    const prev = process.env.MEDIA_DOWNLOAD_ENABLED;
    process.env.MEDIA_DOWNLOAD_ENABLED = 'false';
    try {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const baileys = jest.requireMock('@whiskeysockets/baileys') as {
        getContentType: jest.Mock;
        downloadMediaMessage: jest.Mock;
      };
      baileys.getContentType.mockReturnValue('imageMessage');
      baileys.downloadMediaMessage.mockClear();

      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'DISABLED1' },
            message: { imageMessage: { mimetype: 'image/png', caption: 'should not download' } },
            messageTimestamp: 1700000040,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const msg = onMessage.mock.calls[0][0] as { media?: { omitted?: boolean; mimetype?: string }; type: string };
      expect(msg.type).toBe('image');
      expect(msg.media).toBeDefined();
      expect(msg.media?.omitted).toBe(true);
      expect(msg.media?.mimetype).toBe('image/png');
      expect(baileys.downloadMediaMessage).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.MEDIA_DOWNLOAD_ENABLED;
      else process.env.MEDIA_DOWNLOAD_ENABLED = prev;
    }
  });

  it('inbound documentWithCaption: normalizeMessageContent unwraps wrapper, yields non-empty mimetype', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      downloadMediaMessage: jest.Mock;
      normalizeMessageContent: jest.Mock;
    };
    baileys.getContentType.mockReturnValue('documentWithCaptionMessage');
    const docBuf = Buffer.from('PDFBYTES');
    baileys.downloadMediaMessage.mockResolvedValue(streamOf(docBuf));
    // Simulate normalizeMessageContent unwrapping: returns the inner documentMessage.
    baileys.normalizeMessageContent.mockReturnValue({
      documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf', caption: 'Q1 report' },
    });

    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'DOC1' },
          message: {
            documentWithCaptionMessage: {
              message: {
                documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf', caption: 'Q1 report' },
              },
            },
          },
          messageTimestamp: 1700000030,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as {
      type: string;
      body: string;
      media: { mimetype: string; filename?: string; data: string };
    };
    expect(msg.type).toBe('document');
    // The caption rides under the unwrapped documentMessage; reading the raw wrapper would lose it.
    expect(msg.body).toBe('Q1 report');
    expect(msg.media.mimetype).toBe('application/pdf');
    expect(msg.media.filename).toBe('report.pdf');
    expect(msg.media.data).toBe(docBuf.toString('base64'));
  });

  it('extracts ephemeralDuration from an ephemeralMessage-wrapped inbound message (disappearing chat)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      normalizeMessageContent: jest.Mock;
    };
    // Mirror real Baileys: getContentType returns the OUTER key for a wrapped message ('ephemeralMessage')
    // and the inner key once normalized ('extendedTextMessage'). This forces the test through the
    // production normalize-then-getContentType path instead of a mock shortcut — if the adapter forgot to
    // normalize before reading the type/body, the assertions below would fail.
    baileys.getContentType.mockImplementation((m?: { ephemeralMessage?: unknown }) =>
      m?.ephemeralMessage ? 'ephemeralMessage' : 'extendedTextMessage',
    );
    // A live disappearing message arrives wrapped in `ephemeralMessage`; normalizeMessageContent unwraps
    // it to the inner content carrying the body and the timer on `contextInfo.expiration`. Reading the raw
    // (wrapped) content would miss both — the exact case this guards.
    baileys.normalizeMessageContent.mockReturnValue({
      extendedTextMessage: { text: 'vanishes', contextInfo: { expiration: 86400 } },
    });

    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'EPH1' },
          message: {
            ephemeralMessage: {
              message: { extendedTextMessage: { text: 'vanishes', contextInfo: { expiration: 86400 } } },
            },
          },
          messageTimestamp: 1700000040,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { type: string; body: string; ephemeralDuration?: number };
    // The body and type are derived from the normalized inner content, not the ephemeralMessage wrapper.
    expect(msg.type).toBe('text');
    expect(msg.body).toBe('vanishes');
    expect(msg.ephemeralDuration).toBe(86400);
  });

  it('wrapped voice note in a disappearing chat maps to type voice', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      normalizeMessageContent: jest.Mock;
    };
    baileys.getContentType.mockImplementation((m?: { ephemeralMessage?: unknown }) =>
      m?.ephemeralMessage ? 'ephemeralMessage' : 'audioMessage',
    );
    baileys.normalizeMessageContent.mockReturnValue({
      audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' },
    });

    const prev = process.env.MEDIA_DOWNLOAD_ENABLED;
    process.env.MEDIA_DOWNLOAD_ENABLED = 'false'; // omitted-marker path: no download mock needed
    try {
      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'EPHVOICE1' },
            message: {
              ephemeralMessage: {
                message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } },
              },
            },
            messageTimestamp: 1700000041,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const msg = onMessage.mock.calls[0][0] as { type: string };
      expect(msg.type).toBe('voice');
    } finally {
      if (prev === undefined) delete process.env.MEDIA_DOWNLOAD_ENABLED;
      else process.env.MEDIA_DOWNLOAD_ENABLED = prev;
    }
  });

  it('inbound location: populates the location field with coordinates', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValue('locationMessage');

    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'LOC1' },
          message: {
            locationMessage: {
              degreesLatitude: 1.23,
              degreesLongitude: 4.56,
              name: 'Office',
              address: '1 Main St',
            },
          },
          messageTimestamp: 1700000021,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as {
      type: string;
      location: { latitude: number; longitude: number; description?: string; address?: string };
    };
    expect(msg.type).toBe('location');
    expect(msg.location).toEqual({ latitude: 1.23, longitude: 4.56, description: 'Office', address: '1 Main St' });
  });

  it('inbound quoted reply: populates quotedMessage', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValue('extendedTextMessage');

    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'REPLY1' },
          message: {
            extendedTextMessage: {
              text: 'reply text',
              contextInfo: {
                stanzaId: 'QUOTED_ID',
                quotedMessage: { conversation: 'original message' },
              },
            },
          },
          messageTimestamp: 1700000022,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as {
      body: string;
      quotedMessage: { id: string; body: string };
    };
    expect(msg.body).toBe('reply text');
    expect(msg.quotedMessage).toEqual({ id: 'QUOTED_ID', body: 'original message' });
  });

  it('REVOKE protocolMessage: fires onMessageRevoked and NOT onMessage', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValue('protocolMessage');

    const onMessage = jest.fn();
    const onMessageRevoked = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageRevoked });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PROTO1' },
          message: {
            protocolMessage: {
              key: { id: 'ORIGINAL_ID' },
              type: 0, // REVOKE
            },
          },
          messageTimestamp: 1700000023,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageRevoked).toHaveBeenCalledTimes(1);
    expect(fakeStore.put).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const revoked = onMessageRevoked.mock.calls[0][0] as {
      id: string;
      revokedId?: string;
      chatId: string;
      type: string;
      body: string;
    };
    expect(revoked.id).toBe('ORIGINAL_ID');
    // The REVOKE protocolMessage key IS the original, so revokedId mirrors id here.
    expect(revoked.revokedId).toBe('ORIGINAL_ID');
    expect(revoked.chatId).toBe('628111@c.us'); // canonicalized to the neutral dialect
    expect(revoked.type).toBe('revoked');
    expect(revoked.body).toBe('');
  });

  it('EDIT protocolMessage: fires onMessageEdited and NOT onMessage', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValueOnce('protocolMessage').mockReturnValueOnce('conversation');

    const onMessage = jest.fn();
    const onMessageEdited = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageEdited });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '628111@s.whatsapp.net',
            participant: '628111@s.whatsapp.net',
            fromMe: false,
            id: 'PROTO_EDIT',
          },
          message: {
            protocolMessage: {
              key: { id: 'ORIGINAL_MSG_ID' },
              type: 14, // MESSAGE_EDIT
              timestampMs: 1700000030123,
              editedMessage: { conversation: 'New edited message text' },
            },
          },
          messageTimestamp: 1700000000,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageEdited).toHaveBeenCalledTimes(1);
    expect(fakeStore.put).not.toHaveBeenCalled();

    expect(firstEditedMessage(onMessageEdited)).toEqual({
      messageId: 'ORIGINAL_MSG_ID',
      chatId: '628111@c.us',
      body: 'New edited message text',
      senderId: '628111@c.us',
      from: '628111@c.us',
      to: '628999@c.us',
      fromMe: false,
      isGroup: false,
      type: 'text',
      hasMedia: false,
      timestamp: 1700000030,
    });
  });

  it('EDIT protocolMessage: says that an edited business message has the file in its header', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValueOnce('protocolMessage').mockReturnValueOnce('interactiveMessage');
    const onMessageEdited = jest.fn();
    await newAdapter().initialize({ onMessageEdited });
    const editedMessage = {
      interactiveMessage: { header: { documentMessage: { fileName: 'invoice.pdf' } }, body: { text: 'Paid' } },
    };

    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PROTO_EDIT_PROMPT' },
          message: { protocolMessage: { key: { id: 'ORIGINAL_MSG_ID' }, type: 14, editedMessage } },
          messageTimestamp: 1700000035,
        },
      ],
    });
    await new Promise(r => setImmediate(r));

    expect(firstEditedMessage(onMessageEdited)).toMatchObject({ type: 'text', body: 'Paid', hasMedia: true });
  });

  it.each(['imageMessage', 'instantImageMessage'])('EDIT protocolMessage: reads the caption of an %s', async kind => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValueOnce('protocolMessage').mockReturnValueOnce(kind);

    const onMessage = jest.fn();
    const onMessageEdited = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageEdited });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '628111@s.whatsapp.net',
            participant: '628111@s.whatsapp.net',
            fromMe: false,
            id: 'PROTO_EDIT_MEDIA',
          },
          message: {
            protocolMessage: {
              key: { id: 'ORIGINAL_MSG_ID' },
              type: 14, // MESSAGE_EDIT
              editedMessage: {
                [kind]: {
                  caption: 'Edited image caption text',
                  contextInfo: { mentionedJid: ['628222@s.whatsapp.net'] },
                },
              },
            },
          },
          messageTimestamp: 1700000035,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageEdited).toHaveBeenCalledTimes(1);

    const edited = firstEditedMessage(onMessageEdited);
    expect(edited.messageId).toBe('ORIGINAL_MSG_ID');
    expect(edited.chatId).toBe('628111@c.us');
    expect(edited.body).toBe('Edited image caption text');
    expect(edited.senderId).toBe('628111@c.us');
    expect(edited.timestamp).toBe(1700000035);
    expect(edited.type).toBe('image');
    expect(edited.hasMedia).toBe(true);
    expect(edited.mentionedIds).toEqual(['628222@c.us']);
  });

  it('EDIT protocolMessage: correctly maps senderId for own outgoing edits (fromMe = true)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValueOnce('protocolMessage').mockReturnValueOnce('conversation');
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };

    const onMessage = jest.fn();
    const onMessageEdited = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageEdited });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'PROTO_EDIT_SELF' },
          message: {
            protocolMessage: {
              key: { id: 'ORIGINAL_MSG_ID' },
              type: 14, // MESSAGE_EDIT
              editedMessage: { conversation: 'Self-edited text' },
            },
          },
          messageTimestamp: 1700000040,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageEdited).toHaveBeenCalledTimes(1);

    const edited = firstEditedMessage(onMessageEdited);
    expect(edited.messageId).toBe('ORIGINAL_MSG_ID');
    expect(edited.chatId).toBe('628111@c.us');
    expect(edited.body).toBe('Self-edited text');
    expect(edited.senderId).toBe('628999@c.us');
    expect(edited.timestamp).toBe(1700000040);
    expect(edited.from).toBe('628999@c.us');
    expect(edited.to).toBe('628111@c.us');
    expect(edited.fromMe).toBe(true);
  });

  it('EDIT protocolMessage: normalizes group author and mentions for webhook filters', async () => {
    baileys.getContentType.mockReturnValueOnce('protocolMessage').mockReturnValueOnce('extendedTextMessage');
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };

    const onMessageEdited = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageEdited });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '120363000@g.us',
            participant: '628111@s.whatsapp.net',
            fromMe: false,
            id: 'PROTO_EDIT_GROUP',
          },
          message: {
            protocolMessage: {
              key: { id: 'GROUP_MSG_ID' },
              type: 14,
              editedMessage: {
                extendedTextMessage: {
                  text: 'Hello @628222',
                  contextInfo: { mentionedJid: ['628222@s.whatsapp.net'] },
                },
              },
            },
          },
          messageTimestamp: 1700000045,
        },
      ],
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(firstEditedMessage(onMessageEdited)).toEqual(
      expect.objectContaining({
        chatId: '120363000@g.us',
        from: '120363000@g.us',
        to: '628999@c.us',
        senderId: '628111@c.us',
        author: '628111@c.us',
        mentionedIds: ['628222@c.us'],
        isGroup: true,
        type: 'text',
      }),
    );
  });

  it('reads an edit, a revoke and a reaction that arrive inside a wrapper from the unwrapped content', async () => {
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation(
      (m?: { editedMessage?: { message?: unknown }; ephemeralMessage?: { message?: unknown } }) =>
        m?.editedMessage?.message ?? m?.ephemeralMessage?.message ?? m,
    );
    const onMessageEdited = jest.fn();
    const onMessageRevoked = jest.fn();
    const onMessageReaction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageEdited, onMessageRevoked, onMessageReaction });
    const key = (id: string) => ({ remoteJid: '628111@s.whatsapp.net', fromMe: false, id });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: key('WRAPPED_EDIT'),
          message: {
            editedMessage: {
              message: {
                protocolMessage: { key: { id: 'EDITED_ID' }, type: 14, editedMessage: { conversation: 'fixed' } },
              },
            },
          },
          messageTimestamp: 1700000050,
        },
        {
          key: key('WRAPPED_REVOKE'),
          message: { ephemeralMessage: { message: { protocolMessage: { key: { id: 'REVOKED_ID' }, type: 0 } } } },
          messageTimestamp: 1700000051,
        },
        {
          key: key('WRAPPED_REACTION'),
          message: { ephemeralMessage: { message: { reactionMessage: { key: { id: 'REACTED_ID' }, text: 'ok' } } } },
          messageTimestamp: 1700000052,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(firstEditedMessage(onMessageEdited)).toMatchObject({ messageId: 'EDITED_ID', body: 'fixed' });
    expect(onMessageRevoked).toHaveBeenCalledWith(expect.objectContaining({ id: 'REVOKED_ID' }), {
      fromMe: false,
    });
    expect(onMessageReaction).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'REACTED_ID', reaction: 'ok' }),
    );
  });

  it("files an edit, a revoke and a reaction received through a broadcast list under the sender's chat", async () => {
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation((m: unknown) => m);
    const onMessageEdited = jest.fn();
    const onMessageRevoked = jest.fn();
    const onMessageReaction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageEdited, onMessageRevoked, onMessageReaction });
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    const LIST = '1700000000@broadcast';
    const key = (id: string, fromMe = false) =>
      fromMe
        ? { remoteJid: LIST, fromMe, id, participant: '628999@s.whatsapp.net' }
        : { remoteJid: LIST, fromMe, id, participant: '628222@s.whatsapp.net' };
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: key('LIST_EDIT'),
          message: { protocolMessage: { key: { id: 'E1' }, type: 14, editedMessage: { conversation: 'fixed' } } },
          messageTimestamp: 1700000050,
        },
        {
          key: key('LIST_REVOKE'),
          message: { protocolMessage: { key: { id: 'R1' }, type: 0 } },
          messageTimestamp: 1700000051,
        },
        {
          key: key('LIST_REACTION'),
          message: { reactionMessage: { key: { id: 'X1' }, text: 'ok' } },
          messageTimestamp: 1700000052,
        },
        {
          key: key('OWN_REVOKE', true),
          message: { protocolMessage: { key: { id: 'R2' }, type: 0 } },
          messageTimestamp: 1700000053,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    expect(firstEditedMessage(onMessageEdited)).toMatchObject({ messageId: 'E1', chatId: '628222@c.us' });
    expect(onMessageRevoked).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'R1', chatId: '628222@c.us', from: '628222@c.us' }),
      expect.anything(),
    );
    expect(onMessageRevoked).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'R2', chatId: LIST, to: LIST }),
      expect.anything(),
    );
    expect(onMessageReaction).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'X1', chatId: '628222@c.us', senderId: '628222@c.us' }),
    );
  });

  it('reactionMessage: fires onMessageReaction and NOT onMessage', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValue('reactionMessage');

    const onMessage = jest.fn();
    const onMessageReaction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageReaction });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '628111@s.whatsapp.net',
            fromMe: false,
            id: 'REACT1',
            participant: '628111@s.whatsapp.net',
          },
          message: {
            reactionMessage: {
              key: { id: 'TARGET_MSG_ID' },
              text: '👍',
            },
          },
          messageTimestamp: 1700000024,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageReaction).toHaveBeenCalledTimes(1);
    expect(fakeStore.put).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const event = onMessageReaction.mock.calls[0][0] as {
      messageId: string;
      chatId: string;
      reaction: string;
      senderId: string;
    };
    expect(event.messageId).toBe('TARGET_MSG_ID');
    expect(event.chatId).toBe('628111@c.us'); // canonicalized to the neutral dialect
    expect(event.reaction).toBe('👍');
    expect(event.senderId).toBe('628111@c.us'); // canonicalized to the neutral dialect
  });

  it.each(['notify', 'append'])(
    'reactionMessage: attributes a 1:1 reaction made from the phone to the account (%s)',
    async type => {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
      baileys.getContentType.mockReturnValue('reactionMessage');
      const onMessageReaction = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessageReaction });
      fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
      // A 1:1 key from another device of the account names the partner and carries no participant.
      fakeSock.fire('messages.upsert', {
        type,
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'REACT_SELF' },
            message: { reactionMessage: { key: { id: 'TARGET_MSG_ID' }, text: '👍' } },
            messageTimestamp: 1700000024,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      expect(onMessageReaction).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: '628111@c.us', senderId: '628999@c.us', reaction: '👍' }),
      );
    },
  );

  it('reactionMessage: keeps the participant as the reactor of an own group reaction', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    baileys.getContentType.mockReturnValue('reactionMessage');
    const onMessageReaction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessageReaction });
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '120363@g.us', fromMe: true, id: 'REACT_GRP', participant: '628777@s.whatsapp.net' },
          message: { reactionMessage: { key: { id: 'TARGET_MSG_ID' }, text: '👍' } },
          messageTimestamp: 1700000024,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessageReaction).toHaveBeenCalledWith(expect.objectContaining({ senderId: '628777@c.us' }));
  });

  describe('an edit, revoke or reaction checked against the stored original', () => {
    type Key = { remoteJid: string; fromMe: boolean; participant?: string };
    const edit = { protocolMessage: { key: { id: 'TARGET' }, type: 14, editedMessage: { conversation: 'forged' } } };
    const revoke = { protocolMessage: { key: { id: 'TARGET' }, type: 0 } };
    const reaction = { reactionMessage: { key: { id: 'TARGET' }, text: 'ok' } };

    /** Deliver one message whose target, TARGET, is stored under `original`; report which callbacks fired. */
    const deliver = async (original: Key, key: Key, message: Record<string, unknown>) => {
      baileys.getContentType.mockImplementation(realGetContentType);
      fakeStore.getMessage.mockResolvedValue({ key: { ...original, id: 'TARGET' }, message: { conversation: 'x' } });
      const onMessageEdited = jest.fn();
      const onMessageRevoked = jest.fn();
      const onMessageReaction = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessageEdited, onMessageRevoked, onMessageReaction });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [{ key: { ...key, id: 'INCOMING' }, message, messageTimestamp: 1700000060 }],
      });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      return (
        onMessageEdited.mock.calls.length + onMessageRevoked.mock.calls.length + onMessageReaction.mock.calls.length
      );
    };

    const alice = '628111@s.whatsapp.net';
    const bob = '628222@s.whatsapp.net';
    const group = '120363000@g.us';

    it.each([
      ['edit', edit],
      ['revoke', revoke],
    ])('drops a contact %s of a message the account sent them', async (_label, message) => {
      expect(await deliver({ remoteJid: alice, fromMe: true }, { remoteJid: alice, fromMe: false }, message)).toBe(0);
    });

    it.each([
      ['edit', edit],
      ['revoke', revoke],
      ['reaction', reaction],
    ])('drops a %s that targets a message stored in another chat', async (_label, message) => {
      expect(await deliver({ remoteJid: bob, fromMe: false }, { remoteJid: alice, fromMe: false }, message)).toBe(0);
    });

    it('drops a group edit of another member message but keeps a revoke of it when the roster cannot be read', async () => {
      const original = { remoteJid: group, fromMe: false, participant: bob };
      const key = { remoteJid: group, fromMe: false, participant: alice };
      expect(await deliver(original, key, edit)).toBe(0);
      fakeSock.groupMetadata.mockRejectedValueOnce(new Error('item-not-found'));
      expect(await deliver(original, key, revoke)).toBe(1);
    });

    it('keeps a group revoke of another member message only from an admin the group roster shows', async () => {
      const original = { remoteJid: group, fromMe: false, participant: bob };
      const key = { remoteJid: group, fromMe: false, participant: alice };
      const roster = (admin: 'admin' | null) =>
        fakeSock.groupMetadata.mockResolvedValue({
          id: group,
          participants: [
            { id: alice, admin },
            { id: bob, admin: null },
          ],
        });
      try {
        roster(null);
        expect(await deliver(original, key, revoke)).toBe(0);
        roster('admin');
        expect(await deliver(original, key, revoke)).toBe(1);
      } finally {
        fakeSock.groupMetadata.mockReset();
      }
    });

    it.each([
      ['edit', edit],
      ['revoke', revoke],
      ['reaction', reaction],
    ])('keeps a %s by the original author in the same chat', async (_label, message) => {
      expect(await deliver({ remoteJid: alice, fromMe: false }, { remoteJid: alice, fromMe: false }, message)).toBe(1);
    });

    // Baileys files the own-device copy of a broadcast-list send under the list jid, while each
    // recipient reacts from their 1:1 chat, so the chats can never match for a reaction.
    it('keeps a recipient reaction to a broadcast-list message the account sent, but not an edit or revoke', async () => {
      const original = { remoteJid: '1700000000@broadcast', fromMe: true };
      const key = { remoteJid: alice, fromMe: false };
      expect(await deliver(original, key, reaction)).toBe(1);
      expect(await deliver(original, key, edit)).toBe(0);
      expect(await deliver(original, key, revoke)).toBe(0);
      expect(await deliver({ ...original, fromMe: false, participant: bob }, key, reaction)).toBe(0);
    });

    // A broadcast-list message the account received is filed under the list jid with its sender as
    // participant, and Baileys shows it, and files reactions to it, in the 1:1 chat with that sender.
    it('keeps a reaction to a received broadcast-list message from its sender chat, but not from another', async () => {
      const original = { remoteJid: '1700000000@broadcast', fromMe: false, participant: alice };
      expect(await deliver(original, { remoteJid: alice, fromMe: true }, reaction)).toBe(1);
      expect(await deliver(original, { remoteJid: alice, fromMe: false }, reaction)).toBe(1);
      expect(await deliver(original, { ...original }, reaction)).toBe(1);
      expect(await deliver(original, { remoteJid: bob, fromMe: false }, reaction)).toBe(0);
    });

    it('keeps an edit whose chat is an unresolved lid, since it may be the stored phone-number chat', async () => {
      expect(
        await deliver({ remoteJid: alice, fromMe: false }, { remoteJid: '99887766@lid', fromMe: false }, edit),
      ).toBe(1);
    });
  });

  it("no longer shows a revoked message's text as the chat preview", async () => {
    baileys.getContentType.mockImplementation(realGetContentType);
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', name: 'Alice' }]);
    const deliver = async (id: string, message: Record<string, unknown>, messageTimestamp: number) => {
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [{ key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id }, message, messageTimestamp }],
      });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
    };
    await deliver('IN_LAST', { conversation: 'sent to the wrong chat' }, 1700000050);
    expect((await adapter.getChats())[0]?.lastMessage).toBe('sent to the wrong chat');
    await deliver('REVOKE_1', { protocolMessage: { key: { id: 'IN_LAST' }, type: 0 } }, 1700000060);
    expect((await adapter.getChats())[0]?.lastMessage).toBe('');
  });

  describe("a received broadcast-list message previewed in its sender's chat", () => {
    const LIST = '1700000000@broadcast';
    const listKey = (id: string) => ({ remoteJid: LIST, participant: '628222@s.whatsapp.net', fromMe: false, id });
    const original = { key: listKey('L1'), message: { conversation: 'offer' }, messageTimestamp: 1700000050 };
    const preview = async (adapter: BaileysAdapter) => (await adapter.getChats())[0]?.lastMessage;

    const receive = async (): Promise<BaileysAdapter> => {
      baileys.getContentType.mockImplementation(realGetContentType);
      baileys.normalizeMessageContent.mockImplementation((m: unknown) => m);
      const adapter = newAdapter();
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      fakeSock.fire('chats.upsert', [{ id: '628222@s.whatsapp.net', name: 'Bob' }]);
      await deliver(original);
      expect(await preview(adapter)).toBe('offer');
      fakeStore.getMessage.mockResolvedValue(original);
      return adapter;
    };
    const deliver = async (msg: Record<string, unknown>) => {
      fakeSock.fire('messages.upsert', { type: 'notify', messages: [msg] });
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
    };

    it('clears the preview when the sender deletes it', async () => {
      const adapter = await receive();
      await deliver({
        key: listKey('REVOKE_L1'),
        message: { protocolMessage: { key: { id: 'L1' }, type: 0 } },
        messageTimestamp: 1700000060,
      });
      expect(await preview(adapter)).toBe('');
    });

    it('shows the edited text when the sender edits it', async () => {
      const adapter = await receive();
      await deliver({
        key: listKey('EDIT_L1'),
        message: { protocolMessage: { key: { id: 'L1' }, type: 14, editedMessage: { conversation: 'new offer' } } },
        messageTimestamp: 1700000060,
      });
      expect(await preview(adapter)).toBe('new offer');
    });

    it('clears the preview when the account deletes it for itself', async () => {
      const adapter = await receive();
      await adapter.deleteMessage('628222@c.us', 'L1', false);
      expect(await preview(adapter)).toBe('');
    });

    it.each([
      ['its sender', '628222@c.us'],
      ['its list', LIST],
    ])('reports the chat of its sender for a delete naming %s', async (_name, chatId) => {
      const adapter = await receive();
      await expect(adapter.deleteMessage(chatId, 'L1', false)).resolves.toEqual({ engineChatId: '628222@c.us' });
    });
  });

  describe('contentless protocol traffic on the live path (#1568)', () => {
    /** Push one group message through the live upsert handler with Baileys' real content-type resolution. */
    const fireLive = async (
      id: string,
      message: Record<string, unknown>,
    ): Promise<{ onMessage: jest.Mock; debug: jest.SpyInstance }> => {
      baileys.getContentType.mockImplementation(realGetContentType);
      const onMessage = jest.fn();
      const adapter = newAdapter();
      const logger = (adapter as unknown as { logger: { debug: (m: string, meta?: unknown) => void } }).logger;
      const debug = jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id, participant: '628222@s.whatsapp.net' },
            message,
            messageTimestamp: 1700000025,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      return { onMessage, debug };
    };

    // Signal and history-sync traffic with no user content: every top-level key is protocol noise.
    it.each<[string, Record<string, unknown>]>([
      ['a sender-key distribution', { senderKeyDistributionMessage: { groupId: '120363@g.us' } }],
      [
        'a sender-key distribution with its context info',
        { senderKeyDistributionMessage: { groupId: '120363@g.us' }, messageContextInfo: { messageSecret: 'cw==' } },
      ],
      [
        'a sender-key distribution with a message-history notice',
        { senderKeyDistributionMessage: { groupId: '120363@g.us' }, messageHistoryNotice: { contextInfo: {} } },
      ],
      // The only noise key getContentType resolves to itself (it contains `Message` and is not excluded).
      ['a fast-ratchet sender-key distribution', { fastRatchetKeySenderKeyDistributionMessage: { groupId: 'g' } }],
      ['a message-history bundle', { messageHistoryBundle: { mimetype: 'application/octet-stream' } }],
      ['the ring of a group call', { call: { callKey: 'Q0FMTDE=' } }],
      ["a share of a group's root key", { groupRootKeyShare: { keys: [{ keyId: 'k1' }] } }],
      [
        "a chat's root secret",
        { rootSecretDistributeMessage: { chatJid: '120363@g.us' }, messageContextInfo: { messageSecret: 'cw==' } },
      ],
    ])('drops %s without emitting or storing it, and logs the drop', async (_label, message) => {
      const { onMessage, debug } = await fireLive('NOISE1', message);
      expect(onMessage).not.toHaveBeenCalled();
      expect(fakeStore.put).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ msgId: 'NOISE1', remoteJid: '120363@g.us', keys: Object.keys(message) }),
      );
    });

    // No resolvable content type, yet not known noise: a call log (the proto's own `Messsage` spelling
    // fails the `Message` match) or a lone messageContextInfo, which is what a content type newer than
    // the bundled proto decodes to. These keep reaching consumers as `unknown`.
    it.each<[string, Record<string, unknown>]>([
      ['a call log', { callLogMesssage: { isVideo: false, callOutcome: 1, durationSecs: 12 } }],
      ['a bare messageContextInfo', { messageContextInfo: { messageSecret: 'cw==' } }],
    ])('emits and stores %s as unknown, and logs what it holds', async (_label, message) => {
      const { onMessage, debug } = await fireLive('UNK1', message);
      expect(debug).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ action: 'baileys_keep_unmapped', msgId: 'UNK1', keys: Object.keys(message) }),
      );
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect((onMessage.mock.calls[0][0] as { type: string }).type).toBe('unknown');
      expect(fakeStore.put).toHaveBeenCalledTimes(1);
    });

    it('emits a real message that arrives bundled with a sender-key distribution', async () => {
      const { onMessage } = await fireLive('SKDM_TEXT', {
        senderKeyDistributionMessage: { groupId: '120363@g.us' },
        conversation: 'hello group',
      });
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(onMessage.mock.calls[0][0]).toMatchObject({ type: 'text', body: 'hello group' });
    });

    // Baileys merges the decrypted parts of one stanza in the order the stanza lists them, and its content type is the
    // first key that contains `Message`: the fast-ratchet distribution does, so it can stand for a real message.
    it.each<[string, Record<string, unknown>]>([
      [
        'before',
        { fastRatchetKeySenderKeyDistributionMessage: { groupId: '120363@g.us' }, conversation: 'hello group' },
      ],
      [
        'after',
        { conversation: 'hello group', fastRatchetKeySenderKeyDistributionMessage: { groupId: '120363@g.us' } },
      ],
    ])(
      'emits a real message that merged with a fast-ratchet distribution %s it as the text it is',
      async (_where, message) => {
        const { onMessage } = await fireLive('FR_TEXT', message);
        expect(onMessage).toHaveBeenCalledTimes(1);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(onMessage.mock.calls[0][0]).toMatchObject({ type: 'text', body: 'hello group' });
      },
    );

    it('drops a pin that merged after a fast-ratchet distribution as it drops a pin', async () => {
      const { onMessage, debug } = await fireLive('FR_PIN', {
        fastRatchetKeySenderKeyDistributionMessage: { groupId: '120363@g.us' },
        pinInChatMessage: { key: { id: 'X' } },
      });
      expect(onMessage).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ action: 'baileys_drop_non_content', contentType: 'pinInChatMessage' }),
      );
    });

    // Baileys hands a scheduled message over sealed when it arrives, and again under the same id with its text once
    // WhatsApp releases the key. A stored placeholder would make the second one a repeat delivery.
    it('waits for the text of a scheduled message instead of storing it sealed', async () => {
      const { onMessage } = await fireLive('SCHED1', {
        conditionalRevealMessage: { revealKeyId: 'rk1', encIv: 'aXY=', encPayload: 'cGF5bG9hZA==' },
      });
      expect(onMessage).not.toHaveBeenCalled();
      expect(fakeStore.put).not.toHaveBeenCalled();

      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id: 'SCHED1', participant: '628222@s.whatsapp.net' },
            message: { conversation: 'happy new year' },
            messageTimestamp: 1700003600,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(onMessage.mock.calls[0][0]).toMatchObject({ id: 'SCHED1', type: 'text', body: 'happy new year' });
      expect(fakeStore.put).toHaveBeenCalledTimes(1);
    });
  });

  it('learns the lid pair carried on a dropped sender-key distribution before dropping it (#1568)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as { getContentType: jest.Mock };
    // Call order matches message order: the SKDM resolves to undefined (dropped), the following
    // real message to 'conversation'.
    baileys.getContentType.mockReturnValueOnce(undefined).mockReturnValueOnce('conversation');

    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    // An SKDM is the first stanza a fresh @lid group sender emits; its key carries the only
    // lid->phone pair. recordKeyLidMappings runs BEFORE the contentless drop, so the pair must be
    // learned even though the message itself never reaches consumers.
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '120363@g.us',
            fromMe: false,
            id: 'SKDM_LID',
            participant: '111@lid',
            participantAlt: '628111@s.whatsapp.net',
          },
          message: { senderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: 'eA==' } },
          messageTimestamp: 1700000030,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).not.toHaveBeenCalled(); // dropped, not delivered

    // The sender's real message follows, keyed by the bare lid with no Alt of its own; the pair
    // learned from the dropped SKDM's key must resolve its author to the phone.
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '120363@g.us', fromMe: false, id: 'REAL_LID', participant: '111@lid' },
          message: { conversation: 'first real message' },
          messageTimestamp: 1700000031,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect(onMessage).toHaveBeenCalledTimes(1);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const msg = onMessage.mock.calls[0][0] as { author?: string; body: string };
    expect(msg.author).toBe('111@lid');
    expect(msg.body).toBe('first real message');
  });

  it('media download failure: logs the error and emits the omitted marker (no throw)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      downloadMediaMessage: jest.Mock;
    };
    baileys.getContentType.mockReturnValue('imageMessage');
    baileys.downloadMediaMessage.mockRejectedValue(new Error('download failed'));
    // The skip exit builds a marker identical to the one this asserts, so an ambient 'false' would
    // otherwise let the test pass having never reached the download at all.
    const prev = process.env.MEDIA_DOWNLOAD_ENABLED;
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';

    try {
      const onMessage = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IMGFAIL' },
            message: { imageMessage: { mimetype: 'image/jpeg', caption: 'broken', fileLength: 4096 } },
            messageTimestamp: 1700000025,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      // The message is still emitted, and it still says it carried an image. sizeBytes is the DECLARED
      // size: nothing was downloaded, so reporting the cap would lie.
      expect(onMessage).toHaveBeenCalledTimes(1);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const msg = onMessage.mock.calls[0][0] as { media?: unknown; body?: string };
      expect(msg.media).toEqual({ mimetype: 'image/jpeg', omitted: true, sizeBytes: 4096 });
      expect(msg.body).toBe('broken');
      expect(baileys.downloadMediaMessage).toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.MEDIA_DOWNLOAD_ENABLED;
      else process.env.MEDIA_DOWNLOAD_ENABLED = prev;
    }
  });
});

describe('BaileysAdapter media sends', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'M1' }, messageTimestamp: 1700000005 });
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('sendImageMessage sends a Buffer image with caption + mimetype', async () => {
    const adapter = await ready();
    const buf = PNG_BYTES;
    const res = await adapter.sendImageMessage('628111@s.whatsapp.net', {
      mimetype: 'image/png',
      data: buf,
      caption: 'hi',
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        image: buf,
        caption: 'hi',
        mimetype: 'image/png',
      },
      uploadOption(),
    );
    expect(res).toEqual({ id: 'M1', timestamp: 1700000005 });
  });

  it('sendImageMessage de-normalizes media.mentions into the content (#530)', async () => {
    const adapter = await ready();
    await adapter.sendImageMessage('120@g.us', {
      mimetype: 'image/png',
      data: PNG_BYTES,
      caption: 'look @62811',
      mentions: ['62811@c.us'],
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120@g.us',
      expect.objectContaining({ mentions: ['62811@s.whatsapp.net'] }),
      uploadOption(),
    );
  });

  it('resolves a base64 data string to a Buffer (no URL fetch)', async () => {
    const adapter = await ready();
    await adapter.sendDocumentMessage('628111@s.whatsapp.net', {
      mimetype: 'application/pdf',
      data: Buffer.from('PDFDATA').toString('base64'),
      filename: 'doc.pdf',
      caption: 'a document',
    });
    expect(loadRemoteMediaBuffer).not.toHaveBeenCalled();
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        document: Buffer.from('PDFDATA'),
        mimetype: 'application/pdf',
        fileName: 'doc.pdf',
        caption: 'a document',
      },
      uploadOption(),
    );
  });

  it.each([
    [
      'the last part of its URL',
      { data: 'https://cdn.example/blobs/a1/Invoice%20December.pdf?x=1' },
      'Invoice December.pdf',
    ],
    ['the name given', { data: 'https://cdn.example/a1.pdf', filename: 'Invoice.pdf' }, 'Invoice.pdf'],
    ['file, for a URL without a name', { data: 'https://cdn.example/a1/' }, 'file'],
    ['file, for bytes', { data: Buffer.from([1]) }, 'file'],
  ])('names a document after %s', async (_what, media, fileName) => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: Buffer.from([9]), mimetype: 'application/pdf' });
    const adapter = await ready();
    await adapter.sendDocumentMessage('628111@s.whatsapp.net', { mimetype: 'application/pdf', ...media });
    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, Record<string, unknown>];
    expect(content.fileName).toBe(fileName);
  });

  it('fetches a URL data string through the SSRF-guarded loader', async () => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: Buffer.from([9]), mimetype: 'video/mp4' });
    const adapter = await ready();
    await adapter.sendVideoMessage('628111@s.whatsapp.net', { mimetype: '', data: 'https://cdn.example/v.mp4' });
    expect(loadRemoteMediaBuffer).toHaveBeenCalledWith('https://cdn.example/v.mp4', undefined);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        video: Buffer.from([9]),
        caption: undefined,
        mimetype: 'video/mp4',
        jpegThumbnail: null,
      },
      uploadOption(),
    );
  });

  // Baileys runs ffmpeg through a shell on the file itself whenever the content has no thumbnail.
  it('sendVideoMessage hands Baileys the thumbnail made outside it, so it runs no ffmpeg of its own', async () => {
    (describeVideo as jest.Mock).mockResolvedValueOnce({ jpegThumbnail: '/9j/2Q==' });
    const adapter = await ready();

    await adapter.sendVideoMessage('628111@s.whatsapp.net', { mimetype: 'video/mp4', data: Buffer.from([7]) });

    expect(describeVideo).toHaveBeenLastCalledWith(Buffer.from([7]));
    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, Record<string, unknown>];
    expect(content).toHaveProperty('jpegThumbnail', '/9j/2Q==');
  });

  it('sendVideoMessage keeps a null thumbnail null rather than leaving the key for Baileys to fill', async () => {
    const adapter = await ready();

    await adapter.sendVideoMessage('628111@s.whatsapp.net', { mimetype: 'video/mp4', data: Buffer.from([7]) });

    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, Record<string, unknown>];
    expect(content).toHaveProperty('jpegThumbnail', null);
  });

  it('sendAudioMessage sets ptt:false', async () => {
    const adapter = await ready();
    await adapter.sendAudioMessage('628111@s.whatsapp.net', { mimetype: 'audio/mp4', data: Buffer.from([1]) });
    // seconds is always present: an undefined one is what makes Baileys read the file itself.
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        audio: Buffer.from([1]),
        mimetype: 'audio/mp4',
        ptt: false,
        seconds: 0,
      },
      uploadOption(),
    );
  });

  it('sendAudioMessage hands Baileys the duration and waveform read in the child, so it reads nothing itself', async () => {
    const waveform = Uint8Array.from({ length: 64 }, (_, bar) => bar);
    (describeAudio as jest.Mock).mockResolvedValueOnce({ seconds: 7, waveform });
    const adapter = await ready();
    await adapter.sendAudioMessage('628111@s.whatsapp.net', {
      mimetype: 'audio/ogg; codecs=opus',
      data: Buffer.from([1]),
      ptt: true,
    });
    expect(describeAudio).toHaveBeenLastCalledWith(Buffer.from([1]), true);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        audio: Buffer.from([1]),
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: 7,
        waveform,
      },
      uploadOption(),
    );
  });

  /**
   * Audio has no caption, so this tags through contextInfo with no visible @text. It is forwarded
   * anyway because the route accepts it (SendAudioMessageDto extends SendMediaMessageDto) and
   * whatsapp-web.js sends it: dropping it here made the same request notify group participants on
   * one engine and silently not on the other.
   */
  it('sendAudioMessage de-normalizes media.mentions into the content', async () => {
    const adapter = await ready();
    await adapter.sendAudioMessage('120@g.us', {
      mimetype: 'audio/mp4',
      data: Buffer.from([1]),
      mentions: ['62811@c.us'],
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '120@g.us',
      expect.objectContaining({ mentions: ['62811@s.whatsapp.net'] }),
      uploadOption(),
    );
  });

  it('sendAudioMessage with ptt sends a voice note (ptt:true)', async () => {
    const adapter = await ready();
    await adapter.sendAudioMessage('628111@s.whatsapp.net', {
      mimetype: 'audio/ogg; codecs=opus',
      data: Buffer.from([1]),
      ptt: true,
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        audio: Buffer.from([1]),
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: 0,
      },
      uploadOption(),
    );
  });

  it('sendStickerMessage sends the sticker buffer', async () => {
    const adapter = await ready();
    // A REAL WebP (RIFF….WEBP), not an arbitrary byte: Baileys labels every sticker `image/webp`
    // without transcoding, so the adapter guarantees the payload actually is one. A placeholder
    // buffer here would pin the shape this guarantee exists to prevent. Non-WebP conversion and
    // refusal are covered in baileys-sticker-webp.spec.ts.
    const webp = Buffer.from(
      'UklGRlgAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAf1ZQOCAwAAAA0AEAnQEqAQABAAFAJiWgAnS6AfgAA7AA/vLrf/zYFc1z7/f/0uD9Lg/S4P/SkAAA',
      'base64',
    );
    await adapter.sendStickerMessage('628111@s.whatsapp.net', { mimetype: 'image/webp', data: webp });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith('628111@s.whatsapp.net', { sticker: webp }, uploadOption());
  });

  it('sendStickerMessage tags the participants it was given', async () => {
    // A sticker has neither text nor caption, but stickerMessage carries a contextInfo like any other
    // content type, so the tag still reaches the participant. The route accepts the field, so dropping
    // it here left a documented capability doing nothing.
    const adapter = await ready();
    const webp = Buffer.from(
      'UklGRlgAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAf1ZQOCAwAAAA0AEAnQEqAQABAAFAJiWgAnS6AfgAA7AA/vLrf/zYFc1z7/f/0uD9Lg/S4P/SkAAA',
      'base64',
    );
    await adapter.sendStickerMessage('628111@s.whatsapp.net', {
      mimetype: 'image/webp',
      data: webp,
      mentions: ['62811@c.us'],
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        sticker: webp,
        mentions: ['62811@s.whatsapp.net'],
      },
      uploadOption(),
    );
  });

  // A URL send is made by the gateway, not by the socket, so nothing else makes it follow the
  // session's egress proxy: the adapter has to hand its own proxy to the fetch (#1626).
  it('fetches a URL data string through the session proxy on a proxied session', async () => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: Buffer.from([9]), mimetype: 'video/mp4' });
    const adapter = new BaileysAdapter({
      sessionId: 'sess-1',
      dbSessionId: 'db-uuid-1',
      authDir: './data/baileys',
      messageStore: fakeStore,
      proxyUrl: 'socks5://proxy.invalid:1080',
    });
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });

    await adapter.sendVideoMessage('628111@s.whatsapp.net', { mimetype: '', data: 'https://cdn.example/v.mp4' });

    expect(loadRemoteMediaBuffer).toHaveBeenCalledWith('https://cdn.example/v.mp4', 'socks5://proxy.invalid:1080');
  });

  // The placeholder a send without a declared type carries; the fetched Content-Type is then the only
  // signal, and a generic or missing one says nothing about what the bytes are.
  const PLACEHOLDER = 'application/octet-stream';
  const sendByKind = {
    image: (a: BaileysAdapter, url: string) =>
      a.sendImageMessage('628111@s.whatsapp.net', { mimetype: PLACEHOLDER, data: url }),
    video: (a: BaileysAdapter, url: string) =>
      a.sendVideoMessage('628111@s.whatsapp.net', { mimetype: PLACEHOLDER, data: url }),
    audio: (a: BaileysAdapter, url: string) =>
      a.sendAudioMessage('628111@s.whatsapp.net', { mimetype: PLACEHOLDER, data: url }),
    document: (a: BaileysAdapter, url: string) =>
      a.sendDocumentMessage('628111@s.whatsapp.net', { mimetype: PLACEHOLDER, data: url, filename: 'm.docx' }),
  };
  const sentMimetype = (): unknown =>
    (fakeSock.sendMessage.mock.calls[0] as [string, { mimetype?: string }])[1].mimetype;

  it.each([
    ['image', 'image/jpeg', ''],
    ['image', 'image/jpeg', 'application/octet-stream'],
    ['video', 'video/mp4', 'binary/octet-stream'],
    ['video', 'video/mp4', 'Application/Octet-Stream'],
    ['audio', 'audio/mpeg', ''],
    ['audio', 'audio/mpeg', 'binary/octet-stream'],
    // Baileys labels a document with no type as application/pdf, so a .docx would arrive unopenable.
    ['document', 'application/octet-stream', ''],
    ['document', 'application/octet-stream', 'binary/octet-stream'],
  ] as const)('labels an undeclared %s URL as %s when the host answers %j', async (kind, fallback, fetchedType) => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: PNG_BYTES, mimetype: fetchedType });
    const adapter = await ready();
    await sendByKind[kind](adapter, 'https://cdn.example/m');
    expect(sentMimetype()).toBe(fallback);
  });

  it('keeps a specific fetched type for an undeclared media URL', async () => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: PNG_BYTES, mimetype: 'image/png' });
    const adapter = await ready();
    await sendByKind.image(adapter, 'https://cdn.example/m');
    expect(sentMimetype()).toBe('image/png');
  });

  it('keeps a specific fetched type for an undeclared document URL', async () => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: Buffer.from([1]), mimetype: 'application/zip' });
    const adapter = await ready();
    await sendByKind.document(adapter, 'https://cdn.example/m');
    expect(sentMimetype()).toBe('application/zip');
  });

  it('uses the caller-declared mimetype over the fetched content-type for a URL', async () => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({
      data: PNG_BYTES,
      mimetype: 'application/octet-stream',
    });
    const adapter = await ready();
    await adapter.sendImageMessage('628111@s.whatsapp.net', { mimetype: 'image/png', data: 'https://cdn.example/x' });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        image: PNG_BYTES,
        caption: undefined,
        mimetype: 'image/png',
      },
      uploadOption(),
    );
  });

  it('media sends reject with EngineNotReadyError before the connection is open', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    await expect(
      adapter.sendImageMessage('x', { mimetype: 'image/png', data: Buffer.from([1]) }),
    ).rejects.toBeInstanceOf(EngineNotReadyError);
  });
});

describe('BaileysAdapter store-backed ops', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    fakeSock.sendMessage.mockResolvedValue({
      key: { id: 'OUT', remoteJid: '628111@s.whatsapp.net', fromMe: true },
      messageTimestamp: 1700000009,
    });
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  const stored = {
    key: { id: 'TARGET', remoteJid: '628111@s.whatsapp.net', fromMe: false },
    message: { conversation: 'hi' },
  };

  // An outbound (own) variant of `stored` — editMessage refuses inbound keys, so its happy-path
  // tests must store a fromMe: true message.
  const ownStored = {
    key: { id: 'TARGET', remoteJid: '628111@s.whatsapp.net', fromMe: true },
    message: { conversation: 'hi' },
    // A STRING, which is what the store gives back: Baileys decodes `messageTimestamp` as a Long, and
    // a Long serializes to its decimal string, so the JSON round trip through `baileys_messages` never
    // returns the number the proto type advertises. Also distinct from the edit envelope's send time
    // below, so a spec cannot pass on either one.
    messageTimestamp: `${SENT_AT}`,
  };

  it('confirms a phone-addressed stored LID through a fresh LID query before mutating it', async () => {
    const adapter = await ready();
    fakeStore.getMessage.mockResolvedValue({
      key: { id: 'TARGET', remoteJid: '111@lid', fromMe: true },
      message: { conversation: 'mine' },
    });
    fakeSock.executeUSyncQuery.mockResolvedValueOnce({ list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] });
    await expect(adapter.starMessage('628111@c.us', 'TARGET', true)).resolves.toBeUndefined();
    expect(fakeSock.executeUSyncQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        context: 'background',
        protocols: ['lid'],
        users: [expect.objectContaining({ id: '628111@s.whatsapp.net' })],
      }),
    );
  });

  it('reports the LID a message is stored under when a delete or edit names its phone number', async () => {
    const adapter = await ready();
    fakeStore.getMessage.mockResolvedValue({ ...ownStored, key: { ...ownStored.key, remoteJid: '111@lid' } });
    fakeSock.executeUSyncQuery.mockResolvedValue({ list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] });
    await expect(adapter.editMessage('628111@c.us', 'TARGET', 'edited')).resolves.toMatchObject({
      engineChatId: '111@lid',
    });
    await expect(adapter.deleteMessage('628111@c.us', 'TARGET', true)).resolves.toEqual({ engineChatId: '111@lid' });
  });

  it('confirms a LID request against an older phone-keyed message through the same fresh query', async () => {
    const adapter = await ready();
    fakeStore.getMessage.mockResolvedValue({
      key: { id: 'TARGET', remoteJid: '628111@s.whatsapp.net', fromMe: true },
      message: { conversation: 'mine' },
    });
    fakeSock.executeUSyncQuery.mockResolvedValueOnce({ list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] });
    await expect(adapter.starMessage('111@lid', 'TARGET', true)).resolves.toBeUndefined();
  });

  it.each([
    { list: [{ id: '628222@s.whatsapp.net', lid: '111@lid' }] },
    { list: [{ id: '628111@s.whatsapp.net', lid: '222@lid' }] },
    { list: [{ id: '628111@s.whatsapp.net', lid: '111@g.us' }] },
    { list: [{ id: '628111@lid', lid: '111@lid' }] },
    { list: [{ id: '628111@s.whatsapp.net' }] },
    {
      list: [
        { id: '628111@s.whatsapp.net', lid: '111@lid' },
        { id: '628111@s.whatsapp.net', lid: '222@lid' },
      ],
    },
    { list: [] },
    undefined,
  ])('refuses a stored LID whose query result does not uniquely confirm the addressed phone (%j)', async result => {
    const adapter = await ready();
    fakeStore.getMessage.mockResolvedValue({
      key: { id: 'TARGET', remoteJid: '111@lid', fromMe: true },
      message: { conversation: 'mine' },
    });
    fakeSock.executeUSyncQuery.mockResolvedValueOnce(result);
    await expect(adapter.starMessage('628111@c.us', 'TARGET', true)).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  it('bounds a stored LID identity query that never answers', async () => {
    const adapter = await ready();
    fakeStore.getMessage.mockResolvedValue({
      key: { id: 'TARGET', remoteJid: '111@lid', fromMe: true },
      message: { conversation: 'mine' },
    });
    fakeSock.executeUSyncQuery.mockImplementationOnce(() => new Promise(() => undefined));
    jest.useFakeTimers();
    try {
      let failure: unknown;
      void adapter.starMessage('628111@c.us', 'TARGET', true).catch(error => {
        failure = error;
      });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(failure).toBeInstanceOf(EngineTransportError);
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops a matching identity answer from a retired socket', async () => {
    const adapter = await ready();
    const mappings = jest.spyOn(
      (adapter as unknown as { sessionStore: { addLidMappings: () => void } }).sessionStore,
      'addLidMappings',
    );
    fakeStore.getMessage.mockResolvedValue({
      key: { id: 'TARGET', remoteJid: '111@lid', fromMe: true },
      message: { conversation: 'mine' },
    });
    let reply!: (value: unknown) => void;
    let started!: () => void;
    const entered = new Promise<void>(resolve => {
      started = resolve;
    });
    fakeSock.executeUSyncQuery.mockImplementationOnce(() => {
      started();
      return new Promise(resolve => {
        reply = resolve;
      });
    });
    const pending = adapter.starMessage('628111@c.us', 'TARGET', true);
    const rejected = expect(pending).rejects.toBeInstanceOf(EngineNotReadyError);
    await entered;
    await adapter.disconnect();
    reply({ list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] });
    await rejected;
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
    expect(mappings).not.toHaveBeenCalled();
  });

  it('replyToMessage quotes the stored message', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.replyToMessage('628111@s.whatsapp.net', 'TARGET', 'my reply');
    expect(fakeStore.getMessage).toHaveBeenCalledWith('db-uuid-1', 'TARGET');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'my reply', linkPreview: null },
      expect.objectContaining({ quoted: stored }),
    );
  });

  it('replyToMessage tags the participants it was given, de-normalized to the engine dialect', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.replyToMessage('628111@s.whatsapp.net', 'TARGET', 'hi @62811', ['62811@c.us']);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'hi @62811', mentions: ['62811@s.whatsapp.net'], linkPreview: null },
      expect.objectContaining({ quoted: stored }),
    );
  });

  it('replyToMessage sends no mentions key for an empty list, keeping an untagged reply byte-identical', async () => {
    // Control for the case above: an empty array must not add the key, or every untagged reply would
    // start carrying an empty contextInfo tag list.
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.replyToMessage('628111@s.whatsapp.net', 'TARGET', 'my reply', []);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'my reply', linkPreview: null },
      expect.objectContaining({ quoted: stored }),
    );
  });

  // The one requireStored path that had no chat check, while whatsapp-web.js resolves the quote by
  // fetching from the named chat and 404s when the id is not in it.
  it('replyToMessage throws MessageNotFoundError when the quoted key belongs to another chat', async () => {
    fakeStore.getMessage.mockResolvedValue({
      ...stored,
      key: { ...stored.key, remoteJid: '628999@s.whatsapp.net' },
    });
    const adapter = await ready();
    await expect(adapter.replyToMessage('628111@s.whatsapp.net', 'TARGET', 'my reply')).rejects.toBeInstanceOf(
      MessageNotFoundError,
    );
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  describe('a received broadcast-list message, addressed by the sender chat it is filed under', () => {
    const listMsg = {
      key: { id: 'LIST1', remoteJid: '1700000000@broadcast', participant: '628111@s.whatsapp.net', fromMe: false },
      message: { conversation: 'to everyone on my list' },
    };

    it('can be replied to and reacted to', async () => {
      fakeStore.getMessage.mockResolvedValue(listMsg);
      const adapter = await ready();
      await adapter.replyToMessage('628111@c.us', 'LIST1', 'got it');
      await adapter.reactToMessage('628111@c.us', 'LIST1', '👍');
      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        '628111@s.whatsapp.net',
        { text: 'got it', linkPreview: null },
        expect.objectContaining({ quoted: listMsg }),
      );
      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        '628111@s.whatsapp.net',
        {
          react: { text: '👍', key: listMsg.key },
        },
        changeOption(),
      );
    });

    it('is still found through the list id, and not through another chat', async () => {
      fakeStore.getMessage.mockResolvedValue(listMsg);
      const adapter = await ready();
      await expect(adapter.reactToMessage('1700000000@broadcast', 'LIST1', '👍')).resolves.not.toThrow();
      await expect(adapter.reactToMessage('628222@c.us', 'LIST1', '👍')).rejects.toBeInstanceOf(MessageNotFoundError);
    });
  });

  it('forwardMessage forwards the stored message', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.forwardMessage('628111@s.whatsapp.net', '628222@s.whatsapp.net', 'TARGET');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith('628222@s.whatsapp.net', { forward: stored }, uploadOption());
  });

  // fromChatId was accepted and ignored: any stored id forwarded from any claimed source, while
  // whatsapp-web.js answered 404 for the same request because it fetches from the named chat.
  it('forwardMessage throws MessageNotFoundError when the stored key belongs to another chat', async () => {
    fakeStore.getMessage.mockResolvedValue({
      ...stored,
      key: { ...stored.key, remoteJid: '628999@s.whatsapp.net' },
    });
    const adapter = await ready();
    await expect(
      adapter.forwardMessage('628111@s.whatsapp.net', '628222@s.whatsapp.net', 'TARGET'),
    ).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('reactToMessage sends the stored key', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.reactToMessage('628111@s.whatsapp.net', 'TARGET', '👍');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        react: { text: '👍', key: stored.key },
      },
      changeOption(),
    );
  });

  it("starMessage carries the stored key's fromMe, not just the id", async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.starMessage('628111@s.whatsapp.net', 'TARGET', true);
    // The same id addresses a different message depending on direction, so dropping fromMe would
    // star the wrong side of the conversation.
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      { star: { messages: [{ id: stored.key.id, fromMe: stored.key.fromMe ?? false }], star: true } },
      '628111@s.whatsapp.net',
    );
  });

  it('starMessage passes star:false through for an unstar', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.starMessage('628111@s.whatsapp.net', 'TARGET', false);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      { star: { messages: [{ id: stored.key.id, fromMe: stored.key.fromMe ?? false }], star: false } },
      '628111@s.whatsapp.net',
    );
  });

  describe('votePoll', () => {
    const CHAT = '628111@s.whatsapp.net';
    const secret = Buffer.alloc(32, 7);
    const pollStored = (
      fields: object = {},
      key: object = {},
      messageSecret: string | null = secret.toString('base64'),
    ) =>
      fakeStore.getMessage.mockResolvedValue({
        key: { ...stored.key, id: 'P1', ...key },
        message: {
          pollCreationMessageV3: {
            name: 'Dinner?',
            options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }, { optionName: 'Tacos' }],
            selectableOptionsCount: 0,
            ...fields,
          },
          messageContextInfo: { messageSecret },
        },
      });
    const vote = async (options: string[], chatId = CHAT) => (await ready()).votePoll(chatId, 'P1', options);

    it.each([
      ['the options chosen', ['Sushi', 'Pizza'], ['Pizza', 'Sushi']],
      ['no option, which takes the vote back', [], []],
      ['the texts the poll offers, without one it does not', ['Pizza', 'Burger'], ['Pizza']],
    ])('sends %s by their texts, with the secret of the stored poll', async (_what, options, sent) => {
      pollStored();

      await vote(options);

      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        CHAT,
        {
          pollVote: {
            key: { ...stored.key, id: 'P1' },
            selectedOptions: sent,
            messageSecret: secret,
          },
        },
        changeOption(),
      );
    });

    it('refuses texts that match none of the poll with its own, never sending the empty vote', async () => {
      pollStored();

      const error = await vote(['pizza', 'Burger']).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ code: 'POLL_OPTION_NOT_FOUND', validOptions: ['Pizza', 'Sushi', 'Tacos'] }),
      );
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    const text = { conversation: 'hi', messageContextInfo: { messageSecret: secret.toString('base64') } };
    it.each<[string, () => void]>([
      ['a message that is no poll', () => fakeStore.getMessage.mockResolvedValue({ ...stored, message: text })],
      ['a poll that came without its secret', () => pollStored({}, {}, null)],
      ['a poll whose secret is cut short', () => pollStored({}, {}, 'c2hvcnQ=')],
    ])('answers 400 for %s', async (_what, store) => {
      store();

      const error = await vote([]).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(/is not a poll/);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
      ['the store does not hold', () => fakeStore.getMessage.mockResolvedValue(undefined)],
      ['is of another chat', () => pollStored({}, { remoteJid: '628999@s.whatsapp.net' })],
      ['was deleted for everyone', () => fakeStore.getMessage.mockResolvedValue({ ...stored, message: null })],
    ])('answers 404 for a poll that %s', async (_what, store) => {
      store();

      await expect(vote(['Pizza'])).rejects.toBeInstanceOf(MessageNotFoundError);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    it.each([
      [1, ['Pizza', 'Sushi']],
      [2, ['Pizza', 'Sushi', 'Tacos']],
    ])('refuses more options than the %i the poll lets a voter select', async (selectableOptionsCount, options) => {
      pollStored({ selectableOptionsCount });

      await expect(vote(options)).rejects.toBeInstanceOf(BadRequestException);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();

      await vote(options.slice(1));
      expect(fakeSock.sendMessage).toHaveBeenCalledTimes(1);
    });

    // The hashes such a poll carries are its author's to choose, and WhatsApp Web goes by the text for it too.
    it('names an option of a poll with pictures by its text', async () => {
      const options = [
        { optionName: 'Pizza', optionHash: 'ab'.repeat(32) },
        { optionName: 'Sushi', optionHash: 'cd'.repeat(32) },
      ];
      pollStored({ pollContentType: 2, options });

      await vote(['Pizza']);

      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        CHAT,
        { pollVote: expect.objectContaining({ selectedOptions: ['Pizza'] }) as unknown },
        changeOption(),
      );
    });

    it('refuses a vote on a poll that has ended, and one that takes a vote back there', async () => {
      pollStored({ endTime: String(Date.now() - 1_000) });
      for (const options of [['Pizza'], []]) {
        const error = await vote(options).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as Error).message).toBe('Poll P1 has ended');
      }
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();

      for (const endTime of [String(Date.now() + 60_000), '0', null]) {
        pollStored({ endTime });
        await vote(['Pizza']);
      }
      expect(fakeSock.sendMessage).toHaveBeenCalledTimes(3);
    });

    it('does not take a text for an option without one', async () => {
      pollStored({ options: [{ optionName: 'Pizza' }, { optionName: '' }] });

      await expect(vote([''])).rejects.toBeInstanceOf(BadRequestException);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    it('names the author of a poll beside its group', async () => {
      const key = { remoteJid: '120363000000000001@g.us', participant: '111@lid', participantAlt: CHAT };
      pollStored({}, key);

      await vote(['Pizza'], '120363000000000001@g.us');

      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        '120363000000000001@g.us',
        { pollVote: expect.objectContaining({ key: { ...stored.key, id: 'P1', ...key } }) as unknown },
        changeOption(),
      );
    });

    it('takes a text the poll offers twice for one option', async () => {
      pollStored({ selectableOptionsCount: 1, options: [{ optionName: 'Pizza' }, { optionName: 'Pizza' }] });

      await vote(['Pizza']);

      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        CHAT,
        { pollVote: expect.objectContaining({ selectedOptions: ['Pizza'] }) as unknown },
        changeOption(),
      );
    });

    it.each(['120363000000000001@newsletter', 'status@broadcast', '1700000000@broadcast'])(
      'answers 501 for a poll in %s, where the library sends no vote',
      async chatId => {
        await expect(vote(['Pizza'], chatId)).rejects.toBeInstanceOf(EngineNotSupportedError);
        expect(fakeStore.getMessage).not.toHaveBeenCalled();
      },
    );

    // The library refuses a key of another chat than the vote goes to, and encrypts the vote for whom the key names.
    it.each([
      ['the account beside a contact it names by number', { fromMe: true, remoteJidAlt: '999@lid' }],
      ['the broadcast list the poll came from', { remoteJid: '1700000000@broadcast', participant: CHAT }],
    ])('names the chat the vote goes to where the stored key names %s', async (_whom, key) => {
      fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue('111@lid') } };
      pollStored({}, key);

      await vote(['Pizza']);

      expect(fakeSock.sendMessage).toHaveBeenCalledWith(
        '111@lid',
        {
          pollVote: expect.objectContaining({
            key: { ...stored.key, id: 'P1', ...key, remoteJid: '111@lid', participant: undefined },
          }) as unknown,
        },
        changeOption(),
      );
    });
  });

  it('pinMessage pins IN CHAT via the stored key, with the requested window', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.pinMessage('628111@s.whatsapp.net', 'TARGET', 604800);
    // PIN_FOR_ALL (1) on a sendMessage — NOT chatModify({pin}), which pins the CHAT in the chat
    // list. The two are entirely different features that happen to share the word "pin".
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        pin: stored.key,
        type: 1,
        time: 604800,
      },
      changeOption(),
    );
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  it('unpinMessage sends UNPIN_FOR_ALL and omits the meaningless duration', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    await adapter.unpinMessage('628111@s.whatsapp.net', 'TARGET');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        pin: stored.key,
        type: 2,
      },
      changeOption(),
    );
  });

  it('pinMessage 404s when the message is not in the store', async () => {
    fakeStore.getMessage.mockResolvedValue(undefined);
    const adapter = await ready();
    await expect(adapter.pinMessage('628111@s.whatsapp.net', 'GONE', 86400)).rejects.toBeInstanceOf(
      MessageNotFoundError,
    );
  });

  it('deleteMessage revokes an own message via the stored key', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    const adapter = await ready();
    await adapter.deleteMessage('628111@s.whatsapp.net', 'TARGET', true);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { delete: ownStored.key },
      changeOption(),
    );
  });

  it.each([
    ['a delete for everyone', 'delete', { kind: 'blank' }],
    ['an edit', 'edit', { kind: 'text', body: 'new text' }],
  ] as const)(
    'keeps %s of the stored copy the database refused, to apply it once it answers',
    async (_l, op, change) => {
      fakeStore.getMessage.mockResolvedValue(ownStored);
      fakeStore.update.mockRejectedValueOnce(
        Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
      );
      const onStoredChangeRefused = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onStoredChangeRefused });
      fakeSock.fire('connection.update', { connection: 'open' });

      if (op === 'delete') await adapter.deleteMessage('628111@s.whatsapp.net', 'TARGET', true);
      else await adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'new text');

      expect(onStoredChangeRefused).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'TARGET', kind: op === 'delete' ? 'blank' : 'text' }),
      );
      const [[{ raw }]] = onStoredChangeRefused.mock.calls as Array<[{ raw: string }]>;
      expect(JSON.parse(raw)).toMatchObject({ messageId: 'TARGET', change: { ...change, envelope: ownStored.key } });
    },
  );

  it('deleteMessage for everyone of a message the account received deletes it for the account only', async () => {
    // WhatsApp ignores a sender revoke of somebody else's message, so sending one reported a deletion
    // that never happened. WhatsApp Web deletes it for the account instead, and so does this.
    fakeStore.getMessage.mockResolvedValue({ ...stored, messageTimestamp: '1700000007' });
    const adapter = await ready();
    await adapter.deleteMessage('628111@s.whatsapp.net', 'TARGET', true);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      { deleteForMe: { deleteMedia: true, key: stored.key, timestamp: 1700000007 } },
      '628111@s.whatsapp.net',
    );
  });

  describe('deleteMessage for everyone of a channel post the account did not make', () => {
    const CHANNEL = '120363000000000001@newsletter';
    const post = {
      key: { id: 'TARGET', remoteJid: CHANNEL, fromMe: false, server_id: '101' },
      message: { conversation: 'hi' },
      messageTimestamp: `${SENT_AT}`,
    };
    const refusal = (code: number) =>
      Object.assign(new Error('Not Found'), {
        output: { statusCode: code },
        data: { message: 'Not Found', extensions: { error_code: code } },
      });
    const remove = async () => {
      fakeStore.getMessage.mockResolvedValue(post);
      const adapter = await ready();
      await adapter.deleteMessage(CHANNEL, 'TARGET', true);
    };

    // WhatsApp Web reads the role in any case.
    it.each(['ADMIN', 'OWNER', 'owner'])('revokes it for the %s of the channel', async role => {
      fakeSock.newsletterMetadata.mockResolvedValue({ id: CHANNEL, viewer_metadata: { mute: 'OFF', role } });
      await remove();
      expect(fakeSock.newsletterMetadata).toHaveBeenCalledWith('jid', CHANNEL);
      expect(fakeSock.sendMessage).toHaveBeenCalledWith(CHANNEL, { delete: post.key }, changeOption());
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    });

    it.each([
      ['a subscriber', () => Promise.resolve({ id: CHANNEL, viewer_metadata: { role: 'SUBSCRIBER' } })],
      ['an account whose role WhatsApp does not name', () => Promise.resolve({ id: CHANNEL })],
      ['a channel WhatsApp does not know', () => Promise.resolve(null)],
      ['a channel WhatsApp refuses to describe', () => Promise.reject(refusal(404))],
      ['a channel WhatsApp refuses to describe without a code', () => Promise.reject(refusal(400))],
    ])('deletes it for the account only for %s', async (_who, answer) => {
      fakeSock.newsletterMetadata.mockImplementation(answer);
      await remove();
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        { deleteForMe: { deleteMedia: true, key: post.key, timestamp: SENT_AT } },
        CHANNEL,
      );
    });

    it('says in the log that WhatsApp refused to describe the channel', async () => {
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      fakeSock.newsletterMetadata.mockRejectedValue(refusal(400));
      await remove();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('refused to describe the channel'),
        expect.objectContaining({ code: 400, error: 'Not Found' }),
      );
      warn.mockRestore();
    });

    it.each([
      ['rate-limits', refusal(429), EngineThrottledError],
      ['times out', refusal(408), EngineNotSentError],
      ['does not answer', refusal(500), EngineNotSentError],
    ])('deletes nothing when WhatsApp %s the question', async (_what, error, expected) => {
      fakeSock.newsletterMetadata.mockRejectedValue(error);
      await expect(remove()).rejects.toBeInstanceOf(expected);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    });
  });

  describe('deleteMessage for everyone of another member message in a group', () => {
    const GROUP = '120363000@g.us';
    const memberMessage = {
      key: { id: 'TARGET', remoteJid: GROUP, fromMe: false, participant: '628111@s.whatsapp.net' },
      message: { conversation: 'hi' },
      messageTimestamp: `${SENT_AT}`,
    };
    const withSelfRole = (admin: 'admin' | null) =>
      fakeSock.groupMetadata.mockResolvedValue({
        id: GROUP,
        subject: 'G',
        participants: [
          { id: '628999@s.whatsapp.net', admin },
          { id: '628111@s.whatsapp.net', admin: null },
        ],
      });

    it('revokes it when the account is a group admin', async () => {
      fakeStore.getMessage.mockResolvedValue(memberMessage);
      withSelfRole('admin');
      const adapter = await ready();
      await adapter.deleteMessage(GROUP, 'TARGET', true);
      expect(fakeSock.sendMessage).toHaveBeenCalledWith(GROUP, { delete: memberMessage.key }, changeOption());
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    });

    it('deletes it for the account only when the account is not an admin', async () => {
      fakeStore.getMessage.mockResolvedValue(memberMessage);
      withSelfRole(null);
      const adapter = await ready();
      await adapter.deleteMessage(GROUP, 'TARGET', true);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        { deleteForMe: { deleteMedia: true, key: memberMessage.key, timestamp: SENT_AT } },
        GROUP,
      );
    });

    // A lid-addressed group lists every member, the account included, as `<lid>@lid`, and WhatsApp
    // withholds the phone twin, so the account's own row carries nothing but its lid.
    const lidMemberMessage = { ...memberMessage, key: { ...memberMessage.key, participant: '44455566@lid' } };
    const withLidAddressedSelfRole = (admin: 'admin' | null) =>
      fakeSock.groupMetadata.mockResolvedValue({
        id: GROUP,
        subject: 'G',
        addressingMode: 'lid',
        participants: [
          { id: '11122233@lid', admin },
          { id: '44455566@lid', admin: null },
        ],
      });

    it('revokes it in a lid-addressed group when the account is an admin there', async () => {
      // WhatsApp hands the account its own lid in the creds on connect.
      fakeSock.user = { id: '628999:1@s.whatsapp.net', lid: '11122233:1@lid', name: 'Me' };
      fakeStore.getMessage.mockResolvedValue(lidMemberMessage);
      withLidAddressedSelfRole('admin');
      const adapter = await ready();
      await adapter.deleteMessage(GROUP, 'TARGET', true);
      expect(fakeSock.sendMessage).toHaveBeenCalledWith(GROUP, { delete: lidMemberMessage.key }, changeOption());
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    });

    it('deletes it for the account only in a lid-addressed group where the account is not an admin', async () => {
      fakeSock.user = { id: '628999:1@s.whatsapp.net', lid: '11122233:1@lid', name: 'Me' };
      fakeStore.getMessage.mockResolvedValue(lidMemberMessage);
      withLidAddressedSelfRole(null);
      const adapter = await ready();
      await adapter.deleteMessage(GROUP, 'TARGET', true);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        { deleteForMe: { deleteMedia: true, key: lidMemberMessage.key, timestamp: SENT_AT } },
        GROUP,
      );
    });

    it('revokes it when no participant can be identified as the account', async () => {
      // No own lid on the creds and no phone twin on any row: nothing shows the account is not an
      // admin, so the revoke goes out as it always did rather than quietly becoming a local delete.
      fakeStore.getMessage.mockResolvedValue(lidMemberMessage);
      withLidAddressedSelfRole(null);
      const adapter = await ready();
      await adapter.deleteMessage(GROUP, 'TARGET', true);
      expect(fakeSock.sendMessage).toHaveBeenCalledWith(GROUP, { delete: lidMemberMessage.key }, changeOption());
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    });
  });

  it('media sends honor the chat disappearing timer via the funnel (#473)', async () => {
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', ephemeralExpiration: 86400 }]);
    await adapter.sendImageMessage('628111@s.whatsapp.net', { mimetype: 'image/png', data: PNG_BYTES });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      expect.objectContaining({ image: PNG_BYTES }),
      { ephemeralExpiration: 86400, upload: expect.any(Function) as unknown },
    );
  });

  it('replyToMessage merges the disappearing timer with the quoted option (#473)', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', ephemeralExpiration: 604800 }]);
    await adapter.replyToMessage('628111@s.whatsapp.net', 'TARGET', 'my reply');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { text: 'my reply', linkPreview: null },
      expect.objectContaining({ quoted: stored, ephemeralExpiration: 604800 }),
    );
  });

  it('react and delete never carry an ephemeral timer (Baileys does not exclude reactions) (#473)', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', ephemeralExpiration: 604800 }]);
    await adapter.reactToMessage('628111@s.whatsapp.net', 'TARGET', '👍');
    await adapter.deleteMessage('628111@s.whatsapp.net', 'TARGET', true);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        react: { text: '👍', key: ownStored.key },
      },
      changeOption(),
    );
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      { delete: ownStored.key },
      changeOption(),
    );
  });

  it('omits ephemeralExpiration on react/pin/delete/edit while retaining it on content sends after regional JID canonicalization', async () => {
    const rawChat = '5491112345678@c.us';
    const preCanonical = '5491112345678@s.whatsapp.net';
    const canonical = '541112345678@s.whatsapp.net';
    const regionalStored = {
      key: { id: 'TARGET', remoteJid: preCanonical, fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: `${SENT_AT}`,
    };
    fakeStore.getMessage.mockResolvedValue(regionalStored);
    fakeSock.onWhatsApp.mockImplementation((jid: string) =>
      Promise.resolve([{ jid: jid === preCanonical ? canonical : jid, exists: true }]),
    );

    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: canonical, ephemeralExpiration: 86400 }]);

    await adapter.reactToMessage(rawChat, 'TARGET', '👍');
    await adapter.pinMessage(rawChat, 'TARGET', 604800);
    await adapter.unpinMessage(rawChat, 'TARGET');
    await adapter.editMessage(rawChat, 'TARGET', 'edited');
    await adapter.deleteMessage(rawChat, 'TARGET', true);
    await adapter.sendTextMessage(rawChat, 'hola');
    await adapter.sendImageMessage(rawChat, { mimetype: 'image/png', data: PNG_BYTES });

    const calls = fakeSock.sendMessage.mock.calls as Array<[string, Record<string, unknown>, Record<string, unknown>]>;
    expect(calls).toHaveLength(7);

    // Non-content sends (react, pin, unpin, edit, delete) must never inherit ephemeralExpiration.
    for (let i = 0; i < 5; i++) {
      expect(calls[i][0]).toBe(canonical);
      expect(calls[i][2].ephemeralExpiration).toBeUndefined();
    }

    // Content sends (sendTextMessage and sendImageMessage via sendContent) retain ephemeralExpiration.
    expect(calls[5][0]).toBe(canonical);
    expect(calls[5][2].ephemeralExpiration).toBe(86400);
    expect(calls[6][0]).toBe(canonical);
    expect(calls[6][2].ephemeralExpiration).toBe(86400);
  });

  it('throws when the referenced message is not in the store', async () => {
    fakeStore.getMessage.mockResolvedValue(null);
    const adapter = await ready();
    await expect(adapter.replyToMessage('c', 'GONE', 'x')).rejects.toThrow(/not found/i);
  });

  it('deleteMessage for-me (forEveryone=false) deletes via chatModify({ deleteForMe })', async () => {
    // The stored timestamp is a STRING, which is the only shape the store returns: see toUnixSeconds.
    fakeStore.getMessage.mockResolvedValue({ ...stored, messageTimestamp: '1700000007' });
    const adapter = await ready();
    await adapter.deleteMessage('628111@s.whatsapp.net', 'TARGET', false);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      { deleteForMe: { deleteMedia: true, key: stored.key, timestamp: 1700000007 } },
      '628111@s.whatsapp.net',
    );
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it.each([['not-a-number'], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'deleteMessage for-me sends a usable timestamp when the stored one is %p',
    async unusable => {
      // A row written by an older build, or hand-edited. Anything non-finite would be built into
      // the chatModify payload; Baileys encodes that timestamp into the app-state patch, so it is
      // the request itself that is malformed, and nothing downstream can do arithmetic on it.
      fakeStore.getMessage.mockResolvedValue({ ...stored, messageTimestamp: unusable });
      const adapter = await ready();
      await adapter.deleteMessage('628111@s.whatsapp.net', 'TARGET', false);
      const [payload] = fakeSock.chatModify.mock.calls[0] as [{ deleteForMe: { timestamp: number } }];
      expect(Number.isFinite(payload.deleteForMe.timestamp)).toBe(true);
      expect(payload.deleteForMe.timestamp).toBeGreaterThan(1_600_000_000);
    },
  );

  it('editMessage re-applies participant tags to the new body', async () => {
    // An edit REPLACES the content, so a body that still reads "@62811" needs the tag list resent or
    // the rewritten message loses the tag the original had.
    fakeStore.getMessage.mockResolvedValue(ownStored);
    fakeSock.sendMessage.mockResolvedValue({ key: { ...ownStored.key }, messageTimestamp: 1700000010 });
    const adapter = await ready();
    await adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'edited @62811', ['62811@c.us']);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        text: 'edited @62811',
        mentions: ['62811@s.whatsapp.net'],
        edit: ownStored.key,
        linkPreview: null,
      },
      expect.objectContaining({ getUrlInfo: expect.any(Function) as unknown }) as unknown,
    );
  });

  it('editMessage edits via the stored key and returns the (unchanged) message id', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    // The library answers with the protocol envelope that carried the edit, which has an id AND a
    // send time of its own; the edited message keeps both of the caller's. A mock echoing the
    // target's values back would pass whichever of the two the adapter returned.
    fakeSock.sendMessage.mockResolvedValue({
      key: { ...ownStored.key, id: '3EB0FRESHENVELOPE' },
      messageTimestamp: 1700000010,
    });
    const adapter = await ready();
    const res = await adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'edited body');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        text: 'edited body',
        edit: ownStored.key,
        linkPreview: null,
      },
      expect.objectContaining({ getUrlInfo: expect.any(Function) as unknown }) as unknown,
    );
    expect(res).toEqual({ id: 'TARGET', timestamp: SENT_AT, engineChatId: '628111@c.us' });
  });

  it('editMessage answers from the stored message even when the send echoes nothing back', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    fakeSock.sendMessage.mockResolvedValue(undefined);
    const adapter = await ready();
    const res = await adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'edited body');
    expect(res).toEqual({ id: 'TARGET', timestamp: SENT_AT, engineChatId: '628111@c.us' });
  });

  it('editMessage throws MessageNotFoundError when the message is not in the store', async () => {
    fakeStore.getMessage.mockResolvedValue(null);
    const adapter = await ready();
    await expect(adapter.editMessage('628111@s.whatsapp.net', 'GONE', 'x')).rejects.toBeInstanceOf(
      MessageNotFoundError,
    );
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('editMessage refuses an inbound (not own) message with EngineRefusedError (403), no send', async () => {
    fakeStore.getMessage.mockResolvedValue(stored); // the shared fixture is fromMe: false
    const adapter = await ready();
    await expect(adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'x')).rejects.toBeInstanceOf(
      EngineRefusedError,
    );
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  // WhatsApp edits a text or the caption of a photo, video or document, and whatsapp-web.js refuses the rest.
  it.each([
    ['location', { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }],
    ['sticker', { stickerMessage: { mimetype: 'image/webp' } }],
    ['poll', { pollCreationMessage: { name: 'Lunch?', options: [{ optionName: 'Yes' }] } }],
    ['contact card', { contactMessage: { displayName: 'Ann', vcard: 'BEGIN:VCARD' } }],
    ['voice note', { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true } }],
  ])(
    'editMessage refuses an own %s, which has no text to edit, with a 403 and sends nothing',
    async (_kind, message) => {
      fakeStore.getMessage.mockResolvedValue({ ...ownStored, message });
      const adapter = await ready();
      await expect(adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'x')).rejects.toBeInstanceOf(
        EngineRefusedError,
      );
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
      expect(fakeStore.update).not.toHaveBeenCalled();
    },
  );

  // Recipients read the new caption from content of the message's own kind, and nothing else in it.
  const recaptioned = (kind: string) => ({ forward: { key: ownStored.key, message: { [kind]: { caption: 'new' } } } });
  it.each([
    ['a text with a link preview', { extendedTextMessage: { text: 'hi' } }, { text: 'new', linkPreview: null }],
    ['a photo caption', { imageMessage: { caption: 'old', directPath: '/a' } }, recaptioned('imageMessage')],
    ['a video sent without a caption', { videoMessage: { directPath: '/a' } }, recaptioned('videoMessage')],
    ['a document caption', { documentMessage: { caption: 'old', fileName: 'a.pdf' } }, recaptioned('documentMessage')],
    [
      'a text in a disappearing chat',
      { ephemeralMessage: { message: { conversation: 'hi' } } },
      { text: 'new', linkPreview: null },
    ],
  ])('editMessage still edits %s', async (_kind, message, content) => {
    jest
      .requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys')
      .normalizeMessageContent.mockImplementation((c: { ephemeralMessage?: { message: unknown } } | undefined) =>
        c?.ephemeralMessage ? c.ephemeralMessage.message : c,
      );
    fakeStore.getMessage.mockResolvedValue({ ...ownStored, message });
    fakeSock.sendMessage.mockResolvedValue(undefined);
    const adapter = await ready();
    await expect(adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'new')).resolves.toEqual({
      id: 'TARGET',
      timestamp: SENT_AT,
      engineChatId: '628111@c.us',
    });
    expect(fakeSock.sendMessage.mock.calls.map(([, sent]) => sent as unknown)).toEqual([
      { ...content, edit: ownStored.key },
    ]);
  });

  it('editMessage throws MessageNotFoundError when the stored key belongs to another chat', async () => {
    fakeStore.getMessage.mockResolvedValue({
      ...ownStored,
      key: { ...ownStored.key, remoteJid: '628222@s.whatsapp.net' },
    });
    const adapter = await ready();
    await expect(adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'x')).rejects.toBeInstanceOf(
      MessageNotFoundError,
    );
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('a message action asks WhatsApp no LID for a phone chat id that is no number with its country code', async () => {
    fakeStore.getMessage.mockResolvedValue({ ...ownStored, key: { ...ownStored.key, remoteJid: '484848@lid' } });
    const adapter = await ready();

    await expect(adapter.editMessage('08123456789@c.us', 'TARGET', 'x')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.executeUSyncQuery).not.toHaveBeenCalled();

    // The same message under a number with its country code is still put to WhatsApp.
    await expect(adapter.editMessage('628111@c.us', 'TARGET', 'x')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.executeUSyncQuery).toHaveBeenCalledTimes(1);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('editMessage answers not-found for an inbound message from another chat, like an own one', async () => {
    // Refusing the inbound one would tell a caller fenced to one chat who sent a message elsewhere.
    fakeStore.getMessage.mockResolvedValue({ ...stored, key: { ...stored.key, remoteJid: '628222@s.whatsapp.net' } });
    const adapter = await ready();
    await expect(adapter.editMessage('628111@s.whatsapp.net', 'TARGET', 'x')).rejects.toBeInstanceOf(
      MessageNotFoundError,
    );
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('editMessage matches the chat across dialects (@c.us request vs @s.whatsapp.net stored key)', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    fakeSock.sendMessage.mockResolvedValue(undefined);
    const adapter = await ready();
    await expect(adapter.editMessage('628111@c.us', 'TARGET', 'x')).resolves.toBeDefined();
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        text: 'x',
        edit: ownStored.key,
        linkPreview: null,
      },
      expect.objectContaining({ getUrlInfo: expect.any(Function) as unknown }) as unknown,
    );
  });

  it('editMessage sends to the LID-resolved deliverable jid (463 tctoken fix, same as the send path)', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    fakeSock.sendMessage.mockResolvedValue(undefined);
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue('484848@lid') } };
    const adapter = await ready();
    await adapter.editMessage('628111@c.us', 'TARGET', 'edited body');
    expect(fakeSock.signalRepository.lidMapping.getLIDForPN).toHaveBeenCalledWith('628111@s.whatsapp.net');
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '484848@lid',
      {
        text: 'edited body',
        edit: ownStored.key,
        linkPreview: null,
      },
      expect.objectContaining({ getUrlInfo: expect.any(Function) as unknown }) as unknown,
    );
  });

  it('addLabelToChat wires 1:1 to sock.addChatLabel(chatId, labelId)', async () => {
    const adapter = await ready();
    await adapter.addLabelToChat('628111@s.whatsapp.net', 'LABEL8');
    expect(fakeSock.addChatLabel).toHaveBeenCalledWith('628111@s.whatsapp.net', 'LABEL8');
  });

  it('removeLabelFromChat wires 1:1 to sock.removeChatLabel(chatId, labelId)', async () => {
    const adapter = await ready();
    await adapter.removeLabelFromChat('628111@s.whatsapp.net', 'LABEL8');
    expect(fakeSock.removeChatLabel).toHaveBeenCalledWith('628111@s.whatsapp.net', 'LABEL8');
  });

  // chatModify keys the label app-state index by the RAW jid, so a neutral @c.us would label a
  // phantom chat the phone never reads — reported as success. Same fold the deleteForMe/star
  // writes carry.
  it('addLabelToChat folds the neutral @c.us id to the engine form', async () => {
    const adapter = await ready();
    await adapter.addLabelToChat('628111@c.us', 'LABEL8');
    expect(fakeSock.addChatLabel).toHaveBeenCalledWith('628111@s.whatsapp.net', 'LABEL8');
  });

  it('removeLabelFromChat folds the neutral @c.us id to the engine form', async () => {
    const adapter = await ready();
    await adapter.removeLabelFromChat('628111@c.us', 'LABEL8');
    expect(fakeSock.removeChatLabel).toHaveBeenCalledWith('628111@s.whatsapp.net', 'LABEL8');
  });

  // A stored key must belong to the requested chat: the pin/star/react/delete would otherwise land
  // in whatever chat the caller named while referencing another conversation's message — and
  // report success. editMessage has carried this guard from the start; these are its siblings.
  it.each([
    ['starMessage', (a: BaileysAdapter) => a.starMessage('628999@c.us', 'TARGET', true)],
    ['pinMessage', (a: BaileysAdapter) => a.pinMessage('628999@c.us', 'TARGET', 86400)],
    ['unpinMessage', (a: BaileysAdapter) => a.unpinMessage('628999@c.us', 'TARGET')],
    ['reactToMessage', (a: BaileysAdapter) => a.reactToMessage('628999@c.us', 'TARGET', '👍')],
    ['deleteMessage', (a: BaileysAdapter) => a.deleteMessage('628999@c.us', 'TARGET', true)],
  ])('%s refuses a chat/message pair mismatch as not-found', async (_name, call) => {
    fakeStore.getMessage.mockResolvedValue(stored); // stored under 628111, requested for 628999
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  it('pinMessage resolves the LID deliverable jid like the send path', async () => {
    fakeStore.getMessage.mockResolvedValue(stored);
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue('484848@lid') } };
    const adapter = await ready();
    await adapter.pinMessage('628111@c.us', 'TARGET', 86400);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '484848@lid',
      expect.objectContaining({ pin: stored.key }),
      changeOption(),
    );
  });

  // newsletterMetadata hands back the raw GraphQL node (parseNewsletterMetadata returns it as-is), nested
  // under thread_metadata with string counts; only newsletterCreate flattens. Recorded live.
  it('getChannelById maps the raw newsletterMetadata(jid) node → Channel (optionals only when present)', async () => {
    fakeSock.newsletterMetadata.mockResolvedValue({
      id: '120363000000000001@newsletter',
      thread_metadata: {
        name: { text: 'Announcements' },
        creation_time: '1700000000',
        description: { text: 'News' },
        invite: 'ABC123',
        subscribers_count: '421',
        verification: 'VERIFIED',
        picture: { direct_path: '/v/t61/p', id: '1', type: 'IMAGE' },
      },
      viewer_metadata: { mute: 'OFF' },
    });
    const adapter = await ready();
    const channel = await adapter.getChannelById('120363000000000001@newsletter');
    expect(fakeSock.newsletterMetadata).toHaveBeenCalledWith('jid', '120363000000000001@newsletter');
    // No picture: neither shape carries a URL, only a direct path.
    expect(channel).toEqual({
      id: '120363000000000001@newsletter',
      name: 'Announcements',
      description: 'News',
      inviteCode: 'ABC123',
      subscriberCount: 421,
      verified: true,
      createdAt: 1700000000,
    });
  });

  it('getChannelById returns null when newsletterMetadata resolves null', async () => {
    fakeSock.newsletterMetadata.mockResolvedValue(null);
    const adapter = await ready();
    expect(await adapter.getChannelById('120363000000000009@newsletter')).toBeNull();
  });

  it('subscribeToChannel resolves invite→jid via newsletterMetadata then follows', async () => {
    fakeSock.newsletterMetadata.mockResolvedValue({
      id: '120363S@newsletter',
      thread_metadata: {
        name: { text: 'Solo' },
        creation_time: '1786405315',
        description: null,
        invite: 'CODE1',
        subscribers_count: '1',
        verification: 'UNVERIFIED',
        picture: null,
      },
      viewer_metadata: { mute: 'off' },
    });
    const adapter = await ready();
    const channel = await adapter.subscribeToChannel('CODE1');
    expect(fakeSock.newsletterMetadata).toHaveBeenCalledWith('invite', 'CODE1');
    expect(fakeSock.newsletterFollow).toHaveBeenCalledWith('120363S@newsletter');
    expect(channel).toEqual({
      id: '120363S@newsletter',
      name: 'Solo',
      inviteCode: 'CODE1',
      subscriberCount: 1,
      verified: false,
      createdAt: 1786405315,
    });
  });

  it('subscribeToChannel throws ChannelNotFoundError when the invite resolves null', async () => {
    fakeSock.newsletterMetadata.mockResolvedValue(null);
    const adapter = await ready();
    await expect(adapter.subscribeToChannel('BADCODE')).rejects.toBeInstanceOf(ChannelNotFoundError);
  });

  it('unsubscribeFromChannel wires 1:1 to sock.newsletterUnfollow(channelId)', async () => {
    const adapter = await ready();
    await adapter.unsubscribeFromChannel('120363000000000002@newsletter');
    expect(fakeSock.newsletterUnfollow).toHaveBeenCalledWith('120363000000000002@newsletter');
  });

  it('getChannelMessages remains unsupported (raw BinaryNode — no library parser)', async () => {
    const adapter = await ready();
    await expect(adapter.getChannelMessages('120363M@newsletter', 10)).rejects.toBeInstanceOf(EngineNotSupportedError);
  });

  it('populates the store on an inbound message', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IN9' }, message: { conversation: 'hi' } },
      ],
    });
    await new Promise(r => setImmediate(r));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const inboundMatcher = expect.objectContaining({ key: expect.objectContaining({ id: 'IN9' }) });
    expect(fakeStore.put).toHaveBeenCalledWith('db-uuid-1', inboundMatcher);
  });

  it('populates the store on an outgoing send', async () => {
    const adapter = await ready();
    await adapter.sendTextMessage('628111@s.whatsapp.net', 'hello');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const outboundMatcher = expect.objectContaining({ key: expect.objectContaining({ id: 'OUT' }) });
    expect(fakeStore.put).toHaveBeenCalledWith('db-uuid-1', outboundMatcher);
  });

  it.each([
    ['sendTextMessage', (a: BaileysAdapter) => a.sendTextMessage('628111@s.whatsapp.net', 'on its way')],
    ['a content send', (a: BaileysAdapter) => a.replyToMessage('628111@s.whatsapp.net', 'TARGET', 'on its way')],
  ])('an API send through %s becomes the chat preview and sort time', async (_label, send) => {
    fakeStore.getMessage.mockResolvedValue(stored);
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', name: 'Alice' }]);
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'IN_EARLIER' },
          message: { conversation: 'where is my order?' },
          messageTimestamp: 1700000050,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    fakeSock.sendMessage.mockResolvedValueOnce({
      key: { id: 'OUT_LATER', remoteJid: '628111@s.whatsapp.net', fromMe: true },
      message: { extendedTextMessage: { text: 'on its way' } },
      messageTimestamp: 1700000100,
    });
    await send(adapter);
    expect(await adapter.getChats()).toEqual([
      expect.objectContaining({ id: '628111@c.us', timestamp: 1700000100, lastMessage: 'on its way' }),
    ]);
  });

  describe("an API edit or delete of the chat's last message", () => {
    const sentLast = {
      key: { id: 'OUT_LATER', remoteJid: '628111@s.whatsapp.net', fromMe: true },
      message: { extendedTextMessage: { text: 'on its way' } },
      messageTimestamp: SENT_AT,
    };

    /** Make an API send the chat's last message, then hand it back as the stored original. */
    const sendLast = async (): Promise<BaileysAdapter> => {
      const adapter = await ready();
      fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', name: 'Alice' }]);
      fakeSock.sendMessage.mockResolvedValueOnce(sentLast);
      await adapter.sendTextMessage('628111@s.whatsapp.net', 'on its way');
      fakeStore.getMessage.mockResolvedValue(sentLast);
      return adapter;
    };
    const preview = async (adapter: BaileysAdapter) => (await adapter.getChats())[0]?.lastMessage;

    it('shows the edited text as the preview', async () => {
      const adapter = await sendLast();
      await adapter.editMessage('628111@s.whatsapp.net', 'OUT_LATER', 'arriving tomorrow');
      expect(await preview(adapter)).toBe('arriving tomorrow');
    });

    it.each([
      ['for everyone', true],
      ['for the account', false],
    ])('no longer shows the text once it is deleted %s', async (_label, forEveryone) => {
      const adapter = await sendLast();
      await adapter.deleteMessage('628111@s.whatsapp.net', 'OUT_LATER', forEveryone);
      expect(await preview(adapter)).toBe('');
    });
  });

  describe('an API send addressed in another dialect than the chat is keyed by', () => {
    /** Baileys keys the sent message by exactly the jid it was handed, whatever its dialect. */
    const echoSend = () =>
      fakeSock.sendMessage.mockImplementation((jid: string, content: { text?: string }) =>
        Promise.resolve({
          key: { id: 'OUT', remoteJid: jid, fromMe: true },
          message: { extendedTextMessage: { text: content.text } },
          messageTimestamp: SENT_AT,
        }),
      );
    afterEach(() => {
      fakeSock.signalRepository = undefined;
      fakeSock.executeUSyncQuery.mockResolvedValue(undefined);
    });

    it.each([
      ['an unmapped @c.us id to a phone-keyed chat', '628111@c.us', '628111@s.whatsapp.net', null],
      ['a phone id to a phone-keyed chat whose lid is known', '628111@c.us', '628111@s.whatsapp.net', '484848@lid'],
      ['a phone id to a lid-keyed chat', '628111@s.whatsapp.net', '484848@lid', '484848@lid'],
    ])('%s keeps the wire identity for its preview and operations', async (_label, sendTo, chatKey, lid) => {
      fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn().mockResolvedValue(lid) } };
      echoSend();
      if (lid) fakeSock.executeUSyncQuery.mockResolvedValue({ list: [{ id: '628111@s.whatsapp.net', lid }] });
      const adapter = await ready();
      fakeSock.fire('chats.upsert', [{ id: chatKey, conversationTimestamp: 1700000000 }]);
      await adapter.sendTextMessage(sendTo, 'on its way');
      const identity = lid ?? '628111@c.us';
      expect(await adapter.getChats()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: identity, timestamp: SENT_AT, lastMessage: 'on its way' }),
        ]),
      );

      fakeStore.getMessage.mockResolvedValue({
        key: { id: 'OUT', remoteJid: lid ?? sendTo, fromMe: true },
        message: { extendedTextMessage: { text: 'on its way' } },
        messageTimestamp: SENT_AT,
      });
      await adapter.editMessage('628111@c.us', 'OUT', 'arriving tomorrow');
      expect((await adapter.getChats()).find(chat => chat.id === identity)?.lastMessage).toBe('arriving tomorrow');
      await adapter.deleteMessage('628111@c.us', 'OUT', true);
      expect((await adapter.getChats()).find(chat => chat.id === identity)?.lastMessage).toBe('');
    });
  });

  it('clears the store on logout', async () => {
    const adapter = await ready();
    await adapter.logout();
    expect(fakeStore.clearSession).toHaveBeenCalledWith('db-uuid-1');
  });

  describe('persisted chat states', () => {
    const chatStateStore = {
      get: jest.fn(),
      chatIds: jest.fn((): string[] => []),
      remember: jest.fn().mockResolvedValue(undefined),
      fold: jest.fn().mockResolvedValue(undefined),
      reload: jest.fn().mockResolvedValue(undefined),
      clearSession: jest.fn(),
      forget: jest.fn().mockResolvedValue(undefined),
      refreshSession: jest.fn().mockResolvedValue(undefined),
    };
    const linked = async (onDisconnected = jest.fn()): Promise<BaileysAdapter> => {
      // A failing clear must not change how either unlink ends.
      chatStateStore.clearSession.mockRejectedValue(new Error('SQLITE_BUSY'));
      const adapter = new BaileysAdapter({
        sessionId: 'sess-1',
        dbSessionId: 'db-uuid-1',
        authDir: './data/baileys',
        messageStore: fakeStore,
        chatStateStore,
      });
      await adapter.initialize({ onDisconnected });
      fakeSock.fire('connection.update', { connection: 'open' });
      return adapter;
    };

    // Another node may have written rows while it held the session (takeover).
    const makeSocket = (): jest.Mock => jest.requireMock<{ default: jest.Mock }>('@whiskeysockets/baileys').default;

    it('lists a chat that has one on a new engine, before its next message', async () => {
      chatStateStore.chatIds.mockReturnValueOnce(['628111@s.whatsapp.net']);
      chatStateStore.get.mockImplementation((_s: string, chatId: string) =>
        chatId === '628111@s.whatsapp.net' ? { muteEndTime: null, archived: false, pinned: true } : undefined,
      );
      const adapter = await linked();
      expect(await adapter.getChats()).toEqual([expect.objectContaining({ id: '628111@c.us', pinned: true })]);
      chatStateStore.get.mockReset();
    });

    it('re-reads them on start, before the socket opens', async () => {
      makeSocket().mockClear();
      let opened = false;
      chatStateStore.refreshSession.mockImplementationOnce(() => {
        opened = makeSocket().mock.calls.length > 0;
        return Promise.resolve();
      });
      await linked();
      expect(chatStateStore.refreshSession).toHaveBeenCalledWith('sess-1');
      expect(opened).toBe(false);
    });

    it('does not open a socket when the session is stopped during the re-read', async () => {
      makeSocket().mockClear();
      let finish!: () => void;
      chatStateStore.refreshSession.mockReturnValueOnce(new Promise<void>(r => (finish = r)));
      const adapter = new BaileysAdapter({
        sessionId: 'sess-1',
        dbSessionId: 'db-uuid-1',
        authDir: './data/baileys',
        messageStore: fakeStore,
        chatStateStore,
      });
      const started = adapter.initialize({});
      await adapter.disconnect();
      finish();
      await started;
      expect(makeSocket()).not.toHaveBeenCalled();
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    });

    it('still starts when the re-read fails', async () => {
      chatStateStore.refreshSession.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      const adapter = await linked();
      expect(adapter.getStatus()).toBe(EngineStatus.READY);
    });

    it('clears them on logout', async () => {
      const adapter = await linked();
      await expect(adapter.logout()).resolves.toBeUndefined();
      expect(chatStateStore.clearSession).toHaveBeenCalledWith('sess-1');
    });

    it('clears them when WhatsApp unlinks the device', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onDisconnected = jest.fn();
        await linked(onDisconnected);
        fakeSock.fire('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 401 } } },
        });
        await new Promise(r => setImmediate(r));
        expect(chatStateStore.clearSession).toHaveBeenCalledWith('sess-1');
        expect(onDisconnected).toHaveBeenCalledWith('logged out');
      } finally {
        rmSpy.mockRestore();
      }
    });

    // The rows that survive a failed clear resurface under the next account to link the session, so the
    // failure is non-fatal for the unlink but must not pass without a trace.
    const warnOf = (adapter: BaileysAdapter) =>
      jest
        .spyOn((adapter as unknown as { logger: { warn: (m: string, ctx?: unknown) => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
    const clearFailure = (what: string) => [
      `Failed to clear the stored ${what} of an unlinked account`,
      expect.objectContaining({ sessionId: 'sess-1', error: 'SQLITE_BUSY' }) as unknown,
    ];

    it('logs a failed clear on logout while the unlink still completes', async () => {
      const adapter = await linked();
      fakeStore.clearSession.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      const warn = warnOf(adapter);

      await expect(adapter.logout()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith(...clearFailure('messages'));
      expect(warn).toHaveBeenCalledWith(...clearFailure('chat states'));
    });

    it('logs a failed clear when WhatsApp unlinks the device while the unlink still completes', async () => {
      const rmSpy = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onDisconnected = jest.fn();
        const adapter = await linked(onDisconnected);
        fakeStore.clearSession.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
        const warn = warnOf(adapter);
        fakeSock.fire('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 401 } } },
        });
        await new Promise(r => setImmediate(r));

        expect(warn).toHaveBeenCalledWith(...clearFailure('messages'));
        expect(warn).toHaveBeenCalledWith(...clearFailure('chat states'));
        expect(onDisconnected).toHaveBeenCalledWith('logged out');
      } finally {
        rmSpy.mockRestore();
      }
    });

    // The moment the copies go is the moment earlier messages stop answering a reply or a forward.
    it('logs a completed clear, and not the one that failed', async () => {
      const adapter = await linked(); // the chat states clear rejects, the messages clear resolves
      const log = jest
        .spyOn((adapter as unknown as { logger: { log: (m: string, ctx?: unknown) => void } }).logger, 'log')
        .mockImplementation(() => undefined);

      await expect(adapter.logout()).resolves.toBeUndefined();

      expect(log).toHaveBeenCalledWith('Cleared the stored messages of an unlinked account', { sessionId: 'sess-1' });
      expect(log).not.toHaveBeenCalledWith('Cleared the stored chat states of an unlinked account', expect.anything());
    });
  });
});

describe('BaileysAdapter group management', () => {
  const PNG_INPUT = { mimetype: 'image/png', data: PNG_BYTES.toString('base64') };
  const META = {
    id: '123-456@g.us',
    subject: 'G',
    participants: [{ id: '628999@s.whatsapp.net', admin: 'superadmin' }],
  };

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('getGroups maps groupFetchAllParticipating', async () => {
    fakeSock.groupFetchAllParticipating.mockResolvedValue({ '123-456@g.us': META });
    const adapter = await ready();
    const groups = await adapter.getGroups();
    expect(groups).toEqual([
      { id: '123-456@g.us', name: 'G', participantsCount: 1, isAdmin: true, linkedParentJID: null },
    ]);
  });

  it('recognises the account by its own lid in a lid-addressed group', async () => {
    // The own row is `<lid>@lid` with no phone twin; the lid comes from the creds on connect.
    fakeSock.user = { id: '628999:1@s.whatsapp.net', lid: '11122233:1@lid', name: 'Me' };
    const lidMeta = {
      id: '123-456@g.us',
      subject: 'G',
      announce: true,
      participants: [
        { id: '11122233@lid', admin: 'admin' },
        { id: '44455566@lid', admin: null },
      ],
    };
    fakeSock.groupFetchAllParticipating.mockResolvedValue({ '123-456@g.us': lidMeta });
    fakeSock.groupMetadata.mockResolvedValueOnce(lidMeta);
    const adapter = await ready();
    // Read the info first so the queued metadata is spent even when an assertion below fails;
    // a leftover once-value would leak into the next getGroupInfo test.
    const info = await adapter.getGroupInfo('123-456@g.us');
    expect(await adapter.getGroups()).toEqual([expect.objectContaining({ id: '123-456@g.us', isAdmin: true })]);
    // An admin of an announce-only group can still post there.
    expect(info).toMatchObject({ isAnnounce: true, isReadOnly: false });
  });

  it('getGroupInfo maps groupMetadata, and returns null only for a server refusal (a 4xx answer)', async () => {
    fakeSock.groupMetadata.mockResolvedValueOnce(META);
    const adapter = await ready();
    expect((await adapter.getGroupInfo('123-456@g.us'))?.id).toBe('123-456@g.us');
    // Baileys carries a server refusal as Boom with the numeric WA code on `data`
    // (assertNodeErrorFree, WABinary/generic-utils.js).
    fakeSock.groupMetadata.mockRejectedValueOnce(Object.assign(new Error('item-not-found'), { data: 404 }));
    expect(await adapter.getGroupInfo('x@g.us')).toBeNull();
    fakeSock.groupMetadata.mockRejectedValueOnce(Object.assign(new Error('not-authorized'), { data: 401 }));
    expect(await adapter.getGroupInfo('y@g.us')).toBeNull();
  });

  it('getGroupInfo does NOT fold a transport death into null — a dead socket is not "group not found"', async () => {
    const adapter = await ready();
    // Local Boom, no server error node: DisconnectReason-shaped 428 Connection Closed. A retryable 503.
    const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
    fakeSock.groupMetadata.mockRejectedValueOnce(connectionClosed);
    await expect(adapter.getGroupInfo('123-456@g.us')).rejects.toBeInstanceOf(EngineTransportError);
    // A non-boom failure (programming/protocol error) propagates as it came.
    fakeSock.groupMetadata.mockRejectedValueOnce(new Error('unexpected'));
    await expect(adapter.getGroupInfo('123-456@g.us')).rejects.toThrow('unexpected');
  });

  it('getGroupInfo keeps LID participant and owner identities separate from cached phones', async () => {
    const adapter = await ready();
    // History sync supplies the lid -> phone mapping; the adapter passes the store's canonicalizer in.
    fakeSock.fire('messaging-history.set', { lidPnMappings: [{ lid: '111@lid', pn: '628111@s.whatsapp.net' }] });
    fakeSock.groupMetadata.mockResolvedValueOnce({
      id: '123-456@g.us',
      subject: 'G',
      owner: '111@lid',
      participants: [
        { id: '111@lid', admin: 'superadmin' },
        { id: '222@lid', admin: null },
      ],
    });
    const info = await adapter.getGroupInfo('123-456@g.us');
    // Owner + the known admin fold to <phone>@c.us, so they share the dialect of canonicalized authors.
    expect(info?.owner).toBe('111@lid');
    expect(info?.participants[0]).toMatchObject({ id: '111@lid', number: '111', isSuperAdmin: true });
    expect(info?.participants[1]).toMatchObject({ id: '222@lid', number: '222' }); // unresolved kept raw
  });

  it('createGroup returns the mapped new group', async () => {
    fakeSock.query.mockResolvedValueOnce(createdGroup('628111@s.whatsapp.net'));
    const adapter = await ready();
    const g = await adapter.createGroup('G', ['628111@s.whatsapp.net']);
    // The library's own request: a create the group server is asked for, with a key of its own.
    expect(fakeSock.query).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: { to: '@g.us', type: 'set', xmlns: 'w:g2' },
      content: [
        {
          tag: 'create',
          attrs: { subject: 'G', key: expect.stringMatching(/^3EB0[0-9A-F]{18}$/) as unknown },
          content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }],
        },
      ],
    });
    expect(g).toEqual({
      id: '123-456@g.us',
      name: 'G',
      participantsCount: 2,
      isAdmin: true,
      linkedParentJID: null,
    });
  });

  // WhatsApp lists everyone asked for, and marks who it did not add. The library drops the mark.
  it('createGroup counts the members WhatsApp added, not the ones it turned down', async () => {
    fakeSock.query.mockResolvedValueOnce(
      createdGroup(
        { jid: '111@lid', phone_number: '628111@s.whatsapp.net' },
        { jid: '628222@s.whatsapp.net', error: '403' },
        { jid: '628333@s.whatsapp.net', error: '400' },
      ),
    );
    const adapter = await ready();
    await expect(adapter.createGroup('G', ['628111@c.us', '628222@c.us', '628333@c.us'])).resolves.toMatchObject({
      participantsCount: 2,
      isAdmin: true,
    });
  });

  it.each([
    ['no group', { tag: 'iq', attrs: { type: 'result' } }],
    ['a group without an id', { tag: 'iq', attrs: {}, content: [{ tag: 'group', attrs: { subject: 'G' } }] }],
  ])('createGroup fails when the answer names %s, and keeps the outcome open', async (_name, answer) => {
    fakeSock.query.mockResolvedValueOnce(answer);
    const adapter = await ready();
    const error = await adapter.createGroup('G', []).catch((e: unknown) => e);
    expect((error as Error).message).toBe("WhatsApp's answer to the create names no group");
    expect(provesNothingSent(error)).toBe(false);
  });

  it.each([
    ['addParticipants', 'add'],
    ['removeParticipants', 'remove'],
    ['promoteParticipants', 'promote'],
    ['demoteParticipants', 'demote'],
  ])('%s calls groupParticipantsUpdate with %s', async (method, action) => {
    const adapter = await ready();
    await (adapter as unknown as Record<string, (g: string, p: string[]) => Promise<void>>)[method]('123-456@g.us', [
      '628111@s.whatsapp.net',
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], action);
  });

  // A neutral `<phone>@c.us` participant id must reach Baileys as `<phone>@s.whatsapp.net` — only the
  // latter encodes to the single-byte protocol token; a raw `c.us` server suffix goes on the wire as an
  // unknown 4-byte string. The group id (`@g.us`) and `@lid` (a first-class addressing mode) are untouched.
  it.each([
    ['addParticipants', 'add'],
    ['removeParticipants', 'remove'],
    ['promoteParticipants', 'promote'],
    ['demoteParticipants', 'demote'],
  ])('%s folds a neutral @c.us participant id to the engine dialect on the wire', async (method, action) => {
    const adapter = await ready();
    await (adapter as unknown as Record<string, (g: string, p: string[]) => Promise<void>>)[method]('123-456@g.us', [
      '628111@c.us',
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], action);
  });

  // A bare number is the documented convenience form on these routes, and the guard accepts it. It
  // must be qualified BEFORE the engine fold: `toEngineJid` only folds an already-domained user id,
  // so a bare number went out verbatim and Baileys' encoder wrote it as a packed nibble STRING
  // rather than a JID_PAIR — WhatsApp received an attribute that was not a JID at all.
  it.each([
    ['addParticipants', 'add'],
    ['removeParticipants', 'remove'],
    ['promoteParticipants', 'promote'],
    ['demoteParticipants', 'demote'],
  ])('%s qualifies a bare number before folding to the engine dialect', async (method, action) => {
    const adapter = await ready();
    await (adapter as unknown as Record<string, (g: string, p: string[]) => Promise<void>>)[method]('123-456@g.us', [
      '628111',
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], action);
  });

  it.each([
    ['removeParticipants', 'remove'],
    ['promoteParticipants', 'promote'],
    ['demoteParticipants', 'demote'],
  ])('%s passes an @lid id through unchanged (lid addressing mode)', async (method, action) => {
    const adapter = await ready();
    fakeSock.fire('lid-mapping.update', { lid: '111@lid', pn: '628111@s.whatsapp.net' });
    await (adapter as unknown as Record<string, (g: string, p: string[]) => Promise<void>>)[method]('123-456@g.us', [
      '111@lid',
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['111@lid'], action);
  });

  it('addParticipants names a person given as a LID by phone number, and nobody twice', async () => {
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '200', jid: '111@lid', phoneNumber: '628111@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    fakeSock.fire('lid-mapping.update', { lid: '111@lid', pn: '628111@s.whatsapp.net' });
    await expect(adapter.addParticipants('123-456@g.us', ['111@lid', '628111'])).resolves.toEqual([
      { id: '111@lid', success: true, status: 200 },
      { id: '628111@c.us', success: true, status: 200 },
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], 'add');
  });

  // WhatsApp refuses the whole request that names somebody by a LID alone.
  it('addParticipants leaves a LID whose phone number is not known out of the request', async () => {
    const adapter = await ready();
    await expect(adapter.addParticipants('123-456@g.us', ['222@lid', '628111@c.us'])).resolves.toEqual([
      { id: '222@lid', success: false, status: 400, message: expect.stringContaining('by phone number') as string },
      { id: '628111@c.us', success: true, status: 200 },
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], 'add');
  });

  // The add goes by the number, so one that was only looked up would bring in whoever holds it.
  it('addParticipants leaves out a LID whose phone number was only looked up', async () => {
    const adapter = await ready();
    const store = (
      adapter as unknown as { sessionStore: { addLidMappings: (m: unknown[], reported: boolean) => void } }
    ).sessionStore;
    store.addLidMappings([{ lid: '222@lid', pn: '628222@s.whatsapp.net' }], false);
    await expect(adapter.addParticipants('123-456@g.us', ['222@lid', '628111@c.us'])).resolves.toEqual([
      { id: '222@lid', success: false, status: 400, message: expect.stringContaining('by phone number') as string },
      { id: '628111@c.us', success: true, status: 200 },
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], 'add');
  });

  it('addParticipants leaves out a LID whose phone number WhatsApp reported for another LID too', async () => {
    const adapter = await ready();
    fakeSock.fire('lid-mapping.update', { lid: '222@lid', pn: '628222@s.whatsapp.net' });
    fakeSock.fire('lid-mapping.update', { lid: '999@lid', pn: '628222@s.whatsapp.net' });
    await expect(adapter.addParticipants('123-456@g.us', ['222@lid', '628111@c.us'])).resolves.toEqual([
      { id: '222@lid', success: false, status: 400, message: expect.stringContaining('by phone number') as string },
      { id: '628111@c.us', success: true, status: 200 },
    ]);
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['628111@s.whatsapp.net'], 'add');
  });

  // The table holds the pairs of every session, and those this session's memory no longer has.
  it.each([
    ['adds a LID by the number the table alone reports for it', ['222'], ['628222@s.whatsapp.net']],
    ['leaves out a LID whose number the table reports for another LID too', ['222', '999'], []],
  ])('addParticipants %s', async (_case, lidsOfNumber, byNumber) => {
    const lidMappingStore = {
      getCached: jest.fn((): string | null | undefined => undefined),
      resolveLid: jest.fn(() => null),
      lidsForPhone: jest.fn((): string[] => []),
      remember: jest.fn(() => Promise.resolve(true)),
      rememberIfUnknown: jest.fn(() => Promise.resolve(true)),
      findPhoneForLid: jest.fn(() => Promise.resolve('628222')),
      findLidsForPhone: jest.fn(() => Promise.resolve(lidsOfNumber)),
    };
    const adapter = new BaileysAdapter({
      sessionId: 'sess-1',
      dbSessionId: 'db-uuid-1',
      authDir: './data/baileys',
      messageStore: fakeStore,
      lidMappingStore,
    });
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce(
      [...byNumber, '628111@s.whatsapp.net'].map(jid => ({ status: '200', jid, content: {} })),
    );

    const [first] = await adapter.addParticipants('123-456@g.us', ['222@lid', '628111@c.us']);

    expect(first).toMatchObject(
      byNumber.length ? { id: '222@lid', success: true, status: 200 } : { id: '222@lid', success: false, status: 400 },
    );
    expect(lidMappingStore.findLidsForPhone).toHaveBeenCalledWith('628222');
    expect(fakeSock.groupParticipantsUpdate).toHaveBeenCalledWith(
      '123-456@g.us',
      [...byNumber, '628111@s.whatsapp.net'],
      'add',
    );
  });

  it('addParticipants does not answer for a LID with what WhatsApp says of another', async () => {
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '200', jid: '999@lid', phoneNumber: '628111@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    fakeSock.fire('lid-mapping.update', { lid: '111@lid', pn: '628111@s.whatsapp.net' });
    await expect(adapter.addParticipants('123-456@g.us', ['111@lid'])).resolves.toEqual([
      { id: '628111@c.us', success: true, status: 200 },
    ]);
  });

  it('addParticipants answers without a status for a person WhatsApp said nothing of', async () => {
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '200', jid: '111@lid', phoneNumber: '628111@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    await expect(adapter.addParticipants('123-456@g.us', ['628111', '628222'])).resolves.toEqual([
      { id: '628111@c.us', success: true, status: 200 },
      { id: '628222@c.us', success: false },
    ]);
  });

  it('addParticipants refuses, and asks nothing, when it knows the phone number of nobody named', async () => {
    const adapter = await ready();
    const err = await adapter.addParticipants('123-456@g.us', ['222@lid']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineRefusedError);
    expect((err as Error).message).toContain('222@lid (400)');
    expect(fakeSock.groupParticipantsUpdate).not.toHaveBeenCalled();
  });

  it('addParticipants answers each person by the id they were named by, in that order', async () => {
    // As WhatsApp answers in a LID group: by LID, but for a number that is not on WhatsApp. The second number is one it
    // writes differently than the caller did.
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '403', jid: undefined, phoneNumber: '628333@s.whatsapp.net', content: {} },
      { status: '200', jid: '444@lid', phoneNumber: '551187654321@s.whatsapp.net', content: {} },
      { status: '409', jid: '222@lid', phoneNumber: '628222@s.whatsapp.net', content: {} },
      { status: '200', jid: '111@lid', phoneNumber: '628111@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    const named = ['628111', '628222@c.us', '5511987654321', '628333'];
    await expect(adapter.addParticipants('123-456@g.us', named)).resolves.toEqual([
      { id: '628111@c.us', success: true, status: 200 },
      { id: '628222@c.us', success: false, status: 409 },
      { id: '628333@c.us', success: false, status: 404 },
      { id: '551187654321@c.us', success: true, status: 200 },
    ]);
  });

  it('addParticipants does not call a person refused whom an admin still has to let in', async () => {
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '421', jid: '628111@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    await expect(adapter.addParticipants('123-456@g.us', ['628111@c.us'])).resolves.toEqual([
      { id: '628111@c.us', success: false, status: 421 },
    ]);
  });

  it('approveGroupMembershipRequests asks WhatsApp for the LID of a person whose request is listed by it alone', async () => {
    fakeSock.groupRequestParticipantsList.mockResolvedValueOnce([{ jid: '111@lid' }]);
    fakeSock.groupRequestParticipantsUpdate.mockResolvedValueOnce([{ status: '200', jid: '111@lid' }]);
    const adapter = await ready();
    const { contacts } = adapter as unknown as {
      contacts: { getContactLid: (phone: string) => Promise<string | null> };
    };
    const lookUp = jest.spyOn(contacts, 'getContactLid').mockResolvedValue('111@lid');
    await expect(adapter.approveGroupMembershipRequests('123-456@g.us', ['628111'])).resolves.toEqual([
      { id: '628111@c.us', success: true, status: 200 },
    ]);
    expect(lookUp).toHaveBeenCalledWith('628111@c.us');
    expect(fakeSock.groupRequestParticipantsUpdate).toHaveBeenCalledWith('123-456@g.us', ['111@lid'], 'approve');
  });

  it('createGroup names a LID by the phone number behind it, and as given when the session knows none', async () => {
    fakeSock.query.mockResolvedValueOnce(createdGroup());
    const adapter = await ready();
    fakeSock.fire('lid-mapping.update', { lid: '111@lid', pn: '628111@s.whatsapp.net' });
    await adapter.createGroup('G', ['111@lid', '222@lid', '628111']);
    const [[request]] = fakeSock.query.mock.calls as [[{ content: [{ content: { attrs: { jid: string } }[] }] }]];
    expect(request.content[0].content.map(({ attrs }) => attrs.jid)).toEqual(['628111@s.whatsapp.net', '222@lid']);
  });

  it('createGroup names a LID as given when its phone number was only looked up', async () => {
    fakeSock.query.mockResolvedValueOnce(createdGroup());
    const adapter = await ready();
    const store = (
      adapter as unknown as { sessionStore: { addLidMappings: (m: unknown[], reported: boolean) => void } }
    ).sessionStore;
    store.addLidMappings([{ lid: '222@lid', pn: '628222@s.whatsapp.net' }], false);
    await adapter.createGroup('G', ['222@lid', '628111']);
    const [[request]] = fakeSock.query.mock.calls as [[{ content: [{ content: { attrs: { jid: string } }[] }] }]];
    expect(request.content[0].content.map(({ attrs }) => attrs.jid)).toEqual(['222@lid', '628111@s.whatsapp.net']);
  });

  it('createGroup folds neutral @c.us participants to the engine dialect', async () => {
    fakeSock.query.mockResolvedValueOnce(createdGroup());
    const adapter = await ready();
    // The bare number belongs here too: it is the documented convenience form, and unqualified it
    // reaches the socket as a non-JID string.
    await adapter.createGroup('G', ['628111@c.us', '628333']);
    const [[request]] = fakeSock.query.mock.calls as [[{ content: [{ content: { attrs: { jid: string } }[] }] }]];
    expect(request.content[0].content.map(({ attrs }) => attrs.jid)).toEqual([
      '628111@s.whatsapp.net',
      '628333@s.whatsapp.net',
    ]);
  });

  it('leaveGroup / setGroupSubject / setGroupDescription delegate to the socket', async () => {
    fakeSock.query.mockResolvedValueOnce(leftGroup('123-456@g.us'));
    const adapter = await ready();
    await adapter.leaveGroup('123-456@g.us');
    expect(fakeSock.query).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: { to: '@g.us', type: 'set', xmlns: 'w:g2' },
      content: [{ tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id: '123-456@g.us' } }] }],
    });
    await adapter.setGroupSubject('123-456@g.us', 'New');
    expect(fakeSock.groupUpdateSubject).toHaveBeenCalledWith('123-456@g.us', 'New');
    await adapter.setGroupDescription('123-456@g.us', 'Desc');
    expect(fakeSock.groupUpdateDescription).toHaveBeenCalledWith('123-456@g.us', 'Desc');
  });

  // The refusal is on the entry of the group inside an answer that is a success, where the library does not look.
  it.each([
    ['403', EngineRefusedError],
    ['404', GroupNotFoundError],
    ['429', EngineThrottledError],
    ['408', EngineTransportError],
  ])('leaveGroup reports a leave WhatsApp turned down with %s', async (code, expected) => {
    fakeSock.query.mockResolvedValueOnce(leftGroup('123-456@g.us', { error: code }));
    const adapter = await ready();
    await expect(adapter.leaveGroup('123-456@g.us')).rejects.toBeInstanceOf(expected);
  });

  it('leaveGroup reports a server error of WhatsApp as it came', async () => {
    fakeSock.query.mockResolvedValueOnce(leftGroup('123-456@g.us', { error: '500' }));
    const adapter = await ready();
    await expect(adapter.leaveGroup('123-456@g.us')).rejects.toMatchObject({ data: 500 });
  });

  it('leaveGroup is not confirmed by an answer without an entry for the group', async () => {
    fakeSock.query.mockResolvedValueOnce({
      tag: 'iq',
      attrs: { type: 'result' },
      content: [{ tag: 'leave', attrs: {} }],
    });
    const adapter = await ready();
    await expect(adapter.leaveGroup('123-456@g.us')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('leaveGroup takes an entry that says 200 as done', async () => {
    fakeSock.query.mockResolvedValueOnce(leftGroup('123-456@g.us', { error: '200' }));
    const adapter = await ready();
    await expect(adapter.leaveGroup('123-456@g.us')).resolves.toBeUndefined();
  });

  it('getGroupInviteCode / revokeGroupInviteCode return the code', async () => {
    fakeSock.groupInviteCode.mockResolvedValue('ABC123');
    fakeSock.groupRevokeInvite.mockResolvedValue('NEW456');
    const adapter = await ready();
    expect(await adapter.getGroupInviteCode('123-456@g.us')).toBe('ABC123');
    expect(await adapter.revokeGroupInviteCode('123-456@g.us')).toBe('NEW456');
  });

  // groupInviteCode resolves undefined only when the query went unanswered — a refusal rejects
  // with a Boom instead. Coalescing that to '' handed the controller an empty code, which it
  // rendered as the link "https://chat.whatsapp.com/" and returned with a 200.
  it.each([
    ['getGroupInviteCode', (a: BaileysAdapter) => a.getGroupInviteCode('123-456@g.us'), 'groupInviteCode'],
    ['revokeGroupInviteCode', (a: BaileysAdapter) => a.revokeGroupInviteCode('123-456@g.us'), 'groupRevokeInvite'],
  ])('%s reports an unanswered query instead of fabricating an empty code', async (_name, call, sockMethod) => {
    (fakeSock as unknown as Record<string, jest.Mock>)[sockMethod].mockResolvedValueOnce(undefined);
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('joinGroupViaInviteCode returns the joined group id (neutral dialect)', async () => {
    fakeSock.groupAcceptInvite.mockResolvedValue('120363000@g.us');
    const adapter = await ready();
    await expect(adapter.joinGroupViaInviteCode('CODE123')).resolves.toBe('120363000@g.us');
    expect(fakeSock.groupAcceptInvite).toHaveBeenCalledWith('CODE123');
  });

  it('joinGroupViaInviteCode throws InvalidInviteCodeError (400) when Baileys resolves undefined', async () => {
    // Baileys' groupAcceptInvite resolves undefined for an invalid/expired/revoked invite.
    fakeSock.groupAcceptInvite.mockResolvedValue(undefined);
    const adapter = await ready();
    const err = await adapter.joinGroupViaInviteCode('BAD').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidInviteCodeError);
    expect((err as Error).message).toMatch(/invalid, expired, or revoked/);
  });

  it('joinGroupViaInviteCode maps an IQ error to InvalidInviteCodeError (400)', async () => {
    // A rejected groupAcceptInvite (not-authorized / gone IQ) is the same client-facing cause.
    // Baileys carries the refusal as Boom with the numeric WA code on `data`.
    fakeSock.groupAcceptInvite.mockRejectedValue(Object.assign(new Error('not-authorized'), { data: 401 }));
    const adapter = await ready();
    await expect(adapter.joinGroupViaInviteCode('BAD')).rejects.toBeInstanceOf(InvalidInviteCodeError);
  });

  it('joinGroupViaInviteCode does NOT fold a transport death into a 400 — a dead socket is not a bad invite', async () => {
    // Local Boom, no server error node: DisconnectReason-shaped 428 Connection Closed. A retryable 503.
    const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
    fakeSock.groupAcceptInvite.mockRejectedValue(connectionClosed);
    const adapter = await ready();
    await expect(adapter.joinGroupViaInviteCode('CODE123')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('getGroupJoinInfo maps the preview fields, neutralizing ids', async () => {
    fakeSock.groupGetInviteInfo.mockResolvedValue({
      id: '120363000@g.us',
      subject: 'Preview me',
      desc: 'About us',
      owner: '628111@s.whatsapp.net',
      creation: 1720000000,
      size: 12,
    });
    const adapter = await ready();
    await expect(adapter.getGroupJoinInfo('CODE123')).resolves.toEqual({
      id: '120363000@g.us',
      name: 'Preview me',
      description: 'About us',
      owner: '628111@c.us',
      createdAt: 1720000000,
      participantCount: 12,
    });
  });

  it('getGroupJoinInfo maps a refused invite to GroupNotFoundError (404), not a raw Boom 500', async () => {
    // The vendored extractGroupMetadata throws a Boom carrying the WA code for an invalid/expired
    // invite; whatsapp-web.js answers the same cause with a 404, and the route documents 404.
    fakeSock.groupGetInviteInfo.mockRejectedValue(Object.assign(new Error('item-not-found'), { data: 404 }));
    const adapter = await ready();
    await expect(adapter.getGroupJoinInfo('BAD')).rejects.toBeInstanceOf(GroupNotFoundError);
  });

  it('getGroupJoinInfo answers a transport death with a 503: a dead socket is not a bad invite', async () => {
    const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
    fakeSock.groupGetInviteInfo.mockRejectedValue(connectionClosed);
    const adapter = await ready();
    await expect(adapter.getGroupJoinInfo('CODE123')).rejects.toBeInstanceOf(EngineTransportError);
  });

  // The raw Boom used to escape as a 500 on every admin-refused group write, while the controller
  // documents 403 and the whatsapp-web.js adapter answers 403 for the same causes.
  it.each([
    ['setGroupSubject', (a: BaileysAdapter) => a.setGroupSubject('123-456@g.us', 'X'), 'groupUpdateSubject'],
    [
      'setGroupDescription',
      (a: BaileysAdapter) => a.setGroupDescription('123-456@g.us', 'X'),
      'groupUpdateDescription',
    ],
    [
      'setGroupMessagesAdminsOnly',
      (a: BaileysAdapter) => a.setGroupMessagesAdminsOnly('123-456@g.us', true),
      'groupSettingUpdate',
    ],
    [
      'setGroupInfoAdminsOnly',
      (a: BaileysAdapter) => a.setGroupInfoAdminsOnly('123-456@g.us', true),
      'groupSettingUpdate',
    ],
    ['deleteGroupPicture', (a: BaileysAdapter) => a.deleteGroupPicture('123-456@g.us'), 'removeProfilePicture'],
    [
      'setGroupMemberAddMode',
      (a: BaileysAdapter) => a.setGroupMemberAddMode('123-456@g.us', 'admins'),
      'groupMemberAddMode',
    ],
    // Reads, but refused by the same admin check: WhatsApp answers an invite-code query from a
    // non-admin with an error node, which reached the caller as a bare 500.
    ['getGroupInviteCode', (a: BaileysAdapter) => a.getGroupInviteCode('123-456@g.us'), 'groupInviteCode'],
    ['revokeGroupInviteCode', (a: BaileysAdapter) => a.revokeGroupInviteCode('123-456@g.us'), 'groupRevokeInvite'],
    // Was the one group write with no refusal mapping: a refused leave answered an opaque 500.
    ['leaveGroup', (a: BaileysAdapter) => a.leaveGroup('123-456@g.us'), 'query'],
    // A relayed message, not an IQ: the refusal is the group lookup the relay runs first.
    ['setGroupMemberLabel', (a: BaileysAdapter) => a.setGroupMemberLabel('123-456@g.us', 'Site A'), 'relayMessage'],
  ])('%s maps an admin-refused operation to EngineRefusedError (403)', async (_name, call, sockMethod) => {
    (fakeSock as unknown as Record<string, jest.Mock>)[sockMethod].mockRejectedValueOnce(
      Object.assign(new Error('not-authorized'), { data: 401 }),
    );
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(EngineRefusedError);
  });

  // WhatsApp's item-not-found on a request addressed to the group means the group is gone: the read
  // path already answers 404 for it, and whatsapp-web.js answers 404 for an unknown group id.
  it.each([
    ['setGroupSubject', (a: BaileysAdapter) => a.setGroupSubject('123-456@g.us', 'X'), 'groupUpdateSubject'],
    [
      'setGroupDescription',
      (a: BaileysAdapter) => a.setGroupDescription('123-456@g.us', 'X'),
      'groupUpdateDescription',
    ],
    [
      'setGroupMessagesAdminsOnly',
      (a: BaileysAdapter) => a.setGroupMessagesAdminsOnly('123-456@g.us', true),
      'groupSettingUpdate',
    ],
    [
      'setGroupInfoAdminsOnly',
      (a: BaileysAdapter) => a.setGroupInfoAdminsOnly('123-456@g.us', true),
      'groupSettingUpdate',
    ],
    [
      'setGroupMemberAddMode',
      (a: BaileysAdapter) => a.setGroupMemberAddMode('123-456@g.us', 'admins'),
      'groupMemberAddMode',
    ],
    ['setGroupEphemeral', (a: BaileysAdapter) => a.setGroupEphemeral('123-456@g.us', 86400), 'groupToggleEphemeral'],
    ['setGroupMemberLabel', (a: BaileysAdapter) => a.setGroupMemberLabel('123-456@g.us', 'Site A'), 'relayMessage'],
    ['getGroupInviteCode', (a: BaileysAdapter) => a.getGroupInviteCode('123-456@g.us'), 'groupInviteCode'],
    ['revokeGroupInviteCode', (a: BaileysAdapter) => a.revokeGroupInviteCode('123-456@g.us'), 'groupRevokeInvite'],
    ['leaveGroup', (a: BaileysAdapter) => a.leaveGroup('123-456@g.us'), 'query'],
    [
      'addParticipants',
      (a: BaileysAdapter) => a.addParticipants('123-456@g.us', ['628111@c.us']),
      'groupParticipantsUpdate',
    ],
  ])('%s maps an unknown group to GroupNotFoundError (404)', async (_name, call, sockMethod) => {
    (fakeSock as unknown as Record<string, jest.Mock>)[sockMethod].mockRejectedValueOnce(
      Object.assign(new Error('item-not-found'), { data: 404 }),
    );
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(GroupNotFoundError);
  });

  it('deleteGroupPicture keeps a 404 as a refusal when the group resolves: that IQ is not addressed to it', async () => {
    fakeSock.removeProfilePicture.mockRejectedValueOnce(Object.assign(new Error('item-not-found'), { data: 404 }));
    fakeSock.groupMetadata.mockResolvedValueOnce(META);
    const adapter = await ready();
    await expect(adapter.deleteGroupPicture('123-456@g.us')).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it.each([
    ['setGroupPicture', (a: BaileysAdapter) => a.setGroupPicture('123-456@g.us', PNG_INPUT), 'updateProfilePicture'],
    ['deleteGroupPicture', (a: BaileysAdapter) => a.deleteGroupPicture('123-456@g.us'), 'removeProfilePicture'],
  ])('%s answers 404 for a refused write to a group that does not resolve', async (_name, call, sockMethod) => {
    (fakeSock as unknown as Record<string, jest.Mock>)[sockMethod].mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), { data: 403 }),
    );
    fakeSock.groupMetadata.mockRejectedValueOnce(Object.assign(new Error('item-not-found'), { data: 404 }));
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(GroupNotFoundError);
  });

  // groupMetadata answers 401/403 for a group the account left or was removed from; the sibling
  // group writes answer 403 there, so the picture writes must not read it as an unknown group.
  it.each([401, 403])('a group picture refusal stays 403 when the metadata lookup answers %i', async code => {
    fakeSock.updateProfilePicture.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { data: 403 }));
    fakeSock.groupMetadata.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { data: code }));
    const adapter = await ready();
    await expect(adapter.setGroupPicture('123-456@g.us', PNG_INPUT)).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('a group picture refusal stays a refusal when the metadata lookup itself fails', async () => {
    fakeSock.removeProfilePicture.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { data: 403 }));
    fakeSock.groupMetadata.mockRejectedValueOnce(new Error('Connection Closed'));
    const adapter = await ready();
    await expect(adapter.deleteGroupPicture('123-456@g.us')).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('a group picture refusal stays a refusal when the metadata lookup throws synchronously', async () => {
    fakeSock.removeProfilePicture.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { data: 403 }));
    fakeSock.groupMetadata.mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of null (reading 'groupMetadata')");
    });
    const adapter = await ready();
    await expect(adapter.deleteGroupPicture('123-456@g.us')).rejects.toBeInstanceOf(EngineRefusedError);
  });

  // The channel writes map WhatsApp's refusal; these two did not, so unfollowing a channel the
  // account no longer follows answered 500 where whatsapp-web.js answers the documented 403.
  it.each([
    ['unsubscribeFromChannel', (a: BaileysAdapter) => a.unsubscribeFromChannel('120@newsletter'), 'newsletterUnfollow'],
  ])('%s maps a refused channel write to EngineRefusedError (403)', async (_name, call, sockMethod) => {
    (fakeSock as unknown as Record<string, jest.Mock>)[sockMethod].mockRejectedValueOnce(
      Object.assign(new Error('not-authorized'), { data: 401 }),
    );
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(EngineRefusedError);
  });

  // Labels are a Business chat feature with no channel equivalent: whatsapp-web.js refuses the jid,
  // this engine forwarded it and reported success while nothing was labelled.
  it.each([
    ['addLabelToChat', (a: BaileysAdapter) => a.addLabelToChat('120@newsletter', 'L1')],
    ['removeLabelFromChat', (a: BaileysAdapter) => a.removeLabelFromChat('120@newsletter', 'L1')],
  ])('%s refuses a channel jid instead of reporting success', async (_name, call) => {
    const adapter = await ready();
    await expect(call(adapter)).rejects.toBeInstanceOf(ChatLabelsUnsupportedError);
    expect(fakeSock.addChatLabel).not.toHaveBeenCalled();
    expect(fakeSock.removeChatLabel).not.toHaveBeenCalled();
  });

  it.each([
    ['addLabelToChat', (a: BaileysAdapter, chatId: string) => a.addLabelToChat(chatId, 'L1')],
    ['removeLabelFromChat', (a: BaileysAdapter, chatId: string) => a.removeLabelFromChat(chatId, 'L1')],
  ])('%s answers 400 for a malformed chat id, a channel id among them', async (_name, call) => {
    const adapter = await ready();
    for (const chatId of ['0@newsletter', 'abc@newsletter', '0@lid', '1234567890123456@lid', '08123456789@c.us']) {
      const error: unknown = await call(adapter, chatId).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain('is not an id WhatsApp accepts');
      expect(provesNothingSent(error)).toBe(true);
    }
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
    expect(fakeSock.addChatLabel).not.toHaveBeenCalled();
    expect(fakeSock.removeChatLabel).not.toHaveBeenCalled();
  });

  it('a transport death on a group write answers a 503, not a 403', async () => {
    const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
    fakeSock.groupUpdateSubject.mockRejectedValueOnce(connectionClosed);
    const adapter = await ready();
    await expect(adapter.setGroupSubject('123-456@g.us', 'X')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('addParticipants maps the per-participant [{status, jid}] array — a partial refusal does not throw', async () => {
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '200', jid: '628111@s.whatsapp.net', content: {} },
      { status: '403', jid: '628222@s.whatsapp.net', content: {} },
      { status: '409', jid: '628333@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    const results = await adapter.addParticipants('123-456@g.us', ['628111@c.us', '628222@c.us', '628333@c.us']);
    // Jids cross the engine boundary back in the neutral dialect; only the 200 entry is a success.
    expect(results).toEqual([
      { id: '628111@c.us', success: true, status: 200 },
      { id: '628222@c.us', success: false, status: 403 },
      { id: '628333@c.us', success: false, status: 409 },
    ]);
  });

  it.each([
    ['addParticipants', 'add'],
    ['removeParticipants', 'remove'],
    ['promoteParticipants', 'promote'],
    ['demoteParticipants', 'demote'],
  ])('%s throws EngineRefusedError (403) when EVERY participant is refused (e.g. not admin)', async method => {
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([
      { status: '403', jid: '628111@s.whatsapp.net', content: {} },
      { status: '403', jid: '628222@s.whatsapp.net', content: {} },
    ]);
    const adapter = await ready();
    const err = await (adapter as unknown as Record<string, (g: string, p: string[]) => Promise<unknown>>)
      [method]('123-456@g.us', ['628111@c.us', '628222@c.us'])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineRefusedError);
    expect((err as Error).message).toMatch(/failed for all 2 participant/);
  });

  it('removeParticipants throws EngineRefusedError when the server returns no per-participant outcome', async () => {
    // An empty result is no evidence of success — reporting one would be a false success.
    fakeSock.groupParticipantsUpdate.mockResolvedValueOnce([]);
    const adapter = await ready();
    await expect(adapter.removeParticipants('123-456@g.us', ['628111@c.us'])).rejects.toBeInstanceOf(
      EngineRefusedError,
    );
  });

  it.each([['addParticipants'], ['removeParticipants'], ['promoteParticipants'], ['demoteParticipants']])(
    '%s maps a batch-level server refusal to 403 rather than letting a raw Boom escape',
    async method => {
      // The per-participant array is the usual refusal channel, but WhatsApp can also reject the IQ
      // itself — assertNodeErrorFree then throws with the WA code on `data`, and without a mapping
      // that reaches the caller as an unhandled 500. Every other write in this adapter maps it.
      fakeSock.groupParticipantsUpdate.mockRejectedValueOnce(Object.assign(new Error('not-authorized'), { data: 403 }));
      const adapter = await ready();
      const err = await (adapter as unknown as Record<string, (g: string, p: string[]) => Promise<unknown>>)
        [method]('123-456@g.us', ['628111@c.us'])
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineRefusedError);
    },
  );

  it('rethrows a transport failure on a participant update instead of calling it a refusal', async () => {
    // A dead socket carries a DisconnectReason-shaped statusCode but no numeric `data`; folding it
    // into a refusal would report "admin rights may be missing" for a connection that simply died.
    const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
    fakeSock.groupParticipantsUpdate.mockRejectedValueOnce(connectionClosed);
    const adapter = await ready();
    const err = await adapter.removeParticipants('123-456@g.us', ['628111@c.us']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineTransportError);
  });

  it('keeps an unanswered participant update a 503, not a 403', async () => {
    // The query deadline sits INSIDE the refusal mapping, so the timeout's own error travels through
    // mapServerRefusal on its way out. It must arrive unchanged: an unanswered write is a transport
    // failure, and reporting it as "admin rights may be missing" sends operators to the wrong layer.
    const unanswered = new EngineTransportError('WhatsApp did not answer the participant remove in time');
    fakeSock.groupParticipantsUpdate.mockRejectedValueOnce(unanswered);
    const adapter = await ready();
    const err = await adapter.removeParticipants('123-456@g.us', ['628111@c.us']).catch((e: unknown) => e);
    expect(err).toBe(unanswered);
    expect(err).not.toBeInstanceOf(EngineRefusedError);
  });

  it.each([
    ['setGroupMessagesAdminsOnly', true, 'announcement'],
    ['setGroupMessagesAdminsOnly', false, 'not_announcement'],
    ['setGroupInfoAdminsOnly', true, 'locked'],
    ['setGroupInfoAdminsOnly', false, 'unlocked'],
  ])('%s(%s) maps to groupSettingUpdate %s', async (method, value, setting) => {
    const adapter = await ready();
    await (adapter as unknown as Record<string, (g: string, v: boolean) => Promise<void>>)[method](
      '123-456@g.us',
      value,
    );
    expect(fakeSock.groupSettingUpdate).toHaveBeenCalledWith('123-456@g.us', setting);
  });

  it('setGroupEphemeral delegates to groupToggleEphemeral (0 disables)', async () => {
    const adapter = await ready();
    await adapter.setGroupEphemeral('123-456@g.us', 86400);
    expect(fakeSock.groupToggleEphemeral).toHaveBeenCalledWith('123-456@g.us', 86400);
    await adapter.setGroupEphemeral('123-456@g.us', 0);
    expect(fakeSock.groupToggleEphemeral).toHaveBeenCalledWith('123-456@g.us', 0);
  });

  it('setGroupMemberLabel relays the label to the group jid (empty clears) and resolves void', async () => {
    const adapter = await ready();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_999);
    await expect(adapter.setGroupMemberLabel('123-456@g.us', 'Site A Management')).resolves.toBeUndefined();
    const relayed = (label: string, reason: string): unknown[] => [
      '123-456@g.us',
      { protocolMessage: { type: 30, memberLabel: { label, labelTimestamp: 1_800_000_000 } } },
      {
        messageId: expect.stringMatching(/^3EB0CHANGE/) as string,
        additionalNodes: [{ tag: 'meta', attrs: { tag_reason: reason, appdata: 'member_tag' } }],
      },
    ];
    expect(fakeSock.relayMessage.mock.calls).toEqual([relayed('Site A Management', 'user_update')]);
    await adapter.setGroupMemberLabel('123-456@g.us', '');
    expect(fakeSock.relayMessage.mock.calls[1]).toEqual(relayed('', 'user_delete'));
    clock.mockRestore();
  });

  it.each([
    [429, EngineThrottledError],
    [408, EngineTransportError],
  ])('setGroupMemberLabel maps WhatsApp code %i to a retryable 503', async (code, errorClass) => {
    fakeSock.relayMessage.mockRejectedValueOnce(Object.assign(new Error('throttled'), { data: code }));
    const adapter = await ready();
    await expect(adapter.setGroupMemberLabel('123-456@g.us', 'Site A')).rejects.toBeInstanceOf(errorClass);
  });

  it('setGroupMemberLabel answers a dead socket with a retryable 503 rather than a refusal', async () => {
    const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
    fakeSock.relayMessage.mockRejectedValueOnce(connectionClosed);
    const adapter = await ready();
    await expect(adapter.setGroupMemberLabel('123-456@g.us', 'Site A')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('getGroupInfo populates announce/locked/ephemeralSeconds from the metadata', async () => {
    fakeSock.groupMetadata.mockResolvedValueOnce({
      ...META,
      announce: true,
      restrict: true,
      ephemeralDuration: 7776000,
    });
    const adapter = await ready();
    const info = await adapter.getGroupInfo('123-456@g.us');
    expect(info?.announce).toBe(true);
    expect(info?.locked).toBe(true);
    expect(info?.ephemeralSeconds).toBe(7776000);
  });

  it('setProfileName / setProfileStatus delegate to the socket', async () => {
    const adapter = await ready();
    await adapter.setProfileName('New Name');
    expect(fakeSock.updateProfileName).toHaveBeenCalledWith('New Name');
    await adapter.setProfileStatus('about text');
    expect(fakeSock.updateProfileStatus).toHaveBeenCalledWith('about text');
  });

  it('setProfilePicture resolves the media and uploads it under the own JID (device suffix stripped)', async () => {
    // fakeSock.user.id is '628999:1@s.whatsapp.net' (see beforeEach) — the own JID the adapter
    // normalizes the same way as everywhere else.
    const adapter = await ready();
    await adapter.setProfilePicture({ mimetype: 'image/png', data: PNG_BYTES.toString('base64') });
    expect(fakeSock.updateProfilePicture).toHaveBeenCalledWith('628999@s.whatsapp.net', PNG_BYTES);
  });

  // SVG decoding is blocked process-wide (see blockSvgDecoding), so the library's own conversion rejects
  // an SVG with an error nothing maps, which answered 500 for a file the client chose.
  it('setProfilePicture refuses an SVG with a 400 and uploads nothing', async () => {
    const adapter = await ready();
    await expect(
      adapter.setProfilePicture({ mimetype: 'image/svg+xml', data: SVG_BYTES.toString('base64') }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fakeSock.updateProfilePicture).not.toHaveBeenCalled();
  });

  it('setProfilePicture throws when the own JID is not known', async () => {
    fakeSock.user = undefined;
    const adapter = await ready();
    await expect(adapter.setProfilePicture({ mimetype: 'image/png', data: 'AAAA' })).rejects.toThrow(/own JID/);
  });

  it('group ops reject with EngineNotReadyError before connect', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    await expect(adapter.getGroups()).rejects.toBeInstanceOf(EngineNotReadyError);
  });
});

describe('BaileysAdapter group events (group-participants.update / groups.update / groups.upsert)', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyWithGroupEvents = async (): Promise<{ onGroupEvent: jest.Mock }> => {
    const onGroupEvent = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onGroupEvent }));
    fakeSock.fire('connection.update', { connection: 'open' });
    return { onGroupEvent };
  };

  const firstEvent = (mock: jest.Mock): GroupEvent => {
    const calls = mock.mock.calls as Array<[GroupEvent]>;
    if (!calls[0]) throw new Error('Expected a group event');
    return calls[0][0];
  };

  it('maps action add to a join GroupEvent, normalizing the v7 participant objects to neutral ids', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1782000000123);

    try {
      fakeSock.fire('group-participants.update', {
        id: '123-456@g.us',
        author: '628444@s.whatsapp.net',
        action: 'add',
        // The v7 wire shape: parsed JSON objects ({ id, phoneNumber?, lid?, ... }), not JID strings
        // (Socket/messages-recv.js stringifies them into messageStubParameters).
        participants: [
          { id: '628111@s.whatsapp.net', admin: null },
          // A lid-addressed participant carrying its phone twin: the inline phoneNumber wins, so the
          // neutral id does not depend on whether the lid->pn mapping was learned.
          { id: '555@lid', phoneNumber: '628222@s.whatsapp.net' },
        ],
      });
    } finally {
      now.mockRestore();
    }

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent)).toEqual({
      kind: 'join',
      groupId: '123-456@g.us',
      actorId: '628444@c.us',
      participantIds: ['628111@c.us', '628222@c.us'],
      timestamp: 1782000000, // the Baileys event is undated: stamped at receipt
    });
  });

  it('maps action remove to a leave GroupEvent', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      author: '628444@s.whatsapp.net',
      action: 'remove',
      participants: [{ id: '628111@s.whatsapp.net' }],
    });

    expect(firstEvent(onGroupEvent)).toMatchObject({
      kind: 'leave',
      groupId: '123-456@g.us',
      actorId: '628444@c.us',
      participantIds: ['628111@c.us'],
    });
  });

  it.each(['promote', 'demote', 'modify'])('skips action %s (no membership change)', async action => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      author: '628444@s.whatsapp.net',
      action,
      participants: [{ id: '628111@s.whatsapp.net' }],
    });

    expect(onGroupEvent).not.toHaveBeenCalled();
  });

  it('still normalizes plain-string participants (the pre-v7 shape)', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      author: '628444@s.whatsapp.net',
      action: 'add',
      participants: ['628111@s.whatsapp.net'],
    });

    expect(firstEvent(onGroupEvent).participantIds).toEqual(['628111@c.us']);
  });

  it('retains a lid-only participant identity after learning a display phone', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      action: 'add',
      participants: [{ id: '111@lid' }],
    });
    // No mapping known yet: the privacy id is kept, not faked into a phone number.
    expect(firstEvent(onGroupEvent).participantIds).toEqual(['111@lid']);

    fakeSock.fire('lid-mapping.update', { lid: '111@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      action: 'add',
      participants: [{ id: '111@lid' }],
    });
    const calls = onGroupEvent.mock.calls as Array<[GroupEvent]>;
    expect(calls[1][0].participantIds).toEqual(['111@lid']);
  });

  it('prefers authorPn over a lid author for the neutral actorId', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      author: '999@lid',
      authorPn: '628777@s.whatsapp.net',
      action: 'add',
      participants: [{ id: '628111@s.whatsapp.net' }],
    });

    expect(firstEvent(onGroupEvent).actorId).toBe('628777@c.us');
  });

  it('omits actorId when the event reports no author at all', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group-participants.update', {
      id: '123-456@g.us',
      action: 'add',
      participants: [{ id: '628111@s.whatsapp.net' }],
    });

    expect(firstEvent(onGroupEvent).actorId).toBeUndefined();
  });

  it('maps a created group.join-request to a neutral join_request GroupEvent', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    const now = jest.spyOn(Date, 'now').mockReturnValue(1782000000_000);
    try {
      fakeSock.fire('group.join-request', {
        id: '123-456@g.us',
        author: '628444@s.whatsapp.net',
        participant: '628111@s.whatsapp.net',
        action: 'created',
        method: 'invite_link',
      });
    } finally {
      now.mockRestore();
    }

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent)).toEqual({
      kind: 'join_request',
      groupId: '123-456@g.us',
      actorId: '628444@c.us',
      participantIds: ['628111@c.us'],
      timestamp: 1782000000, // the Baileys event is undated: stamped at receipt
    });
  });

  it('drops a revoked group.join-request — only the request being MADE is surfaced', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('group.join-request', {
      id: '123-456@g.us',
      author: '628444@s.whatsapp.net',
      participant: '628111@s.whatsapp.net',
      action: 'revoked',
      method: 'invite_link',
    });

    expect(onGroupEvent).not.toHaveBeenCalled();
  });

  it('maps groups.update entries to update GroupEvents with the neutral changes delta', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('groups.update', [
      { id: '123-456@g.us', subject: 'New name', author: '628444@s.whatsapp.net' },
      { id: '123-456@g.us', desc: 'New description' },
      { id: '123-456@g.us', announce: true },
      { id: '123-456@g.us', restrict: false },
    ]);

    const calls = onGroupEvent.mock.calls as Array<[GroupEvent]>;
    expect(calls).toHaveLength(4);
    expect(calls[0][0]).toMatchObject({
      kind: 'update',
      groupId: '123-456@g.us',
      actorId: '628444@c.us',
      participantIds: [],
      changes: { subject: 'New name' },
    });
    expect(calls[1][0].changes).toEqual({ description: 'New description' }); // desc -> description
    expect(calls[2][0].changes).toEqual({ announce: true });
    expect(calls[3][0].changes).toEqual({ locked: false }); // restrict -> locked
  });

  it('still emits an update with empty changes for unmodeled fields (inviteCode & co.)', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('groups.update', [{ id: '123-456@g.us', inviteCode: 'ABCDEF' }]);

    // Parity with the wwebjs adapter: the occurrence is never dropped silently.
    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent)).toMatchObject({ kind: 'update', groupId: '123-456@g.us', changes: {} });
  });

  it('skips groups.update entries without an id but still emits the rest', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('groups.update', [{ subject: 'orphan' }, { id: '123-456@g.us', subject: 'Kept' }]);

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent).changes).toEqual({ subject: 'Kept' });
  });

  it('skips full-metadata snapshots (groupFetchAllParticipating emits them via the same event)', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();

    // The extractGroupMetadata shape emitted by groupFetchAllParticipating (Socket/groups.js) —
    // fired on every connect (hydrateNames) and every REST getGroups(). Treating it as a delta
    // would flood consumers with bogus group.update webhooks on each reconnect / GET /groups.
    fakeSock.fire('groups.update', [
      {
        id: '123-456@g.us',
        subject: 'Existing name',
        desc: 'Existing description',
        announce: false,
        restrict: false,
        participants: [{ id: '628111@s.whatsapp.net', admin: 'admin' }],
        creation: 1700000000,
        subjectTime: 1700000001,
        owner: '628999@s.whatsapp.net',
        size: 2,
      },
      // A real delta in the same batch still emits (process-message.js emitGroupUpdate shape).
      { id: '123-456@g.us', subject: 'Renamed' },
    ]);

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent).changes).toEqual({ subject: 'Renamed' });
  });

  // The groups.upsert entry Baileys builds from a w:gp2 `create` notification: the full group metadata
  // plus the acting account as author/authorPn (Socket/messages-recv.js).
  const createdGroup = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: '123-456@g.us',
    subject: 'New group',
    owner: '555@lid',
    participants: [{ id: '555@lid' }, { id: '777@lid' }, { id: '999000@lid' }],
    author: '555@lid',
    authorPn: '628444@s.whatsapp.net',
    ...over,
  });

  it("maps groups.upsert to a join of the session's own id, actor from authorPn, stamped at receipt", async () => {
    const { onGroupEvent } = await readyWithGroupEvents();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1782000000123);

    try {
      fakeSock.fire('groups.upsert', [createdGroup()]);
    } finally {
      now.mockRestore();
    }

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent)).toEqual({
      kind: 'join',
      groupId: '123-456@g.us',
      actorId: '628444@c.us',
      // Only the session itself: the entry lists the whole group, so co-added members are not reported.
      participantIds: ['628999@c.us'],
      timestamp: 1782000000,
    });
  });

  it('emits nothing for groups.upsert when the socket has no own id', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();
    fakeSock.user = undefined;

    fakeSock.fire('groups.upsert', [createdGroup()]);

    expect(onGroupEvent).not.toHaveBeenCalled();
  });

  it.each([
    [
      'authorPn and ownerPn are the session phone number',
      { author: '555@lid', authorPn: '628999@s.whatsapp.net', ownerPn: '628999@s.whatsapp.net' },
    ],
    ['a lid author and owner are the session lid', { author: '999000@lid', authorPn: undefined, owner: '999000@lid' }],
  ])('skips a groups.upsert entry for a group this session created (%s)', async (_label, author) => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', lid: '999000:1@lid', name: 'Me' };
    const { onGroupEvent } = await readyWithGroupEvents();

    fakeSock.fire('groups.upsert', [createdGroup({ ...author }), createdGroup({ id: '789-000@g.us' })]);

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent).groupId).toBe('789-000@g.us');
  });

  it('retains a lid actor when the credentials cannot identify it as this account', async () => {
    // Identity is not derived from the session's lid mapping: without `user.lid` no lid is recognised as
    // this account, so the group it created, named by lid alone, is reported as a join.
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' }; // no lid on the creds
    const { onGroupEvent } = await readyWithGroupEvents();
    // Even once the session has learned its own lid from ordinary traffic.
    fakeSock.fire('lid-mapping.update', { lid: '999000@lid', pn: '628999@s.whatsapp.net' });

    fakeSock.fire('groups.upsert', [createdGroup({ author: '999000@lid', owner: '999000@lid', authorPn: undefined })]);

    expect(onGroupEvent).toHaveBeenCalledWith(expect.objectContaining({ actorId: '999000@lid' }));
  });

  it('reports a groups.upsert entry the session authored for a group another account owns', async () => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', lid: '999000:1@lid', name: 'Me' };
    const { onGroupEvent } = await readyWithGroupEvents();

    // An invite-link join can name the joining session as the acting participant.
    fakeSock.fire('groups.upsert', [createdGroup({ author: '999000@lid', authorPn: '628999@s.whatsapp.net' })]);

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
    expect(firstEvent(onGroupEvent)).toMatchObject({ kind: 'join', participantIds: ['628999@c.us'] });
  });

  it('emits one join per groups.upsert after an internal reconnect', async () => {
    const { onGroupEvent } = await readyWithGroupEvents();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const makeWASocket = (jest.requireMock('@whiskeysockets/baileys') as { default: jest.Mock }).default;
    makeWASocket.mockClear();
    // The mock factory normally wipes every listener; this reconnect keeps them, so only the
    // lifecycle's own teardown stops the first socket's listener from firing a second time.
    makeWASocket.mockImplementationOnce(() => fakeSock);

    jest.useFakeTimers();
    try {
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 515 } } },
      });
      await jest.runAllTimersAsync();
    } finally {
      jest.useRealTimers();
    }
    expect(makeWASocket).toHaveBeenCalledTimes(1);

    fakeSock.fire('groups.upsert', [createdGroup()]);

    expect(onGroupEvent).toHaveBeenCalledTimes(1);
  });
});

describe('BaileysAdapter call events (call offer) + rejectCall', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyWithCallEvents = async () => {
    const onCall = jest.fn();
    const onCallOutcome = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onCall, onCallOutcome }));
    fakeSock.fire('connection.update', { connection: 'open' });
    return { adapter, onCall, onCallOutcome };
  };

  const offer = (over: Record<string, unknown> = {}) => ({
    chatId: '628111@s.whatsapp.net',
    from: '628111@s.whatsapp.net',
    id: 'CALL1',
    date: new Date(1782000000000),
    isVideo: false,
    isGroup: false,
    status: 'offer',
    offline: false,
    ...over,
  });

  const firstCallEvent = (mock: jest.Mock): IncomingCallEvent => {
    const calls = mock.mock.calls as Array<[IncomingCallEvent]>;
    if (!calls[0]) throw new Error('Expected a call event');
    return calls[0][0];
  };

  it('maps an offer to a neutral IncomingCallEvent (timestamp from the event date)', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer({ isVideo: true })]);

    expect(onCall).toHaveBeenCalledTimes(1);
    expect(firstCallEvent(onCall)).toEqual({
      callId: 'CALL1',
      from: '628111@c.us', // @s.whatsapp.net folded to the neutral @c.us
      isVideo: true,
      isGroup: false,
      timestamp: 1782000000,
    });
  });

  it('names the caller WhatsApp put on the stanza, not the one written inside it', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer({ chatId: '555:3@lid', from: '777@lid', callerPn: '628222@s.whatsapp.net' })]);

    expect(firstCallEvent(onCall).from).toBe('555@lid');
  });

  const pair = (phone: string, lid: string) => ({ list: [{ id: `${phone}@s.whatsapp.net`, lid }] });
  const settled = () => new Promise(resolve => setImmediate(resolve));

  it('learns the number an offer gives for a new caller once WhatsApp confirms it', async () => {
    const { adapter, onCall, onCallOutcome } = await readyWithCallEvents();
    fakeSock.executeUSyncQuery.mockResolvedValueOnce(pair('628222', '555@lid'));

    fakeSock.fire('call', [offer({ chatId: '555@lid', from: '555@lid', callerPn: '628222@s.whatsapp.net' })]);
    expect(firstCallEvent(onCall).from).toBe('555@lid');
    await settled();

    await expect(adapter.resolveContactPhone('555@lid')).resolves.toBe('628222');

    // Another tag of the same call keeps the id it was announced with; the next call carries the number.
    const caller = { chatId: '555@lid', from: '555@lid', callerPn: '628222@s.whatsapp.net' };
    fakeSock.fire('call', [offer(caller)]);
    fakeSock.fire('call', [offer({ ...caller, status: 'timeout' })]);
    expect(onCallOutcome).toHaveBeenCalledWith(expect.objectContaining({ from: '555@lid', outcome: 'missed' }));
    fakeSock.fire('call', [offer({ ...caller, id: 'CALL2' })]);
    expect(onCall).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'CALL2', from: '628222@c.us' }));
    expect(onCall).toHaveBeenCalledTimes(2);
  });

  it('names a caller by the number WhatsApp reported for the lid on the stanza, and does not ask again', async () => {
    const { adapter, onCall } = await readyWithCallEvents();
    fakeSock.fire('lid-mapping.update', { lid: '555@lid', pn: '628222@s.whatsapp.net' });

    fakeSock.fire('call', [offer({ chatId: '555:3@lid', from: '555:3@lid', callerPn: '628222@s.whatsapp.net' })]);
    await settled();

    expect(firstCallEvent(onCall).from).toBe('628222@c.us');
    expect(fakeSock.executeUSyncQuery).not.toHaveBeenCalled();
    await adapter.rejectCall('CALL1');
    expect(fakeSock.rejectCall).toHaveBeenCalledWith('CALL1', '555:3@lid');
  });

  it('does not name a caller by a number that was only looked up', async () => {
    const { adapter, onCall } = await readyWithCallEvents();
    const store = (
      adapter as unknown as { sessionStore: { addLidMappings: (m: unknown[], reported: boolean) => void } }
    ).sessionStore;
    store.addLidMappings([{ lid: '555@lid', pn: '628222@s.whatsapp.net' }], false);

    fakeSock.fire('call', [offer({ chatId: '555@lid', from: '555@lid' })]);

    expect(firstCallEvent(onCall).from).toBe('555@lid');
  });

  it('keeps the reported number when the offer gives another one', async () => {
    const { onCall } = await readyWithCallEvents();
    fakeSock.fire('lid-mapping.update', { lid: '555@lid', pn: '628222@s.whatsapp.net' });
    fakeSock.executeUSyncQuery.mockResolvedValueOnce(pair('628333', '777@lid'));

    fakeSock.fire('call', [offer({ chatId: '555@lid', from: '777@lid', callerPn: '628333@s.whatsapp.net' })]);
    await settled();

    expect(firstCallEvent(onCall).from).toBe('628222@c.us');
  });

  it.each([
    ['WhatsApp names another caller for it', () => Promise.resolve(pair('628222', '777@lid'))],
    ['WhatsApp does not answer', () => Promise.reject(new Error('Connection Closed'))],
  ])('does not learn the number of an offer when %s', async (_name, answer) => {
    const { adapter } = await readyWithCallEvents();
    fakeSock.executeUSyncQuery.mockImplementationOnce(answer);

    fakeSock.fire('call', [offer({ chatId: '555@lid', from: '555@lid', callerPn: '628222@s.whatsapp.net' })]);
    await settled();

    expect(fakeSock.executeUSyncQuery).toHaveBeenCalledTimes(1);
    await expect(adapter.resolveContactPhone('555@lid')).rejects.toThrow(LidNotMappedError);
  });

  it('announces and rejects a call by its caller when the creator inside it is this account', async () => {
    const { adapter, onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer({ chatId: '555@lid', from: '628999@s.whatsapp.net' })]);

    expect(firstCallEvent(onCall).from).toBe('555@lid');
    await adapter.rejectCall('CALL1');
    expect(fakeSock.rejectCall).toHaveBeenCalledWith('CALL1', '555@lid');
  });

  it('names the creator of a call whose stanza names a group', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer({ chatId: '120363000000000000@g.us', from: '555@lid', isGroup: true })]);

    expect(firstCallEvent(onCall).from).toBe('555@lid');
  });

  // Baileys folds both the `offer` and `offer_notice` wire tags onto status 'offer' with the same
  // call-id, so one ringing call can reach the handler more than once.
  it('emits once per call id even when the same offer arrives repeatedly', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer()]);
    fakeSock.fire('call', [offer()]);
    fakeSock.fire('call', [offer()]);

    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it('deduplicates repeats delivered in a single batch', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer(), offer()]);

    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it('still emits for a genuinely different call id', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer({ id: 'CALL1' }), offer({ id: 'CALL2' })]);

    expect(onCall).toHaveBeenCalledTimes(2);
  });

  it('a deduplicated repeat does not evict the live call', async () => {
    const { adapter } = await readyWithCallEvents();

    fakeSock.fire('call', [offer()]);
    fakeSock.fire('call', [offer()]);

    await expect(adapter.rejectCall('CALL1')).resolves.toBeUndefined();
  });

  // Discriminating on the REFRESH specifically: the second offer lands 90s in, so the entry is only
  // expired at 150s if its expiry was never extended. LIVE_CALL_TTL_MS is 120s.
  it('a repeat extends the rejectable window from the latest offer, not the first', async () => {
    const { adapter } = await readyWithCallEvents();
    jest.useFakeTimers();
    try {
      fakeSock.fire('call', [offer()]);
      jest.advanceTimersByTime(90_000);
      fakeSock.fire('call', [offer()]);
      jest.advanceTimersByTime(60_000); // 150s after the first offer, 60s after the second

      await expect(adapter.rejectCall('CALL1')).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a call still expires when no repeat arrives', async () => {
    const { adapter } = await readyWithCallEvents();
    jest.useFakeTimers();
    try {
      fakeSock.fire('call', [offer()]);
      jest.advanceTimersByTime(150_000);

      await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['ringing', 'preaccept', 'transport', 'relaylatency', 'timeout', 'reject', 'accept', 'terminate'])(
    'skips status %s (lifecycle update, not a new incoming call)',
    async status => {
      const { onCall } = await readyWithCallEvents();

      fakeSock.fire('call', [offer({ status })]);

      expect(onCall).not.toHaveBeenCalled();
    },
  );

  it('rejectCall passes the cached raw callFrom JID to the socket and evicts the entry', async () => {
    const { adapter } = await readyWithCallEvents();
    fakeSock.fire('call', [offer({ chatId: '555@lid', from: '555:3@lid' })]);

    await adapter.rejectCall('CALL1');

    // The raw `from` (the lid JID with its device), not the neutral form: Baileys expects the wire id.
    expect(fakeSock.rejectCall).toHaveBeenCalledWith('CALL1', '555:3@lid');
    await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
  });

  it('rejectCall on an unknown id throws CallNotFoundError (HTTP 404)', async () => {
    const { adapter } = await readyWithCallEvents();

    await expect(adapter.rejectCall('NOPE')).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).not.toHaveBeenCalled();
  });

  it('rejectCall on an expired entry throws CallNotFoundError without touching the socket', async () => {
    const { adapter } = await readyWithCallEvents();
    fakeSock.fire('call', [offer()]);
    // Age the cached entry past the TTL (calls ring ~a minute; the handle dies with the call).
    const cache = (adapter as unknown as { liveCalls: Map<string, { expiresAt: number }> }).liveCalls;
    cache.get('CALL1')!.expiresAt = Date.now() - 1;

    await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).not.toHaveBeenCalled();
  });

  it('teardown clears the live-call cache (reject after disconnect -> not found)', async () => {
    const { adapter } = await readyWithCallEvents();
    fakeSock.fire('call', [offer()]);

    await adapter.disconnect();

    await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).not.toHaveBeenCalled();
  });

  it('skips an offline-replayed offer (missed while disconnected) — no event, nothing cached', async () => {
    const { adapter, onCall } = await readyWithCallEvents();

    // Baileys replays offers for calls missed while offline with offline: true
    // (messages-recv.js); the call is long dead, so rejecting it later must 404.
    fakeSock.fire('call', [offer({ offline: true })]);

    expect(onCall).not.toHaveBeenCalled();
    await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).not.toHaveBeenCalled();
  });

  it("skips an offer from the account's own JID (relayed outgoing-call signaling)", async () => {
    const { onCall } = await readyWithCallEvents();

    // fakeSock.user.id is 628999:1@s.whatsapp.net -> own neutral id 628999@c.us.
    fakeSock.fire('call', [offer({ from: '628999@s.whatsapp.net', chatId: '628999@s.whatsapp.net' })]);

    expect(onCall).not.toHaveBeenCalled();
  });

  it('skips an offer whose chatId is the own JID even when from is someone else', async () => {
    const { onCall } = await readyWithCallEvents();

    fakeSock.fire('call', [offer({ from: '628111@s.whatsapp.net', chatId: '628999:1@s.whatsapp.net' })]);

    expect(onCall).not.toHaveBeenCalled();
  });

  it('still emits an offer when the own id is unknown (sock.user undefined) — null-safe guard', async () => {
    const { onCall } = await readyWithCallEvents();
    fakeSock.user = undefined;

    fakeSock.fire('call', [offer()]);

    expect(onCall).toHaveBeenCalledTimes(1);
    expect(firstCallEvent(onCall).from).toBe('628111@c.us');
  });

  it('a terminal close (440 connectionReplaced) clears the live-call cache', async () => {
    const { adapter } = await readyWithCallEvents();
    fakeSock.fire('call', [offer()]);

    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 440 } } },
    });

    // Dead entries must surface as 404, not as a reject attempted on the dead connection.
    await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).not.toHaveBeenCalled();
  });

  it('a terminal close (403 forbidden) clears the live-call cache', async () => {
    const { adapter } = await readyWithCallEvents();
    fakeSock.fire('call', [offer()]);

    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 403 } } },
    });

    await expect(adapter.rejectCall('CALL1')).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).not.toHaveBeenCalled();
  });
});

describe('BaileysAdapter profile + block', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('getProfilePicture returns the url, or null when none', async () => {
    fakeSock.profilePictureUrl.mockResolvedValueOnce('https://pps/x.jpg');
    const adapter = await ready();
    expect(await adapter.getProfilePicture('628111@s.whatsapp.net')).toBe('https://pps/x.jpg');
    expect(fakeSock.profilePictureUrl).toHaveBeenCalledWith('628111@s.whatsapp.net', 'image');
    fakeSock.profilePictureUrl.mockRejectedValueOnce(new Boom('item-not-found', { data: 404 }));
    expect(await adapter.getProfilePicture('628222@s.whatsapp.net')).toBeNull();
  });

  it('blockContact / unblockContact call updateBlockStatus', async () => {
    const adapter = await ready();
    await adapter.blockContact('628111@s.whatsapp.net');
    expect(fakeSock.updateBlockStatus).toHaveBeenCalledWith('628111@s.whatsapp.net', 'block');
    await adapter.unblockContact('628111@s.whatsapp.net');
    expect(fakeSock.updateBlockStatus).toHaveBeenCalledWith('628111@s.whatsapp.net', 'unblock');
  });
});

describe('BaileysAdapter contact + chat reads', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    // Keep hydrateNames() (runs on 'open') inert; clearAllMocks doesn't reset a prior mockResolvedValue.
    fakeSock.groupFetchAllParticipating.mockResolvedValue({});
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('populates contacts from contacts.upsert and reads them', async () => {
    const adapter = await ready();
    fakeSock.fire('contacts.upsert', [{ id: '628111@s.whatsapp.net', name: 'Al', notify: 'Al' }]);
    const contacts = await adapter.getContacts();
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ id: '628111@c.us', name: 'Al', pushName: 'Al', number: '628111' });
    expect((await adapter.getContactById('628111@s.whatsapp.net'))?.number).toBe('628111');
    expect((await adapter.getContactById('628111@c.us'))?.id).toBe('628111@c.us'); // neutral id round-trips
    expect(await adapter.getContactById('x@s.whatsapp.net')).toBeNull();
  });

  it('does not list a pushname-only peer on GET /contacts (address book only)', async () => {
    const adapter = await ready();
    fakeSock.fire('contacts.upsert', [{ id: '628111@s.whatsapp.net', notify: 'Al' }]);
    await expect(adapter.getContacts()).resolves.toHaveLength(0);
    await expect(adapter.getContactById('628111@c.us')).resolves.toMatchObject({
      pushName: 'Al',
      isMyContact: false,
    });
  });

  it('populates chats + last message and reads getChats', async () => {
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', name: 'Alice', unreadCount: 1 }]);
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
          message: { conversation: 'hi' },
          messageTimestamp: 1700000010,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    const chats = await adapter.getChats();
    expect(chats[0]).toEqual({
      id: '628111@c.us',
      name: 'Alice',
      isGroup: false,
      kind: 'individual',
      unreadCount: 1,
      timestamp: 1700000010,
      lastMessage: 'hi',
      lastMessageType: 'text',
      lastMessageFromMe: false,
      archived: false,
      pinned: false,
      muted: false,
    });
  });

  it.each(['live', 'history', 'API'] as const)('exposes wrapped media types from %s messages', async path => {
    const adapter = await ready();
    const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
    const messages = [
      {
        key: { remoteJid: '628111@s.whatsapp.net', id: 'PHOTO', fromMe: path === 'API' },
        message: { ephemeralMessage: { message: { imageMessage: {} } } },
        messageTimestamp: 1700000100,
      },
      {
        key: { remoteJid: '628222@s.whatsapp.net', id: 'VOICE', fromMe: path === 'API' },
        message: { audioMessage: { ptt: true } },
        messageTimestamp: 1700000200,
      },
    ];
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation(
      (m?: { ephemeralMessage?: { message?: unknown } }) => m?.ephemeralMessage?.message ?? m,
    );
    const chats = messages.map(m => ({ id: m.key.remoteJid }));
    fakeSock.fire('chats.upsert', chats);
    if (path === 'API') {
      fakeSock.sendMessage.mockResolvedValueOnce(messages[0]);
      await adapter.sendImageMessage('628111@s.whatsapp.net', { data: PNG_BYTES, mimetype: 'image/png' });
      fakeSock.sendMessage.mockResolvedValueOnce(messages[1]);
      await adapter.sendAudioMessage('628222@s.whatsapp.net', {
        data: Buffer.from('voice'),
        mimetype: 'audio/ogg',
        ptt: true,
      });
    } else if (path === 'history') {
      fakeSock.fire('messaging-history.set', { chats, contacts: [], messages });
    } else {
      fakeSock.fire('messages.upsert', { type: 'notify', messages });
    }
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    const listed = await adapter.getChats();
    expect(listed.find(c => c.id === '628111@c.us')?.lastMessageType).toBe('image');
    expect(listed.find(c => c.id === '628222@c.us')?.lastMessageType).toBe('voice');
  });

  it.each(['live', 'history', 'API'] as const)('carries wrapped poll choices through the %s path', async path => {
    const emitted = jest.fn();
    const history = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage: emitted, onMessageCreate: emitted, onHistoryMessages: history });
    fakeSock.fire('connection.update', { connection: 'open' });
    const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation(
      (m?: { ephemeralMessage?: { message?: unknown } }) => m?.ephemeralMessage?.message ?? m,
    );
    const message = {
      key: { remoteJid: '628111@s.whatsapp.net', id: 'POLL', fromMe: path === 'API' },
      messageTimestamp: 100,
      message: {
        ephemeralMessage: {
          message: {
            pollCreationMessageV3: {
              name: 'Where?',
              options: [{ optionName: ' Park ' }, { optionName: 'Beach' }],
              selectableOptionsCount: 1,
            },
          },
        },
      },
    };
    if (path === 'API') {
      fakeSock.sendMessage.mockResolvedValueOnce(message);
      await adapter.sendPollMessage('628111@s.whatsapp.net', { name: 'Where?', options: [' Park ', 'Beach'] });
    } else if (path === 'history') {
      fakeSock.fire('messaging-history.set', { contacts: [], chats: [], messages: [message] });
    } else {
      fakeSock.fire('messages.upsert', { type: 'notify', messages: [message] });
    }
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    const expected: unknown = expect.objectContaining({
      type: 'poll',
      poll: { name: 'Where?', options: [' Park ', 'Beach'], allowMultipleAnswers: false },
    });
    if (path === 'history') expect(history).toHaveBeenCalledWith([expected]);
    else expect(emitted).toHaveBeenCalledWith(expected);
  });

  it('keeps the content preview when newer history entries only modify messages', async () => {
    const adapter = await ready();
    const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
    baileys.getContentType.mockImplementation(realGetContentType);
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [{ id: '628111@s.whatsapp.net' }],
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', id: 'PHOTO' },
          message: { imageMessage: {} },
          messageTimestamp: 100,
        },
        {
          key: { remoteJid: '628111@s.whatsapp.net', id: 'REACTION' },
          message: { reactionMessage: { text: 'ok' } },
          messageTimestamp: 200,
        },
        {
          key: { remoteJid: '628111@s.whatsapp.net', id: 'PROTOCOL' },
          message: { protocolMessage: { type: 3 } },
          messageTimestamp: 300,
        },
      ],
    });
    await new Promise(r => setImmediate(r));
    expect((await adapter.getChats())[0]).toMatchObject({ lastMessageType: 'image', timestamp: 100 });
  });

  it('keeps a successful send successful when preview classification fails', async () => {
    const adapter = await ready();
    const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
    fakeSock.sendMessage.mockResolvedValueOnce({
      key: { id: 'OUT', remoteJid: '628111@s.whatsapp.net' },
      message: { imageMessage: {} },
      messageTimestamp: 100,
    });
    baileys.normalizeMessageContent.mockImplementationOnce(() => {
      throw new Error('unavailable metadata');
    });
    await expect(
      adapter.sendImageMessage('628111@s.whatsapp.net', { data: PNG_BYTES, mimetype: 'image/png' }),
    ).resolves.toEqual({ id: 'OUT', timestamp: 100 });
    expect(fakeSock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('populates from messaging-history.set incl. lid mappings', async () => {
    const adapter = await ready();
    fakeSock.fire('messaging-history.set', {
      contacts: [{ id: '628222@s.whatsapp.net', name: 'Bob' }],
      chats: [{ id: '628222@s.whatsapp.net', name: 'Bob' }],
      messages: [],
      lidPnMappings: [{ lid: '111@lid', pn: '628999@s.whatsapp.net' }],
    });
    expect(await adapter.getContacts()).toHaveLength(0);
    expect(await adapter.resolveContactPhone('111@lid')).toBe('628999');
    expect(await adapter.resolveContactPhone('628222@s.whatsapp.net')).toBe('628222');
    expect(await adapter.getContactById('628222@c.us')).toMatchObject({
      pushName: 'Bob',
      isMyContact: false,
    });
  });

  it('titles a chat by the saved contact, not by what the history sync titled it, until the contact is deleted (#2498)', async () => {
    const id = '628222@s.whatsapp.net';
    const adapter = await ready();
    const listed = async () => (await adapter.getChats())[0].name;
    // The library folds a saved name that arrives with the history into the history's own contact record.
    fakeSock.fire('messaging-history.set', {
      contacts: [{ id, name: 'Bob Example' }],
      chats: [{ id, name: 'bob' }],
      messages: [],
    });
    expect(await listed()).toBe('bob');
    fakeSock.fire('contacts.upsert', [{ id, name: 'Bob Example', phoneNumber: id }]);
    expect(await listed()).toBe('Bob Example');
    fakeSock.fire('openwa.sync-action', { type: 'contact', id, removed: true });
    expect(await listed()).toBe('bob');
    expect((await adapter.getContactById('628222@c.us'))?.pushName).toBeUndefined();
  });

  it('keeps the push name of a contact when a later part of the history sync brings the title of its chat', async () => {
    const id = '628222@s.whatsapp.net';
    const adapter = await ready();
    const pushName = async () => (await adapter.getContactById('628222@c.us'))?.pushName;
    const chunk = { contacts: [{ id, name: 'Bob Example' }], chats: [], messages: [] };
    fakeSock.fire('messaging-history.set', chunk);
    expect(await pushName()).toBe('Bob Example');
    // A push name entry with no name in it, as the library decodes one: neither takes the title nor the push name away.
    for (const notify of [null, '']) {
      fakeSock.fire('messaging-history.set', { contacts: [{ id, notify }], chats: [], messages: [] });
      expect(await pushName()).toBe('Bob Example');
    }
    fakeSock.fire('contacts.update', [{ id, notify: 'bob' }]);
    fakeSock.fire('messaging-history.set', chunk);
    fakeSock.fire('messaging-history.set', { contacts: [{ id, notify: null }], chats: [], messages: [] });
    expect(await pushName()).toBe('bob');
  });

  it.each(['add', 'remove'])('does not %s a label if the connection changes after address preparation', async mode => {
    const adapter = await ready();
    const original = fakeSock;
    const replacement = { addChatLabel: jest.fn(), removeChatLabel: jest.fn() };
    const contacts = (adapter as unknown as { contacts: { confirmedChatJid: (chatId: string) => Promise<string> } })
      .contacts;
    const prepare = contacts.confirmedChatJid.bind(contacts);
    const lookup = jest.spyOn(contacts, 'confirmedChatJid').mockImplementation(async chatId => {
      const jid = await prepare(chatId);
      (adapter as unknown as { sock: unknown }).sock = replacement;
      return jid;
    });
    try {
      const pending =
        mode === 'add'
          ? adapter.addLabelToChat('628111@c.us', 'label')
          : adapter.removeLabelFromChat('628111@c.us', 'label');
      await expect(pending).rejects.toBeInstanceOf(EngineNotReadyError);
      for (const socket of [original, replacement]) {
        expect(socket.addChatLabel).not.toHaveBeenCalled();
        expect(socket.removeChatLabel).not.toHaveBeenCalled();
      }
    } finally {
      lookup.mockRestore();
      (adapter as unknown as { sock: unknown }).sock = original;
      await adapter.destroy();
    }
  });

  it('drops a contact identity answer from a retired socket', async () => {
    const adapter = await ready();
    fakeSock.fire('contacts.upsert', [{ id: '111@lid', phoneNumber: '628111@s.whatsapp.net' }]);
    let reply!: (value: unknown) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    fakeSock.executeUSyncQuery.mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => {
        reply = resolve;
      });
    });
    const pending = adapter.getContactById('628111@c.us');
    const rejected = expect(pending).rejects.toBeInstanceOf(EngineNotReadyError);
    await started;
    await adapter.disconnect();
    reply({ list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] });
    await rejected;
  });

  describe('resolveContactPhone for a lid this session does not hold in memory', () => {
    const makeLidStore = () => ({
      getCached: jest.fn((): string | null | undefined => undefined),
      resolveLid: jest.fn(() => null),
      lidsForPhone: jest.fn((): string[] => []),
      remember: jest.fn(() => Promise.resolve(true)),
      rememberIfUnknown: jest.fn(() => Promise.resolve(true)),
      findPhoneForLid: jest.fn((): Promise<string | null> => Promise.resolve(null)),
    });
    const readyWith = async (lidMappingStore: ReturnType<typeof makeLidStore>): Promise<BaileysAdapter> => {
      const adapter = new BaileysAdapter({
        sessionId: 'sess-1',
        dbSessionId: 'db-uuid-1',
        authDir: './data/baileys',
        messageStore: fakeStore,
        lidMappingStore,
      });
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      return adapter;
    };
    afterEach(() => {
      fakeSock.signalRepository = undefined;
    });

    it('an add that fails to read the phone number behind a LID proves that nothing was sent', async () => {
      const lidStore = makeLidStore();
      const unavailable = new Error('database is locked');
      lidStore.findPhoneForLid.mockRejectedValueOnce(unavailable);
      const adapter = await readyWith(lidStore);
      const err = await adapter.addParticipants('123-456@g.us', ['111@lid', '628222']).catch((e: unknown) => e);
      expect(err).toBe(unavailable);
      expect(provesNothingSent(err)).toBe(true);
      expect(fakeSock.groupParticipantsUpdate).not.toHaveBeenCalled();
    });

    it.each(['persisted-add', 'persisted-remove', 'fresh-add', 'fresh-remove'])(
      'does not send a label action across replacement during %s preparation',
      async mode => {
        const lidStore = makeLidStore();
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>(resolve => {
          entered = resolve;
        });
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        if (mode.startsWith('persisted'))
          lidStore.findPhoneForLid.mockImplementation(async () => {
            entered();
            await gate;
            return '628111';
          });
        const adapter = await readyWith(lidStore);
        const original = fakeSock;
        original.executeUSyncQuery.mockReset().mockImplementation(async () => {
          entered();
          await gate;
          return { list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] };
        });
        fakeSock.fire('contacts.upsert', [{ id: '111@lid', phoneNumber: '628111@s.whatsapp.net' }]);
        fakeSock.fire('chats.upsert', [{ id: '111@lid' }]);
        const replacement = { addChatLabel: jest.fn(), removeChatLabel: jest.fn() };
        const pending = (
          mode.endsWith('add')
            ? adapter.addLabelToChat('628111@c.us', 'label')
            : adapter.removeLabelFromChat('628111@c.us', 'label')
        ).catch((error: unknown) => error);
        await started;
        (adapter as unknown as { sock: unknown }).sock = replacement;
        release();
        expect(await pending).toBeInstanceOf(EngineNotReadyError);
        for (const socket of [original, replacement]) {
          expect(socket.addChatLabel).not.toHaveBeenCalled();
          expect(socket.removeChatLabel).not.toHaveBeenCalled();
        }
        (adapter as unknown as { sock: unknown }).sock = original;
        await adapter.destroy();
      },
    );

    it('answers from the persisted table when the cache no longer holds the mapping', async () => {
      const lidStore = makeLidStore();
      lidStore.findPhoneForLid.mockResolvedValue('628111');
      const adapter = await readyWith(lidStore);
      expect(await adapter.resolveContactPhone('111@lid')).toBe('628111');
      expect(lidStore.findPhoneForLid).toHaveBeenCalledWith('111@lid');
      expect(lidStore.remember).not.toHaveBeenCalled();
    });

    it("asks Baileys' own mapping when the table has none, and records what it learns", async () => {
      const lidStore = makeLidStore();
      const getPNForLID = jest.fn().mockResolvedValue('628222:0@s.whatsapp.net');
      fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn(), getPNForLID } };
      const adapter = await readyWith(lidStore);
      expect(await adapter.resolveContactPhone('111@lid')).toBe('628222');
      expect(getPNForLID).toHaveBeenCalledWith('111@lid');
      expect(lidStore.rememberIfUnknown).toHaveBeenCalledWith('111', '628222', 'sess-1');
      expect(lidStore.remember).not.toHaveBeenCalled();
    });

    // Baileys is asked about the lid as it writes it, so the table is read and written under that lid too, not under
    // the id as its caller wrote it.
    it.each([' 111@lid', '111@LID ', '111:5@lid', '111.0@lid'])(
      'reads and records the mapping of %j under the lid 111',
      async id => {
        const lidStore = makeLidStore();
        const getPNForLID = jest.fn().mockResolvedValue('628222:0@s.whatsapp.net');
        fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn(), getPNForLID } };
        const adapter = await readyWith(lidStore);
        expect(await adapter.resolveContactPhone(id)).toBe('628222');
        expect(lidStore.findPhoneForLid).toHaveBeenCalledWith('111@lid');
        expect(lidStore.rememberIfUnknown).toHaveBeenCalledWith('111', '628222', 'sess-1');
      },
    );

    it('rejects instead of answering null when nothing maps the lid, so no null is stored', async () => {
      const lidStore = makeLidStore();
      fakeSock.signalRepository = {
        lidMapping: { getLIDForPN: jest.fn(), getPNForLID: jest.fn().mockRejectedValue(new Error('no key')) },
      };
      const adapter = await readyWith(lidStore);
      await expect(adapter.resolveContactPhone('111@lid')).rejects.toThrow(LidNotMappedError);
      expect(lidStore.remember).not.toHaveBeenCalled();
    });

    it('answers a phone JID, and null for a group, without a lookup', async () => {
      const lidStore = makeLidStore();
      const adapter = await readyWith(lidStore);
      expect(await adapter.resolveContactPhone('628333@s.whatsapp.net')).toBe('628333');
      expect(await adapter.resolveContactPhone('120363@g.us')).toBeNull();
      expect(lidStore.findPhoneForLid).not.toHaveBeenCalled();
    });

    // The route promises MSISDN digits, and whatsapp-web.js answers a phone id the same way.
    it('answers a phone id with its digits only, and null for one with none', async () => {
      const lidStore = makeLidStore();
      const adapter = await readyWith(lidStore);
      expect(await adapter.resolveContactPhone('+628333@c.us')).toBe('628333');
      expect(await adapter.resolveContactPhone('abc@c.us')).toBeNull();
      expect(lidStore.findPhoneForLid).not.toHaveBeenCalled();
    });

    // An agent other than `.0` is not the account, and the digits of the whole user part are another number.
    it('answers null for a phone id naming an agent other than .0', async () => {
      const adapter = await readyWith(makeLidStore());
      expect(await adapter.resolveContactPhone('628333.1@c.us')).toBeNull();
      expect(await adapter.resolveContactPhone('628333.1:5@s.whatsapp.net')).toBeNull();
    });

    it.each(['history', 'contact', 'signal'])(
      'keeps a newer shared phone when a sender lookup reads an earlier %s mapping',
      async source => {
        const pg = process.env.DATABASE_TYPE === 'postgres';
        const server = {
          type: 'postgres' as const,
          host: process.env.DATABASE_HOST || '127.0.0.1',
          port: Number(process.env.DATABASE_PORT || 5432),
          username: process.env.DATABASE_USERNAME || 'openwa',
          password: process.env.DATABASE_PASSWORD || 'openwa',
          database: process.env.DATABASE_NAME || 'openwa',
        };
        const schema = `lid_sender_${randomUUID().replace(/-/g, '')}`;
        const admin = pg ? await new DataSource(server).initialize() : undefined;
        if (admin) await admin.query(`CREATE SCHEMA "${schema}"`);
        const entities = [LidMapping, Session, Message];
        const ds = await new DataSource(
          pg
            ? { ...server, schema, extra: { options: `-c search_path=${schema},public` }, entities, synchronize: true }
            : { type: 'better-sqlite3', database: ':memory:', entities, synchronize: true },
        ).initialize();
        const [s1, s2] = ['00000001-0000-4000-8000-000000000000', '00000002-0000-4000-8000-000000000000'];
        await ds.getRepository(Session).insert([s1, s2].map(id => ({ id, name: id, phone: '6290000000' })));
        const repo = ds.getRepository(LidMapping);
        const store = new LidMappingStoreService(repo);
        const peer = new LidMappingStoreService(repo);
        await store.onModuleInit();
        await peer.onModuleInit();
        jest.spyOn((store as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => {});
        const pending = new Set<Promise<boolean>>();
        for (const method of ['remember', 'rememberIfUnknown'] as const) {
          const real = store[method].bind(store);
          jest.spyOn(store, method).mockImplementation((...args: Parameters<typeof store.remember>) => {
            const promise = real(...(args as [string, string, string]));
            pending.add(promise);
            void promise.finally(() => pending.delete(promise));
            return promise;
          });
        }
        const settle = async () => {
          for (let i = 0; i < 5; i++) {
            await new Promise(resolve => setImmediate(resolve));
            await Promise.allSettled([...pending]);
          }
        };
        const adapter = new BaileysAdapter({
          sessionId: s1,
          dbSessionId: s1,
          authDir: './data/baileys',
          messageStore: fakeStore,
          lidMappingStore: store,
        });
        try {
          const projected = new Set<Promise<unknown>>();
          const onMessage = jest.fn((message: IncomingMessage) => {
            const receipt = projector?.handleInboundMessage(s1, adapter, message);
            if (receipt) {
              projected.add(receipt.settled);
              void receipt.settled.finally(() => projected.delete(receipt.settled));
            }
            return receipt;
          });
          const library = jest.requireMock<{ getContentType: jest.Mock }>('@whiskeysockets/baileys');
          library.getContentType.mockImplementation((message: Record<string, unknown> = {}) => Object.keys(message)[0]);
          const edits = jest.fn((message: EditedMessage) => projector.applyMessageEditQueued(s1, message));
          const acks = jest.fn((id: string, status: DeliveryStatus, chatId?: string) =>
            projector.handleMessageAck(s1, adapter, id, status, chatId),
          );
          await adapter.initialize({
            onMessage,
            onMessageCreate: message => projector.handleOwnSendEcho(s1, adapter, message),
            onHistoryMessages: messages => projector.persistHistoryMessages(s1, adapter, messages),
            onMessageAck: acks,
            onMessageEdited: edits,
            onMessageRevoked: (message, actor) => projector.handleMessageRevoked(s1, adapter, message, actor),
            onMessageReaction: event => projector.applyReactionQueued(s1, event),
          });
          fakeSock.fire('connection.update', { connection: 'open' });
          const engines = new EngineRegistry();
          engines.set(s1, adapter);
          const resolver = new SessionLidResolver(engines, store);
          const projector = new MessageProjector(
            ds.getRepository(Message),
            ds.getRepository(Session),
            engines,
            {
              emitNewMessage: jest.fn(),
              emitMessage: jest.fn(),
              emitMessageEdited: jest.fn(),
              emitMessageRevoked: jest.fn(),
              emitMessageReaction: jest.fn(),
              emitMessageSent: jest.fn(),
              emitMessageAck: jest.fn(),
            } as never,
            { dispatch: jest.fn().mockResolvedValue(undefined) } as never,
            {
              execute: jest.fn((_event: string, data: Record<string, unknown>) =>
                Promise.resolve({ continue: true, data }),
              ),
            } as never,
            {} as never,
            resolver,
            undefined,
            undefined,
            undefined,
            store,
          );
          const drainProjection = async () => {
            await settle();
            await Promise.allSettled([...projected]);
            for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
          };
          const rowEventually = async (
            waMessageId: string,
            check: (row: Message) => boolean = () => true,
          ): Promise<Message> => {
            const deadline = performance.now() + 30_000;
            for (;;) {
              const row = await ds.getRepository(Message).findOneBy({ waMessageId });
              if (row && check(row)) return row;
              if (performance.now() >= deadline)
                throw new Error(`Message ${waMessageId} did not reach its expected state`);
              await new Promise(resolve => setTimeout(resolve, 1));
            }
          };
          let clock = 0;
          (resolver as unknown as { now: () => number }).now = () => clock;
          const failed = jest.spyOn(repo, 'upsert').mockRejectedValue(new Error('connection lost'));
          const builder = repo.createQueryBuilder().insert().values({});
          const execute = jest.spyOn(builder, 'execute').mockRejectedValue(new Error('connection lost'));
          const failedSeed = jest.spyOn(repo, 'createQueryBuilder').mockReturnValue(builder as never);
          if (source === 'history') {
            fakeSock.fire('messaging-history.set', {
              contacts: [],
              chats: [],
              messages: [],
              lidPnMappings: [{ lid: '111@lid', pn: '628111@s.whatsapp.net' }],
            });
          } else if (source === 'contact') {
            fakeSock.fire('contacts.upsert', [{ id: '111@lid', phoneNumber: '628111@s.whatsapp.net' }]);
          } else {
            fakeSock.signalRepository = {
              lidMapping: { getLIDForPN: jest.fn(), getPNForLID: jest.fn().mockResolvedValue('628111@s.whatsapp.net') },
            };
          }
          await expect(resolver.resolveSenderPhone(s1, '111@lid')).resolves.toBe('628111');
          await settle();
          expect(await repo.findOne({ where: { lid: '111' } })).toBeNull();
          failed.mockRestore();
          failedSeed.mockRestore();
          execute.mockRestore();
          await peer.remember('111', '628222', s2);
          fakeSock.fire('contacts.update', [{ id: '111@lid', notify: 'New name' }]);
          await settle();
          expect(await repo.findOneByOrFail({ lid: '111' })).toMatchObject({ phone: '628222', isReported: true });
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'CACHE_ONLY', remoteJid: '111@lid', fromMe: false },
                message: { conversation: 'private message' },
                messageTimestamp: 1700000029,
              },
            ],
          });
          await settle();
          // The message is handed on after lookups that take a PostgreSQL round trip each: wait for it, not for turns.
          await waitUntil(() => onMessage.mock.calls.some(([message]) => message.id === 'CACHE_ONLY'));
          fakeSock.fire('chats.upsert', [{ id: '111@lid' }, { id: '628111@s.whatsapp.net' }]);
          const chats = await adapter.getChats();
          const fence = new ChatScopeService(store);
          expect(await fence.filter({ allowedChats: ['628111@c.us'] }, chats, chat => chat.id)).toEqual([
            expect.objectContaining({ id: '628111@c.us', lastMessage: undefined }),
          ]);
          expect(await fence.filter({ allowedChats: ['111@lid'] }, chats, chat => chat.id)).toContainEqual(
            expect.objectContaining({ id: '111@lid', lastMessage: 'private message' }),
          );
          const incoming = onMessage.mock.calls.find(([message]) => message.id === 'CACHE_ONLY')![0];
          expect(incoming.chatId).toBe('111@lid');
          expect(await new ChatScopeService(store).allows({ allowedChats: ['628111@c.us'] }, incoming.chatId)).toBe(
            false,
          );
          await drainProjection();
          const persisted = await rowEventually('CACHE_ONLY');
          expect(persisted.chatId).toBe('111@lid');
          expect(await fence.filter({ allowedChats: ['628111@c.us'] }, [persisted], message => message.chatId)).toEqual(
            [],
          );
          expect(
            await fence.filter({ allowedChats: ['111@lid'] }, [persisted], message => message.chatId),
          ).toHaveLength(1);
          fakeSock.fire('messages.update', [
            { key: { id: 'CACHE_ONLY', remoteJid: '111@lid' }, update: { status: 3 } },
          ]);
          expect(acks).toHaveBeenCalledWith('CACHE_ONLY', 'delivered', '111@lid');
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'RAW_OWN', remoteJid: '111@lid', remoteJidAlt: '6290000000@s.whatsapp.net', fromMe: true },
                message: { conversation: 'own content' },
                messageTimestamp: 1700000029,
              },
            ],
          });
          fakeSock.fire('messaging-history.set', {
            contacts: [],
            chats: [],
            messages: [
              {
                key: { id: 'RAW_HISTORY', remoteJid: '111@lid', fromMe: false },
                message: { conversation: 'history content' },
                messageTimestamp: 1700000029,
              },
            ],
          });
          await drainProjection();
          for (const waMessageId of ['RAW_OWN', 'RAW_HISTORY']) {
            const raw = await rowEventually(waMessageId);
            expect(raw.chatId).toBe('111@lid');
            expect(await fence.allows({ allowedChats: ['628111@c.us'] }, raw.chatId)).toBe(false);
            expect(await fence.allows({ allowedChats: ['111@lid'] }, raw.chatId)).toBe(true);
          }
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'RAW_REACTION', remoteJid: '111@lid', fromMe: false },
                message: { reactionMessage: { key: { id: 'CACHE_ONLY' }, text: 'yes' } },
                messageTimestamp: 1700000029,
              },
            ],
          });
          await drainProjection();
          expect((await rowEventually('CACHE_ONLY', row => !!row.metadata?.reactions)).metadata?.reactions).toEqual({
            '111@lid': 'yes',
          });
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'RAW_REVOKE', remoteJid: '111@lid', fromMe: false },
                message: { protocolMessage: { type: 0, key: { id: 'CACHE_ONLY' } } },
                messageTimestamp: 1700000029,
              },
            ],
          });
          await drainProjection();
          expect(await rowEventually('CACHE_ONLY', row => row.type === 'revoked')).toMatchObject({
            chatId: '111@lid',
            body: '',
            type: 'revoked',
          });
          await ds.getRepository(Message).save({
            sessionId: s1,
            waMessageId: 'LEGACY',
            chatId: '628111@c.us',
            from: '628111@c.us',
            to: 'me',
            body: 'old body',
            type: 'text',
            direction: MessageDirection.INCOMING,
            metadata: {},
          });
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'LEGACY', remoteJid: '628111@s.whatsapp.net', fromMe: false },
                message: { conversation: 'old body' },
                messageTimestamp: 1700000028,
              },
            ],
          });
          await drainProjection();
          const editLegacy = (id: string) =>
            fakeSock.fire('messages.upsert', {
              type: 'notify',
              messages: [
                {
                  key: { id, remoteJid: '111@lid', fromMe: false },
                  messageTimestamp: 1700000029,
                  message: {
                    protocolMessage: { type: 14, key: { id: 'LEGACY' }, editedMessage: { conversation: 'new body' } },
                  },
                },
              ],
            });
          editLegacy('EDIT_FOREIGN');
          await drainProjection();
          expect((await ds.getRepository(Message).findOneByOrFail({ waMessageId: 'LEGACY' })).body).toBe('old body');
          await waitUntil(
            async () => (await adapter.getChats()).find(chat => chat.id === '628111@c.us')?.lastMessage === 'old body',
          );
          expect((await adapter.getChats()).find(chat => chat.id === '628111@c.us')?.lastMessage).toBe('old body');
          if (source === 'contact') {
            expect(await adapter.getContactById('628111@c.us')).toBeNull();
            fakeSock.fire('contacts.update', [{ id: '111@lid', name: 'Private name' }]);
            const contacts = await adapter.getContacts();
            expect(await fence.filter({ allowedChats: ['628111@c.us'] }, contacts, contact => contact.id)).toEqual([]);
            expect(await fence.filter({ allowedChats: ['111@lid'] }, contacts, contact => contact.id)).toContainEqual(
              expect.objectContaining({ id: '111@lid', name: 'Private name' }),
            );
          }
          clock += 300_000;

          await expect(resolver.resolveSenderPhone(s1, '111@lid')).resolves.toBe('628111');
          await settle();

          expect(await repo.findOne({ where: { lid: '111' } })).toMatchObject({
            phone: '628222',
            sessionId: s2,
            isReported: false,
          });
          for (const node of [store, peer]) {
            const fence = new ChatScopeService(node);
            const key = { allowedChats: ['628111@c.us'] };
            expect(await fence.allows(key, '111@lid')).toBe(false);
            expect((await fence.scopeForFilter(key))!.allowed.has('111@lid')).toBe(false);
          }
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'CURRENT', remoteJid: '111@lid', remoteJidAlt: '628222@s.whatsapp.net', fromMe: false },
                message: { conversation: 'hello' },
                messageTimestamp: 1700000030,
              },
            ],
          });
          await settle();
          expect(await repo.findOne({ where: { lid: '111' } })).toMatchObject({ phone: '628222', sessionId: s1 });
          expect(await new ChatScopeService(store).allows({ allowedChats: ['628222@c.us'] }, '111@lid')).toBe(true);
          const failedChange = jest.spyOn(repo, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
          const changed = {
            key: { id: 'CHANGED', remoteJid: '111@lid', remoteJidAlt: '628333@s.whatsapp.net', fromMe: false },
            message: { conversation: 'new number' },
            messageTimestamp: 1700000031,
          };
          fakeSock.fire('messages.upsert', { type: 'notify', messages: [changed] });
          await settle();
          expect(await repo.findOne({ where: { lid: '111' } })).toMatchObject({ phone: '628222' });
          failedChange.mockRestore();
          const recovered = jest.spyOn(repo, 'upsert');
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'NO_ALT', remoteJid: '111@lid', fromMe: false },
                message: { conversation: 'hello' },
                messageTimestamp: 1700000032,
              },
            ],
          });
          clock += 300_000;
          await expect(resolver.resolveSenderPhone(s1, '111@lid')).resolves.toBe('628333');
          await settle();
          expect(recovered).not.toHaveBeenCalled();
          expect(await repo.findOne({ where: { lid: '111' } })).toMatchObject({ phone: '628222' });
          const restoredReader = new LidMappingStoreService(repo);
          await restoredReader.reload();
          expect(await repo.findOneByOrFail({ lid: '111' })).toMatchObject({ phone: '628222', isReported: false });
          for (const reader of [peer, restoredReader]) {
            expect(await new ChatScopeService(reader).allows({ allowedChats: ['628222@c.us'] }, '111@lid')).toBe(false);
            expect(await new ChatScopeService(reader).allows({ allowedChats: ['628333@c.us'] }, '111@lid')).toBe(false);
          }

          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [{ ...changed, key: { ...changed.key, id: 'RETRY' } }],
          });
          await settle();
          expect(await repo.findOne({ where: { lid: '111' } })).toMatchObject({ phone: '628333', sessionId: s1 });
          expect(await new ChatScopeService(store).allows({ allowedChats: ['628333@c.us'] }, '111@lid')).toBe(true);
          await peer.remember('111', '628111', s2);
          expect(await store.findPhoneForLid('111@lid')).toBe('628111');
          editLegacy('EDIT_MATCHING');
          await drainProjection();
          expect((await rowEventually('LEGACY', row => row.body === 'new body')).body).toBe('new body');
          expect(edits).toHaveBeenCalledTimes(2);
          expect((await adapter.getChats()).find(chat => chat.id === '628111@c.us')?.lastMessage).toBe('new body');
          const updates = fakeStore.update.mock.calls as Array<
            [string, string, (message: unknown) => { message: { conversation: string } | null } | null]
          >;
          const update = updates.filter(([, id]) => id === 'LEGACY').at(-1)?.[2];
          expect(
            update?.({
              key: { id: 'LEGACY', remoteJid: '628111@s.whatsapp.net', fromMe: false },
              message: { conversation: 'old body' },
            })?.message?.conversation,
          ).toBe('new body');
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'LEGACY_REVOKE', remoteJid: '111@lid', fromMe: false },
                message: { protocolMessage: { type: 0, key: { id: 'LEGACY' } } },
                messageTimestamp: 1700000033,
              },
            ],
          });
          expect(await rowEventually('LEGACY', row => row.type === 'revoked')).toMatchObject({
            chatId: '628111@c.us',
            body: '',
            type: 'revoked',
          });
          const removeBody = updates.filter(([, id]) => id === 'LEGACY').at(-1)?.[2];
          expect(
            removeBody?.({
              key: { id: 'LEGACY', remoteJid: '628111@s.whatsapp.net', fromMe: false },
              message: { conversation: 'new body' },
            })?.message,
          ).toBeNull();
          await peer.rememberIfUnknown('111', '628222', s2);
          expect(await store.findPhoneForLid('111@lid')).toBeNull();
          fakeStore.getMessage.mockResolvedValueOnce({
            key: { id: 'CONFIRMED', remoteJid: '111@lid', fromMe: true },
            message: { conversation: 'own' },
          });
          fakeSock.executeUSyncQuery.mockResolvedValueOnce({ list: [{ id: '628111@s.whatsapp.net', lid: '111@lid' }] });
          await adapter.starMessage('628111@c.us', 'CONFIRMED', true);
          await settle();
          expect(await repo.findOneByOrFail({ lid: '111' })).toMatchObject({ phone: '628111', isReported: true });
          expect(await fence.allows({ allowedChats: ['628111@c.us'] }, '111@lid')).toBe(true);
        } finally {
          await adapter.destroy();
          await ds.destroy();
          if (admin) {
            await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
            await admin.destroy();
          }
        }
      },
      // Room for the deadline waits above on a busy runner.
      120_000,
    );
  });

  describe('address book on a first link', () => {
    // During a first link's initial sync Baileys folds the app-state contacts.upsert (the saved name)
    // into the messaging-history.set record it already holds for that id, so the saved name arrives
    // as a chat title and is stripped. That run opens at accountSyncCounter 0, where hydrateNames
    // skips the snapshot pull, so the pull has to follow the end of the initial sync instead.
    const addressbookPulls = (): unknown[] =>
      fakeSock.authState.keys.set.mock.calls.filter(
        ([arg]) => JSON.stringify(arg) === JSON.stringify({ 'app-state-sync-version': { critical_unblock_low: null } }),
      );
    const absorbed = { id: '628111@s.whatsapp.net', name: 'Saved' };

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      fakeSock.authState.creds.accountSyncCounter = 0;
    });
    afterEach(() => {
      jest.useRealTimers();
      fakeSock.authState.creds.accountSyncCounter = 0;
    });

    it('pulls the snapshot once the initial history sync goes quiet, and a reconnect still repairs', async () => {
      const adapter = await ready();
      await jest.advanceTimersByTimeAsync(0);
      fakeSock.fire('messaging-history.set', { contacts: [absorbed], chats: [], messages: [] });
      await expect(adapter.getContacts()).resolves.toHaveLength(0);

      fakeSock.fire('creds.update', { accountSyncCounter: 1 });
      await jest.advanceTimersByTimeAsync(10_000);
      // A later chunk pushes the pull back: pulling now would be absorbed into it the same way.
      fakeSock.fire('messaging-history.set', { contacts: [absorbed], chats: [], messages: [] });
      await jest.advanceTimersByTimeAsync(15_000);
      expect(addressbookPulls()).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(addressbookPulls()).toHaveLength(1);
      expect(fakeSock.resyncAppState).toHaveBeenCalledWith(['critical_unblock_low'], true);
      fakeSock.fire('contacts.upsert', [absorbed]);
      await expect(adapter.getContacts()).resolves.toEqual([
        expect.objectContaining({ id: '628111@c.us', name: 'Saved' }),
      ]);

      // The first-link pull is not this instance's one reconnect pull, which covers a chunk that
      // arrived after the quiet window and absorbed the names again.
      fakeSock.authState.creds.accountSyncCounter = 1;
      fakeSock.fire('connection.update', { connection: 'open' });
      await jest.advanceTimersByTimeAsync(0);
      expect(addressbookPulls()).toHaveLength(2);
    });

    it('arms the pull only on the counter leaving 0, not on a whole-creds update', async () => {
      await ready();
      await jest.advanceTimersByTimeAsync(0);
      // Baileys emits the whole creds object (counter included) on 'open' and elsewhere.
      fakeSock.fire('creds.update', { accountSyncCounter: 0, lastPropHash: 'h' });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(addressbookPulls()).toHaveLength(0);

      fakeSock.fire('creds.update', { accountSyncCounter: 1 });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(addressbookPulls()).toHaveLength(1);
      fakeSock.fire('creds.update', { accountSyncCounter: 1, lastPropHash: 'h' });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(addressbookPulls()).toHaveLength(1);
    });

    it('never arms the pull on an established session', async () => {
      const { useMultiFileAuthState } = jest.requireMock<{ useMultiFileAuthState: jest.Mock }>(
        '@whiskeysockets/baileys',
      );
      useMultiFileAuthState.mockResolvedValueOnce({ state: { creds: { accountSyncCounter: 5 }, keys: {} }, saveCreds });
      fakeSock.authState.creds.accountSyncCounter = 5;
      await ready();
      await jest.advanceTimersByTimeAsync(0);
      const afterOpen = addressbookPulls().length;
      fakeSock.fire('creds.update', { accountSyncCounter: 5, lastPropHash: 'h' });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(addressbookPulls()).toHaveLength(afterOpen);
    });

    it('drops a pending pull when the connection closes', async () => {
      await ready();
      await jest.advanceTimersByTimeAsync(0);
      fakeSock.fire('creds.update', { accountSyncCounter: 1 });
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: new Boom('lost', { statusCode: 428 }) },
      });
      await jest.advanceTimersByTimeAsync(30_000);
      expect(addressbookPulls()).toHaveLength(0);
    });
  });

  it('contact/chat reads reject with EngineNotReadyError before connect', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    await expect(adapter.getContacts()).rejects.toBeInstanceOf(EngineNotReadyError);
  });
});

describe('BaileysAdapter sendSeen + markUnread + deleteChat', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyWithMessage = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
          message: { conversation: 'hi' },
          messageTimestamp: 1700000020,
          status: 4, // read in the flush it came in: the chat has nothing unread
        },
      ],
    });
    await new Promise(r => setImmediate(r)); // let async processInboundMessage complete
    return adapter;
  };

  /** The chat update the library raises for a message the contact sent since, which names it. */
  const counted = (id: string, at = 1700000030) => ({
    id: '628111@s.whatsapp.net',
    unreadCount: 1,
    conversationTimestamp: at,
    messages: [
      {
        message: {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id },
          message: { conversation: 'new' },
          messageTimestamp: at,
        },
      },
    ],
  });

  it('sendSeen marks the last message read and returns true', async () => {
    const adapter = await readyWithMessage();
    const ok = await adapter.sendSeen('628111@s.whatsapp.net');
    expect(ok).toBe(true);
    expect(fakeSock.readMessages).toHaveBeenCalledWith([
      { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
    ]);
  });

  it('sendSeen sets the unread count the chat is listed with back to zero, with no second write', async () => {
    // Baileys raises the count with each message received and lowers it for no receipt this session
    // sends, so the chat stayed listed as unread after a read that answered success.
    const adapter = await readyWithMessage();
    fakeSock.fire('chats.update', [counted('M2')]);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 1 })]);
    expect(await adapter.sendSeen('628111@c.us')).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 0 })]);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  describe('a chat update that counts a message that is none of its own', () => {
    // Baileys raises the count for whatever is not a plain reaction, edit, delete or poll vote, and hands the message
    // it counted along with the update.
    const counting = (content: Record<string, unknown>, unreadCount = 1, beside: Record<string, unknown> = {}) => [
      {
        id: '628111@s.whatsapp.net',
        unreadCount,
        conversationTimestamp: 1700000040,
        messages: [
          {
            message: {
              key: { remoteJid: '628111@s.whatsapp.net', fromMe: beside.fromMe === true, id: beside.id ?? 'X1' },
              message: content,
              ...(beside.stub ? { messageStubType: beside.stub } : {}),
            },
          },
        ],
      },
    ];
    const unread = async (adapter: BaileysAdapter): Promise<number | undefined> =>
      (await adapter.getChats()).find(chat => chat.id === '628111@c.us')?.unreadCount;
    // Baileys merges the decrypted parts of one stanza in the order the stanza lists them.
    const pinAfterDistribution = { fastRatchetKeySenderKeyDistributionMessage: {}, pinInChatMessage: {} };

    beforeEach(() => {
      jest
        .requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys')
        .getContentType.mockImplementation(realGetContentType);
    });

    it.each([
      ['an encrypted edit', { secretEncryptedMessage: {} }],
      ['an encrypted reaction', { encReactionMessage: {} }],
      ['a pin', { pinInChatMessage: {} }],
      ['a keep-in-chat toggle', { keepInChatMessage: {} }],
      ['an album header', { albumMessage: {} }],
      ['an event RSVP', { encEventResponseMessage: {} }],
      ['an encrypted comment', { encCommentMessage: {} }],
      // The plain sender-key distribution is skipped by Baileys' own content type; this one is not.
      ['a fast-ratchet sender-key distribution', { fastRatchetKeySenderKeyDistributionMessage: {} }],
      ['a pin that merged after a fast-ratchet sender-key distribution', pinAfterDistribution],
    ])('does not list the chat as unread for %s', async (_what, content) => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting(content));

      expect(await unread(adapter)).toBe(0);
    });

    it('lists the chat as unread for a message of its own', async () => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting({ conversation: 'new' }));

      expect(await unread(adapter)).toBe(1);
    });

    it.each([
      ['before', { fastRatchetKeySenderKeyDistributionMessage: {}, conversation: 'new' }],
      ['after', { conversation: 'new', fastRatchetKeySenderKeyDistributionMessage: {} }],
    ])(
      'lists the chat as unread for a text that merged with a fast-ratchet distribution %s it',
      async (_where, content) => {
        const adapter = await readyWithMessage();

        fakeSock.fire('chats.update', counting(content));

        expect(await unread(adapter)).toBe(1);
      },
    );

    it.each([
      ['a count', 1],
      ['a mark set by hand', -1],
    ])('leaves %s the chat already has', async (_what, held) => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', [held < 0 ? { id: '628111@s.whatsapp.net', unreadCount: held } : counted('M2')]);

      fakeSock.fire('chats.update', counting({ secretEncryptedMessage: {} }));

      expect(await unread(adapter)).toBe(held);
    });

    // The library adds the counts of one flush and emits its chat updates before its messages, so an update that counts
    // several messages is settled with the messages that follow it in the same turn.
    const PIN = { pinInChatMessage: {} };
    const flush = (...received: Array<[Record<string, unknown>, string?]>) => ({
      type: 'notify',
      messages: received.map(([content, chat = '628111@s.whatsapp.net'], i) => ({
        key: { remoteJid: chat, fromMe: false, id: `F${i}` },
        message: content,
        messageTimestamp: 1700000040 + i,
      })),
    });
    const settled = () => new Promise(resolve => setImmediate(resolve));

    // A live message makes the library hand over the backlog it holds, and tell of its count with the next flush.
    it('counts the messages that came before the update that adds them up by themselves', async () => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', unreadCount: 0 }]);
      fakeSock.fire('messages.upsert', flush([{ conversation: 'new' }], [PIN]));
      await settled();

      fakeSock.fire('chats.update', counting(PIN, 2, { id: 'F1' }));
      await settled();

      expect(await unread(adapter)).toBe(1);
    });

    it('does not list the chat as unread for several messages of no content that arrive in one flush', async () => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting(PIN, 3));
      fakeSock.fire('messages.upsert', flush([PIN], [{ encReactionMessage: {} }], [PIN]));
      await settled();

      expect(await unread(adapter)).toBe(0);
    });

    it('counts a message of its own that arrives in the flush beside them, and none of them', async () => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting(PIN, 3, { id: 'F2' }));
      fakeSock.fire('messages.upsert', flush([PIN], [{ conversation: 'new' }], [PIN]));
      await settled();

      expect(await unread(adapter)).toBe(1);
    });

    it('counts only the messages of the chat the update names', async () => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting(PIN, 2));
      fakeSock.fire('messages.upsert', flush([PIN], [{ conversation: 'elsewhere' }, '628222@s.whatsapp.net'], [PIN]));
      await settled();

      expect(await unread(adapter)).toBe(0);
    });

    it('adds nothing for a count that the messages of the flush do not add up to', async () => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting(PIN, 2));
      fakeSock.fire('messages.upsert', flush([PIN]));
      await settled();

      expect(await unread(adapter)).toBe(0);
    });

    // The library lowers the sum of a flush for a message the account read on another device, and takes the count away
    // when it reaches zero: the chat still holds no message of its own, so it takes no time and no message from the pins.
    const timeOf = async (adapter: BaileysAdapter) =>
      (await adapter.getChats()).find(chat => chat.id === '628111@c.us')?.timestamp;

    it('does not list the chat as unread when the account read one of the messages of no content', async () => {
      const adapter = await readyWithMessage();
      const before = await timeOf(adapter);

      fakeSock.fire('chats.update', counting(PIN, 2));
      fakeSock.fire('messages.upsert', flush([PIN], [PIN], [PIN]));
      await settled();

      expect(await unread(adapter)).toBe(0);
      expect(await timeOf(adapter)).toBe(before);
    });

    it('does not date the chat by a message of no content whose count the library took away', async () => {
      const adapter = await readyWithMessage();
      const before = await timeOf(adapter);
      const [update] = counting(PIN);
      delete (update as { unreadCount?: number }).unreadCount;

      fakeSock.fire('chats.update', [update]);
      fakeSock.fire('messages.upsert', flush([PIN]));
      await settled();

      expect(await unread(adapter)).toBe(0);
      expect(await timeOf(adapter)).toBe(before);
    });

    it('keeps a mark set on the phone but not the time of the messages of no content after it', async () => {
      const adapter = await readyWithMessage();
      const before = await timeOf(adapter);

      fakeSock.fire('chats.update', counting(PIN, -1));
      fakeSock.fire('messages.upsert', flush([PIN]));
      await settled();

      expect(await unread(adapter)).toBe(-1);
      expect(await timeOf(adapter)).toBe(before);
    });

    it('does not count the messages of one flush for the update of the next', async () => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', counting(PIN, 2));
      fakeSock.fire('messages.upsert', flush([PIN], [PIN]));
      await settled();
      expect(await unread(adapter)).toBe(0);

      fakeSock.fire('chats.update', counting(PIN, 2, { id: 'F2' }));
      fakeSock.fire('messages.upsert', flush([PIN], [{ conversation: 'new' }], [PIN]));
      await settled();

      expect(await unread(adapter)).toBe(1);
    });

    // Baileys adds a received message's count and keeps the last message of the flush alone: after a contact's text,
    // the account's own pin or edit leaves the text's count beside a message that was never counted.
    it.each([
      ["the account's own pin", { pinInChatMessage: {} }, { fromMe: true }],
      ["the account's own encrypted edit", { secretEncryptedMessage: {} }, { fromMe: true }],
      ['a message with a stub type', { secretEncryptedMessage: {} }, { stub: 2 }],
    ])('keeps a count of one that stands beside %s, which Baileys did not count', async (_what, content, beside) => {
      const adapter = await readyWithMessage();

      fakeSock.fire('chats.update', counting(content, 1, beside));
      fakeSock.fire('messages.upsert', flush([{ conversation: 'new' }]));

      expect(await unread(adapter)).toBe(1);
    });

    it('stays read after a read when a contact then edits a message', async () => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', [counted('M2')]);
      expect(await unread(adapter)).toBe(1);
      expect(await adapter.sendSeen('628111@c.us')).toBe(true);

      fakeSock.fire('chats.update', counting({ secretEncryptedMessage: {} }));

      expect(await unread(adapter)).toBe(0);
    });
  });

  describe('a disappearing message received while STORE_EPHEMERAL_MESSAGES is off', () => {
    // Through the adapter's own wiring: the session store takes the decision the events handler made.
    const saved = process.env.STORE_EPHEMERAL_MESSAGES;
    afterEach(() => {
      if (saved === undefined) delete process.env.STORE_EPHEMERAL_MESSAGES;
      else process.env.STORE_EPHEMERAL_MESSAGES = saved;
    });
    const vanishing = {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'V1' },
          message: { extendedTextMessage: { text: 'this should vanish', contextInfo: { expiration: 86_400 } } },
          messageTimestamp: 1700000050,
        },
      ],
    };

    it.each([
      ['no text of it while the flag is off', 'false', ''],
      ['its text while the flag is on', 'true', 'this should vanish'],
    ])('lists the chat with %s', async (_what, value, preview) => {
      process.env.STORE_EPHEMERAL_MESSAGES = value;
      const adapter = await readyWithMessage();

      fakeSock.fire('messages.upsert', vanishing);
      const listed = async () => (await adapter.getChats()).find(chat => chat.id === '628111@c.us');
      for (let i = 0; i < 200 && (await listed())?.timestamp !== 1700000050; i++) {
        await new Promise(resolve => setImmediate(resolve));
      }

      expect(await listed()).toMatchObject({ timestamp: 1700000050, lastMessage: preview });
    });
  });

  it('sendSeen undoes an unread mark set by hand, keyed to the newest message of the chat', async () => {
    const adapter = await readyWithMessage();
    fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', unreadCount: -1 }]);
    expect(await adapter.sendSeen('628111@c.us')).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        markRead: true,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );
    // WhatsApp confirmed the write, so the mark is gone from the list without waiting for a replayed patch.
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 0 })]);
  });

  it('sendSeen keeps an unread mark listed when WhatsApp refuses the write that undoes it', async () => {
    const adapter = await readyWithMessage();
    fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', unreadCount: -1 }]);
    fakeSock.chatModify.mockRejectedValueOnce(new Error('App state key not present!'));
    expect(await adapter.sendSeen('628111@c.us')).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: -1 })]);
  });

  describe('an unread mark set by hand that a message received since has replaced in the count', () => {
    const JID = '628111@s.whatsapp.net';
    // The chat is marked unread, then M2 arrives: Baileys reports its count on the same field as the mark.
    const markedThenMessaged = async (): Promise<BaileysAdapter> => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', [{ id: JID, unreadCount: -1 }]);
      fakeSock.fire('chats.update', [{ id: JID, unreadCount: 1, conversationTimestamp: 1700000030 }]);
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: JID, fromMe: false, id: 'M2' },
            message: { conversation: 'new' },
            messageTimestamp: 1700000030,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      return adapter;
    };
    const unread = async (adapter: BaileysAdapter): Promise<number | undefined> =>
      (await adapter.getChats()).find(chat => chat.id === '628111@c.us')?.unreadCount;

    it('is undone by the read that covers the message, as the mark is still on the account', async () => {
      const adapter = await markedThenMessaged();
      expect(await unread(adapter)).toBe(1);

      expect(await adapter.sendSeen('628111@c.us')).toBe(true);

      expect(fakeSock.readMessages).toHaveBeenCalledWith([{ remoteJid: JID, fromMe: false, id: 'M2' }]);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        {
          markRead: true,
          lastMessages: [{ key: { remoteJid: JID, fromMe: false, id: 'M2' }, messageTimestamp: 1700000030 }],
        },
        JID,
      );
      expect(await unread(adapter)).toBe(0);
    });

    it('lists the chat marked unread again when WhatsApp refuses the write that undoes it', async () => {
      const adapter = await markedThenMessaged();
      fakeSock.chatModify.mockRejectedValueOnce(new Error('App state key not present!'));

      expect(await adapter.sendSeen('628111@c.us')).toBe(true);

      expect(await unread(adapter)).toBe(-1);
      // The next read tries the write again.
      expect(await adapter.sendSeen('628111@c.us')).toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledTimes(2);
      expect(await unread(adapter)).toBe(0);
    });

    it('is forgotten once the phone reads the chat', async () => {
      const adapter = await markedThenMessaged();
      fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]); // the read on the phone, synced
      fakeSock.fire('chats.update', [{ id: JID, unreadCount: 1, conversationTimestamp: 1700000040 }]);
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: JID, fromMe: false, id: 'M3' },
            message: { conversation: 'later' },
            messageTimestamp: 1700000040,
          },
        ],
      });
      await new Promise(r => setImmediate(r));

      expect(await adapter.sendSeen('628111@c.us')).toBe(true);

      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(await unread(adapter)).toBe(0);
    });

    it('stays for a read that does not cover the message', async () => {
      const adapter = await markedThenMessaged();

      expect(await adapter.sendSeen('628111@c.us', ['M1'])).toBe(true); // the older message only

      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(await unread(adapter)).toBe(1);
      // The read that covers M2 still finds the mark.
      expect(await adapter.sendSeen('628111@c.us')).toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
    });

    // Baileys replays its own write as a count of zero, and a replay still held in its event buffer reaches the
    // session after the write has resolved: until then the record holds the count of what arrived meanwhile.
    it('keeps the count of messages that arrived during the write while its replay has not reached the session', async () => {
      const adapter = await markedThenMessaged();
      let confirm!: () => void;
      fakeSock.chatModify.mockImplementationOnce(() => new Promise<void>(resolve => (confirm = resolve)));
      try {
        const read = adapter.sendSeen('628111@c.us');
        for (let turn = 0; turn < 50 && !fakeSock.chatModify.mock.calls.length; turn++) {
          await new Promise(r => setImmediate(r));
        }
        expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
        // Three more arrive on the record the mark was on, and the write they did not see is confirmed.
        fakeSock.fire('chats.update', [{ id: JID, unreadCount: 3, conversationTimestamp: 1700000050 }]);
        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: ['M3', 'M4', 'M5'].map(id => ({
            key: { remoteJid: JID, fromMe: false, id },
            message: { conversation: 'more' },
            messageTimestamp: 1700000050,
          })),
        });
        await new Promise(r => setImmediate(r));
        confirm();
        expect(await read).toBe(true);

        expect(await unread(adapter)).toBe(3);
        // The mark is gone with the write: the read that covers them sends no second one.
        expect(await adapter.sendSeen('628111@c.us')).toBe(true);
        expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
        expect(await unread(adapter)).toBe(0);
      } finally {
        fakeSock.chatModify.mockReset().mockResolvedValue(undefined);
      }
    });

    // The replay of the write is a count of zero that the library's event buffer can hold until it flushes, after the read
    // has returned. The count of a message that arrived while the write was out is not what the write covers.
    describe('when the replay of the write reaches the session after the read returned', () => {
      afterEach(() => {
        fakeSock.chatModify.mockReset().mockResolvedValue(undefined);
        fakeSock.ev.isBuffering.mockReturnValue(false);
      });

      /** A read whose write is still out when three more messages arrive; the write is then confirmed. */
      const readWithMessagesArriving = async (adapter: BaileysAdapter, held: boolean): Promise<void> => {
        fakeSock.ev.isBuffering.mockReturnValue(held);
        let confirm!: () => void;
        fakeSock.chatModify.mockImplementationOnce(() => new Promise<void>(resolve => (confirm = resolve)));
        const read = adapter.sendSeen('628111@c.us');
        for (let turn = 0; turn < 50 && !fakeSock.chatModify.mock.calls.length; turn++) {
          await new Promise(r => setImmediate(r));
        }
        expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
        fakeSock.fire('chats.update', [{ id: JID, unreadCount: 3, conversationTimestamp: 1700000050 }]);
        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: ['M3', 'M4', 'M5'].map(id => ({
            key: { remoteJid: JID, fromMe: false, id },
            message: { conversation: 'more' },
            messageTimestamp: 1700000050,
          })),
        });
        await new Promise(r => setImmediate(r));
        confirm();
        expect(await read).toBe(true);
        expect(await unread(adapter)).toBe(3);
      };

      it('keeps the count of what arrived while the write was out, where the buffer held the replay', async () => {
        const adapter = await markedThenMessaged();
        await readWithMessagesArriving(adapter, true);

        fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]); // the buffer flushes

        expect(await unread(adapter)).toBe(3);
        // The read that covers them sends no second write: the first one took the mark.
        expect(await adapter.sendSeen('628111@c.us')).toBe(true);
        expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
        expect(await unread(adapter)).toBe(0);
      });

      it('takes the zero a read on the phone brings later for what it is', async () => {
        const adapter = await markedThenMessaged();
        await readWithMessagesArriving(adapter, true);
        fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]); // the replay
        expect(await unread(adapter)).toBe(3);

        fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]); // the account reads them on its phone

        expect(await unread(adapter)).toBe(0);
      });

      // A write WhatsApp confirms only after the request budget is replayed by Baileys when nothing holds it any more.
      it('clears that count when no buffer held the replay, as a zero Baileys delivers late does', async () => {
        const adapter = await markedThenMessaged();
        await readWithMessagesArriving(adapter, false);

        fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]);

        expect(await unread(adapter)).toBe(0);
      });

      // The library sums a contact's pin into the held replay and hands over one update, of the pin, with a count of one.
      // The filter for a message that is none of its own takes the count out, but that update is the replay, delivered.
      describe('when a pin was summed into the replay', () => {
        const summed = (extra: Record<string, unknown> = {}) => [
          {
            id: JID,
            unreadCount: 1,
            conversationTimestamp: 1700000060,
            messages: [
              { message: { key: { remoteJid: JID, fromMe: false, id: 'P1' }, message: { pinInChatMessage: {} } } },
            ],
            ...extra,
          },
        ];
        const getContentType = () =>
          jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys').getContentType;
        beforeEach(() => getContentType().mockImplementation(realGetContentType));
        afterEach(() => getContentType().mockImplementation(() => 'conversation'));

        it.each([
          ['carries nothing else', {}],
          ['also carries the unarchive of the account', { archived: false }],
        ])('lists a read made on the phone later as read when the update %s', async (_what, extra) => {
          const adapter = await markedThenMessaged();
          await readWithMessagesArriving(adapter, true);

          fakeSock.fire('chats.update', summed(extra));
          expect(await unread(adapter)).toBe(3);
          fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]); // the account reads them on its phone

          expect(await unread(adapter)).toBe(0);
        });

        it('leaves the wait for the replay in place when the update names no chat', async () => {
          const adapter = await markedThenMessaged();
          await readWithMessagesArriving(adapter, true);

          fakeSock.fire('chats.update', [{ ...summed()[0], id: undefined }]);
          fakeSock.fire('chats.update', [{ id: JID, unreadCount: 0 }]); // the replay

          expect(await unread(adapter)).toBe(3);
        });
      });
    });

    it('is kept by a second message', async () => {
      const adapter = await markedThenMessaged();
      fakeSock.fire('chats.update', [{ id: JID, unreadCount: 1, conversationTimestamp: 1700000040 }]);
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: JID, fromMe: false, id: 'M3' },
            message: { conversation: 'another' },
            messageTimestamp: 1700000040,
          },
        ],
      });
      await new Promise(r => setImmediate(r));

      expect(await adapter.sendSeen('628111@c.us')).toBe(true);

      expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
      expect(await unread(adapter)).toBe(0);
    });

    // A chat decoded from a history sync is a protobuf object: where the wire held no count it has no
    // `unreadCount` of its own and answers null from its prototype. It says nothing about the count or the mark.
    it.each(['chats.upsert', 'messaging-history.set'])(
      'is kept when %s delivers the chat with no count of its own',
      async event => {
        const adapter = await markedThenMessaged();
        const decoded = Object.assign(Object.create({ unreadCount: null }) as Record<string, unknown>, {
          id: JID,
          name: 'From history',
        });
        fakeSock.fire(event, event === 'chats.upsert' ? [decoded] : { chats: [decoded], contacts: [], messages: [] });
        await new Promise(r => setImmediate(r));
        expect(await unread(adapter)).toBe(1);

        expect(await adapter.sendSeen('628111@c.us')).toBe(true);

        expect(fakeSock.chatModify).toHaveBeenCalledTimes(1);
        expect(await unread(adapter)).toBe(0);
      },
    );

    // Baileys writes an own `unreadCount: undefined` where a sync cancelled a mark inside one batch.
    it('is forgotten when an update carries a count of undefined', async () => {
      const adapter = await markedThenMessaged();
      fakeSock.fire('chats.update', [{ id: JID, unreadCount: undefined }]);

      expect(await adapter.sendSeen('628111@c.us')).toBe(true);

      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(await unread(adapter)).toBe(0);
    });
  });

  it('sendSeen keeps the count for a message that no receipt named', async () => {
    const adapter = await readyWithMessage();
    fakeSock.fire('chats.update', [counted('M2')]);
    // An older message of the chat is acknowledged; M1, the newest recorded, is not.
    expect(await adapter.sendSeen('628111@c.us', ['M0'])).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 1 })]);
  });

  // How many of the messages from before the restart are unread is known, and not which.
  it('sendSeen reads a chat whose count a restart kept with the newest stored message, not with an older one', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    const { sessionStore } = adapter as unknown as { sessionStore: BaileysSessionStore };
    sessionStore.seedStoredPreviews([{ chatId: '628111@c.us', id: 'M2', fromMe: false, timestamp: 1700000020 }]);
    sessionStore.seedUnread([{ chatId: '628111@s.whatsapp.net', unreadCount: 2 }]);
    expect(await adapter.sendSeen('628111@c.us', ['M1'])).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 2 })]);
    expect(await adapter.sendSeen('628111@c.us', ['M1', 'M2'])).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 0 })]);
  });

  describe('where the account sent the newest message stored before a restart', () => {
    const PHONE = '628111@s.whatsapp.net';
    const restarted = async (): Promise<BaileysAdapter> => {
      const adapter = newAdapter();
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      const { sessionStore } = adapter as unknown as { sessionStore: BaileysSessionStore };
      sessionStore.seedStoredPreviews([{ chatId: '628111@c.us', id: 'OWN', fromMe: true, timestamp: 1700000030 }]);
      sessionStore.seedUnread([{ chatId: PHONE, unreadCount: 3 }]);
      return adapter;
    };
    const unread = async (adapter: BaileysAdapter) => (await adapter.getChats())[0].unreadCount;
    const receive = async (id: string, messageTimestamp: number) => {
      const message = { key: { remoteJid: PHONE, fromMe: false, id }, message: { conversation: id }, messageTimestamp };
      fakeSock.fire('chats.update', [{ id: PHONE, unreadCount: 1, conversationTimestamp: messageTimestamp }]);
      fakeSock.fire('messages.upsert', { type: 'notify', messages: [message] });
      await new Promise(resolve => setImmediate(resolve));
    };

    it('sendSeen tells the newest received one from the stored messages, also after a late one came', async () => {
      const adapter = await restarted();
      const stored = jest.fn().mockResolvedValue({ id: 'M3', fromMe: false, timestamp: 1700000020 });
      expect(await adapter.sendSeen('628111@c.us', ['M1'], undefined, stored)).toBe(true);
      expect(await unread(adapter)).toBe(3);
      stored.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      expect(await adapter.sendSeen('628111@c.us', ['M1'], undefined, stored)).toBe(true);
      expect(await unread(adapter)).toBe(3);
      await receive('LATE', 1700000005);
      expect(await adapter.sendSeen('628111@c.us', ['LATE'], undefined, stored)).toBe(true);
      expect(await unread(adapter)).toBe(3);
      expect(await adapter.sendSeen('628111@c.us', ['M1', 'M3'], undefined, stored)).toBe(true);
      expect(await unread(adapter)).toBe(0);
    });

    it.each(['sendSeen', 'clearChatMessages'] as const)(
      '%s leaves the message alone that came meanwhile',
      async call => {
        const adapter = await restarted();
        await receive('LATE', 1700000005);
        expect(await unread(adapter)).toBe(4);
        const isRead = call === 'sendSeen';
        const row = isRead
          ? { id: 'M3', fromMe: false, timestamp: 1700000020 }
          : { id: 'OWN', fromMe: true, timestamp: 1700000030 };
        const stored = jest.fn().mockResolvedValue(row);
        fakeSock[isRead ? 'readMessages' : 'chatModify'].mockImplementationOnce(() => receive('M4', 1700000040));
        const done = isRead
          ? adapter.sendSeen('628111@c.us', undefined, undefined, stored)
          : adapter.clearChatMessages('628111@c.us', stored);
        expect(await done).toBe(true);
        expect(await unread(adapter)).toBe(1);
      },
    );
  });

  // Messages not kept (STORE_EPHEMERAL_MESSAGES=false) or removed by retention: no receipt can name one, and the chat
  // would stay unread, whatever reads it, until its next message.
  it('sendSeen reads a chat whose count a restart kept without a message of it, though no receipt goes out', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    const { sessionStore } = adapter as unknown as { sessionStore: BaileysSessionStore };
    sessionStore.seedUnread([
      { chatId: '628111@s.whatsapp.net', unreadCount: 2 },
      { chatId: '628222@s.whatsapp.net', unreadCount: -4 },
    ]);
    const counts = async () => (await adapter.getChats()).map(chat => [chat.id, chat.unreadCount]);
    expect(await adapter.sendSeen('628111@c.us', [])).toBe(false); // asks for nothing
    expect(await counts()).toEqual([
      ['628111@c.us', 2],
      ['628222@c.us', 2],
    ]);
    expect(await adapter.sendSeen('628111@c.us')).toBe(false);
    expect(await adapter.sendSeen('628222@c.us')).toBe(false);
    // The mark beneath the other's count is still on the account, and takes a message to undo.
    expect(await counts()).toEqual([
      ['628111@c.us', 0],
      ['628222@c.us', -1],
    ]);
    expect(fakeSock.readMessages).not.toHaveBeenCalled();
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  describe('a read while the session is still processing a message Baileys has counted', () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const baileys = jest.requireMock('@whiskeysockets/baileys') as {
      getContentType: jest.Mock;
      downloadMediaMessage: jest.Mock;
    };
    const PHONE_JID = '628111@s.whatsapp.net';
    const LID_JID = '484848@lid';

    /** Content types as the library names them: the key of the message that says what it is. */
    beforeEach(() => {
      baileys.getContentType.mockImplementation((content?: Record<string, unknown>) =>
        Object.keys(content ?? {}).find(k => k === 'conversation' || k.endsWith('Message')),
      );
    });
    afterEach(() => {
      baileys.getContentType.mockReset().mockImplementation(() => 'conversation');
      baileys.downloadMediaMessage
        .mockReset()
        .mockImplementation(() => Promise.resolve(streamOf(Buffer.from('IMGDATA'))));
    });

    /** Waits for `condition` between event-loop turns and fails at the deadline instead of hanging. */
    const until = async (condition: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    const received = (id: string, timestamp: number, message: Record<string, unknown>, jid = PHONE_JID) => ({
      type: 'notify',
      messages: [{ key: { remoteJid: jid, fromMe: false, id }, message, messageTimestamp: timestamp }],
    });
    const image = { imageMessage: { mimetype: 'image/jpeg' } };
    /** The next media download stays pending until the function this returns releases it. */
    const holdDownload = (): (() => void) => {
      let release!: () => void;
      baileys.downloadMediaMessage.mockReturnValueOnce(
        new Promise(resolve => {
          release = () => resolve(streamOf(Buffer.from('JPEG')));
        }),
      );
      return release;
    };
    const downloads = (): number => baileys.downloadMediaMessage.mock.calls.length;
    const listed = async (adapter: BaileysAdapter, id = '628111@c.us') =>
      (await adapter.getChats()).find(chat => chat.id === id);
    const recorded = (adapter: BaileysAdapter, type: string) => async (): Promise<boolean> =>
      (await listed(adapter))?.lastMessageType === type;

    it('keeps the count of a message that is still downloading', async () => {
      const adapter = await readyWithMessage(); // M1, a text, is recorded as the newest message received
      const release = holdDownload();
      // Baileys flushes the chat update before the message it counts; the message is recorded once its media is in.
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: 1, conversationTimestamp: 1700000030 }]);
      fakeSock.fire('messages.upsert', received('M2', 1700000030, image));
      await until(() => downloads() === 1, 'the download of M2');

      expect(await adapter.sendSeen('628111@c.us')).toBe(true); // names M1, the newest the session has recorded
      expect(fakeSock.readMessages).toHaveBeenCalledWith([{ remoteJid: PHONE_JID, fromMe: false, id: 'M1' }]);
      release();
      await until(recorded(adapter, 'image'), 'M2 recorded');

      // M2 was recorded after its download and no receipt named it: it is unread, and the list says so.
      expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 1 }));
    });

    it('keeps the count of a message recorded before the read that did not name it', async () => {
      const adapter = await readyWithMessage();
      const release = holdDownload();
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: 1, conversationTimestamp: 1700000030 }]);
      fakeSock.fire('messages.upsert', received('M2', 1700000030, image));
      await until(() => downloads() === 1, 'the download of M2');
      release();
      await until(recorded(adapter, 'image'), 'M2 recorded');

      expect(await adapter.sendSeen('628111@c.us', ['M1'])).toBe(true);

      expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 1 }));
    });

    it('resets the count when the message still downloading is older than the one the read names', async () => {
      const adapter = await readyWithMessage();
      const release = holdDownload();
      // Baileys counts both at once; the text finishes first, the photo, sent before it, is still downloading.
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: 2, conversationTimestamp: 1700000030 }]);
      fakeSock.fire('messages.upsert', received('M0', 1700000025, image));
      fakeSock.fire('messages.upsert', received('M2', 1700000030, { conversation: 'text' }));
      await until(() => downloads() === 1, 'the download of M0');
      await until(async () => (await listed(adapter))?.lastMessage === 'text', 'M2 recorded');

      expect(await adapter.sendSeen('628111@c.us', ['M2'])).toBe(true);

      expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 0 }));
      release();
      await until(
        () => fakeStore.put.mock.calls.some(([, stored]) => (stored as { key: { id: string } }).key.id === 'M0'),
        'M0 stored',
      );
      expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 0 }));
    });

    it('keeps the count through a burst that is still downloading, and resets it for the read of its last message', async () => {
      const adapter = await readyWithMessage();
      const releases = [holdDownload(), holdDownload(), holdDownload()];
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: 3, conversationTimestamp: 1700000050 }]);
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: ['B0', 'B1', 'B2'].flatMap((id, i) => received(id, 1700000030 + i * 10, image).messages),
      });
      await until(() => downloads() === 3, 'the downloads of the burst');

      expect(await adapter.sendSeen('628111@c.us', ['M1'])).toBe(true); // three are still downloading
      expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 3 }));
      releases.forEach(release => release());
      await until(async () => (await listed(adapter))?.lastMessageType === 'image', 'the burst recorded');
      await until(
        () =>
          fakeStore.put.mock.calls.filter(([, stored]) => /^B\d$/.test((stored as { key: { id: string } }).key.id))
            .length === 3,
        'the burst stored',
      );

      expect(await adapter.sendSeen('628111@c.us', ['B0', 'B1', 'B2'])).toBe(true); // names the newest, nothing in flight
      expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 0 }));
    });

    it('keeps the count of a message recorded under the lid record while the unread mark was being undone', async () => {
      const adapter = await readyWithMessage(); // M1 is recorded under the phone and is the newest message received
      fakeSock.fire('lid-mapping.update', { lid: LID_JID, pn: PHONE_JID });
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: -1, conversationTimestamp: 1700000020 }]);
      let confirm!: () => void;
      // Baileys replays an own app-state write as a chat update of the record it was keyed to (the phone), before the
      // write resolves (appPatch, emitOwnEvents); a live replay is not conditional on the newer messages of the chat.
      fakeSock.chatModify.mockImplementationOnce(
        (_change: unknown, jid: string) =>
          new Promise<void>(resolve => {
            confirm = () => {
              fakeSock.fire('chats.update', [{ id: jid, unreadCount: 0 }]);
              resolve();
            };
          }),
      );
      try {
        const read = adapter.sendSeen('628111@c.us');
        await until(() => fakeSock.chatModify.mock.calls.length === 1, 'the write that undoes the mark');
        expect(fakeSock.readMessages).toHaveBeenCalledTimes(1);
        // M2 arrives under the contact's lid and is recorded: its count is on the lid record, which no write named.
        fakeSock.fire('chats.update', [{ id: LID_JID, unreadCount: 1, conversationTimestamp: 1700000030 }]);
        fakeSock.fire('messages.upsert', received('M2', 1700000030, { conversation: 'again' }, LID_JID));
        await until(async () => (await listed(adapter, LID_JID))?.lastMessage === 'again', 'M2 recorded');
        // The list keeps the two ids of the contact as two rows, each with the count of its own record.
        expect((await listed(adapter))?.unreadCount).toBe(-1);
        expect((await listed(adapter, LID_JID))?.unreadCount).toBe(1);
        confirm();
        expect(await read).toBe(true);

        // M2 was not named by the receipt and is unread: a read that a newer message overtook leaves the count.
        expect((await listed(adapter))?.unreadCount).toBe(0);
        expect((await listed(adapter, LID_JID))?.unreadCount).toBe(1);
      } finally {
        fakeSock.chatModify.mockReset().mockResolvedValue(undefined);
      }
    });

    it('lists the chat unread again for a message recorded while the unread mark was being undone', async () => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: -1, conversationTimestamp: 1700000020 }]);
      let confirm!: () => void;
      fakeSock.chatModify.mockImplementationOnce(
        (_change: unknown, jid: string) =>
          new Promise<void>(resolve => {
            confirm = () => {
              fakeSock.fire('chats.update', [{ id: jid, unreadCount: 0 }]); // the replay of the write
              resolve();
            };
          }),
      );
      try {
        const read = adapter.sendSeen('628111@c.us');
        await until(() => fakeSock.chatModify.mock.calls.length === 1, 'the write that undoes the mark');
        fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: 1, conversationTimestamp: 1700000030 }]);
        fakeSock.fire('messages.upsert', received('M2', 1700000030, { conversation: 'again' }));
        await until(async () => (await listed(adapter))?.lastMessage === 'again', 'M2 recorded');
        confirm();
        expect(await read).toBe(true);

        expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 1 }));
      } finally {
        fakeSock.chatModify.mockReset().mockResolvedValue(undefined);
      }
    });

    it('keeps the chat unread for a message still downloading when the write that undoes the mark returns', async () => {
      const adapter = await readyWithMessage();
      fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: -1, conversationTimestamp: 1700000020 }]);
      let confirm!: () => void;
      fakeSock.chatModify.mockImplementationOnce(
        (_change: unknown, jid: string) =>
          new Promise<void>(resolve => {
            confirm = () => {
              fakeSock.fire('chats.update', [{ id: jid, unreadCount: 0 }]); // Baileys replays its own write
              resolve();
            };
          }),
      );
      const release = holdDownload();
      try {
        const read = adapter.sendSeen('628111@c.us');
        await until(() => fakeSock.chatModify.mock.calls.length === 1, 'the write that undoes the mark');
        fakeSock.fire('chats.update', [{ id: PHONE_JID, unreadCount: 1, conversationTimestamp: 1700000030 }]);
        fakeSock.fire('messages.upsert', received('M2', 1700000030, image));
        await until(() => downloads() === 1, 'the download of M2');
        confirm(); // the replay zeroes the record the count landed on, and M2 is still downloading
        expect(await read).toBe(true);

        expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 1 }));
        release();
        await until(recorded(adapter, 'image'), 'M2 recorded');
        expect(await listed(adapter)).toEqual(expect.objectContaining({ unreadCount: 1 }));
      } finally {
        fakeSock.chatModify.mockReset().mockResolvedValue(undefined);
      }
    });
  });

  it.each([
    ['@c.us', '628111@c.us'],
    ['@s.whatsapp.net', '628111@s.whatsapp.net'],
  ])('sendSeen after an API reply to %s acknowledges the received message', async (_l, chatId) => {
    fakeSock.sendMessage.mockImplementation((jid: string) =>
      Promise.resolve({
        key: { id: 'OUT', remoteJid: jid, fromMe: true },
        message: { extendedTextMessage: { text: 'reply' } },
        messageTimestamp: 1700000100,
      }),
    );
    const adapter = await readyWithMessage();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
    await adapter.sendTextMessage(chatId, 'reply');
    expect(await adapter.sendSeen(chatId)).toBe(true);
    expect(fakeSock.readMessages).toHaveBeenCalledWith([
      { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
    ]);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ lastMessage: 'reply' })]);
  });

  it('sendSeen returns false when the only known message is an own send', async () => {
    fakeSock.sendMessage.mockResolvedValue({
      key: { id: 'OUT', remoteJid: '628111@s.whatsapp.net', fromMe: true },
      messageTimestamp: 1700000100,
    });
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    await adapter.sendTextMessage('628111@c.us', 'hello');
    expect(await adapter.sendSeen('628111@c.us')).toBe(false);
    expect(fakeSock.readMessages).not.toHaveBeenCalled();
  });

  it('sendSeen returns false when no last message is known', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(await adapter.sendSeen('628999@s.whatsapp.net')).toBe(false);
    expect(fakeSock.readMessages).not.toHaveBeenCalled();
  });

  it('markUnread marks the chat unread via chatModify with the last message', async () => {
    const adapter = await readyWithMessage();
    const ok = await adapter.markUnread('628111@s.whatsapp.net');
    expect(ok).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        markRead: false,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );
  });

  // Baileys raises the echo of the write in its event buffer, which stays on for up to 30 seconds after a connect.
  it('markUnread lists the chat marked at once, and its echo and a message in between change nothing of the mark', async () => {
    const adapter = await readyWithMessage();
    const listed = async (): Promise<number | undefined> => (await adapter.getChats())[0].unreadCount;
    fakeSock.chatModify.mockRejectedValueOnce(new Error('refused'));
    await expect(adapter.markUnread('628111@c.us')).rejects.toThrow();
    expect(await listed()).toBe(0);

    expect(await adapter.markUnread('628111@c.us')).toBe(true);
    expect(await listed()).toBe(-1);
    fakeSock.fire('chats.update', [counted('M2')]); // the echo merged with a message
    expect(await listed()).toBe(1);

    fakeSock.chatModify.mockClear();
    expect(await adapter.sendSeen('628111@c.us')).toBe(true);
    expect(await listed()).toBe(0);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      expect.objectContaining({ markRead: true }),
      '628111@s.whatsapp.net',
    );
  });

  // WhatsApp applies an unread mark with no range to a chat in the list (#1891), so a listed chat the
  // session knows no message of is still marked; an id the account has no chat with is not.
  it('markUnread marks a listed chat with no known message without a range, and declines an unknown id', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(await adapter.markUnread('628999@s.whatsapp.net')).toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();

    fakeSock.fire('chats.upsert', [{ id: '628999@s.whatsapp.net' }]);
    expect(await adapter.markUnread('628999@s.whatsapp.net')).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith({ markRead: false, lastMessages: [] }, '628999@s.whatsapp.net');
  });

  it('deleteChat revokes the chat via chatModify with the last message', async () => {
    const adapter = await readyWithMessage();
    const ok = await adapter.deleteChat('628111@s.whatsapp.net');
    expect(ok).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        delete: true,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );
  });

  it('deleteChat returns false when no last message is known', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(await adapter.deleteChat('628999@s.whatsapp.net')).toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  it('clearChatMessages resets the unread count of the chat, but not under a message that came meanwhile', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    // As the library hands a message over: the chat update that counts it, then the message.
    const receive = async (id: string, messageTimestamp: number): Promise<void> => {
      const jid = '628111@s.whatsapp.net';
      const message = { key: { remoteJid: jid, fromMe: false, id }, message: { conversation: id }, messageTimestamp };
      const chat = { id: jid, unreadCount: 1, conversationTimestamp: messageTimestamp, messages: [{ message }] };
      fakeSock.fire('chats.update', [chat]);
      fakeSock.fire('messages.upsert', { type: 'notify', messages: [message] });
      await new Promise(r => setImmediate(r)); // let async processInboundMessage complete
    };
    await receive('M1', 1700000020);
    await receive('M2', 1700000021);
    fakeSock.chatModify.mockImplementationOnce(() => receive('M3', 1700000022));
    expect(await adapter.clearChatMessages('628111@c.us')).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 1 })]);
    expect(await adapter.clearChatMessages('628111@c.us')).toBe(true);
    expect(await adapter.getChats()).toEqual([expect.objectContaining({ unreadCount: 0 })]);
  });

  it('clearChatMessages clears via chatModify with the last message', async () => {
    const adapter = await readyWithMessage();
    expect(await adapter.clearChatMessages('628111@s.whatsapp.net')).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        clear: true,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );
  });

  it.each([
    ['markUnread', (a: BaileysAdapter) => a.markUnread('628111@c.us')],
    ['clearChatMessages', (a: BaileysAdapter) => a.clearChatMessages('628111@c.us')],
    ['archiveChat', (a: BaileysAdapter) => a.archiveChat('628111@c.us', true)],
    ['deleteChat', (a: BaileysAdapter) => a.deleteChat('628111@c.us')],
  ])(
    '%s addresses a lid-keyed chat by its lid when called with the phone alias confirmed by a fresh query',
    async (_n, act) => {
      const adapter = newAdapter();
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      fakeSock.fire('chats.upsert', [{ id: '484848@lid' }]);
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '484848@lid', remoteJidAlt: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
            message: { conversation: 'hi' },
            messageTimestamp: 1700000020,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      expect((await adapter.getChats())[0]?.id).toBe('484848@lid');
      fakeSock.executeUSyncQuery.mockResolvedValueOnce({ list: [{ id: '628111@s.whatsapp.net', lid: '484848@lid' }] });
      await expect(act(adapter)).resolves.toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        expect.objectContaining({
          lastMessages: [{ key: expect.objectContaining({ id: 'M1' }) as unknown, messageTimestamp: 1700000020 }],
        }),
        '484848@lid',
      );
    },
  );

  // The writes that need no last message resolve the chat the same way. Keyed by the phone jid, the
  // patch named a chat the phone does not hold, and its local echo added a second row to GET /chats
  // under the same @c.us id, carrying the mute or pin the listed row never showed.
  describe('writes without a last message on a lid-keyed chat called with the phone alias confirmed by a fresh query', () => {
    const lidKeyedChat = async (): Promise<BaileysAdapter> => {
      const adapter = newAdapter();
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      fakeSock.fire('chats.upsert', [{ id: '484848@lid', name: 'Alice' }]);
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '484848@lid', remoteJidAlt: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
            message: { conversation: 'hi' },
            messageTimestamp: 1700000020,
          },
        ],
      });
      await new Promise(r => setImmediate(r));
      expect((await adapter.getChats()).map(c => c.id)).toEqual(['484848@lid']);
      fakeSock.executeUSyncQuery.mockResolvedValueOnce({ list: [{ id: '628111@s.whatsapp.net', lid: '484848@lid' }] });
      return adapter;
    };

    it.each([
      [
        'muteChat',
        (a: BaileysAdapter) => a.muteChat('628111@c.us', 1900000000),
        { muteEndTime: 1900000000 },
        { muted: true },
      ],
      ['pinChat', (a: BaileysAdapter) => a.pinChat('628111@c.us', true), { pinned: 1700000030 }, { pinned: true }],
    ])('%s keeps the listed row the only one', async (_n, act, echo, state) => {
      const adapter = await lidKeyedChat();
      await act(adapter);
      const [, jid] = fakeSock.chatModify.mock.calls[0] as [unknown, string];
      expect(jid).toBe('484848@lid');
      // Baileys replays its own patch as chats.update under the jid the patch was indexed by.
      fakeSock.fire('chats.update', [{ id: jid, ...echo }]);
      expect(await adapter.getChats()).toEqual([
        expect.objectContaining({ id: '484848@lid', name: 'Alice', ...state }),
      ]);
    });

    it.each([
      ['addLabelToChat', 'addChatLabel', (a: BaileysAdapter) => a.addLabelToChat('628111@c.us', 'L1')],
      ['removeLabelFromChat', 'removeChatLabel', (a: BaileysAdapter) => a.removeLabelFromChat('628111@c.us', 'L1')],
    ] as const)('%s labels the chat under its lid', async (_n, method, act) => {
      const adapter = await lidKeyedChat();
      await act(adapter);
      expect(fakeSock[method]).toHaveBeenCalledWith('484848@lid', 'L1');
    });

    it.each([
      ['muteChat', (a: BaileysAdapter) => a.muteChat('628111@c.us', 1900000000)],
      ['pinChat', (a: BaileysAdapter) => a.pinChat('628111@c.us', true)],
      ['addLabelToChat', (a: BaileysAdapter) => a.addLabelToChat('628111@c.us', 'L1')],
      ['removeLabelFromChat', (a: BaileysAdapter) => a.removeLabelFromChat('628111@c.us', 'L1')],
    ])('%s refuses a phone id WhatsApp does not pair with the lid the chat is held under', async (_n, act) => {
      const adapter = await lidKeyedChat();
      fakeSock.executeUSyncQuery.mockReset().mockResolvedValue(undefined);

      await expect(act(adapter)).rejects.toBeInstanceOf(RecipientUnreachableError);

      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(fakeSock.addChatLabel).not.toHaveBeenCalled();
      expect(fakeSock.removeChatLabel).not.toHaveBeenCalled();
    });

    it.each([
      ['starMessage', (a: BaileysAdapter) => a.starMessage('628111@c.us', 'M1', true)],
      ['deleteMessage for me', (a: BaileysAdapter) => a.deleteMessage('628111@c.us', 'M1', false)],
    ])("%s indexes the patch by the stored message's chat", async (_n, act) => {
      fakeStore.getMessage.mockResolvedValue({
        key: { remoteJid: '484848@lid', fromMe: false, id: 'M1' },
        message: { conversation: 'hi' },
        messageTimestamp: 1700000020,
      });
      const adapter = await lidKeyedChat();
      await act(adapter);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(expect.anything(), '484848@lid');
    });
  });

  it('drops a chat Baileys reports deleted from the listing', async () => {
    const adapter = await readyWithMessage();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
    expect(await adapter.getChats()).toHaveLength(1);
    fakeSock.fire('chats.delete', ['628111@s.whatsapp.net']);
    expect(await adapter.getChats()).toEqual([]);
    expect(await adapter.deleteChat('628111@c.us')).toBe(false);
  });

  it('clearChatMessages returns false for a chat with no known history', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(await adapter.clearChatMessages('628999@s.whatsapp.net')).toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
  });

  it('setGroupPicture targets the GROUP jid, not the own account', async () => {
    const adapter = await readyWithMessage();
    await adapter.setGroupPicture('120363@g.us', { mimetype: 'image/png', data: PNG_BYTES.toString('base64') });
    expect(fakeSock.updateProfilePicture).toHaveBeenCalledWith('120363@g.us', PNG_BYTES);
  });

  it('setGroupPicture refuses an SVG with a 400 and uploads nothing', async () => {
    const adapter = await readyWithMessage();
    await expect(
      adapter.setGroupPicture('120363@g.us', { mimetype: 'image/svg+xml', data: SVG_BYTES.toString('base64') }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fakeSock.updateProfilePicture).not.toHaveBeenCalled();
  });

  it('deleteGroupPicture removes by the GROUP jid', async () => {
    const adapter = await readyWithMessage();
    await adapter.deleteGroupPicture('120363@g.us');
    expect(fakeSock.removeProfilePicture).toHaveBeenCalledWith('120363@g.us');
  });

  it('upsertContact addresses the entry by JID and composes fullName', async () => {
    const adapter = await readyWithMessage();
    await adapter.upsertContact('628111@s.whatsapp.net', 'Ada', 'Lovelace');
    // Baileys wants the JID here, unlike whatsapp-web.js which wants a bare phone number.
    expect(fakeSock.addOrEditContact).toHaveBeenCalledWith('628111@s.whatsapp.net', {
      firstName: 'Ada',
      fullName: 'Ada Lovelace',
      saveOnPrimaryAddressbook: false,
    });
  });

  it('upsertContact leaves no trailing space in fullName for a single-name contact', async () => {
    const adapter = await readyWithMessage();
    await adapter.upsertContact('628111@s.whatsapp.net', 'Ada');
    expect(fakeSock.addOrEditContact).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      expect.objectContaining({ fullName: 'Ada' }),
    );
  });

  it('deleteContact removes by JID', async () => {
    const adapter = await readyWithMessage();
    await adapter.deleteContact('628111@s.whatsapp.net');
    expect(fakeSock.removeContact).toHaveBeenCalledWith('628111@s.whatsapp.net');
  });

  it.each([true, false])('archiveChat(%s) modifies the chat with the last message', async archive => {
    const adapter = await readyWithMessage();
    const ok = await adapter.archiveChat('628111@s.whatsapp.net', archive);
    expect(ok).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        archive,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );
  });

  // The echo of such a write is dated by this machine and the link by the phone, so the session is told what is written.
  it.each([
    ['archiveChat', (a: BaileysAdapter) => a.archiveChat('628111@s.whatsapp.net', true), 'archived'],
    ['muteChat', (a: BaileysAdapter) => a.muteChat('628111@s.whatsapp.net', null), 'muteEndTime'],
    ['pinChat', (a: BaileysAdapter) => a.pinChat('628111@s.whatsapp.net', true), 'pinned'],
    ['deleteChat', (a: BaileysAdapter) => a.deleteChat('628111@s.whatsapp.net'), 'deletion'],
  ])('%s notes the chat in the session store before it writes', async (_name, write, field) => {
    const note = jest.spyOn(BaileysSessionStore.prototype, 'noteOwnChatWrite');
    try {
      const adapter = await readyWithMessage();
      await write(adapter);
      expect(note).toHaveBeenCalledWith('628111@s.whatsapp.net', field);
    } finally {
      note.mockRestore();
    }
  });

  // WhatsApp applies an archive with no range (#1891), so a listed chat with no known message is
  // archived too. An unknown id is not: Baileys replays its own patch locally, which would list it.
  it('archiveChat archives a listed chat with no known message without a range, and declines an unknown id', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(await adapter.archiveChat('628999@s.whatsapp.net', true)).toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();

    fakeSock.fire('chats.upsert', [{ id: '628999@s.whatsapp.net' }]);
    expect(await adapter.archiveChat('628999@s.whatsapp.net', true)).toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith({ archive: true, lastMessages: [] }, '628999@s.whatsapp.net');
  });

  /**
   * The neutral @c.us id the gateway API and getContacts speak must be folded to the engine
   * @s.whatsapp.net form before it becomes the app-state index key. chatModify/addOrEditContact
   * (unlike the send path) do NOT call jidNormalizedUser, so a raw @c.us would key the mutation
   * under an index WhatsApp never reads — the write silently targets nothing while the endpoint
   * reports success. These pass the neutral id (the shape a list-then-mutate round-trip yields).
   */
  describe('folds the neutral @c.us id to the engine form for chatModify/contact app-state ops', () => {
    it('upsertContact folds @c.us -> @s.whatsapp.net', async () => {
      const adapter = await readyWithMessage();
      await adapter.upsertContact('628111@c.us', 'Ada');
      expect(fakeSock.addOrEditContact).toHaveBeenCalledWith('628111@s.whatsapp.net', expect.any(Object));
    });

    it('deleteContact folds @c.us -> @s.whatsapp.net', async () => {
      const adapter = await readyWithMessage();
      await adapter.deleteContact('628111@c.us');
      expect(fakeSock.removeContact).toHaveBeenCalledWith('628111@s.whatsapp.net');
    });

    it('clearChatMessages folds the chatModify index jid for a 1:1 chat', async () => {
      const adapter = await readyWithMessage();
      expect(await adapter.clearChatMessages('628111@c.us')).toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        expect.objectContaining({ clear: true }),
        '628111@s.whatsapp.net',
      );
    });

    it('archiveChat folds the chatModify index jid for a 1:1 chat', async () => {
      const adapter = await readyWithMessage();
      expect(await adapter.archiveChat('628111@c.us', true)).toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        expect.objectContaining({ archive: true }),
        '628111@s.whatsapp.net',
      );
    });

    it('starMessage folds the chatModify index jid for a 1:1 chat', async () => {
      fakeStore.getMessage.mockResolvedValue({
        key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
        message: { conversation: 'hi' },
        messageTimestamp: 1700000020,
      });
      const adapter = await readyWithMessage();
      await adapter.starMessage('628111@c.us', 'TARGET', true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        { star: { messages: [{ id: 'M1', fromMe: false }], star: true } },
        '628111@s.whatsapp.net',
      );
    });

    it('leaves a group @g.us id unchanged (identical in both dialects)', async () => {
      const adapter = await readyWithMessage();
      // A group last-message lives under the g.us key; seed one so archive proceeds.
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id: 'G1' },
            message: { conversation: 'hi' },
            messageTimestamp: 1700000021,
          },
        ],
      });
      await new Promise(resolve => setImmediate(resolve));
      await adapter.archiveChat('120363@g.us', true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(expect.objectContaining({ archive: true }), '120363@g.us');
    });
  });
});

// #1891: the phone applies a chat write only when the patch index and the range key name the chat the
// way it holds it, and a chat with no traffic since the session started is keyed to the gateway's
// stored copy of its newest message. Each case below was checked against a phone.
describe('BaileysAdapter chat writes keyed to a message (#1891)', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  // A lid counts as the chat's only once the engine reported its mapping, which the persisted table
  // answers through findPhoneForLid; a `lid-mapping.update` alone fills the cache and no more.
  const reported = (pairs: Record<string, string> = {}) => ({
    getCached: jest.fn((): string | null | undefined => undefined),
    resolveLid: jest.fn(() => null),
    lidsForPhone: jest.fn((): string[] => []),
    remember: jest.fn(() => Promise.resolve(true)),
    rememberIfUnknown: jest.fn(() => Promise.resolve(true)),
    findPhoneForLid: jest.fn((lid: string): Promise<string | null> => Promise.resolve(pairs[lid] ?? null)),
  });
  const ready = async (lidMappingStore?: ReturnType<typeof reported>): Promise<BaileysAdapter> => {
    const adapter = lidMappingStore
      ? new BaileysAdapter({
          sessionId: 'sess-1',
          dbSessionId: 'db-uuid-1',
          authDir: './data/baileys',
          messageStore: fakeStore,
          lidMappingStore,
        })
      : newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };
  const upsert = async (key: Record<string, unknown>, messageTimestamp = 1700000020): Promise<void> => {
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [{ key, message: { conversation: 'hi' }, messageTimestamp }],
    });
    await new Promise(r => setImmediate(r));
  };
  const lookup = (row: StoredChatMessage | null) => jest.fn(() => Promise.resolve(row));

  it.each([
    ['clearChatMessages', (a: BaileysAdapter) => a.clearChatMessages('628111@c.us')],
    ['deleteChat', (a: BaileysAdapter) => a.deleteChat('628111@c.us')],
    ['markUnread', (a: BaileysAdapter) => a.markUnread('628111@c.us')],
    ['archiveChat', (a: BaileysAdapter) => a.archiveChat('628111@c.us', true)],
  ])('%s indexes a phone-keyed chat by the lid its message is keyed by', async (_n, act) => {
    const adapter = await ready(reported({ '484848@lid': '628111' }));
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
    await upsert({ remoteJid: '484848@lid', remoteJidAlt: '628111@s.whatsapp.net', fromMe: false, id: 'M1' });

    await expect(act(adapter)).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      expect.objectContaining({
        lastMessages: [{ key: { remoteJid: '484848@lid', fromMe: false, id: 'M1' }, messageTimestamp: 1700000020 }],
      }),
      '484848@lid',
    );
  });

  it('keys an own group message without its participant, and a received one with its sender', async () => {
    const adapter = await ready();
    await upsert({ remoteJid: '120363@g.us', fromMe: true, id: 'OWN', participant: '777@lid' });
    await adapter.clearChatMessages('120363@g.us');
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        clear: true,
        lastMessages: [{ key: { remoteJid: '120363@g.us', fromMe: true, id: 'OWN' }, messageTimestamp: 1700000020 }],
      },
      '120363@g.us',
    );

    await upsert({ remoteJid: '120363@g.us', fromMe: false, id: 'IN', participant: '555@lid' }, 1700000030);
    await adapter.clearChatMessages('120363@g.us');
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        clear: true,
        lastMessages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id: 'IN', participant: '555@lid' },
            messageTimestamp: 1700000030,
          },
        ],
      },
      '120363@g.us',
    );
  });

  it('falls back to the stored message when the one in memory is a received group message without its sender', async () => {
    const adapter = await ready();
    await upsert({ remoteJid: '120363@g.us', fromMe: false, id: 'ANON' });
    await expect(
      adapter.clearChatMessages('120363@g.us', lookup({ id: 'S1', fromMe: true, timestamp: 1690000000 })),
    ).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        clear: true,
        lastMessages: [{ key: { remoteJid: '120363@g.us', fromMe: true, id: 'S1' }, messageTimestamp: 1690000000 }],
      },
      '120363@g.us',
    );
  });

  it('keys a chat with no message in memory to the stored one, and asks the store only then', async () => {
    const adapter = await ready();
    const stored = lookup({ id: 'S1', fromMe: false, timestamp: 1690000000 });
    await expect(adapter.clearChatMessages('628111@c.us', stored)).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        clear: true,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'S1' }, messageTimestamp: 1690000000 },
        ],
      },
      '628111@s.whatsapp.net',
    );

    await upsert({ remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' });
    stored.mockClear();
    await adapter.deleteChat('628111@c.us', stored);
    expect(stored).not.toHaveBeenCalled();
  });

  it('keys a stored message by the lid of a lid-migrated chat, and a stored group message by its sender', async () => {
    const adapter = await ready(reported({ '484848@lid': '628111' }));
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    await adapter.deleteChat('628111@c.us', lookup({ id: 'S1', fromMe: true, timestamp: 1690000000 }));
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        delete: true,
        lastMessages: [{ key: { remoteJid: '484848@lid', fromMe: true, id: 'S1' }, messageTimestamp: 1690000000 }],
      },
      '484848@lid',
    );

    await adapter.markUnread(
      '120363@g.us',
      lookup({ id: 'G1', fromMe: false, author: '628222@c.us', timestamp: 1690000001 }),
    );
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        markRead: false,
        lastMessages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id: 'G1', participant: '628222@s.whatsapp.net' },
            messageTimestamp: 1690000001,
          },
        ],
      },
      '120363@g.us',
    );
  });

  it.each([
    ['nothing stored', () => lookup(null)],
    ['a lookup that fails', () => jest.fn(() => Promise.reject(new Error('db down')))],
  ])(
    'with %s, clear and delete decline, and archive goes out without a range only for a listed chat',
    async (_n, make) => {
      const adapter = await ready();
      await expect(adapter.clearChatMessages('628111@c.us', make())).resolves.toBe(false);
      await expect(adapter.deleteChat('628111@c.us', make())).resolves.toBe(false);
      await expect(adapter.archiveChat('628111@c.us', false, make())).resolves.toBe(false);
      await expect(adapter.markUnread('628111@c.us', make())).resolves.toBe(false);
      expect(fakeSock.chatModify).not.toHaveBeenCalled();

      fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
      await expect(adapter.clearChatMessages('628111@c.us', make())).resolves.toBe(false);
      await expect(adapter.archiveChat('628111@c.us', false, make())).resolves.toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith({ archive: false, lastMessages: [] }, '628111@s.whatsapp.net');
    },
  );

  it('archives a chat known only by a stored message without a range, and the store makes the chat known', async () => {
    const adapter = await ready();
    // A stored received group message without its sender gives no usable key, but the chat exists.
    const stored = lookup({ id: 'G1', fromMe: false, timestamp: 1690000000 });
    await expect(adapter.archiveChat('120363@g.us', true, stored)).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith({ archive: true, lastMessages: [] }, '120363@g.us');
  });

  it('keys a stored message by the lid the stored row brings when the session cache holds no mapping', async () => {
    const adapter = await ready(reported({ '484848@lid': '628111' }));
    await adapter.clearChatMessages(
      '628111@c.us',
      lookup({ id: 'S1', fromMe: false, timestamp: 1690000000, lid: '484848@lid' }),
    );
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        clear: true,
        lastMessages: [{ key: { remoteJid: '484848@lid', fromMe: false, id: 'S1' }, messageTimestamp: 1690000000 }],
      },
      '484848@lid',
    );

    await adapter.clearChatMessages(
      '120363@g.us',
      lookup({ id: 'G1', fromMe: false, author: '628222@c.us', authorLid: '555@lid', timestamp: 1690000001 }),
    );
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        clear: true,
        lastMessages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id: 'G1', participant: '555@lid' },
            messageTimestamp: 1690000001,
          },
        ],
      },
      '120363@g.us',
    );
  });

  it('keys a message held in memory under the jid it arrived with, even when a lid is known for the chat', async () => {
    const adapter = await ready();
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
    await upsert({ remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PN1' });
    await adapter.clearChatMessages('628111@c.us');
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        clear: true,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PN1' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );

    await upsert({ remoteJid: '120363@g.us', fromMe: false, id: 'GPN', participant: '628222@s.whatsapp.net' });
    await adapter.clearChatMessages('120363@g.us');
    expect(fakeSock.chatModify).toHaveBeenLastCalledWith(
      {
        clear: true,
        lastMessages: [
          {
            key: { remoteJid: '120363@g.us', fromMe: false, id: 'GPN', participant: '628222@s.whatsapp.net' },
            messageTimestamp: 1700000020,
          },
        ],
      },
      '120363@g.us',
    );
  });

  it('marks an archived chat unread only with a known message, since the phone ignores it without one', async () => {
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net', archived: true }]);
    await expect(adapter.markUnread('628111@c.us', lookup(null))).resolves.toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();

    await expect(
      adapter.markUnread('628111@c.us', lookup({ id: 'S1', fromMe: true, timestamp: 1690000000 })),
    ).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        markRead: false,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'S1' }, messageTimestamp: 1690000000 },
        ],
      },
      '628111@s.whatsapp.net',
    );
  });

  it('acknowledges the newest stored received message when memory holds none, never an own one', async () => {
    const adapter = await ready();
    await expect(
      adapter.sendSeen('628111@c.us', undefined, undefined, lookup({ id: 'S1', fromMe: false, timestamp: 1690000000 })),
    ).resolves.toBe(true);
    expect(fakeSock.readMessages).toHaveBeenCalledWith([
      { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'S1' },
    ]);

    fakeSock.readMessages.mockClear();
    await expect(
      adapter.sendSeen('628111@c.us', undefined, undefined, lookup({ id: 'S2', fromMe: true, timestamp: 1690000001 })),
    ).resolves.toBe(false);
    expect(fakeSock.readMessages).not.toHaveBeenCalled();
  });

  // As a message that could be decrypted only on its second delivery, which came after a restart.
  it('acknowledges the newest stored message rather than an older one that came since, unless it cannot be read', async () => {
    const adapter = await ready();
    const { sessionStore } = adapter as unknown as { sessionStore: BaileysSessionStore };
    sessionStore.seedStoredPreviews([{ chatId: '628111@c.us', id: 'S1', fromMe: false, timestamp: 1700000100 }]);
    await upsert({ remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' });
    const read = async (stored: ReturnType<typeof lookup>) => {
      fakeSock.readMessages.mockClear();
      await expect(adapter.sendSeen('628111@c.us', undefined, undefined, stored)).resolves.toBe(true);
      return (fakeSock.readMessages.mock.calls as Array<[Array<{ id: string }>]>)[0][0].map(({ id }) => id);
    };
    expect(await read(lookup({ id: 'S1', fromMe: false, timestamp: 1700000100 }))).toEqual(['S1']);
    expect(await read(lookup(null))).toEqual(['M1']);
  });

  it('uses neither the message in memory nor the stored one when its key does not belong to the chat', async () => {
    const adapter = await ready(reported());
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
    await upsert({ remoteJid: '484848@lid', fromMe: false, id: 'M1' });
    const stored = lookup({ id: 'S1', fromMe: false, timestamp: 1690000000, lid: '484848@lid' });

    await expect(adapter.clearChatMessages('628111@c.us', stored)).resolves.toBe(false);
    await expect(adapter.deleteChat('628111@c.us', stored)).resolves.toBe(false);
    expect(stored).toHaveBeenCalled();
    await expect(adapter.sendSeen('628111@c.us', undefined, undefined, stored)).resolves.toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();
    expect(fakeSock.readMessages).not.toHaveBeenCalled();
  });

  it('keys a write to the stored message when the one in memory does not belong to the chat', async () => {
    const adapter = await ready(reported({ '777@lid': '628111' }));
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('chats.upsert', [{ id: '628111@s.whatsapp.net' }]);
    await upsert({ remoteJid: '484848@lid', fromMe: false, id: 'M1' });

    await expect(
      adapter.clearChatMessages(
        '628111@c.us',
        lookup({ id: 'S1', fromMe: false, timestamp: 1690000000, lid: '777@lid' }),
      ),
    ).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        clear: true,
        lastMessages: [{ key: { remoteJid: '777@lid', fromMe: false, id: 'S1' }, messageTimestamp: 1690000000 }],
      },
      '777@lid',
    );
  });

  // The stored lookup normalizes the id and finds the chat's rows, but the patch would be indexed by the
  // id as written, which names no chat on the phone.
  it.each(['628111', ' 628111@c.us', '628111:5@s.whatsapp.net', '484848@hosted.lid'])(
    'keys no write to a stored message or to none for %j, which is not how the engine keys a chat',
    async chatId => {
      const adapter = await ready();
      fakeSock.fire('chats.upsert', [{ id: '120363@g.us' }, { id: '628111@s.whatsapp.net' }]);
      const stored = lookup({ id: 'S1', fromMe: true, author: '628222@c.us', timestamp: 1690000000 });

      await expect(adapter.clearChatMessages(chatId, stored)).resolves.toBe(false);
      await expect(adapter.deleteChat(chatId, stored)).resolves.toBe(false);
      await expect(adapter.archiveChat(chatId, true, stored)).resolves.toBe(false);
      await expect(adapter.markUnread(chatId, stored)).resolves.toBe(false);
      // A read receipt refuses an id WhatsApp Web builds nothing from, here the one with no server.
      const seen = adapter.sendSeen(chatId, undefined, undefined, lookup({ id: 'S2', fromMe: false, timestamp: 1 }));
      await (chatId.includes('@')
        ? expect(seen).resolves.toBe(false)
        : expect(seen).rejects.toBeInstanceOf(BadRequestException));
      expect(stored).not.toHaveBeenCalled();
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(fakeSock.readMessages).not.toHaveBeenCalled();
    },
  );

  // The chat's jid folds the case, so the write is indexed by the chat as WhatsApp writes it.
  it.each([
    ['120363@G.US', '120363@g.us'],
    ['628111@C.US', '628111@s.whatsapp.net'],
  ])('keys a write to the stored message for %j, written in upper case, as %j', async (chatId, jid) => {
    const adapter = await ready();
    fakeSock.fire('chats.upsert', [{ id: '120363@g.us' }, { id: '628111@s.whatsapp.net' }]);
    const stored = lookup({ id: 'S1', fromMe: true, timestamp: 1690000000 });

    await expect(adapter.clearChatMessages(chatId, stored)).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        clear: true,
        lastMessages: [{ key: { remoteJid: jid, fromMe: true, id: 'S1' }, messageTimestamp: 1690000000 }],
      },
      jid,
    );
  });

  it('still keys a write to the message in memory for a phone id spelled in upper case', async () => {
    const adapter = await ready();
    await upsert({ remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'OWN' });
    const stored = lookup(null);

    await expect(adapter.clearChatMessages('628111@C.US', stored)).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      {
        clear: true,
        lastMessages: [
          { key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'OWN' }, messageTimestamp: 1700000020 },
        ],
      },
      '628111@s.whatsapp.net',
    );
    expect(stored).not.toHaveBeenCalled();
  });

  it.each([
    ['archiveChat', (a: BaileysAdapter) => a.archiveChat('628111@c.us', true, lookup(null)), { archive: true }],
    ['markUnread', (a: BaileysAdapter) => a.markUnread('628111@c.us', lookup(null)), { markRead: false }],
  ])('%s without a range answers false when the chat jid does not belong to the chat', async (_n, act, change) => {
    const declined = await ready(reported());
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('chats.upsert', [{ id: '484848@lid' }]);
    await expect(act(declined)).resolves.toBe(false);
    expect(fakeSock.chatModify).not.toHaveBeenCalled();

    const confirmed = await ready(reported({ '484848@lid': '628111' }));
    fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
    fakeSock.fire('chats.upsert', [{ id: '484848@lid' }]);
    await expect(act(confirmed)).resolves.toBe(true);
    expect(fakeSock.chatModify).toHaveBeenCalledWith({ ...change, lastMessages: [] }, '484848@lid');
  });

  // A new engine holds no chat record, so a chat it has not heard from since is known by its persisted state
  // alone, filed under the lid or the phone it was learned under, whichever form the caller writes it with.
  describe('for a chat listed under its other spelling', () => {
    const stateRow = (key: string, archived: boolean) => ({
      get: jest.fn((_s: string, chatId: string) =>
        chatId === key ? { muteEndTime: null, archived, pinned: false } : undefined,
      ),
      chatIds: jest.fn(() => [key]),
      remember: jest.fn().mockResolvedValue(undefined),
      fold: jest.fn().mockResolvedValue(undefined),
      reload: jest.fn().mockResolvedValue(undefined),
      clearSession: jest.fn().mockResolvedValue(undefined),
      forget: jest.fn().mockResolvedValue(undefined),
      refreshSession: jest.fn().mockResolvedValue(undefined),
    });
    const linked = async (
      chatStateStore: ReturnType<typeof stateRow>,
      lidMappingStore: ReturnType<typeof reported>,
    ): Promise<BaileysAdapter> => {
      const adapter = new BaileysAdapter({
        sessionId: 'sess-1',
        dbSessionId: 'db-uuid-1',
        authDir: './data/baileys',
        messageStore: fakeStore,
        lidMappingStore,
        chatStateStore,
      });
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      fakeSock.fire('lid-mapping.update', { lid: '484848@lid', pn: '628111@s.whatsapp.net' });
      return adapter;
    };

    it('archives it without a range when the caller names its lid', async () => {
      const adapter = await linked(stateRow('628111@s.whatsapp.net', false), reported());
      await expect(adapter.archiveChat('484848@lid', true, lookup(null))).resolves.toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith({ archive: true, lastMessages: [] }, '484848@lid');
    });

    it('does not mark it unread without a range when it is archived under its lid and the caller names its phone', async () => {
      const adapter = await linked(stateRow('484848@lid', true), reported());
      // Filed under a lid the engine never reported for the phone, the stored message keys no range.
      const stored = lookup({ id: 'S1', fromMe: false, timestamp: 1690000000, lid: '484848@lid' });
      await expect(adapter.markUnread('628111@c.us', stored)).resolves.toBe(false);
      expect(stored).toHaveBeenCalled();
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    });
  });

  // WhatsApp keeps nothing of a deleted chat while the gateway keeps its stored messages, and Baileys applies an own
  // patch locally: a write keyed to a message from before the deletion came back as an update of the chat, which
  // listed the deleted chat again, for good once the update had created a state row.
  describe('for a chat deleted on WhatsApp', () => {
    const PHONE = '628111@s.whatsapp.net';
    const LID = '484848@lid';
    let db: DataSource;
    const newStore = () => new ChatStateStoreService(db.getRepository(ChatState));
    const now = () => Math.floor(Date.now() / 1000);
    // The store writes behind the events that feed it.
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    };

    beforeEach(async () => {
      db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [ChatState], synchronize: true });
      await db.initialize();
      // Baileys applies its own app-state patch as a chat update (emitOwnEvents).
      fakeSock.chatModify.mockImplementation((change: Record<string, unknown>, jid: string) => {
        if ('archive' in change) fakeSock.fire('chats.update', [{ id: jid, archived: change.archive }]);
        if ('markRead' in change) fakeSock.fire('chats.update', [{ id: jid, unreadCount: -1 }]);
        if ('delete' in change) fakeSock.fire('chats.delete', [jid]);
        return Promise.resolve();
      });
    });
    afterEach(async () => {
      fakeSock.chatModify.mockReset().mockResolvedValue(undefined);
      await db.destroy();
    });

    const started = async (
      chatStateStore: ChatStateStoreService,
      lidMappingStore?: ReturnType<typeof reported>,
    ): Promise<BaileysAdapter> => {
      await chatStateStore.reload();
      const adapter = new BaileysAdapter({
        sessionId: 'sess-1',
        dbSessionId: 'db-uuid-1',
        authDir: './data/baileys',
        messageStore: fakeStore,
        chatStateStore,
        ...(lidMappingStore ? { lidMappingStore } : {}),
      });
      await adapter.initialize({});
      fakeSock.fire('connection.update', { connection: 'open' });
      return adapter;
    };
    const deletedOnPhone = async (id = PHONE, lidMappingStore?: ReturnType<typeof reported>) => {
      const adapter = await started(newStore(), lidMappingStore);
      fakeSock.fire('chats.upsert', [{ id, pinned: 3 }]);
      fakeSock.fire('chats.delete', [id]);
      await settle();
      return adapter;
    };
    const before = () => lookup({ id: 'S1', fromMe: false, timestamp: 1690000000 });

    it('keys no write to a stored message from before the deletion, and the chat stays unlisted', async () => {
      const adapter = await deletedOnPhone();
      await expect(adapter.archiveChat('628111@c.us', true, before())).resolves.toBe(false);
      await expect(adapter.markUnread('628111@c.us', before())).resolves.toBe(false);
      await expect(adapter.clearChatMessages('628111@c.us', before())).resolves.toBe(false);
      await expect(adapter.deleteChat('628111@c.us', before())).resolves.toBe(false);
      await expect(adapter.sendSeen('628111@c.us', undefined, undefined, before())).resolves.toBe(false);
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(fakeSock.readMessages).not.toHaveBeenCalled();
      await settle();
      expect(await adapter.getChats()).toEqual([]);
    });

    it('still keys no write to it after a restart, and a state update the phone sends lists nothing', async () => {
      await deletedOnPhone();
      const adapter = await started(newStore());
      await expect(adapter.archiveChat('628111@c.us', true, before())).resolves.toBe(false);
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      // An archive made before the deletion can be synced after it: the delete's collection resyncs first.
      fakeSock.fire('chats.update', [{ id: PHONE, archived: true }]);
      await settle();
      expect(await adapter.getChats()).toEqual([]);
      expect(await (await started(newStore())).getChats()).toEqual([]);
    });

    it('does not take a message from before the deletion delivered after it as the chat coming back', async () => {
      const adapter = await deletedOnPhone();
      // A reconnect can deliver a message the phone had before the chat was deleted after the deletion.
      await upsert({ remoteJid: PHONE, fromMe: false, id: 'OLD' }, 1700000020);
      fakeSock.fire('chats.update', [{ id: PHONE, conversationTimestamp: 1700000020, unreadCount: 1 }]);
      await settle();
      expect(await adapter.getChats()).toEqual([]);
      await expect(adapter.archiveChat('628111@c.us', true, lookup(null))).resolves.toBe(false);
      await expect(adapter.sendSeen('628111@c.us', undefined, undefined, lookup(null))).resolves.toBe(false);
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(fakeSock.readMessages).not.toHaveBeenCalled();
    });

    it('lists and writes to the chat a later message re-creates, without the state of the deleted one', async () => {
      const adapter = await deletedOnPhone();
      // Synced after the deletion, from before it, and still to be dropped once the chat is new again.
      fakeSock.fire('chats.update', [{ id: PHONE, muteEndTime: -1 }]);
      const at = now() + 60;
      await upsert({ remoteJid: PHONE, fromMe: false, id: 'NEW' }, at);
      await settle();
      expect(await adapter.getChats()).toEqual([
        expect.objectContaining({ id: '628111@c.us', muted: false, pinned: false, archived: false }),
      ]);
      await expect(adapter.archiveChat('628111@c.us', true, before())).resolves.toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        {
          archive: true,
          lastMessages: [{ key: { remoteJid: PHONE, fromMe: false, id: 'NEW' }, messageTimestamp: at }],
        },
        PHONE,
      );
      await settle();
      // The archive outlives a restart, as for any chat.
      expect(await (await started(newStore())).getChats()).toEqual([
        expect.objectContaining({ id: '628111@c.us', archived: true }),
      ]);
    });

    it('keys a write to a stored message from after the deletion', async () => {
      const adapter = await deletedOnPhone();
      const at = now() + 60;
      await expect(
        adapter.clearChatMessages('628111@c.us', lookup({ id: 'S2', fromMe: true, timestamp: at })),
      ).resolves.toBe(true);
      expect(fakeSock.chatModify).toHaveBeenCalledWith(
        { clear: true, lastMessages: [{ key: { remoteJid: PHONE, fromMe: true, id: 'S2' }, messageTimestamp: at }] },
        PHONE,
      );
    });

    it.each([
      ['its lid', LID],
      ['its phone', PHONE],
    ])('keys no write for a lid-keyed chat deleted under %s to a stored message from before', async (_n, id) => {
      const mappings = reported({ [LID]: '628111' });
      const adapter = await started(newStore(), mappings);
      fakeSock.fire('lid-mapping.update', { lid: LID, pn: PHONE });
      fakeSock.fire('chats.upsert', [{ id: LID }]);
      fakeSock.fire('chats.delete', [id]);
      await settle();
      const stored = lookup({ id: 'S1', fromMe: false, timestamp: 1690000000, lid: LID });
      for (const chatId of ['628111@c.us', LID]) {
        await expect(adapter.archiveChat(chatId, true, stored)).resolves.toBe(false);
        await expect(adapter.sendSeen(chatId, undefined, undefined, stored)).resolves.toBe(false);
      }
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(await adapter.getChats()).toEqual([]);
    });

    it('keys no write for a group deleted after leaving it to a stored message from before', async () => {
      const adapter = await deletedOnPhone('120363@g.us');
      const stored = lookup({ id: 'G1', fromMe: false, author: '628222@c.us', timestamp: 1690000000 });
      await expect(adapter.markUnread('120363@g.us', stored)).resolves.toBe(false);
      // A received message without its sender keys nothing but used to show the chat exists.
      const anonymous = lookup({ id: 'G2', fromMe: false, timestamp: 1690000000 });
      await expect(adapter.archiveChat('120363@g.us', true, anonymous)).resolves.toBe(false);
      expect(fakeSock.chatModify).not.toHaveBeenCalled();
      expect(await adapter.getChats()).toEqual([]);
    });

    // Baileys counts these as received messages, so the chat update carries the message's time, which a chat WhatsApp
    // deleted reads as a message that brings it back.
    describe('when a message that is none of its own arrives', () => {
      const raised = (content: Record<string, unknown>, fromMe = false) => [
        {
          id: PHONE,
          ...(fromMe ? {} : { unreadCount: 1 }),
          conversationTimestamp: now() + 60,
          messages: [{ message: { key: { remoteJid: PHONE, fromMe, id: 'X1' }, message: content } }],
        },
      ];
      const persistedDeletion = async (): Promise<number | null | undefined> => {
        const store = newStore();
        await store.reload();
        return store.get('sess-1', PHONE)?.deletedAt;
      };
      const getContentType = () =>
        jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys').getContentType;
      beforeEach(() => getContentType().mockImplementation(realGetContentType));
      afterEach(() => getContentType().mockImplementation(() => 'conversation'));

      const KINDS: Array<[string, Record<string, unknown>]> = [
        ['an encrypted edit', { secretEncryptedMessage: {} }],
        ['an encrypted reaction', { encReactionMessage: {} }],
        ['a pin', { pinInChatMessage: {} }],
        ['a keep-in-chat toggle', { keepInChatMessage: {} }],
        ['an album header', { albumMessage: {} }],
        ['an event RSVP', { encEventResponseMessage: {} }],
        ['an encrypted comment', { encCommentMessage: {} }],
      ];

      it.each(KINDS)(
        'keeps the chat out of the list, with its deletion mark, when %s arrives from a contact',
        async (_what, content) => {
          const adapter = await deletedOnPhone();
          const deletedAt = await persistedDeletion();
          expect(deletedAt).toEqual(expect.any(Number));
          fakeSock.fire('chats.update', raised(content));
          await settle();
          expect(await adapter.getChats()).toEqual([]);
          expect(await persistedDeletion()).toBe(deletedAt);
        },
      );

      it.each(KINDS)(
        'keeps the chat out of the list when %s arrives from another device of the account',
        async (_what, content) => {
          const adapter = await deletedOnPhone();
          fakeSock.fire('chats.update', raised(content, true));
          await settle();
          expect(await adapter.getChats()).toEqual([]);
        },
      );

      it('still applies what else the update carries, a disappearing-messages timer', async () => {
        const adapter = await deletedOnPhone();
        fakeSock.fire('chats.update', [{ ...raised({ pinInChatMessage: {} })[0], ephemeralExpiration: 604800 }]);
        await settle();
        expect(await adapter.getChats()).toEqual([]);
        const store = (adapter as unknown as { sessionStore: { getEphemeralExpiration: (id: string) => unknown } })
          .sessionStore;
        expect(store.getEphemeralExpiration('628111@c.us')).toBe(604800);
      });

      it.each([
        ['a text', { conversation: 'back again' }],
        [
          'a text and a fast-ratchet distribution that merged with it',
          { conversation: 'back', fastRatchetKeySenderKeyDistributionMessage: {} },
        ],
      ])('lists the chat again for %s', async (_what, content) => {
        const adapter = await deletedOnPhone();
        fakeSock.fire('chats.update', raised(content));
        await settle();
        expect(await adapter.getChats()).toEqual([expect.objectContaining({ id: '628111@c.us', unreadCount: 1 })]);
      });

      it('lists no chat the session never knew for a message that is none of its own', async () => {
        const adapter = await started(newStore());
        fakeSock.fire('chats.update', raised({ pinInChatMessage: {} }));
        await settle();
        expect(await adapter.getChats()).toEqual([]);
      });

      // While the event buffer holds a history chunk or an upsert of the chat, the library merges the update into it: the
      // chat then arrives with the message as its last, and with its time unless the chunk names a newer one.
      describe('when the library merged it into a history chunk or an upsert of the chat', () => {
        const merged = (content: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
          id: PHONE,
          unreadCount: 1,
          conversationTimestamp: now() + 60,
          messages: [
            {
              message: {
                key: { remoteJid: PHONE, fromMe: false, id: 'X1' },
                message: content,
                messageTimestamp: now() + 60,
              },
            },
          ],
          ...over,
        });
        const EVENTS: Array<[string, (chat: Record<string, unknown>) => void]> = [
          [
            'a history chunk',
            chat => fakeSock.fire('messaging-history.set', { chats: [chat], contacts: [], messages: [] }),
          ],
          ['an upsert', chat => fakeSock.fire('chats.upsert', [chat])],
        ];

        it.each(EVENTS)(
          'keeps the chat out of the list, with its deletion mark, for a pin merged into %s',
          async (_what, fire) => {
            const adapter = await deletedOnPhone();
            const deletedAt = await persistedDeletion();
            expect(deletedAt).toEqual(expect.any(Number));
            fire(merged({ pinInChatMessage: {} }));
            await settle();
            expect(await adapter.getChats()).toEqual([]);
            expect(await persistedDeletion()).toBe(deletedAt);
          },
        );

        it.each(EVENTS)('lists the chat again for a text merged into %s', async (_what, fire) => {
          const adapter = await deletedOnPhone();
          fire(merged({ conversation: 'back again' }));
          await settle();
          expect(await adapter.getChats()).toEqual([expect.objectContaining({ id: '628111@c.us', unreadCount: 1 })]);
        });

        it.each(EVENTS)(
          'keeps the time of a chunk that has one of its own, and not the pin, in %s',
          async (_what, fire) => {
            const adapter = await started(newStore());
            fire(merged({ pinInChatMessage: {} }, { conversationTimestamp: 1700000010 }));
            await settle();
            expect(await adapter.getChats()).toEqual([
              expect.objectContaining({ id: '628111@c.us', timestamp: 1700000010, lastMessage: undefined }),
            ]);
          },
        );

        it('applies a chunk with no chats, and a chat with no message, as it did', async () => {
          const adapter = await started(newStore());
          fakeSock.fire('messaging-history.set', { contacts: [], messages: [] });
          fakeSock.fire('chats.upsert', undefined);
          fakeSock.fire('chats.upsert', [{ id: PHONE, conversationTimestamp: 1700000010, name: 'Rina' }]);
          await settle();
          expect(await adapter.getChats()).toEqual([
            expect.objectContaining({ id: '628111@c.us', timestamp: 1700000010, name: 'Rina' }),
          ]);
        });
      });
    });

    it('lets a chat deleted through the API come back with its next message', async () => {
      const adapter = await started(newStore());
      await upsert({ remoteJid: PHONE, fromMe: false, id: 'M1' }, now() - 60);
      // Baileys replays the delete as chats.delete, as it does a phone's.
      await expect(adapter.deleteChat('628111@c.us')).resolves.toBe(true);
      await settle();
      expect(await adapter.getChats()).toEqual([]);
      await upsert({ remoteJid: PHONE, fromMe: true, id: 'M2' }, now() + 60);
      await settle();
      expect(await adapter.getChats()).toEqual([expect.objectContaining({ id: '628111@c.us' })]);
    });
  });
});

describe('BaileysAdapter status posting', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks());
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('postTextStatus sends to status@broadcast with denormalized statusJidList + styling, no store write', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'STATUS1' }, messageTimestamp: 1719600000 });
    const adapter = await ready();
    const result = await adapter.postTextStatus('hello', {
      recipients: ['628111@c.us', '628222@lid'],
      backgroundColor: '#25D366',
      font: 2,
    });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      'status@broadcast',
      { text: 'hello', linkPreview: null },
      {
        statusJidList: ['628111@s.whatsapp.net', '628222@lid'],
        backgroundColor: '#25D366',
        font: 2,
        upload: expect.any(Function) as unknown,
      },
    );
    expect(result.statusId).toBe('STATUS1');
    expect(result.expiresAt.getTime() - result.timestamp.getTime()).toBe(24 * 3_600_000);
    expect(fakeStore.put).not.toHaveBeenCalled();
  });

  it('postImageStatus resolves media and threads recipients', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'IMG1' }, messageTimestamp: 1719600000 });
    const adapter = await ready();
    await adapter.postImageStatus(
      { mimetype: 'image/png', data: PNG_BYTES },
      { recipients: ['628111@c.us'], caption: 'cap' },
    );
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      'status@broadcast',
      { image: PNG_BYTES, caption: 'cap', mimetype: 'image/png' },
      {
        statusJidList: ['628111@s.whatsapp.net'],
        backgroundColor: undefined,
        font: undefined,
        upload: expect.any(Function) as unknown,
      },
    );
    expect(fakeStore.put).not.toHaveBeenCalled();
  });

  it('postVideoStatus resolves media and threads recipients', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'VID1' }, messageTimestamp: 1719600000 });
    const adapter = await ready();
    await adapter.postVideoStatus({ mimetype: 'video/mp4', data: 'AAAA' }, { recipients: ['628111@c.us'] });
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      'status@broadcast',
      { video: Buffer.from('AAAA', 'base64'), caption: undefined, mimetype: 'video/mp4', jpegThumbnail: null },
      {
        statusJidList: ['628111@s.whatsapp.net'],
        backgroundColor: undefined,
        font: undefined,
        upload: expect.any(Function) as unknown,
      },
    );
  });

  it('postVideoStatus hands Baileys the thumbnail made outside it, as a chat video does', async () => {
    (describeVideo as jest.Mock).mockResolvedValueOnce({ jpegThumbnail: '/9j/2Q==' });
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'VID2' }, messageTimestamp: 1719600000 });
    const adapter = await ready();

    await adapter.postVideoStatus({ mimetype: 'video/mp4', data: 'AAAA' }, { recipients: ['628111@c.us'] });

    expect(describeVideo).toHaveBeenLastCalledWith(Buffer.from('AAAA', 'base64'));
    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, Record<string, unknown>];
    expect(content).toHaveProperty('jpegThumbnail', '/9j/2Q==');
  });

  // A URL posted without a declared type carries the octet-stream placeholder, so the fetched
  // Content-Type labels the bytes, and a host that serves a generic one falls back to the kind's default.
  it.each([
    ['image', 'image/png', 'image/png'],
    ['image', 'application/octet-stream', 'image/jpeg'],
    ['video', '', 'video/mp4'],
  ] as const)('a %s status from a URL served as %j goes out as %s', async (kind, served, expected) => {
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValue({ data: PNG_BYTES, mimetype: served });
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'URL1' }, messageTimestamp: 1719600000 });
    const adapter = await ready();
    const media = { mimetype: 'application/octet-stream', data: 'https://cdn.example/m' };
    const options = { recipients: ['628111@c.us'] };
    await (kind === 'image' ? adapter.postImageStatus(media, options) : adapter.postVideoStatus(media, options));
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      'status@broadcast',
      expect.objectContaining({ [kind]: PNG_BYTES, mimetype: expected }),
      expect.anything(),
    );
  });

  it('postStatus rejects an absent/empty recipients list with a 400 (Baileys posts to exactly the allow-list)', async () => {
    const adapter = await ready();
    await expect(adapter.postTextStatus('hello', {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(adapter.postTextStatus('hello', { recipients: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('deleteStatus revokes by constructing the key from statusId (no store lookup)', async () => {
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'STATUS1' } });
    const adapter = await ready();
    await adapter.postTextStatus('hello', { recipients: ['628111@c.us'] });
    await adapter.deleteStatus('STATUS1');
    expect(fakeSock.sendMessage).toHaveBeenLastCalledWith(
      'status@broadcast',
      {
        delete: {
          remoteJid: 'status@broadcast',
          fromMe: true,
          id: 'STATUS1',
          participant: '628999@s.whatsapp.net',
        },
      },
      {
        statusJidList: ['628111@s.whatsapp.net'],
        messageId: expect.stringMatching(/^3EB0CHANGE/) as string,
        upload: expect.any(Function) as unknown,
      },
    );
    expect(fakeStore.getMessage).not.toHaveBeenCalled();
  });

  it('gives a status it posted to a viewer who asks for it again, and under no other chat', async () => {
    const message = { conversation: 'hello' };
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'STATUS1' }, message });
    fakeStore.getMessage.mockResolvedValue(null);
    const adapter = await ready();
    await adapter.postTextStatus('hello', { recipients: ['628111@c.us'] });
    const make = jest.requireMock<{ default: jest.Mock }>('@whiskeysockets/baileys').default;
    const [{ getMessage }] = make.mock.calls.at(-1) as [{ getMessage: (key: object) => Promise<unknown> }];

    await expect(getMessage({ remoteJid: 'status@broadcast', fromMe: true, id: 'STATUS1' })).resolves.toBe(message);
    await expect(getMessage({ remoteJid: '120363000@g.us', fromMe: true, id: 'STATUS1' })).resolves.toBeUndefined();
  });

  // Baileys forgets its copy at the first request outside a group, and every copy with the connection.
  it('gives a change it sent again in its chat alone, and no text of a message deleted since', async () => {
    const chat = '120363000@g.us';
    const key = { remoteJid: chat, fromMe: true, id: 'M1' };
    const timestamp = Math.floor(Date.now() / 1000);
    fakeStore.getMessage.mockImplementation((_session: string, id: string) =>
      Promise.resolve(id === 'M1' ? { key, message: { conversation: 'hello' }, messageTimestamp: timestamp } : null),
    );
    const sent: Array<{ id: string; message: object }> = [];
    fakeSock.sendMessage.mockImplementation((jid: string, content: object, options: { messageId: string }) => {
      const change = { key, ...('edit' in content && { editedMessage: { conversation: 'new' } }) };
      const message = 'react' in content ? { reactionMessage: change } : { protocolMessage: change };
      sent.push({ id: options.messageId, message });
      return Promise.resolve({ key: { remoteJid: jid, fromMe: true, id: options.messageId }, message });
    });
    fakeSock.relayMessage.mockImplementation((_jid: string, message: object, options: { messageId: string }) => {
      sent.push({ id: options.messageId, message });
      return Promise.resolve(options.messageId);
    });
    const adapter = await ready();
    const make = jest.requireMock<{ default: jest.Mock }>('@whiskeysockets/baileys').default;
    type Resending = {
      getMessage: (key: object) => Promise<unknown>;
      openwaMayResend: (chat: string, ids: string[], requester: string) => Promise<string[]>;
    };
    const [{ getMessage, openwaMayResend }] = make.mock.calls.at(-1) as [Resending];

    await adapter.reactToMessage(chat, 'M1', '+');
    await adapter.setGroupMemberLabel(chat, 'Site A');
    await adapter.editMessage(chat, 'M1', 'new');
    expect(sent).toHaveLength(3);
    for (const { id, message } of sent) {
      await expect(getMessage({ remoteJid: chat, fromMe: true, id })).resolves.toBe(message);
      await expect(getMessage({ remoteJid: '628111@s.whatsapp.net', fromMe: true, id })).resolves.toBeUndefined();
    }

    await adapter.deleteMessage(chat, 'M1');
    const [reaction, label, edit, deletion] = sent.map(({ id }) => id);
    const asked = ['M1', reaction, label, edit, deletion];
    await expect(openwaMayResend(chat, asked, fakeSock.user!.id)).resolves.toEqual([reaction, label, deletion]);
  });

  // A status send torn down by a stop or logout while the library is still writing it answers 409,
  // as a chat send does, rather than a raw Connection Closed 500 that the send breaker would count.
  it('a status post or revoke whose socket is torn down in flight reads as not ready', async () => {
    fakeSock.sendMessage.mockResolvedValueOnce({ key: { id: 'STATUS1' } });
    const adapter = await ready();
    await adapter.postTextStatus('hello', { recipients: ['628111@c.us'] });
    fakeSock.sendMessage.mockImplementation(() => {
      (adapter as unknown as { sock: unknown }).sock = null;
      return Promise.reject(new Error('Connection Closed'));
    });
    await expect(adapter.deleteStatus('STATUS1')).rejects.toBeInstanceOf(EngineNotReadyError);
    (adapter as unknown as { sock: unknown }).sock = fakeSock;
    await expect(adapter.postTextStatus('hello', { recipients: ['628111@c.us'] })).rejects.toBeInstanceOf(
      EngineNotReadyError,
    );
  });

  it('a status post that fails on a socket still in place rethrows the failure as is', async () => {
    const adapter = await ready();
    const failure = new Error('not-acceptable');
    fakeSock.sendMessage.mockRejectedValue(failure);
    await expect(adapter.postTextStatus('hello', { recipients: ['628111@c.us'] })).rejects.toBe(failure);
  });

  it('a status post throttled by WhatsApp is a retryable 503, not a bare 500', async () => {
    const adapter = await ready();
    fakeSock.sendMessage.mockRejectedValue(new Boom('rate-overlimit', { data: 429 }));
    await expect(adapter.postTextStatus('hello', { recipients: ['628111@c.us'] })).rejects.toBeInstanceOf(
      EngineThrottledError,
    );
  });
});

describe('BaileysAdapter proxy support', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const proxied = (proxyUrl: string): BaileysAdapter =>
    new BaileysAdapter({
      sessionId: 'sess-1',
      dbSessionId: 'db-uuid-1',
      authDir: './data/baileys',
      messageStore: fakeStore,
      proxyUrl,
    });

  const makeWASocketMock = (): jest.Mock =>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;

  const lastSocketConfig = (): Record<string, unknown> => {
    const calls = makeWASocketMock().mock.calls as Array<[Record<string, unknown>]>;
    const last = calls.at(-1);
    if (!last) throw new Error('Expected makeWASocket to have been called');
    return last[0];
  };

  it('selects HttpsProxyAgent for http/https proxy URLs', () => {
    expect(createProxyAgent('http://user:pass@proxy.example:8080')).toBeInstanceOf(HttpsProxyAgent);
    expect(createProxyAgent('https://proxy.example:443')).toBeInstanceOf(HttpsProxyAgent);
  });

  it('selects SocksProxyAgent for socks4/socks5 proxy URLs', () => {
    expect(createProxyAgent('socks5://user:pass@proxy.example:1080')).toBeInstanceOf(SocksProxyAgent);
    expect(createProxyAgent('socks4://proxy.example:1080')).toBeInstanceOf(SocksProxyAgent);
  });

  it('hands the SOCKS client an IPv6 proxy address without its URL brackets', () => {
    expect((createProxyAgent('socks5://user:pass@[2001:db8::10]:1080') as SocksProxyAgent).proxy.host).toBe(
      '2001:db8::10',
    );
    expect((createProxyAgent('socks4://[::1]:1080') as SocksProxyAgent).proxy.host).toBe('::1');
    expect((createProxyAgent('socks5://proxy.example:1080') as SocksProxyAgent).proxy.host).toBe('proxy.example');
  });

  it('throws on an unsupported proxy scheme', () => {
    expect(() => createProxyAgent('ftp://proxy.example:21')).toThrow(/unsupported proxy/i);
  });

  it('passes the agent to makeWASocket as both agent (WS) and fetchAgent (media)', async () => {
    await proxied('http://user:pass@proxy.example:8080').initialize(noopCallbacks());
    const cfg = lastSocketConfig();
    expect(cfg.agent).toBeInstanceOf(HttpsProxyAgent);
    expect(cfg.fetchAgent).toBe(cfg.agent);
  });

  it('passes a SOCKS agent through for a socks5 URL', async () => {
    await proxied('socks5://user:pass@proxy.example:1080').initialize(noopCallbacks());
    expect(lastSocketConfig().agent).toBeInstanceOf(SocksProxyAgent);
  });

  // SOCKS4 has no authentication step, so a credentialed socks4 URL is not the login the operator
  // thinks it is: the proxy answers "request rejected", which reads like an unreachable host.
  it('warns that a credentialed socks4 proxy cannot authenticate', async () => {
    const adapter = proxied('socks4://user:pass@proxy.example:1080');
    const logger = (adapter as unknown as { logger: { warn: (m: string) => void } }).logger;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await adapter.initialize(noopCallbacks());

    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/SOCKS4 proxy, which has no authentication/));
    warn.mockRestore();
  });

  it('does not warn for a credential-less socks4 proxy, or for credentials on socks5', async () => {
    for (const url of ['socks4://proxy.example:1080', 'socks5://user:pass@proxy.example:1080']) {
      const adapter = proxied(url);
      const logger = (adapter as unknown as { logger: { warn: (m: string) => void } }).logger;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      await adapter.initialize(noopCallbacks());

      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/SOCKS4/));
      warn.mockRestore();
    }
  });

  it('hands the version lookup a fetch dispatcher, not the socket agent', async () => {
    await proxied('http://user:pass@proxy.example:8080').initialize(noopCallbacks());
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const lookup = jest.requireMock('@whiskeysockets/baileys').fetchLatestBaileysVersion as jest.Mock;
    const [[options]] = lookup.mock.calls as Array<[{ dispatcher?: unknown }]>;
    expect(options.dispatcher).toBeInstanceOf(Dispatcher1Wrapper);
  });

  it('hands the version lookup a dispatcher for a socks4 proxy too, instead of skipping it', async () => {
    await proxied('socks4://proxy.example:1080').initialize(noopCallbacks());
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const lookup = jest.requireMock('@whiskeysockets/baileys').fetchLatestBaileysVersion as jest.Mock;
    const [[options]] = lookup.mock.calls as Array<[{ dispatcher?: unknown }]>;
    expect(options.dispatcher).toBeInstanceOf(Dispatcher1Wrapper);
  });

  it('hands the socket config a fetch dispatcher, for the downloads Baileys runs itself', async () => {
    await proxied('http://user:pass@proxy.example:8080').initialize(noopCallbacks());
    const options = lastSocketConfig().options as { dispatcher?: unknown };
    expect(options.dispatcher).toBeInstanceOf(Dispatcher1Wrapper);
  });

  it('hands the socket config a fetch dispatcher for a socks4 proxy too', async () => {
    // The SOCKS connector covers socks4, so the fetches Baileys runs off this config (history sync,
    // app-state blobs, a product card image) no longer leave direct on a socks4 session.
    await proxied('socks4://proxy.example:1080').initialize(noopCallbacks());
    const options = lastSocketConfig().options as { dispatcher?: unknown };
    expect(options.dispatcher).toBeInstanceOf(Dispatcher1Wrapper);
  });

  it('leaves agent/fetchAgent unset and the fetch options at the library default without a proxyUrl', async () => {
    await newAdapter().initialize(noopCallbacks());
    const cfg = lastSocketConfig();
    expect(cfg.agent).toBeUndefined();
    expect(cfg.fetchAgent).toBeUndefined();
    expect(cfg.options).toEqual({});
  });

  it('fails closed: an unusable proxy value fails initialize instead of connecting direct', async () => {
    const onError = jest.fn();
    const adapter = proxied('ftp://proxy.example:21');
    await expect(adapter.initialize(noopCallbacks({ onError }))).rejects.toThrow(/unsupported proxy/i);
    expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalled();
    expect(makeWASocketMock()).not.toHaveBeenCalled();
  });
});

describe('BaileysAdapter catalog (#905)', () => {
  const selfUser = { id: '628999:12@s.whatsapp.net', name: 'Me' };

  const baileysProduct = (over: Record<string, unknown> = {}) => ({
    id: 'p1',
    name: 'Coffee',
    description: 'Beans',
    price: 1500,
    currency: 'USD',
    imageUrls: { requested: 'https://img.example/x.jpg' },
    reviewStatus: { whatsapp: 'approved' },
    availability: 'in stock',
    retailerId: 'SKU1',
    url: 'https://shop.example/p1',
    isHidden: false,
    ...over,
  });

  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.signalRepository = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.user = selfUser;
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('getCatalog maps the first collection to catalog metadata', async () => {
    const adapter = await ready();
    fakeSock.getCollections.mockResolvedValue({
      collections: [
        {
          id: 'coll-1',
          name: 'Best Sellers',
          products: [baileysProduct(), baileysProduct({ id: 'p2' })],
          status: { status: 'ok', canAppeal: false },
        },
      ],
    });

    await expect(adapter.getCatalog()).resolves.toEqual({
      id: 'coll-1',
      name: 'Best Sellers',
      productCount: 2,
      url: 'https://wa.me/c/628999',
    });
    expect(fakeSock.getCollections).toHaveBeenCalledWith('628999@s.whatsapp.net');
  });

  it('getCatalog returns null when the business has no collections', async () => {
    const adapter = await ready();
    fakeSock.getCollections.mockResolvedValue({ collections: [] });

    await expect(adapter.getCatalog()).resolves.toBeNull();
  });

  it('getProducts walks the catalog cursor and slices the requested page', async () => {
    const adapter = await ready();
    fakeSock.getCatalog
      .mockResolvedValueOnce({ products: [baileysProduct(), baileysProduct({ id: 'p2' })], nextPageCursor: 'C2' })
      .mockResolvedValueOnce({ products: [baileysProduct({ id: 'p3' })], nextPageCursor: undefined });

    const res = await adapter.getProducts({ page: 2, limit: 2 });

    expect(res.products.map(p => p.id)).toEqual(['p3']);
    expect(res.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
    expect(fakeSock.getCatalog).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ jid: '628999@s.whatsapp.net', cursor: undefined }),
    );
    expect(fakeSock.getCatalog).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: 'C2' }));
  });

  it('getProducts maps the Baileys product shape onto Product', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct()], nextPageCursor: undefined });

    const { products } = await adapter.getProducts({ page: 1, limit: 10 });

    expect(products[0]).toEqual({
      id: 'p1',
      name: 'Coffee',
      description: 'Beans',
      price: 1500,
      currency: 'USD',
      priceFormatted: '$1,500.00',
      imageUrl: 'https://img.example/x.jpg',
      url: 'https://shop.example/p1',
      isAvailable: true,
      retailerId: 'SKU1',
    });
  });

  // Baileys reads a catalog item without a price as 0 with no currency, and one without an image as ''.
  it('getProducts omits what the catalog does not carry for a product', async () => {
    const adapter = await ready();
    const bare = {
      description: '',
      price: 0,
      currency: '',
      imageUrls: { requested: '', original: '' },
      retailerId: undefined,
      url: undefined,
    };
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct(bare)], nextPageCursor: undefined });

    const { products } = await adapter.getProducts({ page: 1, limit: 10 });

    expect(JSON.parse(JSON.stringify(products[0]))).toEqual({ id: 'p1', name: 'Coffee', url: '', isAvailable: true });
  });

  it('getProducts keeps a price of 0 that names its currency', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct({ price: 0 })], nextPageCursor: undefined });

    const { products } = await adapter.getProducts({ page: 1, limit: 10 });

    expect(products[0]).toMatchObject({ price: 0, currency: 'USD', priceFormatted: '$0.00' });
  });

  it('getProducts omits currency and formats a bare price for a product without a currency', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({
      products: [baileysProduct({ price: 85000, currency: '' })],
      nextPageCursor: undefined,
    });

    const { products } = await adapter.getProducts({ page: 1, limit: 10 });

    expect(products[0]).not.toHaveProperty('currency');
    expect(products[0].price).toBe(85000);
    expect(products[0].priceFormatted).toBe('85,000');
  });

  it('getProduct returns the product with the matching id', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({
      products: [baileysProduct(), baileysProduct({ id: 'p2', name: 'Tea' })],
      nextPageCursor: undefined,
    });

    const res = await adapter.getProduct('p2');

    expect(res?.id).toBe('p2');
    expect(res?.name).toBe('Tea');
  });

  it('getProduct returns null for an unknown id', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct()], nextPageCursor: undefined });

    await expect(adapter.getProduct('nope')).resolves.toBeNull();
  });

  it('sendProduct sends a product message built from the catalog entry', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct()], nextPageCursor: undefined });
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'M1' }, messageTimestamp: 1700000005 });
    const imgBuf = PNG_BYTES;
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValueOnce({ data: imgBuf, mimetype: 'image/png' });

    const res = await adapter.sendProduct('628111@s.whatsapp.net', 'p1', 'check this');

    expect(loadRemoteMediaBuffer).toHaveBeenCalledWith('https://img.example/x.jpg', undefined);
    expect(fakeSock.sendMessage).toHaveBeenCalledWith(
      '628111@s.whatsapp.net',
      {
        product: {
          productId: 'p1',
          title: 'Coffee',
          description: 'Beans',
          currencyCode: 'USD',
          priceAmount1000: 1500000,
          retailerId: 'SKU1',
          url: 'https://shop.example/p1',
          productImage: imgBuf,
        },
        businessOwnerJid: '628999@s.whatsapp.net',
        body: 'check this',
      },
      uploadOption(),
    );
    expect(res).toEqual({ id: 'M1', timestamp: 1700000005 });
  });

  it('sendProduct sends a product without a price with no priceAmount1000', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({
      products: [baileysProduct({ price: 0, currency: '' })],
      nextPageCursor: undefined,
    });
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'M1' }, messageTimestamp: 1700000005 });
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValueOnce({ data: PNG_BYTES, mimetype: 'image/png' });

    await adapter.sendProduct('628111@s.whatsapp.net', 'p1');

    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, { product: { priceAmount1000?: number } }];
    expect(content.product.priceAmount1000).toBeUndefined();
  });

  it('sendProduct rejects NotFound when the product id is unknown', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct()], nextPageCursor: undefined });

    await expect(adapter.sendProduct('628111@s.whatsapp.net', 'nope')).rejects.toThrow(NotFoundException);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it.each(['0@lid', '0@g.us', '+628111@c.us'])(
    'sendProduct refuses the malformed recipient %s before it reads the catalog',
    async chatId => {
      const adapter = await ready();
      fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct()], nextPageCursor: undefined });

      const error: unknown = await adapter.sendProduct(chatId, 'nope').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(provesNothingSent(error)).toBe(true);
      expect(fakeSock.getCatalog).not.toHaveBeenCalled();
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    },
  );

  it('sendProduct rejects BadRequest when the product has no image', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct({ imageUrls: {} })], nextPageCursor: undefined });

    await expect(adapter.sendProduct('628111@s.whatsapp.net', 'p1')).rejects.toThrow(BadRequestException);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('sendProduct rejects non-http(s) imageUrl values as BadRequest without fetching or sending', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({
      products: [baileysProduct({ imageUrls: { requested: 'file:///etc/passwd' } })],
      nextPageCursor: undefined,
    });

    const error: unknown = await adapter.sendProduct('628111@s.whatsapp.net', 'p1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(sentNothing(error)).toBe(true);
    expect(loadRemoteMediaBuffer).not.toHaveBeenCalled();
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  // The breaker measures WhatsApp refusing this account's sends; a catalog read it refused is not one.
  it('sendProduct answers 403 for a refused catalog lookup without feeding the send breaker', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockRejectedValue(new Boom('refused', { data: 403 }));

    const error: unknown = await adapter.sendProduct('628111@s.whatsapp.net', 'p1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(countsTowardSendBreaker(error)).toBe(false);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  // The message was never handed to WhatsApp, so a paced send gives its admission back.
  it('sendProduct answers 503 as nothing sent when the catalog lookup times out', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockRejectedValue(new Boom('timed out', { data: 408 }));

    const error: unknown = await adapter.sendProduct('628111@s.whatsapp.net', 'p1').catch((e: unknown) => e);

    expect((error as HttpException).getStatus()).toBe(503);
    expect(sentNothing(error)).toBe(true);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('sendProduct preserves EngineThrottledError when WhatsApp rate-limits the catalog lookup', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockRejectedValue(new Boom('rate-overlimit', { data: 429 }));

    const error: unknown = await adapter.sendProduct('628111@s.whatsapp.net', 'p1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EngineThrottledError);
    expect(error).not.toBeInstanceOf(EngineNotSentError);
    expect(sentNothing(error)).toBe(true);
    expect(provesNothingSent(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(true);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  // The lookup is a read that comes before the write, so whatever it fails with, nothing was handed to WhatsApp.
  it('sendProduct frees the send for a catalog lookup that fails with a WhatsApp server error', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockRejectedValue(new Boom('internal-server-error', { data: 500 }));

    const error: unknown = await adapter.sendProduct('628111@s.whatsapp.net', 'p1').catch((e: unknown) => e);

    expect(provesNothingSent(error)).toBe(true);
    expect(sendFailureProvesNothingSent(markEngineSendFailure(error))).toBe(true);
    expect(sentNothing(error)).toBe(true);
    expect(countsTowardSendBreaker(error)).toBe(false);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('sendProduct leaves a failed write as unknown', async () => {
    const adapter = await ready();
    fakeSock.getCatalog.mockResolvedValue({ products: [baileysProduct()], nextPageCursor: undefined });
    (loadRemoteMediaBuffer as jest.Mock).mockResolvedValueOnce({ data: PNG_BYTES, mimetype: 'image/png' });
    fakeSock.sendMessage.mockRejectedValue(new Boom('write failed', { statusCode: 500 }));

    const error: unknown = await adapter.sendProduct('628111@s.whatsapp.net', 'p1').catch((e: unknown) => e);

    expect(provesNothingSent(error)).toBe(false);
    expect(sendFailureProvesNothingSent(markEngineSendFailure(error))).toBe(false);
    expect(sentNothing(error)).toBe(false);
  });
});

// Baileys models the reachout timelock first-class — a typed state with both a push notification and
// a query — so this is not inference from failed sends. The account stays connected throughout: a
// timelock blocks only the start of NEW conversations, which is why nothing here touches status.
describe('BaileysAdapter account-restriction reporting', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    fakeSock.fetchAccountReachoutTimelock.mockResolvedValue({ isActive: false });
  });

  it('reports an active timelock with its enforcement type and expiry', async () => {
    const onAccountRestriction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onAccountRestriction }));
    const ends = new Date('2026-08-04T09:00:00.000Z');

    fakeSock.fire('connection.update', {
      reachoutTimeLock: { isActive: true, timeEnforcementEnds: ends, enforcementType: 'BIZ_QUALITY' },
    });

    expect(onAccountRestriction).toHaveBeenCalledWith({
      kind: 'reachout_timelock',
      code: 'BIZ_QUALITY',
      expiresAt: ends.getTime(),
    });
  });

  // WhatsApp can omit the enforcement type; DEFAULT is Baileys' own name for "no specific type",
  // so the field is never left undefined for consumers to special-case.
  it('falls back to DEFAULT when no enforcement type is given', async () => {
    const onAccountRestriction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onAccountRestriction }));

    fakeSock.fire('connection.update', { reachoutTimeLock: { isActive: true } });

    expect(onAccountRestriction).toHaveBeenCalledWith({
      kind: 'reachout_timelock',
      code: 'DEFAULT',
      expiresAt: undefined,
    });
  });

  // `time_enforcement_ends` is a server string Baileys parses with parseInt, so a malformed value
  // reaches us as an Invalid Date. NaN must not be forwarded as if it were a real expiry.
  it('drops an unparseable expiry rather than forwarding NaN', async () => {
    const onAccountRestriction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onAccountRestriction }));

    fakeSock.fire('connection.update', {
      reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date('nonsense'), enforcementType: 'BIZ_QUALITY' },
    });

    expect(onAccountRestriction).toHaveBeenCalledWith({
      kind: 'reachout_timelock',
      code: 'BIZ_QUALITY',
      expiresAt: undefined,
    });
  });

  // Baileys reports the lift as well as the onset, so this is a positive "no restriction" and is
  // forwarded as null — consumers may clear on it.
  it('forwards a lifted timelock as null', async () => {
    const onAccountRestriction = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onAccountRestriction }));

    fakeSock.fire('connection.update', { reachoutTimeLock: { isActive: false } });

    expect(onAccountRestriction).toHaveBeenCalledWith(null);
  });

  // The push only fires when the state CHANGES, so a gateway that starts while the account is
  // already restricted would never be told. Asking on every connection is what closes that gap.
  it('asks WhatsApp for the current restriction on every connection open', async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));

    fakeSock.fire('connection.update', { connection: 'open' });
    await new Promise(r => setImmediate(r));

    expect(fakeSock.fetchAccountReachoutTimelock).toHaveBeenCalledTimes(1);
  });

  // An account or server that will not answer the query must not turn a healthy connection into a
  // failure — the connection is already open and READY by this point.
  it('survives a probe that rejects, leaving the session READY', async () => {
    fakeSock.fetchAccountReachoutTimelock.mockRejectedValue(new Error('not-authorized'));
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };

    fakeSock.fire('connection.update', { connection: 'open' });
    await new Promise(r => setImmediate(r));

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
  });

  // Detection is observation only: a timelock leaves the account connected, so treating it as a
  // disconnect would tear down a session that is still able to serve every existing chat.
  it('does not disturb the session status or connection when a timelock arrives', async () => {
    const onDisconnected = jest.fn();
    const onError = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onDisconnected, onError }));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('connection.update', { reachoutTimeLock: { isActive: true, enforcementType: 'BIZ_QUALITY' } });

    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});

// Presence is push-only after a subscription — it cannot be queried — so the mapping is the only
// place a wrong shape can be caught before it reaches a public webhook payload.
describe('BaileysAdapter presence', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  /** Subscribing is a live-socket operation, so the session has to be connected first. */
  const readyAdapter = async (callbacks = noopCallbacks({})) => {
    const adapter = newAdapter();
    await adapter.initialize(callbacks);
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('subscribes through the socket for the addressed chat', async () => {
    const adapter = await readyAdapter();

    await adapter.subscribeToPresence('628111@c.us');

    expect(fakeSock.presenceSubscribe).toHaveBeenCalledTimes(1);
  });

  // Unlike the typing indicator next door, this one is NOT best-effort: the caller asked for a
  // subscription, and swallowing the failure would leave them waiting for updates that never come.
  it('surfaces a failed subscription instead of swallowing it', async () => {
    const adapter = await readyAdapter();
    fakeSock.presenceSubscribe.mockRejectedValueOnce(new Error('no LID for user'));

    await expect(adapter.subscribeToPresence('628111@c.us')).rejects.toThrow('no LID for user');
  });

  it('maps a per-participant presence map onto the neutral event', async () => {
    const onPresenceUpdate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onPresenceUpdate }));

    fakeSock.fire('presence.update', {
      id: '628111@s.whatsapp.net',
      presences: { '628222@s.whatsapp.net': { lastKnownPresence: 'composing', lastSeen: 1786000000 } },
    });

    expect(onPresenceUpdate).toHaveBeenCalledWith({
      chatId: '628111@c.us',
      participants: [{ id: '628222@c.us', state: 'composing', lastSeen: 1786000000 }],
    });
  });

  // Most contacts hide last-seen, so its absence is the common case and must not become a guess.
  it('omits lastSeen rather than inventing one', async () => {
    const onPresenceUpdate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onPresenceUpdate }));

    fakeSock.fire('presence.update', {
      id: '628111@s.whatsapp.net',
      presences: { '628111@s.whatsapp.net': { lastKnownPresence: 'available' } },
    });

    const [event] = onPresenceUpdate.mock.calls[0] as [{ participants: Record<string, unknown>[] }];
    expect(event.participants[0]).not.toHaveProperty('lastSeen');
  });

  it('carries the group online count when the engine reports one', async () => {
    const onPresenceUpdate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onPresenceUpdate }));

    fakeSock.fire('presence.update', {
      id: '12036@g.us',
      presences: { '628222@s.whatsapp.net': { lastKnownPresence: 'available', groupOnlineCount: 4 } },
    });

    expect(onPresenceUpdate).toHaveBeenCalledWith(expect.objectContaining({ groupOnlineCount: 4 }));
  });

  // An unknown state crossing the library boundary lands straight in a public payload, so it is
  // dropped rather than published as if this gateway understood it.
  it('drops a participant whose state is unknown or missing', async () => {
    const onPresenceUpdate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onPresenceUpdate }));

    fakeSock.fire('presence.update', {
      id: '12036@g.us',
      presences: {
        '628222@s.whatsapp.net': { lastKnownPresence: 'telepathic' },
        '628333@s.whatsapp.net': {},
        '628444@s.whatsapp.net': { lastKnownPresence: 'available' },
      },
    });

    expect(onPresenceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ participants: [{ id: '628444@c.us', state: 'available' }] }),
    );
  });

  it('emits nothing when no participant survives the mapping', async () => {
    const onPresenceUpdate = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onPresenceUpdate }));

    fakeSock.fire('presence.update', { id: '12036@g.us', presences: { 'x@s.whatsapp.net': {} } });
    fakeSock.fire('presence.update', { id: '12036@g.us' });

    expect(onPresenceUpdate).not.toHaveBeenCalled();
  });
});

// Create, update and delete are ONE upstream write (a `label_edit` app-state patch keyed on the
// label id), so what distinguishes them is the body — and getting that body wrong silently edits the
// wrong thing rather than failing.
describe('BaileysAdapter label editing', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyAdapter = async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('writes name and colour under the caller-chosen id', async () => {
    const adapter = await readyAdapter();

    await adapter.upsertLabel({ id: 'l1', name: 'VIP', color: 3 });

    expect(fakeSock.addLabel).toHaveBeenCalledWith('628999:12@s.whatsapp.net', {
      id: 'l1',
      name: 'VIP',
      color: 3,
    });
  });

  // Colour 0 is a real WhatsApp colour, not "unset" — a falsy check here would make it unsettable.
  it('treats colour 0 as a colour', async () => {
    const adapter = await readyAdapter();

    await adapter.upsertLabel({ id: 'l1', color: 0 });

    const [, body] = fakeSock.addLabel.mock.calls[0] as [string, { color?: number }];
    expect(body.color).toBe(0);
  });

  it('deletes through the same write, with the tombstone flag', async () => {
    const adapter = await readyAdapter();

    await adapter.deleteLabel('l1');

    expect(fakeSock.addLabel).toHaveBeenCalledWith('628999:12@s.whatsapp.net', { id: 'l1', deleted: true });
  });

  // Baileys has label writes but no label query of any kind, so listing a label's chats is refused
  // rather than faked from a partial cache.
  it('refuses to list chats by label, with the method named', async () => {
    const adapter = await readyAdapter();

    await expect(adapter.getChatsByLabel('l1')).rejects.toThrow(/getChatsByLabel/);
  });
});

// Baileys has first-class newsletter admin, so these pin the mapping and the mute/unmute split
// rather than any failure translation.
describe('BaileysAdapter channel administration', () => {
  const CHANNEL = '120363401234567890@newsletter';

  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyAdapter = async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('creates a channel and maps the metadata to the neutral shape', async () => {
    fakeSock.newsletterCreate.mockResolvedValue({
      id: CHANNEL,
      name: 'Product updates',
      description: 'Release notes',
      invite: 'ABC123',
    });
    const adapter = await readyAdapter();

    const channel = await adapter.createChannel('Product updates', 'Release notes');

    expect(fakeSock.newsletterCreate).toHaveBeenCalledWith('Product updates', 'Release notes');
    expect(channel).toMatchObject({ id: CHANNEL, name: 'Product updates', inviteCode: 'ABC123' });
  });

  // parseNewsletterCreateResponse flattens with parseInt, so a field WhatsApp left out arrives as NaN,
  // which would serialize as null in a field the contract types as a number.
  it('drops a count or timestamp the flattened create response could not parse', async () => {
    fakeSock.newsletterCreate.mockResolvedValue({
      id: CHANNEL,
      name: 'Product updates',
      creation_time: Number.NaN,
      subscribers: Number.NaN,
      picture: { id: '1', directPath: '/v/t61/p' },
      verification: 'UNVERIFIED',
    });
    const adapter = await readyAdapter();

    await expect(adapter.createChannel('Product updates')).resolves.toEqual({
      id: CHANNEL,
      name: 'Product updates',
      verified: false,
    });
  });

  it('deletes a channel by id', async () => {
    const adapter = await readyAdapter();

    await expect(adapter.deleteChannel(CHANNEL)).resolves.toBeUndefined();

    expect(fakeSock.newsletterDelete).toHaveBeenCalledWith(CHANNEL);
  });

  // Two separate library calls, so the boolean must actually pick between them — a wrong branch
  // silently does the opposite of what was asked.
  it('routes mute and unmute to their own library calls', async () => {
    const adapter = await readyAdapter();

    await adapter.muteChannel(CHANNEL, true);
    expect(fakeSock.newsletterMute).toHaveBeenCalledWith(CHANNEL);
    expect(fakeSock.newsletterUnmute).not.toHaveBeenCalled();

    await adapter.muteChannel(CHANNEL, false);
    expect(fakeSock.newsletterUnmute).toHaveBeenCalledWith(CHANNEL);
  });

  // The raw Boom from executeWMexQuery used to escape as a 500 on every refused channel write.
  //
  // The fixture is the shape executeWMexQuery ACTUALLY builds — Boom(msg, { statusCode, data: the
  // GraphQL error OBJECT }) — not the numeric `data` an IQ refusal carries. These cases previously
  // used the numeric one, which this path can never produce: they passed through the IQ branch of
  // the classifier and stayed green straight through a release in which channel refusals regressed
  // from 403 to a bare 500.
  it.each([
    ['createChannel', (a: BaileysAdapter) => a.createChannel('X'), 'newsletterCreate'],
    ['deleteChannel', (a: BaileysAdapter) => a.deleteChannel(CHANNEL), 'newsletterDelete'],
    ['muteChannel', (a: BaileysAdapter) => a.muteChannel(CHANNEL, true), 'newsletterMute'],
  ])('%s maps a server refusal to EngineRefusedError (403)', async (_name, call, sockMethod) => {
    (fakeSock as unknown as Record<string, jest.Mock>)[sockMethod].mockRejectedValueOnce(
      new Boom('GraphQL server error: not authorized', {
        statusCode: 403,
        data: { message: 'not authorized', extensions: { error_code: 403 } },
      }),
    );
    const adapter = await readyAdapter();
    await expect(call(adapter)).rejects.toBeInstanceOf(EngineRefusedError);
  });
});

// The load-bearing risk here is an ended call re-entering the incoming-call path: a decline would
// then be published as a fresh ring and, with auto-reject on, answered as one.
describe('BaileysAdapter call outcomes', () => {
  const CALL_ID = 'CALL-1';
  const CALLER = '628111@s.whatsapp.net';

  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  /** Drive a ring first: an outcome for a call this session never saw is deliberately dropped. */
  const ringing = async (callbacks: Record<string, jest.Mock>) => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks(callbacks));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('call', [
      {
        id: CALL_ID,
        from: CALLER,
        chatId: CALLER,
        status: 'offer',
        offline: false,
        date: new Date(1700000000000),
        isVideo: true,
      },
    ]);
    callbacks.onCall?.mockClear();
    return adapter;
  };

  it.each([
    ['accept', 'accepted'],
    ['reject', 'rejected'],
    ['timeout', 'missed'],
  ])('publishes %s as the %s outcome, and never as a new ring', async (status, outcome) => {
    const onCall = jest.fn();
    const onCallOutcome = jest.fn();
    await ringing({ onCall, onCallOutcome });

    fakeSock.fire('call', [
      {
        id: CALL_ID,
        from: CALLER,
        chatId: CALLER,
        status,
        offline: false,
        date: new Date(1700000060000),
        isVideo: true,
      },
    ]);

    expect(onCallOutcome).toHaveBeenCalledWith({
      callId: CALL_ID,
      from: '628111@c.us',
      outcome,
      isVideo: true,
      isGroup: false,
      timestamp: 1700000060,
    });
    // The whole point: an ended call must not look like an incoming one.
    expect(onCall).not.toHaveBeenCalled();
  });

  // ringing/preaccept/transport/relaylatency are transport chatter, and `terminate` cannot be told
  // apart from a hang-up after answering — publishing either would be noise or a wrong claim.
  it.each(['ringing', 'preaccept', 'transport', 'relaylatency', 'terminate'])(
    'publishes nothing for %s',
    async status => {
      const onCall = jest.fn();
      const onCallOutcome = jest.fn();
      await ringing({ onCall, onCallOutcome });

      fakeSock.fire('call', [{ id: CALL_ID, from: CALLER, chatId: CALLER, status, offline: false, date: new Date() }]);

      expect(onCallOutcome).not.toHaveBeenCalled();
      expect(onCall).not.toHaveBeenCalled();
    },
  );

  // `terminate` publishes no outcome, but it DOES end the call: the live handle must go with it,
  // or a later outcome/reject acts on a call that is already over until the TTL happens to expire.
  it('terminate drops the live call, so a later outcome for the same id is ignored', async () => {
    const onCallOutcome = jest.fn();
    await ringing({ onCall: jest.fn(), onCallOutcome });

    fakeSock.fire('call', [
      { id: CALL_ID, from: CALLER, chatId: CALLER, status: 'terminate', offline: false, date: new Date() },
    ]);
    fakeSock.fire('call', [
      { id: CALL_ID, from: CALLER, chatId: CALLER, status: 'reject', offline: false, date: new Date() },
    ]);

    expect(onCallOutcome).not.toHaveBeenCalled();
  });

  // A rejection issued through the API produces no inbound signal to observe, so it was the one
  // outcome never published — the very one the caller knows happened.
  it('publishes call.rejected when the call is rejected through the API', async () => {
    const onCallOutcome = jest.fn();
    const adapter = await ringing({ onCall: jest.fn(), onCallOutcome });

    await adapter.rejectCall(CALL_ID);

    expect(fakeSock.rejectCall).toHaveBeenCalledWith(CALL_ID, CALLER);
    expect(onCallOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ callId: CALL_ID, outcome: 'rejected', from: '628111@c.us' }),
    );
  });

  it('publishes nothing when the socket refuses the rejection', async () => {
    const onCallOutcome = jest.fn();
    const adapter = await ringing({ onCall: jest.fn(), onCallOutcome });
    fakeSock.rejectCall.mockRejectedValueOnce(new Error('socket closed'));

    await expect(adapter.rejectCall(CALL_ID)).rejects.toThrow('socket closed');
    expect(onCallOutcome).not.toHaveBeenCalled();
  });

  // A failed attempt leaves the call ringing and answers 503, which invites a retry: the retry must
  // still find the call rather than answer 404.
  it('keeps the call rejectable after the socket fails to reject it', async () => {
    const onCallOutcome = jest.fn();
    const adapter = await ringing({ onCall: jest.fn(), onCallOutcome });
    fakeSock.rejectCall.mockRejectedValueOnce(new Error('Connection Closed'));

    await expect(adapter.rejectCall(CALL_ID)).rejects.toThrow('Connection Closed');
    await adapter.rejectCall(CALL_ID);

    expect(fakeSock.rejectCall).toHaveBeenCalledTimes(2);
    expect(onCallOutcome).toHaveBeenCalledTimes(1);
    expect(onCallOutcome).toHaveBeenCalledWith(expect.objectContaining({ callId: CALL_ID, outcome: 'rejected' }));
  });

  it('does not replace a call that rang again while the failed rejection was pending', async () => {
    const adapter = await ringing({ onCall: jest.fn(), onCallOutcome: jest.fn() });
    let fail!: (err: Error) => void;
    fakeSock.rejectCall.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));

    const attempt = adapter.rejectCall(CALL_ID);
    // A new ring under the same id meanwhile owns the handle; the failed attempt must not replace it.
    fakeSock.fire('call', [
      {
        id: CALL_ID,
        from: '628222@s.whatsapp.net',
        chatId: '628222@s.whatsapp.net',
        status: 'offer',
        offline: false,
        date: new Date(),
      },
    ]);
    fail(new Error('Connection Closed'));
    await expect(attempt).rejects.toThrow('Connection Closed');

    await adapter.rejectCall(CALL_ID);
    expect(fakeSock.rejectCall).toHaveBeenLastCalledWith(CALL_ID, '628222@s.whatsapp.net');
  });

  // A teardown ends the socket, which fails the pending attempt; the handle died with the connection
  // and must not come back, or a retry after a restart would reject a call from the old connection.
  it.each([
    ['a disconnect', (adapter: BaileysAdapter) => adapter.disconnect()],
    [
      'a terminal close that keeps the socket',
      () =>
        fakeSock.fire('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 440 } } },
        }),
    ],
  ])('does not bring the call back when %s ends the pending rejection', async (_label, teardown) => {
    const adapter = await ringing({ onCall: jest.fn(), onCallOutcome: jest.fn(), onError: jest.fn() });
    let fail!: (err: Error) => void;
    fakeSock.rejectCall.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));

    const attempt = adapter.rejectCall(CALL_ID);
    await teardown(adapter);
    fail(new Error('Connection Closed'));
    await expect(attempt).rejects.toThrow('Connection Closed');

    await expect(adapter.rejectCall(CALL_ID)).rejects.toBeInstanceOf(CallNotFoundError);
    expect(fakeSock.rejectCall).toHaveBeenCalledTimes(1);
  });

  // WhatsApp replays signalling for calls that ended while the session was disconnected. Announcing
  // those would report last week's declined call as if it had just happened.
  it('drops an offline-replayed outcome', async () => {
    const onCallOutcome = jest.fn();
    await ringing({ onCall: jest.fn(), onCallOutcome });

    fakeSock.fire('call', [
      { id: CALL_ID, from: CALLER, chatId: CALLER, status: 'reject', offline: true, date: new Date() },
    ]);

    expect(onCallOutcome).not.toHaveBeenCalled();
  });

  // An outcome for a call this session never saw ring belongs to another device's conversation or
  // predates the connection, and carries no caller identity worth publishing.
  it('drops an outcome for a call that never rang here', async () => {
    const onCallOutcome = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({ onCall: jest.fn(), onCallOutcome }));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('call', [
      { id: 'UNKNOWN', from: CALLER, chatId: CALLER, status: 'reject', offline: false, date: new Date() },
    ]);

    expect(onCallOutcome).not.toHaveBeenCalled();
  });

  // The call is over, so the handle rejectCall would act on must go with it — otherwise a late
  // reject would be attempted against a dead call instead of reporting not-found.
  it('drops the live-call handle, so a later reject reports not-found', async () => {
    const adapter = await ringing({ onCall: jest.fn(), onCallOutcome: jest.fn() });

    fakeSock.fire('call', [
      { id: CALL_ID, from: CALLER, chatId: CALLER, status: 'accept', offline: false, date: new Date() },
    ]);

    await expect(adapter.rejectCall(CALL_ID)).rejects.toThrow(/CALL-1/);
  });
});

// `linkPreview: null` is Baileys' explicit "no preview". With the key absent it instead calls the
// configured generator, which in this project dynamically imports a package that is not installed —
// so suppressing also spares a failing import and a warn log on every URL-bearing send.
describe('BaileysAdapter link preview', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyAdapter = async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'M1' }, messageTimestamp: 1 });
    return adapter;
  };

  const sentContent = (): Record<string, unknown> =>
    (fakeSock.sendMessage.mock.calls[0] as [string, Record<string, unknown>])[1];

  it('sends the explicit null that suppresses the preview', async () => {
    const adapter = await readyAdapter();

    await adapter.sendTextMessage('628111@c.us', 'see https://example.com', undefined, { linkPreview: false });

    expect(sentContent().linkPreview).toBeNull();
  });

  // The key must be ABSENT, not undefined-valued: Baileys branches on `typeof urlInfo === 'undefined'`
  // to decide whether to generate, so either is equivalent — but leaving it out keeps the content
  // object identical to what a plain send has always produced.
  it('leaves the key out entirely when the preview is allowed', async () => {
    const adapter = await readyAdapter();

    await adapter.sendTextMessage('628111@c.us', 'see https://example.com', undefined, { linkPreview: true });

    expect(sentContent()).not.toHaveProperty('linkPreview');
  });

  // Previews are OPT-IN on this engine: generation means a blocking outbound fetch of the first URL before
  // the message can go out (a bulk campaign carrying a slow URL would stall on every message), and
  // the documented engine default is that Baileys builds none.
  it('suppresses generation for a plain send, and for a send that says nothing about previews', async () => {
    const adapter = await readyAdapter();

    await adapter.sendTextMessage('628111@c.us', 'hi');
    expect(sentContent().linkPreview).toBeNull();

    await adapter.sendTextMessage('628111@c.us', 'see https://example.com');
    expect(sentContent().linkPreview).toBeNull();
  });
});

// A caller-supplied preview short-circuits generation: with the key present Baileys never calls
// getUrlInfo, so the page is not fetched and a preview can be attached for a URL this server cannot reach.
describe('BaileysAdapter custom link preview', () => {
  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const readyAdapter = async () => {
    const adapter = newAdapter();
    await adapter.initialize(noopCallbacks({}));
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'M1' }, messageTimestamp: 1 });
    return adapter;
  };

  const sentContent = (): Record<string, unknown> =>
    (fakeSock.sendMessage.mock.calls[0] as [string, Record<string, unknown>])[1];

  it('maps the supplied metadata into the shape WhatsApp expects', async () => {
    const adapter = await readyAdapter();

    await adapter.sendTextMessage('628111@c.us', 'see https://example.com', undefined, {
      customPreview: { url: 'https://example.com', title: 'Example', description: 'A site' },
    });

    expect(sentContent().linkPreview).toEqual({
      'matched-text': 'https://example.com',
      'canonical-url': 'https://example.com',
      title: 'Example',
      description: 'A site',
    });
  });

  it('omits a description that was not supplied', async () => {
    const adapter = await readyAdapter();

    await adapter.sendTextMessage('628111@c.us', 'x', undefined, {
      customPreview: { url: 'https://example.com', title: 'Example' },
    });

    expect(sentContent().linkPreview).not.toHaveProperty('description');
  });

  describe('with an image', () => {
    const prepareWAMessageMedia = (): jest.Mock =>
      jest.requireMock<{ prepareWAMessageMedia: jest.Mock }>('@whiskeysockets/baileys').prepareWAMessageMedia;
    const uploaded = { url: 'https://mmg.whatsapp.net/t', jpegThumbnail: new Uint8Array([1, 2]) };

    beforeEach(() => {
      prepareWAMessageMedia().mockResolvedValue({ imageMessage: uploaded });
    });

    /** The bytes handed to Baileys for upload by the `call`th preview send. */
    const uploadedImage = (call = 0): Buffer =>
      (prepareWAMessageMedia().mock.calls[call] as [{ image: Buffer }])[0].image;

    const sendWithImage = async (adapter: BaileysAdapter, image: Buffer) =>
      adapter.sendTextMessage('628111@c.us', 'x', undefined, {
        customPreview: { url: 'https://example.com', title: 'Example', thumbnailBase64: image.toString('base64') },
      });

    it('uploads base64 bytes as the high-quality link thumbnail', async () => {
      const adapter = await readyAdapter();

      await adapter.sendTextMessage('628111@c.us', 'see https://example.com', undefined, {
        customPreview: { url: 'https://example.com', title: 'Example', thumbnailBase64: PNG_BYTES.toString('base64') },
      });

      expect(prepareWAMessageMedia()).toHaveBeenCalledWith(expect.anything(), {
        upload: fakeSock.waUploadToServer,
        mediaTypeOverride: 'thumbnail-link',
      });
      expect(sentContent().linkPreview).toMatchObject({
        title: 'Example',
        jpegThumbnail: Buffer.from([1, 2]),
        highQualityThumbnail: uploaded,
      });
      expect(loadRemoteMediaBuffer).not.toHaveBeenCalled();
    });

    // Baileys would fetch a URL with its own unguarded client, so only bytes reach it.
    it('fetches a URL through the guarded loader with the thumbnail cap', async () => {
      (loadRemoteMediaBuffer as jest.Mock).mockResolvedValueOnce({ data: PNG_BYTES, mimetype: 'image/png' });
      const adapter = await readyAdapter();

      await adapter.sendTextMessage('628111@c.us', 'x', undefined, {
        customPreview: { url: 'https://example.com', title: 'Example', thumbnailUrl: 'https://cdn.example/a.png' },
      });

      expect(loadRemoteMediaBuffer).toHaveBeenCalledWith('https://cdn.example/a.png', undefined, {
        maxBytes: 5 * 1024 * 1024,
      });
      expect(prepareWAMessageMedia()).toHaveBeenCalledTimes(1);
    });

    it('prefers base64 over a URL, as the media routes do', async () => {
      const adapter = await readyAdapter();

      await adapter.sendTextMessage('628111@c.us', 'x', undefined, {
        customPreview: {
          url: 'https://example.com',
          title: 'Example',
          thumbnailUrl: 'https://cdn.example/a.png',
          thumbnailBase64: PNG_BYTES.toString('base64'),
        },
      });

      expect(loadRemoteMediaBuffer).not.toHaveBeenCalled();
      expect(prepareWAMessageMedia()).toHaveBeenCalledTimes(1);
    });

    // Swallowing a refused fetch would hide a missing SSRF_ALLOWED_HOSTS entry behind a 200.
    it('fails the send when the image cannot be fetched', async () => {
      (loadRemoteMediaBuffer as jest.Mock).mockRejectedValueOnce(new BadRequestException('Media fetch failed'));
      const adapter = await readyAdapter();

      await expect(
        adapter.sendTextMessage('628111@c.us', 'x', undefined, {
          customPreview: { url: 'https://example.com', title: 'Example', thumbnailUrl: 'https://cdn.example/a.png' },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    it('refuses bytes that are no readable image with a 400 and sends nothing', async () => {
      const adapter = await readyAdapter();

      await expect(
        adapter.sendTextMessage('628111@c.us', 'x', undefined, {
          customPreview: {
            url: 'https://example.com',
            title: 'Example',
            thumbnailBase64: SVG_BYTES.toString('base64'),
          },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prepareWAMessageMedia()).not.toHaveBeenCalled();
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    // Baileys labels the upload image/jpeg whatever it is, and what it uploads is what every recipient
    // downloads, so the bytes are re-encoded to that type and size first.
    it('uploads a JPEG fitted inside 1280x1280, upright by its EXIF orientation and never enlarged', async () => {
      // Orientation 6 stores the picture on its side: shown upright it is 1000 wide and 2000 tall.
      const sideways = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#336699' } })
        .jpeg()
        .withMetadata({ orientation: 6 })
        .toBuffer();
      const adapter = await readyAdapter();

      await sendWithImage(adapter, sideways);
      await sendWithImage(adapter, PNG_BYTES);

      await expect(sharp(uploadedImage(0)).metadata()).resolves.toMatchObject({
        format: 'jpeg',
        width: 640,
        height: 1280,
      });
      await expect(sharp(uploadedImage(1)).metadata()).resolves.toMatchObject({ format: 'jpeg', width: 1, height: 1 });
    });

    it('turns transparency white, since a JPEG has none', async () => {
      const clear = await sharp({
        create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      })
        .png()
        .toBuffer();
      const adapter = await readyAdapter();

      await sendWithImage(adapter, clear);

      const pixel = await sharp(uploadedImage()).raw().toBuffer();
      expect([...pixel.subarray(0, 3)].every(channel => channel > 245)).toBe(true);
    });

    // The header read passes a file cut short; uploaded, it gave a 201 for a card with no picture.
    it('refuses a truncated image with a 400 and sends nothing', async () => {
      const full = await sharp({
        create: {
          width: 600,
          height: 300,
          channels: 3,
          background: '#000000',
          noise: { type: 'gaussian', mean: 128, sigma: 30 },
        },
      })
        .jpeg()
        .toBuffer();
      const adapter = await readyAdapter();

      await expect(sendWithImage(adapter, full.subarray(0, Math.floor(full.length / 3)))).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prepareWAMessageMedia()).not.toHaveBeenCalled();
      expect(fakeSock.sendMessage).not.toHaveBeenCalled();
    });

    // Each conversion holds a libuv threadpool worker, so a burst of previews shares the sticker slots.
    it('re-encodes at most two images at once and queues the rest', async () => {
      const pending: Array<(b: Buffer) => void> = [];
      const convert = jest
        .spyOn(sharp.prototype, 'toBuffer')
        .mockImplementation(() => new Promise<Buffer>(resolve => pending.push(resolve)));
      // The header read before each conversion runs on the libuv threadpool, so the calls arrive after real
      // I/O, not after a fixed number of turns: wait for them, then leave a queued third time to show up.
      const callsReach = async (count: number) => {
        const deadline = Date.now() + 5_000;
        while (convert.mock.calls.length < count) {
          if (Date.now() > deadline) throw new Error(`expected ${count} conversions, saw ${convert.mock.calls.length}`);
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      };

      try {
        const adapter = await readyAdapter();
        const sends = [1, 2, 3].map(() => sendWithImage(adapter, PNG_BYTES));
        await callsReach(2);
        expect(convert).toHaveBeenCalledTimes(2);

        pending.shift()!(PNG_BYTES);
        await callsReach(3);
        expect(convert).toHaveBeenCalledTimes(3);

        pending.splice(0).forEach(resolve => resolve(PNG_BYTES));
        await Promise.all(sends);
        expect(prepareWAMessageMedia()).toHaveBeenCalledTimes(3);
      } finally {
        convert.mockRestore();
      }
    });

    it('sends the preview without the image when the WhatsApp upload fails', async () => {
      prepareWAMessageMedia().mockRejectedValueOnce(new Error('upload failed'));
      const adapter = await readyAdapter();

      await adapter.sendTextMessage('628111@c.us', 'x', undefined, {
        customPreview: { url: 'https://example.com', title: 'Example', thumbnailBase64: PNG_BYTES.toString('base64') },
      });

      expect(sentContent().linkPreview).toEqual({
        'matched-text': 'https://example.com',
        'canonical-url': 'https://example.com',
        title: 'Example',
      });
    });
  });
});

/**
 * A status voice note differs from a status audio file by one flag, and Baileys applies no
 * validation: `{ audio, ptt }` is copied into the proto as given. So the shape of the content this
 * builds is the whole behaviour, and it is invisible at runtime — a wrong flag still sends.
 */
describe('BaileysAdapter voice status', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'S1' }, messageTimestamp: 1700000006 });
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('sends audio with ptt set, to the status broadcast, for exactly the recipients given', async () => {
    const adapter = await ready();

    await adapter.postVoiceStatus(
      { mimetype: 'audio/ogg; codecs=opus', data: Buffer.from('audio').toString('base64') },
      { recipients: ['628111@c.us'] },
    );

    const [chatId, content, options] = fakeSock.sendMessage.mock.calls[0] as [
      string,
      { audio?: unknown; ptt?: boolean; caption?: string },
      { statusJidList?: string[] },
    ];
    expect(chatId).toBe('status@broadcast');
    expect(content.ptt).toBe(true);
    expect(content.audio).toBeDefined();
    expect(options.statusJidList).toEqual(['628111@s.whatsapp.net']);
  });

  // Baileys reads the file itself, in this process, for whichever of the two the content leaves out.
  it('hands Baileys the duration and waveform read in the child, as a sent voice note does', async () => {
    const waveform = Uint8Array.from({ length: 64 }, (_, bar) => bar);
    (describeAudio as jest.Mock).mockResolvedValueOnce({ seconds: 4, waveform });
    const adapter = await ready();

    await adapter.postVoiceStatus(
      { mimetype: 'audio/ogg; codecs=opus', data: Buffer.from('audio').toString('base64') },
      { recipients: ['628111@c.us'] },
    );

    expect(describeAudio).toHaveBeenLastCalledWith(Buffer.from('audio'), true);
    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, { seconds?: number; waveform?: Uint8Array }];
    expect(content.seconds).toBe(4);
    expect(content.waveform).toBe(waveform);
  });

  // WhatsApp has nowhere to render a caption on a status voice note.
  it('carries no caption', async () => {
    const adapter = await ready();

    await adapter.postVoiceStatus(
      { mimetype: 'audio/ogg; codecs=opus', data: Buffer.from('audio').toString('base64'), caption: 'ignored' },
      { recipients: ['628111@c.us'], caption: 'also ignored' },
    );

    const [, content] = fakeSock.sendMessage.mock.calls[0] as [string, { caption?: string }];
    expect(content.caption).toBeUndefined();
  });

  // Baileys posts to exactly statusJidList, so an empty one would publish to nobody.
  it('still refuses an empty recipients list', async () => {
    const adapter = await ready();

    await expect(
      adapter.postVoiceStatus({ mimetype: 'audio/ogg; codecs=opus', data: 'QUJD' }, { recipients: [] }),
    ).rejects.toThrow(/recipients is required/);
  });
});

describe('BaileysAdapter keeps the message store in step with edits and deletes', () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const baileys = jest.requireMock('@whiskeysockets/baileys') as {
    getContentType: jest.Mock;
    normalizeMessageContent: jest.Mock;
    downloadMediaMessage: jest.Mock;
  };

  type StoredShape = { key: Record<string, unknown>; message: Record<string, unknown> | null };
  const PEER = '628111@s.whatsapp.net';
  const GROUP = '120363000@g.us';

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation((c: unknown) => c);
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'ENVELOPE', remoteJid: PEER, fromMe: true } });
  });

  const settle = () => new Promise(r => setImmediate(r));

  /** The change the adapter handed the store for `id`, applied to `stored`. */
  const changed = (id: string, stored: StoredShape): StoredShape | null => {
    const call = (fakeStore.update.mock.calls as Array<[string, string, (m: StoredShape) => StoredShape | null]>).find(
      c => c[1] === id,
    );
    if (!call) throw new Error(`no store update for ${id}`);
    expect(call[0]).toBe('db-uuid-1');
    return call[2](structuredClone(stored));
  };

  const fireProtocol = (key: Record<string, unknown>, protocolMessage: Record<string, unknown>) =>
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [{ key: { id: 'ENVELOPE_IN', ...key }, message: { protocolMessage }, messageTimestamp: 1700000100 }],
    });

  const loggerOf = (adapter: BaileysAdapter) =>
    (adapter as unknown as { logger: { warn: (m: string, ctx?: unknown) => void } }).logger;

  const started = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('writes an inbound edit into the stored copy, so a later quote carries the new text', async () => {
    await started();
    fireProtocol(
      { remoteJid: PEER, fromMe: false },
      { key: { id: 'ORIG' }, type: 14, editedMessage: { conversation: 'after the edit' } },
    );
    await settle();

    const stored = {
      key: { remoteJid: PEER, fromMe: false, id: 'ORIG' },
      message: { extendedTextMessage: { text: 'before the edit', matchedText: 'https://example.com' } },
    };
    expect(changed('ORIG', stored)?.message).toEqual({
      extendedTextMessage: { text: 'after the edit', matchedText: 'https://example.com' },
    });
  });

  it('edits only the caption of a stored photo, keeping the media', async () => {
    await started();
    fireProtocol(
      { remoteJid: PEER, fromMe: false },
      { key: { id: 'PHOTO' }, type: 14, editedMessage: { imageMessage: { caption: 'new caption' } } },
    );
    await settle();

    const stored = {
      key: { remoteJid: PEER, fromMe: false, id: 'PHOTO' },
      message: { imageMessage: { caption: 'old caption', url: 'https://mmg.example/x', mimetype: 'image/jpeg' } },
    };
    expect(changed('PHOTO', stored)?.message).toEqual({
      imageMessage: { caption: 'new caption', url: 'https://mmg.example/x', mimetype: 'image/jpeg' },
    });
  });

  it('ignores an edit from anyone but the author', async () => {
    await started();
    fireProtocol(
      { remoteJid: GROUP, participant: '628222@s.whatsapp.net', fromMe: false },
      { key: { id: 'THEIRS' }, type: 14, editedMessage: { conversation: 'spoofed' } },
    );
    await settle();

    const stored = {
      key: { remoteJid: GROUP, participant: '628111@s.whatsapp.net', fromMe: false, id: 'THEIRS' },
      message: { conversation: 'original' },
    };
    expect(changed('THEIRS', stored)).toBeNull();
  });

  it('empties the stored copy of a message deleted for everyone, keeping its key', async () => {
    await started();
    fireProtocol({ remoteJid: PEER, fromMe: false }, { key: { id: 'GONE' }, type: 0 });
    await settle();

    const stored = { key: { remoteJid: PEER, fromMe: false, id: 'GONE' }, message: { conversation: 'secret' } };
    expect(changed('GONE', stored)).toEqual({ key: stored.key, message: null });
  });

  it('empties an own message deleted from the phone', async () => {
    await started();
    fireProtocol({ remoteJid: PEER, fromMe: true }, { key: { id: 'MINE' }, type: 0 });
    await settle();

    const stored = { key: { remoteJid: PEER, fromMe: true, id: 'MINE' }, message: { conversation: 'oops' } };
    expect(changed('MINE', stored)?.message).toBeNull();
  });

  it('applies a group admin deleting another member message', async () => {
    await started();
    fireProtocol(
      { remoteJid: GROUP, participant: '628333@s.whatsapp.net', fromMe: false },
      { key: { id: 'G1' }, type: 0 },
    );
    await settle();

    const stored = {
      key: { remoteJid: GROUP, participant: '628111@s.whatsapp.net', fromMe: false, id: 'G1' },
      message: { conversation: 'removed by an admin' },
    };
    expect(changed('G1', stored)?.message).toBeNull();
  });

  it('ignores a 1:1 delete of an own message sent by the other side, and one from another chat', async () => {
    await started();
    fireProtocol({ remoteJid: PEER, fromMe: false }, { key: { id: 'MINE' }, type: 0 });
    // The same author, from another group: the author check and the group-delete allowance both pass,
    // so only the chat check refuses it.
    // An envelope has an id of its own, and two of them in flight never share one.
    fireProtocol(
      { id: 'ENVELOPE_OTHER', remoteJid: '120363999@g.us', participant: PEER, fromMe: false },
      { key: { id: 'OTHER' }, type: 0 },
    );
    await settle();

    expect(
      changed('MINE', { key: { remoteJid: PEER, fromMe: true, id: 'MINE' }, message: { conversation: 'x' } }),
    ).toBeNull();
    expect(
      changed('OTHER', {
        key: { remoteJid: GROUP, participant: PEER, fromMe: false, id: 'OTHER' },
        message: { conversation: 'y' },
      }),
    ).toBeNull();
  });

  it('applies a delete only after the original, still downloading its media, has been stored', async () => {
    let release!: () => void;
    baileys.downloadMediaMessage.mockReturnValueOnce(
      new Promise(resolve => {
        release = () => resolve(streamOf(Buffer.from('JPEG')));
      }),
    );
    await started();
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: PEER, fromMe: false, id: 'SLOW' },
          message: { imageMessage: { mimetype: 'image/jpeg', caption: 'about to be deleted' } },
          messageTimestamp: 1700000099,
        },
      ],
    });
    fireProtocol({ remoteJid: PEER, fromMe: false }, { key: { id: 'SLOW' }, type: 0 });
    await settle();
    // The delete has been seen, but writing it now would put it under the original's own write.
    expect(fakeStore.update).not.toHaveBeenCalled();

    release();
    for (let i = 0; i < 5; i++) await settle();

    expect(fakeStore.put).toHaveBeenCalledTimes(1);
    expect(fakeStore.update).toHaveBeenCalledTimes(1);
    expect(fakeStore.put.mock.invocationCallOrder[0]).toBeLessThan(fakeStore.update.mock.invocationCallOrder[0]);
  });

  it('waits for a first delivery still downloading when its repeat was stored first', async () => {
    let release!: () => void;
    baileys.downloadMediaMessage
      .mockReturnValueOnce(
        new Promise(resolve => {
          release = () => resolve(streamOf(Buffer.from('JPEG')));
        }),
      )
      .mockReturnValueOnce(Promise.resolve(streamOf(Buffer.from('JPEG'))));
    await started();
    const delivery = () => ({
      key: { remoteJid: PEER, fromMe: false, id: 'TWICE' },
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'about to be deleted' } },
      messageTimestamp: 1700000099,
    });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [delivery()] });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [delivery()] });
    for (let i = 0; i < 5; i++) await settle();
    expect(fakeStore.put).toHaveBeenCalledTimes(1); // the repeat, while the first is still downloading

    fireProtocol({ remoteJid: PEER, fromMe: false }, { key: { id: 'TWICE' }, type: 0 });
    await settle();
    expect(fakeStore.update).not.toHaveBeenCalled();

    release();
    for (let i = 0; i < 5; i++) await settle();
    expect(fakeStore.put).toHaveBeenCalledTimes(2);
    expect(fakeStore.update).toHaveBeenCalledTimes(1);
    expect(fakeStore.put.mock.invocationCallOrder[1]).toBeLessThan(fakeStore.update.mock.invocationCallOrder[0]);
  });

  // A message id names one message of one chat and one sender. A contact who knows the id of a message
  // the account is still downloading can send a text under it, and a delete after it: neither may take
  // the id from the first, nor have the delete judged against the key of the second.
  it('drops a delivery that reuses the id of a message still downloading under another sender', async () => {
    let release!: () => void;
    baileys.downloadMediaMessage.mockReturnValueOnce(
      new Promise(resolve => {
        release = () => resolve(streamOf(Buffer.from('JPEG')));
      }),
    );
    const onMessage = jest.fn();
    const onMessageCreate = jest.fn();
    const onMessageRevoked = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage, onMessageCreate, onMessageRevoked });
    fakeSock.fire('connection.update', { connection: 'open' });
    const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: PEER, fromMe: true, id: 'REUSED' },
          message: { imageMessage: { mimetype: 'image/jpeg', caption: 'sent from the phone' } },
          messageTimestamp: 1700000099,
        },
      ],
    });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: PEER, fromMe: false, id: 'REUSED' },
          message: { conversation: 'theirs' },
          messageTimestamp: 1700000100,
        },
      ],
    });
    fireProtocol({ remoteJid: PEER, fromMe: false }, { key: { id: 'REUSED' }, type: 0 });
    for (let i = 0; i < 5; i++) await settle();

    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageRevoked).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Dropping a message that reuses the id of one still being processed',
      expect.objectContaining({ msgId: 'REUSED' }),
    );

    release();
    for (let i = 0; i < 5; i++) await settle();
    expect(onMessageCreate).toHaveBeenCalledTimes(1);
    expect(onMessageCreate).toHaveBeenCalledWith(expect.objectContaining({ id: 'REUSED', fromMe: true }));
  });

  it.each([
    ['one-to-one chat', { remoteJid: PEER, fromMe: false }],
    ['member of the same group', { remoteJid: GROUP, fromMe: false, participant: '628333@s.whatsapp.net' }],
  ])('drops a reuse of the id of a group message still downloading from another %s', async (_name, key) => {
    let release!: () => void;
    baileys.downloadMediaMessage.mockReturnValueOnce(
      new Promise(resolve => {
        release = () => resolve(streamOf(Buffer.from('JPEG')));
      }),
    );
    const onMessage = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onMessage });
    fakeSock.fire('connection.update', { connection: 'open' });
    const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: GROUP, fromMe: false, participant: '628111@s.whatsapp.net', id: 'GROUPED' },
          message: { imageMessage: { mimetype: 'image/jpeg', caption: 'the original' } },
          messageTimestamp: 1700000099,
        },
      ],
    });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { ...key, id: 'GROUPED' }, message: { conversation: 'a reuse' }, messageTimestamp: 1700000100 },
      ],
    });
    for (let i = 0; i < 5; i++) await settle();

    expect(onMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Dropping a message that reuses the id of one still being processed',
      expect.objectContaining({ msgId: 'GROUPED' }),
    );

    release();
    for (let i = 0; i < 5; i++) await settle();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'GROUPED', body: 'the original' }));
  });

  it('still takes a repeat delivery of a message still downloading from the same chat and sender', async () => {
    let release!: () => void;
    baileys.downloadMediaMessage
      .mockReturnValueOnce(
        new Promise(resolve => {
          release = () => resolve(streamOf(Buffer.from('JPEG')));
        }),
      )
      .mockReturnValueOnce(Promise.resolve(streamOf(Buffer.from('JPEG'))));
    const warn = jest.spyOn(loggerOf(await started()), 'warn').mockImplementation(() => undefined);
    const delivery = () => ({
      key: { remoteJid: PEER, fromMe: false, id: 'SAME' },
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'twice' } },
      messageTimestamp: 1700000099,
    });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [delivery()] });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [delivery()] });
    for (let i = 0; i < 5; i++) await settle();
    release();
    for (let i = 0; i < 5; i++) await settle();

    expect(warn).not.toHaveBeenCalledWith(
      'Dropping a message that reuses the id of one still being processed',
      expect.anything(),
    );
    expect(fakeStore.put).toHaveBeenCalledTimes(2);
  });

  it('still takes a repeat delivery of an own message still downloading under the other id of its chat', async () => {
    let release!: () => void;
    baileys.downloadMediaMessage
      .mockReturnValueOnce(
        new Promise(resolve => {
          release = () => resolve(streamOf(Buffer.from('JPEG')));
        }),
      )
      .mockReturnValueOnce(Promise.resolve(streamOf(Buffer.from('JPEG'))));
    const warn = jest.spyOn(loggerOf(await started()), 'warn').mockImplementation(() => undefined);
    const delivery = (key: Record<string, unknown>) => ({
      key: { fromMe: true, id: 'OWN_TWICE', ...key },
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'typed on the phone' } },
      messageTimestamp: 1700000099,
    });
    // Typed on the phone in a chat addressed by lid there: Baileys files the account's own number beside it.
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [delivery({ remoteJid: '44556677@lid', remoteJidAlt: '628999@s.whatsapp.net' })],
    });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [delivery({ remoteJid: PEER })] });
    for (let i = 0; i < 5; i++) await settle();
    release();
    for (let i = 0; i < 5; i++) await settle();

    expect(warn).not.toHaveBeenCalledWith(
      'Dropping a message that reuses the id of one still being processed',
      expect.anything(),
    );
    expect(fakeStore.put).toHaveBeenCalledTimes(2);
  });

  it('still takes a repeat delivery of an own message under the lid of its chat after the one under its number', async () => {
    let release!: () => void;
    baileys.downloadMediaMessage
      .mockReturnValueOnce(
        new Promise(resolve => {
          release = () => resolve(streamOf(Buffer.from('JPEG')));
        }),
      )
      .mockReturnValueOnce(Promise.resolve(streamOf(Buffer.from('JPEG'))));
    const warn = jest.spyOn(loggerOf(await started()), 'warn').mockImplementation(() => undefined);
    const delivery = (key: Record<string, unknown>) => ({
      key: { fromMe: true, id: 'OWN_TWICE_REVERSED', ...key },
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'typed on the phone' } },
      messageTimestamp: 1700000099,
    });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [delivery({ remoteJid: PEER })] });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [delivery({ remoteJid: '44556677@lid', remoteJidAlt: '628999@s.whatsapp.net' })],
    });
    for (let i = 0; i < 5; i++) await settle();
    release();
    for (let i = 0; i < 5; i++) await settle();

    expect(warn).not.toHaveBeenCalledWith(
      'Dropping a message that reuses the id of one still being processed',
      expect.anything(),
    );
    expect(fakeStore.put).toHaveBeenCalledTimes(2);
  });

  const ownStored = {
    key: { id: 'TARGET', remoteJid: PEER, fromMe: true },
    message: { conversation: 'as sent' },
    messageTimestamp: `${SENT_AT}`,
  };

  it('empties the stored copy when the API deletes a message for everyone', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    const adapter = await started();
    await adapter.deleteMessage(PEER, 'TARGET', true);
    expect(changed('TARGET', ownStored)).toEqual({ ...ownStored, message: null });
  });

  it('still answers a delete for everyone when the store cannot record it', async () => {
    // The delete already reached WhatsApp; failing the request now would invite a retry of it.
    fakeStore.getMessage.mockResolvedValue(ownStored);
    fakeStore.update.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    const adapter = await started();
    const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
    await expect(adapter.deleteMessage(PEER, 'TARGET', true)).resolves.toEqual({ engineChatId: '628111@c.us' });
    expect(warn).toHaveBeenCalledWith(
      'Failed to apply an edit or delete to the message store',
      expect.objectContaining({ msgId: 'TARGET', error: 'SQLITE_BUSY: database is locked' }),
    );
  });

  it('refuses a message the API deleted for everyone even when the store could not record the delete', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    fakeStore.update.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    const adapter = await started();
    jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
    await adapter.deleteMessage(PEER, 'TARGET', true);
    fakeSock.sendMessage.mockClear();

    await expect(adapter.replyToMessage(PEER, 'TARGET', 'quoting it')).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('logs rather than drops an inbound delete the store cannot record', async () => {
    fakeStore.update.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    const adapter = await started();
    const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
    fireProtocol({ remoteJid: PEER, fromMe: false }, { key: { id: 'GONE' }, type: 0 });
    await settle();
    expect(fakeStore.update).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Failed to apply an edit or delete to the message store',
      expect.objectContaining({ msgId: 'GONE', error: 'SQLITE_BUSY: database is locked' }),
    );
  });

  it('writes an API edit into the stored copy before answering', async () => {
    fakeStore.getMessage.mockResolvedValue(ownStored);
    const adapter = await started();
    await adapter.editMessage(PEER, 'TARGET', 'edited body');
    expect(changed('TARGET', ownStored)?.message).toEqual({ conversation: 'edited body' });
  });

  it.each([
    ['replyToMessage', (a: BaileysAdapter) => a.replyToMessage(PEER, 'TARGET', 'quoting it')],
    [
      'a quoted send',
      (a: BaileysAdapter) =>
        a.sendImageMessage(PEER, { mimetype: 'image/png', data: PNG_BYTES, quotedMessageId: 'TARGET' }),
    ],
    ['forwardMessage', (a: BaileysAdapter) => a.forwardMessage(PEER, '628555@c.us', 'TARGET')],
    ['reactToMessage', (a: BaileysAdapter) => a.reactToMessage(PEER, 'TARGET', '👍')],
    ['editMessage', (a: BaileysAdapter) => a.editMessage(PEER, 'TARGET', 'x')],
  ])('%s refuses a message deleted for everyone as not found', async (_name, call) => {
    fakeStore.getMessage.mockResolvedValue({ ...ownStored, message: null });
    const adapter = await started();
    await expect(call(adapter)).rejects.toBeInstanceOf(MessageNotFoundError);
    expect(fakeSock.sendMessage).not.toHaveBeenCalled();
  });

  it('still deletes for me a message already deleted for everyone', async () => {
    fakeStore.getMessage.mockResolvedValue({ ...ownStored, message: null });
    const adapter = await started();
    await adapter.deleteMessage(PEER, 'TARGET', false);
    expect(fakeSock.chatModify).toHaveBeenCalledWith(
      { deleteForMe: { deleteMedia: true, key: ownStored.key, timestamp: SENT_AT } },
      PEER,
    );
  });

  // An id names one message of one chat. A delivery that reuses the id of a message the account holds
  // only in its messages table (history-synced, or older than the store's cap) finds nothing in the store,
  // so its copy is stored under that id before the session finds the table already has the id. The
  // session says so through the outcome of onMessage, and the copy must not outlive it: the real
  // author's later edit, delete or reaction would be judged against the wrong chat and dropped.
  describe('a delivery that reuses the id of another message', () => {
    type Copy = { key: { id: string; remoteJid: string; participant?: string; fromMe?: boolean } };
    const OTHER = '628222@s.whatsapp.net';
    const dropped = 'Dropping an edit, revoke or reaction aimed at a message from another chat or author';
    const copies = new Map<string, Copy>();

    beforeEach(() => {
      copies.clear();
      fakeStore.put.mockReset().mockImplementation((_session: string, msg: Copy) => {
        copies.set(msg.key.id, structuredClone(msg));
        return Promise.resolve();
      });
      fakeStore.getMessage.mockImplementation((_session: string, id: string) =>
        Promise.resolve(structuredClone(copies.get(id) ?? null)),
      );
      fakeStore.update
        .mockReset()
        .mockImplementation((_session: string, id: string, change: (m: Copy) => Copy | null) => {
          const held = copies.get(id);
          const next = held && change(structuredClone(held));
          if (next) copies.set(id, next);
          return Promise.resolve();
        });
      fakeStore.remove.mockReset().mockImplementation((_session: string, id: string, accept: (m: Copy) => boolean) => {
        const held = copies.get(id);
        if (held && accept(structuredClone(held))) copies.delete(id);
        return Promise.resolve();
      });
    });

    afterEach(() => {
      fakeStore.put.mockReset().mockResolvedValue(undefined);
      fakeStore.update.mockReset().mockResolvedValue(undefined);
      fakeStore.remove.mockReset().mockResolvedValue(undefined);
    });

    /** An outcome the test settles itself, so it decides when the session answers. */
    const answer = () => {
      let resolve!: (outcome: InboundOutcome | undefined) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<InboundOutcome | undefined>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const startWith = async (callbacks: Partial<EngineEventCallbacks>): Promise<BaileysAdapter> => {
      const adapter = newAdapter();
      await adapter.initialize(callbacks);
      fakeSock.fire('connection.update', { connection: 'open' });
      return adapter;
    };

    /** The reusing delivery: a text from another one-to-one chat, under the id of the real message. */
    const deliverReuse = (key: Record<string, unknown> = { remoteJid: OTHER, fromMe: false }) =>
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'REUSED', ...key }, message: { conversation: 'late' }, messageTimestamp: 1700000100 }],
      });

    const settleAll = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) await settle();
    };

    const realEdit = () =>
      fireProtocol(
        { id: 'EDIT_ENV', remoteJid: PEER, fromMe: false },
        { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: 'the real edit' } },
      );

    it('removes its own copy once the session says the id belongs to another message', async () => {
      const answered = answer();
      const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })) });
      const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
      deliverReuse();
      await settleAll();
      expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);

      answered.resolve({ conflict: true });
      await settleAll();

      expect(fakeStore.remove).toHaveBeenCalledWith('db-uuid-1', 'REUSED', expect.any(Function));
      expect(copies.has('REUSED')).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'Dropping the stored copy of a message that reuses the id of another message',
        expect.objectContaining({ msgId: 'REUSED', remoteJid: OTHER }),
      );
    });

    it('takes the real message edit, delete and reaction that follow, judged against nothing wrong', async () => {
      const onMessageEdited = jest.fn();
      const onMessageRevoked = jest.fn();
      const onMessageReaction = jest.fn();
      await startWith({
        onMessage: jest.fn(() => ({ settled: Promise.resolve({ conflict: true }) })),
        onMessageEdited,
        onMessageRevoked,
        onMessageReaction,
      });
      deliverReuse();
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);

      realEdit();
      fireProtocol({ id: 'REVOKE_ENV', remoteJid: PEER, fromMe: false }, { key: { id: 'REUSED' }, type: 0 });
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: 'REACT_ENV', remoteJid: PEER, fromMe: false },
            message: { reactionMessage: { key: { id: 'REUSED' }, text: '👍' } },
            messageTimestamp: 1700000101,
          },
        ],
      });
      await settleAll();

      expect(onMessageEdited).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
      expect(onMessageRevoked).toHaveBeenCalledWith(expect.objectContaining({ id: 'REUSED', chatId: '628111@c.us' }), {
        fromMe: false,
      });
      expect(onMessageReaction).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
    });

    it.each([
      ['says nothing', undefined],
      ['reports no conflict', {}],
      ['reports an explicit no', { conflict: false }],
    ])('keeps its copy when the session %s, and keeps judging a change against it', async (_name, outcome) => {
      const onMessageEdited = jest.fn();
      const adapter = await startWith({
        onMessage: jest.fn(() => ({ settled: Promise.resolve(outcome) })),
        onMessageEdited,
      });
      const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
      deliverReuse();
      await settleAll();

      expect(fakeStore.remove).not.toHaveBeenCalled();
      expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);

      // Nothing proved the stored copy is another message's, so the edit from the other chat is foreign to it.
      realEdit();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Dropping an edit, revoke or reaction aimed at a message from another chat or author',
        expect.objectContaining({ targetId: 'REUSED' }),
      );
    });

    it('removes a copy only while it still carries the key of the delivery that stored it', async () => {
      const answered = answer();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })) });
      deliverReuse({ remoteJid: '120363000@g.us', participant: OTHER, fromMe: false });
      await settleAll();
      answered.resolve({ conflict: true });
      await settleAll();
      const accept = (fakeStore.remove.mock.calls[0] as [string, string, (m: Copy) => boolean])[2];

      const group = '120363000@g.us';
      expect(accept({ key: { id: 'REUSED', remoteJid: group, participant: OTHER, fromMe: false } })).toBe(true);
      expect(accept({ key: { id: 'REUSED', remoteJid: group, participant: OTHER } })).toBe(true); // fromMe left out
      expect(accept({ key: { id: 'REUSED', remoteJid: PEER, participant: OTHER, fromMe: false } })).toBe(false);
      expect(accept({ key: { id: 'REUSED', remoteJid: group, participant: PEER, fromMe: false } })).toBe(false);
      expect(accept({ key: { id: 'REUSED', remoteJid: group, participant: OTHER, fromMe: true } })).toBe(false);
      expect(accept({ key: { id: 'REUSED', remoteJid: group, fromMe: false } })).toBe(false);
    });

    it('leaves a copy another write replaced meanwhile', async () => {
      const answered = answer();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })) });
      deliverReuse();
      await settleAll();
      // The real message's own copy took the id's place before the session answered.
      copies.set('REUSED', { key: { id: 'REUSED', remoteJid: PEER, fromMe: false } });

      answered.resolve({ conflict: true });
      await settleAll();

      expect(fakeStore.remove).toHaveBeenCalledTimes(1);
      expect(copies.get('REUSED')?.key.remoteJid).toBe(PEER);
    });

    it('judges a change aimed at a status post by its copy, which the session does not hold, and still removes it', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
      deliverReuse({ remoteJid: 'status@broadcast', participant: OTHER, fromMe: false });
      await settleAll();
      expect(copies.get('REUSED')?.key.remoteJid).toBe('status@broadcast');

      realEdit();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Dropping an edit, revoke or reaction aimed at a message from another chat or author',
        expect.objectContaining({ targetId: 'REUSED' }),
      );

      answered.resolve({ conflict: true });
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);
    });

    it('holds the real edit while the session has not answered, and hands it on once the copy is removed', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      deliverReuse();
      await settleAll();

      // The edit reads as foreign to the stored copy, which is the delivery the session has yet to judge.
      realEdit();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();
      expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);

      answered.resolve({ conflict: true });
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);
      expect(onMessageEdited).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
      expect(fakeStore.remove.mock.invocationCallOrder[0]).toBeLessThan(onMessageEdited.mock.invocationCallOrder[0]);
    });

    // The read of the real edit runs on the store's clock, not the session's: it can begin under the hold and
    // return the copy only after the answer removed it and ended the hold.
    it('hands the real edit to the session when its store read outlasts the hold it began under', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      deliverReuse();
      await settleAll();

      let openGate!: () => void;
      const gate = new Promise<void>(resolve => (openGate = resolve));
      fakeStore.getMessage.mockImplementationOnce(async (_session: string, id: string) => {
        const seen = structuredClone(copies.get(id) ?? null);
        await gate;
        return seen;
      });
      realEdit();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();

      answered.resolve({ conflict: true });
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);

      openGate();
      await settleAll();
      expect(onMessageEdited).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
    });

    it('holds the real edit until the answer when its store read began before the delivery was stored', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });

      let reading = false;
      let openGate!: () => void;
      const gate = new Promise<void>(resolve => (openGate = resolve));
      fakeStore.getMessage.mockImplementationOnce(async (_session: string, id: string) => {
        reading = true;
        await gate;
        return structuredClone(copies.get(id) ?? null);
      });
      realEdit();
      await settleAll();
      expect(reading).toBe(true);

      deliverReuse();
      await settleAll();
      expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);

      openGate();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();

      answered.resolve({ conflict: true });
      await settleAll();
      expect(onMessageEdited).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
    });

    it('reads again when the copy it returned was removed after the hold it began under had ended', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });

      // The read starts before the delivery is stored, sees its copy, and returns only after the answer
      // has removed that copy and ended the hold.
      let stored!: () => void;
      const copyStored = new Promise<void>(resolve => (stored = resolve));
      let openGate!: () => void;
      const gate = new Promise<void>(resolve => (openGate = resolve));
      fakeStore.getMessage.mockImplementationOnce(async (_session: string, id: string) => {
        await copyStored;
        const seen = structuredClone(copies.get(id) ?? null);
        await gate;
        return seen;
      });
      realEdit();
      await settleAll();

      deliverReuse();
      await settleAll();
      expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);
      stored();
      await settleAll();

      answered.resolve({ conflict: true });
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);

      openGate();
      await settleAll();
      expect(onMessageEdited).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
    });

    it('still drops a change from a third chat when the answer is no conflict and its read began under the hold', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      deliverReuse();
      await settleAll();

      let openGate!: () => void;
      const gate = new Promise<void>(resolve => (openGate = resolve));
      fakeStore.getMessage.mockImplementationOnce(async (_session: string, id: string) => {
        const seen = structuredClone(copies.get(id) ?? null);
        await gate;
        return seen;
      });
      fireProtocol(
        { id: 'FORGED_ENV', remoteJid: '628333@s.whatsapp.net', fromMe: false },
        { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: 'forged' } },
      );
      await settleAll();

      answered.resolve({ conflict: false });
      await settleAll();
      expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);

      openGate();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();
    });

    it('keeps a change held until the removal of the copy has run', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      deliverReuse();
      await settleAll();

      // The delete is queued behind other writes of the id and has not run when the answer comes.
      let runRemoval!: () => void;
      const removalQueued = new Promise<void>(resolve => (runRemoval = resolve));
      fakeStore.remove.mockImplementationOnce(async (_session: string, id: string) => {
        await removalQueued;
        copies.delete(id);
      });
      answered.resolve({ conflict: true });
      await settleAll();
      expect(copies.has('REUSED')).toBe(true);

      realEdit();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();
      runRemoval();
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);
      expect(onMessageEdited).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'REUSED', chatId: '628111@c.us' }),
      );
    });

    it('applies the edit of the delivery itself to its copy before the answer, and still removes it', async () => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      deliverReuse();
      await settleAll();

      fireProtocol(
        { id: 'OWN_EDIT_ENV', remoteJid: OTHER, fromMe: false },
        { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: 'late, edited' } },
      );
      await settleAll();
      expect(fakeStore.update).toHaveBeenCalledWith('db-uuid-1', 'REUSED', expect.any(Function));
      expect(onMessageEdited).toHaveBeenCalledTimes(1);

      answered.resolve({ conflict: true });
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);
    });

    it('judges a change against the copy once every delivery of the id has been answered', async () => {
      const first = answer();
      const second = answer();
      const outcomes = [first.promise, second.promise];
      const onMessageEdited = jest.fn();
      const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: outcomes.shift()! })), onMessageEdited });
      const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
      // Both pass the repeat check before either is stored, as a repeat sent while the first is processed does.
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [1, 2].map(() => ({
          key: { id: 'REUSED', remoteJid: OTHER, fromMe: false },
          message: { conversation: 'late' },
          messageTimestamp: 1700000100,
        })),
      });
      await settleAll();
      expect(fakeStore.put).toHaveBeenCalledTimes(2);

      first.resolve(undefined);
      await settleAll();
      realEdit();
      await settleAll();
      // The second delivery is still unanswered, so the copy cannot judge the change yet.
      expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

      second.resolve(undefined);
      await settleAll();
      expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));
      realEdit();
      await settleAll();
      expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(2);
      expect(onMessageEdited).not.toHaveBeenCalled();
    });

    // The reusing delivery is not stored, and its receipt does not exist, until its processing (the limiter
    // queue, the repeat check, a media download) is over. A change that arrives meanwhile can only be judged
    // against the key the delivery arrived under, which says nothing of which message the id names. It waits
    // for the delivery, and then for the session's answer, and is judged once those are in.
    describe('a change that arrives while the delivery is still being processed', () => {
      const THIRD = '628333@s.whatsapp.net';
      const WAIT_MS = 3 * 30_000;
      type Kind = 'edit' | 'delete' | 'reaction';
      const kinds: Kind[] = ['edit', 'delete', 'reaction'];

      /**
       * Holds the reads of the store the given calls make (counted from 1, in the order they are made), each
       * answering what the copy was when it began. The first read is the delivery's repeat check.
       */
      const holdReads = (indexes: number[]): ((index: number) => void) => {
        const opens = new Map<number, () => void>();
        const gates = new Map<number, Promise<void>>();
        for (const index of indexes) gates.set(index, new Promise<void>(resolve => opens.set(index, resolve)));
        let call = 0;
        fakeStore.getMessage.mockImplementation(async (_session: string, id: string) => {
          const seen = structuredClone(copies.get(id) ?? null);
          await gates.get(++call);
          return seen;
        });
        return index => opens.get(index)!();
      };

      const changeFrom = (kind: Kind, remoteJid: string): void => {
        const key = { id: 'CHANGE_ENV', remoteJid, fromMe: false };
        if (kind === 'edit') {
          fireProtocol(key, { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: 'the real edit' } });
        } else if (kind === 'delete') {
          fireProtocol(key, { key: { id: 'REUSED' }, type: 0 });
        } else {
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key,
                message: { reactionMessage: { key: { id: 'REUSED' }, text: '👍' } },
                messageTimestamp: 1700000101,
              },
            ],
          });
        }
      };

      const sessionCallbacks = () => ({
        onMessageEdited: jest.fn(),
        onMessageRevoked: jest.fn(),
        onMessageReaction: jest.fn(),
      });
      const handedOn = (callbacks: ReturnType<typeof sessionCallbacks>, kind: Kind): jest.Mock =>
        ({
          edit: callbacks.onMessageEdited,
          delete: callbacks.onMessageRevoked,
          reaction: callbacks.onMessageReaction,
        })[kind];

      it.each(kinds)('holds a real %s until the delivery is stored and answered, then hands it on', async kind => {
        const answered = answer();
        const callbacks = sessionCallbacks();
        const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), ...callbacks });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        const open = holdReads([1]);
        deliverReuse();
        await settleAll();
        expect(copies.has('REUSED')).toBe(false);

        changeFrom(kind, PEER);
        await settleAll();
        expect(handedOn(callbacks, kind)).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

        open(1);
        await settleAll();
        expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);
        // The delivery's copy stands in for a message the session may hold under another chat.
        expect(handedOn(callbacks, kind)).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

        answered.resolve({ conflict: true });
        await settleAll();
        expect(copies.has('REUSED')).toBe(false);
        expect(handedOn(callbacks, kind)).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());
      });

      it.each(kinds)('lands a real %s when the session reports the conflict before it is judged again', async kind => {
        const answered = answer();
        const callbacks = sessionCallbacks();
        const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), ...callbacks });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        // The change's second read, made once the delivery is stored, still sees the copy the answer removes.
        const open = holdReads([1, 3]);
        deliverReuse();
        await settleAll();
        changeFrom(kind, PEER);
        await settleAll();
        open(1);
        await settleAll();
        expect(handedOn(callbacks, kind)).not.toHaveBeenCalled();

        answered.resolve({ conflict: true });
        await settleAll();
        expect(copies.has('REUSED')).toBe(false);
        open(3);
        await settleAll();

        expect(handedOn(callbacks, kind)).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());
      });

      it.each(kinds.flatMap(kind => [PEER, THIRD].map(from => [kind, from] as const)))(
        'drops a %s from %s once the delivery is stored and the session found it was the message',
        async (kind, from) => {
          const answered = answer();
          const callbacks = sessionCallbacks();
          const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), ...callbacks });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          const open = holdReads([1, 3]);
          deliverReuse();
          await settleAll();
          changeFrom(kind, from);
          await settleAll();
          open(1);
          await settleAll();

          // The answer comes before the change is judged against the stored copy again.
          answered.resolve({ conflict: false });
          await settleAll();
          open(3);
          await settleAll();

          expect(handedOn(callbacks, kind)).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));
          expect(copies.get('REUSED')?.key.remoteJid).toBe(OTHER);
        },
      );

      // The copy that is removed was the delivery's, so nothing the adapter holds names the message: the change
      // goes to the session, which judges it by its row. A copy that stays is the message, and the change is
      // foreign to it.
      it.each(kinds.flatMap(kind => [true, false].map(conflict => [kind, conflict] as const)))(
        'holds the %s from a third chat until the session answers (delivery conflicts: %s)',
        async (kind, conflict) => {
          const callbacks = sessionCallbacks();
          const answered = answer();
          const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), ...callbacks });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          const open = holdReads([1]);
          deliverReuse();
          await settleAll();
          changeFrom(kind, THIRD);
          await settleAll();
          open(1);
          await settleAll();
          expect(handedOn(callbacks, kind)).not.toHaveBeenCalled();
          expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

          answered.resolve({ conflict });
          await settleAll();
          expect(handedOn(callbacks, kind)).toHaveBeenCalledTimes(conflict ? 1 : 0);
          expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(conflict ? 0 : 1);
        },
      );

      // A copy removed under another id says nothing of the delivery this change waited for: it was never
      // reported as a conflict, so its key still names what the change is judged against.
      it.each([
        ['succeeds', undefined],
        ['fails', new Error('db locked')],
      ])(
        'keeps a forged change from a third chat held when a copy of another id is removed (%s)',
        async (_, failure) => {
          const answered = answer();
          const callbacks = sessionCallbacks();
          const adapter = await startWith({
            onMessage: jest.fn((message: IncomingMessage) => ({
              settled: message.id === 'REUSED' ? answered.promise : Promise.resolve({ conflict: true }),
            })),
            ...callbacks,
          });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          // The store keeps nothing, so only the key the delivery arrived under can judge the change.
          fakeStore.put.mockRejectedValue(new Error('db locked'));
          if (failure) fakeStore.remove.mockRejectedValue(failure);
          const open = holdReads([1]);
          deliverReuse();
          await settleAll();
          changeFrom('edit', THIRD);
          await settleAll();

          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'UNRELATED', remoteJid: OTHER, fromMe: false },
                message: { conversation: 'another one' },
                messageTimestamp: 1700000102,
              },
            ],
          });
          await settleAll();
          expect(fakeStore.remove).toHaveBeenCalledWith('db-uuid-1', 'UNRELATED', expect.any(Function));

          open(1);
          await settleAll();
          expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
          expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

          answered.resolve({ conflict: false });
          await settleAll();
          expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));
        },
      );

      // The conflict that was reported is the delivery's own: its copy was never stored, so a removal that
      // fails still says the key it arrived under does not name the message.
      it('hands the real change on when the removal of the copy of the delivery itself fails', async () => {
        const callbacks = sessionCallbacks();
        const adapter = await startWith({
          onMessage: jest.fn(() => ({ settled: Promise.resolve({ conflict: true }) })),
          ...callbacks,
        });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        fakeStore.put.mockRejectedValue(new Error('db locked'));
        fakeStore.remove.mockRejectedValue(new Error('db locked'));
        const open = holdReads([1]);
        deliverReuse();
        await settleAll();
        changeFrom('edit', PEER);
        await settleAll();
        expect(callbacks.onMessageEdited).not.toHaveBeenCalled();

        open(1);
        await settleAll();
        expect(callbacks.onMessageEdited).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());
      });

      it('does not hold an edit from the chat the delivery arrived in for the answer', async () => {
        const callbacks = sessionCallbacks();
        await startWith({ onMessage: jest.fn(() => ({ settled: answer().promise })), ...callbacks });
        const open = holdReads([1]);
        deliverReuse();
        await settleAll();

        fireProtocol(
          { id: 'OWN_EDIT_ENV', remoteJid: OTHER, fromMe: false },
          { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: 'late, edited' } },
        );
        await settleAll();
        // It follows the delivery's emit, which the answer of the session does not hold up.
        expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
        open(1);
        await settleAll();

        expect(callbacks.onMessageEdited).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['a status post', { remoteJid: 'status@broadcast', participant: OTHER, fromMe: false }],
        ['a message the account sent', { remoteJid: OTHER, fromMe: true }],
      ])('judges a change at once against %s still being processed, as no answer can come for it', async (_, key) => {
        const callbacks = sessionCallbacks();
        const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answer().promise })), ...callbacks });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        holdReads([1]);
        deliverReuse(key);
        await settleAll();

        changeFrom('edit', PEER);
        await settleAll();

        expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));
      });

      it.each(kinds)(
        'gives up its place in the chat order while a %s waits, as no change is ever announced there',
        async kind => {
          const ticket = () => ({
            reserve: jest.fn(() => false),
            holdUntil: jest.fn(),
            drop: jest.fn(),
            revoked: false,
          });
          const delivery = ticket();
          const change = ticket();
          const tickets = [delivery, change];
          const adapter = await startWith({
            admitInbound: jest.fn(() => tickets.shift()),
            onMessage: jest.fn(() => ({ settled: answer().promise })),
            ...sessionCallbacks(),
          });
          const open = holdReads([1]);
          deliverReuse();
          await settleAll();
          changeFrom(kind, PEER);
          await settleAll();

          expect(change.drop).toHaveBeenCalledTimes(1);
          expect(delivery.drop).not.toHaveBeenCalled();
          open(1);
          await settleAll();
          // The answer never comes, so the change stays parked for five minutes unless a teardown lets it go.
          await adapter.disconnect();
        },
      );

      describe('that does not finish', () => {
        beforeEach(() => {
          jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        });

        afterEach(() => {
          jest.useRealTimers();
        });

        it('drops the change after three download deadlines, and nothing waits on the delivery then', async () => {
          const callbacks = sessionCallbacks();
          const adapter = await startWith({
            onMessage: jest.fn(() => ({ settled: answer().promise })),
            ...callbacks,
          });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          const idle = jest.getTimerCount();
          const open = holdReads([1]);
          deliverReuse();
          await settleAll();
          realEdit();
          await settleAll();

          jest.advanceTimersByTime(WAIT_MS - 1);
          await settleAll();
          expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

          jest.advanceTimersByTime(1);
          await settleAll();
          expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));
          expect(callbacks.onMessageEdited).not.toHaveBeenCalled();

          // The delivery finishes after all, and its timer for the change is already gone.
          open(1);
          await settleAll();
          expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
          expect(jest.getTimerCount()).toBe(idle + 1); // the delivery's own hold on its answer
        });

        it('parks only so many changes, judging the rest at once, and frees every timer', async () => {
          const limit = (BaileysEvents as unknown as { CHANGES_PARKED_LIMIT: number }).CHANGES_PARKED_LIMIT;
          const callbacks = sessionCallbacks();
          const answered = answer();
          const adapter = await startWith({
            onMessage: jest.fn(() => ({ settled: answered.promise })),
            ...callbacks,
          });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          const idle = jest.getTimerCount();
          const open = holdReads([1]);
          deliverReuse();
          await settleAll();

          const flood = limit + 6;
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: Array.from({ length: flood }, (_, i) => ({
              key: { id: `FLOOD_${i}`, remoteJid: PEER, fromMe: false },
              message: {
                protocolMessage: { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: `edit ${i}` } },
              },
              messageTimestamp: 1700000100,
            })),
          });
          await settleAll();
          expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(6);
          expect(jest.getTimerCount() - idle).toBe(limit);

          // The delivery is stored and waits for its answer: the parked changes wait for that too.
          open(1);
          await settleAll();
          expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
          expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(6);

          answered.resolve({ conflict: true });
          await settleAll();
          expect(callbacks.onMessageEdited).toHaveBeenCalledTimes(limit);
          expect(jest.getTimerCount()).toBe(idle);
        });

        it('parks only so many changes on an answer, dropping the rest at once, and frees every timer', async () => {
          const limit = (BaileysEvents as unknown as { CHANGES_PARKED_LIMIT: number }).CHANGES_PARKED_LIMIT;
          const callbacks = sessionCallbacks();
          const answered = answer();
          const adapter = await startWith({
            onMessage: jest.fn(() => ({ settled: answered.promise })),
            ...callbacks,
          });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          deliverReuse();
          await settleAll();
          const idle = jest.getTimerCount();

          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: Array.from({ length: limit + 6 }, (_, i) => ({
              key: { id: `FLOOD_${i}`, remoteJid: PEER, fromMe: false },
              message: {
                protocolMessage: { key: { id: 'REUSED' }, type: 14, editedMessage: { conversation: `edit ${i}` } },
              },
              messageTimestamp: 1700000100,
            })),
          });
          await settleAll();
          // Never handed on unjudged: what cannot wait is dropped.
          expect(callbacks.onMessageEdited).not.toHaveBeenCalled();
          expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(6);
          expect(jest.getTimerCount() - idle).toBe(limit);

          answered.resolve({ conflict: true });
          await settleAll();
          expect(callbacks.onMessageEdited).toHaveBeenCalledTimes(limit);
          expect(jest.getTimerCount()).toBe(idle - 1); // the delivery's own hold is gone too
        });
      });
    });

    // The adapter acts on a change itself before the session judges it: the chat preview, the record of a
    // delete, the stored copy and the callbacks. A change that reads as foreign to the copy it names must not
    // do any of that while the session has not said whether the copy is the message.
    describe('a forged change aimed at a delivery whose answer is pending', () => {
      const GROUP = '120363000@g.us';
      const MEMBER_1 = '628222@s.whatsapp.net';
      const MEMBER_2 = '628333@s.whatsapp.net';
      const outcomes: Array<[string, InboundOutcome | undefined]> = [
        ['the session finds no conflict', { conflict: false }],
        ['the session says nothing', undefined],
      ];

      const preview = async (adapter: BaileysAdapter, chat: string): Promise<string | undefined> =>
        (await adapter.getChats()).find(c => c.id === chat)?.lastMessage;

      const receive = (id: string, key: Record<string, unknown>): void => {
        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: [
            {
              key: { id, fromMe: false, ...key },
              message: { conversation: 'original text' },
              messageTimestamp: 1700000100,
            },
          ],
        });
      };

      it.each(outcomes)(
        "keeps a group message's preview and callbacks clear of another member's edit while it waits and after it, when %s",
        async (_, outcome) => {
          const answered = answer();
          const onMessageEdited = jest.fn();
          const adapter = await startWith({
            onMessage: jest.fn(() => ({ settled: answered.promise })),
            onMessageEdited,
          });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          fakeSock.fire('chats.upsert', [{ id: GROUP, name: 'Team' }]);
          receive('GRP1', { remoteJid: GROUP, participant: MEMBER_1 });
          await settleAll();
          expect(await preview(adapter, GROUP)).toBe('original text');

          fireProtocol(
            { id: 'EDIT_P2', remoteJid: GROUP, participant: MEMBER_2, fromMe: false },
            { key: { id: 'GRP1' }, type: 14, editedMessage: { conversation: 'FORGED BY P2' } },
          );
          await settleAll();
          expect(await preview(adapter, GROUP)).toBe('original text');
          expect(onMessageEdited).not.toHaveBeenCalled();

          answered.resolve(outcome);
          await settleAll();
          expect(await preview(adapter, GROUP)).toBe('original text');
          expect(onMessageEdited).not.toHaveBeenCalled();
          expect(fakeStore.update).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'GRP1' }));
        },
      );

      it.each(outcomes)(
        'does nothing for an edit, a delete and a reaction from another chat while it waits and after it, when %s',
        async (_, outcome) => {
          const answered = answer();
          const onMessageEdited = jest.fn();
          const onMessageRevoked = jest.fn();
          const onMessageReaction = jest.fn();
          const adapter = await startWith({
            onMessage: jest.fn(() => ({ settled: answered.promise })),
            onMessageEdited,
            onMessageRevoked,
            onMessageReaction,
          });
          fakeSock.fire('chats.upsert', [{ id: PEER, name: 'Alice' }]);
          receive('DM1', { remoteJid: PEER });
          await settleAll();

          const third = { remoteJid: '628444@s.whatsapp.net', fromMe: false };
          fireProtocol(
            { id: 'EDIT_ENV', ...third },
            { key: { id: 'DM1' }, type: 14, editedMessage: { conversation: 'FORGED' } },
          );
          fireProtocol({ id: 'REVOKE_ENV', ...third }, { key: { id: 'DM1' }, type: 0 });
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { id: 'REACT_ENV', ...third },
                message: { reactionMessage: { key: { id: 'DM1' }, text: '👎' } },
                messageTimestamp: 1700000101,
              },
            ],
          });
          await settleAll();
          const expectUntouched = async (): Promise<void> => {
            expect(await preview(adapter, '628111@c.us')).toBe('original text');
            expect(onMessageEdited).not.toHaveBeenCalled();
            expect(onMessageRevoked).not.toHaveBeenCalled();
            expect(onMessageReaction).not.toHaveBeenCalled();
            expect((adapter as unknown as { events: BaileysEvents }).events.wasDeletedForEveryone('DM1')).toBe(false);
            expect(fakeStore.update).not.toHaveBeenCalled();
          };
          await expectUntouched();

          answered.resolve(outcome);
          await settleAll();
          await expectUntouched();
        },
      );

      // The edit meets the delivery while it is still processed, and the store keeps no copy of it, so the key
      // it arrived under is all there is to judge by. A copy of another id removed meanwhile does not change that.
      it.each(outcomes)(
        "keeps a group message's preview and callbacks clear of another member's edit when a copy of another id is removed meanwhile, when %s",
        async (_, outcome) => {
          const answered = answer();
          const onMessageEdited = jest.fn();
          const adapter = await startWith({
            onMessage: jest.fn((message: IncomingMessage) => ({
              settled: message.id === 'GRP1' ? answered.promise : Promise.resolve({ conflict: true }),
            })),
            onMessageEdited,
          });
          const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
          fakeStore.put.mockRejectedValue(new Error('db locked'));
          fakeSock.fire('chats.upsert', [{ id: GROUP, name: 'Team' }]);
          let openRead!: () => void;
          const gate = new Promise<void>(resolve => (openRead = resolve));
          fakeStore.getMessage.mockImplementationOnce(async () => {
            await gate;
            return null;
          });
          receive('GRP1', { remoteJid: GROUP, participant: MEMBER_1 });
          await settleAll();

          fireProtocol(
            { id: 'EDIT_P2', remoteJid: GROUP, participant: MEMBER_2, fromMe: false },
            { key: { id: 'GRP1' }, type: 14, editedMessage: { conversation: 'FORGED BY P2' } },
          );
          await settleAll();
          receive('OTHER1', { remoteJid: '628444@s.whatsapp.net' });
          await settleAll();
          expect(fakeStore.remove).toHaveBeenCalledWith('db-uuid-1', 'OTHER1', expect.any(Function));

          openRead();
          await settleAll();
          answered.resolve(outcome);
          await settleAll();

          expect(await preview(adapter, GROUP)).toBe('original text');
          expect(onMessageEdited).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'GRP1' }));
        },
      );

      it('still applies the edit of the real author while the answer is pending', async () => {
        const answered = answer();
        const onMessageEdited = jest.fn();
        const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
        fakeSock.fire('chats.upsert', [{ id: GROUP, name: 'Team' }]);
        receive('GRP1', { remoteJid: GROUP, participant: MEMBER_1 });
        await settleAll();

        fireProtocol(
          { id: 'EDIT_P1', remoteJid: GROUP, participant: MEMBER_1, fromMe: false },
          { key: { id: 'GRP1' }, type: 14, editedMessage: { conversation: 'fixed by the author' } },
        );
        await settleAll();

        expect(onMessageEdited).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'GRP1' }));
        expect(await preview(adapter, GROUP)).toBe('fixed by the author');
      });
    });

    describe('an answer that does not come', () => {
      const HOLD_MS = 5 * 60_000;

      beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it('stops holding the id for the session after a while, so a change is judged against the copy', async () => {
        const onMessageEdited = jest.fn();
        const adapter = await startWith({
          onMessage: jest.fn(() => ({ settled: new Promise<InboundOutcome | undefined>(() => undefined) })),
          onMessageEdited,
        });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        deliverReuse();
        await settleAll();

        realEdit();
        await settleAll();
        jest.advanceTimersByTime(HOLD_MS - 1);
        await settleAll();
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

        jest.advanceTimersByTime(1);
        await settleAll();
        // Never handed on unjudged: the copy it was parked for is all there is to judge it by.
        expect(onMessageEdited).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));

        realEdit();
        await settleAll();
        expect(onMessageEdited).not.toHaveBeenCalled();
        expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(2);
      });

      it('sets none of its timers to keep the process alive', async () => {
        const WAIT_MS = 3 * 30_000; // a change waiting for a delivery to be processed
        const answered = answer();
        await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited: jest.fn() });
        // The delivery's repeat check is held, so the change meets it while it is still being processed.
        let openRead!: () => void;
        const gate = new Promise<void>(resolve => (openRead = resolve));
        fakeStore.getMessage.mockImplementationOnce(async (_session: string, id: string) => {
          await gate;
          return structuredClone(copies.get(id) ?? null);
        });
        const created: Array<{ ms: number; unref: jest.SpyInstance }> = [];
        const setTimer = global.setTimeout;
        const spy = jest.spyOn(global, 'setTimeout').mockImplementation((fn: () => void, ms?: number) => {
          const timer = setTimer(fn, ms);
          created.push({ ms: ms ?? 0, unref: jest.spyOn(timer, 'unref') });
          return timer;
        });
        try {
          // A change parked behind the delivery, then on the hold the delivery puts on its answer.
          deliverReuse();
          await settleAll();
          realEdit();
          await settleAll();
          openRead();
          await settleAll();
        } finally {
          spy.mockRestore();
        }

        const watched = created.filter(t => t.ms === HOLD_MS || t.ms === WAIT_MS);
        expect(watched.map(t => t.ms)).toEqual([WAIT_MS, HOLD_MS, HOLD_MS]);
        for (const timer of watched) expect(timer.unref).toHaveBeenCalledTimes(1);
      });

      it('still removes the copy when the session answers after the hold ended', async () => {
        const answered = answer();
        await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })) });
        deliverReuse();
        await settleAll();
        jest.advanceTimersByTime(HOLD_MS);

        answered.resolve({ conflict: true });
        await settleAll();

        expect(copies.has('REUSED')).toBe(false);
      });

      it('lets a late answer of one delivery leave the hold of a later delivery of the id alone', async () => {
        const first = answer();
        const second = answer();
        const outcomes = [first.promise, second.promise];
        const onMessageEdited = jest.fn();
        const adapter = await startWith({
          onMessage: jest.fn(() => ({ settled: outcomes.shift()! })),
          onMessageEdited,
        });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        deliverReuse();
        await settleAll();
        jest.advanceTimersByTime(60_000);
        copies.delete('REUSED'); // the store let it go, so the repeat is not skipped as one it holds
        deliverReuse();
        await settleAll();

        jest.advanceTimersByTime(HOLD_MS - 60_000); // the first delivery's hold ends, the second's has a minute left
        first.resolve(undefined);
        await settleAll();
        realEdit();
        await settleAll();

        // Still held for the second, so the copy cannot judge the change yet.
        expect(onMessageEdited).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

        second.resolve({ conflict: true });
        await settleAll();
        expect(onMessageEdited).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());
      });

      it('waits no longer than the hold lasts, however many deliveries of the id hold it in turn', async () => {
        const first = answer();
        const second = answer();
        const outcomes = [first.promise, second.promise];
        const onMessageEdited = jest.fn();
        const adapter = await startWith({
          onMessage: jest.fn(() => ({ settled: outcomes.shift()! })),
          onMessageEdited,
        });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        deliverReuse();
        await settleAll();
        realEdit();
        await settleAll();
        jest.advanceTimersByTime(2 * 60_000);
        copies.delete('REUSED'); // the store let it go, so the repeat is not skipped as one it holds
        deliverReuse();
        await settleAll();

        // The first hold ends on its timer, the second still has two minutes: the change was parked for the
        // hold, which has lasted as long as a hold may, and is not handed on for the later delivery.
        jest.advanceTimersByTime(HOLD_MS - 2 * 60_000);
        await settleAll();
        expect(onMessageEdited).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(dropped, expect.objectContaining({ targetId: 'REUSED' }));
      });

      it('frees the hold at once when the answer comes', async () => {
        const answered = answer();
        await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })) });
        const idle = jest.getTimerCount();
        deliverReuse();
        await settleAll();
        expect(jest.getTimerCount()).toBeGreaterThan(idle);

        answered.resolve(undefined);
        await settleAll();

        expect(jest.getTimerCount()).toBe(idle);
      });
    });

    // A delivery the store cannot keep leaves no copy to judge by, so the key it arrived under stands in until
    // a conflict is reported: then that delivery was not the message the id names.
    it.each([
      ['lands the real edit when the session reports the conflict', true],
      ['drops a forged edit when the session finds the delivery was the message', false],
    ])('%s for a delivery the store never held', async (_, conflict) => {
      const answered = answer();
      const onMessageEdited = jest.fn();
      const adapter = await startWith({ onMessage: jest.fn(() => ({ settled: answered.promise })), onMessageEdited });
      const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
      fakeStore.put.mockRejectedValue(new Error('disk full'));
      // An earlier delivery of the id is still being processed, which keeps the id in flight after the
      // repeat of it has been handed on.
      let openFirst!: () => void;
      const firstGate = new Promise<void>(resolve => (openFirst = resolve));
      fakeStore.getMessage.mockImplementationOnce(async () => {
        await firstGate;
        return null;
      });
      deliverReuse();
      deliverReuse();
      await settleAll();
      expect(copies.has('REUSED')).toBe(false);

      realEdit();
      await settleAll();
      expect(onMessageEdited).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalledWith(dropped, expect.anything());

      answered.resolve({ conflict });
      await settleAll();
      expect(warn.mock.calls.filter(([message]) => message === dropped)).toHaveLength(conflict ? 0 : 1);
      // The real edit is judged, but follows the delivery that is still being processed.
      expect(onMessageEdited).not.toHaveBeenCalled();

      openFirst();
      await settleAll();
      expect(onMessageEdited).toHaveBeenCalledTimes(conflict ? 1 : 0);
    });

    it('is not held up by an answer that rejects, and warns once', async () => {
      const unhandled: unknown[] = [];
      const listen = (reason: unknown): number => unhandled.push(reason);
      process.on('unhandledRejection', listen);
      try {
        const onMessage = jest
          .fn()
          .mockImplementationOnce(() => ({ settled: Promise.reject(new Error('projector went away')) }))
          .mockImplementation(() => undefined);
        const adapter = await startWith({ onMessage });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        deliverReuse();
        await settleAll();
        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: [
            {
              key: { id: 'NEXT', remoteJid: PEER, fromMe: false },
              message: { conversation: 'hi' },
              messageTimestamp: 1,
            },
          ],
        });
        await settleAll();

        expect(unhandled).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          'Could not act on what the session made of a message',
          expect.objectContaining({ msgId: 'REUSED', error: 'projector went away' }),
        );
        expect(onMessage).toHaveBeenCalledTimes(2);
        expect(copies.has('REUSED')).toBe(true);
        expect(copies.has('NEXT')).toBe(true);
      } finally {
        process.off('unhandledRejection', listen);
      }
    });

    it('is not held up by a callback that throws, or one that answers with something else', async () => {
      const onMessage = jest
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('callback exploded');
        })
        .mockImplementationOnce(() => 'accepted')
        .mockImplementation(() => undefined);
      await startWith({ onMessage });
      for (const id of ['A1', 'A2', 'A3']) {
        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: [
            { key: { id, remoteJid: PEER, fromMe: false }, message: { conversation: id }, messageTimestamp: 1 },
          ],
        });
        await settleAll();
      }

      expect(onMessage).toHaveBeenCalledTimes(3);
      expect(fakeStore.remove).not.toHaveBeenCalled();
    });

    it('logs a store that cannot remove the copy instead of failing', async () => {
      const unhandled: unknown[] = [];
      const listen = (reason: unknown): number => unhandled.push(reason);
      process.on('unhandledRejection', listen);
      try {
        fakeStore.remove.mockReset().mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
        const adapter = await startWith({
          onMessage: jest.fn(() => ({ settled: Promise.resolve({ conflict: true }) })),
        });
        const warn = jest.spyOn(loggerOf(adapter), 'warn').mockImplementation(() => undefined);
        deliverReuse();
        await settleAll();

        expect(unhandled).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          'Failed to remove the stored copy of a conflicting message',
          expect.objectContaining({ msgId: 'REUSED', error: 'SQLITE_BUSY: database is locked' }),
        );
      } finally {
        process.off('unhandledRejection', listen);
      }
    });

    it('does nothing for a callback that returns no answer, as before', async () => {
      const onMessage = jest.fn();
      await startWith({ onMessage });
      deliverReuse();
      await settleAll();

      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(fakeStore.remove).not.toHaveBeenCalled();
      expect(copies.has('REUSED')).toBe(true);
    });
  });
});

describe('BaileysAdapter group metadata cache', () => {
  const GROUP = '123-456@g.us';
  const TTL_ENV = 'BAILEYS_GROUP_METADATA_CACHE_TTL_MS';
  const savedTtl = process.env[TTL_ENV];
  const meta = (members: string[]) => ({ id: GROUP, subject: 'G', participants: members.map(id => ({ id })) });

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    delete process.env[TTL_ENV];
    fakeSock.groupMetadata.mockReset().mockResolvedValue(meta(['628111@s.whatsapp.net']));
  });
  afterEach(() => {
    jest.useRealTimers();
    if (savedTtl === undefined) delete process.env[TTL_ENV];
    else process.env[TTL_ENV] = savedTtl;
  });

  type SocketConfig = {
    cachedGroupMetadata: (jid: string) => Promise<unknown>;
    openwaSentTo: (chat: string, id: string, recipients: string[]) => void;
    openwaMayResend: (chat: string, ids: string[], requester: string) => Promise<string[]>;
  };
  const socketConfig = (): SocketConfig => {
    const make = jest.requireMock<{ default: jest.Mock }>('@whiskeysockets/baileys').default;
    const calls = make.mock.calls as Array<[SocketConfig]>;
    return calls[calls.length - 1][0];
  };
  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('answers a group send from the cache after one query', async () => {
    await ready();
    const { cachedGroupMetadata } = socketConfig();

    const first = await cachedGroupMetadata(GROUP);
    const second = await cachedGroupMetadata(GROUP);

    expect(first).toBe(second);
    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
    expect(fakeSock.groupMetadata).toHaveBeenCalledWith(GROUP);
  });

  it('is asked who may get a message again, and only for somebody it did not go to', async () => {
    await ready();
    const { cachedGroupMetadata, openwaSentTo, openwaMayResend } = socketConfig();
    await cachedGroupMetadata(GROUP);
    openwaSentTo(GROUP, 'M1', ['628222@s.whatsapp.net']);

    await expect(openwaMayResend(GROUP, ['M1'], '628222:4@s.whatsapp.net')).resolves.toEqual(['M1']);
    await expect(openwaMayResend(GROUP, ['M1'], '628111:4@s.whatsapp.net')).resolves.toEqual(['M1']);
    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
    await expect(openwaMayResend(GROUP, ['M1'], '628333:4@s.whatsapp.net')).resolves.toEqual([]);
    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('lets a failed query surface as the send error and tries again on the next send', async () => {
    await ready();
    const { cachedGroupMetadata } = socketConfig();
    fakeSock.groupMetadata.mockRejectedValueOnce(Object.assign(new Error('rate-overlimit'), { data: 429 }));

    await expect(cachedGroupMetadata(GROUP)).rejects.toThrow('rate-overlimit');
    await expect(cachedGroupMetadata(GROUP)).resolves.toMatchObject({ id: GROUP });
    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('is off when the TTL is 0: the option answers nothing, so Baileys queries on its own', async () => {
    process.env[TTL_ENV] = '0';
    await ready();

    await expect(socketConfig().cachedGroupMetadata(GROUP)).resolves.toBeUndefined();
    expect(fakeSock.groupMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ['a participant is added or removed', 'group-participants.update', { id: GROUP, action: 'add', participants: [] }],
    ['the group changes a setting', 'groups.update', [{ id: GROUP, announce: true }]],
    ['the account is added to the group again', 'groups.upsert', [{ id: GROUP, participants: [] }]],
    // Baileys reports a disappearing-messages change made on the phone as a chat update only, and the
    // timer on the cached list is what a group send stamps on its stanza.
    ['its disappearing-messages timer is changed', 'chats.update', [{ id: GROUP, ephemeralExpiration: 86400 }]],
    ['its disappearing-messages timer is switched off', 'chats.update', [{ id: GROUP, ephemeralExpiration: null }]],
  ])('reads the group again after %s', async (_label, event, payload) => {
    await ready();
    const { cachedGroupMetadata } = socketConfig();
    await cachedGroupMetadata(GROUP);

    fakeSock.fire(event, payload);
    await cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('keeps a cached group through the chat updates that every message raises', async () => {
    await ready();
    const { cachedGroupMetadata } = socketConfig();
    await cachedGroupMetadata(GROUP);

    fakeSock.fire('chats.update', [{ id: GROUP, unreadCount: 3, conversationTimestamp: 1_700_000_000 }]);
    await cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
  });

  it('builds the next send from the single-group query, not from a whole snapshot of the group list', async () => {
    const queried = {
      ...meta(['159442138038327@lid']),
      addressingMode: 'lid',
      ephemeralDuration: 86400,
    };
    fakeSock.groupMetadata.mockResolvedValue(queried);
    await ready();
    const { cachedGroupMetadata } = socketConfig();
    await cachedGroupMetadata(GROUP);

    // The all-groups listing can name participants in another id form and leave out the addressing mode
    // and the disappearing timer; it must not become what the next group send is built from.
    fakeSock.fire('groups.update', [meta(['628111@s.whatsapp.net', '628222@s.whatsapp.net'])]);
    const next = await cachedGroupMetadata(GROUP);

    expect(next).toBe(queried);
    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('still reports the group events to consumers while it keeps the cache', async () => {
    const onGroupEvent = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onGroupEvent });
    fakeSock.fire('connection.update', { connection: 'open' });

    fakeSock.fire('group-participants.update', {
      id: GROUP,
      action: 'add',
      participants: ['628222@s.whatsapp.net'],
    });

    expect(onGroupEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'join', groupId: GROUP }));
  });

  it.each([
    ['addParticipants', (a: BaileysAdapter) => a.addParticipants(GROUP, ['628222@c.us'])],
    ['removeParticipants', (a: BaileysAdapter) => a.removeParticipants(GROUP, ['628111@c.us'])],
    [
      'leaveGroup',
      (a: BaileysAdapter) => {
        fakeSock.query.mockResolvedValueOnce(leftGroup(GROUP));
        return a.leaveGroup(GROUP);
      },
    ],
  ])('reads the group again after %s, whether or not WhatsApp has reported the change yet', async (_label, write) => {
    const adapter = await ready();
    const { cachedGroupMetadata } = socketConfig();
    await cachedGroupMetadata(GROUP);

    await write(adapter);
    await cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('forgets a group when its write fails too, since the outcome may be partial', async () => {
    const adapter = await ready();
    const { cachedGroupMetadata } = socketConfig();
    await cachedGroupMetadata(GROUP);
    fakeSock.query.mockRejectedValueOnce(new Error('connection closed'));

    await expect(adapter.leaveGroup(GROUP)).rejects.toThrow();
    await cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('starts every new socket with an empty cache', async () => {
    const adapter = await ready();
    await socketConfig().cachedGroupMetadata(GROUP);

    // A transient drop: the lifecycle builds a fresh socket without going through a teardown.
    jest.useFakeTimers();
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    await jest.runAllTimersAsync();
    await socketConfig().cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
    await adapter.destroy();
  });

  it('asks a new socket for a group whose query never came back on the previous one', async () => {
    const adapter = await ready();
    // A socket ended on a silent connection loss leaves a query still out on it unanswered.
    fakeSock.groupMetadata.mockReturnValueOnce(new Promise(() => undefined));
    void socketConfig().cachedGroupMetadata(GROUP);

    jest.useFakeTimers();
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    await jest.runAllTimersAsync();
    void socketConfig().cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
    await adapter.destroy();
  });

  it.each([
    ['disconnect', (a: BaileysAdapter) => a.disconnect()],
    ['destroy', (a: BaileysAdapter) => a.destroy()],
  ])('empties the cache on %s', async (_label, tearDown) => {
    const adapter = await ready();
    const { cachedGroupMetadata } = socketConfig();
    await cachedGroupMetadata(GROUP);

    await tearDown(adapter);
    await cachedGroupMetadata(GROUP);

    expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  describe('as the roster behind the acks of a group message', () => {
    const delivered = (id: string) => ({
      key: { id, remoteJid: GROUP, fromMe: true },
      receipt: { userJid: '111@lid', receiptTimestamp: 1700000000 },
    });
    const settle = async (): Promise<void> => {
      for (let hop = 0; hop < 3; hop++) await new Promise(resolve => setImmediate(resolve));
    };
    const roster = () =>
      fakeSock.groupMetadata.mockReset().mockResolvedValue({
        id: GROUP,
        subject: 'G',
        participants: [{ id: '111@lid', phoneNumber: '628111@s.whatsapp.net' }],
      });
    const readyWithAcks = async (): Promise<jest.Mock> => {
      const onMessageAck = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessageAck });
      fakeSock.fire('connection.update', { connection: 'open' });
      return onMessageAck;
    };

    it('is read once for the first receipts of several messages of a group, from the cache the sends use', async () => {
      roster();
      const onMessageAck = await readyWithAcks();
      fakeSock.fire('message-receipt.update', [delivered('OUT1'), delivered('OUT2')]);
      await settle();

      expect(onMessageAck.mock.calls).toEqual([
        ['OUT1', 'delivered', GROUP],
        ['OUT2', 'delivered', GROUP],
      ]);
      expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
    });

    it('is queried for every message when the cache is off', async () => {
      process.env[TTL_ENV] = '0';
      roster();
      const onMessageAck = await readyWithAcks();
      fakeSock.fire('message-receipt.update', [delivered('OUT1')]);
      await settle();
      fakeSock.fire('message-receipt.update', [delivered('OUT2')]);
      await settle();

      expect(onMessageAck).toHaveBeenCalledTimes(2);
      expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(2);
    });

    it('leaves a message without an ack, and reports nothing wrong, when the group cannot be read', async () => {
      fakeSock.groupMetadata.mockReset().mockRejectedValueOnce(new Error('item-not-found'));
      const onMessageAck = await readyWithAcks();
      fakeSock.fire('message-receipt.update', [delivered('OUT1')]);
      await settle();

      expect(onMessageAck).not.toHaveBeenCalled();
      expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
    });
  });

  describe('as the roster behind a group delete of a photo that is still being processed', () => {
    const baileys = jest.requireMock<{ getContentType: jest.Mock; downloadMediaMessage: jest.Mock }>(
      '@whiskeysockets/baileys',
    );
    const ALICE = '628111@s.whatsapp.net';
    const BOB = '628333@s.whatsapp.net';
    const roster = (bobIsAdmin: boolean) => ({
      id: GROUP,
      subject: 'G',
      participants: [{ id: ALICE }, { id: BOB, admin: bobIsAdmin ? 'admin' : null }],
    });
    const settle = async (): Promise<void> => {
      for (let hop = 0; hop < 5; hop++) await new Promise(resolve => setImmediate(resolve));
    };

    /** Alice's photo is still downloading when Bob deletes it. `warm` fills the cache the group sends use first. */
    const deleteWhileDownloading = async (warm?: boolean) => {
      baileys.getContentType.mockImplementation(realGetContentType);
      let finish!: (download: AsyncIterable<Buffer>) => void;
      baileys.downloadMediaMessage.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
      const onMessage = jest.fn();
      const onMessageRevoked = jest.fn();
      const adapter = newAdapter();
      await adapter.initialize({ onMessage, onMessageRevoked });
      fakeSock.fire('connection.update', { connection: 'open' });
      if (warm !== undefined) {
        fakeSock.groupMetadata.mockReset().mockResolvedValue(roster(warm));
        await socketConfig().cachedGroupMetadata(GROUP);
      }
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: GROUP, fromMe: false, id: 'GONE', participant: ALICE },
            message: { imageMessage: { mimetype: 'image/jpeg', caption: 'secret caption' } },
            messageTimestamp: 1700000000,
          },
        ],
      });
      await settle();
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: GROUP, fromMe: false, id: 'REV', participant: BOB },
            message: { protocolMessage: { key: { id: 'GONE' }, type: 0 } },
            messageTimestamp: 1700000100,
          },
        ],
      });
      await settle();
      finish(streamOf(Buffer.from('IMG')));
      await settle();
      return { onMessage, onMessageRevoked };
    };

    it('is judged by the cache the group sends use, asking WhatsApp for nothing', async () => {
      const { onMessage, onMessageRevoked } = await deleteWhileDownloading(false);

      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'GONE', body: 'secret caption' }));
      expect(onMessageRevoked).not.toHaveBeenCalled();
      expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
    });

    it('is applied as an admin delete, announcing the photo to no one, when the cache shows an admin', async () => {
      const { onMessage, onMessageRevoked } = await deleteWhileDownloading(true);

      expect(onMessage).not.toHaveBeenCalled();
      expect(onMessageRevoked).toHaveBeenCalledWith(expect.objectContaining({ id: 'GONE' }), {
        fromMe: false,
        participant: '628333@c.us',
        admin: true,
      });
      expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
    });

    // His message under the id is stopped as a repeat of the stored one, so the stored message is judged as any
    // settled one is, by a query when the cache holds no copy of the group (a catch-up flush follows a reconnect).
    it.each([
      ['holds no copy of the group', undefined],
      ['is switched off', '0'],
    ])(
      'refuses a delete of a stored message sent with a message under its id, by a query, when the cache %s',
      async (_case, ttl) => {
        if (ttl !== undefined) process.env[TTL_ENV] = ttl;
        baileys.getContentType.mockImplementation(realGetContentType);
        fakeStore.getMessage.mockResolvedValue({
          key: { remoteJid: GROUP, fromMe: false, id: 'GONE', participant: ALICE },
          message: { conversation: 'secret text' },
        });
        fakeSock.groupMetadata.mockReset().mockResolvedValue(roster(false));
        const onMessage = jest.fn();
        const onMessageRevoked = jest.fn();
        const adapter = newAdapter();
        await adapter.initialize({ onMessage, onMessageRevoked });
        fakeSock.fire('connection.update', { connection: 'open' });

        fakeSock.fire('messages.upsert', {
          type: 'notify',
          messages: [
            {
              key: { remoteJid: GROUP, fromMe: false, id: 'GONE', participant: BOB },
              message: { conversation: 'noise' },
              messageTimestamp: 1700000100,
            },
            {
              key: { remoteJid: GROUP, fromMe: false, id: 'REV', participant: BOB },
              message: { protocolMessage: { key: { id: 'GONE' }, type: 0 } },
              messageTimestamp: 1700000101,
            },
          ],
        });
        await settle();

        expect(onMessageRevoked).not.toHaveBeenCalled();
        expect(onMessage).not.toHaveBeenCalled();
        expect(fakeStore.update).not.toHaveBeenCalled();
        expect(fakeSock.groupMetadata).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['holds no copy of the group', undefined],
      ['is switched off', '0'],
    ])('is applied as before, without waiting for a query, when the cache %s', async (_case, ttl) => {
      if (ttl !== undefined) process.env[TTL_ENV] = ttl;
      // A query nobody answers: waiting for it would let the photo out before the delete is recorded.
      fakeSock.groupMetadata.mockReset().mockReturnValue(new Promise(() => undefined));

      const { onMessage, onMessageRevoked } = await deleteWhileDownloading();

      expect(onMessage).not.toHaveBeenCalled();
      expect(onMessageRevoked).toHaveBeenCalledWith(expect.objectContaining({ id: 'GONE' }), {
        fromMe: false,
        participant: '628333@c.us',
        admin: undefined,
      });
      expect(fakeSock.groupMetadata).not.toHaveBeenCalled();
    });
  });
});

describe('a message whose stored target the store fails to read', () => {
  const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
  const chat = '628111@s.whatsapp.net';
  const turns = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  };

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation((c: unknown) => c);
    fakeStore.getMessage.mockRejectedValue(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );
  });

  it('is handed to the session as the engine keeps it, and read again only once the session is connected', async () => {
    const onInboundUnreadable = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onInboundUnreadable });
    const edit = {
      key: { remoteJid: chat, fromMe: false, id: 'ENV-A' },
      message: {
        secretEncryptedMessage: {
          targetMessageKey: { id: 'M1', remoteJid: chat, fromMe: false },
          encPayload: 'eA==',
          encIv: 'eA==',
          secretEncType: 2,
        },
      },
      messageTimestamp: 1700000060,
    };

    fakeSock.fire('messages.upsert', { type: 'notify', messages: [edit] });
    await turns();

    expect(onInboundUnreadable).toHaveBeenCalledWith({ messageId: 'ENV-A', raw: JSON.stringify(edit), targetId: 'M1' });
    await expect(adapter.redeliverInbound(JSON.stringify(edit))).resolves.toBe(false);
    fakeSock.fire('connection.update', { connection: 'open' });
    await expect(adapter.redeliverInbound(JSON.stringify(edit))).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(onInboundUnreadable).toHaveBeenCalledTimes(1);
  });

  it('carries the linked account user part on onInboundUnreadable, and still does after disconnect()', async () => {
    const onInboundUnreadable = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onInboundUnreadable });
    fakeSock.fire('connection.update', { connection: 'open' });

    const edit = {
      key: { remoteJid: chat, fromMe: false, id: 'ENV-ACCT' },
      message: {
        secretEncryptedMessage: {
          targetMessageKey: { id: 'M1', remoteJid: chat, fromMe: false },
          encPayload: 'eA==',
          encIv: 'eA==',
          secretEncType: 2,
        },
      },
      messageTimestamp: 1700000060,
    };
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [edit] });
    await turns();
    expect(onInboundUnreadable).toHaveBeenLastCalledWith({
      messageId: 'ENV-ACCT',
      raw: JSON.stringify(edit),
      targetId: 'M1',
      account: '628999',
    });

    // Cut mid-read by disconnect() still carries account and marks teardown: true
    let releaseRead!: (v: unknown) => void;
    fakeStore.getMessage.mockImplementationOnce(() => new Promise(resolve => (releaseRead = resolve)));
    const cutEdit = { ...edit, key: { ...edit.key, id: 'ENV-CUT' } };
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [cutEdit] });
    await turns();
    await adapter.disconnect();
    releaseRead(null);
    await turns();

    expect(onInboundUnreadable).toHaveBeenLastCalledWith({
      messageId: 'ENV-CUT',
      raw: JSON.stringify(cutEdit),
      targetId: 'M1',
      account: '628999',
      teardown: true,
    });
  });

  it.each([
    ['its read of the event failed', false],
    ['the store does not hold its event yet, its copy kept to be written', true],
  ] as const)('keeps an RSVP the library could not decrypt because %s', async (_l, copyKept) => {
    if (copyKept) fakeStore.getMessage.mockResolvedValue(null);
    const onInboundUnreadable = jest.fn();
    await newAdapter().initialize({ onInboundUnreadable, isStoredCopyKept: id => copyKept && id === 'EV1' });
    const [[{ getMessage }]] = baileys.default.mock.calls as Array<
      [{ getMessage: (key: { remoteJid?: string; id?: string }) => Promise<unknown> }]
    >;
    const eventKey = { remoteJid: chat, fromMe: false, id: 'EV1' };

    // The library reads the event with the key the RSVP carries, before the RSVP reaches the adapter.
    if (copyKept) await expect(getMessage(eventKey)).resolves.toBeUndefined();
    else await expect(getMessage(eventKey)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: chat, fromMe: false, id: 'RSVP-A' },
          message: {
            encEventResponseMessage: { eventCreationMessageKey: eventKey, encPayload: 'eA==', encIv: 'eA==' },
          },
          messageTimestamp: 1700000061,
        },
      ],
    });
    await turns();

    expect(onInboundUnreadable).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'RSVP-A' }));
  });

  it('keeps the copy of a message the store refused, and writes it back, blank once it was deleted for everyone', async () => {
    const onStoredCopyRefused = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onStoredCopyRefused, onMessage: jest.fn() });
    const received = (id: string) => ({
      key: { remoteJid: chat, fromMe: false, id },
      message: { conversation: 'hello', messageContextInfo: { messageSecret: 'cw==' } },
      messageTimestamp: 1700000062,
    });
    fakeStore.put.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );
    fakeStore.put.mockRejectedValueOnce(new Error('CHECK constraint failed'));

    fakeSock.fire('messages.upsert', { type: 'notify', messages: [received('M1'), received('M2')] });
    await turns();

    // Kept only for a database that cannot answer, not for a write it refused for a reason of its own.
    expect(onStoredCopyRefused.mock.calls).toEqual([[{ messageId: 'M1', raw: JSON.stringify(received('M1')) }]]);
    fakeStore.put.mockReset().mockResolvedValue(undefined);
    // Written with the time it was kept, so an unlink after that time hides it and its kept clear deletes it.
    const keptAt = 1_786_000_000_000;
    await expect(adapter.restoreStoredCopy(JSON.stringify(received('M1')), false, keptAt)).resolves.toBe(true);
    await expect(adapter.restoreStoredCopy(JSON.stringify(received('M1')), true, keptAt)).resolves.toBe(true);
    expect(fakeStore.put.mock.calls).toEqual([
      ['db-uuid-1', received('M1'), new Date(keptAt)],
      ['db-uuid-1', { ...received('M1'), message: null }, new Date(keptAt)],
    ]);
  });

  it('keeps a delete the store refused for a stored copy, and applies it to the copy once the store answers', async () => {
    const onStoredChangeRefused = jest.fn();
    const adapter = newAdapter();
    await adapter.initialize({ onStoredChangeRefused, onMessageRevoked: jest.fn() });
    fakeStore.update.mockRejectedValueOnce(
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' }),
    );

    fakeSock.fire('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: chat, fromMe: false, id: 'REV-1' },
          message: { protocolMessage: { type: 0, key: { remoteJid: chat, fromMe: false, id: 'M1' } } },
          messageTimestamp: 1700000063,
        },
      ],
    });
    await turns();

    expect(onStoredChangeRefused).toHaveBeenCalledWith({
      messageId: 'M1',
      changeId: 'REV-1',
      kind: 'blank',
      raw: expect.any(String) as unknown,
    });
    const stored = { key: { remoteJid: chat, fromMe: false, id: 'M1' }, message: { conversation: 'hello' } };
    fakeStore.getMessage.mockReset().mockResolvedValue(stored);
    let written: unknown;
    fakeStore.update
      .mockReset()
      .mockImplementation((_session: string, _id: string, change: (m: unknown) => unknown) => {
        written = change(stored);
        return Promise.resolve();
      });
    const [[{ raw }]] = onStoredChangeRefused.mock.calls as Array<[{ raw: string }]>;

    await expect(adapter.restoreStoredChange(raw)).resolves.toBe(true);

    expect(written).toEqual({ ...stored, message: null });
  });

  it.each([
    [
      'a poll vote',
      {
        pollUpdateMessage: {
          pollCreationMessageKey: { id: 'POLL1', remoteJid: chat, fromMe: true },
          vote: { encPayload: Buffer.alloc(20, 1).toString('base64'), encIv: Buffer.alloc(12, 2).toString('base64') },
        },
      },
    ],
    [
      'an encrypted edit',
      {
        secretEncryptedMessage: {
          targetMessageKey: { id: 'M1', remoteJid: chat, fromMe: false },
          encPayload: 'eA==',
          encIv: 'eA==',
          secretEncType: 2,
        },
      },
    ],
  ])(
    'answers false for %s handed back and cut by a stop once its target was read, so the session keeps it',
    async (_l, message) => {
      const adapter = newAdapter();
      await adapter.initialize({ onPollVote: jest.fn(), onMessageEdited: jest.fn() });
      fakeSock.fire('connection.update', { connection: 'open' });
      const kept = { key: { remoteJid: chat, fromMe: false, id: 'KEPT-1' }, message, messageTimestamp: 1700000080 };
      let answer!: () => void;
      const reached = new Promise<void>(resolve =>
        fakeStore.getMessage.mockImplementationOnce(() => {
          resolve();
          return new Promise(done => (answer = () => done(null)));
        }),
      );
      const handing = adapter.redeliverInbound(JSON.stringify(kept));
      await reached;

      await adapter.disconnect();
      answer();

      expect(await handing).toBe(false);
    },
  );

  describe('a handed-back reaction', () => {
    const kept = {
      key: { remoteJid: chat, fromMe: false, id: 'REACT-1' },
      message: { reactionMessage: { key: { id: 'M1', remoteJid: chat, fromMe: false }, text: 'heart' } },
      messageTimestamp: 1700000080,
    };
    const ready = async (callbacks: EngineEventCallbacks): Promise<BaileysAdapter> => {
      fakeStore.getMessage.mockResolvedValue(null);
      const adapter = newAdapter();
      await adapter.initialize(callbacks);
      fakeSock.fire('connection.update', { connection: 'open' });
      return adapter;
    };

    it('goes out once and settles', async () => {
      const onMessageReaction = jest.fn();
      const adapter = await ready({ onMessageReaction });

      expect(await adapter.redeliverInbound(JSON.stringify(kept))).toBe(true);
      expect(onMessageReaction).toHaveBeenCalledTimes(1);
    });

    it('answers false, announcing nothing, when a stop fenced the engine while the library was loading', async () => {
      const onMessageReaction = jest.fn();
      const adapter = await ready({ onMessageReaction });
      const handing = adapter.redeliverInbound(JSON.stringify(kept));

      void adapter.disconnect();

      expect(await handing).toBe(false);
      expect(onMessageReaction).not.toHaveBeenCalled();
    });

    it('answers false while its message is still being processed, and goes out once on a later pass', async () => {
      const onMessage = jest.fn();
      const onMessageReaction = jest.fn();
      const adapter = await ready({ onMessage, onMessageReaction });
      let release!: () => void;
      const downloading = new Promise<void>(started =>
        baileys.downloadMediaMessage.mockImplementationOnce(() => {
          started();
          return new Promise(resolve => (release = () => resolve(streamOf(Buffer.from('JPEG')))));
        }),
      );
      fakeSock.fire('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: chat, fromMe: false, id: 'M1' },
            message: { imageMessage: { mimetype: 'image/jpeg' } },
            messageTimestamp: 1700000079,
          },
        ],
      });
      await downloading;

      // Its announcement would wait for the photo's: nothing goes out, and the session keeps it.
      expect(await adapter.redeliverInbound(JSON.stringify(kept))).toBe(false);
      expect(onMessageReaction).not.toHaveBeenCalled();
      release();
      await waitUntil(() => onMessage.mock.calls.length > 0);
      // What follows the photo's emit is microtasks alone.
      await new Promise(resolve => setImmediate(resolve));
      expect(onMessageReaction).not.toHaveBeenCalled();
      expect(await adapter.redeliverInbound(JSON.stringify(kept))).toBe(true);
      expect(onMessageReaction).toHaveBeenCalledTimes(1);
    });
  });

  // A stop, a replaced connection and a destroy leave the account linked: a store write they overtook is still the
  // session's to land once the database answers. An unlink clears the account, and what it overtook goes with it.
  describe('when a teardown lands while the store write is out', () => {
    const unavailable = (): Error =>
      Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNREFUSED' });
    const revoke = {
      key: { remoteJid: chat, fromMe: false, id: 'REV-1' },
      message: { protocolMessage: { type: 0, key: { remoteJid: chat, fromMe: false, id: 'M1' } } },
      messageTimestamp: 1700000070,
    };
    type Run = { onMessageRevoked: jest.Mock };
    /** A store call that waits: `reached` once it is made, `settle` answers it as a database that cannot. */
    const refusedLater = (mock: jest.Mock): { reached: Promise<void>; settle: () => void } => {
      let refuse!: () => void;
      const reached = new Promise<void>(resolve =>
        mock.mockImplementationOnce(() => {
          resolve();
          return new Promise((_resolve, reject) => (refuse = () => reject(unavailable())));
        }),
      );
      return { reached, settle: () => refuse() };
    };
    /** Each write: fired, out once `reached`, answered by `settle` after the teardown. */
    const writes: Record<string, (run: Run) => { reached: Promise<unknown>; settle: () => void; check?: () => void }> =
      {
        'a delete of a stored copy': () => {
          const update = refusedLater(fakeStore.update);
          fakeSock.fire('messages.upsert', { type: 'notify', messages: [revoke] });
          return update;
        },
        'a delete waiting for its message, still downloading': run => {
          let release!: () => void;
          baileys.downloadMediaMessage.mockReturnValueOnce(
            new Promise(resolve => (release = () => resolve(streamOf(Buffer.from('JPEG'))))),
          );
          const photo = {
            key: { remoteJid: chat, fromMe: false, id: 'M1' },
            message: { imageMessage: { mimetype: 'image/jpeg', caption: 'about to be deleted' } },
            messageTimestamp: 1700000069,
          };
          fakeSock.fire('messages.upsert', { type: 'notify', messages: [photo, revoke] });
          return {
            // Announced once its store change waits for the photo.
            reached: waitUntil(() => run.onMessageRevoked.mock.calls.length > 0),
            settle: () => release(),
            check: () => expect(fakeStore.update).not.toHaveBeenCalled(),
          };
        },
        'a delete the store reaches after the teardown': () => {
          const stored = { key: { remoteJid: chat, fromMe: false, id: 'M1' }, message: { conversation: 'hello' } };
          let written: unknown = 'not reached';
          let apply!: () => void;
          const reached = new Promise<void>(resolve =>
            fakeStore.update.mockImplementationOnce(
              (_session: string, _id: string, change: (m: unknown) => unknown) =>
                new Promise<void>(done => {
                  apply = () => {
                    written = change(stored);
                    done();
                  };
                  resolve();
                }),
            ),
          );
          fakeSock.fire('messages.upsert', { type: 'notify', messages: [revoke] });
          // The retired engine writes nothing: the change lands through the session's next one.
          return { reached, settle: () => apply(), check: () => expect(written).toBeNull() };
        },
        'an encrypted edit whose message could not be read': () => {
          const read = refusedLater(fakeStore.getMessage);
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { remoteJid: chat, fromMe: false, id: 'ENV-A' },
                message: {
                  secretEncryptedMessage: {
                    targetMessageKey: { id: 'M1', remoteJid: chat, fromMe: false },
                    encPayload: 'eA==',
                    encIv: 'eA==',
                    secretEncType: 2,
                  },
                },
                messageTimestamp: 1700000071,
              },
            ],
          });
          return read;
        },
        'a poll vote whose poll could not be read': () => {
          const read = refusedLater(fakeStore.getMessage);
          fakeSock.fire('messages.upsert', {
            type: 'notify',
            messages: [
              {
                key: { remoteJid: chat, fromMe: false, id: 'VOTE-1' },
                message: {
                  pollUpdateMessage: {
                    pollCreationMessageKey: { id: 'POLL1', remoteJid: chat, fromMe: true },
                    vote: {
                      encPayload: Buffer.alloc(20, 1).toString('base64'),
                      encIv: Buffer.alloc(12, 2).toString('base64'),
                    },
                  },
                },
                messageTimestamp: 1700000072,
              },
            ],
          });
          return read;
        },
      };
    const kept: Record<string, string[]> = {
      'a delete of a stored copy': ['change M1 REV-1 blank'],
      // Not the message, which was told of as deleted: the next engine would report it with its content.
      'a delete waiting for its message, still downloading': ['change M1 REV-1 blank'],
      'a delete the store reaches after the teardown': ['change M1 REV-1 blank'],
      'an encrypted edit whose message could not be read': ['message ENV-A M1'],
      'a poll vote whose poll could not be read': ['message VOTE-1 POLL1'],
    };
    type Teardown = (adapter: BaileysAdapter, cleanup: () => Promise<void>) => Promise<unknown>;
    const close = (statusCode: number): void =>
      fakeSock.fire('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode } } },
      });
    const linked: Array<[string, Teardown]> = [
      ['a stop', adapter => adapter.disconnect()],
      ['a replaced connection (440)', () => Promise.resolve(close(440))],
      ['a destroy', adapter => adapter.destroy()],
    ];
    const unlinks: Array<[string, Teardown]> = [
      [
        'an unlink WhatsApp reported (401)',
        (_adapter, cleanup) => {
          close(401);
          return cleanup();
        },
      ],
      ['a logout', adapter => adapter.logout()],
    ];

    /** Fires the write, lands the teardown while it is out, then answers it; what the engine handed on to keep. */
    const keptAcross = async (write: string, teardown: Teardown, expectKept: boolean): Promise<string[]> => {
      const rm = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      try {
        const onStoredChangeRefused = jest.fn();
        const onInboundUnreadable = jest.fn();
        const onMessageRevoked = jest.fn();
        let cleanup = Promise.resolve();
        const adapter = newAdapter();
        await adapter.initialize({
          onMessage: jest.fn(),
          onMessageRevoked,
          onStoredChangeRefused,
          onInboundUnreadable,
          onCredentialTeardownStarted: operation => {
            cleanup = operation.catch(() => undefined);
          },
        });
        const out = writes[write]({ onMessageRevoked });
        await out.reached;
        await teardown(adapter, () => cleanup);
        out.settle();
        const handedOn = (): string[] => [
          ...(onStoredChangeRefused.mock.calls as Array<[{ messageId: string; changeId: string; kind: string }]>).map(
            ([change]) => `change ${change.messageId} ${change.changeId} ${change.kind}`,
          ),
          ...(onInboundUnreadable.mock.calls as Array<[{ messageId: string; targetId?: string }]>).map(
            ([message]) => `message ${message.messageId} ${message.targetId}`,
          ),
        ];
        // The database's answer reaches the gate in microtasks alone, so one turn shows that nothing was kept.
        if (expectKept) await waitUntil(() => handedOn().length > 0, 2_000);
        else await new Promise(resolve => setImmediate(resolve));
        out.check?.();
        return handedOn();
      } finally {
        rm.mockRestore();
      }
    };

    beforeEach(() => {
      fakeStore.update.mockReset().mockResolvedValue(undefined);
    });

    describe.each(linked)('across %s', (_l, teardown) => {
      it.each(Object.keys(writes))('keeps %s', async write => {
        expect(await keptAcross(write, teardown, true)).toEqual(kept[write]);
      });
    });

    describe.each(unlinks)('across %s', (_l, teardown) => {
      it.each(Object.keys(writes).filter(write => !write.includes('still downloading')))(
        'keeps nothing of %s',
        async write => {
          expect(await keptAcross(write, teardown, false)).toEqual([]);
        },
      );
    });
  });
});

describe('BaileysAdapter: a handed-back change across a logout WhatsApp does not acknowledge', () => {
  const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
  const chat = '628111@s.whatsapp.net';
  const kept = {
    key: { remoteJid: chat, fromMe: false, id: 'REACT-1' },
    message: { reactionMessage: { key: { id: 'M1', remoteJid: chat, fromMe: false }, text: 'heart' } },
    messageTimestamp: 1700000080,
  };

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
    baileys.getContentType.mockImplementation(realGetContentType);
    baileys.normalizeMessageContent.mockImplementation((c: unknown) => c);
    fakeStore.getMessage.mockResolvedValue(null);
  });

  const ready = async (onMessageReaction: jest.Mock): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({ onMessageReaction });
    fakeSock.fire('connection.update', { connection: 'open' });
    expect(adapter.getStatus()).toBe(EngineStatus.READY);
    return adapter;
  };
  /** The next store read (the reaction's target) is held until `release`. */
  const holdRead = () => {
    let release!: () => void;
    let reached!: () => void;
    const reachedP = new Promise<void>(resolve => (reached = resolve));
    fakeStore.getMessage.mockImplementationOnce(() => {
      reached();
      return new Promise(resolve => (release = () => resolve(null)));
    });
    return { reached: reachedP, release: () => release() };
  };

  it('announces nothing once the engine left READY, and answers that it cannot run yet', async () => {
    const onMessageReaction = jest.fn();
    const adapter = await ready(onMessageReaction);
    const read = holdRead();
    const handing = adapter.redeliverInbound(JSON.stringify(kept));
    await read.reached;
    fakeSock.query.mockRejectedValueOnce(new Error('Timed Out'));
    await expect(adapter.logout()).rejects.toThrow('Timed Out');
    // The session evicts the engine now, the account still linked; then the target read answers.
    expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    read.release();

    expect(await handing).toBe(false);
    expect(onMessageReaction).not.toHaveBeenCalled();
  });

  it('still announces a handed-back change while the engine is READY, once', async () => {
    const onMessageReaction = jest.fn();
    const adapter = await ready(onMessageReaction);
    const read = holdRead();
    const handing = adapter.redeliverInbound(JSON.stringify(kept));
    await read.reached;
    read.release();

    expect(await handing).toBe(true);
    expect(onMessageReaction).toHaveBeenCalledTimes(1);
  });
});

// WhatsApp writes every id in lower case and Baileys compares them exactly, so `@G.US` named no chat it knew.
describe('BaileysAdapter and an id written in upper case', () => {
  const GROUP = '120363401234567890@g.us';
  const WRITTEN = '120363401234567890@G.US';
  const message = {
    key: { remoteJid: GROUP, fromMe: false, id: 'G1', participant: '628111@s.whatsapp.net' },
    message: { conversation: 'hi' },
    messageTimestamp: 1700000020,
  };

  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    fakeSock.fire('messages.upsert', { type: 'notify', messages: [message] });
    await new Promise(r => setImmediate(r));
    return adapter;
  };
  const modified = () =>
    fakeSock.chatModify.mock.calls.map(([change, jid]): unknown[] => [
      jid,
      ((change as { lastMessages?: Array<{ key: { id: string } }> }).lastMessages ?? []).map(m => m.key.id),
    ]);

  it('mutes the group', async () => {
    const adapter = await ready();

    await adapter.muteChat(WRITTEN, null);

    expect(modified()).toEqual([[GROUP, []]]);
  });

  it('archives the group keyed to the last message it holds for it', async () => {
    const adapter = await ready();

    await expect(adapter.archiveChat(WRITTEN, true)).resolves.toBe(true);

    expect(modified()).toEqual([[GROUP, ['G1']]]);
  });

  // After a restart memory holds no message of the chat, and the gateway's stored row keys the archive.
  it('archives the group keyed to the stored message when memory holds none', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    const stored = () => Promise.resolve({ id: 'G1', fromMe: false, author: '628111@c.us', timestamp: 1700000020 });

    await expect(adapter.archiveChat(WRITTEN, true, stored)).resolves.toBe(true);

    expect(modified()).toEqual([[GROUP, ['G1']]]);
  });

  it('asks WhatsApp for the phone of a privacy id', async () => {
    const adapter = await ready();
    const getPNForLID = jest.fn().mockResolvedValue('628111@s.whatsapp.net');
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn(), getPNForLID } };

    await adapter.resolveContactPhone('484848484848@LID');

    expect(getPNForLID.mock.calls).toEqual([['484848484848@lid']]);
  });

  it('forwards a message of the group named as its source', async () => {
    const adapter = await ready();
    fakeStore.getMessage.mockResolvedValue(message);

    await adapter.forwardMessage(WRITTEN, '628222@s.whatsapp.net', 'G1');

    expect(fakeSock.sendMessage).toHaveBeenCalledWith('628222@s.whatsapp.net', { forward: message }, uploadOption());
  });

  // A plugin reads a group with the id it was handed; the group routes write it canonical first.
  it('reads the group', async () => {
    const adapter = await ready();
    fakeSock.groupMetadata.mockResolvedValue({ id: GROUP, subject: 'G', participants: [] });

    await adapter.getGroupInfo(WRITTEN);

    expect(fakeSock.groupMetadata.mock.calls).toEqual([[GROUP]]);
  });

  it('reads the picture of a privacy id', async () => {
    const adapter = await ready();
    fakeSock.profilePictureUrl.mockResolvedValue('https://pps.whatsapp.net/p.jpg');

    await adapter.getProfilePicture('484848484848@LID');

    expect(fakeSock.profilePictureUrl.mock.calls).toEqual([['484848484848@lid', 'image']]);
  });

  it('sends to a broadcast list', async () => {
    const adapter = await ready();
    fakeSock.sendMessage.mockResolvedValue({ key: { id: 'B1', fromMe: true }, messageTimestamp: 1700000030 });

    await adapter.sendTextMessage('1700000000@BROADCAST', 'hi');

    expect(fakeSock.sendMessage.mock.calls.map(([jid]) => jid as unknown)).toStrictEqual(['1700000000@broadcast']);
  });
});

// WhatsApp Web reads `<n>.0@c.us` as the account `<n>`, the `.0` naming its agent, and so must every action addressed
// through Baileys, which would otherwise put the suffix in the user part.
describe('BaileysAdapter and a phone id with the .0 agent suffix', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const ready = async (): Promise<BaileysAdapter> => {
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    return adapter;
  };

  it('mutes the chat of the number', async () => {
    const adapter = await ready();

    await adapter.muteChat('6281234567890.0@c.us', null);

    expect(fakeSock.chatModify.mock.calls.map(([, jid]) => jid as unknown)).toStrictEqual([
      '6281234567890@s.whatsapp.net',
    ]);
  });

  it('shows typing in the chat of the number', async () => {
    const adapter = await ready();

    await adapter.sendChatState('6281234567890.0@c.us', 'typing');

    expect(fakeSock.sendPresenceUpdate.mock.calls).toEqual([['composing', '6281234567890@s.whatsapp.net']]);
  });

  // After a restart memory holds no message of the chat, and the gateway's stored row keys the write. The suffix names
  // the account however often it is written, on a privacy id as on a phone id.
  const stored = () => Promise.resolve({ id: 'S1', fromMe: false, timestamp: 1700000020 });
  const suffixed = [
    ['6281234567890@c.us', '6281234567890@s.whatsapp.net'],
    ['6281234567890.0@c.us', '6281234567890@s.whatsapp.net'],
    ['6281234567890.0.0@c.us', '6281234567890@s.whatsapp.net'],
    ['6281234567890.0.0.0@c.us', '6281234567890@s.whatsapp.net'],
    ['484848484848@lid', '484848484848@lid'],
    ['484848484848.0@lid', '484848484848@lid'],
    ['484848484848.0.0@lid', '484848484848@lid'],
    ['484848484848.0.0.0@lid', '484848484848@lid'],
  ];

  it.each(suffixed)(
    'archives the chat of %s as %s, keyed to the stored message when memory holds none',
    async (id, jid) => {
      const adapter = await ready();

      await expect(adapter.archiveChat(id, true, stored)).resolves.toBe(true);

      expect(
        fakeSock.chatModify.mock.calls.map(([change, target]): unknown[] => [
          target,
          ((change as { lastMessages?: Array<{ key: { id: string } }> }).lastMessages ?? []).map(m => m.key.id),
        ]),
      ).toEqual([[jid, ['S1']]]);
    },
  );

  // A device suffix, surrounding space or the hosted dialect is not how the engine keys a chat, however the agent is
  // written.
  it.each(['6281234567890.0.0:5@c.us', ' 6281234567890.0.0@c.us', '6281234567890.0.0@hosted'])(
    'keys no archive of %j to the stored message',
    async id => {
      const adapter = await ready();

      await expect(adapter.archiveChat(id, true, stored)).resolves.toBe(false);

      expect(fakeSock.chatModify).not.toHaveBeenCalled();
    },
  );

  it('remembers the phone WhatsApp gives for a privacy id under the account itself', async () => {
    const adapter = await ready();
    const getPNForLID = jest.fn().mockResolvedValue('6281234567890@s.whatsapp.net');
    fakeSock.signalRepository = { lidMapping: { getLIDForPN: jest.fn(), getPNForLID } };

    await expect(adapter.resolveContactPhone('484848484848.0@lid')).resolves.toBe('6281234567890');
    await expect(adapter.resolveContactPhone('484848484848@lid')).resolves.toBe('6281234567890');

    expect(getPNForLID.mock.calls).toEqual([['484848484848@lid']]);
  });

  it.each(suffixed)(
    'marks the chat of %s read as %s, up to the stored message it received when memory holds none',
    async (id, jid) => {
      const adapter = await ready();

      await expect(adapter.sendSeen(id, undefined, undefined, stored)).resolves.toBe(true);

      expect(fakeSock.readMessages).toHaveBeenCalledWith([{ remoteJid: jid, fromMe: false, id: 'S1' }]);
    },
  );
});

// History brings the state the account already had: kept, never announced. A live update, the replay of a change
// made while the session was away included, is announced once.
describe('BaileysAdapter chat.update', () => {
  beforeEach(() => {
    fakeSock.user = { id: '628999:1@s.whatsapp.net', name: 'Me' };
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  const chatStates = () => {
    const rows = new Map<string, ChatStateValue>();
    const write = (chatId: string, patch: Partial<ChatStateValue>): Promise<void> => {
      rows.set(chatId, { muteEndTime: null, archived: false, pinned: false, ...rows.get(chatId), ...patch });
      return Promise.resolve();
    };
    return {
      rows,
      get: (_sessionId: string, chatId: string) => rows.get(chatId),
      chatIds: () => [...rows.keys()],
      remember: (_sessionId: string, chatId: string, patch: Partial<ChatStateValue>) => write(chatId, patch),
      fold: (_sessionId: string, chatId: string, _twins: string[], patch: Partial<ChatStateValue>) =>
        write(chatId, patch),
      reload: () => Promise.resolve(),
      clearSession: () => Promise.resolve(),
      forget: () => Promise.resolve(),
      refreshSession: () => Promise.resolve(),
    };
  };

  const ready = async () => {
    const states = chatStates();
    const onChatUpdate = jest.fn();
    const adapter = new BaileysAdapter({
      sessionId: 'sess-1',
      dbSessionId: 'db-uuid-1',
      authDir: './data/baileys',
      messageStore: fakeStore,
      chatStateStore: states,
    });
    await adapter.initialize({ onChatUpdate });
    fakeSock.fire('connection.update', { connection: 'open' });
    return { adapter, states, onChatUpdate };
  };
  const settled = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  };

  it('keeps the state of a history chunk without announcing it, and announces the next live change', async () => {
    const { states, onChatUpdate } = await ready();

    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [{ id: '628111@s.whatsapp.net', name: 'Alice', archived: true, muteEndTime: -1 }],
      messages: [],
    });
    await settled();
    expect(states.rows.get('628111@s.whatsapp.net')).toMatchObject({ archived: true, muteEndTime: -1 });
    expect(onChatUpdate).not.toHaveBeenCalled();

    fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', archived: false }]);
    await settled();
    expect(onChatUpdate.mock.calls).toEqual([
      [{ chatId: '628111@c.us', muted: true, muteExpiration: 0, archived: false }],
    ]);
  });

  it('keeps a history chunk held for the messages of its flush quiet too', async () => {
    const { states, onChatUpdate } = await ready();
    const baileys = jest.requireMock<Record<string, jest.Mock>>('@whiskeysockets/baileys');
    baileys.getContentType.mockImplementation(realGetContentType);
    const pin = {
      key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'PIN' },
      message: { pinInChatMessage: {} },
    };

    // A count of two that ends in a message of no content of its own is held until its flush has been seen.
    fakeSock.fire('messaging-history.set', {
      contacts: [],
      chats: [{ id: '628111@s.whatsapp.net', archived: true, unreadCount: 2, messages: [{ message: pin }] }],
      messages: [],
    });
    await settled();
    expect(states.rows.get('628111@s.whatsapp.net')).toMatchObject({ archived: true });
    expect(onChatUpdate).not.toHaveBeenCalled();

    // The same route announces a live upsert.
    fakeSock.fire('chats.upsert', [
      { id: '120363@g.us', name: 'Team', archived: true, unreadCount: 2, messages: [{ message: pin }] },
    ]);
    await settled();
    expect(onChatUpdate.mock.calls).toEqual([[{ chatId: '120363@g.us', muted: false, archived: true }]]);
  });

  it('announces a live change made while the session was away once, and its replay again not at all', async () => {
    const { onChatUpdate } = await ready();
    const end = Date.now() + 3_600_000;

    fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', muteEndTime: end }]);
    fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', muteEndTime: end }]);
    await settled();

    expect(onChatUpdate.mock.calls).toEqual([
      [{ chatId: '628111@c.us', muted: true, muteExpiration: end, archived: false }],
    ]);
  });

  it('logs a consumer that throws and keeps applying the chat updates', async () => {
    const { adapter, onChatUpdate } = await ready();
    onChatUpdate.mockImplementation(() => {
      throw new Error('consumer down');
    });
    const warn = jest.spyOn((adapter as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn');

    fakeSock.fire('chats.update', [{ id: '628111@s.whatsapp.net', archived: true }]);
    await settled();

    expect(onChatUpdate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'chat.update consumer failed',
      expect.objectContaining({ chatId: '628111@c.us' }),
    );
    await expect(adapter.getChats()).resolves.toEqual([expect.objectContaining({ id: '628111@c.us', archived: true })]);
  });
});

describe('BaileysAdapter anti-ban socket hardening', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    fakeSock.user = undefined;
    fakeSock.resetEmitter();
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.useRealTimers();
  });

  /** Read the options the adapter passed to makeWASocket on its most recent call. */
  function lastSocketOptions(): Record<string, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
    return makeWASocket.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }

  it('connects without broadcasting presence so the client does not snap online like a bot', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    const opts = lastSocketOptions();
    expect(opts.markOnlineOnConnect).toBe(false);
    // A browser tuple is always sent — randomised by the package, or the built-in default.
    expect(Array.isArray(opts.browser)).toBe(true);
    expect(opts.browser).toHaveLength(3);
  });

  it('keeps the operator-chosen device label when BAILEYS_BROWSER_NAME is set', async () => {
    process.env.BAILEYS_BROWSER_NAME = 'AcmeDesk';
    const adapter = newAdapter();
    await adapter.initialize({});
    // The label is a trust signal in Linked Devices, so an explicit one is never randomised away.
    expect((lastSocketOptions().browser as string[])[0]).toBe('AcmeDesk');
  });

  it('falls back to plain Baileys behaviour when stealth connect is disabled', async () => {
    process.env.ANTIBAN_STEALTH_CONNECT = 'false';
    const adapter = newAdapter();
    await adapter.initialize({});
    const opts = lastSocketOptions();
    // No stealth config => the adapter must not set markOnlineOnConnect at all (Baileys' own default wins).
    expect(opts.markOnlineOnConnect).toBeUndefined();
    expect(opts.browser).toEqual(['OpenWA', 'Chrome', '120.0.0']);
  });

  it('honours the device label even with stealth connect disabled', async () => {
    process.env.ANTIBAN_STEALTH_CONNECT = 'false';
    process.env.BAILEYS_BROWSER_NAME = 'AcmeDesk';
    const adapter = newAdapter();
    await adapter.initialize({});
    expect(lastSocketOptions().browser).toEqual(['AcmeDesk', 'Chrome', '120.0.0']);
  });

  it('randomises the browser/version slots even when the label is pinned', async () => {
    process.env.BAILEYS_BROWSER_NAME = 'AcmeDesk';
    const adapter = newAdapter();
    await adapter.initialize({});
    const browser = lastSocketOptions().browser as string[];
    // Pinning a label must not also pin the rest of the fingerprint back to the shared default.
    expect(browser[0]).toBe('AcmeDesk');
    expect(browser).toHaveLength(3);
  });

  it('ramps presence online only after a delay, never at the instant of connect', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.user = { id: '628999:12@s.whatsapp.net', name: 'Me' };
    fakeSock.fire('connection.update', { connection: 'open' });
    // Connecting must NOT announce presence — that is the automation tell we are avoiding.
    expect(fakeSock.sendPresenceUpdate).not.toHaveBeenCalled();
    // The ramp window is randomised in [30s, 90s]; past the ceiling it must have fired exactly once.
    jest.advanceTimersByTime(90_001);
    await Promise.resolve();
    expect(fakeSock.sendPresenceUpdate).toHaveBeenCalledTimes(1);
    expect(fakeSock.sendPresenceUpdate).toHaveBeenCalledWith('available');
  });

  it('cancels a pending presence ramp when the connection closes first', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    // A close mid-ramp must cancel it, or the delayed update fires against a dead socket.
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    jest.advanceTimersByTime(90_001);
    await Promise.resolve();
    expect(fakeSock.sendPresenceUpdate).not.toHaveBeenCalled();
  });

  it('cancels a pending presence ramp on disconnect()', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    await adapter.disconnect();
    jest.advanceTimersByTime(90_001);
    await Promise.resolve();
    expect(fakeSock.sendPresenceUpdate).not.toHaveBeenCalled();
  });

  it('does not ramp presence when stealth connect is disabled', async () => {
    process.env.ANTIBAN_STEALTH_CONNECT = 'false';
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const adapter = newAdapter();
    await adapter.initialize({});
    fakeSock.fire('connection.update', { connection: 'open' });
    jest.advanceTimersByTime(90_001);
    await Promise.resolve();
    expect(fakeSock.sendPresenceUpdate).not.toHaveBeenCalled();
  });

  it('scores unexpected disconnects as ban risk and clears on reconnect', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    expect(adapter.getConnectionHealth()).toBeNull(); // nothing recorded yet

    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    fakeSock.fire('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 403 } } },
    });
    const health = adapter.getConnectionHealth();
    // A 403 is the classic "WhatsApp is unhappy with you" signal, so it must register.
    expect(health).not.toBeNull();
    expect(['low', 'medium', 'high', 'critical']).toContain(health!.risk);
    expect(health!.stats?.forbiddenErrors ?? 0).toBeGreaterThan(0);
  });

  it('does not score an intentional disconnect as a ban signal', async () => {
    const adapter = newAdapter();
    await adapter.initialize({});
    await adapter.disconnect();
    fakeSock.fire('connection.update', { connection: 'close' });
    // Operator-initiated shutdowns are not evidence of anything; health must stay untouched.
    expect(adapter.getConnectionHealth()).toBeNull();
  });

  it('still reconnects on 515/428 despite the package classifying them as fatal', async () => {
    // Regression guard: baileys-antiban's classifyDisconnect() reports 515 (restartRequired, fired
    // right after pairing) and 428 (connectionClosed) as fatal/do-not-reconnect. Honouring that would
    // leave every freshly-paired session permanently stuck. Classification is diagnostics only.
    for (const statusCode of [515, 428]) {
      fakeSock.resetEmitter();
      jest.clearAllMocks();
      const adapter = newAdapter();
      await adapter.initialize({});
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const makeWASocket = jest.requireMock('@whiskeysockets/baileys').default as jest.Mock;
      makeWASocket.mockClear();
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      try {
        fakeSock.fire('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode } } },
        });
        jest.advanceTimersByTime(1_000);
        await new Promise(r => setImmediate(r));
        expect(makeWASocket).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    }
  });
});
