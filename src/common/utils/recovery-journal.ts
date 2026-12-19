import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  chmodSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { createLogger } from '../services/logger.service';

/**
 * What the journal keeps: the recovery queue's lanes, the copies of queued deliveries with no outbox row, and the rows
 * a chat purge removed whose `message:deleted` is not handed to every plugin yet.
 */
export type JournalLane =
  'session' | 'send' | 'receive' | 'history' | 'change' | 'purge' | 'dispatch' | 'spelling' | 'copy' | 'deletion';
const JOURNAL_LANES: readonly JournalLane[] = [
  'session',
  'send',
  'receive',
  'history',
  'change',
  'purge',
  'dispatch',
  'spelling',
  'copy',
  'deletion',
];

interface JournalLine<L extends string = JournalLane> {
  l: L;
  k: string;
  /** What is kept under the key; absent on the line that says it left. */
  v?: unknown;
}

/** A line of the journal's shape, of a lane this build keeps or of one a newer build added. */
const isJournalLine = (line: unknown): line is JournalLine<string> => {
  const l = line as { l?: unknown; k?: unknown } | null;
  return typeof l === 'object' && l !== null && typeof l.l === 'string' && typeof l.k === 'string';
};

const isKnownLane = (line: JournalLine<string>): line is JournalLine => JOURNAL_LANES.includes(line.l as JournalLane);

/** The journal's file: RECOVERY_JOURNAL_PATH, else beside the other data under ./data. */
export function resolveRecoveryJournalPath(): string {
  return process.env.RECOVERY_JOURNAL_PATH?.trim() || './data/recovery-journal.jsonl';
}

/** Past this much more than what is kept, the file is written again with only what is kept. */
const COMPACT_SLACK = 1024 * 1024;
const WARN_EVERY_MS = 60_000;

/**
 * What this process keeps (what the database refused: the recovery queue's records, the copies of queued deliveries
 * whose outbox rows were never written; and the deletions a chat purge has not handed to every plugin yet), on disk so
 * a restart or a crash finds it again: a JSON line per record kept or changed and one per record that left, each
 * fsynced; the last line of a key wins. A file is written only while something is kept, emptied once nothing is, and
 * written again with only what is kept when it loads and when it has grown well past that. A line that cannot be read
 * (a torn last line) is skipped with a log. A write that fails is logged and empties the file: what is kept stays in
 * memory only, and the file never holds an older state than memory. One process owns the file.
 */
export class RecoveryJournal {
  private readonly logger = createLogger('RecoveryJournal');
  private fd?: number;
  // The length of the line of each record kept now (by lane and key), their sum, and what the file holds.
  private readonly live = new Map<string, number>();
  // A digest of the line last written for each of them, so a record kept again unchanged (a retry that could not run
  // yet) writes and fsyncs nothing.
  private readonly digests = new Map<string, string>();
  private liveBytes = 0;
  private fileBytes = 0;
  // Minimum fileBytes before compact() runs again after a failed compaction attempt.
  private compactAfterBytes = 0;
  // What the last process left, by lane, until the lane's owner takes it.
  private readonly restored = new Map<JournalLane, Array<[string, unknown]>>();
  private readonly snapshots = new Map<JournalLane, () => Iterable<[string, unknown]>>();
  // Set when the file could not be emptied after a failed write: it may hold an older state, so nothing is added to it.
  private stale = false;
  // Set when a boot rewrite failed on a file that may end in a torn line without a trailing newline.
  private needsLeadingNewline = false;
  private readonly warning = { at: -Infinity, held: 0 };

  constructor(readonly path: string = resolveRecoveryJournalPath()) {
    this.load();
  }

  /** The lanes the last process left records in that no owner took yet. */
  waiting(): JournalLane[] {
    return [...this.restored.keys()];
  }

  /** What the last process left in a lane, in the order it was kept; each is handed out once. */
  take(lane: JournalLane): Array<[string, unknown]> {
    const entries = this.restored.get(lane) ?? [];
    this.restored.delete(lane);
    return entries;
  }

  /** How a lane's owner lists what it keeps now, for the file to be written again with only that. */
  snapshot(lane: JournalLane, entries: () => Iterable<[string, unknown]>): void {
    this.snapshots.set(lane, entries);
  }

  /** Whether the file holds a record now. */
  has(lane: JournalLane, key: string): boolean {
    return this.live.has(`${lane}\u0000${key}`);
  }

  /** Keep a record, or what it holds now; false when it could not be written, and it stays in memory only. */
  put(lane: JournalLane, key: string, value: unknown): boolean {
    if (this.stale && !this.empty()) return false;
    const line = `${JSON.stringify({ l: lane, k: key, v: value })}\n`;
    const id = `${lane}\u0000${key}`;
    const digest = createHash('sha256').update(line).digest('base64');
    if (this.live.has(id) && this.digests.get(id) === digest) return true;
    if (!this.write(line)) return false;
    this.liveBytes += line.length - (this.live.get(id) ?? 0);
    this.live.set(id, line.length);
    this.digests.set(id, digest);
    if (this.fileBytes > Math.max(2 * this.liveBytes + COMPACT_SLACK, this.compactAfterBytes)) this.compact();
    return true;
  }

  /** A record left: settled, given up on or forgotten. The file is emptied once nothing is kept. */
  del(lane: JournalLane, key: string): void {
    const id = `${lane}\u0000${key}`;
    const size = this.live.get(id);
    if (size === undefined) return;
    this.live.delete(id);
    this.digests.delete(id);
    this.liveBytes -= size;
    if (this.live.size === 0) this.stale = !this.empty();
    else this.write(`${JSON.stringify({ l: lane, k: key })}\n`);
  }

  /** How many records of a lane the file holds now. */
  count(lane: JournalLane): number {
    let count = 0;
    for (const id of this.live.keys()) if (id.startsWith(`${lane}\u0000`)) count++;
    return count;
  }

  /** Records kept at shutdown that stay in the file for the next start, and what they are. */
  noteKept(count: number, what = 'what the database refused'): void {
    if (count > 0) {
      this.logger.warn(`Keeping ${what} in the recovery journal for the next start`, {
        path: this.path,
        records: count,
        action: 'recovery_journal_kept',
      });
    }
  }

  /** Records the last process left that nothing takes (a lane with no owner now, or one this build does not know). */
  noteUnclaimed(lane: string, count: number): void {
    this.logger.error('Records in the recovery journal that nothing can take are lost', undefined, {
      path: this.path,
      lane,
      records: count,
      action: 'recovery_journal_unclaimed',
    });
  }

  close(): void {
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch {
      // Closing a descriptor that is gone has nothing left to undo.
    }
    this.fd = undefined;
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.warn('Could not read the recovery journal: what the last process kept is lost', error);
      this.stale = true;
      return;
    }
    const entries = new Map<string, JournalLine<string>>();
    let skipped = 0;
    for (const raw of text.split('\n')) {
      if (!raw) continue;
      let line: unknown;
      try {
        line = JSON.parse(raw);
      } catch {
        skipped++;
        continue;
      }
      if (!isJournalLine(line)) {
        skipped++;
        continue;
      }
      const id = `${line.l}\u0000${line.k}`;
      // A key kept again keeps its place, as in the queue; one that left and came back goes last.
      if (line.v === undefined) entries.delete(id);
      else entries.set(id, line);
    }
    if (skipped) {
      this.logger.warn('Skipped lines of the recovery journal that could not be read', {
        path: this.path,
        skipped,
        action: 'recovery_journal_line_skipped',
      });
    }
    const kept: JournalLine[] = [];
    // A newer build's lane: nothing here can take its records, so they are let go with one log per lane.
    const unknown = new Map<string, number>();
    for (const line of entries.values()) {
      if (!isKnownLane(line)) {
        unknown.set(line.l, (unknown.get(line.l) ?? 0) + 1);
        continue;
      }
      kept.push(line);
      const lane = this.restored.get(line.l) ?? [];
      this.restored.set(line.l, lane);
      lane.push([line.k, line.v]);
    }
    for (const [lane, count] of unknown) this.noteUnclaimed(lane, count);
    // Only what is kept, so a torn last line cannot run into the first line written after it.
    try {
      this.writeSnapshot(kept);
    } catch (error) {
      // Leave the existing file intact when boot compaction fails (for example ENOSPC or a read-only
      // directory) so restored records stay durable on disk instead of being truncated.
      this.setLive(kept, text.length);
      this.compactAfterBytes = Math.max(this.fileBytes, 2 * this.liveBytes) + COMPACT_SLACK;
      this.needsLeadingNewline = text.length > 0 && !text.endsWith('\n');
      this.stale = false;
      this.logger.warn('Could not rewrite the recovery journal on load; keeping existing file intact', {
        path: this.path,
        error: error instanceof Error ? error.message : String(error),
        records: kept.length,
        action: 'recovery_journal_load_rewrite_failed',
      });
    }
    if (kept.length) {
      this.logger.warn('Restoring what the last process kept, from the recovery journal', {
        path: this.path,
        records: kept.length,
        action: 'recovery_journal_restored',
      });
    }
  }

  /** Write the file again with what every lane keeps now, and what the last process left that no owner took yet. */
  private compact(): void {
    const lines: JournalLine[] = [];
    for (const l of JOURNAL_LANES) {
      for (const [k, v] of this.restored.get(l) ?? []) lines.push({ l, k, v });
      for (const [k, v] of this.snapshots.get(l)?.() ?? []) if (this.has(l, k)) lines.push({ l, k, v });
    }
    this.rewrite(lines);
  }

  private setLive(lines: JournalLine[], fileBytes: number): void {
    this.live.clear();
    this.digests.clear();
    this.liveBytes = 0;
    for (const line of lines) {
      const serialized = `${JSON.stringify(line)}\n`;
      const id = `${line.l}\u0000${line.k}`;
      this.live.set(id, serialized.length);
      this.digests.set(id, createHash('sha256').update(serialized).digest('base64'));
      this.liveBytes += serialized.length;
    }
    this.fileBytes = fileBytes;
  }

  private writeSnapshot(lines: JournalLine[]): void {
    const text = lines.map(line => `${JSON.stringify(line)}\n`).join('');
    const temp = `${this.path}.tmp`;
    this.close();
    mkdirSync(dirname(this.path), { recursive: true });
    let createdTemp = false;
    try {
      const fd = openSync(temp, 'w', 0o600);
      createdTemp = true;
      try {
        chmodSync(temp, 0o600);
        this.writeAll(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.path);
      createdTemp = false;
      this.syncDirectory();
    } catch (error) {
      if (createdTemp) {
        try {
          unlinkSync(temp);
        } catch {
          // Best-effort cleanup of a partial temp file.
        }
      }
      throw error;
    }
    this.setLive(lines, text.length);
    this.compactAfterBytes = 0;
    this.needsLeadingNewline = false;
    this.stale = false;
  }

  private rewrite(lines: JournalLine[]): void {
    try {
      this.writeSnapshot(lines);
    } catch (error) {
      // Leave the existing file and in-memory live state intact when compaction fails (for example
      // ENOSPC or a read-only directory), and back off compaction until enough new bytes accumulate.
      this.compactAfterBytes = Math.max(this.fileBytes, 2 * this.liveBytes) + COMPACT_SLACK;
      this.warn('Could not compact the recovery journal; keeping existing file intact', error);
    }
  }

  private syncDirectory(): void {
    try {
      const dir = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch {
      // Not every platform opens a directory for fsync; the rename is still in place.
    }
  }

  private write(line: string): boolean {
    try {
      if (this.fd === undefined) {
        mkdirSync(dirname(this.path), { recursive: true });
        this.fd = openSync(this.path, 'a', 0o600);
        chmodSync(this.path, 0o600);
      }
      const payload = this.needsLeadingNewline ? `\n${line}` : line;
      this.writeAll(this.fd, payload);
      fsyncSync(this.fd);
      this.needsLeadingNewline = false;
      this.fileBytes += payload.length;
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  private writeAll(fd: number, text: string): void {
    const bytes = Buffer.from(text, 'utf8');
    for (let offset = 0; offset < bytes.length;) {
      const n = writeSync(fd, bytes, offset, bytes.length - offset);
      if (!(n > 0)) {
        const err = new Error('the recovery journal accepted no bytes') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      offset += n;
    }
  }

  /** A write failed: the file is emptied, so it never holds an older state than memory, and what is kept stays there. */
  private fail(error: unknown): void {
    this.warn('Could not write the recovery journal: what is kept now is in memory only', error);
    this.live.clear();
    this.digests.clear();
    this.liveBytes = 0;
    this.stale = !this.empty();
  }

  /** Empty the file; true once it holds nothing. */
  private empty(): boolean {
    this.close();
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      closeSync(openSync(this.path, 'w', 0o600));
    } catch (error) {
      this.warn('Could not empty the recovery journal', error);
      return false;
    }
    this.fileBytes = 0;
    this.compactAfterBytes = 0;
    this.needsLeadingNewline = false;
    this.stale = false;
    return true;
  }

  private warn(message: string, error: unknown): void {
    const now = Date.now();
    this.warning.held++;
    if (now - this.warning.at < WARN_EVERY_MS) return;
    this.logger.error(message, undefined, {
      path: this.path,
      error: error instanceof Error ? error.message : String(error),
      failures: this.warning.held,
      action: 'recovery_journal_write_failed',
    });
    this.warning.at = now;
    this.warning.held = 0;
  }
}
