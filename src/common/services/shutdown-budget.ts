/**
 * Shutdown time budget. On SIGTERM/SIGINT/SIGHUP (and POST /api/infra/restart) the ordered teardown has to
 * finish before the orchestrator's kill deadline, or the late destroy hooks (API-key usage flush,
 * plugin onDisable, DataSource close) are SIGKILLed half way. The bounded stages below run one after
 * another in Nest destroy order (modules in sequence, hooks inside one module in parallel); sessions
 * do not add up, because engines are torn down in parallel under one per-engine deadline.
 *
 *   stage                                           cap      applies when
 *   SHUTDOWN_DELAY_MS drain                          3 s     always (default; the grace before teardown)
 *   ingress module drains (prune 1s || 5s)           5 s     reconciler/redrive/retention prune (parallel in module)
 *   engine teardown                                 10 s     always
 *   inbound commit drain                             2 s     in-flight inbound message commits at shutdown
 *   kept rows and changes pass                       1 s     a session row or change the database refused (what it leaves stays journaled)
 *   auto-start wait                                  5 s     shutdown during the boot window
 *   takeover sweep drain                             1 s     active takeover sweep in beforeApplicationShutdown
 *   message module drains (reaper/prune 1s || 5s)    5 s     bulk batch/reaper/retention prune (parallel in module)
 *   maintenance prune/index waits (4 x 1s)           4 s     active archive/status/fts/outbox pass
 *   storage fallback sync drain                      1 s     active S3 recovery sync in StorageModule
 *   throttler Redis quit                             2 s     REDIS_ENABLED
 *   webhook module drains (prune 1s || 5s)           5 s     delivery/reconciler/redrive/prune (parallel in module)
 *   queue worker close                              10 s     QUEUE_ENABLED
 *   producer queue close                             4 s     QUEUE_ENABLED (2 s per queue, one queue module each)
 *   API-key usage flush                              5 s     pending counters
 *   cache Redis quit                                 2 s     REDIS_ENABLED
 *   plugin phase (disable + pending enable)         10 s     a plugin is enabled
 *   WS restricted presence destroy                   2 s     REDIS_ENABLED (shared across unregister + quit)
 *   WebSocket adapter Redis quit                     2 s     REDIS_ENABLED
 *   SQLite reader threads close                      1 s     a read on a reader thread (SQLite on disk, in WAL mode)
 *   HTTP close                                       0 s     main.ts sets forceCloseConnections
 *
 * Base (single replica, no plugins): 3 + 5 + 10 + 2 + 1 + 5 + 1 + 5 + 4 + 1 + 5 + 5 + 1 = 48 s. With a plugin enabled: 58 s.
 * Clustered (QUEUE + REDIS + plugins): 80 s, of which 3 s is the grace.
 *
 * The teardown after the grace has SHUTDOWN_TEARDOWN_LIMIT_MS (82 s), against 77 s of stages in the
 * clustered case. The 5 s left over is the reserve for the waits that have no cap of their own, before
 * and after the HTTP close: the database waits listed at the end, the BullModule
 * re-await of the worker close (closeWorkerIfStarted settles it once its cap is hit), the DataSource
 * close and the ffmpeg kill. They take milliseconds when nothing is wedged, except the wait for a
 * restore in flight (see the end), which on SQLite can last as long as the restore's checkpoint.
 *
 * The producer queue close is a stage of its own: ShutdownSafeQueue settles it, rejected or hung (a
 * half-open Redis socket never answers QUIT), within QUEUE_CLOSE_TIMEOUT_MS. Each queue is registered
 * in its own module (queue.module.ts) and Nest closes modules one after the other, so the stage is
 * QUEUE_CLOSE_TIMEOUT_MS times the number of queues in QUEUE_NAMES. A close that rejects makes Nest
 * skip every hook after it, the DataSource close included, and one that hangs holds them until the
 * force-exit.
 *
 * ShutdownService force-exits with status 1 when the teardown overruns that limit. It arms the timer
 * when the grace ends, so a raised SHUTDOWN_DELAY_MS moves the exit and the kill deadline together,
 * and it adds the excess of WEBHOOK_SHUTDOWN_DRAIN_MS over its 5 s default, the one other
 * operator-set input to a stage. The kill deadline an operator needs is therefore
 *
 *   90 s + (SHUTDOWN_DELAY_MS - 3 s) + (WEBHOOK_SHUTDOWN_DRAIN_MS - 5 s)
 *
 * and the shipped 90 s holds for the defaults. A healthy stop exits on its own and never waits. The
 * force-exit covers every stop signal (SIGTERM, SIGINT, SIGHUP; stop-signals.ts) and the admin restart. No
 * other signal starts a teardown, and the one after a failed boot is cut at 5 s by bootstrap-fatal.ts.
 *
 * Waits with no cap of their own, which only the force-exit bounds: the bulk-message destroy hook (a
 * lookup and an update per processing batch), the send idempotency prune (which awaits its running
 * pass, stopping after the batch in hand), and the session ownership release. They wait on the database,
 * and on no read ahead of a SQLite reader thread: the stop releases those as it begins
 * (stopReadingAhead). A wedged database ends the stop at the force-exit, with status 1, before the
 * kill; the stages behind these waits (worker close, usage flush, plugin onDisable) get only the time
 * that is left.
 *
 * The infra data destroy hook waits for a restore in flight too, so the shared connection never closes
 * under the callers a restore holds (infra-data.service.ts). A restore still replacing rows rolls back
 * within one 500-row chunk, but on a SQLite data file in WAL mode a committed one holds the hook until
 * its PASSIVE checkpoint has copied the restored pages from the WAL into the database file, on a worker
 * thread with no deadline. Its worst case grows with the restore, up to the largest one the body limit
 * admits, far past the milliseconds the reserve is sized for: a stop that lands then can end at the
 * force-exit, with status 1 and the hooks Nest has not reached yet skipped, and the kill deadline above
 * does not cover it. The committed restore is kept in the WAL, which SQLite copies into the file at the
 * next open. A stop planned after a large restore waits for its answer, which comes once that
 * checkpoint has ended.
 *
 * One database does not stay inside that bound: SQLite. better-sqlite3 waits for a lock held by another
 * process synchronously, up to SQLITE_BUSY_TIMEOUT_MS (30 s) a write, and the event loop is blocked
 * meanwhile, so neither the grace timer nor the force-exit can run. A lock held past the kill deadline
 * (a backup or another tool opening the data file) ends in the orchestrator's SIGKILL, with no hook run.
 */

/** Grace before teardown, so a load balancer sees the 503 first. SHUTDOWN_DELAY_MS overrides it. */
export const DEFAULT_SHUTDOWN_DELAY_MS = 3_000;

/** Default for WEBHOOK_SHUTDOWN_DRAIN_MS, the one other operator-set input to a stage in the table. */
export const DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS = 5_000;

/**
 * Shared cap of each bounded 1 s maintenance prune/index destroy hook (chat-media, status-store, fts, outbox), of
 * the integration retention prune (beside the 5 s ingress waits in IntegrationModule), and of the pending-message
 * reaper and message retention prune (beside the 5 s bulk drain in MessageModule).
 */
export const SHUTDOWN_MAINTENANCE_WAIT_MS = 1_000;

/** Shutdown wait cap for periodic webhook prune drain (parallel with delivery drain in WebhookModule). */
export const WEBHOOK_PRUNE_SHUTDOWN_WAIT_MS = 1_000;

/** Shutdown wait cap for S3 fallback sync drain inside StorageModule. */
export const STORAGE_FALLBACK_SHUTDOWN_WAIT_MS = 1_000;

/** Shutdown wait cap for the SQLite reader threads of the two databases to end, before their WAL is truncated. */
export const SQLITE_READER_CLOSE_WAIT_MS = 1_000;

/**
 * Must equal docker-compose.yml and docker-compose.dev.yml stop_grace_period and
 * charts/openwa/values.yaml terminationGracePeriodSeconds. It holds for the default delay and drain.
 */
export const SHUTDOWN_KILL_DEADLINE_MS = 90_000;

/** The force-exit fires this long before the kill deadline. */
export const SHUTDOWN_KILL_MARGIN_MS = 5_000;

/** How long the teardown may run after the grace, with the default drain: 82 s. */
export const SHUTDOWN_TEARDOWN_LIMIT_MS =
  SHUTDOWN_KILL_DEADLINE_MS - DEFAULT_SHUTDOWN_DELAY_MS - SHUTDOWN_KILL_MARGIN_MS;

/**
 * The largest delay a Node timer accepts; above it the timer fires after 1 ms. Defined here because
 * configuration.ts imports this file, and re-exported from there for the other callers.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The teardown limit for a given WEBHOOK_SHUTDOWN_DRAIN_MS: it counts 1:1 against the kill deadline. */
export function shutdownTeardownLimitMs(webhookDrainMs: number): number {
  const limit = SHUTDOWN_TEARDOWN_LIMIT_MS + webhookDrainMs - DEFAULT_WEBHOOK_SHUTDOWN_DRAIN_MS;
  return Math.min(limit, MAX_TIMER_MS);
}
