// Opt-in real PostgreSQL integration test. Use a dedicated disposable database with verified TLS.
// This creates and drops a randomly named test schema, never an application schema.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { usePostgresAuthState, clearPostgresAuthState } from '../src/engine/adapters/baileys-postgres-auth-store.ts';

if (process.env.OPENWA_RENDER_PG_TEST !== '1') {
  console.error('Refusing to run: set OPENWA_RENDER_PG_TEST=1 only against a disposable TLS PostgreSQL database.');
  process.exitCode = 2;
} else {
  const required = ['DATABASE_HOST','DATABASE_NAME','DATABASE_USERNAME','DATABASE_PASSWORD'];
  if (required.some(key => !process.env[key]) || process.env.DATABASE_SSL !== 'true' ||
      process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false') {
    throw new Error('Explicit disposable database credentials and verified TLS are required.');
  }
  const schema = 'openwa_render_test_' + randomBytes(8).toString('hex');
  const id = 'fixture-session';
  const node = 'test-owner';
  const secret = randomBytes(32).toString('hex');
  const pool = new Pool({
    host: process.env.DATABASE_HOST, port: Number(process.env.DATABASE_PORT || 5432),
    database: process.env.DATABASE_NAME, user: process.env.DATABASE_USERNAME, password: process.env.DATABASE_PASSWORD,
    ssl: { rejectUnauthorized: true }, max: 1, connectionTimeoutMillis: 10000,
  });
  const lib = {
    initAuthCreds: () => ({ registered: false }),
    BufferJSON: { replacer: (_key, value) => value, reviver: (_key, value) => value },
    proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } },
  };
  let created = false;
  try {
    const tls = await pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    assert.equal(tls.rows[0]?.ssl, true);
    await pool.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    // The upstream migration normalizes sessions.id to varchar and uses UTC timestamp columns.
    await pool.query(`CREATE TABLE "${schema}".sessions (id varchar PRIMARY KEY, "nodeId" varchar, "leaseExpiresAt" timestamp)`);
    await pool.query(`INSERT INTO "${schema}".sessions VALUES ($1, $2, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '5 minutes')`, [id, node]);
    Object.assign(process.env, { DATABASE_TYPE: 'postgres', DATABASE_SSL: 'true',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'true', POSTGRES_SCHEMA: schema, NODE_ID: node,
      BAILEYS_AUTH_STORE: 'postgres', BAILEYS_AUTH_ENCRYPTION_KEY: secret });
    const first = await usePostgresAuthState(id, lib);
    first.state.creds.registered = true;
    await first.saveCreds();
    await first.state.keys.set({ session: { peer: { fixture: 'test-plaintext' } } });
    const stored = await pool.query(`SELECT payload FROM "${schema}".openwa_baileys_auth WHERE session_id=$1`, [id]);
    assert.equal(stored.rowCount, 2);
    assert.ok(stored.rows.every(r => !r.payload.includes('test-plaintext')));
    const second = await usePostgresAuthState(id, lib);
    assert.equal(second.state.creds.registered, true);
    assert.deepEqual((await second.state.keys.get('session', ['peer'])).peer, { fixture: 'test-plaintext' });
    // The generic key map must decode the app-state protobuf object without treating every category as that type.
    await second.state.keys.set({ 'app-state-sync-key': { state: { fixture: 'state-key' } } });
    assert.deepEqual((await second.state.keys.get('app-state-sync-key', ['state'])).state, { fixture: 'state-key' });
    await second.state.keys.set({ 'app-state-sync-key': { invalid: 'not-a-protobuf-object' } });
    await assert.rejects(second.state.keys.get('app-state-sync-key', ['invalid']), /Invalid persisted app-state-sync-key/);
    await assert.rejects(first.saveCreds(), /retired/);
    await pool.query(`UPDATE "${schema}".sessions SET "nodeId"=$1 WHERE id=$2`, ['other-owner', id]);
    await assert.rejects(second.saveCreds(), /lease/);
    await pool.query(`UPDATE "${schema}".sessions SET "nodeId"=$1, "leaseExpiresAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '1 minute' WHERE id=$2`, [node, id]);
    await assert.rejects(second.saveCreds(), /lease/);
    await pool.query(`UPDATE "${schema}".sessions SET "leaseExpiresAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '5 minutes' WHERE id=$1`, [id]);
    process.env.BAILEYS_AUTH_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    await assert.rejects(usePostgresAuthState(id, lib));
    process.env.BAILEYS_AUTH_ENCRYPTION_KEY = secret;
    const third = await usePostgresAuthState(id, lib);
    assert.equal(third.state.creds.registered, true);
    await third.state.keys.set({ session: { peer: null } });
    assert.equal((await third.state.keys.get('session', ['peer'])).peer, null);
    await clearPostgresAuthState(id);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM "${schema}".openwa_baileys_auth`)).rows[0].count, 0);
    const fresh = await usePostgresAuthState(id, lib);
    assert.equal(fresh.state.creds.registered, false);
    await fresh.saveCreds();
    await pool.query(`DELETE FROM "${schema}".sessions WHERE id=$1`, [id]);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM "${schema}".openwa_baileys_auth`)).rows[0].count, 0);
    await assert.rejects(fresh.saveCreds(), /lease/);
    console.log('TLS, encrypted persistence, lease fencing, expiry, wrong-key rejection, logout and cascade passed.');
  } finally {
    try { if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`); }
    finally { await pool.end(); }
  }
}
