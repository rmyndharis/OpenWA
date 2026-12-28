import { NotFoundException } from '@nestjs/common';

/** The stable `code` of {@link MessageMediaGoneError}. */
export const MEDIA_GONE = 'MEDIA_GONE';

/**
 * Thrown by the engine layer when a message is found and WhatsApp no longer has its file: the address the message names
 * has expired, and the phone of the account has no copy to upload again (a channel post has no phone to ask). HTTP 404
 * like {@link MessageNotFoundError}, with a `code` that tells the two apart.
 *
 * A failure that proves less is an {@link EngineTransportError} (503) instead, as asking again can succeed.
 */
export class MessageMediaGoneError extends NotFoundException {
  constructor(messageId: string) {
    super({
      statusCode: 404,
      error: 'Not Found',
      message: `WhatsApp no longer has the file of message ${messageId}`,
      code: MEDIA_GONE,
    });
  }
}
