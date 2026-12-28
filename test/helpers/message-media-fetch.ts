import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { HookManager } from '../../src/core/hooks';
import { EngineRegistry } from '../../src/engine/engine-registry.service';
import type {
  FoundMessageMedia,
  IncomingMessage,
  IWhatsAppEngine,
  MessageMediaFile,
} from '../../src/engine/interfaces/whatsapp-engine.interface';
import { ChatMediaArchiveService } from '../../src/modules/chat-media/chat-media-archive.service';
import { Message, MessageDirection, MessageStatus } from '../../src/modules/message/entities/message.entity';
import { MessageService } from '../../src/modules/message/message.service';
import { MessageProjector } from '../../src/modules/session/message-projector.service';

export const SESSION = '44444444-4444-4444-8444-444444444444';
export const CHAT = '628111@c.us';
export const SELF = '628222@c.us';
export const ID = 'false_628111@c.us_AAAA';
export const BYTES = Buffer.from('the file of the message');
export const FILE: MessageMediaFile = { mimetype: 'image/jpeg', data: BYTES.toString('base64') };

const DAY_MS = 24 * 60 * 60 * 1000;
export const daysAgo = (days: number): Date => new Date(Math.floor((Date.now() - days * DAY_MS) / 1000) * 1000);

/** The message as the engine describes it, with its file left out. */
export const described = (over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  id: ID,
  chatId: CHAT,
  from: CHAT,
  to: SELF,
  body: 'a caption',
  type: 'image',
  timestamp: daysAgo(1).getTime() / 1000,
  fromMe: false,
  isGroup: false,
  kind: 'individual',
  media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: BYTES.length },
  ...over,
});

/**
 * The message service over a real database, with the projector and the archive it stores through, a store that keeps
 * its files in memory, and an engine that answers `found` and `file`.
 */
export function mediaFetch(ds: DataSource, settings: Record<string, unknown> = {}) {
  const messages = ds.getRepository(Message);
  const files = new Map<string, Buffer>();
  const gone = (): Promise<never> => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  const storage = {
    putFile: (key: string, data: Buffer) => Promise.resolve(void files.set(key, data)),
    deleteFile: (key: string) => Promise.resolve(void files.delete(key)),
    openFile: jest.fn((key: string): Promise<{ stream: Readable; size?: number }> => {
      const data = files.get(key);
      return data ? Promise.resolve({ stream: Readable.from([data]), size: data.length }) : gone();
    }),
  };
  const config = {
    get: (key: string, fallback?: unknown) => (key in settings ? settings[key] : fallback),
  } as unknown as ConfigService;
  const archive = new ChatMediaArchiveService(messages, storage as never, config);

  const engines = new EngineRegistry();
  const download = jest.fn((): Promise<MessageMediaFile> => Promise.resolve(FILE));
  const findMessageMedia = jest.fn<Promise<FoundMessageMedia>, [chatId: string, messageId: string]>(() =>
    Promise.resolve({ message: described(), download }),
  );
  const engine = { findMessageMedia } as unknown as IWhatsAppEngine;
  engines.set(SESSION, engine);

  const lids = {
    findPhoneForLid: jest.fn().mockResolvedValue(null),
    findLidsForPhone: jest.fn().mockResolvedValue([]),
  };
  const hooks = new HookManager();
  const ownership = { owns: jest.fn(() => true) };
  const dispatch = jest.fn().mockResolvedValue(undefined);
  const emitted: Record<string, jest.Mock> = {};
  const projector = new MessageProjector(
    messages,
    { update: jest.fn().mockResolvedValue({ affected: 1 }) } as never,
    engines,
    new Proxy(emitted, { get: (made, name: string) => (made[name] ??= jest.fn()) }) as never,
    { dispatch } as never,
    hooks,
    {} as never,
    { resolveSenderPhone: jest.fn().mockResolvedValue(null) } as never,
    config,
    archive,
    undefined,
    lids as never,
    ownership as never,
  );
  const service = new MessageService(
    messages,
    engines,
    projector,
    hooks,
    lids as never,
    {} as never,
    {} as never,
    archive,
    storage as never,
  );

  return {
    messages,
    files,
    storage,
    archive,
    engines,
    engine,
    lids,
    hooks,
    ownership,
    dispatch,
    projector,
    service,
    findMessageMedia,
    download,
    fetch: (messageId = ID, chatId = CHAT) => service.storeChatMedia(SESSION, chatId, messageId),
    /** The bytes the media route serves. */
    served: async (messageId = ID, chatId = CHAT): Promise<Buffer> =>
      Buffer.concat(await (await service.getChatMedia(SESSION, chatId, messageId)).stream.toArray()),
    row: (messageId = ID) => messages.findOneBy({ sessionId: SESSION, waMessageId: messageId }),
    /** A stored message whose file was left out as it arrived. */
    store: (over: Partial<Message> = {}) =>
      messages.save(
        messages.create({
          id: randomUUID(),
          sessionId: SESSION,
          waMessageId: ID,
          chatId: CHAT,
          from: CHAT,
          to: SELF,
          body: 'a caption',
          type: 'image',
          direction: MessageDirection.INCOMING,
          timestamp: daysAgo(1).getTime() / 1000,
          status: MessageStatus.SENT,
          createdAt: daysAgo(1),
          metadata: {
            media: { mimetype: 'image/jpeg', filename: 'photo.jpg', omitted: true, sizeBytes: BYTES.length },
            isForwarded: true,
          },
          ...over,
        }),
      ),
  };
}

export type MediaFetch = ReturnType<typeof mediaFetch>;

/** Hand a change of the message over as the engine reports it, and wait until it is written. */
export async function react(fetch: MediaFetch, reaction: string): Promise<void> {
  fetch.projector.applyReactionQueued(SESSION, { messageId: ID, chatId: CHAT, reaction, senderId: CHAT });
  await settled(fetch);
}

export async function edit(fetch: MediaFetch, body: string): Promise<void> {
  fetch.projector.applyMessageEditQueued(SESSION, {
    messageId: ID,
    chatId: CHAT,
    body,
    senderId: CHAT,
    from: CHAT,
    to: SELF,
    fromMe: false,
    isGroup: false,
    type: 'image',
    hasMedia: true,
    timestamp: Math.floor(Date.now() / 1000),
  });
  await settled(fetch);
}

/** `actor`: who made it, which Baileys says and whatsapp-web.js does not. */
export async function revoke(fetch: MediaFetch, chatId = CHAT, actor?: { fromMe: boolean }): Promise<void> {
  fetch.projector.handleMessageRevoked(
    SESSION,
    fetch.engine,
    {
      id: ID,
      revokedId: ID,
      chatId,
      from: chatId,
      to: SELF,
      type: 'revoked',
      body: '',
      timestamp: Math.floor(Date.now() / 1000),
    },
    actor,
  );
  await settled(fetch);
}

/** Deliver the message live, as the engine does once its file is downloaded, and wait until it is stored and announced. */
export async function arrive(fetch: MediaFetch, message = described()): Promise<void> {
  if (message.fromMe) fetch.projector.handleOwnSendEcho(SESSION, fetch.engine, message);
  else fetch.projector.handleInboundMessage(SESSION, fetch.engine, message);
  await fetch.projector.drainInboundCommits(SESSION, 5_000);
}

/** The events that went to the webhooks, in order. */
export const announced = (fetch: MediaFetch): string[] =>
  fetch.dispatch.mock.calls.map(([, event]: [string, string]) => event);

/** A plugin that rewrites the text of each message, and takes what it quotes out. */
export function redact(fetch: MediaFetch): void {
  for (const event of ['message:received', 'message:sent'] as const) {
    fetch.hooks.register('plugin', event, ({ data }) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { quotedMessage, ...rest } = data as IncomingMessage;
      return Promise.resolve({ continue: true, data: { ...rest, body: 'redacted' } });
    });
  }
}

/** The changes of a message are written one after the other: one queued now runs once those before it have ended. */
export const settled = (fetch: MediaFetch): Promise<void> =>
  new Promise(resolve =>
    setImmediate(() =>
      fetch.projector.enqueueMessageMutation(SESSION, ID, () => {
        resolve();
        return Promise.resolve();
      }),
    ),
  );
