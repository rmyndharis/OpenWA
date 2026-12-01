import { scheduleWalk } from '../../../test/helpers/lid-mapping-schedules';

describe('LidMappingStoreService: every order of the writes of one lid', () => {
  const { explore, lists, base } = scheduleWalk();

  // A reload that is reading the table does not take a lid with a write under way from it, and the marks of the writes that
  // fail meanwhile are the only refusal left.
  it('answers the lid no phone it no longer has, when its writes fail while a reload reads the table', async () => {
    const found = await explore({
      ...base,
      inits: ['reported', 'display', 'none'],
      lists: lists(['reportFirst', 'reportSecond', 'negative', 'lookupFirst', 'lookupStored'], 2),
      events: [['reloadBegin', 'reloadEnd']],
    });
    expect(found.explored).toBeGreaterThan(4000);
    expect(found.problems).toEqual([]);
    const three = await explore({
      ...base,
      inits: ['reported'],
      lists: lists(['reportFirst', 'lookupFirst'], 3),
      events: [['reloadBegin', 'reloadEnd']],
    });
    expect(three.explored).toBeGreaterThan(3000);
    expect(three.problems).toEqual([]);
  }, 600_000);

  // The lids whose marks went and that are reported again are remembered apart from the failed-write marks: a sync that
  // fails after them pushes none of them out, and none pushes out a mark. Past their own bound the one reported least
  // lately is forgotten again, while the lid under test, which no more than two other lids follow, keeps answering.
  it('answers the lids reported again after a sync failed past the failed-write marks', async () => {
    const found = await explore({
      ...base,
      inits: ['reported'],
      lists: lists(['reportFirst', 'lookupFirst', 'negative'], 2),
      events: [
        ['failExtras', 'recover', 'failLookups'],
        ['failExtras', 'failLookups', 'recover', 'recover', 'failLookups'],
      ],
    });
    expect(found.explored).toBeGreaterThan(4000);
    expect(found.problems).toEqual([]);
    const past = await explore({
      ...base,
      outcomes: ['ok'],
      inits: ['reported'],
      lists: lists(['reportFirst', 'lookupFirst', 'negative'], 1),
      events: [
        ['failExtras', 'failLookups', 'recover', 'recover', 'recover', 'recover'],
        ['failExtras', 'failLookups', 'recover', 'recover', 'recover', 'recover', 'evict'],
      ],
      full: true,
    });
    expect(past.explored).toBeGreaterThan(40);
    expect(past.problems).toEqual([]);
  }, 600_000);
});
