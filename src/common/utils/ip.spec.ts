import {
  compileIpMatcher,
  matchAnyIp,
  normalizeIp,
  ipMatches,
  limiterKeyForIp,
  resolveClientIp,
  isIpOrCidrEntry,
  invalidTrustedProxies,
  parseTrustedProxies,
  ipEntryWithin,
  ipEntriesWithin,
} from './ip';

describe('normalizeIp', () => {
  it('strips an IPv4-mapped IPv6 prefix in dotted, hex, and expanded forms', () => {
    expect(normalizeIp('::ffff:172.18.0.1')).toBe('172.18.0.1');
    expect(normalizeIp('::ffff:0a00:0001')).toBe('10.0.0.1');
    expect(normalizeIp('::ffff:a00:1')).toBe('10.0.0.1');
    expect(normalizeIp('0:0:0:0:0:ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(normalizeIp('0000:0000:0000:0000:0000:ffff:0a00:0001')).toBe('10.0.0.1');
  });

  it('leaves a plain IPv4 address untouched', () => {
    expect(normalizeIp('10.0.0.1')).toBe('10.0.0.1');
  });

  it('leaves a real or scoped IPv6 address untouched', () => {
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1%eth0');
    expect(normalizeIp('::1.2.3.4')).toBe('::1.2.3.4');
  });
});

describe('limiterKeyForIp', () => {
  it('gives two IPv6 addresses in one /64 the same key', () => {
    expect(limiterKeyForIp('2001:db8:1:2::a')).toBe(limiterKeyForIp('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(limiterKeyForIp('2001:db8:1:2::a')).toBe('2001:db8:1:2::/64');
  });

  it('keeps IPv6 addresses in different /64s apart', () => {
    expect(limiterKeyForIp('2001:db8:1:2::a')).not.toBe(limiterKeyForIp('2001:db8:1:3::a'));
  });

  it('keys IPv4 and loopback as they are, and an IPv4-mapped address as its IPv4 form', () => {
    expect(limiterKeyForIp('203.0.113.7')).toBe('203.0.113.7');
    expect(limiterKeyForIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(limiterKeyForIp('::1')).toBe('::1');
    expect(limiterKeyForIp('')).toBe('');
  });
});

describe('ipMatches', () => {
  it('matches an exact IP', () => {
    expect(ipMatches('10.0.0.5', '10.0.0.5')).toBe(true);
    expect(ipMatches('10.0.0.6', '10.0.0.5')).toBe(false);
  });

  it('matches within an IPv4 CIDR range', () => {
    expect(ipMatches('172.18.3.4', '172.18.0.0/16')).toBe(true);
    expect(ipMatches('172.19.0.1', '172.18.0.0/16')).toBe(false);
  });

  it('normalizes an IPv4-mapped IPv6 address before matching a CIDR', () => {
    expect(ipMatches('::ffff:172.18.0.9', '172.18.0.0/16')).toBe(true);
  });

  it('handles /32 and /0 boundaries', () => {
    expect(ipMatches('1.2.3.4', '1.2.3.4/32')).toBe(true);
    expect(ipMatches('1.2.3.5', '1.2.3.4/32')).toBe(false);
    expect(ipMatches('9.9.9.9', '0.0.0.0/0')).toBe(true);
  });

  it('returns false for malformed input rather than throwing', () => {
    expect(ipMatches('not-an-ip', '10.0.0.0/8')).toBe(false);
    expect(ipMatches('10.0.0.1', 'garbage/99')).toBe(false);
  });
});

describe('ipMatches with IPv6', () => {
  it('matches within an IPv6 CIDR range', () => {
    expect(ipMatches('fd00:10:244::7', 'fd00::/8')).toBe(true);
    expect(ipMatches('fe80::1', 'fd00::/8')).toBe(false);
    expect(ipMatches('2001:db8:1:2::a', '2001:db8:1::/48')).toBe(true);
    expect(ipMatches('2001:db8:2::a', '2001:db8:1::/48')).toBe(false);
  });

  it('matches an exact IPv6 address in compressed or expanded form, in any case', () => {
    expect(ipMatches('2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001')).toBe(true);
    expect(ipMatches('2001:DB8::1', '2001:db8::1')).toBe(true);
    expect(ipMatches('2001:db8::2', '2001:db8::1')).toBe(false);
  });

  it('never matches across address families', () => {
    expect(ipMatches('10.0.0.1', '::/0')).toBe(false);
    expect(ipMatches('2001:db8::1', '0.0.0.0/0')).toBe(false);
  });

  it('returns false for a malformed IPv6 target or prefix', () => {
    expect(ipMatches('fd00::1', 'fd00::/129')).toBe(false);
    expect(ipMatches('fd00::1', 'fd00::zz/8')).toBe(false);
    expect(ipMatches('fd00::1', 'fd00::/8/1')).toBe(false);
    expect(ipMatches('fd00::1', 'fd00::/')).toBe(false);
  });

  it('handles dotted and hex IPv4-mapped IPv6 addresses and /96../128 CIDRs while rejecting < /96', () => {
    expect(ipMatches('10.0.0.99', '::ffff:10.0.0.1/120')).toBe(true);
    expect(ipMatches('::ffff:10.0.0.99', '::ffff:10.0.0.1/120')).toBe(true);
    expect(ipMatches('10.0.1.1', '::ffff:10.0.0.1/120')).toBe(false);
    expect(ipMatches('10.0.0.1', '::ffff:0a00:0001')).toBe(true);
    expect(ipMatches('::ffff:10.0.0.1', '::ffff:0a00:0001')).toBe(true);
    expect(ipMatches('10.0.0.1', '::ffff:0a00:0000/104')).toBe(true);
    expect(ipMatches('::ffff:10.0.0.1', '::ffff:0a00:0000/104')).toBe(true);
    expect(ipMatches('11.0.0.1', '::ffff:0a00:0000/104')).toBe(false);
    expect(ipMatches('203.0.113.5', '::ffff:0:0/96')).toBe(true);
    expect(ipMatches('2001:db8::1', '::ffff:0:0/96')).toBe(false);

    // Prefix lengths < 96 on IPv4-mapped literals must be rejected rather than miscompiled as IPv4 CIDRs.
    expect(ipMatches('10.0.0.1', '::ffff:10.0.0.1/24')).toBe(false);
    expect(ipMatches('10.0.0.1', '::ffff:10.0.0.1/95')).toBe(false);
    expect(ipMatches('10.0.0.1', '::ffff:0a00:0000/64')).toBe(false);
  });

  it('preserves exact IPv6 %zone matching for scoped link-local rules', () => {
    expect(ipMatches('fe80::1%eth0', 'fe80::1%eth0')).toBe(true);
    expect(ipMatches('FE80:0000:0000:0000:0000:0000:0000:0001%eth0', 'fe80::1%eth0')).toBe(true);
    expect(ipMatches('fe80::1%eth1', 'fe80::1%eth0')).toBe(false);
    expect(ipMatches('fe80::1%ETH0', 'fe80::1%eth0')).toBe(false);
    expect(ipMatches('fe80::1', 'fe80::1%eth0')).toBe(false);
    expect(ipMatches('fe80::2%eth0', 'fe80::%eth0/64')).toBe(true);
    expect(ipMatches('fe80::2%eth1', 'fe80::%eth0/64')).toBe(false);
    expect(ipMatches('fe80::2', 'fe80::%eth0/64')).toBe(false);
    expect(ipMatches('fe80::1%eth0', 'fe80::/10')).toBe(true);
  });
});

describe('isIpOrCidrEntry / invalidTrustedProxies', () => {
  it('accepts IPv4 and IPv6 addresses and CIDRs including valid IPv4-mapped CIDRs', () => {
    for (const entry of [
      '10.0.0.1',
      '172.18.0.0/16',
      '2001:db8::1',
      'fd00::/8',
      '::ffff:10.0.0.1',
      '::ffff:10.0.0.0/104',
      '::ffff:0a00:0000/104',
      '::ffff:0:0/96',
      'fe80::1%eth0',
    ]) {
      expect(isIpOrCidrEntry(entry)).toBe(true);
    }
    for (const bad of ['::ffff:10.0.0.1/24', '::ffff:10.0.0.1/95', '::ffff:10.0.0.1/129', '::ffff:0a00:0000/64']) {
      expect(isIpOrCidrEntry(bad)).toBe(false);
    }
  });

  it('lists only the entries that are neither an IP nor a CIDR', () => {
    expect(invalidTrustedProxies(' 10.0.0.1, proxy.internal ,fd00::/8,, 10.0.0.0/33 ')).toEqual([
      'proxy.internal',
      '10.0.0.0/33',
    ]);
    expect(invalidTrustedProxies(undefined)).toEqual([]);
  });
});

describe('resolveClientIp', () => {
  const req = (socketIp: string, xff?: string) => ({
    socket: { remoteAddress: socketIp },
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  });

  it('honors X-Forwarded-For from a proxy inside an IPv6 CIDR', () => {
    expect(resolveClientIp(req('fd00:10:244::7', '198.51.100.20'), ['fd00::/8'])).toBe('198.51.100.20');
  });

  it('strips a port from an IPv4 hop, so one client resolves to one address', () => {
    const a = resolveClientIp(req('10.0.0.2', '198.51.100.20:51000'), ['10.0.0.0/8']);
    const b = resolveClientIp(req('10.0.0.2', '198.51.100.20:51001'), ['10.0.0.0/8']);
    expect(a).toBe('198.51.100.20');
    expect(b).toBe('198.51.100.20');
    expect(ipMatches(a, '198.51.100.20')).toBe(true);
  });

  it('strips brackets and a port from an IPv6 hop', () => {
    expect(resolveClientIp(req('10.0.0.2', '[2001:db8::1]:443'), ['10.0.0.0/8'])).toBe('2001:db8::1');
    expect(resolveClientIp(req('10.0.0.2', '[2001:db8::1]'), ['10.0.0.0/8'])).toBe('2001:db8::1');
  });

  it('leaves a bare IPv6 hop untouched', () => {
    expect(resolveClientIp(req('10.0.0.2', '2001:db8::1:443'), ['10.0.0.0/8'])).toBe('2001:db8::1:443');
  });

  it('skips a trusted hop that carries a port', () => {
    expect(resolveClientIp(req('10.0.0.2', '198.51.100.20, 10.0.0.9:8080'), ['10.0.0.0/8'])).toBe('198.51.100.20');
  });

  it('walks X-Forwarded-For from the right, so an address the client wrote on the left is never chosen', () => {
    // The client sent `203.0.113.99`; the trusted proxy appended the address it actually saw.
    expect(resolveClientIp(req('10.0.0.2', '203.0.113.99, 198.51.100.7'), ['10.0.0.0/8'])).toBe('198.51.100.7');
    expect(resolveClientIp(req('10.0.0.2', '203.0.113.99, 198.51.100.7, 10.0.0.9'), ['10.0.0.0/8'])).toBe(
      '198.51.100.7',
    );
  });
});

describe('parseTrustedProxies', () => {
  it('splits on commas, trims each entry and drops blanks', () => {
    expect(parseTrustedProxies(' 10.0.0.1, 172.18.0.0/16 ,, fd00::/8 ')).toEqual([
      '10.0.0.1',
      '172.18.0.0/16',
      'fd00::/8',
    ]);
  });

  it.each([undefined, '', '  ', ' , , '])('reads %p as no proxies', raw => {
    expect(parseTrustedProxies(raw)).toEqual([]);
  });
});

describe('ipEntryWithin', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['203.0.113.7', '203.0.113.0/24'],
    ['203.0.113.0/24', '203.0.113.0/24'],
    ['203.0.113.128/25', '203.0.113.0/24'],
    ['203.0.113.7/32', '203.0.113.7'],
    // A range written with host bits set names the same range.
    ['10.5.5.5/16', '10.5.0.0/16'],
    ['fd00:1::/32', 'fd00::/8'],
  ])('reads %s as within %s', (entry, target) => {
    expect(ipEntryWithin(entry, target)).toBe(true);
  });

  it.each([
    ['203.0.113.7', '203.0.113.8'],
    ['198.51.100.7', '203.0.113.0/24'],
    // Wider than the target, although the target sits inside it.
    ['203.0.0.0/16', '203.0.113.0/24'],
    ['203.0.113.0/24', '203.0.113.7'],
    // As wide as the target, but another range.
    ['10.1.0.0/16', '10.2.0.0/16'],
    ['0.0.0.0/0', '10.0.0.0/8'],
    ['fd00::1', '10.0.0.0/8'],
    ['10.0.0.1', 'fd00::/8'],
    ['not-an-ip', '10.0.0.0/8'],
    ['10.0.0.1', 'not-a-range'],
    ['', ''],
  ])('reads %s as not within %s', (entry, target) => {
    expect(ipEntryWithin(entry, target)).toBe(false);
  });
});

describe('ipEntriesWithin', () => {
  // The answer of a check of every pair: each entry equals a target or lies within one.
  const pairwise = (entries: readonly string[], targets: readonly string[]): boolean =>
    entries.every(entry => targets.some(target => entry === target || ipEntryWithin(entry, target)));

  it.each([
    [['10.0.0.0/25', '10.0.0.128/25'], ['10.0.0.0/24']],
    [['10.0.0.5/24'], ['10.0.0.0/24']],
    [['office-vpn'], ['10.0.0.0/8', 'office-vpn']],
    [[], ['10.0.0.0/8']],
    [[], []],
    [['10.0.0.1/032'], ['10.0.0.1']],
    [['::ffff:10.0.0.1/120'], ['10.0.0.0/24']],
    [['::ffff:10.0.0.1/120'], ['::ffff:10.0.0.1/120']],
    [['::ffff:10.0.0.1/120'], ['::/0', '0.0.0.0/0']],
    [['0:0:0:0:0:ffff:10.0.0.1'], ['10.0.0.1']],
    [['::ffff:0a00:0001'], ['10.0.0.1']],
    [['::ffff:0a00:0000/104'], ['10.0.0.0/8']],
    [['::ffff:0:0/96'], ['0.0.0.0/0']],
    [['fe80::1%eth0'], ['fe80::/10']],
    [['fe80::%eth0/64'], ['fe80::1%eth0/10']],
    [['::1.2.3.4'], ['::102:304']],
    [['64:ff9b::1.2.3.4'], ['64:FF9B::/96']],
    [['0000:0000:0000:0000:0000:ffff:1.22.33.44%eth0'], ['::ffff:116:212c%eth0']],
    [['0000:0000:0000:0000:0000:ffff:11.22.33.44%eth0'], ['::/0']],
  ])('reads %j as within %j', (entries, targets) => {
    expect(ipEntriesWithin(entries, targets)).toBe(true);
    expect(pairwise(entries, targets)).toBe(true);
  });

  it.each([
    // Within the two ranges together, but within neither of them.
    [['10.0.0.0/24'], ['10.0.0.0/25', '10.0.0.128/25']],
    [['office-vpn'], ['10.0.0.0/8']],
    [['10.0.0.1'], []],
    [['10.0.0.0/33'], ['0.0.0.0/0']],
    [['::/129'], ['::/0']],
    [['::ffff:10.0.0.1/24'], ['10.0.0.0/24']],
    [['::ffff:10.0.0.1/24'], ['::/0', '0.0.0.0/0']],
    [['fe80::/64'], ['fe80::1%eth0/10']],
    [['fe80::1'], ['fe80::1%eth0']],
    [['fe80::1%eth1'], ['fe80::1%eth0']],
    [['0000:0000:0000:0000:0000:ffff:1.22.33.44%eth0'], ['::ffff:116:2104%eth0']],
    [['0000:0000:0000:0000:0000:ffff:1.22.33.44%eth0'], ['::ffff:116:212c']],
  ])('reads %j as not within %j', (entries, targets) => {
    expect(ipEntriesWithin(entries, targets)).toBe(false);
    expect(pairwise(entries, targets)).toBe(false);
  });

  const GARBAGE = [
    '',
    ' ',
    'office-vpn',
    'not-an-ip',
    '10.0.0.256',
    '1.2.3',
    '01.2.3.4',
    'fe80::1%',
    '::1::2',
    '[::1]',
    '1.2.3.4%eth0',
    '10.0.0.0/',
    '10.0.0.0/+8',
    '10.0.0.1 /8',
    '10.0.0.0/8/8',
    'fd00::zz/8',
  ];

  interface Net {
    v6: boolean;
    value: bigint;
    bits: number;
  }

  const widthOf = (net: Net): number => (net.v6 ? 128 : 32);
  const dotted = (value: bigint): string => [24n, 16n, 8n, 0n].map(shift => (value >> shift) & 255n).join('.');

  // Seeded (mulberry32), so a corpus replays exactly.
  function generator(seed: number) {
    const rand = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (n: number): number => Math.floor(rand() * n);
    const pick = <T>(items: readonly T[]): T => items[int(items.length)];

    // Four words in ten are zero, so compressed spellings and shared prefixes come up often.
    const randomValue = (v6: boolean): bigint => {
      let value = 0n;
      for (let i = 0; i < (v6 ? 8 : 2); i++) value = (value << 16n) | BigInt(rand() < 0.4 ? 0 : int(0x10000));
      return v6 && rand() < 0.15 ? (0xffffn << 32n) | (value & 0xffffffffn) : value;
    };
    const randomNet = (): Net => {
      const v6 = rand() < 0.5;
      return { v6, value: randomValue(v6), bits: int(v6 ? 129 : 33) };
    };

    // A network near `net`: the same one with other host bits, one bit narrower (past the width when it is already
    // a single address), one bit wider, its last prefix bit flipped, or a single address inside it.
    const derive = (net: Net): Net => {
      const width = widthOf(net);
      const inside = (bits: number): bigint => {
        const host = (1n << BigInt(width - Math.min(bits, width))) - 1n;
        return (net.value & ~host) | (randomValue(net.v6) & host);
      };
      switch (int(8)) {
        case 0:
        case 1:
          return { ...net, value: inside(net.bits) };
        case 2:
          return { ...net, bits: net.bits + 1, value: inside(net.bits + 1) };
        case 3:
          return { ...net, bits: Math.max(net.bits - 1, 0) };
        case 4:
          return net.bits ? { ...net, value: net.value ^ (1n << BigInt(width - net.bits)) } : net;
        default:
          return { ...net, bits: width, value: inside(net.bits) };
      }
    };

    // Compressed or not, leading zeros or not, a dotted tail, upper case, a zone id; IPv4 at times as `::ffff:`.
    const spell = (net: Net): string => {
      if (!net.v6) return (rand() < 0.2 ? pick(['::ffff:', '::FFFF:']) : '') + dotted(net.value);
      const tail = rand() < 0.3 ? [dotted(net.value & 0xffffffffn)] : [];
      const full = rand() < 0.3;
      const groups = Array.from({ length: 8 - 2 * tail.length }, (_, i) => {
        const word = Number((net.value >> BigInt(112 - 16 * i)) & 0xffffn).toString(16);
        return full ? word.padStart(4, '0') : word;
      });
      const zeros = groups.flatMap((group, i) => (/^0+$/.test(group) ? [i] : []));
      let text = [...groups, ...tail].join(':');
      if (zeros.length && rand() < 0.6) {
        const start = pick(zeros);
        let end = start + 1;
        while (zeros.includes(end)) end++;
        text = `${groups.slice(0, start).join(':')}::${[...groups.slice(end), ...tail].join(':')}`;
      }
      if (rand() < 0.25) text = text.toUpperCase();
      return rand() < 0.2 ? text + pick(['%eth0', '%1', '%en0.5']) : text;
    };
    const render = (net: Net): string => {
      const spelled = spell(net);
      const mappedV4 = !net.v6 && /^::ffff:/i.test(spelled);
      // IPv4-mapped IPv6 CIDRs use /96../128; occasionally emit raw /0..32 to cover rejection parity too.
      const effectiveBits = mappedV4 && rand() < 0.8 ? 96 + net.bits : net.bits;
      const bits = net.bits === widthOf(net) && rand() < 0.5 ? '' : `/${rand() < 0.15 ? '0' : ''}${effectiveBits}`;
      return pick(['', '', '', ' ', '\t']) + spelled + bits + pick(['', '', '', ' ']);
    };

    const listPair = (): [string[], string[]] => {
      const nets = Array.from({ length: 1 + int(4) }, randomNet);
      const targets = nets.map(net => (rand() < 0.05 ? pick(GARBAGE) : render(net)));
      const entries = Array.from({ length: int(4) }, () => {
        const roll = rand();
        if (roll < 0.05) return pick(GARBAGE);
        if (roll < 0.12) return pick(targets);
        if (roll < 0.17) return render(randomNet());
        return render(derive(pick(nets)));
      });
      return [entries, targets];
    };

    return { int, randomValue, derive, render, listPair };
  }

  it('answers as the check of every pair on a seeded corpus of list pairs, many of them admitted', () => {
    const { listPair } = generator(20261203);
    const pairs = 4000;
    const differ: string[][][] = [];
    let admitted = 0;
    for (let i = 0; i < pairs; i++) {
      const [entries, targets] = listPair();
      const expected = pairwise(entries, targets);
      if (ipEntriesWithin(entries, targets) !== expected) differ.push([entries, targets]);
      if (expected && entries.length > 0) admitted++;
    }
    expect(differ).toEqual([]);
    expect(admitted).toBeGreaterThanOrEqual(pairs / 4);
  });

  it('answers as the check of every pair for each pair of a few hundred spellings', () => {
    const { int, randomValue, derive, render } = generator(42);
    // Six full groups and a dotted tail put 39 to 45 characters in front of a zone id.
    const cut = [
      ['0000:0000:0000:0000:0000:ffff:', '::ffff:'],
      ['2001:0db8:00ab:0000:0000:0000:', '2001:db8:ab::'],
    ].flatMap(([full, short]) =>
      ['1.22.33.4', '1.22.33.44', '12.22.33.4', '11.22.33.44', '111.222.233.244'].flatMap(tail => {
        const [a, b, c, d] = tail.split('.').map(Number);
        const hex = `${short}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
        return [full + tail, `${full}${tail}%eth0`, `${full}${tail}%eth0/120`, hex, `${hex}/120`];
      }),
    );
    const tricky = [
      'fe80::1%eth0',
      'fe80::1',
      'FE80::1',
      'fe80::/10',
      'fe80::1%eth0/10',
      'fe80::1%25eth0/64',
      '::1.2.3.4',
      '::102:304',
      '64:ff9b::1.2.3.4',
      '64:ff9b::/96',
      '64:FF9B::102:304/120',
      '::ffff:10.0.0.1',
      '::FFFF:10.0.0.1',
      '::ffff:10.0.0.1/120',
      '::ffff:10.0.0.1/24',
      '0:0:0:0:0:ffff:10.0.0.1',
      '::ffff:a00:1',
      '::ffff:a00:0/104',
      '10.0.0.1',
      '10.0.0.5/24',
      '10.0.0.0/24',
      '10.0.0.0/25',
      '10.0.0.128/25',
      '10.0.0.1/032',
      '10.0.0.0/33',
      '0.0.0.0/0',
      ' 10.0.0.1 ',
      '10.0.0.1\t',
      '::/129',
      '::/0',
      '::1',
      '::1/0128',
      '::',
    ];
    const pool = new Set([...tricky, ...cut, ...GARBAGE]);
    for (let i = 0; i < 12; i++) {
      // Prefixes of middling length, so the networks near each base nest in each other often.
      const v6 = i % 2 === 1;
      const base: Net = { v6, value: randomValue(v6), bits: v6 ? 16 + int(96) : 8 + int(20) };
      for (let k = 0; k < 6; k++) {
        const net = k ? derive(base) : base;
        for (let s = 0; s < 3; s++) pool.add(render(net));
      }
    }
    const strings = [...pool];
    const differ: string[][] = [];
    let admitted = 0;
    for (const entry of strings) {
      for (const target of strings) {
        const expected = entry === target || ipEntryWithin(entry, target);
        if (ipEntriesWithin([entry], [target]) !== expected) differ.push([entry, target]);
        if (expected && entry !== target) admitted++;
      }
    }
    expect(strings.length).toBeGreaterThanOrEqual(250);
    expect(differ).toEqual([]);
    expect(admitted).toBeGreaterThanOrEqual(1500);
  });

  // Each read of an entry or a target calls isIP once.
  describe('reads', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const net = require('net') as { isIP: (input: string) => number };
    const isIP = net.isIP;
    let reads = 0;

    beforeEach(() => {
      reads = 0;
      net.isIP = input => {
        reads++;
        return isIP(input);
      };
    });
    afterEach(() => {
      net.isIP = isIP;
    });

    // `n` addresses that each lie within the last of `m` targets only.
    const lists = (n: number, m: number): [string[], string[]] => [
      Array.from({ length: n }, (_, i) => `10.0.${i >> 8}.${i & 255}`),
      [...Array.from({ length: m - 1 }, (_, i) => `198.18.${i >> 8}.${i & 255}`), '10.0.0.0/8'],
    ];

    it('reads each entry and each target at most twice', () => {
      const [entries, targets] = lists(200, 100);
      expect(ipEntriesWithin(entries, targets)).toBe(true);
      expect(reads).toBeGreaterThanOrEqual(entries.length + targets.length);
      expect(reads).toBeLessThanOrEqual(2 * (entries.length + targets.length));

      reads = 0;
      expect(ipEntriesWithin([...entries, '192.0.2.1'], targets)).toBe(false);
      expect(reads).toBeLessThanOrEqual(2 * (entries.length + 1 + targets.length));
    });
  });
});

describe('compileIpMatcher / matchAnyIp', () => {
  it('matches IPv4 and IPv6 addresses and CIDRs without cross-family bleed', () => {
    const match = compileIpMatcher(['10.0.0.1', '172.18.0.0/16', 'fd00::/8', 'not-an-ip']);
    expect(match('10.0.0.1')).toBe(true);
    expect(match('::ffff:10.0.0.1')).toBe(true);
    expect(match('::ffff:0a00:0001')).toBe(true);
    expect(match('0:0:0:0:0:ffff:10.0.0.1')).toBe(true);
    expect(match('172.18.9.4')).toBe(true);
    expect(match('fd12::1')).toBe(true);
    expect(match('192.0.2.1')).toBe(false);
    // Non-IPv4-mapped IPv6 embeddings stay IPv6 and must never match IPv4 rules.
    expect(match('::10.0.0.1')).toBe(false);
    expect(match('64:ff9b::10.0.0.1')).toBe(false);
    expect(matchAnyIp('172.18.1.2', ['172.18.0.0/16'])).toBe(true);
    expect(matchAnyIp('::10.0.0.1', ['10.0.0.1'])).toBe(false);
    expect(matchAnyIp('10.0.0.1', ['::/0'])).toBe(false);
  });

  it('compiles IPv4-mapped IPv6 CIDRs, hex forms, and zone-scoped IPv6 rules accurately', () => {
    const mapped = compileIpMatcher([
      '::ffff:10.0.0.1/24',
      '::ffff:10.0.0.1/120',
      '::ffff:0a01:0000/112',
      '::ffff:0c00:0000/104',
    ]);
    expect(mapped('10.0.0.55')).toBe(true);
    expect(mapped('::ffff:10.0.0.55')).toBe(true);
    expect(mapped('10.1.9.9')).toBe(true);
    expect(mapped('::ffff:10.1.9.9')).toBe(true);
    expect(mapped('10.2.0.1')).toBe(false);
    expect(mapped('12.34.56.78')).toBe(true);
    expect(mapped('13.0.0.1')).toBe(false);
    expect(mapped('2001:db8::1')).toBe(false);

    // Rejected ::ffff:a.b.c.d/<0..95> must match nothing.
    const invalidMapped = compileIpMatcher(['::ffff:10.0.0.1/24']);
    expect(invalidMapped('10.0.0.1')).toBe(false);
    expect(invalidMapped('::ffff:10.0.0.1')).toBe(false);

    // Scoped IPv6 link-local rules must match only the exact zone id.
    const scoped = compileIpMatcher(['fe80::1%eth0', 'fe80:db8::%en0/64']);
    expect(scoped('fe80::1%eth0')).toBe(true);
    expect(scoped('FE80:0:0:0:0:0:0:1%eth0')).toBe(true);
    expect(scoped('fe80::1%eth1')).toBe(false);
    expect(scoped('fe80::1%ETH0')).toBe(false);
    expect(scoped('fe80::1')).toBe(false);
    expect(scoped('fe80:db8::99%en0')).toBe(true);
    expect(scoped('fe80:db8::99%en1')).toBe(false);
    expect(scoped('fe80:db8::99')).toBe(false);
  });

  it('does not collide cached matchers when an entry contains a NUL separator', () => {
    expect(matchAnyIp('10.0.0.1', ['10.0.0.1\x0010.0.0.2'])).toBe(false);
    expect(matchAnyIp('10.0.0.1', ['10.0.0.1', '10.0.0.2'])).toBe(true);
    expect(matchAnyIp('10.0.0.2', ['10.0.0.1\x0010.0.0.2'])).toBe(false);
  });

  it('lazily allocates BlockList instances only for address families present in entries', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const net = require('net') as typeof import('net');
    const OriginalBlockList = net.BlockList;
    let allocated = 0;
    class CountingBlockList extends OriginalBlockList {
      constructor() {
        super();
        allocated++;
      }
    }
    const spy = jest.spyOn(net, 'BlockList', 'get').mockReturnValue(CountingBlockList);
    try {
      compileIpMatcher(['not-an-ip']);
      expect(allocated).toBe(0);

      allocated = 0;
      const v4Only = compileIpMatcher(['10.0.0.1', '172.18.0.0/16']);
      expect(allocated).toBe(1);
      expect(v4Only('10.0.0.1')).toBe(true);
      expect(v4Only('fd00::1')).toBe(false);

      allocated = 0;
      const v6Only = compileIpMatcher(['fd00::/8']);
      expect(allocated).toBe(1);
      expect(v6Only('fd00::1')).toBe(true);
      expect(v6Only('10.0.0.1')).toBe(false);

      allocated = 0;
      compileIpMatcher(['10.0.0.1', 'fd00::/8']);
      expect(allocated).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});
