#!/usr/bin/env bash
#
# OpenWA restore.
#
# Restores the SQLite auth/audit database (when present in the archive), a SQLite data store, engine
# authentication, local media, installed plugins, and bootstrap configuration from an archive produced
# by scripts/backup.sh. PostgreSQL dumps are staged for the explicit psql import printed at the end.
#
# Usage:
#   ./scripts/restore.sh <backup-archive.tar.gz> [--strict] [--force]
# Options:
#   --strict          refuse to restore an archive whose CONSISTENCY-WARNING marker reports
#                     plain-copied (possibly torn) database snapshots; without it the restore
#                     continues after a loud warning. An ENGINE-STATE-NOTE (engine auth state that
#                     may have been copied while the app ran) is printed either way and never refused.
#   --force           overwrite databases that already hold a working install's data; without it
#                     the restore refuses to touch a live target before changing anything
# Environment:
#   MAIN_DATABASE_NAME  restore target for the auth/audit DB (default: <data dir>/main.sqlite)
#   DATABASE_NAME       restore target for the SQLite data store (default: <data dir>/openwa.sqlite)
#                       Both resolve EXACTLY like the app: the environment first (a value of only
#                       blanks counts as unset), then ./.env, then .env.generated (the archive's copy
#                       when it carries one, else the data dir's), otherwise the app's ./data default
#                       (see lib-env.sh).
#   DATABASE_TYPE     resolved the same way, and read only for an archive that holds the SQLite data store:
#                     with postgres, where DATABASE_NAME names a database, the restore stops before it
#                     writes anything
#   OPENWA_DATA_DIR   the app's ./data directory to restore into, such as a volume's mountpoint on
#                     the host (default: ./data); the ./data defaults, and a ./data/... path read
#                     from ./.env or .env.generated, are taken under it
#   SESSION_DATA_PATH, BAILEYS_AUTH_DIR, STORAGE_LOCAL_PATH, PLUGINS_DIR
#                     override the corresponding state directories
#   PLUGIN_STATE_DIR  root whose plugins/ holds the plugin registry and ctx.storage (default: the
#                     data dir)
#   BOOTSTRAP_KEY_FILE  where the plaintext admin key goes (default: <data dir>/.api-key)
#                     These paths resolve through the same layers as the databases. One that
#                     comes from the archive's .env.generated has to stay in the data dir, unless it
#                     is the default: the restore stops at one that leads elsewhere, naming the key,
#                     before it copies anything. Set the key in the environment or ./.env to restore
#                     outside the data dir.
#   OPENWA_RESTORE_SNAPSHOT_DIR
#                     where the safety snapshots go (default: next to the data dir, and next to
#                     each target outside it); needed when a parent is read-only, as in the
#                     shipped container
#
# Stop the OpenWA app before restoring. A snapshot of the current data dir, and of every target
# outside it, is taken before anything is written so a bad restore can be undone.
#
set -euo pipefail
# Restored databases, credentials, and snapshots must not inherit a permissive operator umask.
umask 077

STRICT=0
FORCE=0
ARCHIVE=""
for arg in "$@"; do
  case "$arg" in
    --strict)
      STRICT=1
      ;;
    --force)
      FORCE=1
      ;;
    -h | --help)
      echo "Usage: $0 <backup-archive.tar.gz> [--strict] [--force]"
      exit 0
      ;;
    -*)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 <backup-archive.tar.gz> [--strict] [--force]" >&2
      exit 1
      ;;
    *)
      if [ -n "$ARCHIVE" ]; then
        echo "Unexpected extra argument: $arg" >&2
        echo "Usage: $0 <backup-archive.tar.gz> [--strict] [--force]" >&2
        exit 1
      fi
      ARCHIVE="$arg"
      ;;
  esac
done

DATA_DIR="${OPENWA_DATA_DIR:-./data}"
# shellcheck source=scripts/lib-env.sh
. "$(dirname "$0")/lib-env.sh"
RESTORE_TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
RESOLVED_CWD="$(pwd -P)"

# Resolve a path the way the kernel does: left to right, following every symlink and applying each '..' to
# the physical directory reached so far. Folding '..' lexically first would read <link to />/.. as the link's
# parent directory when the kernel resolves it to /, and a guard on that value would pass what it must refuse.
# Each step is the kernel's own realpath (fs.realpathSync.native). The JavaScript one folds a '..' inside a
# link's target lexically, so a link to <link to />/.. would read as the directory holding it, and it keeps
# the case and Unicode form as typed on a filesystem that ignores both. The part past the first component
# that does not exist cannot hold a link, so '..' there is plain text. This matters for destructive targets
# such as /mount-link/sessions: path.resolve alone would not reveal that mount-link points at the
# workspace, home directory, or another broad protected target.
resolve_path() {
  node -e '
    const fs = require("fs");
    const path = require("path");
    const raw = process.argv[1];
    const absolute = raw.startsWith("/") ? raw : process.cwd() + "/" + raw;
    let physical = "/";
    const missing = [];
    for (const segment of absolute.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (missing.length > 0) {
        if (segment === "..") missing.pop();
        else missing.push(segment);
      } else if (segment === "..") {
        physical = path.dirname(physical);
      } else {
        const next = path.join(physical, segment);
        if (fs.existsSync(next)) physical = fs.realpathSync.native(next);
        else missing.push(segment);
      }
    }
    console.log(path.join(physical, ...missing));
  ' "$1"
}

RESOLVED_DATA_DIR="$(resolve_path "$DATA_DIR")"
RESOLVED_USER_HOME="$(resolve_path "${HOME:-/nonexistent-openwa-home}")"

log() { echo "[restore] $*"; }

case "$DATA_DIR" in
  '' | / | . | ./ | .. | ../)
    log "ERROR: refusing unsafe OPENWA_DATA_DIR target: ${DATA_DIR:-<empty>}"
    exit 1
    ;;
esac
# The trailing / comes off the prefix wherever a resolved directory is matched as one: the root resolves to
# "/", "$dir"/* is then //*, which no path matches, and every spelling of / that the list above misses
# (//, /., /./, /.. or a link to /) would be taken for a directory the workspace is not under. Trimmed, the
# pattern is /*, so the root is refused here as a parent of the workspace. The / is kept inside the quotes:
# bash 5 does not match "${dir%/}"/* against anything when the trim leaves nothing, and bash 3 does.
case "$RESOLVED_CWD/" in
  "${RESOLVED_DATA_DIR%/}/"*)
    log "ERROR: OPENWA_DATA_DIR must not be the workspace or one of its parent directories: $DATA_DIR"
    exit 1
    ;;
esac
# The root directory under a name no path comparison recognises is refused by identity: a bind mount of /, or
# a link whose name is not valid UTF-8, which node reads back with replacement characters so that the
# resolution above misses it. test -ef compares device and inode, as the kernel does.
if [ "$DATA_DIR" -ef / ]; then
  log "ERROR: refusing unsafe OPENWA_DATA_DIR target: $DATA_DIR"
  exit 1
fi
# The home directory, or a parent of it, holds every other home under it as the workspace's parent holds the
# workspace, so the data dir is refused when it is either.
case "$RESOLVED_USER_HOME/" in
  "${RESOLVED_DATA_DIR%/}/"*)
    log "ERROR: OPENWA_DATA_DIR must not be the user home directory or one of its parent directories: $DATA_DIR"
    exit 1
    ;;
esac

# refuse_unwritable <path> <label>: stop in the snapshot phase, before the first database is replaced.
refuse_unwritable() {
  log "ERROR: cannot write the $2 target: $1"
  log "       nothing has been restored yet; fix its permissions or point the setting at a writable path, then re-run"
  exit 1
}

# refuse_root_target <path> <label>: a database or key file that resolves to / (//, /., a link to /) is
# snapshotted with cp -pRH, which copies the whole filesystem into a directory inside it, and a root user can
# write there. Checked first in the snapshot phase, ahead of the writability test a non-root user stops at.
refuse_root_target() {
  if [ "$(resolve_path "$1")" = / ] || [ "$1" -ef / ]; then
    log "ERROR: refusing to replace broad $2 target: $1"
    exit 1
  fi
}

# refuse_directory_target <path> <label>: a database or key file is a file. Given a directory (the workspace's
# parent, say, from a typo in a path) the restore copied it whole into the safety snapshot, wrote the file
# inside it, and then took the search bit off it with the chmod 0600 that follows a database or key file.
refuse_directory_target() {
  if [ -d "$1" ]; then
    log "ERROR: refusing to replace $2 target that is a directory: $1"
    exit 1
  fi
}

# refuse_dangling_symlink <path> <label>: a broken symlink in a target path does not resolve
# through realpath, so replacing it by path would silently destroy the symlink and write a plain
# file or directory in its place (or fail mid-apply on a dangling ancestor). Refuse before
# snapshotting or writing anything so the operator can create or mount the target or remove the
# broken link explicitly.
refuse_dangling_symlink() {
  local p="$1" parent
  while [ "$p" != / ] && [ "${p%/}" != "$p" ]; do
    p="${p%/}"
  done
  while [ ! -e "$p" ]; do
    if [ -L "$p" ]; then
      log "ERROR: refusing to replace $2 target through a dangling symlink: $1 ($p)"
      log "       nothing has been restored yet; create or mount the symlink target or remove the broken symlink, then re-run"
      exit 1
    fi
    parent="$(dirname "$p")"
    [ "$parent" != "$p" ] || break
    p="$parent"
  done
}

replace_tree() {
  source_dir="$1"
  target_dir="$2"
  label="$3"
  case "$target_dir" in
    '' | / | . | ./ | .. | ../)
      log "ERROR: refusing to replace unsafe $label target: ${target_dir:-<empty>}"
      exit 1
      ;;
  esac
  resolved_target="$(resolve_path "$target_dir")"
  if [ "$resolved_target" = "/" ] || [ "$target_dir" -ef / ] || [ "$resolved_target" = "$RESOLVED_CWD" ] || [ "$resolved_target" = "$RESOLVED_DATA_DIR" ] || [ "$resolved_target" = "$RESOLVED_USER_HOME" ]; then
    log "ERROR: refusing to replace broad $label target: $target_dir"
    exit 1
  fi
  case "$RESOLVED_CWD/" in
    "${resolved_target%/}/"*)
      log "ERROR: refusing to replace $label target that contains the workspace: $target_dir"
      exit 1
      ;;
  esac
  case "$RESOLVED_DATA_DIR/" in
    "${resolved_target%/}/"*)
      log "ERROR: refusing to replace $label target that contains the data directory: $target_dir"
      exit 1
      ;;
  esac
  case "$RESOLVED_USER_HOME/" in
    "${resolved_target%/}/"*)
      log "ERROR: refusing to replace $label target that contains the user home directory: $target_dir"
      exit 1
      ;;
  esac
  if [ "$PHASE" = check ]; then
    refuse_dangling_symlink "$target_dir" "$label"
    # An existing directory is emptied before it is refilled, which needs every directory in it.
    openwa_writable "$target_dir" || refuse_unwritable "$target_dir" "$label"
    if [ -d "$target_dir" ]; then
      blocked="$(find "$target_dir/" -type d \
        -exec sh -c 'for d do [ -w "$d" ] || { echo "$d"; exit 1; }; done' sh {} + 2>/dev/null)" || true
      [ -z "$blocked" ] || refuse_unwritable "${blocked%%$'\n'*}" "$label"
    fi
    return
  fi
  if [ "$PHASE" = snapshot ]; then
    snapshot_external "$target_dir"
    return
  fi
  log "Restoring $label"
  if [ -d "$target_dir" ]; then
    # Empty the directory and refill it rather than remove it: it may be a mount point (a volume under
    # the container's read-only root), which can be neither removed nor re-created. A symlink to a
    # directory is refilled through the link, so an operator's layout on another disk survives. The
    # trailing slash makes find descend into the link's target instead of stopping at the link.
    find "$target_dir/" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
    cp -pR "$source_dir/." "$target_dir/"
  else
    rm -rf -- "$target_dir"
    mkdir -p "$(dirname "$target_dir")"
    cp -pR "$source_dir" "$target_dir"
  fi
}

# The data-dir safety snapshot below cannot cover a target that lives OUTSIDE it (a custom
# MAIN_DATABASE_NAME / DATABASE_NAME, SESSION_DATA_PATH, BAILEYS_AUTH_DIR, STORAGE_LOCAL_PATH,
# PLUGINS_DIR or BOOTSTRAP_KEY_FILE). Preserve such a target separately, so a restore pointed at the
# wrong archive remains recoverable. OPENWA_RESTORE_SNAPSHOT_DIR takes these snapshots too when it is
# set: a target on its own mount under a read-only root has no writable place next to it.
snapshot_external() {
  target="$1"
  external_snapshot=""
  case "$(resolve_path "$target")" in
    "${RESOLVED_DATA_DIR%/}/"*) return 0 ;;
  esac
  [ -e "$target" ] || return 0
  snapshot_dir="${OPENWA_RESTORE_SNAPSHOT_DIR:-$(dirname "$target")}"
  external_snapshot="${snapshot_dir%/}/$(basename "$target").pre-restore-$RESTORE_TIMESTAMP"
  # Targets from different parents can share a name in one snapshot dir (a PLUGINS_DIR and a
  # PLUGIN_STATE_DIR both end in plugins); never copy one into the other's snapshot.
  n=1
  while [ -e "$external_snapshot" ] || [ -L "$external_snapshot" ]; do
    n=$((n + 1))
    external_snapshot="${snapshot_dir%/}/$(basename "$target").pre-restore-$RESTORE_TIMESTAMP-$n"
  done
  log "Snapshotting current $target -> $external_snapshot"
  mkdir -p "$snapshot_dir"
  # -H for a symlinked target, copying its referent rather than leaving a dangling link copy.
  cp -pRH "$target" "$external_snapshot"
  EXTERNAL_SNAPSHOTS+=("$external_snapshot")
}

# restore_db <staged file> <target> <label>
# SQLite keeps un-checkpointed transactions in <db>-wal (and a crashed transaction in <db>-journal),
# named after the symlink-resolved file, and replays them over whatever main file it finds next to
# them. Those sidecars belong to the database being replaced: they go into its snapshot and are
# removed before the copy, or the restored file reads back the old install's rows.
restore_db() {
  resolved_db="$(resolve_path "$2")"
  target_db="$2"
  if [ -L "$2" ]; then
    target_db="$resolved_db"
  fi
  if [ "$PHASE" = check ]; then
    refuse_root_target "$2" "$3"
    refuse_directory_target "$2" "$3"
    refuse_dangling_symlink "$2" "$3"
    openwa_writable "$2" || refuse_unwritable "$2" "$3"
    openwa_writable "$(dirname "$target_db")" || refuse_unwritable "$(dirname "$target_db")" "$3"
    for db in "$2" "$resolved_db"; do
      for sfx in -wal -shm -journal; do
        if [ -e "$db$sfx" ] && [ ! -w "$(dirname "$db")" ]; then
          refuse_unwritable "$(dirname "$db")" "$3"
        fi
      done
    done
    return
  fi
  if [ "$PHASE" = snapshot ]; then
    snapshot_external "$2"
    # Empty when the target lives in the data dir, whose own snapshot already holds the sidecars.
    if [ -n "$external_snapshot" ]; then
      for sfx in -wal -shm -journal; do
        for db in "$2" "$resolved_db"; do
          if [ -f "$db$sfx" ]; then
            cp -p "$db$sfx" "$external_snapshot$sfx"
          fi
        done
      done
    fi
    return
  fi
  if [ -L "$2" ] && [ ! -e "$2" ]; then
    log "ERROR: refusing to write through dangling symlink: $2" >&2
    return 1
  fi
  log "Restoring $3 -> $2"
  mkdir -p "$(dirname "$target_db")"
  local tmp_db="$target_db.restore-tmp.$$"
  register_tmp_file "$tmp_db"
  rm -f -- "$tmp_db"
  if ! (
    umask 077
    : >"$tmp_db"
  ); then
    rm -f -- "$tmp_db"
    clear_tmp_file "$tmp_db"
    return 1
  fi
  if ! cp "$1" "$tmp_db"; then
    rm -f -- "$tmp_db"
    clear_tmp_file "$tmp_db"
    return 1
  fi
  # Owner-only, matching what the app re-tightens on every boot (sqlite-file-permissions.ts);
  # cp preserves the staged mode, and a foreign-umask extraction may leave it broader.
  chmod 0600 "$tmp_db" 2>/dev/null || true
  rm -f -- "$2-wal" "$2-shm" "$2-journal" "$resolved_db-wal" "$resolved_db-shm" "$resolved_db-journal"
  if ! mv -f -- "$tmp_db" "$target_db"; then
    rm -f -- "$tmp_db"
    clear_tmp_file "$tmp_db"
    return 1
  fi
  clear_tmp_file "$tmp_db"
}

# A restore target that already holds a working install's tables is LIVE: overwriting it destroys
# real data, and the pre-restore snapshot is a convenience, not a recovery guarantee. Probe with
# the same sqlite3 CLI backup.sh snapshots with, opened read-only so the guard itself cannot touch
# the target it is guarding; a missing file — or one with no tables yet, as a
# fresh install leaves behind — is safe to restore over. Without the CLI there is no way to prove
# the file empty, so any non-empty target counts as live rather than guessed safe.
# sqlite3 applies the operator's rc file even to a one-shot query, and .headers on or another output
# mode turns the count into text, so the probe loads no rc file. Anything but a bare count still
# means the probe did not answer, which counts as live like a probe that failed outright.
db_appears_live() {
  target="$1"
  [ -f "$target" ] || return 1
  if command -v sqlite3 >/dev/null 2>&1; then
    tables="$(sqlite3 -batch -noheader -list -init /dev/null -readonly "$target" \
      "SELECT count(*) FROM sqlite_master;" 2>/dev/null)" || return 0
    case "$tables" in
      '' | *[!0-9]*)
        return 0
        ;;
    esac
    [ "$tables" -gt 0 ]
  else
    [ -s "$target" ]
  fi
}

if [ -z "$ARCHIVE" ] || [ ! -f "$ARCHIVE" ]; then
  echo "Usage: $0 <backup-archive.tar.gz> [--strict] [--force]" >&2
  exit 1
fi

ACTIVE_TMP_FILES=()
register_tmp_file() {
  ACTIVE_TMP_FILES+=("$1")
}
clear_tmp_file() {
  local target="$1" f
  local -a kept=()
  if [ "${#ACTIVE_TMP_FILES[@]}" -gt 0 ]; then
    for f in "${ACTIVE_TMP_FILES[@]}"; do
      if [ "$f" != "$target" ]; then
        kept+=("$f")
      fi
    done
  fi
  if [ "${#kept[@]}" -gt 0 ]; then
    ACTIVE_TMP_FILES=("${kept[@]}")
  else
    ACTIVE_TMP_FILES=()
  fi
}
cleanup_on_exit() {
  if [ "${#ACTIVE_TMP_FILES[@]}" -gt 0 ]; then
    rm -f -- "${ACTIVE_TMP_FILES[@]}"
  fi
  if [ -n "${STAGE:-}" ]; then
    rm -rf -- "$STAGE"
  fi
}

# Stage outside /tmp when TMPDIR is unset so large restores do not fill a small tmpfs or emptyDir
# (mirrors backup.sh). Never stage inside / or OPENWA_DATA_DIR (otherwise cp -pRH "$DATA_DIR" "$SAFETY"
# would copy unpacked secrets permanently into the safety snapshot, or replace_tree would delete STAGE
# mid-apply). Prefer OPENWA_RESTORE_SNAPSHOT_DIR (or its nearest existing writable ancestor if it does
# not exist yet), then the archive's directory if writable and safe, falling back to /tmp otherwise.
stage_root_safe() {
  local cand="$1" resolved
  [ -n "$cand" ] || return 1
  if [ "$cand" -ef / ]; then return 1; fi
  resolved="$(resolve_path "$cand")"
  if [ "$resolved" = / ]; then return 1; fi
  case "$resolved" in
    "$RESOLVED_DATA_DIR" | "${RESOLVED_DATA_DIR%/}/"*) return 1 ;;
  esac
  return 0
}
normalize_stage_root() {
  local p="$1"
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do
    p="${p%/}"
  done
  case "$p" in
    -*) p="./$p" ;;
  esac
  printf '%s' "$p"
}
RESTORE_STAGE_ROOT=""
if [ -n "${TMPDIR:-}" ]; then
  RESOLVED_TMPDIR="$(resolve_path "$TMPDIR")"
  if [ "$RESOLVED_TMPDIR" = / ] || [ "$TMPDIR" -ef / ]; then
    log "ERROR: refusing unsafe TMPDIR target: $TMPDIR"
    exit 1
  fi
  case "$RESOLVED_TMPDIR" in
    "$RESOLVED_DATA_DIR" | "${RESOLVED_DATA_DIR%/}/"*)
      log "ERROR: restore staging directory must not equal or lie inside OPENWA_DATA_DIR: $TMPDIR (set TMPDIR outside OPENWA_DATA_DIR)"
      exit 1
      ;;
  esac
  RESTORE_STAGE_ROOT="$TMPDIR"
elif [ -n "${OPENWA_RESTORE_SNAPSHOT_DIR:-}" ] && stage_root_safe "$OPENWA_RESTORE_SNAPSHOT_DIR"; then
  if [ -d "$OPENWA_RESTORE_SNAPSHOT_DIR" ] && [ -w "$OPENWA_RESTORE_SNAPSHOT_DIR" ]; then
    RESTORE_STAGE_ROOT="$OPENWA_RESTORE_SNAPSHOT_DIR"
  elif openwa_writable "$OPENWA_RESTORE_SNAPSHOT_DIR"; then
    ancestor="$OPENWA_RESTORE_SNAPSHOT_DIR"
    while [ ! -e "$ancestor" ] && [ "$ancestor" != "/" ]; do
      ancestor="$(dirname "$ancestor")"
    done
    if [ -d "$ancestor" ] && [ -w "$ancestor" ] && stage_root_safe "$ancestor"; then
      RESTORE_STAGE_ROOT="$ancestor"
    fi
  fi
fi
if [ -z "$RESTORE_STAGE_ROOT" ]; then
  ARCHIVE_DIR="$(dirname "$ARCHIVE")"
  if [ -d "$ARCHIVE_DIR" ] && [ -w "$ARCHIVE_DIR" ] && stage_root_safe "$ARCHIVE_DIR"; then
    RESTORE_STAGE_ROOT="$ARCHIVE_DIR"
  else
    RESTORE_STAGE_ROOT="/tmp"
  fi
fi
RESTORE_STAGE_ROOT="$(normalize_stage_root "$RESTORE_STAGE_ROOT")"
if [ -z "${TMPDIR:-}" ] && [ "$RESTORE_STAGE_ROOT" != /tmp ] && ! openwa_holds_links "$RESTORE_STAGE_ROOT"; then
  log "WARN: staging in /tmp because $RESTORE_STAGE_ROOT cannot hold symbolic links; set TMPDIR to stage elsewhere"
  RESTORE_STAGE_ROOT=/tmp
fi
STAGE="$(mktemp -d "${RESTORE_STAGE_ROOT%/}/openwa-restore-stage.XXXXXX")"
trap 'cleanup_on_exit' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

log "Extracting $ARCHIVE"
# Refuse archive path names that could escape STAGE. This restore command accepts archives produced by
# backup.sh and installs their keys, plugins and configuration as they are; it is not a general
# untrusted-tar verifier. Where it writes does not rest on the archive, though: a member name that could
# escape STAGE is refused here, and a path from its .env.generated that leads out of the data dir below.
while IFS= read -r entry; do
  case "$entry" in
    .. | /* | ../* | */../* | */..)
      log "ERROR: unsafe path in backup archive: $entry"
      exit 1
      ;;
  esac
done < <(tar -tzf "$ARCHIVE")
tar -xzf "$ARCHIVE" -C "$STAGE"

# backup.sh names the schema of a dump that holds one PostgreSQL schema only (POSTGRES_SCHEMA other than
# public) in database.schema, and that dump loads differently: into the database the app uses, never in
# place of it. An archive without the file holds the whole database and restores as it always has. The
# name goes into the printed SQL, so one the app would refuse stops the restore before anything is written.
PG_DUMP_SCHEMA=""
if [ -f "$STAGE/database.sql" ] && [ -f "$STAGE/database.schema" ]; then
  PG_DUMP_SCHEMA="$(tr -d '\r\n' <"$STAGE/database.schema")"
  if ! openwa_pg_schema_valid "$PG_DUMP_SCHEMA"; then
    log "ERROR: the archive's database.schema does not name a PostgreSQL schema the app accepts: $PG_DUMP_SCHEMA"
    exit 1
  fi
fi

# pg_dump from 13.22, 14.19, 15.14, 16.10 and 17.6 on (the image ships 17) opens a plain dump with \restrict, a psql
# meta-command no older psql knows, and no 12: such a psql stops there with "invalid command \restrict" and loads
# nothing. The printed load runs the psql on PATH, so one that cannot read this dump stops the restore before
# anything is written. Only the psql on PATH is checked, read without the load's arguments (Debian's
# pg_wrapper may pick another client by them); with none, the printed text names the versions. The runbook's
# load into the built-in openwa-postgres container runs that container's psql, not this one, so the refusal
# also names the way that load needs: this restore run in the image, whose psql reads the dump.
psql_reads_restrict() {
  local re='\) ([0-9]+)\.?([0-9]*)'
  [[ $1 =~ $re ]] || return 1
  local major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]:-0}"
  case "$major" in
    13) [ "$minor" -ge 22 ] ;;
    14) [ "$minor" -ge 19 ] ;;
    15) [ "$minor" -ge 14 ] ;;
    16) [ "$minor" -ge 10 ] ;;
    17) [ "$minor" -ge 6 ] ;;
    *) [ "$major" -ge 18 ] ;;
  esac
}
PSQL_RESTRICT=""
if [ -f "$STAGE/database.sql" ] && grep -q '^\\restrict ' "$STAGE/database.sql"; then
  PSQL_RESTRICT="psql 13.22, 14.19, 15.14, 16.10, 17.6 or newer (no 12)"
  if command -v psql >/dev/null 2>&1; then
    PSQL_VERSION="$(psql --version 2>&1 || true)"
    if ! psql_reads_restrict "$PSQL_VERSION"; then
      log "ERROR: the archive's PostgreSQL dump opens with \\restrict, which this psql cannot read: $PSQL_VERSION"
      log "       the load needs $PSQL_RESTRICT; nothing has been restored yet. Install a newer"
      log "       PostgreSQL client or put one first on PATH (the image ships 17), then re-run"
      log "       The runbook's load into the built-in openwa-postgres container runs that container's psql,"
      log "       not this one: for it, run this restore in the image instead, whose psql reads the dump, as"
      log "       docs/11-operational-runbooks.md (Restore from Backup) shows for the openwa-data volume"
      exit 1
    fi
  fi
fi

# Targets resolve exactly like the app: an explicit environment value, then ./.env, then the
# dashboard's .env.generated, else the app's ./data defaults under OPENWA_DATA_DIR. They may
# legitimately live outside it, where the environment or ./.env says so (see archive_target). The
# archive's .env.generated replaces the target's further down, so when it carries one, that copy is
# the third layer: the restored app reads its paths, and state placed where the replaced file
# pointed would never be opened. Resolved before anything is validated or written.
if [ -f "$STAGE/.env.generated" ]; then
  OPENWA_GENERATED_ENV="$STAGE/.env.generated"
  log "Paths not set in the environment or ./.env come from the archive's .env.generated."
fi
if [ -f "$STAGE/main.sqlite" ]; then
  MAIN_DATABASE_TYPE="$(openwa_resolve MAIN_DATABASE_TYPE sqlite)"
  if [ "$MAIN_DATABASE_TYPE" = postgres ]; then
    log "ERROR: the archive holds a SQLite auth/audit database (main.sqlite), but MAIN_DATABASE_TYPE is postgres, so the app would not read it"
    log "       nothing has been restored yet; switch MAIN_DATABASE_TYPE back to sqlite first if you intend to restore main.sqlite"
    exit 1
  fi
  MAIN_DB="$(openwa_resolve MAIN_DATABASE_NAME "${DATA_DIR%/}/main.sqlite" path)"
fi
# DATABASE_TYPE and DATABASE_NAME matter only to an archive carrying the SQLite data store; a PostgreSQL dump is
# loaded by hand, so a line for either the scripts cannot parse does not stop that restore. Under PostgreSQL
# DATABASE_NAME names a database, so a SQLite data store has no target: it is refused before it is written to a file
# named after that database. DATABASE_TYPE is a top-level assignment, so a line the scripts cannot parse stops the run.
if [ -f "$STAGE/openwa.sqlite" ]; then
  DATABASE_TYPE="$(openwa_resolve DATABASE_TYPE sqlite)"
  if [ "$DATABASE_TYPE" = postgres ]; then
    log "ERROR: the archive holds a SQLite data store (openwa.sqlite), but DATABASE_TYPE is postgres, so the app would not read it"
    log "       nothing has been restored yet; to move a SQLite install to PostgreSQL, restore this archive into a SQLite"
    log "       install, then export-data, switch and import-data as docs/14-migration-guide.md (14.3) shows; to run on"
    log "       SQLite again, change DATABASE_TYPE and DATABASE_NAME first where they are set (the environment outranks"
    log "       ./.env, which outranks the dashboard's .env.generated), then re-run"
    exit 1
  fi
  DATA_DB="$(openwa_resolve DATABASE_NAME "${DATA_DIR%/}/openwa.sqlite" path)"
fi
SESSIONS_DIR="$(openwa_resolve SESSION_DATA_PATH "$DATA_DIR/sessions" path)"
BAILEYS_DIR="$(openwa_resolve BAILEYS_AUTH_DIR "$DATA_DIR/baileys" path)"
MEDIA_DIR="$(openwa_media_dir)"
# Installed plugin code. The app defaults this to <dataDir>/plugins — the same tree as the
# registry and each plugin's ctx.storage below — so an unset PLUGINS_DIR must resolve there
# too, or the archive silently omits the plugin packages.
PLUGIN_PACKAGES_DIR="$(openwa_resolve PLUGINS_DIR "$DATA_DIR/plugins" path)"
# Plugin registry + every plugin's persisted ctx.storage. The app puts them at <dataDir>/plugins,
# where dataDir is PLUGIN_STATE_DIR when that is set and ./data otherwise, so the knob has to be
# resolved here exactly like PLUGINS_DIR above. Hardcoding $DATA_DIR/plugins meant an operator who
# moved plugin state got an archive with neither the registry nor any plugin's storage in it, and
# a restore that put nothing back. Resolved under its own name because the knob names the ROOT,
# not the plugins directory inside it. That directory is not named PLUGIN_STATE_DIR: a variable of the
# key's name keeps the export of a key in the environment (compose forwards one, blank), and from_archive
# reads the environment by key name.
PLUGIN_STATE_ROOT="$(openwa_resolve PLUGIN_STATE_DIR "$DATA_DIR" path)"
PLUGIN_STATE_TARGET="$PLUGIN_STATE_ROOT/plugins"
# The app reads the plaintext admin key from BOOTSTRAP_KEY_FILE when that is set.
ADMIN_KEY_FILE="$(openwa_resolve BOOTSTRAP_KEY_FILE "$DATA_DIR/.api-key" path)"
# What a stopped app kept to retry, or to hand to plugins, against the data store it ran on: replayed into a restored
# one, it would send stale changes, events and deletions. A restore that replaces the SQLite data store or stages a
# PostgreSQL dump moves it aside.
RECOVERY_JOURNAL=""
if [ -f "$STAGE/openwa.sqlite" ] || [ -f "$STAGE/database.sql" ]; then
  RECOVERY_JOURNAL="$(openwa_resolve RECOVERY_JOURNAL_PATH "${DATA_DIR%/}/recovery-journal.jsonl" path)"
fi

# backup.sh archives state directories by content. An archive from before it followed symlinks
# carries a link instead, which on this host may point at the very directory the restore empties
# before refilling it from that link. Refuse it before any existing state is touched.
for member in sessions baileys media plugin-packages plugin-state; do
  if [ -L "$STAGE/$member" ]; then
    log "ERROR: archive member $member/ is a symlink, not a directory: the backup holds no data for it"
    log "       re-take the backup with this version of backup.sh, or extract the archive and restore by hand"
    exit 1
  fi
done

# The environment and ./.env are the operator's own; the archive's .env.generated is not, yet the paths it names
# are where the restore empties directories and writes files. Such a path has to lie inside the data dir as the
# kernel resolves it, unless it is where the app goes without it (a default, which the operator's own links may
# lead elsewhere). Inside the data dir, two ways out remain closed: a link that does not resolve, which a copy
# follows wherever it points, and a target inside or around a directory refilled from the archive, whose links
# are in place before the other target is written. Setting the key in the environment or ./.env lifts this.
from_archive() {
  [ "$OPENWA_GENERATED_ENV" = "$STAGE/.env.generated" ] && [ -z "$(openwa_env "$1")" ] &&
    ! openwa_env_file_value ./.env "$1" >/dev/null 2>&1 &&
    openwa_env_file_value "$OPENWA_GENERATED_ENV" "$1" >/dev/null 2>&1
}

refuse_archive_path() {
  log "ERROR: $1 from the archive's .env.generated $3: $2"
  log "       nothing has been restored yet; to restore there, set $1 in the environment or ./.env and re-run"
  exit 1
}

TARGET_KEYS=()
TARGET_PATHS=()
TARGET_KINDS=()
TARGET_CHOSEN=()
# archive_target <key> <path> <file|dir> <default>...: note a target the restore replaces, refusing it when the
# archive's .env.generated chose it and it leads out of the data dir.
archive_target() {
  local key="$1" path="$2" kind="$3" resolved chosen=0 p parent
  shift 3
  resolved="$(resolve_path "$path")"
  if from_archive "$key"; then
    chosen=1
    for p in "$@"; do
      [ "$resolved" != "$(resolve_path "$p")" ] || chosen=0
    done
  fi
  if [ "$chosen" -eq 1 ]; then
    case "$resolved" in
      "${RESOLVED_DATA_DIR%/}/"?*) ;;
      *) refuse_archive_path "$key" "$path" "is not inside the data directory" ;;
    esac
    p="$path"
    while [ "$p" != / ] && [ "${p%/}" != "$p" ]; do
      p="${p%/}"
    done
    while [ ! -e "$p" ]; do
      [ ! -L "$p" ] || refuse_archive_path "$key" "$path" "goes through a link that does not resolve ($p)"
      parent="$(dirname "$p")"
      [ "$parent" != "$p" ] || break
      p="$parent"
    done
  fi
  TARGET_KEYS+=("$key")
  TARGET_PATHS+=("$resolved")
  TARGET_KINDS+=("$kind")
  TARGET_CHOSEN+=("$chosen")
}
if [ -f "$STAGE/main.sqlite" ]; then
  archive_target MAIN_DATABASE_NAME "$MAIN_DB" file "${DATA_DIR%/}/main.sqlite"
fi
if [ -f "$STAGE/openwa.sqlite" ]; then
  archive_target DATABASE_NAME "$DATA_DB" file "${DATA_DIR%/}/openwa.sqlite"
fi
if [ -d "$STAGE/sessions" ]; then
  archive_target SESSION_DATA_PATH "$SESSIONS_DIR" dir "$DATA_DIR/sessions"
fi
if [ -d "$STAGE/baileys" ]; then
  archive_target BAILEYS_AUTH_DIR "$BAILEYS_DIR" dir "$DATA_DIR/baileys"
fi
# A leftover ./uploads stays where the app itself keeps media (openwa_media_dir), so it counts as a default.
if [ -d "$STAGE/media" ]; then
  archive_target STORAGE_LOCAL_PATH "$MEDIA_DIR" dir "$DATA_DIR/media" ./uploads
fi
if [ -d "$STAGE/plugin-packages" ]; then
  archive_target PLUGINS_DIR "$PLUGIN_PACKAGES_DIR" dir "$DATA_DIR/plugins"
fi
if [ -d "$STAGE/plugin-state" ]; then
  archive_target PLUGIN_STATE_DIR "$PLUGIN_STATE_TARGET" dir "$DATA_DIR/plugins"
fi
if [ -f "$STAGE/.api-key" ]; then
  archive_target BOOTSTRAP_KEY_FILE "$ADMIN_KEY_FILE" file "$DATA_DIR/.api-key"
fi
if [ -n "$RECOVERY_JOURNAL" ]; then
  archive_target RECOVERY_JOURNAL_PATH "$RECOVERY_JOURNAL" file "${DATA_DIR%/}/recovery-journal.jsonl"
fi
# Written into the data dir after the trees, at fixed names, so no key moves them. A refilled tree can still
# stand on one of them, and a copy onto a directory goes into it, through any link the archive put there.
for fixed in .env.generated database.sql; do
  if [ -f "$STAGE/$fixed" ]; then
    TARGET_KEYS+=("$fixed")
    TARGET_PATHS+=("$(resolve_path "$DATA_DIR/$fixed")")
    TARGET_KINDS+=(file)
    TARGET_CHOSEN+=(0)
  fi
done
i=0
while [ "$i" -lt "${#TARGET_KEYS[@]}" ]; do
  j=0
  while [ "$j" -lt "${#TARGET_KEYS[@]}" ]; do
    if [ "${TARGET_KINDS[j]}" = dir ] && [ "${TARGET_CHOSEN[i]}${TARGET_CHOSEN[j]}" != 00 ]; then
      where=""
      case "${TARGET_PATHS[i]}" in
        "${TARGET_PATHS[j]%/}/"?*) where=inside ;;
        "${TARGET_PATHS[j]}") [ "${TARGET_KINDS[i]}" != file ] || where=on ;;
      esac
      if [ -n "$where" ]; then
        key="${TARGET_KEYS[i]}"
        [ "${TARGET_CHOSEN[i]}" -eq 1 ] || key="${TARGET_KEYS[j]}"
        refuse_archive_path "$key" "${TARGET_PATHS[i]}" \
          "puts the ${TARGET_KEYS[i]} target $where the ${TARGET_KEYS[j]} directory, which is refilled from the archive"
      fi
    fi
    j=$((j + 1))
  done
  i=$((i + 1))
done

# Fail fast BEFORE copying if OPENWA_RESTORE_SNAPSHOT_DIR resolves to / or equal to / inside
# OPENWA_DATA_DIR. Target-directory containment is checked right after PHASE=check validates
# every target path (so unsafe broad targets such as / are reported as unsafe targets first).
if [ -n "${OPENWA_RESTORE_SNAPSHOT_DIR:-}" ]; then
  RESOLVED_SNAPSHOT_DIR="$(resolve_path "$OPENWA_RESTORE_SNAPSHOT_DIR")"
  if [ "$RESOLVED_SNAPSHOT_DIR" = / ] || [ "$OPENWA_RESTORE_SNAPSHOT_DIR" -ef / ]; then
    log "ERROR: refusing unsafe OPENWA_RESTORE_SNAPSHOT_DIR target: $OPENWA_RESTORE_SNAPSHOT_DIR"
    exit 1
  fi
  case "$RESOLVED_SNAPSHOT_DIR" in
    "$RESOLVED_DATA_DIR" | "${RESOLVED_DATA_DIR%/}/"*)
      log "ERROR: OPENWA_RESTORE_SNAPSHOT_DIR must not equal or lie inside OPENWA_DATA_DIR: $OPENWA_RESTORE_SNAPSHOT_DIR"
      exit 1
      ;;
  esac
fi

# Ensure STAGE itself never lies inside OPENWA_DATA_DIR (external directory targets are checked
# right after PHASE=check validates them).
RESOLVED_STAGE="$(resolve_path "$STAGE")"
case "$RESOLVED_STAGE" in
  "$RESOLVED_DATA_DIR" | "${RESOLVED_DATA_DIR%/}/"*)
    log "ERROR: restore staging directory must not equal or lie inside OPENWA_DATA_DIR: $STAGE (set TMPDIR outside OPENWA_DATA_DIR)"
    exit 1
    ;;
esac

# A backup taken without sqlite3 .backup carries this marker: the database snapshots were
# plain-copied from a possibly-live app and may be torn. Warn loudly and continue — unless
# --strict makes it fatal. Refuse BEFORE touching any existing state.
if [ -f "$STAGE/CONSISTENCY-WARNING" ]; then
  log "WARN: archive carries CONSISTENCY-WARNING — database snapshot(s) may be torn:"
  sed 's/^/[restore]   /' "$STAGE/CONSISTENCY-WARNING"
  if [ "$STRICT" -eq 1 ]; then
    log "ERROR: --strict given — refusing to restore a possibly-torn database snapshot"
    exit 1
  fi
  log "WARN: continuing anyway; verify data integrity after the restore (re-run with --strict to make this fatal)"
fi

# Engine auth state copied while an engine may have been writing it. Informational only: every
# online backup of a running install carries it, and the worst case is a re-pair, not lost data.
if [ -f "$STAGE/ENGINE-STATE-NOTE" ]; then
  log "WARN: archive carries ENGINE-STATE-NOTE; engine auth state may have been copied while the app was running:"
  sed 's/^/[restore]   /' "$STAGE/ENGINE-STATE-NOTE"
fi

# Refuse to overwrite a live database without --force, BEFORE any existing state is touched (the
# same rule the --strict refusal above follows). Only the databases this archive actually carries
# are checked — a target the archive omits is left alone either way.
if [ "$FORCE" -ne 1 ]; then
  LIVE_TARGETS=""
  if [ -f "$STAGE/main.sqlite" ] && db_appears_live "$MAIN_DB"; then
    LIVE_TARGETS="$LIVE_TARGETS $MAIN_DB"
  fi
  if [ -f "$STAGE/openwa.sqlite" ] && db_appears_live "$DATA_DB"; then
    LIVE_TARGETS="$LIVE_TARGETS $DATA_DB"
  fi
  if [ -n "$LIVE_TARGETS" ]; then
    echo "[restore] ERROR: database target(s) appear live:$LIVE_TARGETS" >&2
    echo "[restore]        they already hold a working install's data — stop the app, then re-run with --force to overwrite them" >&2
    exit 1
  fi
fi

if [ ! -f "$STAGE/main.sqlite" ]; then
  MAIN_DATABASE_TYPE="$(openwa_resolve MAIN_DATABASE_TYPE sqlite)"
  if [ "$MAIN_DATABASE_TYPE" = postgres ]; then
    log "Auth/audit/plugin main store uses PostgreSQL (MAIN_DATABASE_TYPE=postgres); main.sqlite is not expected"
  else
    log "WARN: main.sqlite not in archive - API keys / audit log will NOT be restored"
  fi
fi

MERGED_PLUGINS_DIR=""
if [ -d "$STAGE/plugin-packages" ] && [ -d "$STAGE/plugin-state" ] &&
  [ "$(resolve_path "$PLUGIN_PACKAGES_DIR")" = "$(resolve_path "$PLUGIN_STATE_TARGET")" ]; then
  # Docker deployments deliberately colocate package and state files. Build the complete target in
  # staging and replace it once, so neither half can erase the other during restore.
  MERGED_PLUGINS_DIR="$STAGE/plugin-merged"
  mkdir -p "$MERGED_PLUGINS_DIR"
  cp -pR "$STAGE/plugin-packages/." "$MERGED_PLUGINS_DIR"
  cp -pR "$STAGE/plugin-state/." "$MERGED_PLUGINS_DIR"
fi

# Runs twice: PHASE=snapshot checks every target and snapshots the ones outside the data dir, then
# PHASE=apply writes them. A target that is refused, or cannot be snapshotted or written, stops the
# restore before the first database is written, instead of halfway through with a mixed install left
# behind.
restore_targets() {
  # Before the data store it was kept against is replaced.
  if [ -n "$RECOVERY_JOURNAL" ]; then
    set_journal_aside
  fi
  if [ -f "$STAGE/main.sqlite" ]; then
    restore_db "$STAGE/main.sqlite" "$MAIN_DB" "auth/audit DB"
  fi
  if [ -f "$STAGE/openwa.sqlite" ]; then
    restore_db "$STAGE/openwa.sqlite" "$DATA_DB" "data store"
  fi
  if [ -d "$STAGE/sessions" ]; then
    replace_tree "$STAGE/sessions" "$SESSIONS_DIR" "whatsapp-web.js sessions"
  fi
  if [ -d "$STAGE/baileys" ]; then
    replace_tree "$STAGE/baileys" "$BAILEYS_DIR" "Baileys authentication state"
  fi
  if [ -d "$STAGE/media" ]; then
    replace_tree "$STAGE/media" "$MEDIA_DIR" "local media"
  fi
  if [ -n "$MERGED_PLUGINS_DIR" ]; then
    replace_tree "$MERGED_PLUGINS_DIR" "$PLUGIN_PACKAGES_DIR" "installed plugins and plugin state"
  else
    if [ -d "$STAGE/plugin-packages" ]; then
      replace_tree "$STAGE/plugin-packages" "$PLUGIN_PACKAGES_DIR" "installed plugin packages"
    fi
    if [ -d "$STAGE/plugin-state" ]; then
      replace_tree "$STAGE/plugin-state" "$PLUGIN_STATE_TARGET" "plugin registry and persisted state"
    fi
  fi
  if [ -f "$STAGE/.api-key" ]; then
    restore_admin_key
  fi
}

# The recovery journal is moved aside, beside where it was, for the operator to read or delete: the restored app starts
# without it. An empty one holds nothing to replay and stays.
set_journal_aside() {
  local aside n
  [ -f "$RECOVERY_JOURNAL" ] && [ -s "$RECOVERY_JOURNAL" ] || return 0
  if [ "$PHASE" = check ]; then
    openwa_writable "$(dirname "$RECOVERY_JOURNAL")" ||
      refuse_unwritable "$RECOVERY_JOURNAL" "recovery journal (RECOVERY_JOURNAL_PATH)"
    return
  fi
  [ "$PHASE" = apply ] || return 0
  aside="$RECOVERY_JOURNAL.pre-restore-$RESTORE_TIMESTAMP"
  n=1
  while [ -e "$aside" ] || [ -L "$aside" ]; do
    n=$((n + 1))
    aside="$RECOVERY_JOURNAL.pre-restore-$RESTORE_TIMESTAMP-$n"
  done
  mv "$RECOVERY_JOURNAL" "$aside"
  log "Moved the recovery journal aside -> $aside"
  log "  what the app kept to retry, or to hand to plugins, against the replaced data store is not replayed into the restored one;"
  log "  keep the file to read what it held, or delete it"
}

# install_private_file <source> <target>: stage through a mode-0600 sibling temp file and rename atomically
# so overwriting a looser existing file (e.g. 0644) has no exposure window and a failed copy leaves no
# partial or world-readable file behind.
install_private_file() {
  local src="$1" target="$2" dest tmp
  dest="$target"
  if [ -L "$target" ]; then
    if [ ! -e "$target" ]; then
      log "ERROR: refusing to write through dangling symlink: $target" >&2
      return 1
    fi
    dest="$(resolve_path "$target")"
  fi
  mkdir -p "$(dirname "$dest")"
  tmp="$dest.restore-tmp.$$"
  register_tmp_file "$tmp"
  rm -f -- "$tmp"
  if ! (
    umask 077
    : >"$tmp"
  ); then
    rm -f -- "$tmp"
    clear_tmp_file "$tmp"
    return 1
  fi
  if ! chmod 0600 "$tmp" || ! cp "$src" "$tmp" || ! chmod 0600 "$tmp" || ! mv -f -- "$tmp" "$dest"; then
    rm -f -- "$tmp"
    clear_tmp_file "$tmp"
    return 1
  fi
  clear_tmp_file "$tmp"
}

# The plaintext admin key goes where the app reads it. Checked and, outside the data dir, snapshotted
# with the other targets: it may be the only plaintext copy of a key the replaced main.sqlite accepts.
restore_admin_key() {
  local target_key="$ADMIN_KEY_FILE"
  if [ -L "$ADMIN_KEY_FILE" ]; then
    target_key="$(resolve_path "$ADMIN_KEY_FILE")"
  fi
  if [ "$PHASE" = check ]; then
    refuse_root_target "$ADMIN_KEY_FILE" "admin key (BOOTSTRAP_KEY_FILE)"
    refuse_directory_target "$ADMIN_KEY_FILE" "admin key (BOOTSTRAP_KEY_FILE)"
    refuse_dangling_symlink "$ADMIN_KEY_FILE" "admin key (BOOTSTRAP_KEY_FILE)"
    openwa_writable "$ADMIN_KEY_FILE" || refuse_unwritable "$ADMIN_KEY_FILE" "admin key (BOOTSTRAP_KEY_FILE)"
    openwa_writable "$(dirname "$target_key")" ||
      refuse_unwritable "$(dirname "$target_key")" "admin key (BOOTSTRAP_KEY_FILE)"
    return
  fi
  if [ "$PHASE" = snapshot ]; then
    snapshot_external "$ADMIN_KEY_FILE"
    return
  fi
  log "Restoring plaintext admin key -> $ADMIN_KEY_FILE"
  install_private_file "$STAGE/.api-key" "$ADMIN_KEY_FILE"
}

PHASE=check
refuse_dangling_symlink "$DATA_DIR" "data directory (OPENWA_DATA_DIR)"
restore_targets
# Written into the data dir after the targets, so checked before taking any safety snapshot.
if [ -f "$STAGE/.env.generated" ]; then
  env_gen_target="$DATA_DIR/.env.generated"
  if [ -L "$env_gen_target" ]; then
    env_gen_target="$(resolve_path "$env_gen_target")"
  fi
  refuse_root_target "$DATA_DIR/.env.generated" "dashboard-generated configuration"
  refuse_directory_target "$DATA_DIR/.env.generated" "dashboard-generated configuration"
  refuse_dangling_symlink "$DATA_DIR/.env.generated" "dashboard-generated configuration"
  openwa_writable "$DATA_DIR/.env.generated" ||
    refuse_unwritable "$DATA_DIR/.env.generated" "dashboard-generated configuration"
  openwa_writable "$(dirname "$env_gen_target")" ||
    refuse_unwritable "$(dirname "$env_gen_target")" "dashboard-generated configuration"
fi
if [ -f "$STAGE/database.sql" ]; then
  pg_dump_target="$DATA_DIR/database.sql"
  if [ -L "$pg_dump_target" ]; then
    pg_dump_target="$(resolve_path "$pg_dump_target")"
  fi
  refuse_root_target "$DATA_DIR/database.sql" "PostgreSQL dump"
  refuse_directory_target "$DATA_DIR/database.sql" "PostgreSQL dump"
  refuse_dangling_symlink "$DATA_DIR/database.sql" "PostgreSQL dump"
  openwa_writable "$DATA_DIR/database.sql" || refuse_unwritable "$DATA_DIR/database.sql" "PostgreSQL dump"
  openwa_writable "$(dirname "$pg_dump_target")" ||
    refuse_unwritable "$(dirname "$pg_dump_target")" "PostgreSQL dump"
fi

# Now that every target directory passed safety checks, verify neither OPENWA_RESTORE_SNAPSHOT_DIR
# nor STAGE lies equal to or inside any directory target that replace_tree empties/refills.
if [ -n "${OPENWA_RESTORE_SNAPSHOT_DIR:-}" ]; then
  snap_idx=0
  while [ "$snap_idx" -lt "${#TARGET_PATHS[@]}" ]; do
    if [ "${TARGET_KINDS[snap_idx]}" = dir ]; then
      case "$RESOLVED_SNAPSHOT_DIR" in
        "${TARGET_PATHS[snap_idx]}" | "${TARGET_PATHS[snap_idx]%/}/"*)
          log "ERROR: OPENWA_RESTORE_SNAPSHOT_DIR must not equal or lie inside ${TARGET_KEYS[snap_idx]}: $OPENWA_RESTORE_SNAPSHOT_DIR"
          exit 1
          ;;
      esac
    fi
    snap_idx=$((snap_idx + 1))
  done
fi
stage_idx=0
while [ "$stage_idx" -lt "${#TARGET_PATHS[@]}" ]; do
  if [ "${TARGET_KINDS[stage_idx]}" = dir ]; then
    case "$RESOLVED_STAGE" in
      "${TARGET_PATHS[stage_idx]}" | "${TARGET_PATHS[stage_idx]%/}/"*)
        log "ERROR: restore staging directory must not equal or lie inside ${TARGET_KEYS[stage_idx]}: $STAGE (set TMPDIR outside target directories)"
        exit 1
        ;;
    esac
  fi
  stage_idx=$((stage_idx + 1))
done

# Take the data-dir and external safety snapshots only after all preflight validation checks pass.
SAFETY=""
EXTERNAL_SNAPSHOTS=()
if [ -d "$DATA_DIR" ] && [ -n "$(ls -A "$DATA_DIR" 2>/dev/null || true)" ]; then
  SAFETY_DIR="${OPENWA_RESTORE_SNAPSHOT_DIR:-$(dirname "$DATA_DIR")}"
  SAFETY="${SAFETY_DIR%/}/$(basename "$DATA_DIR").pre-restore-$RESTORE_TIMESTAMP"
  n=1
  while [ -e "$SAFETY" ] || [ -L "$SAFETY" ]; do
    n=$((n + 1))
    SAFETY="${SAFETY_DIR%/}/$(basename "$DATA_DIR").pre-restore-$RESTORE_TIMESTAMP-$n"
  done
  log "Snapshotting current data dir -> $SAFETY"
  mkdir -p "$SAFETY_DIR"
  # -H for a symlinked data dir, as in snapshot_external.
  cp -pRH "$DATA_DIR" "$SAFETY"
fi

PHASE=snapshot
restore_targets
if [ -f "$STAGE/.env.generated" ]; then
  snapshot_external "$DATA_DIR/.env.generated"
fi
if [ -f "$STAGE/database.sql" ]; then
  snapshot_external "$DATA_DIR/database.sql"
fi

mkdir -p "$DATA_DIR"

APPLY_ERROR_REPORTED=0
on_apply_error() {
  local rc=$?
  [ "$APPLY_ERROR_REPORTED" -eq 0 ] || return 0
  APPLY_ERROR_REPORTED=1
  log "ERROR: restore failed during apply (exit $rc); target state may be partially updated" >&2
  if [ -n "$SAFETY" ]; then
    log "       pre-restore data dir snapshot is preserved at: $SAFETY" >&2
  fi
  if [ "${#EXTERNAL_SNAPSHOTS[@]}" -gt 0 ]; then
    log "       pre-restore external snapshot(s): ${EXTERNAL_SNAPSHOTS[*]}" >&2
  fi
}
set -E
trap 'on_apply_error' ERR

PHASE=apply
restore_targets

if [ -f "$STAGE/.env.generated" ]; then
  log "Restoring dashboard-generated configuration"
  install_private_file "$STAGE/.env.generated" "$DATA_DIR/.env.generated"
fi

if [ -f "$STAGE/database.sql" ]; then
  install_private_file "$STAGE/database.sql" "$DATA_DIR/database.sql"
fi

trap - ERR
set +E

if [ -f "$STAGE/database.sql" ]; then
  if [ -n "$PG_DUMP_SCHEMA" ]; then
    log "Postgres dump of schema $PG_DUMP_SCHEMA (POSTGRES_SCHEMA) present. It holds that schema only: load it into"
    log "the database the app uses, without renaming or recreating it, as the app's role, or a member of it, that may"
    log "create schemas and extensions there and, when pg_trgm and unaccent live in that schema, owns them (the role"
    log "that created them: the app's own, or the one an earlier load ran as), or as a superuser. The same goes for"
    log "pgcrypto when the dump carries it, which it does only when pgcrypto lived in that schema (PostgreSQL 12 or"
    log "older, where the app creates it there for its ids). When another role owns the schema, only a superuser can"
    log "load it: the dump gives what is in it to the app's role before it grants that role CREATE on the schema."
    log "After ALTER SCHEMA $PG_DUMP_SCHEMA OWNER TO <the app's role>, a new backup loads as that role. Other schemas"
    log "in that database are left alone, and a schema $PG_DUMP_SCHEMA"
    log "already in it is first moved aside as ${PG_DUMP_SCHEMA}_pre_restore_<time>, rows and all; pg_trgm and"
    log "unaccent, when they live in it, are dropped from the copy with its trigram index (idx_messages_body_trgm), and"
    log "such a pgcrypto with the copy's id column defaults, so the dump can create them again. A load that"
    log "stops at 'cannot drop extension' means another schema uses them, and its DETAIL lines name what. When that"
    log "is another OpenWA deployment's idx_messages_body_trgm, drop that index and load again: that deployment's"
    log "contains search then reads its whole messages table until its next start builds the index again, and"
    log "answers 501 while it builds. Drop anything else named first and recreate it after the load. One"
    log "transaction: a load that fails changes nothing. With DATABASE_URL set to your own URL for that database:"
  else
    log "Postgres dump present: load it into an EMPTY database, as docs/11-operational-runbooks.md"
    log "(Restore from Backup, step 3) shows for the built-in openwa-postgres container. For an external"
    log "server, with DATABASE_URL set to your own URL for that database:"
  fi
  # psql defaults to sslmode=prefer, which falls back to plaintext and takes any certificate, so the
  # printed command asks for the TLS mode the app uses. The restore is already done: a TLS line the
  # scripts cannot parse leaves the check on rather than stopping it.
  PSQL_SSL=""
  PSQL_UNREAD=""
  if [ -z "${PGSSLMODE:-}" ]; then
    PSQL_TLS="$(openwa_resolve DATABASE_SSL false 2>/dev/null)" || { PSQL_TLS=true && PSQL_UNREAD=DATABASE_SSL; }
    if [ "$PSQL_TLS" = true ]; then
      PSQL_SSL="PGSSLMODE=verify-full "
      PSQL_REJECT="$(openwa_resolve DATABASE_SSL_REJECT_UNAUTHORIZED true 2>/dev/null)" ||
        PSQL_UNREAD="${PSQL_UNREAD:+$PSQL_UNREAD and }DATABASE_SSL_REJECT_UNAUTHORIZED"
      if [ "$PSQL_REJECT" = false ]; then
        PSQL_SSL="PGSSLMODE=require "
      fi
    fi
  fi
  log "  sed '/^SET transaction_timeout = 0;\$/d' $DATA_DIR/database.sql | ${PSQL_SSL}psql --single-transaction -v ON_ERROR_STOP=1 \"\$DATABASE_URL\""
  if [ -n "$PSQL_UNREAD" ]; then
    log "($PSQL_UNREAD could not be read from the configuration, so the command takes the stricter setting)"
  fi
  if [ "$PSQL_SSL" = "PGSSLMODE=verify-full " ] && [ -z "${PGSSLROOTCERT:-}" ]; then
    log "(verify-full needs the server's CA: set PGSSLROOTCERT to its CA file, such as the NODE_EXTRA_CA_CERTS"
    log "file for a private CA; libpq otherwise reads ~/.postgresql/root.crt, and sslrootcert=system needs libpq 16+"
    log "and a system CA store, which the image lacks)"
  fi
  log "(sed drops a setting this image's pg_dump 17 writes and PostgreSQL 16 rejects)"
  if [ -n "$PSQL_RESTRICT" ]; then
    log "(the load needs $PSQL_RESTRICT: the dump opens with \\restrict, where an older one stops and loads nothing)"
  fi
fi

log "Restore complete. Start the app and confirm an existing API key still authenticates."
