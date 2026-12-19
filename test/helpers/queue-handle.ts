import { Queue } from 'bullmq';
import { redisConnectionOptions } from '../../src/config/redis-options';

/**
 * The spec's own handle on a queue of the app, for reading and steering it. The app's producer connection drops a
 * command in flight once its socket has been silent for QUEUE_SOCKET_TIMEOUT_MS, so that a send never hangs; a spec
 * that reads the queue through it fails whenever the machine stalls that long. Close it with the suite.
 */
export const queueHandle = <Q extends Queue>(queue: Q): Q =>
  new Queue(queue.name, { connection: redisConnectionOptions(), prefix: queue.opts.prefix }) as Q;
