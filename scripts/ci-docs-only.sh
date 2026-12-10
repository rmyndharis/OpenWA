#!/usr/bin/env bash
# Prints `true` when every path on stdin is documentation, and `false` otherwise. The paths are
# NUL-separated, as `git diff --name-only -z` writes them. The `changes` job of ci.yml runs it on the
# paths a pull request changes, and the jobs that never read a Markdown file skip when it prints `true`.
#
# Documentation is Markdown under docs/, Markdown at the repository root, and the sponsor note the
# release workflow appends to a release body. Nothing else counts: not the other files under docs/ (the
# Grafana dashboard, the n8n workflow, the images), not Markdown below the root (the SDK READMEs and the
# chart README are read by gates that must run), not a workflow or a script.
#
# It errs toward running CI: an empty list, a record the input leaves without its NUL, and any path not
# listed above all print `false`.
set -euo pipefail

path=
seen=false
while IFS= read -r -d '' path; do
  seen=true
  case "$path" in
    docs/*.md | .github/release-notes-sponsor.md) ;;
    */*)
      echo false
      exit 0
      ;;
    *.md) ;;
    *)
      echo false
      exit 0
      ;;
  esac
done

# `read` leaves what it got in `path` when the input ends without a NUL, and empties it at a clean end.
if [ -n "$path" ] || [ "$seen" = false ]; then
  echo false
else
  echo true
fi
