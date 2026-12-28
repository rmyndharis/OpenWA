import '../test-helpers/register-hooks.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TFunction } from 'i18next';
import { conditionSummary } from './enumLabels.ts';

// The last part of the key stands for its translation.
const t = ((key: string) => key.split('.').pop()) as unknown as TFunction;

test('a condition reads as field, operator and value, with a note when the case counts', () => {
  assert.equal(conditionSummary({ field: 'isGroup', operator: 'is', value: false }, t), 'isGroup is no');
  assert.equal(
    conditionSummary({ field: 'body', operator: 'contains', value: 'Price', caseSensitive: true }, t),
    'body contains \u2068"Price"\u2069 · caseSensitive',
  );
});

test('every value of a condition is isolated, so an id keeps its order in a right-to-left page', () => {
  assert.equal(
    conditionSummary({ field: 'sender', operator: 'is', value: ['15550001111@c.us', '15550002222@c.us'] }, t),
    'sender is \u206815550001111@c.us\u2069, \u206815550002222@c.us\u2069',
  );
});
