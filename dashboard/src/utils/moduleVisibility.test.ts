// Unit tests for dashboard module visibility (moduleVisibility.ts). The rules
// pinned here: null means all enabled (never lock menus away on missing data),
// the dashboard home and Settings are always on, the Sessions route stays
// reachable while menu-hidden, and a full checkbox selection saves as null so
// future menus appear by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODULE_KEYS,
  TOGGLEABLE_MODULE_KEYS,
  filterNavItemsByModules,
  isModuleEnabled,
  isRouteEnabled,
  moduleSelectionFromEnabled,
  moduleSelectionPayload,
} from './moduleVisibility.ts';

test('null or missing list enables every module', () => {
  for (const key of MODULE_KEYS) {
    assert.equal(isModuleEnabled(key, null), true, key);
    assert.equal(isModuleEnabled(key, undefined), true, key);
    assert.equal(isRouteEnabled(key, null), true, key);
  }
});

test('a list enables exactly its keys (plus the always-on dashboard home)', () => {
  const enabled = ['sessions', 'send', 'emailSettings'];
  assert.equal(isModuleEnabled('send', enabled), true);
  assert.equal(isModuleEnabled('flow', enabled), false);
  assert.equal(isModuleEnabled('dashboard', enabled), true);
  assert.equal(isModuleEnabled('dashboard', []), true);
  assert.equal(isModuleEnabled('send', []), false);
});

test('sessions route stays reachable while menu-hidden; settings is always on', () => {
  const enabled = ['send'];
  assert.equal(isModuleEnabled('sessions', enabled), false);
  assert.equal(isRouteEnabled('sessions', enabled), true);
  assert.equal(isModuleEnabled('emailSettings', enabled), false);
  assert.equal(isRouteEnabled('emailSettings', enabled), false);
  assert.equal(isModuleEnabled('settings', enabled), true);
  assert.equal(isModuleEnabled('settings', []), true);
  assert.equal(isModuleEnabled('dashboardMenus', []), true);
  assert.equal(isRouteEnabled('settings', []), true);
  assert.equal(isRouteEnabled('flow', enabled), false);
});

test('filterNavItemsByModules keeps enabled items in order', () => {
  const items = MODULE_KEYS.map(key => ({ key }));
  const filtered = filterNavItemsByModules(items, ['send', 'logs']);
  assert.deepEqual(
    filtered.map(item => item.key),
    ['dashboard', 'send', 'logs'],
  );
  assert.equal(filterNavItemsByModules(items, null).length, MODULE_KEYS.length);
});

test('a full selection saves as null; a partial one saves its keys in nav order', () => {
  assert.equal(moduleSelectionPayload(new Set(TOGGLEABLE_MODULE_KEYS)), null);
  assert.deepEqual(moduleSelectionPayload(new Set(['logs', 'send'])), ['send', 'logs']);
  assert.deepEqual(moduleSelectionPayload(new Set()), []);
});

test('selection from an effective list round-trips', () => {
  assert.deepEqual([...moduleSelectionFromEnabled(null)], [...TOGGLEABLE_MODULE_KEYS]);
  assert.deepEqual([...moduleSelectionFromEnabled(['send', 'bogus'])], ['send']);
  assert.deepEqual(moduleSelectionPayload(moduleSelectionFromEnabled(['send', 'logs'])), ['send', 'logs']);
});

test('toggleable keys are every module except the dashboard home', () => {
  assert.equal(TOGGLEABLE_MODULE_KEYS.includes('dashboard' as never), false);
  assert.equal(TOGGLEABLE_MODULE_KEYS.length, MODULE_KEYS.length - 1);
});
