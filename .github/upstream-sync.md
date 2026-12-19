# Keeping the OpenWA fork current

Enable Actions on the fork and add `UPSTREAM_SYNC_TOKEN` under Settings → Secrets and variables → Actions. Use a fine-grained token scoped to this fork with Contents, Workflows and Pull requests read/write. Keep the token owner subject to branch protection. The token lets PR checks run and allows syncing changes to workflow files.

Once the workflow is on `main`, run **Actions → Sync Upstream → Run workflow** on `main`. Scheduled checks run every six hours. Enable failed workflow notifications. An existing `sync/upstream` PR blocks further updates until merged or closed and its branch cleaned up. If PR creation failed after the push, inspect that branch and open its PR manually.

Use **Create a merge commit**. For optional scheduled auto-merge, first require passing CI on `main` (including tests, migrations, dashboard and build), disallow bypass, and enable merge commits and auto-merge in repository settings. Then set the Actions **variable** `UPSTREAM_AUTO_MERGE=true`. Without enforced checks GitHub can merge immediately. Leave it off for the initial catch-up.

## Resolving conflicts

The failed run summary lists conflicting files and the upstream SHA. In a separate development clone of the fork, with a clean working tree:

```bash
git fetch origin main
git switch -c reconcile-upstream origin/main
git fetch --no-tags https://github.com/rmyndharis/OpenWA.git refs/heads/main
git merge --no-ff --no-commit FETCH_HEAD
git diff --name-only --diff-filter=U
```

Resolve the listed files, preserving fork features and incorporating upstream fixes. Stage each resolved path with `git add -- <path>`. Review `git diff --cached --stat`, run `git diff --cached --check`, and test the affected features. Use `git merge --abort` to cancel. Otherwise finish with `git commit` and `git push -u origin reconcile-upstream`. Open a PR to `main`, review workflow changes and wait for CI. After merging, rerun Sync Upstream.

## Deployment

Keep production pinned to a tested image digest or release. Check for external deploy hooks or automatic image updates before merging. Back up the database and session data and test migrations on an isolated copy with test accounts. The default single API container cannot guarantee continuous connections during replacement. Do not start a second owner of the same WhatsApp session. Plan a controlled handoff and verify readiness, session reconnects and message delivery. Keep a compatible rollback image and a tested data recovery plan.
