import type { MigrationInterface, QueryRunner } from 'typeorm';
export class AddWorkflowOutbox1787000000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    if (q.connection.options.type !== 'postgres') return;
    await q.query(`CREATE TABLE openwa_outbox (
 id uuid PRIMARY KEY, route varchar(60) NOT NULL, fingerprint text NOT NULL, business_key text UNIQUE NOT NULL,
 session_id text NOT NULL, scheduled timestamptz NOT NULL, actor text NOT NULL, body text NOT NULL, due timestamptz NOT NULL, expires timestamptz NOT NULL,
 created timestamptz NOT NULL DEFAULT now(), changed timestamptz NOT NULL DEFAULT now(),
 state text NOT NULL DEFAULT 'scheduled', attempts integer NOT NULL DEFAULT 0, reason text, provider text,
 history jsonb NOT NULL DEFAULT '[]'::jsonb)`);
    await q.query('CREATE INDEX openwa_due ON openwa_outbox(state,due)');
    await q.query('CREATE INDEX openwa_recent ON openwa_outbox(created DESC)');
    await q.query('ALTER TABLE openwa_outbox ENABLE ROW LEVEL SECURITY');
    await q.query('REVOKE ALL ON openwa_outbox FROM PUBLIC');
  }
  async down(q: QueryRunner) {
    if (q.connection.options.type !== 'postgres') return;
    const rows = (await q.query('SELECT 1 FROM openwa_outbox LIMIT 1')) as unknown[];
    if (rows.length) throw Error('Archive the outbox before rollback');
    await q.query('DROP TABLE openwa_outbox');
  }
}
