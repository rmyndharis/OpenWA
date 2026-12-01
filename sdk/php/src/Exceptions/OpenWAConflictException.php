<?php

declare(strict_types=1);

namespace OpenWA\Exceptions;

/** 409 Conflict: a conflicting state, typically a session that is not ready for the operation, or a keyed send that is pending or may already have been sent (see getErrorCode()). An album that went out in part is also a 409 (ALBUM_PARTIALLY_SENT): do not send it again whole. */
class OpenWAConflictException extends OpenWAApiException
{
}
