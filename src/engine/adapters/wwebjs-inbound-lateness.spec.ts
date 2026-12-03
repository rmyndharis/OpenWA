import { EventEmitter } from 'events';
import type { Client } from 'whatsapp-web.js';
import { type WwebjsEngineHost } from './wwebjs-host';
import {
  INBOUND_LATE_AFTER_MS,
  INBOUND_LATE_REPORT_EVERY_MS,
  inboundLatenessReporter,
} from './wwebjs-inbound-lateness';
import { registerWwebjsMessageEvents } from './wwebjs-message-events';

/**
 * A session that receives its inbound messages late stays `ready` and passes every liveness probe, so the lag of
 * what finally arrives is the only sign. These pin when that lag is reported and when it is not.
 */
describe('whatsapp-web.js inbound lateness', () => {
  const READY_AT = 1_800_000_000_000;

  // The summary of a burst is written by a timer. The clock the reporter reads is the one each test sets.
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });
  const setup = () => {
    let clock = READY_AT;
    const warn = jest.fn();
    const reporter = inboundLatenessReporter({ warn }, 'sess-1', () => clock);
    return {
      warn,
      reporter,
      at: (ms: number) => {
        clock = READY_AT + ms;
      },
      /** A message sent `ms` after the page became ready. */
      sent: (ms: number) => (READY_AT + ms) / 1000,
    };
  };

  it('says nothing for a message that arrives soon after it was sent', () => {
    const { warn, reporter, at, sent } = setup();
    at(10 * 60_000);
    reporter.seen(sent(10 * 60_000 - INBOUND_LATE_AFTER_MS + 1_000), false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports a message that arrives late, with its lag', () => {
    const { warn, reporter, at, sent } = setup();
    at(10 * 60_000);
    reporter.seen(sent(10 * 60_000 - 207_000), false);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      sessionId: 'sess-1',
      action: 'inbound_message_late',
      lagSeconds: 207,
    });
  });

  it('reports the rest of a burst once, when its minute ends', () => {
    const { warn, reporter, at, sent } = setup();
    at(20 * 60_000);
    reporter.seen(sent(20 * 60_000 - 700_000), false);
    for (let i = 1; i <= 500; i += 1) {
      at(20 * 60_000 + i * 10);
      reporter.seen(sent(20 * 60_000 - 700_000 + i * 1_000), false);
    }
    jest.advanceTimersByTime(INBOUND_LATE_REPORT_EVERY_MS - 1);
    expect(warn).toHaveBeenCalledTimes(1);

    // No further message is needed: a burst followed by silence still gets its count.
    jest.advanceTimersByTime(1);

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), {
      sessionId: 'sess-1',
      action: 'inbound_messages_late',
      count: 500,
      maxLagSeconds: 699,
    });

    // The window is closed: the next late message starts a new one with its own first line.
    at(40 * 60_000);
    reporter.seen(sent(40 * 60_000 - 120_000), false);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ action: 'inbound_message_late' }),
    );
  });

  it('writes no summary for a window that held one late message', () => {
    const { warn, reporter, at, sent } = setup();
    at(10 * 60_000);
    reporter.seen(sent(10 * 60_000 - 120_000), false);
    jest.advanceTimersByTime(5 * INBOUND_LATE_REPORT_EVERY_MS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not keep the process alive for a summary', () => {
    const { reporter, at, sent } = setup();
    const unref = jest.fn();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockReturnValue({ unref } as unknown as NodeJS.Timeout);
    try {
      at(10 * 60_000);
      reporter.seen(sent(10 * 60_000 - 120_000), false);
    } finally {
      setTimeoutSpy.mockRestore();
    }
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('does not count the backlog a start or a reload delivers', () => {
    const { warn, reporter, at, sent } = setup();
    // Sent an hour before the page was ready.
    at(5_000);
    reporter.seen(sent(-3_600_000), false);
    expect(warn).not.toHaveBeenCalled();

    // A reload: what was sent before the page was ready again is its backlog too.
    at(30 * 60_000);
    reporter.ready();
    at(30 * 60_000 + 2_000);
    reporter.seen(sent(30 * 60_000 - 180_000), false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not count a message that waited to be decrypted, nor one without a readable timestamp', () => {
    const { warn, reporter, at, sent } = setup();
    at(10 * 60_000);
    reporter.seen(sent(10 * 60_000 - 300_000), true);
    reporter.seen(undefined, false);
    reporter.seen(Number.NaN, false);
    expect(warn).not.toHaveBeenCalled();
  });

  /** The real message events on a bare emitter, with the clock ten minutes past the page's ready. */
  const wired = (drive: (client: EventEmitter, message: Record<string, unknown>) => void): jest.Mock => {
    const client = new EventEmitter();
    const warn = jest.fn();
    const host = {
      logger: { warn, error: jest.fn(), debug: jest.fn(), log: jest.fn() },
      config: { sessionId: 'sess-wired' },
      getCallbacks: () => ({}),
    } as unknown as WwebjsEngineHost;
    const realNow = Date.now;
    let clock = READY_AT;
    Date.now = () => clock;
    try {
      registerWwebjsMessageEvents(client as unknown as Client, host);
      client.emit('ready');
      clock = READY_AT + 10 * 60_000;
      drive(client, {
        id: { _serialized: 'LATE1' },
        type: 'chat',
        body: 'hello',
        from: '621@c.us',
        to: 'me@c.us',
        timestamp: (clock - 226_000) / 1000,
      });
    } finally {
      Date.now = realNow;
    }
    return warn;
  };

  it('is fed by the message event of the client, after its ready', () => {
    const warn = wired((client, message) => client.emit('message', message));

    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      sessionId: 'sess-wired',
      action: 'inbound_message_late',
      lagSeconds: 226,
    });
  });

  // whatsapp-web.js raises the message and the change that fills in its text in either order.
  it.each([
    ['before', true],
    ['after', false],
  ])('does not count a message decrypted in place, its change raised %s it', (_, changeFirst) => {
    const warn = wired((client, message) => {
      client.emit('message_ciphertext', { ...message, body: '', type: 'ciphertext', rawData: { type: 'ciphertext' } });
      if (changeFirst) client.emit('message_edit', message, 'hello', '');
      client.emit('message', message);
      if (!changeFirst) client.emit('message_edit', message, 'hello', '');
    });

    expect(warn).not.toHaveBeenCalled();
  });
});
