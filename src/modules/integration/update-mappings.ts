import type { EntityManager, FindOptionsWhere, QueryDeepPartialEntity } from 'typeorm';
import { ConversationMapping } from './entities/conversation-mapping.entity';

/**
 * Runs a write of several mappings. PostgreSQL locks the rows of one statement in the order its plan reads them, so two
 * over the same rows, as when a session and an instance serving it are deleted at the same time, could each hold a row
 * the other waits for. Locked by id first, the second waits for the first.
 */
async function lockedById(
  manager: EntityManager,
  where: FindOptionsWhere<ConversationMapping>,
  write: (manager: EntityManager) => Promise<unknown>,
): Promise<void> {
  if (manager.dataSource?.options.type !== 'postgres') {
    await write(manager);
    return;
  }
  await manager.transaction(async tx => {
    await tx.find(ConversationMapping, {
      select: { id: true },
      where,
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    await write(tx);
  });
}

export const updateMappings = (
  manager: EntityManager,
  where: FindOptionsWhere<ConversationMapping>,
  patch: QueryDeepPartialEntity<ConversationMapping>,
): Promise<void> => lockedById(manager, where, tx => tx.update(ConversationMapping, where, patch));

export const deleteMappings = (manager: EntityManager, where: FindOptionsWhere<ConversationMapping>): Promise<void> =>
  lockedById(manager, where, tx => tx.delete(ConversationMapping, where));
