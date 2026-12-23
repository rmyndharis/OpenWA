import { SessionEngineEventWiring, SessionEngineWiringHost } from './session-engine-event-wiring';
import { ChatUpdateEvent, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';

describe('chat.update wiring', () => {
  const REPORTED_AT = 1786000123456;
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(REPORTED_AT);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const update: ChatUpdateEvent = {
    chatId: '51987654321@c.us',
    muted: true,
    muteExpiration: 1786000000000,
    archived: false,
  };

  /** The `changedAt` of each call of a mock, taking the payload from the argument at `index`. */
  const stamps = (mock: jest.Mock, index: number): number[] =>
    mock.mock.calls.map((call: unknown[]) => (call[index] as { changedAt: number }).changedAt);

  /** `keptRetired`: the lifecycle retired the engine while it owned the session, with the account still linked. */
  const setup = (live: boolean, owns = true, keptRetired = false) => {
    const dispatch = jest.fn();
    const emitChatUpdate = jest.fn();
    const host = {
      isLiveEngine: () => live,
      ownsSession: () => owns,
      ...(keptRetired ? { keepsRetired: () => true, forgetRetired: jest.fn() } : {}),
      messages: { forgetKeptInbound: jest.fn() },
      webhookService: { dispatch },
      eventsGateway: { emitChatUpdate },
    } as unknown as SessionEngineWiringHost;
    const cb = new SessionEngineEventWiring({ logger: createLogger('test') }).buildCallbacks(
      'sess-1',
      {} as IWhatsAppEngine,
      'sess-1-name',
      host,
    );
    return { cb, dispatch, emitChatUpdate };
  };

  it('publishes the chat state with its session to the webhook and the WebSocket', () => {
    const { cb, dispatch, emitChatUpdate } = setup(true);

    cb.onChatUpdate?.(update);

    // Stamped once, when the change is reported: both channels carry the same time, so a receiver can order two updates
    // of one chat that reach it out of order, and a retry or a redrive of a delivery sends the stamp again.
    const payload = { sessionId: 'sess-1', ...update, changedAt: REPORTED_AT };
    expect(dispatch).toHaveBeenCalledWith('sess-1', 'chat.update', payload);
    expect(emitChatUpdate).toHaveBeenCalledWith('sess-1', payload);
  });

  it('stamps updates reported in one millisecond with increasing times, so a receiver can order them', () => {
    const { cb, dispatch, emitChatUpdate } = setup(true);

    cb.onChatUpdate?.(update);
    cb.onChatUpdate?.({ chatId: update.chatId, muted: false, archived: false });
    cb.onChatUpdate?.(update);

    const times = [REPORTED_AT, REPORTED_AT + 1, REPORTED_AT + 2];
    expect(stamps(dispatch, 2)).toEqual(times);
    expect(stamps(emitChatUpdate, 1)).toEqual(times);
  });

  it('stamps the updates of two engines of one session apart, the second built after the first', () => {
    const dispatch = jest.fn();
    const host = {
      isLiveEngine: () => true,
      ownsSession: () => true,
      messages: {},
      webhookService: { dispatch },
      eventsGateway: { emitChatUpdate: jest.fn() },
    } as unknown as SessionEngineWiringHost;
    const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
    const first = wiring.buildCallbacks('sess-1', {} as IWhatsAppEngine, 'sess-1-name', host);
    const second = wiring.buildCallbacks('sess-1', {} as IWhatsAppEngine, 'sess-1-name', host);

    first.onChatUpdate?.(update);
    second.onChatUpdate?.(update);
    // Another session has its own times: its updates are no later for the first one's.
    wiring.buildCallbacks('sess-2', {} as IWhatsAppEngine, 'sess-2-name', host).onChatUpdate?.(update);

    expect(stamps(dispatch, 2)).toEqual([REPORTED_AT, REPORTED_AT + 1, REPORTED_AT]);
  });

  it("forgets the times of a session whose row is gone, and no other session's", () => {
    const dispatch = jest.fn();
    const host = {
      isLiveEngine: () => true,
      ownsSession: () => true,
      messages: {},
      webhookService: { dispatch },
      eventsGateway: { emitChatUpdate: jest.fn() },
    } as unknown as SessionEngineWiringHost;
    const wiring = new SessionEngineEventWiring({ logger: createLogger('test') });
    const first = wiring.buildCallbacks('sess-1', {} as IWhatsAppEngine, 'sess-1-name', host);
    const other = wiring.buildCallbacks('sess-2', {} as IWhatsAppEngine, 'sess-2-name', host);
    first.onChatUpdate?.(update);
    first.onChatUpdate?.(update);
    other.onChatUpdate?.(update);
    other.onChatUpdate?.(update);

    wiring.forget('sess-1');
    first.onChatUpdate?.(update);
    other.onChatUpdate?.(update);

    // The first session starts over from the clock; the other goes on from its last time.
    expect(stamps(dispatch, 2)).toEqual([
      REPORTED_AT,
      REPORTED_AT + 1,
      REPORTED_AT,
      REPORTED_AT + 1,
      REPORTED_AT,
      REPORTED_AT + 2,
    ]);
  });

  it('never stamps a time before the last one when the clock steps back', () => {
    const { cb, dispatch } = setup(true);
    const now = jest.spyOn(Date, 'now');

    now.mockReturnValue(REPORTED_AT);
    cb.onChatUpdate?.(update);
    now.mockReturnValue(REPORTED_AT - 5_000);
    cb.onChatUpdate?.(update);
    now.mockReturnValue(REPORTED_AT + 5_000);
    cb.onChatUpdate?.(update);

    expect(stamps(dispatch, 2)).toEqual([REPORTED_AT, REPORTED_AT + 1, REPORTED_AT + 5_000]);
  });

  it('publishes an unmute too, without an expiry', () => {
    const { cb, dispatch } = setup(true);

    cb.onChatUpdate?.({ chatId: update.chatId, muted: false, archived: true });

    expect(dispatch).toHaveBeenCalledWith('sess-1', 'chat.update', {
      sessionId: 'sess-1',
      chatId: update.chatId,
      muted: false,
      archived: true,
      changedAt: REPORTED_AT,
    });
  });

  it('publishes nothing from an engine that is no longer live', () => {
    const { cb, dispatch, emitChatUpdate } = setup(false);

    cb.onChatUpdate?.(update);

    expect(dispatch).not.toHaveBeenCalled();
    expect(emitChatUpdate).not.toHaveBeenCalled();
  });

  it('publishes nothing for a session another node owns', () => {
    const { cb, dispatch, emitChatUpdate } = setup(true, false);

    cb.onChatUpdate?.(update);

    expect(dispatch).not.toHaveBeenCalled();
    expect(emitChatUpdate).not.toHaveBeenCalled();
  });

  // Baileys reports a change once its write of the chat's state lands, which can be after a stop, a shutdown, a
  // terminal failure or a reconnect took the engine out of the registry, and it never reports an applied change again.
  it.each([
    ['still holds the claim', true],
    ['handed the claim back on a stop', false],
  ])('publishes a change reported by an engine retired while this node %s', (_label, owns) => {
    const { cb, dispatch, emitChatUpdate } = setup(false, owns, true);

    cb.onChatUpdate?.(update);
    cb.onChatUpdate?.({ chatId: update.chatId, muted: false, archived: true });

    const second = { sessionId: 'sess-1', chatId: update.chatId, muted: false, archived: true };
    expect(dispatch.mock.calls).toEqual([
      ['sess-1', 'chat.update', { sessionId: 'sess-1', ...update, changedAt: REPORTED_AT }],
      ['sess-1', 'chat.update', { ...second, changedAt: REPORTED_AT + 1 }],
    ]);
    expect(stamps(emitChatUpdate, 1)).toEqual([REPORTED_AT, REPORTED_AT + 1]);
  });

  // An unlink clears the account's stores first: a change reported after that is the unlinked account's.
  it.each([
    ['a live engine', true],
    ['a retired engine', false],
  ])('publishes nothing from %s once it cleared the stores of the account it unlinked', (_label, live) => {
    const { cb, dispatch, emitChatUpdate } = setup(live, true, true);

    cb.onStoredAccountCleared?.();
    cb.onChatUpdate?.(update);

    expect(dispatch).not.toHaveBeenCalled();
    expect(emitChatUpdate).not.toHaveBeenCalled();
  });
});
