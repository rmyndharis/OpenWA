import {
  DocumentBuilder,
  type OpenAPIObject,
  type OperationObject,
  type ReferenceObject,
  type ResponseObject,
  type SchemaObject,
} from '@nestjs/swagger';

/**
 * Security scheme name for the API key, used both when defining the scheme and
 * when applying it as a global requirement so Swagger UI sends the header.
 */
export const API_KEY_SECURITY_SCHEME = 'X-API-Key';

/**
 * Security scheme name for the METRICS_TOKEN bearer that gates `GET /api/metrics`.
 * The endpoint is @Public() at the API-key guard and enforces the token itself, so the
 * operation carries this scheme (which overrides the document's global X-API-Key
 * requirement per OpenAPI 3) instead of the API-key one.
 */
export const METRICS_BEARER_SCHEME = 'metrics-bearer';

// Routes whose controllers are @Public() — the ApiKeyGuard skips them at runtime, but the
// global X-API-Key requirement applied below would otherwise make the spec claim they need a
// key. Mirror the @Public() decorators: add a path here when you add one there.
export const PUBLIC_PATHS = [
  '/api/health',
  '/api/health/live',
  '/api/health/ready',
  '/api/infra/health',
  '/api/ingress/{pluginId}/{instanceId}/{path}',
];

// Single @Public() operations on paths that also host authenticated methods.
// Clearing only the named method preserves the global X-API-Key requirement on sibling methods.
export const PUBLIC_OPERATIONS = [{ path: '/api/auth/session', method: 'delete' }] as const;

const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace', 'search'] as const;

type PathItem = Record<string, { security?: unknown } | undefined>;

/**
 * The complete field set an OpenAPI 3.0 Path Item Object may carry. The 3.0 schema declares the object
 * `additionalProperties: false` apart from `^x-`, so anything outside this set makes the whole document
 * fail schema validation — not just the path it appears on.
 */
const OPENAPI_3_PATH_ITEM_FIELDS = new Set([
  '$ref',
  'summary',
  'description',
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
  'servers',
  'parameters',
]);

/**
 * Drop path-item entries OpenAPI 3.0 cannot express, so the published document validates.
 *
 * `@nestjs/swagger` expands an `@All()` route over its own hardcoded method list, which includes
 * `search` (`swagger-explorer.js`). SEARCH is a real HTTP method Nest routes at runtime — `RequestMethod`
 * defines it, along with the WebDAV verbs — but OpenAPI 3.0 has no field for it, so publishing the
 * operation trades a documented method for an invalid document. The route keeps answering it; only the
 * unexpressible description of it goes.
 *
 * Written as an allowlist rather than a denylist on purpose: upstream is free to widen its expansion
 * list again (PROPFIND, MKCOL, …), and a denylist would silently let the next one through. Mutates and
 * returns the document.
 */
export function dropUnexpressibleOperations(document: OpenAPIObject): OpenAPIObject {
  for (const item of Object.values(document.paths ?? {})) {
    for (const field of Object.keys(item)) {
      if (!OPENAPI_3_PATH_ITEM_FIELDS.has(field) && !field.startsWith('x-')) {
        delete (item as Record<string, unknown>)[field];
      }
    }
  }
  return document;
}

/**
 * Set `security: []` on every operation of a @Public route so the published spec reflects
 * that no API key is required (an empty `security` array overrides the document's global
 * X-API-Key requirement per OpenAPI 3). Mutates and returns the document.
 */
export function exemptPublicOperations(document: OpenAPIObject): OpenAPIObject {
  for (const path of PUBLIC_PATHS) {
    const item = document.paths?.[path] as PathItem | undefined;
    if (!item) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (op) op.security = [];
    }
  }
  for (const { path, method } of PUBLIC_OPERATIONS) {
    const item = document.paths?.[path] as PathItem | undefined;
    const op = item?.[method];
    if (op) op.security = [];
  }
  return document;
}

/** Component name of the error body every API-key operation answers with. */
export const ERROR_RESPONSE_SCHEMA = 'ErrorResponse';

const ERROR_RESPONSE: SchemaObject = {
  type: 'object',
  required: ['statusCode', 'message'],
  properties: {
    statusCode: { type: 'integer', description: 'The HTTP status, mirrored from the status line.' },
    message: {
      oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      description: 'What went wrong. A detailed validation 400 carries one string per rejected field.',
    },
    error: {
      type: 'string',
      description:
        'The status reason phrase, e.g. "Not Found". Not always present: a body built from a bare message ' +
        'omits it, including an unexpected 500, an oversized-body 413, the throttler 429, ' +
        'a production validation 400, and some errors raised with a plain message, such as the session start 504.',
    },
    code: {
      type: 'string',
      description:
        'A stable machine-readable reason, on some errors only: SESSION_NAME_TEARDOWN_PENDING, ' +
        'SESSION_CREDENTIALS_ON_OTHER_NODE and SESSION_CREDENTIALS_SUPERSEDED (409), ' +
        'SESSION_STOP_INCOMPLETE, SESSION_LOGOUT_INCOMPLETE and SESSION_FORCE_KILL_INCOMPLETE (502), ' +
        'SEND_PACING_LIMITED (429), ' +
        'ENGINE_PAGE_ERROR (500, whatsapp-web.js: WhatsApp Web threw inside the page during a send or status post), ' +
        'ENGINE_PAGE_RELOADING (409, whatsapp-web.js: WhatsApp Web is reloading its page; the request is safe to repeat, except that a repeated channel delete or unsubscription that the first attempt had already applied answers 403), ' +
        'IMPORT_ALREADY_RUNNING, EXPORT_IN_PROGRESS, IMPORT_WOULD_ORPHAN_ENGINES, IMPORT_NESTED_TRANSACTION, ' +
        'IMPORT_SESSION_DELETE_RUNNING, ' +
        'RESTART_DATABASE_NOT_STARTED and RESTART_ALREADY_RUNNING (409), ' +
        'IMPORT_TOO_LARGE (413), ' +
        'EXPORT_STOPPED and IMPORT_STOPPED (503), EXPORT_NO_ROOM_FOR_SNAPSHOT (507), ' +
        'IDEMPOTENCY_KEY_INVALID (400), IDEMPOTENCY_KEY_REUSED (422), ' +
        'IDEMPOTENCY_KEY_IN_PROGRESS and IDEMPOTENCY_OUTCOME_UNKNOWN (409), ' +
        'ALBUM_PARTIALLY_SENT (409, send-album: the album failed after its header went out; do not resend it whole), ' +
        'POLL_OPTION_NOT_FOUND (400, whatsapp-web.js vote-poll), ' +
        'NO_MEDIA (400), MEDIA_GONE (404) and REFUSED_BY_SETTING (422), when the file of a message is fetched.',
    },
    reason: {
      type: 'string',
      description:
        'With SEND_PACING_LIMITED: the send pacing rule that refused the send, daily_cap, cold_daily_cap, ' +
        'breaker_open, quiet_hours, min_gap or hourly_cap. Later releases can add rules.',
    },
    retryAfterSeconds: {
      type: 'integer',
      description:
        'With SEND_PACING_LIMITED: seconds until the session accepts sends again. ' +
        'With ENGINE_PAGE_RELOADING: the interval, in seconds, to ask again at until the page is back.',
    },
    albumId: {
      type: 'string',
      description: "With ALBUM_PARTIALLY_SENT: the album's id, which every photo that went out carries as album.id.",
    },
    sent: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'messageId'],
        properties: { index: { type: 'integer' }, messageId: { type: 'string' } },
      },
      description:
        'With ALBUM_PARTIALLY_SENT: the photos that went out, by their place in the request. The failed one may have too.',
    },
    validOptions: {
      type: 'array',
      items: { type: 'string' },
      description: 'With POLL_OPTION_NOT_FOUND: the option texts the poll offers.',
    },
    setting: {
      type: 'string',
      description: 'With REFUSED_BY_SETTING: the environment variable that refuses the request.',
    },
    pageError: {
      type: 'object',
      required: ['name', 'message'],
      properties: { name: { type: 'string' }, message: { type: 'string' } },
      description: 'With ENGINE_PAGE_ERROR: the name and message WhatsApp Web threw.',
    },
    build: {
      type: 'string',
      description: 'With ENGINE_PAGE_ERROR, when the page could read it: the running WhatsApp Web build.',
    },
  },
};

/** The auth guard's 403, answered before any handler runs. */
const AUTH_FORBIDDEN =
  "API key's role, session or chat scope, capability blocklist, or IP allow-list does not allow this operation";

/**
 * Give every API-key operation its auth refusals, a 400 when it takes a body (the JSON parser and the
 * global ValidationPipe refuse one before the handler runs), and a schema for its error bodies. An
 * operation with its own `security` (the @Public routes and the metrics scrape) is skipped: those
 * answer their own shapes, such as the health probe's 503. Existing responses keep their descriptions,
 * except that an operation's own 403 also gets the auth refusal, which the guard can answer there
 * too. Idempotent. Mutates and returns the document.
 */
export function documentErrorResponses(document: OpenAPIObject): OpenAPIObject {
  document.components ??= {};
  document.components.schemas ??= {};
  document.components.schemas[ERROR_RESPONSE_SCHEMA] = ERROR_RESPONSE;
  for (const item of Object.values(document.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = (item as Record<string, OperationObject | undefined>)[method];
      if (!op || op.security !== undefined) continue;
      op.responses['401'] ??= { description: 'The API key is missing, unknown, revoked, or expired' };
      if (op.requestBody) {
        op.responses['400'] ??= {
          description: 'The body is malformed, fails validation, or carries a field the DTO does not declare',
        };
      }
      const forbidden = op.responses['403'];
      if (!forbidden) {
        op.responses['403'] = { description: `The ${AUTH_FORBIDDEN}` };
      } else if (!('$ref' in forbidden) && !forbidden.description.includes(AUTH_FORBIDDEN)) {
        forbidden.description = `${forbidden.description.replace(/\.?$/, '.')} Also returned when the ${AUTH_FORBIDDEN}.`;
      }
      for (const [status, response] of Object.entries(op.responses) as [string, ResponseObject | ReferenceObject][]) {
        if (Number(status) >= 400 && !('$ref' in response) && !response.content) {
          response.content = {
            'application/json': { schema: { $ref: `#/components/schemas/${ERROR_RESPONSE_SCHEMA}` } },
          };
        }
      }
    }
  }
  return document;
}

/**
 * Builds the OpenAPI document configuration for the OpenWA API.
 */
export function createSwaggerConfig(): Omit<OpenAPIObject, 'paths'> {
  // Source the API version from package.json so it tracks releases automatically — no manual bump, no drift.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { version } = require('../../package.json') as { version: string };
  return (
    new DocumentBuilder()
      .setTitle('OpenWA API')
      // Three refusals are issued by middleware BEFORE routing, so they apply to every operation
      // below and cannot be expressed as a per-operation @ApiResponse without repeating them 187
      // times. Documenting them here keeps the contract honest for clients that would otherwise
      // meet an undocumented status.
      .setDescription(
        'Open Source WhatsApp API Gateway - Free, Self-Hosted HTTP API\n\n' +
          '**Gateway-wide responses.** Three statuses are returned by middleware before routing, ' +
          'so any operation can emit them:\n\n' +
          '- `415 Unsupported Media Type` — the request body carries a `Content-Encoding` other ' +
          'than `identity`. The aggregate in-flight body cap counts wire bytes, so a compressed ' +
          'body would be admitted on its compressed size and then inflated past the memory it is ' +
          'meant to bound. Send the body uncompressed.\n' +
          '- `413 Payload Too Large`: the declared `Content-Length` is more than the gateway could ' +
          'hold in flight for this caller even when idle, exceeds `Number.MAX_SAFE_INTEGER`, or is ' +
          'non-canonical/unparseable without `Transfer-Encoding`. The body is not read; retrying it ' +
          'unchanged cannot succeed.\n' +
          '- `503 Service Unavailable` with `Retry-After` — the gateway already has too much ' +
          'request body data in flight (the body is not read; retry after the given delay), or, without ' +
          '`Retry-After`, shutdown teardown has begun: every route except `/api/health` and ' +
          '`/api/health/*` then answers it with `Connection: close`.\n\n' +
          'Every operation that takes an API key can also answer `429 Too Many Requests` (the per-IP ' +
          'rate-limit windows; with send pacing, a minimum gap, an hourly cap or quiet hours set, a send can also be ' +
          'refused with `code: ' +
          'SEND_PACING_LIMITED`, the refusing rule in `reason`, and `retryAfterSeconds`) and `500 Internal Server Error` (an ' +
          'unexpected failure, or `code: ENGINE_PAGE_ERROR` when WhatsApp Web threw inside the page ' +
          'during a whatsapp-web.js send or status post). Error bodies follow the `ErrorResponse` schema.',
      )
      .setVersion(version)
      .addApiKey({ type: 'apiKey', name: 'X-API-Key', in: 'header' }, API_KEY_SECURITY_SCHEME)
      // The METRICS_TOKEN bearer gates only GET /api/metrics (applied per-operation there —
      // NOT as a global requirement, since every other route uses the API key).
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'opaque',
          description: 'METRICS_TOKEN for the GET /api/metrics scrape endpoint',
        },
        METRICS_BEARER_SCHEME,
      )
      // Apply the scheme globally so Swagger UI sends the key with every request
      // (mirrors the global ApiKeyGuard). Without this, "Authorize" is cosmetic.
      .addSecurityRequirements(API_KEY_SECURITY_SCHEME)
      .setContact('OpenWA', 'https://github.com/rmyndharis/OpenWA', 'yudhi@rmyndharis.com')
      .addTag('sessions', 'WhatsApp session management')
      .addTag('messages', 'Send and manage messages')
      .addTag('webhooks', 'Webhook configuration')
      .addTag('contacts', 'Contact management')
      .addTag('groups', 'Group management')
      .addTag('labels', 'Label management (WhatsApp Business)')
      .addTag('channels', 'Channel/Newsletter management')
      .addTag('catalog', 'Product catalog (WhatsApp Business)')
      .addTag('status', 'Status/Stories')
      .addTag('calls', 'Call handling')
      .addTag('profile', 'Own profile management')
      .addTag('search', 'Global message search')
      .addTag('statistics', 'Usage statistics')
      .addTag('templates', 'Message templates')
      .addTag('plugins', 'Plugin management')
      .addTag('settings', 'Application settings')
      .addTag('infrastructure', 'Infrastructure & datastore management')
      .addTag('integration', 'Integration Fabric (provider webhooks & instances)')
      .addTag('auth', 'API key management')
      .addTag('audit', 'Audit log')
      .addTag('metrics', 'Prometheus metrics')
      .addTag('health', 'Health check endpoints')
      .addTag('automation', 'Automation rules (auto-reply)')
      .addTag('media', 'Media conversion')
      // ORDER MATTERS. Swagger UI resolves "Try it" against servers[0], substituting the variable
      // defaults — it does not consider the origin the page was served from. A templated server
      // alone therefore aimed every request at `http://localhost:2785`, so on any deployment that
      // is not exactly that (a LAN address, a different PORT, a TLS proxy) Try-it called the
      // reader's own machine and failed with "Failed to fetch" — the browser's CSP `connect-src
      // 'self'` rejects the cross-origin call before it is even sent (#1068). A relative URL is
      // resolved against the document's own location, which is what OpenAPI 3 specifies and what
      // the spec did implicitly before it declared any server at all.
      //
      // So: relative first, and keep the templated absolute one second. Static consumers of
      // openapi.json still get a concrete base URL to display (#975), and the host/port editor
      // stays in the Servers dropdown for anyone pointing the docs at a different instance.
      .addServer('/', 'This instance (the origin serving these docs)')
      .addServer('http://{host}:{port}', 'Another instance (set host and port)', {
        host: { default: 'localhost' },
        port: { default: '2785', description: 'PORT env var' },
      })
      .build()
  );
}
