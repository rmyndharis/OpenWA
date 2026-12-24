import { BadRequestException } from '@nestjs/common';
import * as wwebjs from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { MessageNotFoundError } from '../../common/errors/message-not-found.error';

const { Client, Message } = wwebjs as unknown as { Client: { prototype: object }; Message: { prototype: object } };

/**
 * WhatsApp Web throws a reaction or a vote a chat did not take, and answers one a channel did not take. whatsapp-web.js
 * drops that answer, so the gateway reported a reaction or a vote that never reached the channel.
 *
 * The page answers as build 2.3000.1060640977 does, read off its scripts: a reaction answers its send result, or nothing
 * for an account whose channel reactions are switched off, and the vote of a channel answers it to a function that
 * answers nothing itself. `react` and `vote` are the library's own.
 */
describe('a reaction or a vote in a channel', () => {
  const CHANNEL = '120363000000000001@newsletter';
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
  });

  type Post = { serverId: number | null; pollOptions: { name: string; localId: number }[] };

  const setup = ({
    result = 'OK',
    serverId = 101,
    type = 'poll_creation',
    chat = CHANNEL,
  }: { result?: string | null; serverId?: number | null; type?: string; chat?: string } = {}) => {
    const id = `false_${chat}_3EB0AAAA`;
    const sent: unknown[] = [];
    const post: Post = {
      serverId,
      pollOptions: ['Yes', 'No'].map((name, localId) => ({ name, localId })),
    };
    const send = (what: unknown) => {
      sent.push(what);
      return Promise.resolve(result);
    };
    const modules: Record<string, unknown> = {
      // The page holds the post in its store only, so it is asked for there.
      WAWebCollections: { Msg: { get: () => undefined, getMessagesById: () => Promise.resolve({ messages: [post] }) } },
      WAWebSendReactionMsgAction: {
        sendReactionToMsg: async (_post: Post, emoji: string) => {
          const messageSendResult = await send(emoji);
          return messageSendResult ? { messageSendResult } : undefined;
        },
      },
      WAWebNewsletterSendVoteMsgAction: { sendVote: (_post: Post, chosen: Set<number>) => send([...chosen]) },
      WAWebPollsSendVoteMsgAction: { sendVote: (_post: Post, chosen: Set<number>) => send([...chosen]).then(() => {}) },
    };
    g.window = { require: (name: string) => modules[name] };
    const client: Record<string, unknown> = {
      pupBrowser: { connected: true },
      pupPage: {
        isClosed: () => false,
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
      sendReaction: (Client.prototype as { sendReaction: unknown }).sendReaction,
    };
    const message = Object.assign(Object.create(Message.prototype) as object, {
      client,
      id: { _serialized: id, id: '3EB0AAAA' },
      type,
      pollOptions: post.pollOptions,
    });
    client.getChatById = () => Promise.resolve({ fetchMessages: () => Promise.resolve([message]) });

    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    return { adapter, id, sent, modules };
  };

  type Act = (adapter: WhatsAppWebJsAdapter, id: string, chat?: string) => Promise<void>;
  const react: Act = (adapter, id, chat = CHANNEL) => adapter.reactToMessage(chat, id, '👍');
  const vote: Act = (adapter, id, chat = CHANNEL) => adapter.votePoll(chat, id, ['No']);

  describe.each([
    ['reaction', react, '👍'],
    ['vote', vote, [1]],
  ] as [string, Act, unknown][])('the %s', (_name, act, asked) => {
    it('is done when WhatsApp took it', async () => {
      const { adapter, id, sent } = setup();

      await expect(act(adapter, id)).resolves.toBeUndefined();
      expect(sent).toEqual([asked]);
    });

    it('is a retryable failure when WhatsApp did not take it', async () => {
      const { adapter, id } = setup({ result: 'ERROR_NETWORK' });

      await expect(act(adapter, id)).rejects.toBeInstanceOf(EngineTransportError);
    });

    it('is a refusal when WhatsApp Web does not send it', async () => {
      const { adapter, id } = setup({ result: 'ERROR_CANCELLED' });

      await expect(act(adapter, id)).rejects.toBeInstanceOf(EngineRefusedError);
    });

    it('is not sent, and may be tried again, while the post has no server id', async () => {
      const { adapter, id, sent } = setup({ serverId: null });

      await expect(act(adapter, id)).rejects.toBeInstanceOf(EngineNotSentError);
      expect(sent).toEqual([]);
    });

    it('is a 404 for a post the page no longer holds', async () => {
      const { adapter, id, sent, modules } = setup();
      modules.WAWebCollections = {
        Msg: { get: () => undefined, getMessagesById: () => Promise.resolve({ messages: [] }) },
      };

      await expect(act(adapter, id)).rejects.toBeInstanceOf(MessageNotFoundError);
      expect(sent).toEqual([]);
    });

    it('is still the call of the library in a chat', async () => {
      const chat = '628111222333@c.us';
      const { adapter, id, sent } = setup({ chat, serverId: null });

      await expect(act(adapter, id, chat)).resolves.toBeUndefined();
      expect(sent).toEqual([asked]);
    });
  });

  it('leaves a vote to the library on a build without the function of a channel', async () => {
    const { adapter, id, sent, modules } = setup();
    delete modules.WAWebNewsletterSendVoteMsgAction;

    await expect(vote(adapter, id)).resolves.toBeUndefined();
    expect(sent).toEqual([[1]]);
  });

  it('refuses a reaction of an account whose channel reactions are switched off', async () => {
    const { adapter, id } = setup({ result: null });

    await expect(react(adapter, id)).rejects.toBeInstanceOf(EngineRefusedError);
  });

  it('answers a 400 for a vote on a post that is no poll', async () => {
    const { adapter, id, sent } = setup({ type: 'chat' });

    await expect(vote(adapter, id)).rejects.toBeInstanceOf(BadRequestException);
    expect(sent).toEqual([]);
  });
});
