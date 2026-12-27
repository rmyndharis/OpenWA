import type { RecoveryLoss, RecoveryRecord } from '../../common/utils/recovery-queue';
import type { IncomingMessage } from '../../engine/interfaces/whatsapp-engine.interface';
import type { StatusUpdate } from '../status-store/entities/status-update.entity';

/** What a kept received row runs, through the projector: its insert, and the log of a loss. */
export interface ReceivedRowSteps {
  /** Insert the row, as a live insert does; true once it is stored (or another writer stored it), throws while refused. */
  store(row: ReceivedRow): Promise<boolean>;
  /** The record left the queue: stored, given up on (`reason`), or forgotten with its session. */
  released(row: ReceivedRow, reason?: RecoveryLoss): void;
}

/**
 * A message the engine delivered whose row the database refused, kept to be inserted once it answers (see
 * RecoveryQueue): the row as the live insert built it, the changes that came while it was in flight folded in. Its
 * announcement went out on its own (live, or kept as a dispatch), so storing it announces nothing but
 * `message:persisted`. A change of the message meanwhile waits for the row instead of reading it absent.
 */
export class ReceivedRow implements RecoveryRecord {
  readonly lane = 'receive' as const;
  private readonly size: number;

  constructor(
    readonly key: string,
    readonly sessionId: string,
    readonly row: Record<string, unknown>,
    /** `outgoing` for an own send composed on another device, whose media is archived only when that is asked. */
    readonly direction: 'incoming' | 'outgoing',
    readonly since: number,
    private readonly steps: ReceivedRowSteps,
  ) {
    this.size = JSON.stringify(row).length;
  }

  bytes(): number {
    return this.size;
  }

  ageCapped(): boolean {
    return true;
  }

  insertsMessages(): boolean {
    return true;
  }

  retry(): Promise<boolean> {
    return this.steps.store(this);
  }

  lost(reason: RecoveryLoss): void {
    this.steps.released(this, reason);
  }

  dropped(): void {
    this.steps.released(this);
  }
}

/** A kept received row as the journal keeps it. */
interface JournaledRow {
  s: string;
  r: Record<string, unknown>;
  d: 'incoming' | 'outgoing';
  t: number;
}

export const journalReceivedRow = (record: ReceivedRow): JournaledRow => ({
  s: record.sessionId,
  r: record.row,
  d: record.direction,
  t: record.since,
});

/** The row a journal entry holds, or undefined for one that holds none. */
export function restoredReceivedRow(
  value: unknown,
): { sessionId: string; row: Record<string, unknown>; direction: 'incoming' | 'outgoing'; since: number } | undefined {
  const v = value as Partial<JournaledRow> | null;
  if (!v || typeof v.s !== 'string' || typeof v.t !== 'number' || typeof v.r !== 'object' || v.r === null) {
    return undefined;
  }
  return { sessionId: v.s, row: v.r, direction: v.d === 'outgoing' ? 'outgoing' : 'incoming', since: v.t };
}

/** How long a message kept because a teardown cut it short stays in the receive lane (seven days). */
export const TEARDOWN_KEPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What a kept inbound message runs, through the projector: its hand-back to the engine, and the log of a loss. */
export interface KeptInboundSteps {
  /** Hand the message back to its session's engine; true once it was read, false while the engine cannot take it. */
  redeliver(kept: KeptInbound): Promise<boolean>;
  released(kept: KeptInbound, reason?: RecoveryLoss): void;
}

/**
 * A message the engine could not read because a stored message it needs (the secret an encrypted edit, reaction, poll
 * vote or RSVP is read with) could not be read, or a received message, edit, reaction, vote, RSVP or revoke a teardown
 * cut short, kept as the engine handed it over to be handed back once the session's engine is ready again (and the
 * database answers), and read then as it would have been on arrival (see InboundRedelivery). Or, as a `copy`, the
 * engine's copy of a message the database refused, holding that secret, to be written back; its target is its own
 * message, so a change of the message waits behind it.
 */
export class KeptInbound implements RecoveryRecord {
  readonly lane = 'receive' as const;
  /** True when restored from the recovery journal after a process restart. */
  restored = false;
  /** Newly ingested status row cached in memory so a retry after a post-ingest check failure still dispatches it. */
  ingestedRow?: StatusUpdate;
  /** User part of the linked phone number that received it, when known; held back if another number runs. */
  account?: string;
  /** True when kept because a teardown cut processing short, or behind such a one (uses the seven-day age bound). */
  keptAtTeardown?: boolean;

  constructor(
    readonly key: string,
    readonly sessionId: string,
    readonly messageId: string,
    readonly raw: string,
    readonly kind: KeptInboundKind,
    /** The message it changes (an edit's, a reaction's, a vote's poll, an RSVP's event), when it names one. */
    readonly targetId: string | undefined,
    readonly since: number,
    private readonly steps: KeptInboundSteps,
  ) {}

  bytes(): number {
    return this.raw.length;
  }

  ageCapped(): boolean {
    // A clear of an unlinked account is kept, however old: the next account would see what it leaves.
    return this.kind !== 'wipe';
  }

  maxAgeMs(): number | undefined {
    return this.keptAtTeardown ? TEARDOWN_KEPT_MAX_AGE_MS : undefined;
  }

  /** The clear of an unlinked account is never given up for count or bytes; there is one per session at most. */
  pinned(): boolean {
    return this.kind === 'wipe';
  }

  /** A received status, media and all, or a chat's flags, goes first once the lane or the byte budget is full. */
  expendable(): boolean {
    return this.kind === 'story' || this.kind === 'chat-state';
  }

  retry(): Promise<boolean> {
    return this.steps.redeliver(this);
  }

  lost(reason: RecoveryLoss): void {
    this.steps.released(this, reason);
  }

  dropped(): void {
    this.steps.released(this);
  }
}

/**
 * What a kept inbound record holds: a message to read again, the engine's copy of a message to write, a change of that
 * copy to apply (a delete, `blank`, an edit, `text`, the removal of a conflicting copy, `remove`, or the server id a
 * channel post was given, `server-id`), the clear of what an unlinked account left (`wipe`), a received status to
 * store (`story`) or remove once its poster deleted it, the replace of a forward placeholder by its send's echo
 * (`forward`), or a chat's pin, mute, archive or deletion mark (`chat-state`).
 */
export type KeptInboundKind =
  | 'message'
  | 'copy'
  | 'blank'
  | 'text'
  | 'remove'
  | 'server-id'
  | 'wipe'
  | 'story'
  | 'story-removal'
  | 'forward'
  | 'chat-state';

/**
 * A record's key: a message by its own id, a copy by its message's, a change of a copy by both. The server id of a
 * channel post is no change a message made, so it has a key of its own: the id of a change is the id of its message, which
 * a sender picks.
 */
export const keptInboundKey = (sessionId: string, id: string, kind: KeptInboundKind, changeId?: string): string =>
  kind === 'message'
    ? `${sessionId}:inbound:${id}`
    : kind === 'copy'
      ? `${sessionId}:copy:${id}`
      : kind === 'wipe'
        ? `${sessionId}:wipe`
        : kind === 'story' || kind === 'story-removal' || kind === 'forward' || kind === 'server-id'
          ? `${sessionId}:${kind}:${id}`
          : kind === 'chat-state'
            ? `${sessionId}:chat-state:${id}:${changeId ?? ''}`
            : `${sessionId}:copy-change:${id}:${changeId ?? ''}`;

/** A kept inbound message as the journal keeps it. */
interface JournaledInbound {
  s: string;
  i: string;
  m: string;
  c?: Exclude<KeptInboundKind, 'message'>;
  g?: string;
  t: number;
  a?: string;
  h?: 1;
}

export const journalKeptInbound = (record: KeptInbound): JournaledInbound => ({
  s: record.sessionId,
  i: record.messageId,
  m: record.raw,
  ...(record.kind === 'message' ? {} : { c: record.kind }),
  ...(record.targetId ? { g: record.targetId } : {}),
  t: record.since,
  ...(record.account ? { a: record.account } : {}),
  ...(record.keptAtTeardown ? { h: 1 as const } : {}),
});

/** The message a journal entry holds, or undefined for one that holds none. */
export function restoredKeptInbound(value: unknown):
  | {
      sessionId: string;
      messageId: string;
      raw: string;
      kind: KeptInboundKind;
      targetId?: string;
      since: number;
      account?: string;
      keptAtTeardown?: boolean;
    }
  | undefined {
  const v = value as Partial<JournaledInbound> | null;
  if (!v || typeof v.s !== 'string' || typeof v.i !== 'string' || typeof v.m !== 'string' || typeof v.t !== 'number') {
    return undefined;
  }
  const targetId = typeof v.g === 'string' ? v.g : undefined;
  const kinds: readonly unknown[] = [
    'copy',
    'blank',
    'text',
    'remove',
    'server-id',
    'wipe',
    'story',
    'story-removal',
    'forward',
    'chat-state',
  ];
  const kind = kinds.includes(v.c) ? (v.c as KeptInboundKind) : 'message';
  const account = typeof v.a === 'string' && v.a.length > 0 ? v.a : undefined;
  const keptAtTeardown = v.h === 1 ? true : undefined;
  return {
    sessionId: v.s,
    messageId: v.i,
    raw: v.m,
    kind,
    targetId,
    since: v.t,
    ...(account ? { account } : {}),
    ...(keptAtTeardown ? { keptAtTeardown } : {}),
  };
}

/** What a kept batch of history messages runs, through the projector: its insert, and the log of a loss. */
export interface KeptHistorySteps {
  /** Store the batch as a history sync stores it, idempotent; throws while the database refuses it. */
  store(kept: KeptHistory): Promise<boolean>;
  released(kept: KeptHistory, reason?: RecoveryLoss): void;
}

/**
 * A batch of history messages the database refused, kept to be stored once it answers, as the history sync would have
 * stored it: what is in the table by then stands. Its lane has a bound of its own, and the batch goes first for bytes,
 * so one sync in an outage pushes nothing else out. A change of one of its messages waits for its row.
 */
export class KeptHistory implements RecoveryRecord {
  readonly lane = 'history' as const;
  private readonly size: number;

  constructor(
    readonly key: string,
    readonly sessionId: string,
    readonly messages: IncomingMessage[],
    readonly since: number,
    private readonly steps: KeptHistorySteps,
  ) {
    this.size = JSON.stringify(messages).length;
  }

  bytes(): number {
    return this.size;
  }

  ageCapped(): boolean {
    return true;
  }

  expendable(): boolean {
    return true;
  }

  insertsMessages(): boolean {
    return true;
  }

  retry(): Promise<boolean> {
    return this.steps.store(this);
  }

  lost(reason: RecoveryLoss): void {
    this.steps.released(this, reason);
  }

  dropped(): void {
    this.steps.released(this);
  }
}

/** A kept batch of history messages as the journal keeps it. */
export const journalKeptHistory = (record: KeptHistory): { s: string; m: IncomingMessage[]; t: number } => ({
  s: record.sessionId,
  m: record.messages,
  t: record.since,
});

/** The batch a journal entry holds, or undefined for one that holds none. */
export function restoredKeptHistory(
  value: unknown,
): { sessionId: string; messages: IncomingMessage[]; since: number } | undefined {
  const v = value as { s?: unknown; m?: unknown; t?: unknown } | null;
  if (!v || typeof v.s !== 'string' || !Array.isArray(v.m) || typeof v.t !== 'number') return undefined;
  return { sessionId: v.s, messages: v.m as IncomingMessage[], since: v.t };
}
