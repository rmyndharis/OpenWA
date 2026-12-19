import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { sessionApi, type Chat, type Channel, type ContactStatusGroup } from '../services/api';
import { filterChannels, groupStatusesByContact } from '../utils/chatFilters';
import { formatPhoneForDisplay, savedChatName } from '../utils/formatPhone';
import { useChannelMessages } from './useChannelMessages';
import { useContactStatuses } from './useContactStatuses';
import { useProfilePicture } from './useProfilePicture';
import { useProfilePictures } from './useProfilePictures';
import { useResolvedPhone } from './useResolvedPhone';

interface UseChatsTabDataParams {
  selectedSessionId: string;
  listedSession: string;
  chats: Chat[];
  activeTab: 'chats' | 'channels' | 'status';
  activeChat: Chat | null;
  activeChannel: Channel | null;
  activeStatusContactId: string | null;
  searchQuery: string;
  engineType: string | null;
  deniedPermissions: readonly string[];
}

export function useChatsTabData({
  selectedSessionId,
  listedSession,
  chats,
  activeTab,
  activeChat,
  activeChannel,
  activeStatusContactId,
  searchQuery,
  engineType,
  deniedPermissions,
}: UseChatsTabDataParams) {
  // Channels tab: only whatsapp-web.js implements channel listing/reading; Baileys throws 501 for
  // both, so the query is gated off entirely (never fired) rather than left to fail per-request.
  const channelsSupported = engineType === 'whatsapp-web.js';
  const canReadChannels = !deniedPermissions.includes('channels:read');
  const channelsQuery = useQuery({
    queryKey: ['channels', selectedSessionId],
    queryFn: () => sessionApi.getSubscribedChannels(selectedSessionId!),
    enabled: Boolean(selectedSessionId) && channelsSupported && activeTab === 'channels' && canReadChannels,
  });
  const channelMessages = useChannelMessages(selectedSessionId, activeChannel?.id ?? null, canReadChannels);
  const visibleChannelMessages = useMemo(
    () => (channelMessages.data ?? []).filter(m => Boolean(m.body) || m.hasMedia),
    [channelMessages.data],
  );

  // Status tab: both engines expose stored status content, tab-gated so inactive tabs do not fetch.
  const statusesQuery = useContactStatuses(
    selectedSessionId,
    activeTab === 'status' && !deniedPermissions.includes('status:read'),
  );

  // Batch profile-picture fetch for the visible chat list: ONE request for the whole sidebar.
  const chatIds = useMemo(
    () => (listedSession === selectedSessionId ? chats.map(c => c.id) : []),
    [chats, listedSession, selectedSessionId],
  );
  const listPics = useProfilePictures(selectedSessionId || undefined, chatIds);
  const activePp = useProfilePicture(selectedSessionId || undefined, activeChat?.id);

  // Header phone line. Local formatting handles @c.us ids offline; for @lid privacy ids resolve
  // the real number through the engine (cached a day, only fired when local formatting failed).
  const activePhoneDisplay = activeChat ? formatPhoneForDisplay(activeChat.id) : null;
  const listedPhone = activeChat?.phone ? formatPhoneForDisplay(activeChat.phone) : null;
  const needsPhoneResolution = Boolean(
    activeChat && activeChat.kind === 'individual' && !activePhoneDisplay && !listedPhone,
  );
  const resolvedPhoneQ = useResolvedPhone(
    needsPhoneResolution ? selectedSessionId || undefined : undefined,
    needsPhoneResolution ? activeChat?.id : undefined,
  );
  const activePhoneText =
    activePhoneDisplay ?? listedPhone ?? (resolvedPhoneQ.data ? formatPhoneForDisplay(resolvedPhoneQ.data) : null);
  // An unnamed chat is titled by its number when one is known, never by the bare digits of its id.
  const named = activeChat ? savedChatName(activeChat) : undefined;
  const activeChatTitle = activeChat ? named || activePhoneText || activeChat.id.split('@')[0] : '';

  const filteredChannels = filterChannels(channelsQuery.data ?? [], searchQuery);
  const groupedStatuses: ContactStatusGroup[] = groupStatusesByContact(statusesQuery.data ?? [], searchQuery);
  const activeStatusGroup = activeStatusContactId
    ? (groupedStatuses.find(g => g.contact.id === activeStatusContactId) ?? null)
    : null;

  return {
    channelsSupported,
    channelsQuery,
    channelMessages,
    visibleChannelMessages,
    statusesQuery,
    listPics,
    activePp,
    resolvedPhoneData: resolvedPhoneQ.data,
    activePhoneText,
    named,
    activeChatTitle,
    filteredChannels,
    groupedStatuses,
    activeStatusGroup,
  };
}
