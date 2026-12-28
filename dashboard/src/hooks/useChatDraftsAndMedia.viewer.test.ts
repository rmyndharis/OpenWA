// Which messages of a thread the picture viewer opens and steps through.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessageView } from '../utils/chatMessages.ts';

type RTL = typeof import('@testing-library/react');

let rtl: RTL;
let useChatDraftsAndMedia: typeof import('./useChatDraftsAndMedia.ts').useChatDraftsAndMedia;

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ useChatDraftsAndMedia } = await import('./useChatDraftsAndMedia.ts'));
});

afterEach(() => rtl.cleanup());

const message = (id: string, type: ChatMessageView['type'], mimetype: string): ChatMessageView => ({
  id,
  waMessageId: `wamid.${id}`,
  chatId: '15551234567@c.us',
  from: '15551234567@c.us',
  to: 'me',
  body: 'New this week',
  type,
  direction: 'incoming',
  timestamp: 1_700_000_000,
  createdAt: new Date(1_700_000_000_000).toISOString(),
  metadata: { media: { mimetype, data: 'AAAA' } },
});

test('the picture above a text or of a product opens in the viewer, as a photo does', () => {
  const messages = [
    message('photo', 'image', 'image/jpeg'),
    message('prompt', 'text', 'image/jpeg'),
    message('invoice', 'text', 'application/pdf'),
    message('shoe', 'product', 'image/jpeg'),
  ];
  const { result } = rtl.renderHook(() =>
    useChatDraftsAndMedia({ selectedSessionId: 's1', activeChat: null, messages }),
  );

  assert.deepEqual(
    result.current.imageMedia.map(item => item.id),
    ['photo', 'prompt', 'shoe'],
  );
  rtl.act(() => result.current.handleOpenImage('shoe'));
  assert.equal(result.current.lightboxIndex, 2);
});
