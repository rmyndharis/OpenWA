import { describe, expect, it } from 'vitest';
import { redactMessageUrls, redactMessageUrlsCounted } from '../src/http';
import vectorsData from './redaction-vectors.json';

interface VectorCase {
  id: string;
  text: string;
  requestUrl: string;
  expect: string;
  absent: string[];
  expectBy?: Record<string, string>;
}

interface ScalingCase {
  id: string;
  unit: string;
  bytes: number;
}

interface CapCase {
  id: string;
  description: string;
  totalBytes: number;
  fillUnit: string;
  token: string;
  insertAt: number;
  expectPresent: string[];
  absent: string[];
  expectMarkerOnly: boolean;
}

interface VectorFile {
  version: number;
  maxInputUnits: number;
  maxStepsPerUnit: number;
  cases: VectorCase[];
  scaling: ScalingCase[];
  cap: CapCase[];
}

const vectors = vectorsData as VectorFile;

function buildCapInput(cc: CapCase): string {
  const repeated = cc.fillUnit.repeat(Math.ceil(cc.totalBytes / cc.fillUnit.length)).slice(0, cc.totalBytes);
  return repeated.slice(0, cc.insertAt) + cc.token + repeated.slice(cc.insertAt + cc.token.length);
}

describe('shared redaction vectors', () => {
  it.each(vectors.cases)('cases/$id', tc => {
    const got = redactMessageUrls(tc.text, tc.requestUrl || undefined);
    if (tc.expectBy && Object.prototype.hasOwnProperty.call(tc.expectBy, 'javascript')) {
      expect(got).toBe(tc.expectBy.javascript);
      return;
    }
    expect(got).toBe(tc.expect);
    for (const sub of tc.absent) {
      expect(got).not.toContain(sub);
    }
  });

  it.each(vectors.scaling)('scaling/$id', sc => {
    const repeats = Math.max(1, Math.floor(sc.bytes / sc.unit.length));
    const text = sc.unit.repeat(repeats);
    const { steps } = redactMessageUrlsCounted(text, '');
    expect(steps).toBeLessThanOrEqual(vectors.maxStepsPerUnit * text.length);
  });

  it.each(vectors.cap)('cap/$id', cc => {
    const text = buildCapInput(cc);
    const got = redactMessageUrls(text, '');
    if (cc.expectMarkerOnly) {
      expect(got).toBe(` [truncated ${cc.totalBytes} bytes]`);
      return;
    }
    expect(got).toMatch(/ \[truncated \d+ bytes\]$/);
    expect(got.length).toBeLessThanOrEqual(vectors.maxInputUnits + 64);
    for (const sub of cc.expectPresent) {
      expect(got).toContain(sub);
    }
    for (const sub of cc.absent) {
      expect(got).not.toContain(sub);
    }
  });
});
