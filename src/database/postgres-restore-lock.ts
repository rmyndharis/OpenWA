import type { DataSource, DataSourceOptions, ObjectLiteral, Repository } from 'typeorm';
import { qualifyPgTable } from './pg-schema-ddl';
import { PG_NOW_UTC } from './postgres-utc';

/**
 * How a PostgreSQL database restore keeps clear of session deletes and takeovers: each holds a session row while it
 * writes that session's other rows, and a restore removes rows before sessions, so run together each could come to wait
 * for the other, and a restore must not stop a delete part-way.
 *
 * A restore holds this advisory lock alone in its transaction, then refuses itself while a session is being deleted
 * (sessionsBeingDeleted), as it does when it cannot take the lock within its lock wait. A delete asks for a share before
 * it claims anything (shareRestoreLock), and takes one again in the transaction that records it, before anything is torn
 * down: either that refuses it, or the restore finds its record. Each of its transactions after that waits for a share
 * (awaitRestoreShare), which a restore refusing itself gives up at once. A takeover that cleans up after a lapsed holder
 * in its transaction, and the release of a captured claim, ask for a share without waiting (see SessionOwnershipService):
 * a takeover is refused, and a release tried again, while a restore runs. A write of several rows takes a share
 * before it holds any, or gives way (writeAfterRestore, writeUnlessRestoring).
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

/**
 * Whether a restore holds the lock or awaits it now, asked outside any transaction: the share is let go as the answer
 * comes, so a restore never waits for it. A write PostgreSQL canceled meanwhile may have waited for what it holds.
 */
export const isRestoreRunning = async (dataSource: DataSource): Promise<boolean> =>
  !(await shareRestoreLock((sql, parameters) => dataSource.query(sql, parameters), dataSource.options));

/** Share the lock until the transaction of `query` ends, waiting while a restore holds it. */
export const awaitRestoreShare = (query: Query, options: DataSourceOptions): Promise<unknown> =>
  query(`SELECT pg_advisory_xact_lock_shared(${RESTORE_LOCK})`, keys(options));

const writeSharing = async <T extends ObjectLiteral, R>(
  repository: Repository<T>,
  write: (rows: Repository<T>) => Promise<R>,
  share: (query: Query, options: DataSourceOptions) => Promise<unknown>,
): Promise<R | undefined> => {
  const options = repository.manager?.connection?.options;
  if (options?.type !== 'postgres') return write(repository);
  return repository.manager.transaction(async manager => {
    if ((await share((sql, parameters) => manager.query(sql, parameters), options)) === false) return undefined;
    return write(manager.getRepository<T>(repository.target));
  });
};

/**
 * Run a write of several rows of a table a restore replaces, once no restore runs. PostgreSQL can lock them in the order
 * of an index, and a restore locks them in the order of the table, so each could come to wait for the other.
 */
export const writeAfterRestore = <T extends ObjectLiteral, R>(
  repository: Repository<T>,
  write: (rows: Repository<T>) => Promise<R>,
): Promise<R> => writeSharing(repository, write, awaitRestoreShare) as Promise<R>;

/** As writeAfterRestore, for a write its caller tries again: undefined, holding no connection, while a restore runs. */
export const writeUnlessRestoring = <T extends ObjectLiteral, R>(
  repository: Repository<T>,
  write: (rows: Repository<T>) => Promise<R>,
): Promise<R | undefined> => writeSharing(repository, write, shareRestoreLock);

/**
 * The sessions being deleted: recorded as a delete's (see SessionService.keepDownForDelete), under a claim still running
 * by the database's clock, which the claims are renewed by.
 */
export const sessionsBeingDeleted = async (query: Query, options?: DataSourceOptions): Promise<string[]> => {
  const sessionsTable = qualifyPgTable(options, 'sessions');
  const rows = await query(
    `SELECT id FROM ${sessionsTable} WHERE "desiredState" IN ('deleting', 'deleting-stopped') AND "leaseExpiresAt" > ${PG_NOW_UTC}`,
    [],
  );
  return (rows as Array<{ id: string }>).map(row => row.id);
};
