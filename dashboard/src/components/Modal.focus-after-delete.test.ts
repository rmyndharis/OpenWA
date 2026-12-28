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

afterEach(() => {
  rtl.cleanup();
  mounted = false;
});

/** What the list is once it has been read again. */
let readAgain: (rows: string[]) => void;
/** Whether the page holds its row buttons back, as some do while a request runs. */
let hold: (busy: boolean) => void;
/** Whether the page keeps the dialog mounted and only opens and closes it. */
let mounted = false;
function Page() {
  const [rows, setRows] = useState(['a', 'b', 'c']);
  const [linked, setLinked] = useState(['a', 'b', 'c']);
  const [waiting, setWaiting] = useState(['a', 'b', 'c']);
  const [stuck, setStuck] = useState(['a', 'b', 'c']);
  const [target, setTarget] = useState<{ row: string; act: string } | null>(null);
  const [secret, setSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    readAgain = setRows;
    hold = setBusy;
  }, []);
  const action = (row: string, act: string, onClick = () => setTarget({ row, act })) =>
    h('button', {
      key: act,
      className: 'icon-btn',
      title: act,
      'aria-label': `${act} ${row}`,
      disabled: busy,
      onClick,
    });
  const confirm = () => {
    if (target?.act === 'Unlink') setLinked(current => current.filter(row => row !== target.row));
    if (target?.act === 'Scan') setWaiting(current => current.filter(row => row !== target.row));
    if (target?.act === 'Kill') setStuck(current => current.filter(row => row !== target.row));
    if (target?.act === 'Renew') setSecret(true);
    setTarget(null);
  };
  return h(
    'main',
    null,
    h('input', { 'aria-label': 'Search' }),
    h(
      'ul',
      null,
      rows.map(row =>
        h(
          'li',
          { key: row },
          waiting.includes(row) && h('div', { key: 'code' }, h('p', null, 'Waits for a scan'), action(row, 'Scan')),
          action(row, 'Test', () => {}),
          action(row, 'Renew'),
          linked.includes(row) && action(row, 'Unlink'),
          action(row, 'Delete'),
          // The last in the row, in a block of its own.
          stuck.includes(row) && h('span', { key: 'stuck' }, action(row, 'Kill')),
        ),
      ),
    ),
    (target || mounted) &&
      h(Modal, {
        open: target !== null,
        onClose: () => setTarget(null),
        title: 'Sure?',
        children: h('button', { onClick: confirm }, 'Confirm'),
      }),
    secret &&
      h(Modal, {
        open: true,
        onClose: () => setSecret(false),
        title: 'New secret',
        children: h('button', { onClick: () => setSecret(false) }, 'Done'),
      }),
  );
}

const button = (name: string) => rtl.screen.getByRole('button', { name });
/** The name of what has the focus: never two DOM nodes compared. */
const focused = () => {
  const active = document.activeElement;
  return active === document.body ? 'the document' : (active?.getAttribute('aria-label') ?? active?.textContent);
};
function open(name: string): void {
  rtl.act(() => button(name).focus());
  rtl.fireEvent.click(button(name));
}
function openAndConfirm(name: string): void {
  open(name);
  rtl.fireEvent.click(button('Confirm'));
  assert.equal(focused(), name);
}
const reads = (rows: string[]) => rtl.act(async () => readAgain(rows));
const holds = (busy: boolean) => rtl.act(async () => hold(busy));

// Not the first button of that row, which acts at once: an Enter meant for the dialog that has just closed would press it.
test('the focus goes to the same button of the row nearest to one that its dialog deleted', async () => {
  rtl.render(h(Page));
  openAndConfirm('Delete b');
  await reads(['a', 'c']);
  assert.equal(focused(), 'Delete c');
  // The last row has none after it.
  openAndConfirm('Delete c');
  await reads(['a']);
  assert.equal(focused(), 'Delete a');
  openAndConfirm('Delete a');
  await reads([]);
  assert.equal(focused(), 'Search');
});

test('focus that has moved on by then is left where it is', async () => {
  rtl.render(h(Page));
  openAndConfirm('Delete b');
  rtl.act(() => rtl.screen.getByLabelText('Search').focus());
  await reads(['a', 'c']);
  assert.equal(focused(), 'Search');

  // Nor does a dialog that deleted nothing hold on to the focus of its row.
  openAndConfirm('Delete a');
  await reads(['c', 'a']);
  assert.equal(focused(), 'Delete a');
});

test('a button that is held back until after its dialog has closed is waited for', async () => {
  rtl.render(h(Page));
  open('Delete b');
  await holds(true);
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  assert.equal(focused(), 'the document');
  const held = button('Delete b');
  const given: unknown[] = [];
  held.focus = options => {
    given.push(options);
    HTMLElement.prototype.focus.call(held, options);
  };
  await holds(false);
  assert.equal(focused(), 'Delete b');
  // The page can have been scrolled since the dialog closed, and is not taken back to the button.
  assert.deepEqual(given, [{ preventScroll: true }]);
  await reads(['a', 'c']);
  assert.equal(focused(), 'Delete c');

  // Given back once: a press beside every control lets go of it, and the next read does not fetch it back.
  open('Delete c');
  await holds(true);
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  await holds(false);
  rtl.act(() => button('Delete c').blur());
  await reads(['a', 'c', 'd']);
  assert.equal(focused(), 'the document');

  // Nor is it fetched from where it has gone in the meantime.
  open('Delete c');
  await holds(true);
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  rtl.act(() => rtl.screen.getByLabelText('Search').focus());
  await holds(false);
  assert.equal(focused(), 'Search');
});

for (const kept of [false, true]) {
  test(`a row that is gone before its ${kept ? 'mounted ' : ''}dialog closes leaves the focus near it as well`, async () => {
    mounted = kept;
    rtl.render(h(Page));
    open('Delete b');
    await reads(['a', 'c']);
    await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
    assert.equal(focused(), 'Delete c');
  });
}

test('a button that leaves its row hands the focus to the next one in it, not to another row', async () => {
  rtl.render(h(Page));
  open('Unlink b');
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  assert.equal(focused(), 'Delete b');
  // As does one that leaves with the block it is in.
  open('Scan b');
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  assert.equal(focused(), 'Test b');
  // Behind the last one of a row comes the row after it.
  open('Kill b');
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  assert.equal(focused(), 'Delete b');
});

test('a dialog that follows on the first does not lose the button both came from', async () => {
  rtl.render(h(Page));
  open('Renew b');
  await holds(true);
  await rtl.act(async () => rtl.fireEvent.click(button('Confirm')));
  await holds(false);
  assert.equal(focused(), 'Close', 'the second dialog has the focus while it is open');
  await rtl.act(async () => rtl.fireEvent.click(button('Done')));
  assert.equal(focused(), 'Renew b');
});
