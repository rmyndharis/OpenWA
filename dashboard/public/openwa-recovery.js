// Network only. Never store dashboard content, intercept API calls or replay a mutation.
const pages = new Set([
  '/',
  '/sessions',
  '/chats',
  '/webhooks',
  '/templates',
  '/auto-replies',
  '/api-keys',
  '/logs',
  '/message-tester',
  '/infrastructure',
  '/plugins',
]);

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || req.mode !== 'navigate') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !pages.has(url.pathname)) return;
  event.respondWith(recover(req));
});

async function recover(req) {
  let response = await fetch(req);
  // Leave a persistent failure visible, including Render's original diagnostic ID.
  for (const ms of [1000, 4000, 10000]) {
    if (![502, 503, 504].includes(response.status) || response.headers.has('Retry-After')) break;
    await new Promise(resolve => setTimeout(resolve, ms));
    if (req.signal.aborted) break;
    let next;
    try {
      next = await fetch(req);
    } catch {
      break;
    }
    if (response.body) void response.body.cancel().catch(() => {});
    response = next;
  }
  return response;
}
