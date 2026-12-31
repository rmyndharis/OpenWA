// Read-only, on-demand Render deployment checks. No WhatsApp message is sent.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FREE_HOURS = 750;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function planHours(days, primaryHours, secondaryHours = 0, otherHours = 0) {
  if (!Number.isInteger(days) || days < 28 || days > 31 ||
      ![primaryHours, secondaryHours].every(n => Number.isFinite(n) && n >= 0 && n <= 24) ||
      !Number.isFinite(otherHours) || otherHours < 0) {
    throw new Error('Use days=28..31, daily service hours=0..24 and nonnegative other workspace hours.');
  }
  const expected = Math.round((days * (primaryHours + secondaryHours) + otherHours) * 100) / 100;
  return { expectedInstanceHours: expected, workspaceLimit: FREE_HOURS,
    remainingHours: Math.round((FREE_HOURS - expected) * 100) / 100,
    withinLimit: expected <= FREE_HOURS };
}

function baseUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Set OPENWA_URL to your gateway HTTPS origin.'); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use an HTTPS origin only (HTTP is allowed only for local tests).');
  }
  return url.origin;
}

export async function checkGateway({
  url, apiKey, fetcher = fetch, wait = sleep, attempts = 10, delayMs = 5000, timeoutMs = 10000,
}) {
  const origin = baseUrl(url);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new Error('Invalid readiness attempt count.');
  const get = async (path, key) => {
    const headers = { accept: 'application/json', ...(key ? { 'X-API-Key': key } : {}) };
    try {
      return await fetcher(origin + path, { method: 'GET', headers, redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    } catch { return null; }
  };
  let ready = false;
  let readinessHttp = null;
  for (let i = 0; i < attempts; i++) {
    const response = await get('/api/health/ready');
    readinessHttp = response?.status ?? null;
    if (response?.ok) {
      try {
        const data = await response.json();
        ready = data?.status === 'ok' &&
          data?.details?.mainDatabase?.status === 'up' && data?.details?.dataDatabase?.status === 'up';
      } catch { ready = false; }
    }
    if (ready) break;
    // A 4xx or malformed successful response is a configuration problem, not a cold start.
    if (response && response.status < 500) break;
    if (i < attempts - 1) await wait(delayMs);
  }
  const report = { readiness: ready, readinessHttp, authenticated: false, sessionStatusCounts: {}, checkedSessions: false };
  if (!ready || !apiKey) return report;
  const health = await get('/api/health', apiKey);
  if (!health?.ok) return report;
  try {
    const data = await health.json();
    if (data?.status !== 'ok' || typeof data.version !== 'string' || !data.version) return report;
    report.authenticated = true;
    report.version = data.version;
  } catch { return report; }
  const sessions = await get('/api/sessions?limit=1000', apiKey);
  if (!sessions?.ok) return report;
  try {
    const rows = await sessions.json();
    if (!Array.isArray(rows)) return report;
    const known = new Set(['created','initializing','qr_ready','authenticating','ready','disconnected','action_required','failed']);
    for (const row of rows) {
      const status = known.has(row?.status) ? row.status : 'unknown';
      report.sessionStatusCounts[status] = (report.sessionStatusCounts[status] ?? 0) + 1;
    }
    report.checkedSessions = true;
    report.readySession = (report.sessionStatusCounts.ready ?? 0) > 0;
    report.sessionCount = rows.length;
  } catch { /* No identifying response is printed. */ }
  return report;
}

async function main(argv) {
  const [mode, ...args] = argv;
  if (mode === 'budget') {
    if (args.length < 2 || args.length > 4 || args.some(x => !x.trim())) throw new Error('Usage: budget DAYS PRIMARY_HOURS [SECONDARY_HOURS] [OTHER_WORKSPACE_HOURS]');
    const report = planHours(...args.map(Number));
    console.log(JSON.stringify(report, null, 2));
    return report.withinLimit ? 0 : 2;
  }
  if (mode === 'check' && args.length === 0) {
    const report = await checkGateway({ url: process.env.OPENWA_URL, apiKey: process.env.OPENWA_API_KEY });
    console.log(JSON.stringify(report, null, 2));
    return report.readiness && report.authenticated && report.checkedSessions && report.readySession ? 0 : 2;
  }
  console.log('Usage: node scripts/render-free-doctor.mjs budget DAYS PRIMARY_HOURS [SECONDARY_HOURS] [OTHER_WORKSPACE_HOURS]\n       node scripts/render-free-doctor.mjs check  (set OPENWA_URL and OPENWA_API_KEY in your local shell)');
  return 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error instanceof Error ? error.message : 'Deployment check failed');
    process.exitCode = 1;
  });
}
