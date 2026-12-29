import { LongMemoryAdapter, LongMemoryAdapterError } from './longmemory.adapter';
import type { LongMemoryCreateOptions, LongMemoryInstance, LongMemoryModule } from './longmemory.adapter';

interface StubInstance {
  ingest: jest.Mock;
  recall: jest.Mock;
  close: jest.Mock;
}

function stubInstance(overrides: Partial<StubInstance> = {}): StubInstance {
  return {
    ingest: jest.fn().mockResolvedValue({ stored: true }),
    recall: jest.fn().mockResolvedValue({ evidence: ['I prefer TypeScript'] }),
    close: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function stubModule(instance: StubInstance = stubInstance()) {
  const createMemory = jest.fn(async (_options: LongMemoryCreateOptions) => instance as unknown as LongMemoryInstance);
  const module = { createMemory } as unknown as LongMemoryModule;
  return { module, createMemory, instance };
}

async function captureError(promise: Promise<unknown>): Promise<LongMemoryAdapterError> {
  try {
    await promise;
  } catch (error) {
    return error as LongMemoryAdapterError;
  }
  throw new Error('expected the call to reject');
}

describe('LongMemoryAdapter', () => {
  it('does not load the optional package until an operation runs', async () => {
    const { module } = stubModule();
    const loadModule = jest.fn(async () => module);
    const adapter = new LongMemoryAdapter({ tenantId: 'acme', loadModule });

    expect(loadModule).not.toHaveBeenCalled();

    await adapter.ingest('alice', 'I prefer TypeScript');

    expect(loadModule).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid input before loading the package', async () => {
    const { module } = stubModule();
    const loadModule = jest.fn(async () => module);
    const adapter = new LongMemoryAdapter({ tenantId: 'acme', loadModule });

    expect((await captureError(adapter.ingest('', 'text'))).code).toBe('invalid_input');
    expect((await captureError(adapter.recall('alice', '   '))).code).toBe('invalid_input');
    expect((await captureError(adapter.close('alice'))).code).toBe('invalid_input');
    expect(loadModule).not.toHaveBeenCalled();

    expect(() => new LongMemoryAdapter({ tenantId: '  ' })).toThrow(LongMemoryAdapterError);
    expect(() => new LongMemoryAdapter({ tenantId: 'acme', timeoutMs: 0 })).toThrow(LongMemoryAdapterError);
  });

  it('scopes instances per tenant and user and reuses them', async () => {
    const { module, createMemory, instance } = stubModule();
    const adapter = new LongMemoryAdapter({ tenantId: 'acme', loadModule: async () => module });

    await adapter.ingest('alice', 'I prefer TypeScript');
    const result = await adapter.recall('alice', 'What language?');
    await adapter.ingest('bob', 'I prefer Rust');

    expect(result).toEqual({ evidence: ['I prefer TypeScript'] });
    expect(instance.ingest).toHaveBeenNthCalledWith(1, { user_id: 'alice', text: 'I prefer TypeScript' });
    expect(instance.recall).toHaveBeenCalledWith({ text: 'What language?', mode: 'strict' });
    expect(createMemory).toHaveBeenCalledTimes(2);
    expect(createMemory).toHaveBeenNthCalledWith(1, { tenant_id: 'acme', user_id: 'alice' });
    expect(createMemory).toHaveBeenNthCalledWith(2, { tenant_id: 'acme', user_id: 'bob' });
  });

  it('enables the sqlite store when dbPath is configured', async () => {
    const { module, createMemory } = stubModule();
    const adapter = new LongMemoryAdapter({
      tenantId: 'acme',
      dbPath: './longmemory.db',
      loadModule: async () => module,
    });

    await adapter.ingest('alice', 'hello');

    expect(createMemory).toHaveBeenCalledWith({
      tenant_id: 'acme',
      user_id: 'alice',
      store: 'sqlite',
      db_path: './longmemory.db',
    });
  });

  it('reports a missing optional dependency and retries after it becomes available', async () => {
    const { module } = stubModule();
    const loadModule = jest
      .fn()
      .mockRejectedValueOnce(new Error("Cannot find package 'longmemory'"))
      .mockResolvedValueOnce(module);
    const adapter = new LongMemoryAdapter({ tenantId: 'acme', loadModule });

    const unavailable = await captureError(adapter.ingest('alice', 'hi'));
    expect(unavailable).toBeInstanceOf(LongMemoryAdapterError);
    expect(unavailable.code).toBe('unavailable');
    expect(unavailable.message).toContain('npm install longmemory');

    await expect(adapter.ingest('alice', 'hi')).resolves.toEqual({ stored: true });
    expect(loadModule).toHaveBeenCalledTimes(2);
  });

  it('wraps SDK failures and retries failed instance creation', async () => {
    const instance = stubInstance();
    const createMemory = jest
      .fn()
      .mockRejectedValueOnce(new Error('disk is full'))
      .mockResolvedValueOnce(instance);
    const adapter = new LongMemoryAdapter({
      tenantId: 'acme',
      loadModule: async () => ({ createMemory }) as unknown as LongMemoryModule,
    });

    const failure = await captureError(adapter.ingest('alice', 'hi'));
    expect(failure.code).toBe('sdk_error');
    expect(failure.message).toContain('disk is full');

    await expect(adapter.ingest('alice', 'hi')).resolves.toEqual({ stored: true });
    expect(createMemory).toHaveBeenCalledTimes(2);
  });

  it('fails an operation that exceeds the configured timeout', async () => {
    const instance = stubInstance({ ingest: jest.fn(() => new Promise(() => undefined)) });
    const adapter = new LongMemoryAdapter({
      tenantId: 'acme',
      timeoutMs: 20,
      loadModule: async () => stubModule(instance).module,
    });

    const failure = await captureError(adapter.ingest('alice', 'hi'));
    expect(failure.code).toBe('timeout');
    expect(failure.message).toContain('timed out');
  });

  it('closes instances and recreates them on the next operation', async () => {
    const first = stubInstance();
    const second = stubInstance();
    const createMemory = jest
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const adapter = new LongMemoryAdapter({
      tenantId: 'acme',
      loadModule: async () => ({ createMemory }) as unknown as LongMemoryModule,
    });

    await adapter.ingest('alice', 'hi');
    await adapter.close('alice');
    await adapter.close('alice');

    expect(first.close).toHaveBeenCalledTimes(1);

    await adapter.ingest('alice', 'again');
    expect(createMemory).toHaveBeenCalledTimes(2);

    await adapter.closeAll();
    expect(second.close).toHaveBeenCalledTimes(1);
  });
});
