import { EventEmitter } from 'node:events';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { CacheModule, CacheService } from './index';
import { CACHE_QUIT_TIMEOUT_MS, SUBSCRIBER_PING_INTERVAL_MS, SUBSCRIBER_SOCKET_TIMEOUT_MS } from './cache.service';

// Auto-mock ioredis so no real socket is opened. The onModuleDestroy suite below injects its own fake
// `redis` and never constructs one, so the mock is inert there; the resilience suite drives it.
jest.mock('ioredis');

describe('CacheService.onModuleDestroy (bounded shutdown)', () => {
  const makeService = (): CacheService => {
    const configService = { get: jest.fn().mockReturnValue(false) } as unknown as ConfigService;
    return new CacheService(configService);
  };
  const withRedis = (service: CacheService, redis: unknown): void => {
    (service as unknown as { redis: unknown }).redis = redis;
  };

  it('returns immediately when there is no redis client', async () => {
    await expect(makeService().onModuleDestroy()).resolves.toBeUndefined();
  });

  it('prefers a graceful quit() but always releases the socket afterward', async () => {
    const service = makeService();
    const redis = { quit: jest.fn().mockResolvedValue('OK'), disconnect: jest.fn() };
    withRedis(service, redis);

    await service.onModuleDestroy();

    // A clean quit() is used, and disconnect() still runs as the guaranteed final release — a
    // never-ready client (down Redis + never-give-up retryStrategy) would otherwise leak a live
    // reconnect timer past teardown. disconnect() is idempotent, so this is safe after a clean quit.
    expect(redis.quit).toHaveBeenCalledTimes(1);
    expect(redis.disconnect).toHaveBeenCalledTimes(1);
  });

  it('force-disconnects when quit() hangs past the deadline (shutdown still completes)', async () => {
    jest.useFakeTimers();
    try {
      const service = makeService();
      const redis = { quit: jest.fn(() => new Promise<string>(() => {})), disconnect: jest.fn() }; // never resolves
      withRedis(service, redis);

      const done = service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(CACHE_QUIT_TIMEOUT_MS);
      await done;

      expect(redis.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('releases a never-ready client whose quit() rejects fast (no leaked reconnect timer)', async () => {
    const service = makeService();
    // A down/reconnecting client with enableOfflineQueue:false rejects quit() immediately WITHOUT
    // closing the socket; onModuleDestroy must still disconnect() it so ioredis's forever-retry timer
    // does not outlive teardown.
    const redis = { quit: jest.fn().mockRejectedValue(new Error("Stream isn't writeable")), disconnect: jest.fn() };
    withRedis(service, redis);

    await expect(service.onModuleDestroy()).resolves.toBeUndefined();

    expect(redis.disconnect).toHaveBeenCalledTimes(1);
  });
});

// Redis-outage recovery. The old cache gave up reconnecting after a fixed number of failures and never
// cleared a dead client, so a restart (or a Redis down at boot) left the cache dead until the app
// restarted. The client mock here always resolves connect(), so these first tests pin the NEW contract
// — one client for the process lifetime, isAvailable() tracking live ping state and never latching off —
// rather than the old-vs-new difference itself. That difference lives entirely in the ioredis options
// (retryStrategy never null + enableOfflineQueue:false), which the 'configures ioredis…' test below
// asserts directly; it is the one test that fails against the pre-fix code.
describe('CacheService Redis-outage resilience', () => {
  const RedisMock = Redis as unknown as jest.Mock;

  interface FakeClient {
    connect: jest.Mock;
    ping: jest.Mock;
    on: jest.Mock;
    quit: jest.Mock;
    disconnect: jest.Mock;
  }
  const fakeClient = (ping: jest.Mock): FakeClient => ({
    connect: jest.fn().mockResolvedValue(undefined),
    ping,
    on: jest.fn(),
    quit: jest.fn().mockResolvedValue('OK'),
    disconnect: jest.fn(),
  });
  const useClient = (ping: jest.Mock): void => {
    RedisMock.mockImplementation(() => fakeClient(ping));
  };
  // enabled=true purely from config, so the suite is independent of the ambient REDIS_ENABLED env.
  const enabledConfig = (): ConfigService =>
    ({ get: (key: string, def?: unknown) => (key === 'cache.enabled' ? true : def) }) as unknown as ConfigService;

  let savedEnabled: string | undefined;
  beforeEach(() => {
    savedEnabled = process.env.REDIS_ENABLED;
    delete process.env.REDIS_ENABLED;
    RedisMock.mockReset();
  });
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.REDIS_ENABLED;
    else process.env.REDIS_ENABLED = savedEnabled;
  });

  it('self-heals across a Redis restart without recreating the client', async () => {
    const ping = jest
      .fn()
      .mockResolvedValueOnce('PONG') // connected
      .mockRejectedValueOnce(new Error('connection lost')) // Redis down
      .mockResolvedValueOnce('PONG'); // ioredis reconnected
    useClient(ping);
    const service = new CacheService(enabledConfig());

    expect(await service.isAvailable()).toBe(true);
    expect(await service.isAvailable()).toBe(false); // during the outage
    expect(await service.isAvailable()).toBe(true); // healed

    // One client for the whole lifetime — it is never torn down and recreated on the outage.
    expect(RedisMock).toHaveBeenCalledTimes(1);
  });

  it('never latches off: keeps reflecting live state and recovers after a long run of failures', async () => {
    const ping = jest.fn();
    // Many consecutive unavailable polls (more than the old code's 5-attempt give-up cap) must not make
    // isAvailable() stick at false — the single client keeps being re-pinged, never abandoned.
    for (let i = 0; i < 8; i++) ping.mockRejectedValueOnce(new Error('down'));
    ping.mockResolvedValue('PONG'); // Redis finally reachable
    useClient(ping);
    const service = new CacheService(enabledConfig());

    for (let i = 0; i < 8; i++) expect(await service.isAvailable()).toBe(false);
    expect(await service.isAvailable()).toBe(true);

    expect(RedisMock).toHaveBeenCalledTimes(1);
  });

  it('configures ioredis to reconnect forever and fail fast while disconnected', async () => {
    useClient(jest.fn().mockResolvedValue('PONG'));
    const service = new CacheService(enabledConfig());
    await service.isAvailable();

    const opts = (
      RedisMock.mock.calls as Array<[{ retryStrategy: (t: number) => number | null; enableOfflineQueue: boolean }]>
    )[0][0];
    // Never returns null → ioredis keeps reconnecting for any attempt count, small or large.
    expect(opts.retryStrategy(1)).not.toBeNull();
    expect(typeof opts.retryStrategy(1000)).toBe('number');
    // Commands fail fast instead of queueing until reconnect.
    expect(opts.enableOfflineQueue).toBe(false);
  });

  it('uses the shared connection options and a numeric REDIS_CACHE_DB', async () => {
    useClient(jest.fn().mockResolvedValue('PONG'));
    const saved = { tls: process.env.REDIS_TLS, db: process.env.REDIS_CACHE_DB };
    process.env.REDIS_TLS = 'true';
    process.env.REDIS_CACHE_DB = '2';
    try {
      await new CacheService(enabledConfig()).isAvailable();
      delete process.env.REDIS_CACHE_DB;
      await new CacheService(enabledConfig()).isAvailable();
    } finally {
      for (const [key, value] of [
        ['REDIS_TLS', saved.tls],
        ['REDIS_CACHE_DB', saved.db],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const calls = RedisMock.mock.calls as Array<[{ tls?: unknown; db?: unknown }]>;
    expect(calls[0][0]).toMatchObject({ tls: {}, db: 2 });
    expect(calls[1][0].db).toBe(1);
  });

  it('does not construct a client when the cache is disabled', async () => {
    const disabled = { get: (_key: string, def?: unknown) => def } as unknown as ConfigService;
    const service = new CacheService(disabled);

    expect(await service.isAvailable()).toBe(false);
    expect(RedisMock).not.toHaveBeenCalled();
  });

  it('does not lazily create a new Redis client on isAvailable() after onModuleDestroy()', async () => {
    const ping = jest.fn().mockResolvedValue('PONG');
    useClient(ping);
    const service = new CacheService(enabledConfig());

    expect(await service.isAvailable()).toBe(true);
    expect(RedisMock).toHaveBeenCalledTimes(1);

    await service.onModuleDestroy();
    expect(await service.isAvailable()).toBe(false);
    expect(RedisMock).toHaveBeenCalledTimes(1);
  });
});

describe('CacheService pub/sub (publish, subscribe, awaitSubscriptionsReady, parallel shutdown)', () => {
  const RedisMock = Redis as unknown as jest.Mock;

  class FakePubSubClient extends EventEmitter {
    status = 'ready';
    connect = jest.fn().mockResolvedValue(undefined);
    ping = jest.fn().mockResolvedValue('PONG');
    publish = jest.fn().mockResolvedValue(1);
    subscribe = jest.fn().mockResolvedValue(1);
    unsubscribe = jest.fn().mockResolvedValue(0);
    quit = jest.fn().mockResolvedValue('OK');
    disconnect = jest.fn();
  }

  const enabledConfig = (): ConfigService =>
    ({ get: (key: string, def?: unknown) => (key === 'cache.enabled' ? true : def) }) as unknown as ConfigService;
  const disabledConfig = (): ConfigService =>
    ({ get: (_key: string, def?: unknown) => def }) as unknown as ConfigService;

  let savedEnabled: string | undefined;
  beforeEach(() => {
    savedEnabled = process.env.REDIS_ENABLED;
    delete process.env.REDIS_ENABLED;
    RedisMock.mockReset();
  });
  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.REDIS_ENABLED;
    else process.env.REDIS_ENABLED = savedEnabled;
  });

  it('tracks isEnabled() across enabled, disabled, and destroyed states and exports CacheModule', async () => {
    expect(CacheModule).toBeDefined();
    expect(new CacheService(disabledConfig()).isEnabled()).toBe(false);

    const service = new CacheService(enabledConfig());
    expect(service.isEnabled()).toBe(true);
    await service.onModuleDestroy();
    expect(service.isEnabled()).toBe(false);
  });

  it('publish() returns false when disabled or destroyed and succeeds when ready', async () => {
    const disabled = new CacheService(disabledConfig());
    expect(await disabled.publish('ch', 'msg')).toBe(false);
    expect(RedisMock).not.toHaveBeenCalled();

    const pub = new FakePubSubClient();
    pub.connect.mockRejectedValueOnce(new Error('initial connect failed'));
    RedisMock.mockImplementation(() => pub);
    const service = new CacheService(enabledConfig());

    expect(await service.publish('ch', 'hello')).toBe(true);
    expect(pub.publish).toHaveBeenCalledWith('ch', 'hello');

    // Exercise client error/connect event handlers attached by ensureClient().
    pub.emit('connect');
    pub.emit('error', new Error('transient socket error'));

    pub.publish.mockRejectedValueOnce(new Error('write failed'));
    expect(await service.publish('ch', 'fail')).toBe(false);

    await service.onModuleDestroy();
    expect(await service.publish('ch', 'after-destroy')).toBe(false);
  });

  it('publish() waits for connecting/connect clients and fails cleanly on error, close, timeout, or destroy', async () => {
    const pub = new FakePubSubClient();
    pub.status = 'connecting';
    RedisMock.mockImplementation(() => pub);
    const service = new CacheService(enabledConfig());

    const first = service.publish('ch', 'after-ready');
    pub.status = 'ready';
    pub.emit('ready');
    expect(await first).toBe(true);

    // Client emits error while connecting
    pub.status = 'connect';
    const onError = service.publish('ch', 'fail-error');
    pub.emit('error', new Error('refused'));
    expect(await onError).toBe(false);

    // Client emits close while connecting
    pub.status = 'connecting';
    const onClose = service.publish('ch', 'fail-close');
    pub.emit('close');
    expect(await onClose).toBe(false);

    // Client times out waiting for ready
    jest.useFakeTimers();
    try {
      pub.status = 'connecting';
      const timedOut = service.publish('ch', 'fail-timeout');
      await jest.advanceTimersByTimeAsync(CACHE_QUIT_TIMEOUT_MS + 10);
      expect(await timedOut).toBe(false);
    } finally {
      jest.useRealTimers();
    }

    // Service destroyed before ready fires
    pub.status = 'connecting';
    const duringDestroy = service.publish('ch', 'destroyed');
    await service.onModuleDestroy();
    pub.emit('ready');
    expect(await duringDestroy).toBe(false);
  });

  it('subscribe() dispatches messages, isolates listener errors, handles reconnects, and cleans up on unsubscribe', async () => {
    const disabled = new CacheService(disabledConfig());
    const noop = disabled.subscribe('ch', jest.fn());
    expect(() => noop()).not.toThrow();
    expect(RedisMock).not.toHaveBeenCalled();

    const sub = new FakePubSubClient();
    sub.connect.mockRejectedValueOnce(new Error('initial subscriber connect failed'));
    sub.subscribe
      .mockRejectedValueOnce(new Error('initial subscribe failed'))
      .mockRejectedValueOnce(new Error('resubscribe failed'))
      .mockResolvedValue(1);
    RedisMock.mockImplementation(() => sub);
    const service = new CacheService(enabledConfig());

    const goodListener = jest.fn();
    const badListener = jest.fn(() => {
      throw new Error('listener boom');
    });
    const goodReconnect = jest.fn();
    const badReconnect = jest.fn(() => {
      throw new Error('reconnect boom');
    });

    const unsub1 = service.subscribe('chan:a', badListener, badReconnect);
    const unsub2 = service.subscribe('chan:a', goodListener, goodReconnect);

    // Only one Redis SUBSCRIBE issued for the same channel
    expect(sub.subscribe).toHaveBeenCalledTimes(1);
    expect(sub.subscribe).toHaveBeenCalledWith('chan:a');

    // Subscriber retryStrategy keeps retrying with bounded backoff
    const subOpts = (RedisMock.mock.calls as Array<[{ retryStrategy: (t: number) => number }]>)[0][0];
    expect(subOpts.retryStrategy(1)).toBe(500);
    expect(subOpts.retryStrategy(20)).toBe(5000);

    // Subscriber error event is logged and never crashes
    sub.emit('error', new Error('subscriber reset'));

    // Message dispatch reaches all listeners even when the first throws; unknown channels are ignored
    sub.emit('message', 'chan:a', '{"v":1}');
    sub.emit('message', 'chan:unknown', '{"v":0}');
    expect(badListener).toHaveBeenCalledWith('{"v":1}');
    expect(goodListener).toHaveBeenCalledWith('{"v":1}');

    // First ready event after a connect error triggers resync AFTER subscribe promises settle
    let resolveResub!: () => void;
    const resubGate = new Promise<void>(resolve => {
      resolveResub = resolve;
    });
    sub.subscribe.mockImplementationOnce(() => resubGate);
    sub.emit('ready');
    expect(sub.subscribe).toHaveBeenCalledTimes(2);
    // Reconnect callbacks MUST wait until SUBSCRIBE resolves
    expect(goodReconnect).not.toHaveBeenCalled();
    expect(badReconnect).not.toHaveBeenCalled();
    resolveResub();
    await new Promise(resolve => setImmediate(resolve));
    expect(badReconnect).toHaveBeenCalledTimes(1);
    expect(goodReconnect).toHaveBeenCalledTimes(1);

    // Subsequent ready event after close also re-subscribes and triggers reconnect callbacks
    sub.emit('close');
    sub.emit('ready');
    await new Promise(resolve => setImmediate(resolve));
    expect(sub.subscribe).toHaveBeenCalledTimes(3);
    expect(badReconnect).toHaveBeenCalledTimes(2);
    expect(goodReconnect).toHaveBeenCalledTimes(2);

    // Unsubscribing first listener keeps Redis subscription active for second listener; idempotent second call
    unsub1();
    unsub1();
    expect(sub.unsubscribe).not.toHaveBeenCalled();

    // Unsubscribing last listener unsubscribes channel in Redis (even if unsubscribe rejects)
    sub.unsubscribe.mockRejectedValueOnce(new Error('unsub failed'));
    unsub2();
    expect(sub.unsubscribe).toHaveBeenCalledWith('chan:a');

    // Ready/close events after destroy are ignored (and an in-flight resubscribe that settles after destroy skips callbacks)
    const sub2 = new FakePubSubClient();
    RedisMock.mockImplementation(() => sub2);
    const service2 = new CacheService(enabledConfig());
    const lateReconnect = jest.fn();
    let resolveLateSub!: () => void;
    service2.subscribe('chan:late', jest.fn(), lateReconnect);
    sub2.emit('ready'); // clean initial ready (no prior error/close) does not fire reconnect callback
    await new Promise(resolve => setImmediate(resolve));
    expect(lateReconnect).not.toHaveBeenCalled();

    sub2.subscribe.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveLateSub = resolve;
        }),
    );
    sub2.emit('ready'); // reconnect in flight
    await service2.onModuleDestroy();
    sub2.emit('close');
    resolveLateSub();
    await new Promise(resolve => setImmediate(resolve));
    expect(lateReconnect).not.toHaveBeenCalled();

    await service.onModuleDestroy();
    sub.emit('ready');
    expect(goodReconnect).toHaveBeenCalledTimes(2);

    // Subscribing after destroy returns no-op handle
    const afterDestroy = service.subscribe('chan:b', jest.fn());
    expect(() => afterDestroy()).not.toThrow();
  });

  it('awaitSubscriptionsReady() resolves true when ready, false when disabled, unready, or timed out', async () => {
    expect(await new CacheService(disabledConfig()).awaitSubscriptionsReady(50)).toBe(false);

    const sub = new FakePubSubClient();
    RedisMock.mockImplementation(() => sub);
    const service = new CacheService(enabledConfig());

    // No subscriber yet
    expect(await service.awaitSubscriptionsReady(50)).toBe(false);

    const unsub = service.subscribe('chan:ready', jest.fn());
    expect(await service.awaitSubscriptionsReady(500)).toBe(true);

    // Unready status returns false once pending settles
    sub.status = 'reconnecting';
    expect(await service.awaitSubscriptionsReady(500)).toBe(false);

    // Empty pendingSubscribes returns subscriber.status === 'ready'
    unsub();
    sub.status = 'ready';
    expect(await service.awaitSubscriptionsReady(500)).toBe(true);

    // Timeout when subscribe never resolves
    jest.useFakeTimers();
    try {
      sub.subscribe.mockImplementationOnce(() => new Promise(() => undefined));
      service.subscribe('chan:hang', jest.fn());
      const waiting = service.awaitSubscriptionsReady(100);
      await jest.advanceTimersByTimeAsync(110);
      expect(await waiting).toBe(false);
    } finally {
      jest.useRealTimers();
    }

    await service.onModuleDestroy();
  });

  it('onModuleDestroy() quits and disconnects both publisher and subscriber clients in parallel', async () => {
    const pub = new FakePubSubClient();
    const sub = new FakePubSubClient();
    RedisMock.mockImplementationOnce(() => pub).mockImplementationOnce(() => sub);

    const service = new CacheService(enabledConfig());
    await service.publish('ch', 'init');
    service.subscribe('ch', jest.fn());

    sub.quit.mockRejectedValueOnce(new Error('subscriber already closed'));
    await service.onModuleDestroy();

    expect(pub.quit).toHaveBeenCalledTimes(1);
    expect(sub.quit).toHaveBeenCalledTimes(1);
    expect(pub.disconnect).toHaveBeenCalledTimes(1);
    expect(sub.disconnect).toHaveBeenCalledTimes(1);
  });

  it('configures subscriber socketTimeout and periodic ping heartbeat, cleaning up on onModuleDestroy()', async () => {
    jest.useFakeTimers();
    try {
      const sub = new FakePubSubClient();
      RedisMock.mockImplementation(() => sub);

      const service = new CacheService(enabledConfig());
      service.subscribe('chan:hb', jest.fn());

      const subOpts = (
        RedisMock.mock.calls as Array<[{ socketTimeout?: number; maxRetriesPerRequest?: unknown }]>
      )[0][0];
      expect(subOpts.socketTimeout).toBe(SUBSCRIBER_SOCKET_TIMEOUT_MS);
      expect(subOpts.socketTimeout).toBe(30_000);
      expect(subOpts.maxRetriesPerRequest).toBeNull();

      // Pings when ready on each heartbeat interval
      await jest.advanceTimersByTimeAsync(SUBSCRIBER_PING_INTERVAL_MS);
      expect(sub.ping).toHaveBeenCalledTimes(1);

      // Swallows ping rejections without crashing
      sub.ping.mockRejectedValueOnce(new Error('half-open socket'));
      await jest.advanceTimersByTimeAsync(SUBSCRIBER_PING_INTERVAL_MS);
      expect(sub.ping).toHaveBeenCalledTimes(2);

      // Skips ping while subscriber is not ready
      sub.status = 'reconnecting';
      await jest.advanceTimersByTimeAsync(SUBSCRIBER_PING_INTERVAL_MS);
      expect(sub.ping).toHaveBeenCalledTimes(2);

      // Resumes pinging once ready again
      sub.status = 'ready';
      await jest.advanceTimersByTimeAsync(SUBSCRIBER_PING_INTERVAL_MS);
      expect(sub.ping).toHaveBeenCalledTimes(3);

      // Stops heartbeat cleanly on destroy
      await service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(SUBSCRIBER_PING_INTERVAL_MS * 3);
      expect(sub.ping).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('awaitSubscribed() handles disabled, ready + pending subscribe, subscribe error, delayed connect, timeout + deferred reconnect, and destroy', async () => {
    // Disabled service returns false without creating a client
    expect(await new CacheService(disabledConfig()).awaitSubscribed('chan:x', 50)).toBe(false);
    expect(RedisMock).not.toHaveBeenCalled();

    // Ready subscriber with an in-flight SUBSCRIBE promise waits until it resolves
    const subReady = new FakePubSubClient();
    let resolveSub!: () => void;
    subReady.subscribe.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveSub = resolve;
        }),
    );
    RedisMock.mockImplementation(() => subReady);
    const serviceReady = new CacheService(enabledConfig());
    serviceReady.subscribe('chan:pending', jest.fn());

    let settled = false;
    const waitReady = serviceReady.awaitSubscribed('chan:pending', 500).then(ok => {
      settled = true;
      return ok;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    resolveSub();
    expect(await waitReady).toBe(true);

    // Unsubscribed channel returns false
    expect(await serviceReady.awaitSubscribed('chan:not-subscribed', 50)).toBe(false);

    // Failed SUBSCRIBE resolves false and never throws
    subReady.subscribe.mockRejectedValueOnce(new Error('NOPERM'));
    serviceReady.subscribe('chan:err', jest.fn());
    expect(await serviceReady.awaitSubscribed('chan:err', 500)).toBe(false);

    await serviceReady.onModuleDestroy();
    expect(await serviceReady.awaitSubscribed('chan:pending', 50)).toBe(false);

    // Delayed initial connect: waits for 'ready' and SUBSCRIBE ack within timeout
    const subDelayed = new FakePubSubClient();
    subDelayed.status = 'connecting';
    RedisMock.mockImplementation(() => subDelayed);
    const serviceDelayed = new CacheService(enabledConfig());
    const delayedReconnect = jest.fn();
    serviceDelayed.subscribe('chan:delayed', jest.fn(), delayedReconnect);

    let delayedSettled = false;
    const waitDelayed = serviceDelayed.awaitSubscribed('chan:delayed', 500).then(ok => {
      delayedSettled = true;
      return ok;
    });
    await Promise.resolve();
    expect(delayedSettled).toBe(false);

    subDelayed.status = 'ready';
    subDelayed.emit('ready');
    expect(await waitDelayed).toBe(true);
    // Clean initial connect before timeout did not fire reconnect resync spuriously
    await new Promise(resolve => setImmediate(resolve));
    expect(delayedReconnect).not.toHaveBeenCalled();
    await serviceDelayed.onModuleDestroy();

    // Timeout while still connecting returns false AND arms onReconnect for when initial connect later succeeds
    jest.useFakeTimers();
    try {
      const subSlow = new FakePubSubClient();
      subSlow.status = 'connecting';
      RedisMock.mockImplementation(() => subSlow);
      const serviceSlow = new CacheService(enabledConfig());
      const onReconnect = jest.fn();
      serviceSlow.subscribe('chan:slow', jest.fn(), onReconnect);

      const timedOut = serviceSlow.awaitSubscribed('chan:slow', 100);
      await jest.advanceTimersByTimeAsync(110);
      expect(await timedOut).toBe(false);
      expect(onReconnect).not.toHaveBeenCalled();

      // Redis comes up later without ever emitting an error/close event first
      subSlow.status = 'ready';
      subSlow.emit('ready');
      await jest.advanceTimersByTimeAsync(0);
      expect(onReconnect).toHaveBeenCalledTimes(1);

      // Pending awaitSubscribed resolves false immediately when onModuleDestroy() runs
      subSlow.status = 'connecting';
      const interrupted = serviceSlow.awaitSubscribed('chan:slow', 5_000);
      await serviceSlow.onModuleDestroy();
      expect(await interrupted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('awaitSubscribed() on an unsubscribed channel returns false immediately on cold and connecting services without creating a subscriber, ping timer, or disconnect flag', async () => {
    jest.useFakeTimers();
    try {
      // Cold CacheService: never subscribed to any channel
      const coldService = new CacheService(enabledConfig());
      const coldInternals = coldService as unknown as {
        subscriber: unknown;
        subscriberPingTimer?: unknown;
        subscriberHadDisconnect: boolean;
      };

      await expect(coldService.awaitSubscribed('unsubscribed', 5_000)).resolves.toBe(false);
      expect(RedisMock).not.toHaveBeenCalled();
      expect(coldInternals.subscriber).toBeNull();
      expect(coldInternals.subscriberPingTimer).toBeUndefined();
      expect(coldInternals.subscriberHadDisconnect).toBe(false);

      await jest.advanceTimersByTimeAsync(SUBSCRIBER_PING_INTERVAL_MS * 2);
      expect(RedisMock).not.toHaveBeenCalled();
      expect(coldInternals.subscriberHadDisconnect).toBe(false);
      await coldService.onModuleDestroy();

      // Connecting CacheService: subscribed to another channel while still connecting
      const subConnecting = new FakePubSubClient();
      subConnecting.status = 'connecting';
      RedisMock.mockImplementation(() => subConnecting);

      const connectingService = new CacheService(enabledConfig());
      const connectingInternals = connectingService as unknown as {
        subscriberHadDisconnect: boolean;
      };
      const onReconnect = jest.fn();
      connectingService.subscribe('chan:active', jest.fn(), onReconnect);
      expect(RedisMock).toHaveBeenCalledTimes(1);

      await expect(connectingService.awaitSubscribed('unsubscribed', 5_000)).resolves.toBe(false);
      expect(RedisMock).toHaveBeenCalledTimes(1);
      expect(connectingInternals.subscriberHadDisconnect).toBe(false);

      // Advance past the timeout window: no dangling timer may flip subscriberHadDisconnect
      await jest.advanceTimersByTimeAsync(6_000);
      expect(connectingInternals.subscriberHadDisconnect).toBe(false);

      // Clean initial ready must not spuriously invoke onReconnect
      subConnecting.status = 'ready';
      subConnecting.emit('ready');
      await jest.advanceTimersByTimeAsync(0);
      expect(onReconnect).not.toHaveBeenCalled();

      await connectingService.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('isAvailable() awaits client readiness when status is connecting or connect before pinging', async () => {
    const client = new FakePubSubClient();
    client.status = 'connecting';
    RedisMock.mockImplementation(() => client);

    const service = new CacheService(enabledConfig());
    const pending = service.isAvailable();
    expect(client.ping).not.toHaveBeenCalled();

    client.status = 'ready';
    client.emit('ready');
    await expect(pending).resolves.toBe(true);
    expect(client.ping).toHaveBeenCalledTimes(1);

    // If connect/connecting fails before ready, isAvailable() returns false without pinging.
    const failing = new FakePubSubClient();
    failing.status = 'connect';
    RedisMock.mockImplementation(() => failing);
    const service2 = new CacheService(enabledConfig());
    const failingPending = service2.isAvailable();
    failing.emit('error', new Error('connect refused'));
    await expect(failingPending).resolves.toBe(false);
    expect(failing.ping).not.toHaveBeenCalled();

    await service.onModuleDestroy();
    await service2.onModuleDestroy();
  });
});
