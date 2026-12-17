import { resolveNonNegativeIntEnv } from '../../config/configuration';

export interface BatchDelayOptions {
  delayBetweenMessages: number;
  randomizeDelay: boolean;
  /** Batas bawah jeda acak (ms). Dipakai hanya bersama maxDelay. */
  minDelay?: number;
  /** Batas atas jeda acak (ms). Dipakai hanya bersama minDelay. */
  maxDelay?: number;
  /**
   * Lebar acak (ms) untuk batch ini. Diisi saat batch dibuat (lihat BulkMessageService):
   * bawaan server memakai BULK_JITTER_MAX_MS, sedangkan delay yang dikirim pemanggil tetap
   * memakai acak lama 0-2000 ms. Kosong (baris lama) = pakai DEFAULT_JITTER_MAX_MS.
   */
  jitterMaxMs?: number;
}

/**
 * Lantai jeda antar pesan (ms): tidak ada jeda pengiriman massal yang lebih pendek dari ini,
 * apa pun permintaan pemanggil — perlindungan anti-ban (keputusan operator 16 Des 2026:
 * minimal 10 detik antar pesan). Env BULK_MIN_DELAY_MS boleh MENAIKKAN lantai ini per
 * instance, tapi tidak pernah menurunkannya di bawah HARD_MIN_DELAY_MS.
 */
export const HARD_MIN_DELAY_MS = 10_000;
export const DEFAULT_MIN_DELAY_MS = HARD_MIN_DELAY_MS;
export const MAX_MIN_DELAY_MS = 600_000;

/**
 * Lebar acak jeda (ms) yang ditambahkan bila `randomizeDelay` menyala. Bawaan kode 2000
 * (perilaku lama, acak 0-2000 ms). Bisa diatur per instance lewat BULK_JITTER_MAX_MS.
 */
export const DEFAULT_JITTER_MAX_MS = 2000;
export const MAX_JITTER_MS = 120_000;

export function resolveJitterMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  const nilai = resolveNonNegativeIntEnv(env.BULK_JITTER_MAX_MS, DEFAULT_JITTER_MAX_MS);
  return Math.min(nilai, MAX_JITTER_MS);
}

export function resolveMinDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const nilai = resolveNonNegativeIntEnv(env.BULK_MIN_DELAY_MS, DEFAULT_MIN_DELAY_MS);
  // Lantai keras: env hanya boleh menaikkan, tidak menurunkan di bawah 10 detik.
  return Math.max(HARD_MIN_DELAY_MS, Math.min(nilai, MAX_MIN_DELAY_MS));
}

/** Naikkan sebuah jeda yang diminta pemanggil ke lantai minimum (clamp, bukan tolak). */
export function clampToMinDelayMs(requestedMs: number, floorMs: number = resolveMinDelayMs()): number {
  return Math.max(requestedMs, floorMs);
}

/** True kalau rentang min/max lengkap dan valid. */
export function hasDelayRange(options: Pick<BatchDelayOptions, 'minDelay' | 'maxDelay'>): boolean {
  const { minDelay, maxDelay } = options;
  return typeof minDelay === 'number' && typeof maxDelay === 'number' && maxDelay >= minDelay;
}

/**
 * Hitung jeda (ms) sebelum pesan berikutnya.
 * - Ada rentang valid: acak antara minDelay dan maxDelay.
 * - Tidak ada: perilaku lama (delayBetweenMessages + acak 0-2000 ms bila randomizeDelay).
 * - `floorMs` (env BULK_MIN_DELAY_MS) menaikkan hasil mana pun yang lebih pendek dari lantai,
 *   termasuk hasil rentang min/max yang diminta pemanggil.
 * - lebar acak = `options.jitterMaxMs` (keputusan saat batch dibuat). Bila kosong, jatuh ke
 *   `jitterMs` (env BULK_JITTER_MAX_MS) dan akhirnya ke DEFAULT_JITTER_MAX_MS (2000 ms).
 *   Jadi batch yang delaynya ditentukan pemanggil tetap berperilaku lama: 9000 -> 9-11 detik.
 */
export function computeMessageDelay(
  options: BatchDelayOptions,
  random: () => number = Math.random,
  floorMs: number = resolveMinDelayMs(),
  jitterMs: number = resolveJitterMaxMs(),
): number {
  const hitung = (): number => {
    if (hasDelayRange(options)) {
      const min = options.minDelay as number;
      const max = options.maxDelay as number;
      return Math.round(min + random() * (max - min));
    }
    let delay = options.delayBetweenMessages;
    if (options.randomizeDelay) {
      delay += random() * (options.jitterMaxMs ?? jitterMs);
    }
    return delay;
  };
  const delay = hitung();
  return floorMs > 0 ? Math.max(delay, floorMs) : delay;
}

/**
 * Fonnte-style "Type Schedule: Split" spreading. Item `index` (0-based) of `total` is due
 * `floor(index * windowMs / total)` into the window, so the EXTRA sleep inserted before item
 * `index` (on top of the normal pacing delay) is the increment between consecutive due
 * offsets: `floor(index * W / N) - floor((index - 1) * W / N)`. Cumulative extra sleep before
 * item i therefore equals floor(i * W / N) and the whole batch spreads across the window
 * instead of compounding past it. Item 0 and a zero/absent window add nothing.
 */
export function splitWindowExtraDelayMs(index: number, total: number, windowMs: number): number {
  if (index <= 0 || total <= 0 || windowMs <= 0) return 0;
  const dueOffset = (i: number): number => Math.floor((i * windowMs) / total);
  return dueOffset(index) - dueOffset(index - 1);
}

/**
 * How long the Fonnte-style "Typing" indicator stays up before a bulk item sends:
 * length-scaled (30 ms/char) and clamped to [500, 3000] ms.
 */
export function typingDurationMs(textLength: number): number {
  return Math.min(3000, Math.max(500, 30 * textLength));
}
