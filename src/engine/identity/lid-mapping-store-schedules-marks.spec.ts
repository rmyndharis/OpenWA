import { scheduleWalk } from '../../../test/helpers/lid-mapping-schedules';

describe('LidMappingStoreService: every order of the writes of one lid', () => {
  const { explore, lists, base } = scheduleWalk();

  // A sync of more lids than the marks hold, while the database is down: the oldest marks go, and the lids they named answer
  // no phone, though no other lid does.
  it('answers the lid no phone it no longer has, when a sync fails past the failed-write marks', async () => {
    const found = await explore({
      ...base,
      inits: ['reported', 'display', 'none', 'negative'],
      lists: lists(['reportFirst', 'lookupFirst', 'lookupStored', 'negative'], 1),
      events: [
        ['failReports'],
        ['failLookups'],
        ['failReports', 'recover'],
        ['failReports', 'recover', 'evict'],
        ['failReports', 'evict'],
        ['failReports', 'warm'],
        ['failLookups', 'warm'],
        ['failReports', 'reloadBegin', 'reloadEnd'],
        ['failReports', 'peer'],
      ],
      full: true,
    });
    expect(found.explored).toBeGreaterThan(800);
    expect(found.problems).toEqual([]);
    const two = await explore({
      ...base,
      inits: ['reported', 'display', 'none'],
      lists: lists(['reportFirst', 'lookupFirst', 'negative'], 2),
      events: [['failReports'], ['failLookups'], ['failReports', 'recover', 'evict'], ['failReports', 'warm']],
    });
    expect(two.explored).toBeGreaterThan(5500);
    expect(two.problems).toEqual([]);
    // A third write keeps the entry of the lid under way after a lookup failed and its mark went.
    const three = await explore({
      ...base,
      inits: ['reported'],
      lists: lists(['reportStored', 'lookupStored', 'negative'], 3),
      events: [['failReports']],
    });
    expect(three.explored).toBeGreaterThan(3000);
    expect(three.problems).toEqual([]);
  }, 600_000);
});
