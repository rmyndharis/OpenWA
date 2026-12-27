import '../test-helpers/register-hooks.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canAccessDashboardPage, DASHBOARD_PAGE_CAPABILITIES } from './dashboardAccess.ts';

test('every dashboard page is visible with an empty capability blocklist', () => {
  for (const path of Object.keys(DASHBOARD_PAGE_CAPABILITIES)) {
    assert.equal(canAccessDashboardPage(path as keyof typeof DASHBOARD_PAGE_CAPABILITIES, []), true, path);
  }
});

test('a page is hidden when any capability its primary surface needs is blocked', () => {
  assert.equal(canAccessDashboardPage('/sessions', ['sessions:read']), false);
  assert.equal(canAccessDashboardPage('/chats', ['chats:read']), false);
  assert.equal(canAccessDashboardPage('/chats', ['messages:read']), false);
  assert.equal(canAccessDashboardPage('/message-tester', ['sessions:read']), false);
  assert.equal(canAccessDashboardPage('/message-tester', ['messages:send']), false);
  assert.equal(canAccessDashboardPage('/webhooks', ['messages:read']), true);
});

test('Auto Reply needs what it reads, and stays for a key that may only look at the rules', () => {
  assert.equal(canAccessDashboardPage('/autoreply', ['automation:read']), false);
  assert.equal(canAccessDashboardPage('/autoreply', ['sessions:read']), false);
  assert.equal(canAccessDashboardPage('/autoreply', ['automation:write', 'messages:send', 'chats:read']), true);
});

test('Chats and Templates need the session list, and the overview does not need statistics', () => {
  // Both pages start from GET /sessions: without it neither can show anything but the refusal.
  assert.equal(canAccessDashboardPage('/chats', ['sessions:read']), false);
  assert.equal(canAccessDashboardPage('/templates', ['sessions:read']), false);
  // The overview's statistics are a part of it only an unscoped admin reads, and the page does not send them to a key
  // blocking stats:read; its session list is what it needs.
  assert.equal(canAccessDashboardPage('/', ['stats:read']), true);
  assert.equal(canAccessDashboardPage('/', ['sessions:read']), false);
});
