import { useSearchParams } from 'react-router-dom';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { Chats } from './Chats';

/**
 * Chromeless full-viewport chat route designed for embedding inside Leadyfy OS via <iframe>.
 * Mounted outside <Layout> so no sidebar or mobile header is rendered.
 * Accepts optional `?sessionId=<id>` to preselect a specific WhatsApp session.
 */
export function EmbedChat() {
  useDocumentTitle('OpenWA Chat');
  const [searchParams] = useSearchParams();
  const initialSessionId = searchParams.get('sessionId') ?? undefined;
  return (
    <div style={{ width: '100vw', height: '100vh', overflow: 'hidden', background: 'var(--bg-light)' }}>
      <Chats initialSessionId={initialSessionId} />
    </div>
  );
}
