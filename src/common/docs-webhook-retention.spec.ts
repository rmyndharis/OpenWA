import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Keeps the documented webhook queue `removeOnComplete` / `removeOnFail` retention counts in
 * `docs/04-security-design.md` and `docs/06-api-specification.md` aligned with
 * `WEBHOOK_QUEUE_JOB_OPTIONS` in `src/modules/queue/queue.module.ts`.
 */
describe('webhook queue retention docs match WEBHOOK_QUEUE_JOB_OPTIONS', () => {
  const root = join(__dirname, '..', '..');
  const read = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8');

  const parseCount = (raw: string): number => Number.parseInt(raw.replace(/_/g, ''), 10);

  const readWebhookQueueOptions = (): { completeCount: number; failCount: number } => {
    const source = read('src', 'modules', 'queue', 'queue.module.ts');
    const block = /export const WEBHOOK_QUEUE_JOB_OPTIONS = \{([\s\S]*?)\} as const;/.exec(source);
    if (!block) throw new Error('WEBHOOK_QUEUE_JOB_OPTIONS not found in queue.module.ts');
    const complete = /removeOnComplete:\s*\{[^}]*count:\s*([\d_]+)/.exec(block[1]);
    const fail = /removeOnFail:\s*\{[^}]*count:\s*([\d_]+)/.exec(block[1]);
    if (!complete || !fail) {
      throw new Error('Could not parse removeOnComplete/removeOnFail counts from WEBHOOK_QUEUE_JOB_OPTIONS');
    }
    return { completeCount: parseCount(complete[1]), failCount: parseCount(fail[1]) };
  };

  const countPattern = (value: number): RegExp => {
    const plain = String(value);
    const formatted = value.toLocaleString('en-US');
    return new RegExp(`(?:${formatted}|${plain})`);
  };

  it('parses valid positive retention bounds from queue.module.ts', () => {
    const { completeCount, failCount } = readWebhookQueueOptions();
    expect(completeCount).toBeGreaterThan(0);
    expect(failCount).toBeGreaterThan(0);
  });

  it('matches the completed and failed job counts in docs/04-security-design.md', () => {
    const { completeCount, failCount } = readWebhookQueueOptions();
    const doc = read('docs', '04-security-design.md');

    const storageRow = doc.split('\n').find(line => line.startsWith('| Queued webhook jobs'));
    expect(storageRow).toBeDefined();
    expect(storageRow).toMatch(new RegExp(`completed\\s+1\\s*h\\s+or\\s+${countPattern(completeCount).source}`));
    expect(storageRow).toMatch(new RegExp(`failed\\s+24\\s*h\\s+or\\s+${countPattern(failCount).source}`));

    const retentionRow = doc.split('\n').find(line => line.startsWith('| Failed-job retention in Redis'));
    expect(retentionRow).toBeDefined();
    expect(retentionRow).toMatch(new RegExp(`1h/${countPattern(completeCount).source}\\s+completed`));
    expect(retentionRow).toMatch(new RegExp(`24h/${countPattern(failCount).source}\\s+failed`));
  });

  it('matches the completed and failed job counts in docs/06-api-specification.md', () => {
    const { completeCount, failCount } = readWebhookQueueOptions();
    const doc = read('docs', '06-api-specification.md');

    const mediaNote = doc.split('\n').find(line => line.includes('`removeOnComplete`/`removeOnFail` windows'));
    expect(mediaNote).toBeDefined();
    expect(mediaNote).toMatch(new RegExp(`1h/${countPattern(completeCount).source}\\s+completed`));
    expect(mediaNote).toMatch(new RegExp(`24h/${countPattern(failCount).source}\\s+failed`));

    const crashNote = doc.split('\n').find(line => line.startsWith('**Crash boundary.**'));
    expect(crashNote).toBeDefined();
    expect(crashNote).toMatch(
      new RegExp(`completed jobs are kept for an hour, at most the ${countPattern(completeCount).source} most recent`),
    );
  });
});
