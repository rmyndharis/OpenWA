import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { createLogger } from '../services/logger.service';
import { resolveNonNegativeIntEnv } from '../../config/configuration';
import { redisConnectionOptions } from '../../config/redis-options';

/** Max time to await a cache command or release a socket that stops responding. */
const CACHE_COMMAND_TIMEOUT_MS = 2000;

/** Max time to await a graceful `redis.quit()` on shutdown before force-disconnecting (see onModuleDestroy). */
export const CACHE_QUIT_TIMEOUT_MS = 2000;

/**
 * How often the dedicated pub/sub subscriber is pinged while ready. Because a pub/sub socket only
 * receives, a silently dropped NAT/proxy flow would otherwise linger until TCP keepalive gives up.
 */
export const SUBSCRIBER_PING_INTERVAL_MS = 15_000;

/** Max time the dedicated pub/sub subscriber socket may stay silent after a write before ioredis drops and reconnects it. */
export const SUBSCRIBER_SOCKET_TIMEOUT_MS = 30_000;

@Injectable()
export class CacheService implements OnModuleDestroy {
  private readonly logger = createLogger('CacheService');
  private redis: Redis | null = null;
  private subscriber: Redis | null = null;
  private subscriberPingTimer: ReturnType<typeof setInterval> | undefined;
  private subscriberHadReady = false;
  private subscriberHadDisconnect = false;
  private readonly channelListeners = new Map<string, Set<(message: string) => void>>();
  private readonly reconnectListeners = new Set<() => void>();
  private readonly pendingSubscribes = new Map<string, Promise<boolean>>();
  private readonly destroyWaiters = new Set<() => void>();
  private destroyed = false;
  private readonly enabled: boolean;

  constructor(private readonly configService: ConfigService) {
    // Check REDIS_ENABLED env var directly (from saved .env.generated)
    // Fallback to config 'cache.enabled' for backward compatibility
    this.enabled = process.env.REDIS_ENABLED === 'true' || configService.get<boolean>('cache.enabled', false);

    this.logger.log(`CacheService: enabled=${this.enabled}, REDIS_ENABLED=${process.env.REDIS_ENABLED}`);

    // Don't connect immediately - the client is created lazily on first use via isAvailable(), so a
    // Redis container that is not ready at boot doesn't fail startup.
  }

  /** Whether Redis cache/pub-sub is configured on and this service has not shut down. */
  isEnabled(): boolean {
    return this.enabled && !this.destroyed;
  }

  /**
   * Lazily create the single shared Redis client. ioredis owns all (re)connection: the retry strategy
   * never gives up, so the client heals itself whether Redis is down at boot or restarts later. It is
   * created once here and only torn down on shutdown (onModuleDestroy).
   */
  private ensureClient(): void {
    if (this.destroyed || this.redis) return;

    const connection = redisConnectionOptions();
    this.logger.log(`Connecting to Redis at ${connection.host}:${connection.port}`);

    const redis = new Redis({
      ...connection,
      db: resolveNonNegativeIntEnv(process.env.REDIS_CACHE_DB, 1),
      lazyConnect: true,
      // Cache is best-effort: a command issued while disconnected fails fast (the caller falls back to
      // the source of truth) instead of being queued and stalling the request until reconnect.
      enableOfflineQueue: false,
      commandTimeout: CACHE_COMMAND_TIMEOUT_MS,
      // Release unanswered commands as well as their callers, then let the client reconnect.
      socketTimeout: CACHE_COMMAND_TIMEOUT_MS,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 3,
      // Reconnect forever with bounded backoff so the cache self-heals across Redis restarts.
      retryStrategy: times => Math.min(times * 500, 5000),
    });

    redis.on('error', err => {
      this.logger.warn(`Redis error: ${err.message}`);
    });

    redis.on('connect', () => {
      this.logger.log('Redis cache connected');
    });

    this.redis = redis;

    // Kick off the initial connection without blocking callers.
    redis.connect().catch(() => undefined);
  }

  /**
   * Lazily create a dedicated pub/sub subscriber client ONLY when at least one listener subscribes.
   * Separated from `this.redis` because a Redis connection in SUBSCRIBE mode cannot issue ordinary
   * commands (PING/PUBLISH).
   */
  private ensureSubscriber(): Redis {
    if (this.subscriber) return this.subscriber;

    const connection = redisConnectionOptions();
    const subscriber = new Redis({
      ...connection,
      db: resolveNonNegativeIntEnv(process.env.REDIS_CACHE_DB, 1),
      lazyConnect: true,
      maxRetriesPerRequest: null,
      socketTimeout: SUBSCRIBER_SOCKET_TIMEOUT_MS,
      retryStrategy: times => Math.min(times * 500, 5000),
    });

    subscriber.on('error', err => {
      this.subscriberHadDisconnect = true;
      this.logger.warn(`Redis pub/sub subscriber error: ${err.message}`);
    });

    subscriber.on('close', () => {
      if (!this.destroyed) {
        this.subscriberHadDisconnect = true;
      }
    });

    subscriber.on('message', (channel: string, message: string) => {
      const listeners = this.channelListeners.get(channel);
      if (!listeners) return;
      for (const listener of [...listeners]) {
        try {
          listener(message);
        } catch (err) {
          this.logger.warn(`Redis pub/sub listener error on ${channel}: ${String(err)}`);
        }
      }
    });

    subscriber.on('ready', () => {
      if (this.destroyed) return;
      const shouldResync = this.subscriberHadReady || this.subscriberHadDisconnect;
      this.subscriberHadReady = true;
      this.subscriberHadDisconnect = false;
      const resubscribes: Promise<boolean>[] = [];
      for (const channel of this.channelListeners.keys()) {
        const sub = subscriber.subscribe(channel).then(
          () => true,
          () => {
            if (!this.destroyed) {
              this.subscriberHadDisconnect = true;
            }
            return false;
          },
        );
        this.pendingSubscribes.set(channel, sub);
        resubscribes.push(sub);
      }
      if (shouldResync && this.reconnectListeners.size > 0) {
        void Promise.all(resubscribes).then(() => {
          if (this.destroyed) return;
          for (const cb of [...this.reconnectListeners]) {
            try {
              cb();
            } catch (err) {
              this.logger.warn(`Redis pub/sub reconnect callback error: ${String(err)}`);
            }
          }
        });
      }
    });

    this.subscriber = subscriber;
    this.subscriberPingTimer = setInterval(() => {
      if (!this.destroyed && this.subscriber?.status === 'ready') {
        void this.subscriber.ping().catch(() => undefined);
      }
    }, SUBSCRIBER_PING_INTERVAL_MS);
    this.subscriberPingTimer.unref?.();
    subscriber.connect().catch(() => {
      if (!this.destroyed) {
        this.subscriberHadDisconnect = true;
      }
    });
    return subscriber;
  }

  private waitForClientReady(client: Redis, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.off('ready', onReady);
        client.off('error', onFail);
        client.off('close', onFail);
        resolve(ok);
      };
      const onReady = () => done(true);
      const onFail = () => done(false);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref();
      client.once('ready', onReady);
      client.once('error', onFail);
      client.once('close', onFail);
    });
  }

  /**
   * Best-effort Redis PUBLISH for lightweight cross-replica invalidation signals. Fails fast and
   * returns false when Redis is disabled, disconnected, or unreachable; never throws.
   */
  async publish(channel: string, message: string): Promise<boolean> {
    if (this.destroyed || !this.enabled) return false;
    this.ensureClient();
    if (!this.redis) return false;
    if (this.redis.status === 'connecting' || this.redis.status === 'connect') {
      const ready = await this.waitForClientReady(this.redis, CACHE_COMMAND_TIMEOUT_MS);
      if (!ready || this.destroyed) return false;
    }
    try {
      await this.redis.publish(channel, message);
      return true;
    } catch (error) {
      this.logger.debug(`Redis publish failed on ${channel}: ${String(error)}`);
      return false;
    }
  }

  /**
   * Subscribe to a Redis pub/sub channel. Returns an idempotent unsubscribe handle.
   * `onReconnect` fires when the subscriber connection comes back after a disconnect so callers can
   * resync any invalidations missed while Redis was unavailable.
   */
  subscribe(channel: string, listener: (message: string) => void, onReconnect?: () => void): () => void {
    if (this.destroyed || !this.enabled) {
      return () => undefined;
    }
    const subscriber = this.ensureSubscriber();

    let listeners = this.channelListeners.get(channel);
    const isNewChannel = !listeners;
    if (!listeners) {
      listeners = new Set();
      this.channelListeners.set(channel, listeners);
    }
    listeners.add(listener);
    if (onReconnect) {
      this.reconnectListeners.add(onReconnect);
    }

    if (isNewChannel) {
      const sub = subscriber.subscribe(channel).then(
        () => true,
        () => {
          if (!this.destroyed) {
            this.subscriberHadDisconnect = true;
          }
          return false;
        },
      );
      this.pendingSubscribes.set(channel, sub);
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (onReconnect) {
        this.reconnectListeners.delete(onReconnect);
      }
      const current = this.channelListeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.channelListeners.delete(channel);
        this.pendingSubscribes.delete(channel);
        if (this.subscriber && !this.destroyed) {
          void this.subscriber.unsubscribe(channel).catch(() => undefined);
        }
      }
    };
  }

  /**
   * Wait until the subscriber connection is ready and Redis has acknowledged SUBSCRIBE for `channel`,
   * bounded by `timeoutMs`. Returns false (and never throws) if disabled, destroyed, not subscribed,
   * errored, or timed out. If the wait times out or fails while not destroyed, marks the subscriber
   * for resync so `onReconnect` callbacks fire when the connection later comes up.
   */
  async awaitSubscribed(channel: string, timeoutMs = 2_000): Promise<boolean> {
    if (!this.isEnabled() || this.destroyed) return false;
    const subscriber = this.subscriber;
    if (!subscriber || !this.channelListeners.has(channel)) {
      return false;
    }

    return new Promise<boolean>(resolve => {
      let settled = false;
      const onReady = () => {
        subscriber.off('ready', onReady);
        checkPending();
      };
      const onDestroy = () => {
        finish(false, false);
      };
      const finish = (ok: boolean, markDisconnectOnFail: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        subscriber.off('ready', onReady);
        this.destroyWaiters.delete(onDestroy);
        if (!ok && markDisconnectOnFail && !this.destroyed) {
          this.subscriberHadDisconnect = true;
        }
        resolve(ok);
      };
      const checkPending = () => {
        if (settled) return;
        if (this.destroyed || this.subscriber !== subscriber || subscriber.status !== 'ready') {
          finish(false, true);
          return;
        }
        const pending = this.pendingSubscribes.get(channel);
        if (!pending) {
          finish(false, false);
          return;
        }
        void pending.then(
          ok => {
            if (settled) return;
            const ready = ok && !this.destroyed && this.subscriber === subscriber && subscriber.status === 'ready';
            finish(ready, !ready);
          },
          () => {
            finish(false, true);
          },
        );
      };

      this.destroyWaiters.add(onDestroy);
      const timer = setTimeout(() => finish(false, true), Math.max(0, timeoutMs));
      timer.unref?.();

      if (subscriber.status === 'ready') {
        checkPending();
      } else {
        subscriber.once('ready', onReady);
      }
    });
  }

  /**
   * Wait until active channel subscriptions have been acknowledged by Redis, bounded by `timeoutMs`.
   * Intended for deterministic startup/test synchronization; returns false if disabled or timed out.
   */
  async awaitSubscriptionsReady(timeoutMs = 2000): Promise<boolean> {
    if (this.destroyed || !this.enabled || !this.subscriber) return false;
    const pending = [...this.pendingSubscribes.values()];
    if (pending.length === 0) return this.subscriber.status === 'ready';
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.all(pending).then(results => results.every(Boolean) && this.subscriber?.status === 'ready'),
        new Promise<boolean>(resolve => {
          timer = setTimeout(resolve, timeoutMs, false);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ping(): Promise<boolean> {
    if (!this.redis) return false;
    try {
      await this.redis.ping();
      return true;
    } catch (error) {
      this.logger.debug(`Redis ping failed: ${String(error)}`);
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    if (this.subscriberPingTimer) {
      clearInterval(this.subscriberPingTimer);
      this.subscriberPingTimer = undefined;
    }
    for (const cancel of [...this.destroyWaiters]) {
      cancel();
    }
    this.destroyWaiters.clear();
    this.channelListeners.clear();
    this.reconnectListeners.clear();
    this.pendingSubscribes.clear();

    const clients = [this.redis, this.subscriber].filter((c): c is Redis => c !== null);
    this.redis = null;
    this.subscriber = null;
    if (clients.length === 0) return;

    // Bound the teardown: redis.quit() waits for the QUIT reply, which never arrives on a half-open /
    // partitioned socket. Race all graceful QUITs in parallel against the single CACHE_QUIT_TIMEOUT_MS
    // deadline so shutdown budget stays unchanged.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(resolve, CACHE_QUIT_TIMEOUT_MS);
      timer.unref();
    });

    try {
      await Promise.race([Promise.all(clients.map(client => client.quit().catch(() => undefined))), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      for (const client of clients) {
        client.disconnect();
      }
    }
  }

  async isAvailable(): Promise<boolean> {
    if (this.destroyed || !this.enabled) return false;

    // Create the client on first use, then let ioredis manage (re)connection. A ping reflects whether
    // the connection is live right now — false during an outage (caller bypasses to the DB), true again
    // once ioredis has reconnected.
    this.ensureClient();
    if (!this.redis) return false;
    if (this.redis.status === 'connecting' || this.redis.status === 'connect') {
      const ready = await this.waitForClientReady(this.redis, CACHE_COMMAND_TIMEOUT_MS);
      if (!ready || this.destroyed) return false;
    }
    return this.ping();
  }
}
