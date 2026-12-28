import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateWAMessageContent } from '@whiskeysockets/baileys';

// No socket, account, or recipient: verify the installed upstream library's actual protobuf builder.
test('native quick replies and URL actions produce typed flow controls', async () => {
  const q = await generateWAMessageContent({ interactive: { body: 'Confirm?', nativeFlow: { buttons: [
    { type: 'quick_reply', id: 'yes', text: 'Yes' },
  ] } } }, {});
  const flow = q.interactiveMessage.nativeFlowMessage;
  assert.equal(q.interactiveMessage.body.text, 'Confirm?');
  assert.equal(flow.buttons[0].name, 'quick_reply');
  assert.deepEqual(JSON.parse(flow.buttons[0].buttonParamsJson), { display_text: 'Yes', id: 'yes' });

  const link = await generateWAMessageContent({ interactive: { body: 'Link', nativeFlow: { buttons: [
    { type: 'cta_url', text: 'Open', url: 'https://example.com/appointment' },
  ] } } }, {});
  assert.equal(link.interactiveMessage.nativeFlowMessage.buttons[0].name, 'cta_url');
  assert.equal(JSON.parse(link.interactiveMessage.nativeFlowMessage.buttons[0].buttonParamsJson).url, 'https://example.com/appointment');
});

test('the copy card and quick reply retain the exact code and reply ID', async () => {
  const message = await generateWAMessageContent({ interactive: {
    body: 'Example code DEMO123',
    nativeFlow: { limitedTimeOffer: { text: 'Copy code', copyCode: 'DEMO123' },
      buttons: [{ type: 'quick_reply', text: 'Not requested', id: 'not_requested' }] },
  } }, {});
  const flow = message.interactiveMessage.nativeFlowMessage;
  assert.equal(message.interactiveMessage.body.text, 'Example code DEMO123');
  assert.equal(JSON.parse(flow.messageParamsJson).limited_time_offer.copy_code, 'DEMO123');
  assert.equal(JSON.parse(flow.buttons[0].buttonParamsJson).id, 'not_requested');
});
