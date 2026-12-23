import { DatabaseError } from 'pg';
import { type DataSource, QueryFailedError } from 'typeorm';
import {
  isDatabaseError,
  isDeadlock,
  isUniqueViolation,
  isMissingTableError,
  isTransientDbError,
  markConnectFailures,
} from './db-errors';

// Realistic driver errors: better-sqlite3 / pg both throw an Error carrying a `code` property, which
// TypeORM wraps in QueryFailedError (message copied from the driver error). better-sqlite3 messages are
// UNPREFIXED ('no such table: x'); the legacy sqlite3 driver prefixed them ('SQLITE_ERROR: no such
// table: x') — the classifiers must keep matching both shapes.
const driverErr = (message: string, code: string): Error => Object.assign(new Error(message), { code });
const qfe = (message: string, code: string): QueryFailedError =>
  new QueryFailedError('DELETE FROM x', [], driverErr(message, code));

describe('isMissingTableError', () => {
  it('recognizes a Postgres undefined_table by its precise code (42P01)', () => {
    expect(isMissingTableError(qfe('relation "templates" does not exist', '42P01'))).toBe(true);
  });

  it('recognizes a SQLite missing table by MESSAGE, not by its generic code', () => {
    expect(isMissingTableError(qfe('SQLITE_ERROR: no such table: templates', 'SQLITE_ERROR'))).toBe(true);
  });

  it("recognizes better-sqlite3's unprefixed shapes (missing table and unique violation)", () => {
    expect(isMissingTableError(qfe('no such table: templates', 'SQLITE_ERROR'))).toBe(true);
    expect(isUniqueViolation(qfe('UNIQUE constraint failed: templates.name', 'SQLITE_CONSTRAINT_UNIQUE'))).toBe(true);
  });

  it('recognizes the RAW SqliteError better-sqlite3 throws at prepare() time when nothing wraps it', () => {
    // typeorm 1.1.1 wraps a prepare-time error in QueryFailedError; up to 1.1.0 the statement was prepared
    // outside the runner's try/catch, so a DELETE on a missing table escaped as this raw driver error.
    const raw = Object.assign(new Error('no such table: plugin_instances'), { code: 'SQLITE_ERROR' });
    raw.name = 'SqliteError';
    expect(isMissingTableError(raw)).toBe(true);
  });

  it('classifies a cross-realm-shaped error by name + message (NOT an Error instance)', () => {
    // better-sqlite3's native addon is cached process-wide, so under a multi-registry jest run a genuine
    // SqliteError can arrive rooted in another realm's Error — `instanceof` must not decide this. A plain
    // object with the right shape classifies exactly like the real thing, and so does a QueryFailedError
    // from a second copy of typeorm.
    const rawSqlite = { name: 'SqliteError', message: 'no such table: templates', code: 'SQLITE_ERROR' };
    expect(isMissingTableError(rawSqlite)).toBe(true);
    const wrappedPg = {
      name: 'QueryFailedError',
      message: 'relation "templates" does not exist',
      driverError: { code: '42P01', message: 'relation "templates" does not exist' },
    };
    expect(isMissingTableError(wrappedPg)).toBe(true);
    expect(
      isUniqueViolation({ name: 'QueryFailedError', message: 'duplicate key', driverError: { code: '23505' } }),
    ).toBe(true);
  });

  it('does NOT treat a genuine SQLite failure as missing-table (it must surface)', () => {
    // A lock/IO error and a syntax error both need to propagate — swallowing them is the very bug this
    // classifier exists to prevent. Note the syntax error shares the generic SQLITE_ERROR code.
    expect(isMissingTableError(qfe('SQLITE_BUSY: database is locked', 'SQLITE_BUSY'))).toBe(false);
    expect(isMissingTableError(qfe('SQLITE_ERROR: near "FROM": syntax error', 'SQLITE_ERROR'))).toBe(false);
  });

  it('does not classify a non-QueryFailedError (even if its text mentions a missing table)', () => {
    expect(isMissingTableError(new Error('no such table: x'))).toBe(false);
    expect(isMissingTableError(undefined)).toBe(false);
  });

  it('leaves isUniqueViolation behaviour intact (regression guard for the shared module)', () => {
    expect(isUniqueViolation(qfe('duplicate key value violates unique constraint', '23505'))).toBe(true);
    expect(isMissingTableError(qfe('duplicate key value violates unique constraint', '23505'))).toBe(false);
  });
});

describe('isUniqueViolation', () => {
  it('recognizes a PostgreSQL unique_violation (code 23505), wrapped or raw-shaped', () => {
    expect(isUniqueViolation(qfe('duplicate key value violates unique constraint', '23505'))).toBe(true);
    expect(isUniqueViolation({ driverError: { code: '23505' } })).toBe(true);
  });

  it('recognizes a SQLite unique violation by its precise code (unique or primary key)', () => {
    expect(isUniqueViolation(qfe('UNIQUE constraint failed: templates.name', 'SQLITE_CONSTRAINT_UNIQUE'))).toBe(true);
    expect(isUniqueViolation({ driverError: { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' } })).toBe(true);
  });

  it('recognizes a SQLite unique violation by message when no code is present', () => {
    expect(isUniqueViolation(new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed: messages.sessionId'))).toBe(true);
  });

  // SQLite prefixes EVERY constraint failure with SQLITE_CONSTRAINT; a prefix match here would
  // swallow a genuine persistence failure as "already stored" (dropped inbound messages, wrong 409s).
  it.each([
    ['a foreign-key violation', 'SQLITE_CONSTRAINT_FOREIGNKEY'],
    ['a NOT NULL violation', 'SQLITE_CONSTRAINT_NOTNULL'],
    ['a CHECK violation', 'SQLITE_CONSTRAINT_CHECK'],
    ['the Postgres FK code', '23503'],
  ])('returns false for %s, even when the message mentions uniqueness', (_label, code) => {
    expect(isUniqueViolation(qfe('UNIQUE constraint failed: x', code))).toBe(false);
    expect(isUniqueViolation({ driverError: { code } })).toBe(false);
  });

  it('returns false for an unrelated error and for null', () => {
    expect(isUniqueViolation(new Error('boom'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});

describe('isTransientDbError', () => {
  it.each([
    ['a wrapped SQLITE_BUSY', qfe('database is locked', 'SQLITE_BUSY')],
    ['a code-bearing SQLITE_LOCKED', driverErr('database table is locked', 'SQLITE_LOCKED')],
    ['a Postgres admin shutdown', { driverError: { code: '57P01' } }],
    ['a Postgres too-many-connections', qfe('sorry, too many clients already', '53300')],
    // Aborted so the transaction it ran against could go on: PostgreSQL's documentation says to try it again.
    ['a Postgres deadlock', qfe('deadlock detected', '40P01')],
    // Canceled on the statement timeout, as a wait for a lock a data import holds is: it changed nothing.
    ['a Postgres canceled statement', qfe('canceling statement due to statement timeout', '57014')],
    ["pg-pool's connection timeout", new Error('timeout exceeded when trying to connect')],
    ['a dropped connection', new Error('Connection terminated unexpectedly')],
  ])('is true for %s', (_label, err) => {
    expect(isTransientDbError(err)).toBe(true);
  });

  it.each([
    ['a Postgres unique violation', qfe('duplicate key value violates unique constraint', '23505')],
    ['a SQLite unique violation', qfe('UNIQUE constraint failed: messages.id', 'SQLITE_CONSTRAINT_UNIQUE')],
    ['a foreign-key failure', qfe('FOREIGN KEY constraint failed', 'SQLITE_CONSTRAINT_FOREIGNKEY')],
    ['a plain error', new Error('db down')],
    // Code-less: the SQLite token only ever travels as a code, so its text alone does not retry.
    ['a code-less SQLITE_BUSY message', new Error('SQLITE_BUSY: database is locked')],
    ['a non-object', 'connection lost'],
    ['null', null],
  ])('is false for %s', (_label, err) => {
    expect(isTransientDbError(err)).toBe(false);
  });
});

describe('isDeadlock', () => {
  it('is true for a deadlock PostgreSQL detected, wrapped or not', () => {
    expect(isDeadlock(qfe('deadlock detected', '40P01'))).toBe(true);
    expect(isDeadlock({ driverError: { code: '40P01' } })).toBe(true);
  });

  it.each([
    ['a canceled statement', '57014'],
    // Nothing writes above READ COMMITTED, where only a write of a concurrently changed row raises one.
    ['a serialization failure', '40001'],
    ['a locked SQLite file', 'SQLITE_BUSY'],
  ])('is false for %s', (_label, code) => {
    expect(isDeadlock({ driverError: { code } })).toBe(false);
  });

  it('is false for nothing', () => {
    expect(isDeadlock(null)).toBe(false);
  });
});

describe('isDatabaseError', () => {
  it.each([
    ['a failed statement', qfe('database is locked', 'SQLITE_BUSY')],
    ['a failed statement from another copy of typeorm', { name: 'QueryFailedError', message: 'x', driverError: {} }],
    [
      'PostgreSQL refusing a connection, unwrapped',
      Object.assign(new DatabaseError('database "openwa" is not currently accepting connections', 118, 'error'), {
        code: '55000',
      }),
    ],
  ])('is true for %s', (_label, err) => {
    expect(isDatabaseError(err)).toBe(true);
  });

  it.each([
    ['a closed connection of another dependency', new Error('Connection is closed.')],
    ['a refused socket', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' })],
    ['null', null],
  ])('is false for %s', (_label, err) => {
    expect(isDatabaseError(err)).toBe(false);
  });
});

describe('markConnectFailures', () => {
  const refusedSocket = (): Error =>
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', syscall: 'connect' });

  it('marks what the data connection could not connect with, and hands a connection through untouched', async () => {
    const refused = refusedSocket();
    const connection = [{}, () => undefined];
    const driver = {
      obtainMasterConnection: jest
        .fn<Promise<unknown>, []>()
        .mockRejectedValueOnce(refused)
        .mockResolvedValueOnce(connection)
        .mockRejectedValueOnce('not an error'),
    };

    markConnectFailures({ driver } as unknown as DataSource);

    await expect(driver.obtainMasterConnection()).rejects.toBe(refused);
    await expect(driver.obtainMasterConnection()).resolves.toBe(connection);
    await expect(driver.obtainMasterConnection()).rejects.toBe('not an error');
    expect(isDatabaseError(refused)).toBe(true);
    // The same shape from any other client stays unattributed.
    expect(isDatabaseError(refusedSocket())).toBe(false);
  });
});

describe('isTransientDbError on a database host that cannot be reached', () => {
  /** What a socket raises for the code, as Node reports it. */
  const socketError = (code: string): Error =>
    Object.assign(new Error(`connect ${code} openwa-db:5432`), { code, syscall: 'connect' });

  const fromDataConnection = async (code: string): Promise<Error> => {
    const driver = { obtainMasterConnection: () => Promise.reject(socketError(code)) };
    markConnectFailures({ driver } as unknown as DataSource);
    return driver.obtainMasterConnection().catch((error: Error) => error);
  };

  const codes = [
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EHOSTDOWN',
    'ENETDOWN',
    'ECONNABORTED',
    'EPIPE',
  ];

  it.each(codes)('is true for a connect failure of the data connection (%s)', async code => {
    expect(isTransientDbError(await fromDataConnection(code))).toBe(true);
  });

  it.each(codes)('is true for a statement whose connection broke (%s)', code => {
    expect(isTransientDbError(new QueryFailedError('SELECT 1', [], socketError(code)))).toBe(true);
  });

  // A webhook target or an engine raises the same codes; only the message regex reads a bare error, as before.
  it.each(['ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'ECONNABORTED', 'EPIPE'])(
    'is false for the same error from any other client (%s)',
    code => {
      expect(isTransientDbError(socketError(code))).toBe(false);
    },
  );
});
