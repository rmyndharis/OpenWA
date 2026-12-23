import { containsNul } from './no-nul-character';

describe('containsNul', () => {
  it('returns false for scalars and clean containers', () => {
    for (const value of [null, undefined, 0, 42, true, false, '', 'clean', [], {}, { a: [1, { b: 'ok' }] }]) {
      expect(containsNul(value)).toBe(false);
    }
  });

  it('detects a NUL character in strings, arrays, and nested object values', () => {
    expect(containsNul('a\u0000b')).toBe(true);
    expect(containsNul(['ok', 'x\u0000'])).toBe(true);
    expect(containsNul({ outer: { inner: ['ok', { text: '\u0000' }] } })).toBe(true);
  });

  it('detects a NUL character in object keys at any depth', () => {
    expect(containsNul({ 'bad\u0000key': 'ok' })).toBe(true);
    expect(containsNul({ outer: { 'nested\u0000': 1 } })).toBe(true);
    expect(containsNul([{ headers: { 'X-Bad\u0000': 'value' } }])).toBe(true);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['k\u0000'] = 'v';
    expect(containsNul(nullProto)).toBe(true);
  });

  it('handles deeply nested arrays (depth 5,000+) iteratively without RangeError', () => {
    let cleanDeep: unknown = 'clean-leaf';
    let nulDeep: unknown = 'bad\u0000leaf';
    for (let i = 0; i < 5000; i++) {
      cleanDeep = [cleanDeep];
      nulDeep = [nulDeep];
    }

    expect(containsNul(cleanDeep)).toBe(false);
    expect(containsNul(nulDeep)).toBe(true);
  });

  it('handles cyclic objects and shared-reference DAGs quickly without infinite loops', () => {
    const cleanCycle: Record<string, unknown> = { ok: 'yes' };
    cleanCycle.self = cleanCycle;
    expect(containsNul(cleanCycle)).toBe(false);

    const nulCycle: Record<string, unknown> = { ok: 'yes' };
    nulCycle.self = nulCycle;
    nulCycle.bad = 'x\u0000y';
    expect(containsNul(nulCycle)).toBe(true);

    let dag: Record<string, unknown> = { leaf: 'clean' };
    for (let i = 0; i < 30; i++) {
      dag = { a: dag, b: dag };
    }
    const start = performance.now();
    expect(containsNul(dag)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
