import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { hostname } from 'node:os';
import {
  EntityManager,
  FindOperator,
  In,
  IsNull,
  LessThan,
  LessThanOrEqual,
  MoreThan,
  Not,
  Or,
  Raw,
  Repository,
  UpdateResult,
} from 'typeorm';
import { Session } from './entities/session.entity';
import { createLogger } from '../../common/services/logger.service';
import { DateTransformer } from '../../common/transformers/date.transformer';
import { awaitNoOpenTransaction, SHARED_CONNECTION_DIALECTS } from '../../common/utils/shared-connection';
import { PG_NOW_UTC } from '../../database/postgres-utc';
import { shareRestoreLock } from '../../database/postgres-restore-lock';

/** How soon a claim release a PostgreSQL restore held off is tried again, and the longest wait after failed tries. */
const RESTORE_RETRY_MS = 500;
const RELEASE_RETRY_MAX_MS = 30_000;
/** Maximum number of involuntary lease-loss session IDs retained in memory per node. */
export const MAX_LEASE_LOST_TRACKED = 10_000;

/**
 * Canonicalize a configured `NODE_URL` so trailing slashes or host case differences do not split an
 * identical endpoint across comparisons or stored `pairedNodeUrl` values.
 */
export function normalizeNodeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.pathname.length > 1) {
      let end = parsed.pathname.length;
      while (end > 1 && parsed.pathname.charCodeAt(end - 1) === 0x2f) end--;
      if (end !== parsed.pathname.length) parsed.pathname = parsed.pathname.slice(0, end);
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

/** What a captured release asks before it hands a claim back; see SessionOwnershipService.release. */
export interface CapturedReleaseChecks {
  /** Whether something runs under the claim now. */
  inUse?: () => boolean;
  /** Before a later try of a release a restore held off: false while the claim is not to be handed back yet. */
  settle?: () => Promise<boolean>;
}
const PG_EXPIRY_UTC = `${PG_NOW_UTC} + (:ttlMs * interval '1 millisecond')`;
const pgExpirySql = (ttlMs: number): string =>
  `${PG_NOW_UTC} + (${Math.max(0, Math.trunc(ttlMs))} * interval '1 millisecond')`;
const PG_NAIVE_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/;

/** Parse a `Date` or UTC timestamp text returned by PostgreSQL `RETURNING` into epoch ms. */
function toEpochMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof value === 'string' && value.length > 0) {
    const normalized = PG_NAIVE_TIMESTAMP.test(value) ? `${value.replace(' ', 'T')}Z` : value;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function returnedLeaseRows(raw: unknown): Array<{ id: string; leaseExpiresAt: number }> {
  if (!Array.isArray(raw)) return [];
  const rows: Array<{ id: string; leaseExpiresAt: number }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { id?: unknown; leaseExpiresAt?: unknown };
    if (typeof record.id !== 'string') continue;
    const ms = toEpochMs(record.leaseExpiresAt);
    if (ms !== undefined) rows.push({ id: record.id, leaseExpiresAt: ms });
  }
  return rows;
}

/**
 * Bind a lease timestamp the way the column stores it.
 *
 * Raw SQL bypasses the column's transformer, and the stored form is not a Date on every dialect —
 * SQLite keeps an ISO string — so an untransformed parameter compares against the wrong
 * representation and the clause silently never matches.
 */
function leaseParam(at: Date): string | Date {
  // `to` is declared to accept a nullable Date and so returns a nullable union; a real Date always
  // comes back as one of the two stored forms.
  return (DateTransformer.to(at) as string | Date | null) ?? at;
}

/** One call of claim(): its promise once it exists, and whether the attempt took a generation. */
interface OwnClaim {
  claim?: Promise<boolean>;
  tookGeneration?: boolean;
}

/**
 * Who currently hosts each session's engine.
 *
 * A session's engine runs in exactly one process. Nothing recorded which, so a booting process had
 * to assume every active-looking session was its own leftover and reset it — correct while there is
 * only one process, and destructive the moment a second one boots beside a live peer.
 *
 * The claim is a lease rather than a lock. A process that dies without releasing would otherwise
 * strand its sessions forever, so a claim simply stops being honoured once it goes unrenewed; a
 * running owner keeps extending it. That makes recovery automatic and bounded by the TTL instead of
 * conditional on a clean shutdown.
 *
 * NOTE: this establishes ownership. Forwarding a request to the owning node is SessionProxyInterceptor's
 * job (opt-in via NODE_URL); see the horizontal-scaling documentation for what remains.
 */
@Injectable()
export class SessionOwnershipService {
  private readonly logger = createLogger('SessionOwnershipService');
  private heartbeat?: ReturnType<typeof setInterval>;
  /** Sessions this process believes it owns, so the heartbeat knows what to renew. */
  private readonly owned = new Set<string>();
  /**
   * Sessions whose lease this process involuntarily lost (observed by `renew()`) and has not
   * reclaimed since. Voluntary `release()` / `releaseAll()` calls do not set this mark.
   * Bounded to {@link MAX_LEASE_LOST_TRACKED} entries in LRU order so long-running nodes with high
   * session churn and cross-node deletes never grow unboundedly.
   */
  private readonly leaseLost = new Set<string>();
  /**
   * A fresh value from claimSeq on every new ownership, dropped when the claim ends, so renew() can tell a
   * claim it read from one replaced since. One sequence for all sessions: a per-session counter
   * restarting after a release could repeat the value a tick had read.
   */
  private readonly claimGen = new Map<string, number>();
  private claimSeq = 0;
  /**
   * The claim in flight that took a session's newest generation, dropped once it settles: a claim it superseded
   * answers for it. Set when the generation is taken, not when the claim begins: two claims that renew while another
   * is in flight take their generations in the order their replies arrive.
   */
  private readonly latestClaim = new Map<string, Promise<boolean>>();
  /**
   * The releases of a session that clear its row and have not ended, until they do. A claim written meanwhile names
   * this node as the row it is about to clear does, so the release would clear the claim: claims wait for these.
   */
  private readonly releasing = new Map<string, Promise<unknown>>();
  /** Notified when a renewal proves this process no longer holds sessions it thought it did. */
  private onLeaseLost?: (sessionIds: string[]) => Promise<void> | void;
  /** Notified when this process takes a session over from a node whose lease lapsed. See onAdoption. */
  private onAdopted?: { run: (sessionId: string, manager?: EntityManager) => Promise<unknown>; transactional: boolean };

  /**
   * How many callers are currently telling renew() that an empty/blank result is NOT evidence of
   * loss. A counter rather than a flag so overlapping spans cannot resume each other early.
   */
  private lossDetectionSuspended = 0;
  /** Answers "does anything still run for this id here?" — consulted by renew(). See setEngineLiveness. */
  private engineLiveness?: (sessionId: string) => boolean;
  /**
   * Duplicate-NODE_ID detection (see noteForeignRenewals): the lease expiry this process last wrote
   * or saw per row under its nodeId, how many consecutive ticks it changed without this process
   * writing it, and whether the duplicate has been reported.
   */
  private readonly lastSeenLease = new Map<string, number>();
  private readonly foreignStreak = new Map<string, number>();
  private duplicateReported = false;
  /** Monotonic clock in ms (a seam for tests). */
  private readonly now = (): number => performance.now();
  /** When this process's ownership began, on {@link now}. */
  private readonly startedAt = this.now();

  constructor(
    @InjectRepository(Session, 'data')
    private readonly sessions: Repository<Session>,
    @Optional()
    private readonly configService?: ConfigService,
  ) {}

  /**
   * This process's identity, stable across restarts.
   *
   * Deliberately not tied to the pid: a restarted process must recognise its own previous rows in
   * order to reset them, and a pid never matches after a restart. The hostname is stable for the
   * lifetime of a container or a host; where that is not the right boundary, `NODE_ID` overrides it.
   * It must also be unique per running process: two processes sharing a hostname (host networking,
   * pm2 cluster mode, two instances on one host) must each set `NODE_ID`, or each treats the other's
   * sessions as its own. renew() detects that and logs `duplicate_node_id`.
   */
  get nodeId(): string {
    return this.configService?.get<string>('session.nodeId')?.trim() || process.env.NODE_ID?.trim() || hostname();
  }

  /** Where this node answers HTTP for peers; empty when the operator has not configured routing. */
  get nodeUrl(): string {
    return this.configService?.get<string>('session.nodeUrl')?.trim() || process.env.NODE_URL?.trim() || '';
  }

  /** Public because the takeover sweep sizes its "this holder is really gone" cutoff against it. */
  get leaseTtlMs(): number {
    return this.configService?.get<number>('session.leaseTtlMs') ?? 60_000;
  }

  /**
   * Whether a live lease another node id holds on `sessionId` may still be this node's own, written under the id it had
   * before this process started (the default id is the hostname, which a container recreate changes). Only within one lease
   * TTL of this process's start, after which every lease a stopped process wrote has lapsed, and never once this process
   * has seen the session's lease taken.
   */
  mayHoldUnderPreviousId(sessionId: string): boolean {
    return this.now() - this.startedAt < this.leaseTtlMs && !this.leaseLost.has(sessionId);
  }

  private get heartbeatMs(): number {
    return this.configService?.get<number>('session.leaseHeartbeatMs') ?? 20_000;
  }

  /** True when the sessions repository runs on PostgreSQL (where DB-clock SQL evaluates leases). */
  get isPostgres(): boolean {
    return this.sessions.manager?.connection?.options?.type === 'postgres';
  }

  /**
   * A session is takeable when nobody holds it, when this process already holds it, or when the
   * holder's lease has lapsed. Expressed as a `where` fragment so the same rule drives the boot
   * reset, the auto-start scan and the claim itself — three places that must not disagree.
   */
  claimableWhere(now?: Date): Array<Record<string, unknown>> {
    if (this.isPostgres && now === undefined) {
      return [
        { nodeId: IsNull() },
        { nodeId: this.nodeId },
        { leaseExpiresAt: Raw(alias => `${alias} < ${PG_NOW_UTC}`) },
      ];
    }
    return [{ nodeId: IsNull() }, { nodeId: this.nodeId }, { leaseExpiresAt: LessThan(now ?? new Date()) }];
  }

  /** Session ids this process may take over, out of the ones given. */
  async claimable(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.sessions.find({
      where: this.claimableWhere().map(clause => ({ ...clause, id: In(ids) })),
      select: { id: true },
    });
    return rows.map(row => row.id);
  }

  /**
   * Take ownership, answering false when a live peer holds it (or when this call otherwise claimed nothing, below).
   *
   * The update is conditional on the same predicate the read used, so two processes racing on the
   * same free session cannot both succeed: the second one's UPDATE matches no row, because the
   * first has already written its own `nodeId` and a future expiry. Deciding on the read alone
   * would let both pass.
   *
   * Claims of one session on this node overlap when requests for it arrive within a few milliseconds. A claim whose
   * renewal missed takes a new generation, which an older SQL reply must not replace. The claims it supersedes answer
   * what the claim that took the newest generation answers, and fail with its error: that claim, not the last to
   * begin, since renewals reply in any order. Once it has settled they answer whether a claim of this node stands. So
   * overlap never answers false, however many claims there are: false means a peer holds the row, the row is gone, or
   * a release or a loss ended the claim. A caller that must tell a peer from the others asks isHeldByOtherNode, and
   * asks again when none does.
   *
   * A claim does not begin while a release of the session by this node is writing (release, releaseAll): the claim's
   * write could land first, and the release would then clear the row of a claim this node holds.
   */
  async claim(sessionId: string, onClaimed?: (ownsClaim: () => boolean) => void): Promise<boolean> {
    const own: OwnClaim = {};
    const claim = (async (): Promise<boolean> => {
      for (let ending = this.releasing.get(sessionId); ending; ending = this.releasing.get(sessionId)) await ending;
      const result = await this.claimOnce(sessionId, own, onClaimed);
      if (result !== 'superseded') return result;
      // A release or a loss ended the claim, or the one that replaced it found a peer.
      if (!this.claimGen.has(sessionId)) return false;
      const holder = this.latestClaim.get(sessionId);
      if (holder && holder !== own.claim) return holder;
      // The claim that replaced it has settled, and stands.
      return this.owned.has(sessionId);
    })();
    own.claim = claim;
    if (own.tookGeneration) this.latestClaim.set(sessionId, claim);
    const settled = (): void => {
      if (this.latestClaim.get(sessionId) === claim) this.latestClaim.delete(sessionId);
    };
    claim.then(settled, settled);
    return claim;
  }

  /** One claim attempt: 'superseded' when a newer claim, a release or a loss replaced its generation meanwhile. */
  private async claimOnce(
    sessionId: string,
    own: OwnClaim,
    onClaimed?: (ownsClaim: () => boolean) => void,
  ): Promise<boolean | 'superseded'> {
    const usePgClock = this.isPostgres;
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + this.leaseTtlMs);
    // A successful SQL write may still await its reply; a local overlap shares that ownership too.
    if (this.owned.has(sessionId) || this.claimGen.has(sessionId)) {
      const generation = this.claimGen.get(sessionId);
      const inFlight = !this.owned.has(sessionId);
      const renew = (): Promise<{ affected?: number }> =>
        this.sessions.update(
          { id: sessionId, nodeId: this.nodeId },
          usePgClock ? { leaseExpiresAt: () => pgExpirySql(this.leaseTtlMs) } : { leaseExpiresAt },
        );
      let renewed = await renew();
      // A claim in flight when this one began may write the row after this renewal ran. Once that claim has settled,
      // the miss says nothing about the row: ask again rather than replace the generation it settled with.
      if (
        renewed.affected !== 1 &&
        inFlight &&
        this.owned.has(sessionId) &&
        this.claimGen.get(sessionId) === generation
      ) {
        renewed = await renew();
      }
      if (this.claimGen.get(sessionId) !== generation) return 'superseded';
      if (renewed.affected === 1) {
        this.owned.add(sessionId);
        this.leaseLost.delete(sessionId);
        if (!this.claimGen.has(sessionId)) this.claimGen.set(sessionId, ++this.claimSeq);
        if (usePgClock) {
          // Re-baseline duplicate-node tracking until the next renew() RETURNING records the exact DB timestamp.
          this.lastSeenLease.delete(sessionId);
        } else {
          this.lastSeenLease.set(sessionId, leaseExpiresAt.getTime());
        }
        onClaimed?.(this.captureClaim(sessionId));
        return true;
      }
    }
    // Allocate before the awaited write: an older SQL reply cannot replace a newer local ownership.
    const generation = ++this.claimSeq;
    this.claimGen.set(sessionId, generation);
    own.tookGeneration = true;
    // The claims this one supersedes answer for it. A claim that began on a free row has no promise yet: claim()
    // registers it.
    if (own.claim) this.latestClaim.set(sessionId, own.claim);
    const abortSuperseded = new Error('abort-superseded-claim');
    let followUp = false;
    let wroteClaim = false;
    let rolledBackSuperseded = false;
    let writtenExpiry: number | undefined = usePgClock ? undefined : leaseExpiresAt.getTime();
    const claimed = await this.withAdoption(async (sessions, manager) => {
      // Keep the previous owner, transition and SQL cleanup in one row-locked transaction.
      if (manager) {
        await sessions
          .createQueryBuilder()
          .update(Session)
          .set({ updatedAt: () => '"updatedAt"' })
          .where({ id: sessionId })
          .execute();
      }
      const previous = this.onAdopted
        ? await sessions.findOne({
            where: { id: sessionId },
            select: { id: true, nodeId: true, leaseExpiresAt: true },
          })
        : null;
      if (this.claimGen.get(sessionId) !== generation) return 'superseded' as const;
      const result: UpdateResult = usePgClock
        ? await sessions
            .createQueryBuilder()
            .update(Session)
            // When this node took the row. A claim that finds the row named by this node already, as overlapping claims
            // of one session do, leaves it: a request that read it meanwhile (a delete) still holds the claim it read.
            .set({
              nodeId: this.nodeId,
              claimedAt: () => `CASE WHEN "nodeId" = :me THEN "claimedAt" ELSE ${PG_NOW_UTC} END`,
              leaseExpiresAt: () => PG_EXPIRY_UTC,
              nodeUrl: this.nodeUrl ? normalizeNodeUrl(this.nodeUrl) : null,
            })
            .where('id = :id', { id: sessionId })
            .andWhere(`("nodeId" IS NULL OR "nodeId" = :me OR "leaseExpiresAt" < ${PG_NOW_UTC})`, {
              me: this.nodeId,
            })
            .setParameter('ttlMs', this.leaseTtlMs)
            .returning('"id", "leaseExpiresAt"')
            .execute()
        : await sessions
            .createQueryBuilder()
            .update(Session)
            .set({
              nodeId: this.nodeId,
              claimedAt: () => 'CASE WHEN "nodeId" = :me THEN "claimedAt" ELSE :now END',
              leaseExpiresAt,
              nodeUrl: this.nodeUrl ? normalizeNodeUrl(this.nodeUrl) : null,
            })
            .where('id = :id', { id: sessionId })
            .andWhere('("nodeId" IS NULL OR "nodeId" = :me OR "leaseExpiresAt" < :now)', {
              me: this.nodeId,
              now: leaseParam(now),
            })
            .execute();
      const claimed = (result.affected ?? 0) > 0;
      if (claimed) wroteClaim = true;
      if (claimed && usePgClock) {
        writtenExpiry = returnedLeaseRows(result.raw)[0]?.leaseExpiresAt;
      }
      const canRollbackSuperseded =
        claimed && Boolean(manager) && !SHARED_CONNECTION_DIALECTS.has(manager!.connection.options.type);
      if (this.claimGen.get(sessionId) !== generation && canRollbackSuperseded) {
        rolledBackSuperseded = true;
        throw abortSuperseded;
      }
      const foreignPrevious =
        claimed && previous?.nodeId != null && previous.nodeId !== this.nodeId && previous.leaseExpiresAt != null;
      // Under a row-locked PG transaction (manager != null), a successful UPDATE on a row previously held
      // by another node proves `"leaseExpiresAt" < PG_NOW_UTC` on the database clock. Without a transaction,
      // compare against the database clock directly rather than a potentially skewed local clock.
      const previousLapsed = !foreignPrevious
        ? false
        : usePgClock
          ? manager != null || previous.leaseExpiresAt! < (await this.getDbNow())
          : previous.leaseExpiresAt! < now;
      const adopted = foreignPrevious && previousLapsed;
      // Decided before the check below: a later claim that replaced this one while its write was in flight reads this
      // node as the previous holder, so a takeover this write made is followed up here or by no one.
      if (adopted) {
        if (manager) await this.followAdoption(sessionId, manager);
        else followUp = true;
      }
      if (this.claimGen.get(sessionId) !== generation) {
        if (canRollbackSuperseded) {
          rolledBackSuperseded = true;
          throw abortSuperseded;
        }
        return 'superseded' as const;
      }
      return claimed;
    }).catch(async (error: unknown) => {
      if (error === abortSuperseded) return 'superseded' as const;
      if (this.claimGen.get(sessionId) === generation) {
        if (this.owned.has(sessionId)) await this.renew();
        else this.claimGen.delete(sessionId);
      }
      throw error;
    });
    if (claimed === 'superseded' || this.claimGen.get(sessionId) !== generation) {
      if (followUp && !rolledBackSuperseded) void this.followAdoption(sessionId);
      if (
        wroteClaim &&
        !rolledBackSuperseded &&
        !this.owned.has(sessionId) &&
        !this.claimGen.has(sessionId) &&
        !this.releasing.has(sessionId)
      ) {
        const clearOrphan = this.sessions
          .createQueryBuilder()
          .update(Session)
          .set({ nodeId: null, claimedAt: null, leaseExpiresAt: null, nodeUrl: null })
          .where('id = :id', { id: sessionId })
          .andWhere('"nodeId" = :me', { me: this.nodeId })
          .execute()
          .catch(() => undefined);
        await this.whileReleasing([sessionId], clearOrphan);
      }
      return 'superseded';
    }
    if (claimed) {
      this.owned.add(sessionId);
      this.leaseLost.delete(sessionId);
      if (writtenExpiry !== undefined) this.lastSeenLease.set(sessionId, writtenExpiry);
      onClaimed?.(this.captureClaim(sessionId));
      if (followUp) void this.followAdoption(sessionId);
    } else {
      // Reconcile an existing claim through the heartbeat's loss checks, preserving a successful overlap.
      if (this.owned.has(sessionId)) await this.renew();
      else this.claimGen.delete(sessionId);
    }
    return claimed;
  }

  /** Renew this node's claim and clear only the record this start read; never reclaim a released row. */
  async prepareStart(sessionId: string, desiredState: Session['desiredState']): Promise<boolean> {
    if (this.isPostgres) {
      const startedAt = performance.now();
      const { affected } = await this.sessions.update(
        {
          id: sessionId,
          nodeId: this.nodeId,
          leaseExpiresAt: Raw(alias => `${alias} > ${PG_NOW_UTC}`),
          desiredState: desiredState ?? IsNull(),
        },
        {
          desiredState: null,
          leaseExpiresAt: () => pgExpirySql(this.leaseTtlMs),
        },
      );
      // Even a successful write can return too late to admit an engine on the renewal it wrote.
      // Measuring monotonic elapsed duration avoids comparing DB timestamps against a skewed or
      // NTP-stepped node wall clock.
      if (affected !== 1 || performance.now() - startedAt >= this.leaseTtlMs) return false;
      // Re-baseline duplicate-node tracking until the next renew() RETURNING records the exact DB timestamp.
      this.lastSeenLease.delete(sessionId);
      return true;
    }
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + this.leaseTtlMs);
    const { affected } = await this.sessions.update(
      {
        id: sessionId,
        nodeId: this.nodeId,
        leaseExpiresAt: MoreThan(now),
        desiredState: desiredState ?? IsNull(),
      },
      { desiredState: null, leaseExpiresAt },
    );
    // Even a successful write can return too late to admit an engine on the renewal it wrote.
    if (affected !== 1 || leaseExpiresAt <= new Date()) return false;
    this.lastSeenLease.set(sessionId, leaseExpiresAt.getTime());
    return true;
  }

  /** Record a stop and release an abandoned foreign claim without letting its heartbeat revive it. */
  async stopExpiredForeignClaim(sessionId: string): Promise<boolean> {
    const foreign = {
      id: sessionId,
      nodeId: Not(this.nodeId),
      desiredState: Or(IsNull(), Not(In(['deleting', 'deleting-stopped']))),
    };
    return this.withAdoption(async (sessions, manager) => {
      // Asked before the write below, which would come to wait for a row a PostgreSQL restore has removed.
      if (manager && !(await this.shareRestore(manager))) {
        throw new ServiceUnavailableException(
          `Session ${sessionId} was not stopped: a restore of the database is running. Retry once it has ended.`,
        );
      }
      const { affected } = await sessions.update(
        [
          { ...foreign, leaseExpiresAt: IsNull() },
          {
            ...foreign,
            leaseExpiresAt: this.isPostgres ? Raw(alias => `${alias} <= ${PG_NOW_UTC}`) : LessThanOrEqual(new Date()),
          },
        ],
        { desiredState: 'stopped', nodeId: null, claimedAt: null, leaseExpiresAt: null, nodeUrl: null },
      );
      if (affected !== 1) return false;
      await this.followAdoption(sessionId, manager);
      return true;
    });
  }

  /**
   * Give a session up, so a peer can take it without waiting for the lease to lapse.
   *
   * Clears a LAPSED foreign claim too, on the same predicate `claim()` uses. A deliberate teardown
   * (stop/logout/delete) of a session whose crashed owner's lease has expired must actually leave
   * it down: a row still naming the dead node reads as an abandoned orphan to the takeover sweep,
   * which would adopt and restart the session the operator just stopped. A LIVE foreign claim is
   * left alone — releasing that would strand a peer's running engine.
   *
   * Without a captured claim it ends the claim in memory at once and clears the row, and a claim of this node that
   * begins before the row is clear waits for it (see claim()). With one it is fenced on that claim instead and left
   * alone while `inUse` says something runs under it; while a PostgreSQL restore runs it is tried again later, without
   * waiting for the restore here, and each later try first asks `settle`, putting itself off while that answers false.
   */
  async release(sessionId: string, ownsClaim?: () => boolean, checks: CapturedReleaseChecks = {}): Promise<void> {
    if (ownsClaim) {
      const { inUse = () => false, settle = () => Promise.resolve(true) } = checks;
      if ((await this.releaseCaptured(sessionId, ownsClaim, inUse)) === 'later') {
        this.releaseLater(sessionId, ownsClaim, inUse, settle);
      }
      return;
    }
    this.owned.delete(sessionId);
    this.claimGen.delete(sessionId);
    await this.whileReleasing([sessionId], this.clearRow(sessionId, new Date()));
  }

  /** One try at releasing a captured claim: 'later' when a PostgreSQL restore held it off. */
  private async releaseCaptured(
    sessionId: string,
    ownsClaim: () => boolean,
    inUse: () => boolean,
  ): Promise<'done' | 'later'> {
    if (!ownsClaim()) return 'done';
    const dataSource = this.sessions.manager.connection;
    if (!(await awaitNoOpenTransaction(dataSource))) throw new Error('Another database transaction stayed open');
    const abortRelease = new Error('abort-captured-release');
    let restoring = false;
    let clearedMemory = false;
    let clearedGen: number | undefined;
    let clearedOwned = false;
    try {
      await dataSource.transaction(async manager => {
        // A restore puts the row back with the claim it read, so a release beside one could miss that row. Asked before
        // `inUse`: what runs under the claim may fail on the restore, handing nothing back, so a try follows it.
        if (!(await this.shareRestore(manager))) {
          restoring = true;
          return;
        }
        // A delete releases only its captured ownership, even when a peer's newer lease has expired.
        const { affected } = await manager
          .createQueryBuilder()
          .update(Session)
          .set({ nodeId: this.nodeId, updatedAt: () => '"updatedAt"' })
          .where({ id: sessionId, nodeId: this.nodeId })
          .execute();
        // Check after the lock: a same-node start may have completed while this statement waited.
        if (!ownsClaim() || inUse()) {
          return;
        }
        if (affected === 1) {
          await manager.update(
            Session,
            { id: sessionId, nodeId: this.nodeId },
            { nodeId: null, claimedAt: null, leaseExpiresAt: null, nodeUrl: null },
          );
          // If another same-node operation claimed inUse() or superseded the claim while the UPDATE awaited
          // the database, roll back the transaction so nodeId = NULL is never committed while in-memory state stays owned.
          if (!ownsClaim() || inUse()) {
            throw abortRelease;
          }
        }
        // Clear in-memory ownership synchronously before COMMIT begins so operations arriving during COMMIT
        // neither inherit phantom ownership on abort nor re-enter renew() under the retired generation.
        clearedMemory = true;
        clearedGen = this.claimGen.get(sessionId);
        clearedOwned = this.owned.has(sessionId);
        this.owned.delete(sessionId);
        this.claimGen.delete(sessionId);
      });
    } catch (error) {
      if (error !== abortRelease) {
        if (clearedMemory && !this.claimGen.has(sessionId) && !this.owned.has(sessionId)) {
          if (clearedOwned) this.owned.add(sessionId);
          if (clearedGen !== undefined) this.claimGen.set(sessionId, clearedGen);
        }
        throw error;
      }
    }
    return restoring ? 'later' : 'done';
  }

  /**
   * Try a release a restore held off again, holding nothing meanwhile, until a try finds no restore running and nothing
   * to settle, or the captured claim is replaced or released, as by a shutdown. A try that fails is made again,
   * further apart.
   */
  private releaseLater(
    sessionId: string,
    ownsClaim: () => boolean,
    inUse: () => boolean,
    settle: () => Promise<boolean>,
    delayMs = RESTORE_RETRY_MS,
  ): void {
    const attempt = async (): Promise<'done' | 'later'> => {
      if (ownsClaim() && !(await settle())) return 'later';
      return this.releaseCaptured(sessionId, ownsClaim, inUse);
    };
    setTimeout(() => {
      attempt().then(
        outcome => {
          if (outcome === 'later') this.releaseLater(sessionId, ownsClaim, inUse, settle);
        },
        (error: unknown) => {
          this.logger.warn(`Could not hand back the claim of session ${sessionId} yet`, {
            sessionId,
            action: 'session_claim_release_failed',
            error: error instanceof Error ? error.message : String(error),
          });
          this.releaseLater(sessionId, ownsClaim, inUse, settle, Math.min(delayMs * 2, RELEASE_RETRY_MAX_MS));
        },
      );
    }, delayMs).unref();
  }

  /** The statements of a release that captured no claim. */
  private async clearRow(sessionId: string, now: Date): Promise<void> {
    const cleared = { nodeId: null, claimedAt: null, leaseExpiresAt: null, nodeUrl: null };
    // Its own claim first, in one statement as before. Only when that matched nothing is a lapsed
    // claim of another node cleared, and that is a takeover like a claim: the dead holder's
    // unfinished work is failed too (see onAdoption).
    const own = await this.sessions
      .createQueryBuilder()
      .update(Session)
      .set({
        ...cleared,
        desiredState: () => `CASE WHEN "desiredState" = 'deleting-stopped' THEN 'stopped' ELSE "desiredState" END`,
      })
      .where('id = :id', { id: sessionId })
      .andWhere('"nodeId" = :me', { me: this.nodeId })
      .execute();
    if ((own.affected ?? 0) > 0) return;
    await this.withAdoption(async (sessions, manager) => {
      const lapsedQuery = sessions
        .createQueryBuilder()
        .update(Session)
        .set(cleared)
        .where('id = :id', { id: sessionId });
      if (this.isPostgres) {
        lapsedQuery.andWhere(`"nodeId" IS NOT NULL AND "nodeId" <> :me AND "leaseExpiresAt" < ${PG_NOW_UTC}`, {
          me: this.nodeId,
        });
      } else {
        lapsedQuery.andWhere('"nodeId" IS NOT NULL AND "nodeId" <> :me AND "leaseExpiresAt" < :now', {
          me: this.nodeId,
          now: leaseParam(now),
        });
      }
      const lapsed = await lapsedQuery
        .andWhere('("desiredState" IS NULL OR "desiredState" NOT IN (:...deleting))', {
          deleting: ['deleting', 'deleting-stopped'],
        })
        .execute();
      if ((lapsed.affected ?? 0) > 0) await this.followAdoption(sessionId, manager);
    });
  }

  /**
   * Make the claims of these sessions that begin from now on wait for `release` (see claim()), and answer it once they
   * no longer do. Called in the step that begins the release, so no claim can begin between the two.
   */
  private async whileReleasing(ids: string[], release: Promise<unknown>): Promise<void> {
    const ended = release.then(
      () => undefined,
      () => undefined,
    );
    const tails = ids.map(id => {
      // After the release still in flight, if any: a claim waits for all of them.
      const tail: Promise<void> = Promise.all([this.releasing.get(id), ended]).then(() => {
        if (this.releasing.get(id) === tail) this.releasing.delete(id);
      });
      this.releasing.set(id, tail);
      return tail;
    });
    await Promise.all(tails);
    await release;
  }

  /**
   * End this process's claim on a session whose row has just been removed, without touching the database. Left in
   * place, the next renew() reads the missing row as a claim a peer took and reports a loss that never happened.
   * Only the claim `ownsClaim` captured is ended: one a later claim of the same id replaced stays.
   */
  forget(sessionId: string, ownsClaim?: () => boolean): void {
    if (ownsClaim && !ownsClaim()) return;
    this.owned.delete(sessionId);
    this.claimGen.delete(sessionId);
    this.leaseLost.delete(sessionId);
  }

  /**
   * Release everything this process holds, on the way down, except `keep`: claims whose engine may
   * still be alive. Those are left to lapse, since the heartbeat has stopped.
   */
  async releaseAll(keep: Iterable<string> = []): Promise<void> {
    const kept = new Set(keep);
    const ids = [...this.owned].filter(id => !kept.has(id));
    for (const id of ids) {
      this.owned.delete(id);
      this.claimGen.delete(id);
    }
    if (ids.length === 0) return;
    const cleared = this.sessions
      .createQueryBuilder()
      .update(Session)
      .set({ nodeId: null, claimedAt: null, leaseExpiresAt: null, nodeUrl: null })
      .where({ id: In(ids), nodeId: this.nodeId })
      .execute();
    await this.whileReleasing(ids, cleared);
    this.logger.log(`Released ${ids.length} session claim(s) on shutdown`, { nodeId: this.nodeId });
  }

  /** Begin renewing this process's leases. Idempotent. */
  startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      void this.renew();
    }, this.heartbeatMs);
    // Never hold the process open: a lease that stops being renewed is exactly what shutdown means.
    this.heartbeat.unref?.();
  }

  stopHeartbeat(): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  /**
   * Register what to do about a session this process has lost.
   *
   * Losing a lease is not an abstract bookkeeping event: a peer is now free to claim the session,
   * and if this process keeps its engine running there are two engines on one WhatsApp account —
   * the exact outcome the claim exists to prevent. The handler is how the engine gets torn down.
   */
  onLeaseLoss(handler: (sessionIds: string[]) => Promise<void> | void): void {
    this.onLeaseLost = handler;
  }

  /**
   * Register what to do when this process takes a session over from a node whose lease lapsed, by
   * claiming it (an explicit start, boot auto-start, the takeover sweep, a delete) or by releasing
   * that node's claim (a stop of such a session). Whatever that node left unfinished for the
   * session can no longer finish there. A session its holder released is not taken over: that holder
   * may still be finishing its own work. With a detached handler (not `transactional`), two overlapping
   * claims that both read the lapsed holder can each follow the takeover up, so it must be safe to run twice.
   */
  onAdoption(handler: (sessionId: string, manager?: EntityManager) => Promise<unknown>, transactional = false): void {
    this.onAdopted = { run: handler, transactional };
  }

  /** SQL adoption cleanup shares the ownership transition; arbitrary follow-ups remain detached. */
  private async withAdoption<T>(
    work: (sessions: Repository<Session>, manager?: EntityManager) => Promise<T>,
  ): Promise<T> {
    if (!this.onAdopted?.transactional) return work(this.sessions);
    const dataSource = this.sessions.manager.connection;
    if (!(await awaitNoOpenTransaction(dataSource))) throw new Error('Another database transaction stayed open');
    return dataSource.transaction(manager => work(manager.getRepository(Session), manager));
  }

  /** Share the restore lock of a PostgreSQL database in the transaction of `manager`; false while a restore runs. */
  private async shareRestore(manager: EntityManager): Promise<boolean> {
    if (!this.isPostgres) return true;
    const query = (sql: string, parameters: unknown[]): Promise<unknown> => manager.query(sql, parameters);
    return shareRestoreLock(query, this.sessions.manager.connection.options);
  }

  /** Isolate SQL errors where they abort the transaction, while keeping successful ownership changes. */
  private async followAdoption(sessionId: string, manager?: EntityManager): Promise<void> {
    const handler = this.onAdopted;
    if (!handler) return;
    // The cleanup writes rows a PostgreSQL restore removes before sessions, while this transaction holds the session
    // row: a takeover is refused while a restore runs, rather than let either wait for the other.
    if (manager && handler.transactional && !(await this.shareRestore(manager))) {
      throw new ServiceUnavailableException(
        `Session ${sessionId} was not taken over: a restore of the database is running. Retry once it has ended.`,
      );
    }
    const failed = (error: unknown): void => {
      this.logger.warn('Session adoption follow-up failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    };
    if (manager && handler.transactional) {
      if (SHARED_CONNECTION_DIALECTS.has(manager.connection.options.type)) {
        // SQLite statement errors keep the transaction usable. Rolling back a savepoint would also
        // undo unrelated writes that used this shared connection while cleanup awaited its queries.
        try {
          await handler.run(sessionId, manager);
        } catch (error) {
          failed(error);
        }
      } else {
        await manager.transaction(nested => handler.run(sessionId, nested)).catch(failed);
      }
    } else {
      void Promise.resolve()
        .then(() => handler.run(sessionId))
        .catch(failed);
    }
  }

  /**
   * Tell renew() that "this node no longer holds the row" is currently uninformative, and get back
   * the release. Held by a replace-all data import across its whole transaction.
   *
   * Why it is needed: on SQLite every TypeORM query runner shares ONE connection, so a heartbeat
   * tick can execute INSIDE the import's open transaction, after its DELETE and before its
   * re-inserts commit, and see no rows at all. Concluding loss there tears down engines that never
   * stopped — and does so even when the import later rolls back and every row comes straight back.
   *
   * Returns a release rather than exposing a resume(), so the count cannot be unbalanced by a caller
   * that forgets which spans it opened; releasing the same token twice is a no-op.
   */
  suspendLossDetection(): () => void {
    this.lossDetectionSuspended++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.lossDetectionSuspended--;
    };
  }

  /**
   * Register the probe renew() consults before extending a lease. Wired by SessionService to the
   * engine lifecycle (engine registered, start in flight, reconnect pending, or delete in flight).
   * Optional like the lease-loss handler: without it every held claim renews unconditionally.
   */
  setEngineLiveness(probe: (sessionId: string) => boolean): void {
    this.engineLiveness = probe;
  }

  /**
   * Push every held lease out by another TTL, and find out whether any were lost.
   *
   * A lease can lapse while this process is perfectly healthy — a slow query or a long pause is
   * enough — after which a peer may legitimately take the session. Renewal is therefore also the
   * moment to notice, because it is the only regular contact with the row.
   */
  private renewDbInFlight?: Promise<unknown>;
  private renewCycleQueued?: Promise<void>;

  renew(): Promise<void> {
    if (!this.renewDbInFlight && !this.renewCycleQueued) {
      return this.launchRenewCycle();
    }
    if (!this.renewCycleQueued) {
      // Chain strictly onto the active DB pass (not its onLeaseLost teardown) so a slow engine
      // teardown never stalls a subsequent claim reconciliation or heartbeat renewal.
      const waitForDb = this.renewDbInFlight ?? Promise.resolve();
      const queued = waitForDb
        .catch(() => undefined)
        .then(() => {
          if (this.renewCycleQueued === queued) this.renewCycleQueued = undefined;
          return this.launchRenewCycle();
        });
      this.renewCycleQueued = queued;
    }
    return this.renewCycleQueued;
  }

  private launchRenewCycle(): Promise<void> {
    const dbPass = this.runDbRenewPass().finally(() => {
      if (this.renewDbInFlight === dbPass) this.renewDbInFlight = undefined;
    });
    this.renewDbInFlight = dbPass;
    return dbPass.then(lost => (lost.length > 0 ? this.dispatchLeaseLost(lost) : undefined));
  }

  private async runDbRenewPass(): Promise<string[]> {
    const held = [...this.owned];
    const heldGen = new Map(held.map(id => [id, this.claimGen.get(id)]));

    // Only claims that still cover something alive on this process are pushed out. A claim whose
    // engine is gone (a failed start, an exhausted reconnect) must be allowed to lapse — renewing
    // it unconditionally pinned such sessions to this node forever: unstartable on any peer and
    // invisible to the takeover sweep, which only sees lapsed leases. The id stays in `owned` so
    // the loss is still noticed below once a peer actually takes the row.
    const live = this.engineLiveness ? held.filter(id => this.engineLiveness!(id)) : held;

    let kept: Set<string>;
    try {
      const usePgClock = this.isPostgres;
      // Read BEFORE this tick's own write, so a lease another process renewed under this nodeId is
      // still visible. Runs even when nothing is held: a twin that never claimed must notice too.
      // On PostgreSQL, filter liveness against the DB clock so noteForeignRenewals compares DB
      // timestamps only and stays immune to app/DB clock skew.
      const mineQuery = this.sessions
        .createQueryBuilder('s')
        .select(['s.id', 's.leaseExpiresAt'])
        .where('s.nodeId = :me', { me: this.nodeId });
      if (usePgClock) {
        mineQuery.andWhere(`s."leaseExpiresAt" > ${PG_NOW_UTC}`);
      }
      const mine = await mineQuery.getMany();
      this.noteForeignRenewals(mine, !usePgClock);
      if (held.length === 0) return [];
      if (live.length > 0) {
        if (usePgClock) {
          const updated = await this.sessions
            .createQueryBuilder()
            .update(Session)
            .set({ leaseExpiresAt: () => PG_EXPIRY_UTC })
            .where('id IN (:...ids)', { ids: live })
            .andWhere('"nodeId" = :me', { me: this.nodeId })
            .setParameter('ttlMs', this.leaseTtlMs)
            .returning('"id", "leaseExpiresAt"')
            .execute();
          for (const row of returnedLeaseRows(updated.raw)) {
            this.lastSeenLease.set(row.id, row.leaseExpiresAt);
          }
        } else {
          const leaseExpiresAt = new Date(Date.now() + this.leaseTtlMs);
          await this.sessions
            .createQueryBuilder()
            .update(Session)
            .set({ leaseExpiresAt })
            .where({ id: In(live), nodeId: this.nodeId })
            .execute();
          for (const id of live) this.lastSeenLease.set(id, leaseExpiresAt.getTime());
        }
      }
      const rows = await this.sessions.find({ where: { id: In(held), nodeId: this.nodeId }, select: { id: true } });
      kept = new Set(rows.map(row => row.id));
    } catch (error) {
      // A failed renewal is survivable — the next tick tries again, and the TTL is long enough to
      // absorb a transient database blip. Crucially it must NOT be read as having lost anything:
      // concluding loss from a failed query would tear down every healthy engine on this node the
      // first time the database hiccuped, which is far worse than a late renewal.
      this.logger.warn('Failed to renew session leases', {
        nodeId: this.nodeId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }

    // Re-checked HERE, after the queries above rather than only at entry: the tick this protects
    // against is precisely one that was already in flight when the import took the token, so an
    // entry-only check would let it through. Renewing was harmless; concluding loss is not.
    if (this.lossDetectionSuspended > 0) return [];

    // Only a claim this tick actually read can be lost. One released during the queries (a stop) is
    // gone on purpose, and one released and claimed again (a stop, then a start) may have been read
    // in between: neither was taken by a peer.
    const lost = held.filter(id => !kept.has(id) && this.owned.has(id) && this.claimGen.get(id) === heldGen.get(id));
    if (lost.length === 0) return [];
    for (const id of lost) {
      this.owned.delete(id);
      this.claimGen.delete(id);
      this.markLeaseLost(id);
    }
    this.logger.warn(`Lost the claim on ${lost.length} session(s); another node now holds them`, {
      nodeId: this.nodeId,
      sessionIds: lost,
    });
    return lost;
  }

  private async dispatchLeaseLost(lost: string[]): Promise<void> {
    try {
      await this.onLeaseLost?.(lost);
    } catch (error) {
      // Renewal is driven by an interval, so a throwing handler would surface as an unhandled
      // rejection and could stop the loop entirely. The sessions are already out of `owned`, so the
      // bookkeeping is consistent either way — what a failure here means is that an engine may
      // still be running for a session this node no longer owns, which is worth an error rather
      // than a crash.
      this.logger.error('Failed to release engines for lost sessions', error instanceof Error ? error.stack : '', {
        nodeId: this.nodeId,
        sessionIds: lost,
      });
    }
  }

  /**
   * Notice another process renewing leases under this nodeId. A lease expiry that changed without
   * this process writing it, on two consecutive ticks, can only be a live twin: it renews every
   * heartbeat. A one-off change (a data import carrying leases forward, a claim racing a renewal)
   * resets on the next tick, and a previous incarnation's lapsed or static lease never changes.
   * Reported once per process. Detection only: nothing is refused on it.
   */
  private noteForeignRenewals(rows: Array<Pick<Session, 'id' | 'leaseExpiresAt'>>, checkLocalExpiry = true): void {
    if (this.lossDetectionSuspended > 0) {
      // An import is rewriting the table under this tick; start over once it is done.
      this.lastSeenLease.clear();
      this.foreignStreak.clear();
      return;
    }
    const now = checkLocalExpiry ? Date.now() : Number.NEGATIVE_INFINITY;
    const seen = new Set<string>();
    const flagged: string[] = [];
    for (const row of rows) {
      const at = row.leaseExpiresAt?.getTime();
      if (at === undefined || (checkLocalExpiry && at <= now)) continue;
      seen.add(row.id);
      const prev = this.lastSeenLease.get(row.id);
      const streak = prev !== undefined && prev !== at ? (this.foreignStreak.get(row.id) ?? 0) + 1 : 0;
      this.foreignStreak.set(row.id, streak);
      this.lastSeenLease.set(row.id, at);
      if (streak >= 2) flagged.push(row.id);
    }
    for (const id of [...this.lastSeenLease.keys()]) {
      if (seen.has(id)) continue;
      this.lastSeenLease.delete(id);
      this.foreignStreak.delete(id);
    }
    if (flagged.length === 0 || this.duplicateReported) return;
    this.duplicateReported = true;
    this.logger.error(
      'Another process is renewing session leases under this NODE_ID; set a unique NODE_ID per process',
      undefined,
      { action: 'duplicate_node_id', nodeId: this.nodeId, sessionIds: flagged },
    );
  }

  /**
   * Sessions another node held whose lease has lapsed — a crashed peer, or this node's own
   * previous identity after a container recreate (the default nodeId is the hostname, which a
   * recreate changes). These are the adoptable orphans the takeover sweep starts here; a
   * deliberately released session (stop, graceful shutdown) has `nodeId` NULL and is not one.
   */
  async lapsedHeldByOthers(now?: Date): Promise<Session[]> {
    const query = this.sessions
      .createQueryBuilder('session')
      .where('"nodeId" IS NOT NULL AND "nodeId" <> :me', { me: this.nodeId });
    if (this.isPostgres && now === undefined) {
      query.andWhere(`"leaseExpiresAt" < ${PG_NOW_UTC}`);
    } else {
      query.andWhere('"leaseExpiresAt" < :now', { now: leaseParam(now ?? new Date()) });
    }
    return query.getMany();
  }

  /**
   * Whether ONE session is held by another node on a live lease.
   *
   * The scoped counterpart of {@link heldByOtherNodes}, for the lifecycle verbs that act on a single
   * id: they only need this answer, and scanning every claim to get it would grow with the whole
   * deployment. A LAPSED foreign claim reads false — the holder may be gone, and taking over is
   * exactly what the claim rule allows.
   */
  async isHeldByOtherNode(sessionId: string, now?: Date): Promise<boolean> {
    const query = this.sessions
      .createQueryBuilder('session')
      .where('id = :id', { id: sessionId })
      .andWhere('"nodeId" IS NOT NULL AND "nodeId" <> :me', { me: this.nodeId });
    if (this.isPostgres && now === undefined) {
      query.andWhere(`"leaseExpiresAt" > ${PG_NOW_UTC}`);
    } else {
      query.andWhere('"leaseExpiresAt" > :now', { now: leaseParam(now ?? new Date()) });
    }
    return (await query.getCount()) > 0;
  }

  /**
   * Whether the row of a session names another node or none: this node's claim on it is gone, whether {@link renew} has
   * noticed that yet or not, and whether the node that took it over still runs.
   */
  isClaimGone(sessionId: string): Promise<boolean> {
    return this.sessions.exists({
      where: [
        { id: sessionId, nodeId: IsNull() },
        { id: sessionId, nodeId: Not(this.nodeId) },
      ],
    });
  }

  /**
   * Look up a session's current live owner, evaluating lease liveness against the PostgreSQL DB
   * clock when running on Postgres (and the process clock on SQLite). Returns null when the row
   * is missing, unowned, or its lease has expired.
   */
  async findLiveOwner(
    sessionId: string,
  ): Promise<Pick<Session, 'id' | 'nodeId' | 'nodeUrl' | 'leaseExpiresAt'> | null> {
    let owner: Pick<Session, 'id' | 'nodeId' | 'nodeUrl' | 'leaseExpiresAt'> | null;
    if (this.isPostgres) {
      owner = await this.sessions.findOne({
        where: {
          id: sessionId,
          nodeId: Not(IsNull()),
          leaseExpiresAt: Raw(alias => `${alias} > ${PG_NOW_UTC}`),
        },
        select: { id: true, nodeId: true, nodeUrl: true, leaseExpiresAt: true },
      });
    } else {
      owner = await this.sessions.findOne({
        where: { id: sessionId },
        select: { id: true, nodeId: true, nodeUrl: true, leaseExpiresAt: true },
      });
      if (!owner?.nodeId || owner.leaseExpiresAt == null || owner.leaseExpiresAt <= new Date()) {
        return null;
      }
    }
    if (owner?.nodeUrl) {
      owner.nodeUrl = normalizeNodeUrl(owner.nodeUrl);
    }
    return owner;
  }

  /**
   * Look up which node holds a session's stored auth credentials, used to route stopped/unowned
   * start and delete requests to the pairing node's volume.
   */
  async findPairedNode(
    sessionId: string,
  ): Promise<Pick<
    Session,
    'id' | 'pairedNodeId' | 'pairedNodeUrl' | 'pairedCredential' | 'pairedCredentialAt' | 'connectedAt'
  > | null> {
    const row = await this.sessions.findOne({
      where: { id: sessionId, phone: Not(IsNull()) },
      select: {
        id: true,
        pairedNodeId: true,
        pairedNodeUrl: true,
        pairedCredential: true,
        pairedCredentialAt: true,
        connectedAt: true,
      },
    });
    if (!row?.pairedNodeId) return null;
    if (row.pairedNodeUrl) row.pairedNodeUrl = normalizeNodeUrl(row.pairedNodeUrl);
    return row;
  }

  /** Whether a linked row's credentials are this node's to hold. Without NODE_URL no peer can hold them. */
  ownsPairing(row: Pick<Session, 'pairedNodeId'>): boolean {
    return !this.nodeUrl || row.pairedNodeId === this.nodeId;
  }

  /**
   * True when the row still exists, carries no stop/delete desiredState, and is held by THIS node
   * on a live lease (evaluated on the DB clock on PostgreSQL).
   */
  async hasLiveOwnClaim(sessionId: string): Promise<boolean> {
    if (this.isPostgres) {
      const session = await this.sessions.findOne({
        where: {
          id: sessionId,
          desiredState: IsNull(),
          nodeId: this.nodeId,
          leaseExpiresAt: Raw(alias => `${alias} > ${PG_NOW_UTC}`),
        },
        select: { id: true },
      });
      return session != null;
    }
    const session = await this.sessions.findOne({
      where: { id: sessionId },
      select: { id: true, desiredState: true, nodeId: true, leaseExpiresAt: true },
    });
    return (
      session != null &&
      !session.desiredState &&
      session.nodeId === this.nodeId &&
      session.leaseExpiresAt != null &&
      session.leaseExpiresAt > new Date()
    );
  }

  /**
   * Conditionally extend this node's own lapsed lease when no peer has taken over and no stop or
   * delete record stands (`nodeId = me AND desiredState IS NULL AND leaseExpiresAt IS NOT NULL`).
   * Returns true when the conditional UPDATE matched and renewed the lease, false when ownership,
   * lease presence, or desiredState changed (or this process no longer holds the session in memory).
   */
  async renewOwnClaimIfUncontested(sessionId: string): Promise<boolean> {
    if (!this.owned.has(sessionId)) return false;
    const generation = this.claimGen.get(sessionId);
    if (generation === undefined) return false;
    if (this.isPostgres) {
      const updated = await this.sessions
        .createQueryBuilder()
        .update(Session)
        .set({ leaseExpiresAt: () => PG_EXPIRY_UTC })
        .where('id = :id', { id: sessionId })
        .andWhere('"nodeId" = :me', { me: this.nodeId })
        .andWhere('"desiredState" IS NULL')
        .andWhere('"leaseExpiresAt" IS NOT NULL')
        .setParameter('ttlMs', this.leaseTtlMs)
        .returning('"id", "leaseExpiresAt"')
        .execute();
      if ((updated.affected ?? 0) !== 1) return false;
      if (!this.owned.has(sessionId) || this.claimGen.get(sessionId) !== generation) return false;
      const returned = returnedLeaseRows(updated.raw)[0]?.leaseExpiresAt;
      if (returned !== undefined) this.lastSeenLease.set(sessionId, returned);
      else this.lastSeenLease.delete(sessionId);
      return true;
    }
    const leaseExpiresAt = new Date(Date.now() + this.leaseTtlMs);
    const { affected } = await this.sessions.update(
      { id: sessionId, nodeId: this.nodeId, desiredState: IsNull(), leaseExpiresAt: Not(IsNull()) },
      { leaseExpiresAt },
    );
    if (affected !== 1) return false;
    if (!this.owned.has(sessionId) || this.claimGen.get(sessionId) !== generation) return false;
    this.lastSeenLease.set(sessionId, leaseExpiresAt.getTime());
    return true;
  }

  /**
   * Where-clause operator matching rows whose lease expired more than `graceMs` ago.
   * Uses PostgreSQL DB clock on Postgres and `LessThan(goneBefore)` on SQLite.
   */
  expiredBeforeOperator(goneBefore: Date, graceMs?: number): FindOperator<Date> {
    if (this.isPostgres) {
      const effectiveGraceMs = Math.max(0, Math.trunc(graceMs ?? Date.now() - goneBefore.getTime()));
      return Raw(alias => `${alias} < (${PG_NOW_UTC} - (:graceMs * interval '1 millisecond'))`, {
        graceMs: effectiveGraceMs,
      }) as FindOperator<Date>;
    }
    return LessThan(goneBefore);
  }

  /**
   * Current UTC timestamp from PostgreSQL's database clock (`clock_timestamp() AT TIME ZONE 'UTC'`),
   * or the local process clock on SQLite. Used when answering read-time liveness checks
   * (`engineLoaded`) against already-loaded rows so list/get responses agree with DB-clock
   * routing predicates under node-to-DB clock skew.
   */
  async getDbNow(): Promise<Date> {
    if (!this.isPostgres) return new Date();
    const rows = await this.sessions.manager.query<Array<{ now?: unknown }>>(`SELECT ${PG_NOW_UTC} AS now`);
    const ms = toEpochMs(rows[0]?.now);
    return ms !== undefined ? new Date(ms) : new Date();
  }

  /** {@link isHeldByOtherNode} for a row already loaded, so a list can answer it without a query per row. */
  heldByOtherLiveNode(session: Pick<Session, 'nodeId' | 'leaseExpiresAt'>, now = new Date()): boolean {
    return (
      session.nodeId != null &&
      session.nodeId !== this.nodeId &&
      session.leaseExpiresAt != null &&
      session.leaseExpiresAt > now
    );
  }

  /**
   * Session ids another node currently holds on a live lease.
   *
   * For operations that can only act on this process's own engines and would otherwise report
   * success over work they never touched.
   */
  async heldByOtherNodes(now?: Date): Promise<string[]> {
    const query = this.sessions
      .createQueryBuilder('session')
      .select('session.id', 'id')
      .where('"nodeId" IS NOT NULL AND "nodeId" <> :me', { me: this.nodeId });
    if (this.isPostgres && now === undefined) {
      query.andWhere(`"leaseExpiresAt" > ${PG_NOW_UTC}`);
    } else {
      query.andWhere('"leaseExpiresAt" > :now', { now: leaseParam(now ?? new Date()) });
    }
    const rows = await query.getRawMany<{ id: string }>();
    return rows.map(row => row.id);
  }

  /** Test seam: what this process currently believes it holds. */
  ownedIds(): string[] {
    return [...this.owned];
  }

  /** Capture this ownership, including a loss and reacquisition under the same node id. */
  captureClaim(sessionId: string): () => boolean {
    const generation = this.claimGen.get(sessionId);
    return () => generation !== undefined && this.owned.has(sessionId) && this.claimGen.get(sessionId) === generation;
  }

  /**
   * Does THIS process still hold `sessionId`? Synchronous and in-memory on purpose.
   *
   * Callers are engine callbacks on the hot path that must not introduce an await: an extra
   * suspension point there would re-open the very retirement race the surrounding `isLiveEngine`
   * fence closes. The in-memory set is also the right authority here — it is what `renew()` clears
   * the moment it observes the claim is gone, which is exactly the transition this answers.
   *
   * The two fences are orthogonal and both are needed. `isLiveEngine` asks "is this engine object
   * still the registered one" (generation safety, local); this asks "may this node still speak for
   * the session at all" (ownership, cluster-wide). Between losing a lease and finishing the teardown
   * the heartbeat schedules, the first is still true while the second is already false.
   */
  owns(sessionId: string): boolean {
    return this.owned.has(sessionId);
  }

  /**
   * Whether this process involuntarily lost its lease on `sessionId` and has not reclaimed it
   * since. Distinct from a voluntary `release()` (stop/forceKill/shutdown), which leaves this
   * false so local kept changes can still flush unless another node claims the session.
   */
  hasLostLease(sessionId: string): boolean {
    if (!this.leaseLost.has(sessionId)) return false;
    // Refresh insertion order so sessions still actively queried are not evicted before stale ones.
    this.leaseLost.delete(sessionId);
    this.leaseLost.add(sessionId);
    return true;
  }

  private markLeaseLost(sessionId: string): void {
    this.leaseLost.delete(sessionId);
    this.leaseLost.add(sessionId);
    while (this.leaseLost.size > MAX_LEASE_LOST_TRACKED) {
      const oldest = this.leaseLost.values().next().value;
      if (oldest === undefined) break;
      this.leaseLost.delete(oldest);
    }
  }
}

/**
 * "May this node write for `sessionId`?" with the no-ownership case decided in one place.
 *
 * Exported as a function rather than inlined at the call sites because the DEFAULT is the part that
 * carries the risk. Note what it does NOT mean: SessionOwnershipService is an unconditional provider
 * in SessionModule, so a running gateway ALWAYS has one and this fence is live in single-node
 * deployments too — every started session is claimed there, so `owns()` answers truthfully. The TRUE
 * default therefore serves direct-construction specs, not production. Inverting it would silence
 * every engine-driven status write everywhere instead of fencing a few — a far worse failure than
 * the one the fence exists to prevent, and invisible without a test that pins the default.
 */
export const nodeOwnsSession = (
  ownership: Pick<SessionOwnershipService, 'owns'> | undefined,
  sessionId: string,
): boolean => !ownership || ownership.owns(sessionId);

/**
 * Whether this node may flush a deferred recovery change for `sessionId`: true when no ownership
 * service is wired or this node holds the session in memory; false after an involuntary lease loss
 * (or on minimal ownership stubs without `isHeldByOtherNode`); otherwise checks the database to
 * ensure no other node currently holds a live lease (propagating DB failures so recovery retries).
 */
export async function nodeOwnsOrUncontested(
  ownership: Partial<Pick<SessionOwnershipService, 'owns' | 'hasLostLease' | 'isHeldByOtherNode'>> | undefined,
  sessionId: string,
): Promise<boolean> {
  if (!ownership || ownership.owns?.(sessionId)) return true;
  if (ownership.hasLostLease?.(sessionId)) return false;
  if (typeof ownership.isHeldByOtherNode !== 'function') return false;
  return !(await ownership.isHeldByOtherNode(sessionId));
}
