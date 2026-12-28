import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { sessionApi, type ChannelMessage } from '../services/api';
import { ASK_AGAIN_MS, pageReloading } from './useChatMessages';

/** Whether to ask again: `failures` counts the refusals of a page reload too, however many there were. */
const askAgain = () => {
  let others = 0;
  return (failures: number, error: Error): boolean => {
    if (failures === 0) others = 0; // a new read
    return pageReloading(error) || others++ < 1;
  };
};

/**
 * Fetches a channel's recent posts. Disabled until both ids are present; mirrors useChatMessages' shape. Refused while
 * WhatsApp Web reloads its page, they are asked for until it is back; any other failure is tried once more.
 */
export function useChannelMessages(
  sessionId: string | null,
  channelId: string | null,
  enabled = true,
): UseQueryResult<ChannelMessage[], Error> {
  return useQuery<ChannelMessage[], Error>({
    queryKey: ['channel-messages', sessionId, channelId],
    queryFn: () => sessionApi.getChannelMessages(sessionId!, channelId!),
    enabled: Boolean(sessionId && channelId && enabled),
    retry: askAgain(),
    retryDelay: (_failures, error) => (pageReloading(error) ? ASK_AGAIN_MS : 1_000),
  });
}
