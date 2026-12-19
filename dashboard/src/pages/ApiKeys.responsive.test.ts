import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decl, readRules } from '../test-helpers/css-rules.ts';

// On a phone the key table becomes a stack of cards. The name keeps white-space: nowrap from the table layout,
// so a long name ran out of its card and out of the viewport.
const rules = readRules(new URL('./ApiKeys.css', import.meta.url));

test('a long key name wraps inside its card on a phone', () => {
  const card = rules.filter(
    r =>
      r.media === '@media (max-width: 768px)' &&
      r.selectors.includes('.api-keys-page .keys-table tbody tr.table-row td:first-child .name-cell'),
  );
  assert.equal(card.length, 1, 'no mobile rule for the name in the card');
  assert.equal(decl(card[0].body, 'white-space'), 'normal');
  assert.equal(decl(card[0].body, 'overflow-wrap'), 'anywhere');
});

// The expiry field and Remove expiry sat in a row that never wrapped, so in a phone-width key dialog, and in Indonesian
// even on a desktop, the button ran past the dialog's edge and its label was cut off.
test('the expiry row wraps rather than pushing Remove expiry out of the key dialog', () => {
  const row = rules.filter(r => r.media === '' && r.selectors.includes('.api-keys-page .key-expiry-row'));
  assert.equal(row.length, 1, 'expected one rule for the expiry row');
  assert.equal(decl(row[0].body, 'flex-wrap'), 'wrap');
  // The dialog gives every input width: 100%, which as the flex basis would put Remove expiry on a line of its own
  // even where both fit.
  const input = rules.filter(r => r.media === '' && r.selectors.includes('.api-keys-page .key-expiry-row input'));
  assert.equal(input.length, 1, 'expected one rule for the expiry field');
  assert.equal(decl(input[0].body, 'width'), 'auto');
});

// Every cell keeps its text on one line, so the table needs from about 1180px of window beside the 260px sidebar (two
// plain keys, in Arabic) to about 1450px (a key with IP, chat and expiry limits, in German), and the cards start only
// at 768px. Over that range the row actions (edit, revoke, delete) were the cell that ran out of the scroll container,
// and nothing at rest says an overlay scrollbar has more to show. Hiding columns or starting the cards later does not
// fit: the width the table needs depends on the keys and the language, and the limits are what an admin checks before
// a revoke. So the last cell is pinned to the inline end of the container: the actions stay in reach at any width and
// in either direction.
const TABLE = '.api-keys-page .keys-table';
const HEADER_CELL = `${TABLE} thead tr.table-row.header th:last-child`;
const ROW_CELL = `${TABLE} tbody tr.table-row td:last-child`;
// Starts where (max-width: 768px), the cards, ends: 768.02px is the first width that query no longer matches.
const TABLE_LAYOUT = '@media (min-width: 768.02px)';

test('the row actions stay in reach at the inline end of a table wider than its container', () => {
  const pinned = rules.filter(
    r => r.selectors.includes(HEADER_CELL) && r.selectors.includes(ROW_CELL) && decl(r.body, 'position') === 'sticky',
  );
  assert.equal(pinned.length, 1, 'expected one rule that pins the actions cell');
  assert.equal(pinned[0].media, TABLE_LAYOUT, 'the actions cell is pinned outside the table layout');
  assert.equal(decl(pinned[0].body, 'inset-inline-end'), '0');
});

// At 1440px desktop width (container clientWidth 1114px beside the 260px sidebar), all eight columns must fit
// inside the container with zero horizontal overflow so sticky Actions never covers Status or Last Used.
test('desktop table uses fixed layout and compact padding so all columns fit inside 1114px at 1440px', () => {
  for (const selector of [`${TABLE} thead tr.table-row.header th`, `${TABLE} tbody tr.table-row td`]) {
    const own = rules.filter(r => r.media === '' && r.selectors.includes(selector));
    assert.equal(own.length, 1, `expected one rule for ${selector}`);
    assert.equal(decl(own[0].body, 'padding'), '0.875rem 0.625rem');
  }
  const fixedTable = rules.find(
    r => r.media === TABLE_LAYOUT && r.selectors.includes(TABLE) && decl(r.body, 'table-layout') === 'fixed',
  );
  assert.ok(fixedTable, 'expected desktop table-layout: fixed rule');
  const minWidthMatch = decl(fixedTable.body, 'min-width')?.match(/^(\d+)px$/);
  assert.ok(minWidthMatch, 'expected explicit px min-width on desktop table');
  assert.ok(
    Number(minWidthMatch[1]) <= 1114,
    `desktop table min-width (${minWidthMatch[1]}px) exceeds 1114px container width at 1440px viewport`,
  );

  // Sum explicit pixel column widths + percentage columns at 1114px and ensure the remaining Restrictions column
  // still keeps comfortable room (>= 150px) so no column overflows or gets covered by sticky Actions.
  const CONTAINER_1440 = 1114;
  let fixedPx = 0;
  let pctSum = 0;
  for (const col of ['name', 'key', 'role', 'sessions', 'isActive', 'lastUsed', 'actions']) {
    const rule = rules.find(r => r.media === TABLE_LAYOUT && r.selectors.includes(`${TABLE} th.col-${col}`));
    assert.ok(rule, `expected desktop width rule for th.col-${col}`);
    const w = decl(rule.body, 'width') ?? '';
    if (w.endsWith('px')) fixedPx += Number(w.slice(0, -2));
    else if (w.endsWith('%')) pctSum += Number(w.slice(0, -1));
    else assert.fail(`unexpected width unit for th.col-${col}: ${w}`);
  }
  const remainingForRestrictions = CONTAINER_1440 - fixedPx - (CONTAINER_1440 * pctSum) / 100;
  assert.ok(
    remainingForRestrictions >= 150,
    `remaining width for restrictions column (${remainingForRestrictions.toFixed(1)}px) is too narrow at 1440px`,
  );

  for (const sel of [
    '.api-keys-page .name-cell',
    '.api-keys-page .sessions-cell',
    '.api-keys-page .restriction-badge',
    '.api-keys-page .key-cell code',
    '.api-keys-page .permission-badge',
    '.api-keys-page .status-badge',
    '.api-keys-page .last-used',
  ]) {
    const own = rules.find(r => r.media === '' && r.selectors.includes(sel));
    assert.ok(own, `expected base rule for ${sel}`);
    assert.equal(decl(own.body, 'max-width'), '100%', `${sel} must bound max-width to its column`);
    assert.equal(decl(own.body, 'overflow'), 'hidden', `${sel} must clip overflowing localized text`);
    assert.equal(decl(own.body, 'text-overflow'), 'ellipsis', `${sel} must ellipsize rather than push column width`);
  }

  const headerRule = rules.find(r => r.media === '' && r.selectors.includes(`${TABLE} thead tr.table-row.header th`));
  assert.ok(headerRule, 'expected header cell rule');
  assert.equal(decl(headerRule.body, 'overflow'), 'hidden', 'header cells must clip long localized headings');
  assert.equal(
    decl(headerRule.body, 'text-overflow'),
    'ellipsis',
    'header cells must ellipsize long localized headings',
  );
});

test('the phone cards leave their action row where it is', () => {
  const phone = rules.filter(
    r => r.media === '@media (max-width: 768px)' && r.selectors.some(s => s === HEADER_CELL || s === ROW_CELL),
  );
  assert.ok(phone.length > 0, 'expected the card rules for the last cell');
  for (const r of phone) assert.equal(decl(r.body, 'position'), undefined, `${r.selectors.join(', ')} pins the cell`);
});

// The pinned cell hides what slides under it, so it cannot be as translucent as its row: it paints the tint of the
// row it is in over white, in each state of the row (rest, even, hover), and the header cell keeps its own opaque fill.
test('the pinned cell is opaque and keeps the tint of its row', () => {
  const background = (media: string, selector: string): string => {
    const own = rules.find(r => r.media === media && r.selectors.includes(selector) && decl(r.body, 'background'));
    assert.ok(own, `no rule for ${selector}`);
    return decl(own.body, 'background')!.replace(/\s+/g, ' ');
  };
  const over = (tint: string): string => `linear-gradient(${tint}, ${tint}), var(--bg-white)`;
  assert.equal(background('', `${TABLE} thead tr.table-row.header th`), 'var(--bg-light)');
  assert.equal(background(TABLE_LAYOUT, ROW_CELL), 'var(--bg-white)');
  for (const state of [':nth-child(even)', ':hover']) {
    assert.equal(
      background(TABLE_LAYOUT, `${TABLE} tbody tr.table-row${state} td:last-child`),
      over(background('', `${TABLE} tbody tr.table-row${state}`)),
      `the pinned cell of a ${state} row is not its tint over white`,
    );
  }
});
