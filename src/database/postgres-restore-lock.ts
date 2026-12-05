import type { DataSourceOptions } from 'typeorm';
import { PG_NOW_UTC } from './postgres-utc';

/**
 * How a PostgreSQL database restore and session deletes keep clear of each other: a delete holds the session row it
 * claimed while it removes that session's rows, and a restore removes rows before sessions, so run together each could
 * come to wait for the other, and a restore must not stop a delete part-way.
 *
 * A restore holds this advisory lock alone in its transaction, then refuses itself while a session is being deleted
 * (sessionsBeingDeleted), as it does when it cannot take the lock within its lock wait. A delete asks for a share before
 * it claims anything (shareRestoreLock), and takes one again in the transaction that records it, before anything is torn
 * down: either that refuses it, or the restore finds its record. Each of its transactions after that waits for a share
 * (awaitRestoreShare), which a restore refusing itself gives up at once. So does a claim that takes a session over and
 * cleans up after its lapsed holder in one transaction, before it holds the row (see SessionOwnershipService).
 *
 * A delete that failed hands its claim back once no restore runs, in the transaction that clears it (awaitRestoreEnd),
 * as a restore under way puts the row back with the claim it read.
 *
 * The lock is keyed to the schema, so deployments sharing one database do not wait on each other. Each function takes a
 * transaction's or the data source's query.
 */
const RESTORE_LOCK = '$1, hashtext($2)';
/** "rest" in ASCII bytes. */
const RESTORE_LOCK_KEY = 0x72657374;

type Query = (sql: string, parameters: unknown[]) => Promise<unknown>;

const keys = (options: DataSourceOptions): unknown[] => [
  RESTORE_LOCK_KEY,
  (options as { schema?: string }).schema ?? 'public',
];

/** Hold the lock alone until the transaction of `query` ends, waiting while a delete's transaction shares it. */
export const holdRestoreLock = (query: Query, options: DataSourceOptions): Promise<unknown> =>
  query(`SELECT pg_advisory_xact_lock(${RESTORE_LOCK})`, keys(options));

/** Share the lock until the transaction of `query` ends, without waiting: false while a restore holds or awaits it. */
export const shareRestoreLock = async (query: Query, options: DataSourceOptions): Promise<boolean> => {
  const rows = await query(`SELECT pg_try_advisory_xact_lock_shared(${RESTORE_LOCK}) AS shared`, keys(options));
  return (rows as [{ shared: boolean }])[0].shared;
};

/** Share the lock until the transaction of `query` ends, waiting while a restore holds it. */
export const awaitRestoreShare = (query: Query, options: DataSourceOptions): Promise<unknown> =>
  query(`SELECT pg_advisory_xact_lock_shared(${RESTORE_LOCK})`, keys(options));

/** Share the lock until the transaction of `query` ends, waiting out a restore however long it runs. */
export const awaitRestoreEnd = async (query: Query, options: DataSourceOptions): Promise<void> => {
  await query('SET LOCAL statement_timeout = 0', []);
  await awaitRestoreShare(query, options);
};

/**
 * The sessions being deleted: recorded as a delete's (see SessionService.keepDownForDelete), under a claim still running
 * by the database's clock, which the claims are renewed by.
 */
export const sessionsBeingDeleted = async (query: Query): Promise<string[]> => {
  const rows = await query(
    `SELECT id FROM sessions WHERE "desiredState" IN ('deleting', 'deleting-stopped') AND "leaseExpiresAt" > ${PG_NOW_UTC}`,
    [],
  );
  return (rows as Array<{ id: string }>).map(row => row.id);
};
