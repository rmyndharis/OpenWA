import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Under a player: not every player can save its file, and that of Chrome cannot when it does not play it. */
function MediaSaveLink({ url, name }: { url: string; name: string }) {
  const { t } = useTranslation();
  // A file sent by link is on another site, where browsers ignore `download`: a plain click would leave the dashboard.
  const elsewhere = /^https?:/i.test(url) ? { target: '_blank', rel: 'noopener noreferrer' } : {};
  return (
    <a href={url} download={name} className="message-media-omitted message-media-save" {...elsewhere}>
      <Download size={14} />
      {t('chats.media.download')}
    </a>
  );
}

export default MediaSaveLink;
