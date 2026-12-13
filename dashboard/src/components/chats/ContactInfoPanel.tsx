import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { Chat } from '../../services/api';
import ChatAvatar from './ChatAvatar';

interface ContactInfoPanelProps {
  chat: Chat;
  title: ReactNode;
  label: string;
  named: boolean;
  phoneText: string | null;
  pictureUrl: string | null | undefined;
  onAvatarError: () => void;
  onClose: () => void;
  chatIdDetail: ReactNode;
}

export function ContactInfoPanel({
  chat,
  title,
  label,
  named,
  phoneText,
  pictureUrl,
  onAvatarError,
  onClose,
  chatIdDetail,
}: ContactInfoPanelProps) {
  const { t } = useTranslation();

  return (
    <aside className="contact-info-panel" aria-label={label}>
      <header className="contact-info-header">
        {/* Opening the panel takes focus into it: below 1200px it covers the room, the button that opened it
            and the stops after it. Closing it returns focus to the toggle. */}
        <button
          type="button"
          className="icon-btn"
          onClick={onClose}
          aria-label={t('common.close')}
          title={t('common.close')}
          autoFocus
        >
          <X size={20} />
        </button>
        <span>{label}</span>
      </header>
      <div className="contact-info-body">
        <ChatAvatar chatId={chat.id} pictureUrl={pictureUrl} kind={chat.kind} size="lg" onImageError={onAvatarError} />
        <h3>{title}</h3>
        {/* The number goes under a name only; an unnamed chat's title already is the number. */}
        {(named || !phoneText) && (
          <p className="contact-info-sub">
            {phoneText ? (
              <bdi dir="ltr">{phoneText}</bdi>
            ) : chat.isGroup ? (
              t('chats.groupSubtitle')
            ) : (
              t('chats.privateContactSubtitle')
            )}
          </p>
        )}
        <dl className="contact-info-list">
          {phoneText && (
            <>
              <dt>{t('chats.phone')}</dt>
              <dd>
                <bdi dir="ltr">{phoneText}</bdi>
              </dd>
            </>
          )}
          {/* Raw JID preserved for the technical case (the gateway speaks JIDs everywhere:
              webhooks, message rows, lid resolution). */}
          <dt>{t('chats.chatId')}</dt>
          {chatIdDetail}
        </dl>
      </div>
    </aside>
  );
}
