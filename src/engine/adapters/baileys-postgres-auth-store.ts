import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { Pool, type PoolClient } from 'pg';
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from '@whiskeysockets/baileys';
import type { BaileysAuthLib } from './baileys-auth-store';

/**
 * Opt-in store for hosts whose local filesystem is ephemeral. Only Baileys uses this store.
 * The existing session lease makes the database authoritative; a stale instance cannot
 * write credentials after another instance has acquired the session.
 */
export function postgresAuthEnabled(): boolean {
  return process.env.BAILEYS_AUTH_STORE === 'postgres';
}

const chains = new Map<string, Promise<unknown>>();
const active = new Map<string, symbol>();
let database: { pool: Pool; table: string; sessions: string; ready: Promise<unknown> } | undefined;

function ordered<T>(id: string, run: () => Promise<T>): Promise<T> {
  const work = (chains.get(id) ?? Promise.resolve()).then(run);
  const done = work.catch(() => undefined);
  chains.set(id, done);
  void done.then(() => {
    if (chains.get(id) === done) chains.delete(id);
  });
  return work;
}

function getDatabase() {
  if (database) return database;
  if (
    process.env.DATABASE_TYPE !== 'postgres' ||
    process.env.DATABASE_SSL !== 'true' ||
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false'
  ) {
    throw new Error('Postgres Baileys auth requires DATABASE_TYPE=postgres and verified database TLS');
  }
  const schema = process.env.POSTGRES_SCHEMA || 'public';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid POSTGRES_SCHEMA for Baileys auth');
  const table = `"${schema}"."openwa_baileys_auth"`;
  const sessions = `"${schema}"."sessions"`;
  const pool = new Pool({
    host: process.env.DATABASE_HOST,
    port: Number(process.env.DATABASE_PORT || 5432),
    database: process.env.DATABASE_NAME || 'openwa',
    user: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD,
    ssl: { rejectUnauthorized: true },
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    allowExitOnIdle: true,
  });
  pool.on('error', () => {
    console.warn('[Baileys auth] Idle database connection failed; the pool will reconnect on demand');
  });
  // The optional store is not included in the normal data export (it holds live credentials).
  // The FK guarantees a deleted session cannot retain or recreate its credentials.
  const ready = pool.query(`CREATE TABLE IF NOT EXISTS ${table} (
    session_id varchar NOT NULL REFERENCES ${sessions} (id) ON DELETE CASCADE,
    category text NOT NULL,
    key_id text NOT NULL,
    payload text NOT NULL,
    PRIMARY KEY (session_id, category, key_id)
  )`);
  database = { pool, table, sessions, ready };
  void ready.catch(() => {
    if (database?.pool === pool) database = undefined;
    void pool.end().catch(() => undefined);
  });
  return database;
}

function encryptionKey(): Buffer {
  const secret = process.env.BAILEYS_AUTH_ENCRYPTION_KEY;
  if (!secret || secret.length < 32)
    throw new Error('BAILEYS_AUTH_ENCRYPTION_KEY must be a stable random secret of at least 32 characters');
  return createHash('sha256').update(secret, 'utf8').digest();
}

export function sealAuthValue(key: Buffer, context: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function openAuthValue(key: Buffer, context: string, payload: string): string {
  const data = Buffer.from(payload, 'base64');
  if (data.length < 28) throw new Error('Invalid encrypted Baileys authentication record');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8');
}

function context(id: string, category: string, key: string): string {
  return JSON.stringify([id, category, key]);
}

async function withLease<T>(id: string, work: (client: PoolClient, table: string) => Promise<T>): Promise<T> {
  const db = getDatabase();
  await db.ready;
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the row only for the short credential transaction. A lease takeover must wait;
    // after takeover, this transaction cannot write under the old owner's identity.
    const claim = await client.query(
      `SELECT id FROM ${db.sessions} WHERE id = $1 AND "nodeId" = $2 AND "leaseExpiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') FOR UPDATE`,
      [id, process.env.NODE_ID || hostname()],
    );
    if (!claim.rowCount) throw new Error('Baileys auth access refused: session lease is not held');
    const result = await work(client, db.table);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

type AuthEntry = { category: string; key_id: string; payload: string | null };

async function writeEntries(client: PoolClient, table: string, id: string, entries: AuthEntry[]): Promise<void> {
  if (entries.length === 0) return;
  // Apply each Signal key batch atomically without one network round trip per key.
  const rows = JSON.stringify(entries);
  await client.query(
    `DELETE FROM ${table} AS a USING jsonb_to_recordset($2::jsonb) AS v(category text, key_id text, payload text)
     WHERE a.session_id = $1 AND a.category = v.category AND a.key_id = v.key_id AND v.payload IS NULL`,
    [id, rows],
  );
  await client.query(
    `INSERT INTO ${table} (session_id, category, key_id, payload)
     SELECT $1, v.category, v.key_id, v.payload
     FROM jsonb_to_recordset($2::jsonb) AS v(category text, key_id text, payload text)
     WHERE v.payload IS NOT NULL
     ON CONFLICT (session_id, category, key_id) DO UPDATE SET payload = EXCLUDED.payload`,
    [id, rows],
  );
}

export async function usePostgresAuthState(
  id: string,
  lib: BaileysAuthLib,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const key = encryptionKey();
  const token = Symbol(id);
  return ordered(id, async () => {
    const creds = await withLease(id, async (client, table) => {
      const result = await client.query<{ category: string; key_id: string; payload: string }>(
        `SELECT category, key_id, payload FROM ${table} WHERE session_id = $1 AND category = 'credentials' AND key_id = 'creds'`,
        [id],
      );
      if (!result.rows.length) {
        // A crash during first pairing can leave orphan keys without an identity. Never combine them
        // with a newly generated identity.
        await client.query(`DELETE FROM ${table} WHERE session_id = $1`, [id]);
        return lib.initAuthCreds();
      }
      // Wrong encryption key or corruption fails closed rather than replacing the linked identity.
      const value: unknown = JSON.parse(
        openAuthValue(key, context(id, 'credentials', 'creds'), result.rows[0].payload),
        lib.BufferJSON.reviver,
      );
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid persisted Baileys credentials');
      return value as AuthenticationCreds;
    });
    active.set(id, token);
    const run = <T>(work: (client: PoolClient, table: string) => Promise<T>) =>
      ordered(id, async () => {
        if (active.get(id) !== token) throw new Error('Baileys auth store was retired');
        return withLease(id, work);
      });
    const encode = (category: string, keyId: string, value: unknown): string =>
      sealAuthValue(key, context(id, category, keyId), JSON.stringify(value, lib.BufferJSON.replacer));
    return {
      state: {
        creds,
        keys: {
          get: async <T extends keyof SignalDataTypeMap>(category: T, ids: string[]) => {
            const result: { [keyId: string]: SignalDataTypeMap[T] } = Object.create(null) as {
              [keyId: string]: SignalDataTypeMap[T];
            };
            if (ids.length === 0) return result;
            return run(async (client, table) => {
              const rows = await client.query<{ key_id: string; payload: string }>(
                `SELECT key_id, payload FROM ${table} WHERE session_id = $1 AND category = $2 AND key_id = ANY($3::text[])`,
                [id, category, ids],
              );
              for (const keyId of ids) result[keyId] = null as unknown as SignalDataTypeMap[T];
              for (const row of rows.rows) {
                // Decode to unknown first: checking category does not narrow the generic T.
                let value: unknown = JSON.parse(
                  openAuthValue(key, context(id, category, row.key_id), row.payload),
                  lib.BufferJSON.reviver,
                );
                if (category === 'app-state-sync-key' && value != null) {
                  if (typeof value !== 'object' || Array.isArray(value)) {
                    throw new Error('Invalid persisted app-state-sync-key');
                  }
                  value = lib.proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                result[row.key_id] = value as SignalDataTypeMap[T];
              }
              return result;
            });
          },
          set: async data => {
            const entries: AuthEntry[] = [];
            for (const category in data) {
              const values = data[category as keyof SignalDataTypeMap] ?? {};
              for (const id in values) {
                const value = values[id];
                entries.push({ category, key_id: id, payload: value ? encode(category, id, value) : null });
              }
            }
            await run((client, table) => writeEntries(client, table, id, entries));
          },
        },
      },
      saveCreds: () => {
        const payload = encode('credentials', 'creds', creds);
        return run((client, table) =>
          writeEntries(client, table, id, [{ category: 'credentials', key_id: 'creds', payload }]),
        );
      },
    };
  });
}

export async function clearPostgresAuthState(id: string): Promise<void> {
  await ordered(id, async () => {
    active.delete(id);
    await withLease(id, async (client, table) => {
      await client.query(`DELETE FROM ${table} WHERE session_id = $1`, [id]);
    });
  });
}
