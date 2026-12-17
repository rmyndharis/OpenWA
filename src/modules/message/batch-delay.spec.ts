import {
  clampToMinDelayMs,
  computeMessageDelay,
  HARD_MIN_DELAY_MS,
  hasDelayRange,
  resolveMinDelayMs,
  splitWindowExtraDelayMs,
  typingDurationMs,
} from './batch-delay';

const base = { delayBetweenMessages: 9000, randomizeDelay: true };

describe('computeMessageDelay', () => {
  describe('dengan rentang minDelay/maxDelay', () => {
    const range = { ...base, minDelay: 30000, maxDelay: 50000 };

    it('berada di dalam rentang', () => {
      expect(computeMessageDelay(range, () => 0)).toBe(30000);
      expect(computeMessageDelay(range, () => 1)).toBe(50000);
      expect(computeMessageDelay(range, () => 0.5)).toBe(40000);
    });

    it('mengabaikan delayBetweenMessages dan randomizeDelay', () => {
      const a = computeMessageDelay({ ...range, randomizeDelay: true }, () => 0.5);
      const b = computeMessageDelay({ ...range, randomizeDelay: false, delayBetweenMessages: 1000 }, () => 0.5);
      expect(a).toBe(40000);
      expect(b).toBe(40000);
    });

    it('min = max menghasilkan nilai tetap', () => {
      expect(computeMessageDelay({ ...base, minDelay: 30000, maxDelay: 30000 }, () => 0.7)).toBe(30000);
    });

    it('seratus sampel acak selalu dalam rentang', () => {
      for (let i = 0; i < 100; i++) {
        const d = computeMessageDelay(range);
        expect(d).toBeGreaterThanOrEqual(30000);
        expect(d).toBeLessThanOrEqual(50000);
      }
    });
  });

  describe('tanpa rentang (perilaku lama tidak berubah)', () => {
    it('randomizeDelay true menambah 0-2000 ms', () => {
      expect(computeMessageDelay(base, () => 0, 0)).toBe(9000);
      expect(computeMessageDelay(base, () => 1, 0)).toBe(11000);
      expect(computeMessageDelay(base, () => 0.5, 0)).toBe(10000);
    });

    it('randomizeDelay false memakai delayBetweenMessages apa adanya', () => {
      expect(computeMessageDelay({ ...base, randomizeDelay: false }, () => 0.9, 0)).toBe(9000);
    });

    it('hanya minDelay: jatuh ke perilaku lama', () => {
      expect(computeMessageDelay({ ...base, minDelay: 30000 }, () => 0, 0)).toBe(9000);
    });

    it('hanya maxDelay: jatuh ke perilaku lama', () => {
      expect(computeMessageDelay({ ...base, maxDelay: 50000 }, () => 0, 0)).toBe(9000);
    });

    it('maxDelay < minDelay: jatuh ke perilaku lama', () => {
      expect(computeMessageDelay({ ...base, minDelay: 50000, maxDelay: 30000 }, () => 0, 0)).toBe(9000);
    });
  });
});

describe('hasDelayRange', () => {
  it('true hanya untuk pasangan lengkap dan valid', () => {
    expect(hasDelayRange({ minDelay: 1, maxDelay: 2 })).toBe(true);
    expect(hasDelayRange({ minDelay: 2, maxDelay: 2 })).toBe(true);
    expect(hasDelayRange({ minDelay: 3, maxDelay: 2 })).toBe(false);
    expect(hasDelayRange({ minDelay: 1 })).toBe(false);
    expect(hasDelayRange({ maxDelay: 2 })).toBe(false);
    expect(hasDelayRange({})).toBe(false);
  });
});

describe('splitWindowExtraDelayMs', () => {
  it('item pertama tidak mendapat jeda ekstra', () => {
    expect(splitWindowExtraDelayMs(0, 10, 60_000)).toBe(0);
  });

  it('menyebar item merata di jendela: kumulatif item i = floor(i * W / N)', () => {
    const W = 60_000;
    const N = 4;
    // Due offsets: 0, 15000, 30000, 45000 → increments of 15000 before items 1..3.
    expect(splitWindowExtraDelayMs(1, N, W)).toBe(15_000);
    expect(splitWindowExtraDelayMs(2, N, W)).toBe(15_000);
    expect(splitWindowExtraDelayMs(3, N, W)).toBe(15_000);
    let cumulative = 0;
    for (let i = 1; i < N; i++) cumulative += splitWindowExtraDelayMs(i, N, W);
    expect(cumulative).toBe(Math.floor(((N - 1) * W) / N));
    expect(cumulative).toBeLessThan(W);
  });

  it('pembulatan floor tetap konsisten untuk jendela yang tidak habis dibagi', () => {
    const W = 1000;
    const N = 3;
    // Offsets: 0, 333, 666 → increments 333, 333.
    expect(splitWindowExtraDelayMs(1, N, W)).toBe(333);
    expect(splitWindowExtraDelayMs(2, N, W)).toBe(333);
  });

  it('jendela nol / total nol tidak menambah jeda', () => {
    expect(splitWindowExtraDelayMs(1, 10, 0)).toBe(0);
    expect(splitWindowExtraDelayMs(1, 0, 60_000)).toBe(0);
    expect(splitWindowExtraDelayMs(2, 10, -5)).toBe(0);
  });
});

describe('typingDurationMs', () => {
  it('diskalakan 30 ms per karakter', () => {
    expect(typingDurationMs(20)).toBe(600);
    expect(typingDurationMs(50)).toBe(1500);
  });

  it('dibatasi minimum 500 ms dan maksimum 3000 ms', () => {
    expect(typingDurationMs(0)).toBe(500);
    expect(typingDurationMs(10)).toBe(500);
    expect(typingDurationMs(100)).toBe(3000);
    expect(typingDurationMs(10_000)).toBe(3000);
  });
});

describe('lantai anti-ban 10 detik', () => {
  it('resolveMinDelayMs: default 10000, env hanya bisa menaikkan', () => {
    expect(HARD_MIN_DELAY_MS).toBe(10_000);
    expect(resolveMinDelayMs({})).toBe(10_000);
    expect(resolveMinDelayMs({ BULK_MIN_DELAY_MS: '0' })).toBe(10_000);
    expect(resolveMinDelayMs({ BULK_MIN_DELAY_MS: '3000' })).toBe(10_000);
    expect(resolveMinDelayMs({ BULK_MIN_DELAY_MS: '20000' })).toBe(20_000);
  });

  it('clampToMinDelayMs menaikkan yang di bawah lantai, membiarkan yang di atas', () => {
    expect(clampToMinDelayMs(3000)).toBe(10_000);
    expect(clampToMinDelayMs(10_000)).toBe(10_000);
    expect(clampToMinDelayMs(15_000)).toBe(15_000);
  });

  it('computeMessageDelay default tidak pernah di bawah 10 detik', () => {
    expect(computeMessageDelay({ delayBetweenMessages: 3000, randomizeDelay: false }, () => 0)).toBe(10_000);
    expect(computeMessageDelay({ delayBetweenMessages: 3000, randomizeDelay: true }, () => 0)).toBe(10_000);
    // Ujung bawah rentang acak di bawah lantai ikut naik.
    expect(
      computeMessageDelay(
        { delayBetweenMessages: 3000, randomizeDelay: false, minDelay: 2000, maxDelay: 5000 },
        () => 0,
      ),
    ).toBe(10_000);
    expect(computeMessageDelay({ delayBetweenMessages: 15000, randomizeDelay: false }, () => 0)).toBe(15_000);
  });
});
