/**
 * Return a shallow copy of `source` with `NODE_OPTIONS` stripped (case-insensitively for Windows).
 *
 * `new Worker(..., { execArgv: [] })` stops a worker thread from inheriting CLI flags from
 * `process.execArgv`, but Node still parses `NODE_OPTIONS` from the worker's inherited `env`.
 * Stripping `NODE_OPTIONS` prevents host `-r`/`--require`/`--import` preloads (such as `ts-node`
 * or APM agents) from re-executing inside bare SQLite or sandbox worker threads.
 */
export function envWithoutNodeOptions(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === 'node_options') continue;
    cleaned[key] = value;
  }
  return cleaned;
}
