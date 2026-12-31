import {
  BadRequestException,
  ConflictException,
  Injectable,
  OnModuleDestroy,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { SessionService } from '../session/session.service';
import { MessageService } from '../message/message.service';
import { EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';
import { memoryReading } from './operations.controller';

type Route = { name: string; workspace: string; chatId: string; session: string; template: string; version: number };
export type Input = { route: string; reference: string; text: string; due: string; confirm?: string };
type Job = {
  id: string;
  route: string;
  body: string;
  fingerprint: string;
  attempts: number;
  state: string;
  expires: Date;
};
function digest(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
export function routes(): Route[] {
  const entries = JSON.parse(process.env.OPENWA_ROUTES_JSON ?? '[]') as Route[];
  if (!Array.isArray(entries) || entries.length > 15) throw new BadRequestException('Check recipient settings');
  const names = new Set();
  return entries.map(r => {
    if (
      !r ||
      !['office', 'trust-sai-dharma', 'trust-mahaperiyava', 'personal'].includes(r.workspace) ||
      typeof r.name !== 'string' ||
      !/^[\w-]{1,60}$/.test(r.name) ||
      names.has(r.name) ||
      typeof r.chatId !== 'string' ||
      !/^\d{5,20}(?:-\d+)?@(?:c|g)\.us$/.test(r.chatId) ||
      typeof r.session !== 'string' ||
      !/^[\w-]{1,100}$/.test(r.session) ||
      typeof r.template !== 'string' ||
      r.template.length > 500 ||
      r.template.split('{text}').length !== 2 ||
      /[{}]/.test(r.template.replace('{text}', '')) ||
      !Number.isSafeInteger(r.version) ||
      r.version < 1
    )
      throw new BadRequestException('Invalid recipient settings');
    names.add(r.name);
    return {
      name: r.name,
      workspace: r.workspace,
      chatId: r.chatId,
      session: r.session,
      template: r.template,
      version: r.version,
    };
  });
}
export function preview(input: Input) {
  const route = routes().find(r => r.name === input?.route);
  if (
    !route ||
    typeof input.reference !== 'string' ||
    !/^[-\w.]{1,80}$/.test(input.reference) ||
    typeof input.text !== 'string' ||
    !input.text.trim() ||
    input.text.length > 3000 ||
    typeof input.due !== 'string' ||
    !input.due.endsWith('Z')
  )
    throw new BadRequestException('Provide an approved route, unique report reference, text and UTC schedule');
  if (input.reference.toLowerCase().startsWith('ppc-') && route.workspace !== 'office')
    throw new BadRequestException('PPC summaries require an office route');
  const due = Date.parse(input.due);
  if (!Number.isFinite(due) || due < Date.now() - 60000 || due > Date.now() + 30 * 86400000)
    throw new BadRequestException('Select a time within the next 30 days');
  const body = route.template.replace('{text}', () => input.text.trim());
  return {
    route: route.name,
    workspace: route.workspace,
    version: route.version,
    recipient: '••••' + route.chatId.split('@')[0].slice(-4),
    due: new Date(due).toISOString(),
    body,
    confirm: digest(route, input.reference, body, due),
  };
}
const history = "history=history||jsonb_build_array(jsonb_build_object('time',now(),'event',$2::text))";
@Injectable()
export class OutboxService implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    @InjectDataSource('data') private readonly db: DataSource,
    private readonly sessions: SessionService,
    private readonly messages: MessageService,
  ) {}
  private timer?: NodeJS.Timeout;
  private busy = false;
  private cool = false;
  private low = 0;
  get enabled() {
    return this.db.options.type === 'postgres' && process.env.DURABLE_OUTBOX_ENABLED === 'true';
  }
  get live() {
    return this.enabled && process.env.OPENWA_LIVE_SEND === 'true';
  }
  onApplicationBootstrap() {
    if (this.live)
      this.timer = setInterval(() => {
        void this.dispatch().catch(() =>
          console.warn('Outbox check failed. Inspect database and routing configuration.'),
        );
      }, 30000).unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async submit(input: Input, actor: string) {
    const p = preview(input);
    if (input.confirm !== p.confirm) throw new ConflictException('Preview changed. Review again.');
    const route = routes().find(r => r.name === p.route)!;
    const key = digest(route.workspace, p.route, input.reference);
    return this.db.transaction(async em => {
      await em.query('SELECT pg_advisory_xact_lock(624732912)');
      const prior = await em.query<{ id: string; body: string; fingerprint: string; due: Date }[]>(
        'SELECT id,body,fingerprint,scheduled AS due FROM openwa_outbox WHERE business_key=$1',
        [key],
      );
      if (prior.length) {
        if (
          prior[0].body !== p.body ||
          prior[0].fingerprint !== digest(route) ||
          new Date(prior[0].due).toISOString() !== p.due
        )
          throw new ConflictException('Reference already used. Review the existing job.');
        return { id: prior[0].id };
      }
      const [quota] = await em.query<{ n: string }[]>(
        "SELECT count(*) AS n FROM openwa_outbox WHERE created>now()-interval '24 hours' OR state IN ('scheduled','sending','review','held')",
      );
      if (Number(quota.n) >= 100) throw new ConflictException('Daily or pending job cap reached');
      const id = randomUUID();
      await em.query(
        "INSERT INTO openwa_outbox (id,route,fingerprint,business_key,actor,body,due,session_id,scheduled,expires) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$7::timestamptz,$7::timestamptz+interval '24 hours')",
        [id, p.route, digest(route), key, actor, p.body, p.due, route.session],
      );
      return { id };
    });
  }
  async list() {
    const jobs = await this.db.query<unknown[]>(
      'SELECT o.id,o.route,o.scheduled,o.due,o.expires,o.state,o.attempts,o.reason,o.changed,o.history,m.status AS receipt FROM openwa_outbox o LEFT JOIN messages m ON m."sessionId"=o.session_id AND m."waMessageId"=o.provider ORDER BY o.created DESC LIMIT 100',
    );
    return {
      live: this.live,
      routes: routes().map(r => ({ name: r.name, workspace: r.workspace, version: r.version })),
      jobs,
    };
  }
  async change(id: string, retry: boolean, actor: string) {
    const state = retry ? 'scheduled' : 'cancelled';
    const allowed = retry ? "state='held' AND expires>now() AND attempts<8" : "state IN ('scheduled','held')";
    const [rows] = await this.db.query<[unknown[], number]>(
      `UPDATE openwa_outbox SET state=$2,changed=now(),reason=NULL,actor=$3,${history},due=greatest(due,now()) WHERE id=$1 AND ${allowed} RETURNING id`,
      [id, state, actor],
    );
    if (!rows.length) throw new ConflictException('Job cannot be changed in this state');
    return { id, state };
  }
  async dispatch() {
    if (!this.live || this.busy) return;
    this.busy = true;
    try {
      const memory = await memoryReading();
      if (['critical', 'near limit'].includes(memory.pressure)) {
        this.cool = true;
        this.low = 0;
        return;
      }
      if (this.cool) {
        if (memory.pressure !== 'normal') {
          this.low = 0;
          return;
        }
        if (++this.low < 2) return;
        this.cool = false;
      }
      const job = await this.db.transaction(async em => {
        await em.query('SELECT pg_advisory_xact_lock(624732912)');
        await em.query(
          "UPDATE openwa_outbox SET state='review',reason='Interrupted send',changed=now() WHERE state='sending' AND changed<now()-interval '5 minutes'",
        );
        await em.query(
          "UPDATE openwa_outbox SET state='expired',changed=now() WHERE state IN ('scheduled','held') AND expires<=now()",
        );
        await em.query(
          "UPDATE openwa_outbox SET body='' WHERE state IN ('expired','cancelled','accepted') AND changed<now()-interval '7 days' AND body<>''",
        );
        const [row] = await em.query<Job[]>(
          "SELECT * FROM openwa_outbox WHERE state='scheduled' AND due<=now() AND expires>now() AND NOT EXISTS(SELECT 1 FROM openwa_outbox WHERE state='sending') ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED",
        );
        if (!row) return;
        const route = routes().find(r => r.name === row.route);
        const valid = route && digest(route) === row.fingerprint;
        const active = valid && route && this.sessions.getEngine(route.session)?.getStatus() === EngineStatus.READY;
        const next = active ? 'sending' : !valid ? 'cancelled' : row.attempts >= 3 ? 'held' : 'scheduled';
        const delay = [60, 300, 900][row.attempts] ?? 900;
        await em.query(
          `UPDATE openwa_outbox SET state=$2,attempts=attempts+1,changed=now(),reason=$3,due=CASE WHEN $2='scheduled' THEN now()+$4::int*interval '1 second' ELSE due END,${history} WHERE id=$1`,
          [row.id, next, active ? null : valid ? 'Session unavailable' : 'Approval revoked', delay],
        );
        return active && route ? { row, route } : undefined;
      });
      if (!job) return;
      const { row, route } = job;
      let provider: string | null = null;
      try {
        const result = await this.messages.sendText(route.session, { chatId: route.chatId, text: row.body });
        provider = result.messageId || null;
      } catch {
        /* The engine may have accepted the message. Never replay an ambiguous send. */
      }
      await this.db.query(
        `UPDATE openwa_outbox SET state=$2,provider=$3,changed=now(),reason=$4,${history} WHERE id=$1 AND state='sending'`,
        [row.id, provider ? 'accepted' : 'review', provider, provider ? null : 'Outcome uncertain. Verify in chat.'],
      );
    } finally {
      this.busy = false;
    }
  }
}
