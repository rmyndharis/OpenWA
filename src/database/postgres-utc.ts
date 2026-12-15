import { ClientBase, defaults as pgDefaults, types as pgTypes } from 'pg';
import { DataSource } from 'typeorm';

/**
 * UTC pin for the PostgreSQL data connection.
 *
 * Every timestamp column on this connection is `timestamp without time zone`, which carries no zone at
 * all: a stored value means whatever the writer's convention was. Three writers touch those columns and
 * they did not agree.
 *
 *  - the driver binds a JS Date as the PROCESS's local wall time (`sessions.connectedAt`, the lease
 *    columns, the pending-delivery stamps: every column the app itself writes),
 *  - the driver parses a naive timestamp back as PROCESS-local,
 *  - `DEFAULT now()`, which is what fills a `@CreateDateColumn`/`@UpdateDateColumn` the app leaves
 *    alone (TypeORM binds one only when a value is passed, as the lid-mapping, chat-state and
 *    message-store upserts and the Baileys history backfill do), writes the SERVER session's zone.
 *
 * Off UTC the row therefore carries two conventions at once, and comparisons that mix them are wrong by
 * the offset: a retention `LessThan(cutoff)` binds the cutoff as local wall time and measures it against
 * `createdAt` written in the server's zone. The same split is what shifts a backup on restore, because
 * the archive's ISO text is bound as text and the server drops its zone.
 *
 * So the connection is pinned end to end: bind as UTC, parse as UTC, and hold the session on UTC.
 */

/**
 * PostgreSQL naive-UTC current timestamp expression, the database's own clock, matching the `timestamp without time zone`
 * columns this pin keeps in UTC. Uses `clock_timestamp()` instead of `NOW()` so checks inside an open transaction still
 * observe time elapsed after `BEGIN`, and truncates to milliseconds so a stored value round-trips cleanly through a
 * JavaScript `Date` (the session lease columns, whose claims an exact `WHERE "claimedAt" = ...` fences).
 */
export const PG_NOW_UTC = "date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')";

/** `timestamp without time zone`. */
const TIMESTAMP_OID = 1114;
/** `timestamp with time zone`, borrowed for its parser and never overridden. */
const TIMESTAMPTZ_OID = 1184;

const parseNaiveTimestamp = pgTypes.getTypeParser(TIMESTAMP_OID, 'text') as (value: string) => unknown;
const parseZonedTimestamp = pgTypes.getTypeParser(TIMESTAMPTZ_OID, 'text') as (value: string) => unknown;

/**
 * `YYYY-MM-DD HH:MM:SS[.ffffff]`, with the longer year PostgreSQL prints past 9999 and the ` BC` it prints
 * before year 1: the shapes these columns hold. `infinity` and `-infinity` reach the stock parser, which
 * reads neither in a zone.
 */
const NAIVE_TIMESTAMP = /^(\d{4,}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)( BC)?$/;

/**
 * Read a naive timestamp as UTC, by handing it to the driver's own zoned parser with an explicit `+00`
 * rather than re-implementing date parsing here. The zone goes before the era, where PostgreSQL prints it.
 */
export function parseTimestampAsUtc(value: string): unknown {
  const naive = NAIVE_TIMESTAMP.exec(value);
  return naive ? parseZonedTimestamp(`${naive[1]}+00${naive[2] ?? ''}`) : parseNaiveTimestamp(value);
}

/**
 * The per-client parser table (pg wraps it in a `TypeOverrides` whose lookups fall through to here), so
 * the override is scoped to the connections built from it instead of landing in
 * `pg.types.setTypeParser`'s process-wide registry.
 *
 * ONLY the scalar OID is answered. The array form `_timestamp` (1115) holds pg-types' array parser, and
 * answering it with a scalar parser would turn every `timestamp[]` read into garbage; the schema has no
 * such column anyway (asserted in postgres-utc.pg.spec.ts), so it keeps the default parser and its
 * elements keep the driver's local-time reading.
 */
export const utcTimestampTypes = {
  getTypeParser(oid: number, format?: string): unknown {
    if (oid === TIMESTAMP_OID && (format ?? 'text') === 'text') return parseTimestampAsUtc;
    return pgTypes.getTypeParser(oid, format as Parameters<typeof pgTypes.getTypeParser>[1]);
  },
};

/**
 * The zone, and with it the output style the timestamp parsers read. A server, database or role may default
 * to another style (German, SQL, Postgres), which prints text none of them takes: every timestamp would read
 * as null.
 */
const SET_SESSION_UTC = "SET TIME ZONE 'UTC'; SET datestyle = 'ISO'";
/** The pin's budget when no connect timeout is configured, or when it is 0 (the pool's timer off). */
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;

/**
 * Pin a pooled session to UTC, through pg-pool's own connect hook.
 *
 * A statement on the connection itself, rather than the startup `options` parameter: `options` is not
 * guaranteed to survive the path to the server (a pooler may drop it, and PgBouncer refuses the startup
 * packet outright unless it is listed in `ignore_startup_parameters`). The other session settings the data
 * connection needs ride in the same statement for the same reason (see {@link PostgresSessionSettings}).
 * pg-pool awaits this hook for every client it opens, the first one during `DataSource.initialize()`
 * included and every one it opens after a lost connection, so none can start unpinned.
 *
 * The hook rather than a `Client` subclass that pins inside its own `connect`, because the pool owns two
 * things a subclass cannot reach. It attaches the client's `error` listener BEFORE calling the hook, so
 * a socket that dies during the statement (a failover, a pooler recycling the backend) fails the acquire
 * instead of reaching Node as an unhandled `error` event, which ends the process. And it calls
 * `client.end()` when the hook rejects, so a server that refuses the statement does not leave an
 * authenticated backend open once per acquire until `max_connections` runs out.
 *
 * `connectionTimeoutMillis` does NOT cover this statement: pg-pool clears that timer once the socket
 * is connected, before it invokes the hook, so a server that accepts the connection and then never
 * answers would hold the acquire, and a boot waiting on it, for good. The statement therefore carries its
 * own `query_timeout`: its rejection makes the pool end the client, and no other statement is limited by it.
 */
const pinSessionToUtc = (
  client: ClientBase,
  timeoutMs = DEFAULT_CONNECTION_TIMEOUT_MS,
  text = SET_SESSION_UTC,
): Promise<unknown> => {
  // Held in a variable: @types/pg omits `query_timeout`, which the driver reads, so a literal fails the excess check.
  const query = { text, query_timeout: timeoutMs };
  return client.query(query);
};

/**
 * Session settings of a data connection pool, set by statement on connect with the zone, never in the
 * startup packet: PgBouncer refuses `statement_timeout` there even in session mode, and does not give a
 * startup `search_path` to every client it hands a server connection.
 */
export interface PostgresSessionSettings {
  /** As pg treated the startup value: a falsy one sets nothing, so a role or database default applies. */
  statementTimeoutMs?: number;
  /** The whole search_path value, such as `openwa,public`. */
  searchPath?: string;
}

function sessionStatements({ statementTimeoutMs, searchPath }: PostgresSessionSettings): string {
  const statements = [SET_SESSION_UTC];
  const timeout =
    typeof statementTimeoutMs === 'number' &&
    Number.isSafeInteger(statementTimeoutMs) &&
    statementTimeoutMs > 0 &&
    statementTimeoutMs <= 2_147_483_647
      ? statementTimeoutMs
      : 0;
  if (timeout) statements.push(`SET statement_timeout = ${timeout}`);
  // set_config keeps the value's text as the startup parameter gave it, which SET would reformat.
  if (searchPath) statements.push(`SELECT set_config('search_path', '${searchPath.replace(/'/g, "''")}', false)`);
  return statements.join('; ');
}

/**
 * The `extra` block that pins a postgres data connection to UTC, for both entry points (the runtime
 * module and the migration CLI data source), with the pool's other session settings when given.
 *
 * The input direction is a side effect rather than a returned value: pg serialises a bound Date through
 * a module-level `prepareValue`, which reads this flag from the package defaults and has no per-client
 * form. Setting it here keeps it next to the two halves it belongs with, and ahead of any connection
 * built from the returned block.
 */
export function postgresUtcExtra(
  connectionTimeoutMillis?: number,
  settings: PostgresSessionSettings = {},
): {
  types: typeof utcTimestampTypes;
  onConnect: (client: ClientBase) => Promise<unknown>;
} {
  pgDefaults.parseInputDatesAsUTC = true;
  const timeoutMs =
    connectionTimeoutMillis && Number.isFinite(connectionTimeoutMillis) && connectionTimeoutMillis > 0
      ? connectionTimeoutMillis
      : DEFAULT_CONNECTION_TIMEOUT_MS;
  const text = sessionStatements(settings);
  return {
    types: utcTimestampTypes,
    onConnect:
      timeoutMs === DEFAULT_CONNECTION_TIMEOUT_MS && text === SET_SESSION_UTC
        ? pinSessionToUtc
        : client => pinSessionToUtc(client, timeoutMs, text),
  };
}

/**
 * Fail boot when the data connection's session is not actually on UTC.
 *
 * The pin is only two thirds applied without this: the driver would keep reading every naive timestamp
 * as UTC while `DEFAULT now()` kept writing the server's zone, so `createdAt` would be off by that
 * offset in every retention window and every ordering, silently and permanently. The ways it can be
 * left half-applied are real (a pooler that drops session state, a server-side default re-applied after
 * the SET), so the effective setting is read back rather than assumed.
 *
 * The offset is what is checked, not the name: `UTC`, `Etc/UTC` and `GMT` are all correct, and a name
 * check would fail a deployment that is already right. It is sampled at TWO instants six months apart,
 * because a single reading of `now()` does not separate a fixed +00 zone from one that observes daylight
 * saving: `Europe/London`, `Europe/Lisbon` and `Atlantic/Canary` all sit at +00 from late October to late
 * March, so a winter boot would pass an unpinned session and every summer `now()` would then be written
 * an hour ahead of what the driver reads back, with no restart in between to notice. The pair is taken
 * relative to `now()` rather than at fixed calendar dates so it follows the zone's CURRENT rules.
 */
export async function assertDataConnectionUtc(dataSource: DataSource): Promise<void> {
  const effectiveZone: Array<{ zone: string; offset_seconds: number; offset_seconds_later: number }> =
    await dataSource.query(
      `SELECT current_setting('TimeZone') AS zone,
              EXTRACT(TIMEZONE FROM now())::int AS offset_seconds,
              EXTRACT(TIMEZONE FROM now() + interval '6 months')::int AS offset_seconds_later`,
    );
  const [effective] = effectiveZone;
  if (effective?.offset_seconds === 0 && effective.offset_seconds_later === 0) return;
  throw new Error(
    `PostgreSQL data connection is not on UTC: TimeZone is "${effective?.zone}" ` +
      `(offset ${effective?.offset_seconds}s now, ${effective?.offset_seconds_later}s in six months; a zone that ` +
      `observes daylight saving is not UTC even while it reads +00). OpenWA stores every timestamp column in UTC. ` +
      `Set the server default to UTC (ALTER DATABASE "<database>" SET TimeZone='UTC'), or let the connection's own ` +
      `"SET TIME ZONE 'UTC'" through the pooler.`,
  );
}
