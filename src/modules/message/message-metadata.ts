import { IsNull, Not, Raw, type FindOptionsWhere, type Repository } from 'typeorm';
import { Message } from './entities/message.entity';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { warmFind } from '../../database/off-thread-reads';

/**
 * Apply a metadata change to the current row without restoring a concurrent archive or revoke. `stopped` is read after
 * each read ahead: once it is true, nothing more is read or written, and null is returned.
 */
export async function updateMessageMetadata(
  repository: Repository<Message>,
  where: FindOptionsWhere<Message>,
  change: (metadata: Record<string, unknown>) => Record<string, unknown>,
  stopped?: () => boolean,
): Promise<Record<string, unknown> | null> {
  const target = { ...where, type: Not('revoked') };
  for (let attempt = 0; attempt < 3; attempt++) {
    await warmFind(repository, { where: target });
    if (stopped?.()) return null;
    const row = await repository.findOne({ where: target });
    if (!row) return null;
    const snapshot = row.metadata;
    const metadata = change({ ...snapshot });
    const result = await repository.update(
      {
        ...target,
        metadata:
          snapshot == null ? IsNull() : Raw(column => `${column} = :snapshot`, { snapshot: JSON.stringify(snapshot) }),
      },
      { metadata: metadata as QueryDeepPartialEntity<Record<string, unknown>> },
    );
    if (result.affected) return metadata;
    // Another metadata writer won. Read its result before applying this change again.
  }
  throw new Error('Message metadata changed repeatedly during update');
}

/**
 * An already archived echo keeps its media marker when the REST writer supplies inline bytes, and an echo keeps
 * its media when the REST writer has no bytes to give (a forward of media the gateway does not hold).
 */
export function mergeSentMetadata(
  current: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const media = current.media as { archived?: boolean; omitted?: boolean } | undefined;
  const bytes = (incoming.media as { data?: unknown } | undefined)?.data;
  return { ...current, ...incoming, ...(media && ((media.archived && media.omitted) || !bytes) ? { media } : {}) };
}
