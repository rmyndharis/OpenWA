import { randomBytes } from 'node:crypto';
import { openAuthValue, sealAuthValue, postgresAuthEnabled } from './baileys-postgres-auth-store';

describe('encrypted Baileys PostgreSQL auth', () => {
  const key = randomBytes(32);
  const context = JSON.stringify(['session-a', 'credentials', 'creds']);
  const plain = '{"noiseKey":{"private":"test-only-secret"}}';

  it('round trips and generates a fresh nonce for every write', () => {
    const first = sealAuthValue(key, context, plain);
    const second = sealAuthValue(key, context, plain);
    expect(first).not.toBe(second);
    expect(first).not.toContain('test-only-secret');
    expect(openAuthValue(key, context, first)).toBe(plain);
  });

  it('rejects wrong keys, copied ciphertext and tampering', () => {
    const encoded = sealAuthValue(key, context, plain);
    expect(() => openAuthValue(randomBytes(32), context, encoded)).toThrow();
    expect(() => openAuthValue(key, JSON.stringify(['session-b', 'credentials', 'creds']), encoded)).toThrow();
    const bytes = Buffer.from(encoded, 'base64');
    bytes[15] ^= 1;
    expect(() => openAuthValue(key, context, bytes.toString('base64'))).toThrow();
    expect(() => openAuthValue(key, context, 'invalid')).toThrow();
  });

  it('preserves local auth by default and only enables explicit postgres mode', () => {
    const previous = process.env.BAILEYS_AUTH_STORE;
    try {
      delete process.env.BAILEYS_AUTH_STORE;
      expect(postgresAuthEnabled()).toBe(false);
      process.env.BAILEYS_AUTH_STORE = 'local';
      expect(postgresAuthEnabled()).toBe(false);
      process.env.BAILEYS_AUTH_STORE = 'postgres';
      expect(postgresAuthEnabled()).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.BAILEYS_AUTH_STORE;
      else process.env.BAILEYS_AUTH_STORE = previous;
    }
  });
});
