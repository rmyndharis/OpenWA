import { EventEmitter } from 'events';
import { type Client } from 'whatsapp-web.js';
import { MUTE_BRIDGE_BINDING, registerMuteListener, registerWwebjsChatEvents } from './wwebjs-chat-events';
import { type ChatUpdateEvent } from '../interfaces/whatsapp-engine.interface';

const flush = async () => {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

/** A client with a page whose bridge binding is exposed and whose page function answers `answer`. */
function setup(answer: Promise<unknown> = Promise.resolve('registered')) {
  const onChatUpdate = jest.fn<void, [ChatUpdateEvent]>();
  const logger = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  let bridge: ((change: unknown) => void) | undefined;
  // As Puppeteer has it: a name is taken before the browser is asked to add the binding, kept when that fails, and
  // refused from then on.
  const taken = new Set<string>();
  let failures = 0;
  const page = {
    exposeFunction: jest.fn((name: string, fn: (change: unknown) => void) => {
      if (taken.has(name)) {
        return Promise.reject(
          new Error(`Failed to add page binding with name ${name}: window['${name}'] already exists!`),
        );
      }
      taken.add(name);
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error('Target closed'));
      }
      bridge = fn;
      return Promise.resolve();
    }),
    evaluate: jest.fn(() => answer),
  };
  const client = Object.assign(new EventEmitter(), { pupPage: page });
  registerWwebjsChatEvents(client as unknown as Client, {
    logger: logger as never,
    getCallbacks: () => ({ onChatUpdate }),
  });
  return {
    client,
    page,
    logger,
    onChatUpdate,
    bridge: (change: unknown) => bridge?.(change),
    /** The next `count` bindings exposed fail in the browser, after their names were taken. */
    failExposures: (count: number) => (failures = count),
  };
}

const chat = (over: Record<string, unknown> = {}) => ({
  id: { _serialized: '628111@c.us' },
  isMuted: false,
  muteExpiration: 0,
  ...over,
});

describe('whatsapp-web.js chat_archived (chat.update)', () => {
  it('reports the archive with the mute the chat holds, mapped as the chat list maps it', () => {
    const { client, onChatUpdate } = setup();

    client.emit('chat_archived', chat(), true, false);
    client.emit('chat_archived', chat({ isMuted: true, muteExpiration: 1786000000 }), false, true);
    client.emit('chat_archived', chat({ isMuted: true, muteExpiration: -1 }), true, false);

    expect(onChatUpdate.mock.calls).toEqual([
      [{ chatId: '628111@c.us', muted: false, archived: true }],
      [{ chatId: '628111@c.us', muted: true, muteExpiration: 1786000000000, archived: false }],
      [{ chatId: '628111@c.us', muted: true, muteExpiration: 0, archived: true }],
    ]);
  });

  // The library reads the chat again before it raises the event, so two quick changes can arrive out of order.
  it('reports the archive flag the chat holds when the events of two changes arrive out of order', () => {
    const { client, onChatUpdate } = setup();

    client.emit('chat_archived', chat({ archived: false }), false, true);
    client.emit('chat_archived', chat({ archived: false }), true, false);

    expect(onChatUpdate.mock.calls).toEqual([
      [{ chatId: '628111@c.us', muted: false, archived: false }],
      [{ chatId: '628111@c.us', muted: false, archived: false }],
    ]);
  });

  it('reports nothing for a state the archive did not change, or a chat the library could not read', () => {
    const { client, logger, onChatUpdate } = setup();

    client.emit('chat_archived', chat(), true, true);
    // A flag the page model moves between unset and false did not change.
    client.emit('chat_archived', chat(), false, undefined);
    client.emit('chat_archived', chat(), undefined, false);
    client.emit('chat_archived', undefined, true, false);

    expect(onChatUpdate).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith('Dropped an archive change whose chat could not be read');
  });

  it('logs a consumer that throws rather than throwing into the client', () => {
    const { client, logger, onChatUpdate } = setup();
    onChatUpdate.mockImplementation(() => {
      throw new Error('consumer down');
    });

    expect(() => client.emit('chat_archived', chat(), true, false)).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith('Error processing a chat_archived event', 'Error: consumer down');
  });
});

describe('whatsapp-web.js chat_removed (chat.update)', () => {
  it('reports a deleted chat that was muted or archived as neither', () => {
    const { client, onChatUpdate } = setup();

    client.emit('chat_removed', chat({ isMuted: true, muteExpiration: -1 }));
    client.emit('chat_removed', chat({ archived: true }));

    expect(onChatUpdate.mock.calls).toEqual([
      [{ chatId: '628111@c.us', muted: false, archived: false }],
      [{ chatId: '628111@c.us', muted: false, archived: false }],
    ]);
  });

  it('reports nothing for a deleted chat that was neither, or one the library could not read', () => {
    const { client, onChatUpdate } = setup();

    client.emit('chat_removed', chat({ archived: false }));
    client.emit('chat_removed', undefined);
    client.emit('chat_removed', chat({ id: undefined, archived: true }));

    expect(onChatUpdate).not.toHaveBeenCalled();
  });

  it('logs a consumer that throws rather than throwing into the client', () => {
    const { client, logger, onChatUpdate } = setup();
    onChatUpdate.mockImplementation(() => {
      throw new Error('consumer down');
    });

    expect(() => client.emit('chat_removed', chat({ archived: true }))).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith('Error processing a chat_removed event', 'Error: consumer down');
  });
});

describe('whatsapp-web.js mute bridge (chat.update)', () => {
  it('exposes the bridge once per page and registers the page listener on every ready', async () => {
    const { client, page } = setup();

    client.emit('ready');
    client.emit('ready');
    await flush();

    expect(page.exposeFunction).toHaveBeenCalledTimes(1);
    expect(page.exposeFunction).toHaveBeenCalledWith(MUTE_BRIDGE_BINDING, expect.any(Function));
    // A re-inject loads a new document, which needs the listener again; the page function keeps one per document.
    expect(page.evaluate.mock.calls).toEqual([
      [registerMuteListener, MUTE_BRIDGE_BINDING],
      [registerMuteListener, MUTE_BRIDGE_BINDING],
    ]);
  });

  it('reports a mute change with the chat archive flag the page read', async () => {
    const { client, bridge, onChatUpdate } = setup();
    client.emit('ready');
    await flush();

    bridge({ id: { _serialized: '628111@c.us' }, expiration: 1786000000, archived: false });
    bridge({ id: { $1: '120363@g.us' }, expiration: -1, archived: true });
    bridge({ id: '628111@c.us', expiration: 0, archived: false });

    expect(onChatUpdate.mock.calls).toEqual([
      [{ chatId: '628111@c.us', muted: true, muteExpiration: 1786000000000, archived: false }],
      [{ chatId: '120363@g.us', muted: true, muteExpiration: 0, archived: true }],
      [{ chatId: '628111@c.us', muted: false, archived: false }],
    ]);
    expect(onChatUpdate.mock.calls[2][0]).not.toHaveProperty('muteExpiration');
  });

  it('drops a mute change that names no chat, no end or no archive flag', async () => {
    const { client, bridge, logger, onChatUpdate } = setup();
    client.emit('ready');
    await flush();

    bridge({ expiration: 0, archived: false });
    bridge({ id: '628111@c.us', archived: false });
    bridge({ id: '628111@c.us', expiration: 0 });
    bridge(undefined);

    expect(onChatUpdate).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(4);
  });

  it('logs a consumer that throws on a mute change', async () => {
    const { client, bridge, logger, onChatUpdate } = setup();
    onChatUpdate.mockImplementation(() => {
      throw new Error('consumer down');
    });
    client.emit('ready');
    await flush();

    expect(() => bridge({ id: '628111@c.us', expiration: 0, archived: false })).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith('Error processing a mute change', 'Error: consumer down');
  });

  it('warns when the page has no Mute collection, and when the page cannot be asked', async () => {
    const missing = setup(Promise.resolve('missing'));
    missing.client.emit('ready');
    await flush();
    expect(missing.logger.warn).toHaveBeenCalledWith(
      'WhatsApp Web has no Mute collection to listen to: chat.update will not report mute changes on this page',
    );

    const failing = setup(Promise.reject(new Error('Execution context was destroyed')));
    failing.client.emit('ready');
    await flush();
    expect(failing.logger.warn).toHaveBeenCalledWith(
      'Could not install the mute bridge: chat.update will not report mute changes on this page',
      { error: 'Error: Execution context was destroyed' },
    );
  });

  it('exposes the bridge again on the next ready, under another name, when exposing it failed', async () => {
    const { client, page, logger, bridge, onChatUpdate, failExposures } = setup();
    failExposures(2);

    client.emit('ready');
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(page.evaluate).not.toHaveBeenCalled();

    // The name the first attempt took is refused from then on, so the second attempt asks for another, and the third.
    client.emit('ready');
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(page.evaluate).not.toHaveBeenCalled();

    client.emit('ready');
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(page.exposeFunction.mock.calls.map(([name]) => name)).toEqual([
      MUTE_BRIDGE_BINDING,
      `${MUTE_BRIDGE_BINDING}1`,
      `${MUTE_BRIDGE_BINDING}2`,
    ]);
    expect(page.evaluate.mock.calls).toEqual([[registerMuteListener, `${MUTE_BRIDGE_BINDING}2`]]);

    // Once exposed it is kept, and a later ready lists the page function again under the name that worked.
    client.emit('ready');
    await flush();
    expect(page.exposeFunction).toHaveBeenCalledTimes(3);
    expect(page.evaluate.mock.calls[1]).toEqual([registerMuteListener, `${MUTE_BRIDGE_BINDING}2`]);
    bridge({ id: '628111@c.us', expiration: 0, archived: false });
    expect(onChatUpdate).toHaveBeenCalledTimes(1);
  });

  it('leaves a client without a page alone', async () => {
    const logger = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const client = Object.assign(new EventEmitter(), { pupPage: null });
    registerWwebjsChatEvents(client as unknown as Client, { logger: logger as never, getCallbacks: () => ({}) });

    client.emit('ready');
    await flush();

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('registerMuteListener (runs in the page)', () => {
  type Listener = (model: { id?: unknown; expiration?: unknown }) => void;
  const scope = globalThis as { window?: unknown };

  /** A page whose collections module holds the given Mute and Chat collections. */
  function page(collections: Record<string, unknown> | (() => never)) {
    const delivered: unknown[] = [];
    const win: Record<string, unknown> = {
      require: (name: string) => {
        if (name !== 'WAWebCollections') throw new Error(`no module ${name}`);
        return typeof collections === 'function' ? collections() : collections;
      },
      [MUTE_BRIDGE_BINDING]: (change: unknown) => {
        delivered.push(change);
        return Promise.resolve();
      },
    };
    return { win, delivered };
  }
  const run = (win: Record<string, unknown>) => {
    scope.window = win;
    try {
      return registerMuteListener(MUTE_BRIDGE_BINDING);
    } finally {
      delete scope.window;
    }
  };

  it('listens to mute end changes once per document and hands each over with the chat archive flag', () => {
    const listeners: Array<[string, Listener]> = [];
    const archived = { archive: true };
    const { win, delivered } = page({
      Mute: { on: (event: string, listener: Listener) => listeners.push([event, listener]) },
      Chat: { get: (id: unknown) => (id === 'WID-ARCHIVED' ? archived : undefined) },
    });

    expect(run(win)).toBe('registered');
    expect(run(win)).toBe('present');
    expect(listeners.map(([event]) => event)).toEqual(['change:expiration']);

    scope.window = win;
    try {
      listeners[0][1]({ id: 'WID-ARCHIVED', expiration: 1786000000 });
      listeners[0][1]({ id: 'WID-UNKNOWN', expiration: 0 });
    } finally {
      delete scope.window;
    }
    expect(delivered).toEqual([
      { id: 'WID-ARCHIVED', expiration: 1786000000, archived: true },
      { id: 'WID-UNKNOWN', expiration: 0, archived: undefined },
    ]);
  });

  it('answers missing for a page without the collections module or without a Mute collection to listen to', () => {
    expect(
      run(
        page(() => {
          throw new Error('module gone');
        }).win,
      ),
    ).toBe('missing');
    expect(run(page({ Chat: {} }).win)).toBe('missing');
    expect(run(page({ Mute: {} }).win)).toBe('missing');
    expect(run({})).toBe('missing');
  });

  it('never throws into WhatsApp Web when the bridge fails, and handles a bridge call Node rejects', () => {
    const listeners: Listener[] = [];
    const { win } = page({ Mute: { on: (_event: string, listener: Listener) => listeners.push(listener) } });
    win[MUTE_BRIDGE_BINDING] = () => {
      throw new Error('binding gone');
    };
    run(win);

    scope.window = win;
    try {
      expect(() => listeners[0]({ id: 'WID', expiration: 0 })).not.toThrow();
      // A failed call in Node rejects the page's promise; handled, it leaves no unhandled rejection in the page.
      const caught = jest.fn<void, [() => unknown]>();
      win[MUTE_BRIDGE_BINDING] = () => ({ catch: caught });
      listeners[0]({ id: 'WID', expiration: 0 });
      expect(caught).toHaveBeenCalledWith(expect.any(Function));
      expect(caught.mock.calls[0][0]()).toBeUndefined();
    } finally {
      delete scope.window;
    }
  });
});
