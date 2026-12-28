import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowLeft, CircleDashed, Loader2, Megaphone, MessageSquare } from 'lucide-react';
import type { Channel, ChannelMessage, ContactStatusGroup } from '../../services/api';
import { stripMentionDelimiters } from '../../utils/chatMessages';
import { statusFontStyle } from '../../utils/statusFonts';
import MessageBody from './MessageBody';
import StatusMedia from './StatusMedia';

interface ChannelRoomPaneProps {
  channel: Channel;
  messages: ChannelMessage[];
  isLoading: boolean;
  error: unknown;
  formatChatTime: (timestamp?: number) => string;
  onClose: () => void;
}

export function ChannelRoomPane({
  channel,
  messages,
  isLoading,
  error,
  formatChatTime,
  onClose,
}: ChannelRoomPaneProps) {
  const { t } = useTranslation();

  // A channel feed opens at its newest post, mirroring the chat room's initial scroll. The pane is
  // also keyed by channel id, so switching channels remounts the feed instead of reusing the DOM
  // (and its stale scroll offset) of the previous channel.
  const channelFeedRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = channelFeedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [channel.id, messages]);

  // Read-only channel pane: no send footer, reactions, delete, reply, or markChatRead:
  // subscribed channels are a broadcast feed, not a two-way conversation.
  return (
    <div className="channel-room">
      <header className="chats-room-header">
        <button className="room-back" onClick={onClose} aria-label={t('common.back')}>
          <ArrowLeft size={20} />
        </button>
        <Megaphone size={20} />
        <h2 title={channel.name}>{channel.name}</h2>
      </header>
      {/* A failed refetch keeps the posts on screen. Above the feed, which opens at its newest post, far below its top. */}
      {Boolean(error) && messages.length > 0 && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('chats.loadMessagesError')}</span>
        </div>
      )}
      <div className="messages-list" ref={channelFeedRef}>
        {isLoading ? (
          <div className="messages-loading">
            <Loader2 className="animate-spin" size={32} />
            <span>{t('chats.loadingMessages')}</span>
          </div>
        ) : error && messages.length === 0 ? (
          <div className="messages-empty">
            <MessageSquare size={32} />
            <span>{t('chats.loadMessagesError')}</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="messages-empty">
            <MessageSquare size={32} />
            <span>{t('chats.noMessagesInChat')}</span>
          </div>
        ) : (
          messages.map(m => (
            <div key={m.id} className="message-bubble incoming">
              {/* whatsapp-web.js flags a post's media but gives no URL for it. */}
              {m.hasMedia &&
                (m.mediaUrl ? (
                  <img className="channel-media" src={m.mediaUrl} alt="" />
                ) : (
                  <span className="status-media-placeholder">{t('chats.status.mediaUnavailable')}</span>
                ))}
              {m.body && <MessageBody text={stripMentionDelimiters(m.body)} className="message-text" />}
              <span className="message-time">{formatChatTime(m.timestamp)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

interface StatusRoomPaneProps {
  group: ContactStatusGroup;
  sessionId: string;
  formatChatTime: (timestamp?: number) => string;
  onClose: () => void;
}

export function StatusRoomPane({ group, sessionId, formatChatTime, onClose }: StatusRoomPaneProps) {
  const { t } = useTranslation();

  // The pane heading truncates with an ellipsis, so the untruncated text has to reach the tooltip.
  const activeStatusTitle = group.contact.name ?? group.contact.pushName ?? group.contact.id;

  // Same open-at-newest behavior for the status viewer pane, keyed off the active contact and the
  // ids of its items. The viewer follows refetches because the deps are the derived group's, not a
  // click-time snapshot. The ids, not the item list, which is grouped anew on every render of the
  // page and moved a reader who had scrolled up on any live message.
  const statusFeedRef = useRef<HTMLDivElement | null>(null);
  const activeStatusItemIds = group.items.map(item => item.id).join(',');
  useEffect(() => {
    const el = statusFeedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [group.contact.id, activeStatusItemIds]);

  // Read-only status viewer: no send footer, reactions, delete, reply, or markChatRead:
  // statuses are ephemeral broadcast posts, not a two-way conversation.
  return (
    <div className="channel-room">
      <header className="chats-room-header">
        <button className="room-back" onClick={onClose} aria-label={t('common.back')}>
          <ArrowLeft size={20} />
        </button>
        <CircleDashed size={20} />
        <h2 title={activeStatusTitle}>{activeStatusTitle}</h2>
      </header>
      <div className="messages-list" ref={statusFeedRef}>
        {group.items.map(item => (
          <div
            key={item.id}
            className="message-bubble incoming"
            // A text status keeps the look it was posted with: background colour (white
            // text like WhatsApp) and the closest generic font family we have for the
            // proprietary WhatsApp font slots.
            style={
              item.type === 'text' && (item.backgroundColor || item.font)
                ? {
                    ...(item.backgroundColor ? { backgroundColor: item.backgroundColor, color: '#fff' } : {}),
                    ...statusFontStyle(item.font),
                  }
                : undefined
            }
          >
            {item.mediaUrl && (
              <StatusMedia
                sessionId={sessionId || null}
                statusId={item.id}
                type={item.type === 'video' ? 'video' : item.type === 'voice' ? 'audio' : 'image'}
              />
            )}
            {item.caption && <MessageBody text={stripMentionDelimiters(item.caption)} className="message-text" />}
            <span className="message-time">
              {formatChatTime(Math.floor(new Date(item.timestamp).getTime() / 1000))}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
