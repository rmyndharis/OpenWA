/**
 * A jest setup file, run before each test file. On Node 22 every AsyncLocalStorage that has run stays in a
 * process-wide list that each new async resource walks, until disable() is called. Jest gives each test file fresh
 * module instances, so a worker piles up the storages of every file it has run, and each makes every later promise
 * slower: a walk of thousands of schedules late in a run took several times as long, and past its test timeout on a
 * slow runner. Disabling what earlier files used keeps that list short.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type Storage = AsyncLocalStorage<unknown>;
type Method = (this: Storage, ...args: unknown[]) => unknown;

const USED = Symbol.for('openwa.test.usedAsyncLocalStorage');

// The prototype belongs to Node, so it is shared by every test file of a worker, as the set kept on it is.
const prototype = AsyncLocalStorage.prototype as unknown as { run: Method; enterWith: Method; [USED]?: Set<Storage> };

if (!prototype[USED]) {
  const used = new Set<Storage>();
  Object.defineProperty(prototype, USED, { value: used });
  for (const name of ['run', 'enterWith'] as const) {
    const original = prototype[name];
    prototype[name] = function (this: Storage, ...args: unknown[]) {
      used.add(this);
      return original.apply(this, args);
    };
  }
}

export function releaseAsyncLocalStorage(): void {
  const used = prototype[USED]!;
  for (const storage of used) storage.disable();
  used.clear();
}

releaseAsyncLocalStorage();
