/**
 * An engine that hands back a message it kept for a stored message it could not read (see
 * EngineEventCallbacks.onInboundUnreadable): processed as it would have been on arrival, resolving true, or false when
 * it cannot run yet: the session is not connected, a stop or another teardown of the engine cut the processing before
 * what the message carries went out, or that would have to wait for the message it changes, still being processed.
 * Rejects with the store's failure while that message still cannot be read.
 * Not part of IWhatsAppEngine: Baileys alone keeps such messages.
 */
export interface InboundRedelivery {
  redeliverInbound(raw: string): Promise<boolean>;
  /**
   * Write a copy of a message the database refused (see EngineEventCallbacks.onStoredCopyRefused), blank when the
   * message was deleted for everyone meanwhile (`revoked`), stamped with when it was kept (`keptAt`, epoch ms), so an
   * unlink after that time hides it and its kept clear deletes it; resolves true once written, rejects while refused.
   */
  restoreStoredCopy(raw: string, revoked: boolean, keptAt: number): Promise<boolean>;
  /**
   * Apply an edit or delete of a stored copy the database refused (see EngineEventCallbacks.onStoredChangeRefused);
   * resolves true once applied (or nothing is left to change), rejects while refused.
   */
  restoreStoredChange(raw: string): Promise<boolean>;
}

/** Whether an engine hands back the messages it kept (see InboundRedelivery). */
export const handsBackInbound = (engine: unknown): engine is InboundRedelivery =>
  typeof (engine as Partial<InboundRedelivery> | null)?.redeliverInbound === 'function';
