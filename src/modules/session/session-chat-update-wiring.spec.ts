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

  const setup = (live: boolean, owns = true) => {
    const dispatch = jest.fn();
    const emitChatUpdate = jest.fn();
    const host = {
      isLiveEngine: () => live,
      ownsSession: () => owns,
      messages: {},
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
});
