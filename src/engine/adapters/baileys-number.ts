const TWO_PWR_32 = 0x100000000;

/**
 * Coerce a Baileys protobuf numeric value (`number`, `bigint`, decimal `string`, `Long` with
 * `.toNumber()`, or plain serialized `{ low, high, unsigned }` object) to a finite JS number,
 * or `undefined` if absent, throwing, or unusable.
 */
export function parseBaileysNumber(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'bigint') {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : undefined;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof value === 'object') {
    const record = value as { toNumber?: unknown; low?: unknown; high?: unknown; unsigned?: unknown };
    if (typeof record.toNumber === 'function') {
      try {
        const converted = (record as { toNumber(): unknown }).toNumber();
        return typeof converted === 'number' && Number.isFinite(converted) ? converted : undefined;
      } catch {
        return undefined;
      }
    }
    if (typeof record.low === 'number' && typeof record.high === 'number') {
      if (!Number.isFinite(record.low) || !Number.isFinite(record.high)) return undefined;
      const high = record.unsigned ? record.high >>> 0 : record.high | 0;
      const converted = high * TWO_PWR_32 + (record.low >>> 0);
      return Number.isFinite(converted) ? converted : undefined;
    }
  }
  return undefined;
}
