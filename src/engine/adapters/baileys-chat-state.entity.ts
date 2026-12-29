import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Persisted per-session chat app-state (mute / archive / pin) and unread count on the `data` connection. Baileys cannot
 * re-deliver these on a reconnect: history sync is skipped once paired and `resyncAppState` only ships
 * mutations newer than the persisted version, so an already-applied mute is never re-emitted, and the
 * library keeps no queryable copy (only LTHash MACs). Measured live: after a reconnect, 0 of the synced
 * chats carried `muteEndTime`. So the value is persisted here and rehydrated on boot; live `chats.update`
 * events (including an unmute, which arrives as `muteEndTime = null`) keep it current.
 *
 * One row per (session, chat). `sessionId` is `Session.id`, the key used elsewhere in the engine
 * surface, provenance rather than a foreign key, so the row can outlive a single run. `muteEndTime` is stored as
 * canonical epoch MILLISECONDS (or null when unmuted); the numeric transformer keeps it a JS number
 * rather than the string a bigint column otherwise reads back as.
 */
@Entity('chat_states')
export class ChatState {
  /** `Session.id` of the session that owns this chat state. */
  @PrimaryColumn()
  sessionId!: string;

  /**
   * Chat id in the raw Baileys dialect, one row per conversation: `<phone>@s.whatsapp.net` for a person
   * (also when WhatsApp synced the state under their lid, once the lid resolves), `<lid>@lid` while it
   * does not, and a group's own id. A row filed under a lid twin is folded onto the phone JID on the
   * chat's next change. The unread count alone stays where it is counted ({@link unreadCount}).
   */
  @PrimaryColumn()
  chatId!: string;

  /** Epoch MILLISECONDS the mute ends, -1 for a mute with no end ("Always"), or null when not muted. */
  @Column({
    type: 'bigint',
    nullable: true,
    transformer: { to: (v: number | null) => v, from: (v: string | null) => (v == null ? null : Number(v)) },
  })
  muteEndTime!: number | null;

  @Column({ type: 'boolean', default: false })
  archived!: boolean;

  @Column({ type: 'boolean', default: false })
  pinned!: boolean;

  /**
   * The state fields this row has observed, comma-separated (`muteEndTime`, `archived`, `pinned`); the
   * others hold their default only because the row was created by a patch that did not carry them.
   * Null on a row written before this column existed, read as having observed its set fields. Lets two
   * rows of one chat merge field by field without mistaking an explicit unpin, unarchive or unmute for
   * "not seen".
   */
  @Column({ type: 'varchar', nullable: true })
  observed!: string | null;

  /**
   * Epoch MILLISECONDS the chat's deletion (on the phone, or through the API) is dated by, else null: the newest
   * message it covered, or a later send it named; when it was made is kept in memory only. WhatsApp keeps nothing of
   * a deleted chat while the gateway keeps its stored messages, so the row stays with its state reset and this set: a
   * message from before it neither keys a chat write nor brings the chat back. A later message re-creates the chat on WhatsApp: this clears, and `deletionFloor` keeps the date.
   */
  @Column({
    type: 'bigint',
    nullable: true,
    transformer: { to: (v: number | null) => v, from: (v: string | null) => (v == null ? null : Number(v)) },
  })
  deletedAt!: number | null;

  /**
   * Epoch MILLISECONDS of a deletion that a message has since re-created the chat of, else null: the floor of the
   * chat's messages. A state action that re-created the chat without a message writes it too, beside `deletedAt` and
   * equal to it, which a restart reads. What the deleted conversation left under another spelling of the chat, at or
   * before it, is not listed while the chat's other spelling holds a message from after it. Reset by the chat's next
   * deletion. A separate column, so a release that does not know it ignores it and reads a row holding it alone as
   * a chat with no state and no deletion (docs/14, Known Upgrade Hazards).
   */
  @Column({
    type: 'bigint',
    nullable: true,
    transformer: { to: (v: number | null) => v, from: (v: string | null) => (v == null ? null : Number(v)) },
  })
  deletionFloor!: number | null;

  /**
   * What the chat holds unread, null for nothing: the messages received since it was last read, or a number below zero
   * for a chat marked unread by hand. With n messages unread that is -1 - 2n where the mark is newer than all of them,
   * and -2n where one came after it, which decides what the listing shows of the two. Kept under the spelling the
   * chat's messages are counted under, so for a person it can sit on a row of their lid beside the one that holds the
   * state under their phone. A row that holds nothing else is no state: no state write has dated it, and its `updatedAt`
   * is the epoch. A release that does not know the column reads such a row as a chat with no state (docs/14, Known
   * Upgrade Hazards).
   */
  @Column({ type: 'integer', nullable: true })
  unreadCount!: number | null;

  /** When a write last changed the row's state; the unread count leaves it as it is. */
  @UpdateDateColumn()
  updatedAt!: Date;
}
