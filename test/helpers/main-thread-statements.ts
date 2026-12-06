import type { DataSource } from 'typeorm';

type Execute = (this: { source: string }, ...args: unknown[]) => unknown;

/**
 * Run `read` and report the SQL of every statement the main thread runs meanwhile on a better-sqlite3 database,
 * whether TypeORM prepares it anew or runs one it prepared before. A reader thread loads the driver for itself, so
 * what it runs is not among them.
 */
export async function mainThreadStatements<T>(
  dataSource: DataSource,
  read: () => Promise<T>,
): Promise<{ result: T; statements: string[] }> {
  const handle = (dataSource.driver as unknown as { databaseConnection: { prepare(sql: string): object } })
    .databaseConnection;
  const prototype = Object.getPrototypeOf(handle.prepare('SELECT 1')) as Record<string, Execute>;
  const statements: string[] = [];
  const spies = ['run', 'get', 'all', 'iterate'].map(method => {
    const original = prototype[method];
    return jest.spyOn(prototype, method).mockImplementation(function (this: { source: string }, ...args: unknown[]) {
      statements.push(this.source);
      return original.apply(this, args);
    });
  });
  try {
    return { result: await read(), statements };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}
