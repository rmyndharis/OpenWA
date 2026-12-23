import { AsyncLocalStorage } from 'node:async_hooks';

// Read before anything below loads the module: only the jest setup file can have installed it by now.
const installedForThisFile = Symbol.for('openwa.test.usedAsyncLocalStorage') in AsyncLocalStorage.prototype;

/**
 * On Node 22 an AsyncLocalStorage that has run stays in a process-wide list that every new async resource walks, until
 * it is disabled. Jest gives each test file new instances, so test/setup/release-async-local-storage.ts disables what
 * earlier files of the same worker used.
 */
describe('releaseAsyncLocalStorage', () => {
  const { releaseAsyncLocalStorage } = jest.requireActual<{ releaseAsyncLocalStorage: () => void }>(
    '../../test/setup/release-async-local-storage',
  );

  it('runs before every test file', () => {
    expect(installedForThisFile).toBe(true);
  });

  it('disables a storage that ran', () => {
    const storage = new AsyncLocalStorage<string>();

    storage.run('held', () => {
      releaseAsyncLocalStorage();

      expect(storage.getStore()).toBeUndefined();
    });
  });

  it('disables a storage entered with enterWith', () => {
    const storage = new AsyncLocalStorage<string>();
    storage.enterWith('held');
    expect(storage.getStore()).toBe('held');

    releaseAsyncLocalStorage();

    expect(storage.getStore()).toBeUndefined();
  });
});
