import {
  positiveIntFromEnv,
  positiveIntOrDefault,
  resolveNonNegativeIntEnv,
  resolvePositiveIntEnv,
  resolveSignedIntEnv,
} from './env-int';

describe('positiveIntFromEnv', () => {
  const KEY = 'OPENWA_TEST_POSITIVE_INT';

  afterEach(() => {
    delete process.env[KEY];
  });

  it('falls back when the variable is unset, empty, or whitespace-only', () => {
    expect(positiveIntFromEnv(KEY, 7)).toBe(7);
    process.env[KEY] = '';
    expect(positiveIntFromEnv(KEY, 7)).toBe(7);
    process.env[KEY] = '   \t ';
    expect(positiveIntFromEnv(KEY, 7)).toBe(7);
  });

  it('reads a plain positive integer, 1 included, trimming surrounding whitespace', () => {
    process.env[KEY] = '42';
    expect(positiveIntFromEnv(KEY, 7)).toBe(42);
    process.env[KEY] = '1';
    expect(positiveIntFromEnv(KEY, 7)).toBe(1);
    process.env[KEY] = '  128  ';
    expect(positiveIntFromEnv(KEY, 7)).toBe(128);
  });

  it.each(['0', '-5', 'abc', '50mb', '30s', '2.9', '1e6', '0x100', '9007199254740992', '999999999999999999999'])(
    'falls back on %s',
    raw => {
      process.env[KEY] = raw;
      expect(positiveIntFromEnv(KEY, 7)).toBe(7);
    },
  );

  it('enforces an optional upper bound', () => {
    process.env[KEY] = '100';
    expect(positiveIntFromEnv(KEY, 7, 100)).toBe(100);
    process.env[KEY] = '101';
    expect(positiveIntFromEnv(KEY, 7, 100)).toBe(7);
  });
});

describe('positiveIntOrDefault', () => {
  it.each([undefined, '', '   ', 'abc', 'NaN', 'Infinity', '0', '-3', '0.5', '1e25'])('falls back on %p', raw => {
    expect(positiveIntOrDefault(raw, 7)).toBe(7);
  });

  it('reads a positive number, 1 included, and floors a fraction', () => {
    expect(positiveIntOrDefault('42', 7)).toBe(42);
    expect(positiveIntOrDefault('1', 7)).toBe(1);
    expect(positiveIntOrDefault('2.9', 7)).toBe(2);
    expect(positiveIntOrDefault(' 15 ', 7)).toBe(15);
  });
});

describe('resolveNonNegativeIntEnv / resolvePositiveIntEnv', () => {
  it('enforces optional upper bounds while accepting exact boundaries', () => {
    expect(resolveNonNegativeIntEnv('0', 7, 100)).toBe(0);
    expect(resolveNonNegativeIntEnv('100', 7, 100)).toBe(100);
    expect(resolveNonNegativeIntEnv('101', 7, 100)).toBe(7);

    expect(resolvePositiveIntEnv('0', 7, 100)).toBe(7);
    expect(resolvePositiveIntEnv('1', 7, 100)).toBe(1);
    expect(resolvePositiveIntEnv('100', 7, 100)).toBe(100);
    expect(resolvePositiveIntEnv('101', 7, 100)).toBe(7);
  });
});

describe('resolveSignedIntEnv', () => {
  it('reads positive, zero, and negative decimal integers and normalizes -0 to 0', () => {
    expect(resolveSignedIntEnv('30', 90)).toBe(30);
    expect(resolveSignedIntEnv('  45  ', 90)).toBe(45);
    expect(resolveSignedIntEnv('0', 90)).toBe(0);
    expect(Object.is(resolveSignedIntEnv('-0', 90), 0)).toBe(true);
    expect(resolveSignedIntEnv('-1', 90)).toBe(-1);
    expect(resolveSignedIntEnv(' -30 ', 90)).toBe(-30);
    expect(resolveSignedIntEnv(String(Number.MAX_SAFE_INTEGER), 90)).toBe(Number.MAX_SAFE_INTEGER);
    expect(resolveSignedIntEnv(String(Number.MIN_SAFE_INTEGER), 90)).toBe(Number.MIN_SAFE_INTEGER);
  });

  it.each([
    undefined,
    '',
    '   ',
    'abc',
    '30d',
    '-5d',
    '90.5',
    '1e2',
    '0x10',
    '+5',
    '9007199254740992',
    '-9007199254740992',
    '999999999999999999999',
  ])('falls back on %p', raw => {
    expect(resolveSignedIntEnv(raw, 90)).toBe(90);
  });
});
