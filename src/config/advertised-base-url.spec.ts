import { advertisedBaseUrl } from './advertised-base-url';

describe('advertisedBaseUrl', () => {
  it('advertises BASE_URL, trimmed, whatever the gateway is bound to', () => {
    expect(advertisedBaseUrl(2785, { BASE_URL: ' https://wa.example.com ', BIND_HOST: '10.0.0.5' })).toBe(
      'https://wa.example.com',
    );
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['every IPv4 interface', '0.0.0.0'],
    ['every interface', '::'],
    ['every interface, written out', '0:0:0:0:0:0:0:0'],
  ])('advertises localhost when BIND_HOST is %s', (_name, bound) => {
    expect(advertisedBaseUrl(2785, { BIND_HOST: bound })).toBe('http://localhost:2785');
  });

  it('names the one address the gateway is bound to, since localhost may not reach it', () => {
    expect(advertisedBaseUrl(2785, { BIND_HOST: '10.0.0.5' })).toBe('http://10.0.0.5:2785');
    expect(advertisedBaseUrl('9000', { BIND_HOST: '127.0.0.1' })).toBe('http://127.0.0.1:9000');
  });

  it('brackets an IPv6 address', () => {
    expect(advertisedBaseUrl(2785, { BIND_HOST: '::1' })).toBe('http://[::1]:2785');
  });

  it('falls back from a blank BASE_URL', () => {
    expect(advertisedBaseUrl(2785, { BASE_URL: '   ' })).toBe('http://localhost:2785');
  });

  it('reads the process environment by default', () => {
    const before = { base: process.env.BASE_URL, bound: process.env.BIND_HOST };
    try {
      delete process.env.BASE_URL;
      process.env.BIND_HOST = '192.0.2.7';
      expect(advertisedBaseUrl(2785)).toBe('http://192.0.2.7:2785');
    } finally {
      if (before.base === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = before.base;
      if (before.bound === undefined) delete process.env.BIND_HOST;
      else process.env.BIND_HOST = before.bound;
    }
  });
});
