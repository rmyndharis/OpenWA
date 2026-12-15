import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { Session } from '../../services/api';
import { chatTitle } from '../../utils/formatPhone';
import type { ChatRowActionsState } from '../../hooks/useChatRowActions';
import MediaLightbox, { type LightboxItem } from './MediaLightbox';
import GroupInfoDialog from './GroupInfoDialog';
import { MuteChatDialog, SaveContactDialog } from './ChatDialogs';
import { Modal } from '../Modal';
import StatusComposeModal from './StatusComposeModal';

// The confirmation dialog's copy for each destructive chat row action; its confirm button repeats the title.
const CONFIRM_TEXT = {
  leave: {
    title: 'chats.group.leave',
    question: 'chats.group.leaveConfirm',
    warning: 'chats.group.leaveWarning',
  },
  clear: {
    title: 'chats.rowActions.clear',
    question: 'chats.rowActions.clearConfirm',
    warning: 'chats.rowActions.clearWarning',
  },
  block: {
    title: 'chats.rowActions.block',
    question: 'chats.rowActions.blockConfirm',
    warning: 'chats.rowActions.blockWarning',
  },
  delete: {
    title: 'chats.rowActions.delete',
    question: 'chats.rowActions.deleteConfirm',
    warning: 'chats.rowActions.deleteWarning',
  },
} as const;

interface ChatModalsProps {
  selectedSessionId: string;
  sessions: Session[];
  lightbox: {
    items: LightboxItem[];
    index: number;
    onClose: () => void;
    onNavigate: (index: number) => void;
  };
  dialogs: ChatRowActionsState;
  composeOpen: boolean;
  onCloseCompose: () => void;
  onStatusPosted: () => void;
}

export function ChatModals({
  selectedSessionId,
  sessions,
  lightbox,
  dialogs,
  composeOpen,
  onCloseCompose,
  onStatusPosted,
}: ChatModalsProps) {
  const { t } = useTranslation();
  const {
    groupDialogChat,
    setGroupDialogChat,
    renameChat,
    confirmAction,
    dismissConfirmAction,
    confirmBusy,
    runConfirmedAction,
    muteDialogChat,
    dismissMuteDialog,
    handleMute,
    contactDialogChat,
    dismissContactDialog,
    handleSaveContact,
    isSavedContact,
    dialogRunning,
  } = dialogs;

  return (
    <>
      <MediaLightbox
        items={lightbox.items}
        index={lightbox.index < 0 ? null : lightbox.index}
        onClose={lightbox.onClose}
        onNavigate={lightbox.onNavigate}
      />

      {groupDialogChat && sessions.some(s => s.id === selectedSessionId) && (
        <GroupInfoDialog
          session={sessions.find(s => s.id === selectedSessionId)!}
          group={groupDialogChat}
          onClose={() => setGroupDialogChat(null)}
          onRenamed={renameChat}
        />
      )}

      {confirmAction && (
        <Modal
          open
          onClose={dismissConfirmAction}
          hideCloseButton={confirmBusy}
          title={t(CONFIRM_TEXT[confirmAction.kind].title)}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={dismissConfirmAction} disabled={confirmBusy}>
                {t('common.cancel')}
              </button>
              <button className="btn-danger" onClick={() => void runConfirmedAction()} disabled={confirmBusy}>
                {confirmBusy ? (
                  <Loader2 className="animate-spin" size={16} />
                ) : (
                  t(CONFIRM_TEXT[confirmAction.kind].title)
                )}
              </button>
            </>
          }
        >
          <p>{t(CONFIRM_TEXT[confirmAction.kind].question, { name: chatTitle(confirmAction.chat) })}</p>
          <p className="text-muted">{t(CONFIRM_TEXT[confirmAction.kind].warning)}</p>
        </Modal>
      )}

      {muteDialogChat && (
        <MuteChatDialog
          chat={muteDialogChat}
          busy={dialogRunning === muteDialogChat}
          onMute={duration => void handleMute(muteDialogChat, duration)}
          onClose={dismissMuteDialog}
        />
      )}

      {contactDialogChat && (
        <SaveContactDialog
          chat={contactDialogChat}
          saved={isSavedContact(contactDialogChat)}
          busy={dialogRunning === contactDialogChat}
          onSave={(first, last) => void handleSaveContact(contactDialogChat, first, last)}
          onClose={dismissContactDialog}
        />
      )}

      {composeOpen && (
        <StatusComposeModal sessionId={selectedSessionId} onClose={onCloseCompose} onPosted={onStatusPosted} />
      )}
    </>
  );
}
