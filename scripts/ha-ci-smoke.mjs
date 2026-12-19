#!/usr/bin/env node
/**
 * Two-node HA integration smoke test against real PostgreSQL (main + data) and Redis.
 *
 * Requires `npm run build` (runs the compiled `dist/main.js` processes) plus live PostgreSQL
 * and Redis instances configured via DATABASE_* and REDIS_* environment variables.
 *
 * Verifies:
 *   1. Two real OpenWA processes boot cleanly in production mode against a shared PostgreSQL
 *      schema (`DATABASE_TYPE=postgres`, `MAIN_DATABASE_TYPE=postgres`) and shared Redis
 *      (`REDIS_ENABLED=true`) using distinct `NODE_ID`/`NODE_URL` and shared secrets.
 *   2. A seeded `data/plugins/registry.json` imports cleanly into PostgreSQL `plugin_registry`
 *      on boot before built-in engine registration runs.
 *   3. API key creation on node A authenticates on node B; revoking that key on node A
 *      immediately evicts a live WebSocket subscriber on node B over Redis pub/sub and causes
 *      REST requests on node B to return 401.
 *   4. Bidirectional inter-node request forwarding routes session-scoped requests to the live
 *      owner and stamps `x-openwa-served-by` with the owner's `NODE_ID`.
 *   5. Browser-session cookies minted via `POST /api/auth/session` on node A authenticate
 *      cross-node forwarded session requests through node B and return 401 on both nodes after
 *      `DELETE /api/auth/session`.
 *   6. Credential-aware session placement refuses starting a linked session on a peer node
 *      whose local auth volume lacks credentials (`409 SESSION_CREDENTIALS_ON_OTHER_NODE`) when
 *      the paired node is down, and allows explicit `relink=true` past the placement guard.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client } = require('pg');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_ENTRY = path.join(REPO_ROOT, 'dist', 'main.js');

const PG_HOST = process.env.DATABASE_HOST || 'localhost';
const PG_PORT = Number(process.env.DATABASE_PORT || 5432);
const PG_ADMIN_USER = process.env.DATABASE_USERNAME || 'openwa';
const PG_ADMIN_PASSWORD = process.env.DATABASE_PASSWORD || 'openwa';
const PG_DATABASE = process.env.DATABASE_NAME || 'openwa';

const REDIS_HOST = process.env.REDIS_HOST || 'localhost';
const REDIS_PORT = Number(process.env.REDIS_PORT || 6379);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const detail = lastErr ? ` (last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)})` : '';
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${detail}`);
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function spawnNode(name, env) {
  const logs = [];
  const jsonLogs = [];
  const child = spawn(process.execPath, [MAIN_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: env.DATA_DIR,
      TZ: 'UTC',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const append = chunk => {
    const lines = chunk.toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      logs.push(line);
      if (logs.length > 200) logs.shift();
      if (line.startsWith('{')) {
        try {
          jsonLogs.push(JSON.parse(line));
        } catch {
          /* non-JSON line */
        }
      }
    }
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  return { name, child, logs, jsonLogs };
}

function assertNoErrorLogs(procsToCheck, stageLabel) {
  const errorEntries = [];
  for (const proc of procsToCheck) {
    for (const entry of proc.jsonLogs) {
      if (entry?.level === 'error') {
        errorEntries.push({ node: proc.name, ...entry });
      }
    }
  }
  assert.equal(
    errorEntries.length,
    0,
    `Expected zero level==="error" JSON log entries during ${stageLabel}, got: ${JSON.stringify(errorEntries)}`,
  );
}

async function stopNode(proc) {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  proc.child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise(resolve => proc.child.once('exit', () => resolve(true))),
    sleep(15_000).then(() => false),
  ]);
  if (!exited && proc.child.exitCode === null) {
    proc.child.kill('SIGKILL');
    await new Promise(resolve => proc.child.once('exit', resolve));
  }
}

async function openEventsWebSocket(port, apiKey) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
  const frames = [];
  let closed = false;
  let connectAck = false;
  let wsError = null;

  ws.addEventListener('message', event => {
    const frame = typeof event.data === 'string' ? event.data : String(event.data);
    frames.push(frame);
    if (frame === '2') ws.send('3');
    if (frame.startsWith('0')) {
      ws.send(`40/events,${JSON.stringify({ apiKey })}`);
    }
    if (frame.startsWith('40/events,')) {
      connectAck = true;
    }
  });
  ws.addEventListener('close', () => {
    closed = true;
  });
  ws.addEventListener('error', event => {
    wsError = event?.message || 'WebSocket error';
  });

  await waitUntil(
    `Socket.IO /events connect on port ${port}`,
    () => {
      if (wsError) throw new Error(wsError);
      if (frames.some(f => f.startsWith('44/events'))) {
        throw new Error(`Namespace connect rejected: ${frames.join(' | ')}`);
      }
      return connectAck;
    },
    10_000,
    50,
  );

  return {
    ws,
    frames,
    isClosed: () => closed || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING,
    hasEvictionFrame: () => frames.some(f => f.startsWith('41/events') || f.includes('revoked')),
  };
}

async function main() {
  assert.ok(fs.existsSync(MAIN_ENTRY), `Compiled entrypoint missing at ${MAIN_ENTRY}; run npm run build first`);

  const suffix = randomBytes(6).toString('hex');
  const schema = `ha_smoke_${suffix}`;
  const role = `ha_smoke_role_${suffix}`;
  const rolePassword = `ow_ha_${randomBytes(18).toString('hex')}`;
  const masterKey = `owa_smoke_${randomBytes(24).toString('hex')}`;
  const proxySecret = randomBytes(32).toString('hex');
  const keyPepper = randomBytes(32).toString('hex');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-ha-smoke-'));
  const dataDirA = path.join(tmpRoot, 'node-a');
  const dataDirB = path.join(tmpRoot, 'node-b');
  fs.mkdirSync(path.join(dataDirA, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(dataDirB, 'plugins'), { recursive: true });

  // Seed the same legacy plugins/registry.json on both nodes so whichever replica hydrates an
  // empty plugin_registry first imports it deterministically before built-in engines register.
  const seededPluginId = `ha-smoke-seeded-${suffix}`;
  const seededRegistryPayload = JSON.stringify(
    [
      {
        id: seededPluginId,
        type: 'extension',
        name: 'HA Smoke Seeded Plugin',
        version: '1.0.0',
        status: 'installed',
        config: { baseUrl: 'https://seed.example' },
        builtIn: false,
        enabledByOperator: false,
        installedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    null,
    2,
  );
  fs.writeFileSync(path.join(dataDirA, 'plugins', 'registry.json'), seededRegistryPayload);
  fs.writeFileSync(path.join(dataDirB, 'plugins', 'registry.json'), seededRegistryPayload);

  const admin = new Client({
    host: PG_HOST,
    port: PG_PORT,
    user: PG_ADMIN_USER,
    password: PG_ADMIN_PASSWORD,
    database: PG_DATABASE,
    options: '-c TimeZone=UTC',
  });

  const procs = [];
  let wsClient = null;

  try {
    await admin.connect();
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${rolePassword}'`);
    await admin.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`);
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`);
    await admin.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp" SCHEMA public`);

    const portA = await getFreePort();
    const portB = await getFreePort();
    const urlA = `http://127.0.0.1:${portA}`;
    const urlB = `http://127.0.0.1:${portB}`;

    const sharedEnv = {
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
      ENGINE_TYPE: 'baileys',
      BAILEYS_WA_VERSION: '2.3000.1045340097',
      SERVE_DASHBOARD: 'false',
      QUEUE_ENABLED: 'false',
      SEARCH_ENABLED: 'false',
      AUTO_START_SESSIONS: 'false',
      DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_TYPE: 'postgres',
      DATABASE_HOST: PG_HOST,
      DATABASE_PORT: String(PG_PORT),
      DATABASE_NAME: PG_DATABASE,
      DATABASE_USERNAME: role,
      DATABASE_PASSWORD: rolePassword,
      POSTGRES_SCHEMA: schema,
      MAIN_DATABASE_SCHEMA: schema,
      REDIS_ENABLED: 'true',
      REDIS_HOST: REDIS_HOST,
      REDIS_PORT: String(REDIS_PORT),
      API_MASTER_KEY: masterKey,
      API_KEY_PEPPER: keyPepper,
      SESSION_PROXY_SECRET: proxySecret,
    };

    const nodeAEnv = {
      ...sharedEnv,
      PORT: String(portA),
      NODE_ID: 'ha-smoke-node-a',
      NODE_URL: urlA,
      DATA_DIR: dataDirA,
      PLUGIN_STATE_DIR: dataDirA,
      PLUGINS_DIR: path.join(dataDirA, 'plugins'),
      SESSION_DATA_PATH: path.join(dataDirA, 'sessions'),
      BAILEYS_AUTH_DIR: path.join(dataDirA, 'baileys'),
      BOOTSTRAP_KEY_FILE: path.join(dataDirA, '.api-key'),
    };
    const nodeA = spawnNode('node-a', nodeAEnv);
    procs.push(nodeA);

    const nodeB = spawnNode('node-b', {
      ...sharedEnv,
      PORT: String(portB),
      NODE_ID: 'ha-smoke-node-b',
      NODE_URL: urlB,
      DATA_DIR: dataDirB,
      PLUGIN_STATE_DIR: dataDirB,
      PLUGINS_DIR: path.join(dataDirB, 'plugins'),
      SESSION_DATA_PATH: path.join(dataDirB, 'sessions'),
      BAILEYS_AUTH_DIR: path.join(dataDirB, 'baileys'),
      BOOTSTRAP_KEY_FILE: path.join(dataDirB, '.api-key'),
    });
    procs.push(nodeB);

    console.log(`==> Waiting for 2 HA nodes (${urlA}, ${urlB}) on PG schema ${schema} + Redis...`);
    for (const [proc, baseUrl] of [
      [nodeA, urlA],
      [nodeB, urlB],
    ]) {
      await waitUntil(
        `${proc.name} /api/health/ready`,
        async () => {
          if (proc.child.exitCode !== null) {
            throw new Error(`${proc.name} exited early with code ${proc.child.exitCode}`);
          }
          const res = await fetch(`${baseUrl}/api/health/ready`);
          return res.status === 200;
        },
        45_000,
        250,
      );
    }
    console.log('PASS: Both nodes reached /api/health/ready concurrently on PostgreSQL (data + main) and Redis');

    // 1. Verify auth works on both nodes using the bootstrapped master key.
    for (const [label, baseUrl] of [
      ['node-a', urlA],
      ['node-b', urlB],
    ]) {
      const res = await fetch(`${baseUrl}/api/auth/api-keys`, {
        headers: { 'x-api-key': masterKey },
      });
      assert.equal(res.status, 200, `${label} GET /api/auth/api-keys expected 200, got ${res.status}`);
      const keys = await res.json();
      assert.ok(Array.isArray(keys) && keys.length >= 1, `${label} should list bootstrapped admin key`);
    }
    console.log('PASS: Master API key authenticates on both replicas');

    // 2. Verify plugin_registry imported the seeded legacy registry.json entry on boot.
    const regRows = await admin.query(`SELECT "pluginId", "entryJson" FROM "${schema}"."plugin_registry"`);
    assert.ok(regRows.rows.length > 0, 'plugin_registry table should be populated after boot');
    const seededRow = regRows.rows.find(r => r.pluginId === seededPluginId);
    assert.ok(
      seededRow,
      `seeded legacy registry.json entry ${seededPluginId} must be imported into plugin_registry on boot`,
    );
    const parsedSeeded = JSON.parse(seededRow.entryJson);
    assert.equal(
      parsedSeeded?.config?.baseUrl,
      'https://seed.example',
      'imported registry.json entry must preserve its config',
    );
    console.log(
      `PASS: plugin_registry holds ${regRows.rows.length} row(s) after boot and imported ${seededPluginId}`,
    );

    // 3. Cross-replica key revocation: REST 401 + WebSocket eviction across Redis pub/sub.
    const createKeyRes = await fetch(`${urlA}/api/auth/api-keys`, {
      method: 'POST',
      headers: {
        'x-api-key': masterKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'ha-smoke-ephemeral', role: 'operator' }),
    });
    assert.equal(createKeyRes.status, 201, `Create ephemeral key expected 201, got ${createKeyRes.status}`);
    const createdKey = await createKeyRes.json();
    assert.ok(createdKey.id && createdKey.apiKey, 'Created API key response must contain id and apiKey');

    const beforeRevokeRes = await fetch(`${urlB}/api/sessions`, {
      headers: { 'x-api-key': createdKey.apiKey },
    });
    assert.equal(beforeRevokeRes.status, 200, `node-b REST before revoke expected 200, got ${beforeRevokeRes.status}`);

    wsClient = await openEventsWebSocket(portB, createdKey.apiKey);
    console.log('PASS: Ephemeral key created on node-a authenticated on node-b (REST + WebSocket)');

    const revokeRes = await fetch(`${urlA}/api/auth/api-keys/${createdKey.id}/revoke`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(revokeRes.status, 200, `Revoke key on node-a expected 200, got ${revokeRes.status}`);

    await waitUntil(
      'WebSocket eviction on node-b after revoke on node-a',
      () => wsClient.isClosed() || wsClient.hasEvictionFrame(),
      10_000,
      50,
    );
    const afterRevokeRes = await fetch(`${urlB}/api/sessions`, {
      headers: { 'x-api-key': createdKey.apiKey },
    });
    assert.equal(afterRevokeRes.status, 401, `node-b REST after revoke expected 401, got ${afterRevokeRes.status}`);
    console.log('PASS: Revoking key on node-a evicted WebSocket and returned 401 on node-b');

    // 4. Bidirectional inter-node request forwarding (`x-openwa-served-by`).
    const sessionName = `ha-smoke-${randomUUID().slice(0, 8)}`;
    const createSessRes = await fetch(`${urlA}/api/sessions`, {
      method: 'POST',
      headers: {
        'x-api-key': masterKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: sessionName }),
    });
    assert.equal(createSessRes.status, 201, `Create session expected 201, got ${createSessRes.status}`);
    const session = await createSessRes.json();
    assert.ok(session.id, 'Created session must carry an id');

    // Assign live ownership lease to node-b and request via node-a -> forwarded to node-b.
    await admin.query(
      `UPDATE "${schema}"."sessions"
       SET "nodeId" = $1, "nodeUrl" = $2, "claimedAt" = NOW(), "leaseExpiresAt" = NOW() + interval '5 minutes'
       WHERE id = $3`,
      ['ha-smoke-node-b', urlB, session.id],
    );
    const fwdAtoB = await fetch(`${urlA}/api/sessions/${session.id}`, {
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(fwdAtoB.status, 200, `Forward node-a -> node-b expected 200, got ${fwdAtoB.status}`);
    assert.equal(
      fwdAtoB.headers.get('x-openwa-served-by'),
      'ha-smoke-node-b',
      'node-a must forward to node-b and relay x-openwa-served-by',
    );
    const bodyAtoB = await fwdAtoB.json();
    assert.equal(bodyAtoB.id, session.id);

    // Reverse: assign live ownership lease to node-a and request via node-b -> forwarded to node-a.
    await admin.query(
      `UPDATE "${schema}"."sessions"
       SET "nodeId" = $1, "nodeUrl" = $2, "claimedAt" = NOW(), "leaseExpiresAt" = NOW() + interval '5 minutes'
       WHERE id = $3`,
      ['ha-smoke-node-a', urlA, session.id],
    );
    const fwdBtoA = await fetch(`${urlB}/api/sessions/${session.id}`, {
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(fwdBtoA.status, 200, `Forward node-b -> node-a expected 200, got ${fwdBtoA.status}`);
    assert.equal(
      fwdBtoA.headers.get('x-openwa-served-by'),
      'ha-smoke-node-a',
      'node-b must forward to node-a and relay x-openwa-served-by',
    );
    const bodyBtoA = await fwdBtoA.json();
    assert.equal(bodyBtoA.id, session.id);
    console.log('PASS: Bidirectional inter-node request forwarding verified (x-openwa-served-by)');

    // 5. Browser-session cookie forwarding across replicas and cross-node logout revocation.
    const loginRes = await fetch(`${urlA}/api/auth/session`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(loginRes.status, 200, `POST /api/auth/session on node-a expected 200, got ${loginRes.status}`);
    const setCookieHeader = loginRes.headers.get('set-cookie') ?? '';
    const cookieMatch = /\bopenwa_session=([^;]+)/.exec(setCookieHeader);
    assert.ok(cookieMatch, `POST /api/auth/session must issue openwa_session cookie, got: ${setCookieHeader}`);
    const browserCookie = `openwa_session=${cookieMatch[1]}`;

    // Session lease is currently owned by node-a; send cookie-only request to node-b -> forwarded to node-a.
    const cookieFwdRes = await fetch(`${urlB}/api/sessions/${session.id}`, {
      headers: { cookie: browserCookie },
    });
    assert.equal(
      cookieFwdRes.status,
      200,
      `Cookie-authenticated forward node-b -> node-a expected 200, got ${cookieFwdRes.status}`,
    );
    assert.equal(
      cookieFwdRes.headers.get('x-openwa-served-by'),
      'ha-smoke-node-a',
      'Cookie-authenticated session request on node-b must forward to owner node-a',
    );
    const cookieFwdBody = await cookieFwdRes.json();
    assert.equal(cookieFwdBody.id, session.id);

    const logoutRes = await fetch(`${urlA}/api/auth/session`, {
      method: 'DELETE',
      headers: {
        cookie: browserCookie,
        'x-requested-with': 'OpenWA-Dashboard',
        origin: urlA,
        'sec-fetch-site': 'same-origin',
      },
    });
    assert.equal(logoutRes.status, 200, `DELETE /api/auth/session on node-a expected 200, got ${logoutRes.status}`);

    for (const [label, baseUrl] of [
      ['node-a', urlA],
      ['node-b', urlB],
    ]) {
      const afterLogoutAuth = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: browserCookie },
      });
      assert.equal(
        afterLogoutAuth.status,
        401,
        `${label} GET /api/auth/session after logout expected 401, got ${afterLogoutAuth.status}`,
      );
      const afterLogoutSession = await fetch(`${baseUrl}/api/sessions/${session.id}`, {
        headers: { cookie: browserCookie },
      });
      assert.equal(
        afterLogoutSession.status,
        401,
        `${label} GET /api/sessions/:id with revoked cookie expected 401, got ${afterLogoutSession.status}`,
      );
    }
    console.log('PASS: Browser-session cookie forwarding and cross-replica logout revocation verified');

    // 6. Live paired-node membership proof, forwarded 200/304/204, and secret-mismatch 503 check.
    const probeChallenge = randomBytes(32).toString('hex');
    const liveProbeRes = await fetch(`${urlA}/api/health/live`, {
      headers: { 'x-openwa-node-challenge': probeChallenge },
    });
    assert.equal(liveProbeRes.status, 200, `node-a /api/health/live expected 200, got ${liveProbeRes.status}`);
    assert.ok(
      liveProbeRes.headers.get('x-openwa-node-proof'),
      'node-a /api/health/live must emit x-openwa-node-proof when challenge and secret are provided',
    );

    // Conditional GET (304) via node:http so fetch() does not inject Cache-Control: no-cache.
    const firstGet = await httpGet(`${urlB}/api/sessions/${session.id}`, { 'x-api-key': masterKey });
    assert.equal(firstGet.status, 200, `node:http GET expected 200, got ${firstGet.status}`);
    assert.equal(firstGet.headers['x-openwa-served-by'], 'ha-smoke-node-a');
    const etag = firstGet.headers.etag;
    assert.ok(typeof etag === 'string' && etag.length > 0, 'GET /api/sessions/:id must return an ETag header');

    const condGet = await httpGet(`${urlB}/api/sessions/${session.id}`, {
      'x-api-key': masterKey,
      'if-none-match': etag,
    });
    assert.equal(condGet.status, 304, `Conditional GET with If-None-Match expected 304, got ${condGet.status}`);
    assert.equal(
      condGet.headers['x-openwa-served-by'],
      'ha-smoke-node-a',
      'Conditional GET 304 must carry x-openwa-served-by of owner node-a',
    );

    const livePairedPort = await getFreePort();
    const createPairedSession = async (tag, phone) => {
      const res = await fetch(`${urlA}/api/sessions`, {
        method: 'POST',
        headers: {
          'x-api-key': masterKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: `ha-smoke-${tag}-${randomUUID().slice(0, 8)}`,
          proxyUrl: `http://127.0.0.1:${livePairedPort}`,
        }),
      });
      assert.equal(res.status, 201, `Create paired session ${tag} expected 201, got ${res.status}`);
      const created = await res.json();
      const credsDir = path.join(dataDirA, 'baileys', created.id);
      fs.mkdirSync(credsDir, { recursive: true });
      fs.writeFileSync(
        path.join(credsDir, 'creds.json'),
        JSON.stringify({ me: { id: `${phone}:1@s.whatsapp.net` }, account: {} }),
      );
      await admin.query(
        `UPDATE "${schema}"."sessions"
         SET status = 'disconnected',
             phone = $1,
             "nodeId" = NULL,
             "nodeUrl" = NULL,
             "claimedAt" = NULL,
             "leaseExpiresAt" = NULL,
             "pairedNodeId" = $2,
             "pairedNodeUrl" = $3
         WHERE id = $4`,
        [phone, 'ha-smoke-node-a', urlA, created.id],
      );
      return created;
    };

    const pairedStartSession = await createPairedSession('paired-start', '6281234567891');
    const pairedStartRes = await fetch(`${urlB}/api/sessions/${pairedStartSession.id}/start`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(
      pairedStartRes.status,
      200,
      `Live paired POST /start on node-b expected 200, got ${pairedStartRes.status}`,
    );
    assert.equal(
      pairedStartRes.headers.get('x-openwa-served-by'),
      'ha-smoke-node-a',
      'Live paired POST /start must be served by node-a',
    );
    const pairedStopRes = await fetch(`${urlB}/api/sessions/${pairedStartSession.id}/stop`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(pairedStopRes.status, 200, `POST /stop expected 200, got ${pairedStopRes.status}`);

    const pairedDeleteSession = await createPairedSession('paired-delete', '6281234567892');
    const pairedDeleteRes = await fetch(`${urlB}/api/sessions/${pairedDeleteSession.id}`, {
      method: 'DELETE',
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(
      pairedDeleteRes.status,
      204,
      `Live paired DELETE on node-b expected 204, got ${pairedDeleteRes.status}`,
    );
    assert.equal(
      pairedDeleteRes.headers.get('x-openwa-served-by'),
      'ha-smoke-node-a',
      'Live paired DELETE 204 must carry x-openwa-served-by of node-a',
    );

    // Assert zero error-level JSON log lines across both nodes across the entire positive flow.
    assertNoErrorLogs([nodeA, nodeB], 'positive 2-node HA flow');
    console.log('PASS: Live paired-node 200/304/204 forwarding and zero error logs verified');

    // Negative check: live paired node-a with a mismatched SESSION_PROXY_SECRET must refuse with 503
    // and leave node-a credentials and DB state untouched.
    const mismatchSession = await createPairedSession('paired-mismatch', '6281234567893');
    const mismatchCredsPath = path.join(dataDirA, 'baileys', mismatchSession.id, 'creds.json');
    await stopNode(nodeA);

    const nodeAMismatch = spawnNode('node-a-mismatch', {
      ...nodeAEnv,
      SESSION_PROXY_SECRET: randomBytes(32).toString('hex'),
    });
    procs.push(nodeAMismatch);
    await waitUntil(
      'node-a-mismatch /api/health/ready',
      async () => {
        if (nodeAMismatch.child.exitCode !== null) {
          throw new Error(`node-a-mismatch exited early with code ${nodeAMismatch.child.exitCode}`);
        }
        const res = await fetch(`${urlA}/api/health/ready`);
        return res.status === 200;
      },
      45_000,
      250,
    );

    for (const [label, method, suffixPath] of [
      ['POST /start', 'POST', '/start'],
      ['DELETE', 'DELETE', ''],
    ]) {
      const mismatchRes = await fetch(`${urlB}/api/sessions/${mismatchSession.id}${suffixPath}`, {
        method,
        headers: { 'x-api-key': masterKey },
      });
      assert.equal(
        mismatchRes.status,
        503,
        `Secret-mismatch ${label} expected 503, got ${mismatchRes.status}`,
      );
      const mismatchBody = await mismatchRes.json();
      assert.ok(
        typeof mismatchBody?.message === 'string' && mismatchBody.message.includes('could not verify node'),
        `Secret-mismatch ${label} 503 must mention "could not verify node", got ${JSON.stringify(mismatchBody)}`,
      );
    }
    assert.ok(
      nodeB.jsonLogs.some(
        entry => entry?.action === 'paired_node_proof_failed' && entry?.sessionId === mismatchSession.id,
      ),
      'node-b must log paired_node_proof_failed when live paired node proof fails',
    );
    const mismatchRow = await admin.query(
      `SELECT status, "nodeId", "pairedNodeId" FROM "${schema}"."sessions" WHERE id = $1`,
      [mismatchSession.id],
    );
    assert.equal(mismatchRow.rows[0]?.status, 'disconnected');
    assert.equal(mismatchRow.rows[0]?.nodeId, null);
    assert.equal(mismatchRow.rows[0]?.pairedNodeId, 'ha-smoke-node-a');
    assert.ok(fs.existsSync(mismatchCredsPath), 'node-a credentials must remain untouched after 503 refusal');
    assertNoErrorLogs([nodeA, nodeAMismatch, nodeB], 'negative paired-node secret-mismatch check');
    console.log('PASS: Secret-mismatch paired-node refusal (503 + paired_node_proof_failed) verified');

    // 7. Credential-aware placement: refuse blind QR takeover on peer when paired node is down,
    // and allow explicit relink=true past the placement guard.
    const deadProxyPort = await getFreePort();
    const placementName = `ha-smoke-placed-${randomUUID().slice(0, 8)}`;
    const createPlacedRes = await fetch(`${urlB}/api/sessions`, {
      method: 'POST',
      headers: {
        'x-api-key': masterKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: placementName,
        proxyUrl: `http://127.0.0.1:${deadProxyPort}`,
      }),
    });
    assert.equal(createPlacedRes.status, 201, `Create placement session expected 201, got ${createPlacedRes.status}`);
    const placedSession = await createPlacedRes.json();

    // Stop node-a so pairedNodeUrl (urlA) is unreachable and node-b must handle start locally.
    await stopNode(nodeAMismatch);

    await admin.query(
      `UPDATE "${schema}"."sessions"
       SET status = 'disconnected',
           phone = '6281234567890',
           "nodeId" = NULL,
           "nodeUrl" = NULL,
           "claimedAt" = NULL,
           "leaseExpiresAt" = NULL,
           "pairedNodeId" = $1,
           "pairedNodeUrl" = $2
       WHERE id = $3`,
      ['ha-smoke-node-a', urlA, placedSession.id],
    );

    const refusedStartRes = await fetch(`${urlB}/api/sessions/${placedSession.id}/start`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    });
    assert.equal(
      refusedStartRes.status,
      409,
      `POST /start on node-b without relink=true expected 409, got ${refusedStartRes.status}`,
    );
    const refusedBody = await refusedStartRes.json();
    assert.equal(
      refusedBody.code,
      'SESSION_CREDENTIALS_ON_OTHER_NODE',
      `Expected SESSION_CREDENTIALS_ON_OTHER_NODE code, got ${JSON.stringify(refusedBody)}`,
    );

    const relinkStartRes = await fetch(`${urlB}/api/sessions/${placedSession.id}/start?relink=true`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    });
    const relinkBody = await relinkStartRes.json().catch(() => ({}));
    assert.notEqual(
      relinkBody?.code,
      'SESSION_CREDENTIALS_ON_OTHER_NODE',
      `POST /start?relink=true must not be refused by the placement guard, got ${JSON.stringify(relinkBody)}`,
    );
    assert.equal(
      relinkStartRes.status,
      200,
      `POST /start?relink=true on node-b expected 200, got ${relinkStartRes.status}: ${JSON.stringify(relinkBody)}`,
    );
    const afterRelink = await admin.query(
      `SELECT "pairedNodeId", "pairedNodeUrl" FROM "${schema}"."sessions" WHERE id = $1`,
      [placedSession.id],
    );
    assert.equal(afterRelink.rows[0]?.pairedNodeId, null, 'relink=true must clear stale pairedNodeId');
    assert.equal(afterRelink.rows[0]?.pairedNodeUrl, null, 'relink=true must clear stale pairedNodeUrl');

    // Cleanly stop the relinked session before shutting down node-b.
    await fetch(`${urlB}/api/sessions/${placedSession.id}/stop`, {
      method: 'POST',
      headers: { 'x-api-key': masterKey },
    }).catch(() => undefined);
    console.log('PASS: Credential-aware placement refused blind takeover (409) and allowed explicit relink=true');

    console.log('\n2-node PostgreSQL + Redis HA smoke passed.');
  } catch (err) {
    console.error('\nFAIL: 2-node HA smoke failed:', err);
    for (const proc of procs) {
      console.error(`\n--- ${proc.name} logs (last ${proc.logs.length} lines) ---`);
      console.error(proc.logs.join('\n'));
    }
    process.exitCode = 1;
  } finally {
    try {
      wsClient?.ws?.close();
    } catch {
      /* best effort */
    }
    await Promise.allSettled(procs.map(stopNode));
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } catch (cleanupErr) {
      console.error('Cleanup warning:', cleanupErr);
    }
    await admin.end().catch(() => undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
