import type { Response } from 'undici';
import { ApiBearerAuth } from '@nestjs/swagger';
import {
  BadGatewayException,
  Param,
  Post,
  Controller,
  Get,
  Header,
  Headers,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { Public, RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { constantTimeEqual } from '../../common/security/constantTimeEqual';
import { withSafeFetch } from '../../common/security/ssrf-guard';
import {
  getSessionReconnectAttemptsTotal,
  getSessionReconnectLoopAlertsTotal,
} from '../../common/metrics/session-reconnect-metrics';
import { SessionService } from '../session/session.service';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Message, MessageDirection } from '../message/entities/message.entity';

const mib = 1048576;
const identifier = /^[a-zA-Z0-9_-]{1,48}$/;
export function peers(raw: string) {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows) || rows.length > 6) throw new Error('Invalid gateway registry');
  const seen = new Set<string>();
  return rows.map(({ id, origin, secretRef }: { id: string; origin: string; secretRef: string }) => {
    if (
      typeof id !== 'string' ||
      !identifier.test(id) ||
      seen.has(id) ||
      typeof origin !== 'string' ||
      !/^https:\/\/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.onrender\.com$/.test(origin) ||
      typeof secretRef !== 'string' ||
      !/^OPENWA_PEER_[A-Z0-9_]+_TOKEN$/.test(secretRef)
    )
      throw new Error('Invalid gateway entry');
    seen.add(id);
    return { id, origin, secretRef };
  });
}
export function pressure(used: number, limit: number | null) {
  const ratio = limit ? used / limit : 0;
  return used >= 460 || ratio >= 0.9
    ? 'near limit'
    : used >= 410 || ratio >= 0.8
      ? 'critical'
      : used >= 350 || ratio >= 0.7
        ? 'warning'
        : 'normal';
}
async function bytes(paths: string[]) {
  for (const path of paths) {
    try {
      const value = Number(await readFile('/sys/fs/cgroup/' + path, 'utf8'));
      if (Number.isSafeInteger(value) && value > 0) return Math.ceil(value / mib);
    } catch {
      continue;
    }
  }
  return null;
}
export async function memoryReading() {
  const [container, limit] = await Promise.all([
    bytes(['memory.current', 'memory/memory.usage_in_bytes']),
    bytes(['memory.max', 'memory/memory.limit_in_bytes']),
  ]);
  const m = process.memoryUsage(),
    rss = Math.ceil(m.rss / mib);
  return {
    rss,
    heap: Math.ceil(m.heapUsed / mib),
    container,
    limit,
    pressure: pressure(Math.max(container ?? 0, rss), limit),
  };
}
async function readSmallJson(res: Response, maxBytes: number) {
  if (!res.ok || !res.body) throw Error('Worker unavailable');
  const reader = res.body.getReader();
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw Error();
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
}
function control(row: ReturnType<typeof peers>[number]) {
  const prefix = row.secretRef.slice(0, -6);
  const session = process.env[prefix + '_SESSION'];
  const key = process.env[prefix + '_OPERATOR'];
  if (
    !session ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session) ||
    !key ||
    key === process.env[row.secretRef]
  )
    return null;
  return { session, key };
}
async function remote(row: ReturnType<typeof peers>[number]) {
  const token = process.env[row.secretRef];
  try {
    if (!token || token.length < 32) throw Error();
    return await withSafeFetch(
      row.origin + '/api/operations/summary',
      { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6000) },
      async res => {
        if (!res.ok || !res.body) throw Error();
        const data = (await readSmallJson(res, 8192)) as Snapshot;
        if (
          data.id !== row.id ||
          data.version !== 1 ||
          !Number.isSafeInteger(data.rss) ||
          data.rss < 0 ||
          data.rss > 1000000 ||
          !(
            data.engineReady === undefined ||
            data.engineReady === null ||
            (Number.isSafeInteger(data.engineReady) && data.engineReady >= 0 && data.engineReady <= 100)
          ) ||
          !(data.ready === null || (Number.isSafeInteger(data.ready) && data.ready >= 0)) ||
          !Number.isFinite(data.at) ||
          Math.abs(Date.now() - data.at) > 120000
        )
          throw Error();
        return {
          controllable: !!control(row),
          id: row.id,
          rss: data.rss,
          ready: data.ready,
          engineReady: data.engineReady ?? null,
          at: data.at,
        };
      },
    );
  } catch {
    return { id: row.id, rss: null, ready: null, at: null };
  }
}
type Snapshot = Awaited<ReturnType<OperationsController['sample']>>;
@Controller('operations')
@RequireUnscopedKey()
export class OperationsController {
  constructor(
    @InjectDataSource('data') private readonly db: DataSource,
    private readonly engines: SessionService,
  ) {}
  private previous = { time: performance.now(), cpu: process.cpuUsage() };
  private cached?: { until: number; value: Promise<Snapshot> };
  private snapshot() {
    if (!this.cached || Date.now() > this.cached.until)
      this.cached = { until: Date.now() + 10000, value: this.sample() };
    return this.cached.value;
  }
  async sample() {
    const at = Date.now(),
      now = performance.now(),
      cpu = process.cpuUsage(),
      elapsed = now - this.previous.time;
    const cpuPercent =
      elapsed < 500
        ? null
        : Math.round(
            ((cpu.user + cpu.system - this.previous.cpu.user - this.previous.cpu.system) / (elapsed * 10)) * 10,
          ) / 10;
    if (elapsed >= 500) this.previous = { time: now, cpu };
    const memory = await memoryReading();
    let engineReady: number | null = null,
      ready: number | null = null,
      stopped: number | null = null,
      attention: number | null = null;
    let messages: Record<string, number> | null;
    try {
      const sessions = await this.db
        .getRepository(Session)
        .find({ select: { id: true, status: true, desiredState: true }, take: 101 });
      if (sessions.length <= 100) {
        // Stored status can survive the process that owned it. Count engines locally
        // without starting a session, probing a contact or disclosing an identity.
        engineReady = sessions.filter(
          s => s.desiredState !== 'stopped' && this.engines.isLocalEngineReady(s.id),
        ).length;
        ready = sessions.filter(s => s.status === SessionStatus.READY && s.desiredState !== 'stopped').length;
        stopped = sessions.filter(s => s.desiredState === 'stopped').length;
        attention = sessions.filter(
          s =>
            s.desiredState !== 'stopped' &&
            ['failed', 'qr_ready', 'action_required', 'disconnected'].includes(s.status),
        ).length;
      }
      const counts = await this.db
        .getRepository(Message)
        .createQueryBuilder('m')
        .select('m.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .where('m.direction = :out AND m.createdAt >= :since', {
          out: MessageDirection.OUTGOING,
          since: new Date(at - 86400000),
        })
        .groupBy('m.status')
        .getRawMany<{ status: string; count: string }>();
      messages = Object.fromEntries(
        counts
          .filter(c => ['pending', 'sent', 'delivered', 'read', 'failed'].includes(c.status))
          .map(c => [c.status, Number(c.count)]),
      );
    } catch {
      messages = null;
    }
    return {
      version: 1,
      id: process.env.OPENWA_INSTANCE_ID || 'local',
      at,
      ...memory,
      outbox: this.db.options.type === 'postgres' && process.env.DURABLE_OUTBOX_ENABLED === 'true',
      cpuPercent,
      uptime: Math.floor(process.uptime()),
      ready,
      engineReady,
      stopped,
      attention,
      messages,
      reconnects: getSessionReconnectAttemptsTotal(),
      loops: getSessionReconnectLoopAlertsTotal(),
    };
  }
  @Get('summary')
  @ApiBearerAuth('summary-bearer')
  @Public()
  @Header('Cache-Control', 'no-store')
  summary(@Headers('authorization') auth?: string) {
    const token = process.env.OPENWA_SUMMARY_TOKEN;
    if (!token || token.length < 32) throw new NotFoundException();
    if (!constantTimeEqual(auth ?? '', 'Bearer ' + token)) throw new UnauthorizedException();
    return this.snapshot();
  }
  @Get('local')
  @RequireRole(ApiKeyRole.ADMIN)
  @Header('Cache-Control', 'no-store')
  local() {
    return this.snapshot();
  }
  @Post('peers/:peer/:action')
  @RequireRole(ApiKeyRole.ADMIN)
  @Header('Cache-Control', 'no-store')
  async command(@Param('peer') peer: string, @Param('action') action: string) {
    const row = peers(process.env.OPENWA_PEERS_JSON || '[]').find(r => r.id === peer);
    if (!row || !['qr', 'start', 'stop'].includes(action)) throw new NotFoundException();
    const target = control(row);
    if (!target) throw new NotFoundException();
    if (!(await remote(row)).at) throw new BadGatewayException('Cannot verify worker identity');
    try {
      return await withSafeFetch(
        row.origin + '/api/sessions/' + target.session + '/' + action,
        {
          method: action === 'qr' ? 'GET' : 'POST',
          headers: { 'X-API-Key': target.key },
          signal: AbortSignal.timeout(20000),
        },
        async res => {
          const result = (await readSmallJson(res, 131072)) as { qrCode?: string; id?: string };
          if (action === 'qr') {
            if (typeof result.qrCode !== 'string' || !/^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(result.qrCode))
              throw Error();
            return { qrCode: result.qrCode };
          }
          if (result.id !== target.session) throw Error();
          return { completed: true };
        },
      );
    } catch {
      throw new BadGatewayException('Worker did not confirm the action. Check its state before retrying.');
    }
  }
  @Get('peers')
  @RequireRole(ApiKeyRole.ADMIN)
  @Header('Cache-Control', 'no-store')
  async fleet() {
    const rows = peers(process.env.OPENWA_PEERS_JSON || '[]');
    const result: Awaited<ReturnType<typeof remote>>[] = [];
    for (let i = 0; i < rows.length; i += 2) result.push(...(await Promise.all(rows.slice(i, i + 2).map(remote))));
    return result;
  }
}
