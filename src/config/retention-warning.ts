import { MAX_RETENTION_DAYS, resolveNonNegativeIntEnv } from '../common/utils/env-int';

/**
 * Resolve an advisory boot warning when message/media retention is unbounded while inbound media
 * downloads are enabled. Returns null when downloads are disabled or an active retention limit
 * covers the active media storage mode.
 */
export function resolveMediaRetentionBootWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const mediaDownload = (env.MEDIA_DOWNLOAD_ENABLED ?? '').trim().toLowerCase();
  if (mediaDownload === 'false' || mediaDownload === '0' || mediaDownload === 'no') {
    return null;
  }

  const parsedRetention = resolveNonNegativeIntEnv(env.MESSAGE_RETENTION_DAYS, 0);
  const retentionDays = parsedRetention > MAX_RETENTION_DAYS ? 0 : parsedRetention;
  if (retentionDays > 0) {
    return null;
  }

  const inlineMode = env.MESSAGE_INLINE_MEDIA === 'archive' ? 'archive' : 'inline';
  if (inlineMode === 'inline') {
    return (
      'MESSAGE_RETENTION_DAYS=0 with MESSAGE_INLINE_MEDIA=inline: downloaded media is stored inline in the main ' +
      'messages table with no automatic pruning, which can cause unbounded database growth. ' +
      'Set MESSAGE_RETENTION_DAYS, switch to MESSAGE_INLINE_MEDIA=archive (with CHAT_MEDIA_ARCHIVE_ENABLED=true), ' +
      'or set MEDIA_DOWNLOAD_ENABLED=false.'
    );
  }

  const archiveTtlDays = resolveNonNegativeIntEnv(env.CHAT_MEDIA_ARCHIVE_TTL_DAYS, 0, MAX_RETENTION_DAYS);
  if (archiveTtlDays === 0) {
    return (
      'MESSAGE_RETENTION_DAYS=0 with CHAT_MEDIA_ARCHIVE_TTL_DAYS=0: archived chat media files are kept ' +
      'indefinitely with no automatic pruning, which can cause unbounded disk growth. ' +
      'Set MESSAGE_RETENTION_DAYS or CHAT_MEDIA_ARCHIVE_TTL_DAYS, or set MEDIA_DOWNLOAD_ENABLED=false.'
    );
  }

  return null;
}
