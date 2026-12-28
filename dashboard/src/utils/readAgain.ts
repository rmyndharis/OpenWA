import type { QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Have what is read under `queryKey` read again, for a change it does not show yet: what is on screen now, the rest when
 * it is next opened. The library takes any landing for that read, one of a read sent before the change included, and does
 * not send another while the first read is out. So a query whose read is still out is due again once that landed. One
 * that the new read replaces never does.
 */
export async function readAgain(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
    void query.promise?.then(
      // Several changes during one read are due one more read together.
      () =>
        query.state.isInvalidated
          ? undefined
          : queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }),
      () => undefined,
    );
  }
  await queryClient.invalidateQueries({ queryKey });
}
