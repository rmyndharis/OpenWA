import { EngineNotSentError, markNothingSent } from '../../common/errors/engine-not-sent.error';
import { type EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EnginePageReloadingError } from '../../common/errors/engine-page-reloading.error';
import {
  type WwebjsEngineHost,
  navigationsSeen,
  readBeforeWrite,
  requireClient,
  throwIfNavigatedSince,
} from './wwebjs-host';
import { type EvaluatePage } from './wwebjs-page-writes';

/** How long the page may take to load a lazy bundle (about a second on the live build) before the load is given up. */
export const BUNDLE_LOAD_MS = 10_000;

/** What became of a lazy bundle's load: it settled, the build cannot load it, or the load did not come through. */
export type BundleLoad = 'loaded' | 'absent' | 'failed';

/**
 * Load a lazy WhatsApp Web bundle IN-PAGE, and answer what became of it. A page that nobody opened the invite link
 * drawer on has not defined the invite jobs, and from a page.evaluate Meta's `require` answers `undefined` for a module
 * the page has not defined, so such a page read as a build without the jobs and the invite routes answered 501. Only
 * `'absent'` says something of the build: it has no such loadable, or no `JSResource` to load the entry with. A load
 * that rejects or throws, one still pending after `timeoutMs`, and a document with no `require` (a page that is
 * reloading) answer `'failed'`, which says nothing of the build and may come through on the next call. Never throws.
 * Self-contained, since Puppeteer ships it to the page as source.
 *
 * Not every loadable exports a `requireBundle`. One that does not is loaded by the `entry` it names in its own source,
 * through the page's `JSResource`. The page asks WhatsApp's servers for an entry it does not know, so the loadable,
 * which is defined at rest, is looked up first here too: a build without it is not asked for the entry.
 */
export async function loadBundleInPage(loadable: string, timeoutMs: number, entry?: string): Promise<BundleLoad> {
  const w = window as unknown as { require?: (m: string) => unknown };
  if (typeof w.require !== 'function') return 'failed';
  let loader: { requireBundle?: () => unknown } | undefined;
  let resource: ((name: string) => { load: () => unknown }) | undefined;
  try {
    loader = w.require(loadable) as typeof loader;
    if (loader && entry && typeof loader.requireBundle !== 'function') {
      resource = w.require('JSResource') as typeof resource;
    }
  } catch {
    // Meta's `require` throws for a module the page has not defined only inside a guard: this page has no such module.
    return 'absent';
  }
  if (typeof loader?.requireBundle !== 'function' && !resource) return 'absent';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'failed'>(resolve => {
    timer = setTimeout(() => resolve('failed'), timeoutMs);
  });
  try {
    const load = resource && entry ? resource(entry).load() : loader?.requireBundle?.();
    return await Promise.race([Promise.resolve(load).then(() => 'loaded' as const), late]);
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the page defines a function of a WhatsApp Web module. From a page.evaluate Meta's `require` answers
 * `undefined` for a module the page has not defined, and throws only inside a guard or before the page's error setup
 * has run, so the lookup tests the answer and guards the throw; a document with no `require` at all is a page that is
 * reloading, and that failure is let through. Self-contained, since Puppeteer ships it to the page as source.
 */
export function hasFunctionInPage(module: string, fn: string): boolean {
  const w = window as unknown as { require: (m: string) => unknown };
  let found: Record<string, unknown> | undefined;
  try {
    found = w.require(module) as typeof found;
  } catch (err) {
    if (typeof w.require !== 'function') throw err;
  }
  return typeof found?.[fn] === 'function';
}

/** A function of WhatsApp Web that whatsapp-web.js calls and that the page defines only once a bundle has loaded. */
export interface BundledFunction {
  module: string;
  fn: string;
  /** The module that loads the bundle, defined at rest. */
  loadable: string;
  /** What to load for a loadable that exports no `requireBundle` (see {@link loadBundleInPage}). */
  entry?: string;
  /** How the answer for a load that did not come through names the bundle. */
  bundle: string;
}

/**
 * Make sure the page defines a function the library is about to call, loading the bundle that holds it when it does
 * not. Answers what keeps the page from having it, or undefined once it has it. A load that fails or stays pending says
 * nothing of the build: the retryable 503 of {@link bundleNotLoaded}. A build without that loadable, or whose bundle
 * defines no such function, is the 501 that `unsupported` builds (one per caller, so that the parity gate reads each as
 * a conditional refusal). Nothing is asked of WhatsApp here, so every failure proves that nothing was sent: a dead page
 * or a timeout throws the 503 and a reload the 409 ({@link readBeforeWrite}).
 */
export async function missingBundledFunction(
  host: WwebjsEngineHost,
  context: string,
  { module, fn, loadable, entry, bundle }: BundledFunction,
  unsupported: () => EngineNotSupportedError,
): Promise<Error | undefined> {
  const since = navigationsSeen(host);
  try {
    const outcome = await readBeforeWrite(host, context, async () => {
      const page = (requireClient(host) as unknown as { pupPage: EvaluatePage }).pupPage;
      if (await page.evaluate(hasFunctionInPage, module, fn)) return 'ready';
      const load = await page.evaluate(loadBundleInPage, loadable, BUNDLE_LOAD_MS, entry);
      if (load === 'failed') return 'unloaded';
      return load === 'loaded' && (await page.evaluate(hasFunctionInPage, module, fn)) ? 'ready' : 'missing';
    });
    if (outcome === 'ready') return undefined;
    if (outcome === 'unloaded') return markNothingSent(bundleNotLoaded(host, since, bundle));
    throwIfNavigatedSince(host, since);
  } catch (error) {
    throw markNothingSent(error);
  }
  return unsupported();
}

/** {@link missingBundledFunction} for a library call that has no answer without the function: its error is thrown. */
export async function ensureBundledFunction(...args: Parameters<typeof missingBundledFunction>): Promise<void> {
  const missing = await missingBundledFunction(...args);
  if (missing) throw missing;
}

/**
 * The answer for a lazy bundle that did not load. Nothing was asked of WhatsApp and the load may come through next
 * time, so it is the retryable 503, marked not sent (safe to repeat any write, and a paced send or create gives its
 * budget back), or the retryable 409 when the page reloaded since `since` and the load met a document that is still
 * booting.
 */
export function bundleNotLoaded(host: WwebjsEngineHost, since: number, bundle: string): Error {
  return navigationsSeen(host) !== since
    ? new EnginePageReloadingError()
    : new EngineNotSentError(`WhatsApp Web did not load the ${bundle} bundle`);
}
