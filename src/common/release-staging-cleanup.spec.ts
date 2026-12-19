import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';

/**
 * GHCR deletes by version, and after a successful promote the release tags share the staging tag's
 * version. The cleanup job decides from a read of the package-versions API, which is eventually
 * consistent: a read that does not list the new release tags yet shows the staging tag alone, and
 * deleting that version unpublishes X.Y.Z, X.Y and latest together. A promote that failed partway
 * may already have attached release tags too, and the same read cannot be trusted there. So the
 * delete step runs only when promote never ran, whatever the read says.
 */
describe('release staging-tag cleanup', () => {
  type Step = { if?: string; run?: string };
  type Job = { if?: string; needs?: string[]; steps?: Step[] };
  const workflow = yaml.load(
    readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8'),
  ) as { jobs?: Record<string, Job> };
  const job = workflow.jobs?.['cleanup-staging'];

  it('still runs on the failure path, after promote', () => {
    expect(job?.if).toBe('always()');
    expect(job?.needs).toContain('promote');
  });

  it('skips every delete once promote ran at all', () => {
    const deleting = (job?.steps ?? []).filter(step => /-X DELETE/.test(step.run ?? ''));
    // Vacuity guard: a renamed job or a reworded command would leave nothing to check.
    expect(deleting.length).toBeGreaterThan(0);
    for (const step of deleting) expect(step.if).toContain("needs.promote.result == 'skipped'");
  });

  // "Re-run failed jobs" runs boot-smoke and image-scan again against the staging tag. A gate that failed
  // on a transient fault (the vulnerability database download, a QEMU timeout) could never pass on a
  // re-run once cleanup had deleted the image it pulls, and only a rebuild of everything recovered it.
  it('keeps the staging image a re-run of a failed gate pulls', () => {
    const deleting = (job?.steps ?? []).filter(step => /-X DELETE/.test(step.run ?? ''));
    expect(deleting.length).toBeGreaterThan(0);
    for (const step of deleting) expect(step.if).toContain("needs.docker.result != 'success'");
  });

  // Both conditions have to hold at once: an `||` between them, or a negation around them, deletes the
  // staging image on every failed gate or after a promote that ran, each of which the two checks above
  // would still pass as substrings. A manual workflow_dispatch rehearsal also cleans up its staging
  // tag because promote is intentionally skipped on dry runs.
  it('deletes only when promote was skipped and either the build failed or workflow_dispatch rehearsed', () => {
    const deleting = (job?.steps ?? []).filter(step => /-X DELETE/.test(step.run ?? ''));
    expect(deleting.length).toBeGreaterThan(0);
    for (const step of deleting) {
      expect(
        (step.if ?? '')
          .split('&&')
          .map(term => term.trim())
          .sort(),
      ).toEqual(
        [
          "(needs.docker.result != 'success' || github.event_name == 'workflow_dispatch')",
          "needs.promote.result == 'skipped'",
        ].sort(),
      );
    }
  });
});
