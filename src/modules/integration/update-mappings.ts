import type { EntityManager, FindOptionsWhere, QueryDeepPartialEntity } from 'typeorm';
import { ConversationMapping } from './entities/conversation-mapping.entity';

/**
 * Updates the mappings of a session, an instance or a plugin. PostgreSQL locks the rows of an UPDATE in the order its
 * plan reads them, so two of these over the same rows, as when a session and an instance serving it are deleted at the
 * same time, could each hold a row the other waits for. Locked by id first, the second waits for the first.
 */
export async function updateMappings(
  manager: EntityManager,
  where: FindOptionsWhere<ConversationMapping>,
  patch: QueryDeepPartialEntity<ConversationMapping>,
): Promise<void> {
  if (manager.dataSource?.options.type !== 'postgres') {
    await manager.update(ConversationMapping, where, patch);
    return;
  }
  await manager.transaction(async tx => {
    await tx.find(ConversationMapping, {
      select: { id: true },
      where,
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    await tx.update(ConversationMapping, where, patch);
  });
}
