import { NotFoundException } from '@nestjs/common';
import type { Client } from 'whatsapp-web.js';
import { ChatLabelsUnsupportedError } from '../../common/errors/chat-labels-unsupported.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { LabelNotFoundError } from '../../common/errors/label-not-found.error';
import { WwebjsLabels } from './wwebjs-labels';
import { type WwebjsEngineHost } from './wwebjs-host';

/**
 * One label is put on a chat or taken off it. whatsapp-web.js can only replace the whole set of a chat, through a
 * function of the page that answers before the change is stored, so a change read the set before the last one was in it
 * and undid it, and one WhatsApp Web did not store was reported as done.
 *
 * The page answers as build 2.3000.1060640977 does, read off its scripts: `addOrRemoveLabels` answers nothing,
 * `addOrRemoveLabelsWithResult` answers when the change is stored, and `null` for one that was not. It finds the chat of
 * a migrated contact, keyed by its lid, for the phone id as well.
 */
describe('label changes of one chat', () => {
  const CHAT = '628123456789@c.us';
  const LID_CHAT = '159442138038327@lid';
  const UNKNOWN_NUMBER = '628111000001@c.us';
  const g = globalThis as unknown as { window?: unknown };

  afterEach(() => {
    delete g.window;
  });

  type Action = { id: string; type: 'add' | 'remove' };
  type PageChat = { labels?: string[] };

  const setup = ({
    labels = [] as string[] | undefined,
    platform = 'smbi',
    stores = true,
    older = false,
    failure = 'No LID for user',
  } = {}) => {
    const chat: PageChat = { labels };
    const asked: Action[][] = [];
    const change = (actions: Action[], chats: PageChat[]): Promise<unknown> => {
      asked.push(actions);
      return new Promise(resolve => setTimeout(resolve, 5)).then(() => {
        if (!stores) return null;
        for (const target of chats) {
          const ids = new Set(target.labels);
          for (const { id, type } of actions) ids[type === 'add' ? 'add' : 'delete'](id);
          target.labels = [...ids];
        }
        return actions;
      });
    };
    const Label = {
      get: (id: string) => ['1', '2'].find(known => known === id),
      ...(older
        ? { addOrRemoveLabels: change }
        : { addOrRemoveLabels: (...a: Parameters<typeof change>) => void change(...a) }),
      ...(older ? {} : { addOrRemoveLabelsWithResult: change }),
    };
    g.window = {
      WWebJS: {
        getChat: (id: string) =>
          id === UNKNOWN_NUMBER
            ? Promise.reject(new Error(failure))
            : Promise.resolve([CHAT, LID_CHAT].includes(id) ? chat : undefined),
      },
      require: (name: string) =>
        ({ WAWebConnModel: { Conn: { platform } }, WAWebCollections: { Label } })[name as 'WAWebCollections'],
    };
    const client = {
      pupPage: {
        evaluate: (fn: (...a: unknown[]) => unknown, ...a: unknown[]) => Promise.resolve().then(() => fn(...a)),
      },
    };
    const host = {
      ensureReady: jest.fn(),
      getClient: () => client as unknown as Client,
      isPageTransportError: () => false,
      reportIfPageTransportError: jest.fn(),
      logger: { debug: jest.fn() },
    } as unknown as WwebjsEngineHost;
    return { adapter: new WwebjsLabels(host), chat, asked };
  };

  it('keeps both labels when two ids of one chat each add one at the same time', async () => {
    const { adapter, chat } = setup();

    await Promise.all([adapter.addLabelToChat(CHAT, '1'), adapter.addLabelToChat(LID_CHAT, '2')]);

    expect([...chat.labels!].sort()).toEqual(['1', '2']);
  });

  it('does not restore a removed label when another one is added at the same time', async () => {
    const { adapter, chat } = setup({ labels: ['1'] });

    await Promise.all([adapter.removeLabelFromChat(CHAT, '1'), adapter.addLabelToChat(LID_CHAT, '2')]);

    expect(chat.labels).toEqual(['2']);
  });

  it.each([
    ['the current builds', false],
    ['a build whose only function answers for itself', true],
  ])('answers once the label is on the chat, on %s', async (_build, older) => {
    const { adapter, chat, asked } = setup({ older });

    await adapter.addLabelToChat(CHAT, '1');
    expect(chat.labels).toEqual(['1']);
    await adapter.removeLabelFromChat(CHAT, '1');
    expect(chat.labels).toEqual([]);
    expect(asked).toEqual([[{ id: '1', type: 'add' }], [{ id: '1', type: 'remove' }]]);
  });

  it('answers a 503 for a change WhatsApp Web did not store', async () => {
    const { adapter } = setup({ stores: false });

    await expect(adapter.addLabelToChat(CHAT, '1')).rejects.toBeInstanceOf(EngineTransportError);
  });

  it('answers a 404 for a label the account does not have, and asks nothing of the page', async () => {
    const { adapter, asked } = setup();

    await expect(adapter.addLabelToChat(CHAT, '999')).rejects.toBeInstanceOf(LabelNotFoundError);
    expect(asked).toEqual([]);
  });

  it.each([
    ['has other labels', ['2']],
    ['has no label at all', undefined],
  ])('takes off a label the chat does not carry without asking the page, when it %s', async (_state, labels) => {
    const { adapter, asked } = setup({ labels });

    await expect(adapter.removeLabelFromChat(CHAT, '1')).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });

  it.each([
    ['a chat the page does not know', 'smbi', '628999@c.us', NotFoundException],
    ['a number the page knows no lid of', 'smbi', UNKNOWN_NUMBER, NotFoundException],
    ['an account without WhatsApp Business', 'android', CHAT, ChatLabelsUnsupportedError],
  ])('refuses %s, and asks nothing of the page', async (_case, platform, chatId, type) => {
    const { adapter, asked } = setup({ platform });

    await expect(adapter.addLabelToChat(chatId, '1')).rejects.toBeInstanceOf(type);
    await expect(adapter.removeLabelFromChat(chatId, '1')).rejects.toBeInstanceOf(type);
    expect(asked).toEqual([]);
  });

  it('leaves any other failure to look the chat up as it is', async () => {
    const { adapter } = setup({ failure: 'something else' });

    await expect(adapter.addLabelToChat(UNKNOWN_NUMBER, '1')).rejects.toThrow('something else');
  });

  it('takes the consumer app of WhatsApp Business on Android as one', async () => {
    const { adapter, chat } = setup({ platform: 'smba' });

    await adapter.addLabelToChat(CHAT, '1');
    expect(chat.labels).toEqual(['1']);
  });
});
