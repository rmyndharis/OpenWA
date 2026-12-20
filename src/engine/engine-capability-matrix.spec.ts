import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CURATED_CAPABILITY_EXCEPTIONS,
  engineCapabilityMatrix,
  extractInterfaceMethodsFromFile,
} from './engine-capability-matrix';

describe('engineCapabilityMatrix and AST interface extraction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-cap-matrix-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('derives and memoizes the capability matrix with deep-copied rows for every interface method', () => {
    const first = engineCapabilityMatrix();
    const second = engineCapabilityMatrix();
    expect(second).toBe(first);

    const methods = Object.keys(first);
    expect(methods.length).toBeGreaterThan(50);

    for (const curatedKey of Object.keys(CURATED_CAPABILITY_EXCEPTIONS)) {
      expect(first[curatedKey]).toBeDefined();
      expect(first[curatedKey]).not.toBe(CURATED_CAPABILITY_EXCEPTIONS[curatedKey]);
      expect(first[curatedKey].wwjs).not.toBe(CURATED_CAPABILITY_EXCEPTIONS[curatedKey].wwjs);
      expect(first[curatedKey].baileys).not.toBe(CURATED_CAPABILITY_EXCEPTIONS[curatedKey].baileys);
    }
  });

  it('extracts inherited and optional methods via the TypeScript AST without regex layout sensitivity', () => {
    const basePath = path.join(tmpDir, 'base.ts');
    const ifacePath = path.join(tmpDir, 'iface.ts');
    fs.writeFileSync(
      basePath,
      `export interface IBaseCap {
  inheritedMethod(id: string): Promise<void>;
}
`,
      'utf8',
    );
    fs.writeFileSync(
      ifacePath,
      `import type { IBaseCap } from './base';
export interface IWhatsAppEngine extends IBaseCap {
  readonly engineType: string;
  sendText(
    chatId: string,
    body: string,
  ): Promise<{ id: string }>;
  optionalCap?(flag?: boolean): void;
}
`,
      'utf8',
    );

    expect(extractInterfaceMethodsFromFile(ifacePath)).toEqual(['inheritedMethod', 'optionalCap', 'sendText']);
  });

  it('throws loudly when the interface file or IWhatsAppEngine declaration is missing', () => {
    const missing = path.join(tmpDir, 'missing.ts');
    expect(() => extractInterfaceMethodsFromFile(missing)).toThrow(/failed to parse/);

    const noIface = path.join(tmpDir, 'other.ts');
    fs.writeFileSync(noIface, 'export interface Other { ping(): void; }\n', 'utf8');
    expect(() => extractInterfaceMethodsFromFile(noIface)).toThrow(/IWhatsAppEngine not found/);
  });
});
