import type { ParticipantOperationResult } from '../interfaces/whatsapp-engine.interface';

/** Why an add leaves out somebody given as a LID: WhatsApp refuses the whole request that names a LID alone. */
export const ADDED_BY_PHONE_NUMBER =
  'WhatsApp adds a participant by phone number, and this session does not know the one behind this id';

/**
 * Whether WhatsApp turned this person down. A `421` is no refusal: a member who is no admin asked for them in a group
 * that approves who joins, and WhatsApp put the request to the admins.
 */
export const isRefused = ({ success, status }: ParticipantOperationResult): boolean => !success && status !== 421;
