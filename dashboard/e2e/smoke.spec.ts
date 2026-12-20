import { expect, test } from '@playwright/test';

async function mockDashboardApis(page: import('@playwright/test').Page, opts: { authenticated: boolean }) {
  let authed = opts.authenticated;

  await page.route('**/socket.io/**', route => route.abort());
  await page.routeWebSocket('**/socket.io/**', ws => ws.close());

  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api/, '');

    if (path === '/auth/session' && req.method() === 'GET') {
      if (!authed) {
        return route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Unauthorized' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          valid: true,
          apiKeyId: 'smoke-key-1',
          role: 'admin',
          scoped: false,
          engineType: 'baileys',
          deniedPermissions: [],
        }),
      });
    }

    if (path === '/auth/session' && req.method() === 'POST') {
      authed = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          valid: true,
          apiKeyId: 'smoke-key-1',
          role: 'admin',
          scoped: false,
          engineType: 'baileys',
          deniedPermissions: [],
        }),
      });
    }

    if (path === '/health' || path === '/health/ready') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ok', version: '0.41.0', details: {} }),
      });
    }

    if (path === '/sessions') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'smoke-sess',
            name: 'Smoke Session',
            status: 'ready',
            engine: 'baileys',
            phone: '628111000000',
            pushName: 'OpenWA Smoke',
            config: {},
          },
        ]),
      });
    }

    if (path === '/sessions/stats/overview') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total: 1,
          active: 1,
          ready: 1,
          disconnected: 0,
          byStatus: { ready: 1 },
        }),
      });
    }

    if (path === '/stats/overview') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sessions: { active: 1, total: 1, byStatus: { ready: 1 } },
          messages: { sent: 12, received: 8, failed: 0, today: { sent: 3, received: 2 } },
        }),
      });
    }

    if (path === '/stats/messages') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          timeSeries: [],
          byType: {},
          bySession: [],
          topChats: [],
        }),
      });
    }

    if (path.startsWith('/sessions/smoke-sess/chats')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: '628123456789@c.us',
            name: 'Smoke Contact',
            isGroup: false,
            kind: 'individual',
            unreadCount: 1,
            timestamp: 1700000000,
            archived: false,
            pinned: false,
            muted: false,
          },
        ]),
      });
    }

    if (path.startsWith('/sessions/smoke-sess/contacts')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(path.includes('profile-pictures') ? { pictures: {} } : []),
      });
    }

    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([]),
    });
  });
}

test('renders login screen when unauthenticated with zero uncaught page errors', async ({ page }) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', err => pageErrors.push(err));
  await mockDashboardApis(page, { authenticated: false });

  await page.goto('/');
  await expect(page.locator('#apiKey')).toBeVisible();
  await expect(page.locator('button[type="submit"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('signs in, renders overview, and navigates to Chats list cleanly', async ({ page }) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', err => pageErrors.push(err));
  await mockDashboardApis(page, { authenticated: false });

  await page.goto('/');
  await page.locator('#apiKey').fill('owa_smoke_test_key');
  await page.locator('button[type="submit"]').click();

  await expect(page.locator('nav')).toBeVisible();
  await expect(page.locator('a[href="/chats"]')).toBeVisible();
  await expect(page.getByText('1 running')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('undefined');

  await page.locator('a[href="/chats"]').click();
  await expect(page.locator('[role="tablist"]')).toBeVisible();
  await expect(page.locator('.chats-list')).toBeVisible();
  await expect(page.getByText('Smoke Contact')).toBeVisible();
  expect(pageErrors).toEqual([]);
});
