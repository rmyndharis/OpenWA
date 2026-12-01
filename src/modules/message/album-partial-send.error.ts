import { ConflictException, HttpStatus } from '@nestjs/common';

export const ALBUM_PARTIALLY_SENT = 'ALBUM_PARTIALLY_SENT';

/**
 * An album that failed once its header had gone out. Some photos may have reached the chat, so the caller must not
 * resend the whole album: the body names the ones that went out. Raised as an engine send failure, so a keyed send
 * keeps its key (see sendFailureProvesNothingSent) and a retry with it sends nothing.
 */
export class AlbumPartialSendError extends ConflictException {
  constructor(albumId: string, sent: Array<{ index: number; messageId: string }>, total: number) {
    super({
      statusCode: HttpStatus.CONFLICT,
      error: 'Conflict',
      // Stands on its own: not every client of this answer reads `sent` (an MCP tool error carries no such field).
      message:
        `The album failed at photo ${sent.length + 1} of ${total}, after its header had gone out: the photos before ` +
        'it went out, and it may have too. Check the chat before sending any of them again.',
      code: ALBUM_PARTIALLY_SENT,
      albumId,
      sent,
    });
  }
}
