import { ForbiddenException } from '@nestjs/common';
import { Client } from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { EngineNotSentError, provesNothingSent } from '../../common/errors/engine-not-sent.error';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';

// The library's own page code: the functions it ships into WhatsApp Web, which `LoadUtils` installs as `window.WWebJS`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils') as { LoadUtils: () => void };

/**
 * A status and a channel post go through functions of WhatsApp Web that do not throw for a post that failed: they answer
 * it. whatsapp-web.js read nothing of a status's answer, and marked a channel post sent whatever its answer was, so
 * either was reported as posted. It also returned the message it had built, while a status is posted as another one: a
 * text gets an id of its own, and every status is keyed by the account's LID, so the id handed out deleted nothing.
 *
 * The page answers as build 2.3000.1060640977 does, read off its scripts. The send is the library's own, with
 * scripts/patch-wwebjs-status.js and scripts/patch-wwebjs-send-error.js applied to it.
 */
describe('what a post answers', () => {
  const STATUS = 'status@broadcast';
  const CHANNEL = '120363401234567890@newsletter';
  const PHONE = '6281234567890@c.us';
  const LID = '1112223334445@lid';
  const g = globalThis as unknown as { window?: Record<string, unknown> & { WWebJS?: Record<string, unknown> } };

  afterEach(() => {
    delete g.window;
  });

  /** `status` and `channel` are what WhatsApp Web answers a post; the acks it gave the channel post are in `acks`. */
  const setup = (answer: { status?: (msg: unknown) => unknown; channel?: unknown }) => {
    const acks: number[] = [];
    class MsgKey {
      readonly $1: string;
      constructor(readonly key: { to: unknown; id: string; participant?: unknown }) {
        this.$1 = ['true', key.to, key.id, ...(key.participant ? [key.participant] : [])].map(String).join('_');
      }
      static newId = () => Promise.resolve('BUILT');
    }
    class Msg {
      constructor(readonly data: { id: MsgKey; body?: string; t?: number }) {}
      get body() {
        return this.data.body;
      }
      set t(t: number) {
        this.data.t = t;
      }
      updateAck = (ack: number) => void acks.push(ack);
      serialize = () => ({ ...this.data, id: { ...this.data.id, fromMe: true, id: this.data.id.key.id, remote: '' } });
    }
    const status = answer.status ?? ((msg: unknown) => ({ messageSendResult: 'OK', msg }));
    const posted = (id: string) => new Msg({ id: new MsgKey({ to: STATUS, id, participant: LID }), t: 1_800_000_000 });
    const chatOf = (id: string) => ({
      id: {
        toString: () => id,
        toJid: () => id,
        isLid: () => false,
        isGroup: () => false,
        isStatus: () => id === STATUS,
      },
      msgs: { add: () => undefined },
    });
    const modules: Record<string, unknown> = {
      WAWebChatGetters: {
        getIsNewsletter: (chat: { id: unknown }) => String(chat.id) === CHANNEL,
        getIsBroadcast: (chat: { id: unknown }) => String(chat.id) === STATUS,
      },
      WALinkify: { findLink: () => undefined, findLinks: () => [] },
      WAWebUserPrefsMeUser: { getMaybeMeLidUser: () => LID, getMaybeMePnUser: () => PHONE },
      WAWebMsgKey: MsgKey,
      WAWebWidFactory: { asUserWidOrThrow: (id: string) => id },
      WAWebGetEphemeralFieldsMsgActionsUtils: { getEphemeralFields: () => ({}) },
      WAWebCollections: { Msg: { modelClass: Msg } },
      WAWebSendStatusMsgAction: {
        sendStatusTextMsgAction: () => Promise.resolve(status(posted('POSTED'))),
        sendStatusMediaMsgAction: ({ mediaMsgData }: { mediaMsgData: { id: MsgKey } }) =>
          Promise.resolve(status(posted(mediaMsgData.id.key.id))),
      },
      WAWebMsgDataFromModel: { msgDataFromMsgModel: (msg: Msg) => msg.data },
      WAWebNewsletterUpdateMsgsRecordsJob: {
        addNewsletterMsgsRecords: () => Promise.resolve(),
        updateNewsletterMsgRecord: () => Promise.resolve(),
      },
      WAWebNewsletterSendMessageJob: { sendNewsletterMessageJob: () => Promise.resolve(answer.channel) },
    };
    g.window = { require: (name: string) => modules[name], crypto: globalThis.crypto };
    LoadUtils();
    Object.assign(g.window.WWebJS as object, {
      getChat: (id: string) => Promise.resolve(chatOf(id)),
      sendSeen: () => Promise.resolve(true),
      processMediaData: () => Promise.resolve({ type: 'image' }),
    });

    const client: Record<string, unknown> = {
      pupBrowser: { connected: true },
      pupPage: {
        isClosed: () => false,
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
    };
    client.sendMessage = (...args: Parameters<Client['sendMessage']>) =>
      Client.prototype.sendMessage.apply(client as unknown as Client, args);
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { client: unknown }).client = client;
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    return { adapter, acks };
  };

  const failureOf = (attempt: Promise<unknown>): Promise<unknown> =>
    attempt.then(
      () => {
        throw new Error('expected the post to fail');
      },
      (error: unknown) => error,
    );

  describe.each([
    ['text', 'POSTED', (a: WhatsAppWebJsAdapter) => a.postTextStatus('hello', {})],
    ['image', 'BUILT', (a: WhatsAppWebJsAdapter) => a.postImageStatus({ mimetype: 'image/png', data: 'aGk=' }, {})],
  ] as const)('%s status', (_kind, id, post) => {
    it('answers the id of the message WhatsApp Web posted', async () => {
      await expect(post(setup({}).adapter)).resolves.toMatchObject({ statusId: `true_${STATUS}_${id}_${LID}` });
    });

    it('answers a 500 with the reason when WhatsApp Web reports that the post failed', async () => {
      const failure = await failureOf(post(setup({ status: () => ({ messageSendResult: 'ERROR_UNKNOWN' }) }).adapter));

      expect(failure).toBeInstanceOf(EnginePageError);
      expect((failure as Error).message).toContain('ERROR_UNKNOWN');
      // WhatsApp Web gives one code to a refusal and to an answer it did not get, so the post may be out.
      expect(provesNothingSent(failure)).toBe(false);
    });

    it('answers the message the library built on a build that says nothing of the post', async () => {
      await expect(post(setup({ status: () => undefined }).adapter)).resolves.toMatchObject({
        statusId: `true_${STATUS}_BUILT_${PHONE}`,
      });
    });
  });

  describe.each([
    ['text', (a: WhatsAppWebJsAdapter) => a.sendTextMessage(CHANNEL, 'hello')],
    ['poll', (a: WhatsAppWebJsAdapter) => a.sendPollMessage(CHANNEL, { name: 'Lunch?', options: ['Yes', 'No'] })],
  ] as const)('%s channel post', (_kind, post) => {
    it('answers the id and time of a post WhatsApp took', async () => {
      const { adapter, acks } = setup({ channel: { success: true, serverId: 7, ack: { t: 1_800_000_001 } } });

      await expect(post(adapter)).resolves.toMatchObject({ id: `true_${CHANNEL}_BUILT` });
      expect(acks).toEqual([1]);
    });

    it.each([
      ['403', ForbiddenException, false],
      ['404', ForbiddenException, false],
      ['429', EngineThrottledError, true],
      ['408', EngineNotSentError, false],
      ['500', EngineNotSentError, false],
    ])('answers a post WhatsApp refused with %s, and marks it failed', async (code, type, counted) => {
      const { adapter, acks } = setup({ channel: { success: false, ack: { t: 1_800_000_001, error: code } } });

      const failure = await failureOf(post(adapter));

      expect(failure).toBeInstanceOf(type);
      expect((failure as Error).message).toContain(code);
      expect(sentNothing(failure)).toBe(true);
      // Only a rate limit says something of the account.
      expect(countsTowardSendBreaker(failure)).toBe(counted);
      expect(acks).toEqual([-1]);
    });
  });
});
