// The SSS Global Apex stack must stay separate from openwa-prod. Reads the generated stack.yml as text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const stack = readFileSync(new URL('./stack.yml', import.meta.url), 'utf8');
const env = Object.fromEntries([...stack.matchAll(/^ +- ([A-Z0-9_]+)=(.*)$/gm)].map(m => [m[1], m[2]]));

// Keys directly under a top-level section.
const keysOf = section => {
  const body = stack.split(new RegExp(`^${section}:\\n`, 'm'))[1]?.split(/^\S/m)[0] ?? '';
  return [...body.matchAll(/^ {2}([\w-]+):/gm)].map(m => m[1]);
};

// The block of one service.
const service = name => stack.split(new RegExp(`^ {2}${name}:\\n`, 'm'))[1]?.split(/^ {0,2}\S/m)[0] ?? '';

test('only the API and its MCP gateway, with their own containers, volumes and network', () => {
  assert.deepEqual(keysOf('services'), ['mcp-oauth-gateway', 'openwa-api']);
  assert.deepEqual(keysOf('volumes'), ['openwa-sssga-data', 'openwa-sssga-mcp-oauth-gateway-data']);
  assert.deepEqual(keysOf('networks'), ['openwa-sssga-network']);
  assert.match(stack, /^ +container_name: openwa-sssga-api$/m);
  assert.match(stack, /^ +name: openwa_sssga-data$/m);
  assert.match(stack, /source: openwa-sssga-data\n +target: \/app\/data$/m);
});

test('the gateway is this stack’s own', () => {
  const gateway = service('mcp-oauth-gateway');
  assert.match(gateway, /^ +container_name: openwa-sssga-mcp-oauth-gateway$/m);
  assert.match(gateway, /OAUTH_ISSUER[:=] ?https:\/\/whatsapp\.sssglobalapex\.com$/m);
  assert.match(gateway, /UPSTREAM_URL[:=] ?http:\/\/openwa-api:2785$/m);
  assert.match(gateway, /networks:\n +openwa-sssga-network: null\n +ports:/);
  assert.match(gateway, /source: openwa-sssga-mcp-oauth-gateway-data\n +target: \/data$/m);
  assert.match(stack, /^ +name: openwa_sssga-mcp-oauth-gateway-data$/m);
});

test('nothing from openwa-prod', () => {
  // The service key and the image are the shared build; every other name must be this stack's own.
  assert.doesNotMatch(stack, /container_name: openwa-api\b/);
  for (const name of [
    'openwa_openwa-data',
    'openwa-network',
    'openwa-internal-docker',
    'a2a-router',
    'container_name: openwa-mcp-oauth-gateway',
    'openwa_mcp-oauth-gateway-data',
    'watchdog',
    'docker-proxy',
    'docker.sock',
    'sudiptadhara',
  ]) {
    assert.ok(!stack.toLowerCase().includes(name), name);
  }
  assert.doesNotMatch(stack, /WATCHDOG_|S3_|REDIS_(?!ENABLED)|MCP_(IP_)?RATE|METRICS_TOKEN/);
});

test('its own identity and database', () => {
  const url = 'https://whatsapp.sssglobalapex.com';
  const expected = {
    NODE_ID: 'openwa-sssga',
    NODE_URL: url,
    BASE_URL: url,
    DASHBOARD_URL: url,
    CORS_ORIGINS: url,
    DATABASE_TYPE: 'postgres',
    DATABASE_HOST: 'db.lan',
    DATABASE_NAME: 'openwa_sssga',
    DATABASE_USERNAME: 'openwa_sssga_user',
    REDIS_ENABLED: 'false',
    CACHE_ENABLED: 'false',
    STORAGE_TYPE: 'local',
    MCP_ENABLED: 'true',
    QUEUE_PREFIX: 'openwa-sssga',
    DOCKER_HOST: '',
  };
  for (const [key, value] of Object.entries(expected)) assert.equal(env[key], value, key);
});

test('published on the reserved LAN port only', () => {
  assert.match(stack, /ports:\n +- host_ip: 192\.168\.10\.118\n.*\n.*\n +published: "2787"\n +target: 2785\n/);
  assert.equal(stack.match(/published:/g).length, 1);
  assert.match(service('mcp-oauth-gateway'), /published: "2787"/);
  assert.doesNotMatch(service('openwa-api'), /^ +ports:/m);
});

test('no secret values', () => {
  for (const key of ['DATABASE_PASSWORD', 'API_MASTER_KEY', 'API_KEY_PEPPER', 'BOOTSTRAP_KEY_FILE']) {
    assert.equal(env[key], `\${${key}:-}`, key);
  }
  for (const [key, value] of Object.entries(env)) {
    if (/(PASSWORD|SECRET|TOKEN|PEPPER|_KEY)$/.test(key)) assert.ok(value === `\${${key}:-}`, key);
  }
});
