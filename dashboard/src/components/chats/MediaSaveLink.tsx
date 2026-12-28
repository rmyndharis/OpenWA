import type { MouseEvent } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { inlineMediaToBlob } from '../../utils/chatMessages';
import { scheduleObjectUrlRevoke } from '../../utils/objectUrl';

interface MediaSaveLinkProps {
  url: string;
  filename?: string;
  /** What the file is called when it has no name. The browser adds the ending of its type. */
  fallbackName: string;
}

/** Under a player: not every player can save its file, and that of Chrome cannot when it does not play it. */
function MediaSaveLink({ url, filename, fallbackName }: MediaSaveLinkProps) {
  const { t } = useTranslation();
  // A file sent by link is on another site, where browsers ignore `download`: a plain click would leave the dashboard.
  const elsewhere = /^https?:/i.test(url) ? { target: '_blank', rel: 'noopener noreferrer' } : {};
  // WebKit saves nothing from a data link of 64 MB, and a row can hold as much: the click follows a link to the
  // decoded file instead.
  const pointToFile = (event: MouseEvent<HTMLAnchorElement>) => {
    const bytes = url.startsWith('data:') && inlineMediaToBlob({ mimetype: '', data: url });
    if (!bytes) return;
    const link = event.currentTarget;
    link.href = URL.createObjectURL(bytes.slice(0, bytes.size, url.slice('data:'.length, url.search(/[;,]/))));
    scheduleObjectUrlRevoke(link.href);
    setTimeout(() => (link.href = url));
  };
  return (
    <a
      href={url}
      // With a dot in it, as in the id of a message on whatsapp-web.js, a browser takes the name for one with an ending.
      download={filename || fallbackName.replaceAll('.', '_')}
      className="message-media-omitted message-media-save"
      onClick={pointToFile}
      {...elsewhere}
    >
      <Download size={14} />
      {t('chats.media.download')}
    </a>
  );
}

export default MediaSaveLink;
