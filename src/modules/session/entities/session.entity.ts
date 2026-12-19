import { Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn } from 'typeorm';
import { DateTransformer } from '../../../common/transformers/date.transformer';
import { jsonColumnType, dateColumnType } from '../../../common/utils/column-types';
import type { AccountRestriction } from '../../../engine/interfaces/whatsapp-engine.interface';
import { SESSION_PUSH_NAME_MAX_LENGTH, SessionPushNameTransformer } from '../push-name.util';

export enum SessionStatus {
  CREATED = 'created',
  INITIALIZING = 'initializing',
  QR_READY = 'qr_ready',
  AUTHENTICATING = 'authenticating',
  READY = 'ready',
  DISCONNECTED = 'disconnected',
  ACTION_REQUIRED = 'action_required',
  FAILED = 'failed',
}

/**
 * Statuses that assert an engine is running somewhere. The boot reset clears them for every row this
 * node may claim; markLapsedDisconnected clears them for a row whose holder never came back, a
 * QR_READY row only while it has no phone. FAILED and CREATED stay out of both: an operator has to
 * see them.
 */
export const ACTIVE_STATUSES = [
  SessionStatus.READY,
  SessionStatus.INITIALIZING,
  SessionStatus.QR_READY,
  SessionStatus.AUTHENTICATING,
  SessionStatus.ACTION_REQUIRED,
];

@Entity('sessions')
export class Session {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 100, unique: true })
  name!: string;

  @Column({
    type: 'varchar',
    length: 50,
    default: SessionStatus.CREATED,
  })
  status!: SessionStatus;

  @Column({ type: 'varchar', length: 20, nullable: true })
  phone!: string | null;

  @Column({
    type: 'varchar',
    length: SESSION_PUSH_NAME_MAX_LENGTH,
    nullable: true,
    transformer: SessionPushNameTransformer,
  })
  pushName!: string | null;

  @Column({ type: jsonColumnType(), default: '{}' })
  config!: Record<string, unknown>;

  // Phase 3: Proxy per session
  @Column({ type: 'varchar', length: 255, nullable: true })
  proxyUrl!: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  proxyType!: 'http' | 'https' | 'socks4' | 'socks5' | null;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  connectedAt!: Date | null;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  lastActiveAt!: Date | null;

  /**
   * Which process currently hosts this session's engine, or NULL when nobody does.
   *
   * A session's engine lives in exactly one process. Recording the owner is what lets a booting
   * process tell "my own leftovers, which really are dead" from "another process's live session",
   * which it previously could not and so reset both.
   */
  @Column({ type: 'varchar', length: 190, nullable: true })
  nodeId!: string | null;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  claimedAt!: Date | null;

  /**
   * Where the owning node answers HTTP, so a peer can forward a request it cannot serve (the
   * engine lives with the owner). Written at claim time from NODE_URL; null when the operator has
   * not configured routing — a peer then answers 409 instead of forwarding.
   */
  @Column({ type: 'varchar', length: 2048, nullable: true })
  nodeUrl!: string | null;

  /**
   * When the claim above stops being honoured. A process that dies without releasing leaves a row
   * pointing at an owner that is gone, so the claim expires rather than requiring a clean shutdown
   * to recover; a running owner keeps extending it.
   */
  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  leaseExpiresAt!: Date | null;

  /**
   * Operator intent, server-owned and not part of any session response (only the export-data
   * backup carries it): 'stopped' once POST /stop or POST /force-kill took the session down, and
   * 'deleting' while a DELETE runs (kept if it fails part-way), or 'deleting-stopped' when an
   * independent stop also stands during that delete. All are cleared by an explicit
   * POST /start. Boot auto-start and takeover skip a row holding any of them, so a deliberate stop
   * survives a restart. NULL (every row that predates the column) means eligible, as before.
   */
  @Column({ type: 'varchar', length: 20, nullable: true })
  desiredState!: 'stopped' | 'deleting' | 'deleting-stopped' | null;

  /**
   * Node that holds this session's persisted WhatsApp auth credentials on its local volume.
   * Written when the session reaches READY and cleared on logout or terminal unlink. Peers whose
   * volume lacks the credentials use this to refuse accidental QR hijacks and to route explicit
   * start/delete requests to the pairing node.
   */
  @Column({ type: 'varchar', length: 190, nullable: true })
  pairedNodeId!: string | null;

  /**
   * HTTP base URL (from NODE_URL) of `pairedNodeId`, stored alongside it so peers can forward
   * explicit POST /start and DELETE requests for a stopped or unowned session to the node whose
   * volume holds its credentials.
   */
  @Column({ type: 'varchar', length: 2048, nullable: true })
  pairedNodeUrl!: string | null;

  /**
   * SHA-256 hex fingerprint of the active local credential set recorded at `READY`, cleared with
   * `pairedNodeId` on logout, terminal unlink, or relink. Lets nodes with per-pod volumes detect
   * local credentials that were superseded by a later pairing elsewhere.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  pairedCredential!: string | null;

  /**
   * Timestamp from the same `READY` update that wrote `pairedCredential`. The recorded fingerprint
   * is trusted only while `pairedCredentialAt` equals `connectedAt`, so a `READY` from an older
   * release turns the comparison into unknown instead of using a stale fingerprint.
   */
  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  pairedCredentialAt!: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  /**
   * Transient (non-persisted) human-readable reason for the most recent terminal
   * engine failure. Populated at read time from the in-memory error map so the
   * dashboard can explain a FAILED status; intentionally not a column because it
   * is runtime state that resets when the engine re-initializes.
   */
  lastError?: string;

  /**
   * Transient (non-persisted) restriction WhatsApp currently has in force on this session's account,
   * or null when there is none. Populated at read time from SessionRestrictionStore, which explains
   * why it is runtime state rather than a column.
   */
  restriction?: AccountRestriction | null;
}
