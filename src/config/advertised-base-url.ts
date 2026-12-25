import { isIPv6 } from 'net';

/** BIND_HOST values that mean every interface, which `localhost` reaches. */
const EVERY_INTERFACE = new Set(['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0']);

/**
 * The base URL the banner, the settings route and the first-key hint advertise: BASE_URL when the
 * operator set one, else the address this process listens on. A gateway bound to one address
 * (BIND_HOST) is named by it, since `localhost` does not reach an address that is not loopback.
 */
export function advertisedBaseUrl(port: number | string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BASE_URL?.trim();
  if (configured) return configured;
  const bound = env.BIND_HOST;
  const host = !bound || EVERY_INTERFACE.has(bound) ? 'localhost' : isIPv6(bound) ? `[${bound}]` : bound;
  return `http://${host}:${port}`;
}
