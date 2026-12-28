// A dialog gives the focus back to the control that opened it. For a delete that is the row's own button, which leaves
// the page once the list is read again: the focus fell to the document, and the next Tab started from the top of it.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, useEffect, useState } from 'react';

let rtl: typeof import('@testing-library/react');
let Modal: (typeof import('./Modal.tsx'))['Modal'];

before(async () => {
  const { installJsdomGlobals } = await import('../test-helpers/jsdom.ts');
  await installJsdomGlobals();
  // jsdom lays nothing out; the dialog looks for controls that are drawn.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement;
    },
  });
  rtl = await import('@testing-library/react');
  ({ Modal } = await import('./Modal.tsx'));
});

afterEach(() => rtl.cleanup());

/** What the list is once it has been read again. */
let readAgain: (rows: string[]) => void;
function Page() {
  const [rows, setRows] = useState(['a', 'b', 'c']);
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    readAgain = setRows;
  }, []);
  return h(
    'main',
    null,
    h('input', { 'aria-label': 'Search' }),
    h(
      'ul',
      null,
      rows.map(row => h('li', { key: row }, h('button', { onClick: () => setTarget(row) }, `Delete ${row}`))),
    ),
    target &&
      h(Modal, {
        open: true,
        onClose: () => setTarget(null),
        title: 'Delete?',
        children: h('button', { onClick: () => setTarget(null) }, 'Confirm'),
      }),
  );
}

const button = (name: string) => rtl.screen.getByRole('button', { name });
/** The name of what has the focus: never two DOM nodes compared. */
const focused = () => {
  const active = document.activeElement;
  return active === document.body ? 'the document' : (active?.getAttribute('aria-label') ?? active?.textContent);
};
function openAndConfirm(row: string): void {
  rtl.act(() => button(`Delete ${row}`).focus());
  rtl.fireEvent.click(button(`Delete ${row}`));
  rtl.fireEvent.click(button('Confirm'));
  assert.equal(focused(), `Delete ${row}`);
}
const reads = (rows: string[]) => rtl.act(async () => readAgain(rows));

test('the focus goes to the control nearest to a row that its dialog deleted', async () => {
  rtl.render(h(Page));
  openAndConfirm('b');
  await reads(['a', 'c']);
  assert.equal(focused(), 'Delete c');
  // The last row has none after it.
  openAndConfirm('c');
  await reads(['a']);
  assert.equal(focused(), 'Delete a');
  openAndConfirm('a');
  await reads([]);
  assert.equal(focused(), 'Search');
});

test('focus that has moved on by then is left where it is', async () => {
  rtl.render(h(Page));
  openAndConfirm('b');
  rtl.act(() => rtl.screen.getByLabelText('Search').focus());
  await reads(['a', 'c']);
  assert.equal(focused(), 'Search');

  // Nor does a dialog that deleted nothing hold on to the focus of its row.
  openAndConfirm('a');
  await reads(['c', 'a']);
  assert.equal(focused(), 'Delete a');
});
