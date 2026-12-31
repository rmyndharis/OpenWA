// Run after npm run build. Install @electric-sql/pglite separately for this integration test.
const { PGlite } = require('@electric-sql/pglite');
const assert = require('node:assert/strict');
const ops = require('../dist/modules/infra/operations.controller');
const { OutboxService, preview } = require('../dist/modules/infra/outbox.service');
const { OutboxController } = require('../dist/modules/infra/outbox.controller');
const { AddWorkflowOutbox1787000000000 } = require('../dist/database/migrations/1787000000000-AddWorkflowOutbox');
async function main() {
  const pg = new PGlite();
  const wrap = client => ({
    query: async (sql, args) => {
      const result = await client.query(sql, args);
      return /^UPDATE/.test(sql) ? [result.rows, result.affectedRows] : result.rows;
    },
  });
  const db = { options: { type: 'postgres' }, ...wrap(pg), transaction: f => pg.transaction(tx => f(wrap(tx))) };
  const runner = { connection: db, ...wrap(pg) };
  const migration = new AddWorkflowOutbox1787000000000();
  await migration.up(runner);
  await migration.down(runner);
  await migration.up(runner);
  await db.query('CREATE TABLE messages ("sessionId" text, "waMessageId" text, status text)');
  assert.equal(Reflect.getMetadata('requireUnscopedKey', OutboxController), true);
  assert.equal(Reflect.getMetadata('requiredRole', OutboxController), 'admin');
  const peer = { id: 'office', origin: 'https://sample.onrender.com', secretRef: 'OPENWA_PEER_OFFICE_TOKEN' };
  assert.deepEqual(ops.peers(JSON.stringify([peer])), [peer]);
  for (const origin of [
    'http://sample.onrender.com',
    'https://127.0.0.1',
    'https://sample.onrender.com/a',
    'https://sample.onrender.com@other.com',
  ])
    assert.throws(() => ops.peers(JSON.stringify([{ ...peer, origin }])));
  const engines = { isLocalEngineReady: id => id === 'active' };
  const gateway = new ops.OperationsController(db, engines);
  const saved = [
    { id: 'active', status: 'ready' },
    { id: 'stale', status: 'ready' },
  ];
  const sample = new ops.OperationsController({ ...db, getRepository: () => ({ find: async () => saved }) }, engines);
  const counts = await sample.sample();
  assert.equal(counts.ready, 2);
  assert.equal(counts.engineReady, 1);
  saved[0].desiredState = 'stopped';
  assert.equal((await sample.sample()).engineReady, 0);
  const guard = require('../dist/common/security/ssrf-guard');
  const session = '00000000-0000-4000-8000-000000000001';
  process.env.OPENWA_PEERS_JSON = JSON.stringify([peer]);
  process.env.OPENWA_PEER_OFFICE_TOKEN = 't'.repeat(40);
  process.env.OPENWA_PEER_OFFICE_SESSION = session;
  process.env.OPENWA_PEER_OFFICE_OPERATOR = 'fake-scoped-key';
  let commands = 0;
  let identity = 'office';
  guard.withSafeFetch = async (url, init, use) => {
    if (url === peer.origin + '/api/operations/summary') {
      assert.equal(init.headers.authorization, 'Bearer ' + 't'.repeat(40));
      return use(Response.json({ version: 1, id: identity, at: Date.now(), ready: 1, rss: 100 }));
    }
    commands++;
    assert.equal(init.headers['X-API-Key'], 'fake-scoped-key');
    assert.ok(url.startsWith(peer.origin + '/api/sessions/' + session + '/'));
    return use(Response.json(url.endsWith('/qr') ? { qrCode: 'data:image/png;base64,YQ==' } : { id: session }));
  };
  assert.equal((await gateway.fleet())[0].controllable, true);
  await gateway.command('office', 'start');
  await gateway.command('office', 'stop');
  assert.ok((await gateway.command('office', 'qr')).qrCode);
  await assert.rejects(gateway.command('office', 'delete'));
  identity = 'someone-else';
  await assert.rejects(gateway.command('office', 'stop'));
  assert.equal(commands, 3);
  assert.equal((await gateway.fleet())[0].at, null);
  delete process.env.OPENWA_SUMMARY_TOKEN;
  assert.throws(() => gateway.summary());
  process.env.OPENWA_SUMMARY_TOKEN = 't'.repeat(40);
  assert.throws(() => gateway.summary('Bearer invalid'));
  assert.equal((await gateway.summary('Bearer ' + 't'.repeat(40))).ready, null);
  assert.deepEqual(
    [300, 350, 410, 460].map(v => ops.pressure(v, 512)),
    ['normal', 'warning', 'critical', 'near limit'],
  );
  ops.memoryReading = async () => ({ pressure: 'normal' });
  const route = {
    workspace: 'office',
    name: 'test',
    session: 'test-session',
    chatId: '123456789@c.us',
    template: 'Office {text}',
    version: 1,
  };
  process.env.OPENWA_ROUTES_JSON = JSON.stringify([route]);
  const input = { route: 'test', reference: 'run1', text: 'hello $&', due: new Date(Date.now() - 1000).toISOString() };
  const draft = () => ({ ...input, confirm: preview(input).confirm });
  assert.equal(preview(input).body, 'Office hello $&');
  assert.throws(() => preview({ ...input, route: 'other' }));
  let active = true,
    sends = 0,
    fail = false;
  const sessions = { getEngine: () => (active ? { getStatus: () => 'ready' } : undefined) };
  const sender = {
    sendText: async () => {
      sends++;
      if (fail) throw Error('unknown');
      return { messageId: 'msg1' };
    },
  };
  const service = new OutboxService(db, sessions, sender);
  process.env.DURABLE_OUTBOX_ENABLED = 'true';
  process.env.OPENWA_LIVE_SEND = 'false';
  const submit = () => service.submit(draft(), 'test-admin');
  const job = await submit();
  assert.match(job.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(await submit(), job);
  await assert.rejects(service.submit({ ...draft(), text: 'tampered' }, 'admin'));
  await service.dispatch();
  assert.equal(sends, 0);
  process.env.OPENWA_LIVE_SEND = 'true';
  await Promise.all([service.dispatch(), new OutboxService(db, sessions, sender).dispatch()]);
  assert.equal(sends, 1);
  const status = async id => (await service.list()).jobs.find(j => j.id === id);
  assert.equal((await status(job.id)).state, 'accepted');
  await db.query("INSERT INTO messages VALUES ('test-session','msg1','delivered')");
  assert.equal((await status(job.id)).receipt, 'delivered');
  await assert.rejects(service.change(job.id, true, 'admin'));
  input.reference = 'run2';
  active = false;
  const hold = await submit();
  for (let i = 0; i < 4; i++) {
    await db.query('UPDATE openwa_outbox SET due=now() WHERE id=$1', [hold.id]);
    await service.dispatch();
  }
  assert.equal((await status(hold.id)).state, 'held');
  await service.change(hold.id, true, 'admin');
  await service.change(hold.id, false, 'admin');
  assert.equal((await status(hold.id)).state, 'cancelled');
  input.reference = 'run3';
  active = true;
  fail = true;
  const uncertain = await submit();
  await service.dispatch();
  await service.dispatch();
  assert.equal((await status(uncertain.id)).state, 'review');
  assert.equal(sends, 2);
  await assert.rejects(service.change(uncertain.id, true, 'admin'));
  input.reference = 'run4';
  const removed = await submit();
  process.env.OPENWA_ROUTES_JSON = '[]';
  await service.dispatch();
  assert.equal((await status(removed.id)).state, 'cancelled');
  assert.equal(sends, 2);
  await assert.rejects(migration.down(runner));
  await pg.close();
  console.log('Operations and PostgreSQL outbox integration passed');
}
main().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
