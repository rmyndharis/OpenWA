// Text typed into a contact field and not added is no part of the filters, and neither is a list pasted as one entry:
// the gateway takes that as the id of one chat, which matches nobody in it. Saved so, an exclusion lets through people
// its author sees in the field. The field says that the text is not added, and the form learns that some is left.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useEffect, useState } from 'react';
import type { WebhookFilters } from '../services/api.ts';

let rtl: typeof import('@testing-library/react');
let FilterBuilder: (typeof import('./FilterBuilder.tsx'))['FilterBuilder'];

const NOT_ADDED =
  'This text is not part of the condition. Add one number or WhatsApp ID at a time, or clear the field.';

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ FilterBuilder } = await import('./FilterBuilder.tsx'));
});

afterEach(() => rtl.cleanup());

let filters: WebhookFilters | null;
let textsLeft: number;
function Harness() {
  const [value, setValue] = useState<WebhookFilters | null>({
    conditions: ['sender', 'recipient'].map(field => ({ field, operator: 'isNot', value: [] })),
  });
  const [left, setTextsLeft] = useState(0);
  useEffect(() => {
    filters = value;
    textsLeft = left;
  });
  return createElement(FilterBuilder, { filters: value, onChange: setValue, chats: [], setTextsLeft });
}

const fields = () => Array.from(document.querySelectorAll<HTMLInputElement>('.chips-text'));
const notes = () => Array.from(document.querySelectorAll('[role="status"]'), note => note.textContent);
const values = (at: number) => filters?.conditions[at]?.value;
function type(at: number, value: string): void {
  rtl.fireEvent.focus(fields()[at]);
  rtl.fireEvent.change(fields()[at], { target: { value } });
}
const enter = (at: number) => rtl.fireEvent.keyDown(fields()[at], { key: 'Enter' });

test('a list of ids or numbers is not added as one entry, and the field says to add one at a time', () => {
  rtl.render(createElement(Harness));
  for (const list of [
    '15550001111@c.us, 15550002222@c.us',
    '15550001111@c.us 15550002222@c.us',
    '15550001111@c.us15550002222@c.us',
    '15550001111@c.us;',
    '5551111, 5552222',
  ]) {
    type(0, list);
    assert.deepEqual(notes(), [NOT_ADDED], `nothing says why this is not added: ${list}`);
    enter(0);
    assert.deepEqual(values(0), [], `added as one entry: ${list}`);
    assert.equal(textsLeft, 1);
  }
  type(0, ' 15550001111@C.US ');
  assert.deepEqual(notes(), []);
  enter(0);
  assert.deepEqual(values(0), ['15550001111@c.us']);
  assert.equal(textsLeft, 0);
});

test('a number typed and left in the field is counted until it is added, cleared, or its condition is gone', async () => {
  rtl.render(createElement(Harness));
  type(0, '15550002222');
  assert.deepEqual(notes(), [], 'the open list offers to add it');
  rtl.fireEvent.blur(fields()[0]);
  await rtl.waitFor(() => assert.deepEqual(notes(), [NOT_ADDED]));
  assert.equal(textsLeft, 1);
  type(1, '15550003333');
  assert.equal(textsLeft, 2);
  enter(1);
  assert.equal(textsLeft, 1);
  assert.deepEqual([values(0), values(1)], [[], ['15550003333@c.us']]);

  type(0, '  ');
  assert.equal(textsLeft, 0);
  assert.deepEqual(notes(), []);

  type(0, 'ali');
  assert.equal(textsLeft, 1);
  rtl.fireEvent.click(rtl.screen.getAllByTitle('Remove condition')[0]);
  assert.equal(textsLeft, 0, 'a condition that is gone still counts');
});
