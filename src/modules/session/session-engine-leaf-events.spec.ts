import { SessionEngineLeafEvents } from './session-engine-leaf-events';
import { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';

/**
 * WhatsApp Web moves its page about half a second after a session is ready, while the backfill reads the statuses, and
 * can reload it at any time. The read answers a 409 that is meant to be repeated, and nobody but the backfill made it.
 */
describe('the status backfill while WhatsApp Web reloads its page', () => {
  const ingest = jest.fn().mockResolvedValue(undefined);
  const story = {
    id: 'story-1',
    isStatusBroadcast: true,
    author: '10000000001@c.us',
    from: 'status@broadcast',
    fromMe: false,
    type: 'text',
    body: 'hi',
    contact: { name: 'Ann' },
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  const backfill = async (getChatHistory: jest.Mock, ms: number): Promise<void> => {
    const leaf = new SessionEngineLeafEvents({
      statusStore: { captureWrites: () => ({ assertCurrent: jest.fn(), close: jest.fn() }), ingest },
      logger: { debug: jest.fn(), warn: jest.fn() },
    } as unknown as ConstructorParameters<typeof SessionEngineLeafEvents>[0]);
    void leaf.seedStatuses('s1', { getChatHistory } as unknown as IWhatsAppEngine);
    await jest.advanceTimersByTimeAsync(ms);
  };

  it('reads again until the page is back', async () => {
    const getChatHistory = jest
      .fn()
      .mockRejectedValueOnce(new EnginePageReloadingError())
      .mockRejectedValueOnce(new EnginePageReloadingError())
      .mockResolvedValue([{ ...story, timestamp: Math.floor(Date.now() / 1000) }]);

    await backfill(getChatHistory, 9_999);
    expect(ingest).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(getChatHistory).toHaveBeenCalledTimes(3);
  });

  it('gives up after three minutes', async () => {
    const getChatHistory = jest.fn().mockRejectedValue(new EnginePageReloadingError());

    await backfill(getChatHistory, 10 * 60_000);

    expect(getChatHistory).toHaveBeenCalledTimes(37);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('repeats no other failure, such as that of a session that stopped meanwhile', async () => {
    const getChatHistory = jest
      .fn()
      .mockRejectedValueOnce(new EnginePageReloadingError())
      .mockRejectedValue(new EngineNotReadyError());

    await backfill(getChatHistory, 10 * 60_000);

    expect(getChatHistory).toHaveBeenCalledTimes(2);
  });
});
