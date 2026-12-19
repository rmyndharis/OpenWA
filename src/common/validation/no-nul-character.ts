import { NotContains } from 'class-validator';

/** PostgreSQL text and varchar columns cannot store U+0000, so the write would fail as a 500. */
export const NoNulCharacter = (): PropertyDecorator =>
  NotContains('\u0000', { message: '$property must not contain a NUL character' });

/** Whether a string or object key anywhere in a parsed request value holds U+0000, which PostgreSQL rejects. */
export const containsNul = (value: unknown): boolean => {
  if (typeof value === 'string') return value.includes('\u0000');
  if (typeof value !== 'object' || value === null) return false;

  const visited = new WeakSet<object>();
  const stack: unknown[] = [value];

  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (current.includes('\u0000')) return true;
      continue;
    }
    if (typeof current !== 'object' || current === null) continue;
    if (visited.has(current)) continue;
    visited.add(current);

    if (current instanceof Date || ArrayBuffer.isView(current)) continue;

    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        const item: unknown = current[i];
        if (typeof item === 'string') {
          if (item.includes('\u0000')) return true;
        } else if (typeof item === 'object' && item !== null) {
          stack.push(item);
        }
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key.includes('\u0000')) return true;
      const entry = record[key];
      if (typeof entry === 'string') {
        if (entry.includes('\u0000')) return true;
      } else if (typeof entry === 'object' && entry !== null) {
        stack.push(entry);
      }
    }
  }

  return false;
};
