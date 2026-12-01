import type { Repository } from 'typeorm';
import { LidMappingStoreService } from './lid-mapping-store.service';
import type { LidMapping } from './lid-mapping.entity';
import {
  CALLS,
  FILLER_LIDS,
  LID,
  UNTOUCHED,
  scheduleWalk,
  type Environment,
  type Internals,
  type Step,
} from '../../../test/helpers/lid-mapping-schedules';

describe('LidMappingStoreService: every order of the writes of one lid', () => {
  const { run, explore, lists, base, repository } = scheduleWalk();

  it('gives the lids of the script bits of their own, so that no lid is refused for the failure of another', () => {
    const lids = [LID, ...FILLER_LIDS, UNTOUCHED.lid, 'e0', 'e1', 'e2', 'e3', 'e4', 'e5'];
    for (const dropped of lids) {
      const store = new LidMappingStoreService(repository());
      (store as unknown as Internals).recordDropped(dropped);
      expect(lids.filter(lid => (store as unknown as Internals).markDropped(lid))).toEqual([dropped]);
    }
  });

  it('reports an answer that ignores a write that failed', async () => {
    const ignoring = jest.spyOn(LidMappingStoreService.prototype, 'findPhoneForLid').mockImplementation(async function (
      this: LidMappingStoreService,
      jid: string,
    ) {
      const repo = (this as unknown as { repo: Repository<LidMapping> }).repo;
      const row = await repo.findOne({ where: { lid: jid.split('@')[0] } });
      return row?.isReported ? row.phone : null;
    });
    try {
      const steps: Step[] = [{ step: 'begin' }, { step: 'settle', outcome: 'fail' }];
      const found = await run('reported', [CALLS.reportFirst], steps, false);
      expect(found.join('\n')).toContain('while a report is failed');
    } finally {
      ignoring.mockRestore();
    }
  });

  it('answers the lid no phone it no longer has, in every order of two calls', async () => {
    const names = ['reportStored', 'reportFirst', 'negative', 'lookupStored', 'lookupFirst'];
    const found = await explore({
      ...base,
      inits: ['reported'],
      lists: lists(names, 2),
      events: [[], ['evict'], ['reload']],
    });
    expect(found.explored).toBeGreaterThan(1000);
    expect(found.problems).toEqual([]);
  }, 600_000);

  it('answers the lid no phone it no longer has, when a negative lands before the reports begun after it', async () => {
    const calls = [CALLS.negative, CALLS.reportFirst, CALLS.reportSecond, CALLS.negative];
    const found = await explore({ ...base, inits: ['reported'], lists: [calls], events: [['evict']] });
    expect(found.explored).toBeGreaterThan(500);
    expect(found.problems).toEqual([]);
  }, 600_000);

  // A lookup revokes any reported row that names another phone, so one that fails leaves the lid refused, whatever the
  // mirror held and whichever way the row was written.
  it('answers the lid no phone when a lookup fails while another node writes the row', async () => {
    const found = await explore({
      ...base,
      inits: ['reported', 'display', 'none'],
      lists: [
        ...lists(['lookupStored', 'lookupFirst', 'reportFirst', 'negative'], 1),
        ...lists(['lookupStored', 'lookupFirst'], 2),
      ],
      events: [['peer'], ['peer', 'evict'], ['evict', 'peer']],
      outcomes: ['ok', 'fail', 'failAfter'],
      full: true,
    });
    expect(found.explored).toBeGreaterThan(3000);
    expect(found.problems).toEqual([]);
  }, 600_000);

  // With the table unreadable the readers answer from the mirror, which is judged as a row would be: a lid whose write
  // failed can have the row it distrusts warmed back into it, by an eviction or by a reload that read the table while the
  // write was under way.
  it('answers the lid no phone it no longer has, when the table cannot be read', async () => {
    const events: Environment[][] = [
      ['down'],
      ['down', 'up'],
      ['warm', 'down'],
      ['evict', 'warm', 'down'],
      ['evict', 'down', 'warm'],
      ['reloadBegin', 'reloadEnd', 'warm', 'down'],
    ];
    const found = await explore({
      ...base,
      inits: ['reported', 'display'],
      lists: lists(['reportFirst', 'lookupFirst', 'lookupStored', 'negative'], 1),
      events,
      full: true,
    });
    expect(found.explored).toBeGreaterThan(300);
    expect(found.problems).toEqual([]);
    const two = await explore({
      ...base,
      inits: ['reported', 'display'],
      lists: lists(['reportFirst', 'lookupFirst'], 2),
      events,
    });
    expect(two.explored).toBeGreaterThan(4200);
    expect(two.problems).toEqual([]);
  }, 600_000);
});
